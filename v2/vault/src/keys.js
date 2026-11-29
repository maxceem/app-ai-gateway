// @ts-check
/**
 * The key for this request: the one function every opening of a provider
 * key or Cloudflare token goes through (plan step 8j, "Rule for every later
 * step"). It opens the KEK layer, and, for an account with split keys on,
 * the account's root from the keyslot of the credential the request brought,
 * then the key with the root.
 *
 * Opened keys are kept in this isolate for a short while. The cache is keyed
 * by the blob, its whole identity, and a hash of the credential that opened
 * it, so a request reuses an opened key only when it brought the same
 * credential itself.
 */
import { VaultBlobError, additionalData, open, sealAs, secretContext } from "./seal.js";
import { encap } from "./hpke.js";
import { checkKeySlotValue, isSplit, openRootWithCredential, openSecretWithRoot, readPublicKey } from "./split.js";
import { rotationMatches, tagMatches } from "./tag.js";

/** @typedef {import("./seal.js").VaultEnv} VaultEnv */

/**
 * The credential a request brought, for a split-key account: its secret (an
 * app key as the app sent it; an iOS share later), and its keyslot, sealed,
 * with the ids it is sealed to (account, credential, kind).
 * @typedef {{ readonly secret: string, readonly slot: string, readonly slotIdentity: readonly string[] }} RequestCredential
 */

/**
 * What one call opens, so a call that carries a provider key and a Cloudflare
 * token opens the account's root once.
 * @typedef {{ root?: Promise<Uint8Array> }} CallMemo
 */

/**
 * The kinds a request may open: a connection's own credentials, or a copy
 * stored for work with no app request.
 * @typedef {"providerKey" | "cloudflareGatewayToken" | "storedProviderKey" | "storedCloudflareToken"} OpenableKind
 */

const CACHE_TTL_MS = 10 * 60_000;
const CACHE_MAX = 10_000;

/** @type {Map<string, { value: string, at: number }>} */
const openedCache = new Map();

/** For the tests: forget every opened key. */
export function forgetOpenedKeys() {
  openedCache.clear();
}

/** @param {string} text */
async function sha256(text) {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  let hex = "";
  for (const byte of digest) hex += byte.toString(16).padStart(2, "0");
  return hex;
}

/**
 * When a stored copy stops opening, from its identity's last id.
 * @param {readonly string[]} identity
 */
export function storedUntil(identity) {
  const raw = identity[identity.length - 1] ?? "";
  return /^[1-9][0-9]{0,15}$/u.test(raw) ? Number(raw) : NaN;
}

/** @param {unknown} credential @returns {RequestCredential | null} */
export function readRequestCredential(credential) {
  if (credential === undefined || credential === null) return null;
  if (typeof credential !== "object") throw new VaultBlobError("invalid credential");
  const { secret, slot, slotIdentity } = /** @type {Record<string, unknown>} */ (credential);
  if (typeof secret !== "string" || secret === "" || typeof slot !== "string") throw new VaultBlobError("invalid credential");
  if (!Array.isArray(slotIdentity) || slotIdentity.length !== 3 || !slotIdentity.every((id) => typeof id === "string")) {
    throw new VaultBlobError("invalid credential");
  }
  return { secret, slot, slotIdentity: /** @type {string[]} */ (slotIdentity) };
}

/**
 * The account's root, from the credential's keyslot. The keyslot must belong
 * to the same account as the key it opens.
 * @param {VaultEnv} env
 * @param {RequestCredential} credential
 * @param {string} accountId
 * @param {AbortSignal} [signal]
 * @param {number} [until]
 */
async function rootFor(env, credential, accountId, signal, until) {
  if (credential.slotIdentity[0] !== accountId) throw new VaultBlobError("the credential belongs to another account");
  const sealed = await open(env, "keySlot", credential.slotIdentity, credential.slot, signal, until);
  try {
    return await openRootWithCredential(credential.secret, additionalData(secretContext("keySlot", credential.slotIdentity)), sealed);
  } catch {
    throw new VaultBlobError("the keyslot does not open with this credential");
  }
}

