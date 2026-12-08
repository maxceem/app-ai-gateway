import { publicKeyOf } from "@vault/hpke.js";
import { openPasskeySlot } from "@vault/keys.js";
import { newAccountRoot } from "@vault/move.js";
import { additionalData, secretContext } from "@vault/seal.js";
import { newRoot, openRootWithCredential, sealRootToCredential, toBase64Url } from "@vault/split.js";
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
 * An account with split keys on (or preparing), as the vault turned them on for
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

/** A split-key state with split keys off, as every account starts. */
export const SPLIT_OFF: SplitKeys = {
  account_id: SPLIT_ACCOUNT,
  mode: "off",
  root_public_key: null,
  prf_salt: SPLIT_SALT,
  passkeys: [],
  migration: null,
};

/**
 * The gateway's side of setting split keys up at a first key or share, for an
 * account with them on by default: it answers the state, preparing (the vault
 * makes a root sealed to the new passkey), turning on, and unlocking, as the
 * console calls them. `answer` gives undefined for any other route.
 */
export function firstPasskeyGateway() {
  let current: SplitKeys = { ...SPLIT_OFF, on_by_default: true };
  let sealedRoot = "";
  let rootPublicKey = "";
  return {
    state: () => current,
    rootPublicKey: () => rootPublicKey,
    async answer(route: string, body: string): Promise<{ status?: number; body: unknown } | undefined> {
      if (route === "GET /v2/admin/split-keys") return { body: current };
      if (route === "POST /v2/admin/split-keys/turn-on") {
        const passkey = (JSON.parse(body) as { passkey: { credential_id: string; public_key: string } }).passkey;
        const made = await newAccountRoot(VAULT_ENV, SPLIT_ACCOUNT, SPLIT_PASSKEY, passkey.public_key);
        sealedRoot = await openPasskeySlot(VAULT_ENV, [SPLIT_ACCOUNT, SPLIT_PASSKEY, "passkey"], made.passkeySlot);
        rootPublicKey = made.rootPublicKey;
        current = {
          account_id: SPLIT_ACCOUNT,
          mode: "migrating",
          root_public_key: made.rootPublicKey,
          prf_salt: SPLIT_SALT,
          passkeys: [{ id: SPLIT_PASSKEY, name: "Passkey", credential_id: passkey.credential_id, created_at: "2026-12-07T00:00:00.000Z" }],
          signing_public_key: made.signingPublicKey,
          migration: { started_at: "2026-12-07T00:00:00.000Z", api_keys: { active: 0, enrolled: 0 }, unenrolled_api_keys: [], ios_apps: [] },
        };
        return { body: current };
      }
      if (route === "POST /v2/admin/split-keys/finish") {
        current = { ...current, mode: "on", migration: null };
        return { body: { mode: "on", revoked_api_keys: [] } };
      }
      if (route === `POST /v2/admin/split-keys/passkeys/${SPLIT_PASSKEY}/unlock`) return { body: { sealed_root: sealedRoot } };
      return undefined;
    },
  };
}
