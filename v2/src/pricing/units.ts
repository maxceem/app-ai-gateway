/**
 * Billed units other than tokens, and the rates that price them (plan section
 * 4.2, "Money"; step 4).
 *
 * One table says, for each unit rate a price may carry, which unit it bills
 * and what divides the stored count. Pricing, the save-time checks and the
 * charge's main unit all read it, so a new unit is one row here.
 *
 * Counts are whole numbers. A unit that can be fractional (seconds, fal's
 * billable units, credits) is stored at `MILLI_SCALE`, so 2.7 seconds is 2700.
 * A rate is integer nano-dollars per stated amount: per minute, per image,
 * per million characters. The cost is `count × rate ÷ per`, rounded up once
 * (`costOfRates` in `./tokens.ts`, over `priceUnitsMixed`).
 */
import { MILLI_SCALED_UNITS } from "../ledger/labels.ts";
import { MILLI_SCALE } from "../money.ts";
import { requestMeasuresOf, type ProviderEndpointDeclaration, type Unit } from "../providers/declaration.ts";
import type { UsageObservation } from "../usage/observation.ts";

/** Units stored at `MILLI_SCALE`; every other unit is a plain count. */
const MILLI_UNITS: ReadonlySet<Unit> = new Set<Unit>(MILLI_SCALED_UNITS satisfies readonly Unit[]);

/** The scale a unit's count is stored at: 1000 for a unit that can be fractional, else 1. */
export function unitScale(unit: Unit): number {
  return MILLI_UNITS.has(unit) ? MILLI_SCALE : 1;
}

/** A measure as stored: a whole count at the unit's scale. */
export function scaledCount(unit: Unit, value: number): number {
  const scaled = value * unitScale(unit);
  return Math.ceil(Number(scaled.toPrecision(15)));
}

/**
 * Every kind of model the price list may name (`kind` on an entry). This is
 * the one list: the shipped price file's test and the tools that write the
 * price list read it from here. An operation serves the kinds its
 * `modelKinds` names, or every kind.
 */
export const MODEL_KINDS = ["text", "image", "speech", "transcription", "embedding", "realtime", "live", "agent", "video", "audio", "3d"] as const;

/** A kind of model the price list may name. */
export type ModelKind = (typeof MODEL_KINDS)[number];

/** Whether `value` is a kind of model the price list may name. */
export function isModelKind(value: unknown): value is ModelKind {
  return (MODEL_KINDS as readonly unknown[]).includes(value);
}

/** The kinds a session runs as: each may bill by time. */
const SESSION_KINDS: readonly ModelKind[] = ["transcription", "realtime", "live", "agent", "video"];

export interface UnitRate {
  /** The rate's name in a price (the price file and a customer's rates), in dollars per `amount`. */
  readonly field: string;
  /** The kinds of model it may price. Missing: every kind. Token rates fit every kind. */
  readonly kinds?: readonly ModelKind[];
  /** The units it bills. A time rate bills any time unit. */
  readonly units: readonly Unit[];
  /** How many stored counts one rate amount covers: 60,000 for a rate per minute on milliseconds. */
  readonly per: number;
  /**
   * Billed on top of the usage's main measure, never instead of it: xAI's
   * text messages beside its minutes. A usage that reports this unit is
   * priced only by a price that has the rate (`withAdditions` in `./tokens.ts`).
   */
  readonly additive?: true;
}

const TIME_UNITS: readonly Unit[] = ["audio_seconds", "video_seconds", "session_seconds"];

/**
 * Every unit rate. A price with more than one bills, among the units its
 * usage reports, one the provider reported before one worked out from the
 * request, and among those the dearest (`preferred` in `./tokens.ts`).
 */
