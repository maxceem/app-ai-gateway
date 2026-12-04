// @ts-check
/**
 * HPKE (RFC 9180) in its base mode, written on WebCrypto with no npm
 * packages, for split keys (plan step 8j):
 *
 * - KEM: `MLKEM768-X25519` (0x647a), X-Wing (`./xwing.js`), from
 *   draft-ietf-hpke-pq. It joins ML-KEM-768 and X25519, so a value sealed
 *   today stays sealed against a future quantum computer, and against
 *   ordinary attacks even if ML-KEM were broken.
 * - KDF: HKDF-SHA256 (0x0001).
 * - AEAD: AES-256-GCM (0x0002).
 *
 * Each message is sealed on its own, so only sequence number 0 is ever used.
 * ChaCha20-Poly1305 (0x0003) is named here only so the draft's own test
 * vector (appendix A.5) can check the key schedule; nothing seals with it.
 *
 * Keys are raw byte strings, as the drafts write them: a 32-byte private key
 * (X-Wing's seed) and a 1216-byte public key.
 */
import { XWING, decapsulate, encapsulate, publicKeyOf as xwingPublicKeyOf } from "./xwing.js";

const KEM_ID = 0x647a;
const KDF_ID = 0x0001;
/** AEAD ids. */
export const AEAD = /** @type {const} */ ({ aes256gcm: 0x0002, chacha20poly1305: 0x0003 });
/** @type {Record<number, number>} */
const KEY_LENGTH = { [AEAD.aes256gcm]: 32, [AEAD.chacha20poly1305]: 32 };
const NONCE_LENGTH = 12;
const HASH_LENGTH = 32;

const encoder = new TextEncoder();

