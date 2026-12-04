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

usePostQuantum({
  mlKem768: {
    publicKey: async (seed) => {
      const { publicKey, secretKey } = ml_kem768.keygen(Uint8Array.from(seed));
      secretKey.fill(0);
      return publicKey;
    },
    encapsulate: async (publicKey) => {
      const { cipherText, sharedSecret } = ml_kem768.encapsulate(Uint8Array.from(publicKey));
      return { sharedSecret, ciphertext: cipherText };
    },
    decapsulate: async (seed, ciphertext) => {
      const { secretKey } = ml_kem768.keygen(Uint8Array.from(seed));
      try {
        return ml_kem768.decapsulate(Uint8Array.from(ciphertext), secretKey);
      } finally {
        secretKey.fill(0);
      }
    },
  },
  mlDsa44: {
    publicKey: async (seed) => {
      const { publicKey, secretKey } = ml_dsa44.keygen(Uint8Array.from(seed));
      secretKey.fill(0);
      return publicKey;
    },
    signer: async (seed) => {
      const { secretKey } = ml_dsa44.keygen(Uint8Array.from(seed));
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
