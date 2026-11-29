/**
 * Split keys in the browser (plan step 8j): a passkey unlocks the account's
 * root here, and app keys and iOS shares are made here with it, so the server
 * never sees the root or a new credential.
 *
 * What only this page holds, in memory:
 * - a passkey's PRF output and the key pair made from it;
 * - the account's root, for one action, then wiped;
 * - a new app key or iOS share, until the person has copied it.
 *
 * Wiping is best effort: JavaScript can't wipe every copy (the vault's HPKE
 * code copies its inputs, and the browser keeps its own), so it only shortens
 * how long a value stays in this page's memory.
 *
 * None of them is logged, stored, put in a URL or sent anywhere. The server
 * gets public keys, a key's hash and prefix, and keyslots: the root sealed to
 * a credential's public key.
 *
 * The crypto is the vault's own code (`@vault`, plain WebCrypto), so a keyslot
 * made here opens in the vault exactly as one the vault made, and the other
 * way round. Only the passkey's key pair and opening its keyslot are written
 * here, because the vault never does either.
 */
import type { OperationRequest, OperationResponse } from "@contracts/catalog";
import { deriveKeyPair, expand, extract, openBase, publicKeyOf } from "@vault/hpke.js";
import { additionalData, secretContext } from "@vault/seal.js";
import { credentialPublicKey, fromBase64Url, sealRootToCredential, toBase64Url } from "@vault/split.js";
import { call } from "./api";

export type SplitKeys = OperationResponse<"getSplitKeys">;
export type SplitKeyMode = SplitKeys["mode"];
type SlotKind = "api_key" | "ios_share" | "passkey";

/** Whether new credentials are made in this browser: while the account moves to split keys, and once they are on. */
export const splitKeysActive = (split: SplitKeys | undefined): split is SplitKeys =>
  split?.mode === "migrating" || split?.mode === "on";

/** A problem this file explains in plain words. Its message never holds a secret. */
export class SplitKeyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SplitKeyError";
  }
}

export const UNSUPPORTED_BROWSER =
  "This browser can't use split keys. They need a browser and a passkey that support the passkey PRF feature. Use a current version of Chrome, Edge, Safari or Firefox, with a passkey saved in iCloud Keychain, Google Password Manager or a security key that supports it.";

const encoder = new TextEncoder();
/** What the vault and the server name these values with (`v2/vault/src/split.js`, the catalog). */
const PASSKEY_INFO = "agw passkey key v1";
const KEYSLOT_INFO = "agw split key v1 keyslot";
const SPLIT_PREFIX = "agwsplit1.";
const ROOT_BYTES = 32;

/** A keyslot's additional data, built by the vault's own code: the account, the credential and its kind. */
function slotData(accountId: string, credentialId: string, kind: SlotKind): Uint8Array {
  return additionalData(secretContext("keySlot", [accountId, credentialId, kind]));
}

// ---------------------------------------------------------------------------
// Passkeys (WebAuthn with the PRF extension)

const RP_NAME = "App AI Gateway";
const PROMPT_TIMEOUT_MS = 120_000;

/**
 * Whether this browser can take part at all: WebAuthn, and X25519 in
 * WebCrypto. Whether the passkey itself gives a PRF output shows only once it
 * is asked, so that is checked there too. There is no fallback.
 */
export async function browserSupportsSplitKeys(): Promise<boolean> {
  if (typeof PublicKeyCredential === "undefined" || !navigator.credentials) return false;
  try {
    await crypto.subtle.generateKey({ name: "X25519" }, false, ["deriveBits"]);
  } catch {
    return false;
  }
  if ("getClientCapabilities" in PublicKeyCredential) {
    try {
      const capabilities = await PublicKeyCredential.getClientCapabilities();
      if (capabilities["extension:prf"] === false) return false;
    } catch {
      // Unknown: the prompt tells.
    }
  }
  return true;
}

