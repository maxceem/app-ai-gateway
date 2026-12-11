import { routeAllows, type ProviderRouting } from "@contracts/app-config";
import { BUILT_IN_PROVIDERS } from "@providers/index";
import { listedAs } from "@providers/listing";
import { rewrittenModel } from "@providers/declaration";
import { providerEndpointOf } from "@providers/provider-endpoint";
import type { App, PriceList, ProviderConnection } from "@/lib/types";

/**
 * A model the app names that our price list marks as leaving: retiring on a
 * date (the provider stops serving it), or unlisted (still priced and served,
 * but no longer offered for new use).
 */
export interface RetiringModel {
  /** The provider type and model as our price list names them. */
  type: string;
  model: string;
  /** Where the app names it, in words. */
  where: string[];
  retirementDate: string | null;
  unlistedSince: string | null;
}

const textOrNull = (value: unknown): string | null => (typeof value === "string" ? value : null);

/**
 * Whether a rewrite from `from` applies to any call the app enables on a
 * connection of this type: only a call that carries its model, through an
 * provider endpoint the app enables there, is rewritten (`rewrittenModel`).
 */
function rewriteApplies(type: string, route: ProviderRouting, from: string, to: string): boolean {
  const description = Object.hasOwn(BUILT_IN_PROVIDERS, type) ? BUILT_IN_PROVIDERS[type]! : null;
  if (description === null) return false;
  return description.endpoints.some((declaration) => routeAllows(route, providerEndpointOf(declaration), declaration) && rewrittenModel(declaration, from, { [from]: to }) === to && from !== to);
}

/**
 * The models an app names with the connection types they are called through:
 * its allowed models, its Custom Endpoints and their fallbacks, and its rewrite
 * targets, counted on each connection whose allowed models admit the source
 * and where an enabled provider endpoint applies them.
 * Each is looked up as our price list names it (`listedAs`), so a gateway's
 * namespaced model, such as Vercel's `openai/gpt-4.1`, finds its entry.
 */
function namedModels(app: App, providers: readonly ProviderConnection[]): { type: string; model: string; where: string }[] {
  const typeOf = new Map(providers.map((provider) => [provider.slug, provider.type]));
  const named: { type: string; model: string; where: string }[] = [];
  const add = (type: string, model: string, where: string) => {
    const listed = listedAs(type, model);
    named.push({ type: listed.type, model: listed.model, where });
  };
  const routing = app.config.routing.providers;
  // With all_providers, every connection the routing leaves out is reached for everything.
  const routes: [string, ProviderRouting][] = [
    ...Object.entries(routing),
    ...(app.config.routing.all_providers === true ? providers.filter((one) => !Object.hasOwn(routing, one.slug)).map((one): [string, ProviderRouting] => [one.slug, {}]) : []),
  ];
  for (const [slug, entry] of routes) {
    const type = typeOf.get(slug);
    if (type === undefined) continue;
    for (const model of entry.models ?? []) add(type, model, `the ${slug} model list`);
    for (const [from, to] of Object.entries(app.config.routing.model_rewrites ?? {})) {
      // A request naming a model the connection does not allow is refused before any rewrite (the gateway's rule).
      if (entry.models !== undefined && !entry.models.includes(from)) continue;
      if (rewriteApplies(type, entry, from, to)) add(type, to, `the model rewrite from ${from}`);
    }
  }
  for (const [slug, customEndpoint] of Object.entries(app.config.custom_endpoints ?? {})) {
    for (const target of [customEndpoint, ...(customEndpoint.fallback ?? [])]) {
      const type = typeOf.get(target.provider);
      if (type !== undefined) add(type, target.model, `the custom endpoint ${slug}`);
    }
  }
  return named;
}

/** The models an app names that our price list marks as retiring or unlisted, each once. */
export function retiringModels(app: App, providers: readonly ProviderConnection[], prices: PriceList): RetiringModel[] {
  const found = new Map<string, RetiringModel>();
  for (const { type, model, where } of namedModels(app, providers)) {
    const entry = Object.hasOwn(prices, type) && Object.hasOwn(prices[type]!, model) ? prices[type]![model]! : null;
    if (entry === null) continue;
    const retirementDate = textOrNull(entry.retirement_date);
    const unlistedSince = textOrNull(entry.unlisted_since);
    if (retirementDate === null && unlistedSince === null) continue;
    const key = `${type}\u0000${model}`;
    const known = found.get(key);
    if (known) {
      if (!known.where.includes(where)) known.where.push(where);
    } else {
      found.set(key, { type, model, where: [where], retirementDate, unlistedSince });
    }
  }
  return [...found.values()];
}
