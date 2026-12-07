/**
 * Split keys, phase 4a (plan step 8j): moving an account between modes, on
 * the server. Preparing with the first passkey (the root made in the vault
 * and sealed only to it); the preparation (`migrating`), in which every
 * credential keeps working, an old app key never gets a keyslot, and new
 * keys and shares are made in the browser; the progress numbers; turning on
 * (Finish), which seals every stored key to the root and revokes the keys
 * the warning listed; and turning off before that.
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
import { setVaultForTests, type VaultClient } from "../src/vault/client.ts";
import { sealedForWrite } from "../src/vault/split-keys.ts";
import { publicKeyOf } from "../vault/src/hpke.js";
import { forgetOpenedKeys } from "../vault/src/keys.js";
import { additionalData, open, secretContext } from "../vault/src/seal.js";
import { isSplit, openSecretWithRoot, toBase64Url } from "../vault/src/split.js";
import { clearCaches, LOAD_MANAGEMENT_TIMEOUT_MS, loadManagement, registerTestInstall, seedHuman, seedManagementKey, testAssertion } from "./helpers.ts";
import { localVault, TEST_VAULT_ENV } from "./local-vault.ts";
import { newAppKey, newShare, passkeyKeyPair, unlockWithPasskey } from "./split-keys-browser.ts";
import { enableSplitKeys } from "./split-keys.ts";

beforeAll(loadManagement, LOAD_MANAGEMENT_TIMEOUT_MS);

const ORIGIN = "https://gateway.test";
const SECRET = "sk-split-modes-0123456789";
const CF_TOKEN = "cf-split-modes-token-0123456789";

let fetchSpy: MockInstance<typeof fetch>;
let errors: MockInstance<typeof console.error>;

beforeEach(() => {
  clearCaches();
  forgetOpenedKeys();
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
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
    // A row with mode `off` only remembers that split keys were turned off: it holds no key.
    root: await count("SELECT COUNT(*) AS n FROM account_key_root WHERE account_id = ? AND mode <> 'off'", accountId),
    preparing: await count("SELECT COUNT(*) AS n FROM account_key_root WHERE account_id = ? AND migration_json IS NOT NULL", accountId),
    slots: await count("SELECT COUNT(*) AS n FROM key_slot WHERE account_id = ?", accountId),
    passkeys: await count("SELECT COUNT(*) AS n FROM account_passkey WHERE account_id = ?", accountId),
  };
}

describe("split keys off: nothing changes", () => {
  it("reports no move, refuses Finish, and remembers a turn-off", async () => {
    const { caller } = await person();
    const state = await send(caller, "GET", "/v2/admin/split-keys");
    expect(state).toMatchObject({ status: 200, body: { mode: "off", migration: null } });
    expect(state.body).not.toHaveProperty("on_by_default");
    expect(state.body).not.toHaveProperty("turned_off_at");
    expect(await send(caller, "POST", "/v2/admin/split-keys/finish", { unenrolled_api_keys: [] })).toMatchObject({ status: 409, body: { error: { code: "split_keys_off" } } });
    // Turned off without ever being set up: only the choice is written, so the console stops offering them.
    const off = await send(caller, "POST", "/v2/admin/split-keys/turn-off", {});
    expect(off).toMatchObject({ status: 200, body: { mode: "off", root_public_key: null, passkeys: [], turned_off_at: expect.any(String) } });
    expect(await send(caller, "POST", "/v2/admin/split-keys/turn-off", {})).toMatchObject({ status: 409, body: { error: { code: "split_keys_off" } } });
  });

  it("serves an app key as before and makes no keyslot for it", async () => {
    const { accountId, caller } = await person();
    const connection = await openaiConnection(caller);
    const app = await keyApp(caller, connection.slug);
    fetchSpy.mockImplementation(() => Promise.resolve(answered()));
    expect((await chat(app.appId, connection.slug, app.key)).status).toBe(200);
    expect(sentKey()).toBe(`Bearer ${SECRET}`);
    expect(await moveRows(accountId)).toEqual({ root: 0, preparing: 0, slots: 0, passkeys: 0 });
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
  it("makes the root in the vault, which the first passkey opens, and leaves every stored key as it is", async () => {
    const { accountId, caller } = await person();
    const connection = await openaiConnection(caller);
    const before = await connectionRow(connection.id);
    const { state, root, passkeyId } = await turnOn(caller, accountId);

    expect(state).toMatchObject({
      mode: "migrating",
      root_public_key: expect.stringMatching(/^[A-Za-z0-9_-]{1622}$/u),
      passkeys: [{ id: passkeyId, name: "My laptop" }],
      migration: { api_keys: { active: 0, enrolled: 0 }, unenrolled_api_keys: [], ios_apps: [] },
    });
    // The passkey's keyslot holds the root whose public key the account shows.
    expect(toBase64Url(await publicKeyOf(root))).toBe(state.root_public_key);
    expect(state.migration).toMatchObject({ server_apps: [], stored_keys: 1 });

    // The keys the KEK alone opens stay in place, so every request keeps working.
    expect((await connectionRow(connection.id)).secret_blob).toBe(before.secret_blob);
    expect(await open(TEST_VAULT_ENV, "providerKey", keyIdentity(accountId, connection.id), before.secret_blob)).toBe(SECRET);

    // No copy of the root is kept: the account keeps only when it started, its root's public keys and the
    // passkey's keyslot, which opens only with the passkey.
    const stored = await first<{ migration_json: string }>("SELECT migration_json FROM account_key_root WHERE account_id = ?", accountId);
    expect(Object.keys(JSON.parse(stored!.migration_json))).toEqual(["started_at"]);
    expect(await count("SELECT COUNT(*) AS n FROM key_slot WHERE account_id = ?", accountId)).toBe(1);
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
    // All zeros is shaped like a key, but X25519 refuses its X25519 half: nothing sealed to it would hold.
    const zero = await send(other.caller, "POST", "/v2/admin/split-keys/turn-on", { passkey: { ...(await newPasskey()).body, public_key: "A".repeat(1622) } });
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

describe("while preparing for split keys", () => {
  it("serves every key as before, and never gives an old app key a keyslot", async () => {
    const { accountId, caller } = await person();
    const connection = await openaiConnection(caller);
    const used = await keyApp(caller, connection.slug);
    const unused = await keyApp(caller, connection.slug);
    await turnOn(caller, accountId);

    fetchSpy.mockImplementation(() => Promise.resolve(answered()));
    for (let index = 0; index < 2; index += 1) {
      expect((await chat(used.appId, connection.slug, used.key)).status).toBe(200);
      expect(sentKey()).toBe(`Bearer ${SECRET}`);
    }
    // Only the passkey's keyslot: an old key is replaced, never moved.
    expect(await count("SELECT COUNT(*) AS n FROM key_slot WHERE account_id = ? AND credential_kind = 'api_key'", accountId)).toBe(0);

    const state = await send(caller, "GET", "/v2/admin/split-keys");
    expect(state.body.migration).toMatchObject({
      api_keys: { active: 2, enrolled: 0 },
      server_apps: [
        { app_id: expect.any(String), ready_keys: 0, ready_key_last_used_at: null },
        { app_id: expect.any(String), ready_keys: 0, ready_key_last_used_at: null },
      ],
    });
    const listed = new Map(state.body.migration.unenrolled_api_keys.map((key: { id: string }) => [key.id, key]));
    expect(listed.get(used.keyId)).toMatchObject({ app_id: used.appId, key_prefix: used.key.slice(0, 12), last_used_at: expect.any(String) });
    expect(listed.get(unused.keyId)).toMatchObject({ app_id: unused.appId, last_used_at: null });
  });

  it("serves a new key made in the browser beside the old one, and shows the app's new key in use", async () => {
    const { accountId, caller } = await person();
    const connection = await openaiConnection(caller);
    const old = await keyApp(caller, connection.slug);
    const { root } = await turnOn(caller, accountId);
    const replacement = await newAppKey(root, accountId, { appId: old.appId });
    expect((await send(caller, "POST", `/v2/admin/apps/${old.appId}/keys/sealed`, replacement.body)).status).toBe(201);

    const ready = async () => (await send(caller, "GET", "/v2/admin/split-keys")).body.migration;
    expect(await ready()).toMatchObject({ api_keys: { active: 2, enrolled: 1 }, server_apps: [{ app_id: old.appId, ready_keys: 1, ready_key_last_used_at: null }] });

    fetchSpy.mockImplementation(() => Promise.resolve(answered()));
    expect((await chat(old.appId, connection.slug, old.key)).status).toBe(200);
    expect((await chat(old.appId, connection.slug, replacement.key)).status).toBe(200);
    expect(sentKey()).toBe(`Bearer ${SECRET}`);
    expect(await ready()).toMatchObject({
      server_apps: [{ app_id: old.appId, ready_keys: 1, ready_key_last_used_at: expect.any(String) }],
      unenrolled_api_keys: [{ id: old.keyId }],
    });

    // Revoking the old key leaves the app with nothing to replace.
    expect((await send(caller, "POST", `/v2/admin/apps/${old.appId}/keys/${old.keyId}/revoke`)).status).toBe(200);
    expect(await ready()).toMatchObject({ api_keys: { active: 1, enrolled: 1 }, unenrolled_api_keys: [] });
  });

  it("lets an app at a one-key plan get its replacement while the old key still works", async () => {
    const { accountId, caller } = await person();
    const connection = await openaiConnection(caller);
    const old = await keyApp(caller, connection.slug);
    const { root } = await turnOn(caller, accountId);
    const oneKeyPlan = {
      ...env,
      BILLING: { getTenantAccess: async () => ({ plan: { planKey: "p", planName: "P", isDefault: true, limits: { maxActiveKeysPerApp: 1 } }, subscription: null }) },
    } as unknown as Env;
    const replacement = await newAppKey(root, accountId, { appId: old.appId });
    expect((await send(caller, "POST", `/v2/admin/apps/${old.appId}/keys/sealed`, replacement.body, oneKeyPlan)).status).toBe(201);
    // Keys with a keyslot still count against the plan.
    const another = await newAppKey(root, accountId, { appId: old.appId });
    expect(await send(caller, "POST", `/v2/admin/apps/${old.appId}/keys/sealed`, another.body, oneKeyPlan)).toMatchObject({
      status: 409,
      body: { error: { code: "billing_plan_limit_reached" } },
    });

    // Turned off, the new key keeps working without its keyslot. Preparing again gives no second replacement.
    expect((await send(caller, "POST", "/v2/admin/split-keys/turn-off", {})).status).toBe(200);
    const again = await turnOn(caller, accountId);
    const third = await newAppKey(again.root, accountId, { appId: old.appId });
    expect(await send(caller, "POST", `/v2/admin/apps/${old.appId}/keys/sealed`, third.body, oneKeyPlan)).toMatchObject({
      status: 409,
      body: { error: { code: "billing_plan_limit_reached" } },
    });
  });

  it("counts the stored keys turning on seals: provider keys and Cloudflare tokens", async () => {
    const { accountId, caller } = await person();
    await openaiConnection(caller);
    await openaiConnection(caller, { secret: SECRET, cloudflareGateway: { accountId: "cfacct", gatewayId: "gw1", token: CF_TOKEN } });
    const { state } = await turnOn(caller, accountId);
    expect(state.migration.stored_keys).toBe(3);
  });

  it("carries an iOS share that opens in the token, leaves any other out, and refuses no exchange", async () => {
    const { accountId, caller } = await person();
    const created = await send(caller, "POST", "/v2/admin/apps", { name: "iOS app", config: attestConfig });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    const appId = created.body.app.id as string;
    const { root } = await turnOn(caller, accountId);
    const share = await newShare(root, accountId, { appId });
    expect((await send(caller, "POST", `/v2/admin/apps/${appId}/keys/sealed`, share.body)).status).toBe(201);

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
        ...(keyShare === undefined ? {} : { publishable_key: keyShare }),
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
    expect(state.body.migration.ios_apps).toEqual([{ app_id: appId, name: "iOS app", active_keys: 1, key_last_used_at: expect.any(String) }]);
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

  it("makes an app with no first key when the console asks, so its first key is made in the browser with its keyslot", async () => {
    const { accountId, caller } = await person();
    const connection = await openaiConnection(caller);
    const { root } = await turnOn(caller, accountId);
    const created = await send(caller, "POST", "/v2/admin/apps", { name: "Console app", config: apiKeyConfig(connection.slug), without_first_key: true });
    expect(created.status, JSON.stringify(created.body)).toBe(201);
    expect(created.body.api_key).toBeNull();
    const appId = created.body.app.id as string;
    expect(await count("SELECT COUNT(*) AS n FROM app_key WHERE app_id = ?", appId)).toBe(0);

    const browserKey = await newAppKey(root, accountId, { appId });
    expect((await send(caller, "POST", `/v2/admin/apps/${appId}/keys/sealed`, browserKey.body)).status).toBe(201);
    const state = await send(caller, "GET", "/v2/admin/split-keys");
    expect(state.body.migration.unenrolled_api_keys).toEqual([]);
    fetchSpy.mockImplementation(() => Promise.resolve(answered()));
    expect((await chat(appId, connection.slug, browserKey.key)).status).toBe(200);
  });
});

describe("turning split keys on (Finish)", () => {
  it("puts the keys sealed to the root in place, deletes every KEK copy, and revokes the listed keys", async () => {
    const { accountId, caller } = await person();
    const connection = await openaiConnection(caller);
    const cloudflare = await openaiConnection(caller, { secret: SECRET, cloudflareGateway: { accountId: "cfacct", gatewayId: "gw1", token: CF_TOKEN } });
    const unenrolled = await keyApp(caller, connection.slug);
    const { root, state } = await turnOn(caller, accountId);
    // A key made in the browser while preparing, with its keyslot: it keeps working.
    const made = await newAppKey(root, accountId, { appId: unenrolled.appId });
    expect((await send(caller, "POST", `/v2/admin/apps/${unenrolled.appId}/keys/sealed`, made.body)).status).toBe(201);
    const enrolled = { appId: unenrolled.appId, key: made.key };
    // Saved while preparing, with the KEK alone: turning on seals it too.
    const later = await openaiConnection(caller);
    fetchSpy.mockImplementation(() => Promise.resolve(answered()));
    expect((await chat(enrolled.appId, connection.slug, enrolled.key)).status).toBe(200);

    // The warning lists the key with no keyslot; turning on refuses a list without it.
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

    // The keyslots and the passkey stay.
    expect(await moveRows(accountId)).toEqual({ root: 1, preparing: 0, slots: 2, passkeys: 1 });
    expect(await send(caller, "GET", "/v2/admin/split-keys")).toMatchObject({ body: { mode: "on", root_public_key: state.root_public_key, migration: null } });

    // The new key opens the keys with its keyslot; the revoked one is refused.
    clearCaches();
    expect((await chat(enrolled.appId, connection.slug, enrolled.key)).status).toBe(200);
    expect(sentKey()).toBe(`Bearer ${SECRET}`);
    expect((await chat(unenrolled.appId, connection.slug, unenrolled.key)).status).toBe(401);

    // Done once: again is refused.
    expect((await send(caller, "POST", "/v2/admin/split-keys/finish", { unenrolled_api_keys: [] })).status).toBe(409);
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
    const browserKey = await newAppKey(root, accountId, { appId: app.appId });
    const share = await newShare(root, accountId, { appId: attestApp });
    // Turned off and on again: a credential made with the first root is never stored under the second.
    expect((await send(caller, "POST", "/v2/admin/split-keys/turn-off", {})).status).toBe(200);
    await turnOn(caller, accountId);
    expect(await send(caller, "POST", `/v2/admin/apps/${app.appId}/keys/sealed`, browserKey.body)).toMatchObject({ status: 409, body: { error: { code: "conflict" } } });
    expect(await send(caller, "POST", `/v2/admin/apps/${attestApp}/keys/sealed`, share.body)).toMatchObject({ status: 409, body: { error: { code: "conflict" } } });
    expect(await count("SELECT COUNT(*) AS n FROM key_slot WHERE credential_id IN (?, ?)", browserKey.body.id, share.body.id)).toBe(0);
    expect(await count("SELECT COUNT(*) AS n FROM app_key WHERE id = ?", browserKey.body.id)).toBe(0);
  });

  it("refuses an iOS install with no share afterwards, and serves one with its share", async () => {
    const { accountId, caller } = await person();
    const appId = (await send(caller, "POST", "/v2/admin/apps", { name: "iOS app", config: attestConfig })).body.app.id as string;
    const { root } = await turnOn(caller, accountId);
    const share = await newShare(root, accountId, { appId });
    expect((await send(caller, "POST", `/v2/admin/apps/${appId}/keys/sealed`, share.body)).status).toBe(201);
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
        ...(keyShare === undefined ? {} : { publishable_key: keyShare }),
      });
    };
    expect((await exchange()).status).toBe(401);
    expect((await exchange(share.share)).status).toBe(200);
  });

  it("refuses, changing nothing, when a connection changes while it runs, and finishes when asked again", async () => {
    const { accountId, caller } = await person();
    const connection = await openaiConnection(caller);
    await turnOn(caller, accountId);
    // A save lands while Finish seals: nothing is written.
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
    expect(await send(caller, "POST", "/v2/admin/split-keys/finish", { unenrolled_api_keys: [] })).toMatchObject({ status: 409, body: { error: { code: "conflict" } } });
    expect((await first<{ mode: string }>("SELECT mode FROM account_key_root WHERE account_id = ?", accountId))?.mode).toBe("migrating");
    expect(isSplit(await open(TEST_VAULT_ENV, "providerKey", keyIdentity(accountId, later.id), (await connectionRow(later.id)).secret_blob))).toBe(false);
    expect(await send(caller, "POST", "/v2/admin/split-keys/finish", { unenrolled_api_keys: [] })).toMatchObject({ status: 200, body: { mode: "on" } });
    for (const id of [connection.id, later.id]) {
      expect(isSplit(await open(TEST_VAULT_ENV, "providerKey", keyIdentity(accountId, id), (await connectionRow(id)).secret_blob))).toBe(true);
    }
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

describe("a new connection sealed under one mode and written after it changed", () => {
  const CONSOLE = "https://console.gateway.test";

  /** The approval page's call: from the console's own origin, with nobody signed in. */
  async function page(path: string, body: unknown) {
    const ctx = createExecutionContext();
    const response = await worker.fetch(
      new Request(`${CONSOLE}${path}`, { method: "POST", headers: { "content-type": "application/json", origin: CONSOLE }, body: JSON.stringify(body) }),
      env,
      ctx,
    );
    const text = await response.text();
    await waitOnExecutionContext(ctx);
    return { status: response.status, text, body: (text ? JSON.parse(text) : null) as Record<string, any> };
  }

  /** Runs `change` once, right after the first key is sealed and before the connection is written. */
  function changeAfterSealing(change: () => Promise<unknown>) {
    const raced = { changed: false };
    setVaultForTests((environment) => {
      const local = localVault(environment);
      return {
        ...local,
        seal: async (...args: Parameters<VaultClient["seal"]>) => {
          const blob = await local.seal(...args);
          if (!raced.changed) {
            raced.changed = true;
            await change();
          }
          return blob;
        },
      };
    });
    return raced;
  }

  const CASES = [
    {
      name: "sealed with the KEK alone, then split keys turned on",
      before: async (_accountId: string) => undefined,
      change: (accountId: string) => enableSplitKeys(accountId),
    },
    {
      name: "sealed to the root, then split keys turned off",
      before: (accountId: string) => enableSplitKeys(accountId),
      change: (accountId: string) => env.DB.prepare("DELETE FROM account_key_root WHERE account_id = ?").bind(accountId).run(),
    },
  ];

  describe.each(CASES)("$name", ({ before, change }) => {
    it("refuses a direct create, adds nothing, and adds it when sent again", async () => {
      const { accountId, caller } = await person();
      await before(accountId);
      const request = { type: "openai", name: "OpenAI", slug: "raced", secret: SECRET };
      const raced = changeAfterSealing(() => change(accountId));
      const refused = await send(caller, "POST", "/v2/admin/providers", request);
      expect(raced.changed).toBe(true);
      expect(refused).toMatchObject({ status: 409, body: { error: { code: "conflict" } } });
      expect(JSON.stringify(refused.body)).not.toContain(SECRET);
      expect((await send(caller, "GET", "/v2/admin/providers")).body.providers).toEqual([]);

      setVaultForTests(localVault);
      expect((await send(caller, "POST", "/v2/admin/providers", request)).status).toBe(201);
    });

    it("refuses an approval, adds nothing, keeps the step open, and adds it when approved again", async () => {
      const { accountId, caller } = await person();
      await before(accountId);
      const opened = await send(caller, "POST", "/v2/admin/provider-handoffs", { type: "openai", name: "OpenAI", slug: "raced" });
      expect(opened.status, JSON.stringify(opened.body)).toBe(201);
      const submit = { proof: new URL(opened.body.url).hash.slice(1), secret: SECRET };
      const raced = changeAfterSealing(() => change(accountId));
      const refused = await page(`/v2/console/handoffs/${opened.body.id}/submit`, submit);
      expect(raced.changed).toBe(true);
      expect(refused.status, refused.text).toBe(409);
      expect(refused.body.error.code).toBe("conflict");
      expect(refused.text).not.toContain(SECRET);
      expect((await send(caller, "GET", "/v2/admin/providers")).body.providers).toEqual([]);
      const operation = await send(caller, "GET", `/v2/admin/operations/${opened.body.id}`);
      expect(operation.body.state).toBe("pending");
      expect(operation.body.result).toBeUndefined();

      setVaultForTests(localVault);
      expect((await page(`/v2/console/handoffs/${opened.body.id}/submit`, submit)).body).toEqual({ state: "completed" });
      expect((await send(caller, "GET", "/v2/admin/providers")).body.providers).toHaveLength(1);
    });
  });
});

