/**
 * Apps built for v1 through a live v2 deployment (`src/v1-apps/`): the v1 app
 * routes at the deployment's `V1_APPS_BASE_PATH`, called the way Swift
 * package 1.x and v1's server apps call them, with apps made through v2's
 * management API.
 *
 * - a server app's provider call with its app key, and `me`;
 * - an iOS app's App Attest challenge.
 *
 *   V2_BASE_URL=https://gateway.example.com \
 *   V2_MANAGEMENT_KEY=agw_mgmt_… \
 *   V2_MOCK_URL=https://agw-test-v2-mock.<subdomain>.workers.dev/ \
 *   V2_V1_APPS_BASE_PATH=/v1-check \
 *   pnpm --filter @app-ai-gateway/gateway-v2 smoke
 *
 * `V2_V1_APPS_BASE_PATH` is the deployment's `V1_APPS_BASE_PATH`. Skipped when
 * it, V2_MANAGEMENT_KEY, V2_MOCK_URL or V2_BASE_URL is not set. The provider is
 * the mock in `smoke/mock/`, which answers with the model it was sent.
 */
import { after, before, test } from "node:test";
import { admin, check, checkId, cleanUp, expectResponse, expectStatus, readJson, same, send, TEST_TIMEOUT_MS, uniqueSlug } from "./support.ts";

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
const appIds: string[] = [];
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
  const routing = { providers: { [slug]: { provider_endpoints: ["POST /v1/chat/completions"], models: ["gpt-4o-mini"] } } };
  const server = await admin("POST", "/v2/admin/apps", {
    name: "Smoke v1 server app",
    config: { authentication: { type: "api_key", end_user: { source: "header", header: "x-end-user-id" } }, routing },
  });
  expectStatus(server, 201, "server app");
  serverAppId = checkId(server.body.app?.id, "the server app");
  serverKey = server.body.api_key.key;
  appIds.push(serverAppId);
  const ios = await admin("POST", "/v2/admin/apps", {
    name: "Smoke v1 iOS app",
    config: {
      authentication: { type: "apple_app_attest", end_user: { source: "app_install" }, app_attest: { team_id: "ABCDE12345", bundle_id: "com.example.agwsmoke" } },
      routing,
    },
  });
  expectStatus(ios, 201, "iOS app");
  iosAppId = checkId(ios.body.app?.id, "the iOS app");
  appIds.push(iosAppId);
});

after(async () => {
  await cleanUp([
    ...appIds.map((id) => () => admin("DELETE", `/v2/admin/apps/${id}?confirm=${id}`)),
    ...providerIds.map((id) => () => admin("DELETE", `/v2/admin/providers/${id}`)),
  ]);
});

/** A v1 server app's request below the base path: its app key, its end user, and a JSON body. */
function serverCall(path: string, body: unknown, user: string): Promise<Response> {
  return send(`${prefix}/v1/apps/${serverAppId}/${path}`, base, {
    method: body === undefined ? "GET" : "POST",
    headers: { authorization: `Bearer ${serverKey}`, "x-end-user-id": user, "content-type": "application/json", ...swift1 },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
}

test("a v1 server app's provider call is served with its app key, and me answers v1's fields", { skip, timeout: TEST_TIMEOUT_MS }, async () => {
  const user = `proxy-${run}`;
  const response = await serverCall(`proxy/${slug}/v1/chat/completions`, { model: "gpt-4o-mini", messages: [{ role: "user", content: "hi" }] }, user);
  await expectResponse(response, 200, "the provider call");
  same((await readJson(response)).model, "gpt-4o-mini", "the answer is not the mock's");
  const me = await serverCall("me", undefined, user);
  await expectResponse(me, 200, "me");
  const body = await readJson(me);
  same(body.user_id, user, "user_id is not the caller");
  same(body.install_id, null, "install_id is not null");
  same(typeof body.limits.monthly_cost_usd, "number", "monthly_cost_usd is not a number");
  same(body.limits.budget_scope, "user", "budget_scope is not user");
});

test("an iOS app is issued a challenge at v1's path", { skip, timeout: TEST_TIMEOUT_MS }, async () => {
  const response = await send(`${prefix}/v1/apps/${iosAppId}/auth/challenge`, base, { method: "POST", headers: { "content-type": "application/json", ...swift1 }, body: "{}" });
  await expectResponse(response, 200, "the challenge");
  const issued = await readJson(response);
  check(typeof issued.challenge === "string" && issued.challenge.length > 10, "no challenge was issued");
  same(issued.accepts_app_transaction, true, "accepts_app_transaction is not true");
});
