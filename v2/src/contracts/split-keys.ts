/**
 * Request and response shapes for split keys (plan step 8j, phase 2): the
 * passkeys that unlock an account's keys in the console, the app keys the
 * browser makes for server apps and iOS apps, and how they are listed and
 * revoked; moving
 * between modes (phase 4): preparing, which adds the first passkey, and
 * turning on; and the
 * edges (phase 5): root-made tags, more passkeys and team members, and
 * rotating the root.
 *
 * App keys come in two kinds. A server app's is a secret key; an iOS app's is
 * a publishable key, safe to ship in the app, which the vault calls an iOS
 * share (credential kind `ios_share`, table `app_key_share`): those internal
 * names stay, since a root-made tag signs the kind.
 *
 * With split keys on, the browser makes every app key. The
 * server gets only what it needs to check a request: the key's hash, the
 * credential's public key, and its keyslot (the account's root sealed to that
 * public key). Never the key or the root.
 *
 * Plain `zod`, so the console and the CLI can import it.
 */
import { z } from "zod";
import { AppNameSchema } from "./admin.ts";

/** An id the browser picks before it seals a keyslot, since the keyslot is bound to it. */
const idOf = (prefix: string) => new RegExp(`^${prefix}_[0-9a-z]{20}$`, "u");

const APP_KEY_ID = idOf("key");
const KEY_SHARE_ID = idOf("pub");
/** A server app's secret key id, or an iOS app's publishable key id (which the key starts with). */
const SEALED_KEY_ID = new RegExp(`${APP_KEY_ID.source}|${KEY_SHARE_ID.source}`, "u");
const PASSKEY_ID = idOf("psk");

/**
 * An X-Wing public key (draft-connolly-cfrg-xwing-kem: X25519 joined with
 * ML-KEM-768, so what is sealed to it stays sealed against a quantum
 * computer): 1216 bytes, base64url without padding.
 */
export const PublicKeySchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1622}$/u, { error: "must be an X-Wing public key, 1216 bytes in base64url" })
  .meta({
    description:
      "An X-Wing public key (X25519 joined with ML-KEM-768, draft-connolly-cfrg-xwing-kem), 1216 bytes in base64url without padding: the ML-KEM-768 encapsulation key, then the X25519 public key.",
  });

/** The public key of the signing key an account's root gives: ML-DSA-44 (FIPS 204), 1312 bytes, base64url. */
export const SigningPublicKeySchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{1750}$/u, { error: "must be an ML-DSA-44 public key, 1312 bytes in base64url" });

/** An ML-DSA-44 signature (FIPS 204, pure, empty context): 2420 bytes, base64url. */
const SignatureSchema = z.string().regex(/^[A-Za-z0-9_-]{3227}$/u, { error: "must be an ML-DSA-44 signature, 2420 bytes in base64url" });

/**
 * A keyslot as the browser seals it: the account's root (32 bytes) sealed
 * with HPKE to the credential's public key, `agwsplit2.<enc>.<ciphertext>`.
 */
export const SealedRootSchema = z
  .string()
  .regex(/^agwsplit2\.[A-Za-z0-9_-]{1494}\.[A-Za-z0-9_-]{64}$/u, { error: "must be the account's root sealed to the credential's public key" })
  .meta({
    description:
      "The account's root key sealed to the credential's public key with HPKE (RFC 9180, base mode) using the KEM `MLKEM768-X25519` (X-Wing, 0x647a, draft-ietf-hpke-pq), HKDF-SHA256 and AES-256-GCM, as `agwsplit2.<enc>.<ciphertext>` in base64url: a 1120-byte enc, then 48 bytes. Its HPKE info is `agw split key v2 keyslot`, and its additional data is the keyslot's context: the account id, the credential id and the credential kind (`api_key`, `ios_share` or `passkey`).",
  });

/**
 * A root-made tag (phase 5): an ML-DSA-44 signature, 2420 bytes in
 * base64url, with the signing key the account's root gives.
 */
export const TagSchema = z
  // A console page loaded before tags were needed sends none: it only has to be loaded again.
  .string({ error: (issue) => (issue.input === undefined ? "missing: this console page is older than the gateway; reload it and try again" : "must be a string") })
  .regex(/^[A-Za-z0-9_-]{3227}$/u, { error: "must be an ML-DSA-44 signature, 2420 bytes in base64url" })
  .meta({
    description:
      "The credential's root-made tag: an ML-DSA-44 signature (FIPS 204, pure, empty context) with the signing key the account's root gives, over the credential's account, id, kind and public key. The signing key's 32-byte seed is HKDF-SHA256 of the root, with an empty salt and the info `agw root signing key v2`; its public key is `signing_public_key` (`getSplitKeys`). The signed message is JSON with sorted keys and no spaces: `accountId`, `credentialId`, `credentialKind`, `publicKey`, `purpose` set to `agw credential tag v2`, and for an app key `appId`, its app's id. The server checks it before it stores the keyslot. Rotating the root re-seals the new root only to credentials whose tag checks out.",
  });