export const UNIT_RATES: readonly UnitRate[] = [
  { field: "per_minute", kinds: SESSION_KINDS, units: TIME_UNITS, per: 60 * MILLI_SCALE },
  { field: "per_hour", kinds: SESSION_KINDS, units: TIME_UNITS, per: 3600 * MILLI_SCALE },
  { field: "per_second", kinds: SESSION_KINDS, units: TIME_UNITS, per: MILLI_SCALE },
  { field: "per_image", kinds: ["image"], units: ["images"], per: 1 },
  { field: "per_video", kinds: ["video"], units: ["videos"], per: 1 },
  { field: "per_megapixel", kinds: ["image"], units: ["megapixels"], per: MILLI_SCALE },
  { field: "per_million_characters", kinds: ["speech"], units: ["characters"], per: 1_000_000 },
  { field: "per_credit", kinds: ["speech", "transcription"], units: ["credits"], per: MILLI_SCALE },
  { field: "per_unit", kinds: ["image", "video", "audio", "3d"], units: ["model_units"], per: MILLI_SCALE },
  { field: "per_request", units: ["requests"], per: 1 },
  { field: "per_text_message", kinds: ["realtime", "live", "agent"], units: ["text_messages"], per: 1, additive: true },
];

/** The names of every unit rate. */
export const UNIT_RATE_FIELDS: readonly string[] = UNIT_RATES.map((rate) => rate.field);

/**
 * A sample count: one whole unit, at the unit's scale (1000 for a fractional
 * unit, `unitScale`). A case only asks whether a price can bill it, so a probe
 * never overflows where one real unit would not.
 */
const sample = (unit: Unit): number => unitScale(unit);
const NO_TOKENS = { inputTokens: 0, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 0, noTokens: true } as const;
const SOME_TOKENS = { inputTokens: 1, cachedInputTokens: 0, cacheWriteTokens: 0, outputTokens: 1 } as const;

/** `usage` with the request's own measure beside it, as every meter keeps it (`src/proxy/meter.ts`). */
function withEstimate(usage: UsageObservation, estimate: Unit | readonly Unit[] | undefined): UsageObservation {
  const added = (estimate === undefined ? [] : typeof estimate === "string" ? [estimate] : estimate).filter((unit) => usage.units?.[unit] === undefined);
  if (added.length === 0) return usage;
  return { ...usage, units: { ...usage.units, ...Object.fromEntries(added.map((unit) => [unit, sample(unit)])) }, estimatedUnits: added };
}

/**
 * The usages a meter can produce, as sample observations, grouped into the
 * ways one model's answers can come out. A model's price can bill an
 * declaration in a way when every usage in it gets a price from the one charge
 * function (`priceInServedMode`). Saving and eligibility are worked out by
 * running that function over these cases (`src/pricing/billability.ts`), so
 * they can never disagree with the charge.
 *
 * - Usage in the response: tokens, or one of the units the meter declares its
 *   reader reports (a transcription's duration, an image API's images), or
 *   tokens and that unit together, each a way of its own, since a model
 *   answers in one of them (a reported unit is billed before tokens). Each keeps the
 *   request's measure beside it when the meter declares one, and an answer
 *   that reports nothing bills that measure alone (OpenAI's plain speech).
 * - A response header: one way, since the same model's answers can come any
 *   of its ways: the header present (beside the request's estimate and the
 *   body's measures), the header alone and the body alone where the meter
 *   reads the body, and the header missing (the estimate alone).
 * - A request measure: its unit, worked out from the request.
 * - A request count: one request, exact.
 * - Connection time: session seconds, with any measure the meter bills on
 *   top (`units`: xAI's text messages).
 * - A session's provider events: tokens, or session seconds.
 */
