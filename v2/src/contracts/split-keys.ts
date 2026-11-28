/**
 * Request and response shapes for split keys (plan step 8j, phase 2): the
 * passkeys that unlock an account's keys in the console, app keys and iOS
 * shares the browser makes, and how they are listed and revoked.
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

export const APP_KEY_ID = idOf("key");
export const KEY_SHARE_ID = idOf("shr");
export const PASSKEY_ID = idOf("psk");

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

export const SplitKeyModeSchema = z.enum(["off", "migrating", "on"]);

export const PasskeySchema = z
  .object({
    id: z.string(),
    name: z.string(),
    credential_id: z.string().meta({ description: "The WebAuthn credential id, base64url, to ask the browser for this passkey." }),
    created_at: z.string(),
    last_used_at: z.string().nullable().meta({ description: "When it last unlocked the account's keys, within the hour." }),
  })
  .meta({ id: "Passkey" });

export const SplitKeysResponseSchema = z
  .object({
    account_id: z.string().meta({ description: "The account every keyslot is bound to." }),
    mode: SplitKeyModeSchema.meta({ description: "`off` unless the account has turned split keys on." }),
    root_public_key: z.string().nullable().meta({ description: "The account root's public key; null while split keys are off." }),
    prf_salt: z.string().meta({
      description:
        "The salt to evaluate each passkey's PRF extension with, base64url: the same for every passkey of the account. The browser derives the passkey's key pair from the PRF output, which never reaches the server.",
    }),
    passkeys: z.array(PasskeySchema),
  })
  .meta({ id: "SplitKeysResponse" });

export const RootChallengeRequestSchema = z
  .object({ purpose: z.enum(["add_passkey", "remove_passkey"]).meta({ description: "What the answer will let this browser do." }) })
  .strict()
  .meta({ id: "RootChallengeRequest" });

export const RootChallengeResponseSchema = z
  .object({
    id: z.string(),
    purpose: z.enum(["add_passkey", "remove_passkey"]),
    sealed_challenge: z.string().meta({
      description:
        "A random answer sealed to the account's root public key with HPKE (info `agw split key v1 root challenge`), as `agwsplit1.<enc>.<ciphertext>`. Its additional data is the JSON object, keys sorted, of `accountId`, `challengeId`, `purpose` and `service` (`app-ai-gateway`). Only a browser that holds the root opens it.",
    }),
    expires_at: z.string(),
  })
  .meta({ id: "RootChallengeResponse" });

/** The answer to a root challenge: proof that the browser holds the account's root. */
export const RootProofSchema = z
  .object({
    challenge_id: z.string().regex(/^chl_[0-9a-z]{20}$/u, { error: "must be a challenge id" }),
    // Only bounded here: an answer of the wrong form still uses its challenge up, as a wrong one does (`requireRootProof`).
    answer: z.string().max(128, { error: "must be the challenge's answer" }),
  })
  .strict()
  .meta({ description: "The challenge's id and its answer, as the browser opened it with the root. Each challenge is used once." });

export const PasskeyCreateRequestSchema = z
  .object({
    id: z.string().regex(PASSKEY_ID, { error: "must be psk_ and 20 lower-case letters or digits" }),
    name: AppNameSchema,
    credential_id: z
      .string()
      .regex(/^[A-Za-z0-9_-]{16,1366}$/u, { error: "must be the WebAuthn credential id in base64url" }),
    public_key: PublicKeySchema,
    sealed_root: SealedRootSchema,
    root_proof: RootProofSchema,
  })
  .strict()
  .meta({ id: "PasskeyCreateRequest" });

export const PasskeyRemoveRequestSchema = z.object({ root_proof: RootProofSchema }).strict().meta({ id: "PasskeyRemoveRequest" });

export const PasskeyResponseSchema = z.object({ passkey: PasskeySchema }).meta({ id: "PasskeyResponse" });

export const PasskeyUnlockResponseSchema = z
  .object({
    passkey_id: z.string(),
    root_public_key: z.string(),
    sealed_root: z.string().meta({
      description:
        "The passkey's keyslot: the account's root sealed to the key pair the browser derives from the passkey's PRF output. Only that passkey opens it.",
    }),
  })
  .meta({ id: "PasskeyUnlockResponse" });

export const PasskeyRemoveResponseSchema = z
  .object({ removed: z.literal(true), passkey_id: z.string() })
  .meta({ id: "PasskeyRemoveResponse" });

export const SealedAppKeyCreateRequestSchema = z
  .object({
    id: z.string().regex(APP_KEY_ID, { error: "must be key_ and 20 lower-case letters or digits" }),
    name: AppNameSchema,
    key_hash: z.string().regex(/^[0-9a-f]{64}$/u, { error: "must be the key's SHA-256 in lower-case hex" }),
    key_prefix: z.string().regex(/^agw_[0-9A-Za-z]{8}$/u, { error: "must be the key's first 12 characters" }),
    public_key: PublicKeySchema,
    sealed_root: SealedRootSchema,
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
  })
  .strict()
  .meta({ id: "KeyShareCreateRequest" });

export const KeyShareRevokeResponseSchema = z
  .object({ app_id: z.string(), share: KeyShareSchema })
  .meta({ id: "KeyShareRevokeResponse" });
