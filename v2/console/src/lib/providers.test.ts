import { describe, expect, it } from "vitest";
import { CAPABILITIES, capabilitiesOf, endpointChoicesOf, everythingOf, PROVIDER_TYPES, providerLabel, suggestedPath } from "./providers";

describe("provider types", () => {
  it("lists every built-in provider with its label", () => {
    expect(PROVIDER_TYPES.map((entry) => entry.type)).toEqual(expect.arrayContaining(["openai", "elevenlabs", "fal"]));
    // A custom provider comes last, after the built-in ones by label.
    expect(PROVIDER_TYPES.at(-1)).toEqual({ type: "custom", label: "Custom provider" });
    expect(providerLabel("openai")).toBe("OpenAI");
    expect(providerLabel("someday")).toBe("someday");
  });

  it("reads each type's provider endpoints from its description, v1's other paths marked as aliases", () => {
    const openai = endpointChoicesOf({ type: "openai" });
    expect(openai.find((choice) => choice.endpoint === "POST /v1/chat/completions")).toEqual({
      endpoint: "POST /v1/chat/completions",
      capability: "text",
      alias: false,
      modelListRequired: false,
    });
    expect(openai.find((choice) => choice.endpoint === "POST /chat/completions")).toMatchObject({ capability: "text", alias: true });
    expect(openai.find((choice) => choice.endpoint === "WS /v1/realtime")?.capability).toBe("live");
    expect(endpointChoicesOf({ type: "elevenlabs" }).find((choice) => choice.endpoint === "WS /v1/convai/conversation")).toMatchObject({ capability: "agents", modelListRequired: true });
    expect(endpointChoicesOf({ type: "nothing" })).toEqual([]);
  });

  it("names each path a custom provider lists as a provider endpoint: API-style paths first, then the plain and WebSocket ones", () => {
    const custom = endpointChoicesOf({
      type: "custom",
      passthrough: [
        { method: "GET", path: "models/{model_id}" },
        { method: "POST", path: "chat/completions", style: "openai-chat" },
        { method: "GET", path: "live", websocket: true },
      ],
    });
    expect(custom.map(({ endpoint, capability }) => ({ endpoint, capability }))).toEqual([
      { endpoint: "POST /chat/completions", capability: "text" },
      { endpoint: "GET /models/{model_id}", capability: "paths" },
      { endpoint: "WS /live", capability: "paths" },
    ]);
    expect(CAPABILITIES.paths).toBe("Other endpoints");
    expect(capabilitiesOf(endpointChoicesOf({ type: "custom", passthrough: [{ method: "GET", path: "models" }] }))).toEqual(["paths"]);
    // A built-in connection's stored paths are ignored: an app lists its own passthrough endpoints.
    const openai = endpointChoicesOf({ type: "openai", passthrough: [{ method: "GET", path: "v1/files" }] });
    expect(openai).toEqual(endpointChoicesOf({ type: "openai" }));
    expect(endpointChoicesOf({ type: "custom" })).toEqual([]);
  });

  it("allows everything but agents until the route lists models", () => {
    const elevenlabs = endpointChoicesOf({ type: "elevenlabs" });
    expect(everythingOf(elevenlabs, false)).not.toContain("WS /v1/convai/conversation");
    expect(everythingOf(elevenlabs, true)).toContain("WS /v1/convai/conversation");
  });

  it("groups each provider's endpoints into plain capabilities, aliases only beside their own", () => {
    expect(capabilitiesOf(endpointChoicesOf({ type: "openai" }))).toEqual(["text", "images", "embeddings", "speech", "transcription", "live"]);
    // Anthropic takes v1's transcription paths by their shape alone, but transcribes nothing itself.
    expect(capabilitiesOf(endpointChoicesOf({ type: "anthropic" }))).toEqual(["text"]);
    expect(capabilitiesOf(endpointChoicesOf({ type: "elevenlabs" }))).toEqual(["speech", "transcription", "agents"]);
    expect(capabilitiesOf(endpointChoicesOf({ type: "deepgram" }))).toEqual(["speech", "transcription"]);
    expect(capabilitiesOf(endpointChoicesOf({ type: "fal" }))).toEqual(["media"]);
  });
});

describe("suggestedPath", () => {
  it("finds a suggested endpoint where the provider reads it: through Cloudflare or a base URL, as saving does", () => {
    expect(suggestedPath("openai", "POST", "v1/realtime/client_secrets")?.liveToken).toBe(true);
    expect(suggestedPath("openai", "POST", "realtime/client_secrets")).toBeNull();
    const cloudflare = { baseUrl: null, cloudflareGateway: { accountId: "a", gatewayId: "g" } };
    expect(suggestedPath("openai", "POST", "realtime/client_secrets", cloudflare)?.liveToken).toBe(true);
    expect(suggestedPath("openai", "POST", "realtime/client_secrets", { baseUrl: "https://example.com/v1/", cloudflareGateway: null })?.liveToken).toBe(true);
    expect(suggestedPath("openai", "GET", "v1/files", cloudflare)).toBeNull();
    // A connection that leaves the fields out goes straight to the provider.
    expect(suggestedPath("openai", "POST", "realtime/client_secrets", {})).toBeNull();
    expect(suggestedPath("openai", "POST", "realtime/client_secrets", { baseUrl: null, cloudflareGateway: undefined })).toBeNull();
  });
});
