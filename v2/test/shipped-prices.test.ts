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
import { keyCandidates, loadPriceFile, priceInMode, type ModelPrice } from "../src/pricing/prices.ts";
import { UNIT_RATES } from "../src/pricing/units.ts";
import { BUILT_IN_PROVIDERS } from "../src/providers/index.ts";
import { hasPrefix } from "../src/providers/listing.ts";
import type { ProviderEndpointDeclaration } from "../src/providers/declaration.ts";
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

/** The kinds a model may be. An operation serves the kinds its `modelKinds` names, or every kind. */
const MODEL_KINDS = ["text", "image", "speech", "transcription", "embedding", "realtime", "live", "agent", "video", "audio", "3d"];

/** A unit rate fits only the kinds of model that bill by it. Token rates fit every kind. */
const SESSIONS = ["transcription", "realtime", "live", "agent", "video"];
const UNIT_KINDS: Record<string, readonly string[]> = {
  per_second: SESSIONS,
  per_minute: SESSIONS,
  per_hour: SESSIONS,
  per_image: ["image"],
  per_megapixel: ["image"],
  per_video: ["video"],
  // fal bills every kind of media it makes in units of its own.
  per_unit: ["image", "video", "audio", "3d"],
  per_million_characters: ["speech"],
  // Text to speech, and transcription that reports credits (ElevenLabs' Scribe).
  per_credit: ["speech", "transcription"],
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

/**
 * The operations that read each section of the price file, as the gateway
 * looks a price up (`listedAs`, `priceList`): an operation reads its own
 * section when it names one; one serving only ids with a prefix (ElevenLabs'
 * agents) reads the one entry they are all listed as; any other reads its
 * provider's section and the ones its model namespaces point at (Vercel's
 * `openai/`). These are every section a price file may have.
 */
const READERS = new Map<string, ProviderEndpointDeclaration[]>();
/** A section whose every id is listed as one entry: the one model it may have. */
const ONE_MODEL = new Map<string, string>();
for (const provider of Object.values(BUILT_IN_PROVIDERS)) {
  const byPrefix = provider.listedByPrefix;
  if (byPrefix !== undefined) ONE_MODEL.set(byPrefix.type, byPrefix.model);
  for (const operation of provider.endpoints) {
    const sections =
      operation.priceList !== undefined
        ? [operation.priceList]
        : operation.modelPrefix !== undefined && byPrefix !== undefined
          ? [byPrefix.type]
          : [provider.type, ...Object.values(provider.modelNamespaces ?? {})];
    for (const section of sections) READERS.set(section, [...(READERS.get(section) ?? []), operation]);
  }
}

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

/**
 * Why a price, as billed, cannot be: tokens in and out, or one main unit
 * (speech may state characters and credits both, and transcription credits
 * beside time: the gateway bills the dearer one reported), each unit of a kind
 * that bills by it.
 */
function shapeProblems(rates: Entry, kind: string, where: string): string[] {
  const problems: string[] = [];
  const units = UNIT_FIELDS.filter((field) => rates[field] !== undefined && !ADDITIVE_FIELDS.includes(field));
  const tokens = TOKEN_FIELDS.filter((field) => rates[field] !== undefined);
  if (units.length === 0 && (rates.input === undefined || rates.output === undefined)) problems.push(`${where}no input and output rates, and no unit rate`);
  if (units.length > 0 && tokens.length > 0) problems.push(`${where}${tokens.join(", ")} beside ${units.join(", ")}`);
  if (units.filter((field) => TIME_FIELDS.includes(field)).length > 1) problems.push(`${where}two time rates`);
  for (const field of ADDITIVE_FIELDS) {
    if (rates[field] !== undefined && !units.some((unit) => TIME_FIELDS.includes(unit))) problems.push(`${where}${field} without a time rate`);
  }
  if (typeof rates.cached_input === "number" && typeof rates.input === "number" && rates.cached_input > rates.input) {
    problems.push(`${where}cached input costs more than input`);
  }
  for (const field of UNIT_FIELDS) {
    if (rates[field] !== undefined && !UNIT_KINDS[field]!.includes(kind)) problems.push(`${where}${field} does not fit a ${kind} model`);
  }
  return problems;
}

/** Every problem with one service mode's entry, `modes.<name>`, now or scheduled. */
function modesProblems(modes: unknown, where: string): string[] {
  if (!isObject(modes)) return [`${where}modes is not an object`];
  const problems: string[] = [];
  for (const [name, mode] of Object.entries(modes)) {
    const at = `${where}modes.${name}: `;
    if (name === "standard" || parseServiceModeName(name) === null) problems.push(`${at}not a service mode`);
    if (!isObject(mode)) {
      problems.push(`${at}not an object`);
      continue;
    }
    for (const [field, value] of Object.entries(mode)) {
      if (RATE_FIELDS.includes(field)) {
        const problem = rateProblem(field, value);
        if (problem) problems.push(`${at}${problem}`);
      } else if (field !== "factor" && field !== "unlisted_since") problems.push(`${at}${field} is not a field the gateway reads`);
    }
    if (mode.factor !== undefined && !(typeof mode.factor === "number" && mode.factor >= 0.1 && mode.factor <= 10)) {
      problems.push(`${at}factor is not between 0.1 and 10`);
    }
    if (mode.unlisted_since !== undefined && !isDay(mode.unlisted_since)) problems.push(`${at}unlisted_since is not a day`);
  }
  return problems;
}

/**
 * Every problem with one entry, as text. `section` names its section of the
 * price file, whose operations decide the kinds and price keys it may have.
 */
function entryProblems(entry: Entry, models: Record<string, Entry>, section?: string): string[] {
  const problems: string[] = [];
  const readers = section === undefined ? undefined : (READERS.get(section) ?? []);

  for (const [field, value] of Object.entries(entry)) {
    if (RATE_FIELDS.includes(field)) {
      const problem = rateProblem(field, value);
      if (problem) problems.push(problem);
      continue;
    }
    if (!OTHER_FIELDS.includes(field)) problems.push(`${field} is not a field the gateway reads`);
  }

  // The operations that serve this model: those reading its section that admit its kind.
  const kind = typeof entry.kind === "string" && MODEL_KINDS.includes(entry.kind) ? entry.kind : undefined;
  const serving = readers?.filter((operation) => kind === undefined || operation.modelKinds === undefined || operation.modelKinds.includes(kind));
  if (kind === undefined) problems.push(`kind ${String(entry.kind)} is not a model kind`);
  else if (serving !== undefined && serving.length === 0) problems.push(`no operation reading ${section} serves the kind ${kind}`);

  if (entry.author !== undefined && typeof entry.author !== "string") problems.push("author is not text");
  for (const field of ["release_date", "retirement_date", "unlisted_since"]) {
    if (entry[field] !== undefined && !isDay(entry[field])) problems.push(`${field} is not a day`);
  }
  if (isDay(entry.release_date) && isDay(entry.retirement_date) && (entry.release_date as string) > (entry.retirement_date as string)) {
    problems.push("retires before its release");
  }

  // Long-context rates apply only above a threshold: one without the other bills wrong.
  const longProblems = (rates: Entry, threshold: unknown, where: string) => {
    const longRates = LONG_FIELDS.filter((field) => rates[field] !== undefined);
    if (threshold === undefined && longRates.length > 0) problems.push(`${where}${longRates.join(", ")} without a long_context_threshold`);
    if (threshold !== undefined && !(Number.isInteger(threshold) && (threshold as number) > 0 && longRates.length > 0)) {
      problems.push(`${where}long_context_threshold without long-context rates, or not a whole number`);
    }
  };

  // Every price the entry bills at, as the gateway works it out from the
  // loaded entry: its own rates, which bill when no key value is known and
  // floor an estimate, and each combination of price key values, surcharges
  // added (`keyCandidates`), each in every mode it lists (`priceInMode`).
  const billed = (priced: Entry, where: string) => {
    if (kind === undefined) return;
    let price: ModelPrice | undefined;
    try {
      price = loadPriceFile({ [section ?? "test"]: { model: priced } }).get(section ?? "test")?.get("model");
    } catch (error) {
      // A rate that is not a number is reported above already.
      if (problems.length === 0) problems.push(`${where}${(error as Error).message}`);
      return;
    }
    if (price === undefined) return;
    const modes = ["standard", ...Object.keys(isObject(priced.modes) ? priced.modes : {})];
    for (const { values, price: candidate } of [{ values: {}, price }, ...keyCandidates(price).candidates]) {
      for (const name of modes) {
        const mode = parseServiceModeName(name);
        const inMode = mode === null ? undefined : priceInMode(candidate, mode);
        if (inMode === undefined) continue;
        const at = `${where}${name === "standard" ? "" : `modes.${name}: `}${Object.entries(values).map(([key, value]) => `by.${key}.${value}: `).join("")}`;
        problems.push(...shapeProblems(inMode.rates as Entry, kind, at));
        longProblems(inMode.rates as Entry, priced.long_context_threshold, at);
      }
    }
  };
  if (entry.modes !== undefined) problems.push(...modesProblems(entry.modes, ""));
  billed(entry, "");

  if (entry.price_changes !== undefined) {
    if (!Array.isArray(entry.price_changes) || entry.price_changes.length === 0) problems.push("price_changes is not a list of changes");
    else {
      let previous = "";
      // The entry as it will be from each change on: the change's rates and
      // threshold replace the entry's, its modes replace theirs whole by name.
      const { price_changes: _changes, ...now } = entry;
      let scheduled: Entry = now;
      for (const change of entry.price_changes as unknown[]) {
        if (!isObject(change) || !isDay(change.from) || (change.from as string) <= previous) {
          problems.push("price_changes: each change needs a day, later than the one before");
          continue;
        }
        previous = change.from as string;
        const where = `price_changes ${previous}: `;
        // A change replaces the rates it names, from its day on.
        for (const [field, value] of Object.entries(change)) {
          if (RATE_FIELDS.includes(field)) {
            const problem = rateProblem(field, value);
            if (problem) problems.push(`${where}${problem}`);
          } else if (!["from", "modes", "long_context_threshold"].includes(field)) problems.push(`${where}${field} is not a field the gateway reads`);
        }
        if (change.modes !== undefined) problems.push(...modesProblems(change.modes, where));
        const { from: _from, modes, ...rest } = change;
        scheduled = { ...scheduled, ...rest, ...(isObject(modes) ? { modes: { ...(isObject(scheduled.modes) ? scheduled.modes : {}), ...modes } } : {}) };
        billed(scheduled, where);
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
      // A key no operation serving the model reads is never known, so every value would bill as an estimate.
      const keys = new Set((serving ?? Object.values(BUILT_IN_PROVIDERS).flatMap((provider) => provider.endpoints)).flatMap((operation) => (operation.priceKeys ?? []).map((key) => key.name)));
      for (const [key, values] of Object.entries(entry.by)) {
        if (!keys.has(key)) problems.push(`by.${key}: no operation serving this model reads this price key`);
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
          // Each rate here; what they bill together is checked above (`billed`).
          const { add, ...replaced } = priced;
          for (const [field, rate] of Object.entries(replaced)) {
            const problem = rateProblem(field, rate);
            if (problem) problems.push(`${where}${problem}`);
          }
          if (add !== undefined && !isObject(add)) problems.push(`${where}add is not an object`);
          else if (add !== undefined) {
            for (const [field, rate] of Object.entries(add)) {
              const problem = rateProblem(field, rate);
              if (problem) problems.push(`${where}add.${problem}`);
            }
          }
        }
      }
    }
  }
  // Each price key combination and mode reports the same mistake again: once is enough.
  return [...new Set(problems)];
}

describe("the shipped price file", () => {
  it("loads, as the Worker loads it", () => {
    expect(() => loadPriceFile(FILE)).not.toThrow();
  });

  it("has only sections the gateway prices", () => {
    for (const section of Object.keys(FILE)) expect([section, READERS.has(section)]).toEqual([section, true]);
    // A section every id is listed as one entry of has that entry only.
    for (const [section, model] of ONE_MODEL) expect([section, Object.keys(FILE[section] ?? {})]).toEqual([section, [model]]);
  });

  it("prices each model family once, by its own entry, and never hides an entry behind a family", () => {
    for (const provider of Object.values(BUILT_IN_PROVIDERS)) {
      const families = provider.modelFamilies ?? [];
      const section = FILE[provider.type] ?? {};
      // A family's prefix is never the start of a listed model: that entry would never bill.
      for (const model of Object.keys(section)) {
        expect([provider.type, model, families.filter((family) => hasPrefix(model, family.prefix)).map((family) => family.prefix)]).toEqual([provider.type, model, []]);
      }
      // Every family has its entry, and no two families share a prefix.
      for (const family of families) expect([provider.type, family.model, Object.hasOwn(section, family.model)]).toEqual([provider.type, family.model, true]);
      expect(new Set(families.map((family) => family.prefix)).size).toBe(families.length);
    }
  });

  it("prices every model with rates the gateway reads, in their unit and band, of a kind that fits", () => {
    for (const [section, entries] of Object.entries(FILE)) {
      for (const [model, entry] of Object.entries(entries)) {
        expect([`${section}/${model}`, entryProblems(entry, entries, section)]).toEqual([`${section}/${model}`, []]);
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
    expect(entryProblems({ kind: "transcription", per_credit: 0.0001, per_hour: 0.2 }, {}, "elevenlabs")).toEqual([]);
    expect(entryProblems({ kind: "speech", per_million_characters: 15, per_text_message: 0.004 }, {})).toContain("per_text_message without a time rate");
    expect(entryProblems({ kind: "text", per_video: 0.5 }, {})).toContain("per_video does not fit a text model");
    expect(entryProblems({ kind: "transcription", per_minute: 0.004, by: { redact: { true: { add: { per_hour: 1 } } } } }, {}))
      .toEqual(["Price file: test/model.by.redact.true.add.per_hour adds to a rate the model does not state"]);
    expect(entryProblems({ ...text, modes: { turbo: { factor: 2 } } }, {})).toEqual(["modes.turbo: not a service mode"]);
    // Only a token rate on a time price, a mode's rate in another unit, or a scheduled mode's typo.
    expect(entryProblems({ kind: "transcription", per_minute: 0.004, cached_input: 1 }, {})).toEqual(["cached_input beside per_minute"]);
    expect(entryProblems({ kind: "speech", per_million_characters: 15, modes: { flex: { per_credit: 0.0002 } } }, {})).toEqual([]);
    expect(entryProblems({ ...text, price_changes: [{ from: "2027-01-01", modes: { flex: { factro: 0.5 } } }] }, {}))
      .toEqual(["price_changes 2027-01-01: modes.flex: factro is not a field the gateway reads"]);
    // A key or kind no operation reading the section has.
    expect(entryProblems({ kind: "text", input: 1, output: 2 }, {}, "deepgram-streaming")).toContain("no operation reading deepgram-streaming serves the kind text");
    expect(entryProblems({ kind: "image", per_image: 0.04, by: { redact: { true: { add: { per_image: 0.01 } } } } }, {}, "openai"))
      .toEqual(["by.redact: no operation serving this model reads this price key"]);
    // Only the agents' own section serves an agent.
    expect(entryProblems({ kind: "agent", per_minute: 0.1 }, {}, "elevenlabs")).toContain("no operation reading elevenlabs serves the kind agent");
    // A mode's factor scales the rates it does not state.
    expect(entryProblems({ ...text, input: 4, cached_input: 0.4, modes: { flex: { factor: 0.5, cached_input: 3 } } }, {})).toEqual(["modes.flex: cached input costs more than input"]);
    // A scheduled mode's long rate needs a threshold, and a scheduled base price must suit the modes it keeps.
    expect(entryProblems({ ...text, price_changes: [{ from: "2027-01-01", modes: { flex: { factor: 0.5, long_input: 6 } } }] }, {}))
      .toEqual(["price_changes 2027-01-01: modes.flex: long_input without a long_context_threshold"]);
    expect(entryProblems({ ...text, cached_input: 0.3, modes: { flex: { factor: 0.5, cached_input: 1 } }, price_changes: [{ from: "2027-01-01", input: 1 }] }, {}))
      .toEqual(["price_changes 2027-01-01: modes.flex: cached input costs more than input"]);
    // A surcharge adds to what a value left: a per-hour value with a per-minute surcharge bills two time rates.
    expect(entryProblems({ kind: "transcription", per_minute: 0.004, by: { redact: { true: { per_hour: 0.3, add: { per_minute: 0.002 } } } } }, {}, "deepgram"))
      .toEqual(["by.redact.true: two time rates"]);
    // Across keys too: one key's per-hour value with another's per-minute surcharge.
    expect(entryProblems({ kind: "transcription", per_minute: 0.004, by: { language: { multi: { per_hour: 0.3 } }, redact: { true: { add: { per_minute: 0.002 } } } } }, {}, "deepgram"))
      .toContain("by.language.multi: by.redact.true: two time rates");
    // The entry's own rates bill when no key value is known, so they must stand on their own.
    expect(entryProblems({ kind: "transcription", by: { language: { en: { per_minute: 0.004 }, "*": { per_minute: 0.005 } } } }, {}, "deepgram"))
      .toEqual(["no input and output rates, and no unit rate"]);
    // Rates are compared as billed: $0.10 at 0.7 bills what $0.07 does.
    expect(entryProblems({ ...text, input: 0.1, modes: { flex: { factor: 0.7, cached_input: 0.07 } } }, {})).toEqual([]);
    // A key value priced in another unit replaces the base's unit.
    expect(entryProblems({ kind: "transcription", per_minute: 0.004, by: { language: { multi: { per_hour: 0.3 } } } }, {}, "deepgram")).toEqual([]);
  });
});
