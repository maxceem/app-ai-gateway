import { secretVault } from "./index.ts";
import {
  SecretVaultConfigurationError,
  VAULT_SERVICE,
  type SecretVaultContext,
} from "./types.ts";

/**
 * Every secret this gateway seals, and the encryption context each one is
 * bound to.
 *
 * This table is the only place a context is written. A context is AES-GCM
 * additional data: a blob sealed under one can only ever be opened under a
 * byte-identical one, so the sealing side and the opening side must agree
 * forever. Spelling a context out at each call site would make that agreement
 * a matter of memory, with nothing keeping the sealing and the opening side in
 * step.
 *
 * Adding a secret means adding a line here, where the whole set is visible at
 * once, rather than burying a new context in a route. The vault Worker
 * (`v2/vault/src/seal.js`, `CONTEXT_NAMES`) seals and opens under the same
 * contexts, and a test checks the two tables agree.
 *
 * The values are what distinguish one blob from another, and they are what does
 * the security work: an account's provider key is bound to that
 * account and that connection, so a blob lifted into another row no longer
 * opens. `service` is not one of them — it is constant, so it separates
 * nothing — and it is added by {@link secretContext} rather than named here,
 * for the reason given on {@link VAULT_SERVICE}.
 */
const SECRET_CONTEXTS = {
  /**
   * A provider connection's key, bound to its account, its connection, its
   * type, the origin it is sent to, and, for a custom provider, the header and
   * format it is sent in, as saved ("" for a built-in type). The vault sends a
   * custom key only in its sealed header (plan step 8i).
   */
  providerKey: (accountId: string, connectionId: string, providerType: string, baseUrl: string, keyHeader: string, keyFormat: string) => ({
    accountId,
    connectionId,
    providerType,
    baseUrl,
    keyHeader,
    keyFormat,
  }),
  /**
   * The Cloudflare AI Gateway token of one provider connection (plan D13),
   * bound to the Cloudflare account and gateway it is sent to (step 8i).
   */
  cloudflareGatewayToken: (accountId: string, connectionId: string, gatewayAccountId: string, gatewayId: string) => ({
    accountId,
    connectionId,
    gatewayAccountId,
    gatewayId,
  }),
  /**
   * Split keys (plan step 8j): an account's root key for one credential,
   * bound to the account, the credential and its kind. Only the vault seals
   * and opens it.
   */
  keySlot: (accountId: string, credentialId: string, credentialKind: string) => ({ accountId, credentialId, credentialKind }),
  /**
   * Split keys: a copy of a provider key for work with no app request (the
   * sweep's job checks), bound as the key is, and to when it stops opening.
   * Only the vault seals and opens it.
   */
  storedProviderKey: (
    accountId: string,
    connectionId: string,
    providerType: string,
    baseUrl: string,
    keyHeader: string,
    keyFormat: string,
    expiresAt: string,
  ) => ({ accountId, connectionId, providerType, baseUrl, keyHeader, keyFormat, expiresAt }),
  /** Split keys: the same, for a Cloudflare AI Gateway token. */
  storedCloudflareToken: (accountId: string, connectionId: string, gatewayAccountId: string, gatewayId: string, expiresAt: string) => ({
    accountId,
    connectionId,
    gatewayAccountId,
    gatewayId,
    expiresAt,
  }),
  /**
   * Split keys, phase 4: the temporary copy of an account's root kept while
   * it moves to split keys, bound to the account and the SHA-256 of the
   * root's public key (the key itself is longer than a context value may be).
   * Only the vault seals and opens it; this Worker only stores it.
   */
  rootCopy: (accountId: string, rootPublicKeyHash: string) => ({ accountId, rootPublicKeyHash }),
} as const satisfies Record<string, (...args: string[]) => Record<string, string>>;

export type SecretKind = keyof typeof SECRET_CONTEXTS;

/** The ids one kind of secret is bound to, in the order the table declares them. */
export type SecretIdentity<K extends SecretKind> = Parameters<(typeof SECRET_CONTEXTS)[K]>;

/**
 * What cf-kms accepts in an encryption context, enforced here in every vault
 * mode.
 *
 * `local` mode binds whatever object it is handed, so a context cf-kms would
 * refuse still round-trips in development and in the test suite, and first
 * fails in a deployment that runs `kms`. Applying the stricter of the two rules
 * everywhere is what makes `pnpm run test` able to speak for both.
 */
const MAX_ENTRIES = 8;
const MAX_KEY_LENGTH = 64;
const MAX_VALUE_LENGTH = 256;
const KEY_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/u;

/**
 * Rejects a context no cf-kms deployment would accept.
 *
 * `SecretVaultConfigurationError` rather than a `GatewayError`, because this is
 * a fault in the gateway itself and not a refusal the caller can act on — and
 * because `isVaultTransportFailure` reads that type as a hard fault, so a
 * malformed context can never be papered over with a cached plaintext the way a
 * vault outage may be.
 */
function assertUsable(kind: string, context: Record<string, string>): SecretVaultContext {
  const entries = Object.entries(context);
  if (entries.length > MAX_ENTRIES) {
    throw new SecretVaultConfigurationError(
      `${kind} context has ${entries.length} entries; at most ${MAX_ENTRIES} are allowed`,
      { setting: "context", problem: "invalid" },
    );
  }
  for (const [key, value] of entries) {
    if (key.length > MAX_KEY_LENGTH || !KEY_PATTERN.test(key)) {
      throw new SecretVaultConfigurationError(`${kind} context key ${JSON.stringify(key)} is not usable`, {
        setting: "context",
        problem: "invalid",
      });
    }
    if (value.length > MAX_VALUE_LENGTH) {
      throw new SecretVaultConfigurationError(
        `${kind} context value for ${key} is ${value.length} characters; at most ${MAX_VALUE_LENGTH} are allowed`,
        { setting: "context", problem: "invalid" },
      );
    }
  }
  return context as SecretVaultContext;
}

/**
 * The context one secret is sealed and opened under.
 *
 * Exported for the tests that walk the table and for the fixtures that seal a
 * row directly; everything else goes through {@link sealSecret} and
 * {@link openSecret}, which cannot hand the two sides different contexts.
 */
export function secretContext<K extends SecretKind>(
  kind: K,
  identity: SecretIdentity<K>,
): SecretVaultContext {
  const build = SECRET_CONTEXTS[kind] as (...args: string[]) => Record<string, string>;
  // `service` last: the invariant wins over anything the table names, so no
  // entry can quietly opt out of the caller identity cf-kms pins.
  return assertUsable(kind, { ...build(...identity), service: VAULT_SERVICE });
}

/**
 * Sealing and opening with the vault settings given: for the migration script
 * and the tests. The gateway Worker never holds those settings (plan step 8i);
 * it reaches the vault Worker (`./client.ts`).
 */
export function sealSecret<K extends SecretKind>(
  env: unknown,
  kind: K,
  identity: SecretIdentity<K>,
  plaintext: string,
): Promise<string> {
  return secretVault(env).encryptSecret(plaintext, secretContext(kind, identity));
}

export function openSecret<K extends SecretKind>(
  env: unknown,
  kind: K,
  identity: SecretIdentity<K>,
  blob: string,
): Promise<string> {
  return secretVault(env).decryptSecret(blob, secretContext(kind, identity));
}

/** The kinds the table declares, for tests that must cover all of them. */
export const SECRET_KINDS = Object.keys(SECRET_CONTEXTS) as SecretKind[];

/** How many ids a kind binds to, so a test can build one without naming them. */
export function secretIdentityLength(kind: SecretKind): number {
  return SECRET_CONTEXTS[kind].length;
}
