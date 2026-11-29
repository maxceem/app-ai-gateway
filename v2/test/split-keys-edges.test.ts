/**
 * Split keys, phase 5a (plan step 8j): the edges, on the server and in the
 * vault. Root-made tags written wherever a keyslot is made; more passkeys and
 * team members (registered, then approved with the root); removing a passkey
 * but never the last one that unlocks; the way back with an app key when
 * every passkey is lost; the list of credentials a rotation re-seals to; and
 * rotating the root, which keeps only credentials with a valid tag and
 * removes the stored provider keys, to be entered again (owner, 2026-11-29).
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
import { publicKeyOf } from "../vault/src/hpke.js";
import { forgetOpenedKeys } from "../vault/src/keys.js";
import { additionalData, secretContext } from "../vault/src/seal.js";
import { credentialPublicKey, newRoot, openRootWithCredential, toBase64Url } from "../vault/src/split.js";
import { rootSigningKey, signRotation, signingPublicKey, tagMatches } from "../vault/src/tag.js";
import { clearCaches, LOAD_MANAGEMENT_TIMEOUT_MS, loadManagement, seedHuman, seedManagementKey } from "./helpers.ts";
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

afterEach(() => vi.restoreAllMocks());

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

/** A pending passkey's approval as a browser holding `root` makes it. */
async function approval(root: Uint8Array, accountId: string, passkeyId: string, publicKey: string) {
  return {
    sealed_root: await sealRoot(root, publicKey, accountId, passkeyId, "passkey"),
    tag: await signTag(root, accountId, passkeyId, "passkey", publicKey),
    root_public_key: toBase64Url(await publicKeyOf(root)),
  };
}

/** Registers a passkey and approves it with the root: another device, or a team member. */
async function addApprovedPasskey(caller: Caller, accountId: string, root: Uint8Array, name = "Second device") {
  const passkey = await browserPasskey(name);
  const added = await send(caller, "POST", "/v2/admin/split-keys/passkeys", passkey.body);
  expect(added.status, JSON.stringify(added.body)).toBe(201);
  const pending = (added.body.pending_passkeys as { id: string; credential_id: string }[]).find((entry) => entry.credential_id === passkey.body.credential_id)!;
  const approved = await send(caller, "POST", `/v2/admin/split-keys/passkeys/${pending.id}/approve`, await approval(root, accountId, pending.id, passkey.body.public_key));
  expect(approved.status, JSON.stringify(approved.body)).toBe(200);
  return { id: pending.id, prf: passkey.prf };
}

const apiKeyConfig = { authentication: { type: "api_key", end_user: { source: "none" } }, routing: { providers: {} } };
const attestConfig = {
  authentication: { type: "apple_app_attest", end_user: { source: "app_install" }, app_attest: { team_id: "AAAAAAAAAA", bundle_id: "com.example.app" } },
  routing: { providers: {} },
};

async function keylessApp(caller: Caller, config: unknown = apiKeyConfig) {
  const created = await send(caller, "POST", "/v2/admin/apps", { name: "Edge app", config, without_first_key: true });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  return created.body.app.id as string;
}