export function meterCases(declaration: ProviderEndpointDeclaration): readonly (readonly UsageObservation[])[] {
  const { meter } = declaration;
  const reported = (unit: Unit): UsageObservation => ({ ...NO_TOKENS, units: { [unit]: sample(unit) } });
  switch (meter.kind) {
    case "response_json": {
      const estimate = meter.requestMeasure?.unit;
      const units = meter.units ?? [];
      const ways: UsageObservation[][] = [
        [withEstimate(SOME_TOKENS, estimate)],
        ...units.map((unit) => [withEstimate(reported(unit), estimate)]),
        ...units.map((unit) => [withEstimate({ ...SOME_TOKENS, units: { [unit]: sample(unit) } }, estimate)]),
      ];
      // No usage at all, from an answer with no report (`costOnly`), or one that reports none besides the request's own measure.
      const unreported = estimate !== undefined || meter.costOnly === true ? [withEstimate(NO_TOKENS, estimate)] : null;
      if (unreported === null) return ways;
      // On a custom provider's path, any model's answer may come with no usage, beside the way it reports:
      // each way then holds that answer too (`pricedEveryWay`).
      if (declaration.pricedEveryWay === true) return ways.map((way) => [...way, ...unreported]);
      ways.push(unreported);
      return ways;
    }
    case "response_header": {
      const measures = requestMeasuresOf(meter);
      const estimate = measures.length === 0 ? undefined : measures.map((measure) => measure.unit);
      if (meter.headerRole === "cross_check") {
        // The request's measure bills, exactly, with the header beside it
        // when it comes; without the header, the measure alone.
        const exact = { ...NO_TOKENS, units: Object.fromEntries(measures.map((measure) => [measure.unit, sample(measure.unit)])) };
        // A header in the measure's own unit is only compared with it, never kept (Deepgram's `dg-char-count`).
        const sameUnit = Object.hasOwn(exact.units, meter.unit);
        const way: UsageObservation[] = sameUnit ? [exact] : [{ ...exact, units: { [meter.unit]: sample(meter.unit), ...exact.units }, secondaryUnits: [meter.unit] }, exact];
        // A request whose measure is in doubt: every unit an estimate, the dearest billed.
        if (meter.inDoubtWhen !== undefined) {
          const both = { ...exact, units: { [meter.unit]: sample(meter.unit), ...exact.units } };
          if (!sameUnit) way.push({ ...both, estimatedUnits: Object.keys(both.units) as Unit[] });
          way.push({ ...exact, estimatedUnits: Object.keys(exact.units) as Unit[] });
        }
        return [way];
      }
      const body = Object.fromEntries((meter.body?.units ?? []).map((unit) => [unit, sample(unit)]));
      const header = { [meter.unit]: sample(meter.unit) };
      const secondary = meter.body === undefined ? {} : { secondaryUnits: meter.body.units };
      // One way, since the same model's answers can come any of these ways:
      // the header, beside the body's measures where the meter reads them;
      // the header alone; the body alone; and, with an estimate, neither,
      // where the request's estimate bills.
      const way: UsageObservation[] = [withEstimate({ ...NO_TOKENS, ...secondary, units: { ...header, ...body } }, estimate)];
      if (meter.body !== undefined) {
        way.push(withEstimate({ ...NO_TOKENS, units: header }, estimate));
        way.push(withEstimate({ ...NO_TOKENS, ...secondary, units: body }, estimate));
      }
      if (estimate !== undefined) way.push({ ...withEstimate(NO_TOKENS, estimate), reportMissing: true });
      return [way];
    }
    case "request_measure":
      return [[withEstimate(NO_TOKENS, meter.unit)]];
    case "request_count":
      return [[{ ...NO_TOKENS, units: { requests: 1 } }]];
    case "wall_clock":
      return [[{ ...NO_TOKENS, units: { session_seconds: sample("session_seconds"), ...Object.fromEntries((meter.units ?? []).map((unit) => [unit, sample(unit)])) } }]];
    case "provider_event":
      // A session billed by units its adapter counts (ElevenLabs' characters): those, together.
      if (meter.units !== undefined) return [[{ ...NO_TOKENS, units: Object.fromEntries(meter.units.map((unit) => [unit, sample(unit)])) }]];
      return meter.tokensOnly === true ? [[SOME_TOKENS]] : [[SOME_TOKENS], [reported("session_seconds")]];
  }
}