/**
 * Opens one credential for this request.
 * @param {VaultEnv} env
 * @param {OpenableKind} kind
 * @param {readonly string[]} identity
 * @param {string} blob
 * @param {{ credential?: RequestCredential | null, memo?: CallMemo, signal?: AbortSignal, until?: number }} [options]
 * @returns {Promise<string>}
 */
export async function keyForRequest(env, kind, identity, blob, options = {}) {
  const stored = kind === "storedProviderKey" || kind === "storedCloudflareToken";
  // Checked before the cache, so a copy never outlives its own time.
  if (stored && !(storedUntil(identity) > Date.now())) throw new VaultBlobError("the stored copy has expired");
  const credential = options.credential ?? null;
  const tag = credential === null ? "" : `${credential.slotIdentity.join("\u0001")}\u0001${await sha256(credential.secret)}`;
  const cacheKey = [kind, ...identity, blob, tag].join("\u0000");
  const cached = openedCache.get(cacheKey);
  if (cached !== undefined && Date.now() - cached.at < CACHE_TTL_MS) return cached.value;

  const text = await open(env, kind, identity, blob, options.signal, options.until);
  /** @type {string} */
  let value = text;
  if (isSplit(text)) {
    // A stored copy is the key itself, never something still sealed to a root.
    if (stored || credential === null) throw new VaultBlobError("this key opens only with the app's credential");
    const memo = options.memo ?? {};
    memo.root ??= rootFor(env, credential, identity[0] ?? "", options.signal, options.until);
    try {
      value = await openSecretWithRoot(await memo.root, additionalData(secretContext(kind, identity)), text);
    } catch (error) {
      if (error instanceof VaultBlobError) throw error;
      throw new VaultBlobError("the key does not open with this account's root");
    }
  }
  openedCache.delete(cacheKey);
  if (openedCache.size >= CACHE_MAX) {
    const oldest = openedCache.keys().next().value;
    if (oldest !== undefined) openedCache.delete(oldest);
  }
  openedCache.set(cacheKey, { value, at: Date.now() });
  return value;
}

/** The credentials a keyslot can be made for: an app key, an iOS share, a passkey. */
const SLOT_KINDS = new Set(["api_key", "ios_share", "passkey"]);

/**
 * A keyslot the browser made (split keys, phase 2): the account's root sealed
 * to a new credential's public key, which the browser could do because a
 * passkey unlocked the root there. The vault adds the KEK layer, as for every
 * keyslot. The root and the credential's secret never reach the server.
 *
 * With `tagged` (phase 5), the keyslot comes with its root-made tag
 * (`./tag.js`), which must check out with the account's signing public key
 * for exactly this credential and public key; otherwise nothing is sealed.
 * @param {VaultEnv} env
 * @param {unknown} identity the keyslot's: account, credential id, kind
 * @param {unknown} inner
 * @param {{ publicKey?: unknown, tag?: unknown, signingPublicKey?: unknown }} [tagged]
 * @returns {Promise<string>}
 */
export async function sealKeySlot(env, identity, inner, tagged) {
  if (!Array.isArray(identity) || !SLOT_KINDS.has(identity[2])) throw new VaultBlobError("not a keyslot identity");
  const context = secretContext("keySlot", identity);
  try {
    checkKeySlotValue(inner);
  } catch {
    throw new VaultBlobError("not a keyslot");
  }
  if (tagged !== undefined && tagged !== null) {
    // A point X25519 refuses, such as all zeros, would make a keyslot anyone could open.
    try {
      await encap(readPublicKey(tagged.publicKey));
    } catch {
      throw new VaultBlobError("not a usable public key");
    }
    const valid = await tagMatches(tagged.signingPublicKey, tagged.tag, context.accountId ?? "", context.credentialId ?? "", context.credentialKind ?? "", tagged.publicKey);
    if (!valid) throw new VaultBlobError("the tag was not made with the account's root for this credential");
  }
  return sealAs(env, "keySlot", identity, /** @type {string} */ (inner));
}

/**
 * Opens a keyslot's KEK layer for the browser, for the one kind given.
 * @param {VaultEnv} env
 * @param {"passkey" | "api_key"} kind
 * @param {unknown} identity
 * @param {unknown} blob
 */
