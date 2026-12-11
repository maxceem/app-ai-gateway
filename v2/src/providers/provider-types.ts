/**
 * The provider types a connection can be added for, read from the provider
 * descriptions: built-in ones by label, then the custom type. The management
 * API serves them (`listProviderTypes`), and the console lists them from the
 * same function, so the two never differ.
 */
import { CUSTOM_PATH_STYLES } from "../contracts/admin.ts";
import { CUSTOM_LABEL, CUSTOM_PROVIDER_TYPE } from "./custom.ts";
import { BUILT_IN_PROVIDERS } from "./index.ts";
import { compiled } from "./provider-endpoint.ts";

export interface ProviderTypeEntry {
  readonly type: string;
  readonly label: string;
  /** The API styles of its provider endpoints, in the order it declares them. */
  readonly styles: readonly string[];
  /** Its documented provider endpoints, in the order it declares them; none for a custom provider. */
  readonly provider_endpoints: readonly string[];
  readonly cloudflareGateway: boolean;
  readonly custom: boolean;
}

/** Built once: the descriptions never change while code runs. */
let built: readonly ProviderTypeEntry[] | undefined;

export function providerTypes(): readonly ProviderTypeEntry[] {
  built ??= [
    ...Object.values(BUILT_IN_PROVIDERS)
      .map((description) => ({
        type: description.type,
        label: description.label,
        styles: [...new Set(description.endpoints.flatMap((declaration) => (declaration.style === undefined ? [] : [declaration.style])))],
        provider_endpoints: compiled(description).list(),
        cloudflareGateway: description.cloudflareGateway !== undefined,
        custom: false,
      }))
      .sort((a, b) => a.label.localeCompare(b.label)),
    {
      type: CUSTOM_PROVIDER_TYPE,
      label: CUSTOM_LABEL,
      styles: [...CUSTOM_PATH_STYLES],
      provider_endpoints: [],
      cloudflareGateway: false,
      custom: true,
    },
  ];
  return built;
}
