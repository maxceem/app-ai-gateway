/**
 * Split keys, phase 5a (plan step 8j): the edges, on the server and in the
 * vault. Root-made tags written wherever a keyslot is made; more passkeys and
 * team members, added by someone who can already unlock; removing a passkey
 * but never the last one; the list of credentials a rotation re-seals to;
 * and rotating the root, which keeps only credentials with a valid tag,
 * revokes or removes the rest, and removes the stored provider keys, to be
 * entered again (owner, 2026-11-29).
 *
 * Each test acts in an account of its own. The ones that need a root run
 * while the account moves to split keys and once Finish has run, so both
 * modes with a root run here; the first block runs with split keys off. The
 * browser's part is played by `./split-keys-browser.ts`, with the vault's own
 * crypto.
 */
import { env } from "cloudflare:workers";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index.ts";
import { forgetEnrollments } from "../src/client-auth/key-enroll.ts";
import { hashApiKey } from "../src/client-auth/api-keys.ts";
import { setVaultForTests } from "../src/vault/client.ts";
import { publicKeyOf } from "../vault/src/hpke.js";
import { forgetOpenedKeys } from "../vault/src/keys.js";
import { credentialPublicKey, newRoot, toBase64Url } from "../vault/src/split.js";
import { rootSigningKey, signRotation, signingPublicKey, tagMatches } from "../vault/src/tag.js";
import { clearCaches, LOAD_MANAGEMENT_TIMEOUT_MS, loadManagement, seedHuman, seedManagementKey } from "./helpers.ts";
import { localVault } from "./local-vault.ts";
import { newAppKey, newShare, passkeyKeyPair, sealRoot, signTag, unlockWithPasskey } from "./split-keys-browser.ts";

beforeAll(loadManagement, LOAD_MANAGEMENT_TIMEOUT_MS);

const ORIGIN = "https://gateway.test";
const SECRET = "sk-split-edges-0123456789";

beforeEach(() => {
  clearCaches();
  forgetOpenedKeys();
  forgetEnrollments();
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
});

afterEach(() => {
  setVaultForTests(localVault);
  vi.restoreAllMocks();
});

/** A management key, or a person in the console; `account` names the account a console tab acts in, for a team member. */
type Caller = { cookie: string; account?: string } | { key: string };

