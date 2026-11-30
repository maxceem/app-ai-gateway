/**
 * v1 apps (`src/v1-apps/`): each of the seven v1 app routes, called the way
 * Swift package 1.x and v1's server apps call them, at the base path the
 * deployment sets. The provider is mocked at `fetch`.
 */
import { env } from "cloudflare:workers";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import worker from "../src/index.ts";
import { assertionClientData, sha256 } from "../src/client-auth/app-assertion.ts";
import { PROOF_HEADER } from "../src/client-auth/request-proof.ts";
import { sealForTest, splitKeysOn } from "./split-keys.ts";
import {
  ACCOUNT_ID,
  attestAuthentication,
  clearCaches,
  ledger,
  registerTestInstall,
  seedAccount,
  seedApp,
  seedAppKey,
  seedRoutedApp,
  signedProof,
  testAssertion,
  tokenForInstall,
} from "./helpers.ts";

const ORIGIN = "https://gateway.test";
const BASE = "/v1-check";
const SECRET = "sk-test-provider-key-9876";
const CHAT_OK = () => Response.json({ id: "chatcmpl-v1", choices: [], usage: { prompt_tokens: 10, completion_tokens: 2 } });

/** The Worker's environment with the base path set: `/v1-check` unless another is given. */
const withBase = (basePath: string | undefined, base: Env = env): Env => ({ ...base, V1_APPS_BASE_PATH: basePath }) as Env;

async function call(path: string, init: RequestInit = {}, environment: Env = withBase(BASE)): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("cf-connecting-ip", `198.51.100.${Math.floor(Math.random() * 250)}`);
  const ctx = createExecutionContext();
  const response = await worker.fetch(new Request(`${ORIGIN}${path}`, { ...init, headers }), environment, ctx);
  // Read before the background work is waited for: the usage is read from the answer as it is sent.
  const body = await response.arrayBuffer();
  await waitOnExecutionContext(ctx);
  return new Response(body, response);
}

const postJson = (path: string, body: unknown, headers: Record<string, string> = {}, environment?: Env) =>
  call(path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) }, environment);

