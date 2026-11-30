/**
 * Apps built for v1 through a live v2 deployment (`src/v1-apps/`): the v1 app
 * routes at the deployment's `V1_APPS_BASE_PATH`, called the way Swift
 * package 1.x and v1's server apps call them, with an app made through v2's
 * management API.
 *
 * - a server app's provider call with its app key, counted as v2 counts it;
 * - a Custom Endpoint call;
 * - `me`, with v1's fields;
 * - a refused call, in v1's error shape, and v1's 404 for a path it never had;
 * - an iOS app's App Attest sign-in as far as it can go off a device, as
 *   `app-attest.smoke.ts` checks it at v2's own paths.
 *
 *   V2_BASE_URL=https://gateway.example.com \
 *   V2_MANAGEMENT_KEY=agw_mgmt_… \
 *   V2_MOCK_URL=https://agw-test-v2-mock.<subdomain>.workers.dev/ \
 *   V2_V1_APPS_BASE_PATH=/v1-check \
 *   pnpm --filter @app-ai-gateway/gateway-v2 smoke
 *
 * `V2_V1_APPS_BASE_PATH` is the deployment's `V1_APPS_BASE_PATH`. Skipped when
 * it, V2_MANAGEMENT_KEY, V2_MOCK_URL or V2_BASE_URL is not set. The provider is
 * the mock in `smoke/mock/`.
 */
import { after, before, test } from "node:test";
import { admin, check, checkId, cleanUp, expectCode, expectResponse, expectStatus, poll, readJson, same, send, TEST_TIMEOUT_MS, uniqueSlug } from "./support.ts";

const base = process.env.V2_BASE_URL ?? "";
const managementKey = process.env.V2_MANAGEMENT_KEY ?? "";
const mockUrl = process.env.V2_MOCK_URL ?? "";
const basePath = process.env.V2_V1_APPS_BASE_PATH ?? "";
const skip =
  managementKey === "" || mockUrl === "" || base === "" || basePath === ""
    ? "V2_MANAGEMENT_KEY, V2_MOCK_URL, V2_BASE_URL and V2_V1_APPS_BASE_PATH are needed"
    : false;

/** What goes in front of `/v1/apps/`: nothing for `/`. */
const prefix = basePath === "/" ? "" : basePath;
const run = Date.now().toString(36);
/** The headers Swift 1.x adds to every request it sends or builds. */
const swift1 = { "x-app-version": "1.0.0", "x-client-sdk": "app-ai-gateway-swift/1.9.0" };

const providerIds: string[] = [];
let serverAppId = "";
let serverKey = "";
let iosAppId = "";
let slug = "";

before(async () => {
  if (skip !== false) return;
  slug = uniqueSlug("smoke-v1");
  const provider = await admin("POST", "/v2/admin/providers", { type: "openai", name: "Smoke v1 apps", slug, secret: "sk-mock-smoke-key", baseUrl: mockUrl });
  expectStatus(provider, 201, "provider");
  providerIds.push(checkId(provider.body.provider?.id, "the provider"));
  const routing = { providers: { [slug]: { operations: ["openai.chat"], models: ["gpt-4o-mini"] } } };
  const server = await admin("POST", "/v2/admin/apps", {
    name: "Smoke v1 server app",
    config: {
      authentication: { type: "api_key", end_user: { source: "header", header: "x-end-user-id" } },
      routing,
      endpoints: { support: { provider: slug, operation: "openai.chat", model: "gpt-4o-mini" } },
    },
  });
  expectStatus(server, 201, "server app");
  serverAppId = checkId(server.body.app?.id, "the server app");
  serverKey = server.body.api_key.key;
  const ios = await admin("POST", "/v2/admin/apps", {
    name: "Smoke v1 iOS app",
    config: {
      authentication: { type: "apple_app_attest", end_user: { source: "app_install" }, app_attest: { team_id: "ABCDE12345", bundle_id: "com.example.agwsmoke" } },
      routing,
    },
  });
  expectStatus(ios, 201, "iOS app");
  iosAppId = checkId(ios.body.app?.id, "the iOS app");
});

after(async () => {
  await cleanUp([
    ...[serverAppId, iosAppId].filter((id) => id !== "").map((id) => () => admin("DELETE", `/v2/admin/apps/${id}?confirm=${id}`)),
    ...providerIds.map((id) => () => admin("DELETE", `/v2/admin/providers/${id}`)),
  ]);
});

/** A request to `/v1/apps/{app}/{path}` below the base path. */
function v1(app: string, path: string, init: RequestInit = {}): Promise<Response> {
  return send(`${prefix}/v1/apps/${app}/${path}`, base, init);
}

/** A v1 server app's request: its app key, its end user, and a JSON body. */
function serverCall(path: string, body: unknown, user: string, method = "POST"): Promise<Response> {
  return v1(serverAppId, path, {
    method,
    headers: { authorization: `Bearer ${serverKey}`, "x-end-user-id": user, "content-type": "application/json", ...swift1 },
    ...(method === "GET" ? {} : { body: JSON.stringify(body) }),
  });
}

const iosPost = (path: string, body?: unknown) =>
  v1(iosAppId, path, { method: "POST", headers: { "content-type": "application/json", ...swift1 }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });

async function challenge(): Promise<{ challenge: string; expires_in: number; accepts_app_transaction?: boolean }> {
  const response = await iosPost("auth/challenge", {});
  await expectResponse(response, 200, "the challenge");
  return (await readJson(response)) as { challenge: string; expires_in: number; accepts_app_transaction?: boolean };
}