async function send(caller: Caller, method: string, path: string, body?: unknown) {
  const headers = new Headers({ "content-type": "application/json" });
  if ("key" in caller) headers.set("authorization", `Bearer ${caller.key}`);
  else {
    headers.set("cookie", caller.cookie);
    headers.set("x-console-request", "1");
    if (caller.account !== undefined) headers.set("x-account-id", caller.account);
  }
  const ctx = createExecutionContext();
  const response = await worker.fetch(new Request(`${ORIGIN}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }), env, ctx);
  const text = await response.text();
  await waitOnExecutionContext(ctx);
  return { status: response.status, body: (text ? JSON.parse(text) : null) as Record<string, any> };
}

const first = <T>(sql: string, ...binds: unknown[]) => env.DB.prepare(sql).bind(...binds).first<T>();

const BASE36 = "0123456789abcdefghijklmnopqrstuvwxyz";
const passkeyIdOf = () => `psk_${Array.from(crypto.getRandomValues(new Uint8Array(20)), (byte) => BASE36[byte % 36]).join("")}`;

/** A passkey as a browser registers it: its PRF output stays here. */
async function browserPasskey(name = "My laptop") {
  const prf = crypto.getRandomValues(new Uint8Array(32));
  return {
    prf,
    body: { credential_id: toBase64Url(crypto.getRandomValues(new Uint8Array(20))), name, public_key: toBase64Url((await passkeyKeyPair(prf)).publicKey) },
  };
}

/** Unlocks the root with a passkey, as the console does. */
async function unlock(caller: Caller, accountId: string, passkeyId: string, prf: Uint8Array) {
  const unlocked = await send(caller, "POST", `/v2/admin/split-keys/passkeys/${passkeyId}/unlock`);
  expect(unlocked.status, JSON.stringify(unlocked.body)).toBe(200);
  return unlockWithPasskey(prf, unlocked.body.sealed_root, accountId, passkeyId);
}

type Mode = "migrating" | "on";

/**
 * A person in an account of their own with split keys moving or on, turned
 * on through the API with a first passkey, and its root unlocked with it.
 */
async function splitAccount(mode: Mode) {
  const human = await seedHuman();
  const caller: Caller = { cookie: human.cookie };
  const passkey = await browserPasskey();
  const turned = await send(caller, "POST", "/v2/admin/split-keys/turn-on", { passkey: passkey.body });
  expect(turned.status, JSON.stringify(turned.body)).toBe(200);
  const passkeyId = turned.body.passkeys[0].id as string;
  if (mode === "on") {
    const finished = await send(caller, "POST", "/v2/admin/split-keys/finish", { unenrolled_api_keys: [] });
    expect(finished.status, JSON.stringify(finished.body)).toBe(200);
  }
  const root = await unlock(caller, human.accountId, passkeyId, passkey.prf);
  return { accountId: human.accountId, userId: human.userId, caller, root, passkey, passkeyId };
}

/** A new passkey as a browser holding `root` adds it: the root sealed to it, with its tag. */
async function passkeyAdd(root: Uint8Array, accountId: string, name = "Second device", signWith: Uint8Array = root) {
  const passkey = await browserPasskey(name);
  const id = passkeyIdOf();
  return {
    id,
    prf: passkey.prf,
    body: {
      id,
      ...passkey.body,
      sealed_root: await sealRoot(root, passkey.body.public_key, accountId, id, "passkey"),
      tag: await signTag(signWith, accountId, id, "passkey", passkey.body.public_key),
      root_public_key: toBase64Url(await publicKeyOf(root)),
    },
  };
}

async function addPasskey(caller: Caller, accountId: string, root: Uint8Array, name?: string) {
  const made = await passkeyAdd(root, accountId, name);
  const added = await send(caller, "POST", "/v2/admin/split-keys/passkeys", made.body);
  expect(added.status, JSON.stringify(added.body)).toBe(201);
  return made;
}

const apiKeyConfig = { authentication: { type: "api_key", end_user: { source: "none" } }, routing: { providers: {} } };
const attestConfig = {
  authentication: { type: "apple_app_attest", end_user: { source: "app_install" }, app_attest: { team_id: "AAAAAAAAAA", bundle_id: "com.example.app" } },
  routing: { providers: {} },
};

/**
 * A key stored without a tag, as the console sent one before phase 5b: made
 * with its tag, which the server now needs, then the tag cleared in the
 * stored data. A rotation leaves such a key out.
 */
async function untaggedKey(caller: Caller, root: Uint8Array, accountId: string, appId: string) {
  const made = await newAppKey(root, accountId, { appId });
  expect((await send(caller, "POST", `/v2/admin/apps/${appId}/keys/sealed`, made.body)).status).toBe(201);
  await env.DB.prepare("UPDATE key_slot SET tag = NULL WHERE credential_id = ?").bind(made.body.id).run();
  return made;
}

async function keylessApp(caller: Caller, config: unknown = apiKeyConfig) {
  const created = await send(caller, "POST", "/v2/admin/apps", { name: "Edge app", config, without_first_key: true });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  return created.body.app.id as string;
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
  const body = await response.text();
  await waitOnExecutionContext(ctx);
  return { status: response.status, body };
}

const answered = () => Response.json({ id: "chatcmpl-1", choices: [], usage: { prompt_tokens: 1, completion_tokens: 1 } });

describe("split keys off: nothing new is reachable", () => {
  it("reports no signing key, and refuses every new operation", async () => {
    const human = await seedHuman();
    const caller: Caller = { cookie: human.cookie };
    const state = await send(caller, "GET", "/v2/admin/split-keys");
    expect(state.body).toMatchObject({ mode: "off", passkeys: [], signing_public_key: null });
    const fake = (await newRoot()).privateKey;
    expect(await send(caller, "POST", "/v2/admin/split-keys/passkeys", (await passkeyAdd(fake, human.accountId)).body)).toMatchObject({
      status: 409,
      body: { error: { code: "split_keys_off" } },
    });
    expect((await send(caller, "DELETE", "/v2/admin/split-keys/passkeys/psk_aaaaaaaaaaaaaaaaaaaa")).status).toBe(404);
    expect(await send(caller, "GET", "/v2/admin/split-keys/credentials")).toMatchObject({ status: 409, body: { error: { code: "split_keys_off" } } });
    expect(await first("SELECT COUNT(*) AS n FROM account_passkey WHERE account_id = ?", human.accountId)).toEqual({ n: 0 });
  });

  it("lets only a person signed in to the console reach them", async () => {
    const human = await seedHuman();
    const key: Caller = { key: await seedManagementKey({ accountId: human.accountId, userId: human.userId }) };
    for (const [method, path, body] of [
      ["POST", "/v2/admin/split-keys/passkeys", (await passkeyAdd((await newRoot()).privateKey, human.accountId)).body],
      ["DELETE", "/v2/admin/split-keys/passkeys/psk_aaaaaaaaaaaaaaaaaaaa", undefined],
      ["GET", "/v2/admin/split-keys/credentials", undefined],
    ] as const) {
      expect(await send(key, method, path, body), path).toMatchObject({ status: 403, body: { error: { code: "session_required" } } });
    }
  });
});

describe("root-made tags", () => {
  it("are written at turn-on and at enrollment, and check out with the signing key the root gives", async () => {
    const { accountId, caller, root, passkey, passkeyId } = await splitAccount("migrating");
    const stored = (await first<{ signing_public_key: string }>("SELECT signing_public_key FROM account_key_root WHERE account_id = ?", accountId))!;
    expect(stored.signing_public_key).toBe(await signingPublicKey(root));
    expect((await send(caller, "GET", "/v2/admin/split-keys")).body.signing_public_key).toBe(stored.signing_public_key);
    const passkeySlot = (await first<{ tag: string }>("SELECT tag FROM key_slot WHERE credential_kind = 'passkey' AND credential_id = ?", passkeyId))!;
    expect(await tagMatches(stored.signing_public_key, passkeySlot.tag, accountId, passkeyId, "passkey", passkey.body.public_key)).toBe(true);

    // A server-made key used during the move gets its keyslot with a tag that names its app.
    const slug = `openai-${crypto.randomUUID().slice(0, 6)}`;
    expect((await send(caller, "POST", "/v2/admin/providers", { type: "openai", name: "OpenAI", slug, secret: SECRET })).status).toBe(201);
    const app = await send(caller, "POST", "/v2/admin/apps", {
      name: "Moving app",
      config: { ...apiKeyConfig, routing: { providers: { [slug]: { operations: ["openai.chat"] } } } },
    });
    expect(app.status, JSON.stringify(app.body)).toBe(201);
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => answered());
    expect((await chat(app.body.app.id, slug, app.body.api_key.key)).status).toBe(200);
    const enrolled = (await first<{ public_key: string; tag: string }>("SELECT public_key, tag FROM key_slot WHERE credential_kind = 'api_key' AND credential_id = ?", app.body.api_key.id))!;
    expect(await tagMatches(stored.signing_public_key, enrolled.tag, accountId, app.body.api_key.id, "api_key", enrolled.public_key, app.body.app.id)).toBe(true);
  });

  describe.each(["migrating", "on"] as const)("with split keys %s", (mode) => {
    it("stores a browser-made key or share with its tag, and refuses one whose tag doesn't check out or that has none", async () => {
      const { accountId, caller, root } = await splitAccount(mode);
      const keyApp = await keylessApp(caller);
      const iosApp = await keylessApp(caller, attestConfig);

      const key = await newAppKey(root, accountId, { appId: keyApp });
      expect((await send(caller, "POST", `/v2/admin/apps/${keyApp}/keys/sealed`, key.body)).status).toBe(201);
      const share = await newShare(root, accountId, { appId: iosApp });
      expect((await send(caller, "POST", `/v2/admin/apps/${iosApp}/key-shares`, share.body)).status).toBe(201);
      for (const [id, tag] of [
        [key.body.id, key.body.tag],
        [share.body.id, share.body.tag],
      ]) {
        expect((await first<{ tag: string }>("SELECT tag FROM key_slot WHERE credential_id = ?", id))?.tag).toBe(tag);
      }

      // A sign-in without the root can only make up a tag: signed by another root, or for another credential or app.
      const stranger = (await newRoot()).privateKey;
      const otherApp = await keylessApp(caller);
      const forged = await newAppKey(root, accountId);
      const forgedTags = [
        await signTag(stranger, accountId, forged.body.id, "api_key", forged.body.public_key, keyApp),
        await signTag(root, accountId, forged.body.id, "ios_share", forged.body.public_key, keyApp),
        await signTag(root, accountId, forged.body.id, "api_key", forged.body.public_key, otherApp),
        key.body.tag!,
      ];
      for (const tag of forgedTags) {
        expect(await send(caller, "POST", `/v2/admin/apps/${keyApp}/keys/sealed`, { ...forged.body, tag })).toMatchObject({
          status: 400,
          body: { error: { code: "invalid_request", message: expect.stringContaining("tag") } },
        });
      }
      const forgedShare = await newShare(root, accountId);
      expect(
        await send(caller, "POST", `/v2/admin/apps/${iosApp}/key-shares`, {
          ...forgedShare.body,
          tag: await signTag(stranger, accountId, forgedShare.body.id, "ios_share", forgedShare.body.public_key, iosApp),
        }),
      ).toMatchObject({ status: 400 });
      expect(await first("SELECT COUNT(*) AS n FROM key_slot WHERE credential_id IN (?, ?)", forged.body.id, forgedShare.body.id)).toEqual({ n: 0 });
      expect(await first("SELECT COUNT(*) AS n FROM app_key WHERE id = ?", forged.body.id)).toEqual({ n: 0 });

      // Without a tag, a key or share is refused (phase 5b): nothing is stored.
      const untagged = await newAppKey(root, accountId);
      expect(await send(caller, "POST", `/v2/admin/apps/${keyApp}/keys/sealed`, untagged.body)).toMatchObject({
        status: 400,
        body: { error: { code: "invalid_request", message: expect.stringMatching(/^tag: missing.*reload it and try again$/u) } },
      });
      const untaggedShare = await newShare(root, accountId);
      expect((await send(caller, "POST", `/v2/admin/apps/${iosApp}/key-shares`, untaggedShare.body)).status).toBe(400);
      expect(await first("SELECT COUNT(*) AS n FROM key_slot WHERE credential_id IN (?, ?)", untagged.body.id, untaggedShare.body.id)).toEqual({ n: 0 });
    });
  });
});

describe.each(["migrating", "on"] as const)("passkeys, with split keys %s", (mode) => {
  it("adds a passkey only with the account's root: for another device or a team member, it then unlocks the same root", async () => {
    const { accountId, caller, root } = await splitAccount(mode);
    // A team member, an admin of the account, at the side of someone who can unlock.
    const member = await seedHuman();
    await env.DB.prepare("INSERT INTO mgmt_organization_user (id, organization_id, user_id, role, status, joined_at) VALUES (?, ?, ?, 'admin', 'active', ?)")
      .bind(crypto.randomUUID(), accountId, member.userId, new Date().toISOString())
      .run();
    const memberCaller: Caller = { cookie: member.cookie, account: accountId };

    // Without the root, a sign-in can't add one: a tag it makes up is refused, and so is a root of its own.
    const stranger = (await newRoot()).privateKey;
    const forged = await passkeyAdd(root, accountId, "Forged", stranger);
    expect(await send(memberCaller, "POST", "/v2/admin/split-keys/passkeys", forged.body)).toMatchObject({ status: 400, body: { error: { code: "invalid_request" } } });
    expect(await send(memberCaller, "POST", "/v2/admin/split-keys/passkeys", (await passkeyAdd(stranger, accountId, "Own root")).body)).toMatchObject({
      status: 409,
      body: { error: { code: "conflict" } },
    });
    expect(await first("SELECT COUNT(*) AS n FROM account_passkey WHERE account_id = ?", accountId)).toEqual({ n: 1 });

    const theirs = await passkeyAdd(root, accountId, "Ana's phone");
    const added = await send(memberCaller, "POST", "/v2/admin/split-keys/passkeys", theirs.body);
    expect(added.status, JSON.stringify(added.body)).toBe(201);
    expect(added.body.passkeys.map((entry: { id: string }) => entry.id)).toContain(theirs.id);
    expect(await unlock(memberCaller, accountId, theirs.id, theirs.prf)).toEqual(root);
    const slot = (await first<{ tag: string }>("SELECT tag FROM key_slot WHERE credential_id = ?", theirs.id))!;
    expect(await tagMatches(added.body.signing_public_key, slot.tag, accountId, theirs.id, "passkey", theirs.body.public_key)).toBe(true);
    expect(await send(caller, "POST", "/v2/admin/split-keys/passkeys", theirs.body)).toMatchObject({
      status: 409,
      body: { error: { message: expect.stringContaining("registered already") } },
    });
  });

  it("never seals the root to a public key whose X25519 half X25519 refuses, even with a valid tag", async () => {
    const { accountId, caller, root } = await splitAccount(mode);
    const zero = toBase64Url(new Uint8Array(1216));
    const made = await passkeyAdd(root, accountId);
    // A browser can't seal to it, so the root is sealed to a usable key here and only the tag names the zero key.
    const body = { ...made.body, public_key: zero, tag: await signTag(root, accountId, made.id, "passkey", zero) };
    expect(await send(caller, "POST", "/v2/admin/split-keys/passkeys", body)).toMatchObject({ status: 400, body: { error: { code: "invalid_request" } } });
  });

  it("removes a passkey while another unlocks, but never the last one", async () => {
    const { accountId, caller, root, passkeyId } = await splitAccount(mode);
    expect(await send(caller, "DELETE", `/v2/admin/split-keys/passkeys/${passkeyId}`)).toMatchObject({
      status: 409,
      body: { error: { code: "conflict", message: expect.stringContaining("last passkey") } },
    });
    const second = await addPasskey(caller, accountId, root);
    const removed = await send(caller, "DELETE", `/v2/admin/split-keys/passkeys/${passkeyId}`);
    expect(removed.status, JSON.stringify(removed.body)).toBe(200);
    expect(removed.body.passkeys.map((entry: { id: string }) => entry.id)).toEqual([second.id]);
    expect(await first("SELECT COUNT(*) AS n FROM key_slot WHERE credential_id = ?", passkeyId)).toEqual({ n: 0 });
    expect(await send(caller, "DELETE", `/v2/admin/split-keys/passkeys/${second.id}`)).toMatchObject({ status: 409 });
    expect(await unlock(caller, accountId, second.id, second.prf)).toEqual(root);
    expect(await send(caller, "DELETE", `/v2/admin/split-keys/passkeys/${passkeyId}`)).toMatchObject({ status: 404 });
  });

  it("leaves one passkey when two removals race", async () => {
    const { accountId, caller, root, passkeyId } = await splitAccount(mode);
    const second = await addPasskey(caller, accountId, root);
    const results = await Promise.all([
      send(caller, "DELETE", `/v2/admin/split-keys/passkeys/${passkeyId}`),
      send(caller, "DELETE", `/v2/admin/split-keys/passkeys/${second.id}`),
    ]);
    expect(results.map((result) => result.status).sort()).toEqual([200, 409]);
    expect(await first("SELECT COUNT(*) AS n FROM key_slot WHERE account_id = ? AND credential_kind = 'passkey'", accountId)).toEqual({ n: 1 });
    expect((await send(caller, "GET", "/v2/admin/split-keys")).body.passkeys).toHaveLength(1);
  });

  it("never brings a removed passkey back: its id stays taken, so its old tag and keyslot can't be sent again (Sol, #283)", async () => {
    const { accountId, caller, root } = await splitAccount(mode);
    const second = await addPasskey(caller, accountId, root);
    // What a sign-in could have kept while the passkey was there: its keyslot from the unlock, its tag from the list.
    const keyslot = (await send(caller, "POST", `/v2/admin/split-keys/passkeys/${second.id}/unlock`)).body.sealed_root as string;
    const listed = (await send(caller, "GET", "/v2/admin/split-keys/credentials")).body.credentials as { id: string; tag: string }[];
    const tag = listed.find((entry) => entry.id === second.id)!.tag;
    expect((await send(caller, "DELETE", `/v2/admin/split-keys/passkeys/${second.id}`)).status).toBe(200);
    expect(await send(caller, "POST", `/v2/admin/split-keys/passkeys/${second.id}/unlock`)).toMatchObject({ status: 404 });

    for (const credentialId of [second.body.credential_id, toBase64Url(crypto.getRandomValues(new Uint8Array(20)))]) {
      const replay = { ...second.body, credential_id: credentialId, sealed_root: keyslot, tag };
      expect(await send(caller, "POST", "/v2/admin/split-keys/passkeys", replay)).toMatchObject({ status: 409, body: { error: { code: "conflict" } } });
    }
    expect(await first("SELECT COUNT(*) AS n FROM key_slot WHERE credential_id = ?", second.id)).toEqual({ n: 0 });
    expect((await send(caller, "GET", "/v2/admin/split-keys")).body.passkeys.map((entry: { id: string }) => entry.id)).not.toContain(second.id);
    // Removed passkeys don't count as ones that unlock: the first is now the last.
    const firstId = (await send(caller, "GET", "/v2/admin/split-keys")).body.passkeys[0].id as string;
    expect(await send(caller, "DELETE", `/v2/admin/split-keys/passkeys/${firstId}`)).toMatchObject({ status: 409 });
  });

  it("lists every credential that holds the root, with its app, public key and tag, for a rotation", async () => {
    const { accountId, caller, root, passkeyId, passkey } = await splitAccount(mode);
    const keyApp = await keylessApp(caller);
    const iosApp = await keylessApp(caller, attestConfig);
    const key = await newAppKey(root, accountId, { appId: keyApp });
    const revoked = await newAppKey(root, accountId, { appId: keyApp });
    const share = await newShare(root, accountId, { appId: iosApp });
    for (const [path, body] of [
      [`/v2/admin/apps/${keyApp}/keys/sealed`, key.body],
      [`/v2/admin/apps/${keyApp}/keys/sealed`, revoked.body],
      [`/v2/admin/apps/${iosApp}/key-shares`, share.body],
    ] as const) {
      expect((await send(caller, "POST", path, body)).status).toBe(201);
    }
    expect((await send(caller, "POST", `/v2/admin/apps/${keyApp}/keys/${revoked.body.id}/revoke`)).status).toBe(200);

    const listed = await send(caller, "GET", "/v2/admin/split-keys/credentials");
    expect(listed.status).toBe(200);
    const byId = Object.fromEntries((listed.body.credentials as { id: string }[]).map((entry) => [entry.id, entry]));
    expect(Object.keys(byId).sort()).toEqual([key.body.id, passkeyId, share.body.id].sort());
    expect(byId[key.body.id]).toEqual({ kind: "api_key", id: key.body.id, app_id: keyApp, public_key: key.body.public_key, tag: key.body.tag });
    expect(byId[share.body.id]).toEqual({ kind: "ios_share", id: share.body.id, app_id: iosApp, public_key: share.body.public_key, tag: share.body.tag });
    expect(byId[passkeyId]).toMatchObject({ kind: "passkey", app_id: null, public_key: passkey.body.public_key });
    const signing = await signingPublicKey(root);
    for (const entry of listed.body.credentials as { kind: string; id: string; app_id: string | null; public_key: string; tag: string }[]) {
      expect(await tagMatches(signing, entry.tag, accountId, entry.id, entry.kind, entry.public_key, entry.app_id)).toBe(true);
    }
  });
});

type Credential = { kind: "api_key" | "ios_share" | "passkey"; id: string; app_id: string | null; public_key: string; tag: string | null };

/**
 * A rotation as the browser makes it: a new root, sealed to every listed
 * credential whose tag checks out with the old root's signing key, and the
 * request signed with the old root. `keep` can override the tag check, to
 * play a browser that keeps what it shouldn't.
 */
async function rotation(caller: Caller, accountId: string, root: Uint8Array, options: { keep?: (entry: Credential) => boolean; signWith?: Uint8Array } = {}) {
  const listed = await send(caller, "GET", "/v2/admin/split-keys/credentials");
  expect(listed.status, JSON.stringify(listed.body)).toBe(200);
  const next = await newRoot();
  const oldSigning = await rootSigningKey(root);
  const newSigning = await rootSigningKey(next.privateKey);
  const keyslots = [];
  const dropped = [];
  for (const entry of listed.body.credentials as Credential[]) {
    const valid = await tagMatches(oldSigning.publicKey, entry.tag, accountId, entry.id, entry.kind, entry.public_key, entry.app_id);
    if (options.keep?.(entry) ?? valid) {
      keyslots.push({
        kind: entry.kind,
        id: entry.id,
        sealed_root: await sealRoot(next.privateKey, entry.public_key, accountId, entry.id, entry.kind),
        tag: await signTag(next.privateKey, accountId, entry.id, entry.kind, entry.public_key, entry.app_id),
      });
    } else dropped.push({ kind: entry.kind, id: entry.id, app_id: entry.app_id, public_key: entry.public_key });
  }
  const signing = options.signWith === undefined ? oldSigning : await rootSigningKey(options.signWith);
  const signed = { accountId, rootPublicKey: toBase64Url(await publicKeyOf(root)), newRootPublicKey: next.publicKey, newSigningPublicKey: newSigning.publicKey };
  return {
    next: next.privateKey,
    body: {
      root_public_key: signed.rootPublicKey,
      new_root_public_key: next.publicKey,
      new_signing_public_key: newSigning.publicKey,
      signature: await signRotation(signing.privateKey, signed),
      keyslots,
      dropped,
      remove_provider_keys: true,
    },
  };
}

/** The same account's state, as rows: to show a refused rotation changed nothing. */
async function rotationRows(accountId: string) {
  const all = (sql: string) => env.DB.prepare(sql).bind(accountId).all().then(({ results }) => results);
  return {
    root: await all("SELECT public_key, signing_public_key, mode FROM account_key_root WHERE account_id = ?"),
    slots: await all("SELECT credential_kind, credential_id, sealed_root, tag FROM key_slot WHERE account_id = ? ORDER BY credential_id"),
    keys: await all("SELECT id, secret_blob, revision FROM provider_connection WHERE account_id = ? ORDER BY id"),
    passkeys: await all("SELECT id FROM account_passkey WHERE account_id = ? ORDER BY id"),
    appKeys: await all("SELECT k.id, k.status FROM app_key k JOIN app a ON a.id = k.app_id WHERE a.account_id = ? ORDER BY k.id"),
  };
}

describe("rotating the root", () => {
  it("is refused with split keys off, and while moving", async () => {
    const human = await seedHuman();
    const moving = await splitAccount("migrating");
    const request = await rotation(moving.caller, moving.accountId, moving.root);
    expect(await send(moving.caller, "POST", "/v2/admin/split-keys/rotate", request.body)).toMatchObject({
      status: 409,
      body: { error: { code: "conflict", message: expect.stringContaining("still moving") } },
    });
    expect(await send({ cookie: human.cookie }, "POST", "/v2/admin/split-keys/rotate", request.body)).toMatchObject({ status: 409, body: { error: { code: "split_keys_off" } } });
    const key: Caller = { key: await seedManagementKey({ accountId: moving.accountId, userId: moving.userId }) };
    expect(await send(key, "POST", "/v2/admin/split-keys/rotate", request.body)).toMatchObject({ status: 403, body: { error: { code: "session_required" } } });
  });

  it("re-seals the new root only to credentials with a valid tag, revokes or removes the rest, removes every stored key, and serves again once the key is entered again", async () => {
    const { accountId, caller, root, passkeyId, passkey } = await splitAccount("on");
    const slug = `openai-${crypto.randomUUID().slice(0, 6)}`;
    const connection = await send(caller, "POST", "/v2/admin/providers", { type: "openai", name: "OpenAI", slug, secret: SECRET });
    expect(connection.status).toBe(201);
    const appId = (await send(caller, "POST", "/v2/admin/apps", { name: "Rotating app", config: { ...apiKeyConfig, routing: { providers: { [slug]: { operations: ["openai.chat"] } } } }, without_first_key: true })).body.app
      .id as string;
    const tagged = await newAppKey(root, accountId, { appId });
    const untagged = await untaggedKey(caller, root, accountId, appId);
    expect((await send(caller, "POST", `/v2/admin/apps/${appId}/keys/sealed`, tagged.body)).status).toBe(201);
    const second = await addPasskey(caller, accountId, root, "Second device");
    // A passkey and a key planted by someone who can write to the database: real rows, but tags no root made.
    const plantedKey = `agw_${"p".repeat(48)}`;
    const plantedId = "key_plantedplantedplan";
    const plantedPasskey = passkeyIdOf();
    await env.DB.batch([
      env.DB.prepare("INSERT INTO app_key (id, app_id, name, key_hash, key_prefix, status, created_at) VALUES (?, ?, 'planted', ?, ?, 'active', ?)").bind(
        plantedId,
        appId,
        await hashApiKey(plantedKey),
        plantedKey.slice(0, 12),
        Date.now(),
      ),
      env.DB.prepare("INSERT INTO key_slot (id, account_id, credential_kind, credential_id, public_key, sealed_root, tag, created_at) VALUES (?, ?, 'api_key', ?, ?, 'junk', ?, ?)").bind(
        `slot_${plantedId}`,
        accountId,
        plantedId,
        await credentialPublicKey(plantedKey),
        "A".repeat(86),
        Date.now(),
      ),
      env.DB.prepare("INSERT INTO account_passkey (id, account_id, credential_id, name, created_at) VALUES (?, ?, 'cGxhbnRlZC1wYXNza2V5', 'planted', ?)").bind(plantedPasskey, accountId, Date.now()),
      env.DB.prepare("INSERT INTO key_slot (id, account_id, credential_kind, credential_id, public_key, sealed_root, tag, created_at) VALUES (?, ?, 'passkey', ?, ?, 'junk', ?, ?)").bind(
        `slot_${plantedPasskey}`,
        accountId,
        plantedPasskey,
        (await browserPasskey()).body.public_key,
        "A".repeat(86),
        Date.now(),
      ),
    ]);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => answered());
    expect((await chat(appId, slug, tagged.key)).status).toBe(200);

    const request = await rotation(caller, accountId, root);
    const leftOut = [plantedId, plantedPasskey, untagged.body.id].sort();
    expect(request.body.dropped.map((entry) => entry.id).sort()).toEqual(leftOut);
    // A browser that keeps the planted key anyway is refused: the vault checks the stored tag too.
    const greedy = await rotation(caller, accountId, root, { keep: (entry) => entry.id !== untagged.body.id && entry.id !== plantedPasskey });
    expect(await send(caller, "POST", "/v2/admin/split-keys/rotate", greedy.body)).toMatchObject({ status: 400, body: { error: { code: "invalid_request" } } });
    const keepsUntagged = await rotation(caller, accountId, root, { keep: (entry) => entry.id === untagged.body.id || entry.kind === "passkey" && entry.id !== plantedPasskey });
    expect(await send(caller, "POST", "/v2/admin/split-keys/rotate", keepsUntagged.body)).toMatchObject({ status: 400, body: { error: { message: expect.stringContaining("no tag") } } });

    const rotated = await send(caller, "POST", "/v2/admin/split-keys/rotate", request.body);
    expect(rotated.status, JSON.stringify(rotated.body)).toBe(200);
    expect(rotated.body).toMatchObject({ root_public_key: request.body.new_root_public_key, provider_connections_without_key: [slug] });
    expect(rotated.body.dropped_credentials.map((entry: { id: string }) => entry.id).sort()).toEqual(leftOut);
    // Nothing active is left without a keyslot: the keys left out are revoked, the passkey removed.
    expect(await first("SELECT COUNT(*) AS n FROM key_slot WHERE credential_id IN (?, ?, ?)", ...leftOut)).toEqual({ n: 0 });
    expect(await first("SELECT COUNT(*) AS n FROM app_key WHERE id IN (?, ?) AND status = 'revoked'", plantedId, untagged.body.id)).toEqual({ n: 2 });
    expect(await send(caller, "POST", `/v2/admin/split-keys/passkeys/${plantedPasskey}/unlock`)).toMatchObject({ status: 404 });
    const state = await send(caller, "GET", "/v2/admin/split-keys");
    expect(state.body).toMatchObject({ mode: "on", root_public_key: request.body.new_root_public_key, signing_public_key: request.body.new_signing_public_key });
    expect(state.body.passkeys.map((entry: { id: string }) => entry.id).sort()).toEqual([passkeyId, second.id].sort());
    // Both passkeys now open the new root.
    expect(await unlock(caller, accountId, passkeyId, passkey.prf)).toEqual(request.next);
    expect(await unlock(caller, accountId, second.id, second.prf)).toEqual(request.next);

    // Every request through the connection fails until its key is entered again, with nothing sent.
    clearCaches();
    forgetOpenedKeys();
    fetchSpy.mockClear();
    expect((await chat(appId, slug, tagged.key)).status).toBe(502);
    expect(fetchSpy).not.toHaveBeenCalled();
    const current = await send(caller, "GET", `/v2/admin/providers/${connection.body.provider.id}`);
    expect((await send(caller, "PUT", `/v2/admin/providers/${connection.body.provider.id}`, { revision: current.body.provider.revision, secret: SECRET })).status).toBe(200);
    clearCaches();
    expect((await chat(appId, slug, tagged.key)).status).toBe(200);
    expect(new Headers(fetchSpy.mock.calls.at(-1)![1]?.headers).get("authorization")).toBe(`Bearer ${SECRET}`);
    // A key left out is revoked.
    expect((await chat(appId, slug, untagged.key)).status).toBe(401);

    // The same request again is refused: its root is gone, so it can't be replayed.
    expect(await send(caller, "POST", "/v2/admin/split-keys/rotate", request.body)).toMatchObject({ status: 409, body: { error: { code: "conflict" } } });
  });

  it("is refused, changing nothing, without the old root, to an unusable or the same root, without a passkey, or when a credential appeared meanwhile", async () => {
    const { accountId, caller, root } = await splitAccount("on");
    const slug = `openai-${crypto.randomUUID().slice(0, 6)}`;
    expect((await send(caller, "POST", "/v2/admin/providers", { type: "openai", name: "OpenAI", slug, secret: SECRET })).status).toBe(201);
    const before = await rotationRows(accountId);

    // A console sign-in without the root can only sign with a root of its own.
    const stranger = await rotation(caller, accountId, root, { signWith: (await newRoot()).privateKey });
    expect(await send(caller, "POST", "/v2/admin/split-keys/rotate", stranger.body)).toMatchObject({ status: 400, body: { error: { code: "invalid_request" } } });
    const noPasskey = await rotation(caller, accountId, root, { keep: (entry) => entry.kind !== "passkey" });
    expect(await send(caller, "POST", "/v2/admin/split-keys/rotate", noPasskey.body)).toMatchObject({ status: 400, body: { error: { message: expect.stringContaining("passkey") } } });
    const { remove_provider_keys: _confirm, ...unconfirmed } = (await rotation(caller, accountId, root)).body;
    expect(await send(caller, "POST", "/v2/admin/split-keys/rotate", unconfirmed)).toMatchObject({ status: 400 });

    // A new root whose X25519 half X25519 can't use, or the old one written another way, even signed by the old root.
    const oldSigning = await rootSigningKey(root);
    const rootPublicKey = toBase64Url(await publicKeyOf(root));
    // The last of 1622 characters carries four bits no byte uses: setting one spells the same key another way.
    const ALPHABET = "ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    const respelled = `${rootPublicKey.slice(0, -1)}${ALPHABET[ALPHABET.indexOf(rootPublicKey.at(-1)!) + 1]}`;
    for (const newRootPublicKey of [toBase64Url(new Uint8Array(1216)), respelled]) {
      const base = (await rotation(caller, accountId, root)).body;
      // Signed over the key as the vault used to read it: the respelled root read back as the old one.
      const signed = { accountId, rootPublicKey, newRootPublicKey: newRootPublicKey === respelled ? rootPublicKey : newRootPublicKey, newSigningPublicKey: base.new_signing_public_key };
      const body = { ...base, new_root_public_key: newRootPublicKey, signature: await signRotation(oldSigning.privateKey, signed) };
      expect(await send(caller, "POST", "/v2/admin/split-keys/rotate", body), newRootPublicKey).toMatchObject({ status: 400 });
    }

    // A key made after the browser listed the credentials: the rotation would drop it unseen.
    const listedFirst = await rotation(caller, accountId, root);
    const appId = await keylessApp(caller);
    expect((await send(caller, "POST", `/v2/admin/apps/${appId}/keys/sealed`, (await newAppKey(root, accountId, { appId })).body)).status).toBe(201);
    const after = await rotationRows(accountId);
    expect(await send(caller, "POST", "/v2/admin/split-keys/rotate", listedFirst.body)).toMatchObject({ status: 409, body: { error: { code: "conflict" } } });
    expect(await rotationRows(accountId)).toEqual(after);
    expect(after.root).toEqual(before.root);
    expect(after.keys).toEqual(before.keys);
  });

  it("lets only one of two copies of a rotation write: the other touches nothing, not even a key entered again meanwhile (Sol, Fable and Gemini Neon, #283)", async () => {
    const { accountId, caller, root } = await splitAccount("on");
    const connection = await send(caller, "POST", "/v2/admin/providers", { type: "openai", name: "OpenAI", slug: `openai-${crypto.randomUUID().slice(0, 6)}`, secret: SECRET });
    expect(connection.status).toBe(201);
    const request = await rotation(caller, accountId, root);
    // While the second copy is in the vault, the first lands and the key is entered again under the new root.
    let held = true;
    setVaultForTests((environment) => {
      const base = localVault(environment);
      return {
        ...base,
        rotateKeySlots: async (rotationRequest, slots) => {
          const blobs = await base.rotateKeySlots(rotationRequest, slots);
          if (held) {
            held = false;
            expect((await send(caller, "POST", "/v2/admin/split-keys/rotate", request.body)).status).toBe(200);
            const current = await send(caller, "GET", `/v2/admin/providers/${connection.body.provider.id}`);
            expect((await send(caller, "PUT", `/v2/admin/providers/${connection.body.provider.id}`, { revision: current.body.provider.revision, secret: SECRET })).status).toBe(200);
          }
          return blobs;
        },
      };
    });
    expect(await send(caller, "POST", "/v2/admin/split-keys/rotate", request.body)).toMatchObject({ status: 409, body: { error: { code: "conflict" } } });
    expect(held).toBe(false);
    const row = (await first<{ secret_blob: string | null }>("SELECT secret_blob FROM provider_connection WHERE id = ?", connection.body.provider.id))!;
    expect(row.secret_blob).not.toBeNull();
    expect(await first("SELECT COUNT(*) AS n FROM key_slot WHERE account_id = ?", accountId)).toEqual({ n: request.body.keyslots.length });
    expect((await first<{ public_key: string }>("SELECT public_key FROM account_key_root WHERE account_id = ?", accountId))?.public_key).toBe(request.body.new_root_public_key);
  });

  it("refuses, changing nothing, when a key is made in place of a dropped one after the list, or of a kept one while it runs (Sol, #283)", async () => {
    const { accountId, caller, root } = await splitAccount("on");
    // A key the browser drops: its app goes and a key with its id lands in another app, after the browser's list.
    const droppedApp = await keylessApp(caller);
    const untagged = await untaggedKey(caller, root, accountId, droppedApp);
    const stale = await rotation(caller, accountId, root);
    expect(stale.body.dropped.map((entry) => entry.id)).toEqual([untagged.body.id]);
    expect((await send(caller, "DELETE", `/v2/admin/apps/${droppedApp}?confirm=${droppedApp}`)).status).toBe(200);
    const laterApp = await keylessApp(caller);
    const sameId = (await newAppKey(root, accountId, { appId: laterApp, keyId: untagged.body.id })).body;
    expect((await send(caller, "POST", `/v2/admin/apps/${laterApp}/keys/sealed`, sameId)).status).toBe(201);
    const beforeStale = await rotationRows(accountId);
    expect(await send(caller, "POST", "/v2/admin/split-keys/rotate", stale.body)).toMatchObject({ status: 409, body: { error: { code: "conflict" } } });
    expect(await rotationRows(accountId)).toEqual(beforeStale);
    expect(await first("SELECT status FROM app_key WHERE id = ?", untagged.body.id)).toEqual({ status: "active" });
    expect((await send(caller, "POST", `/v2/admin/apps/${laterApp}/keys/${untagged.body.id}/revoke`)).status).toBe(200);

    // A key the browser keeps, replaced while the rotation runs.
    const appId = await keylessApp(caller);
    const key = await newAppKey(root, accountId, { appId });
    expect((await send(caller, "POST", `/v2/admin/apps/${appId}/keys/sealed`, key.body)).status).toBe(201);
    const request = await rotation(caller, accountId, root);
    let before: Awaited<ReturnType<typeof rotationRows>> | null = null;
    let held = true;
    setVaultForTests((environment) => {
      const base = localVault(environment);
      return {
        ...base,
        rotateKeySlots: async (rotationRequest, slots) => {
          const blobs = await base.rotateKeySlots(rotationRequest, slots);
          if (held) {
            held = false;
            // The app goes, and a key with the same id lands in another app.
            expect((await send(caller, "DELETE", `/v2/admin/apps/${appId}?confirm=${appId}`)).status).toBe(200);
            const otherApp = await keylessApp(caller);
            const replacement = (await newAppKey(root, accountId, { appId: otherApp, keyId: key.body.id })).body;
            expect((await send(caller, "POST", `/v2/admin/apps/${otherApp}/keys/sealed`, replacement)).status).toBe(201);
            before = await rotationRows(accountId);
          }
          return blobs;
        },
      };
    });
    expect(await send(caller, "POST", "/v2/admin/split-keys/rotate", request.body)).toMatchObject({ status: 409, body: { error: { code: "conflict" } } });
    expect(held).toBe(false);
    expect(await rotationRows(accountId)).toEqual(before);
  });
});
