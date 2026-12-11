/**
 * v1 apps (`src/v1-apps/`): the v1 app routes, called the way Swift package
 * 1.x and v1's server apps call them, at the base path the deployment sets.
 * The provider is mocked at `fetch`.
 */
import { env } from "cloudflare:workers";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import worker from "../src/index.ts";
import { assertionClientData, sha256 } from "../src/client-auth/app-assertion.ts";
import { PROOF_HEADER } from "../src/client-auth/request-proof.ts";
import { withV1Apps } from "../src/v1-apps/index.ts";
import { sealForTest } from "./split-keys.ts";
import { cloudflareTokenIdentity } from "../src/providers/connections.ts";
import {
  ACCOUNT_ID,
  attestAuthentication,
  clearCaches,
  registerTestInstall,
  seedAccount,
  seedAppKey,
  seedRoutedApp,
  signedProof,
  testAssertion,
  tokenForInstall,
  type TestInstall,
} from "./helpers.ts";

const ORIGIN = "https://gateway.test";
const BASE = "/v1-check";
const SECRET = "sk-test-provider-key-9876";
const CHAT_OK = () => Response.json({ id: "chatcmpl-v1", model: "gpt-4o-mini", choices: [], usage: { prompt_tokens: 10, completion_tokens: 2 } });
const SERVER_AUTH = { type: "api_key", end_user: { source: "header", header: "x-end-user-id" } };

const withBase = (basePath: unknown, base: Env = env): Env => ({ ...base, V1_APPS_BASE_PATH: basePath }) as Env;

async function call(path: string, init: RequestInit = {}, environment: Env = withBase(BASE)): Promise<Response> {
  const headers = new Headers(init.headers);
  headers.set("cf-connecting-ip", `198.51.100.${Math.floor(Math.random() * 250)}`);
  const ctx = createExecutionContext();
  const response = await worker.fetch(new Request(`${ORIGIN}${path}`, { ...init, headers }), environment, ctx);
  // Read before the background work is waited for: usage is read from the answer as it is sent.
  const body = await response.arrayBuffer();
  await waitOnExecutionContext(ctx);
  return new Response(body, response);
}

const postJson = (path: string, body: unknown, headers: Record<string, string> = {}, environment?: Env) =>
  call(path, { method: "POST", headers: { "content-type": "application/json", ...headers }, body: JSON.stringify(body) }, environment);

async function seedConnection(type = "openai"): Promise<string> {
  await seedAccount();
  const id = crypto.randomUUID().replaceAll("-", "");
  const slug = `${type}-${id.slice(0, 6)}`;
  const blob = await sealForTest("providerKey", [ACCOUNT_ID, id, type, "", "", ""], SECRET);
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO provider_connection
      (id, account_id, type, slug, name, status, secret_blob, secret_hint, base_url, rates_json, revision, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'active', ?, '9876', NULL, NULL, 1, 'usr_test', ?, ?)`,
  )
    .bind(id, ACCOUNT_ID, type, slug, type, blob, now, now)
    .run();
  return slug;
}

/**
 * An OpenAI connection through Cloudflare AI Gateway with no key of its own,
 * as the migration leaves a v1 connection that used Cloudflare's stored keys.
 */
async function seedCloudflareConnection(): Promise<string> {
  await seedAccount();
  const id = crypto.randomUUID().replaceAll("-", "");
  const slug = `openai-cf-${id.slice(0, 6)}`;
  const gateway = { accountId: "acct", gatewayId: "gw" };
  const tokenBlob = await sealForTest("cloudflareGatewayToken", cloudflareTokenIdentity(ACCOUNT_ID, id, gateway), "cf-token-0042");
  const setting = { account_id: gateway.accountId, gateway_id: gateway.gatewayId, token_blob: tokenBlob, token_hint: "0042" };
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO provider_connection
      (id, account_id, type, slug, name, status, secret_blob, secret_hint, base_url, rates_json, cloudflare_gateway_json, revision, created_by, created_at, updated_at)
     VALUES (?, ?, 'openai', ?, 'OpenAI via Cloudflare', 'active', NULL, NULL, NULL, NULL, ?, 1, 'usr_test', ?, ?)`,
  )
    .bind(id, ACCOUNT_ID, slug, JSON.stringify(setting), now, now)
    .run();
  return slug;
}

