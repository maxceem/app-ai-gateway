/**
 * The operations an app may allow on one provider connection, in order: its
 * type's own declared operations, a custom provider's operation for each API
 * style its endpoints name, then `custom.paths` when a custom provider lists
 * plain or WebSocket endpoints. The one place both the console's providers
 * tab and `agw app add --providers` read them from. Plain functions, so the
 * console and the CLI import them.
 *
 * An app's own passthrough endpoints (`routing.providers.<slug>.passthrough`)
 * are not operations: an app lists them itself.
 */
import { CUSTOM_PROVIDER_TYPE, customOperationName, isCustomStyle } from "../providers/custom.ts";

/**
 * The operation an app allows to reach a custom provider's plain and
 * WebSocket endpoints. Not an API style: `paths` is never one.
 */
export const CUSTOM_PATHS_OPERATION = `${CUSTOM_PROVIDER_TYPE}.paths`;

/**
 * `declared` is the type's own operation names, from its provider description
 * or the gateway's provider types; a custom provider has none. A built-in
 * connection's stored paths, if any, are ignored.
 */
export function connectionOperations(
  connection: { readonly type: string; readonly passthrough?: readonly { readonly style?: string | undefined }[] | undefined },
  declared: readonly string[],
): string[] {
  if (connection.type !== CUSTOM_PROVIDER_TYPE) return [...declared];
  const listed = connection.passthrough ?? [];
  const styles = listed.flatMap((path) => (path.style !== undefined && isCustomStyle(path.style) ? [customOperationName(path.style)] : []));
  const paths = listed.some((path) => path.style === undefined) ? [CUSTOM_PATHS_OPERATION] : [];
  return [...styles, ...paths];
}
