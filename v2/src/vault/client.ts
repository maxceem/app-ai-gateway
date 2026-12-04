/**
 * The one way the gateway reaches the vault Worker (`v2/vault/`), plan step
 * 8i: sealing a new credential, sealing one again for a new address, and
 * sending a call that carries a sealed credential. The gateway never sees a
 * key it sends this way: the vault opens it, adds it, and streams the answer
 * back without it.
 *
 * In a deployment this always goes through the `VAULT` service binding. The
 * tests can swap in the vault's own modules, run in this Worker
 * (`setVaultForTests`), so their fetch stand-ins see what the vault sends; a
 * test runs both. It is never a setting a deployment can choose.
 */
import { errorFacts } from "../core/error-facts.ts";
import { GatewayError } from "../core/errors.ts";
import { log } from "../core/log.ts";
import type { VaultRequestCredential } from "./key-share.ts";
import type { SecretIdentity, SecretKind } from "./secrets.ts";

/** The request header sealed credentials travel in, as the vault reads it (`v2/vault/src/call.js`). */
export const VAULT_CALL_HEADER = "x-agw-vault";
/** Set on an answer the vault gives itself, never on a provider's. Its value is a code. */
export const VAULT_ERROR_HEADER = "x-agw-vault-error";
/** The caller's deadline over the binding, in epoch ms, as the vault reads it (`v2/vault/src/call.js`). */
export const VAULT_DEADLINE_HEADER = "x-agw-vault-deadline";

/**
 * A provider key, sealed, with the header and format it is sent in. A copy
 * stored for work with no app request has one more id: when it stops opening
 * (`storedProviderKey`, plan step 8j).
 */
export interface SealedProviderKey {
  readonly blob: string;
  readonly identity: SecretIdentity<"providerKey"> | SecretIdentity<"storedProviderKey">;
  readonly header: string;
  readonly format: string;
}

/** A Cloudflare AI Gateway token, sealed; or a stored copy of one, as above. */
export interface SealedCloudflareToken {
  readonly blob: string;
  readonly identity: SecretIdentity<"cloudflareGatewayToken"> | SecretIdentity<"storedCloudflareToken">;
}

/**
 * What one call carries, sealed. `credential` is the app's own, for an
 * account with split keys on (`./key-share.ts`): without it such an
 * account's keys do not open.
 */
export interface SealedCallCredentials {
  readonly providerKey?: SealedProviderKey;
  readonly cloudflareToken?: SealedCloudflareToken;
  readonly credential?: VaultRequestCredential;
}

/** A connection's credentials to copy, with the app's credential that opens them (`storeCopy`). */
export interface CopyRequest {
  readonly providerKey?: { readonly blob: string; readonly identity: SecretIdentity<"providerKey"> };
  readonly cloudflareToken?: { readonly blob: string; readonly identity: SecretIdentity<"cloudflareGatewayToken"> };
  readonly credential: VaultRequestCredential;
}

/** Copies of a call's credentials for work with no app request, sealed with the KEK alone until they expire. */
export interface StoredCopies {
  readonly providerKey?: { readonly blob: string; readonly identity: SecretIdentity<"storedProviderKey"> };
  readonly cloudflareToken?: { readonly blob: string; readonly identity: SecretIdentity<"storedCloudflareToken"> };
}

export interface VaultCall {
  readonly url: string;
  readonly method: string;
  /** Every header but the credentials, which the vault adds. */
  readonly headers: Headers;
  readonly body: BodyInit | null;
  readonly signal?: AbortSignal;
  /**
   * When this Worker gives up on the call, in epoch ms: the same deadline its
   * signal aborts on. The vault stops waiting on cf-kms before it, so a stall
   * comes back as the vault's refusal (nothing sent, nothing charged), never
   * as this Worker giving up on a call it cannot tell apart.
   */
  readonly deadline?: number;
  readonly credentials: SealedCallCredentials;
}

/** A browser-made keyslot's root-made tag, with what it must check out against (phase 5). */
export interface TaggedKeySlot {
  /** The credential's public key, which the tag binds. */
  readonly publicKey: string;
  readonly tag: string;
  /** The account's, from `account_key_root.signing_public_key`. */
  readonly signingPublicKey: string;
  /** For an app key or iOS share: its app, which the tag names. */
  readonly appId?: string;
}

