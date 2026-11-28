/**
 * Split keys, phase 2a (plan step 8j): the server side of passkeys in the
 * console. Passkeys and their keyslots, added and removed only with proof
 * that the browser holds the account's root; app keys and iOS shares the
 * browser makes, so the server never sees one; the iOS share API; and
 * server-made keys refused with split keys on.
 *
 * Each test acts in an account of its own, made with split keys off or on, so
 * both modes run here side by side. The browser's part is played by
 * `./split-keys-browser.ts`, with the vault's own crypto.
 */
import { env } from "cloudflare:workers";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import worker from "../src/index.ts";
import { checkShare, lookupActiveShareById } from "../src/client-auth/key-shares.ts";
import { prfSalt } from "../src/vault/split-keys.ts";
import { forgetOpenedKeys } from "../vault/src/keys.js";
import { open } from "../vault/src/seal.js";
import { clearCaches, LOAD_MANAGEMENT_TIMEOUT_MS, loadManagement, seedHuman, seedManagementKey } from "./helpers.ts";
import { TEST_VAULT_ENV } from "./local-vault.ts";
import { answerChallenge, newAppKey, newPasskey, newShare, unlockWithPasskey } from "./split-keys-browser.ts";
import { enableSplitKeys, rootOf } from "./split-keys.ts";

beforeAll(loadManagement, LOAD_MANAGEMENT_TIMEOUT_MS);

const ORIGIN = "https://gateway.test";
const SECRET = "sk-split-console-0123456789";
const EL_SECRET = "el-split-console-0123456789";
const AGENT = "agent_7201m7pdev6jevj929vxq7afhp6c";

let fetchSpy: MockInstance<typeof fetch>;

beforeEach(() => {
  clearCaches();
  forgetOpenedKeys();
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
  fetchSpy = vi.spyOn(globalThis, "fetch");
});

afterEach(() => vi.restoreAllMocks());

type Caller = { cookie: string } | { key: string };

