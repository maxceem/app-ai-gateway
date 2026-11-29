/**
 * Split keys, phase 4a (plan step 8j): moving an account between modes, on
 * the server. Turning on with the first passkey (the root made and sealed in
 * the vault only); the move (`migrating`), in which every credential keeps
 * working and an app key gets its keyslot after a request brings it; the
 * progress numbers; Finish, which puts the keys sealed to the root in place
 * and revokes the keys the warning listed; and turning off before Finish.
 *
 * Each test acts in an account of its own and walks it through the modes, so
 * off, migrating and on all run here. The browser's part is played by
 * `./split-keys-browser.ts`, with the vault's own crypto.
 */
import { env } from "cloudflare:workers";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import worker from "../src/index.ts";
import { assertionClientData, sha256 } from "../src/client-auth/app-assertion.ts";
import { enrollApiKey, forgetEnrollments } from "../src/client-auth/key-enroll.ts";
import { setVaultForTests, type VaultClient } from "../src/vault/client.ts";
import { sealedForWrite } from "../src/vault/split-keys.ts";
import { publicKeyOf } from "../vault/src/hpke.js";
import { forgetOpenedKeys } from "../vault/src/keys.js";
import { additionalData, open, secretContext } from "../vault/src/seal.js";
import { credentialPublicKey, isSplit, openRootWithCredential, openSecretWithRoot, toBase64Url } from "../vault/src/split.js";
import { clearCaches, LOAD_MANAGEMENT_TIMEOUT_MS, loadManagement, registerTestInstall, seedHuman, seedManagementKey, testAssertion } from "./helpers.ts";
import { localVault, TEST_VAULT_ENV } from "./local-vault.ts";
import { newAppKey, newShare, passkeyKeyPair, unlockWithPasskey } from "./split-keys-browser.ts";
import { enableSplitKeys } from "./split-keys.ts";

beforeAll(loadManagement, LOAD_MANAGEMENT_TIMEOUT_MS);

const ORIGIN = "https://gateway.test";
const SECRET = "sk-split-modes-0123456789";
const CF_TOKEN = "cf-split-modes-token-0123456789";

let fetchSpy: MockInstance<typeof fetch>;
let warnings: MockInstance<typeof console.warn>;
let errors: MockInstance<typeof console.error>;

beforeEach(() => {
  clearCaches();
  forgetOpenedKeys();
  forgetEnrollments();
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  warnings = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
  fetchSpy = vi.spyOn(globalThis, "fetch");
});

afterEach(() => {
  setVaultForTests(localVault);
  vi.restoreAllMocks();
});

type Caller = { cookie: string } | { key: string };

