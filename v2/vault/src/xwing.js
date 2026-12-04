// @ts-check
/**
 * X-Wing (draft-connolly-cfrg-xwing-kem-11): a KEM that joins ML-KEM-768 and
 * X25519, so what is sealed with it stays sealed while either one holds. It
 * is the HPKE KEM `MLKEM768-X25519` (0x647a, draft-ietf-hpke-pq), which split
 * keys seal with (`./hpke.js`).
 *
 * - A private key is a 32-byte seed. SHAKE256 expands it to the ML-KEM-768
 *   seed (64 bytes) and the X25519 private key (32 bytes).
 * - A public key is the ML-KEM-768 encapsulation key (1184 bytes), then the
 *   X25519 public key (32 bytes): 1216 bytes.
 * - A ciphertext is the ML-KEM-768 ciphertext (1088 bytes), then the
 *   ephemeral X25519 public key (32 bytes): 1120 bytes.
 * - The shared secret is SHA3-256 of both shared secrets, the X25519
 *   ciphertext and public key, and the label `\./` `/^\`.
 *
 * Every public key sealed to is checked first ({@link checkPublicKey}): an
 * ML-KEM key whose numbers are out of range, or an X25519 key not written
 * canonically, is refused, and so is an X25519 half that gives an all-zero
 * secret. Either half alone would still protect what is sealed, but a key that
 * is not what it claims to be is never used.
 */
import { sha3_256, shake256 } from "./keccak.js";
import { ML_KEM_768, mlKem768 } from "./pq.js";

export const XWING = /** @type {const} */ ({ seedBytes: 32, publicKeyBytes: 1216, ciphertextBytes: 1120 });

const X25519_BYTES = 32;
/** The X25519 base point, u = 9. */
const BASE_POINT = new Uint8Array(32);
BASE_POINT[0] = 9;
/** The fixed DER prefix of an X25519 private key in PKCS #8 (RFC 8410), before its 32 bytes. */
const PKCS8_PREFIX = Uint8Array.from([0x30, 0x2e, 0x02, 0x01, 0x00, 0x30, 0x05, 0x06, 0x03, 0x2b, 0x65, 0x6e, 0x04, 0x22, 0x04, 0x20]);
/** `\./` then `/^\`. */
const LABEL = Uint8Array.from([0x5c, 0x2e, 0x2f, 0x2f, 0x5e, 0x5c]);
/** ML-KEM's modulus: every number in an encapsulation key is below it (FIPS 203, 7.2). */
const Q = 3329;

/** @param {Uint8Array[]} parts @returns {Uint8Array<ArrayBuffer>} */
function concat(...parts) {
  const out = new Uint8Array(new ArrayBuffer(parts.reduce((sum, part) => sum + part.length, 0)));
  let offset = 0;
  for (const part of parts) {
    out.set(part, offset);
    offset += part.length;
  }
  return out;
}

/** @param {Uint8Array} privateKey */
async function importX25519Private(privateKey) {
  if (privateKey.length !== X25519_BYTES) throw new Error("an X25519 private key is 32 bytes");
  const pkcs8 = concat(PKCS8_PREFIX, privateKey);
  try {
    return await crypto.subtle.importKey("pkcs8", pkcs8, { name: "X25519" }, false, ["deriveBits"]);
  } finally {
    pkcs8.fill(0);
  }
}

/** X25519(privateKey, publicKey), refused when it is all zeros. @param {Uint8Array} privateKey @param {Uint8Array} publicKey */
async function x25519(privateKey, publicKey) {
  if (publicKey.length !== X25519_BYTES) throw new Error("an X25519 public key is 32 bytes");
  const peer = await crypto.subtle.importKey("raw", concat(publicKey), { name: "X25519" }, false, []);
  const shared = new Uint8Array(await crypto.subtle.deriveBits({ name: "X25519", public: peer }, await importX25519Private(privateKey), 256));
  if (shared.every((byte) => byte === 0)) throw new Error("X25519 gave an all-zero result");
  return shared;
}

/**
 * The ML-KEM seed and the X25519 private key a seed expands to. The caller wipes both.
 * @param {Uint8Array} seed
 */
function expandSeed(seed) {
  if (!(seed instanceof Uint8Array) || seed.length !== XWING.seedBytes) throw new Error("an X-Wing private key is 32 bytes");
  const expanded = shake256(seed, 96);
  return { mlKemSeed: expanded.slice(0, 64), x25519Private: expanded.slice(64, 96), wipe: () => expanded.fill(0) };
}

/** @param {Uint8Array} ssM @param {Uint8Array} ssX @param {Uint8Array} ctX @param {Uint8Array} pkX */
function combine(ssM, ssX, ctX, pkX) {
  const input = concat(ssM, ssX, ctX, pkX, LABEL);
  try {
    return sha3_256(input);
  } finally {
    input.fill(0);
  }
}