async function seedConnection(): Promise<string> {
  await seedAccount();
  const id = crypto.randomUUID().replaceAll("-", "");
  const slug = `openai-${id.slice(0, 6)}`;
  const blob = await sealForTest("providerKey", [ACCOUNT_ID, id, "openai", "", "", ""], SECRET);
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO provider_connection
      (id, account_id, type, slug, name, status, secret_blob, secret_hint, base_url, rates_json, revision, created_by, created_at, updated_at)
     VALUES (?, ?, 'openai', ?, 'OpenAI', 'active', ?, '9876', NULL, NULL, 1, 'usr_test', ?, ?)`,
  )
    .bind(id, ACCOUNT_ID, slug, blob, now, now)
    .run();
  return slug;
}

/** A v1 server app: an app key, the end user in `X-End-User-ID`, chat on one connection and one Custom Endpoint. */
async function serverApp(): Promise<{ appId: string; slug: string; key: string }> {
  const slug = await seedConnection();
  const appId = await seedRoutedApp(
    { type: "api_key", end_user: { source: "header", header: "x-end-user-id" } },
    { providers: { [slug]: { operations: ["openai.chat"], models: ["gpt-4o-mini"] } } },
  );
  const config = { authentication: { type: "api_key", end_user: { source: "header", header: "x-end-user-id" } }, routing: { providers: { [slug]: { operations: ["openai.chat"], models: ["gpt-4o-mini"] } } }, endpoints: { support: { provider: slug, operation: "openai.chat", model: "gpt-4o-mini" } } };
  await env.DB.prepare("UPDATE app SET config_json = ? WHERE id = ?").bind(JSON.stringify(config), appId).run();
  const { key } = await seedAppKey(appId);
  return { appId, slug, key };
}

/** An iOS app on App Attest that signs every request, chat on one connection. */
async function attestApp(): Promise<{ appId: string; slug: string }> {
  const slug = await seedConnection();
  const appId = await seedRoutedApp(attestAuthentication({ verify_on: "every_request" }), { providers: { [slug]: { operations: ["openai.chat"] } } });
  return { appId, slug };
}

const appKeyHeaders = (key: string) => ({ authorization: `Bearer ${key}`, "x-end-user-id": "user-1", "x-app-version": "3.1", "x-client-sdk": "app-ai-gateway-swift/1.9.0" });

let fetchSpy: MockInstance<typeof fetch>;

beforeEach(() => {
  clearCaches();
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  fetchSpy = vi.spyOn(globalThis, "fetch");
});

afterEach(() => vi.restoreAllMocks());

describe("the base path", () => {
  it("answers nothing at v1's paths while V1_APPS_BASE_PATH is unset, empty or invalid", async () => {
    const { appId, key } = await serverApp();
    for (const value of [undefined, "", "v1-check", "/v1-check/"]) {
      for (const base of ["", BASE]) {
        const response = await call(`${base}/v1/apps/${appId}/me`, { headers: appKeyHeaders(key) }, withBase(value));
        expect(response.status, `${String(value)} ${base}`).toBe(404);
        expect(await response.json()).toMatchObject({ error: { code: "not_found" } });
      }
    }
  });

  it("serves only below the base path it names: /v1-check, or / for v1's own paths", async () => {
    const { appId, key } = await serverApp();
    expect((await call(`/v1/apps/${appId}/me`, { headers: appKeyHeaders(key) })).status).toBe(404);
    expect((await call(`${BASE}/v1/apps/${appId}/me`, { headers: appKeyHeaders(key) })).status).toBe(200);
    expect((await call(`/v1/apps/${appId}/me`, { headers: appKeyHeaders(key) }, withBase("/"))).status).toBe(200);
    expect((await call(`${BASE}/v1/apps/${appId}/me`, { headers: appKeyHeaders(key) }, withBase("/"))).status).toBe(404);
  });

  it("leaves v2's own routes as they are", async () => {
    const { appId, key } = await serverApp();
    expect((await call(`/v2/apps/${appId}/me`, { headers: appKeyHeaders(key) })).status).toBe(200);
    expect(await (await call("/v2/healthz")).json()).toMatchObject({ ok: true, api: "v2" });
  });

  it("hands on only the seven v1 app routes: any other path gets v1's 404", async () => {
    const { appId, key } = await serverApp();
    for (const path of ["sessions/openai", "jobs/job_1", "auth/other", "me/more", "endpoints/a/b", "", "proxy"]) {
      const response = await call(`${BASE}/v1/apps/${appId}/${path}`, { method: "POST", headers: appKeyHeaders(key) });
      expect(response.status, path).toBe(404);
      expect(await response.json(), path).toEqual({ error: { code: "invalid_request", message: "Route not found" } });
    }
    // A route v1 has, with a method it does not serve, as v1 answered it.
    const get = await call(`${BASE}/v1/apps/${appId}/endpoints/support`, { headers: appKeyHeaders(key) });
    expect(get.status).toBe(404);
    expect(await get.json()).toEqual({ error: { code: "invalid_request", message: "Route not found" } });
  });
});

describe("proxy/{provider}/{path}", () => {
  it("serves a v1 server app's call with its app key, and counts it", async () => {
    const { appId, slug, key } = await serverApp();
    fetchSpy.mockImplementation(async () => CHAT_OK());
    const response = await postJson(`${BASE}/v1/apps/${appId}/proxy/${slug}/v1/chat/completions?trace=1`, { model: "gpt-4o-mini", messages: [] }, appKeyHeaders(key));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ id: "chatcmpl-v1" });
    const [input, init] = fetchSpy.mock.calls[0]!;
    expect(String(input)).toBe("https://api.openai.com/v1/chat/completions?trace=1");
    expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${SECRET}`);
    const { results } = await ledger().prepare("SELECT end_user_id, status FROM charge WHERE app_id = ?").bind(appId).all();
    expect(results).toMatchObject([{ status: "ok" }]);
  });

  it("checks a Swift 1.x request proof against the v1 path it signed", async () => {
    const { appId, slug } = await attestApp();
    const install = await registerTestInstall(appId);
    const token = await tokenForInstall(install);
    fetchSpy.mockImplementation(async () => CHAT_OK());
    const path = `${BASE}/v1/apps/${appId}/proxy/${slug}/v1/chat/completions`;
    const body = new TextEncoder().encode(JSON.stringify({ model: "gpt-4o-mini", messages: [] }));
    const proof = await signedProof({ install, token, method: "POST", url: `${ORIGIN}${path}`, body, counter: 1 });
    const served = await call(path, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "x-app-version": "3.1", [PROOF_HEADER]: proof }, body });
    expect(served.status).toBe(200);
    // The same proof again is a replay.
    const replayed = await call(path, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "x-app-version": "3.1", [PROOF_HEADER]: proof }, body });
    expect(replayed.status).toBe(403);
    expect(await replayed.json()).toMatchObject({ error: { code: "attest_failed" } });
    // A proof signed over the v2 path does not cover the v1 one.
    const v2Proof = await signedProof({ install, token, method: "POST", url: `${ORIGIN}/v2/apps/${appId}/proxy/${slug}/v1/chat/completions`, body, counter: 2 });
    const other = await call(path, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "x-app-version": "3.1", [PROOF_HEADER]: v2Proof }, body });
    expect(other.status).toBe(403);
    expect(await other.json()).toMatchObject({ error: { code: "attest_failed" } });
    // An unsigned request is refused with the 401 Swift 1.x recovers from.
    const unsigned = await call(path, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "x-app-version": "3.1" }, body });
    expect(unsigned.status).toBe(401);
    expect(await unsigned.json()).toMatchObject({ error: { code: "assertion_required" } });
  });

  it("refuses an unknown token with 401 auth_required, which Swift 1.x answers with a new exchange", async () => {
    const { appId, slug } = await attestApp();
    const response = await postJson(`${BASE}/v1/apps/${appId}/proxy/${slug}/v1/chat/completions`, { model: "gpt-4o-mini", messages: [] }, { authorization: "Bearer eyJ.v1-token.x" });
    expect(response.status).toBe(401);
    expect(response.headers.get("content-type")).toContain("application/json");
    expect(await response.json()).toEqual({ error: { code: "auth_required", message: "A valid gateway access token is required" } });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("answers a refusal in v1's error shape, with the code and data v1 clients read", async () => {
    const { appId, slug, key } = await serverApp();
    const missing = await postJson(`${BASE}/v1/apps/${appId}/proxy/${slug}/v1/chat/completions`, { model: "gpt-4o-mini", messages: [] }, { "x-end-user-id": "user-1" });
    expect(missing.status).toBe(401);
    expect(await missing.json()).toEqual({ error: { code: "auth_required", message: "A gateway access token is required" } });
    const model = await postJson(`${BASE}/v1/apps/${appId}/proxy/${slug}/v1/chat/completions`, { model: "gpt-unknown-model", messages: [] }, appKeyHeaders(key));
    expect(model.status).toBe(403);
    expect(await model.json()).toMatchObject({ error: { code: "model_not_allowed" } });
    const path = await postJson(`${BASE}/v1/apps/${appId}/proxy/${slug}/v1/files`, {}, appKeyHeaders(key));
    expect(path.status).toBe(403);
    expect(await path.json()).toMatchObject({ error: { code: "path_not_allowed" } });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("passes a provider's error through as it is", async () => {
    const { appId, slug, key } = await serverApp();
    fetchSpy.mockResolvedValue(Response.json({ error: { message: "bad", type: "invalid_request_error" } }, { status: 400 }));
    const response = await postJson(`${BASE}/v1/apps/${appId}/proxy/${slug}/v1/chat/completions`, { model: "gpt-4o-mini", messages: [] }, appKeyHeaders(key));
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: { message: "bad", type: "invalid_request_error" } });
    expect(response.headers.get("x-agw-error")).toBeNull();
  });
});