/** An enrolled app key's keyslot, sealed, with its public key and root-made tag. */
export interface EnrolledKey {
  readonly publicKey: string;
  readonly sealedRoot: string;
  readonly tag: string;
}

/** A root rotation request, signed in the browser with the old root's signing key (phase 5). */
export interface RotationRequest {
  readonly accountId: string;
  readonly rootPublicKey: string;
  /** The old root's, from `account_key_root.signing_public_key`. */
  readonly signingPublicKey: string;
  readonly newRootPublicKey: string;
  readonly newSigningPublicKey: string;
  readonly signature: string;
}

/** A credential a rotation keeps: what is stored for it, and its new keyslot and tag from the browser. */
export interface RotatedSlot {
  readonly kind: "api_key" | "ios_share" | "passkey";
  readonly id: string;
  /** For an app key or iOS share: its app, which its tags name. */
  readonly appId: string | null;
  readonly publicKey: string;
  readonly storedTag: string;
  readonly inner: string;
  readonly tag: string;
}

/** The kinds the gateway asks the vault to seal: a new provider key or Cloudflare token. */
export type SealableKind = Extract<SecretKind, "providerKey" | "cloudflareGatewayToken">;

/** A new account root, as the vault gives it back: only its public key in the clear. */
export interface NewAccountRoot {
  readonly rootPublicKey: string;
  /** The ML-DSA-44 public key of the signing key the root gives, which checks root-made tags (phase 5). */
  readonly signingPublicKey: string;
  /** The root sealed to the first passkey's public key, inside the KEK. */
  readonly passkeySlot: string;
  /** The first passkey's root-made tag. */
  readonly passkeyTag: string;
  /** The root sealed with the KEK alone (`rootCopy`), kept while the account moves to split keys. */
  readonly rootCopy: string;
}

export interface VaultClient {
  /** With `rootPublicKey` (an account with split keys on), sealed to the account's root too. */
  seal<K extends SealableKind>(kind: K, identity: SecretIdentity<K>, plaintext: string, rootPublicKey?: string): Promise<string>;
  /**
   * Copies of a call's credentials, opened with the app's credential and
   * sealed with the KEK alone until `expiresAt` (at most 3 hours ahead), for
   * work with no app request (plan step 8j).
   */
  storeCopy(credentials: CopyRequest, expiresAt: number): Promise<StoredCopies>;
  reseal<K extends SecretKind>(kind: K, from: SecretIdentity<K>, to: SecretIdentity<K>, blob: string): Promise<string>;
  /** The provider's answer. Throws a 502 `provider_unavailable` when the vault itself refuses. */
  call(input: VaultCall): Promise<Response>;
  /** For each text, whether it holds one of the credentials: only yes or no comes back. */
  holds(credentials: SealedCallCredentials, texts: readonly string[]): Promise<boolean[]>;
  /**
   * Whether an app's credential (an iOS share) is the one its keyslot was
   * made for: its public key, derived in the vault, is `publicKey` (plan
   * step 8j, phase 3). Only yes or no comes back.
   */
  credentialMatches(secret: string, publicKey: string): Promise<boolean>;
  /**
   * A keyslot the browser made (split keys, phase 2), sealed with the KEK:
   * the account's root sealed to a new credential's public key. Its shape is
   * checked (a wrong one simply never opens), and so is its root-made tag in
   * `tagged`: one that doesn't check out is refused (phase 5).
   */
  sealKeySlot(identity: SecretIdentity<"keySlot">, inner: string, tagged: TaggedKeySlot): Promise<string>;
  /** A passkey's keyslot without the KEK layer, for the browser to open with the passkey. Refused for any other kind. */
  openPasskeySlot(identity: SecretIdentity<"keySlot">, blob: string): Promise<string>;
  /**
   * Root rotation (phase 5): the new root's keyslots, sealed with the KEK, in
   * the order given. Refused unless the request is signed with the old root
   * and each credential's stored and new tags check out.
   */
  rotateKeySlots(rotation: RotationRequest, slots: readonly RotatedSlot[]): Promise<string[]>;
  /**
   * Turning split keys on (phase 4): a new root for the account, made in the
   * vault. Back come its public key, the first passkey's keyslot and the
   * temporary root copy kept while the account moves, all sealed: this
   * Worker never sees the root.
   */
  newAccountRoot(accountId: string, passkeyId: string, passkeyPublicKey: string): Promise<NewAccountRoot>;
  /** A provider key or Cloudflare token the KEK alone opens, sealed again to the root's public key, in the vault. */
  sealToRoot(kind: SealableKind, identity: SecretIdentity<SealableKind>, blob: string, rootPublicKey: string): Promise<string>;
  /**
   * An app key's keyslot, filled from the temporary root copy while the
   * account moves to split keys, after a request brought the key (phase 4).
   */
  enrollKey(secret: string, slotIdentity: SecretIdentity<"keySlot">, rootCopy: string, rootPublicKey: string, appId: string): Promise<EnrolledKey>;
  /** Whether the vault's settings let it seal and open keys. */
  status(): Promise<"ok" | "misconfigured">;
}