describe("turning split keys off before Finish", () => {
  it("deletes the root, its copy and everything made for it, and every key keeps working", async () => {
    const { accountId, caller } = await person();
    const connection = await openaiConnection(caller);
    const app = await keyApp(caller, connection.slug);
    const attestApp = (await send(caller, "POST", "/v2/admin/apps", { name: "iOS app", config: attestConfig })).body.app.id as string;
    const { root } = await turnOn(caller, accountId);
    const browserKey = await newAppKey(root, accountId, { appId: app.appId });
    expect((await send(caller, "POST", `/v2/admin/apps/${app.appId}/keys/sealed`, browserKey.body)).status).toBe(201);
    const share = await newShare(root, accountId, { appId: attestApp });
    expect((await send(caller, "POST", `/v2/admin/apps/${attestApp}/keys/sealed`, share.body)).status).toBe(201);
    fetchSpy.mockImplementation(() => Promise.resolve(answered()));
    expect((await chat(app.appId, connection.slug, app.key)).status).toBe(200);
    const before = await connectionRow(connection.id);

    const off = await send(caller, "POST", "/v2/admin/split-keys/turn-off", {});
    expect(off).toMatchObject({ status: 200, body: { mode: "off", root_public_key: null, passkeys: [], migration: null, turned_off_at: expect.any(String) } });
    expect(await moveRows(accountId)).toEqual({ root: 0, preparing: 0, slots: 0, passkeys: 0 });
    // What stays is only the choice: no key of any kind.
    expect(await first("SELECT public_key, signing_public_key, migration_json FROM account_key_root WHERE account_id = ?", accountId)).toEqual({
      public_key: "",
      signing_public_key: null,
      migration_json: null,
    });
    expect(await count("SELECT COUNT(*) AS n FROM app_key_share WHERE id = ?", share.body.id)).toBe(0);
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
async function exchangeFor(caller: Caller, appId: string, install: Awaited<ReturnType<typeof registerTestInstall>>, keyShare?: string, environment: Env = env) {
  const challenge = await send(caller, "POST", `/v2/apps/${appId}/auth/challenge`, undefined, environment);
  install.counter += 1;
  const assertion = await testAssertion({
    privateKey: install.privateKey,
    counter: install.counter,
    clientDataHash: await sha256(assertionClientData(appId, challenge.body.challenge, install.keyId)),
  });
  return send(
    caller,
    "POST",
    `/v2/apps/${appId}/auth/token`,
    {
      key_id: install.keyId,
      challenge: challenge.body.challenge,
      assertion: assertion.toString("base64"),
      ...(keyShare === undefined ? {} : { publishable_key: keyShare }),
    },
    environment,
  );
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
    const share = await newShare(root, accountId, { appId });
    expect((await send(caller, "POST", `/v2/admin/apps/${appId}/keys/sealed`, share.body)).status).toBe(201);
    const install = await registerTestInstall(appId);
    const exchanged = await exchangeFor(caller, appId, install, share.share);
    expect(exchanged.status).toBe(200);
    const token = exchanged.body.access_token as string;
    expect(await me(appId, token)).toBe(200);
    if (finish) expect((await send(caller, "POST", "/v2/admin/split-keys/finish", { unenrolled_api_keys: [] })).status).toBe(200);
    // Revoked, the share's token is refused only with split keys on: while moving, nothing needs the share.
    expect((await send(caller, "POST", `/v2/admin/apps/${appId}/keys/${share.body.id}/revoke`)).status).toBe(200);
    clearCaches();
    expect(await me(appId, token)).toBe(finish ? 401 : 200);
    expect((await send(caller, "POST", "/v2/admin/split-keys/turn-off", { remove_provider_keys: true })).status).toBe(200);
    // From the moment split keys are off: nothing is remembered from the refusal just before.
    expect(await me(appId, token)).toBe(200);
    // Turned on again, the old share opens nothing: it is left out of the token, and the app has no share.
    await turnOn(caller, accountId);
    const again = await exchangeFor(caller, appId, install, share.share);
    expect(again.status).toBe(200);
    expect(JSON.parse(atob(again.body.access_token.split(".")[1].replaceAll("-", "+").replaceAll("_", "/"))).key_share).toBeUndefined();
    const state = await send(caller, "GET", "/v2/admin/split-keys");
    expect(state.body.migration.ios_apps).toEqual([expect.objectContaining({ active_keys: 0 })]);
  });
});

describe("turning split keys off after Finish", () => {
  it("needs the customer's word, removes every stored key, and works again once each is entered again", async () => {
    const { accountId, caller } = await person();
    const connection = await openaiConnection(caller);
    const cloudflare = await openaiConnection(caller, { secret: SECRET, cloudflareGateway: { accountId: "cfacct", gatewayId: "gw1", token: CF_TOKEN } });
    const app = await keyApp(caller, connection.slug);
    const { root } = await turnOn(caller, accountId);
    // The old key is replaced by one made in the browser, and revoked when split keys turn on.
    const made = await newAppKey(root, accountId, { appId: app.appId });
    expect((await send(caller, "POST", `/v2/admin/apps/${app.appId}/keys/sealed`, made.body)).status).toBe(201);
    const key = made.key;
    fetchSpy.mockImplementation(() => Promise.resolve(answered()));
    expect((await chat(app.appId, connection.slug, key)).status).toBe(200);
    expect((await send(caller, "POST", "/v2/admin/split-keys/finish", { unenrolled_api_keys: [app.keyId] })).status).toBe(200);

    // Without its word, nothing is removed.
    expect(await send(caller, "POST", "/v2/admin/split-keys/turn-off", {})).toMatchObject({ status: 400, body: { error: { code: "invalid_request" } } });
    expect((await send(caller, "GET", "/v2/admin/split-keys")).body.mode).toBe("on");

    const off = await send(caller, "POST", "/v2/admin/split-keys/turn-off", { remove_provider_keys: true });
    expect(off).toMatchObject({ status: 200, body: { mode: "off", root_public_key: null, passkeys: [], migration: null } });
    expect(await moveRows(accountId)).toEqual({ root: 0, preparing: 0, slots: 0, passkeys: 0 });
    // The keys and tokens only the root opened are gone; the Cloudflare gateway stays, with no token.
    expect((await connectionRow(connection.id)).secret_blob).toBeNull();
    const row = await connectionRow(cloudflare.id);
    expect(row.secret_blob).toBeNull();
    expect(JSON.parse(row.cloudflare_gateway_json!)).toMatchObject({ account_id: "cfacct", gateway_id: "gw1", token_blob: "" });

    // Requests fail with the plain missing-key refusal, and nothing is sent.
    clearCaches();
    const calls = fetchSpy.mock.calls.length;
    const refused = await chat(app.appId, connection.slug, key);
    expect(refused.status).toBe(502);
    expect(await refused.json()).toMatchObject({ error: { code: "provider_unavailable", message: "Provider credential is missing" } });
    expect(fetchSpy.mock.calls.length).toBe(calls);

    // Other edits to a connection without its key still work, and it stays without it.
    const renamed = await send(caller, "PUT", `/v2/admin/providers/${connection.id}`, {
      revision: (await send(caller, "GET", `/v2/admin/providers/${connection.id}`)).body.provider.revision,
      name: "Waiting for its key",
    });
    expect(renamed.status, JSON.stringify(renamed.body)).toBe(200);
    expect((await connectionRow(connection.id)).secret_blob).toBeNull();
    clearCaches();
    expect((await chat(app.appId, connection.slug, key)).status).toBe(502);

    // Entered again, the key is sealed as with split keys off, and the same app key is served.
    const current = await send(caller, "GET", `/v2/admin/providers/${connection.id}`);
    const saved = await send(caller, "PUT", `/v2/admin/providers/${connection.id}`, { revision: current.body.provider.revision, secret: SECRET });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    expect(isSplit(await open(TEST_VAULT_ENV, "providerKey", keyIdentity(accountId, connection.id), (await connectionRow(connection.id)).secret_blob))).toBe(false);
    clearCaches();
    expect((await chat(app.appId, connection.slug, key)).status).toBe(200);
    expect(sentKey()).toBe(`Bearer ${SECRET}`);

    // A connection that had a key and a token, with only its token entered again: the customer's own
    // gateway goes on with the keys stored in Cloudflare, and no provider key is sent.
    const cfApp = await keyApp(caller, cloudflare.slug);
    const tokenOnly = await send(caller, "PUT", `/v2/admin/providers/${cloudflare.id}`, {
      revision: (await send(caller, "GET", `/v2/admin/providers/${cloudflare.id}`)).body.provider.revision,
      cloudflareGateway: { accountId: "cfacct", gatewayId: "gw1", token: CF_TOKEN },
    });
    expect(tokenOnly.status, JSON.stringify(tokenOnly.body)).toBe(200);
    clearCaches();
    expect((await chat(cfApp.appId, cloudflare.slug, cfApp.key)).status).toBe(200);
    expect(new Headers(fetchSpy.mock.calls.at(-1)![1]?.headers).get("cf-aig-authorization")).toBe(`Bearer ${CF_TOKEN}`);
    expect(sentKey()).toBeNull();
  });
});

describe("split keys on by default", () => {
  /** A gateway where every account created from 2000 on has split keys on by default. */
  const byDefault = { ...env, SPLIT_KEYS_DEFAULT_FROM: "2000-01-01" } as Env;
  const as = (caller: Caller, method: string, path: string, body?: unknown) => send(caller, method, path, body, byDefault);

  it("leaves accounts created before the date, and every account without it, off", async () => {
    const { caller } = await person();
    const later = { ...env, SPLIT_KEYS_DEFAULT_FROM: "2999-01-01" } as Env;
    for (const environment of [env, later, { ...env, SPLIT_KEYS_DEFAULT_FROM: "not a date" } as Env]) {
      const state = await send(caller, "GET", "/v2/admin/split-keys", undefined, environment);
      expect(state.body.mode).toBe("off");
      expect(state.body).not.toHaveProperty("on_by_default");
    }
    const connection = await openaiConnection(caller);
    const app = await send(caller, "POST", "/v2/admin/apps", { name: "Old account app", config: apiKeyConfig(connection.slug) }, later);
    expect(app.status).toBe(201);
    expect(app.body.api_key).not.toBeNull();
  });

  it("makes no app key on the server, and refuses an iOS app without a share, until it is set up", async () => {
    const { accountId, caller } = await person();
    const state = await as(caller, "GET", "/v2/admin/split-keys");
    expect(state.body).toMatchObject({ mode: "off", on_by_default: true });
    expect(state.body).not.toHaveProperty("turned_off_at");
    const connection = await openaiConnection(caller);

    // An older client that asks for a first key is told to use the console; the console asks for none.
    expect(await as(caller, "POST", "/v2/admin/apps", { name: "Server app", config: apiKeyConfig(connection.slug) })).toMatchObject({
      status: 409,
      body: { error: { code: "split_keys_unsupported", data: { reason: "first_key" } } },
    });
    const app = await as(caller, "POST", "/v2/admin/apps", { name: "Server app", config: apiKeyConfig(connection.slug), without_first_key: true });
    expect(app).toMatchObject({ status: 201, body: { api_key: null, make_key_at: expect.any(String) } });
    const appId = app.body.app.id as string;
    expect(await as(caller, "POST", `/v2/admin/apps/${appId}/keys`, { name: "Second" })).toMatchObject({
      status: 409,
      body: { error: { code: "split_keys_unsupported", data: { reason: "app_key" } } },
    });

    const iosApp = (await as(caller, "POST", "/v2/admin/apps", { name: "iOS app", config: tokenAttestConfig })).body.app.id as string;
    const install = await registerTestInstall(iosApp);
    expect(await exchangeFor(caller, iosApp, install, undefined, byDefault)).toMatchObject({ status: 401, body: { error: { code: "auth_required" } } });

    // The console's first key: prepare with a passkey and turn on at once, then make the key with the root.
    const { root } = await turnOn(caller, accountId);
    expect(await as(caller, "POST", "/v2/admin/split-keys/finish", { unenrolled_api_keys: [] })).toMatchObject({ status: 200, body: { mode: "on", revoked_api_keys: [] } });
    const key = await newAppKey(root, accountId, { appId });
    expect((await as(caller, "POST", `/v2/admin/apps/${appId}/keys/sealed`, key.body)).status).toBe(201);
    fetchSpy.mockImplementation(() => Promise.resolve(answered()));
    expect((await chat(appId, connection.slug, key.key)).status).toBe(200);
    expect(sentKey()).toBe(`Bearer ${SECRET}`);

    const share = await newShare(root, accountId, { appId: iosApp });
    expect((await as(caller, "POST", `/v2/admin/apps/${iosApp}/keys/sealed`, share.body)).status).toBe(201);
    expect((await exchangeFor(caller, iosApp, install, share.share, byDefault)).status).toBe(200);
    expect((await as(caller, "GET", "/v2/admin/split-keys")).body).not.toHaveProperty("on_by_default");
  });

  it("turns off on request, and the gateway makes keys again", async () => {
    const { accountId, caller } = await person();
    const off = await as(caller, "POST", "/v2/admin/split-keys/turn-off", {});
    expect(off).toMatchObject({ status: 200, body: { mode: "off", turned_off_at: expect.any(String) } });
    expect(off.body).not.toHaveProperty("on_by_default");

    const connection = await openaiConnection(caller);
    const app = await as(caller, "POST", "/v2/admin/apps", { name: "Server app", config: apiKeyConfig(connection.slug) });
    expect(app.status, JSON.stringify(app.body)).toBe(201);
    fetchSpy.mockImplementation(() => Promise.resolve(answered()));
    expect((await chat(app.body.app.id, connection.slug, app.body.api_key.key)).status).toBe(200);
    const iosApp = (await as(caller, "POST", "/v2/admin/apps", { name: "iOS app", config: tokenAttestConfig })).body.app.id as string;
    expect((await exchangeFor(caller, iosApp, await registerTestInstall(iosApp), undefined, byDefault)).status).toBe(200);

    // Changing their mind: preparing writes over the remembered choice.
    const again = await turnOn(caller, accountId);
    expect(again.state).toMatchObject({ mode: "migrating" });
    expect(again.state).not.toHaveProperty("turned_off_at");
  });
});
