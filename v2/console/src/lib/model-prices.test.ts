import { describe, expect, it } from "vitest";
import { modelHasPrice, suggestedModels } from "./model-prices";

const PRICES = {
  openai: { "gpt-a": { input: 1, output: 2 }, "gpt-old": { input: 1, output: 2, unlisted_since: "2026-01-01" } },
};

describe("model prices", () => {
  it("suggests the models still offered and the connection's own, but not unlisted ones", () => {
    expect(suggestedModels({ type: "openai", pricing: { "my-model": {} } }, PRICES)).toEqual(["gpt-a", "my-model"]);
    expect(suggestedModels({ type: "fal", pricing: null }, PRICES)).toEqual([]);
    // A family's entry prices its voices, and is never offered as a model of its own.
    expect(suggestedModels({ type: "deepgram", pricing: null }, { deepgram: { "nova-3": {}, "aura-2": {}, "aura-1": {} } })).toEqual(["nova-3"]);
  });

  it("finds a price in our list, unlisted ones included, or in the connection's own", () => {
    const openai = { type: "openai", pricing: { "my-model": {} } };
    expect(modelHasPrice(openai, "gpt-a", PRICES)).toBe(true);
    // An unlisted model keeps its price and is still served.
    expect(modelHasPrice(openai, "gpt-old", PRICES)).toBe(true);
    expect(modelHasPrice(openai, "my-model", PRICES)).toBe(true);
    expect(modelHasPrice(openai, "gpt-x", PRICES)).toBe(false);
  });

  it("looks a gateway's namespaced model up as our list names it", () => {
    expect(modelHasPrice({ type: "vercel", pricing: null }, "openai/gpt-a", PRICES)).toBe(true);
    expect(modelHasPrice({ type: "vercel", pricing: null }, "openai/gpt-x", PRICES)).toBe(false);
  });

  it("never flags a model of a provider that reports its own cost", () => {
    expect(modelHasPrice({ type: "perplexity", pricing: null }, "sonar-anything", PRICES)).toBe(true);
  });
});