/** The root the browser sealed into a new keyslot, so the keyslot is never stored once the account has another root, or none. */
const RootPublicKeySchema = PublicKeySchema.meta({
  description: "The public key of the root the browser unlocked and sealed into the keyslot (`root_public_key` of `getSplitKeys`). Refused with `409 conflict` when the account's root is another one, or split keys were turned off meanwhile.",
});

export const SplitKeyModeSchema = z.enum(["off", "migrating", "on"]);

export const PasskeySchema = z
  .object({
    id: z.string(),
    name: z.string(),
    credential_id: z.string().meta({ description: "The WebAuthn credential id, base64url, to ask the browser for this passkey." }),
    created_at: z.string(),
  })
  .meta({ id: "Passkey" });

export const UnenrolledApiKeySchema = z
  .object({
    id: z.string(),
    name: z.string(),
    key_prefix: z.string(),
    app_id: z.string(),
    app_name: z.string(),
    last_used_at: z.string().nullable().optional().meta({ description: "When a request last used the key." }),
  })
  .meta({ id: "UnenrolledApiKey" });

export const SplitKeyMoveAppSchema = z
  .object({
    app_id: z.string(),
    name: z.string(),
    active_keys: z.number().int().meta({
      description: "The app's active publishable keys. Once split keys are on, a token exchange without one is refused, so the app needs a version that sends one first.",
    }),
    key_last_used_at: z.string().nullable().optional().meta({
      description: "When an install last sent one of the app's active publishable keys: a version that sends one is in use.",
    }),
  })
  .meta({ id: "SplitKeyMoveApp" });

export const SplitKeyServerAppSchema = z
  .object({
    app_id: z.string(),
    name: z.string(),
    ready_keys: z.number().int().meta({
      description: "The app's active app keys made with split keys, each with its keyslot: they keep working once split keys are on.",
    }),
    ready_key_last_used_at: z.string().nullable().meta({ description: "When a request last used one of those keys: the app uses a new key." }),
  })
  .meta({ id: "SplitKeyServerApp" });

export const SplitKeyMoveSchema = z
  .object({
    started_at: z.string(),
    api_keys: z
      .object({
        active: z.number().int(),
        enrolled: z.number().int().meta({ description: "Active app keys that have their keyslot." }),
      })
      .meta({ description: "Only an app key made in the console while preparing, or once split keys are on, has a keyslot. An older key never gets one: replace it." }),
    unenrolled_api_keys: z.array(UnenrolledApiKeySchema).meta({
      description: "Active app keys without a keyslot. Turning split keys on revokes them, so they stop working: pass their ids to `finishSplitKeys`.",
    }),
    ios_apps: z.array(SplitKeyMoveAppSchema).meta({
      description: "iOS apps (App Attest), with their active publishable keys. Once split keys are on, a token exchange without one is refused.",
    }),
    server_apps: z.array(SplitKeyServerAppSchema).optional().meta({
      description: "Server apps (app keys), each with its keys made with split keys. Its older keys are in `unenrolled_api_keys`.",
    }),
    stored_keys: z.number().int().optional().meta({
      description: "The stored provider keys and Cloudflare tokens that turning split keys on seals to the root. Nothing needs to be entered again.",
    }),
  })
  .meta({ id: "SplitKeyMove" });

export const SplitKeysResponseSchema = z
  .object({
    account_id: z.string().meta({ description: "The account every keyslot is bound to." }),
    mode: SplitKeyModeSchema.meta({
      description:
        "`off` unless the account has started preparing for split keys (see `on_by_default` and `turned_off_at`). `migrating` while it prepares: split keys protect nothing yet, every credential keeps working, and new app keys are made in the console. `on` once they are turned on (`finishSplitKeys`).",
    }),
    root_public_key: z.string().nullable().meta({ description: "The account root's public key; null while split keys are off." }),
    prf_salt: z.string().meta({
      description:
        "The salt to evaluate each passkey's PRF extension with, base64url: the same for every passkey of the account. The browser derives the passkey's key pair from the PRF output, which never reaches the server.",
    }),
    passkeys: z.array(PasskeySchema),
    passkey_domain: z.string().optional().meta({
      description:
        "The domain every passkey of this deployment belongs to (its WebAuthn relying party id), such as `example.com`, so a passkey keeps working on any console address under it. Absent when the deployment sets none: a passkey then belongs to the console's own host name.",
    }),
    signing_public_key: z.string().nullable().optional().meta({
      description:
        "The ML-DSA-44 public key (1312 bytes) of the signing key the account's root gives, base64url, which every root-made tag checks out with. Null while split keys are off, or for a root made before tags existed.",
    }),
    migration: SplitKeyMoveSchema.nullable()
      .optional()
      .meta({ description: "The preparation's progress while `mode` is `migrating`; null otherwise." }),
    on_by_default: z.literal(true).optional().meta({
      description:
        "Present only while `mode` is `off` for an account that has split keys on by default and has not set them up yet. The gateway makes it no app key, and an iOS app's token exchange needs a publishable key, as with split keys on. The first app key made in the console sets them up: it prepares with a new passkey and turns split keys on at once. `turnOffSplitKeys` turns this off.",
    }),
    turned_off_at: z.string().optional().meta({
      description: "Present only while `mode` is `off` because someone turned split keys off: when they did.",
    }),
  })
  .meta({ id: "SplitKeysResponse" });