describe("split keys off: nothing new is reachable", () => {
  it("reports no pending passkeys and no signing key, and refuses every new operation", async () => {
    const human = await seedHuman();
    const caller: Caller = { cookie: human.cookie };
    const state = await send(caller, "GET", "/v2/admin/split-keys");
    expect(state.body).toMatchObject({ mode: "off", passkeys: [], pending_passkeys: [], signing_public_key: null });
    const passkey = await browserPasskey();
    expect(await send(caller, "POST", "/v2/admin/split-keys/passkeys", passkey.body)).toMatchObject({ status: 409, body: { error: { code: "split_keys_off" } } });
    const fake = await newRoot();
    expect(
      await send(caller, "POST", "/v2/admin/split-keys/passkeys/psk_aaaaaaaaaaaaaaaaaaaa/approve", await approval(fake.privateKey, human.accountId, "psk_aaaaaaaaaaaaaaaaaaaa", passkey.body.public_key)),
    ).toMatchObject({ status: 409, body: { error: { code: "split_keys_off" } } });
    expect((await send(caller, "DELETE", "/v2/admin/split-keys/passkeys/psk_aaaaaaaaaaaaaaaaaaaa")).status).toBe(404);
    expect(await send(caller, "POST", "/v2/admin/split-keys/unlock-app-key", { key_hash: "0".repeat(64) })).toMatchObject({
      status: 409,
      body: { error: { code: "split_keys_off" } },
    });
    expect(await send(caller, "GET", "/v2/admin/split-keys/credentials")).toMatchObject({ status: 409, body: { error: { code: "split_keys_off" } } });
    expect(await first("SELECT COUNT(*) AS n FROM account_passkey WHERE account_id = ?", human.accountId)).toEqual({ n: 0 });
  });

  it("lets only a person signed in to the console reach them", async () => {
    const human = await seedHuman();
    const key: Caller = { key: await seedManagementKey({ accountId: human.accountId, userId: human.userId }) };
    for (const [method, path, body] of [
      ["POST", "/v2/admin/split-keys/passkeys", (await browserPasskey()).body],
      ["DELETE", "/v2/admin/split-keys/passkeys/psk_aaaaaaaaaaaaaaaaaaaa", undefined],
      ["POST", "/v2/admin/split-keys/unlock-app-key", { key_hash: "0".repeat(64) }],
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

    // A server-made key used during the move gets its keyslot with a tag.
    const slug = `openai-${crypto.randomUUID().slice(0, 6)}`;
    expect((await send(caller, "POST", "/v2/admin/providers", { type: "openai", name: "OpenAI", slug, secret: SECRET })).status).toBe(201);
    const app = await send(caller, "POST", "/v2/admin/apps", {
      name: "Moving app",
      config: { ...apiKeyConfig, routing: { providers: { [slug]: { operations: ["openai.chat"] } } } },
    });
    expect(app.status, JSON.stringify(app.body)).toBe(201);
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ id: "chatcmpl-1", choices: [], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    const ctx = createExecutionContext();
    const answer = await worker.fetch(
      new Request(`${ORIGIN}/v2/apps/${app.body.app.id}/proxy/${slug}/v1/chat/completions`, {
        method: "POST",
        headers: { authorization: `Bearer ${app.body.api_key.key}`, "content-type": "application/json" },
        body: JSON.stringify({ model: "gpt-4o-mini", messages: [] }),
      }),
      env,
      ctx,
    );
    expect(answer.status).toBe(200);
    await answer.text();
    await waitOnExecutionContext(ctx);
    const enrolled = (await first<{ public_key: string; tag: string }>("SELECT public_key, tag FROM key_slot WHERE credential_kind = 'api_key' AND credential_id = ?", app.body.api_key.id))!;
    expect(await tagMatches(stored.signing_public_key, enrolled.tag, accountId, app.body.api_key.id, "api_key", enrolled.public_key)).toBe(true);
  });

  describe.each(["migrating", "on"] as const)("with split keys %s", (mode) => {
    it("stores a browser-made key or share with its tag, refuses one whose tag doesn't check out, and keeps an untagged one without", async () => {
      const { accountId, caller, root } = await splitAccount(mode);
      const keyApp = await keylessApp(caller);
      const iosApp = await keylessApp(caller, attestConfig);

      const key = await newAppKey(root, accountId);
      expect((await send(caller, "POST", `/v2/admin/apps/${keyApp}/keys/sealed`, key.body)).status).toBe(201);
      const share = await newShare(root, accountId);
      expect((await send(caller, "POST", `/v2/admin/apps/${iosApp}/key-shares`, share.body)).status).toBe(201);
      for (const [id, tag] of [
        [key.body.id, key.body.tag],
        [share.body.id, share.body.tag],
      ]) {
        expect((await first<{ tag: string }>("SELECT tag FROM key_slot WHERE credential_id = ?", id))?.tag).toBe(tag);
      }

      // A sign-in without the root can only make up a tag: signed by another root, or for another credential.
      const stranger = (await newRoot()).privateKey;
      const forged = await newAppKey(root, accountId);
      const forgedTags = [
        await signTag(stranger, accountId, forged.body.id, "api_key", forged.body.public_key),
        await signTag(root, accountId, forged.body.id, "ios_share", forged.body.public_key),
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
          tag: await signTag(stranger, accountId, forgedShare.body.id, "ios_share", forgedShare.body.public_key),
        }),
      ).toMatchObject({ status: 400 });
      expect(await first("SELECT COUNT(*) AS n FROM key_slot WHERE credential_id IN (?, ?)", forged.body.id, forgedShare.body.id)).toEqual({ n: 0 });
      expect(await first("SELECT COUNT(*) AS n FROM app_key WHERE id = ?", forged.body.id)).toEqual({ n: 0 });

      // The console before phase 5 sent no tag: still stored, with none, so a rotation would leave it out.
      const untagged = await newAppKey(root, accountId, { untagged: true });
      expect((await send(caller, "POST", `/v2/admin/apps/${keyApp}/keys/sealed`, untagged.body)).status).toBe(201);
      expect((await first<{ tag: string | null }>("SELECT tag FROM key_slot WHERE credential_id = ?", untagged.body.id))?.tag).toBeNull();
    });
  });
});

