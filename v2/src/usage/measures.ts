/**
 * A usage as a charge's measures (D7), and back.
 *
 * Token buckets keep their own columns too. The measures add what a token
 * count alone cannot price again: each modality's share of a side, each
 * variant's share of a bucket, the service mode that served the request when
 * it is not standard, the counts in other units (an audio length, images,
 * characters, credits, ...) and the price key values the request named. So the sweep can price an
 * `unresolved` charge later exactly as the request would have been.
 */
import { UNITS, type Unit } from "../providers/operation.ts";
import type { Modality, ModalityCounts, TokenVariants, UsageObservation } from "./observation.ts";
import { isStandardMode, parseServiceModeName, serviceModeName, STANDARD_MODE, type ServiceMode } from "./service-modes.ts";
import { VARIANTS } from "./token-rates.ts";

const SIDES = ["input", "output"] as const;
const COUNTED = ["image", "audio", "video", "unknown"] as const;

/**
 * Why a charge is an estimate, besides its usage itself (a header's missing
 * report, units worked out from the request):
 *
 * - `service_mode`: the request or the response named a mode value the
 *   gateway does not know;
 * - `served_model`: the answer did not name the model that served it, or
 *   named one the billed model is not;
 * - `unpriced_option`: an option billed on top at a price the gateway lacks;
 * - `final_event_unread`: the answer was cut, its usage read early;
 * - `measure_worked_out`: the reader worked its measure out;
 * - `cost_not_reported`: an answer that should carry the provider's own cost
 *   (`providerCost`) came without it, so its usage was priced at our rates,
 *   which may leave out what the provider adds, such as a tool's fee;
 * - `cost_rounded`: the provider's figure, rounded coarser than the call
 *   costs, was below what our price says its usage costs, which was charged.
 */
export const ESTIMATE_REASONS = ["service_mode", "served_model", "unpriced_option", "final_event_unread", "measure_worked_out", "cost_not_reported", "cost_rounded"] as const;
export type EstimateReason = (typeof ESTIMATE_REASONS)[number];

/**
 * The keys a call has always stored a reported audio length and image count
 * under, beside the `units_<unit>` keys of every other count. A count worked
 * out from the request, and any count a live session's slice holds, is
 * stored as `units_<unit>`. Both read back the same (`usageFromMeasures`).
 * Calls keep these keys, so a deployment rolled back to an earlier release
 * reads the rows a later one wrote as it wrote them itself.
 */
const CALL_KEYS: Readonly<Partial<Record<Unit, string>>> = { audio_seconds: "audio_ms", images: "images" };

/**
 * How a usage's counts are stored: `call` for an attempt's charge, which
 * keeps a reported audio length and image count under `CALL_KEYS`, and
 * `units` for a live session's slices, which keep every count as
 * `units_<unit>`.
 */
export type MeasureKeys = "call" | "units";

/**
 * `reasons`: why any price of it is an estimate (`ESTIMATE_REASONS`). Kept as
 * `estimate_reasons`, so a later pricing is marked the same way; a mode the
 * gateway does not know is kept as `service_mode_unknown` too. `keys`: how its
 * counts are stored (`MeasureKeys`).
 */
export function usageMeasures(
  usage: UsageObservation,
  mode: ServiceMode,
  reasons: readonly EstimateReason[] = [],
  keys: MeasureKeys = "call",
): Record<string, number | string> {
  const measures: Record<string, number | string> = {
    input_tokens: usage.inputTokens,
    cached_input_tokens: usage.cachedInputTokens,
    cache_write_tokens: usage.cacheWriteTokens,
    output_tokens: usage.outputTokens,
  };
  for (const side of SIDES) {
    const counts = usage.modalityTokens?.[side];
    if (counts === undefined) continue;
    // Recorded even when empty: an empty split says "all text", which differs from no split at all.
    measures[`${side}_split`] = 1;
    for (const kind of COUNTED) {
      const count = counts[kind];
      if (count !== undefined && count > 0) measures[`${side}_${kind}_tokens`] = count;
    }
  }
  for (const variant of VARIANTS) {
    const counts = usage.tokenVariants?.[variant.bucket] as Partial<Record<string, number>> | undefined;
    const count = counts?.[variant.name];
    if (count !== undefined && count > 0) measures[`${variant.field}_tokens`] = count;
  }
  // A call's reported audio length (already whole milliseconds) and image count, under the keys calls have always used.
  const callKey = (unit: Unit): string | undefined => (keys === "call" && usage.estimatedUnits?.includes(unit) !== true ? CALL_KEYS[unit] : undefined);
  for (const unit of Object.keys(CALL_KEYS) as Unit[]) {
    const counted = usage.units?.[unit];
    const key = callKey(unit);
    if (counted !== undefined && key !== undefined) measures[key] = counted;
  }
  if (usage.noTokens === true) measures.no_tokens = 1;
  for (const unit of UNITS) {
    const counted = usage.units?.[unit];
    if (counted !== undefined && callKey(unit) === undefined) measures[`units_${unit}`] = counted;
  }
  // A count too large to keep is no stored number, but its unit is kept, so the sweep refuses a price it would bill as live pricing did.
  if (usage.unusableUnits !== undefined && usage.unusableUnits.length > 0) measures.unusable_units = usage.unusableUnits.join(",");
  if (usage.estimatedUnits !== undefined && usage.estimatedUnits.length > 0) measures.estimated_units = usage.estimatedUnits.join(",");
  if (usage.secondaryUnits !== undefined && usage.secondaryUnits.length > 0) measures.secondary_units = usage.secondaryUnits.join(",");
  if (usage.reportMissing === true) measures.report_missing = 1;
  for (const [key, value] of Object.entries(usage.priceKeys ?? {})) measures[`key_${key}`] = value;
  for (const [key, values] of Object.entries(usage.priceKeyChoices ?? {})) measures[`choices_${key}`] = JSON.stringify(values);
  if (!isStandardMode(mode)) measures.service_mode = serviceModeName(mode);
  if (reasons.includes("service_mode")) measures.service_mode_unknown = 1;
  if (reasons.length > 0) measures.estimate_reasons = [...new Set(reasons)].join(",");
  return measures;
}

