// @ts-check
/**
 * Root-made tags (split keys, plan step 8j, phase 5): proof that a credential
 * was made by someone who held the account's root.
 *
 * An account's root gives a second key pair, for signing: ML-DSA-44
 * (FIPS 204, `./pq.js`), whose 32-byte seed is HKDF-SHA256 of the root with
 * its own label. A post-quantum signature, so that a future quantum computer
 * can't forge a tag and plant a credential that a rotation would trust. Its public key is stored next
 * to the root's (`account_key_root.signing_public_key`). Whoever makes a
 * keyslot with the root also signs a **tag** over what the keyslot is for:
 * the account, the credential's id and kind, its public key, and for an app
 * key or iOS share its app, whose ids are never reused (so a tag can't be
 * replayed after its app is deleted). So:
 *
 * - the server checks a tag when a keyslot is stored, with the stored
 *   signing public key: a person signed in to the console without the root
 *   can't add a passkey, or a keyslot that a later rotation would trust;
 * - root rotation (in the browser, with the root) seals the new root only to
 *   credentials whose tag checks out with the signing key it derives from
 *   the root it opened, so a key planted in the stored data never becomes a
 *   working one.
 *
 * The same key signs a root rotation request: only a holder of the old root
 * can replace it.
 *
 * Every signed message names its purpose, so a tag is never read as another
 * kind of signature, nor a rotation request as a tag. Plain WebCrypto, so the
 * console runs the same code (with its own ML-DSA-44, `./pq.js`).
 */
import { expand, extract } from "./hpke.js";
import { ML_DSA_44, mlDsa44 } from "./pq.js";
import { SplitKeyError, fromBase64Url, readBase64UrlBytes, readPublicKey, toBase64Url } from "./split.js";

const SIGNING_INFO = "agw root signing key v2";
const TAG_PURPOSE = "agw credential tag v2";
const ROTATION_PURPOSE = "agw root rotation v2";

const encoder = new TextEncoder();

/**
 * A signing public key as stored: base64url of an ML-DSA-44 public key
 * (1312 bytes), written the one way.
 * @param {unknown} value
 */
export function readSigningPublicKey(value) {
  return readBase64UrlBytes(value, ML_DSA_44.publicKeyBytes, "a signing public key");
}

/**
 * The root's signing key pair. The private key can only sign; its seed is
 * wiped once imported.
 * @param {Uint8Array} root
 * @returns {Promise<{ privateKey: import("./pq.js").Signer, publicKey: string }>}
 */
export async function rootSigningKey(root) {
  if (root.length !== 32) throw new SplitKeyError("a root key is 32 bytes");
  const prk = await extract(new Uint8Array(0), root);
  const seed = await expand(prk, encoder.encode(SIGNING_INFO), ML_DSA_44.seedBytes);
  prk.fill(0);
  try {
    const [privateKey, publicKey] = await Promise.all([mlDsa44.signer(seed), mlDsa44.publicKey(seed)]);
    return { privateKey, publicKey: toBase64Url(publicKey) };
  } finally {
    seed.fill(0);
  }
}

/** The root's signing public key, as stored. @param {Uint8Array} root */
export async function signingPublicKey(root) {
  return (await rootSigningKey(root)).publicKey;
}

/**
 * What a tag signs: its purpose and each id, as sorted JSON.
 * @param {Record<string, string>} fields
 */
function message(fields) {
  const entries = Object.entries(fields).sort(([left], [right]) => (left < right ? -1 : left > right ? 1 : 0));
  return encoder.encode(JSON.stringify(Object.fromEntries(entries)));
}

/**
 * A credential's identity as a tag binds it: a passkey has no app, and an
 * app key or iOS share always names one.
 * @param {string} accountId
 * @param {string} credentialId
 * @param {string} credentialKind
 * @param {string} publicKey base64url
 * @param {string | null | undefined} appId
 */