/** The vault Worker's entrypoint as the binding exposes it. */
interface VaultBinding {
  fetch(request: Request): Promise<Response>;
  seal(kind: string, identity: string[], plaintext: string, rootPublicKey?: string): Promise<string>;
  storeCopy(credentials: CopyRequest, expiresAt: number): Promise<StoredCopies>;
  reseal(kind: string, from: string[], to: string[], blob: string): Promise<string>;
  holds(credentials: SealedCallCredentials, texts: string[]): Promise<boolean[]>;
  credentialMatches(secret: string, publicKey: string): Promise<boolean>;
  sealKeySlot(identity: string[], inner: string, tagged: TaggedKeySlot): Promise<string>;
  openPasskeySlot(identity: string[], blob: string): Promise<string>;
  rotateKeySlots(rotation: RotationRequest, slots: RotatedSlot[]): Promise<string[]>;
  newAccountRoot(accountId: string, passkeyId: string, passkeyPublicKey: string): Promise<NewAccountRoot>;
  sealToRoot(kind: string, identity: string[], blob: string, rootPublicKey: string): Promise<string>;
  enrollKey(secret: string, slotIdentity: string[], rootCopy: string, rootPublicKey: string, appId: string): Promise<EnrolledKey>;
  status(): Promise<"ok" | "misconfigured">;
}

let testVault: ((env: Env) => VaultClient) | null = null;

/** For the tests only: run the vault in this Worker, or (null) go back to the binding. */
export function setVaultForTests(factory: ((env: Env) => VaultClient) | null): void {
  testVault = factory;
}

/**
 * A provider answer, or the vault's own refusal as a gateway error: 502
 * `provider_unavailable`, the same as a key that cannot be opened always was.
 */
/** The codes the vault refuses with (`v2/vault/src/call.js`): only these are logged by name. */
const VAULT_REFUSALS: ReadonlySet<string> = new Set(["bad_request", "destination_refused", "credential_unavailable", "misconfigured"]);

export function vaultAnswer(response: Response): Response {
  const code = response.headers.get(VAULT_ERROR_HEADER);
  if (code === null) return response;
  log("error", "provider_secret_unavailable", { vault: VAULT_REFUSALS.has(code) ? code : "unknown" });
  throw new GatewayError(502, "provider_unavailable", "The provider credential could not be used");
}

