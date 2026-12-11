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
  routing: { providers: slug === undefined ? {} : { [slug]: { provider_endpoints: ["POST /v1/chat/completions"] } } },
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
    // With no PASSKEY_DOMAIN, passkeys belong to the console's own host: the field is left out.
    expect(state.body).not.toHaveProperty("passkey_domain");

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
    expect(await send(caller, "POST", `/v2/admin/apps/${attest.body.app.id}/keys/sealed`, share.body)).toMatchObject({
      status: 409,
      body: { error: { code: "split_keys_off" } },
    });
    // An iOS app has app keys only with split keys: each way to reach them says so clearly.
    const iosKeysOff = { status: 409, body: { error: { code: "split_keys_off", message: expect.stringContaining("This iOS app has publishable keys only with split keys") } } };
    expect(await send(caller, "GET", `/v2/admin/apps/${attest.body.app.id}/keys`)).toMatchObject(iosKeysOff);
    expect(await send(caller, "POST", `/v2/admin/apps/${attest.body.app.id}/keys`, { name: "Nope" })).toMatchObject(iosKeysOff);
    expect(await send(caller, "POST", `/v2/admin/apps/${attest.body.app.id}/keys/${share.body.id}/revoke`)).toMatchObject(iosKeysOff);

    expect(await rowCount("SELECT COUNT(*) AS n FROM key_slot WHERE account_id = ?", accountId)).toBe(0);
    expect(await rowCount("SELECT COUNT(*) AS n FROM app_key_share WHERE app_id = ?", attest.body.app.id)).toBe(0);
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
      expect(unlocked).toMatchObject({ status: 200, body: { sealed_root: expect.stringMatching(/^agwsplit2\./u) } });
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

  });

  describe("an iOS app's keys", () => {
    it("adds a key the browser made, lists it with its dates, and revokes it with its keyslot", async () => {
      const { accountId, caller } = await person(true);
      const appId = (await createApp(caller, attestConfig)).body.app.id as string;
      const made = await newShare(rootOf(accountId), accountId, { appId });
      const added = await send(caller, "POST", `/v2/admin/apps/${appId}/keys/sealed`, made.body);
      expect(added).toMatchObject({
        status: 201,
        body: { id: made.body.id, name: "Release 1.0", key_prefix: made.body.id.slice(0, 12), status: "active", created_at: expect.any(String), last_used_at: null },
      });
      expect(JSON.stringify(added.body)).not.toContain(made.share);
      expect((await send(caller, "GET", `/v2/admin/apps/${appId}/keys`)).body).toEqual({ app_id: appId, keys: [added.body] });

      // The share opens at /auth/token as one phase 3 made does.
      await expect(checkShare(env, appId, accountId, made.share)).resolves.toBe(made.body.id);

      const revoked = await send(caller, "POST", `/v2/admin/apps/${appId}/keys/${made.body.id}/revoke`);
      expect(revoked).toMatchObject({ status: 200, body: { app_id: appId, key: { id: made.body.id, status: "revoked" } } });
      expect(await rowCount("SELECT COUNT(*) AS n FROM key_slot WHERE credential_id = ?", made.body.id)).toBe(0);
      await expect(checkShare(env, appId, accountId, made.share)).rejects.toMatchObject({ status: 401 });
      expect((await send(caller, "POST", `/v2/admin/apps/${appId}/keys/shr_aaaaaaaaaaaaaaaaaaaa/revoke`)).status).toBe(404);
    });

    it("refuses a revoked key by its status alone, even with its keyslot kept (Fable, #253)", async () => {
      const { accountId, caller } = await person(true);
      const appId = (await createApp(caller, attestConfig)).body.app.id as string;
      const made = await newShare(rootOf(accountId), accountId, { appId });
      expect((await send(caller, "POST", `/v2/admin/apps/${appId}/keys/sealed`, made.body)).status).toBe(201);
      await expect(lookupActiveShareById(env, made.body.id)).resolves.not.toBeNull();
      await env.DB.prepare("UPDATE app_key_share SET status = 'revoked' WHERE id = ?").bind(made.body.id).run();
      expect(await rowCount("SELECT COUNT(*) AS n FROM key_slot WHERE credential_id = ?", made.body.id)).toBe(1);
      await expect(checkShare(env, appId, accountId, made.share)).rejects.toMatchObject({ status: 401 });
      clearCaches();
      await expect(lookupActiveShareById(env, made.body.id)).resolves.toBeNull();
    });

    it("counts an iOS app's keys toward its ceiling on active keys, lets only a person in the console add one, and checks the key fits the app", async () => {
      const { accountId, userId, caller } = await person(true);
      const appId = (await createApp(caller, attestConfig)).body.app.id as string;
      const first = await newShare(rootOf(accountId), accountId, { appId });
      const second = await newShare(rootOf(accountId), accountId, { appId });
      const management = await managementKeyFor(accountId, userId);
      expect(await send(management, "POST", `/v2/admin/apps/${appId}/keys/sealed`, first.body)).toMatchObject({ status: 403, body: { error: { code: "session_required" } } });
      expect((await send(caller, "POST", `/v2/admin/apps/${appId}/keys/sealed`, first.body, hosted(1))).status).toBe(201);
      expect(await send(caller, "POST", `/v2/admin/apps/${appId}/keys/sealed`, second.body, hosted(1))).toMatchObject({
        status: 409,
        body: { error: { code: "billing_plan_limit_reached", data: { limit: 1, used: 1 } } },
      });
      // A revoked key no longer counts; revoking takes the manage grant, from any credential.
      expect((await send(management, "POST", `/v2/admin/apps/${appId}/keys/${first.body.id}/revoke`)).status).toBe(200);
      expect((await send(caller, "POST", `/v2/admin/apps/${appId}/keys/sealed`, second.body, hosted(1))).status).toBe(201);

      const keyApp = (await createApp(caller, apiKeyConfig())).body.app.id as string;
      const third = await newShare(rootOf(accountId), accountId, { appId: keyApp });
      // An iOS app's key doesn't fit a server app, nor a server app's key an iOS app.
      expect(await send(caller, "POST", `/v2/admin/apps/${keyApp}/keys/sealed`, third.body)).toMatchObject({ status: 400, body: { error: { code: "invalid_request" } } });
      const serverKey = await newAppKey(rootOf(accountId), accountId, { appId });
      expect(await send(caller, "POST", `/v2/admin/apps/${appId}/keys/sealed`, serverKey.body)).toMatchObject({ status: 400, body: { error: { code: "invalid_request" } } });
      // The server never makes an iOS app's key: the console makes it with the passkey.
      expect(await send(caller, "POST", `/v2/admin/apps/${appId}/keys`, { name: "Nope" })).toMatchObject({ status: 409, body: { error: { code: "split_keys_unsupported" } } });
    });
  });

  describe("keys an agent or the CLI asks for (phase 5b)", () => {
    // It names the app's account, so the console opens it there (Sol, #284 round 2).
    let account = "";
    const KEYS_PAGE = (appId: string) => `https://console.gateway.test/apps/${appId}/keys?account_id=${account}`;

    /** Reserves, then executes, as an agent does. */
    async function reserved(caller: Caller, path: string, body: Record<string, unknown>) {
      const reservation = await send(caller, "POST", path, body);
      if (reservation.status !== 200) return reservation;
      return send(caller, "POST", path, { ...body, handle: reservation.body.handle });
    }

    it("refuses a key, direct or reserved, naming the app's Keys page, and makes nothing", async () => {
      const { accountId, userId, caller } = await person(true);
      account = accountId;
      const management = await managementKeyFor(accountId, userId);
      const appId = (await createApp(caller, apiKeyConfig())).body.app.id as string;
      for (const path of [`/v2/admin/apps/${appId}/keys`, `/v2/admin/reserved/apps/${appId}/keys`]) {
        expect(await send(management, "POST", path, { name: "Agent key" })).toMatchObject({
          status: 409,
          body: { error: { code: "split_keys_unsupported", message: expect.stringContaining(KEYS_PAGE(appId)), data: { reason: "app_key", make_key_at: KEYS_PAGE(appId) } } },
        });
      }
      expect(await rowCount("SELECT COUNT(*) AS n FROM app_key WHERE app_id = ?", appId)).toBe(0);
    });

    it("makes a new app-key app with no key when asked for none, naming its Keys page, and refuses one that is not", async () => {
      const { accountId, userId } = await person(true);
      account = accountId;
      const management = await managementKeyFor(accountId, userId);
      expect(await reserved(management, "/v2/admin/reserved/apps", { name: "Agent app", config: apiKeyConfig() })).toMatchObject({
        status: 409,
        body: { error: { code: "split_keys_unsupported", data: { reason: "first_key" } } },
      });
      // A direct create, as an older client sends it, is refused the same way.
      expect(await createApp(management, apiKeyConfig(), {})).toMatchObject({ status: 409, body: { error: { code: "split_keys_unsupported" } } });
      const created = await reserved(management, "/v2/admin/reserved/apps", { name: "Agent app", config: apiKeyConfig(), without_first_key: true });
      expect(created).toMatchObject({ status: 200, body: { state: "created", api_key: null, make_key_at: KEYS_PAGE(created.body.app.id) } });
      expect(created.body).not.toHaveProperty("reveal_url");
      expect(await rowCount("SELECT COUNT(*) AS n FROM app_key WHERE app_id = ?", created.body.app.id)).toBe(0);
      // The direct create says the same.
      const direct = await createApp(management, apiKeyConfig());
      expect(direct).toMatchObject({ status: 201, body: { api_key: null, make_key_at: KEYS_PAGE(direct.body.app.id) } });
      // An App Attest app has no key to make.
      expect((await createApp(management, attestConfig)).body).not.toHaveProperty("make_key_at");
    });

    it("gives the refusal's reason whether or not a console address is set (Sol, #284 round 3)", async () => {
      const { accountId, userId, caller } = await person(true);
      const management = await managementKeyFor(accountId, userId);
      const appId = (await createApp(caller, apiKeyConfig())).body.app.id as string;
      const noConsole = { ...env, CONSOLE_ORIGIN: "" } as unknown as Env;
      const refused = await send(management, "POST", `/v2/admin/apps/${appId}/keys`, { name: "Key" }, noConsole);
      expect(refused).toMatchObject({ status: 409, body: { error: { code: "split_keys_unsupported", data: { reason: "app_key" } } } });
      expect(refused.body.error.data).not.toHaveProperty("make_key_at");
    });

    it("ignores the flag with split keys off: the key is made on the server as before", async () => {
      const { accountId, userId, caller } = await person(false);
      const management = await managementKeyFor(accountId, userId);
      const created = await reserved(management, "/v2/admin/reserved/apps", { name: "Agent app", config: apiKeyConfig(), without_first_key: true });
      expect(created).toMatchObject({ status: 200, body: { state: "created", api_key: { name: "Initial key" }, reveal_url: expect.any(String) } });
      expect(created.body).not.toHaveProperty("make_key_at");
      // The console's direct create, which sends the flag, gets its first key too.
      const direct = await createApp(caller, apiKeyConfig());
      expect(direct.body.api_key).toMatchObject({ key: expect.stringMatching(/^sec_/u) });
      const appId = direct.body.app.id as string;
      expect((await reserved(management, `/v2/admin/reserved/apps/${appId}/keys`, { name: "Agent key" })).body).toMatchObject({ state: "created", api_key: { name: "Agent key" } });
    });
  });

  describe("ElevenLabs agents (#275)", () => {
    it("can't be newly listed with split keys on: the save says plainly that agent checks don't work yet, and reads nothing", async () => {
      const { caller } = await person(true);
      const slug = `elevenlabs-${crypto.randomUUID().slice(0, 6)}`;
      expect((await send(caller, "POST", "/v2/admin/providers", { type: "elevenlabs", name: "ElevenLabs", slug, secret: EL_SECRET })).status).toBe(201);
      const config = {
        authentication: { type: "api_key", end_user: { source: "none" } },
        routing: { providers: { [slug]: { provider_endpoints: ["WS /v1/convai/conversation"], models: [AGENT] } } },
      };
      const saved = await createApp(caller, config);
      expect(saved).toMatchObject({ status: 409, body: { error: { code: "split_keys_unsupported", message: expect.stringContaining("don't work with split keys on yet") } } });
      expect(fetchSpy).not.toHaveBeenCalled();
    });
  });
});

describe("the domain passkeys belong to", () => {
  const withDomain = (domain: string) => ({ ...env, PASSKEY_DOMAIN: domain }) as unknown as Env;

  it("is sent with the split-key state when it is the console's host or a domain above it", async () => {
    const { caller } = await person(false);
    // The tests' console is at https://console.gateway.test.
    for (const domain of ["gateway.test", "console.gateway.test", " Gateway.Test "]) {
      const state = await send(caller, "GET", "/v2/admin/split-keys", undefined, withDomain(domain));
      expect(state.body.passkey_domain).toBe(domain.trim().toLowerCase());
    }
  });

  it("is left out, and logged, when a browser would refuse it", async () => {
    const { caller } = await person(false);
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    for (const domain of ["other.test", "sole.gateway.test", "https://gateway.test", "gateway.test:443"]) {
      const state = await send(caller, "GET", "/v2/admin/split-keys", undefined, withDomain(domain));
      expect(state.status).toBe(200);
      expect(state.body).not.toHaveProperty("passkey_domain");
    }
    warn.mockRestore();
  });
});
