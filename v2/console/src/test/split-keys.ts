import { publicKeyOf } from "@vault/hpke.js";
import { openPasskeySlot } from "@vault/keys.js";
import { newAccountRoot } from "@vault/move.js";
import { additionalData, secretContext } from "@vault/seal.js";
import { newRoot, openRootWithCredential, sealRootToCredential, toBase64Url } from "@vault/split.js";
import { tagMatches } from "@vault/tag.js";
import { passkeyPublicKey, type SplitKeys } from "@/lib/split-keys";
import type { fakePasskeys } from "./passkeys";

/** A local vault with a key made for these tests only. */
const VAULT_ENV = {
  SECRET_VAULT_MODE: "local",
  SECRET_VAULT_LOCAL_KEK_CURRENT_VERSION: "1",
  SECRET_VAULT_LOCAL_KEK_V1: btoa(String.fromCharCode(...crypto.getRandomValues(new Uint8Array(32)))),
};

export const SPLIT_ACCOUNT = "acct-1";
export const SPLIT_PASSKEY = "psk_aaaaaaaaaaaaaaaaaaaa";
export const SPLIT_SALT = "c2FsdC1mb3ItdGhlLXNwbGl0LWtleXMtdGVzdHMtMDE";

/**
 * An account with split keys on (or moving), as the vault turned them on for
 * a passkey of `passkeys`: the state `getSplitKeys` answers, and the keyslot
 * `unlockPasskey` answers. `planted` answers a keyslot holding another root
 * instead, sealed to the same passkey.
 */
export async function splitAccount(
  passkeys: ReturnType<typeof fakePasskeys>,
  { mode = "on", migration = null, planted = false }: { mode?: "migrating" | "on"; migration?: SplitKeys["migration"]; planted?: boolean } = {},
) {
  const credentialId = passkeys.add();
  const prf = await passkeys.prfOf(credentialId, SPLIT_SALT);
  const passkeyKey = await passkeyPublicKey(prf);
  const made = await newAccountRoot(VAULT_ENV, SPLIT_ACCOUNT, SPLIT_PASSKEY, passkeyKey);
  const sealedRoot = planted
    ? await sealRootToCredential((await newRoot()).privateKey, passkeyKey, additionalData(secretContext("keySlot", [SPLIT_ACCOUNT, SPLIT_PASSKEY, "passkey"])))
    : await openPasskeySlot(VAULT_ENV, [SPLIT_ACCOUNT, SPLIT_PASSKEY, "passkey"], made.passkeySlot);
  const state: SplitKeys = {
    account_id: SPLIT_ACCOUNT,
    mode,
    root_public_key: made.rootPublicKey,
    prf_salt: SPLIT_SALT,
    passkeys: [{ id: SPLIT_PASSKEY, name: "Laptop", credential_id: credentialId, created_at: "2026-11-20T00:00:00.000Z" }],
    signing_public_key: made.signingPublicKey,
    migration,
  };
  return {
    state,
    credentialId,
    prf,
    passkeyKey,
    passkeyTag: made.passkeyTag,
    rootPublicKey: made.rootPublicKey,
    signingPublicKey: made.signingPublicKey,
    /** The answers for a test's fetch stand-in, keyed `METHOD path`. */
    routes: {
      "GET /v2/admin/split-keys": { body: state },
      [`POST /v2/admin/split-keys/passkeys/${SPLIT_PASSKEY}/unlock`]: { body: { sealed_root: sealedRoot } },
    },
  };
}

/** Whether a keyslot the console sent holds the account's root, opened with the credential as the vault opens it. */
export async function holdsRoot(secret: string, credentialId: string, kind: "api_key" | "ios_share", sealedRoot: string, rootPublicKey: string) {
  const root = await openRootWithCredential(secret, additionalData(secretContext("keySlot", [SPLIT_ACCOUNT, credentialId, kind])), sealedRoot);
  return toBase64Url(await publicKeyOf(root)) === rootPublicKey;
}

/** Whether a credential's tag was made with the account's root, as the vault checks it, for this credential and app. */
export function tagged(signingPublicKey: string, body: { id: string; public_key: string; tag?: string }, kind: "api_key" | "ios_share" | "passkey", appId: string | null) {
  return tagMatches(signingPublicKey, body.tag, SPLIT_ACCOUNT, body.id, kind, body.public_key, appId);
}

/** A split-key state with split keys off, as every account starts. */
export const SPLIT_OFF: SplitKeys = {
  account_id: SPLIT_ACCOUNT,
  mode: "off",
  root_public_key: null,
  prf_salt: SPLIT_SALT,
  passkeys: [],
  migration: null,
};