describe("endpoints/{slug}", () => {
  it("serves a Custom Endpoint with the app's own body", async () => {
    const { appId, key } = await serverApp();
    fetchSpy.mockImplementation(async () => CHAT_OK());
    const response = await postJson(`${BASE}/v1/apps/${appId}/endpoints/support`, { messages: [{ role: "user", content: "hi" }] }, appKeyHeaders(key));
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ id: "chatcmpl-v1" });
    const [input, init] = fetchSpy.mock.calls[0]!;
    expect(String(input)).toBe("https://api.openai.com/v1/chat/completions");
    expect(JSON.parse(new TextDecoder().decode(init?.body as Uint8Array))).toMatchObject({ model: "gpt-4o-mini" });
  });

  it("answers endpoint_not_found for a slug the app does not have", async () => {
    const { appId, key } = await serverApp();
    const response = await postJson(`${BASE}/v1/apps/${appId}/endpoints/missing`, { messages: [] }, appKeyHeaders(key));
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: { code: "endpoint_not_found" } });
  });
});

describe("me", () => {
  it("answers v1's fields", async () => {
    const { appId, key } = await serverApp();
    const response = await call(`${BASE}/v1/apps/${appId}/me`, { headers: appKeyHeaders(key) });
    expect(response.status).toBe(200);
    expect(await response.json()).toEqual({
      user_id: "user-1",
      install_id: null,
      limits: {
        requests_today: null,
        requests_remaining: null,
        requests_per_minute: null,
        requests_per_day: null,
        monthly_cost_usd: 0,
        monthly_budget_usd: null,
        budget_scope: "user",
        blocked: false,
      },
    });
  });

  it("sends the month's spend as 0, never null, when it could not be read in time", async () => {
    const { appId, key } = await serverApp();
    const down = { idFromName: (name: string) => name, get: () => ({ query: () => Promise.reject(new Error("ledger down")) }) };
    const broken = withBase(BASE, { ...env, ACCOUNT_LEDGER: down } as unknown as Env);
    const v1 = await call(`${BASE}/v1/apps/${appId}/me`, { headers: appKeyHeaders(key) }, broken);
    expect(v1.status).toBe(200);
    expect(((await v1.json()) as { limits: Record<string, unknown> }).limits.monthly_cost_usd).toBe(0);
    // v2's own route keeps its null.
    const v2 = await call(`/v2/apps/${appId}/me`, { headers: appKeyHeaders(key) }, broken);
    expect(((await v2.json()) as { limits: Record<string, unknown> }).limits.monthly_cost_usd).toBeNull();
  });

  it("checks a signed /me against the v1 path, as Swift 1.x signs it", async () => {
    const appId = await seedApp(attestAuthentication({ verify_on: "every_request" }));
    const install = await registerTestInstall(appId);
    const token = await tokenForInstall(install);
    const path = `${BASE}/v1/apps/${appId}/me`;
    const proof = await signedProof({ install, token, method: "GET", url: `${ORIGIN}${path}`, counter: 1 });
    const response = await call(path, { headers: { authorization: `Bearer ${token}`, "x-app-version": "3.1", [PROOF_HEADER]: proof } });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ user_id: install.keyId, install_id: install.keyId, limits: { budget_scope: "install" } });
  });

  it("answers 404 auth_method_not_supported for an app that names no end users, as v1", async () => {
    const appId = await seedApp({ type: "api_key", end_user: { source: "none" } });
    const { key } = await seedAppKey(appId);
    const response = await call(`${BASE}/v1/apps/${appId}/me`, { headers: { authorization: `Bearer ${key}` } });
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: { code: "auth_method_not_supported" } });
  });
});

