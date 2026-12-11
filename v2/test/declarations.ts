/**
 * Built-in declarations by provider type and endpoint text, for tests: the
 * one lookup the gateway uses (`compiled(…).declaration`).
 */
import { BUILT_IN_PROVIDERS } from "../src/providers/index.ts";
import { compilePassthrough, type OwnedListing, type PassthroughPath } from "../src/providers/matcher.ts";
import type { ProviderEndpointDeclaration } from "../src/providers/declaration.ts";
import { compiled, providerEndpointOf } from "../src/providers/provider-endpoint.ts";
import { sessionDeclaration } from "../src/relay/session-declaration.ts";

/** The built-in declaration of `type` for `endpoint`, such as `declared("openai", "POST /v1/chat/completions")`. Throws when there is none. */
export function declared(type: string, endpoint: string): ProviderEndpointDeclaration {
  const description = BUILT_IN_PROVIDERS[type];
  const found = description === undefined ? null : compiled(description).declaration(endpoint);
  if (found === null) throw new Error(`${type} declares no ${endpoint}`);
  return found;
}

/** A declaration's endpoint text, or undefined for none. */
export function textOf(declaration: ProviderEndpointDeclaration | null | undefined): string | undefined {
  return declaration === null || declaration === undefined ? undefined : providerEndpointOf(declaration);
}

/** An app's own listed paths, as the matcher takes them (`MatchContext.listings`). */
export function appListings(paths: readonly PassthroughPath[]): OwnedListing[] {
  return compilePassthrough(paths).map((one) => ({ ...one, owner: "app" as const }));
}

/** The relay adapter a ticket's session opens with, as `openForRelay` answers it: its declaration's. */
export function adapterOf(ticket: { readonly providerType: string; readonly providerEndpoint: string }): string | undefined {
  return sessionDeclaration(ticket)?.session?.adapter;
}