/** A WebAuthn refusal in plain words. */
function promptProblem(error: unknown): Error {
  const name = error instanceof DOMException || error instanceof Error ? error.name : "";
  if (name === "NotAllowedError") return new SplitKeyError("The passkey prompt was closed or timed out. Nothing was changed.");
  if (name === "NotSupportedError") return new SplitKeyError(UNSUPPORTED_BROWSER);
  if (name === "SecurityError") return new SplitKeyError("The browser refused to use a passkey on this address.");
  return new SplitKeyError("The passkey could not be used. Nothing was changed.");
}

type PrfOutputs = AuthenticationExtensionsPRFOutputs | undefined;

/** The PRF output, copied out, with the browser's own copy wiped. One shorter than 32 bytes is refused. */
function prfOutput(outputs: PrfOutputs): Uint8Array | null {
  const first = outputs?.results?.first;
  if (first === undefined) return null;
  const view = first instanceof ArrayBuffer ? new Uint8Array(first) : new Uint8Array(first.buffer, first.byteOffset, first.byteLength);
  const copy = Uint8Array.from(view);
  view.fill(0);
  if (copy.length < 32) {
    copy.fill(0);
    throw new SplitKeyError(UNSUPPORTED_BROWSER);
  }
  return copy;
}

/** Refuses at once, before any await, a browser with no passkeys at all. */
function requirePasskeys(): void {
  if (typeof PublicKeyCredential === "undefined" || !navigator.credentials) throw new SplitKeyError(UNSUPPORTED_BROWSER);
}

function prfInput(salt: string): AuthenticationExtensionsClientInputs {
  return { prf: { eval: { first: fromBase64Url(salt) } } };
}

function asPasskey(credential: Credential | null): PublicKeyCredential {
  if (credential === null || credential.type !== "public-key") throw new SplitKeyError("The browser did not return a passkey. Nothing was changed.");
  return credential as PublicKeyCredential;
}

/**
 * Makes a new passkey with the PRF extension, for turning split keys on.
 * `prf` is null when the authenticator gives its output only when the passkey
 * is used, not when it is made: then {@link evaluatePasskey} asks once more.
 */
export async function createPasskey(salt: string, person: { name: string; displayName: string }): Promise<{ credentialId: string; prf: Uint8Array | null }> {
  requirePasskeys();
  let credential: PublicKeyCredential;
  try {
    credential = asPasskey(
      await navigator.credentials.create({
        publicKey: {
          rp: { name: RP_NAME },
          // Random, so a new passkey never replaces another one on the authenticator.
          user: { id: crypto.getRandomValues(new Uint8Array(16)), name: person.name, displayName: person.displayName },
          // The server never checks passkey signatures: a wrong passkey simply can't open its keyslot.
          challenge: crypto.getRandomValues(new Uint8Array(32)),
          pubKeyCredParams: [
            { type: "public-key", alg: -7 },
            { type: "public-key", alg: -257 },
          ],
          // Always with user verification: an authenticator gives another PRF output without it.
          authenticatorSelection: { residentKey: "preferred", userVerification: "required" },
          attestation: "none",
          timeout: PROMPT_TIMEOUT_MS,
          extensions: prfInput(salt),
        },
      }),
    );
  } catch (error) {
    throw error instanceof SplitKeyError ? error : promptProblem(error);
  }
  const outputs = credential.getClientExtensionResults().prf;
  const prf = prfOutput(outputs);
  if (prf === null && outputs?.enabled !== true) throw new SplitKeyError(UNSUPPORTED_BROWSER);
  return { credentialId: toBase64Url(new Uint8Array(credential.rawId)), prf };
}

