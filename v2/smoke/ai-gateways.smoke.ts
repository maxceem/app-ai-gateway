/**
 * Traffic through another AI gateway, through a live v2 deployment (plan step
 * 3c, D13):
 *
 * - Vercel AI Gateway, a provider of its own: a namespaced model is priced
 *   from our list, and the app is named in Vercel's spend attribution. Its
 *   Messages API takes the app key in `x-api-key`, as the Anthropic SDK sends
 *   it, and never hands it to Vercel.
 * - Cloudflare AI Gateway, a setting on a built-in provider: the request goes
 *   to the gateway's URL with its token and no provider key, and is billed
 *   from the provider's own answer; with a provider key of its own, the key
 *   goes through the same gateway. Run only where the deployment's
 *   test build has the mock as Cloudflare's stand-in (V2_MOCK_CLOUDFLARE=1),
 *   so nothing reaches Cloudflare.
 *
 *   V2_BASE_URL=https://gateway.example.com \
 *   V2_MANAGEMENT_KEY=agw_mgmt_… \
 *   V2_MOCK_URL=https://agw-test-v2-mock.<subdomain>.workers.dev/ \
 *   V2_MOCK_CLOUDFLARE=1 \
 *   pnpm --filter @app-ai-gateway/gateway-v2 smoke
 *
 * Everything is made through the management API and removed afterwards.
 */
import assert from "node:assert/strict";
import { after, before, test } from "node:test";
import { keyMark } from "./support.ts";

const base = process.env.V2_BASE_URL ?? "";
const managementKey = process.env.V2_MANAGEMENT_KEY ?? "";
const mockUrl = process.env.V2_MOCK_URL ?? "";
const skip = managementKey === "" || mockUrl === "" || base === "" ? "V2_MANAGEMENT_KEY, V2_MOCK_URL and V2_BASE_URL are needed" : false;
const skipCloudflare = skip !== false ? skip : process.env.V2_MOCK_CLOUDFLARE === "1" ? false : "V2_MOCK_CLOUDFLARE=1 is needed";