/** A v1 server app: an app key, the end user in `X-End-User-ID`, chat on one connection. */
async function serverApp(routing: Record<string, unknown> = { provider_endpoints: ["POST /v1/chat/completions"], models: ["gpt-4o-mini"] }, type = "openai") {
  const slug = await seedConnection(type);
  const appId = await seedRoutedApp(SERVER_AUTH, { providers: { [slug]: routing } });
  const { key } = await seedAppKey(appId);
  return { appId, slug, key };
}

const appKeyHeaders = (key: string) => ({ authorization: `Bearer ${key}`, "x-end-user-id": "user-1", "x-app-version": "3.1", "x-client-sdk": "app-ai-gateway-swift/1.9.0" });

/** A signed call as Swift 1.x sends it: the proof over the path and body it sent. */
async function signedCall(install: TestInstall, token: string, path: string, body: unknown, counter: number, environment?: Env): Promise<Response> {
  const bytes = new TextEncoder().encode(JSON.stringify(body));
  const proof = await signedProof({ install, token, method: "POST", url: `${ORIGIN}${path}`, body: bytes, counter });
  return call(path, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "x-app-version": "3.1", [PROOF_HEADER]: proof }, body: bytes }, environment);
}

let fetchSpy: MockInstance<typeof fetch>;
let warnSpy: MockInstance<typeof console.warn>;

beforeEach(() => {
  clearCaches();
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  warnSpy = vi.spyOn(console, "warn").mockImplementation(() => undefined);
  fetchSpy = vi.spyOn(globalThis, "fetch");
});

afterEach(() => vi.restoreAllMocks());

describe("the base path", () => {
  it("answers nothing at v1's paths while unset, empty or invalid, and logs an invalid value once", async () => {
    const { appId, key } = await serverApp();
    for (const value of [undefined, "", "v1-check", "/v1-check/", 1]) {
      for (const base of ["", BASE]) {
        const response = await call(`${base}/v1/apps/${appId}/me`, { headers: appKeyHeaders(key) }, withBase(value));
        expect(response.status, `${String(value)} ${base}`).toBe(404);
        expect(await response.json()).toMatchObject({ error: { code: "not_found" } });
      }
    }
    const warnings = warnSpy.mock.calls.filter(([line]) => String(line).includes("v1_apps_base_path_invalid"));
    expect(warnings).toHaveLength(3);
  });

  it("serves only below the base path it names, / for v1's own paths, and leaves v2's routes as they are", async () => {
    const { appId, key } = await serverApp();
    expect((await call(`/v1/apps/${appId}/me`, { headers: appKeyHeaders(key) })).status).toBe(404);
    expect((await call(`${BASE}/v1/apps/${appId}/me`, { headers: appKeyHeaders(key) })).status).toBe(200);
    expect((await call(`/v1/apps/${appId}/me`, { headers: appKeyHeaders(key) }, withBase("/"))).status).toBe(200);
    expect((await call(`${BASE}/v1/apps/${appId}/me`, { headers: appKeyHeaders(key) }, withBase("/"))).status).toBe(404);
    expect((await call(`/v2/apps/${appId}/me`, { headers: appKeyHeaders(key) })).status).toBe(200);
  });
});

