// @ts-check
/**
 * Turning split keys on (plan step 8j, phase 4). The root is made only here,
 * and the gateway Worker gets back sealed values it cannot open.
 *
 * - `newAccountRoot`: preparing an account for split keys. A new root,
 *   sealed only to the first passkey's public key (its admin keyslot), with
 *   the passkey's root-made tag (`./tag.js`) and the root's signing public
 *   key. No other copy of the root is kept: the vault forgets it once these
 *   are sealed, so from here on only a passkey in the console opens it.
 * - `sealToRoot`: a provider key or Cloudflare token the KEK alone opens,
 *   sealed again to the root's public key, without leaving the vault. Turning
 *   split keys on does this once for every stored key. Sealing needs only
 *   the root's public key.
 */
import { VaultBlobError, additionalData, open, seal, sealAs, secretContext } from "./seal.js";
import { isSplit, newRoot, readPublicKey, sealRootToCredential, usablePublicKey } from "./split.js";
import { rootSigningKey, tagCredential } from "./tag.js";

/** @typedef {import("./seal.js").VaultEnv} VaultEnv */

const PASSKEY_ID = /^psk_[0-9a-z]{20}$/u;

/** @param {unknown} value @returns {string} */
function publicKeyText(value) {
  try {
    readPublicKey(value);
  } catch {
    throw new VaultBlobError("not a public key");
  }
  return /** @type {string} */ (value);
}

/**
 * A new root for an account turning split keys on.
 * @param {VaultEnv} env
 * @param {unknown} accountId
 * @param {unknown} passkeyId the first passkey's id, which its keyslot is bound to
 * @param {unknown} passkeyPublicKey the key pair the browser derived from the passkey's PRF output
 * @returns {Promise<{ rootPublicKey: string, signingPublicKey: string, passkeySlot: string, passkeyTag: string }>}
 */
export async function newAccountRoot(env, accountId, passkeyId, passkeyPublicKey) {
  if (typeof accountId !== "string" || accountId === "" || typeof passkeyId !== "string" || !PASSKEY_ID.test(passkeyId)) {
    throw new VaultBlobError("not a passkey's identity");
  }
  const passkey = publicKeyText(passkeyPublicKey);
  try {
    await usablePublicKey(passkey);
  } catch {
    throw new VaultBlobError("not a usable public key");
  }
  const root = await newRoot();
  try {
    const slotIdentity = [accountId, passkeyId, "passkey"];
    /** @type {string} */
    let inner;
    try {
      inner = await sealRootToCredential(root.privateKey, passkey, additionalData(secretContext("keySlot", slotIdentity)));
    } catch {
      // Such as a point X25519 refuses: nothing could ever open what is sealed to it.
      throw new VaultBlobError("not a usable public key");
    }
    const signing = await rootSigningKey(root.privateKey);
    return {
      rootPublicKey: root.publicKey,
      signingPublicKey: signing.publicKey,
      passkeySlot: await sealAs(env, "keySlot", slotIdentity, inner),
      passkeyTag: await tagCredential(signing.privateKey, accountId, passkeyId, "passkey", passkey),
    };
  } finally {
    root.privateKey.fill(0);
  }
}

/**
 * A provider key or Cloudflare token that the KEK alone opens, sealed to the
 * root's public key inside the KEK, under the same identity. A value that is
 * already sealed to a root is refused: it is never sealed twice.
 * @param {VaultEnv} env
 * @param {string} kind
 * @param {unknown} identity
 * @param {unknown} blob
 * @param {unknown} rootPublicKey
 * @returns {Promise<string>}
 */
export async function sealToRoot(env, kind, identity, blob, rootPublicKey) {
  if (kind !== "providerKey" && kind !== "cloudflareGatewayToken") throw new VaultBlobError("only a provider key or a Cloudflare token is sealed to a root");
  const root = publicKeyText(rootPublicKey);
  const opened = await open(env, kind, identity, blob);
  if (isSplit(opened)) throw new VaultBlobError("this value is already sealed to a root");
  return seal(env, kind, identity, opened, root);
}