/** @param {Uint8Array[]} parts @returns {Uint8Array<ArrayBuffer>} */
export function concat(...parts) {
  const out = new Uint8Array(new ArrayBuffer(parts.reduce((sum, part) => sum + part.length, 0)));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** @param {number} value @param {number} length */
function i2osp(value, length) {
  const out = new Uint8Array(length);
  for (let index = length - 1, rest = value; index >= 0; index -= 1, rest = Math.floor(rest / 256)) out[index] = rest % 256;
  return out;
}

/** @param {Uint8Array} bytes @returns {Uint8Array<ArrayBuffer>} */
function copy(bytes) {
  return concat(bytes);
}

/** @param {Uint8Array} key @param {Uint8Array} data */
async function hmac(key, data) {
  // An empty salt is a key of HashLen zeros (RFC 5869); WebCrypto refuses a zero-length HMAC key.
  const material = key.length === 0 ? new Uint8Array(HASH_LENGTH) : copy(key);
  const imported = await crypto.subtle.importKey("raw", material, { name: "HMAC", hash: "SHA-256" }, false, ["sign"]);
  return new Uint8Array(await crypto.subtle.sign("HMAC", imported, copy(data)));
}

/** HKDF-Extract (RFC 5869). @param {Uint8Array} salt @param {Uint8Array} ikm */
export function extract(salt, ikm) {
  return hmac(salt, ikm);
}

/** HKDF-Expand (RFC 5869). @param {Uint8Array} prk @param {Uint8Array} info @param {number} length */
export async function expand(prk, info, length) {
  /** @type {Uint8Array[]} */
  const blocks = [];
  let previous = new Uint8Array(0);
  for (let counter = 1; blocks.length * HASH_LENGTH < length; counter += 1) {
    previous = await hmac(prk, concat(previous, info, Uint8Array.of(counter)));
    blocks.push(previous);
  }
  return concat(...blocks).slice(0, length);
}

/** @param {Uint8Array} suite @param {Uint8Array} salt @param {string} label @param {Uint8Array} ikm */
function labeledExtract(suite, salt, label, ikm) {
  return extract(salt, concat(encoder.encode("HPKE-v1"), suite, encoder.encode(label), ikm));
}

/** @param {Uint8Array} suite @param {Uint8Array} prk @param {string} label @param {Uint8Array} info @param {number} length */
function labeledExpand(suite, prk, label, info, length) {
  return expand(prk, concat(i2osp(length, 2), encoder.encode("HPKE-v1"), suite, encoder.encode(label), info), length);
}

/** @param {number} aead */
function hpkeSuite(aead) {
  return concat(encoder.encode("HPKE"), i2osp(KEM_ID, 2), i2osp(KDF_ID, 2), i2osp(aead, 2));
}

/**
 * The public key of a private key: X-Wing's, from its 32-byte seed.
 * @param {Uint8Array} privateKey
 */
export function publicKeyOf(privateKey) {
  return xwingPublicKeyOf(privateKey);
}

/**
 * The base-mode key schedule: the AEAD key and nonce for one shared secret.
 * @param {number} aead
 * @param {Uint8Array} sharedSecret
 * @param {Uint8Array} info
 */
export async function keySchedule(aead, sharedSecret, info) {
  const length = KEY_LENGTH[aead];
  if (length === undefined) throw new Error("unsupported AEAD");
  const suite = hpkeSuite(aead);
  const empty = new Uint8Array(0);
  const pskIdHash = await labeledExtract(suite, empty, "psk_id_hash", empty);
  const infoHash = await labeledExtract(suite, empty, "info_hash", info);
  const context = concat(Uint8Array.of(0), pskIdHash, infoHash);
  const secret = await labeledExtract(suite, sharedSecret, "secret", empty);
  return {
    key: await labeledExpand(suite, secret, "key", context, length),
    baseNonce: await labeledExpand(suite, secret, "base_nonce", context, NONCE_LENGTH),
  };
}

/**
 * Encap: a shared secret for `publicKey`, and `enc` to send with it.
 * @param {Uint8Array} publicKey
 */
export function encap(publicKey) {
  return encapsulate(publicKey);
}

/** Decap: the shared secret `enc` carries for this private key. @param {Uint8Array} enc @param {Uint8Array} privateKey */
export function decap(enc, privateKey) {
  if (enc.length !== XWING.ciphertextBytes) throw new Error("an enc is 1120 bytes");
  return decapsulate(enc, privateKey);
}

/** @param {Uint8Array} key */
function aesKey(key) {
  if (key.length !== KEY_LENGTH[AEAD.aes256gcm]) throw new Error("wrong AEAD key length");
  return crypto.subtle.importKey("raw", copy(key), { name: "AES-GCM" }, false, ["encrypt", "decrypt"]);
}

/**
 * SealBase: one message to `publicKey`, bound to `info` and `aad`, with AES-256-GCM.
 * @param {{ publicKey: Uint8Array, info: Uint8Array, aad: Uint8Array, plaintext: Uint8Array }} input
 */
export async function sealBase(input) {
  const { sharedSecret, enc } = await encap(input.publicKey);
  const { key, baseNonce } = await keySchedule(AEAD.aes256gcm, sharedSecret, input.info);
  sharedSecret.fill(0);
  const ciphertext = await crypto.subtle.encrypt({ name: "AES-GCM", iv: baseNonce, additionalData: copy(input.aad) }, await aesKey(key), copy(input.plaintext));
  key.fill(0);
  return { enc, ciphertext: new Uint8Array(ciphertext) };
}

/**
 * OpenBase: the message `enc` and `ciphertext` carry, or a throw when it does
 * not open with this key, `info` and `aad`.
 * @param {{ privateKey: Uint8Array, enc: Uint8Array, info: Uint8Array, aad: Uint8Array, ciphertext: Uint8Array }} input
 */
export async function openBase(input) {
  const sharedSecret = await decap(input.enc, input.privateKey);
  const { key, baseNonce } = await keySchedule(AEAD.aes256gcm, sharedSecret, input.info);
  sharedSecret.fill(0);
  try {
    const plaintext = await crypto.subtle.decrypt({ name: "AES-GCM", iv: baseNonce, additionalData: copy(input.aad) }, await aesKey(key), copy(input.ciphertext));
    return new Uint8Array(plaintext);
  } finally {
    key.fill(0);
  }
}