describe("the request handed on", () => {
  it("hands on only the seven v1 app routes: any other path gets v2's own 404", async () => {
    const { appId, key } = await serverApp();
    for (const path of ["sessions/openai", "jobs/job_1", "auth/other", "me/more", "endpoints/a/b", "proxy"]) {
      const response = await call(`${BASE}/v1/apps/${appId}/${path}`, { method: "POST", headers: appKeyHeaders(key) });
      expect(response.status, path).toBe(404);
      expect(await response.json(), path).toMatchObject({ error: { code: "not_found" } });
    }
  });

  it("is v2's path, with the same method, headers, body, query and Cloudflare request facts", async () => {
    const original = new Request(`${ORIGIN}${BASE}/v1/apps/a/me?x=1`, { method: "POST", headers: { "x-app-version": "2" }, body: "{}", cf: { asn: 64500 } });
    let seen: Request | undefined;
    await withV1Apps((request) => {
      seen = request;
      return new Response("{}");
    })(original, withBase(BASE), createExecutionContext());
    expect(seen!.url).toBe(`${ORIGIN}/v2/apps/a/me?x=1`);
    expect(seen!.method).toBe("POST");
    expect(seen!.headers.get("x-app-version")).toBe("2");
    expect(await seen!.text()).toBe("{}");
    expect((seen as unknown as { cf?: { asn?: number } }).cf?.asn).toBe(64500);
  });
});

describe("Swift 1.x request proofs", () => {
  async function attestApp() {
    const slug = await seedConnection();
    const appId = await seedRoutedApp(attestAuthentication({ verify_on: "every_request" }), { providers: { [slug]: { provider_endpoints: ["POST /v1/chat/completions"] } } });
    const install = await registerTestInstall(appId);
    return { appId, slug, install, token: await tokenForInstall(install) };
  }

  it("checks a proof against the v1 path it was signed over, below /v1-check", async () => {
    const { appId, slug, install, token } = await attestApp();
    fetchSpy.mockImplementation(async () => CHAT_OK());
    const path = `${BASE}/v1/apps/${appId}/proxy/${slug}/v1/chat/completions`;
    const body = { model: "gpt-4o-mini", messages: [] };
    expect((await signedCall(install, token, path, body, 1)).status).toBe(200);
    // A proof over the v2 path does not cover the v1 one.
    const bytes = new TextEncoder().encode(JSON.stringify(body));
    const v2Proof = await signedProof({ install, token, method: "POST", url: `${ORIGIN}/v2/apps/${appId}/proxy/${slug}/v1/chat/completions`, body: bytes, counter: 2 });
    const other = await call(path, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "x-app-version": "3.1", [PROOF_HEADER]: v2Proof }, body: bytes });
    expect(other.status).toBe(403);
    expect(await other.json()).toMatchObject({ error: { code: "attest_failed" } });
    // An unsigned request gets the 401 Swift 1.x recovers from.
    const unsigned = await postJson(path, body, { authorization: `Bearer ${token}`, "x-app-version": "3.1" });
    expect(unsigned.status).toBe(401);
    expect(await unsigned.json()).toMatchObject({ error: { code: "assertion_required" } });
  });

  it("checks a proof against v1's own path with the base path /, and refuses its replay", async () => {
    const { appId, slug, install, token } = await attestApp();
    fetchSpy.mockImplementation(async () => CHAT_OK());
    const path = `/v1/apps/${appId}/proxy/${slug}/v1/chat/completions`;
    const bytes = new TextEncoder().encode(JSON.stringify({ model: "gpt-4o-mini", messages: [] }));
    const proof = await signedProof({ install, token, method: "POST", url: `${ORIGIN}${path}`, body: bytes, counter: 1 });
    const send = () => call(path, { method: "POST", headers: { authorization: `Bearer ${token}`, "content-type": "application/json", "x-app-version": "3.1", [PROOF_HEADER]: proof }, body: bytes }, withBase("/"));
    expect((await send()).status).toBe(200);
    const replayed = await send();
    expect(replayed.status).toBe(403);
    expect(await replayed.json()).toMatchObject({ error: { code: "attest_failed" } });
  });

  it("refuses an unknown token, such as v1's, with 401 auth_required, which Swift 1.x answers with a new exchange", async () => {
    const { appId, slug } = await attestApp();
    const response = await postJson(`${BASE}/v1/apps/${appId}/proxy/${slug}/v1/chat/completions`, { model: "gpt-4o-mini", messages: [] }, { authorization: "Bearer eyJ.v1-token.x", "x-app-version": "3.1" });
    expect(response.status).toBe(401);
    expect(await response.json()).toEqual({ error: { code: "auth_required", message: "A valid gateway access token is required" } });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});

