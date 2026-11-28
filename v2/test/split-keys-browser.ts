/**
 * The browser's part of split keys (plan step 8j, phase 2), for the tests:
 * what the console does once a passkey unlocked the account's root. It uses
 * only the vault's own crypto (`vault/src/`), which runs on WebCrypto, so the
 * console can make the same values.
 *
 * - A passkey's key pair comes from its PRF output: HPKE's DeriveKeyPair over
 *   HKDF-SHA256 of the output, empty salt, info `agw passkey key v1`.
 * - An app key's or iOS share's key pair comes from the key or share itself,
 *   as the vault derives it on a request (`credentialPublicKey`).
 * - A keyslot is the root sealed to that public key, bound to the account,
 *   the credential id and its kind.
 * - A root challenge opens only with the root; its answer proves the browser
 *   holds it, before a passkey is added or removed.
 */
import { deriveKeyPair, expand, extract, openBase } from "../vault/src/hpke.js";
import { challengeData } from "../vault/src/keys.js";
import { additionalData, secretContext } from "../vault/src/seal.js";
import { credentialPublicKey, fromBase64Url, openChallengeWithRoot, sealRootToCredential, toBase64Url } from "../vault/src/split.js";
import { hashApiKey } from "../src/client-auth/api-keys.ts";

const encoder = new TextEncoder();
const BASE36 = "0123456789abcdefghijklmnopqrstuvwxyz";
const BASE62 = "0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz";

function random(length: number, alphabet: string): string {
  return Array.from(crypto.getRandomValues(new Uint8Array(length)), (byte) => alphabet[byte % alphabet.length]).join("");
}

export type SlotKind = "api_key" | "ios_share" | "passkey";

/** A keyslot's additional data, as the vault opens it. */
export function slotData(accountId: string, credentialId: string, kind: SlotKind): Uint8Array {
  return additionalData(secretContext("keySlot", [accountId, credentialId, kind]));
}

/** The account's root sealed to a public key, for one credential. */
export function sealRoot(root: Uint8Array, publicKey: string, accountId: string, credentialId: string, kind: SlotKind): Promise<string> {
  return sealRootToCredential(root, publicKey, slotData(accountId, credentialId, kind));
}

/** A passkey's key pair from its PRF output. */
export async function passkeyKeyPair(prf: Uint8Array) {
  return deriveKeyPair(await expand(await extract(new Uint8Array(0), prf), encoder.encode("agw passkey key v1"), 32));
}

/** A passkey as the browser registers it: its PRF output stays here, the rest goes to the server. */
export async function newPasskey(root: Uint8Array, accountId: string, name = "Test passkey") {
  const prf = crypto.getRandomValues(new Uint8Array(32));
  const id = `psk_${random(20, BASE36)}`;
  const publicKey = toBase64Url((await passkeyKeyPair(prf)).publicKey);
  return {
    prf,
    body: {
      id,
      name,
      credential_id: toBase64Url(crypto.getRandomValues(new Uint8Array(20))),
      public_key: publicKey,
      sealed_root: await sealRoot(root, publicKey, accountId, id, "passkey"),
    },
  };
}

/** The root a passkey's keyslot holds, opened with the passkey's PRF output, as the console unlocks. */
export async function unlockWithPasskey(prf: Uint8Array, sealedRoot: string, accountId: string, passkeyId: string): Promise<Uint8Array> {
  const [enc, ciphertext] = sealedRoot.slice("agwsplit1.".length).split(".");
  return openBase({
    privateKey: (await passkeyKeyPair(prf)).privateKey,
    enc: fromBase64Url(enc!),
    info: encoder.encode("agw split key v1 keyslot"),
    aad: slotData(accountId, passkeyId, "passkey"),
    ciphertext: fromBase64Url(ciphertext!),
  });
}

/**
 * An app key as the browser makes it: the key stays here, the server gets
 * its id, hash, prefix, public key and keyslot. `slotAs` seals the keyslot
 * for another credential, to show such a keyslot never opens.
 */
export async function newAppKey(root: Uint8Array, accountId: string, slotAs?: { id?: string; kind?: SlotKind }) {
  const key = `agw_${random(48, BASE62)}`;
  const id = `key_${random(20, BASE36)}`;
  const publicKey = await credentialPublicKey(key);
  return {
    key,
    body: {
      id,
      name: "Browser key",
      key_hash: await hashApiKey(key),
      key_prefix: key.slice(0, 12),
      public_key: publicKey,
      sealed_root: await sealRoot(root, publicKey, accountId, slotAs?.id ?? id, slotAs?.kind ?? "api_key"),
    },
  };
}

/** An iOS share as the browser makes it: the share is shown once and goes in the app; the server gets the rest. */
export async function newShare(root: Uint8Array, accountId: string) {
  const id = `shr_${random(20, BASE36)}`;
  const share = `${id}.${toBase64Url(crypto.getRandomValues(new Uint8Array(32)))}`;
  const publicKey = await credentialPublicKey(share);
  return { share, body: { id, name: "Release 1.0", public_key: publicKey, sealed_root: await sealRoot(root, publicKey, accountId, id, "ios_share") } };
}

/** A root challenge's answer, opened with the root as the console opens it: the proof it sends back. */
export async function answerChallenge(
  root: Uint8Array,
  accountId: string,
  challenge: { id: string; purpose: string; sealed_challenge: string },
): Promise<{ challenge_id: string; answer: string }> {
  return { challenge_id: challenge.id, answer: await openChallengeWithRoot(root, challengeData(accountId, challenge.id, challenge.purpose), challenge.sealed_challenge) };
}