describe.each(["migrating", "on"] as const)("passkeys, with split keys %s", (mode) => {
  it("registers another passkey as pending, which unlocks nothing until someone with the root approves it", async () => {
    const { accountId, caller, root } = await splitAccount(mode);
    // A team member, an admin of the account, registers their own passkey.
    const member = await seedHuman();
    await env.DB.prepare("INSERT INTO mgmt_organization_user (id, organization_id, user_id, role, status, joined_at) VALUES (?, ?, ?, 'admin', 'active', ?)")
      .bind(crypto.randomUUID(), accountId, member.userId, new Date().toISOString())
      .run();
    const memberCaller: Caller = { cookie: member.cookie, account: accountId };
    const theirs = await browserPasskey("Ana's phone");
    const added = await send(memberCaller, "POST", "/v2/admin/split-keys/passkeys", theirs.body);
    expect(added.status, JSON.stringify(added.body)).toBe(201);
    expect(added.body.passkeys).toHaveLength(1);
    const pending = added.body.pending_passkeys[0] as { id: string; public_key: string; name: string };
    expect(pending).toMatchObject({ name: "Ana's phone", public_key: theirs.body.public_key, credential_id: theirs.body.credential_id });
    expect(await send(memberCaller, "POST", `/v2/admin/split-keys/passkeys/${pending.id}/unlock`)).toMatchObject({ status: 404 });
    expect(await send(memberCaller, "POST", "/v2/admin/split-keys/passkeys", theirs.body)).toMatchObject({
      status: 409,
      body: { error: { code: "conflict", message: expect.stringContaining("registered already") } },
    });

    // Without the root, a sign-in can't approve it: any tag it makes up is refused, and it stays pending.
    const stranger = (await newRoot()).privateKey;
    const forged = { ...(await approval(root, accountId, pending.id, pending.public_key)), tag: await signTag(stranger, accountId, pending.id, "passkey", pending.public_key) };
    expect(await send(memberCaller, "POST", `/v2/admin/split-keys/passkeys/${pending.id}/approve`, forged)).toMatchObject({ status: 400 });
    // Nor with a root of its own: the account's root is another one.
    expect(await send(memberCaller, "POST", `/v2/admin/split-keys/passkeys/${pending.id}/approve`, await approval(stranger, accountId, pending.id, pending.public_key))).toMatchObject({
      status: 409,
      body: { error: { code: "conflict" } },
    });
    expect(await first("SELECT COUNT(*) AS n FROM key_slot WHERE credential_id = ?", pending.id)).toEqual({ n: 0 });

    // The account's owner approves it with the root, and the member's passkey now unlocks the same root.
    const approved = await send(caller, "POST", `/v2/admin/split-keys/passkeys/${pending.id}/approve`, await approval(root, accountId, pending.id, pending.public_key));
    expect(approved.status, JSON.stringify(approved.body)).toBe(200);
    expect(approved.body.passkeys.map((entry: { id: string }) => entry.id)).toContain(pending.id);
    expect(approved.body.pending_passkeys).toEqual([]);
    expect(await unlock(memberCaller, accountId, pending.id, theirs.prf)).toEqual(root);
    const slot = (await first<{ tag: string }>("SELECT tag FROM key_slot WHERE credential_id = ?", pending.id))!;
    expect(await tagMatches(approved.body.signing_public_key, slot.tag, accountId, pending.id, "passkey", pending.public_key)).toBe(true);
    expect(await send(caller, "POST", `/v2/admin/split-keys/passkeys/${pending.id}/approve`, await approval(root, accountId, pending.id, pending.public_key))).toMatchObject({
      status: 409,
      body: { error: { message: expect.stringContaining("approved already") } },
    });
    expect(await send(caller, "POST", "/v2/admin/split-keys/passkeys/psk_aaaaaaaaaaaaaaaaaaaa/approve", await approval(root, accountId, "psk_aaaaaaaaaaaaaaaaaaaa", pending.public_key))).toMatchObject({
      status: 404,
    });
  });

  it("never seals the root to a public key X25519 refuses, even with a valid tag", async () => {
    const { accountId, caller, root } = await splitAccount(mode);
    const zero = toBase64Url(new Uint8Array(32));
    const added = await send(caller, "POST", "/v2/admin/split-keys/passkeys", { ...(await browserPasskey()).body, public_key: zero });
    expect(added.status).toBe(201);
    const pending = added.body.pending_passkeys[0] as { id: string };
    // A browser can't seal to it, so the root is sealed to a usable key here and only the tag names the zero key.
    const body = { ...(await approval(root, accountId, pending.id, (await browserPasskey()).body.public_key)), tag: await signTag(root, accountId, pending.id, "passkey", zero) };
    expect(await send(caller, "POST", `/v2/admin/split-keys/passkeys/${pending.id}/approve`, body)).toMatchObject({
      status: 400,
      body: { error: { message: expect.stringContaining("public_key") } },
    });
  });

  it("removes a pending passkey, and an approved one while another unlocks, but never the last one that unlocks", async () => {
    const { accountId, caller, root, passkeyId } = await splitAccount(mode);
    const pending = await send(caller, "POST", "/v2/admin/split-keys/passkeys", (await browserPasskey()).body);
    const pendingId = pending.body.pending_passkeys[0].id as string;
    // A pending passkey doesn't count: the first passkey is still the last one that unlocks.
    expect(await send(caller, "DELETE", `/v2/admin/split-keys/passkeys/${passkeyId}`)).toMatchObject({
      status: 409,
      body: { error: { code: "conflict", message: expect.stringContaining("last passkey") } },
    });
    expect((await send(caller, "DELETE", `/v2/admin/split-keys/passkeys/${pendingId}`)).body.pending_passkeys).toEqual([]);

    const second = await addApprovedPasskey(caller, accountId, root);
    const removed = await send(caller, "DELETE", `/v2/admin/split-keys/passkeys/${passkeyId}`);
    expect(removed.status, JSON.stringify(removed.body)).toBe(200);
    expect(removed.body.passkeys.map((entry: { id: string }) => entry.id)).toEqual([second.id]);
    expect(await first("SELECT COUNT(*) AS n FROM key_slot WHERE credential_id = ?", passkeyId)).toEqual({ n: 0 });
    expect(await send(caller, "DELETE", `/v2/admin/split-keys/passkeys/${second.id}`)).toMatchObject({ status: 409 });
    expect(await unlock(caller, accountId, second.id, second.prf)).toEqual(root);
    expect(await send(caller, "DELETE", `/v2/admin/split-keys/passkeys/${passkeyId}`)).toMatchObject({ status: 404 });
  });

  it("leaves one passkey that unlocks when two removals race", async () => {
    const { accountId, caller, root, passkeyId } = await splitAccount(mode);
    const second = await addApprovedPasskey(caller, accountId, root);
    const results = await Promise.all([
      send(caller, "DELETE", `/v2/admin/split-keys/passkeys/${passkeyId}`),
      send(caller, "DELETE", `/v2/admin/split-keys/passkeys/${second.id}`),
    ]);
    expect(results.map((result) => result.status).sort()).toEqual([200, 409]);
    expect(await first("SELECT COUNT(*) AS n FROM key_slot WHERE account_id = ? AND credential_kind = 'passkey'", accountId)).toEqual({ n: 1 });
  });

  it("keeps at most 20 passkeys per account, pending ones included", async () => {
    const { caller } = await splitAccount(mode);
    for (let index = 1; index < 20; index += 1) expect((await send(caller, "POST", "/v2/admin/split-keys/passkeys", (await browserPasskey()).body)).status).toBe(201);
    expect(await send(caller, "POST", "/v2/admin/split-keys/passkeys", (await browserPasskey()).body)).toMatchObject({
      status: 409,
      body: { error: { message: expect.stringContaining("20 passkeys") } },
    });
  });

  it("unlocks with an existing app key when every passkey is lost, and adds a new passkey with it", async () => {
    const { accountId, caller, root, passkeyId } = await splitAccount(mode);
    const appId = await keylessApp(caller);
    const key = await newAppKey(root, accountId);
    expect((await send(caller, "POST", `/v2/admin/apps/${appId}/keys/sealed`, key.body)).status).toBe(201);

    // The browser sends only the key's hash, and opens the answer with the key itself.
    const keyHash = await hashApiKey(key.key);
    const unlocked = await send(caller, "POST", "/v2/admin/split-keys/unlock-app-key", { key_hash: keyHash });
    expect(unlocked.status, JSON.stringify(unlocked.body)).toBe(200);
    expect(unlocked.body).toMatchObject({ api_key_id: key.body.id, app_id: appId });
    expect(JSON.stringify(unlocked.body)).not.toContain(key.key);
    const identity = [accountId, key.body.id, "api_key"];
    const recovered = await openRootWithCredential(key.key, additionalData(secretContext("keySlot", identity)), unlocked.body.sealed_root);
    expect(recovered).toEqual(root);

    // With it, a new passkey is added; the lost one can then go.
    const fresh = await addApprovedPasskey(caller, accountId, recovered, "New laptop");
    expect(await unlock(caller, accountId, fresh.id, fresh.prf)).toEqual(root);
    expect((await send(caller, "DELETE", `/v2/admin/split-keys/passkeys/${passkeyId}`)).status).toBe(200);

    // Only an active key of this account that has a keyslot.
    expect(await send(caller, "POST", "/v2/admin/split-keys/unlock-app-key", { key_hash: "0".repeat(64) })).toMatchObject({ status: 404 });
    const other = await splitAccount(mode);
    expect(await send(other.caller, "POST", "/v2/admin/split-keys/unlock-app-key", { key_hash: keyHash })).toMatchObject({ status: 404 });
    expect((await send(caller, "POST", `/v2/admin/apps/${appId}/keys/${key.body.id}/revoke`)).status).toBe(200);
    expect(await send(caller, "POST", "/v2/admin/split-keys/unlock-app-key", { key_hash: keyHash })).toMatchObject({ status: 404 });
  });

  it("lists every credential that holds the root, with its public key and tag, for a rotation", async () => {
    const { accountId, caller, root, passkeyId, passkey } = await splitAccount(mode);
    const keyApp = await keylessApp(caller);
    const iosApp = await keylessApp(caller, attestConfig);
    const key = await newAppKey(root, accountId);
    const revoked = await newAppKey(root, accountId);
    const share = await newShare(root, accountId);
    for (const [path, body] of [
      [`/v2/admin/apps/${keyApp}/keys/sealed`, key.body],
      [`/v2/admin/apps/${keyApp}/keys/sealed`, revoked.body],
      [`/v2/admin/apps/${iosApp}/key-shares`, share.body],
    ] as const) {
      expect((await send(caller, "POST", path, body)).status).toBe(201);
    }
    expect((await send(caller, "POST", `/v2/admin/apps/${keyApp}/keys/${revoked.body.id}/revoke`)).status).toBe(200);
    await send(caller, "POST", "/v2/admin/split-keys/passkeys", (await browserPasskey()).body);

    const listed = await send(caller, "GET", "/v2/admin/split-keys/credentials");
    expect(listed.status).toBe(200);
    const byId = Object.fromEntries((listed.body.credentials as { id: string }[]).map((entry) => [entry.id, entry]));
    expect(Object.keys(byId).sort()).toEqual([key.body.id, passkeyId, share.body.id].sort());
    expect(byId[key.body.id]).toEqual({ kind: "api_key", id: key.body.id, public_key: key.body.public_key, tag: key.body.tag });
    expect(byId[share.body.id]).toEqual({ kind: "ios_share", id: share.body.id, public_key: share.body.public_key, tag: share.body.tag });
    expect(byId[passkeyId]).toMatchObject({ kind: "passkey", public_key: passkey.body.public_key });
    const signing = await signingPublicKey(root);
    for (const entry of listed.body.credentials as { kind: string; id: string; public_key: string; tag: string }[]) {
      expect(await tagMatches(signing, entry.tag, accountId, entry.id, entry.kind, entry.public_key)).toBe(true);
    }
  });
});