/** A new passkey as the browser registers it: its PRF output never leaves the browser. */
export const PasskeyRegistrationSchema = z
  .object({
    credential_id: z
      .string()
      .regex(/^[A-Za-z0-9_-]{16,1366}$/u, { error: "must be the WebAuthn credential id in base64url" })
      .meta({ description: "The WebAuthn credential id, base64url, so the browser can ask for this passkey." }),
    name: AppNameSchema,
    public_key: PublicKeySchema.meta({
      description:
        "The passkey's X-Wing public key. Its 32-byte X-Wing private key is HKDF-SHA256 of the passkey's PRF output (evaluated with `prf_salt`), with an empty salt and the info `agw passkey key v2`.",
    }),
  })
  .strict()
  .meta({ id: "PasskeyRegistration" });

export const SplitKeysTurnOnRequestSchema = z
  .object({ passkey: PasskeyRegistrationSchema })
  .strict()
  .meta({ id: "SplitKeysTurnOnRequest" });

export const PasskeyAddRequestSchema = z
  .object({
    id: z.string().regex(PASSKEY_ID, { error: "must be psk_ and 20 lower-case letters or digits" }),
    ...PasskeyRegistrationSchema.shape,
    sealed_root: SealedRootSchema,
    tag: TagSchema,
    root_public_key: RootPublicKeySchema,
  })
  .strict()
  .meta({ id: "PasskeyAddRequest" });

export const SplitKeysFinishRequestSchema = z
  .object({
    unenrolled_api_keys: z.array(z.string().max(64)).max(10_000).meta({
      description:
        "The ids `migration.unenrolled_api_keys` listed, all of them: turning on revokes these keys. It is refused if the list no longer matches, so no key is revoked that the warning did not show.",
    }),
  })
  .strict()
  .meta({ id: "SplitKeysFinishRequest" });

export const SplitKeysTurnOffRequestSchema = z
  .object({
    remove_provider_keys: z.literal(true).optional().meta({
      description:
        "Needed once split keys are on, to confirm: the stored provider keys and Cloudflare tokens open only with the root, so turning off removes them, and every request through those connections fails until each key is entered again. Ignored while preparing, when nothing is removed.",
    }),
  })
  .strict()
  .meta({ id: "SplitKeysTurnOffRequest" });

export const SplitKeysFinishResponseSchema = z
  .object({
    mode: SplitKeyModeSchema,
    revoked_api_keys: z.array(z.string()).meta({ description: "The app keys turning on revoked: they had no keyslot." }),
  })
  .meta({ id: "SplitKeysFinishResponse" });

export const PasskeyUnlockResponseSchema = z
  .object({
    sealed_root: z.string().meta({
      description:
        "The passkey's keyslot: the account's root sealed to the key pair the browser derives from the passkey's PRF output. Only that passkey opens it.",
    }),
  })
  .meta({ id: "PasskeyUnlockResponse" });

export const SealedAppKeyCreateRequestSchema = z
  .object({
    id: z.string().regex(SEALED_KEY_ID, {
      error: "must be key_ and 20 lower-case letters or digits for a server app's secret key, or pub_ and 20 for an iOS app's publishable key",
    }),
    name: AppNameSchema,
    key_hash: z
      .string()
      .regex(/^[0-9a-f]{64}$/u, { error: "must be the key's SHA-256 in lower-case hex" })
      .optional()
      .meta({ description: "A server app's key only: its SHA-256, which checks the key a request sends." }),
    key_prefix: z
      .string()
      .regex(/^(?:sec|agw)_[0-9A-Za-z]{8}$/u, { error: "must be the key's first 12 characters" })
      .optional()
      .meta({ description: "A server app's key only: its first 12 characters, to recognize it by. An iOS app's key starts with its id." }),
    public_key: PublicKeySchema,
    sealed_root: SealedRootSchema,
    root_public_key: RootPublicKeySchema,
    tag: TagSchema,
  })
  .strict()
  .meta({ id: "SealedAppKeyCreateRequest" });