async function send(caller: Caller, method: string, path: string, body?: unknown, environment: Env = env) {
  const headers = new Headers({ "content-type": "application/json" });
  if ("key" in caller) headers.set("authorization", `Bearer ${caller.key}`);
  else {
    headers.set("cookie", caller.cookie);
    headers.set("x-console-request", "1");
  }
  const ctx = createExecutionContext();
  const response = await worker.fetch(new Request(`${ORIGIN}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), environment, ctx);
  const text = await response.text();
  await waitOnExecutionContext(ctx);
  return { status: response.status, body: (text ? JSON.parse(text) : null) as Record<string, any> };
}

async function person() {
  const human = await seedHuman();
  return { accountId: human.accountId, userId: human.userId, caller: { cookie: human.cookie } as Caller };
}

async function openaiConnection(caller: Caller, extra: Record<string, unknown> = {}) {
  const slug = `openai-${crypto.randomUUID().slice(0, 6)}`;
  const created = await send(caller, "POST", "/v2/admin/providers", { type: "openai", name: "OpenAI", slug, secret: SECRET, ...extra });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  return { slug, id: created.body.provider.id as string };
}

const apiKeyConfig = (slug: string) => ({
  authentication: { type: "api_key", end_user: { source: "none" } },
  routing: { providers: { [slug]: { operations: ["openai.chat"] } } },
});

const attestConfig = {
  authentication: {
    type: "apple_app_attest",
    end_user: { source: "app_install" },
    app_attest: { team_id: "AAAAAAAAAA", bundle_id: "com.example.app", environments: ["production", "development"] },
  },
  routing: { providers: {} },
};

/** An app-key app with its first key, made by the server as with split keys off. */
async function keyApp(caller: Caller, slug: string) {
  const app = await send(caller, "POST", "/v2/admin/apps", { name: "Moving app", config: apiKeyConfig(slug) });
  expect(app.status, JSON.stringify(app.body)).toBe(201);
  return { appId: app.body.app.id as string, keyId: app.body.api_key.id as string, key: app.body.api_key.key as string };
}

async function chat(appId: string, slug: string, key: string) {
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request(`${ORIGIN}/v2/apps/${appId}/proxy/${slug}/v1/chat/completions`, {
      method: "POST",
      headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
      body: JSON.stringify({ model: "gpt-4o-mini", messages: [] }),
    }),
    env,
    ctx,
  );
  await response.clone().text();
  await waitOnExecutionContext(ctx);
  return response;
}

const answered = () => Response.json({ id: "chatcmpl-1", choices: [], usage: { prompt_tokens: 1, completion_tokens: 1 } });

/** The key the last provider call carried. */
const sentKey = () => new Headers(fetchSpy.mock.calls.at(-1)![1]?.headers).get("authorization");

/** A passkey as the browser registers it at turn-on: its PRF output stays here. */
async function newPasskey() {
  const prf = crypto.getRandomValues(new Uint8Array(32));
  return {
    prf,
    body: {
      credential_id: toBase64Url(crypto.getRandomValues(new Uint8Array(20))),
      name: "My laptop",
      public_key: toBase64Url((await passkeyKeyPair(prf)).publicKey),
    },
  };
}

/** Turns split keys on through the API, and unlocks the root as the console would. */
async function turnOn(caller: Caller, accountId: string) {
  const passkey = await newPasskey();
  const turned = await send(caller, "POST", "/v2/admin/split-keys/turn-on", { passkey: passkey.body });
  expect(turned.status, JSON.stringify(turned.body)).toBe(200);
  const passkeyId = turned.body.passkeys[0].id as string;
  const unlocked = await send(caller, "POST", `/v2/admin/split-keys/passkeys/${passkeyId}/unlock`);
  expect(unlocked.status).toBe(200);
  const root = await unlockWithPasskey(passkey.prf, unlocked.body.sealed_root, accountId, passkeyId);
  return { state: turned.body, root, passkey, passkeyId };
}

const first = <T>(sql: string, ...binds: unknown[]) => env.DB.prepare(sql).bind(...binds).first<T>();
const count = async (sql: string, ...binds: unknown[]) => (await first<{ n: number }>(sql, ...binds))?.n ?? 0;

async function connectionRow(id: string) {
  return (await first<{ secret_blob: string; cloudflare_gateway_json: string | null; revision: number }>(
    "SELECT secret_blob, cloudflare_gateway_json, revision FROM provider_connection WHERE id = ?",
    id,
  ))!;
}

/** Where a test connection's key is sealed for: the provider's own hosts, or the test Cloudflare gateway. */
const CLOUDFLARE_ORIGIN = "https://gateway.ai.cloudflare.com/v1/cfacct/gw1/";
const keyIdentity = (accountId: string, connectionId: string, origin = ""): [string, string, string, string, string, string] => [
  accountId,
  connectionId,
  "openai",
  origin,
  "",
  "",
];

/** Every row the move keeps for the account, by table. */
async function moveRows(accountId: string) {
  return {
    root: await count("SELECT COUNT(*) AS n FROM account_key_root WHERE account_id = ?", accountId),
    rootCopies: await count("SELECT COUNT(*) AS n FROM account_key_root WHERE account_id = ? AND migration_json IS NOT NULL", accountId),
    aside: await count("SELECT COUNT(*) AS n FROM split_key_move_secret WHERE account_id = ?", accountId),
    progress: await count("SELECT COUNT(*) AS n FROM split_key_move_app WHERE account_id = ?", accountId),
    slots: await count("SELECT COUNT(*) AS n FROM key_slot WHERE account_id = ?", accountId),
    passkeys: await count("SELECT COUNT(*) AS n FROM account_passkey WHERE account_id = ?", accountId),
  };
}

describe("split keys off: nothing changes", () => {
  it("reports no move, and refuses Finish and turn-off", async () => {
    const { caller } = await person();
    expect(await send(caller, "GET", "/v2/admin/split-keys")).toMatchObject({ status: 200, body: { mode: "off", migration: null } });
    expect(await send(caller, "POST", "/v2/admin/split-keys/finish", { unenrolled_api_keys: [] })).toMatchObject({ status: 409, body: { error: { code: "split_keys_off" } } });
    expect(await send(caller, "POST", "/v2/admin/split-keys/turn-off", {})).toMatchObject({ status: 409, body: { error: { code: "split_keys_off" } } });
  });

  it("serves an app key as before and never enrolls it", async () => {
    const { accountId, caller } = await person();
    const connection = await openaiConnection(caller);
    const app = await keyApp(caller, connection.slug);
    fetchSpy.mockImplementation(() => Promise.resolve(answered()));
    expect((await chat(app.appId, connection.slug, app.key)).status).toBe(200);
    expect(sentKey()).toBe(`Bearer ${SECRET}`);
    expect(await moveRows(accountId)).toEqual({ root: 0, rootCopies: 0, aside: 0, progress: 0, slots: 0, passkeys: 0 });
  });

  it("lets only a person in the console move between modes", async () => {
    const { accountId, userId } = await person();
    const management = { key: await seedManagementKey({ accountId, userId }) };
    const passkey = await newPasskey();
    for (const [path, body] of [
      ["/v2/admin/split-keys/turn-on", { passkey: passkey.body }],
      ["/v2/admin/split-keys/finish", { unenrolled_api_keys: [] }],
      ["/v2/admin/split-keys/turn-off", {}],
    ] as const) {
      expect(await send(management, "POST", path, body)).toMatchObject({ status: 403, body: { error: { code: "session_required" } } });
    }
    expect(await moveRows(accountId)).toMatchObject({ root: 0 });
  });
});

describe("turning split keys on", () => {
  it("makes the root in the vault: the first passkey opens it, and every stored key is sealed to it aside", async () => {
    const { accountId, caller } = await person();
    const connection = await openaiConnection(caller);
    const cloudflare = await openaiConnection(caller, { secret: SECRET, cloudflareGateway: { accountId: "cfacct", gatewayId: "gw1", token: CF_TOKEN } });
    const before = await connectionRow(connection.id);
    const { state, root, passkeyId } = await turnOn(caller, accountId);

    expect(state).toMatchObject({
      mode: "migrating",
      root_public_key: expect.stringMatching(/^[A-Za-z0-9_-]{43}$/u),
      passkeys: [{ id: passkeyId, name: "My laptop" }],
      migration: { api_keys: { active: 0, enrolled: 0 }, unenrolled_api_keys: [], ios_apps: [] },
    });
    // The passkey's keyslot holds the root whose public key the account shows.
    expect(toBase64Url(await publicKeyOf(root))).toBe(state.root_public_key);
    // No answer carries the temporary root copy.
    expect(JSON.stringify(state)).not.toContain("local1.");

    // The keys the KEK alone opens stay in place, so every request keeps working.
    expect((await connectionRow(connection.id)).secret_blob).toBe(before.secret_blob);
    expect(await open(TEST_VAULT_ENV, "providerKey", keyIdentity(accountId, connection.id), before.secret_blob)).toBe(SECRET);

    // Aside, each key and token is sealed to the root inside the KEK, and opens only with the root.
    const aside = await env.DB.prepare("SELECT connection_id, kind, blob FROM split_key_move_secret WHERE account_id = ? ORDER BY connection_id, kind")
      .bind(accountId)
      .all<{ connection_id: string; kind: string; blob: string }>();
    expect(aside.results.map((row) => [row.connection_id, row.kind]).sort()).toEqual(
      [
        [connection.id, "providerKey"],
        [cloudflare.id, "cloudflareGatewayToken"],
        [cloudflare.id, "providerKey"],
      ].sort(),
    );
    const keyAside = aside.results.find((row) => row.connection_id === connection.id)!;
    const inner = await open(TEST_VAULT_ENV, "providerKey", keyIdentity(accountId, connection.id), keyAside.blob);
    expect(isSplit(inner)).toBe(true);
    expect(await openSecretWithRoot(root, additionalData(secretContext("providerKey", keyIdentity(accountId, connection.id))), inner)).toBe(SECRET);

    // The temporary copy is the root, sealed with the KEK alone and bound to the account and the root's
    // public key, with the vault's own expiry 30 days ahead sealed in with it.
    const stored = await first<{ migration_json: string }>("SELECT migration_json FROM account_key_root WHERE account_id = ?", accountId);
    const copy = JSON.parse(stored!.migration_json).root_copy as string;
    const [until, copied] = (await open(TEST_VAULT_ENV, "rootCopy", [accountId, state.root_public_key], copy)).split(".");
    expect(copied).toBe(toBase64Url(root));
    expect(Math.abs(Number(until) - (Date.now() + 30 * 24 * 60 * 60_000))).toBeLessThan(60_000);
    await expect(open(TEST_VAULT_ENV, "rootCopy", ["acct_other", state.root_public_key], copy)).rejects.toThrow();
  });

  it("is refused a second time, and for a passkey key that is not one", async () => {
    const { accountId, caller } = await person();
    await turnOn(caller, accountId);
    const again = await send(caller, "POST", "/v2/admin/split-keys/turn-on", { passkey: (await newPasskey()).body });
    expect(again).toMatchObject({ status: 409, body: { error: { code: "conflict" } } });
    expect(await moveRows(accountId)).toMatchObject({ root: 1, passkeys: 1, slots: 1 });

    const other = await person();
    const bad = await send(other.caller, "POST", "/v2/admin/split-keys/turn-on", { passkey: { ...(await newPasskey()).body, public_key: "x" } });
    expect(bad.status).toBe(400);
    // All zeros is shaped like a key, but X25519 refuses it: nothing sealed to it could be opened.
    const zero = await send(other.caller, "POST", "/v2/admin/split-keys/turn-on", { passkey: { ...(await newPasskey()).body, public_key: "A".repeat(43) } });
    expect(zero).toMatchObject({ status: 400, body: { error: { code: "invalid_request" } } });
    expect(await moveRows(other.accountId)).toMatchObject({ root: 0 });
  });

  it("turns on only once when two turn-ons race: the loser leaves nothing behind", async () => {
    const { accountId, caller } = await person();
    const [one, two] = await Promise.all([
      send(caller, "POST", "/v2/admin/split-keys/turn-on", { passkey: (await newPasskey()).body }),
      send(caller, "POST", "/v2/admin/split-keys/turn-on", { passkey: (await newPasskey()).body }),
    ]);
    expect([one.status, two.status].sort()).toEqual([200, 409]);
    expect(await moveRows(accountId)).toMatchObject({ root: 1, passkeys: 1, slots: 1 });
  });
});

describe("while moving to split keys", () => {
  it("serves every key as before, and an app key gets its keyslot after its first request", async () => {
    const { accountId, caller } = await person();
    const connection = await openaiConnection(caller);
    const used = await keyApp(caller, connection.slug);
    const unused = await keyApp(caller, connection.slug);
    const { root } = await turnOn(caller, accountId);

    fetchSpy.mockImplementation(() => Promise.resolve(answered()));
    expect((await chat(used.appId, connection.slug, used.key)).status).toBe(200);
    expect(sentKey()).toBe(`Bearer ${SECRET}`);

    // Filled after the answer: the keyslot holds the root, opens with the key, and with nothing else.
    const slot = await first<{ public_key: string; sealed_root: string }>(
      "SELECT public_key, sealed_root FROM key_slot WHERE credential_kind = 'api_key' AND credential_id = ? AND account_id = ?",
      used.keyId,
      accountId,
    );
    expect(slot?.public_key).toBe(await credentialPublicKey(used.key));
    const identity = [accountId, used.keyId, "api_key"];
    const inner = await open(TEST_VAULT_ENV, "keySlot", identity, slot!.sealed_root);
    expect(await openRootWithCredential(used.key, additionalData(secretContext("keySlot", identity)), inner)).toEqual(root);
    await expect(openRootWithCredential(unused.key, additionalData(secretContext("keySlot", identity)), inner)).rejects.toThrow();

    // Still served, now with the key's own credential.
    expect((await chat(used.appId, connection.slug, used.key)).status).toBe(200);
    expect(sentKey()).toBe(`Bearer ${SECRET}`);

    const state = await send(caller, "GET", "/v2/admin/split-keys");
    expect(state.body.migration).toMatchObject({
      api_keys: { active: 2, enrolled: 1 },
      unenrolled_api_keys: [{ id: unused.keyId, app_id: unused.appId, key_prefix: unused.key.slice(0, 12) }],
    });
  });

  it("never fails or slows a request when enrolling fails, and logs it as a warning", async () => {
    const { accountId, caller } = await person();
    const connection = await openaiConnection(caller);
    const app = await keyApp(caller, connection.slug);
    await turnOn(caller, accountId);
    setVaultForTests((environment) => ({ ...localVault(environment), enrollKey: () => Promise.reject(new Error("vault down")) }));
    fetchSpy.mockImplementation(() => Promise.resolve(answered()));
    expect((await chat(app.appId, connection.slug, app.key)).status).toBe(200);
    expect(await count("SELECT COUNT(*) AS n FROM key_slot WHERE credential_id = ?", app.keyId)).toBe(0);
    const logged = warnings.mock.calls.map(([line]) => String(line));
    expect(logged.some((line) => line.includes('"split_key_enroll_failed"') && line.includes('"level":"warn"'))).toBe(true);
    expect(logged.join("\n")).not.toContain(app.key);
  });

  it("serves a key whose enrollment hangs without waiting for it", async () => {
    const { accountId, caller } = await person();
    const connection = await openaiConnection(caller);
    const app = await keyApp(caller, connection.slug);
    await turnOn(caller, accountId);
    let enrolling = false;
    setVaultForTests((environment) => ({
      ...localVault(environment),
      enrollKey: () => {
        enrolling = true;
        return new Promise(() => undefined);
      },
    }));
    fetchSpy.mockImplementation(() => Promise.resolve(answered()));
    const ctx = createExecutionContext();
    const response = await worker.fetch(
      new Request(`${ORIGIN}/v2/apps/${app.appId}/proxy/${connection.slug}/v1/chat/completions`, {
        method: "POST",
        headers: { authorization: `Bearer ${app.key}`, "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-4o-mini", messages: [] }),
      }),
      env,
      ctx,
    );
    // The answer is in hand while the enrollment is still waiting on the vault.
    expect(response.status).toBe(200);
    await response.text();
    await vi.waitFor(() => expect(enrolling).toBe(true));
  });

  it("enrolls a key once, never after Finish, and never a revoked key", async () => {
    const { accountId, caller } = await person();
    const connection = await openaiConnection(caller);
    const app = await keyApp(caller, connection.slug);
    await turnOn(caller, accountId);
    const calls: string[] = [];
    setVaultForTests((environment) => {
      const local = localVault(environment);
      return {
        ...local,
        enrollKey: (...args: Parameters<VaultClient["enrollKey"]>) => {
          calls.push(args[1][1]);
          return local.enrollKey(...args);
        },
      };
    });
    fetchSpy.mockImplementation(() => Promise.resolve(answered()));
    for (let index = 0; index < 3; index += 1) expect((await chat(app.appId, connection.slug, app.key)).status).toBe(200);
    expect(calls).toEqual([app.keyId]);

    // A revoked key: the keyslot is never written, even when the vault made one.
    const revoked = await keyApp(caller, connection.slug);
    await send(caller, "POST", `/v2/admin/apps/${revoked.appId}/keys/${revoked.keyId}/revoke`);
    await enrollApiKey(env, accountId, revoked.keyId, revoked.key);
    expect(await count("SELECT COUNT(*) AS n FROM key_slot WHERE credential_id = ?", revoked.keyId)).toBe(0);
  });

  it("lands no keyslot when Finish runs while a key is enrolling", async () => {
    const { accountId, caller } = await person();
    const connection = await openaiConnection(caller);
    const app = await keyApp(caller, connection.slug);
    const late = await keyApp(caller, connection.slug);
    await turnOn(caller, accountId);
    fetchSpy.mockImplementation(() => Promise.resolve(answered()));
    await chat(app.appId, connection.slug, app.key);
    // Finish runs between the vault making the keyslot and its write.
    setVaultForTests((environment) => {
      const local = localVault(environment);
      return {
        ...local,
        enrollKey: async (...args: Parameters<VaultClient["enrollKey"]>) => {
          const made = await local.enrollKey(...args);
          setVaultForTests(localVault);
          const finished = await send(caller, "POST", "/v2/admin/split-keys/finish", { unenrolled_api_keys: [late.keyId] });
          expect(finished).toMatchObject({ status: 200, body: { mode: "on", revoked_api_keys: [late.keyId] } });
          return made;
        },
      };
    });
    await enrollApiKey(env, accountId, late.keyId, late.key);
    expect(await count("SELECT COUNT(*) AS n FROM key_slot WHERE credential_id = ?", late.keyId)).toBe(0);
    expect((await chat(late.appId, connection.slug, late.key)).status).toBe(401);
  });

  it("marks a key to enroll only while it has no keyslot", async () => {
    const { accountId, caller } = await person();
    const connection = await openaiConnection(caller);
    const app = await keyApp(caller, connection.slug);
    await turnOn(caller, accountId);
    const { lookupApiKeyUncached } = await import("../src/client-auth/api-keys.ts");
    expect((await lookupApiKeyUncached(env, app.key))?.enrollIn).toBe(accountId);
    await enrollApiKey(env, accountId, app.keyId, app.key);
    expect((await lookupApiKeyUncached(env, app.key))).toMatchObject({ enrollIn: null, slot: { identity: [accountId, app.keyId, "api_key"] } });
  });

  it("counts an App Attest app's token exchanges with and without a share that opens, and refuses none", async () => {
    const { accountId, caller } = await person();
    const created = await send(caller, "POST", "/v2/admin/apps", { name: "iOS app", config: attestConfig });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const appId = created.body.app.id as string;
    const { root } = await turnOn(caller, accountId);
    const share = await newShare(root, accountId);
    expect((await send(caller, "POST", `/v2/admin/apps/${appId}/key-shares`, share.body)).status).toBe(201);

    const install = await registerTestInstall(appId);
    const exchange = async (keyShare?: string) => {
      const challenge = await send(caller, "POST", `/v2/apps/${appId}/auth/challenge`);
      install.counter += 1;
      const assertion = await testAssertion({
        privateKey: install.privateKey,
        counter: install.counter,
        clientDataHash: await sha256(assertionClientData(appId, challenge.body.challenge, install.keyId)),
      });
      return send(caller, "POST", `/v2/apps/${appId}/auth/token`, {
        key_id: install.keyId,
        challenge: challenge.body.challenge,
        assertion: assertion.toString("base64"),
        ...(keyShare === undefined ? {} : { key_share: keyShare }),
      });
    };
    const tokenShare = (token: string) => JSON.parse(atob(token.split(".")[1]!.replaceAll("-", "+").replaceAll("_", "/"))).key_share !== undefined;

    const withShare = await exchange(share.share);
    expect(withShare.status).toBe(200);
    expect(tokenShare(withShare.body.access_token)).toBe(true);
    const without = await exchange();
    expect(without.status).toBe(200);
    expect(tokenShare(without.body.access_token)).toBe(false);
    const wrong = await exchange(`${share.body.id}.${"x".repeat(43)}`);
    expect(wrong.status).toBe(200);
    expect(tokenShare(wrong.body.access_token)).toBe(false);

    const state = await send(caller, "GET", "/v2/admin/split-keys");
    expect(errors).not.toHaveBeenCalled();
    expect(state.body.migration.ios_apps).toEqual([
      { app_id: appId, name: "iOS app", active_shares: 1, exchanges_with_share: 1, exchanges_without_share: 2 },
    ]);
  });

  it("seals a provider key saved during the move with the KEK alone, so every request keeps working", async () => {
    const { accountId, caller } = await person();
    await turnOn(caller, accountId);
    const connection = await openaiConnection(caller);
    const row = await connectionRow(connection.id);
    expect(isSplit(await open(TEST_VAULT_ENV, "providerKey", keyIdentity(accountId, connection.id), row.secret_blob))).toBe(false);
    const app = await keyApp(caller, connection.slug);
    fetchSpy.mockImplementation(() => Promise.resolve(answered()));
    expect((await chat(app.appId, connection.slug, app.key)).status).toBe(200);
  });
});

describe("Finish", () => {
  it("puts the keys sealed to the root in place, deletes every KEK copy and the root copy, and revokes the listed keys", async () => {
    const { accountId, caller } = await person();
    const connection = await openaiConnection(caller);
    const cloudflare = await openaiConnection(caller, { secret: SECRET, cloudflareGateway: { accountId: "cfacct", gatewayId: "gw1", token: CF_TOKEN } });
    const enrolled = await keyApp(caller, connection.slug);
    const unenrolled = await keyApp(caller, connection.slug);
    const { root, state } = await turnOn(caller, accountId);
    // A connection saved after turn-on has no copy aside: Finish seals it then.
    const later = await openaiConnection(caller);
    fetchSpy.mockImplementation(() => Promise.resolve(answered()));
    expect((await chat(enrolled.appId, connection.slug, enrolled.key)).status).toBe(200);

    // The warning lists the key that never got a keyslot; Finish refuses a list without it.
    const progress = await send(caller, "GET", "/v2/admin/split-keys");
    expect(progress.body.migration.unenrolled_api_keys.map((key: { id: string }) => key.id)).toEqual([unenrolled.keyId]);
    expect(await send(caller, "POST", "/v2/admin/split-keys/finish", { unenrolled_api_keys: [] })).toMatchObject({
      status: 409,
      body: { error: { code: "conflict" } },
    });
    expect((await send(caller, "GET", "/v2/admin/split-keys")).body.mode).toBe("migrating");

    const revisions = await Promise.all([connection.id, cloudflare.id, later.id].map(async (id) => (await connectionRow(id)).revision));
    const finished = await send(caller, "POST", "/v2/admin/split-keys/finish", { unenrolled_api_keys: [unenrolled.keyId] });
    expect(finished).toMatchObject({ status: 200, body: { mode: "on", revoked_api_keys: [unenrolled.keyId] } });

    // Every stored key and token now opens only with the root, and each connection's revision moved on.
    for (const [index, id] of [connection.id, cloudflare.id, later.id].entries()) {
      const row = await connectionRow(id);
      expect(row.revision).toBe(revisions[index]! + 1);
      const identity = keyIdentity(accountId, id, id === cloudflare.id ? CLOUDFLARE_ORIGIN : "");
      const inner = await open(TEST_VAULT_ENV, "providerKey", identity, row.secret_blob);
      expect(isSplit(inner)).toBe(true);
      expect(await openSecretWithRoot(root, additionalData(secretContext("providerKey", identity)), inner)).toBe(SECRET);
    }
    const gateway = JSON.parse((await connectionRow(cloudflare.id)).cloudflare_gateway_json!);
    const tokenIdentity: [string, string, string, string] = [accountId, cloudflare.id, "cfacct", "gw1"];
    const token = await open(TEST_VAULT_ENV, "cloudflareGatewayToken", tokenIdentity, gateway.token_blob);
    expect(await openSecretWithRoot(root, additionalData(secretContext("cloudflareGatewayToken", tokenIdentity)), token)).toBe(CF_TOKEN);
    expect(gateway).toMatchObject({ account_id: "cfacct", gateway_id: "gw1" });

    // No root copy, nothing aside, no counters; the keyslots and the passkey stay.
    expect(await moveRows(accountId)).toEqual({ root: 1, rootCopies: 0, aside: 0, progress: 0, slots: 2, passkeys: 1 });
    expect(await send(caller, "GET", "/v2/admin/split-keys")).toMatchObject({ body: { mode: "on", root_public_key: state.root_public_key, migration: null } });

    // The enrolled key opens the keys with its keyslot; the revoked one is refused.
    clearCaches();
    expect((await chat(enrolled.appId, connection.slug, enrolled.key)).status).toBe(200);
    expect(sentKey()).toBe(`Bearer ${SECRET}`);
    expect((await chat(unenrolled.appId, connection.slug, unenrolled.key)).status).toBe(401);

    // Done once: again is refused.
    expect((await send(caller, "POST", "/v2/admin/split-keys/finish", { unenrolled_api_keys: [] })).status).toBe(409);
  });

  it("serves a key that got its keyslot in another isolate, though this one read it before", async () => {
    const { accountId, caller } = await person();
    const connection = await openaiConnection(caller);
    const app = await keyApp(caller, connection.slug);
    await turnOn(caller, accountId);
    // This isolate reads the key with no keyslot, and its own enrollment fails.
    setVaultForTests((environment) => ({ ...localVault(environment), enrollKey: () => Promise.reject(new Error("vault down")) }));
    fetchSpy.mockImplementation(() => Promise.resolve(answered()));
    expect((await chat(app.appId, connection.slug, app.key)).status).toBe(200);
    setVaultForTests(localVault);
    // Another isolate fills the keyslot; this one's cache is left as it was.
    const root = (await first<{ public_key: string; migration_json: string }>("SELECT public_key, migration_json FROM account_key_root WHERE account_id = ?", accountId))!;
    const made = await localVault(env).enrollKey(app.key, [accountId, app.keyId, "api_key"], JSON.parse(root.migration_json).root_copy, root.public_key);
    await env.DB.prepare("INSERT INTO key_slot (id, account_id, credential_kind, credential_id, public_key, sealed_root, created_at) VALUES (?, ?, 'api_key', ?, ?, ?, ?)")
      .bind(`slot_${app.keyId}`, accountId, app.keyId, made.publicKey, made.sealedRoot, Date.now())
      .run();
    expect((await send(caller, "POST", "/v2/admin/split-keys/finish", { unenrolled_api_keys: [] })).status).toBe(200);
    // The key read with no keyslot is read again, so it opens the keys sealed to the root at once.
    expect((await chat(app.appId, connection.slug, app.key)).status).toBe(200);
    expect(sentKey()).toBe(`Bearer ${SECRET}`);
  });

  it("refuses a server-made app key that lands after Finish, with the console's message", async () => {
    const { accountId, caller } = await person();
    const connection = await openaiConnection(caller);
    const app = await keyApp(caller, connection.slug);
    await turnOn(caller, accountId);
    // Finish lands between the create's check and its write.
    const racing = {
      ...env,
      DB: new Proxy(env.DB, {
        get(target, name) {
          if (name !== "prepare") return Reflect.get(target, name, target);
          return (query: string) => {
            const statement = target.prepare(query);
            if (!query.trimStart().startsWith("INSERT INTO app_key ")) return statement;
            return new Proxy(statement, {
              get(inner, method) {
                const value = Reflect.get(inner, method, inner);
                if (method !== "bind") return typeof value === "function" ? value.bind(inner) : value;
                return (...binds: unknown[]) => {
                  const bound = inner.bind(...binds);
                  return new Proxy(bound, {
                    get(row, run) {
                      const call = Reflect.get(row, run, row);
                      if (run !== "run") return typeof call === "function" ? call.bind(row) : call;
                      return async () => {
                        await target.prepare("UPDATE account_key_root SET mode = 'on' WHERE account_id = ?").bind(accountId).run();
                        return bound.run();
                      };
                    },
                  });
                };
              },
            });
          };
        },
      }),
    } as Env;
    const created = await send(caller, "POST", `/v2/admin/apps/${app.appId}/keys`, { name: "Late key" }, racing);
    expect(created).toMatchObject({ status: 409, body: { error: { code: "split_keys_unsupported" } } });
    expect(await count("SELECT COUNT(*) AS n FROM app_key WHERE app_id = ?", app.appId)).toBe(1);
  });

  it("stores a browser-made key or share only under the root the browser used", async () => {
    const { accountId, caller } = await person();
    const connection = await openaiConnection(caller);
    const app = await keyApp(caller, connection.slug);
    const attestApp = (await send(caller, "POST", "/v2/admin/apps", { name: "iOS app", config: attestConfig })).body.app.id as string;
    const { root } = await turnOn(caller, accountId);
    const browserKey = await newAppKey(root, accountId);
    const share = await newShare(root, accountId);
    // Turned off and on again: a credential made with the first root is never stored under the second.
    expect((await send(caller, "POST", "/v2/admin/split-keys/turn-off", {})).status).toBe(200);
    await turnOn(caller, accountId);
    expect(await send(caller, "POST", `/v2/admin/apps/${app.appId}/keys/sealed`, browserKey.body)).toMatchObject({ status: 409, body: { error: { code: "conflict" } } });
    expect(await send(caller, "POST", `/v2/admin/apps/${attestApp}/key-shares`, share.body)).toMatchObject({ status: 409, body: { error: { code: "conflict" } } });
    expect(await count("SELECT COUNT(*) AS n FROM key_slot WHERE credential_id IN (?, ?)", browserKey.body.id, share.body.id)).toBe(0);
    expect(await count("SELECT COUNT(*) AS n FROM app_key WHERE id = ?", browserKey.body.id)).toBe(0);
  });

  it("refuses an iOS install with no share afterwards, and serves one with its share", async () => {
    const { accountId, caller } = await person();
    const appId = (await send(caller, "POST", "/v2/admin/apps", { name: "iOS app", config: attestConfig })).body.app.id as string;
    const { root } = await turnOn(caller, accountId);
    const share = await newShare(root, accountId);
    expect((await send(caller, "POST", `/v2/admin/apps/${appId}/key-shares`, share.body)).status).toBe(201);
    expect((await send(caller, "POST", "/v2/admin/split-keys/finish", { unenrolled_api_keys: [] })).status).toBe(200);
    const install = await registerTestInstall(appId);
    const exchange = async (keyShare?: string) => {
      const challenge = await send(caller, "POST", `/v2/apps/${appId}/auth/challenge`);
      install.counter += 1;
      const assertion = await testAssertion({
        privateKey: install.privateKey,
        counter: install.counter,
        clientDataHash: await sha256(assertionClientData(appId, challenge.body.challenge, install.keyId)),
      });
      return send(caller, "POST", `/v2/apps/${appId}/auth/token`, {
        key_id: install.keyId,
        challenge: challenge.body.challenge,
        assertion: assertion.toString("base64"),
        ...(keyShare === undefined ? {} : { key_share: keyShare }),
      });
    };
    expect((await exchange()).status).toBe(401);
    expect((await exchange(share.share)).status).toBe(200);
  });

  it("reads the account again when a connection changes while it runs", async () => {
    const { accountId, caller } = await person();
    const connection = await openaiConnection(caller);
    await turnOn(caller, accountId);
    // A save lands while Finish seals: the first attempt is not written, the second is.
    const later = await openaiConnection(caller);
    let saved = false;
    setVaultForTests((environment) => {
      const local = localVault(environment);
      return {
        ...local,
        sealToRoot: async (...args: Parameters<VaultClient["sealToRoot"]>) => {
          if (!saved) {
            saved = true;
            await env.DB.prepare("UPDATE provider_connection SET revision = revision + 1 WHERE id = ?").bind(connection.id).run();
          }
          return local.sealToRoot(...args);
        },
      };
    });
    expect(await send(caller, "POST", "/v2/admin/split-keys/finish", { unenrolled_api_keys: [] })).toMatchObject({ status: 200, body: { mode: "on" } });
    for (const id of [connection.id, later.id]) {
      expect(isSplit(await open(TEST_VAULT_ENV, "providerKey", keyIdentity(accountId, id), (await connectionRow(id)).secret_blob))).toBe(true);
    }
  });

  it("never finishes another move than the one it was asked for", async () => {
    const { accountId, caller } = await person();
    await turnOn(caller, accountId);
    // Saved after turn-on, so Finish seals it.
    await openaiConnection(caller);
    // While Finish seals, the move is turned off and on again: the retry finds another root, and stops.
    setVaultForTests((environment) => {
      const local = localVault(environment);
      return {
        ...local,
        sealToRoot: async (...args: Parameters<VaultClient["sealToRoot"]>) => {
          await env.DB.prepare("UPDATE account_key_root SET public_key = ? WHERE account_id = ?").bind(toBase64Url(new Uint8Array(32).fill(9)), accountId).run();
          return local.sealToRoot(...args);
        },
      };
    });
    expect(await send(caller, "POST", "/v2/admin/split-keys/finish", { unenrolled_api_keys: [] })).toMatchObject({ status: 409, body: { error: { code: "conflict" } } });
    expect((await first<{ mode: string }>("SELECT mode FROM account_key_root WHERE account_id = ?", accountId))?.mode).toBe("migrating");
  });

  it("writes a new connection's key only under the mode it was sealed for", async () => {
    const { accountId } = await person();
    const holds = async (root: string | undefined) => {
      const { condition, binds } = sealedForWrite(accountId, root);
      return (await env.DB.prepare(`SELECT 1 AS ok WHERE ${condition}`).bind(...binds).first<{ ok: number }>()) !== null;
    };
    // Off, or moving: a key sealed with the KEK alone lands; one sealed to a root does not.
    expect(await holds(undefined)).toBe(true);
    const publicKey = await enableSplitKeys(accountId);
    // On: only a key sealed to the account's root lands.
    expect(await holds(undefined)).toBe(false);
    expect(await holds(publicKey)).toBe(true);
    expect(await holds("another-root")).toBe(false);
  });
});

describe("turning split keys off before Finish", () => {
  it("deletes the root, its copy and everything made for it, and every key keeps working", async () => {
    const { accountId, caller } = await person();
    const connection = await openaiConnection(caller);
    const app = await keyApp(caller, connection.slug);
    const attestApp = (await send(caller, "POST", "/v2/admin/apps", { name: "iOS app", config: attestConfig })).body.app.id as string;
    const { root } = await turnOn(caller, accountId);
    const browserKey = await newAppKey(root, accountId);
    expect((await send(caller, "POST", `/v2/admin/apps/${app.appId}/keys/sealed`, browserKey.body)).status).toBe(201);
    const share = await newShare(root, accountId);
    expect((await send(caller, "POST", `/v2/admin/apps/${attestApp}/key-shares`, share.body)).status).toBe(201);
    fetchSpy.mockImplementation(() => Promise.resolve(answered()));
    expect((await chat(app.appId, connection.slug, app.key)).status).toBe(200);
    const before = await connectionRow(connection.id);

    const off = await send(caller, "POST", "/v2/admin/split-keys/turn-off", {});
    expect(off).toMatchObject({ status: 200, body: { mode: "off", root_public_key: null, passkeys: [], migration: null } });
    expect(await moveRows(accountId)).toEqual({ root: 0, rootCopies: 0, aside: 0, progress: 0, slots: 0, passkeys: 0 });
    expect(await first("SELECT status FROM app_key_share WHERE id = ?", share.body.id)).toEqual({ status: "revoked" });
    // The keys the KEK alone opens were never replaced.
    expect(await connectionRow(connection.id)).toEqual(before);

    clearCaches();
    for (const key of [app.key, browserKey.key]) {
      expect((await chat(app.appId, connection.slug, key)).status).toBe(200);
      expect(sentKey()).toBe(`Bearer ${SECRET}`);
    }
    expect(await moveRows(accountId)).toMatchObject({ slots: 0 });

    // And it can be turned on again, with a new root.
    const again = await turnOn(caller, accountId);
    expect(again.state.root_public_key).not.toBe(toBase64Url(await publicKeyOf(root)));
  });
});

/** An install's token exchange, as a device sends it, with its share or without. */
async function exchangeFor(caller: Caller, appId: string, install: Awaited<ReturnType<typeof registerTestInstall>>, keyShare?: string) {
  const challenge = await send(caller, "POST", `/v2/apps/${appId}/auth/challenge`);
  install.counter += 1;
  const assertion = await testAssertion({
    privateKey: install.privateKey,
    counter: install.counter,
    clientDataHash: await sha256(assertionClientData(appId, challenge.body.challenge, install.keyId)),
  });
  return send(caller, "POST", `/v2/apps/${appId}/auth/token`, {
    key_id: install.keyId,
    challenge: challenge.body.challenge,
    assertion: assertion.toString("base64"),
    ...(keyShare === undefined ? {} : { key_share: keyShare }),
  });
}

/** The install's standing, with a gateway token: what any request checks of its token first. */
async function me(appId: string, token: string) {
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request(`${ORIGIN}/v2/apps/${appId}/me`, { headers: { authorization: `Bearer ${token}`, "x-app-version": "1.0" } }),
    env,
    ctx,
  );
  await response.text();
  await waitOnExecutionContext(ctx);
  return response.status;
}

const tokenAttestConfig = {
  ...attestConfig,
  authentication: { ...attestConfig.authentication, app_attest: { ...attestConfig.authentication.app_attest, verify_on: "token_exchange" } },
};

describe("a token that carries a share, once split keys are off again", () => {
  it.each([["before Finish", false], ["after Finish", true]] as const)("keeps working %s", async (_when, finish) => {
    const { accountId, caller } = await person();
    const appId = (await send(caller, "POST", "/v2/admin/apps", { name: "iOS app", config: tokenAttestConfig })).body.app.id as string;
    const { root } = await turnOn(caller, accountId);
    const share = await newShare(root, accountId);
    expect((await send(caller, "POST", `/v2/admin/apps/${appId}/key-shares`, share.body)).status).toBe(201);
    const install = await registerTestInstall(appId);
    const exchanged = await exchangeFor(caller, appId, install, share.share);
    expect(exchanged.status).toBe(200);
    const token = exchanged.body.access_token as string;
    expect(await me(appId, token)).toBe(200);
    if (finish) expect((await send(caller, "POST", "/v2/admin/split-keys/finish", { unenrolled_api_keys: [] })).status).toBe(200);
    // Revoked while split keys are still on or moving, the share's token is refused, as a revoked share's is.
    expect((await send(caller, "POST", `/v2/admin/apps/${appId}/key-shares/${share.body.id}/revoke`)).status).toBe(200);
    clearCaches();
    expect(await me(appId, token)).toBe(401);
    expect((await send(caller, "POST", "/v2/admin/split-keys/turn-off", { remove_provider_keys: true })).status).toBe(200);
    // From the moment split keys are off: nothing is remembered from the refusal just before.
    expect(await me(appId, token)).toBe(200);
    // Turned on again, the old share opens nothing: it is never counted as sending one.
    await turnOn(caller, accountId);
    expect((await exchangeFor(caller, appId, install, share.share)).status).toBe(200);
    const state = await send(caller, "GET", "/v2/admin/split-keys");
    expect(state.body.migration.ios_apps).toEqual([expect.objectContaining({ active_shares: 0, exchanges_with_share: 0, exchanges_without_share: 1 })]);
  });
});

describe("turning split keys off after Finish", () => {
  it("needs the customer's word, removes every stored key, and works again once each is entered again", async () => {
    const { accountId, caller } = await person();
    const connection = await openaiConnection(caller);
    const cloudflare = await openaiConnection(caller, { secret: SECRET, cloudflareGateway: { accountId: "cfacct", gatewayId: "gw1", token: CF_TOKEN } });
    const app = await keyApp(caller, connection.slug);
    await turnOn(caller, accountId);
    fetchSpy.mockImplementation(() => Promise.resolve(answered()));
    expect((await chat(app.appId, connection.slug, app.key)).status).toBe(200);
    expect((await send(caller, "POST", "/v2/admin/split-keys/finish", { unenrolled_api_keys: [] })).status).toBe(200);

    // Without its word, nothing is removed.
    expect(await send(caller, "POST", "/v2/admin/split-keys/turn-off", {})).toMatchObject({ status: 400, body: { error: { code: "invalid_request" } } });
    expect((await send(caller, "GET", "/v2/admin/split-keys")).body.mode).toBe("on");

    const off = await send(caller, "POST", "/v2/admin/split-keys/turn-off", { remove_provider_keys: true });
    expect(off).toMatchObject({ status: 200, body: { mode: "off", root_public_key: null, passkeys: [], migration: null } });
    expect(await moveRows(accountId)).toEqual({ root: 0, rootCopies: 0, aside: 0, progress: 0, slots: 0, passkeys: 0 });
    // The keys and tokens only the root opened are gone, each marked to be entered again; the Cloudflare gateway stays.
    expect((await connectionRow(connection.id)).secret_blob).toBe("");
    const row = await connectionRow(cloudflare.id);
    expect(row.secret_blob).toBe("");
    expect(JSON.parse(row.cloudflare_gateway_json!)).toMatchObject({ account_id: "cfacct", gateway_id: "gw1", token_blob: "" });

    // Requests fail with the plain missing-key refusal, and nothing is sent.
    clearCaches();
    const calls = fetchSpy.mock.calls.length;
    const refused = await chat(app.appId, connection.slug, app.key);
    expect(refused.status).toBe(502);
    expect(await refused.json()).toMatchObject({ error: { code: "provider_unavailable", message: "Provider credential is missing" } });
    expect(fetchSpy.mock.calls.length).toBe(calls);

    // Entered again, the key is sealed as with split keys off, and the same app key is served.
    const current = await send(caller, "GET", `/v2/admin/providers/${connection.id}`);
    const saved = await send(caller, "PUT", `/v2/admin/providers/${connection.id}`, { revision: current.body.provider.revision, secret: SECRET });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(isSplit(await open(TEST_VAULT_ENV, "providerKey", keyIdentity(accountId, connection.id), (await connectionRow(connection.id)).secret_blob))).toBe(false);
    clearCaches();
    expect((await chat(app.appId, connection.slug, app.key)).status).toBe(200);
    expect(sentKey()).toBe(`Bearer ${SECRET}`);

    // A connection that had a key and a token: its token alone never sends it to keys stored in Cloudflare.
    const cfApp = await keyApp(caller, cloudflare.slug);
    const cfRevision = async () => (await send(caller, "GET", `/v2/admin/providers/${cloudflare.id}`)).body.provider.revision as number;
    const tokenOnly = await send(caller, "PUT", `/v2/admin/providers/${cloudflare.id}`, {
      revision: await cfRevision(),
      cloudflareGateway: { accountId: "cfacct", gatewayId: "gw1", token: CF_TOKEN },
    });
    expect(tokenOnly.status, JSON.stringify(tokenOnly.body)).toBe(200);
    clearCaches();
    const before = fetchSpy.mock.calls.length;
    const stillRefused = await chat(cfApp.appId, cloudflare.slug, cfApp.key);
    expect(stillRefused.status).toBe(502);
    expect(await stillRefused.json()).toMatchObject({ error: { code: "provider_unavailable", message: "Provider credential is missing" } });
    expect(fetchSpy.mock.calls.length).toBe(before);
    // Saying so in so many words, the customer chooses the keys stored in Cloudflare.
    expect((await send(caller, "PUT", `/v2/admin/providers/${cloudflare.id}`, { revision: await cfRevision(), secret: null })).status).toBe(200);
    clearCaches();
    expect((await chat(cfApp.appId, cloudflare.slug, cfApp.key)).status).toBe(200);
    expect(new Headers(fetchSpy.mock.calls.at(-1)![1]?.headers).get("cf-aig-authorization")).toBe(`Bearer ${CF_TOKEN}`);
    expect(sentKey()).toBeNull();
  });
});