function tagFields(accountId, credentialId, credentialKind, publicKey, appId) {
  for (const value of [accountId, credentialId, credentialKind]) {
    if (typeof value !== "string" || value === "") throw new SplitKeyError("a tag names its credential");
  }
  /** @type {Record<string, string>} */
  const fields = { purpose: TAG_PURPOSE, accountId, credentialId, credentialKind, publicKey: toBase64Url(readPublicKey(publicKey)) };
  if (credentialKind === "passkey") return fields;
  if (typeof appId !== "string" || appId === "") throw new SplitKeyError("an app key's or share's tag names its app");
  return { ...fields, appId };
}

/**
 * A credential's tag, signed with the root's signing key.
 * @param {import("./pq.js").Signer} signingKey from {@link rootSigningKey}
 * @param {string} accountId
 * @param {string} credentialId
 * @param {string} credentialKind
 * @param {string} publicKey the credential's, base64url
 * @param {string | null} [appId] the app of an app key or iOS share
 * @returns {Promise<string>} base64url
 */
export async function tagCredential(signingKey, accountId, credentialId, credentialKind, publicKey, appId = null) {
  const fields = tagFields(accountId, credentialId, credentialKind, publicKey, appId);
  return toBase64Url(await signingKey.sign(message(fields)));
}

/**
 * Whether a signature is a valid ML-DSA-44 signature over `fields` by the
 * signing public key given. Anything malformed is simply not a match.
 * @param {unknown} signingPublic base64url
 * @param {unknown} signature base64url
 * @param {() => Record<string, string>} fields what was signed; a throw is not a match
 */
async function signatureMatches(signingPublic, signature, fields) {
  if (typeof signingPublic !== "string" || typeof signature !== "string") return false;
  try {
    const bytes = fromBase64Url(signature);
    if (bytes.length !== ML_DSA_44.signatureBytes) return false;
    return await mlDsa44.verify(readSigningPublicKey(signingPublic), bytes, message(fields()));
  } catch {
    return false;
  }
}

/**
 * Whether a tag was signed by the root whose signing public key is given,
 * for exactly this credential. Anything malformed is simply not a match.
 * @param {unknown} signingPublic base64url
 * @param {unknown} tag base64url
 * @param {string} accountId
 * @param {string} credentialId
 * @param {string} credentialKind
 * @param {unknown} publicKey the credential's, base64url
 * @param {unknown} [appId] the app of an app key or iOS share
 * @returns {Promise<boolean>}
 */
export async function tagMatches(signingPublic, tag, accountId, credentialId, credentialKind, publicKey, appId = null) {
  if (typeof publicKey !== "string") return false;
  return signatureMatches(signingPublic, tag, () => tagFields(accountId, credentialId, credentialKind, publicKey, typeof appId === "string" ? appId : null));
}

/**
 * A root rotation as its request is signed: the account, the root it
 * replaces, and the new root and its signing key. It can't be replayed:
 * once it has run, the root it names is gone.
 * @typedef {{ accountId: string, rootPublicKey: string, newRootPublicKey: string, newSigningPublicKey: string }} Rotation
 */

/** @param {Rotation} rotation */
function rotationFields(rotation) {
  if (typeof rotation.accountId !== "string" || rotation.accountId === "") throw new SplitKeyError("a rotation names its account");
  return {
    purpose: ROTATION_PURPOSE,
    accountId: rotation.accountId,
    rootPublicKey: toBase64Url(readPublicKey(rotation.rootPublicKey)),
    newRootPublicKey: toBase64Url(readPublicKey(rotation.newRootPublicKey)),
    newSigningPublicKey: toBase64Url(readSigningPublicKey(rotation.newSigningPublicKey)),
  };
}

/**
 * A rotation request's signature, with the old root's signing key.
 * @param {import("./pq.js").Signer} signingKey the old root's, from {@link rootSigningKey}
 * @param {Rotation} rotation
 */
export async function signRotation(signingKey, rotation) {
  return toBase64Url(await signingKey.sign(message(rotationFields(rotation))));
}

/**
 * Whether a rotation request was signed by the root whose signing public key
 * is given. Anything malformed is simply not a match.
 * @param {unknown} signingPublic base64url
 * @param {unknown} signature base64url
 * @param {Rotation} rotation
 * @returns {Promise<boolean>}
 */
export async function rotationMatches(signingPublic, signature, rotation) {
  return signatureMatches(signingPublic, signature, () => rotationFields(rotation));
}
