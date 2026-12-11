/**
 * The declaration a live session was served by, read back from what its
 * ticket and its ledger row keep: the provider type and the provider
 * endpoint. Every main-Worker read of a session goes through it: `open`,
 * checkpoints, the session's price and the corrections of its slices.
 */
import { log } from "../core/log.ts";
import { CUSTOM_PROVIDER_TYPE } from "../providers/custom.ts";
import { builtInProvider } from "../providers/index.ts";
import type { ProviderEndpointDeclaration } from "../providers/declaration.ts";
import { LISTED_WEBSOCKET } from "../providers/passthrough.ts";
import { compiled } from "../providers/provider-endpoint.ts";

/**
 * The built-in declaration for the session's type and endpoint, or the
 * listed-WebSocket behaviour for a `custom` session: only a custom
 * connection can list a WebSocket path. Null when a built-in session
 * endpoint is gone; it logs a `warn` itself. Then `open` refuses the
 * session, and its slices are booked `unresolved`.
 */
export function sessionDeclaration(session: { readonly providerType: string; readonly providerEndpoint: string }): ProviderEndpointDeclaration | null {
  if (session.providerType === CUSTOM_PROVIDER_TYPE) return LISTED_WEBSOCKET;
  const description = builtInProvider(session.providerType);
  const declaration = description === null ? null : compiled(description).declaration(session.providerEndpoint);
  if (declaration !== null && declaration.lifecycle === "session") return declaration;
  log("warn", "session_declaration_missing", { provider_type: session.providerType, provider_endpoint: session.providerEndpoint });
  return null;
}
