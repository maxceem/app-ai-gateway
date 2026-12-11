import { describe, expect, it } from "vitest";
import { CAPABILITIES, capabilitiesOf, endpointLabel, endpointProvider, operationsOf, PROVIDER_TYPES, providerLabel, suggestedPath } from "./providers";

describe("provider types", () => {
  it("lists every built-in provider with its label", () => {
    expect(PROVIDER_TYPES.map((entry) => entry.type)).toEqual(expect.arrayContaining(["openai", "elevenlabs", "fal"]));
    // A custom provider comes last, after the built-in ones by label.
    expect(PROVIDER_TYPES.at(-1)).toEqual({ type: "custom", label: "Custom provider" });
    expect(providerLabel("openai")).toBe("OpenAI");
    expect(providerLabel("someday")).toBe("someday");
  });

  it("reads each type's operations from its description, marking live sessions", () => {
    const openai = operationsOf({ type: "openai" });
    expect(openai.find((operation) => operation.name === "openai.chat")).toEqual({
      name: "openai.chat",
      session: false,
      capability: "text",
      alias: false,
      endpoints: ["POST v1/chat/completions"],
    });
    expect(openai.find((operation) => operation.name === "openai.chat.bare")).toMatchObject({ capability: "text", alias: true });
    expect(openai.find((operation) => operation.name === "openai.realtime")?.session).toBe(true);
    expect(operationsOf({ type: "nothing" })).toEqual([]);
  });

  it("names the endpoints a custom provider's paths add: each API style's path, and the plain ones under custom.paths", () => {
    const custom = operationsOf({
      type: "custom",
      passthrough: [
        { method: "POST", path: "chat/completions", style: "openai-chat" },
        { method: "GET", path: "models/{model_id}" },
        { method: "GET", path: "live", websocket: true },
      ],
    });
    expect(custom.map(({ name, endpoints }) => ({ name, endpoints }))).toEqual([
      { name: "custom.openai-chat", endpoints: ["POST chat/completions"] },
      { name: "custom.paths", endpoints: ["GET models/{model_id}", "GET live (WebSocket)"] },
    ]);
  });

  it("offers custom.paths as Other endpoints, never as an API style, and nothing for a built-in provider's stored paths", () => {
    expect(operationsOf({ type: "custom", passthrough: [{ method: "POST", path: "chat", style: "openai-chat" }, { method: "GET", path: "models" }] })).toEqual([
      { name: "custom.openai-chat", session: false, capability: "text", alias: false, endpoints: ["POST chat"] },
      { name: "custom.paths", session: false, capability: "paths", alias: false, endpoints: ["GET models"] },
    ]);
    expect(CAPABILITIES.paths).toBe("Other endpoints");
    expect(capabilitiesOf(operationsOf({ type: "custom", passthrough: [{ method: "GET", path: "models" }] }))).toEqual(["paths"]);
    // A built-in connection's stored paths are ignored: an app lists its own passthrough endpoints.
    const openai = operationsOf({ type: "openai", passthrough: [{ method: "GET", path: "v1/files" }] });
    expect(openai.map((operation) => operation.name)).toEqual(operationsOf({ type: "openai" }).map((operation) => operation.name));
    expect(openai.some((operation) => operation.capability === "paths")).toBe(false);
    expect(operationsOf({ type: "custom" })).toEqual([]);
  });

  it("groups each provider's operations into plain capabilities, aliases only beside their own", () => {
    expect(capabilitiesOf(operationsOf({ type: "openai" }))).toEqual(["text", "images", "embeddings", "speech", "transcription", "live"]);
    // Anthropic takes v1's transcription paths by their shape alone, but transcribes nothing itself.
    expect(capabilitiesOf(operationsOf({ type: "anthropic" }))).toEqual(["text"]);
    expect(capabilitiesOf(operationsOf({ type: "elevenlabs" }))).toEqual(["speech", "transcription", "agents"]);
    expect(capabilitiesOf(operationsOf({ type: "deepgram" }))).toEqual(["transcription"]);
    expect(capabilitiesOf(operationsOf({ type: "fal" }))).toEqual(["media"]);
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

describe("endpointLabel", () => {
  it("shows the path an operation calls at its provider, or words for requests with no single path", () => {
    expect(endpointLabel("openai.chat")).toBe("/v1/chat/completions");
    expect(endpointProvider("openai.chat")).toBe("openai");
    expect(endpointLabel("passthrough")).toBe("Passthrough endpoint");
    expect(endpointProvider("passthrough")).toBeUndefined();
    // One this build does not know keeps its name.
    expect(endpointLabel("future.thing")).toBe("future.thing");
  });
});