type Credential = { kind: "api_key" | "ios_share" | "passkey"; id: string; public_key: string; tag: string | null };

/**
 * A rotation as the browser makes it: a new root, sealed to every listed
 * credential whose tag checks out with the old root's signing key, and the
 * request signed with the old root. `keep` can override the tag check, to
 * play a browser that keeps what it shouldn't.
 */
async function rotation(caller: Caller, accountId: string, root: Uint8Array, options: { keep?: (entry: Credential) => boolean; signWith?: Uint8Array; expiresAt?: number } = {}) {
  const listed = await send(caller, "GET", "/v2/admin/split-keys/credentials");
  expect(listed.status, JSON.stringify(listed.body)).toBe(200);
  const next = await newRoot();
  const oldSigning = await rootSigningKey(root);
  const newSigning = await rootSigningKey(next.privateKey);
  const keyslots = [];
  const dropped = [];
  for (const entry of listed.body.credentials as Credential[]) {
    const valid = await tagMatches(oldSigning.publicKey, entry.tag, accountId, entry.id, entry.kind, entry.public_key);
    if (options.keep?.(entry) ?? valid) {
      keyslots.push({
        kind: entry.kind,
        id: entry.id,
        sealed_root: await sealRoot(next.privateKey, entry.public_key, accountId, entry.id, entry.kind),
        tag: await signTag(next.privateKey, accountId, entry.id, entry.kind, entry.public_key),
      });
    } else dropped.push({ kind: entry.kind, id: entry.id });
  }
  const expiresAt = options.expiresAt ?? Date.now() + 5 * 60_000;
  const signing = options.signWith === undefined ? oldSigning : await rootSigningKey(options.signWith);
  const signed = { accountId, rootPublicKey: toBase64Url(await publicKeyOf(root)), newRootPublicKey: next.publicKey, newSigningPublicKey: newSigning.publicKey, expiresAt };
  return {
    next: next.privateKey,
    body: {
      root_public_key: signed.rootPublicKey,
      new_root_public_key: next.publicKey,
      new_signing_public_key: newSigning.publicKey,
      expires_at: expiresAt,
      signature: await signRotation(signing.privateKey, signed),
      keyslots,
      dropped,
      remove_provider_keys: true,
    },
  };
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

/** The same account's state, as rows: to show a refused rotation changed nothing. */
async function rotationRows(accountId: string) {
  const all = (sql: string) => env.DB.prepare(sql).bind(accountId).all().then(({ results }) => results);
  return {
    root: await all("SELECT public_key, signing_public_key, mode FROM account_key_root WHERE account_id = ?"),
    slots: await all("SELECT credential_kind, credential_id, sealed_root, tag FROM key_slot WHERE account_id = ? ORDER BY credential_id"),
    keys: await all("SELECT id, secret_blob, revision FROM provider_connection WHERE account_id = ? ORDER BY id"),
  };
}

describe("rotating the root", () => {
  it("is refused with split keys off, and while moving", async () => {
    const human = await seedHuman();
    const fake = (await newRoot()).privateKey;
    const moving = await splitAccount("migrating");
    const request = await rotation(moving.caller, moving.accountId, moving.root);
    expect(await send(moving.caller, "POST", "/v2/admin/split-keys/rotate", request.body)).toMatchObject({
      status: 409,
      body: { error: { code: "conflict", message: expect.stringContaining("still moving") } },
    });
    const refusedOff = await send({ cookie: human.cookie }, "POST", "/v2/admin/split-keys/rotate", { ...request.body, root_public_key: toBase64Url(await publicKeyOf(fake)) });
    expect(refusedOff).toMatchObject({ status: 409, body: { error: { code: "split_keys_off" } } });
    const key: Caller = { key: await seedManagementKey({ accountId: moving.accountId, userId: moving.userId }) };
    expect(await send(key, "POST", "/v2/admin/split-keys/rotate", request.body)).toMatchObject({ status: 403, body: { error: { code: "session_required" } } });
  });

  it("re-seals the new root only to credentials with a valid tag, removes every stored key, and serves again once the key is entered again", async () => {
    const { accountId, caller, root, passkeyId, passkey } = await splitAccount("on");
    const slug = `openai-${crypto.randomUUID().slice(0, 6)}`;
    const connection = await send(caller, "POST", "/v2/admin/providers", { type: "openai", name: "OpenAI", slug, secret: SECRET });
    expect(connection.status).toBe(201);
    const appId = (await send(caller, "POST", "/v2/admin/apps", { name: "Rotating app", config: { ...apiKeyConfig, routing: { providers: { [slug]: { operations: ["openai.chat"] } } } }, without_first_key: true })).body.app
      .id as string;
    const tagged = await newAppKey(root, accountId);
    const untagged = await newAppKey(root, accountId, { untagged: true });
    for (const made of [tagged, untagged]) expect((await send(caller, "POST", `/v2/admin/apps/${appId}/keys/sealed`, made.body)).status).toBe(201);
    // A key planted by someone who can write to the database: a real keyslot, but a tag no root made.
    const plantedKey = `agw_${"p".repeat(48)}`;
    const plantedId = "key_plantedplantedplan";
    const plantedPublic = await credentialPublicKey(plantedKey);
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
        plantedPublic,
        "A".repeat(86),
        Date.now(),
      ),
    ]);
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async () => Response.json({ id: "chatcmpl-1", choices: [], usage: { prompt_tokens: 1, completion_tokens: 1 } }));
    expect((await chat(appId, slug, tagged.key)).status).toBe(200);

    const request = await rotation(caller, accountId, root);
    expect(request.body.dropped.map((entry) => entry.id).sort()).toEqual([plantedId, untagged.body.id].sort());
    // A browser that keeps the planted key anyway is refused: the server checks the stored tag too.
    const greedy = await rotation(caller, accountId, root, { keep: (entry) => entry.id !== untagged.body.id });
    expect(await send(caller, "POST", "/v2/admin/split-keys/rotate", greedy.body)).toMatchObject({ status: 400, body: { error: { message: expect.stringContaining("stored tag") } } });
    const keepsUntagged = await rotation(caller, accountId, root, { keep: (entry) => entry.id !== plantedId });
    expect(await send(caller, "POST", "/v2/admin/split-keys/rotate", keepsUntagged.body)).toMatchObject({ status: 400, body: { error: { message: expect.stringContaining("no tag") } } });

    const rotated = await send(caller, "POST", "/v2/admin/split-keys/rotate", request.body);
    expect(rotated.status, JSON.stringify(rotated.body)).toBe(200);
    expect(rotated.body).toMatchObject({ root_public_key: request.body.new_root_public_key, provider_connections_without_key: [slug] });
    expect(rotated.body.dropped_credentials.map((entry: { id: string }) => entry.id).sort()).toEqual([plantedId, untagged.body.id].sort());
    expect(await first("SELECT COUNT(*) AS n FROM key_slot WHERE credential_id IN (?, ?)", plantedId, untagged.body.id)).toEqual({ n: 0 });
    const state = await send(caller, "GET", "/v2/admin/split-keys");
    expect(state.body).toMatchObject({ mode: "on", root_public_key: request.body.new_root_public_key, signing_public_key: request.body.new_signing_public_key });
    // The passkey now opens the new root; the old one is gone.
    expect(await unlock(caller, accountId, passkeyId, passkey.prf)).toEqual(request.next);

    // Every request through the connection fails until its key is entered again, with nothing sent.
    clearCaches();
    forgetOpenedKeys();
    fetchSpy.mockClear();
    expect((await chat(appId, slug, tagged.key)).status).toBe(502);
    expect(fetchSpy).not.toHaveBeenCalled();
    const current = await send(caller, "GET", `/v2/admin/providers/${connection.body.provider.id}`);
    const saved = await send(caller, "PUT", `/v2/admin/providers/${connection.body.provider.id}`, { revision: current.body.provider.revision, secret: SECRET });
    expect(saved.status, JSON.stringify(saved.body)).toBe(200);
    clearCaches();
    expect((await chat(appId, slug, tagged.key)).status).toBe(200);
    expect(new Headers(fetchSpy.mock.calls.at(-1)![1]?.headers).get("authorization")).toBe(`Bearer ${SECRET}`);
    // A key that lost its keyslot opens nothing any more.
    expect((await chat(appId, slug, untagged.key)).status).toBe(502);

    // The same request again is refused: its root is gone, so it can't be replayed.
    expect(await send(caller, "POST", "/v2/admin/split-keys/rotate", request.body)).toMatchObject({ status: 409, body: { error: { code: "conflict" } } });
  });

  it("is refused, changing nothing, without the old root, past its expiry, without a passkey, or when a credential appeared meanwhile", async () => {
    const { accountId, caller, root } = await splitAccount("on");
    const slug = `openai-${crypto.randomUUID().slice(0, 6)}`;
    expect((await send(caller, "POST", "/v2/admin/providers", { type: "openai", name: "OpenAI", slug, secret: SECRET })).status).toBe(201);
    const before = await rotationRows(accountId);

    // A console sign-in without the root can only sign with a root of its own.
    const stranger = await rotation(caller, accountId, root, { signWith: (await newRoot()).privateKey });
    expect(await send(caller, "POST", "/v2/admin/split-keys/rotate", stranger.body)).toMatchObject({ status: 400, body: { error: { message: expect.stringContaining("signature") } } });
    const lapsed = await rotation(caller, accountId, root, { expiresAt: Date.now() - 1 });
    expect(await send(caller, "POST", "/v2/admin/split-keys/rotate", lapsed.body)).toMatchObject({ status: 400, body: { error: { message: expect.stringContaining("expires_at") } } });
    const tooFar = await rotation(caller, accountId, root, { expiresAt: Date.now() + 60 * 60_000 });
    expect((await send(caller, "POST", "/v2/admin/split-keys/rotate", tooFar.body)).status).toBe(400);
    const noPasskey = await rotation(caller, accountId, root, { keep: (entry) => entry.kind !== "passkey" });
    expect(await send(caller, "POST", "/v2/admin/split-keys/rotate", noPasskey.body)).toMatchObject({ status: 400, body: { error: { message: expect.stringContaining("passkey") } } });
    const { remove_provider_keys: _confirm, ...unconfirmed } = (await rotation(caller, accountId, root)).body;
    expect(await send(caller, "POST", "/v2/admin/split-keys/rotate", unconfirmed)).toMatchObject({ status: 400 });

    // A key made after the browser listed the credentials: the rotation would drop it unseen.
    const listedFirst = await rotation(caller, accountId, root);
    const appId = await keylessApp(caller);
    expect((await send(caller, "POST", `/v2/admin/apps/${appId}/keys/sealed`, (await newAppKey(root, accountId)).body)).status).toBe(201);
    const after = await rotationRows(accountId);
    expect(await send(caller, "POST", "/v2/admin/split-keys/rotate", listedFirst.body)).toMatchObject({ status: 409, body: { error: { code: "conflict" } } });
    expect(await rotationRows(accountId)).toEqual(after);
    expect(after.root).toEqual(before.root);
    expect(after.keys).toEqual(before.keys);
  });
});
