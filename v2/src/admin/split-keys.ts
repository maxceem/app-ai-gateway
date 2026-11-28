/**
 * Split keys in the management API (plan step 8j, phase 2): the passkeys that
 * unlock an account's root in the console, and the app keys and iOS shares
 * the browser makes with it.
 *
 * With split keys on, the server never makes a credential that opens the
 * account's keys, and never sees one. The browser unlocks the root with a
 * passkey, makes the key or share, seals the root to its public key, and
 * sends only what a request is checked against: the key's hash, the public
 * key and that keyslot. The vault adds the KEK layer to the keyslot, as for
 * every keyslot (`vault/src/keys.js`, `sealKeySlot`).
 *
 * The passkey only unlocks. It is not a way to sign in, and the server never
 * checks its signatures: a wrong passkey simply cannot open its keyslot. Every
 * call here comes from a person signed in to the console as before, so
 * sign-in and cf-auth do not change.
 *
 * Nothing here runs on an app's request path: it is all management code,
 * loaded on first use (`../management/app.ts`).
 */
import type { Context } from "hono";
import { GatewayError } from "../core/errors.ts";
import type { OperationResponse } from "../contracts/catalog.ts";
import {
  KeyShareCreateRequestSchema,
  PasskeyCreateRequestSchema,
  PasskeyRemoveRequestSchema,
  RootChallengeRequestSchema,
  SealedAppKeyCreateRequestSchema,
} from "../contracts/split-keys.ts";
import type { KeySlotCredentialKind } from "../db/schema.ts";
import { vault, type RootChallengePurpose } from "../vault/client.ts";
import { prfSalt, splitKeyState } from "../vault/split-keys.ts";
import { requireConsoleSession, requireManage, type AdminVariables } from "./actor.ts";
import { appRow, parseBody, requireApiKeyApp, type AppRow } from "./apps.ts";
import { planCap } from "./plan-caps.ts";

type AdminContext = Context<{ Bindings: Env; Variables: AdminVariables }>;

const iso = (ms: number) => new Date(ms).toISOString();
const isoOrNull = (ms: number | null) => (ms === null ? null : iso(ms));

/** A person signed in to the console, with the manage grant and an owner or admin role. */
function personWhoManages(c: AdminContext) {
  requireConsoleSession(c.get("authState"));
  const actor = c.get("actor");
  requireManage(actor);
  return actor;
}

function splitKeysOff(): GatewayError {
  return new GatewayError(409, "split_keys_off", "Split keys are off for this account, so there is no root to seal to");
}

/** The account's root public key; refused while split keys are off. */
async function requireSplitKeys(env: Env, accountId: string): Promise<string> {
  const state = await splitKeyState(env, accountId);
  if (state === null || state.mode === "off") throw splitKeysOff();
  return state.publicKey;
}

/**
 * The keyslot the browser sealed, with the KEK layer added by the vault. Its
 * shape was checked already (`SealedRootSchema`); the vault checks it again.
 */
async function sealKeySlot(env: Env, accountId: string, credentialId: string, kind: KeySlotCredentialKind, inner: string): Promise<string> {
  return vault(env).sealKeySlot([accountId, credentialId, kind], inner);
}

/** The insert of a keyslot, written only when the statement before it wrote one row. */
function insertKeySlot(db: D1Database, accountId: string, credentialId: string, kind: KeySlotCredentialKind, publicKey: string, blob: string, now: number) {
  return db
    .prepare(
      `INSERT INTO key_slot (id, account_id, credential_kind, credential_id, public_key, sealed_root, created_at)
       SELECT ?, ?, ?, ?, ?, ?, ? WHERE changes() = 1`,
    )
    .bind(`slot_${credentialId}`, accountId, kind, credentialId, publicKey, blob, now);
}

/** A write refused because an id or hash the browser chose is taken. */
async function uniquely<T>(write: () => Promise<T>): Promise<T> {
  try {
    return await write();
  } catch (error) {
    if (error instanceof Error && /UNIQUE constraint failed/u.test(error.message)) {
      throw new GatewayError(409, "conflict", "That id is already taken; make the credential again with a new one");
    }
    throw error;
  }
}

// ---------------------------------------------------------------------------
// Proof that the caller holds the account's root

/** How long a root challenge can be answered. */
const CHALLENGE_TTL_MS = 5 * 60_000;

function newChallengeId(): string {
  const alphabet = "0123456789abcdefghijklmnopqrstuvwxyz";
  return `chl_${Array.from(crypto.getRandomValues(new Uint8Array(20)), (byte) => alphabet[byte % 36]).join("")}`;
}