export const SplitKeyCredentialSchema = z
  .object({
    kind: z.enum(["api_key", "ios_share", "passkey"]),
    id: z.string(),
    app_id: z.string().nullable().meta({ description: "The app of an app key, which its tag names; null for a passkey." }),
    public_key: z.string(),
    tag: z.string().nullable().meta({ description: "Its root-made tag, or null when it was made without one." }),
  })
  .meta({ id: "SplitKeyCredential" });

export const SplitKeyCredentialsResponseSchema = z
  .object({
    credentials: z.array(SplitKeyCredentialSchema).meta({
      description: "Every credential of the account that has a keyslot: active app keys and approved passkeys. A server app's key is kind `api_key`, an iOS app's `ios_share`.",
    }),
  })
  .meta({ id: "SplitKeyCredentialsResponse" });

const CredentialKindSchema = z.enum(["api_key", "ios_share", "passkey"]);

const CredentialRefSchema = z
  .object({ kind: CredentialKindSchema, id: z.string().max(64) })
  .strict()
  .meta({ id: "SplitKeyCredentialRef" });

/** A credential a rotation leaves out, as the browser saw it, so a replacement made since is never revoked in its place. */
const DroppedCredentialSchema = z
  .object({
    kind: CredentialKindSchema,
    id: z.string().max(64),
    app_id: z.string().max(64).nullable().meta({ description: "Its app, as `listSplitKeyCredentials` gave it; null for a passkey." }),
    public_key: PublicKeySchema,
  })
  .strict()
  .meta({ id: "SplitKeyDroppedCredential" });

export const SplitKeysRotateRequestSchema = z
  .object({
    root_public_key: RootPublicKeySchema.meta({ description: "The account's current root, which the browser unlocked and this rotation replaces." }),
    new_root_public_key: PublicKeySchema.meta({ description: "The new root's X-Wing public key. The browser made the new root; it never reaches the server." }),
    new_signing_public_key: SigningPublicKeySchema.meta({
      description: "The ML-DSA-44 public key of the signing key the new root gives (as `TagSchema` describes), which the new tags check out with.",
    }),
    signature: SignatureSchema.meta({
      description:
        "An ML-DSA-44 signature with the current root's signing key over JSON with sorted keys and no spaces: `accountId`, `rootPublicKey`, `newRootPublicKey`, `newSigningPublicKey`, and `purpose` set to `agw root rotation v2`. Only a holder of the current root can make it, and once the rotation has run it can't be used again, since its root is gone.",
    }),
    keyslots: z
      .array(
        z
          .object({ kind: CredentialKindSchema, id: z.string().max(64), sealed_root: SealedRootSchema, tag: TagSchema })
          .strict()
          .meta({ id: "SplitKeyRotatedSlot" }),
      )
      .max(10_000)
      .meta({
        description:
          "The new root sealed to each credential the browser keeps, with its new tag. Keep only credentials whose stored tag (`listSplitKeyCredentials`) checks out with the current root's signing key; the server checks it again. At least one passkey must be kept.",
      }),
    dropped: z.array(DroppedCredentialSchema).max(10_000).meta({
      description:
        "The credentials `listSplitKeyCredentials` listed that the browser leaves out, because their tag doesn't check out. The rotation revokes those app keys and removes those passkeys. With `keyslots`, it must cover every credential that holds the root, or the rotation is refused, so a credential added meanwhile is never dropped unseen. Each entry names the app and public key the list gave; if a credential with that id now has another, the rotation is refused, so a replacement is never revoked in its place.",
    }),
    remove_provider_keys: z.literal(true).meta({
      description:
        "Confirms that the rotation removes every stored provider key and Cloudflare token, and that requests through those connections fail until each is entered again.",
    }),
  })
  .strict()
  .meta({ id: "SplitKeysRotateRequest" });

export const SplitKeysRotateResponseSchema = z
  .object({
    root_public_key: z.string().meta({ description: "The new root's public key." }),
    signing_public_key: z.string(),
    dropped_credentials: z.array(CredentialRefSchema).meta({
      description: "The credentials left out: app keys now revoked, and passkeys removed. Make new ones where needed.",
    }),
    provider_connections_without_key: z.array(z.string()).meta({
      description: "The slugs of the provider connections whose stored key or Cloudflare token was removed. Enter each again.",
    }),
  })
  .meta({ id: "SplitKeysRotateResponse" });