function count(measures: Readonly<Record<string, number | string>>, key: string): number | undefined {
  const value = measures[key];
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

/** The usage and service mode a charge's measures hold, or null when it has no token counts. */
export function usageFromMeasures(
  measures: Readonly<Record<string, number | string>>,
): { usage: UsageObservation; mode: ServiceMode; doubt: boolean } | null {
  const input = count(measures, "input_tokens");
  const output = count(measures, "output_tokens");
  if (input === undefined || output === undefined) return null;
  const modalityTokens: { input?: ModalityCounts; output?: ModalityCounts } = {};
  for (const side of SIDES) {
    if (count(measures, `${side}_split`) === undefined) continue;
    const counts: Partial<Record<Modality | "unknown", number>> = {};
    for (const kind of COUNTED) {
      const value = count(measures, `${side}_${kind}_tokens`);
      if (value !== undefined) counts[kind] = value;
    }
    modalityTokens[side] = counts;
  }
  let tokenVariants: Record<string, Record<string, number>> | undefined;
  for (const variant of VARIANTS) {
    const value = count(measures, `${variant.field}_tokens`);
    if (value === undefined) continue;
    tokenVariants ??= {};
    (tokenVariants[variant.bucket] ??= {})[variant.name] = value;
  }
  const modeName = measures.service_mode;
  const units: Partial<Record<Unit, number>> = {};
  for (const unit of UNITS) {
    const value = count(measures, `units_${unit}`);
    if (value !== undefined) units[unit] = value;
  }
  const priceKeys: Record<string, string> = {};
  const priceKeyChoices: Record<string, string[]> = {};
  for (const [name, value] of Object.entries(measures)) {
    if (name.startsWith("key_") && typeof value === "string") priceKeys[name.slice("key_".length)] = value;
    if (name.startsWith("choices_") && typeof value === "string") {
      const list = JSON.parse(value) as unknown;
      if (Array.isArray(list) && list.every((one) => typeof one === "string")) priceKeyChoices[name.slice("choices_".length)] = list;
    }
  }
  // A call's own keys (`CALL_KEYS`), read into the same units: a valid
  // `units_<unit>` count wins, a 0 too; one that is not a valid count leaves
  // the call's key to stand. Never added together, nor scaled again.
  for (const [unit, key] of Object.entries(CALL_KEYS) as [Unit, string][]) {
    const value = count(measures, key);
    if (value !== undefined && units[unit] === undefined) units[unit] = value;
  }
  const usage: UsageObservation = {
    inputTokens: input,
    cachedInputTokens: count(measures, "cached_input_tokens") ?? 0,
    cacheWriteTokens: count(measures, "cache_write_tokens") ?? 0,
    outputTokens: output,
    ...(modalityTokens.input !== undefined || modalityTokens.output !== undefined ? { modalityTokens } : {}),
    ...(tokenVariants !== undefined ? { tokenVariants: tokenVariants as TokenVariants } : {}),
    ...(count(measures, "no_tokens") !== undefined ? { noTokens: true as const } : {}),
    ...(Object.keys(units).length > 0 ? { units } : {}),
    ...(typeof measures.estimated_units === "string"
      ? { estimatedUnits: measures.estimated_units.split(",").filter((unit): unit is Unit => (UNITS as readonly string[]).includes(unit)) }
      : {}),
    ...(typeof measures.unusable_units === "string"
      ? { unusableUnits: measures.unusable_units.split(",").filter((unit): unit is Unit => (UNITS as readonly string[]).includes(unit)) }
      : {}),
    ...(typeof measures.secondary_units === "string"
      ? { secondaryUnits: measures.secondary_units.split(",").filter((unit): unit is Unit => (UNITS as readonly string[]).includes(unit)) }
      : {}),
    ...(count(measures, "report_missing") !== undefined ? { reportMissing: true as const } : {}),
    ...(Object.keys(priceKeys).length > 0 ? { priceKeys } : {}),
    ...(Object.keys(priceKeyChoices).length > 0 ? { priceKeyChoices } : {}),
  };
  return {
    usage,
    mode: (typeof modeName === "string" ? parseServiceModeName(modeName) : null) ?? STANDARD_MODE,
    // Any reason a charge was an estimate prices it as one again; rows from before `estimate_reasons` kept the mode's alone.
    doubt: typeof measures.estimate_reasons === "string" || count(measures, "service_mode_unknown") !== undefined,
  };
}
