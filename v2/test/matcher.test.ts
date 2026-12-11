import { describe, expect, it } from "vitest";
import { BUILT_IN_PROVIDERS } from "../src/providers/index.ts";
import { compilePassthrough, ProviderDescriptionError, ProviderMatcher, upstreamRoute } from "../src/providers/matcher.ts";
import { appListings } from "./declarations.ts";
import { declareEndpoint, defineProvider } from "../src/providers/declaration.ts";
import { elevenlabs } from "../src/providers/elevenlabs.ts";
import { fal } from "../src/providers/fal.ts";
import { openai } from "../src/providers/openai.ts";
import { compiled } from "../src/providers/provider-endpoint.ts";

describe("built-in provider descriptions", () => {
  it.each(Object.keys(BUILT_IN_PROVIDERS))("%s compiles", (type) => {
    expect(() => compiled(BUILT_IN_PROVIDERS[type]!)).not.toThrow();
  });
});

describe("ElevenLabs text-to-speech", () => {
  const matcher = new ProviderMatcher(elevenlabs);

  it("matches the voice in the path, the stream first", () => {
    const stream = compiled(elevenlabs).match("POST", "v1/text-to-speech/voice123/stream");
    expect(stream).toMatchObject({
      kind: "declared",
      endpoint: "POST /v1/text-to-speech/{voice_id}/stream",
      parts: { voice_id: "voice123" },
      upstream: { host: "main", path: "/v1/text-to-speech/voice123/stream" },
    });
    expect(compiled(elevenlabs).match("POST", "v1/text-to-speech/voice123")).toMatchObject({ endpoint: "POST /v1/text-to-speech/{voice_id}" });
  });

  it("refuses a voice id that would span a slash, and other methods", () => {
    expect(matcher.match("POST", "v1/text-to-speech/a%2Fb")).toMatchObject({ reason: "bad_path" });
    expect(matcher.match("GET", "v1/text-to-speech/voice123")).toEqual({ kind: "refused", reason: "not_declared" });
  });
});

describe("fal", () => {
  const matcher = new ProviderMatcher(fal);
  const provider = compiled(fal);

  it("runs a priced model with slashes in its id, on the main host", () => {
    expect(provider.match("POST", "run/fal-ai/flux/dev")).toMatchObject({
      kind: "declared",
      endpoint: "POST /run/{model...}",
      parts: { model: "fal-ai/flux/dev" },
      upstream: { host: "main", path: "/fal-ai/flux/dev" },
    });
  });

  it("submits a job to the queue host", () => {
    expect(provider.match("POST", "queue/fal-ai/kling-video/v2.1/master/text-to-video")).toMatchObject({
      endpoint: "POST /queue/{model...}",
      declaration: { lifecycle: "job" },
      upstream: { host: "queue", path: "/fal-ai/kling-video/v2.1/master/text-to-video" },
    });
  });

  it("routes any model in the priced-models part: whether it is priced is judged where the call is admitted (`resolveCall`)", () => {
    expect(provider.match("POST", "run/fal-ai/flux/pro")).toMatchObject({ kind: "declared", endpoint: "POST /run/{model...}", parts: { model: "fal-ai/flux/pro" } });
    expect(matcher.match("POST", "run")).toEqual({ kind: "refused", reason: "not_declared" });
  });
});

describe("OpenAI", () => {
  const matcher = new ProviderMatcher(openai);

  it("matches a relayed realtime session as a WebSocket, never as a plain GET", () => {
    expect(compiled(openai).match("WS", "v1/realtime")).toMatchObject({
      endpoint: "WS /v1/realtime",
      declaration: { lifecycle: "session", session: { mode: "relayed" } },
    });
    expect(matcher.match("GET", "v1/realtime")).toEqual({ kind: "refused", reason: "not_declared" });
  });

  it("refuses the admin API unless it is listed: there are no refused paths, only what is declared or listed", () => {
    expect(matcher.match("GET", "v1/organization/admin_api_keys")).toEqual({ kind: "refused", reason: "not_declared" });
    const listings = appListings([{ method: "GET", path: "v1/organization/{thing}" }]);
    expect(matcher.match("GET", "v1/organization/admin_api_keys", { listings })).toMatchObject({ kind: "listed", owner: "app" });
  });
});