function bindingClient(binding: VaultBinding): VaultClient {
  return {
    // Awaited inside, so callers get a plain promise rather than the binding's own thenable.
    seal: async (kind, identity, plaintext, rootPublicKey) =>
      rootPublicKey === undefined ? await binding.seal(kind, [...identity], plaintext) : await binding.seal(kind, [...identity], plaintext, rootPublicKey),
    storeCopy: async (credentials, expiresAt) => await binding.storeCopy(credentials, expiresAt),
    reseal: async (kind, from, to, blob) => await binding.reseal(kind, [...from], [...to], blob),
    holds: async (credentials, texts) => await binding.holds(credentials, [...texts]),
    credentialMatches: async (secret, publicKey) => await binding.credentialMatches(secret, publicKey),
    sealKeySlot: async (identity, inner, tagged) =>
      await binding.sealKeySlot([...identity], inner, {
        publicKey: tagged.publicKey,
        tag: tagged.tag,
        signingPublicKey: tagged.signingPublicKey,
        ...(tagged.appId === undefined ? {} : { appId: tagged.appId }),
      }),
    openPasskeySlot: async (identity, blob) => await binding.openPasskeySlot([...identity], blob),
    rotateKeySlots: async (rotation, slots) => [...(await binding.rotateKeySlots({ ...rotation }, slots.map((slot) => ({ ...slot }))))],
    newAccountRoot: async (accountId, passkeyId, passkeyPublicKey) => {
      const { rootPublicKey, signingPublicKey, passkeySlot, passkeyTag, rootCopy } = await binding.newAccountRoot(accountId, passkeyId, passkeyPublicKey);
      return { rootPublicKey, signingPublicKey, passkeySlot, passkeyTag, rootCopy };
    },
    sealToRoot: async (kind, identity, blob, rootPublicKey) => await binding.sealToRoot(kind, [...identity], blob, rootPublicKey),
    enrollKey: async (secret, slotIdentity, rootCopy, rootPublicKey, appId) => {
      const { publicKey, sealedRoot, tag } = await binding.enrollKey(secret, [...slotIdentity], rootCopy, rootPublicKey, appId);
      return { publicKey, sealedRoot, tag };
    },
    status: async () => await binding.status(),
    call: async (input) => {
      const headers = new Headers(input.headers);
      headers.set(VAULT_CALL_HEADER, JSON.stringify(input.credentials));
      if (input.deadline !== undefined) headers.set(VAULT_DEADLINE_HEADER, String(input.deadline));
      const request = new Request(input.url, {
        method: input.method,
        headers,
        body: input.body,
        redirect: "manual",
        ...(input.signal === undefined ? {} : { signal: input.signal }),
      });
      return vaultAnswer(await binding.fetch(request));
    },
  };
}

/**
 * A seal that fails because a kms vault can't use cf-kms (`cf-kms: …`, a
 * `KmsError`), or because the vault's own settings are wrong, is an outage, not
 * the caller's mistake: `503 service_unavailable`, which the caller may retry,
 * logged once by its class. Every other failure, such as the vault refusing the
 * value itself, passes on as it is.
 */
async function sealing<T>(run: () => Promise<T>): Promise<T> {
  try {
    return await run();
  } catch (error) {
    const outage = error instanceof Error && (error.message.startsWith("cf-kms: ") || error.name === "VaultConfigurationError");
    if (!outage) throw error;
    log("error", "vault_seal_failed", { error: errorFacts(error) });
    throw new GatewayError(503, "service_unavailable", "The vault could not seal the key; try again shortly");
  }
}

/** The client with its seals answering an outage as `503` (`sealing`). */
function withSealOutages(client: VaultClient): VaultClient {
  return {
    ...client,
    seal: (kind, identity, plaintext, rootPublicKey) => sealing(() => client.seal(kind, identity, plaintext, rootPublicKey)),
    reseal: (kind, from, to, blob) => sealing(() => client.reseal(kind, from, to, blob)),
  };
}

/** The vault, through the `VAULT` binding. A deployment without one cannot send a provider key. */
export function vault(env: Env): VaultClient {
  if (testVault !== null) return withSealOutages(testVault(env));
  const binding = (env as unknown as { VAULT?: VaultBinding }).VAULT;
  if (binding === undefined) {
    log("error", "vault_unbound", {});
    throw new GatewayError(503, "service_unavailable", "The vault is not reachable");
  }
  return withSealOutages(bindingClient(binding));
}

const VAULT_STATUS_DEADLINE_MS = 1_000;

/**
 * The vault's own report for the health check: `misconfigured` when its
 * settings are missing or wrong, or when it cannot be reached in time.
 */
export async function vaultStatus(env: Env): Promise<"ok" | "misconfigured"> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const late = new Promise<"misconfigured">((resolve) => {
      timer = setTimeout(() => resolve("misconfigured"), VAULT_STATUS_DEADLINE_MS);
    });
    return await Promise.race([vault(env).status(), late]);
  } catch {
    return "misconfigured";
  } finally {
    clearTimeout(timer);
  }
}
