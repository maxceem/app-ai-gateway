import { env } from "cloudflare:workers";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, describe, expect, it, vi } from "vitest";
import app from "../src/index";
import { clearProviderCaches, gatewayToken, seedApp, seedProvider, seedServerApp, signRequest } from "./helpers";

interface CapturedRequest {
  url: string;
  headers: Headers;
  body: string;
  form: FormData | null;
}

interface UsageRow {
  provider: string;
  provider_slug: string | null;
  model: string;
  route: string;
  endpoint_slug: string | null;
  status: string;
  app_version: string | null;
}

const CHAT_ENDPOINTS = {
  chat: {
    api_style: "responses",
    provider: "openai",
    model: "gpt-5.6-luna",
    params: { reasoning: { effort: "low" }, store: false },
  },
  transcribe: {
    api_style: "audio_transcription",
    provider: "openai",
    model: "gpt-4o-mini-transcribe",
  },
};

let pendingExecutionContexts: ExecutionContext[] = [];

async function workerFetch(
  input: string,
  init: RequestInit,
  bindings: Env = env,
): Promise<Response> {
  const executionCtx = createExecutionContext();
  const response = await app.fetch(await signRequest(new Request(input, init)), bindings, executionCtx);
  pendingExecutionContexts.push(executionCtx);
  return response;
}

/** The deployment's time-to-first-byte budget, lowered so a hang is testable. */
function withTtfbTimeout(seconds: number): Env {
  return new Proxy(env, {
    get: (target, property, receiver) =>
      property === "PROVIDER_TTFB_TIMEOUT_SECONDS"
        ? String(seconds)
        : Reflect.get(target, property, receiver),
  }) as Env;
}

/** An upstream that accepts the request and answers only by being aborted. */
function hangingUpstream(signal: AbortSignal | null): Promise<Response> {
  return new Promise((_resolve, reject) => {
    signal?.addEventListener("abort", () => {
      reject(new DOMException("The operation was aborted.", "AbortError"));
    });
  });
}

function captureUpstream(
  responder: (attempt: number, signal: AbortSignal | null) => Response | Promise<Response>,
): CapturedRequest[] {
  const captured: CapturedRequest[] = [];
  vi.spyOn(globalThis, "fetch").mockImplementation(async (request, init) => {
    captured.push({
      url: typeof request === "string"
        ? request
        : request instanceof URL
          ? request.toString()
          : request.url,
      headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? init.body : "",
      form: init?.body instanceof FormData ? init.body : null,
    });
    return responder(captured.length - 1, init?.signal ?? null);
  });
  return captured;
}

/** The structured lines the Worker writes, so a test can read their fields. */
interface LogLine {
  level: string;
  message: string;
  [field: string]: unknown;
}

function captureWarnings(): LogLine[] {
  const lines: LogLine[] = [];
  vi.spyOn(console, "warn").mockImplementation((value: unknown) => {
    if (typeof value !== "string") return;
    try {
      lines.push(JSON.parse(value) as LogLine);
    } catch {
      // Not one of ours.
    }
  });
  return lines;
}

const usageResponse = () =>
  Response.json({ usage: { input_tokens: 10, output_tokens: 2 } });

async function endpointRequest(input: {
  appId: string;
  slug: string;
  token: string;
  body: BodyInit;
  contentType?: string;
  method?: string;
  env?: Env;
}): Promise<Response> {
  return workerFetch(`https://example.test/v1/apps/${input.appId}/endpoints/${input.slug}`, {
    method: input.method ?? "POST",
    headers: {
      authorization: `Bearer ${input.token}`,
      "x-app-version": "1.2.3",
      ...(input.contentType ? { "content-type": input.contentType } : {}),
    },
    body: input.body,
  }, input.env);
}

/**
 * Waits for the `waitUntil` work of every request made so far, so the usage
 * rows a test is about to read are already written rather than polled for.
 */
async function settleUsage(): Promise<void> {
  const contexts = pendingExecutionContexts;
  pendingExecutionContexts = [];
  await Promise.all(contexts.map((context) => waitOnExecutionContext(context)));
}

/** The usage rows recorded for an app, once every request so far has settled. */
async function latestUsage(appId: string, expected = 1): Promise<UsageRow[]> {
  await settleUsage();
  const rows = await env.DB.prepare(
    `SELECT provider_type AS provider, provider_slug, model, route, endpoint_slug, status, app_version
       FROM app_usage_event WHERE app_id = ? ORDER BY id`,
  )
    .bind(appId)
    .all<UsageRow>();
  expect(rows.results).toHaveLength(expected);
  return rows.results;
}

afterEach(async () => {
  await Promise.all(pendingExecutionContexts.map((context) => waitOnExecutionContext(context)));
  pendingExecutionContexts = [];
  vi.restoreAllMocks();
});