describe("passthrough paths", () => {
  const matcher = new ProviderMatcher(openai);
  const listings = appListings([
    { method: "GET", path: "v1/files/{file_id}" },
    { method: "POST", path: "v1/moderations", priceNano: 1_000_000 },
  ]);

  it("passes a listed path through, as it was checked", () => {
    expect(matcher.match("GET", "v1//files/file-abc", { listings })).toEqual({
      kind: "listed",
      listed: { method: "GET", path: "v1/files/{file_id}" },
      owner: "app",
      parts: { file_id: "file-abc" },
      upstream: { host: "main", path: "/v1/files/file-abc" },
      liveTokenMint: false,
    });
  });

  it("never lets a part span a slash", () => {
    expect(matcher.match("GET", "v1/files/file-abc/content", { listings })).toEqual({
      kind: "refused",
      reason: "not_declared",
    });
  });

  it.each(["v1/files/../organization/x", "v1/files/%2e%2e", "v1/files/a%2Fb"])(
    "refuses %s before matching",
    (path) => {
      expect(matcher.match("GET", path, { listings })).toMatchObject({ kind: "refused", reason: "bad_path" });
    },
  );

  it("needs the method listed too", () => {
    expect(matcher.match("DELETE", "v1/files/file-abc", { listings })).toEqual({
      kind: "refused",
      reason: "not_declared",
    });
  });

  it("keeps a listed path as listed when an endpoint is declared for it later", () => {
    const listed = appListings([{ method: "POST", path: "v1/chat/completions" }]);
    expect(matcher.match("POST", "v1/chat/completions", { listings: listed })).toMatchObject({
      kind: "listed",
      listed: { path: "v1/chat/completions" },
    });
    expect(matcher.match("POST", "v1/chat/completions")).toMatchObject({ kind: "declared" });
  });

  it("refuses a listing with a multi-segment part, a wildcard or a bad price when saved", () => {
    expect(() => compilePassthrough([{ method: "GET", path: "v1/{rest...}" }])).toThrow();
    expect(() => compilePassthrough([{ method: "GET", path: "v1/*" }])).toThrow();
    expect(() => compilePassthrough([{ method: "GET", path: "v1/x", priceNano: 0.5 }])).toThrow();
    expect(() => compilePassthrough([{ method: "GET", path: "v1/x", priceNano: -1 }])).toThrow();
  });

});

describe("upstream templates", () => {
  const provider = defineProvider({
    type: "test",
    label: "Test",
    serviceModes: [],
    hosts: { main: "example.com" },
    auth: { header: "x", format: "{key}" },
    endpoints: [
      declareEndpoint({
        match: { method: "GET", path: "v1/x{id}" },
        upstream: { path: "v1/{id}/data" },
        lifecycle: "call",
        transport: "http",
        model: { in: "fixed", model: "m" },
        meter: { kind: "request_count" },
      }),
    ],
  });
  const matcher = new ProviderMatcher(provider);

  it("never send a part that became a dot segment once its prefix was removed", () => {
    expect(matcher.match("GET", "v1/x42")).toMatchObject({ upstream: { path: "/v1/42/data" } });
    expect(matcher.match("GET", "v1/x..")).toEqual({ kind: "refused", reason: "bad_path", detail: "dot_segment" });
    expect(matcher.match("GET", "v1/x.")).toEqual({ kind: "refused", reason: "bad_path", detail: "dot_segment" });
  });

});