async function slotForBrowser(env, kind, identity, blob) {
  if (!Array.isArray(identity) || identity[2] !== kind) throw new VaultBlobError(`only a keyslot of kind ${kind} opens here`);
  const inner = await open(env, "keySlot", identity, blob);
  try {
    return checkKeySlotValue(inner);
  } catch {
    throw new VaultBlobError("not a keyslot");
  }
}

/**
 * A passkey's keyslot without its KEK layer, for the browser to open with the
 * passkey's PRF output (split keys, phase 2). Only a passkey's keyslot, and
 * an app key's to a browser that holds the key ({@link openAppKeySlot}),
 * leave the vault this way: what comes out is still sealed to a key only the
 * credential gives.
 * @param {VaultEnv} env
 * @param {unknown} identity the keyslot's: account, passkey id, "passkey"
 * @param {unknown} blob
 * @returns {Promise<string>}
 */
export function openPasskeySlot(env, identity, blob) {
  if (!Array.isArray(identity) || identity[2] !== "passkey") return Promise.reject(new VaultBlobError("only a passkey's keyslot opens for the browser"));
  return slotForBrowser(env, "passkey", identity, blob);
}

/**
 * An app key's keyslot without its KEK layer (split keys, phase 5): the way
 * back when every passkey is lost. The browser holds the app key itself, so
 * it opens the root with it and adds a new passkey. What comes out is still
 * sealed to the key's own public key, so it is worth nothing to anyone who
 * lacks the key; a copy of the data and the KEK holds the same already.
 * @param {VaultEnv} env
 * @param {unknown} identity the keyslot's: account, app key id, "api_key"
 * @param {unknown} blob
 * @returns {Promise<string>}
 */
export function openAppKeySlot(env, identity, blob) {
  return slotForBrowser(env, "api_key", identity, blob);
}

/** How far ahead a rotation request may lapse: it is signed in the browser just before it is sent. */
const ROTATION_WINDOW_MS = 10 * 60_000;

/**
 * Root rotation (split keys, phase 5): the keyslots of the new root, sealed
 * with the KEK, for the credentials the browser kept.
 *
 * - The request must be signed with the old root's signing key, and not
 *   have lapsed, so only a holder of the old root can replace it.
 * - Each kept credential's stored tag must check out with the old root's
 *   signing key, so a credential planted in the stored data is never given
 *   the new root; and its new tag with the new root's, as for any keyslot.
 *
 * Nothing about provider keys passes here: rotation removes them, and the
 * customer enters them again (owner, 2026-11-29).
 * @param {VaultEnv} env
 * @param {unknown} rotation the old root and its signing key, the new root and its signing key, the expiry and the signature
 * @param {unknown} slots each kept credential: kind, id, stored public key, stored tag, new keyslot and new tag
 * @returns {Promise<string[]>} the keyslots, in the order given
 */
export async function rotateKeySlots(env, rotation, slots) {
  if (typeof rotation !== "object" || rotation === null || !Array.isArray(slots)) throw new VaultBlobError("not a rotation");
  const { accountId, rootPublicKey, signingPublicKey, newRootPublicKey, newSigningPublicKey, expiresAt, signature } = /** @type {Record<string, any>} */ (rotation);
  const now = Date.now();
  if (typeof expiresAt !== "number" || !(expiresAt > now) || expiresAt > now + ROTATION_WINDOW_MS) throw new VaultBlobError("the rotation request has lapsed");
  const signed = { accountId, rootPublicKey, newRootPublicKey, newSigningPublicKey, expiresAt };
  if (!(await rotationMatches(signingPublicKey, signature, signed))) throw new VaultBlobError("the rotation request was not signed with the account's root");
  /** @type {string[]} */
  const sealed = [];
  for (const slot of slots) {
    if (typeof slot !== "object" || slot === null) throw new VaultBlobError("not a keyslot");
    const { kind, id, publicKey, storedTag, inner, tag } = /** @type {Record<string, any>} */ (slot);
    if (!(await tagMatches(signingPublicKey, storedTag, accountId, id, kind, publicKey))) {
      throw new VaultBlobError(`the stored tag of ${typeof id === "string" ? id : "a credential"} was not made with the account's root`);
    }
    sealed.push(await sealKeySlot(env, [accountId, id, kind], inner, { publicKey, tag, signingPublicKey: newSigningPublicKey }));
  }
  return sealed;
}
