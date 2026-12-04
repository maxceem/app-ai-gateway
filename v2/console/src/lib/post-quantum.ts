/**
 * ML-KEM-768 and ML-DSA-44 for split keys in the browser.
 *
 * The vault's code (`@vault/pq.js`) uses WebCrypto's own, which Workers has
 * but browsers don't yet. Importing this module swaps in noble's
 * implementations of the same FIPS 203 and FIPS 204 functions. Both take keys
 * as seeds, so a key made here is the same key the vault makes from the same
 * seed: the gateway's tests check that a keyslot and a tag made with one open
 * and check out with the other.
 *
 * Loaded only when split keys need it (`./split-keys.ts`), so other pages
 * don't carry it.
 */
import { ml_dsa44 } from "@noble/post-quantum/ml-dsa.js";
import { ml_kem768 } from "@noble/post-quantum/ml-kem.js";
import { usePostQuantum } from "@vault/pq.js";

/** Runs `use` on a copy of a private seed, and wipes the copy after. */
function withSeed<T>(seed: Uint8Array, use: (copy: Uint8Array) => T): T {
  const copy = Uint8Array.from(seed);
  try {
    return use(copy);
  } finally {
    copy.fill(0);
  }
}

usePostQuantum({
  mlKem768: {
    publicKey: async (seed) => {
      const { publicKey, secretKey } = withSeed(seed, (copy) => ml_kem768.keygen(copy));
      secretKey.fill(0);
      return publicKey;
    },
    encapsulate: async (publicKey) => {
      const { cipherText, sharedSecret } = ml_kem768.encapsulate(Uint8Array.from(publicKey));
      return { sharedSecret, ciphertext: cipherText };
    },
    decapsulate: async (seed, ciphertext) => {
      const { secretKey } = withSeed(seed, (copy) => ml_kem768.keygen(copy));
      try {
        return ml_kem768.decapsulate(Uint8Array.from(ciphertext), secretKey);
      } finally {
        secretKey.fill(0);
      }
    },
  },
  mlDsa44: {
    publicKey: async (seed) => {
      const { publicKey, secretKey } = withSeed(seed, (copy) => ml_dsa44.keygen(copy));
      secretKey.fill(0);
      return publicKey;
    },
    signer: async (seed) => {
      const { secretKey } = withSeed(seed, (copy) => ml_dsa44.keygen(copy));
      return { sign: async (message) => ml_dsa44.sign(Uint8Array.from(message), secretKey) };
    },
    verify: async (publicKey, signature, message) => {
      try {
        return ml_dsa44.verify(Uint8Array.from(signature), Uint8Array.from(message), Uint8Array.from(publicKey));
      } catch {
        return false;
      }
    },
  },
});