describe("broken descriptions are caught when compiled", () => {
  const provider = (operation: ReturnType<typeof declareEndpoint>, hosts = { main: "example.com" }) =>
    defineProvider({ type: "test", label: "Test", serviceModes: [], hosts, auth: { header: "x", format: "{key}" }, refused: [], endpoints: [operation] });
  const base = { lifecycle: "call", transport: "http", meter: { kind: "request_count" } } as const;

  it("an unknown upstream host", () => {
    const op = declareEndpoint({
      ...base,
      match: { method: "GET", path: "v1/x" },
      upstream: { host: "queue" },
      model: { in: "fixed", model: "m" },
    });
    expect(() => new ProviderMatcher(provider(op))).toThrow(ProviderDescriptionError);
  });

  it("an endpoint declared twice", () => {
    const op = declareEndpoint({ ...base, match: { method: "GET", path: "v1/x" }, model: { in: "fixed", model: "m" } });
    const twice = defineProvider({ type: "test", label: "Test", serviceModes: [], hosts: { main: "example.com" }, auth: { header: "x", format: "{key}" }, refused: [], endpoints: [op, { ...op }] });
    expect(() => compiled(twice)).toThrow(/GET \/v1\/x is declared twice/);
  });

  it("a WebSocket endpoint whose method is not WS, or a WS method on an HTTP endpoint", () => {
    const socket = declareEndpoint({
      lifecycle: "session",
      transport: "websocket",
      match: { method: "GET", path: "v1/live" },
      model: { in: "fixed", model: "m" },
      meter: { kind: "wall_clock" },
      session: { mode: "relayed", slot: "conversational", adapter: "generic" },
    });
    expect(() => new ProviderMatcher(provider(socket))).toThrow(ProviderDescriptionError);
    const plain = declareEndpoint({ ...base, match: { method: "WS", path: "v1/x" }, model: { in: "fixed", model: "m" } });
    expect(() => new ProviderMatcher(provider(plain))).toThrow(ProviderDescriptionError);
  });

  it("a backend that names an endpoint the provider does not declare", () => {
    const live = declareEndpoint({
      lifecycle: "session",
      transport: "websocket",
      match: { method: "WS", path: "v1/live" },
      model: { in: "fixed", model: "m" },
      meter: { kind: "wall_clock" },
      session: { mode: "relayed", slot: "conversational", adapter: "generic", backend: { providerEndpoint: "POST /v1/responses", tools: [] } },
    });
    expect(() => compiled(provider(live))).toThrow(/names its backend POST \/v1\/responses/);
  });
});

describe("listings that can match one request", () => {
  const matcher = new ProviderMatcher(openai);
  const passthrough = appListings([
    { method: "GET", path: "v1/files/{file_id}" },
    { method: "GET", path: "v1/files/search", priceNano: 1_000 },
    { method: "GET", path: "v1/files/{file_id}/content" },
  ]);

  it("serves a request with the most specific listing, whatever the order", () => {
    for (const order of [passthrough, [...passthrough].reverse()]) {
      expect(matcher.match("GET", "v1/files/search", { listings: order })).toMatchObject({ kind: "listed", listed: { path: "v1/files/search" } });
      expect(matcher.match("GET", "v1/files/file-1", { listings: order })).toMatchObject({ kind: "listed", listed: { path: "v1/files/{file_id}" } });
    }
  });

  it("breaks a tie between parts with fixed text the same way in either order", () => {
    const tied = appListings([
      { method: "GET", path: "v1/files/file-{id}" },
      { method: "GET", path: "v1/files/{name}.json" },
    ]);
    const served = [tied, [...tied].reverse()].map((order) => matcher.match("GET", "v1/files/file-1.json", { listings: order }));
    expect(served[0]).toMatchObject({ kind: "listed" });
    expect(served[1]).toEqual(served[0]);
  });

  it("prefers a fully fixed segment further on over fixed text inside an earlier part", () => {
    const listed = appListings([
      { method: "GET", path: "v1/files/{id}/exports/pdf", priceNano: 10_000_000 },
      { method: "GET", path: "v1/files/file-{id}/exports/{format}" },
    ]);
    for (const order of [listed, [...listed].reverse()]) {
      expect(matcher.match("GET", "v1/files/file-42/exports/pdf", { listings: order })).toMatchObject({
        kind: "listed",
        listed: { path: "v1/files/{id}/exports/pdf" },
      });
    }
  });
});

describe("known paths behind a base URL with a path", () => {
  const matcher = new ProviderMatcher(elevenlabs);
  const route = upstreamRoute(elevenlabs, { baseUrl: "https://voice-proxy.example.net/v1/convai/conversation/", cloudflareGateway: null });

  it("finds the signed-URL mint the provider reads, for cache rules and for its suggested defaults", () => {
    expect(matcher.isLiveTokenMint("GET", ["get-signed-url"], route)).toBe(true);
    expect(matcher.isLiveTokenMint("GET", ["get-signed-url"])).toBe(false);
    const [listed] = compilePassthrough([{ method: "GET", path: "get-signed-url" }]);
    expect(matcher.suggestionFor(listed!, route)?.path).toBe("v1/convai/conversation/get-signed-url");
  });
});