async function sha256Hex(text: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return Array.from(digest, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/**
 * A challenge sealed to the account's root, for adding or removing a passkey:
 * a stolen console sign-in can't answer it, so it can't plant a passkey that
 * never unlocks, nor remove the last one that does. The vault makes the
 * answer and gives back only its hash.
 */
export async function createRootChallenge(c: AdminContext): Promise<Response> {
  const actor = personWhoManages(c);
  const { purpose } = await parseBody(c, RootChallengeRequestSchema);
  const publicKey = await requireSplitKeys(c.env, actor.accountId);
  const id = newChallengeId();
  const { sealed, answerHash } = await vault(c.env).sealChallenge(actor.accountId, id, purpose, publicKey);
  const now = Date.now();
  const expiresAt = now + CHALLENGE_TTL_MS;
  await c.env.DB.batch([
    // Unanswered ones go once they expire, so they never pile up.
    c.env.DB.prepare("DELETE FROM split_key_challenge WHERE account_id = ? AND expires_at <= ?").bind(actor.accountId, now),
    c.env.DB.prepare("INSERT INTO split_key_challenge (id, account_id, purpose, answer_hash, expires_at) VALUES (?, ?, ?, ?, ?)").bind(
      id,
      actor.accountId,
      purpose,
      answerHash,
      expiresAt,
    ),
  ]);
  return c.json({ id, purpose, sealed_challenge: sealed, expires_at: iso(expiresAt) } satisfies OperationResponse<"createRootChallenge">, 201);
}

/**
 * Checks a root proof and uses it up, right or wrong: it must answer a
 * challenge of this account, made for this purpose, before it expired.
 */
async function requireRootProof(env: Env, accountId: string, purpose: RootChallengePurpose, proof: { challenge_id: string; answer: string }): Promise<void> {
  const row = await env.DB.prepare("DELETE FROM split_key_challenge WHERE id = ? AND account_id = ? RETURNING purpose, answer_hash, expires_at")
    .bind(proof.challenge_id, accountId)
    .first<{ purpose: string; answer_hash: string; expires_at: number }>();
  if (row === null || row.purpose !== purpose || row.expires_at <= Date.now() || row.answer_hash !== (await sha256Hex(proof.answer))) {
    throw new GatewayError(403, "forbidden", "The proof that this browser holds the account's root was not accepted; unlock with a passkey and ask for a new challenge");
  }
}

// ---------------------------------------------------------------------------
// The account's state and its passkeys

interface PasskeyRow {
  id: string;
  name: string;
  credential_id: string;
  created_at: number;
  last_used_at: number | null;
}

const passkeyView = (row: PasskeyRow) => ({
  id: row.id,
  name: row.name,
  credential_id: row.credential_id,
  created_at: iso(row.created_at),
  last_used_at: isoOrNull(row.last_used_at),
});

export async function getSplitKeys(c: AdminContext): Promise<Response> {
  const accountId = c.get("actor").accountId;
  const [state, { results }] = await Promise.all([
    splitKeyState(c.env, accountId),
    c.env.DB.prepare("SELECT id, name, credential_id, created_at, last_used_at FROM account_passkey WHERE account_id = ? ORDER BY created_at, id")
      .bind(accountId)
      .all<PasskeyRow>(),
  ]);
  const on = state !== null && state.mode !== "off";
  return c.json({
    account_id: accountId,
    mode: state?.mode ?? "off",
    root_public_key: on ? state.publicKey : null,
    prf_salt: await prfSalt(accountId),
    passkeys: results.map(passkeyView),
  } satisfies OperationResponse<"getSplitKeys">);
}

export async function addPasskey(c: AdminContext): Promise<Response> {
  const actor = personWhoManages(c);
  const body = await parseBody(c, PasskeyCreateRequestSchema);
  await requireSplitKeys(c.env, actor.accountId);
  await requireRootProof(c.env, actor.accountId, "add_passkey", body.root_proof);
  const blob = await sealKeySlot(c.env, actor.accountId, body.id, "passkey", body.sealed_root);
  const now = Date.now();
  await uniquely(() =>
    c.env.DB.batch([
      c.env.DB.prepare("INSERT INTO account_passkey (id, account_id, credential_id, name, created_at) VALUES (?, ?, ?, ?, ?)").bind(
        body.id,
        actor.accountId,
        body.credential_id,
        body.name,
        now,
      ),
      insertKeySlot(c.env.DB, actor.accountId, body.id, "passkey", body.public_key, blob, now),
    ]),
  );
  return c.json(
    { passkey: passkeyView({ id: body.id, name: body.name, credential_id: body.credential_id, created_at: now, last_used_at: null }) } satisfies OperationResponse<"addPasskey">,
    201,
  );
}

function passkeyNotFound(): GatewayError {
  return new GatewayError(404, "not_found", "No passkey of this account has this id");
}

export async function unlockPasskey(c: AdminContext): Promise<Response> {
  const actor = personWhoManages(c);
  const passkeyId = c.req.param("passkey")!;
  const publicKey = await requireSplitKeys(c.env, actor.accountId);
  const row = await c.env.DB.prepare(
    `SELECT s.sealed_root AS blob FROM account_passkey p
     JOIN key_slot s ON s.credential_kind = 'passkey' AND s.credential_id = p.id AND s.account_id = p.account_id
     WHERE p.id = ? AND p.account_id = ?`,
  )
    .bind(passkeyId, actor.accountId)
    .first<{ blob: string }>();
  if (row === null) throw passkeyNotFound();
  const sealedRoot = await vault(c.env).openPasskeySlot([actor.accountId, passkeyId, "passkey"], row.blob);
  const now = Date.now();
  // Within the hour, as an app key's last use: one write an hour at most.
  await c.env.DB.prepare("UPDATE account_passkey SET last_used_at = ? WHERE id = ? AND account_id = ? AND (last_used_at IS NULL OR last_used_at < ?)")
    .bind(now, passkeyId, actor.accountId, now - 3_600_000)
    .run();
  return c.json({ passkey_id: passkeyId, root_public_key: publicKey, sealed_root: sealedRoot } satisfies OperationResponse<"unlockPasskey">);
}

export async function removePasskey(c: AdminContext): Promise<Response> {
  const actor = personWhoManages(c);
  const passkeyId = c.req.param("passkey")!;
  const { root_proof: proof } = await parseBody(c, PasskeyRemoveRequestSchema);
  await requireRootProof(c.env, actor.accountId, "remove_passkey", proof);
  const [removed] = await c.env.DB.batch([
    // Never the last one while split keys are on: without a passkey nobody could make a key.
    c.env.DB.prepare(
      `DELETE FROM account_passkey WHERE id = ?1 AND account_id = ?2
       AND (NOT EXISTS (SELECT 1 FROM account_key_root WHERE account_id = ?2 AND mode <> 'off')
            OR (SELECT COUNT(*) FROM account_passkey WHERE account_id = ?2) > 1)`,
    ).bind(passkeyId, actor.accountId),
    c.env.DB.prepare(
      "DELETE FROM key_slot WHERE credential_kind = 'passkey' AND credential_id = ?1 AND account_id = ?2 AND NOT EXISTS (SELECT 1 FROM account_passkey WHERE id = ?1)",
    ).bind(passkeyId, actor.accountId),
  ]);
  if (removed?.meta.changes !== 1) {
    const exists = await c.env.DB.prepare("SELECT 1 AS found FROM account_passkey WHERE id = ? AND account_id = ?").bind(passkeyId, actor.accountId).first();
    if (exists === null) throw passkeyNotFound();
    throw new GatewayError(409, "conflict", "This is the account's last passkey, and split keys are on: add another passkey first");
  }
  return c.json({ removed: true, passkey_id: passkeyId } satisfies OperationResponse<"removePasskey">);
}

// ---------------------------------------------------------------------------
// App keys the browser made

export async function addSealedAppKey(c: AdminContext): Promise<Response> {
  const actor = personWhoManages(c);
  const appId = c.req.param("app")!;
  const body = await parseBody(c, SealedAppKeyCreateRequestSchema);
  requireApiKeyApp(await appRow(c.env.DB, actor.accountId, appId));
  await requireSplitKeys(c.env, actor.accountId);
  const cap = await planCap(c.env, c.env.DB, actor.accountId, "appKey", appId);
  const blob = await sealKeySlot(c.env, actor.accountId, body.id, "api_key", body.sealed_root);
  const now = Date.now();
  const [written] = await uniquely(() =>
    c.env.DB.batch([
      c.env.DB.prepare(
        `INSERT INTO app_key (id, app_id, name, key_hash, key_prefix, status, created_at)
         SELECT ?, ?, ?, ?, ?, 'active', ? WHERE ${cap.condition} AND EXISTS (SELECT 1 FROM app WHERE id = ? AND account_id = ?)`,
      ).bind(body.id, appId, body.name, body.key_hash, body.key_prefix, now, ...cap.binds, appId, actor.accountId),
      insertKeySlot(c.env.DB, actor.accountId, body.id, "api_key", body.public_key, blob, now),
    ]),
  );
  if (written?.meta.changes !== 1) {
    await cap.assertNotReached();
    throw new GatewayError(404, "app_not_found", "App is not registered");
  }
  return c.json(
    {
      id: body.id,
      name: body.name,
      key_prefix: body.key_prefix,
      status: "active",
      created_at: iso(now),
      last_used_at: null,
    } satisfies OperationResponse<"addSealedAppKey">,
    201,
  );
}

// ---------------------------------------------------------------------------
// iOS shares

/** iOS shares belong to App Attest apps only, as app keys to app-key apps. */
function requireAppAttestApp(row: AppRow): void {
  const config = JSON.parse(row.config_json) as { authentication?: { type?: unknown } };
  if (config.authentication?.type !== "apple_app_attest") {
    throw new GatewayError(400, "invalid_request", "iOS shares can only be managed for App Attest apps");
  }
}

interface ShareRow {
  id: string;
  name: string;
  status: "active" | "revoked";
  created_at: number;
  last_used_at: number | null;
}

const shareView = (row: ShareRow) => ({
  id: row.id,
  name: row.name,
  status: row.status,
  created_at: iso(row.created_at),
  last_used_at: isoOrNull(row.last_used_at),
});

const SHARE_COLUMNS = "id, name, status, created_at, last_used_at";

export async function listAppKeyShares(c: AdminContext): Promise<Response> {
  const appId = c.req.param("app")!;
  requireAppAttestApp(await appRow(c.env.DB, c.get("actor").accountId, appId));
  const { results } = await c.env.DB.prepare(`SELECT ${SHARE_COLUMNS} FROM app_key_share WHERE app_id = ? ORDER BY created_at, id`)
    .bind(appId)
    .all<ShareRow>();
  return c.json({ app_id: appId, shares: results.map(shareView) } satisfies OperationResponse<"listAppKeyShares">);
}

export async function createAppKeyShare(c: AdminContext): Promise<Response> {
  const actor = personWhoManages(c);
  const appId = c.req.param("app")!;
  const body = await parseBody(c, KeyShareCreateRequestSchema);
  requireAppAttestApp(await appRow(c.env.DB, actor.accountId, appId));
  await requireSplitKeys(c.env, actor.accountId);
  // Shares count toward the app's ceiling on active keys (plan step 8j, "v2 decisions").
  const cap = await planCap(c.env, c.env.DB, actor.accountId, "appKey", appId);
  const blob = await sealKeySlot(c.env, actor.accountId, body.id, "ios_share", body.sealed_root);
  const now = Date.now();
  const [written] = await uniquely(() =>
    c.env.DB.batch([
      c.env.DB.prepare(
        `INSERT INTO app_key_share (id, app_id, name, status, created_at)
         SELECT ?, ?, ?, 'active', ? WHERE ${cap.condition} AND EXISTS (SELECT 1 FROM app WHERE id = ? AND account_id = ?)`,
      ).bind(body.id, appId, body.name, now, ...cap.binds, appId, actor.accountId),
      insertKeySlot(c.env.DB, actor.accountId, body.id, "ios_share", body.public_key, blob, now),
    ]),
  );
  if (written?.meta.changes !== 1) {
    await cap.assertNotReached();
    throw new GatewayError(404, "app_not_found", "App is not registered");
  }
  return c.json(
    shareView({ id: body.id, name: body.name, status: "active", created_at: now, last_used_at: null }) satisfies OperationResponse<"createAppKeyShare">,
    201,
  );
}

export async function revokeAppKeyShare(c: AdminContext): Promise<Response> {
  const actor = c.get("actor");
  requireManage(actor);
  const appId = c.req.param("app")!;
  const shareId = c.req.param("share")!;
  requireAppAttestApp(await appRow(c.env.DB, actor.accountId, appId));
  await c.env.DB.batch([
    c.env.DB.prepare("UPDATE app_key_share SET status = 'revoked' WHERE id = ? AND app_id = ?").bind(shareId, appId),
    // As for an app key: a revoked share's keyslot goes with it.
    c.env.DB.prepare(
      "DELETE FROM key_slot WHERE credential_kind = 'ios_share' AND credential_id = ? AND account_id = ? AND EXISTS (SELECT 1 FROM app_key_share WHERE id = ? AND app_id = ?)",
    ).bind(shareId, actor.accountId, shareId, appId),
  ]);
  const row = await c.env.DB.prepare(`SELECT ${SHARE_COLUMNS} FROM app_key_share WHERE id = ? AND app_id = ?`).bind(shareId, appId).first<ShareRow>();
  if (row === null) throw new GatewayError(404, "key_not_found", "iOS share not found");
  return c.json({ app_id: appId, share: shareView(row) } satisfies OperationResponse<"revokeAppKeyShare">);
}