test("a v1 server app's provider call is served with its app key, and counted", { skip, timeout: TEST_TIMEOUT_MS }, async () => {
  const user = `proxy-${run}`;
  const response = await serverCall(`proxy/${slug}/v1/chat/completions`, { model: "gpt-4o-mini", messages: [{ role: "user", content: "hi" }] }, user);
  await expectResponse(response, 200, "the provider call");
  const body = await readJson(response);
  same(body.model, "gpt-4o-mini", "the answer is not the mock's");
  const usage = await poll(async () => {
    const found = await admin("GET", `/v2/admin/apps/${serverAppId}/users/${encodeURIComponent(user)}`);
    return found.status === 200 && found.body.user.usage.charges >= 1 ? found.body.user.usage : undefined;
  }, "the call's charge was not written within a minute");
  same(usage.charges, 1, "usage.charges is not 1");
});

test("a v1 server app's Custom Endpoint call is served", { skip, timeout: TEST_TIMEOUT_MS }, async () => {
  const response = await serverCall("endpoints/support", { messages: [{ role: "user", content: "hi" }] }, `endpoint-${run}`);
  await expectResponse(response, 200, "the Custom Endpoint call");
  same((await readJson(response)).model, "gpt-4o-mini", "the endpoint's model was not sent");
});

test("me answers v1's fields", { skip, timeout: TEST_TIMEOUT_MS }, async () => {
  const user = `me-${run}`;
  const response = await serverCall("me", undefined, user, "GET");
  await expectResponse(response, 200, "me");
  const body = await readJson(response);
  same(body.user_id, user, "user_id is not the caller");
  same(body.install_id, null, "install_id is not null");
  for (const field of ["requests_today", "requests_remaining", "requests_per_minute", "requests_per_day", "monthly_budget_usd"]) {
    check(field in body.limits, "a v1 field of limits is missing");
  }
  same(typeof body.limits.monthly_cost_usd, "number", "monthly_cost_usd is not a number");
  same(body.limits.budget_scope, "user", "budget_scope is not user");
  same(body.limits.blocked, false, "blocked is not false");
});

test("a refused call answers v1's error shape, and a path v1 never had answers v1's 404", { skip, timeout: TEST_TIMEOUT_MS }, async () => {
  const unsigned = await v1(serverAppId, `proxy/${slug}/v1/chat/completions`, {
    method: "POST",
    headers: { "x-end-user-id": `refused-${run}`, "content-type": "application/json", ...swift1 },
    body: JSON.stringify({ model: "gpt-4o-mini", messages: [] }),
  });
  await expectResponse(unsigned, 401, "a call without its app key");
  check((unsigned.headers.get("content-type") ?? "").includes("application/json"), "the refusal is not JSON");
  const refusal = await readJson(unsigned);
  expectCode(refusal, "auth_required", "a call without its app key");
  same(typeof refusal.error.message, "string", "the refusal has no message");
  const model = await serverCall(`proxy/${slug}/v1/chat/completions`, { model: "gpt-not-listed", messages: [] }, `refused-${run}`);
  await expectResponse(model, 403, "a model the app does not allow");
  expectCode(await readJson(model), "model_not_allowed", "a model the app does not allow");
  const missing = await serverCall("endpoints/smoke-missing", { messages: [] }, `refused-${run}`);
  await expectResponse(missing, 404, "a Custom Endpoint the app does not have");
  expectCode(await readJson(missing), "endpoint_not_found", "a Custom Endpoint the app does not have");
  const unknown = await serverCall("sessions/openai", {}, `refused-${run}`);
  await expectResponse(unknown, 404, "a path v1 never had");
  same(await readJson(unknown), { error: { code: "invalid_request", message: "Route not found" } }, "a path v1 never had is not v1's 404");
});

test("an iOS app's sign-in at v1's paths: a challenge, a recorded device failure, a forged registration refused", { skip, timeout: TEST_TIMEOUT_MS }, async () => {
  const issued = await challenge();
  check(issued.challenge.length > 10, "issued.challenge.length > 10");
  check(issued.expires_in > 0, "issued.expires_in > 0");
  same(issued.accepts_app_transaction, true, "issued.accepts_app_transaction is not true");

  const reported = await challenge();
  const report = await iosPost("auth/failure", { challenge: reported.challenge, step: "attest_key", error: { domain: "smoke", code: 1 } });
  await expectResponse(report, 200, "the failure report");
  same(await readJson(report), { recorded: true }, "the failure report was not recorded");

  const forged = await challenge();
  const register = await iosPost("auth/register", { key_id: "c21va2Uta2V5LWlkLWZvci1hLXNtb2tlLWNoZWNr", attestation: "c21va2U=", challenge: forged.challenge });
  await expectResponse(register, 403, "a forged registration");
  expectCode(await readJson(register), "attest_failed", "a forged registration");

  const token = await iosPost("auth/token", { key_id: "c21va2Uta2V5LWlkLWZvci1hLXNtb2tlLWNoZWNr", assertion: "c21va2U=", challenge: (await challenge()).challenge });
  await expectResponse(token, 403, "an exchange for a key never registered");
  expectCode(await readJson(token), "attest_failed", "an exchange for a key never registered");

  const call = await iosPost(`proxy/${slug}/v1/chat/completions`, { model: "gpt-4o-mini", messages: [{ role: "user", content: "hi" }] });
  await expectResponse(call, 401, "a call without a gateway token");
  expectCode(await readJson(call), "auth_required", "a call without a gateway token");
});
