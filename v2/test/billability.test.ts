/**
 * The one place that decides whether a model can be billed, and the one rule
 * for what a save judges. Each case here was once a separate patch (3a-1 S7,
 * 3a-2 S1, 3b F2, A1, A2, A3).
 */
import { describe, expect, it } from "vitest";
import { listedJudgement } from "./listed-model.ts";
import { changesAgainst, type StoredEntries } from "../src/admin/apps.ts";
import type { AppConfig } from "../src/contracts/app-config.ts";
import { billing, priceSources, rewriteTargetBillable, type PriceSources } from "../src/pricing/billability.ts";
import type { CustomerRates } from "../src/pricing/prices.ts";
import { BUILT_IN_PROVIDERS, builtInProvider } from "../src/providers/index.ts";
import { declared } from "./declarations.ts";

const openai = priceSources({ type: "openai", rates: null });
const xai = priceSources({ type: "xai", rates: null });
const chat = declared("openai", "POST /v1/chat/completions");
const transcription = declared("openai", "POST /v1/audio/transcriptions");
const xaiChat = declared("xai", "POST /v1/chat/completions");
const xaiMessages = declared("xai", "POST /v1/messages");

describe("billing", () => {
  it("bills a model at its price when the price is in a unit the operation measures", () => {
    const bill = billing(chat, openai, "gpt-4o-mini");
    expect(bill.problem).toBeNull();
    expect(bill.price?.source).toBe("list_rate");
  });

  it("says why when it cannot: no price, or a price in another unit", () => {
    expect(billing(chat, openai, "no-such-model").problem).toBe("no_price");
    expect(billing(chat, openai, "whisper-1").problem).toBe("wrong_unit");
    expect(billing(transcription, openai, "whisper-1").problem).toBeNull();
  });

  it("prefers the connection's own rate", () => {
    const own = priceSources({ type: "openai", rates_json: JSON.stringify({ "house-model": { input: 1_000, output: 2_000 } }) });
    expect(billing(chat, own, "house-model").price?.source).toBe("customer_rate");
  });

  it("bills any model an operation that reports its own cost serves", () => {
    const bill = billing(xaiChat, xai, "no-such-model");
    expect(bill).toEqual({ price: null, reportsCost: true, problem: null });
  });

  it("needs a price in a service mode asked about, unless the provider reports the cost (3b A3)", () => {
    expect(billing(chat, openai, "gpt-4o-mini", { tier: "priority", region: "global" }).problem).toBe("no_mode_price");
    expect(billing(chat, openai, "gpt-4o-mini", { tier: "fast", region: "global" }).problem).toBeNull();
    expect(billing(chat, openai, "gpt-4o-mini", { tier: "standard", region: "global" }).problem).toBeNull();
    expect(billing(xaiChat, xai, "grok-4.6", { tier: "priority", region: "global" }).problem).toBeNull();
  });
});

describe("the listed-model rule", () => {
  it("lets a priced model be listed when one enabled operation can bill it (3a-2 S1)", () => {
    expect(listedJudgement([chat, transcription], openai, "whisper-1")).toBeNull();
    expect(listedJudgement([chat, transcription], openai, "gpt-4o-mini")).toBeNull();
    expect(listedJudgement([chat], openai, "whisper-1")).toEqual({});
  });

  it("needs an unpriced model to be billable on every enabled operation (3a-1 S7)", () => {
    expect(listedJudgement([xaiChat], xai, "no-such-model")).toBeNull();
    expect(listedJudgement([xaiChat, xaiMessages], xai, "no-such-model")).toEqual({ provider_endpoint: "POST /v1/messages" });
  });

  it("allows anything when no operation is enabled", () => {
    expect(listedJudgement([], openai, "no-such-model")).toBeNull();
  });
});

/** A connection's price sources with rates read by `rates`, listed as its own type. */
function sources(type: string, rates: () => CustomerRates | null): PriceSources {
  return { type, rates, listedAs: (model) => ({ type, model }) };
}

describe("rewriteTargetBillable", () => {
  const types = Object.keys(BUILT_IN_PROVIDERS);
  /** A connection of `type` with its built-in declarations and rates read by `rates`. */
  const connection = (type: string, rates: () => CustomerRates | null) => ({ sources: sources(type, rates), declarations: builtInProvider(type)?.endpoints ?? [] });

  it("accepts a target with any price source on the account", () => {
    expect(rewriteTargetBillable("gpt-4o-mini", [], types)).toBe(true);
    expect(rewriteTargetBillable("house-model", [connection("openai", () => ({ "house-model": { input: 1, output: 1 } }))], types)).toBe(true);
    expect(rewriteTargetBillable("no-such-model", [connection("openai", () => null)], types)).toBe(false);
  });

  it("never reads a connection's rates when the catalog alone allows the target", () => {
    const unreadable = connection("openai", () => { throw new SyntaxError("bad rates"); });
    expect(rewriteTargetBillable("gpt-4o-mini", [unreadable], types)).toBe(true);
  });

  it("never reads a cost-reporting connection's rates: its provider bills the target itself", () => {
    let called = 0;
    const unreadable = connection("openrouter", () => { called += 1; throw new SyntaxError("bad rates"); });
    expect(rewriteTargetBillable("not-in-any-catalog", [unreadable], types)).toBe(true);
    expect(called).toBe(0);
  });

  it("accepts a target a cost-reporting connection could serve (3b A2)", () => {
    expect(rewriteTargetBillable("openrouter/auto", [connection("openrouter", () => null)], types)).toBe(true);
  });
});

