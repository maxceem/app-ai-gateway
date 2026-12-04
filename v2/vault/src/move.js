// @ts-check
/**
 * Moving an account to split keys (plan step 8j, phase 4). The root is made,
 * used and copied only here: the gateway Worker gets back sealed values it
 * cannot open.
 *
 * - `newAccountRoot`: turning split keys on. A new root, sealed to the first
 *   passkey's public key (its admin keyslot) with the passkey's root-made tag
 *   (`./tag.js`), the root's signing public key, and the temporary copy kept
 *   while the account moves, sealed with the KEK alone (kind `rootCopy`).
 *   The copy holds its own expiry, 30 days after it was made, set here so
 *   the gateway cannot move it; after that it fills no keyslot, and there is
 *   no way to renew it. Keyslots it filled before then stay.
 * - `sealToRoot`: a provider key or Cloudflare token the KEK alone opens,
 *   sealed again to the root's public key, without leaving the vault.
 * - `enrollKey`: an app key that proved itself on a request, given its
 *   keyslot and its tag from the temporary copy. Only an app key: what comes
 *   back is a keyslot inside the KEK, which no entrypoint opens for an app
 *   key.
 */
import { publicKeyOf } from "./hpke.js";
import { VaultBlobError, additionalData, open, seal, sealAs, secretContext } from "./seal.js";
import { credentialPublicKey, fromBase64Url, isSplit, newRoot, publicKeyHash, readPublicKey, sealRootToCredential, toBase64Url, usablePublicKey } from "./split.js";
import { rootSigningKey, tagCredential } from "./tag.js";

/** @typedef {import("./seal.js").VaultEnv} VaultEnv */

const PASSKEY_ID = /^psk_[0-9a-z]{20}$/u;

/** How long the temporary root copy fills keyslots: app keys enroll on their first use, so a month is plenty. */
export const ROOT_COPY_TTL_MS = 30 * 24 * 60 * 60_000;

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
 * @returns {Promise<{ rootPublicKey: string, signingPublicKey: string, passkeySlot: string, passkeyTag: string, rootCopy: string }>}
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
      rootCopy: await sealAs(env, "rootCopy", [accountId, await publicKeyHash(root.publicKey)], `${Date.now() + ROOT_COPY_TTL_MS}.${toBase64Url(root.privateKey)}`),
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

/**
 * An app key's keyslot, from the account's temporary root copy, while the
 * account moves to split keys. The gateway asks only after a request brought
 * the key itself, which proves the caller holds it. The copy must be the
 * account's own and match `rootPublicKey`.
 * @param {VaultEnv} env
 * @param {unknown} secret the app key, as the request sent it
 * @param {unknown} slotIdentity account, app key id, "api_key"
 * @param {unknown} rootCopy
 * @param {unknown} rootPublicKey
 * @param {unknown} appId the key's app, which its tag names
 * @returns {Promise<{ publicKey: string, sealedRoot: string, tag: string }>}
 */
export async function enrollKey(env, secret, slotIdentity, rootCopy, rootPublicKey, appId) {
  if (!Array.isArray(slotIdentity) || slotIdentity[2] !== "api_key") throw new VaultBlobError("only an app key enrolls");
  const context = secretContext("keySlot", slotIdentity);
  if (typeof secret !== "string" || secret === "") throw new VaultBlobError("no credential secret");
  if (typeof appId !== "string" || appId === "") throw new VaultBlobError("an app key enrolls with its app");
  const rootKey = publicKeyText(rootPublicKey);
  const [until = "", copy = ""] = (await open(env, "rootCopy", [context.accountId, await publicKeyHash(rootKey)], rootCopy)).split(".");
  if (!/^[1-9][0-9]{0,15}$/u.test(until) || Number(until) <= Date.now()) throw new VaultBlobError("the root copy has expired");
  const root = fromBase64Url(copy);
  try {
    if (root.length !== 32 || toBase64Url(await publicKeyOf(root)) !== rootKey) throw new VaultBlobError("the root copy does not match its public key");
    const publicKey = await credentialPublicKey(secret);
    const inner = await sealRootToCredential(root, publicKey, additionalData(context));
    const signing = await rootSigningKey(root);
    return {
      publicKey,
      sealedRoot: await sealAs(env, "keySlot", slotIdentity, inner),
      tag: await tagCredential(signing.privateKey, context.accountId ?? "", context.credentialId ?? "", "api_key", publicKey, appId),
    };
  } finally {
    root.fill(0);
  }
}