/** Asks for one of these passkeys, and gives the PRF output for the account's salt. */
export async function evaluatePasskey(salt: string, credentialIds: readonly string[]): Promise<{ credentialId: string; prf: Uint8Array }> {
  requirePasskeys();
  let credential: PublicKeyCredential;
  try {
    credential = asPasskey(
      await navigator.credentials.get({
        publicKey: {
          challenge: crypto.getRandomValues(new Uint8Array(32)),
          allowCredentials: credentialIds.map((id) => ({ type: "public-key", id: fromBase64Url(id) })),
          userVerification: "required",
          timeout: PROMPT_TIMEOUT_MS,
          extensions: prfInput(salt),
        },
      }),
    );
  } catch (error) {
    throw error instanceof SplitKeyError ? error : promptProblem(error);
  }
  const prf = prfOutput(credential.getClientExtensionResults().prf);
  if (prf === null) throw new SplitKeyError(UNSUPPORTED_BROWSER);
  return { credentialId: toBase64Url(new Uint8Array(credential.rawId)), prf };
}

// ---------------------------------------------------------------------------
// Keys

/**
 * A passkey's X25519 key pair from its PRF output, as the catalog describes
 * (`turnOnSplitKeys`). A browser without X25519 in WebCrypto gets the plain
 * message, not WebCrypto's own error.
 */
async function passkeyKeyPair(prf: Uint8Array) {
  try {
    return await deriveKeyPair(await expand(await extract(new Uint8Array(0), prf), encoder.encode(PASSKEY_INFO), 32));
  } catch (error) {
    if (error instanceof Error && error.name === "NotSupportedError") throw new SplitKeyError(UNSUPPORTED_BROWSER);
    throw error;
  }
}

/** The public key turning split keys on sends. The private key is wiped at once. */
export async function passkeyPublicKey(prf: Uint8Array): Promise<string> {
  const pair = await passkeyKeyPair(prf);
  pair.privateKey.fill(0);
  return toBase64Url(pair.publicKey);
}

/** The root a passkey's keyslot holds (`unlockPasskey`), opened with the passkey's PRF output. */
export async function openPasskeySlot(prf: Uint8Array, sealedRoot: string, accountId: string, passkeyId: string): Promise<Uint8Array> {
  const { privateKey } = await passkeyKeyPair(prf);
  try {
    return await openWithPasskeyKey(privateKey, sealedRoot, accountId, passkeyId);
  } finally {
    privateKey.fill(0);
  }
}

/** The same, with the passkey's private key already made from its PRF output. */
async function openWithPasskeyKey(privateKey: Uint8Array, sealedRoot: string, accountId: string, passkeyId: string): Promise<Uint8Array> {
  const parts = sealedRoot.startsWith(SPLIT_PREFIX) ? sealedRoot.slice(SPLIT_PREFIX.length).split(".") : [];
  let root: Uint8Array | null = null;
  try {
    if (parts.length !== 2) throw new Error("not a keyslot");
    root = await openBase({
      privateKey,
      enc: fromBase64Url(parts[0]!),
      info: encoder.encode(KEYSLOT_INFO),
      aad: slotData(accountId, passkeyId, "passkey"),
      ciphertext: fromBase64Url(parts[1]!),
    });
    if (root.length !== ROOT_BYTES) throw new Error("not a root");
    return root;
  } catch {
    root?.fill(0);
    throw new SplitKeyError("This passkey did not unlock your keys. Use the passkey that turned split keys on.");
  }
}

/**
 * Refuses a root that is not the account's (#280): a keyslot changed in the
 * stored data could hold another root, and anything sealed with it would
 * belong to whoever changed it. `root_public_key` is stored next to the
 * keyslot, so this catches a changed keyslot on its own, not someone who can
 * change both; phase 5's root-made tag is the real anchor.
 */
export async function checkRoot(root: Uint8Array, rootPublicKey: string | null): Promise<void> {
  if (rootPublicKey !== null && toBase64Url(await publicKeyOf(root)) === rootPublicKey) return;
  throw new SplitKeyError(
    "Your passkey opened a root that is not your account's, so it was not used and nothing was made. The gateway's stored data may have been changed. Don't make new keys until this is checked.",
  );
}

const BASE36 = "0123456789abcdefghijklmnopqrstuvwxyz";
const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

