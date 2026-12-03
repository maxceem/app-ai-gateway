/**
 * Passthrough endpoints (plan section 4.5, step 5): endpoints an app lists
 * in its own settings for one provider (`routing.providers.<slug>.passthrough`),
 * forwarded as they are and charged `not_priced`. A built-in connection lists
 * none of its own; a custom provider's plain endpoints and their flat price
 * per request are tested in `custom-providers.test.ts`. The provider is
 * mocked at `fetch`.
 */
import { env } from "cloudflare:workers";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import worker from "../src/index.ts";
import { callGap, resolvePassthrough } from "../src/pricing/billability.ts";
import { BUILT_IN_PROVIDERS } from "../src/providers/index.ts";
import { compilePassthrough, ProviderMatcher, upstreamRoute, upstreamTargets } from "../src/providers/matcher.ts";
import { matchTemplate, parseTemplate } from "../src/providers/path.ts";
import { upstreamRequest } from "./opened-request.ts";
import { openai } from "../src/providers/openai.ts";
import { readPassthrough, storedPassthrough } from "../src/providers/passthrough.ts";
import { isExtraClientHeader, mayCarryCredential } from "../src/proxy/headers.ts";
import { callCharge, type CallAttempt } from "../src/proxy/call-charge.ts";
import { STANDARD_MODE } from "../src/usage/service-modes.ts";
import { sealForTest, asConsoleCreate } from "./split-keys.ts";
import { keyOrigin } from "../src/providers/connections.ts";
import { ACCOUNT_ID, clearCaches, LOAD_MANAGEMENT_TIMEOUT_MS, loadManagement, seedAccount, seedAppKey, seedManagementKey, seedRoutedApp, ledger } from "./helpers.ts";

const ORIGIN = "https://gateway.test";
const SECRET = "sk-test-provider-key-4321";

let fetchSpy: MockInstance<typeof fetch>;

beforeAll(loadManagement, LOAD_MANAGEMENT_TIMEOUT_MS);

beforeEach(() => {
  clearCaches();
  vi.spyOn(console, "log").mockImplementation(() => undefined);
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  fetchSpy = vi.spyOn(globalThis, "fetch");
});

afterEach(() => vi.restoreAllMocks());

describe("matching a listed path", () => {
  const matcher = new ProviderMatcher(openai);
  const listed = compilePassthrough([
    { method: "GET", path: "v1/organization/{thing}" },
    { method: "GET", path: "v1/{area}/users" },
    { method: "GET", path: "v1/files/{file_id}" },
  ]);

  it.each(["v1/files/../organization/users", "v1/files/%2E%2E/organization", "v1/files/a%2Forganization", "v1/files/a%5Cb", "v1/files/%00", "v1/files/%E0%A4%A"])(
    "refuses a path that could mean another one upstream: %s",
    (path) => {
      expect(matcher.match("GET", path, { passthrough: listed })).toMatchObject({ kind: "refused", reason: "bad_path" });
    },
  );

  it("sends the path as it was checked, never as it was written", () => {
    expect(matcher.match("GET", "v1///files/file%2Dabc/", { passthrough: listed })).toMatchObject({
      kind: "passthrough",
      upstream: { host: "main", path: "/v1/files/file-abc" },
    });
  });

  it("compares a listed path's literals exactly: case is not folded for it", () => {
    expect(matcher.match("GET", "V1/FILES/file-abc", { passthrough: listed })).toEqual({ kind: "refused", reason: "not_declared" });
  });

  const overlap = (method: "GET" | "POST", path: string, on: ProviderMatcher = matcher) => on.overlappingOperation(compilePassthrough([{ method, path }])[0]!);

  it.each([
    ["POST", "v1/chat/completions", "openai.chat"],
    ["POST", "v1/chat/{what}", "openai.chat"],
    ["POST", "v1/chat/comp{rest}", "openai.chat"],
    ["POST", "v1/{endpoint}", "openai.responses"],
    ["POST", "{version}/embeddings", "openai.embeddings"],
    ["GET", "v1/{endpoint}", "openai.realtime"],
  ] as const)("finds %s %s overlapping %s", (method, path, operation) => {
    expect(overlap(method, path)).toBe(operation);
  });

  it("finds a broad listing with several parts overlapping some operation", () => {
    expect(overlap("POST", "v1/{a}/{b}")).not.toBeNull();
    expect(overlap("POST", "{a}/{b}/{c}")).not.toBeNull();
  });

  it.each([
    ["GET", "v1/chat/completions"],
    ["GET", "v1/files/{file_id}"],
    ["POST", "v1/moderations"],
    ["POST", "v1/audio/translations"],
    ["POST", "v1/files/{file_id}/content"],
    ["POST", "v1/chat/x{rest}"],
  ] as const)("finds no overlap for the narrow listing %s %s", (method, path) => {
    expect(overlap(method, path)).toBeNull();
  });

  it("overlaps a `{name...}` part only through a value its list allows", () => {
    const fal = new ProviderMatcher(BUILT_IN_PROVIDERS.fal!);
    // The priced-models list takes any model.
    expect(overlap("POST", "run/{owner}/{model}", fal)).toBe("fal.run");
    expect(overlap("POST", "{x}/{owner}/{model}", fal)).not.toBeNull();
  });

  it("takes only plain path characters in a listing", () => {
    for (const path of ["v1/files/%2e%2e", "v1/files /x", "v1/files?x=1", "v1/files#x", "v1\\files", "v1/fi*les"]) {
      expect(() => compilePassthrough([{ method: "GET", path }]), path).toThrow();
    }
    expect(() => compilePassthrough([{ method: "GET", path: "v1/files/{file_id}:content" }])).not.toThrow();
  });

});

