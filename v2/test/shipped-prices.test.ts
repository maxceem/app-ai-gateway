/**
 * The shipped price file, `src/pricing/models.json`, checked as written.
 *
 * The gateway reads only the fields it knows and ignores the rest, so a
 * misspelled rate is never billed, in silence. A rate that is not a number
 * stops the Worker from loading. A price typed per 1K tokens, or in cents, is
 * wrong by three orders of magnitude, and nothing else notices. These checks
 * catch all three before a deploy.
 *
 * Nothing here names a model: providers add, retire and reprice models every
 * day. Each check is a rule over every entry, and fails only when an entry is
 * actually wrong. Ported from v1's `test/shipped-prices.test.ts`.
 */
import { describe, expect, it } from "vitest";
import models from "../src/pricing/models.json";
import { loadPriceFile } from "../src/pricing/prices.ts";
import { UNIT_RATES } from "../src/pricing/units.ts";
import { BUILT_IN_PROVIDERS } from "../src/providers/index.ts";
import { parseServiceModeName } from "../src/usage/service-modes.ts";
import { RATE_FIELDS } from "../src/usage/token-rates.ts";

type Entry = Record<string, unknown>;
type PriceFile = Record<string, Record<string, Entry>>;

const FILE = models as PriceFile;

const UNIT_FIELDS = UNIT_RATES.map((rate) => rate.field);
const TOKEN_FIELDS = RATE_FIELDS.filter((field) => !UNIT_FIELDS.includes(field));
const LONG_FIELDS = TOKEN_FIELDS.filter((field) => field.startsWith("long_"));
/** Rates billed on top of a main unit, never alone (xAI's text messages). */
const ADDITIVE_FIELDS = UNIT_RATES.filter((rate) => rate.additive).map((rate) => rate.field);
const TIME_FIELDS = ["per_second", "per_minute", "per_hour"];

/** Every field an entry may have besides its rates. */
const OTHER_FIELDS = ["kind", "author", "release_date", "retirement_date", "unlisted_since", "long_context_threshold", "modes", "price_changes", "routes_to", "by"];

/** The kinds a model may be. Operations serve models by kind (`modelKinds`). */
const MODEL_KINDS = ["text", "image", "speech", "transcription", "embedding", "realtime", "live", "agent", "video"];

/** A unit rate fits only the kinds of model that bill by it. Token rates fit every kind. */
const SESSIONS = ["transcription", "realtime", "live", "agent", "video"];
const UNIT_KINDS: Record<string, readonly string[]> = {
  per_second: SESSIONS,
  per_minute: SESSIONS,
  per_hour: SESSIONS,
  per_image: ["image"],
  per_megapixel: ["image"],
  per_video: ["video"],
  per_unit: ["image", "video"],
  per_million_characters: ["speech"],
  per_credit: ["speech"],
  per_request: MODEL_KINDS,
  per_text_message: ["realtime", "live", "agent"],
};

/**
 * Where each rate's dollars must fall, both ends exclusive; 0 is allowed too.
 * Per 1M tokens or characters, $3 is `3`: never `0.000003` and never `300`.
 * The unit bands are as wide as a real price could be, and narrow enough that
 * a per-1M figure in a per-unit field, or the other way round, leaves them.
 */
const TOKEN_BAND: readonly [number, number] = [0.001, 1000];
const UNIT_BANDS: Record<string, readonly [number, number]> = {
  per_second: [0.000001, 1],
  per_minute: [0.0001, 10],
  per_hour: [0.001, 100],
  per_image: [0, 10],
  per_megapixel: [0, 10],
  per_video: [0, 100],
  per_unit: [0, 10],
  per_million_characters: [0.001, 1000],
  per_credit: [0.0000001, 1],
  per_request: [0, 10],
  per_text_message: [0, 1],
};

/** Every section a price file may have: a provider type, or a price list an operation or a provider names. */
const SECTIONS = new Set<string>(
  Object.values(BUILT_IN_PROVIDERS).flatMap((provider) => [
    provider.type,
    ...(provider.listedByPrefix ? [provider.listedByPrefix.type] : []),
    ...provider.operations.flatMap((operation) => (operation.priceList ? [operation.priceList] : [])),
  ]),
);

/** Every price key an operation reads, which `by` may price. */
const PRICE_KEYS = new Set<string>(
  Object.values(BUILT_IN_PROVIDERS).flatMap((provider) => provider.operations.flatMap((operation) => (operation.priceKeys ?? []).map((key) => key.name))),
);

function isDay(value: unknown): boolean {
  if (typeof value !== "string" || !/^\d{4}-\d{2}-\d{2}$/.test(value)) return false;
  const day = new Date(`${value}T00:00:00Z`);
  return !Number.isNaN(day.getTime()) && day.toISOString().startsWith(value);
}

