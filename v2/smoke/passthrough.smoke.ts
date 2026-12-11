/**
 * Passthrough endpoints through a live v2 deployment (plan step 5, section
 * 4.5): endpoints an app lists for one provider are forwarded as they are,
 * for that app only, charged not priced. Another app on the same provider,
 * even one allowing all supported endpoints or all providers, cannot reach
 * them. A built-in provider lists none of its own. A custom provider's priced
 * endpoint is in `custom-providers.smoke.ts`. There are no refused paths: an
 * admin path works once listed. A part in braces stands only where an id is,
 * and a supported endpoint is never a passthrough endpoint. Everything is made
 * through the management API and removed afterwards.
 *
 *   V2_BASE_URL=https://gateway.example.com \
 *   V2_MANAGEMENT_KEY=agw_mgmt_… \
 *   V2_MOCK_URL=https://agw-test-v2-mock.<subdomain>.workers.dev/ \
 *   pnpm --filter @app-ai-gateway/gateway-v2 smoke
 *
 * The provider is the mock in `smoke/mock/`, so nothing is billed. Skipped
 * when V2_MANAGEMENT_KEY or V2_MOCK_URL is not set.
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";

const base = process.env.V2_BASE_URL ?? "";
const managementKey = process.env.V2_MANAGEMENT_KEY ?? "";
const mockUrl = process.env.V2_MOCK_URL ?? "";
const skip = managementKey === "" || mockUrl === "" || base === "" ? "V2_MANAGEMENT_KEY, V2_MOCK_URL and V2_BASE_URL are needed" : false;

async function admin(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const response = await fetch(new URL(path, base), {
    method,
    headers: { authorization: `Bearer ${managementKey}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json() };
}

const run = Date.now().toString(36);
const slug = `smoke-pass-${run}`;
const providerIds: string[] = [];
const appIds: string[] = [];
let appKey = "";
let closedAppId = "";
let closedAppKey = "";
let appId = "";
/** Apps on the same provider that do not list the endpoints: closed, all supported endpoints, all providers. */
const others: { name: string; id: string; key: string }[] = [];

const LISTED = [
  { method: "GET", path: "v1/echo/{id}" },
  { method: "DELETE", path: "v1/echo/{id}" },
  { method: "POST", path: "v1/audio/translations" },
];

const AUTHENTICATION = { type: "api_key", end_user: { source: "header", header: "x-end-user-id" } };

async function newApp(name: string, routing: unknown): Promise<{ id: string; key: string }> {
  const app = await admin("POST", "/v2/admin/apps", { name, config: { authentication: AUTHENTICATION, routing } });
  assert.equal(app.status, 201, JSON.stringify(app.body));
  appIds.push(app.body.app.id);
  return { id: app.body.app.id, key: app.body.api_key.key };
}