async function admin(method: string, path: string, body?: unknown): Promise<{ status: number; body: any }> {
  const response = await fetch(new URL(path, base), {
    method,
    headers: { authorization: `Bearer ${managementKey}`, "content-type": "application/json" },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
  return { status: response.status, body: await response.json() };
}

const run = Date.now().toString(36);
const vercelSlug = `smoke-vercel-${run}`;
const cloudflareSlug = `smoke-cf-${run}`;
const cloudflareKeySlug = `smoke-cf-key-${run}`;
const providerIds: string[] = [];
let appId = "";
let appKey = "";

before(async () => {
  if (skip !== false) return;
  const vercel = await admin("POST", "/v2/admin/providers", {
    type: "vercel",
    name: "Smoke Vercel",
    slug: vercelSlug,
    secret: "sk-mock-smoke-key",
    baseUrl: mockUrl,
  });
  assert.equal(vercel.status, 201, JSON.stringify(vercel.body));
  providerIds.push(vercel.body.provider.id);
  const providers: Record<string, unknown> = {
    [vercelSlug]: { provider_endpoints: ["POST /v1/chat/completions", "POST /v1/messages"], models: ["openai/gpt-4o-mini", "anthropic/claude-sonnet-5"] },
  };
  if (skipCloudflare === false) {
    // No provider key: through Cloudflare, the keys it stores are used.
    const cloudflare = await admin("POST", "/v2/admin/providers", {
      type: "openai",
      name: "Smoke Cloudflare",
      slug: cloudflareSlug,
      cloudflareGateway: { accountId: "smoke-account", gatewayId: "smoke-gateway", token: "cf-mock-smoke-token" },
    });
    assert.equal(cloudflare.status, 201, JSON.stringify(cloudflare.body));
    assert.equal(cloudflare.body.provider.secretHint, null);
    providerIds.push(cloudflare.body.provider.id);
    providers[cloudflareSlug] = { provider_endpoints: ["POST /v1/chat/completions"] };
    // With its own provider key as well: the key goes through the same gateway.
    const withKey = await admin("POST", "/v2/admin/providers", {
      type: "openai",
      name: "Smoke Cloudflare with key",
      slug: cloudflareKeySlug,
      secret: "sk-mock-smoke-key",
      cloudflareGateway: { accountId: "smoke-account", gatewayId: "smoke-gateway", token: "cf-mock-smoke-token" },
    });
    assert.equal(withKey.status, 201, JSON.stringify(withKey.body));
    providerIds.push(withKey.body.provider.id);
    providers[cloudflareKeySlug] = { provider_endpoints: ["POST /v1/chat/completions"] };
  }
  const app = await admin("POST", "/v2/admin/apps", {
    name: "Smoke AI gateways",
    config: { authentication: { type: "api_key", end_user: { source: "header", header: "x-end-user-id" } }, routing: { providers } },
  });
  assert.equal(app.status, 201, JSON.stringify(app.body));
  appId = app.body.app.id;
  appKey = app.body.api_key.key;
});

after(async () => {
  if (appId !== "") await admin("DELETE", `/v2/admin/apps/${appId}?confirm=${appId}`);
  for (const id of providerIds) await admin("DELETE", `/v2/admin/providers/${id}`);
});

async function call(slug: string, body: Record<string, unknown>, user: string): Promise<Response> {
  const response = await fetch(new URL(`/v2/apps/${appId}/proxy/${slug}/v1/chat/completions`, base), {
    method: "POST",
    headers: { authorization: `Bearer ${appKey}`, "content-type": "application/json", "x-end-user-id": user },
    body: JSON.stringify(body),
  });
  return response;
}

/** The user's usage once its one charge is written (it is written after the answer). */
async function usageOf(user: string): Promise<{ charges: number; cost_nano: number; input_tokens: number; output_tokens: number }> {
  for (let tries = 0; tries < 20; tries += 1) {
    const found = await admin("GET", `/v2/admin/apps/${appId}/users/${encodeURIComponent(user)}`);
    if (found.status === 200 && found.body.user.usage.charges > 0) return found.body.user.usage;
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  assert.fail(`no charge for ${user}`);
}

test("a Vercel call is priced from our list under its model's provider, and attributed to the app", { skip }, async () => {
  const user = `smoke-vercel-${run}`;
  const response = await call(vercelSlug, { model: "openai/gpt-4o-mini", messages: [{ role: "user", content: "Hi" }] }, user);
  const text = await response.text();
  assert.equal(response.status, 200, text);
  assert.equal(response.headers.get("x-mock-reporting-tags"), `app:${appId}`);
  const usage = await usageOf(user);
  assert.equal(usage.charges, 1);
  assert.equal(usage.output_tokens, 5);
  assert.ok(usage.cost_nano > 0, JSON.stringify(usage));
});

test("a Vercel Messages call takes the app key in x-api-key, as the Anthropic SDK sends it, and never passes it on", { skip }, async () => {
  const messages = (headers: Record<string, string>) =>
    fetch(new URL(`/v2/apps/${appId}/proxy/${vercelSlug}/v1/messages`, base), {
      method: "POST",
      headers: { "content-type": "application/json", "anthropic-version": "2023-06-01", "x-end-user-id": `smoke-vercel-sdk-${run}`, ...headers },
      body: JSON.stringify({ model: "anthropic/claude-sonnet-5", max_tokens: 16, messages: [{ role: "user", content: "Hi" }] }),
    });
  const response = await messages({ "x-api-key": appKey });
  const text = await response.text();
  assert.equal(response.status, 200, text);
  // Vercel's own key, in Vercel's own header; the app key reached it nowhere.
  assert.equal(response.headers.get("x-mock-key"), keyMark("authorization", "fixture-smoke"));
  assert.equal(response.headers.get("x-mock-client-credentials"), "none");
  const refused = await messages({});
  assert.equal(refused.status, 401, await refused.text());
});

test("a Cloudflare-routed call reaches the gateway with its token and the app's metadata, and is billed", { skip: skipCloudflare }, async () => {
  const user = `smoke-cf-${run}`;
  const response = await call(cloudflareSlug, { model: "gpt-4o-mini", messages: [{ role: "user", content: "Hi" }] }, user);
  const text = await response.text();
  assert.equal(response.status, 200, text);
  assert.equal(response.headers.get("x-mock-via-cloudflare"), "openai");
  assert.deepEqual(JSON.parse(response.headers.get("x-mock-cf-metadata") ?? "{}"), { app_id: appId, user_id: user });
  const usage = await usageOf(user);
  assert.equal(usage.charges, 1);
  assert.equal(usage.output_tokens, 5);
  assert.ok(usage.cost_nano > 0, JSON.stringify(usage));
});

test("a Cloudflare-routed call with the connection's own provider key reaches the gateway with the token and the key", { skip: skipCloudflare }, async () => {
  const response = await call(cloudflareKeySlug, { model: "gpt-4o-mini", messages: [{ role: "user", content: "Hi" }] }, `smoke-cf-key-${run}`);
  const text = await response.text();
  assert.equal(response.status, 200, text);
  assert.equal(response.headers.get("x-mock-via-cloudflare"), "openai");
  assert.equal(response.headers.get("x-mock-key"), keyMark("authorization", "fixture-smoke"));
});

test("a connection that could not be sent is refused when saved", { skip }, async () => {
  const noKey = await admin("POST", "/v2/admin/providers", { type: "openai", name: "Smoke no key", slug: `smoke-nokey-${run}` });
  assert.equal(noKey.status, 400, JSON.stringify(noKey.body));
  const unserved = await admin("POST", "/v2/admin/providers", {
    type: "groq",
    name: "Smoke groq",
    slug: `smoke-groq-cf-${run}`,
    cloudflareGateway: { accountId: "a", gatewayId: "g", token: "cf-mock-smoke-token" },
  });
  assert.equal(unserved.status, 400, JSON.stringify(unserved.body));
});