describe("me", () => {
  it("sends the month's spend as 0, never null, when it could not be read in time", async () => {
    const { appId, key } = await serverApp();
    const down = { idFromName: (name: string) => name, get: () => ({ query: () => Promise.reject(new Error("ledger down")) }) };
    const broken = withBase(BASE, { ...env, ACCOUNT_LEDGER: down } as unknown as Env);
    const v1 = await call(`${BASE}/v1/apps/${appId}/me`, { headers: appKeyHeaders(key) }, broken);
    expect(v1.status).toBe(200);
    expect(await v1.json()).toMatchObject({ user_id: "user-1", install_id: null, limits: { monthly_cost_usd: 0, budget_scope: "user", blocked: false } });
    // v2's own route keeps its null.
    const v2 = await call(`/v2/apps/${appId}/me`, { headers: appKeyHeaders(key) }, broken);
    expect(((await v2.json()) as { limits: Record<string, unknown> }).limits.monthly_cost_usd).toBeNull();
  });

  it("checks a signed me, with a query, against the v1 path and query it was signed over", async () => {
    const appId = await seedRoutedApp(attestAuthentication({ verify_on: "every_request" }), {});
    const install = await registerTestInstall(appId);
    const token = await tokenForInstall(install);
    const path = `${BASE}/v1/apps/${appId}/me?x=1`;
    const proof = await signedProof({ install, token, method: "GET", url: `${ORIGIN}${path}`, counter: 1 });
    const response = await call(path, { headers: { authorization: `Bearer ${token}`, "x-app-version": "3.1", [PROOF_HEADER]: proof } });
    expect(response.status).toBe(200);
    expect(await response.json()).toMatchObject({ user_id: install.keyId, install_id: install.keyId });
  });
});