before(async () => {
  if (skip !== false) return;
  const created = await admin("POST", "/v2/admin/providers", {
    type: "openai",
    name: "Smoke passthrough",
    slug,
    secret: "sk-mock-smoke-key",
    baseUrl: mockUrl,
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  providerIds.push(created.body.provider.id);
  // Passthrough only: no supported endpoints, only the ones it lists.
  ({ id: appId, key: appKey } = await newApp("Smoke passthrough", { providers: { [slug]: { provider_endpoints: [], passthrough: LISTED } } }));
  ({ id: closedAppId, key: closedAppKey } = await newApp("Smoke passthrough closed", { providers: { [slug]: { provider_endpoints: ["POST /v1/chat/completions"] } } }));
  others.push({ name: "selected endpoints", id: closedAppId, key: closedAppKey });
  others.push({ name: "all supported endpoints", ...(await newApp("Smoke passthrough all endpoints", { providers: { [slug]: {} } })) });
  others.push({ name: "all providers", ...(await newApp("Smoke passthrough all providers", { all_providers: true })) });
});

after(async () => {
  for (const id of appIds) await admin("DELETE", `/v2/admin/apps/${id}?confirm=${id}`);
  for (const id of providerIds) await admin("DELETE", `/v2/admin/providers/${id}`);
});

async function call(method: string, path: string, user: string, init: { body?: BodyInit; headers?: Record<string, string>; app?: string; key?: string } = {}): Promise<Response> {
  return fetch(new URL(`/v2/apps/${init.app ?? appId}/proxy/${slug}/${path}`, base), {
    method,
    headers: { authorization: `Bearer ${init.key ?? appKey}`, "x-end-user-id": user, ...init.headers },
    ...(init.body === undefined ? {} : { body: init.body }),
  });
}

/** The user's usage once `count` charges are written (they are written after the answer). */
async function usageOf(user: string, count = 1): Promise<{ charges: number; cost_nano: number }> {
  for (let tries = 0; tries < 20; tries += 1) {
    const found = await admin("GET", `/v2/admin/apps/${appId}/users/${encodeURIComponent(user)}`);
    if (found.status === 200 && found.body.user.usage.charges >= count) return found.body.user.usage;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  assert.fail(`no charge for ${user}`);
}

test("an app lists its passthrough endpoints, shown back as saved", { skip }, async () => {
  const read = await admin("GET", `/v2/admin/apps/${appId}`);
  assert.equal(read.status, 200);
  assert.deepEqual(read.body.app.config.routing.providers[slug], { provider_endpoints: [], passthrough: LISTED });
});

test("a built-in provider lists no passthrough endpoints of its own", { skip }, async () => {
  const read = await admin("GET", `/v2/admin/providers/${providerIds[0]}`);
  const refused = await admin("PUT", `/v2/admin/providers/${providerIds[0]}`, { revision: read.body.provider.revision, passthrough: LISTED });
  assert.equal(refused.status, 400, JSON.stringify(refused.body));
  assert.match(JSON.stringify(refused.body), /add them in each app's settings/u);
});

test("a listed GET is forwarded as it is, with the key in its header, and charged unpriced", { skip }, async () => {
  const user = `smoke-pass-get-${run}`;
  const response = await call("GET", "v1//echo/abc?limit=2&key=dropped", user, { headers: { "openai-beta": "assistants=v2", "x-not-forwarded": "1" } });
  const text = await response.text();
  assert.equal(response.status, 200, text);
  const echoed = JSON.parse(text) as { method: string; path: string; query: string; forwarded: string[] };
  assert.equal(echoed.method, "GET");
  assert.equal(echoed.path, "/v1/echo/abc");
  assert.equal(echoed.query, "?limit=2");
  assert.ok(echoed.forwarded.includes("openai-beta"), text);
  assert.ok(!echoed.forwarded.includes("x-not-forwarded"), text);
  assert.ok(!echoed.forwarded.includes("x-end-user-id"), text);
  const usage = await usageOf(user);
  assert.equal(usage.charges, 1);
  assert.equal(usage.cost_nano, 0);
});

test("a listed DELETE is forwarded with its method", { skip }, async () => {
  const response = await call("DELETE", "v1/echo/abc", `smoke-pass-delete-${run}`);
  const text = await response.text();
  assert.equal(response.status, 200, text);
  assert.equal((JSON.parse(text) as { method: string }).method, "DELETE");
});

test("OpenAI translations work once listed, the upload sent as it is", { skip }, async () => {
  const data = new FormData();
  data.append("model", "whisper-1");
  data.append("file", new Blob([new Uint8Array(2048).fill(3)], { type: "audio/mpeg" }), "a.mp3");
  const response = await call("POST", "v1/audio/translations", `smoke-pass-translate-${run}`, { body: data });
  const text = await response.text();
  assert.equal(response.status, 200, text);
  assert.equal(typeof (JSON.parse(text) as { text: unknown }).text, "string");
});

test("a path that is not listed, or not this method, is refused before the provider", { skip }, async () => {
  for (const [method, path] of [
    ["GET", "v1/echo/abc/more"],
    ["PUT", "v1/echo/abc"],
    ["GET", "v1/echo"],
  ] as const) {
    const response = await call(method, path, `smoke-pass-unlisted-${run}`);
    assert.equal(response.status, 403, `${method} ${path}`);
  }
});

test("another app on the same provider cannot reach the endpoints: not with selected endpoints, all supported endpoints or all providers", { skip }, async () => {
  for (const other of others) {
    const response = await call("GET", "v1/echo/abc", `smoke-pass-other-${run}`, { app: other.id, key: other.key });
    assert.equal(response.status, 403, other.name);
    assert.equal(((await response.json()) as { error: { code: string } }).error.code, "path_not_allowed", other.name);
  }
});

test("a passthrough-only app reaches no supported endpoint", { skip }, async () => {
  const response = await call("POST", "v1/chat/completions", `smoke-pass-supported-${run}`, {
    body: JSON.stringify({ model: "gpt-4o-mini", messages: [{ role: "user", content: "hi" }] }),
    headers: { "content-type": "application/json" },
  });
  assert.equal(response.status, 403);
  assert.equal(((await response.json()) as { error: { code: string } }).error.code, "path_not_allowed");
});

test("an admin path is forwarded once listed: there are no refused paths", { skip }, async () => {
  const adminSlug = `smoke-pass-admin-${run}`;
  const created = await admin("POST", "/v2/admin/providers", {
    type: "openai",
    name: "Smoke admin path",
    slug: adminSlug,
    secret: "sk-mock-smoke-key",
    baseUrl: mockUrl,
  });
  assert.equal(created.status, 201, JSON.stringify(created.body));
  providerIds.push(created.body.provider.id);
  const app = await admin("POST", "/v2/admin/apps", {
    name: "Smoke admin path",
    config: { authentication: AUTHENTICATION, routing: { providers: { [adminSlug]: { provider_endpoints: [], passthrough: [{ method: "GET", path: "v1/organization/users" }] } } } },
  });
  assert.equal(app.status, 201, JSON.stringify(app.body));
  appIds.push(app.body.app.id);
  const response = await fetch(new URL(`/v2/apps/${app.body.app.id}/proxy/${adminSlug}/v1/organization/users`, base), {
    headers: { authorization: `Bearer ${app.body.api_key.key}`, "x-end-user-id": `smoke-pass-admin-${run}` },
  });
  const text = await response.text();
  // Whatever the mock answers, the gateway forwarded it rather than refusing it.
  assert.ok(!text.includes("path_not_allowed"), text);
});

/** Saving the passthrough app with `passthrough` as its endpoints on the provider. */
async function saveEndpoints(passthrough: unknown[]): Promise<{ status: number; body: any }> {
  const read = await admin("GET", `/v2/admin/apps/${appId}`);
  const config = read.body.app.config;
  config.routing.providers[slug] = { provider_endpoints: [], passthrough };
  return admin("PUT", `/v2/admin/apps/${appId}`, { name: read.body.app.name, config, revision: read.body.app.revision });
}

test("a part in braces stands only where an id is", { skip }, async () => {
  for (const path of ["v1/{endpoint}", "v1/echo/{a}/{b}"]) {
    const refused = await saveEndpoints([...LISTED, { method: "GET", path }]);
    assert.equal(refused.status, 400, path);
  }
});

test("a base URL on the provider's own host is its plain address, and Cloudflare is reached only through its setting", { skip }, async () => {
  for (const baseUrl of ["https://api.openai.com/v1/", "https://gateway.ai.cloudflare.com/v1/acct/gw/openai/"]) {
    const refused = await admin("POST", "/v2/admin/providers", { type: "openai", name: "Smoke base URL", slug: `smoke-pass-base-${run}`, secret: "sk-mock-smoke-key", baseUrl });
    if (refused.status === 201) providerIds.push(refused.body.provider.id);
    assert.equal(refused.status, 400, baseUrl);
  }
});

test("a supported endpoint is not taken as a passthrough endpoint", { skip }, async () => {
  const refused = await saveEndpoints([{ method: "POST", path: "v1/chat/completions" }]);
  assert.equal(refused.status, 400);
  assert.match(JSON.stringify(refused.body), /POST \/v1\/chat\/completions endpoint, which the gateway supports/u);
});