describe("judging a listing where the provider reads it", () => {
  const CLOUDFLARE = { baseUrl: null, cloudflareGateway: { accountId: "a", gatewayId: "g" } };
  const BASE_V1 = { baseUrl: "https://example.com/v1/", cloudflareGateway: null };
  const compiled = (method: "GET" | "POST", path: string) => compilePassthrough([{ method, path }])[0]!;

  it.each([
    ["Cloudflare", CLOUDFLARE],
    ["a base URL ending in /v1/", BASE_V1],
    ["a base URL with OpenAI's Azure path", { baseUrl: "https://example.com/openai/v1/", cloudflareGateway: null }],
  ] as const)("refuses on OpenAI through %s what the provider reads as a declared operation", (_, connection) => {
    const route = upstreamRoute(openai, connection);
    const matcher = new ProviderMatcher(openai);
    expect(matcher.overlappingOperation(compiled("POST", "responses"), route)).not.toBeNull();
    // Straight to OpenAI, `responses` is not a path it serves under `v1/`.
    expect(matcher.overlappingOperation(compiled("POST", "responses"))).toBeNull();
  });

  it("refuses on fal a listing its priced-models path would also take upstream", () => {
    const fal = new ProviderMatcher(BUILT_IN_PROVIDERS.fal!);
    expect(fal.overlappingOperation(compiled("POST", "fal-ai/{a}/{b}"))).toBe("fal.run");
  });

  it("judges a listing on the host a base URL sends it to, when that is one of the provider's own", () => {
    const fal = new ProviderMatcher(BUILT_IN_PROVIDERS.fal!);
    // Passthrough goes to queue.fal.run, while fal.run's own calls keep their host: only the queue's job overlaps.
    const route = upstreamRoute(BUILT_IN_PROVIDERS.fal!, { baseUrl: "https://queue.fal.run/", cloudflareGateway: null });
    expect(fal.overlappingOperations(compiled("POST", "fal-ai/{a}/{b}"), route)).toEqual(["fal.queue"]);
  });

  it("routes Cloudflare's prefix: added to a path that does not start with it", () => {
    const route = upstreamRoute(openai, CLOUDFLARE);
    const lit = (value: string) => ({ kind: "literal", value }) as const;
    expect(upstreamTargets(route, "main", [lit("v1"), lit("files")])).toEqual({ host: "main", paths: [[lit("v1"), lit("files")]] });
    expect(upstreamTargets(route, "main", [lit("files")])).toEqual({ host: "main", paths: [[lit("v1"), lit("files")]] });
    expect(upstreamTargets(route, "queue", [lit("x")])).toBeNull();
    expect(upstreamTargets(upstreamRoute(openai, BASE_V1), "main", [lit("files")])?.paths).toEqual([[lit("v1"), lit("files")], [lit("files")]]);
  });

  /** Routes each provider can have: direct, Cloudflare where it is served, and base URLs mounted three ways. */
  const routesOf = (description: (typeof BUILT_IN_PROVIDERS)[string]) => [
    { baseUrl: null, cloudflareGateway: null },
    ...(description.cloudflareGateway !== undefined ? [CLOUDFLARE] : []),
    BASE_V1,
    { baseUrl: "https://example.com/api/", cloudflareGateway: null },
    { baseUrl: "https://example.com/openai/v1/", cloudflareGateway: null },
  ];

  /** The paths the provider may read a sent URL as, worked out from the URL `upstreamRequest` builds, not from `upstreamTargets`. */
  function readAs(description: (typeof BUILT_IN_PROVIDERS)[string], connection: { baseUrl: string | null; cloudflareGateway: object | null }, path: string): string[][] {
    const record = {
      id: "c",
      accountId: "a",
      type: description.type,
      slug: "s",
      status: "active",
      baseUrl: connection.baseUrl,
      secretBlob: null,
      rates: null,
      servingProviders: null,
      cloudflareGateway: connection.cloudflareGateway === null ? null : { accountId: "a", gatewayId: "g", tokenBlob: "", tokenHint: null },
    } as const;
    const { url } = upstreamRequest(record, description, {
      hostKey: "main",
      path: path.replace(/^\//u, ""),
      query: "",
      credentials: { providerKey: "k", cloudflareToken: "t" },
      appId: "app",
      userId: null,
    });
    const segments = new URL(url).pathname.split("/").filter((piece) => piece !== "").map((piece) => decodeURIComponent(piece));
    if (connection.cloudflareGateway !== null) {
      // `/v1/<account>/<gateway>/<slug>/<rest>`: Cloudflare's endpoint for the provider adds its prefix back.
      const prefix = (description.cloudflareGateway?.stripPathPrefix ?? "").split("/").filter((piece: string) => piece !== "");
      return [[...prefix, ...segments.slice(4)]];
    }
    if (connection.baseUrl !== null) {
      const base = new URL(connection.baseUrl).pathname.split("/").filter((piece) => piece !== "").length;
      return Array.from({ length: base + 1 }, (_, drop) => segments.slice(drop));
    }
    const hostPrefix = description.hosts.main.split("/").slice(1).filter((piece) => piece !== "").length;
    return [segments.slice(hostPrefix)];
  }

  it("never lets a listing that saves reach a declared operation, on any route (fuzz)", () => {
    let seed = 0x5eed;
    const random = (n: number) => {
      seed = (seed * 1103515245 + 12345) & 0x7fffffff;
      return seed % n;
    };
    let saved = 0;
    // Collected and checked once: an `expect` per check would cost more than the checks.
    const failures: string[] = [];
    for (const description of Object.values(BUILT_IN_PROVIDERS)) {
      const matcher = new ProviderMatcher(description);
      const words = new Set(["v1", "x", "files", "chat"]);
      for (const source of description.operations.flatMap((op) => [op.match.path, op.upstream?.path ?? ""])) {
        for (const piece of source.split("/")) if (piece !== "" && piece !== "*" && !piece.includes("{")) words.add(piece);
      }
      const vocabulary = [...words];
      const shapes = [...vocabulary, "{a}", "{b}", "comp{c}", "{d}:generateContent"];
      const operations = description.operations
        .filter((op) => (op.upstream?.host ?? "main") === "main")
        .map((op) => ({
          op,
          template: parseTemplate(op.upstream?.path ?? op.match.path, { multi: true }),
          lists: Object.fromEntries(Object.entries(op.multiSegment ?? {}).map(([name, list]) => [name, list === "priced_models" ? ("any" as const) : new Set(list)])),
        }));
      for (const connection of routesOf(description)) {
        const route = upstreamRoute(description, connection);
        const prefix = connection.cloudflareGateway !== null ? (description.cloudflareGateway?.stripPathPrefix ?? "").split("/").filter((piece: string) => piece !== "") : [];
        // Each operation's paths as the provider reads them on this route, worked out once.
        const readings = operations.map(({ op, template, lists }) => ({
          op,
          lists,
          templates:
            prefix.length > 0 && !template.segments.slice(0, prefix.length).every((segment, index) => segment.kind === "literal" && segment.value === prefix[index])
              ? [template, { source: "", segments: [...prefix.map((value) => ({ kind: "literal", value }) as const), ...template.segments] }]
              : [template],
        }));
        // A listing drawn twice on one route is judged once, and a path the provider may read is worked out once.
        const drawn = new Set<string>();
        const readCache = new Map<string, string[][]>();
        const readOnce = (path: string) => {
          let read = readCache.get(path);
          if (read === undefined) readCache.set(path, (read = readAs(description, connection, path)));
          return read;
        };
        for (let round = 0; round < 60; round += 1) {
          const method = (["GET", "POST", "DELETE", "PATCH"] as const)[random(4)]!;
          const path = Array.from({ length: 1 + random(4) }, () => shapes[random(shapes.length)]!).join("/");
          if (drawn.has(`${method} ${path}`)) continue;
          drawn.add(`${method} ${path}`);
          let listing;
          try {
            listing = compilePassthrough([{ method, path }])[0]!;
          } catch {
            continue;
          }
          if (matcher.overlappingOperation(listing, route) !== null) continue;
          saved += 1;
          // A path filled the same way twice is checked once.
          const filled = new Set<string>();
          for (let fill = 0; fill < 6; fill += 1) {
            const concrete = listing.template.segments
              .map((segment) => (segment.kind === "literal" ? segment.value : segment.kind === "part" ? segment.prefix + vocabulary[random(vocabulary.length)]! + segment.suffix : "x"))
              .join("/");
            if (filled.has(concrete)) continue;
            filled.add(concrete);
            const match = matcher.match(method, concrete, { passthrough: [listing] });
            if (match.kind !== "passthrough") continue;
            for (const read of readOnce(match.upstream.path)) {
              const where = () => `${description.type} ${JSON.stringify(connection)} ${method} ${path} as ${concrete}: ${read.join("/")}`;
              for (const { op, lists, templates } of readings) {
                if (op.match.method !== method) continue;
                if (templates.some((reading) => matchTemplate(reading, read, { closedLists: lists }) !== null)) failures.push(`${where()} reaches ${op.name}`);
              }
            }
          }
        }
      }
    }
    expect(failures).toEqual([]);
    // The fuzz judged a real number of saved listings, not only overlapping ones.
    expect(saved).toBeGreaterThan(300);
  });
});

describe("passthrough headers", () => {
  it("forward a declared name or prefix, never one that may carry a credential", () => {
    const extra = ["x-goog-upload-", "x-exact"];
    expect(isExtraClientHeader("X-Goog-Upload-Protocol", extra)).toBe(true);
    expect(isExtraClientHeader("x-exact", extra)).toBe(true);
    expect(isExtraClientHeader("x-exactly", extra)).toBe(false);
    for (const name of ["x-goog-upload-api-key", "x-goog-upload-token", "x-goog-upload-authorization", "x-goog-upload-cookie", "x-stainless-session-token", "X-Stainless-Secret"]) {
      expect(mayCarryCredential(name), name).toBe(true);
    }
    for (const name of ["idempotency-key", "x-stainless-lang", "x-goog-upload-protocol", "x-goog-upload-header-content-length", "anthropic-dangerous-direct-browser-access"]) {
      expect(mayCarryCredential(name), name).toBe(false);
    }
  });

  it("drop a credential-like name even from the allowlist, on every call", async () => {
    const { appId, slug, key } = await setup([{ method: "GET", path: "v1/files/{file_id}" }]);
    fetchSpy.mockResolvedValueOnce(Response.json({}));
    await send("GET", `/v2/apps/${appId}/proxy/${slug}/v1/files/f`, key, {
      headers: { "x-stainless-session-token": "leak", "x-stainless-lang": "js", "idempotency-key": "retry-1" },
    });
    const headers = new Headers(fetchSpy.mock.calls[0]![1]!.headers);
    expect(headers.get("x-stainless-session-token")).toBeNull();
    expect(headers.get("x-stainless-lang")).toBe("js");
    expect(headers.get("idempotency-key")).toBe("retry-1");
  });

  it("are declared by no provider with a name that may carry a credential", () => {
    for (const description of Object.values(BUILT_IN_PROVIDERS)) {
      for (const name of description.passthroughHeaders ?? []) {
        expect(name, description.type).toBe(name.toLowerCase());
        expect(mayCarryCredential(name.endsWith("-") ? `${name}x` : name), `${description.type} ${name}`).toBe(false);
        expect(name.startsWith(description.auth.header), description.type).toBe(false);
      }
    }
  });
});

describe("billing a listed path", () => {
  it("bills a flat price per request as the customer's rate, and no price as `not_priced`", () => {
    const priced = resolvePassthrough({ method: "POST", path: "v1/moderations", priceNano: 2_000_000 });
    expect(priced).toMatchObject({ kind: "admitted", operation: { name: "passthrough" }, model: "", bill: { problem: null, price: { source: "customer_rate" } } });
    expect(callGap(priced)).toBeNull();
    const free = resolvePassthrough({ method: "POST", path: "v1/moderations", priceNano: 0 });
    expect(callGap(free)).toBeNull();
    const unpriced = resolvePassthrough({ method: "GET", path: "v1/files" });
    expect(unpriced.bill).toEqual({ price: null, reportsCost: false, problem: null, notPriced: true });
    expect(callGap(unpriced)).toBeNull();
  });

  const attempt = (listed: { priceNano?: number }): CallAttempt => {
    const call = resolvePassthrough({ method: "POST", path: "v1/things", ...listed });
    return {
      requestId: "req1",
      seq: 1,
      accountId: ACCOUNT_ID,
      appId: "app1",
      identity: { userId: null, installId: null, appleAccountId: null, authMethod: "api_key" } as never,
      providerType: "openai",
      connectionId: "c1",
      providerSlug: "openai",
      operation: "passthrough",
      model: "",
      price: call.bill.price,
      reportsCost: false,
      ...(call.bill.notPriced ? { notPriced: true as const } : {}),
      requestedMode: STANDARD_MODE,
      startedAt: 1_700_000_000_000,
      appVersion: null,
      clientTraceId: null,
      requestUsage: { inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0, noTokens: true, units: { requests: 1 } },
    };
  };
  const ok = { status: "ok", httpStatus: 200, errorCode: null, usage: { inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0, noTokens: true, units: { requests: 1 } }, cut: false, latencyMs: 5 } as const;
  const failed = { status: "provider_error", httpStatus: 500, errorCode: null, usage: null, cut: false, latencyMs: 5 } as const;

  it("charges the flat price for an answer the provider accepted, and nothing for a failed one", () => {
    expect(callCharge(attempt({ priceNano: 2_000_000 }), ok, 1).charge).toMatchObject({
      operation: "passthrough",
      model: null,
      costNano: 2_000_000,
      priceSource: "customer_rate",
      unit: "requests",
      units: 1,
    });
    expect(callCharge(attempt({ priceNano: 2_000_000 }), failed, 1).charge).toMatchObject({ costNano: null, priceSource: "customer_rate" });
  });

  it("charges an unpriced path as `not_priced`, with nothing left to price later and nothing logged as unpriced", () => {
    const errors = vi.spyOn(console, "error").mockImplementation(() => undefined);
    for (const outcome of [ok, failed]) {
      const { charge, openWork } = callCharge(attempt({}), outcome, 1);
      expect(charge).toMatchObject({ operation: "passthrough", model: null, costNano: null, priceSource: "not_priced", measured: "complete" });
      expect(openWork).toEqual([]);
    }
    expect(errors).not.toHaveBeenCalled();
  });

  it("reads a stored list back, leaving out an entry that does not read", () => {
    const stored = storedPassthrough([{ method: "GET", path: "v1/files/{id}" }, { method: "POST", path: "v1/x", priceNano: 5 }]);
    expect(JSON.parse(stored!)).toEqual({ paths: [{ method: "GET", path: "v1/files/{id}" }, { method: "POST", path: "v1/x", price_nano: 5 }] });
    expect(readPassthrough(stored)).toEqual([{ method: "GET", path: "v1/files/{id}" }, { method: "POST", path: "v1/x", priceNano: 5 }]);
    vi.spyOn(console, "error").mockImplementation(() => undefined);
    expect(readPassthrough('{"paths":[{"method":"HEAD","path":"x"},{"method":"GET","path":"y"}]}')).toEqual([{ method: "GET", path: "y" }]);
    expect(readPassthrough(storedPassthrough([]))).toEqual([]);
  });
});

/**
 * A connection, and an app routed to it that lists `paths` as its own
 * passthrough endpoints, written in as a save would. With `paths` listed and
 * no `operations`, the app reaches only those endpoints.
 */
async function setup(
  paths: readonly { method: string; path: string }[],
  operations?: readonly string[],
  connection: { type?: string; baseUrl?: string; limits?: Record<string, unknown> } = {},
) {
  await seedAccount();
  const type = connection.type ?? "openai";
  const baseUrl = connection.baseUrl ?? null;
  const id = crypto.randomUUID().replaceAll("-", "");
  const slug = `${type}-${id.slice(0, 6)}`;
  const blob = await sealForTest("providerKey", [ACCOUNT_ID, id, type, keyOrigin({ type, baseUrl: baseUrl ?? null, cloudflareGateway: null }), "", ""], SECRET);
  const now = Date.now();
  await env.DB.prepare(
    `INSERT INTO provider_connection
      (id, account_id, type, slug, name, status, secret_blob, secret_hint, base_url, passthrough_json, revision, created_by, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, 'active', ?, '4321', ?, NULL, 1, 'usr_test', ?, ?)`,
  )
    .bind(id, ACCOUNT_ID, type, slug, type, blob, baseUrl, now, now)
    .run();
  const route = {
    operations: operations ?? (paths.length > 0 ? [] : undefined),
    ...(paths.length > 0 ? { passthrough: paths } : {}),
  };
  const authentication = { type: "api_key", end_user: { source: "header", header: "x-end-user-id" } };
  const appId = await seedRoutedApp(authentication, { providers: { [slug]: route } });
  if (connection.limits !== undefined) {
    const config = { authentication, routing: { providers: { [slug]: route } }, limits: connection.limits };
    await env.DB.prepare("UPDATE app SET config_json = ? WHERE id = ?").bind(JSON.stringify(config), appId).run();
  }
  const { key } = await seedAppKey(appId);
  return { appId, slug, key };
}

async function send(method: string, path: string, key: string, init: { body?: BodyInit; headers?: Record<string, string> } = {}) {
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request(`${ORIGIN}${path}`, {
      method,
      headers: { authorization: `Bearer ${key}`, "x-end-user-id": "user-1", ...init.headers },
      ...(init.body === undefined ? {} : { body: init.body }),
    }),
    env,
    ctx,
  );
  const text = await response.text();
  await waitOnExecutionContext(ctx);
  return { response, text };
}

