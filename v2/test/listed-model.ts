/**
 * How saving judges a model an app lists on a route, for tests: the one
 * listed-model rule (`listedModelRefusal`), then each call the route admits
 * for it, by the one save rule (`callGap`), as `judgeApp` runs them.
 */
import { callGap, listedModelRefusal, reachableCalls, type PriceSources } from "../src/pricing/billability.ts";
import { builtInProvider } from "../src/providers/index.ts";
import type { ProviderEndpointDeclaration } from "../src/providers/declaration.ts";
import { providerEndpointOf } from "../src/providers/provider-endpoint.ts";

/** Null when the model may be listed; `{}` when no enabled endpoint serves it; else the endpoint that charges it only partly. */
export function listedJudgement(declarations: readonly ProviderEndpointDeclaration[], sources: PriceSources, model: string): { readonly provider_endpoint?: string } | null {
  const route = { provider_endpoints: declarations.map(providerEndpointOf), models: [model] };
  if (listedModelRefusal(route, undefined, sources, declarations, model) !== null) return {};
  const description = builtInProvider(sources.type)!;
  const { calls } = reachableCalls({ routing: { providers: { main: route } } }, () => ({ sources, description }));
  const short = calls.find((call) => callGap(call) !== null);
  return short === undefined ? null : { provider_endpoint: providerEndpointOf(short.declaration) };
}