describe("auth/challenge, auth/register, auth/token and auth/failure", () => {
  it("signs an install in the way Swift 1.x does, and the token it gets serves the v1 proxy", async () => {
    const { appId, slug } = await attestApp();
    const install = await registerTestInstall(appId);
    const issued = await postJson(`${BASE}/v1/apps/${appId}/auth/challenge`, {}, { "x-client-sdk": "app-ai-gateway-swift/1.9.0" });
    expect(issued.status).toBe(200);
    const { challenge, expires_in, accepts_app_transaction } = (await issued.json()) as { challenge: string; expires_in: number; accepts_app_transaction: boolean };
    expect({ expires_in, accepts_app_transaction }).toEqual({ expires_in: 300, accepts_app_transaction: true });
    const assertion = await testAssertion({ privateKey: install.privateKey, counter: 1, clientDataHash: await sha256(assertionClientData(appId, challenge, install.keyId)) });
    // Swift 1.x sends no key share: an account with split keys on needs Swift 2.0.
    const exchanged = await postJson(`${BASE}/v1/apps/${appId}/auth/token`, { key_id: install.keyId, challenge, assertion: assertion.toString("base64") });
    if (splitKeysOn) {
      expect(exchanged.status).toBe(401);
      expect(await exchanged.json()).toMatchObject({ error: { code: "auth_required" } });
      return;
    }
    expect(exchanged.status).toBe(200);
    const token = (await exchanged.json()) as { access_token: string; expires_in: number; verify_on: string };
    expect(token).toMatchObject({ expires_in: 3600, verify_on: "every_request" });

    fetchSpy.mockImplementation(async () => CHAT_OK());
    const path = `${BASE}/v1/apps/${appId}/proxy/${slug}/v1/chat/completions`;
    const body = new TextEncoder().encode(JSON.stringify({ model: "gpt-4o-mini", messages: [] }));
    const proof = await signedProof({ install, token: token.access_token, method: "POST", url: `${ORIGIN}${path}`, body, counter: 2 });
    const served = await call(path, { method: "POST", headers: { authorization: `Bearer ${token.access_token}`, "content-type": "application/json", "x-app-version": "3.1", [PROOF_HEADER]: proof }, body });
    expect(served.status).toBe(200);
  });

  it("refuses a register whose attestation does not verify with attest_failed, and records a failure report", async () => {
    const appId = await seedApp(attestAuthentication());
    const issued = (await (await postJson(`${BASE}/v1/apps/${appId}/auth/challenge`, {})).json()) as { challenge: string };
    const register = await postJson(`${BASE}/v1/apps/${appId}/auth/register`, { key_id: "a2V5", attestation: "bm90LWFuLWF0dGVzdGF0aW9u", challenge: issued.challenge });
    expect(register.status).toBe(403);
    expect(await register.json()).toMatchObject({ error: { code: "attest_failed" } });
    const second = (await (await postJson(`${BASE}/v1/apps/${appId}/auth/challenge`, {})).json()) as { challenge: string };
    const report = await postJson(`${BASE}/v1/apps/${appId}/auth/failure`, { challenge: second.challenge, step: "attest_key", error: { domain: "com.apple.devicecheck.error", code: 3 } });
    expect(report.status).toBe(200);
    expect(await report.json()).toEqual({ recorded: true });
  });

  it("answers a server app's challenge with auth_method_not_supported, and a bad token body with invalid_request", async () => {
    const { appId } = await serverApp();
    const challenge = await postJson(`${BASE}/v1/apps/${appId}/auth/challenge`, {});
    expect(challenge.status).toBe(403);
    expect(await challenge.json()).toMatchObject({ error: { code: "auth_method_not_supported" } });
    const attest = await seedApp(attestAuthentication());
    const token = await postJson(`${BASE}/v1/apps/${attest}/auth/token`, { key_id: "x" });
    expect(token.status).toBe(400);
    expect(await token.json()).toMatchObject({ error: { code: "invalid_request" } });
  });
});

describe("the request handed on", () => {
  it("keeps the method, headers, body, query and Cloudflare's request facts", async () => {
    const original = new Request(`${ORIGIN}${BASE}/v1/apps/a/me?x=1`, { method: "POST", headers: { "x-app-version": "2" }, body: "{}", cf: { asn: 64500 } });
    const { serveV1App } = await import("../src/v1-apps/serve.ts");
    let seen: Request | undefined;
    await serveV1App(original, env, createExecutionContext(), (request) => {
      seen = request;
      return new Response("{}");
    }, BASE);
    expect(seen!.url).toBe(`${ORIGIN}/v2/apps/a/me?x=1`);
    expect(seen!.method).toBe("POST");
    expect(seen!.headers.get("x-app-version")).toBe("2");
    expect(await seen!.text()).toBe("{}");
    expect((seen as unknown as { cf?: { asn?: number } }).cf?.asn).toBe(64500);
  });
});
