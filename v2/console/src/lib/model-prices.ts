import { BUILT_IN_PROVIDERS } from "@providers/index";
import { listedAs } from "@providers/listing";
import type { PriceList, ProviderConnection } from "@/lib/types";

type Connection = Pick<ProviderConnection, "type" | "pricing">;

/** Whether a price list entry is still offered: an unlisted model keeps its price, but is not suggested. */
const offered = (entry: Record<string, unknown>) => typeof entry.unlisted_since !== "string";

/**
 * The models to suggest for a connection: the ones our price list still
 * offers for its type, and the ones it has a price of its own for. Any other
 * name can still be typed. A family's entry (`modelFamilies`, Deepgram's
 * `aura-2`) prices the provider's ids that start with its prefix, and is no
 * model a request can name, so it is never suggested.
 */
export function suggestedModels(connection: Connection, prices: PriceList): string[] {
  const listed = Object.hasOwn(prices, connection.type) ? prices[connection.type]! : {};
  const families = new Set((Object.hasOwn(BUILT_IN_PROVIDERS, connection.type) ? BUILT_IN_PROVIDERS[connection.type]!.modelFamilies : undefined)?.map((family) => family.model));
  const ours = Object.entries(listed)
    .filter(([model, entry]) => offered(entry) && !families.has(model))
    .map(([model]) => model);
  return [...new Set([...Object.keys(connection.pricing ?? {}), ...ours])].sort((a, b) => a.localeCompare(b));
}

/**
 * Whether the gateway can find a price for a model on a connection: the
 * connection's own price, or ours, looked up as our list names it
 * (`listedAs`), or the provider reporting its own cost on its answers. The
 * save check stays the final word: it also judges every way a model answers,
 * so this only warns early.
 */
export function modelHasPrice(connection: Connection, model: string, prices: PriceList): boolean {
  if (connection.pricing !== null && Object.hasOwn(connection.pricing, model)) return true;
  const listed = listedAs(connection.type, model);
  if (Object.hasOwn(prices, listed.type) && Object.hasOwn(prices[listed.type]!, listed.model)) return true;
  const description = Object.hasOwn(BUILT_IN_PROVIDERS, connection.type) ? BUILT_IN_PROVIDERS[connection.type]! : null;
  return (
    description?.endpoints.some(({ meter }) => (meter.kind === "response_json" || meter.kind === "response_header") && meter.providerCost !== undefined) ??
    false
  );
}

/** The kind our price list names a model as, such as `text` or `speech`: none when the list doesn't have it. */
export function modelKind(connection: Connection, model: string, prices: PriceList): string | undefined {
  const listed = listedAs(connection.type, model);
  const entry = Object.hasOwn(prices, listed.type) && Object.hasOwn(prices[listed.type]!, listed.model) ? prices[listed.type]![listed.model]! : undefined;
  return typeof entry?.kind === "string" ? entry.kind : undefined;
}