/** Random letters, every one as likely as the next, as the server makes them. */
function randomString(length: number, alphabet: string): string {
  const limit = 256 - (256 % alphabet.length);
  let result = "";
  while (result.length < length) {
    for (const byte of crypto.getRandomValues(new Uint8Array(64))) {
      if (byte < limit && result.length < length) result += alphabet[byte % alphabet.length]!;
    }
  }
  return result;
}

async function sha256Hex(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", encoder.encode(text)));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** A new app key, and what `addSealedAppKey` is sent for it. The key itself stays here. */
export async function newAppKey(root: Uint8Array, accountId: string, rootPublicKey: string, name: string) {
  const key = `agw_${randomString(48, BASE62)}`;
  const id = `key_${randomString(20, BASE36)}`;
  const publicKey = await credentialPublicKey(key);
  const body: OperationRequest<"addSealedAppKey"> = {
    id,
    name,
    key_hash: await sha256Hex(key),
    key_prefix: key.slice(0, 12),
    public_key: publicKey,
    sealed_root: await sealRootToCredential(root, publicKey, slotData(accountId, id, "api_key")),
    root_public_key: rootPublicKey,
  };
  return { key, body };
}

/** A new iOS share, and what `createAppKeyShare` is sent for it. The share itself stays here. */
export async function newShare(root: Uint8Array, accountId: string, rootPublicKey: string, name: string) {
  const id = `shr_${randomString(20, BASE36)}`;
  const share = `${id}.${toBase64Url(crypto.getRandomValues(new Uint8Array(32)))}`;
  const publicKey = await credentialPublicKey(share);
  const body: OperationRequest<"createAppKeyShare"> = {
    id,
    name,
    public_key: publicKey,
    sealed_root: await sealRootToCredential(root, publicKey, slotData(accountId, id, "ios_share")),
    root_public_key: rootPublicKey,
  };
  return { share, body };
}

// ---------------------------------------------------------------------------
// Unlocking, for one action

/**
 * Unlocks the account's root with one of its passkeys, and gives it to
 * `make`, which seals what the action needs with it, here and with no
 * request. The root is wiped (best effort) as soon as `make` ends, so it is
 * not held while anything is sent: the caller sends what `make` returned.
 *
 * The passkey prompt is the first thing that happens, so it stays inside the
 * click that asked for it. The PRF output is wiped once the passkey's key is
 * made from it. The state is read again after the prompt: it must still have
 * split keys on or moving, and the root is checked against its
 * `root_public_key` before `make` sees it.
 */
export async function withUnlockedRoot<T>(split: SplitKeys, make: (root: Uint8Array, rootPublicKey: string) => Promise<T>): Promise<T> {
  if (!splitKeysActive(split) || split.passkeys.length === 0) {
    throw new SplitKeyError("Split keys are off for this account, so there is nothing to unlock. Reload the page.");
  }
  const { credentialId, prf } = await evaluatePasskey(
    split.prf_salt,
    split.passkeys.map((passkey) => passkey.credential_id),
  );
  let privateKey: Uint8Array;
  try {
    privateKey = (await passkeyKeyPair(prf)).privateKey;
  } finally {
    prf.fill(0);
  }
  let root: Uint8Array | null = null;
  try {
    const passkey = split.passkeys.find((entry) => entry.credential_id === credentialId);
    if (passkey === undefined) throw new SplitKeyError("That passkey is not one of this account's. Use the passkey that turned split keys on.");
    const [unlocked, current] = await Promise.all([
      call("unlockPasskey", { params: { passkey: passkey.id } }),
      call("getSplitKeys"),
    ]);
    if (!splitKeysActive(current)) throw new SplitKeyError("Split keys were turned off meanwhile, so nothing was made. Reload the page.");
    root = await openWithPasskeyKey(privateKey, unlocked.sealed_root, split.account_id, passkey.id);
    privateKey.fill(0);
    await checkRoot(root, current.root_public_key);
    return await make(root, current.root_public_key!);
  } finally {
    privateKey.fill(0);
    root?.fill(0);
  }
}
