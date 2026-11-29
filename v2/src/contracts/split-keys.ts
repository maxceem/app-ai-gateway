/**
 * Request and response shapes for split keys (plan step 8j, phase 2): the
 * passkeys that unlock an account's keys in the console, app keys and iOS
 * shares the browser makes, and how they are listed and revoked; and moving
 * between modes (phase 4), which adds the first passkey at turn-on. More
 * passkeys come with phase 5.
 *
 * With split keys on, the browser makes every app key and iOS share. The
 * server gets only what it needs to check a request: the key's hash, the
 * credential's public key, and its keyslot (the account's root sealed to that
 * public key). Never the key, the share or the root.
 *
 * Plain `zod`, so the console and the CLI can import it.
 */
import { z } from "zod";
import { AppNameSchema } from "./admin.ts";

/** An id the browser picks before it seals a keyslot, since the keyslot is bound to it. */
const idOf = (prefix: string) => new RegExp(`^${prefix}_[0-9a-z]{20}$`, "u");

const APP_KEY_ID = idOf("key");
const KEY_SHARE_ID = idOf("shr");

/** An X25519 public key: 32 bytes, base64url without padding. */
export const PublicKeySchema = z
  .string()
  .regex(/^[A-Za-z0-9_-]{43}$/u, { error: "must be an X25519 public key, 32 bytes in base64url" })
  .meta({ description: "An X25519 public key, 32 bytes in base64url without padding." });

/**
 * A keyslot as the browser seals it: the account's root (32 bytes) sealed
 * with HPKE to the credential's public key, `agwsplit1.<enc>.<ciphertext>`.
 */
export const SealedRootSchema = z
  .string()
  .regex(/^agwsplit1\.[A-Za-z0-9_-]{43}\.[A-Za-z0-9_-]{64}$/u, { error: "must be the account's root sealed to the credential's public key" })
  .meta({
    description:
      "The account's root key sealed to the credential's public key with HPKE (RFC 9180: X25519, HKDF-SHA256, AES-256-GCM, base mode), as `agwsplit1.<enc>.<ciphertext>` in base64url. Its HPKE info is `agw split key v1 keyslot`, and its additional data is the keyslot's context: the account id, the credential id and the credential kind (`api_key`, `ios_share` or `passkey`).",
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
  })
  .meta({ id: "UnenrolledApiKey" });

export const SplitKeyMoveAppSchema = z
  .object({
    app_id: z.string(),
    name: z.string(),
    active_shares: z.number().int().meta({ description: "The app's active iOS shares." }),
    exchanges_with_share: z.number().int().meta({
      description: "Token exchanges since the move started that sent a share that opens its keyslot.",
    }),
    exchanges_without_share: z.number().int().meta({
      description: "Token exchanges since the move started that sent no share, or one that does not open: installs of an app version that would stop working after Finish.",
    }),
  })
  .meta({ id: "SplitKeyMoveApp" });

export const SplitKeyMoveSchema = z
  .object({
    started_at: z.string(),
    api_keys: z
      .object({
        active: z.number().int(),
        enrolled: z.number().int().meta({ description: "Active app keys that have their keyslot." }),
      })
      .meta({ description: "An app key gets its keyslot the first time a request brings it during the move." }),
    unenrolled_api_keys: z.array(UnenrolledApiKeySchema).meta({
      description: "Active app keys without a keyslot yet. Finish revokes them, so they stop working: pass their ids to `finishSplitKeys`.",
    }),
    ios_apps: z.array(SplitKeyMoveAppSchema).meta({
      description: "App Attest apps, and how many of their token exchanges sent the share. After Finish an exchange without one is refused.",
    }),
  })
  .meta({ id: "SplitKeyMove" });