describe("sign-in", () => {
  // 1.7.0 and older send only X-App-Version, and no failure reports; their
  // token exchange body is the same as 1.9.0's. Installed builds of 1.7.0
  // verify App Attest at the token exchange only. A device sends its App Store
  // transaction, signed over, because the challenge says it is read; one that
  // does not verify is logged and the exchange goes on, as in v1.
  it("signs an install in as Swift 1.7.0 and 1.9.0 do, and the token it gets serves the v1 proxy", async () => {
    const clients: { headers: Record<string, string>; verifyOn: "token_exchange" | "every_request"; appTransaction?: string }[] = [
      { headers: { "x-app-version": "3.1" }, verifyOn: "token_exchange", appTransaction: "not.an-apple.transaction" },
      { headers: { "x-app-version": "3.1", "x-client-sdk": "app-ai-gateway-swift/1.9.0" }, verifyOn: "every_request" },
    ];
    for (const client of clients) {
      const slug = await seedConnection();
      const appId = await seedRoutedApp(attestAuthentication({ verify_on: client.verifyOn }), { providers: { [slug]: { provider_endpoints: ["POST /v1/chat/completions"] } } });
      const install = await registerTestInstall(appId);
      const issued = await postJson(`${BASE}/v1/apps/${appId}/auth/challenge`, {}, client.headers);
      expect(issued.status).toBe(200);
      const { challenge, expires_in, accepts_app_transaction } = (await issued.json()) as { challenge: string; expires_in: number; accepts_app_transaction: boolean };
      expect({ expires_in, accepts_app_transaction }).toEqual({ expires_in: 300, accepts_app_transaction: true });
      const transactionHash = client.appTransaction === undefined ? undefined : (await sha256(new TextEncoder().encode(client.appTransaction))).toString("base64url");
      const assertion = await testAssertion({ privateKey: install.privateKey, counter: 1, clientDataHash: await sha256(assertionClientData(appId, challenge, install.keyId, transactionHash)) });
      // Swift 1.x sends no key share.
      const exchange = { key_id: install.keyId, challenge, assertion: assertion.toString("base64"), ...(client.appTransaction === undefined ? {} : { app_transaction: client.appTransaction }) };
      const exchanged = await postJson(`${BASE}/v1/apps/${appId}/auth/token`, exchange, client.headers);
      expect(exchanged.status, client.verifyOn).toBe(200);
      const token = (await exchanged.json()) as { access_token: string; expires_in: number; verify_on: string };
      expect(token).toMatchObject({ expires_in: 3600, verify_on: client.verifyOn });
      fetchSpy.mockImplementation(async () => CHAT_OK());
      const path = `${BASE}/v1/apps/${appId}/proxy/${slug}/v1/chat/completions`;
      const body = { model: "gpt-4o-mini", messages: [] };
      const served =
        client.verifyOn === "token_exchange"
          ? await postJson(path, body, { authorization: `Bearer ${token.access_token}`, ...client.headers })
          : await signedCall(install, token.access_token, path, body, 2);
      expect(served.status, client.verifyOn).toBe(200);
    }
  });

  it("refuses a forged registration as v2 does, and records a device failure from Swift 1.8.0 and later under its challenge", async () => {
    const appId = await seedRoutedApp(attestAuthentication(), {});
    // Handed on, not v2's 404: the route is on the allowlist.
    const forged = (await (await postJson(`${BASE}/v1/apps/${appId}/auth/challenge`, {})).json()) as { challenge: string };
    const register = await postJson(`${BASE}/v1/apps/${appId}/auth/register`, { key_id: "a2V5", attestation: "bm90LWFuLWF0dGVzdGF0aW9u", challenge: forged.challenge });
    expect(register.status).toBe(403);
    expect(await register.json()).toMatchObject({ error: { code: "attest_failed" } });
    const issued = (await (await postJson(`${BASE}/v1/apps/${appId}/auth/challenge`, {})).json()) as { challenge: string };
    const report = await postJson(`${BASE}/v1/apps/${appId}/auth/failure`, { challenge: issued.challenge, step: "attest_key", error: { domain: "com.apple.devicecheck.error", code: 3 } });
    expect(await report.json()).toEqual({ recorded: true });
  });
});

describe("a route through Cloudflare AI Gateway", () => {
  it("serves a provider call and a Custom Endpoint call through the gateway's address and token", async () => {
    const slug = await seedCloudflareConnection();
    const appId = await seedRoutedApp(SERVER_AUTH, { providers: { [slug]: { provider_endpoints: ["POST /v1/responses"], models: ["gpt-4o-mini"] } } });
    const config = { authentication: SERVER_AUTH, routing: { providers: { [slug]: { provider_endpoints: ["POST /v1/responses"], models: ["gpt-4o-mini"] } } }, custom_endpoints: { reply: { provider: slug, provider_endpoint: "POST /v1/responses", model: "gpt-4o-mini" } } };
    await env.DB.prepare("UPDATE app SET config_json = ? WHERE id = ?").bind(JSON.stringify(config), appId).run();
    const { key } = await seedAppKey(appId);
    fetchSpy.mockImplementation(async () => Response.json({ id: "resp_1", model: "gpt-4o-mini", output: [], usage: { input_tokens: 10, output_tokens: 2 } }));
    const proxied = await postJson(`${BASE}/v1/apps/${appId}/proxy/${slug}/v1/responses`, { model: "gpt-4o-mini", input: "hi" }, appKeyHeaders(key));
    expect(proxied.status).toBe(200);
    const endpoint = await postJson(`${BASE}/v1/apps/${appId}/endpoints/reply`, { input: "hi" }, appKeyHeaders(key));
    expect(endpoint.status).toBe(200);
    expect(fetchSpy.mock.calls).toHaveLength(2);
    for (const [input, init] of fetchSpy.mock.calls) {
      expect(String(input)).toBe("https://gateway.ai.cloudflare.com/v1/acct/gw/openai/responses");
      expect(new Headers(init?.headers).get("cf-aig-authorization")).toBe("Bearer cf-token-0042");
    }
  });
});
