import { describe, expect, it } from "vitest";
import { capabilitiesOf, operationsOf, PROVIDER_TYPES, providerLabel } from "./providers";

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
    expect(openai.find((operation) => operation.name === "openai.chat")).toEqual({ name: "openai.chat", session: false, capability: "text", alias: false });
    expect(openai.find((operation) => operation.name === "openai.chat.bare")).toMatchObject({ capability: "text", alias: true });
    expect(openai.find((operation) => operation.name === "openai.realtime")?.session).toBe(true);
    expect(operationsOf({ type: "nothing" })).toEqual([]);
  });

  it("adds passthrough for listed paths, and a custom provider's operation for each API style it lists", () => {
    expect(operationsOf({ type: "openai", passthrough: [{}] }).at(-1)).toEqual({ name: "passthrough", session: false, capability: "paths", alias: false });
    expect(operationsOf({ type: "openai", passthrough: [] }).some((operation) => operation.name === "passthrough")).toBe(false);
    expect(operationsOf({ type: "custom", passthrough: [{ style: "openai-chat" }, {}] })).toEqual([
      { name: "custom.openai-chat", session: false, capability: "text", alias: false },
      { name: "passthrough", session: false, capability: "paths", alias: false },
    ]);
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