describe("changesAgainst", () => {
  const config = (routing: Record<string, unknown>, rewrites?: Record<string, string>, customEndpoints?: Record<string, unknown>) =>
    ({ routing: { providers: routing, ...(rewrites ? { model_rewrites: rewrites } : {}) }, ...(customEndpoints ? { custom_endpoints: customEndpoints } : {}) }) as unknown as AppConfig;
  const stored: StoredEntries = {
    providers: { main: { provider_endpoints: ["POST /v1/chat/completions"], models: ["house"] } },
    rewrites: { house: "gpt-4o-mini" },
    customEndpoints: { quick: { provider: "main", provider_endpoint: "POST /v1/chat/completions", model: "gpt-4o-mini" } },
  };

  it("judges nothing that is stored unchanged, so a price gone since never blocks a rename (3b F2, A1)", () => {
    const changes = changesAgainst(stored, config(
      { main: { models: ["house"], provider_endpoints: ["POST /v1/chat/completions"] } },
      { house: "gpt-4o-mini" },
      { quick: { model: "gpt-4o-mini", provider_endpoint: "POST /v1/chat/completions", provider: "main" } },
    ));
    expect(changes.routing("main")).toBe(false);
    expect(changes.rewrite("house")).toBe(false);
    expect(changes.customEndpoint("quick")).toBe(false);
  });

  it("judges what is new or changed", () => {
    const changes = changesAgainst(stored, config(
      { main: { provider_endpoints: ["POST /v1/chat/completions"], models: ["house", "other"] }, extra: { provider_endpoints: ["POST /v1/chat/completions"] } },
      { house: "gpt-4.1" },
    ));
    expect(changes.routing("main")).toBe(true);
    expect(changes.routing("extra")).toBe(true);
    expect(changes.rewrite("house")).toBe(true);
    expect(changes.rewrite("other")).toBe(false);
  });

  it("compares a route once, however many models it lists", () => {
    let reads = 0;
    const route = { provider_endpoints: ["POST /v1/chat/completions"], get models() { reads += 1; return ["house"]; } };
    const changes = changesAgainst({ providers: { main: route }, rewrites: {}, customEndpoints: {} }, config({ main: { provider_endpoints: ["POST /v1/chat/completions"], models: ["house"] } }));
    for (let index = 0; index < 5; index += 1) expect(changes.routing("main")).toBe(false);
    expect(reads).toBe(1);
  });

  it("calls a new entry changed without comparing it, however deep it is", () => {
    let deep: unknown = [];
    for (let level = 0; level < 4_000; level += 1) deep = [deep];
    const changes = changesAgainst({ providers: {}, rewrites: {}, customEndpoints: {} }, config({}, undefined, { fresh: { params: { nested: deep } } }));
    expect(changes.customEndpoint("fresh")).toBe(true);
  });

  it("judges everything on create", () => {
    const changes = changesAgainst({ providers: {}, rewrites: {}, customEndpoints: {} }, config({ main: { provider_endpoints: [] } }, { a: "b" }, { p: {} }));
    expect(changes.routing("main")).toBe(true);
    expect(changes.rewrite("a")).toBe(true);
    expect(changes.customEndpoint("p")).toBe(true);
  });
});

describe("one place decides", () => {
  // Every source file, as text, read when the test is built.
  const sources = (import.meta as ImportMeta & {
    glob<T>(pattern: string, options: { query: string; import: string; eager: true }): Record<string, T>;
  }).glob<string>("../src/**/*.ts", { query: "?raw", import: "default", eager: true });
  const DECIDERS = ["resolvePrice", "reportsCost", "listPrice", "priceInMode", "customerPrice", "PRICE_LIST"];
  const ALLOWED = new Set(["../src/pricing/billability.ts", "../src/pricing/tokens.ts", "../src/pricing/prices.ts"]);

  it("no file but billability.ts reads the price list or a connection's rates to decide billing", () => {
    const offenders: string[] = [];
    for (const [file, text] of Object.entries(sources)) {
      if (ALLOWED.has(file)) continue;
      for (const statement of text.matchAll(/import\s+(?!type\b)\{([^}]*)\}\s+from\s+"[^"]*pricing\/prices\.ts"/gu)) {
        const names = statement[1]!.split(",").map((name) => name.trim().replace(/^type\s+/u, "").split(/\s+as\s+/u)[0]!);
        for (const name of names) if (DECIDERS.includes(name)) offenders.push(`${file}: ${name}`);
      }
      if (/import\s+\*\s+as\s+\w+\s+from\s+"[^"]*pricing\/prices\.ts"/u.test(text)) offenders.push(`${file}: namespace import`);
    }
    expect(sources["../src/pricing/billability.ts"]).toBeDefined();
    expect(offenders).toEqual([]);
  });

  it("reads a connection's rates once, and only when asked", () => {
    let reads = 0;
    const row = { type: "openai", get rates_json() { reads += 1; return JSON.stringify({ "house-model": { input: 1, output: 1 } }); } };
    const lazy = priceSources(row);
    expect(reads).toBe(0);
    expect(lazy.rates()).toEqual({ "house-model": { input: 1, output: 1 } });
    expect(lazy.rates()).toEqual({ "house-model": { input: 1, output: 1 } });
    expect(reads).toBe(1);
    expect(() => priceSources({ type: "openai", rates_json: "{not json" }).rates()).toThrow(SyntaxError);
  });
});
