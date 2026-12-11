/**
 * The provider endpoints an app may allow on one provider connection, in order: its type's own
 * declared endpoints (the paths v1 served by their shape alone left out), then a custom provider's
 * listed paths. The one place both the console's providers tab and the app save read them from.
 * Plain functions, so the console imports them.
 *
 * An app's own passthrough endpoints (`routing.providers.<slug>.passthrough`) are not among them:
 * an app lists those itself.
 */
import type { ProviderDescription } from "../providers/operation.ts";
import { compiled, type ProviderEndpoint } from "../providers/provider-endpoint.ts";

/** `description` is the connection's (`describeConnection`); null for a type this build does not know, which offers none. */
export function connectionEndpoints(description: ProviderDescription | null): readonly ProviderEndpoint[] {
  return description === null ? [] : compiled(description).list();
}
