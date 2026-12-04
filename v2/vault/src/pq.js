// @ts-check
/**
 * ML-KEM-768 (FIPS 203) and ML-DSA-44 (FIPS 204), the post-quantum parts of
 * split keys: X-Wing uses ML-KEM-768 (`./xwing.js`), and root-made tags are
 * ML-DSA-44 signatures (`./tag.js`).
 *
 * The vault uses WebCrypto's own, which Workers has behind the
 * `webcrypto_modern_algorithms` compatibility flag. Browsers don't have them
 * yet, so the console swaps in another implementation of the same FIPS
 * functions once, at load ({@link usePostQuantum}). Both take keys as seeds,
 * which give the same keys everywhere: a 64-byte ML-KEM seed (d, then z) and a
 * 32-byte ML-DSA seed. Tests check that the two agree.
 */

/**
 * @typedef {{
 *   publicKey(seed: Uint8Array): Promise<Uint8Array>,
 *   encapsulate(publicKey: Uint8Array): Promise<{ sharedSecret: Uint8Array, ciphertext: Uint8Array }>,
 *   decapsulate(seed: Uint8Array, ciphertext: Uint8Array): Promise<Uint8Array>,
 * }} MlKem768
 * `publicKey` is the encapsulation key (1184 bytes) of the key pair a 64-byte
 * seed gives; `decapsulate` takes that seed.
 */

/**
 * A key that signs. WebCrypto's keeps the key where JavaScript can't read it;
 * the console's (noble) holds the expanded secret key in memory until the
 * signer is dropped.
 * @typedef {{ sign(message: Uint8Array): Promise<Uint8Array> }} Signer
 */

/**
 * @typedef {{
 *   publicKey(seed: Uint8Array): Promise<Uint8Array>,
 *   signer(seed: Uint8Array): Promise<Signer>,
 *   verify(publicKey: Uint8Array, signature: Uint8Array, message: Uint8Array): Promise<boolean>,
 * }} MlDsa44
 * Pure ML-DSA with an empty context. `publicKey` is 1312 bytes, a signature 2420.
 */

export const ML_KEM_768 = /** @type {const} */ ({ seedBytes: 64, publicKeyBytes: 1184, ciphertextBytes: 1088 });
export const ML_DSA_44 = /** @type {const} */ ({ seedBytes: 32, publicKeyBytes: 1312, signatureBytes: 2420 });

/** @param {Uint8Array} bytes @returns {Uint8Array<ArrayBuffer>} */
function copy(bytes) {
  return Uint8Array.from(bytes);
}

/**
 * @param {Uint8Array} bytes
 * @param {number} length
 * @param {string} what
 */
function sized(bytes, length, what) {
  if (!(bytes instanceof Uint8Array) || bytes.length !== length) throw new Error(`${what} is ${length} bytes`);
  return copy(bytes);
}

/**
 * Imports a private seed through a copy, which is wiped once imported.
 * @param {Uint8Array} seed
 * @param {number} length
 * @param {string} what
 * @param {string} name
 * @param {string[]} usages
 */
async function importSeed(seed, length, what, name, usages) {
  const material = sized(seed, length, what);
  try {
    return await subtle.importKey("raw-seed", material, { name }, false, usages);
  } finally {
    material.fill(0);
  }
}

/**
 * WebCrypto's ML-KEM-768 and ML-DSA-44 (the WICG "Modern Algorithms" draft).
 * The `raw-seed` and `raw-public` formats, `getPublicKey`, `encapsulateBits`
 * and `decapsulateBits` are not in TypeScript's WebCrypto types yet, so the
 * calls go through this loose view.
 */
const subtle = /** @type {any} */ (globalThis.crypto?.subtle);

/** @type {MlKem768} */
const webCryptoMlKem = {
  async publicKey(seed) {
    const key = await importSeed(seed, ML_KEM_768.seedBytes, "an ML-KEM-768 seed", "ML-KEM-768", ["decapsulateBits"]);
    const publicKey = await subtle.getPublicKey(key, ["encapsulateBits"]);
    return new Uint8Array(await subtle.exportKey("raw-public", publicKey));
  },
  async encapsulate(publicKey) {
    const key = await subtle.importKey("raw-public", sized(publicKey, ML_KEM_768.publicKeyBytes, "an ML-KEM-768 public key"), { name: "ML-KEM-768" }, false, ["encapsulateBits"]);
    const { sharedKey, ciphertext } = await subtle.encapsulateBits({ name: "ML-KEM-768" }, key);
    return { sharedSecret: new Uint8Array(sharedKey), ciphertext: new Uint8Array(ciphertext) };
  },
  async decapsulate(seed, ciphertext) {
    const key = await importSeed(seed, ML_KEM_768.seedBytes, "an ML-KEM-768 seed", "ML-KEM-768", ["decapsulateBits"]);
    return new Uint8Array(await subtle.decapsulateBits({ name: "ML-KEM-768" }, key, sized(ciphertext, ML_KEM_768.ciphertextBytes, "an ML-KEM-768 ciphertext")));
  },
};

/** @type {MlDsa44} */
const webCryptoMlDsa = {
  async publicKey(seed) {
    const key = await importSeed(seed, ML_DSA_44.seedBytes, "an ML-DSA-44 seed", "ML-DSA-44", ["sign"]);
    const publicKey = await subtle.getPublicKey(key, ["verify"]);
    return new Uint8Array(await subtle.exportKey("raw-public", publicKey));
  },
  async signer(seed) {
    // Not extractable: once imported, the key can sign and nothing else.
    const key = await importSeed(seed, ML_DSA_44.seedBytes, "an ML-DSA-44 seed", "ML-DSA-44", ["sign"]);
    return { sign: async (message) => new Uint8Array(await subtle.sign({ name: "ML-DSA-44" }, key, copy(message))) };
  },
  async verify(publicKey, signature, message) {
    if (signature.length !== ML_DSA_44.signatureBytes) return false;
    const key = await subtle.importKey("raw-public", sized(publicKey, ML_DSA_44.publicKeyBytes, "an ML-DSA-44 public key"), { name: "ML-DSA-44" }, false, ["verify"]);
    return subtle.verify({ name: "ML-DSA-44" }, key, copy(signature), copy(message));
  },
};

/** The implementations in use: WebCrypto's, unless the console swapped in its own. */
const implementations = { mlKem768: webCryptoMlKem, mlDsa44: webCryptoMlDsa };

/**
 * Replaces WebCrypto's ML-KEM-768 and ML-DSA-44, for a runtime that has
 * neither: the console, in a browser. The vault never calls it.
 * @param {{ mlKem768: MlKem768, mlDsa44: MlDsa44 }} replacement
 */
export function usePostQuantum(replacement) {
  implementations.mlKem768 = replacement.mlKem768;
  implementations.mlDsa44 = replacement.mlDsa44;
}

/** @type {MlKem768} */
export const mlKem768 = {
  publicKey: (seed) => implementations.mlKem768.publicKey(seed),
  encapsulate: (publicKey) => implementations.mlKem768.encapsulate(publicKey),
  decapsulate: (seed, ciphertext) => implementations.mlKem768.decapsulate(seed, ciphertext),
};

/** @type {MlDsa44} */
export const mlDsa44 = {
  publicKey: (seed) => implementations.mlDsa44.publicKey(seed),
  signer: (seed) => implementations.mlDsa44.signer(seed),
  verify: (publicKey, signature, message) => implementations.mlDsa44.verify(publicKey, signature, message),
};
