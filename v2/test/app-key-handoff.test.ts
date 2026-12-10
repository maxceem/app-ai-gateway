/**
 * The key step: with split keys on, an agent or `agw` asks for a new app key,
 * and a person makes it with their passkey on its own console page. The
 * opener reads only the key's name and id, never the key.
 *
 * Each test acts in an account of its own. The browser's part is played by
 * `./split-keys-browser.ts`, with the vault's own crypto.
 */
import { env } from "cloudflare:workers";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import worker from "../src/index.ts";
import { clearCaches, LOAD_MANAGEMENT_TIMEOUT_MS, loadManagement, seedHuman, seedManagementKey } from "./helpers.ts";
import { newAppKey, newShare } from "./split-keys-browser.ts";
import { enableSplitKeys, rootOf } from "./split-keys.ts";

beforeAll(loadManagement, LOAD_MANAGEMENT_TIMEOUT_MS);

const ORIGIN = "https://gateway.test";
const CONSOLE = "https://console.gateway.test";

beforeEach(() => {
  clearCaches();
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  vi.spyOn(console, "error").mockImplementation(() => undefined);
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
  return { status: response.status, text, body: (text ? JSON.parse(text) : null) as Record<string, any> };
}

/** A person signed in to the console, and a management key of the same account, as `agw` or an agent holds. */
async function account(split: boolean) {
  const human = await seedHuman();
  if (split) await enableSplitKeys(human.accountId);
  const agent: Caller = { key: await seedManagementKey({ accountId: human.accountId, userId: human.userId }) };
  return { accountId: human.accountId, person: { cookie: human.cookie } as Caller, agent };
}

const apiKeyConfig = { authentication: { type: "api_key", end_user: { source: "none" } }, routing: { providers: {} } };
const attestConfig = {
  authentication: { type: "apple_app_attest", end_user: { source: "app_install" }, app_attest: { team_id: "AAAAAAAAAA", bundle_id: "com.example.app" } },
  routing: { providers: {} },
};

async function createApp(caller: Caller, config: unknown): Promise<string> {
  const created = await send(caller, "POST", "/v2/admin/apps", { name: "Step app", config, without_first_key: true });
  expect(created.status, created.text).toBe(201);
  return created.body.app.id as string;
}

function proofOf(url: string): string {
  return new URL(url).searchParams.get("proof") ?? "";
}

describe("a new app key a person makes for an agent", () => {
  it("opens on its own console page, and the opener reads the key's name and id, never the key", async () => {
    const { accountId, person, agent } = await account(true);
    const appId = await createApp(person, apiKeyConfig);
    const opened = await send(agent, "POST", `/v2/admin/apps/${appId}/key-handoffs`, { name: "CI" });
    expect(opened.status, opened.text).toBe(201);
    expect(opened.body).toMatchObject({ kind: "app.key.add", id: expect.any(String), expiresAt: expect.any(String) });
    const url = opened.body.url as string;
    expect(url.startsWith(`${CONSOLE}/app-key/${opened.body.id}?app=${appId}&account_id=${accountId}&proof=`)).toBe(true);
    const id = opened.body.id as string;
    const proof = proofOf(url);

    expect((await send(agent, "GET", `/v2/admin/operations/${id}`)).body.state).toBe("pending");
    expect(await send(person, "POST", `/v2/admin/apps/${appId}/key-handoffs/${id}`, { proof })).toMatchObject({
      status: 200,
      body: { id, state: "pending", app_id: appId, name: "CI" },
    });

    const made = await newAppKey(rootOf(accountId), accountId, { appId });
    expect((await send(person, "POST", `/v2/admin/apps/${appId}/keys/sealed`, made.body)).status).toBe(201);
    expect(await send(person, "POST", `/v2/admin/apps/${appId}/key-handoffs/${id}/complete`, { proof, key_id: made.body.id })).toMatchObject({
      status: 200,
      body: { state: "completed" },
    });

    const done = await send(agent, "GET", `/v2/admin/operations/${id}`);
    expect(done.body).toMatchObject({
      state: "completed",
      result: { app_id: appId, api_key: { id: made.body.id, name: made.body.name, key_prefix: made.body.key_prefix } },
    });
    expect(done.text).not.toContain(made.key);
    expect(done.body.reveal_url).toBeUndefined();
    // Completing again answers the same.
    expect((await send(person, "POST", `/v2/admin/apps/${appId}/key-handoffs/${id}/complete`, { proof, key_id: made.body.id })).body.state).toBe("completed");
  });

  it("completes an iOS app's step with its publishable key", async () => {
    const { accountId, person, agent } = await account(true);
    const appId = await createApp(person, attestConfig);
    const opened = await send(agent, "POST", `/v2/admin/apps/${appId}/key-handoffs`, { name: "Version 1.0" });
    expect(opened.status, opened.text).toBe(201);
    const made = await newShare(rootOf(accountId), accountId, { appId });
    expect((await send(person, "POST", `/v2/admin/apps/${appId}/keys/sealed`, made.body)).status).toBe(201);
    const proof = proofOf(opened.body.url);
    expect((await send(person, "POST", `/v2/admin/apps/${appId}/key-handoffs/${opened.body.id}/complete`, { proof, key_id: made.body.id })).status).toBe(200);
    const done = await send(agent, "GET", `/v2/admin/operations/${opened.body.id}`);
    expect(done.body.result.api_key).toMatchObject({ id: made.body.id, key_prefix: made.body.id.slice(0, 12) });
    expect(done.text).not.toContain(made.share);
  });

  it("needs the person's console sign-in, a key made for the step, and the step's own app", async () => {
    const { accountId, person, agent } = await account(true);
    const appId = await createApp(person, apiKeyConfig);
    const otherApp = await createApp(person, apiKeyConfig);
    // A key made before the step opened.
    const older = await newAppKey(rootOf(accountId), accountId, { appId });
    expect((await send(person, "POST", `/v2/admin/apps/${appId}/keys/sealed`, older.body)).status).toBe(201);
    await env.DB.prepare("UPDATE app_key SET created_at = created_at - 60000 WHERE id = ?").bind(older.body.id).run();

    const opened = await send(agent, "POST", `/v2/admin/apps/${appId}/key-handoffs`, { name: "CI" });
    const id = opened.body.id as string;
    const proof = proofOf(opened.body.url);

    // The link alone, held by the agent's own credential, approves nothing.
    expect(await send(agent, "POST", `/v2/admin/apps/${appId}/key-handoffs/${id}/complete`, { proof, key_id: older.body.id })).toMatchObject({
      status: 403,
      body: { error: { code: "session_required" } },
    });
    expect(await send(person, "POST", `/v2/admin/apps/${appId}/key-handoffs/${id}/complete`, { proof, key_id: older.body.id })).toMatchObject({
      status: 404,
      body: { error: { code: "key_not_found" } },
    });
    expect((await send(person, "POST", `/v2/admin/apps/${otherApp}/key-handoffs/${id}`, { proof })).status).toBe(404);
    // A wrong proof finds nothing, so a 403 always means the person's own role.
    expect((await send(person, "POST", `/v2/admin/apps/${appId}/key-handoffs/${id}`, { proof: "x".repeat(43) })).status).toBe(404);
    // The link alone, with the agent's own credential, can't decline either.
    expect(await send(agent, "POST", `/v2/admin/apps/${appId}/key-handoffs/${id}/deny`, { proof })).toMatchObject({
      status: 403,
      body: { error: { code: "session_required" } },
    });
    expect((await send(agent, "GET", `/v2/admin/operations/${id}`)).body.state).toBe("pending");
  });

  it("lets the person decline, and the opener is told", async () => {
    const { accountId, person, agent } = await account(true);
    const appId = await createApp(person, apiKeyConfig);
    const opened = await send(agent, "POST", `/v2/admin/apps/${appId}/key-handoffs`, { name: "CI" });
    const id = opened.body.id as string;
    const proof = proofOf(opened.body.url);
    expect(await send(person, "POST", `/v2/admin/apps/${appId}/key-handoffs/${id}/deny`, { proof })).toMatchObject({ status: 200, body: { state: "denied" } });
    expect((await send(agent, "GET", `/v2/admin/operations/${id}`)).body).toMatchObject({ state: "expired", denied: true });
    const made = await newAppKey(rootOf(accountId), accountId, { appId });
    expect((await send(person, "POST", `/v2/admin/apps/${appId}/keys/sealed`, made.body)).status).toBe(201);
    expect(await send(person, "POST", `/v2/admin/apps/${appId}/key-handoffs/${id}/complete`, { proof, key_id: made.body.id })).toMatchObject({
      status: 409,
      body: { error: { code: "operation_denied" } },
    });
  });

  it("is refused with split keys off: the gateway makes a server app's key itself", async () => {
    const { person, agent } = await account(false);
    const appId = await createApp(person, apiKeyConfig);
    expect(await send(agent, "POST", `/v2/admin/apps/${appId}/key-handoffs`, { name: "CI" })).toMatchObject({
      status: 409,
      body: { error: { code: "split_keys_off" } },
    });
    const iosApp = await createApp(person, attestConfig);
    expect(await send(agent, "POST", `/v2/admin/apps/${iosApp}/key-handoffs`, { name: "CI" })).toMatchObject({
      status: 409,
      body: { error: { code: "split_keys_off" } },
    });
  });

  it("is what make_app_key opens for an agent, which reads only the key's name and id", async () => {
    const { accountId, person, agent } = await account(true);
    const appId = await createApp(person, apiKeyConfig);
    const opened = await send(agent, "POST", "/v2/cli/tools/make_app_key", { app: appId, name: "Agent key" });
    expect(opened.status, opened.text).toBe(200);
    expect(opened.body.result.url.startsWith(`${CONSOLE}/app-key/`)).toBe(true);
    expect(opened.body.summary).toContain("makes the key there with their passkey");
    const id = opened.body.result.id as string;
    const made = await newAppKey(rootOf(accountId), accountId, { appId });
    expect((await send(person, "POST", `/v2/admin/apps/${appId}/keys/sealed`, made.body)).status).toBe(201);
    await send(person, "POST", `/v2/admin/apps/${appId}/key-handoffs/${id}/complete`, { proof: proofOf(opened.body.result.url), key_id: made.body.id });
    const done = await send(agent, "POST", "/v2/cli/tools/get_operation", { id });
    expect(done.body.result).toMatchObject({ state: "completed", result: { api_key: { id: made.body.id } } });
    expect(done.text).not.toContain(made.key);
  });

  it("never uses up the account's pending slots, so many unanswered steps still let a provider step open", async () => {
    const { person, agent } = await account(true);
    const appId = await createApp(person, apiKeyConfig);
    // Opening is also limited per minute; that limit is not what this checks.
    const unlimited = { ...env, FLOOD_LIMITER: { getByName: () => ({ check: async () => ({ allowed: true, retryAfterSeconds: 0 }) }) } } as unknown as Env;
    for (let step = 0; step < 11; step++) {
      expect((await send(agent, "POST", `/v2/admin/apps/${appId}/key-handoffs`, { name: `Key ${step}` }, unlimited)).status).toBe(201);
    }
    expect((await send(agent, "POST", "/v2/admin/provider-handoffs", { type: "openai", name: "OpenAI", slug: "after-steps" }, unlimited)).status).toBe(201);
  });
});
