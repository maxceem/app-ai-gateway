/**
 * A model its provider now serves as another (`routes_to` in the price file):
 * from the route's day it is priced as that model, and a mode only the old
 * model had is still served, billed as an estimate.
 */
import { describe, expect, it } from "vitest";
import { PRICE_FILE } from "../src/pricing/price-file.ts";
import { listPrice, loadPriceFile, priceAt } from "../src/pricing/prices.ts";
import { priceInServedMode } from "../src/pricing/tokens.ts";
import type { UsageObservation } from "../src/usage/observation.ts";
import { STANDARD_MODE, parseServiceModeName } from "../src/usage/service-modes.ts";

const list = loadPriceFile({
  gemini: {
    old: {
      kind: "text", input: 2, output: 8,
      modes: { priority: { factor: 1.8 } },
      routes_to: { model: "new", from: "2026-12-01" },
    },
    new: { kind: "text", input: 0.75, cached_input: 0.075, output: 3.75 },
    gone: { kind: "text", input: 1, output: 2, routes_to: { model: "missing", from: "2026-12-01" } },
    hop: { kind: "text", input: 1, output: 2, routes_to: { model: "old", from: "2026-12-01" } },
  },
});
const day = (iso: string) => Date.parse(`${iso}T00:00:00Z`);
const tokens: UsageObservation = { inputTokens: 1_000_000, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 1_000_000 };

describe("a model its provider now serves as another", () => {
  it("is priced as the other model from the route's day, and as itself before it", () => {
    const target = list.get("gemini")!.get("new")!;
    const own = list.get("gemini")!.get("old")!;
    expect(priceAt(list, "gemini", "old", day("2026-11-30") + 86_399_999)).toBe(own);
    expect(priceAt(list, "gemini", "old", day("2026-12-01"))).toBe(target);
    expect(priceInServedMode(priceAt(list, "gemini", "old", day("2026-12-02"))!, tokens)?.cost)
      .toBe(priceInServedMode(target, tokens)?.cost);
  });

  it("keeps its own price when the target is not listed or is sent on again", () => {
    const now = day("2026-12-02");
    expect(priceAt(list, "gemini", "gone", now)).toBe(list.get("gemini")!.get("gone"));
    expect(priceAt(list, "gemini", "hop", now)).toBe(list.get("gemini")!.get("hop"));
  });

  it("still serves a mode only the old model had, billed as an estimate never under the standard price", () => {
    const routed = priceAt(list, "gemini", "old", day("2026-12-02"))!;
    const standard = priceInServedMode(routed, tokens, STANDARD_MODE)!;
    const priority = priceInServedMode(routed, tokens, parseServiceModeName("priority")!)!;
    expect(priority.estimated).toBe(true);
    expect(priority.cost).toBeGreaterThanOrEqual(standard.cost!);
  });

  it("names, in the shipped price file, a listed model of the same provider that is not sent on again", () => {
    const now = Date.now();
    for (const [provider, entries] of Object.entries(PRICE_FILE)) {
      for (const [model, entry] of Object.entries(entries)) {
        const route = entry.routes_to as { model?: unknown; from?: unknown } | undefined;
        if (route === undefined) continue;
        const target = typeof route.model === "string" ? entries[route.model] : undefined;
        expect([provider, model, target !== undefined, target?.routes_to, typeof route.from]).toEqual([provider, model, true, undefined, "string"]);
        const routed = String(route.from) <= new Date(now).toISOString().slice(0, 10);
        expect(listPrice(provider, model, now)?.raw).toBe(routed ? target : entry);
      }
    }
  });
});