export const SplitKeysResponseSchema = z
  .object({
    account_id: z.string().meta({ description: "The account every keyslot is bound to." }),
    mode: SplitKeyModeSchema.meta({
      description:
        "`off` unless the account has turned split keys on. `migrating` while it moves to them: every credential keeps working, and app keys get their keyslots as they are used. `on` once Finish has run.",
    }),
    root_public_key: z.string().nullable().meta({ description: "The account root's public key; null while split keys are off." }),
    prf_salt: z.string().meta({
      description:
        "The salt to evaluate each passkey's PRF extension with, base64url: the same for every passkey of the account. The browser derives the passkey's key pair from the PRF output, which never reaches the server.",
    }),
    passkeys: z.array(PasskeySchema),
    migration: SplitKeyMoveSchema.nullable()
      .optional()
      .meta({ description: "The move's progress while `mode` is `migrating`; null otherwise." }),
  })
  .meta({ id: "SplitKeysResponse" });

export const SplitKeysTurnOnRequestSchema = z
  .object({
    passkey: z
      .object({
        credential_id: z
          .string()
          .regex(/^[A-Za-z0-9_-]{16,1366}$/u, { error: "must be the WebAuthn credential id in base64url" })
          .meta({ description: "The WebAuthn credential id, base64url, so the browser can ask for this passkey." }),
        name: AppNameSchema,
        public_key: PublicKeySchema.meta({
          description:
            "The passkey's X25519 public key: HPKE's DeriveKeyPair over HKDF-SHA256 of the passkey's PRF output (evaluated with `prf_salt`), with an empty salt and the info `agw passkey key v1`.",
        }),
      })
      .strict(),
  })
  .strict()
  .meta({ id: "SplitKeysTurnOnRequest" });

export const SplitKeysFinishRequestSchema = z
  .object({
    unenrolled_api_keys: z.array(z.string().max(64)).max(10_000).meta({
      description:
        "The ids `migration.unenrolled_api_keys` listed, all of them: Finish revokes these keys. It is refused if the list no longer matches, so no key is revoked that the warning did not show.",
    }),
  })
  .strict()
  .meta({ id: "SplitKeysFinishRequest" });

export const SplitKeysTurnOffRequestSchema = z
  .object({
    remove_provider_keys: z.literal(true).optional().meta({
      description:
        "Needed once Finish has run, to confirm: the stored provider keys and Cloudflare tokens open only with the root, so turning off removes them, and every request through those connections fails until each key is entered again. Ignored before Finish, when nothing is removed.",
    }),
  })
  .strict()
  .meta({ id: "SplitKeysTurnOffRequest" });

export const SplitKeysFinishResponseSchema = z
  .object({
    mode: SplitKeyModeSchema,
    revoked_api_keys: z.array(z.string()).meta({ description: "The app keys Finish revoked: they never got a keyslot." }),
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
    id: z.string().regex(APP_KEY_ID, { error: "must be key_ and 20 lower-case letters or digits" }),
    name: AppNameSchema,
    key_hash: z.string().regex(/^[0-9a-f]{64}$/u, { error: "must be the key's SHA-256 in lower-case hex" }),
    key_prefix: z.string().regex(/^agw_[0-9A-Za-z]{8}$/u, { error: "must be the key's first 12 characters" }),
    public_key: PublicKeySchema,
    sealed_root: SealedRootSchema,
    root_public_key: RootPublicKeySchema,
  })
  .strict()
  .meta({ id: "SealedAppKeyCreateRequest" });

export const KeyShareSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    status: z.enum(["active", "revoked"]),
    created_at: z.string(),
    last_used_at: z.string().nullable().meta({ description: "When an install last sent it at `/auth/token`." }),
  })
  .meta({ id: "KeyShare" });

export const KeyShareListResponseSchema = z
  .object({ app_id: z.string(), shares: z.array(KeyShareSchema) })
  .meta({ id: "KeyShareListResponse" });

export const KeyShareCreateRequestSchema = z
  .object({
    id: z.string().regex(KEY_SHARE_ID, { error: "must be shr_ and 20 lower-case letters or digits" }),
    name: AppNameSchema,
    public_key: PublicKeySchema,
    sealed_root: SealedRootSchema,
    root_public_key: RootPublicKeySchema,
  })
  .strict()
  .meta({ id: "KeyShareCreateRequest" });

export const KeyShareRevokeResponseSchema = z
  .object({ app_id: z.string(), share: KeyShareSchema })
  .meta({ id: "KeyShareRevokeResponse" });