async function chargesOf(appId: string): Promise<Record<string, unknown>[]> {
  const { results } = await ledger().prepare("SELECT * FROM charge WHERE app_id = ? ORDER BY written_at, id").bind(appId).all();
  return results;
}

describe("serving a listed path", () => {
  it("sends a listed path to the base URL the customer set, even when it is one of the provider's own hosts", async () => {
    const { appId, slug, key } = await setup([{ method: "GET", path: "fal-ai/flux/requests/{id}/status" }], undefined, {
      type: "fal",
      baseUrl: "https://queue.fal.run/",
    });
    fetchSpy.mockResolvedValueOnce(Response.json({ status: "COMPLETED" }));
    const { response } = await send("GET", `/v2/apps/${appId}/proxy/${slug}/fal-ai/flux/requests/req-1/status`, key);
    expect(response.status).toBe(200);
    expect(String(fetchSpy.mock.calls[0]![0])).toBe("https://queue.fal.run/fal-ai/flux/requests/req-1/status");
  });

  it("forwards a listed GET as it is, with the provider's key in its header only, and charges it `not_priced`", async () => {
    const { appId, slug, key } = await setup([{ method: "GET", path: "v1/files/{file_id}" }]);
    fetchSpy.mockResolvedValueOnce(Response.json({ id: "file-abc", object: "file" }, { headers: { "x-request-id": "r1" } }));
    const { response, text } = await send("GET", `/v2/apps/${appId}/proxy/${slug}/v1/files/file-abc?key=leak&limit=2`, key, { headers: { "openai-beta": "assistants=v2", "x-custom": "dropped" } });
    expect(response.status).toBe(200);
    expect(JSON.parse(text)).toEqual({ id: "file-abc", object: "file" });
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    const [url, init] = fetchSpy.mock.calls[0]!;
    expect(String(url)).toBe("https://api.openai.com/v1/files/file-abc?limit=2");
    const headers = new Headers(init!.headers);
    expect(headers.get("authorization")).toBe(`Bearer ${SECRET}`);
    expect(headers.get("x-end-user-id")).toBeNull();
    // The same client header allowlist as every call.
    expect(headers.get("openai-beta")).toBe("assistants=v2");
    expect(headers.get("x-custom")).toBeNull();
    expect(init!.body).toBeNull();
    expect(init!.redirect).toBe("manual");
    expect(await chargesOf(appId)).toEqual([
      expect.objectContaining({ operation: "passthrough", model: null, status: "ok", cost_nano: null, price_source: "not_priced", http_status: 200 }),
    ]);
  });

  it("passes a provider error on as it is, with the client's own bytes sent", async () => {
    const { appId, slug, key } = await setup([{ method: "POST", path: "v1/moderations" }]);
    fetchSpy.mockResolvedValueOnce(Response.json({ results: [] }));
    const body = JSON.stringify({ input: "hello", model: "omni-moderation-latest" });
    expect((await send("POST", `/v2/apps/${appId}/proxy/${slug}/v1/moderations`, key, { body, headers: { "content-type": "application/json" } })).response.status).toBe(200);
    // Sent as the client's own bytes.
    expect(new TextDecoder().decode(fetchSpy.mock.calls[0]![1]!.body as Uint8Array)).toBe(body);
    fetchSpy.mockResolvedValueOnce(Response.json({ error: { code: "server_error" } }, { status: 500 }));
    const failed = await send("POST", `/v2/apps/${appId}/proxy/${slug}/v1/moderations`, key, { body, headers: { "content-type": "application/json" } });
    expect(failed.response.status).toBe(500);
    expect(JSON.parse(failed.text)).toEqual({ error: { code: "server_error" } });
    const charges = await chargesOf(appId);
    expect(charges).toEqual([
      expect.objectContaining({ operation: "passthrough", status: "ok", cost_nano: null, price_source: "not_priced" }),
      expect.objectContaining({ operation: "passthrough", status: "provider_error", cost_nano: null, http_status: 500 }),
    ]);
  });

  it("serves OpenAI translations once listed, with the upload sent unchanged", async () => {
    const { appId, slug, key } = await setup([{ method: "POST", path: "v1/audio/translations" }]);
    fetchSpy.mockResolvedValueOnce(Response.json({ text: "hello" }));
    const form = new FormData();
    form.set("model", "whisper-1");
    form.set("file", new File([new Uint8Array([1, 2, 3])], "a.mp3", { type: "audio/mpeg" }));
    const request = new Request("https://x.test", { method: "POST", body: form });
    const bytes = new Uint8Array(await request.arrayBuffer());
    const contentType = request.headers.get("content-type")!;
    const { response } = await send("POST", `/v2/apps/${appId}/proxy/${slug}/v1/audio/translations`, key, { body: bytes, headers: { "content-type": contentType } });
    expect(response.status).toBe(200);
    const [url, init] = fetchSpy.mock.calls[0]!;
    expect(String(url)).toBe("https://api.openai.com/v1/audio/translations");
    expect(new Headers(init!.headers).get("content-type")).toBe(contentType);
    expect(new Uint8Array(init!.body as Uint8Array)).toEqual(bytes);
    expect(await chargesOf(appId)).toEqual([expect.objectContaining({ operation: "passthrough", price_source: "not_priced" })]);
  });

  it("forwards a path that repeats {id} as the client sent it", async () => {
    const { appId, slug, key } = await setup([{ method: "GET", path: "v1/threads/{id}/messages/{id}" }]);
    fetchSpy.mockResolvedValueOnce(Response.json({ id: "m1" }));
    const { response } = await send("GET", `/v2/apps/${appId}/proxy/${slug}/v1/threads/t1/messages/m1`, key);
    expect(response.status).toBe(200);
    expect(String(fetchSpy.mock.calls[0]![0])).toBe("https://api.openai.com/v1/threads/t1/messages/m1");
  });

  it("refuses an endpoint the app does not list, and sends nothing", async () => {
    const { appId, slug, key } = await setup([], ["openai.chat"]);
    const { response, text } = await send("GET", `/v2/apps/${appId}/proxy/${slug}/v1/files/file-abc`, key);
    expect(response.status).toBe(403);
    expect(JSON.parse(text)).toMatchObject({ error: { code: "path_not_allowed" } });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("serves a listed admin path, matched exactly as listed", async () => {
    const { appId, slug, key } = await setup([{ method: "POST", path: "v1/organization/admin_api_keys" }]);
    fetchSpy.mockImplementation(async () => Response.json({ ok: true }));
    const served = await send("POST", `/v2/apps/${appId}/proxy/${slug}/v1/organization/admin_api_keys`, key, { body: "{}", headers: { "content-type": "application/json" } });
    expect(served.response.status, served.text).toBe(200);
    // A listing's literals are compared exactly.
    const other = await send("POST", `/v2/apps/${appId}/proxy/${slug}/V1/ORGANIZATION/admin_api_keys`, key, { body: "{}", headers: { "content-type": "application/json" } });
    expect(other.response.status).toBe(403);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("serves declared operations behind a base URL with a path of its own, as before", async () => {
    const { appId, slug, key } = await setup([], ["deepseek.chat"], { type: "deepseek", baseUrl: "https://proxy.example/user/42/" });
    fetchSpy.mockResolvedValueOnce(
      Response.json({ id: "c1", object: "chat.completion", model: "deepseek-v4-flash", choices: [], usage: { prompt_tokens: 3, completion_tokens: 2, total_tokens: 5 } }),
    );
    const { response, text } = await send("POST", `/v2/apps/${appId}/proxy/${slug}/chat/completions`, key, {
      body: JSON.stringify({ model: "deepseek-v4-flash", messages: [{ role: "user", content: "hi" }] }),
      headers: { "content-type": "application/json" },
    });
    expect(response.status, text).toBe(200);
    expect(String(fetchSpy.mock.calls[0]![0])).toBe("https://proxy.example/user/42/chat/completions");
  });

  it("lets a path past the spending limits, but not past the request limits", async () => {
    const atBudget = { per_app: { spending: { monthly_nano: 0 } }, per_user: { spending: { monthly_nano: 0 } } };
    const { appId, slug, key } = await setup([{ method: "GET", path: "v1/files/{file_id}" }], undefined, { limits: atBudget });
    fetchSpy.mockImplementation(async () => Response.json({ ok: true }));
    expect((await send("GET", `/v2/apps/${appId}/proxy/${slug}/v1/files/file-abc`, key)).response.status).toBe(200);

    const limited = await setup([{ method: "GET", path: "v1/files/{file_id}" }], undefined, { limits: { per_app: { requests: { per_minute: 1 } } } });
    expect((await send("GET", `/v2/apps/${limited.appId}/proxy/${limited.slug}/v1/files/a`, limited.key)).response.status).toBe(200);
    const second = await send("GET", `/v2/apps/${limited.appId}/proxy/${limited.slug}/v1/files/b`, limited.key);
    expect(second.response.status).toBe(429);
    expect(JSON.parse(second.text)).toMatchObject({ error: { code: "app_rate_limited" } });
  });

  it("forwards the upload headers Gemini declares for passthrough, never a credential, and only on a listed path", async () => {
    const { appId, slug, key } = await setup([{ method: "POST", path: "upload/v1beta/files" }], undefined, { type: "gemini" });
    fetchSpy.mockResolvedValueOnce(Response.json({}, { headers: { "x-goog-upload-url": "https://example.com/u" } }));
    const { response } = await send("POST", `/v2/apps/${appId}/proxy/${slug}/upload/v1beta/files`, key, {
      body: "{}",
      headers: {
        "content-type": "application/json",
        "x-goog-upload-protocol": "resumable",
        "x-goog-upload-command": "start",
        "x-goog-upload-header-content-length": "2048",
        "x-goog-upload-api-key": "sneaky",
        "x-goog-api-key": "client-key",
      },
    });
    expect(response.status).toBe(200);
    const headers = new Headers(fetchSpy.mock.calls[0]![1]!.headers);
    expect(headers.get("x-goog-upload-protocol")).toBe("resumable");
    expect(headers.get("x-goog-upload-command")).toBe("start");
    expect(headers.get("x-goog-upload-header-content-length")).toBe("2048");
    expect(headers.get("x-goog-upload-api-key")).toBeNull();
    expect(headers.get("x-goog-api-key")).toBe(SECRET);
    // OpenAI declares none: the same header is not forwarded on its passthrough.
    const other = await setup([{ method: "GET", path: "v1/files/{file_id}" }]);
    fetchSpy.mockResolvedValueOnce(Response.json({}));
    await send("GET", `/v2/apps/${other.appId}/proxy/${other.slug}/v1/files/f`, other.key, { headers: { "x-goog-upload-protocol": "resumable" } });
    expect(new Headers(fetchSpy.mock.calls[1]![1]!.headers).get("x-goog-upload-protocol")).toBeNull();
  });

  it("checks who is calling first: a listed path needs a valid app key", async () => {
    const { appId, slug } = await setup([{ method: "GET", path: "v1/files/{file_id}" }]);
    const { response } = await send("GET", `/v2/apps/${appId}/proxy/${slug}/v1/files/file-abc`, "agw_not_a_key");
    expect(response.status).toBe(401);
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  it("passes a redirect on without following it", async () => {
    const { appId, slug, key } = await setup([{ method: "GET", path: "v1/files/{file_id}/content" }]);
    fetchSpy.mockResolvedValueOnce(new Response(null, { status: 302, headers: { location: "https://elsewhere.example.com/f" } }));
    const { response } = await send("GET", `/v2/apps/${appId}/proxy/${slug}/v1/files/file-abc/content`, key);
    expect(response.status).toBe(302);
    expect(response.headers.get("location")).toBe("https://elsewhere.example.com/f");
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });
});

async function admin(key: string, method: string, path: string, body?: unknown) {
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request(`${ORIGIN}${path}`, {
      method,
      headers: { "content-type": "application/json", authorization: `Bearer ${key}` },
      ...(body === undefined ? {} : { body: JSON.stringify(method === "POST" && path === "/v2/admin/apps" ? asConsoleCreate(body) : body) }),
    }),
    env,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  return { status: response.status, body: (await response.json()) as Record<string, any> };
}

const NO_END_USER = { type: "api_key", end_user: { source: "none" } };
const PROVIDER_SECRET = "sk-live-secret-abcd";
const CLOUDFLARE = (gatewayId = "gw") => ({ cloudflareGateway: { accountId: "acct", gatewayId, token: "cf-token-for-tests-1234" } });

/** A built-in connection made through the API. */
async function connect(key: string, fields: Record<string, unknown> = {}): Promise<{ id: string; slug: string }> {
  const type = String(fields.type ?? "openai");
  const created = await admin(key, "POST", "/v2/admin/providers", { type, name: type, slug: `${type}-${crypto.randomUUID().slice(0, 6)}`, secret: PROVIDER_SECRET, ...fields });
  expect(created.status, JSON.stringify(created.body)).toBe(201);
  return created.body.provider as { id: string; slug: string };
}

/** An app saved through the API that lists `passthrough` on `slug`, and reaches only those endpoints unless `route` says otherwise. */
const saveApp = (key: string, slug: string, passthrough: unknown, route: Record<string, unknown> = {}) =>
  admin(key, "POST", "/v2/admin/apps", {
    name: `App ${crypto.randomUUID().slice(0, 6)}`,
    config: { authentication: NO_END_USER, routing: { providers: { [slug]: { operations: [], passthrough, ...route } } } },
  });

/** An app saved again through the API, with its stored route on `slug` replaced. */
async function resaveApp(key: string, appId: string, slug: string, route: Record<string, unknown>) {
  const row = (await env.DB.prepare("SELECT name, revision, config_json FROM app WHERE id = ?").bind(appId).first<{ name: string; revision: number; config_json: string }>())!;
  const config = JSON.parse(row.config_json) as { routing: { providers: Record<string, unknown> } };
  config.routing.providers[slug] = route;
  return admin(key, "PUT", `/v2/admin/apps/${appId}`, { revision: row.revision, name: row.name, config });
}

/** Writes an app's list on `slug` straight into D1, as an earlier release may have saved it. */
async function storeList(appId: string, slug: string, passthrough: unknown) {
  const row = (await env.DB.prepare("SELECT config_json FROM app WHERE id = ?").bind(appId).first<{ config_json: string }>())!;
  const config = JSON.parse(row.config_json) as { routing: { providers: Record<string, Record<string, unknown>> } };
  config.routing.providers[slug]!.passthrough = passthrough;
  await env.DB.prepare("UPDATE app SET config_json = ? WHERE id = ?").bind(JSON.stringify(config), appId).run();
}

const listOf = (app: { body: Record<string, any> }, slug: string) => app.body.app.config.routing.providers[slug].passthrough;

/** The app's key. With split keys on the server makes no first key; one made as the browser makes it stands in. */
const keyOf = async (app: { body: Record<string, any> }) => (app.body.api_key?.key as string | undefined) ?? (await seedAppKey(app.body.app.id as string)).key;

const overlapMessage = (slug: string, endpoint: string, operation: string, index = 0) =>
  `config.routing.providers.${slug}.passthrough.${index}.path: ${endpoint} is the ${operation} endpoint, which the gateway supports; allow it under supported endpoints instead`;

describe("saving an app's passthrough endpoints", () => {
  it("stores the list in the app's settings and shows it back, and the built-in connection keeps none", async () => {
    const key = await seedManagementKey();
    const { slug } = await connect(key);
    const list = [
      { method: "GET", path: "v1/files/{file_id}" },
      { method: "POST", path: "v1/moderations" },
    ];
    const app = await saveApp(key, slug, list);
    expect(app.status, JSON.stringify(app.body)).toBe(201);
    expect(listOf(app, slug)).toEqual(list);
    expect(app.body.app.config.routing.providers[slug].operations).toEqual([]);
    const row = await env.DB.prepare("SELECT config_json FROM app WHERE id = ?").bind(app.body.app.id).first<{ config_json: string }>();
    expect(JSON.parse(row!.config_json).routing.providers[slug].passthrough).toEqual(list);
    const connection = await env.DB.prepare("SELECT passthrough_json FROM provider_connection WHERE slug = ?").bind(slug).first<{ passthrough_json: string | null }>();
    expect(connection!.passthrough_json).toBeNull();

    // Saved again without it, the app lists none.
    const cleared = await resaveApp(key, app.body.app.id, slug, { operations: ["openai.chat"] });
    expect(cleared.status, JSON.stringify(cleared.body)).toBe(200);
    expect(listOf(cleared, slug)).toBeUndefined();
  });

  it("refuses an endpoint that overlaps a supported one: the app allows that under supported endpoints instead", async () => {
    const key = await seedManagementKey();
    const { slug } = await connect(key);
    const refused = await saveApp(key, slug, [{ method: "GET", path: "v1/files" }, { method: "POST", path: "v1/chat/completions" }]);
    expect(refused.status).toBe(400);
    expect(refused.body.error.message).toBe(overlapMessage(slug, "POST v1/chat/completions", "openai.chat", 1));
  });

  it.each([
    [[{ method: "POST", path: "v1/chat/{what}" }], "is the openai.chat endpoint, which the gateway supports"],
    [[{ method: "POST", path: "v1/{endpoint}" }], "can only stand for an id"],
    [[{ method: "GET", path: "v1/{rest...}" }], "passthrough.0.path"],
    [[{ method: "GET", path: "v1/files/%2e%2e" }], "passthrough.0.path"],
    [[{ method: "GET", path: "v1/files" }, { method: "GET", path: "v1/files" }], "passthrough.1: GET v1/files matches the same requests as another passthrough endpoint"],
    [[{ method: "GET", path: "v1/files/{id}" }, { method: "GET", path: "/v1/files/{file_id}" }], "matches the same requests"],
    [[{ method: "GET", path: "v1/files", live_token: true }], "live_token"],
    // An app's endpoint has no price: the gateway never reads its answer.
    [[{ method: "POST", path: "v1/moderations", per_request: 0.002 }], "per_request"],
    [[{ method: "HEAD", path: "v1/files" }], "method"],
  ])("refuses %j", async (passthrough, message) => {
    const key = await seedManagementKey();
    const { slug } = await connect(key);
    const refused = await saveApp(key, slug, passthrough);
    expect(refused.status).toBe(400);
    expect(JSON.stringify(refused.body)).toContain(message);
  });

  it("saves a path that repeats {id}: a plain path's part names are only labels", async () => {
    const key = await seedManagementKey();
    const { slug } = await connect(key);
    const app = await saveApp(key, slug, [{ method: "GET", path: "v1/threads/{id}/messages/{id}" }]);
    expect(app.status, JSON.stringify(app.body)).toBe(201);
    expect(listOf(app, slug)).toEqual([{ method: "GET", path: "v1/threads/{id}/messages/{id}" }]);
  });

  it("does not judge again an endpoint listed before, so a later supported endpoint or a stricter rule never stops a save", async () => {
    const key = await seedManagementKey();
    const { slug } = await connect(key);
    const app = await saveApp(key, slug, [{ method: "GET", path: "v1/files" }], { operations: ["openai.chat"], models: ["gpt-4o-mini"] });
    expect(app.status, JSON.stringify(app.body)).toBe(201);
    // As if a release had since supported one, and made the named-part rule stricter: the stored list names them already.
    const stored = [
      { method: "GET", path: "v1/files" },
      { method: "POST", path: "v1/chat/completions" },
      { method: "GET", path: "v1/{a}/{b}" },
    ];
    await storeList(app.body.app.id, slug, stored);
    // Only the models change, and one endpoint is added: only that one is judged.
    const kept = await resaveApp(key, app.body.app.id, slug, { operations: ["openai.chat"], passthrough: [...stored, { method: "GET", path: "v1/batches/{batch_id}" }] });
    expect(kept.status, JSON.stringify(kept.body)).toBe(200);
    expect(listOf(kept, slug)).toEqual([...stored, { method: "GET", path: "v1/batches/{batch_id}" }]);
  });

  it("refuses a broad endpoint that overlaps a supported one, and saves a narrow one", async () => {
    const key = await seedManagementKey();
    const { slug } = await connect(key);
    for (const path of ["v1/chat/{what}", "v1/chat/comp{rest}"]) {
      const refused = await saveApp(key, slug, [{ method: "POST", path }]);
      expect(refused.status, path).toBe(400);
      expect(refused.body.error.message).toBe(overlapMessage(slug, `POST ${path}`, "openai.chat"));
    }
    const narrow = await saveApp(key, slug, [{ method: "POST", path: "v1/moderations" }, { method: "GET", path: "v1/files/{file_id}" }]);
    expect(narrow.status).toBe(201);
  });

  it("serves an app with only passthrough endpoints those endpoints, and refuses it every supported one", async () => {
    const key = await seedManagementKey();
    const { slug } = await connect(key);
    expect((await saveApp(key, slug, [{ method: "POST", path: "v1/{endpoint}" }])).status).toBe(400);
    // No operations and no endpoints would reach nothing: refused on save.
    const empty = await saveApp(key, slug, []);
    expect(empty.status).toBe(400);
    expect(empty.body.error.message).toContain(`config.routing.providers.${slug}.operations: must name at least one operation`);
    const app = await saveApp(key, slug, [{ method: "POST", path: "v1/moderations" }]);
    expect(app.status, JSON.stringify(app.body)).toBe(201);
    const appKey = await keyOf(app);
    fetchSpy.mockResolvedValueOnce(Response.json({ results: [] }));
    const served = await send("POST", `/v2/apps/${app.body.app.id}/proxy/${slug}/v1/moderations`, appKey, { body: JSON.stringify({ input: "x" }), headers: { "content-type": "application/json" } });
    expect(served.response.status, served.text).toBe(200);
    expect(String(fetchSpy.mock.calls[0]![0])).toBe("https://api.openai.com/v1/moderations");
    for (const path of ["v1/chat/completions", "v1/embeddings", "v1/responses"]) {
      const { response, text } = await send("POST", `/v2/apps/${app.body.app.id}/proxy/${slug}/${path}`, appKey, {
        body: JSON.stringify({ model: "gpt-4o-mini", input: "x", messages: [{ role: "user", content: "hi" }] }),
        headers: { "content-type": "application/json" },
      });
      expect(response.status, path).toBe(403);
      expect(JSON.parse(text)).toMatchObject({ error: { code: "path_not_allowed" } });
    }
    expect(fetchSpy).toHaveBeenCalledTimes(1);
  });

  it("opens an endpoint only for the app that lists it: another app on the same connection is refused it", async () => {
    const key = await seedManagementKey();
    const { slug } = await connect(key);
    const listing = await saveApp(key, slug, [{ method: "GET", path: "v1/files/{file_id}" }]);
    expect(listing.status, JSON.stringify(listing.body)).toBe(201);
    // One with its operations left out, and one with every provider: neither reaches another app's endpoint.
    const everyOperation = await admin(key, "POST", "/v2/admin/apps", {
      name: "Every operation",
      config: { authentication: NO_END_USER, routing: { providers: { [slug]: {} } } },
    });
    expect(everyOperation.status, JSON.stringify(everyOperation.body)).toBe(201);
    const everyProvider = await admin(key, "POST", "/v2/admin/apps", {
      name: "Every provider",
      config: { authentication: NO_END_USER, routing: { all_providers: true } },
    });
    expect(everyProvider.status, JSON.stringify(everyProvider.body)).toBe(201);
    for (const other of [everyOperation, everyProvider]) {
      const { response, text } = await send("GET", `/v2/apps/${other.body.app.id}/proxy/${slug}/v1/files/file-abc`, await keyOf(other));
      expect(response.status, text).toBe(403);
      expect(JSON.parse(text)).toMatchObject({ error: { code: "path_not_allowed" } });
    }
    expect(fetchSpy).not.toHaveBeenCalled();
    fetchSpy.mockResolvedValueOnce(Response.json({ id: "file-abc" }));
    const served = await send("GET", `/v2/apps/${listing.body.app.id}/proxy/${slug}/v1/files/file-abc`, await keyOf(listing));
    expect(served.response.status, served.text).toBe(200);
    expect(String(fetchSpy.mock.calls[0]![0])).toBe("https://api.openai.com/v1/files/file-abc");
  });

  it("judges an endpoint on the connection's route: through Cloudflare or a base URL ending in /v1/", async () => {
    const key = await seedManagementKey();
    for (const route of [CLOUDFLARE(), { baseUrl: "https://example.com/v1/" }]) {
      const { slug } = await connect(key, route);
      const refused = await saveApp(key, slug, [{ method: "POST", path: "responses" }]);
      expect(refused.status, JSON.stringify(route)).toBe(400);
      expect(refused.body.error.message).toBe(overlapMessage(slug, "POST responses", "openai.responses"));
      // An admin path or a token mint saves on any route: the customer decides.
      const saved = await saveApp(key, slug, [
        { method: "POST", path: "moderations" },
        { method: "POST", path: "realtime/client_secrets" },
        { method: "GET", path: "organization/users" },
      ]);
      expect(saved.status, JSON.stringify(saved.body)).toBe(201);
    }
  });

  it.each([
    ["a base URL with a path of its own", {}, "POST embeddings", { baseUrl: "https://example.com/v1/" }],
    ["Cloudflare AI Gateway turned on", {}, "POST embeddings", CLOUDFLARE()],
  ])("refuses a provider change that makes an app's endpoint a supported one, naming the app and the endpoint: %s", async (_change, before, endpoint, change) => {
    const key = await seedManagementKey();
    const { id, slug } = await connect(key, before);
    const [method, path] = endpoint.split(" ");
    const app = await saveApp(key, slug, [{ method, path }]);
    expect(app.status, JSON.stringify(app.body)).toBe(201);
    const moved = await admin(key, "PUT", `/v2/admin/providers/${id}`, { revision: 1, ...change, secret: PROVIDER_SECRET });
    expect(moved.status, JSON.stringify(moved.body)).toBe(400);
    expect(moved.body.error.message).toBe(
      `The app ${app.body.app.name} lists the passthrough endpoint ${endpoint} on ${slug}. After this change it is the openai.embeddings endpoint, which the gateway supports; allow it under supported endpoints instead. Remove it from the app first`,
    );
    // Removed from the app, the change saves.
    expect((await resaveApp(key, app.body.app.id, slug, { operations: ["openai.chat"] })).status).toBe(200);
    expect((await admin(key, "PUT", `/v2/admin/providers/${id}`, { revision: 1, ...change, secret: PROVIDER_SECRET })).status).toBe(200);
  });

  it("keeps endpoints saved before when the route reads paths the same way, such as another Cloudflare gateway", async () => {
    const key = await seedManagementKey();
    const { id, slug } = await connect(key, CLOUDFLARE("gw-a"));
    const app = await saveApp(key, slug, [{ method: "POST", path: "moderations" }]);
    expect(app.status, JSON.stringify(app.body)).toBe(201);
    // As if a release had since supported it.
    await storeList(app.body.app.id, slug, [{ method: "POST", path: "responses" }]);
    const moved = await admin(key, "PUT", `/v2/admin/providers/${id}`, { revision: 1, ...CLOUDFLARE("gw-b"), secret: PROVIDER_SECRET });
    expect(moved.status, JSON.stringify(moved.body)).toBe(200);
  });

  it("refuses a supported endpoint behind a base URL however it is spelled", async () => {
    const key = await seedManagementKey();
    const { slug } = await connect(key, { baseUrl: "https://example.com/v1/" });
    for (const path of ["embeddings", "v1/embeddings"]) {
      const refused = await saveApp(key, slug, [{ method: "POST", path }]);
      expect(refused.status, path).toBe(400);
      expect(refused.body.error.message).toBe(overlapMessage(slug, `POST ${path}`, "openai.embeddings"));
    }
  });

  it("refuses OpenRouter's own chat on its plain address, and saves its keys path", async () => {
    const key = await seedManagementKey();
    const { slug } = await connect(key, { type: "openrouter", baseUrl: "https://openrouter.ai/api/", secret: "sk-or-live-secret-abcd" });
    expect((await saveApp(key, slug, [{ method: "POST", path: "v1/chat/completions" }])).status).toBe(400);
    expect((await saveApp(key, slug, [{ method: "GET", path: "v1/keys" }])).status).toBe(201);
  });

  it("saves deleting an ElevenLabs voice as it saves reading one: the customer decides", async () => {
    const key = await seedManagementKey();
    const { slug } = await connect(key, { type: "elevenlabs", secret: "el-live-secret-abcd" });
    expect((await saveApp(key, slug, [{ method: "DELETE", path: "v1/voices/{voice_id}" }])).status).toBe(201);
    expect((await saveApp(key, slug, [{ method: "GET", path: "v1/voices/{voice_id}" }])).status).toBe(201);
  });

  it("refuses on fal an endpoint its model runs would also take", async () => {
    const key = await seedManagementKey();
    const { slug } = await connect(key, { type: "fal", secret: "fal-live-secret-abcd" });
    const refused = await saveApp(key, slug, [{ method: "POST", path: "run/fal-ai/{model}" }]);
    expect(refused.status).toBe(400);
    expect(refused.body.error.message).toContain("POST run/fal-ai/{model} is the fal.run endpoint, which the gateway supports");
  });
});

describe("a built-in connection's own passthrough list", () => {
  const REFUSED = "passthrough: a built-in provider has no passthrough endpoints of its own; add them in each app's settings for this provider";

  it("is refused on create and update with a plain message; an empty list or null is fine, and the connection never shows one", async () => {
    const key = await seedManagementKey();
    const make = (passthrough: unknown) =>
      admin(key, "POST", "/v2/admin/providers", { type: "openai", name: "OpenAI", slug: `openai-${crypto.randomUUID().slice(0, 6)}`, secret: PROVIDER_SECRET, passthrough });
    const refused = await make([{ method: "GET", path: "v1/files" }]);
    expect(refused.status).toBe(400);
    expect(refused.body.error.message).toBe(REFUSED);
    const empty = await make([]);
    expect(empty.status, JSON.stringify(empty.body)).toBe(201);
    expect(empty.body.provider.passthrough).toBeUndefined();
    const { id } = await connect(key);
    const updated = await admin(key, "PUT", `/v2/admin/providers/${id}`, { revision: 1, passthrough: [{ method: "GET", path: "v1/files" }] });
    expect(updated.status).toBe(400);
    expect(updated.body.error.message).toBe(REFUSED);
    const cleared = await admin(key, "PUT", `/v2/admin/providers/${id}`, { revision: 1, passthrough: null });
    expect(cleared.status, JSON.stringify(cleared.body)).toBe(200);
    expect(cleared.body.provider.passthrough).toBeUndefined();
  });

  it("is never taken from a handoff", async () => {
    const key = await seedManagementKey();
    const handoff = await admin(key, "POST", "/v2/admin/provider-handoffs", { type: "openai", name: "OpenAI", passthrough: [{ method: "GET", path: "v1/files" }] });
    expect(handoff).toMatchObject({ status: 400, body: { error: { code: "invalid_request" } } });
  });
});

describe("an app's endpoint for OpenAI's observed calls path, POST v1/realtime/calls (step 12)", () => {
  const CALLS = { method: "POST", path: "v1/realtime/calls" } as const;
  const form = () => {
    const body = new FormData();
    body.set("sdp", "v=0\r\n");
    body.set("session", JSON.stringify({ type: "realtime", model: "gpt-realtime" }));
    return body;
  };

  it("keeps one saved before the endpoint was supported: it is served as listed, and a save that keeps it succeeds", async () => {
    const { appId, slug, key } = await setup([CALLS]);
    fetchSpy.mockResolvedValue(new Response("v=0 answer", { status: 201, headers: { location: "/v1/realtime/calls/rtc_1" } }));
    const { response } = await send("POST", `/v2/apps/${appId}/proxy/${slug}/v1/realtime/calls`, key, { body: form() });
    expect(response.status).toBe(201);
    expect(fetchSpy).toHaveBeenCalledTimes(1);
    expect(String(fetchSpy.mock.calls[0]![0])).toBe("https://api.openai.com/v1/realtime/calls");
    const management = await seedManagementKey();
    const kept = await resaveApp(management, appId, slug, { operations: [], passthrough: [CALLS, { method: "GET", path: "v1/files" }] });
    expect(kept.status, JSON.stringify(kept.body)).toBe(200);
    expect(listOf(kept, slug)).toEqual([CALLS, { method: "GET", path: "v1/files" }]);
  });

  it("refuses a new one at save: the app allows the supported endpoint instead", async () => {
    const management = await seedManagementKey();
    const { slug } = await connect(management);
    const refused = await saveApp(management, slug, [CALLS]);
    expect(refused.status).toBe(400);
    expect(refused.body.error.message).toBe(overlapMessage(slug, "POST v1/realtime/calls", "openai.realtime.calls"));
  });

  it("never serves the supported endpoint as a plain call: an app with it on asks for a session", async () => {
    const { appId, slug, key } = await setup([], ["openai.realtime.calls"]);
    const { response, text } = await send("POST", `/v2/apps/${appId}/proxy/${slug}/v1/realtime/calls`, key, { body: form() });
    expect(response.status).toBe(403);
    expect(JSON.parse(text)).toMatchObject({ error: { code: "path_not_allowed" } });
    expect(fetchSpy).not.toHaveBeenCalled();
  });
});
