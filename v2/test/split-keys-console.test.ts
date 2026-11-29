/**
 * Split keys, phase 2a (plan step 8j): the server side of passkeys in the
 * console. Unlocking with a passkey (passkeys are seeded here, as turning
 * split keys on will add the first one in phase 4); app keys and iOS shares
 * the browser makes, so the server never sees one; the iOS share API; and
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
import { newAppKey, newShare, unlockWithPasskey } from "./split-keys-browser.ts";
import { addPasskey, enableSplitKeys, rootOf } from "./split-keys.ts";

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

const rowCount = async (sql: string, ...binds: unknown[]) => (await env.DB.prepare(sql).bind(...binds).first<{ n: number }>())?.n ?? 0;

describe("split keys off: everything works as before, and nothing that needs a root does", () => {
  it("reports split keys off, and refuses an unlock, and a browser-made key or share", async () => {
    const { accountId, caller } = await person(false);
    const state = await send(caller, "GET", "/v2/admin/split-keys");
    expect(state).toMatchObject({ status: 200, body: { account_id: accountId, mode: "off", root_public_key: null, passkeys: [] } });
    expect(state.body.prf_salt).toBe(await prfSalt(accountId));
    expect(state.body.prf_salt).toMatch(/^[A-Za-z0-9_-]{43}$/u);

    // Any 32 bytes stand in for a root: nothing is sealed to it, since every call is refused.
    const fakeRoot = crypto.getRandomValues(new Uint8Array(32));
    expect(await send(caller, "POST", "/v2/admin/split-keys/passkeys/psk_aaaaaaaaaaaaaaaaaaaa/unlock")).toMatchObject({
      status: 409,
      body: { error: { code: "split_keys_off" } },
    });

    const app = await createApp(caller, apiKeyConfig());
    expect(app.status).toBe(201);
    const browserKey = await newAppKey(fakeRoot, accountId, { appId: app.body.app.id });
    expect(await send(caller, "POST", `/v2/admin/apps/${app.body.app.id}/keys/sealed`, browserKey.body)).toMatchObject({
      status: 409,
      body: { error: { code: "split_keys_off" } },
    });

    const attest = await createApp(caller, attestConfig);
    const share = await newShare(fakeRoot, accountId, { appId: attest.body.app.id });
    expect(await send(caller, "POST", `/v2/admin/apps/${attest.body.app.id}/key-shares`, share.body)).toMatchObject({
      status: 409,
      body: { error: { code: "split_keys_off" } },
    });
    expect(await send(caller, "GET", `/v2/admin/apps/${attest.body.app.id}/key-shares`)).toMatchObject({ status: 200, body: { shares: [] } });

    expect(await rowCount("SELECT COUNT(*) AS n FROM key_slot WHERE account_id = ?", accountId)).toBe(0);
    expect(await rowCount("SELECT COUNT(*) AS n FROM app_key_share WHERE app_id = ?", attest.body.app.id)).toBe(0);
  });

  it("ignores the console's no-first-key flag: an app-key app gets its first key, as before", async () => {
    const { caller } = await person(false);
    for (const extra of [{}, { without_first_key: true }]) {
      expect((await createApp(caller, apiKeyConfig(), extra)).body.api_key).toMatchObject({ key: expect.stringMatching(/^agw_/u) });
    }
  });
});

describe("split keys on", () => {
  describe("passkeys", () => {
    it("unlock with a passkey's keyslot, stored inside the KEK, which opens only with its PRF output", async () => {
      const { accountId, caller } = await person(true);
      const root = rootOf(accountId);
      const passkey = await addPasskey(accountId, "My laptop");

      // The keyslot is stored inside the KEK, bound to the account, the passkey and its kind.
      const slot = await env.DB.prepare("SELECT sealed_root FROM key_slot WHERE credential_kind = 'passkey' AND credential_id = ? AND account_id = ?")
        .bind(passkey.id, accountId)
        .first<{ sealed_root: string }>();
      expect(slot?.sealed_root.startsWith("local1.")).toBe(true);
      await expect(open(TEST_VAULT_ENV, "keySlot", [accountId, passkey.id, "api_key"], slot!.sealed_root)).rejects.toThrow();

      const state = await send(caller, "GET", "/v2/admin/split-keys");
      expect(state.body).toMatchObject({ mode: "on", root_public_key: expect.any(String), passkeys: [{ id: passkey.id, name: "My laptop", credential_id: passkey.credentialId }] });

      const unlocked = await send(caller, "POST", `/v2/admin/split-keys/passkeys/${passkey.id}/unlock`);
      expect(unlocked).toMatchObject({ status: 200, body: { sealed_root: expect.stringMatching(/^agwsplit1\./u) } });
      expect(Object.keys(unlocked.body)).toEqual(["sealed_root"]);
      expect(await unlockWithPasskey(passkey.prf, unlocked.body.sealed_root, accountId, passkey.id)).toEqual(root);
      // Another passkey's output opens nothing.
      await expect(unlockWithPasskey(crypto.getRandomValues(new Uint8Array(32)), unlocked.body.sealed_root, accountId, passkey.id)).rejects.toThrow();
    });

    it("unlock only for a person signed in to the console, and only in their own account", async () => {
      const { accountId, userId } = await person(true);
      const other = await person(true);
      const passkey = await addPasskey(accountId);
      const management = await managementKeyFor(accountId, userId);
      expect(await send(management, "POST", `/v2/admin/split-keys/passkeys/${passkey.id}/unlock`)).toMatchObject({
        status: 403,
        body: { error: { code: "session_required" } },
      });
      // The state is a read any credential of the account may make.
      expect((await send(management, "GET", "/v2/admin/split-keys")).body.passkeys).toHaveLength(1);
      // Another account's person finds no such passkey.
      expect((await send(other.caller, "POST", `/v2/admin/split-keys/passkeys/${passkey.id}/unlock`)).status).toBe(404);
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

      const browserKey = await newAppKey(rootOf(accountId), accountId, { appId });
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
      const asPasskey = await newAppKey(rootOf(accountId), accountId, { kind: "passkey", appId });
      const asOtherKey = await newAppKey(rootOf(accountId), accountId, { id: "key_aaaaaaaaaaaaaaaaaaaa", appId });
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
      const browserKey = await newAppKey(rootOf(accountId), accountId, { appId });
      expect(await send(await managementKeyFor(accountId, userId), "POST", `/v2/admin/apps/${appId}/keys/sealed`, browserKey.body)).toMatchObject({
        status: 403,
        body: { error: { code: "session_required" } },
      });
      expect((await send(caller, "POST", `/v2/admin/apps/${appId}/keys/sealed`, browserKey.body, hosted(1))).status).toBe(201);
      const next = await newAppKey(rootOf(accountId), accountId, { appId });
      expect(await send(caller, "POST", `/v2/admin/apps/${appId}/keys/sealed`, next.body, hosted(1))).toMatchObject({
        status: 409,
        body: { error: { code: "billing_plan_limit_reached", data: { limit: 1, used: 1 } } },
      });
      // The same key again: a new id would not help, and the advice says so.
      expect(await send(caller, "POST", `/v2/admin/apps/${appId}/keys/sealed`, { ...next.body, key_hash: browserKey.body.key_hash })).toMatchObject({
        status: 409,
        body: { error: { code: "conflict", message: expect.stringContaining("make a new key") } },
      });
      // A taken id: a new id helps.
      const sameId = (await newAppKey(rootOf(accountId), accountId, { appId, keyId: browserKey.body.id })).body;
      expect(await send(caller, "POST", `/v2/admin/apps/${appId}/keys/sealed`, sameId)).toMatchObject({
        status: 409,
        body: { error: { code: "conflict", message: expect.stringContaining("new id") } },
      });
      expect(await rowCount("SELECT COUNT(*) AS n FROM key_slot WHERE credential_id = ?", next.body.id)).toBe(0);
      // A keyslot that is not a sealed root is refused before anything is written.
      expect(await send(caller, "POST", `/v2/admin/apps/${appId}/keys/sealed`, { ...next.body, sealed_root: `${next.body.sealed_root}A` })).toMatchObject({
        status: 400,
        body: { error: { code: "invalid_request", message: expect.stringContaining("sealed_root") } },
      });
    });

    it("refuses every key the server would make: a new key, and an app's first key unless the console asks for none", async () => {
      const { caller } = await person(true);
      const appId = (await createApp(caller, apiKeyConfig())).body.app.id as string;
      expect(await send(caller, "POST", `/v2/admin/apps/${appId}/keys`, { name: "Server key" })).toMatchObject({
        status: 409,
        body: { error: { code: "split_keys_unsupported", message: expect.stringContaining("console") } },
      });
      // An app-key app, as an older client creates one: refused, and nothing is made.
      const apps = await rowCount("SELECT COUNT(*) AS n FROM app WHERE account_id = (SELECT account_id FROM app WHERE id = ?)", appId);
      expect(await createApp(caller, apiKeyConfig(), {})).toMatchObject({
        status: 409,
        body: { error: { code: "split_keys_unsupported", message: expect.stringContaining("console") } },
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
      const made = await newShare(rootOf(accountId), accountId, { appId });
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
      const made = await newShare(rootOf(accountId), accountId, { appId });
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
      const first = await newShare(rootOf(accountId), accountId, { appId });
      const second = await newShare(rootOf(accountId), accountId, { appId });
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
      const third = await newShare(rootOf(accountId), accountId, { appId: keyApp });
      expect((await send(caller, "POST", `/v2/admin/apps/${keyApp}/key-shares`, third.body)).status).toBe(400);
      expect((await send(caller, "GET", `/v2/admin/apps/${keyApp}/key-shares`)).status).toBe(400);
    });
  });

  describe("keys an agent or the CLI asks for (phase 5b)", () => {
    const CONSOLE = "https://console.gateway.test";

    /** The reveal page's call: from the console's own origin, signed in. */
    async function fromRevealPage(caller: Caller, path: string) {
      const headers = new Headers({ "content-type": "application/json", origin: CONSOLE, "x-console-request": "1" });
      if ("cookie" in caller) headers.set("cookie", caller.cookie);
      const ctx = createExecutionContext();
      const response = await worker.fetch(new Request(`${CONSOLE}${path}`, { method: "POST", headers }), env, ctx);
      const text = await response.text();
      await waitOnExecutionContext(ctx);
      return { status: response.status, body: (text ? JSON.parse(text) : null) as Record<string, any> };
    }

    /** Reserves, then executes, as an agent does. */
    async function reserved(caller: Caller, path: string, body: Record<string, unknown>) {
      const reservation = await send(caller, "POST", path, body);
      expect(reservation.status, JSON.stringify(reservation.body)).toBe(200);
      return send(caller, "POST", path, { ...body, handle: reservation.body.handle });
    }

    it("makes no key on the server: the person makes it on the reveal page, once, as any key the console makes", async () => {
      const { accountId, userId, caller } = await person(true);
      const management = await managementKeyFor(accountId, userId);
      const connection = await openaiConnection(caller);
      const appId = (await createApp(caller, apiKeyConfig(connection.slug))).body.app.id as string;

      const created = await reserved(management, `/v2/admin/reserved/apps/${appId}/keys`, { name: "Agent key" });
      expect(created).toMatchObject({
        status: 200,
        body: { state: "created", app_id: appId, api_key: null, key_to_make: { name: "Agent key" }, reveal_url: `${CONSOLE}/v2/reveal/${created.body.id}` },
      });
      expect(await rowCount("SELECT COUNT(*) AS n FROM app_key WHERE app_id = ?", appId)).toBe(0);
      expect((await send(management, "GET", `/v2/admin/operations/${created.body.id}`)).body).toMatchObject({
        state: "completed",
        result: { app_id: appId, api_key: null, key_to_make: { name: "Agent key" } },
        reveal_url: created.body.reveal_url,
      });

      // The page spends the operation once, and gets only what to make: no key exists anywhere yet.
      const spent = await fromRevealPage(caller, `/v2/admin/operations/${created.body.id}/reveal`);
      expect(spent).toMatchObject({ status: 200, body: { result: { app_id: appId, key_to_make: { name: "Agent key" } } } });
      expect(spent.body.result).not.toHaveProperty("api_key");
      expect((await fromRevealPage(caller, `/v2/admin/operations/${created.body.id}/reveal`)).status).toBe(409);
      expect((await send(management, "GET", `/v2/admin/operations/${created.body.id}`)).body).not.toHaveProperty("reveal_url");

      // Then it sends the key it made, tagged, as on the Keys tab; the key works.
      const browserKey = await newAppKey(rootOf(accountId), accountId, { appId });
      expect((await send(caller, "POST", `/v2/admin/apps/${appId}/keys/sealed`, { ...browserKey.body, name: "Agent key" })).status).toBe(201);
      fetchSpy.mockResolvedValue(answered());
      expect((await chat(appId, connection.slug, browserKey.key)).status).toBe(200);
    });

    it("makes a new app-key app with no first key, which the person makes on the reveal page", async () => {
      const { accountId, userId, caller } = await person(true);
      const management = await managementKeyFor(accountId, userId);
      const created = await reserved(management, "/v2/admin/reserved/apps", { name: "Agent app", config: apiKeyConfig() });
      expect(created).toMatchObject({ status: 200, body: { state: "created", api_key: null, key_to_make: { name: "Initial key" }, reveal_url: expect.any(String) } });
      expect(await rowCount("SELECT COUNT(*) AS n FROM app_key WHERE app_id = ?", created.body.app.id)).toBe(0);
      expect(await fromRevealPage(caller, `/v2/admin/operations/${created.body.id}/reveal`)).toMatchObject({
        status: 200,
        body: { result: { app: { id: created.body.app.id }, key_to_make: { name: "Initial key" } } },
      });
      // An App Attest app needs no key, as before.
      const attest = await reserved(management, "/v2/admin/reserved/apps", { name: "Agent iOS app", config: attestConfig });
      expect(attest.body).toMatchObject({ state: "created", api_key: null });
      expect(attest.body).not.toHaveProperty("key_to_make");
      expect(attest.body).not.toHaveProperty("reveal_url");
    });

    it("makes the key on the server as before with split keys off", async () => {
      const { accountId, userId, caller } = await person(false);
      const management = await managementKeyFor(accountId, userId);
      const appId = (await createApp(caller, apiKeyConfig())).body.app.id as string;
      const created = await reserved(management, `/v2/admin/reserved/apps/${appId}/keys`, { name: "Agent key" });
      expect(created).toMatchObject({ status: 200, body: { state: "created", api_key: { name: "Agent key" }, reveal_url: expect.any(String) } });
      expect(created.body).not.toHaveProperty("key_to_make");
      expect(await rowCount("SELECT COUNT(*) AS n FROM app_key WHERE app_id = ?", appId)).toBe(2);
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
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });
});