/**
 * Whether an X25519 public key is written canonically (RFC 7748): the top bit
 * clear, and a u-coordinate below 2^255 - 19.
 * @param {Uint8Array} bytes 32 bytes
 */
export function canonicalX25519(bytes) {
  // Little-endian: the top byte holds the top bit; below p = 2^255 - 19 unless every byte is at its largest.
  const tooLarge = bytes[31] === 0x7f && bytes.subarray(1, 31).every((byte) => byte === 0xff) && (bytes[0] ?? 0) >= 0xed;
  return ((bytes[31] ?? 0) & 0x80) === 0 && !tooLarge;
}

/**
 * Whether an ML-KEM-768 encapsulation key passes FIPS 203's check (7.2):
 * each of its 768 twelve-bit numbers is below the modulus.
 * @param {Uint8Array} bytes 1184 bytes
 */
export function validMlKemKey(bytes) {
  if (bytes.length !== ML_KEM_768.publicKeyBytes) return false;
  // The numbers fill the first 1152 bytes, two to every three bytes; the last 32 are a seed.
  for (let index = 0; index < 1152; index += 3) {
    const b0 = bytes[index] ?? 0;
    const b1 = bytes[index + 1] ?? 0;
    const b2 = bytes[index + 2] ?? 0;
    if ((b0 | ((b1 & 0x0f) << 8)) >= Q || ((b1 >> 4) | (b2 << 4)) >= Q) return false;
  }
  return true;
}

/**
 * Refuses an X-Wing public key that is the wrong length, whose ML-KEM half
 * fails FIPS 203's check, or whose X25519 half is not written canonically.
 * Every seal to a public key goes through it.
 * @param {Uint8Array} publicKey
 */
export function checkPublicKey(publicKey) {
  if (!(publicKey instanceof Uint8Array) || publicKey.length !== XWING.publicKeyBytes) throw new Error("an X-Wing public key is 1216 bytes");
  if (!validMlKemKey(publicKey.subarray(0, ML_KEM_768.publicKeyBytes))) throw new Error("the ML-KEM-768 half of the public key is not valid");
  if (!canonicalX25519(publicKey.subarray(ML_KEM_768.publicKeyBytes))) throw new Error("the X25519 half of the public key is not written canonically");
  return publicKey;
}

/**
 * The public key of an X-Wing private key (its 32-byte seed).
 * @param {Uint8Array} seed
 * @returns {Promise<Uint8Array<ArrayBuffer>>}
 */
export async function publicKeyOf(seed) {
  const { mlKemSeed, x25519Private, wipe } = expandSeed(seed);
  try {
    return concat(await mlKem768.publicKey(mlKemSeed), await x25519(x25519Private, BASE_POINT));
  } finally {
    wipe();
    mlKemSeed.fill(0);
    x25519Private.fill(0);
  }
}

/**
 * Encapsulate: a shared secret for `publicKey`, and `enc` (the ciphertext) to send with it.
 * @param {Uint8Array} publicKey
 */
export async function encapsulate(publicKey) {
  checkPublicKey(publicKey);
  const pkM = publicKey.subarray(0, ML_KEM_768.publicKeyBytes);
  const pkX = publicKey.subarray(ML_KEM_768.publicKeyBytes);
  const ephemeral = crypto.getRandomValues(new Uint8Array(X25519_BYTES));
  try {
    const ctX = await x25519(ephemeral, BASE_POINT);
    const ssX = await x25519(ephemeral, pkX);
    const { sharedSecret: ssM, ciphertext: ctM } = await mlKem768.encapsulate(pkM);
    try {
      return { sharedSecret: combine(ssM, ssX, ctX, pkX), enc: concat(ctM, ctX) };
    } finally {
      ssM.fill(0);
      ssX.fill(0);
    }
  } finally {
    ephemeral.fill(0);
  }
}

/**
 * Decapsulate: the shared secret `enc` carries for this private key (its seed).
 * @param {Uint8Array} enc
 * @param {Uint8Array} seed
 */
export async function decapsulate(enc, seed) {
  if (!(enc instanceof Uint8Array) || enc.length !== XWING.ciphertextBytes) throw new Error("an X-Wing ciphertext is 1120 bytes");
  const ctM = enc.subarray(0, ML_KEM_768.ciphertextBytes);
  const ctX = enc.subarray(ML_KEM_768.ciphertextBytes);
  const { mlKemSeed, x25519Private, wipe } = expandSeed(seed);
  try {
    const ssM = await mlKem768.decapsulate(mlKemSeed, ctM);
    const ssX = await x25519(x25519Private, ctX);
    const pkX = await x25519(x25519Private, BASE_POINT);
    try {
      return combine(ssM, ssX, ctX, pkX);
    } finally {
      ssM.fill(0);
      ssX.fill(0);
    }
  } finally {
    wipe();
    mlKemSeed.fill(0);
    x25519Private.fill(0);
  }
}