async function send(caller: Caller, method: string, path: string, body?: unknown, environment: Env = env) {
  const headers = new Headers({ "content-type": "application/json" });
  if ("key" in caller) headers.set("authorization", `Bearer ${caller.key}`);
  else {
    headers.set("cookie", caller.cookie);
    headers.set("x-console-request", "1");
  }
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request(`${ORIGIN}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }),
    environment,
    ctx,
  );
  const text = await response.text();
  await waitOnExecutionContext(ctx);
  return { status: response.status, body: (text ? JSON.parse(text) : null) as Record<string, any> };
}

/** A person with an account of their own, split keys off or on, signed in to the console. */
async function person(split: boolean) {
  const human = await seedHuman();
  if (split) await enableSplitKeys(human.accountId);
  return { accountId: human.accountId, userId: human.userId, caller: { cookie: human.cookie } as Caller };
}

/** A management key of the same account, which is not a person in the console. */
async function managementKeyFor(accountId: string, userId: string): Promise<Caller> {
  return { key: await seedManagementKey({ accountId, userId }) };
}

async function openaiConnection(caller: Caller) {
  const slug = `openai-${crypto.randomUUID().slice(0, 6)}`;
  const created = await send(caller, "POST", "/v2/admin/providers", { type: "openai", name: "OpenAI", slug, secret: SECRET });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  return { slug, id: created.body.provider.id as string };
}

const apiKeyConfig = (slug?: string) => ({
  authentication: { type: "api_key", end_user: { source: "none" } },
  routing: { providers: slug === undefined ? {} : { [slug]: { operations: ["openai.chat"] } } },
});

const attestConfig = {
  authentication: { type: "apple_app_attest", end_user: { source: "app_install" }, app_attest: { team_id: "AAAAAAAAAA", bundle_id: "com.example.app" } },
  routing: { providers: {} },
};

/** Creates an app as the console does: with no first key where split keys are on (ignored where they are off). */
async function createApp(caller: Caller, config: unknown, extra: Record<string, unknown> = { without_first_key: true }) {
  return send(caller, "POST", "/v2/admin/apps", { name: "Split app", config, ...extra });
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

/** A plan with a ceiling on active keys per app, as the hosted billing service answers it. */
function hosted(maxActiveKeysPerApp: number): Env {
  return {
    ...env,
    BILLING: { getTenantAccess: async () => ({ plan: { planKey: "p", planName: "P", isDefault: true, limits: { maxActiveKeysPerApp } }, subscription: null }) },
  } as unknown as Env;
}

/** A fake proof, for calls refused before the proof is read. */
const NO_PROOF = { challenge_id: "chl_aaaaaaaaaaaaaaaaaaaa", answer: "A".repeat(43) };

/** A root challenge for `purpose`, as the console asks for one. */
async function challenge(caller: Caller, purpose: "add_passkey" | "remove_passkey") {
  const made = await send(caller, "POST", "/v2/admin/split-keys/challenges", { purpose });
  expect(made.status, JSON.stringify(made.body)).toBe(201);
  return made.body as { id: string; purpose: string; sealed_challenge: string; expires_at: string };
}

/** Proof that this browser holds the account's root, for `purpose`. */
async function rootProof(caller: Caller, accountId: string, purpose: "add_passkey" | "remove_passkey") {
  return answerChallenge(rootOf(accountId), accountId, await challenge(caller, purpose));
}

/** Adds a passkey with a fresh root proof, as the console does. */
async function addPasskey(caller: Caller, accountId: string, body: Record<string, unknown>) {
  return send(caller, "POST", "/v2/admin/split-keys/passkeys", { ...body, root_proof: await rootProof(caller, accountId, "add_passkey") });
}

/** Removes a passkey with a fresh root proof, as the console does. */
async function removePasskey(caller: Caller, accountId: string, passkeyId: string) {
  return send(caller, "POST", `/v2/admin/split-keys/passkeys/${passkeyId}/remove`, { root_proof: await rootProof(caller, accountId, "remove_passkey") });
}

const rowCount = async (sql: string, ...binds: unknown[]) => (await env.DB.prepare(sql).bind(...binds).first<{ n: number }>())?.n ?? 0;

describe("split keys off: everything works as before, and nothing that needs a root does", () => {
  it("reports split keys off, and refuses a challenge, a passkey, and a browser-made key or share", async () => {
    const { accountId, caller } = await person(false);
    const state = await send(caller, "GET", "/v2/admin/split-keys");
    expect(state).toMatchObject({ status: 200, body: { account_id: accountId, mode: "off", root_public_key: null, passkeys: [] } });
    expect(state.body.prf_salt).toBe(await prfSalt(accountId));
    expect(state.body.prf_salt).toMatch(/^[A-Za-z0-9_-]{43}$/u);

    // Any 32 bytes stand in for a root: nothing is sealed to it, since every call is refused.
    const fakeRoot = crypto.getRandomValues(new Uint8Array(32));
    const passkey = await newPasskey(fakeRoot, accountId);
    expect(await send(caller, "POST", "/v2/admin/split-keys/passkeys", { ...passkey.body, root_proof: NO_PROOF })).toMatchObject({
      status: 409,
      body: { error: { code: "split_keys_off" } },
    });
    expect(await send(caller, "POST", "/v2/admin/split-keys/challenges", { purpose: "add_passkey" })).toMatchObject({ status: 409, body: { error: { code: "split_keys_off" } } });

    const app = await createApp(caller, apiKeyConfig());
    expect(app.status).toBe(201);
    const browserKey = await newAppKey(fakeRoot, accountId);
    expect(await send(caller, "POST", `/v2/admin/apps/${app.body.app.id}/keys/sealed`, browserKey.body)).toMatchObject({
      status: 409,
      body: { error: { code: "split_keys_off" } },
    });

    const attest = await createApp(caller, attestConfig);
    const share = await newShare(fakeRoot, accountId);
    expect(await send(caller, "POST", `/v2/admin/apps/${attest.body.app.id}/key-shares`, share.body)).toMatchObject({
      status: 409,
      body: { error: { code: "split_keys_off" } },
    });
    expect(await send(caller, "GET", `/v2/admin/apps/${attest.body.app.id}/key-shares`)).toMatchObject({ status: 200, body: { shares: [] } });

    expect(await rowCount("SELECT COUNT(*) AS n FROM account_passkey WHERE account_id = ?", accountId)).toBe(0);
    expect(await rowCount("SELECT COUNT(*) AS n FROM split_key_challenge WHERE account_id = ?", accountId)).toBe(0);
    expect(await rowCount("SELECT COUNT(*) AS n FROM key_slot WHERE account_id = ?", accountId)).toBe(0);
    expect(await rowCount("SELECT COUNT(*) AS n FROM app_key_share WHERE app_id = ?", attest.body.app.id)).toBe(0);
  });

  it("makes app keys on the server, shown once, as before", async () => {
    const { caller } = await person(false);
    const connection = await openaiConnection(caller);
    // As an older client sends it, and with the console's flag, which is ignored with split keys off.
    expect((await createApp(caller, apiKeyConfig(connection.slug), {})).body.api_key).toMatchObject({ key: expect.stringMatching(/^agw_/u) });
    const app = await createApp(caller, apiKeyConfig(connection.slug));
    expect(app.body.api_key).toMatchObject({ key: expect.stringMatching(/^agw_/u) });
    const second = await send(caller, "POST", `/v2/admin/apps/${app.body.app.id}/keys`, { name: "Second" });
    expect(second).toMatchObject({ status: 201, body: { key: expect.stringMatching(/^agw_/u) } });
    fetchSpy.mockResolvedValue(answered());
    expect((await chat(app.body.app.id, connection.slug, second.body.key)).status).toBe(200);
    expect(new Headers(fetchSpy.mock.calls[0]![1]?.headers).get("authorization")).toBe(`Bearer ${SECRET}`);
  });
});

describe("split keys on", () => {
  describe("passkeys", () => {
    it("adds a passkey whose keyslot opens only with its PRF output, and records its use", async () => {
      const { accountId, caller } = await person(true);
      const root = rootOf(accountId);
      const passkey = await newPasskey(root, accountId, "My laptop");
      const added = await addPasskey(caller, accountId, passkey.body);
      expect(added).toMatchObject({
        status: 201,
        body: { passkey: { id: passkey.body.id, name: "My laptop", credential_id: passkey.body.credential_id, last_used_at: null } },
      });

      // The keyslot is stored inside the KEK, bound to the account, the passkey and its kind.
      const slot = await env.DB.prepare("SELECT public_key, sealed_root FROM key_slot WHERE credential_kind = 'passkey' AND credential_id = ? AND account_id = ?")
        .bind(passkey.body.id, accountId)
        .first<{ public_key: string; sealed_root: string }>();
      expect(slot?.public_key).toBe(passkey.body.public_key);
      expect(slot?.sealed_root.startsWith("local1.")).toBe(true);
      expect(await open(TEST_VAULT_ENV, "keySlot", [accountId, passkey.body.id, "passkey"], slot!.sealed_root)).toBe(passkey.body.sealed_root);
      await expect(open(TEST_VAULT_ENV, "keySlot", [accountId, passkey.body.id, "api_key"], slot!.sealed_root)).rejects.toThrow();

      const state = await send(caller, "GET", "/v2/admin/split-keys");
      expect(state.body).toMatchObject({ mode: "on", root_public_key: expect.any(String), passkeys: [{ id: passkey.body.id }] });

      const unlocked = await send(caller, "POST", `/v2/admin/split-keys/passkeys/${passkey.body.id}/unlock`);
      expect(unlocked).toMatchObject({ status: 200, body: { passkey_id: passkey.body.id, root_public_key: state.body.root_public_key } });
      expect(await unlockWithPasskey(passkey.prf, unlocked.body.sealed_root, accountId, passkey.body.id)).toEqual(root);
      // Another passkey's output opens nothing.
      await expect(unlockWithPasskey(crypto.getRandomValues(new Uint8Array(32)), unlocked.body.sealed_root, accountId, passkey.body.id)).rejects.toThrow();
      expect((await send(caller, "GET", "/v2/admin/split-keys")).body.passkeys[0].last_used_at).toEqual(expect.any(String));
    });

    it("lets only a person signed in to the console add, unlock or remove one, and only in their own account", async () => {
      const { accountId, userId, caller } = await person(true);
      const other = await person(true);
      const passkey = await newPasskey(rootOf(accountId), accountId);
      expect((await addPasskey(caller, accountId, passkey.body)).status).toBe(201);
      const management = await managementKeyFor(accountId, userId);
      const another = await newPasskey(rootOf(accountId), accountId);
      for (const [method, path, body] of [
        ["POST", "/v2/admin/split-keys/challenges", { purpose: "add_passkey" }],
        ["POST", "/v2/admin/split-keys/passkeys", { ...another.body, root_proof: NO_PROOF }],
        ["POST", `/v2/admin/split-keys/passkeys/${passkey.body.id}/unlock`, undefined],
        ["POST", `/v2/admin/split-keys/passkeys/${passkey.body.id}/remove`, { root_proof: NO_PROOF }],
      ] as const) {
        expect(await send(management, method, path, body)).toMatchObject({ status: 403, body: { error: { code: "session_required" } } });
      }
      // The state is a read any credential of the account may make.
      expect((await send(management, "GET", "/v2/admin/split-keys")).body.passkeys).toHaveLength(1);
      // Another account's person finds no such passkey.
      expect((await send(other.caller, "POST", `/v2/admin/split-keys/passkeys/${passkey.body.id}/unlock`)).status).toBe(404);
      expect((await removePasskey(other.caller, other.accountId, passkey.body.id)).status).toBe(404);
    });

    it("refuses a keyslot that is not a sealed root, and a credential id taken already", async () => {
      const { accountId, caller } = await person(true);
      const passkey = await newPasskey(rootOf(accountId), accountId);
      expect(await addPasskey(caller, accountId, { ...passkey.body, sealed_root: `${passkey.body.sealed_root}A` })).toMatchObject({
        status: 400,
        body: { error: { code: "invalid_request", message: expect.stringContaining("sealed_root") } },
      });
      expect((await addPasskey(caller, accountId, passkey.body)).status).toBe(201);
      const again = await newPasskey(rootOf(accountId), accountId);
      expect(await addPasskey(caller, accountId, { ...again.body, credential_id: passkey.body.credential_id })).toMatchObject({
        status: 409,
        body: { error: { code: "conflict" } },
      });
      // Nothing half-written: the refused one has no keyslot.
      expect(await rowCount("SELECT COUNT(*) AS n FROM key_slot WHERE credential_id = ?", again.body.id)).toBe(0);
    });

    it("removes a passkey and its keyslot, but never the last one", async () => {
      const { accountId, caller } = await person(true);
      const first = await newPasskey(rootOf(accountId), accountId);
      const second = await newPasskey(rootOf(accountId), accountId);
      for (const passkey of [first, second]) expect((await addPasskey(caller, accountId, passkey.body)).status).toBe(201);
      expect(await removePasskey(caller, accountId, first.body.id)).toMatchObject({ status: 200, body: { removed: true } });
      expect(await rowCount("SELECT COUNT(*) AS n FROM key_slot WHERE credential_id = ?", first.body.id)).toBe(0);
      expect(await removePasskey(caller, accountId, second.body.id)).toMatchObject({ status: 409, body: { error: { code: "conflict" } } });
      expect(await rowCount("SELECT COUNT(*) AS n FROM key_slot WHERE credential_id = ?", second.body.id)).toBe(1);
      expect((await removePasskey(caller, accountId, first.body.id)).status).toBe(404);
    });
    it("adds or removes a passkey only with proof that the browser holds the root: a wrong, used, expired, other purpose's or other account's answer is refused", async () => {
      const { accountId, caller } = await person(true);
      const other = await person(true);
      const kept = await newPasskey(rootOf(accountId), accountId);
      expect((await addPasskey(caller, accountId, kept.body)).status).toBe(201);
      const planted = await newPasskey(crypto.getRandomValues(new Uint8Array(32)), accountId);
      const refused = { status: 403, body: { error: { code: "forbidden", message: expect.stringContaining("root") } } };
      const tryAdd = (root_proof: unknown) => send(caller, "POST", "/v2/admin/split-keys/passkeys", { ...planted.body, root_proof });

      // A wrong answer: what a stolen sign-in without the root can send. The challenge is used up too.
      const wrong = await challenge(caller, "add_passkey");
      expect(await tryAdd({ challenge_id: wrong.id, answer: "B".repeat(43) })).toMatchObject(refused);
      expect(await tryAdd(await answerChallenge(rootOf(accountId), accountId, wrong))).toMatchObject(refused);
      // An answer of the wrong form uses its challenge up too.
      const malformed = await challenge(caller, "add_passkey");
      expect(await tryAdd({ challenge_id: malformed.id, answer: "short" })).toMatchObject(refused);
      expect(await tryAdd(await answerChallenge(rootOf(accountId), accountId, malformed))).toMatchObject(refused);
      // Opened with another root, it does not open at all.
      await expect(answerChallenge(rootOf(other.accountId), accountId, await challenge(caller, "add_passkey"))).rejects.toThrow();

      // A right answer is used once.
      const once = await rootProof(caller, accountId, "add_passkey");
      const extra = await newPasskey(rootOf(accountId), accountId);
      expect((await send(caller, "POST", "/v2/admin/split-keys/passkeys", { ...extra.body, root_proof: once })).status).toBe(201);
      expect(await tryAdd(once)).toMatchObject(refused);

      // Expired.
      const late = await challenge(caller, "add_passkey");
      await env.DB.prepare("UPDATE split_key_challenge SET expires_at = ? WHERE id = ?").bind(Date.now() - 1, late.id).run();
      expect(await tryAdd(await answerChallenge(rootOf(accountId), accountId, late))).toMatchObject(refused);

      // Made for removing, used for adding; and the other way round.
      expect(await tryAdd(await rootProof(caller, accountId, "remove_passkey"))).toMatchObject(refused);
      expect(
        await send(caller, "POST", `/v2/admin/split-keys/passkeys/${extra.body.id}/remove`, { root_proof: await rootProof(caller, accountId, "add_passkey") }),
      ).toMatchObject(refused);

      // Another account's challenge, answered with that account's root.
      expect(await tryAdd(await rootProof(other.caller, other.accountId, "add_passkey"))).toMatchObject(refused);

      // Nothing was planted, and nothing was removed.
      expect(await rowCount("SELECT COUNT(*) AS n FROM account_passkey WHERE id = ?", planted.body.id)).toBe(0);
      expect(await rowCount("SELECT COUNT(*) AS n FROM key_slot WHERE credential_id = ?", planted.body.id)).toBe(0);
      expect(await rowCount("SELECT COUNT(*) AS n FROM account_passkey WHERE account_id = ?", accountId)).toBe(2);
      // Only the answer's hash is stored.
      const pending = await challenge(caller, "add_passkey");
      const proof = await answerChallenge(rootOf(accountId), accountId, pending);
      const stored = await env.DB.prepare("SELECT answer_hash FROM split_key_challenge WHERE id = ?").bind(pending.id).first<{ answer_hash: string }>();
      expect(stored?.answer_hash).toMatch(/^[0-9a-f]{64}$/u);
      expect(stored?.answer_hash).not.toContain(proof.answer);
    });
  });

  describe("app keys", () => {
    it("adds a key the browser made, which the server never sees, and it opens the account's provider keys", async () => {
      const { accountId, caller } = await person(true);
      const connection = await openaiConnection(caller);
      // The server makes no first key.
      const app = await createApp(caller, apiKeyConfig(connection.slug));
      expect(app).toMatchObject({ status: 201, body: { api_key: null } });
      const appId = app.body.app.id as string;

      const browserKey = await newAppKey(rootOf(accountId), accountId);
      const added = await send(caller, "POST", `/v2/admin/apps/${appId}/keys/sealed`, browserKey.body);
      expect(added).toMatchObject({ status: 201, body: { id: browserKey.body.id, key_prefix: browserKey.key.slice(0, 12), status: "active", last_used_at: null } });
      expect(added.body).not.toHaveProperty("key");
      expect((await send(caller, "GET", `/v2/admin/apps/${appId}/keys`)).body.keys).toEqual([expect.objectContaining({ id: browserKey.body.id })]);

      fetchSpy.mockResolvedValue(answered());
      expect((await chat(appId, connection.slug, browserKey.key)).status).toBe(200);
      expect(new Headers(fetchSpy.mock.calls[0]![1]?.headers).get("authorization")).toBe(`Bearer ${SECRET}`);

      // Revoking it deletes its keyslot, as for any key.
      expect((await send(caller, "POST", `/v2/admin/apps/${appId}/keys/${browserKey.body.id}/revoke`)).status).toBe(200);
      expect(await rowCount("SELECT COUNT(*) AS n FROM key_slot WHERE credential_id = ?", browserKey.body.id)).toBe(0);
    });

    it("never opens with a keyslot sealed for another credential or another kind", async () => {
      const { accountId, caller } = await person(true);
      const connection = await openaiConnection(caller);
      const appId = (await createApp(caller, apiKeyConfig(connection.slug))).body.app.id as string;
      const asPasskey = await newAppKey(rootOf(accountId), accountId, { kind: "passkey" });
      const asOtherKey = await newAppKey(rootOf(accountId), accountId, { id: "key_aaaaaaaaaaaaaaaaaaaa" });
      for (const made of [asPasskey, asOtherKey]) {
        // The server can't tell: only the key's owner could. It stores it, and it never opens.
        expect((await send(caller, "POST", `/v2/admin/apps/${appId}/keys/sealed`, made.body)).status).toBe(201);
        const response = await chat(appId, connection.slug, made.key);
        expect(response.status).toBe(502);
        expect(await response.json()).toMatchObject({ error: { code: "provider_unavailable" } });
      }
      expect(fetchSpy).not.toHaveBeenCalled();
    });

    it("lets only a person in the console add one, refuses an id or hash taken already, and counts it toward the plan's ceiling", async () => {
      const { accountId, userId, caller } = await person(true);
      const appId = (await createApp(caller, apiKeyConfig())).body.app.id as string;
      const browserKey = await newAppKey(rootOf(accountId), accountId);
      expect(await send(await managementKeyFor(accountId, userId), "POST", `/v2/admin/apps/${appId}/keys/sealed`, browserKey.body)).toMatchObject({
        status: 403,
        body: { error: { code: "session_required" } },
      });
      expect((await send(caller, "POST", `/v2/admin/apps/${appId}/keys/sealed`, browserKey.body, hosted(1))).status).toBe(201);
      const next = await newAppKey(rootOf(accountId), accountId);
      expect(await send(caller, "POST", `/v2/admin/apps/${appId}/keys/sealed`, next.body, hosted(1))).toMatchObject({
        status: 409,
        body: { error: { code: "billing_plan_limit_reached", data: { limit: 1, used: 1 } } },
      });
      expect(await send(caller, "POST", `/v2/admin/apps/${appId}/keys/sealed`, { ...next.body, key_hash: browserKey.body.key_hash })).toMatchObject({
        status: 409,
        body: { error: { code: "conflict" } },
      });
      expect(await rowCount("SELECT COUNT(*) AS n FROM key_slot WHERE credential_id = ?", next.body.id)).toBe(0);
    });

    it("refuses every key the server would make: a new key, a reserved one, and an app's first key unless the console asks for none", async () => {
      const { caller } = await person(true);
      const appId = (await createApp(caller, apiKeyConfig())).body.app.id as string;
      expect(await send(caller, "POST", `/v2/admin/apps/${appId}/keys`, { name: "Server key" })).toMatchObject({
        status: 409,
        body: { error: { code: "split_keys_unsupported", message: expect.stringContaining("console") } },
      });
      expect(await send(caller, "POST", `/v2/admin/reserved/apps/${appId}/keys`, { name: "Reserved key" })).toMatchObject({
        status: 409,
        body: { error: { code: "split_keys_unsupported" } },
      });
      // An app-key app, as an older client creates one, or through a handoff: refused, and nothing is made.
      const apps = await rowCount("SELECT COUNT(*) AS n FROM app WHERE account_id = (SELECT account_id FROM app WHERE id = ?)", appId);
      expect(await createApp(caller, apiKeyConfig(), {})).toMatchObject({
        status: 409,
        body: { error: { code: "split_keys_unsupported", message: expect.stringContaining("console") } },
      });
      expect(await send(caller, "POST", "/v2/admin/reserved/apps", { name: "Handed", config: apiKeyConfig() })).toMatchObject({
        status: 409,
        body: { error: { code: "split_keys_unsupported" } },
      });
      expect(await rowCount("SELECT COUNT(*) AS n FROM app WHERE account_id = (SELECT account_id FROM app WHERE id = ?)", appId)).toBe(apps);
      // The console's create makes the app with no key; an App Attest app needs no flag.
      expect(await rowCount("SELECT COUNT(*) AS n FROM app_key WHERE app_id = ?", appId)).toBe(0);
      expect((await createApp(caller, attestConfig, {})).status).toBe(201);
    });
  });

  describe("iOS shares", () => {
    it("adds a share the browser made, lists it with its dates, and revokes it with its keyslot", async () => {
      const { accountId, caller } = await person(true);
      const appId = (await createApp(caller, attestConfig)).body.app.id as string;
      const made = await newShare(rootOf(accountId), accountId);
      const added = await send(caller, "POST", `/v2/admin/apps/${appId}/key-shares`, made.body);
      expect(added).toMatchObject({ status: 201, body: { id: made.body.id, name: "Release 1.0", status: "active", created_at: expect.any(String), last_used_at: null } });
      expect(JSON.stringify(added.body)).not.toContain(made.share);
      expect((await send(caller, "GET", `/v2/admin/apps/${appId}/key-shares`)).body).toEqual({ app_id: appId, shares: [added.body] });

      // The share opens at /auth/token as one phase 3 made does.
      await expect(checkShare(env, appId, accountId, made.share)).resolves.toBe(made.body.id);

      const revoked = await send(caller, "POST", `/v2/admin/apps/${appId}/key-shares/${made.body.id}/revoke`);
      expect(revoked).toMatchObject({ status: 200, body: { app_id: appId, share: { id: made.body.id, status: "revoked" } } });
      expect(await rowCount("SELECT COUNT(*) AS n FROM key_slot WHERE credential_id = ?", made.body.id)).toBe(0);
      await expect(checkShare(env, appId, accountId, made.share)).rejects.toMatchObject({ status: 401 });
      expect((await send(caller, "POST", `/v2/admin/apps/${appId}/key-shares/shr_aaaaaaaaaaaaaaaaaaaa/revoke`)).status).toBe(404);
    });

    it("refuses a revoked share by its status alone, even with its keyslot kept (Fable, #253)", async () => {
      const { accountId, caller } = await person(true);
      const appId = (await createApp(caller, attestConfig)).body.app.id as string;
      const made = await newShare(rootOf(accountId), accountId);
      expect((await send(caller, "POST", `/v2/admin/apps/${appId}/key-shares`, made.body)).status).toBe(201);
      await expect(lookupActiveShareById(env, made.body.id)).resolves.not.toBeNull();
      await env.DB.prepare("UPDATE app_key_share SET status = 'revoked' WHERE id = ?").bind(made.body.id).run();
      expect(await rowCount("SELECT COUNT(*) AS n FROM key_slot WHERE credential_id = ?", made.body.id)).toBe(1);
      await expect(checkShare(env, appId, accountId, made.share)).rejects.toMatchObject({ status: 401 });
      clearCaches();
      await expect(lookupActiveShareById(env, made.body.id)).resolves.toBeNull();
    });

    it("counts shares toward the app's ceiling on active keys, lets only a person in the console add one, and only for an App Attest app", async () => {
      const { accountId, userId, caller } = await person(true);
      const appId = (await createApp(caller, attestConfig)).body.app.id as string;
      const first = await newShare(rootOf(accountId), accountId);
      const second = await newShare(rootOf(accountId), accountId);
      const management = await managementKeyFor(accountId, userId);
      expect(await send(management, "POST", `/v2/admin/apps/${appId}/key-shares`, first.body)).toMatchObject({ status: 403, body: { error: { code: "session_required" } } });
      expect((await send(caller, "POST", `/v2/admin/apps/${appId}/key-shares`, first.body, hosted(1))).status).toBe(201);
      expect(await send(caller, "POST", `/v2/admin/apps/${appId}/key-shares`, second.body, hosted(1))).toMatchObject({
        status: 409,
        body: { error: { code: "billing_plan_limit_reached", data: { limit: 1, used: 1 } } },
      });
      // A revoked share no longer counts; revoking takes the manage grant, from any credential.
      expect((await send(management, "POST", `/v2/admin/apps/${appId}/key-shares/${first.body.id}/revoke`)).status).toBe(200);
      expect((await send(caller, "POST", `/v2/admin/apps/${appId}/key-shares`, second.body, hosted(1))).status).toBe(201);

      const keyApp = (await createApp(caller, apiKeyConfig())).body.app.id as string;
      const third = await newShare(rootOf(accountId), accountId);
      expect((await send(caller, "POST", `/v2/admin/apps/${keyApp}/key-shares`, third.body)).status).toBe(400);
      expect((await send(caller, "GET", `/v2/admin/apps/${keyApp}/key-shares`)).status).toBe(400);
    });
  });

  describe("ElevenLabs agents (#275)", () => {
    it("can't be newly listed with split keys on: the save says plainly that agent checks don't work yet, and reads nothing", async () => {
      const { caller } = await person(true);
      const slug = `elevenlabs-${crypto.randomUUID().slice(0, 6)}`;
      expect((await send(caller, "POST", "/v2/admin/providers", { type: "elevenlabs", name: "ElevenLabs", slug, secret: EL_SECRET })).status).toBe(201);
      const config = {
        authentication: { type: "api_key", end_user: { source: "none" } },
        routing: { providers: { [slug]: { operations: ["elevenlabs.agent"], models: [AGENT] } } },
      };
      const saved = await createApp(caller, config);
      expect(saved).toMatchObject({ status: 409, body: { error: { code: "split_keys_unsupported", message: expect.stringContaining("don't work with split keys on yet") } } });
      // A key in the body is no way around it: the field does not exist.
      expect((await createApp(caller, config, { without_first_key: true, agent_keys: { [slug]: EL_SECRET } })).status).toBe(400);
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });
});