describe("custom endpoints", () => {
  it("refuses a background request, whose cost only a poll would carry", async () => {
    const appId = "endpoint-background";
    await seedApp(appId, { endpoints: CHAT_ENDPOINTS });
    const token = await gatewayToken(appId);
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    const response = await endpointRequest({
      appId,
      slug: "chat",
      token,
      contentType: "application/json",
      body: JSON.stringify({ input: "hello", background: true }),
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: { code: "invalid_request" } });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it.each([
    ["the client asks for", { input: "hello", service_tier: "fast" }, {}],
    ["the endpoint's parameters ask for", { input: "hello" }, { service_tier: "priority" }],
  ])("forwards a service mode %s that has no price yet, and logs it", async (_label, body, params) => {
    const appId = `endpoint-mode-${crypto.randomUUID()}`;
    await seedApp(appId, {
      endpoints: { chat: { ...CHAT_ENDPOINTS.chat, params: { ...CHAT_ENDPOINTS.chat.params, ...params } } },
    });
    const token = await gatewayToken(appId);
    const captured = captureUpstream(() => usageResponse());
    const warnings = captureWarnings();

    const response = await endpointRequest({
      appId,
      slug: "chat",
      token,
      contentType: "application/json",
      body: JSON.stringify(body),
    });
    await response.text();
    // The mode is billed, and logged, after the response is sent.
    await settleUsage();

    expect(response.status).toBe(200);
    expect(captured).toHaveLength(1);
    expect(warnings.filter((line) => line.message === "service_mode_unpriced"))
      .toEqual([expect.objectContaining({ appId, provider: "openai", serviceMode: "fast" })]);
  });

  it("keeps a fallback that cannot bill the mode yet, and logs it", async () => {
    const appId = "endpoint-mode-fallback";
    // xAI reports each Responses request's cost, so it bills priority; OpenAI
    // reads the same field as fast, which has no price yet.
    await seedApp(appId, {
      endpoints: {
        chat: {
          api_style: "responses",
          provider: "xai",
          model: "grok-4.5",
          fallback: [{ provider: "openai", model: "gpt-5.6-luna" }],
        },
      },
    });
    const token = await gatewayToken(appId);
    const captured = captureUpstream(() =>
      Response.json({ error: { message: "upstream exploded" } }, { status: 500 }));
    const warnings = captureWarnings();

    const response = await endpointRequest({
      appId,
      slug: "chat",
      token,
      contentType: "application/json",
      body: JSON.stringify({ input: "hello", service_tier: "priority" }),
    });
    await response.text();
    // The mode is billed, and logged, after the response is sent.
    await settleUsage();

    expect(response.status).toBe(500);
    expect(captured.map((request) => request.url))
      .toEqual(["https://api.x.ai/v1/responses", "https://api.openai.com/v1/responses"]);
    expect(JSON.parse(captured[1]!.body)).toMatchObject({ service_tier: "priority" });
    expect(warnings.filter((line) => line.message === "service_mode_unpriced"))
      .toEqual([expect.objectContaining({ provider: "openai", serviceMode: "fast" })]);
  });

  it("sends flex to every target unchanged", async () => {
    const appId = "endpoint-mode-flex";
    await seedApp(appId, {
      endpoints: { chat: { ...CHAT_ENDPOINTS.chat, fallback: [{ provider: "xai", model: "grok-4.5" }] } },
    });
    const token = await gatewayToken(appId);
    const captured = captureUpstream((attempt) =>
      attempt === 0
        ? Response.json({ error: { message: "busy" } }, { status: 429 })
        : usageResponse());

    const response = await endpointRequest({
      appId,
      slug: "chat",
      token,
      contentType: "application/json",
      body: JSON.stringify({ input: "hello", service_tier: "flex" }),
    });
    await response.text();

    expect(response.status).toBe(200);
    expect(captured.map((request) => JSON.parse(request.body).service_tier)).toEqual(["flex", "flex"]);
  });

  it("records why a target it fell back from failed", async () => {
    const appId = "endpoint-fallback-error-code";
    await seedApp(appId, {
      endpoints: { chat: { ...CHAT_ENDPOINTS.chat, fallback: [{ provider: "xai", model: "grok-4.5" }] } },
    });
    const token = await gatewayToken(appId);
    captureUpstream((attempt) =>
      attempt === 0
        ? Response.json({ error: { message: "Slow down", type: "requests", code: "rate_limit_exceeded" } }, { status: 429 })
        : usageResponse());

    const response = await endpointRequest({
      appId,
      slug: "chat",
      token,
      contentType: "application/json",
      body: JSON.stringify({ input: "hello" }),
    });
    await response.text();
    expect(response.status).toBe(200);

    await settleUsage();
    const { results } = await env.DB.prepare(
      "SELECT status, error FROM app_usage_event WHERE app_id = ? ORDER BY id",
    ).bind(appId).all();
    expect(results).toEqual([
      { status: "provider_error", error: "429 rate_limit_exceeded" },
      { status: "ok", error: null },
    ]);
  });

  it("overwrites the model, deep-merges configured params, and clamps output tokens", async () => {
    const appId = "endpoint-responses";
    await seedApp(appId, {
      endpoints: {
        chat: { ...CHAT_ENDPOINTS.chat, max_output_tokens: 4096 },
      },
    });
    const token = await gatewayToken(appId);
    const captured = captureUpstream(usageResponse);

    const response = await endpointRequest({
      appId,
      slug: "chat",
      token,
      contentType: "application/json",
      body: JSON.stringify({
        model: "client-picked-model",
        input: "hello",
        reasoning: { effort: "high", summary: "auto" },
        store: true,
      }),
    });
    await response.text();

    expect(response.status).toBe(200);
    expect(response.headers.get("server-timing")).toContain("provider_ttfb");
    expect(captured).toHaveLength(1);
    expect(captured[0]?.url).toBe("https://api.openai.com/v1/responses");
    expect(JSON.parse(captured[0]!.body)).toEqual({
      model: "gpt-5.6-luna",
      input: "hello",
      // Server configuration wins on conflicts; untouched client keys survive.
      reasoning: { effort: "low", summary: "auto" },
      store: false,
      max_output_tokens: 4096,
    });
    expect(captured[0]?.headers.get("authorization")).toBe("Bearer test-openai-secret");
    expect(captured[0]?.headers.get("cf-aig-authorization")).toBeNull();
    expect(captured[0]?.headers.get("cf-aig-metadata")).toBeNull();
  });

  it("applies the header allowlist to the request and strips account headers from the response", async () => {
    const appId = "endpoint-header-allowlist";
    await seedApp(appId, { endpoints: CHAT_ENDPOINTS });
    const token = await gatewayToken(appId);
    const captured = captureUpstream(() =>
      new Response(JSON.stringify({ usage: { input_tokens: 10, output_tokens: 2 } }), {
        headers: {
          "content-type": "application/json",
          "set-cookie": "provider_session=upstream-secret; Path=/",
          "openai-organization": "org-operator",
          "openai-project": "proj-operator",
          "x-request-id": "req_endpoint_1",
        },
      }),
    );

    const response = await workerFetch(
      `https://example.test/v1/apps/${appId}/endpoints/chat`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "x-app-version": "1.2.3",
          cookie: "session=end-user-secret",
          "cf-connecting-ip": "203.0.113.7",
          "x-forwarded-for": "203.0.113.7",
          origin: "https://app.test",
          referer: "https://app.test/chat",
          "openai-organization": "org-somebody-else",
          "user-agent": "OpenAI/JS 4.104.0",
          "openai-beta": "assistants=v2",
          "x-stainless-lang": "js",
        },
        body: JSON.stringify({ input: "hello" }),
      },
    );
    await response.text();

    expect(response.status).toBe(200);
    for (const name of [
      "cookie",
      "cf-connecting-ip",
      "x-forwarded-for",
      "origin",
      "referer",
      "openai-organization",
      "x-app-version",
    ]) {
      expect(captured[0]?.headers.get(name)).toBeNull();
    }
    expect(captured[0]?.headers.get("user-agent")).toBe("OpenAI/JS 4.104.0");
    expect(captured[0]?.headers.get("openai-beta")).toBe("assistants=v2");
    expect(captured[0]?.headers.get("x-stainless-lang")).toBe("js");

    expect(response.headers.get("set-cookie")).toBeNull();
    expect(response.headers.get("openai-organization")).toBeNull();
    expect(response.headers.get("openai-project")).toBeNull();
    expect(response.headers.get("x-request-id")).toBe("req_endpoint_1");
    expect(response.headers.get("content-type")).toBe("application/json");
  });

  it("records usage with the endpoint slug", async () => {
    const appId = "endpoint-usage";
    await seedApp(appId, { endpoints: CHAT_ENDPOINTS });
    const token = await gatewayToken(appId);
    captureUpstream(usageResponse);

    const response = await endpointRequest({
      appId,
      slug: "chat",
      token,
      contentType: "application/json",
      body: JSON.stringify({ input: "hello" }),
    });
    await response.text();
    expect(response.status).toBe(200);

    const [row] = await latestUsage(appId);
    expect(row).toMatchObject({
      provider: "openai",
      provider_slug: "openai",
      model: "gpt-5.6-luna",
      route: "openai/v1/responses",
      endpoint_slug: "chat",
      status: "ok",
      app_version: "1.2.3",
    });
  });

  it("falls back across two instances of the same provider type", async () => {
    const appId = "endpoint-same-type-fallback";
    await seedProvider({
      type: "openai",
      id: "endpoint-openai-dev",
      slug: "openai-dev",
      secret: "openai-dev-key",
    });
    await seedApp(appId, {
      endpoints: {
        chat: {
          ...CHAT_ENDPOINTS.chat,
          fallback: [{ provider: "openai-dev", model: "gpt-5.6-luna" }],
        },
      },
    });
    const token = await gatewayToken(appId);
    const captured = captureUpstream((attempt) => attempt === 0
      ? Response.json({ error: "busy" }, { status: 503 })
      : usageResponse());

    const response = await endpointRequest({
      appId,
      slug: "chat",
      token,
      contentType: "application/json",
      body: JSON.stringify({ input: "hello" }),
    });
    await response.text();
    expect(response.status).toBe(200);
    expect(captured).toHaveLength(2);
    expect(captured[0]?.headers.get("authorization")).toBe("Bearer test-openai-secret");
    expect(captured[1]?.headers.get("authorization")).toBe("Bearer openai-dev-key");

    const usage = await latestUsage(appId, 2);
    expect(usage.map((row) => [row.provider, row.provider_slug, row.status])).toEqual([
      ["openai", "openai", "provider_error"],
      ["openai", "openai-dev", "ok"],
    ]);
    await env.DB.prepare("DELETE FROM provider WHERE id = 'endpoint-openai-dev'").run();
  });

  // A fallback whose gateway was revoked cannot be resolved at all. That is a
  // reason to drop it from the chain, not to fail a request the primary can serve.
  it("drops a fallback whose gateway was revoked and still serves the primary", async () => {
    const appId = "endpoint-broken-fallback";
    await seedProvider({
      type: "openai",
      id: "endpoint-openai-broken",
      slug: "openai-broken",
      gateway: "cf_aig",
      providerGatewayId: "endpoint-gateway-broken",
    });
    await env.DB
      .prepare("UPDATE provider_gateway SET status = 'revoked' WHERE id = 'endpoint-gateway-broken'")
      .run();
    clearProviderCaches();
    await seedApp(appId, {
      endpoints: {
        chat: {
          ...CHAT_ENDPOINTS.chat,
          fallback: [{ provider: "openai-broken", model: "gpt-5.6-luna" }],
        },
      },
    });
    const token = await gatewayToken(appId);
    const captured = captureUpstream(usageResponse);

    const response = await endpointRequest({
      appId,
      slug: "chat",
      token,
      contentType: "application/json",
      body: JSON.stringify({ input: "hello" }),
    });
    await response.text();
    expect(response.status).toBe(200);
    expect(captured).toHaveLength(1);
    expect(captured[0]?.headers.get("authorization")).toBe("Bearer test-openai-secret");

    const [row] = await latestUsage(appId);
    expect([row?.provider_slug, row?.status]).toEqual(["openai", "ok"]);
    await env.DB.prepare("DELETE FROM provider WHERE id = 'endpoint-openai-broken'").run();
    await env.DB.prepare("DELETE FROM provider_gateway WHERE id = 'endpoint-gateway-broken'").run();
    clearProviderCaches();
  });

  /**
   * Disabling is a deliberate pause, not a broken row, so the chain treats a
   * disabled primary the way it treats an upstream failure: it moves on. Hard-
   * failing here would make disabling one of several instances take an endpoint
   * down that has a healthy instance configured to carry it.
   */
  it("falls through a disabled primary to a healthy fallback", async () => {
    const appId = "endpoint-disabled-primary";
    await seedProvider({
      type: "openai",
      id: "endpoint-openai-paused",
      slug: "openai-paused",
      status: "disabled",
    });
    await seedProvider({
      type: "openai",
      id: "endpoint-openai-standby",
      slug: "openai-standby",
      secret: "openai-standby-key",
    });
    await seedApp(appId, {
      endpoints: {
        chat: {
          ...CHAT_ENDPOINTS.chat,
          provider: "openai-paused",
          fallback: [{ provider: "openai-standby", model: "gpt-5.6-luna" }],
        },
      },
    });
    const token = await gatewayToken(appId);
    const captured = captureUpstream(usageResponse);

    const response = await endpointRequest({
      appId,
      slug: "chat",
      token,
      contentType: "application/json",
      body: JSON.stringify({ input: "hello" }),
    });
    await response.text();
    expect(response.status).toBe(200);
    // The paused instance is never dialled: it is skipped before resolution,
    // not attempted and failed, so it records no usage event either.
    expect(captured).toHaveLength(1);
    expect(captured[0]?.headers.get("authorization")).toBe("Bearer openai-standby-key");

    const [row] = await latestUsage(appId);
    expect([row?.provider_slug, row?.status]).toEqual(["openai-standby", "ok"]);
    await env.DB.prepare(
      "DELETE FROM provider WHERE id IN ('endpoint-openai-paused', 'endpoint-openai-standby')",
    ).run();
    clearProviderCaches();
  });

  it("attributes a gate refusal to the first usable target when the primary is disabled", async () => {
    const appId = "endpoint-disabled-primary-blocked";
    await seedProvider({
      type: "openai",
      id: "endpoint-openai-paused-blocked",
      slug: "openai-paused-blocked",
      status: "disabled",
    });
    await seedProvider({
      type: "openai",
      id: "endpoint-openai-standby-blocked",
      slug: "openai-standby-blocked",
    });
    await seedApp(appId, {
      endpoints: {
        chat: {
          ...CHAT_ENDPOINTS.chat,
          provider: "openai-paused-blocked",
          fallback: [{ provider: "openai-standby-blocked", model: "gpt-5.6-luna" }],
        },
      },
    });
    await env.DB.prepare("INSERT INTO app_user(app_id, id, status) VALUES (?, ?, 'blocked')")
      .bind(appId, "user-1").run();
    const token = await gatewayToken(appId);
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    const response = await endpointRequest({
      appId,
      slug: "chat",
      token,
      contentType: "application/json",
      body: JSON.stringify({ input: "hello" }),
    });

    expect(response.status).toBe(403);
    expect(fetchSpy).not.toHaveBeenCalled();
    await settleUsage();
    const row = await env.DB.prepare("SELECT provider_slug, model, route, endpoint_slug, reason FROM app_rejection_event WHERE app_id = ? ORDER BY id DESC LIMIT 1")
      .bind(appId).first();
    expect(row).toMatchObject({
      provider_slug: "openai-standby-blocked",
      model: "gpt-5.6-luna",
      route: "openai-standby-blocked/v1/responses",
      endpoint_slug: "chat",
      reason: "blocked_user",
    });

    await env.DB.prepare(
      "DELETE FROM provider WHERE id IN ('endpoint-openai-paused-blocked', 'endpoint-openai-standby-blocked')",
    ).run();
    clearProviderCaches();
  });

  // With nothing left in the chain the pause is the only answer there is, and
  // it is the one the operator can act on.
  it("reports provider_disabled when a disabled primary has no usable fallback", async () => {
    const appId = "endpoint-disabled-only";
    await seedProvider({
      type: "openai",
      id: "endpoint-openai-only-paused",
      slug: "openai-only-paused",
      status: "disabled",
    });
    await seedApp(appId, {
      endpoints: {
        chat: { ...CHAT_ENDPOINTS.chat, provider: "openai-only-paused" },
      },
    });
    const token = await gatewayToken(appId);
    const captured = captureUpstream(usageResponse);

    const response = await endpointRequest({
      appId,
      slug: "chat",
      token,
      contentType: "application/json",
      body: JSON.stringify({ input: "hello" }),
    });
    expect(response.status).toBe(502);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: "provider_disabled" },
    });
    expect(captured).toHaveLength(0);

    await env.DB.prepare("DELETE FROM provider WHERE id = 'endpoint-openai-only-paused'").run();
    clearProviderCaches();
  });

  // Same rule from the other side of the chain: a disabled fallback is dropped
  // exactly like an unresolvable one, and the primary still serves.
  it("drops a disabled fallback and still serves the primary", async () => {
    const appId = "endpoint-disabled-fallback";
    await seedProvider({
      type: "openai",
      id: "endpoint-openai-paused-fallback",
      slug: "openai-paused-fallback",
      status: "disabled",
    });
    await seedApp(appId, {
      endpoints: {
        chat: {
          ...CHAT_ENDPOINTS.chat,
          fallback: [{ provider: "openai-paused-fallback", model: "gpt-5.6-luna" }],
        },
      },
    });
    const token = await gatewayToken(appId);
    const captured = captureUpstream(usageResponse);

    const response = await endpointRequest({
      appId,
      slug: "chat",
      token,
      contentType: "application/json",
      body: JSON.stringify({ input: "hello" }),
    });
    await response.text();
    expect(response.status).toBe(200);
    expect(captured).toHaveLength(1);
    expect(captured[0]?.headers.get("authorization")).toBe("Bearer test-openai-secret");

    const [row] = await latestUsage(appId);
    expect([row?.provider_slug, row?.status]).toEqual(["openai", "ok"]);
    await env.DB.prepare("DELETE FROM provider WHERE id = 'endpoint-openai-paused-fallback'").run();
    clearProviderCaches();
  });

  it("leaves the endpoint slug null for passthrough proxy traffic", async () => {
    const appId = "endpoint-passthrough";
    await seedApp(appId, { endpoints: CHAT_ENDPOINTS });
    const token = await gatewayToken(appId);
    captureUpstream(usageResponse);

    const response = await workerFetch(
      `https://example.test/v1/apps/${appId}/proxy/openai/v1/responses`,
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "x-app-version": "1.2.3",
        },
        body: JSON.stringify({ model: "gpt-5.6-sol", input: "hello" }),
      },
    );
    await response.text();
    expect(response.status).toBe(200);

    const [row] = await latestUsage(appId);
    expect(row?.endpoint_slug).toBeNull();
  });

  it("streams a provider-native SSE response unbuffered", async () => {
    const appId = "endpoint-stream";
    await seedApp(appId, { endpoints: CHAT_ENDPOINTS });
    const token = await gatewayToken(appId);
    const first = "event: response.output_text.delta\ndata: {\"delta\":\"hi\"}\n\n";
    const second = "event: response.completed\ndata: {\"response\":{\"usage\":{\"input_tokens\":10,\"output_tokens\":2}}}\n\n";
    let secondSent = false;
    captureUpstream(() => {
      const stream = new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(first));
          setTimeout(() => {
            secondSent = true;
            controller.enqueue(new TextEncoder().encode(second));
            controller.close();
          }, 40);
        },
      });
      return new Response(stream, { headers: { "content-type": "text/event-stream" } });
    });

    const response = await endpointRequest({
      appId,
      slug: "chat",
      token,
      contentType: "application/json",
      body: JSON.stringify({ input: "hello", stream: true }),
    });

    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe(first);
    expect(secondSent).toBe(false);
    expect(new TextDecoder().decode((await reader.read()).value)).toBe(second);
    expect((await reader.read()).done).toBe(true);
  });

  it("injects the configured model into an OpenAI multipart transcription", async () => {
    const appId = "endpoint-transcribe";
    await seedApp(appId, { endpoints: CHAT_ENDPOINTS });
    const token = await gatewayToken(appId);
    const captured = captureUpstream(() =>
      Response.json({ text: "hello", duration: 1.25 }),
    );

    const form = new FormData();
    form.set("language", "en");
    form.set("file", new File([new Uint8Array([1, 2, 3])], "sample.m4a", { type: "audio/mp4" }));
    const response = await endpointRequest({ appId, slug: "transcribe", token, body: form });
    await response.text();

    expect(response.status).toBe(200);
    expect(captured[0]?.url).toBe("https://api.openai.com/v1/audio/transcriptions");
    expect(captured[0]?.form?.get("model")).toBe("gpt-4o-mini-transcribe");
    expect(captured[0]?.form?.get("language")).toBe("en");
    expect((captured[0]?.form?.get("file") as File).size).toBe(3);
    expect(captured[0]?.headers.get("content-type")).toBeNull();

    const [row] = await latestUsage(appId);
    expect(row).toMatchObject({
      provider: "openai",
      model: "gpt-4o-mini-transcribe",
      route: "openai/v1/audio/transcriptions",
      endpoint_slug: "transcribe",
    });
  });

  it("refuses a transcription endpoint request answered as plain text, which nothing could price", async () => {
    const appId = "endpoint-transcribe-text";
    await seedApp(appId, { endpoints: CHAT_ENDPOINTS });
    const token = await gatewayToken(appId);
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    const form = new FormData();
    form.set("response_format", "text");
    form.set("file", new File([new Uint8Array([1, 2, 3])], "sample.m4a", { type: "audio/mp4" }));
    const response = await endpointRequest({ appId, slug: "transcribe", token, body: form });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: { code: "invalid_request" } });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("refuses a transcription endpoint request naming two formats", async () => {
    const appId = "endpoint-transcribe-two-formats";
    await seedApp(appId, { endpoints: CHAT_ENDPOINTS });
    const token = await gatewayToken(appId);
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    const form = new FormData();
    form.append("response_format", "json");
    form.append("response_format", "text");
    form.set("file", new File([new Uint8Array([1, 2, 3])], "sample.m4a", { type: "audio/mp4" }));
    const response = await endpointRequest({ appId, slug: "transcribe", token, body: form });

    expect(response.status).toBe(400);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("routes an xAI transcription endpoint to the grok speech-to-text path", async () => {
    const appId = "endpoint-xai-stt";
    await seedApp(appId, {
      endpoints: {
        voice: { api_style: "audio_transcription", provider: "xai", model: "grok-transcribe" },
      },
    });
    const token = await gatewayToken(appId);
    const captured = captureUpstream(() => Response.json({ text: "hello", duration: 1 }));

    const form = new FormData();
    form.set("file", new File([new Uint8Array([1, 2, 3])], "voice.wav", { type: "audio/wav" }));
    const response = await endpointRequest({ appId, slug: "voice", token, body: form });
    await response.text();

    expect(response.status).toBe(200);
    expect(captured[0]?.url).toBe("https://api.x.ai/v1/stt");
    expect(captured[0]?.form?.get("model")).toBe("grok-transcribe");
  });

  it("rejects a JSON body for a transcription endpoint", async () => {
    const appId = "endpoint-transcribe-json";
    await seedApp(appId, { endpoints: CHAT_ENDPOINTS });
    const token = await gatewayToken(appId);
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    const response = await endpointRequest({
      appId,
      slug: "transcribe",
      token,
      contentType: "application/json",
      body: JSON.stringify({ file: "not-multipart" }),
    });

    expect(response.status).toBe(400);
    await expect(response.json()).resolves.toMatchObject({ error: { code: "invalid_request" } });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("falls back to the next target on an upstream 500 and bills the model that served", async () => {
    const appId = "endpoint-fallback";
    await seedApp(appId, {
      endpoints: {
        chat: {
          ...CHAT_ENDPOINTS.chat,
          fallback: [{ provider: "xai", model: "grok-4.5" }],
        },
      },
    });
    const token = await gatewayToken(appId);
    const captured = captureUpstream((attempt) =>
      attempt === 0
        ? Response.json({ error: { message: "upstream exploded" } }, { status: 500 })
        : Response.json({ id: "from-fallback", usage: { input_tokens: 4, output_tokens: 1 } }),
    );

    const response = await endpointRequest({
      appId,
      slug: "chat",
      token,
      contentType: "application/json",
      body: JSON.stringify({ input: "hello" }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ id: "from-fallback" });
    expect(captured).toHaveLength(2);
    expect(captured[0]?.url).toBe("https://api.openai.com/v1/responses");
    expect(captured[1]?.url).toBe("https://api.x.ai/v1/responses");
    expect(JSON.parse(captured[1]!.body)).toMatchObject({ model: "grok-4.5", input: "hello" });

    const rows = await latestUsage(appId, 2);
    expect(rows[0]).toMatchObject({
      provider: "openai",
      model: "gpt-5.6-luna",
      status: "provider_error",
      endpoint_slug: "chat",
    });
    expect(rows[1]).toMatchObject({
      provider: "xai",
      model: "grok-4.5",
      status: "ok",
      endpoint_slug: "chat",
    });
  });

  it("records and falls back when discarding a failed response body cannot be cancelled", async () => {
    const appId = "endpoint-fallback-cancel-failure";
    await seedApp(appId, {
      endpoints: {
        chat: {
          ...CHAT_ENDPOINTS.chat,
          fallback: [{ provider: "xai", model: "grok-4.5" }],
        },
      },
    });
    const token = await gatewayToken(appId);
    const warnings = captureWarnings();
    let attempts = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      attempts += 1;
      if (attempts === 1) {
        return new Response(new ReadableStream({
          cancel() {
            throw new Error("provider stream refused cancellation");
          },
        }), { status: 503 });
      }
      return usageResponse();
    });

    const response = await endpointRequest({
      appId,
      slug: "chat",
      token,
      contentType: "application/json",
      body: JSON.stringify({ input: "hello" }),
    });

    expect(response.status).toBe(200);
    await response.text();
    expect(attempts).toBe(2);
    const rows = await latestUsage(appId, 2);
    // The failed body is read in the background for its error code, up to a
    // time limit this one never ends within, so its row can land second.
    expect(rows.map((row) => [row.provider_slug, row.status])).toEqual(expect.arrayContaining([
      ["openai", "provider_error"],
      ["xai", "ok"],
    ]));
    expect(warnings).toContainEqual(expect.objectContaining({
      message: "provider_response_discard_failed",
      providerSlug: "openai",
    }));
  });

  it("cancels an endpoint upstream stream and finalizes its usage through the shared executor", async () => {
    const appId = "endpoint-client-abort";
    await seedApp(appId, { endpoints: CHAT_ENDPOINTS });
    const token = await gatewayToken(appId);
    const delta = "event: response.output_text.delta\ndata: {\"delta\":\"hi\"}\n\n";
    const upstreamCancelled = vi.fn();
    vi.spyOn(globalThis, "fetch").mockImplementation(async () =>
      new Response(new ReadableStream<Uint8Array>({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(delta));
        },
        cancel: upstreamCancelled,
      }), { headers: { "content-type": "text/event-stream" } }));

    const response = await endpointRequest({
      appId,
      slug: "chat",
      token,
      contentType: "application/json",
      body: JSON.stringify({ input: "hello" }),
    });
    const reader = response.body!.getReader();
    expect(new TextDecoder().decode((await reader.read()).value)).toBe(delta);
    await reader.cancel();

    const [row] = await latestUsage(appId);
    expect(upstreamCancelled).toHaveBeenCalledTimes(1);
    expect(row).toMatchObject({
      provider_slug: "openai",
      model: "gpt-5.6-luna",
      endpoint_slug: "chat",
      status: "ok",
    });
    const accounting = await env.DB.prepare(
      "SELECT client_aborted, cost_source FROM app_usage_event WHERE app_id = ?",
    ).bind(appId).first<{ client_aborted: number | null; cost_source: string | null }>();
    expect(accounting).toEqual({ client_aborted: 1, cost_source: "unresolved" });
  });

  it("returns the last upstream failure when every target fails", async () => {
    const appId = "endpoint-fallback-exhausted";
    await seedApp(appId, {
      endpoints: {
        chat: { ...CHAT_ENDPOINTS.chat, fallback: [{ provider: "xai", model: "grok-4.5" }] },
      },
    });
    const token = await gatewayToken(appId);
    const captured = captureUpstream(() =>
      Response.json({ error: { message: "still broken" } }, { status: 503 }),
    );

    const response = await endpointRequest({
      appId,
      slug: "chat",
      token,
      contentType: "application/json",
      body: JSON.stringify({ input: "hello" }),
    });
    await response.text();

    expect(response.status).toBe(503);
    expect(captured).toHaveLength(2);
  });

  it("retries the next target when the provider fetch throws", async () => {
    const appId = "endpoint-fallback-network";
    await seedApp(appId, {
      endpoints: {
        chat: { ...CHAT_ENDPOINTS.chat, fallback: [{ provider: "xai", model: "grok-4.5" }] },
      },
    });
    const token = await gatewayToken(appId);
    let attempts = 0;
    vi.spyOn(globalThis, "fetch").mockImplementation(async () => {
      attempts += 1;
      if (attempts === 1) throw new Error("connection reset");
      return Response.json({ id: "second", usage: { input_tokens: 1, output_tokens: 1 } });
    });

    const response = await endpointRequest({
      appId,
      slug: "chat",
      token,
      contentType: "application/json",
      body: JSON.stringify({ input: "hello" }),
    });

    expect(response.status).toBe(200);
    await expect(response.json()).resolves.toMatchObject({ id: "second" });
    expect(attempts).toBe(2);
  });

  // A hang is the one failure that leaves the chain nothing to fall through
  // with: the primary waits out the whole shared budget, so the fallback is
  // never called and never recorded.
  it("ends the chain when the primary spends the whole budget on a hang", async () => {
    const appId = "endpoint-fallback-ttfb";
    await seedApp(appId, {
      endpoints: {
        chat: { ...CHAT_ENDPOINTS.chat, fallback: [{ provider: "xai", model: "grok-4.5" }] },
      },
    });
    const token = await gatewayToken(appId);
    const captured = captureUpstream((attempt, signal) =>
      attempt === 0
        ? hangingUpstream(signal)
        : Response.json({ id: "from-fallback", usage: { input_tokens: 4, output_tokens: 1 } }));

    const response = await endpointRequest({
      appId,
      slug: "chat",
      token,
      contentType: "application/json",
      body: JSON.stringify({ input: "hello" }),
      env: withTtfbTimeout(0.05),
    });

    expect(response.status).toBe(504);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: "provider_error" },
    });
    expect(captured).toHaveLength(1);

    await settleUsage();
    // Only the attempt that was actually made: the untried fallback is nobody's
    // failure.
    const rows = await latestUsage(appId, 1);
    expect(rows.map((row) => [row.provider, row.status])).toEqual([
      ["openai", "provider_error"],
    ]);
  });

  // The budget belongs to the request, not to each target: a chain that hangs
  // all the way down must not multiply the wait the deployment configured.
  // The proof is what the executor logged, not how long the test took: the one
  // attempt that ran was given the whole budget as its own timeout, and the
  // rest of the chain was skipped rather than granted a budget of its own.
  it("shares one time-to-first-byte budget across the chain", async () => {
    const appId = "endpoint-fallback-ttfb-budget";
    // Only openai and xai compose custom endpoints, so the third target is a
    // second openai instance rather than a third provider type.
    await seedProvider({ type: "openai", id: "provider_endpoint_openai_spare", slug: "openai-spare" });
    await seedApp(appId, {
      endpoints: {
        chat: {
          ...CHAT_ENDPOINTS.chat,
          fallback: [
            { provider: "xai", model: "grok-4.5" },
            { provider: "openai-spare", model: "gpt-5.6-luna" },
          ],
        },
      },
    });
    const token = await gatewayToken(appId);
    const warnings = captureWarnings();
    const captured = captureUpstream((_attempt, signal) => hangingUpstream(signal));

    const response = await endpointRequest({
      appId,
      slug: "chat",
      token,
      contentType: "application/json",
      body: JSON.stringify({ input: "hello" }),
      env: withTtfbTimeout(0.2),
    });

    expect(response.status).toBe(504);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: "provider_error" },
    });
    // One budget of 200 ms, not three: the single attempt that ran carried the
    // whole budget as its own timeout.
    const timeouts = warnings.filter((line) => line.message === "provider_ttfb_timeout");
    expect(timeouts).toHaveLength(1);
    expect(timeouts[0]).toMatchObject({
      providerSlug: "openai",
      timeoutMs: 200,
      budgetMs: 200,
    });
    // The primary spent the whole budget, so the two fallbacks were never
    // called at all.
    expect(captured).toHaveLength(1);

    // The two targets that never ran are named once, in chain order, rather
    // than counted against providers that were never contacted.
    const exhausted = warnings.filter(
      (line) => line.message === "provider_ttfb_budget_exhausted",
    );
    expect(exhausted).toHaveLength(1);
    expect(exhausted[0]).toMatchObject({
      endpointSlug: "chat",
      budgetMs: 200,
      skipped: ["xai", "openai-spare"],
    });

    await settleUsage();
    // One row, for the one attempt the budget paid for.
    const rows = await latestUsage(appId, 1);
    expect(rows.map((row) => [row.provider_slug, row.status])).toEqual([
      ["openai", "provider_error"],
    ]);
  });

  // The budget a fallback inherits is what the primary left of it, which is how
  // one budget can cover a chain at all.
  it("gives a fallback only the budget the primary left", async () => {
    const appId = "endpoint-fallback-ttfb-remaining";
    await seedApp(appId, {
      endpoints: {
        chat: { ...CHAT_ENDPOINTS.chat, fallback: [{ provider: "xai", model: "grok-4.5" }] },
      },
    });
    const token = await gatewayToken(appId);
    const warnings = captureWarnings();
    // The primary burns part of the budget before failing over, so the
    // fallback's own timeout is provably shorter than the budget. The burn is a
    // small fraction of the budget on purpose: what is being proved is only that
    // something was subtracted, so a budget fifteen times the burn keeps a
    // timer that fires late under a loaded suite from leaving the fallback no
    // budget at all and changing the path the request takes.
    const captured = captureUpstream((attempt, signal) =>
      attempt === 0
        ? new Promise((resolve) => {
          setTimeout(() => resolve(Response.json({ error: "busy" }, { status: 503 })), 100);
        })
        : hangingUpstream(signal));

    const response = await endpointRequest({
      appId,
      slug: "chat",
      token,
      contentType: "application/json",
      body: JSON.stringify({ input: "hello" }),
      env: withTtfbTimeout(1.5),
    });
    await response.text();

    expect(response.status).toBe(504);
    expect(captured).toHaveLength(2);

    const timeouts = warnings.filter((line) => line.message === "provider_ttfb_timeout");
    expect(timeouts).toHaveLength(1);
    expect(timeouts[0]).toMatchObject({ providerSlug: "xai", budgetMs: 1500 });
    expect(timeouts[0]!.timeoutMs).toBeGreaterThan(0);
    expect(timeouts[0]!.timeoutMs).toBeLessThan(1500);
  });

  it.each([
    ["an unknown slug", "missing"],
    ["a slug that is not a valid pattern", "Chat"],
    ["an inherited object property", "constructor"],
  ])("returns endpoint_not_found for %s", async (_label, slug) => {
    const appId = `endpoint-404-${slug.toLowerCase()}`;
    await seedApp(appId, { endpoints: CHAT_ENDPOINTS });
    const token = await gatewayToken(appId);
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    const response = await endpointRequest({
      appId,
      slug,
      token,
      contentType: "application/json",
      body: JSON.stringify({ input: "hello" }),
    });

    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: "endpoint_not_found" },
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("returns endpoint_not_found when the app configures no endpoints", async () => {
    await seedApp("endpoint-none");
    const token = await gatewayToken("endpoint-none");
    const response = await endpointRequest({
      appId: "endpoint-none",
      slug: "chat",
      token,
      contentType: "application/json",
      body: JSON.stringify({ input: "hello" }),
    });
    expect(response.status).toBe(404);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: "endpoint_not_found" },
    });
  });

  it("rejects a client output cap above the configured maximum", async () => {
    const appId = "endpoint-cap";
    await seedApp(appId, {
      endpoints: { chat: { ...CHAT_ENDPOINTS.chat, max_output_tokens: 128 } },
    });
    const token = await gatewayToken(appId);
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    const response = await endpointRequest({
      appId,
      slug: "chat",
      token,
      contentType: "application/json",
      body: JSON.stringify({ input: "hello", max_output_tokens: 129 }),
    });

    expect(response.status).toBe(403);
    await expect(response.json()).resolves.toMatchObject({
      error: { code: "max_output_tokens_exceeded" },
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("requires X-App-Version for issuer clients but not for server API keys", async () => {
    await seedApp("endpoint-version", { endpoints: CHAT_ENDPOINTS });
    const token = await gatewayToken("endpoint-version");
    const missingVersion = await workerFetch(
      "https://example.test/v1/apps/endpoint-version/endpoints/chat",
      {
        method: "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        body: JSON.stringify({ input: "hello" }),
      },
    );
    expect(missingVersion.status).toBe(400);

    // No end users: this is about the version header on a plain server key.
    const key = await seedServerApp("endpoint-server", {
      endpoints: CHAT_ENDPOINTS,
      endUser: "none",
    });
    captureUpstream(usageResponse);
    const serverResponse = await workerFetch(
      "https://example.test/v1/apps/endpoint-server/endpoints/chat",
      {
        method: "POST",
        headers: { authorization: `Bearer ${key}`, "content-type": "application/json" },
        body: JSON.stringify({ input: "hello" }),
      },
    );
    await serverResponse.text();
    expect(serverResponse.status).toBe(200);
  });

  it("rejects bodies larger than 20 MB before contacting the provider", async () => {
    await seedApp("endpoint-size", { endpoints: CHAT_ENDPOINTS });
    const token = await gatewayToken("endpoint-size");
    const fetchSpy = vi.spyOn(globalThis, "fetch");
    const response = await workerFetch(
      "https://example.test/v1/apps/endpoint-size/endpoints/chat",
      {
        method: "POST",
        headers: {
          authorization: `Bearer ${token}`,
          "content-type": "application/json",
          "content-length": String(20 * 1024 * 1024 + 1),
          "x-app-version": "1.2.3",
        },
        body: JSON.stringify({ input: "hello" }),
      },
    );
    expect(response.status).toBe(413);
    await expect(response.json()).resolves.toMatchObject({ error: { code: "payload_too_large" } });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("does not serve custom endpoints over GET", async () => {
    await seedApp("endpoint-method", { endpoints: CHAT_ENDPOINTS });
    const token = await gatewayToken("endpoint-method");
    const response = await workerFetch(
      "https://example.test/v1/apps/endpoint-method/endpoints/chat",
      { method: "GET", headers: { authorization: `Bearer ${token}`, "x-app-version": "1.2.3" } },
    );
    expect(response.status).toBe(404);
  });
});

/** What one endpoint request cost and how, once it has settled. */
async function billed(appId: string): Promise<{ model: string; cost_usd: number; cost_source: string }> {
  await settleUsage();
  const row = await env.DB.prepare(
    "SELECT model, cost_usd, cost_source FROM app_usage_event WHERE app_id = ? ORDER BY id DESC LIMIT 1",
  )
    .bind(appId)
    .first<{ model: string; cost_usd: number; cost_source: string }>();
  return row!;
}

/**
 * Every kind of model an endpoint serves, each through the request format its
 * provider type composes it in: the URL the gateway posts to, where the model
 * goes, and the reader that bills the answer.
 */
describe("custom endpoints of every kind", () => {
  it.each([
    {
      name: "an OpenAI image",
      endpoint: { api_style: "image_generation", provider: "openai", model: "gpt-image-2", params: { size: "1024x1024" }, max_output_tokens: 64 },
      body: { prompt: "a lighthouse" },
      url: "https://api.openai.com/v1/images/generations",
      sent: { model: "gpt-image-2", prompt: "a lighthouse", size: "1024x1024" },
      answer: { data: [{ b64_json: "iVBORw0KGgo=" }], usage: { input_tokens: 12, output_tokens: 1056 } },
    },
    {
      name: "a ModelArk Seedream image",
      endpoint: { api_style: "image_generation", provider: "bytedance", model: "seedream-4-0-250828" },
      body: { prompt: "a lighthouse" },
      url: "https://ark.ap-southeast.bytepluses.com/api/v3/images/generations",
      sent: { model: "seedream-4-0-250828", prompt: "a lighthouse" },
      answer: { data: [{ url: "https://example.test/a.jpeg" }], usage: { generated_images: 1, output_tokens: 16384 } },
    },
    {
      name: "OpenAI embeddings",
      endpoint: { api_style: "embeddings", provider: "openai", model: "text-embedding-3-small" },
      body: { input: "hello" },
      url: "https://api.openai.com/v1/embeddings",
      sent: { model: "text-embedding-3-small", input: "hello" },
      answer: { object: "list", data: [], usage: { prompt_tokens: 800, total_tokens: 800 } },
    },
    {
      name: "Gemini speech, with its model in the URL",
      endpoint: {
        kind: "speech",
        api_style: "gemini_native",
        provider: "gemini",
        model: "gemini-3.8-flash-tts",
        params: { generationConfig: { responseModalities: ["AUDIO"] } },
      },
      body: { model: "client-picked", contents: [{ parts: [{ text: "Say hello." }] }] },
      url: "https://generativelanguage.googleapis.com/v1beta/models/gemini-3.8-flash-tts:generateContent",
      sent: { contents: [{ parts: [{ text: "Say hello." }] }], generationConfig: { responseModalities: ["AUDIO"] } },
      answer: { candidates: [], usageMetadata: { promptTokenCount: 4, candidatesTokenCount: 200 } },
    },
    {
      name: "Gemini embeddings",
      endpoint: { api_style: "gemini_embedding", provider: "gemini", model: "gemini-embedding-2" },
      body: { content: { parts: [{ text: "hello" }] } },
      url: "https://generativelanguage.googleapis.com/v1beta/models/gemini-embedding-2:embedContent",
      sent: { content: { parts: [{ text: "hello" }] } },
      answer: { embedding: { values: [0.1] }, usageMetadata: { promptTokenCount: 100 } },
    },
    {
      name: "Anthropic Messages",
      endpoint: { api_style: "anthropic_messages", provider: "anthropic", model: "claude-haiku-4-5", max_output_tokens: 256 },
      body: { messages: [{ role: "user", content: "hello" }] },
      url: "https://api.anthropic.com/v1/messages",
      sent: { model: "claude-haiku-4-5", messages: [{ role: "user", content: "hello" }], max_tokens: 256 },
      answer: { usage: { input_tokens: 10, output_tokens: 2 } },
    },
    {
      name: "Groq Chat Completions",
      endpoint: { api_style: "chat_completions", provider: "groq", model: "openai/gpt-oss-20b" },
      body: { messages: [{ role: "user", content: "hello" }] },
      url: "https://api.groq.com/openai/v1/chat/completions",
      sent: { model: "openai/gpt-oss-20b", messages: [{ role: "user", content: "hello" }] },
      answer: { choices: [], usage: { prompt_tokens: 10, completion_tokens: 2 } },
    },
  ])("serves $name and bills it", async (testCase) => {
    const appId = `endpoint-kind-${testCase.endpoint.api_style.replaceAll("_", "-")}-${testCase.endpoint.provider}`;
    await seedApp(appId, { endpoints: { target: testCase.endpoint } });
    const token = await gatewayToken(appId);
    const captured = captureUpstream(() => Response.json(testCase.answer));

    const response = await endpointRequest({
      appId,
      slug: "target",
      token,
      contentType: "application/json",
      body: JSON.stringify(testCase.body),
    });
    await response.text();

    expect(response.status).toBe(200);
    expect(captured[0]?.url).toBe(testCase.url);
    expect(JSON.parse(captured[0]!.body)).toEqual(testCase.sent);
    const row = await billed(appId);
    expect(row).toMatchObject({ model: testCase.endpoint.model, cost_source: "computed" });
    expect(row.cost_usd).toBeGreaterThan(0);
  });

  it("asks a streamed Chat Completions endpoint for its usage and bills it", async () => {
    const appId = "endpoint-chat-stream-usage";
    await seedApp(appId, {
      endpoints: { chat: { api_style: "chat_completions", provider: "groq", model: "openai/gpt-oss-20b" } },
    });
    const token = await gatewayToken(appId);
    const captured = captureUpstream(() => new Response(
      [
        `data: ${JSON.stringify({ choices: [{ delta: { content: "hi" } }] })}`,
        `data: ${JSON.stringify({ choices: [], usage: { prompt_tokens: 10, completion_tokens: 2 } })}`,
        "data: [DONE]",
        "",
      ].join("\n\n"),
      { headers: { "content-type": "text/event-stream" } },
    ));

    const response = await endpointRequest({
      appId,
      slug: "chat",
      token,
      contentType: "application/json",
      body: JSON.stringify({
        messages: [{ role: "user", content: "hello" }],
        stream: true,
        stream_options: { include_usage: false },
      }),
    });
    await response.text();

    expect(response.status).toBe(200);
    expect(JSON.parse(captured[0]!.body).stream_options).toEqual({ include_usage: true });
    const row = await billed(appId);
    expect(row.cost_source).toBe("computed");
    expect(row.cost_usd).toBeGreaterThan(0);
  });

  it("streams a Gemini endpoint through the streaming method when the client asks with alt=sse", async () => {
    const appId = "endpoint-gemini-stream";
    await seedApp(appId, {
      endpoints: { chat: { api_style: "gemini_native", provider: "gemini", model: "gemini-2.5-flash" } },
    });
    const token = await gatewayToken(appId);
    const captured = captureUpstream(() => new Response(
      `data: ${JSON.stringify({ usageMetadata: { promptTokenCount: 3, candidatesTokenCount: 1 } })}\n\n`,
      { headers: { "content-type": "text/event-stream" } },
    ));

    const response = await workerFetch(`https://example.test/v1/apps/${appId}/endpoints/chat?alt=sse&other=1`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "x-app-version": "1.2.3", "content-type": "application/json" },
      body: JSON.stringify({ contents: [{ parts: [{ text: "hi" }] }] }),
    });
    await response.text();

    expect(response.status).toBe(200);
    // Only the streaming method's own query goes upstream.
    expect(captured[0]?.url).toBe(
      "https://generativelanguage.googleapis.com/v1beta/models/gemini-2.5-flash:streamGenerateContent?alt=sse",
    );
  });

  it("sends Anthropic's API version where the client names none, and the client's own where it does", async () => {
    const appId = "endpoint-anthropic-version";
    await seedApp(appId, {
      endpoints: { chat: { api_style: "anthropic_messages", provider: "anthropic", model: "claude-haiku-4-5" } },
    });
    const token = await gatewayToken(appId);
    const captured = captureUpstream(() => Response.json({ usage: { input_tokens: 1, output_tokens: 1 } }));
    const send = (headers: Record<string, string>) => workerFetch(`https://example.test/v1/apps/${appId}/endpoints/chat`, {
      method: "POST",
      headers: { authorization: `Bearer ${token}`, "x-app-version": "1.2.3", "content-type": "application/json", ...headers },
      body: JSON.stringify({ max_tokens: 8, messages: [{ role: "user", content: "hi" }] }),
    }).then((response) => response.text());

    await send({});
    await send({ "anthropic-version": "2024-10-22" });

    expect(captured.map((request) => request.headers.get("anthropic-version"))).toEqual(["2023-06-01", "2024-10-22"]);
  });

  it("asks Groq for the transcription format that carries the duration it bills by", async () => {
    const appId = "endpoint-groq-whisper";
    await seedApp(appId, {
      endpoints: { listen: { api_style: "audio_transcription", provider: "groq", model: "whisper-large-v3-turbo" } },
    });
    const token = await gatewayToken(appId);
    const captured = captureUpstream(() => Response.json({ text: "hello", duration: 12 }));

    const form = new FormData();
    form.set("file", new File([new Uint8Array([1, 2, 3])], "voice.wav", { type: "audio/wav" }));
    const response = await endpointRequest({ appId, slug: "listen", token, body: form });
    await response.text();

    expect(response.status).toBe(200);
    expect(captured[0]?.url).toBe("https://api.groq.com/openai/v1/audio/transcriptions");
    expect(captured[0]?.form?.get("response_format")).toBe("verbose_json");
    expect(await billed(appId)).toMatchObject({ model: "whisper-large-v3-turbo", cost_source: "computed" });
  });

  it("posts to the gateway's own path for a style on a route that publishes one", async () => {
    const appId = "endpoint-vercel-chat";
    await seedProvider({
      type: "deepseek",
      id: "endpoint-deepseek-vercel",
      slug: "deepseek-vercel",
      secret: "vck_deepseek_token",
      gateway: "vercel",
    });
    await seedApp(appId, {
      endpoints: { chat: { api_style: "chat_completions", provider: "deepseek-vercel", model: "deepseek-v4-flash" } },
    });
    const token = await gatewayToken(appId);
    const captured = captureUpstream(() => Response.json({ choices: [], usage: { prompt_tokens: 3, completion_tokens: 1 } }));

    const response = await endpointRequest({
      appId,
      slug: "chat",
      token,
      contentType: "application/json",
      body: JSON.stringify({ messages: [{ role: "user", content: "hi" }] }),
    });
    await response.text();

    expect(response.status).toBe(200);
    // DeepSeek's own path is `chat/completions`; Vercel's is the shared one.
    expect(captured[0]?.url).toBe("https://ai-gateway.vercel.sh/v1/chat/completions");
    expect(JSON.parse(captured[0]!.body).model).toBe("deepseek/deepseek-v4-flash");
    await env.DB.prepare("DELETE FROM provider WHERE id = 'endpoint-deepseek-vercel'").run();
  });

  it("drops a fallback of another kind and refuses a primary of one", async () => {
    const appId = "endpoint-kind-drift";
    // Written past the save-time check, as a configuration that predates a
    // catalog change would be.
    await seedApp(appId, {
      endpoints: {
        draw: {
          api_style: "image_generation",
          provider: "openai",
          model: "gpt-image-2",
          fallback: [{ provider: "openai", model: "gpt-5.6-luna" }],
        },
        wrong: { api_style: "image_generation", provider: "openai", model: "gpt-5.6-luna" },
      },
    });
    const token = await gatewayToken(appId);
    const captured = captureUpstream(() => Response.json({ error: "busy" }, { status: 503 }));
    const call = (slug: string) => endpointRequest({
      appId,
      slug,
      token,
      contentType: "application/json",
      body: JSON.stringify({ prompt: "a lighthouse" }),
    });

    const drawn = await call("draw");
    await drawn.text();
    // The text fallback was never tried.
    expect(captured).toHaveLength(1);

    const refused = await call("wrong");
    expect(refused.status).toBe(502);
    await expect(refused.json()).resolves.toMatchObject({
      error: { code: "provider_unavailable", message: "Model gpt-5.6-luna is a text model, which a image endpoint cannot serve" },
    });
    expect(captured).toHaveLength(1);
  });
});