function isObject(value: unknown): value is Entry {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** Why a rate is wrong, or null: a number, and inside its band. */
function rateProblem(field: string, value: unknown): string | null {
  if (!RATE_FIELDS.includes(field)) return `${field} is not a rate the gateway bills`;
  if (typeof value !== "number" || !Number.isFinite(value)) return `${field} is not a number`;
  if (value === 0) return null;
  const [min, max] = UNIT_BANDS[field] ?? TOKEN_BAND;
  return value > min && value < max ? null : `${field} $${value} is outside $${min} to $${max}`;
}

/** The unit fields an entry bills by, or the token fields when it has none. */
function billingFields(entry: Entry): readonly string[] {
  const units = UNIT_FIELDS.filter((field) => entry[field] !== undefined);
  return units.length > 0 ? units : TOKEN_FIELDS;
}

/** Every problem with one entry, as text. */
function entryProblems(entry: Entry, models: Record<string, Entry>): string[] {
  const problems: string[] = [];
  const own = billingFields(entry);
  const rates = (where: string, object: Entry, skip: readonly string[]) => {
    for (const [field, value] of Object.entries(object)) {
      if (skip.includes(field)) continue;
      const problem = rateProblem(field, value);
      if (problem) problems.push(`${where}${problem}`);
      // A rate in another unit than the entry's would never bill.
      else if (!own.includes(field) && !ADDITIVE_FIELDS.includes(field)) problems.push(`${where}${field} is not in the entry's unit`);
    }
  };

  for (const [field, value] of Object.entries(entry)) {
    if (RATE_FIELDS.includes(field)) {
      const problem = rateProblem(field, value);
      if (problem) problems.push(problem);
      continue;
    }
    if (!OTHER_FIELDS.includes(field)) problems.push(`${field} is not a field the gateway reads`);
  }

  // What it bills by: tokens in and out, or one main unit (speech may state
  // characters and credits both: the gateway bills the dearer one reported).
  const units = UNIT_FIELDS.filter((field) => entry[field] !== undefined && !ADDITIVE_FIELDS.includes(field));
  const hasTokens = entry.input !== undefined || entry.output !== undefined;
  if (units.length === 0 && (entry.input === undefined || entry.output === undefined)) problems.push("no input and output rates, and no unit rate");
  if (units.length > 0 && hasTokens) problems.push(`token rates beside ${units.join(", ")}`);
  if (units.filter((field) => TIME_FIELDS.includes(field)).length > 1) problems.push("two time rates");
  for (const field of ADDITIVE_FIELDS) {
    if (entry[field] !== undefined && !units.some((unit) => TIME_FIELDS.includes(unit))) problems.push(`${field} without a time rate`);
  }
  if (typeof entry.cached_input === "number" && typeof entry.input === "number" && entry.cached_input > entry.input) {
    problems.push("cached input costs more than input");
  }

  if (typeof entry.kind !== "string" || !MODEL_KINDS.includes(entry.kind)) problems.push(`kind ${String(entry.kind)} is not a model kind`);
  else {
    for (const field of UNIT_FIELDS) {
      if (entry[field] !== undefined && !UNIT_KINDS[field]!.includes(entry.kind)) problems.push(`${field} does not fit a ${entry.kind} model`);
    }
  }
  if (entry.author !== undefined && typeof entry.author !== "string") problems.push("author is not text");
  for (const field of ["release_date", "retirement_date", "unlisted_since"]) {
    if (entry[field] !== undefined && !isDay(entry[field])) problems.push(`${field} is not a day`);
  }
  if (isDay(entry.release_date) && isDay(entry.retirement_date) && (entry.release_date as string) > (entry.retirement_date as string)) {
    problems.push("retires before its release");
  }

  // Long-context rates apply only above a threshold: one without the other bills wrong.
  const longRates = LONG_FIELDS.filter((field) => entry[field] !== undefined);
  const threshold = entry.long_context_threshold;
  if (threshold === undefined && longRates.length > 0) problems.push(`${longRates.join(", ")} without a long_context_threshold`);
  if (threshold !== undefined && !(Number.isInteger(threshold) && (threshold as number) > 0 && longRates.length > 0)) {
    problems.push("long_context_threshold without long-context rates, or not a whole number");
  }

  if (entry.modes !== undefined) {
    if (!isObject(entry.modes)) problems.push("modes is not an object");
    else {
      for (const [name, mode] of Object.entries(entry.modes)) {
        const where = `modes.${name}: `;
        if (name === "standard" || parseServiceModeName(name) === null) problems.push(`${where}not a service mode`);
        if (!isObject(mode)) {
          problems.push(`${where}not an object`);
          continue;
        }
        if (mode.factor !== undefined && !(typeof mode.factor === "number" && mode.factor >= 0.1 && mode.factor <= 10)) {
          problems.push(`${where}factor is not between 0.1 and 10`);
        }
        if (mode.unlisted_since !== undefined && !isDay(mode.unlisted_since)) problems.push(`${where}unlisted_since is not a day`);
        rates(where, mode, ["factor", "unlisted_since"]);
      }
    }
  }

  if (entry.price_changes !== undefined) {
    if (!Array.isArray(entry.price_changes) || entry.price_changes.length === 0) problems.push("price_changes is not a list of changes");
    else {
      let previous = "";
      for (const change of entry.price_changes as unknown[]) {
        if (!isObject(change) || !isDay(change.from) || (change.from as string) <= previous) {
          problems.push("price_changes: each change needs a day, later than the one before");
          continue;
        }
        previous = change.from as string;
        const where = `price_changes ${previous}: `;
        rates(where, change, ["from", "modes", "long_context_threshold"]);
        if (change.modes !== undefined && !isObject(change.modes)) problems.push(`${where}modes is not an object`);
      }
    }
  }

  if (entry.routes_to !== undefined) {
    const route = entry.routes_to;
    if (!isObject(route) || Object.keys(route).sort().join() !== "from,model" || typeof route.model !== "string" || !isDay(route.from)) {
      problems.push("routes_to is not { model, from }");
    } else {
      // Another model of the same provider and kind, not routed on again.
      const target = Object.hasOwn(models, route.model) ? models[route.model] : undefined;
      if (target === undefined || target === entry) problems.push(`routes_to ${route.model}, which the provider's price list does not have`);
      else if (target.routes_to !== undefined || target.kind !== entry.kind) problems.push(`routes_to ${route.model}, which is routed on or of another kind`);
    }
  }

  if (entry.by !== undefined) {
    if (!isObject(entry.by)) problems.push("by is not an object");
    else {
      for (const [key, values] of Object.entries(entry.by)) {
        if (!PRICE_KEYS.has(key)) problems.push(`by.${key}: no operation reads this price key`);
        if (!isObject(values)) {
          problems.push(`by.${key} is not an object`);
          continue;
        }
        for (const [value, priced] of Object.entries(values)) {
          const where = `by.${key}.${value}: `;
          if (!isObject(priced)) {
            problems.push(`${where}not an object`);
            continue;
          }
          const { add, ...replaced } = priced;
          rates(where, replaced, []);
          if (add !== undefined) {
            if (!isObject(add)) problems.push(`${where}add is not an object`);
            else rates(`${where}add.`, add, []);
          }
        }
      }
    }
  }
  return problems;
}

describe("the shipped price file", () => {
  it("loads, as the Worker loads it", () => {
    expect(() => loadPriceFile(FILE)).not.toThrow();
  });

  it("has only sections the gateway prices", () => {
    for (const section of Object.keys(FILE)) expect([section, SECTIONS.has(section)]).toEqual([section, true]);
  });

  it("prices every model with rates the gateway reads, in their unit and band, of a kind that fits", () => {
    for (const [section, entries] of Object.entries(FILE)) {
      for (const [model, entry] of Object.entries(entries)) {
        expect([`${section}/${model}`, entryProblems(entry, entries)]).toEqual([`${section}/${model}`, []]);
      }
    }
  });

  /**
   * The public price list orders models newest first by this day. The prices
   * bot dates every model it adds; a few models added by hand have no date
   * yet, so a date is checked where there is one: a day a model could have
   * been released on, not before the first priced model, and not in the
   * future (a day's slack for a run near midnight UTC).
   */
  it("dates a release only on a day the model could have been released", () => {
    const tomorrow = new Date(Date.now() + 86_400_000).toISOString().slice(0, 10);
    for (const [section, entries] of Object.entries(FILE)) {
      for (const [model, entry] of Object.entries(entries)) {
        const day = entry.release_date;
        if (day === undefined) continue;
        expect([`${section}/${model}`, isDay(day) && (day as string) >= "2020-01-01" && (day as string) <= tomorrow]).toEqual([`${section}/${model}`, true]);
      }
    }
  });

  it("catch the mistakes they are here for", () => {
    const text = { kind: "text", input: 3, output: 15 };
    expect(entryProblems(text, {})).toEqual([]);
    expect(entryProblems({ ...text, cache_wrte: 3.75 }, {})).toEqual(["cache_wrte is not a field the gateway reads"]);
    expect(entryProblems({ ...text, output: "15" }, {})).toEqual(["output is not a number"]);
    expect(entryProblems({ ...text, input: 0.000003 }, {})).toEqual(["input $0.000003 is outside $0.001 to $1000"]);
    expect(entryProblems({ kind: "speech", per_million_characters: 15, per_credit: 0.0002 }, {})).toEqual([]);
    expect(entryProblems({ kind: "realtime", per_minute: 0.08, per_text_message: 0.004 }, {})).toEqual([]);
    expect(entryProblems({ kind: "speech", per_million_characters: 15, per_text_message: 0.004 }, {})).toContain("per_text_message without a time rate");
    expect(entryProblems({ kind: "text", per_video: 0.5 }, {})).toContain("per_video does not fit a text model");
    expect(entryProblems({ kind: "transcription", per_minute: 0.004, by: { redact: { true: { add: { per_hour: 1 } } } } }, {}))
      .toEqual(["by.redact.true: add.per_hour is not in the entry's unit"]);
    expect(entryProblems({ ...text, modes: { turbo: { factor: 2 } } }, {})).toEqual(["modes.turbo: not a service mode"]);
  });
});
