/**
 * The browser's part of split keys (plan step 8j, phase 2), for the tests:
 * what the console does once a passkey unlocked the account's root. It uses
 * only the vault's own crypto (`vault/src/`), which runs on WebCrypto, so the
 * console can make the same values.
 *
 * - A passkey's X-Wing key pair comes from its PRF output: HKDF-SHA256 of the
 *   output, empty salt, info `agw passkey key v2`, is its private key.
 * - An app key's or iOS share's key pair comes from the key or share itself,
 *   as the vault derives it on a request (`credentialPublicKey`).
 * - A keyslot is the root sealed to that public key, bound to the account,
 *   the credential id and its kind.
 * - A credential's root-made tag is signed with the signing key the root
 *   gives, over the account, the credential id and kind, and the public key
 *   (phase 5).
 */
import { expand, extract, openBase, publicKeyOf } from "../vault/src/hpke.js";
import { additionalData, secretContext } from "../vault/src/seal.js";
import { credentialPublicKey, fromBase64Url, sealRootToCredential, toBase64Url } from "../vault/src/split.js";
import { rootSigningKey, tagCredential } from "../vault/src/tag.js";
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

/** A credential's root-made tag, signed with the signing key `root` gives; an app key's or share's names its app. */
export async function signTag(root: Uint8Array, accountId: string, credentialId: string, kind: SlotKind, publicKey: string, appId: string | null = null): Promise<string> {
  return tagCredential((await rootSigningKey(root)).privateKey, accountId, credentialId, kind, publicKey, appId);
}

/** A passkey's key pair from its PRF output. */
export async function passkeyKeyPair(prf: Uint8Array) {
  const privateKey = await expand(await extract(new Uint8Array(0), prf), encoder.encode("agw passkey key v2"), 32);
  return { privateKey, publicKey: await publicKeyOf(privateKey) };
}

/** A passkey as the browser will register it (phase 4): its PRF output stays in the browser. */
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
  const [enc, ciphertext] = sealedRoot.slice("agwsplit2.".length).split(".");
  return openBase({
    privateKey: (await passkeyKeyPair(prf)).privateKey,
    enc: fromBase64Url(enc!),
    info: encoder.encode("agw split key v2 keyslot"),
    aad: slotData(accountId, passkeyId, "passkey"),
    ciphertext: fromBase64Url(ciphertext!),
  });
}

/**
 * An app key as the browser makes it: the key stays here, the server gets
 * its id, hash, prefix, public key, keyslot and root-made tag. `slotAs` seals
 * the keyslot for another credential, to show such a keyslot never opens.
 * The tag names the key's app, so it is made only with `appId`; without one,
 * the key goes untagged, which the server refuses since phase 5. `keyId`
 * picks the key's id.
 */
export async function newAppKey(root: Uint8Array, accountId: string, slotAs?: { id?: string; kind?: SlotKind; appId?: string; keyId?: string }) {
  const key = `agw_${random(48, BASE62)}`;
  const id = slotAs?.keyId ?? `key_${random(20, BASE36)}`;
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
      root_public_key: toBase64Url(await publicKeyOf(root)),
      ...(slotAs?.appId === undefined ? {} : { tag: await signTag(root, accountId, id, "api_key", publicKey, slotAs.appId) }),
    },
  };
}

/** An iOS share as the browser makes it: the share is shown once and goes in the app; the server gets the rest. */
export async function newShare(root: Uint8Array, accountId: string, options?: { appId?: string }) {
  const id = `pub_${random(20, BASE36)}`;
  const share = `${id}.${toBase64Url(crypto.getRandomValues(new Uint8Array(32)))}`;
  const publicKey = await credentialPublicKey(share);
  return {
    share,
    body: {
      id,
      name: "Release 1.0",
      public_key: publicKey,
      sealed_root: await sealRoot(root, publicKey, accountId, id, "ios_share"),
      root_public_key: toBase64Url(await publicKeyOf(root)),
      ...(options?.appId === undefined ? {} : { tag: await signTag(root, accountId, id, "ios_share", publicKey, options.appId) }),
    },
  };
}
