/**
 * Split keys in the management API (plan step 8j): the passkeys that unlock
 * an account's root in the console, and the app keys and iOS shares the
 * browser makes with it (phase 2); moving between modes (phase 4), which
 * adds the first passkey; and the edges (phase 5): root-made tags, more
 * passkeys and team members, and the way back with an app key.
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
  AppKeyUnlockRequestSchema,
  KeyShareCreateRequestSchema,
  PasskeyApproveRequestSchema,
  PasskeyRegistrationSchema,
  SealedAppKeyCreateRequestSchema,
  SplitKeysFinishRequestSchema,
  SplitKeysRotateRequestSchema,
  SplitKeysTurnOffRequestSchema,
  SplitKeysTurnOnRequestSchema,
} from "../contracts/split-keys.ts";
import type { KeySlotCredentialKind, SplitKeyMode, SplitKeyMove } from "../db/schema.ts";
import { forgetEnrollments } from "../client-auth/key-enroll.ts";
import { cloudflareTokenIdentity, invalidateConnection, keyIdentity, keyOrigin, readCloudflareGateway } from "../providers/connections.ts";
import { readCustomAuth } from "../providers/passthrough.ts";
import { vault, type SealableKind } from "../vault/client.ts";
import type { SecretIdentity } from "../vault/secrets.ts";
import { prfSalt, splitKeyMode } from "../vault/split-keys.ts";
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

/** Refused while split keys are off: there is no root to seal to. */
async function requireSplitKeys(env: Env, accountId: string): Promise<void> {
  if ((await splitKeyMode(env, accountId)) === "off") throw splitKeysOff();
}

/** A root-made tag with what it must check out against: the credential's public key and the account's signing key (phase 5). */
interface Tagged {
  readonly publicKey: string;
  readonly tag: string;
  readonly signingPublicKey: string | null;
}

/** The vault's refusals of a tag or of the key it binds, as it names them (`vault/src/keys.js`). */
const TAG_REFUSED = "the tag was not made with the account's root";
const KEY_REFUSED = "not a usable public key";

/**
 * The keyslot the browser sealed, with the KEK layer added by the vault. Its
 * shape was checked already (`SealedRootSchema`); the vault checks it again,
 * and with `tagged` it checks the root-made tag too, before sealing anything.
 */
async function sealKeySlot(env: Env, accountId: string, credentialId: string, kind: KeySlotCredentialKind, inner: string, tagged?: Tagged): Promise<string> {
  if (tagged === undefined) return vault(env).sealKeySlot([accountId, credentialId, kind], inner);
  if (tagged.signingPublicKey === null) {
    throw new GatewayError(409, "conflict", "This account's root was made before root-made tags; turn split keys off and on again to tag its credentials");
  }
  try {
    return await vault(env).sealKeySlot([accountId, credentialId, kind], inner, { publicKey: tagged.publicKey, tag: tagged.tag, signingPublicKey: tagged.signingPublicKey });
  } catch (error) {
    if (error instanceof Error && error.message.includes(TAG_REFUSED)) {
      throw new GatewayError(400, "invalid_request", "tag: not made with the account's root for this credential");
    }
    if (error instanceof Error && error.message.includes(KEY_REFUSED)) throw new GatewayError(400, "invalid_request", "public_key: not a usable X25519 public key");
    throw error;
  }
}

/** The insert of a keyslot, written only when the statement before it wrote one row. */
function insertKeySlot(
  db: D1Database,
  accountId: string,
  credentialId: string,
  kind: KeySlotCredentialKind,
  publicKey: string,
  blob: string,
  tag: string | null,
  now: number,
) {
  return db
    .prepare(
      `INSERT INTO key_slot (id, account_id, credential_kind, credential_id, public_key, sealed_root, tag, created_at)
       SELECT ?, ?, ?, ?, ?, ?, ?, ? WHERE changes() = 1`,
    )
    .bind(`slot_${credentialId}`, accountId, kind, credentialId, publicKey, blob, tag, now);
}

/**
 * The account's root as the browser used it: refused while split keys are
 * off, or once the account has another root. Read before a tag is checked,
 * so it is checked with the signing key of the root the browser used.
 */
async function rootTheBrowserUsed(db: D1Database, accountId: string, rootPublicKey: string): Promise<RootRow> {
  const root = await readRoot(db, accountId);
  if (root === null || root.mode === "off") throw splitKeysOff();
  if (root.public_key !== rootPublicKey) throw otherRoot();
  return root;
}

/**
 * Holds while the account's root is still the one the browser sealed into a
 * new keyslot: a keyslot is never stored once the move was turned off, or
 * the account has another root.
 */
const SAME_ROOT = "EXISTS (SELECT 1 FROM account_key_root WHERE account_id = ? AND public_key = ? AND mode IN ('migrating', 'on'))";

/** Explains a refused write when the account's root is no longer the one the browser used. */
async function assertSameRoot(db: D1Database, accountId: string, rootPublicKey: string): Promise<void> {
  await rootTheBrowserUsed(db, accountId, rootPublicKey);
}

function otherRoot(): GatewayError {
  return new GatewayError(409, "conflict", "The account's root is not the one this keyslot was sealed to; unlock again and make the credential again");
}

/**
 * A write refused because something the browser chose is taken: the same key
 * again (its hash), or an id. Each gets its own advice, since a new id never
 * helps a key that is already registered.
 */
async function uniquely<T>(write: () => Promise<T>): Promise<T> {
  try {
    return await write();
  } catch (error) {
    if (!(error instanceof Error) || !/UNIQUE constraint failed/u.test(error.message)) throw error;
    if (/app_key\.key_hash/u.test(error.message)) {
      throw new GatewayError(409, "conflict", "This key is already registered; make a new key in the browser");
    }
    throw new GatewayError(409, "conflict", "That id is already taken; make the credential again with a new id");
  }
}

// ---------------------------------------------------------------------------
// The account's state and its passkeys

interface PasskeyRow {
  id: string;
  name: string;
  credential_id: string;
  public_key: string | null;
  created_at: number;
  /** 1 when it has its keyslot, so it unlocks; 0 while it is pending (phase 5). */
  approved: number;
}

const passkeyView = (row: PasskeyRow) => ({
  id: row.id,
  name: row.name,
  credential_id: row.credential_id,
  created_at: iso(row.created_at),
});

interface RootRow {
  public_key: string;
  signing_public_key: string | null;
  mode: SplitKeyMode;
  migration_json: string | null;
}

function readRoot(db: D1Database, accountId: string): Promise<RootRow | null> {
  return db
    .prepare("SELECT public_key, signing_public_key, mode, migration_json FROM account_key_root WHERE account_id = ?")
    .bind(accountId)
    .first<RootRow>();
}

/** The account's passkeys, each with whether it has its keyslot. */
function accountPasskeys(db: D1Database, accountId: string): Promise<PasskeyRow[]> {
  return db
    .prepare(
      `SELECT p.id, p.name, p.credential_id, p.public_key, p.created_at, s.id IS NOT NULL AS approved
       FROM account_passkey p
       LEFT JOIN key_slot s ON s.credential_kind = 'passkey' AND s.credential_id = p.id AND s.account_id = p.account_id
       WHERE p.account_id = ? ORDER BY p.created_at, p.id`,
    )
    .bind(accountId)
    .all<PasskeyRow>()
    .then(({ results }) => results);
}

/** The account's split-key state, with the move's progress while it moves to split keys. */
async function splitKeysView(env: Env, accountId: string): Promise<OperationResponse<"getSplitKeys">> {
  const [root, passkeys] = await Promise.all([readRoot(env.DB, accountId), accountPasskeys(env.DB, accountId)]);
  const mode = root?.mode ?? "off";
  return {
    account_id: accountId,
    mode,
    root_public_key: root !== null && mode !== "off" ? root.public_key : null,
    prf_salt: await prfSalt(accountId),
    passkeys: passkeys.filter((row) => row.approved === 1).map(passkeyView),
    pending_passkeys: passkeys
      .filter((row) => row.approved !== 1 && row.public_key !== null)
      .map((row) => ({ ...passkeyView(row), public_key: row.public_key! })),
    signing_public_key: root !== null && mode !== "off" ? root.signing_public_key : null,
    migration: root !== null && mode === "migrating" ? await moveProgress(env.DB, accountId, root.migration_json) : null,
  };
}

export async function getSplitKeys(c: AdminContext): Promise<Response> {
  return c.json((await splitKeysView(c.env, c.get("actor").accountId)) satisfies OperationResponse<"getSplitKeys">);
}

function passkeyNotFound(): GatewayError {
  return new GatewayError(404, "not_found", "No passkey of this account has this id");
}

export async function unlockPasskey(c: AdminContext): Promise<Response> {
  const actor = personWhoManages(c);
  const passkeyId = c.req.param("passkey")!;
  await requireSplitKeys(c.env, actor.accountId);
  const row = await c.env.DB.prepare(
    `SELECT s.sealed_root AS blob FROM account_passkey p
     JOIN key_slot s ON s.credential_kind = 'passkey' AND s.credential_id = p.id AND s.account_id = p.account_id
     WHERE p.id = ? AND p.account_id = ?`,
  )
    .bind(passkeyId, actor.accountId)
    .first<{ blob: string }>();
  if (row === null) throw passkeyNotFound();
  const sealedRoot = await vault(c.env).openPasskeySlot([actor.accountId, passkeyId, "passkey"], row.blob);
  return c.json({ sealed_root: sealedRoot } satisfies OperationResponse<"unlockPasskey">);
}

// ---------------------------------------------------------------------------
// More passkeys, and team members (phase 5)
//
// Another device or another person registers a passkey: only its credential
// id, a name and the public key the browser derives from its PRF output. It
// is pending, and unlocks nothing, until a person who can unlock approves it:
// the browser seals the root to its public key and signs its root-made tag,
// which the vault checks with the account's signing key before the keyslot
// is stored. So a console sign-in without the root can't add a passkey that
// unlocks. The last passkey that unlocks can't be removed.

/** At most this many passkeys per account, pending ones included, so a stolen sign-in can't pile them up. */
const MAX_PASSKEYS = 20;

export async function addPasskey(c: AdminContext): Promise<Response> {
  const actor = personWhoManages(c);
  const accountId = actor.accountId;
  const body = await parseBody(c, PasskeyRegistrationSchema);
  const db = c.env.DB;
  const passkeyId = newPasskeyId();
  let written: D1Result;
  try {
    written = await db
      .prepare(
        `INSERT INTO account_passkey (id, account_id, credential_id, name, public_key, created_at)
         SELECT ?, ?, ?, ?, ?, ?
         WHERE EXISTS (SELECT 1 FROM account_key_root WHERE account_id = ? AND mode IN ('migrating', 'on'))
           AND (SELECT count(*) FROM account_passkey WHERE account_id = ?) < ?`,
      )
      .bind(passkeyId, accountId, body.credential_id, body.name, body.public_key, Date.now(), accountId, accountId, MAX_PASSKEYS)
      .run();
  } catch (error) {
    if (error instanceof Error && /UNIQUE constraint failed/u.test(error.message)) {
      throw new GatewayError(409, "conflict", "This passkey is registered already");
    }
    throw error;
  }
  if (written.meta.changes !== 1) {
    await requireSplitKeys(c.env, accountId);
    throw new GatewayError(409, "conflict", `This account has ${MAX_PASSKEYS} passkeys already; remove one first`);
  }
  return c.json((await splitKeysView(c.env, accountId)) satisfies OperationResponse<"addPasskey">, 201);
}

export async function approvePasskey(c: AdminContext): Promise<Response> {
  const actor = personWhoManages(c);
  const accountId = actor.accountId;
  const passkeyId = c.req.param("passkey")!;
  const body = await parseBody(c, PasskeyApproveRequestSchema);
  const db = c.env.DB;
  const root = await rootTheBrowserUsed(db, accountId, body.root_public_key);
  const pending = (await accountPasskeys(db, accountId)).find((row) => row.id === passkeyId);
  if (pending === undefined || pending.public_key === null) throw passkeyNotFound();
  if (pending.approved === 1) throw new GatewayError(409, "conflict", "This passkey is approved already");
  const publicKey = pending.public_key;
  const blob = await sealKeySlot(c.env, accountId, passkeyId, "passkey", body.sealed_root, { publicKey, tag: body.tag, signingPublicKey: root.signing_public_key });
  // Stored only under the root the browser used, and only for the passkey as it was read.
  const written = await db
    .prepare(
      `INSERT INTO key_slot (id, account_id, credential_kind, credential_id, public_key, sealed_root, tag, created_at)
       SELECT ?, ?, 'passkey', ?, ?, ?, ?, ?
       WHERE ${SAME_ROOT} AND EXISTS (SELECT 1 FROM account_passkey WHERE id = ? AND account_id = ? AND public_key = ?)
       ON CONFLICT DO NOTHING`,
    )
    .bind(`slot_${passkeyId}`, accountId, passkeyId, publicKey, blob, body.tag, Date.now(), accountId, body.root_public_key, passkeyId, accountId, publicKey)
    .run();
  if (written.meta.changes !== 1) {
    await assertSameRoot(db, accountId, body.root_public_key);
    const now = (await accountPasskeys(db, accountId)).find((row) => row.id === passkeyId);
    if (now === undefined) throw passkeyNotFound();
    throw new GatewayError(409, "conflict", "This passkey is approved already");
  }
  return c.json((await splitKeysView(c.env, accountId)) satisfies OperationResponse<"approvePasskey">);
}

export async function removePasskey(c: AdminContext): Promise<Response> {
  const actor = personWhoManages(c);
  const accountId = actor.accountId;
  const passkeyId = c.req.param("passkey")!;
  const db = c.env.DB;
  const results = await db.batch([
    // Its keyslot goes only while another passkey still unlocks.
    db
      .prepare(
        `DELETE FROM key_slot WHERE credential_kind = 'passkey' AND credential_id = ? AND account_id = ?
           AND (SELECT count(*) FROM key_slot WHERE account_id = ? AND credential_kind = 'passkey') > 1`,
      )
      .bind(passkeyId, accountId, accountId),
    // The passkey goes once it has no keyslot: a pending one, or one whose keyslot just went.
    db
      .prepare(
        `DELETE FROM account_passkey WHERE id = ? AND account_id = ?
           AND NOT EXISTS (SELECT 1 FROM key_slot WHERE credential_kind = 'passkey' AND credential_id = ? AND account_id = ?)`,
      )
      .bind(passkeyId, accountId, passkeyId, accountId),
  ]);
  if (results[1]?.meta.changes !== 1) {
    if ((await accountPasskeys(db, accountId)).some((row) => row.id === passkeyId)) {
      throw new GatewayError(409, "conflict", "This is the account's last passkey that unlocks, so it can't be removed. Add another passkey first, or turn split keys off.");
    }
    throw passkeyNotFound();
  }
  return c.json((await splitKeysView(c.env, accountId)) satisfies OperationResponse<"removePasskey">);
}

// ---------------------------------------------------------------------------
// The way back with an app key, when every passkey is lost (phase 5)

export async function unlockAppKey(c: AdminContext): Promise<Response> {
  const actor = personWhoManages(c);
  const accountId = actor.accountId;
  const body = await parseBody(c, AppKeyUnlockRequestSchema);
  await requireSplitKeys(c.env, accountId);
  const row = await c.env.DB.prepare(
    `SELECT k.id, k.app_id, s.sealed_root AS blob FROM app_key k
     JOIN app a ON a.id = k.app_id
     JOIN key_slot s ON s.credential_kind = 'api_key' AND s.credential_id = k.id AND s.account_id = a.account_id
     WHERE a.account_id = ? AND k.key_hash = ? AND k.status = 'active'`,
  )
    .bind(accountId, body.key_hash)
    .first<{ id: string; app_id: string; blob: string }>();
  if (row === null) throw new GatewayError(404, "key_not_found", "No active app key of this account with this hash has a keyslot");
  const sealedRoot = await vault(c.env).openAppKeySlot([accountId, row.id, "api_key"], row.blob);
  return c.json({ api_key_id: row.id, app_id: row.app_id, sealed_root: sealedRoot } satisfies OperationResponse<"unlockAppKey">);
}

// ---------------------------------------------------------------------------
// The credentials that hold the root, for rotating it (phase 5)

/**
 * Holds for a keyslot `s` whose credential still opens with it: an approved
 * passkey, an active app key, or an active iOS share, all of this account.
 */
const HOLDS_ROOT = `(s.credential_kind = 'passkey' AND EXISTS (SELECT 1 FROM account_passkey p WHERE p.id = s.credential_id AND p.account_id = s.account_id)
  OR s.credential_kind = 'api_key' AND EXISTS (SELECT 1 FROM app_key k JOIN app a ON a.id = k.app_id
    WHERE k.id = s.credential_id AND k.status = 'active' AND a.account_id = s.account_id)
  OR s.credential_kind = 'ios_share' AND EXISTS (SELECT 1 FROM app_key_share sh JOIN app a ON a.id = sh.app_id
    WHERE sh.id = s.credential_id AND sh.status = 'active' AND a.account_id = s.account_id))`;

interface CredentialRow {
  kind: KeySlotCredentialKind;
  id: string;
  public_key: string;
  tag: string | null;
}

function credentialsHoldingRoot(db: D1Database, accountId: string): Promise<CredentialRow[]> {
  return db
    .prepare(
      `SELECT s.credential_kind AS kind, s.credential_id AS id, s.public_key, s.tag FROM key_slot s
       WHERE s.account_id = ? AND ${HOLDS_ROOT}
       ORDER BY s.credential_kind, s.created_at, s.credential_id`,
    )
    .bind(accountId)
    .all<CredentialRow>()
    .then(({ results }) => results);
}

export async function listSplitKeyCredentials(c: AdminContext): Promise<Response> {
  const actor = personWhoManages(c);
  await requireSplitKeys(c.env, actor.accountId);
  return c.json({ credentials: await credentialsHoldingRoot(c.env.DB, actor.accountId) } satisfies OperationResponse<"listSplitKeyCredentials">);
}

// ---------------------------------------------------------------------------
// Rotating the root (phase 5)
//
// The browser makes the new root, so no Worker ever sees one. Provider keys
// are not re-sealed: that would need the old root or the keys themselves
// somewhere they must never be, and handing a sealed provider value to the
// browser would let any root holder read every key (a console sign-in alone
// can become one by turning split keys on). So rotation removes every stored
// key, as turning off after Finish does, and the customer enters them again,
// sealed to the new root on save (owner, 2026-11-29).

/** The vault's refusals of a rotation, as it names them (`vault/src/keys.js`), with what the caller is told. */
const ROTATION_REFUSALS: readonly (readonly [string, string])[] = [
  ["the rotation request has lapsed", "expires_at: the request has lapsed, or is more than 10 minutes ahead; sign it again"],
  ["the rotation request was not signed", "signature: not made with the account's current root"],
  ["the stored tag of", "keyslots: a credential's stored tag doesn't check out with the current root; leave it out (dropped)"],
  [TAG_REFUSED, "keyslots: a new tag doesn't check out with new_signing_public_key"],
  [KEY_REFUSED, "keyslots: a credential's public key is not usable"],
  ["not a keyslot", "keyslots: not a sealed root"],
];

export async function rotateSplitKeyRoot(c: AdminContext): Promise<Response> {
  const actor = personWhoManages(c);
  const accountId = actor.accountId;
  const body = await parseBody(c, SplitKeysRotateRequestSchema);
  const db = c.env.DB;
  const root = await rootTheBrowserUsed(db, accountId, body.root_public_key);
  if (root.mode !== "on") {
    throw new GatewayError(409, "conflict", "Split keys are still moving for this account: rotate once Finish has run, or turn them off and on again");
  }
  if (root.signing_public_key === null) {
    throw new GatewayError(409, "conflict", "This account's root was made before root-made tags; turn split keys off and on again instead");
  }
  if (body.new_root_public_key === root.public_key) throw new GatewayError(400, "invalid_request", "new_root_public_key: must be a new root");
  const ref = (kind: string, id: string) => `${kind}:${id}`;
  const current = new Map((await credentialsHoldingRoot(db, accountId)).map((row) => [ref(row.kind, row.id), row]));
  const kept = new Set<string>();
  for (const slot of body.keyslots) {
    const key = ref(slot.kind, slot.id);
    if (!current.has(key) || kept.has(key)) throw new GatewayError(409, "conflict", `keyslots: ${slot.id} is not a credential that holds the root; read the credentials again`);
    if (current.get(key)!.tag === null) throw new GatewayError(400, "invalid_request", `keyslots: ${slot.id} has no tag, so it can't be kept; leave it out (dropped)`);
    kept.add(key);
  }
  const listed = new Set([...kept, ...body.dropped.map((entry) => ref(entry.kind, entry.id))]);
  if ([...current.keys()].some((key) => !listed.has(key))) throw changedMeanwhile();
  const keptPasskeys = body.keyslots.filter((slot) => slot.kind === "passkey").map((slot) => slot.id);
  if (keptPasskeys.length === 0) throw new GatewayError(400, "invalid_request", "keyslots: keep at least one passkey, or nothing could unlock the new root");

  let blobs: string[];
  try {
    blobs = await vault(c.env).rotateKeySlots(
      {
        accountId,
        rootPublicKey: root.public_key,
        signingPublicKey: root.signing_public_key,
        newRootPublicKey: body.new_root_public_key,
        newSigningPublicKey: body.new_signing_public_key,
        expiresAt: body.expires_at,
        signature: body.signature,
      },
      body.keyslots.map((slot) => {
        const stored = current.get(ref(slot.kind, slot.id))!;
        return { kind: slot.kind, id: slot.id, publicKey: stored.public_key, storedTag: stored.tag!, inner: slot.sealed_root, tag: slot.tag };
      }),
    );
  } catch (error) {
    const refusal = error instanceof Error ? ROTATION_REFUSALS.find(([said]) => (error as Error).message.includes(said)) : undefined;
    if (refusal !== undefined) throw new GatewayError(400, "invalid_request", refusal[1]);
    throw error;
  }

  const connections = await accountConnections(db, accountId);
  const now = Date.now();
  const rotated = [accountId, body.new_root_public_key];
  const results = await db.batch([
    // The new root goes in only over the one the browser unlocked, only while every credential that holds it
    // was seen by the browser, and only while a kept passkey still exists. Every statement after holds only then.
    db
      .prepare(
        `UPDATE account_key_root SET public_key = ?, signing_public_key = ?, updated_at = ?
         WHERE account_id = ? AND mode = 'on' AND public_key = ?
           AND NOT EXISTS (SELECT 1 FROM key_slot s WHERE s.account_id = ? AND ${HOLDS_ROOT}
             AND (s.credential_kind || ':' || s.credential_id) NOT IN (SELECT value FROM json_each(?)))
           AND EXISTS (SELECT 1 FROM account_passkey WHERE account_id = ? AND id IN (SELECT value FROM json_each(?)))`,
      )
      .bind(body.new_root_public_key, body.new_signing_public_key, now, accountId, root.public_key, accountId, JSON.stringify([...listed]), accountId, JSON.stringify(keptPasskeys)),
    db.prepare(`DELETE FROM key_slot WHERE account_id = ? AND ${FINISHED}`).bind(accountId, ...rotated),
    // Each kept credential's new keyslot, while it still holds a keyslot's worth: approved, or active.
    ...body.keyslots.map((slot, index) => {
      const stored = current.get(ref(slot.kind, slot.id))!;
      return db
        .prepare(
          `INSERT INTO key_slot (id, account_id, credential_kind, credential_id, public_key, sealed_root, tag, created_at)
           SELECT ?, ?, ?, ?, ?, ?, ?, ?
           WHERE ${FINISHED} AND EXISTS (SELECT 1 FROM (SELECT ? AS account_id, ? AS credential_kind, ? AS credential_id) s WHERE ${HOLDS_ROOT})`,
        )
        .bind(`slot_${slot.id}`, accountId, slot.kind, slot.id, stored.public_key, blobs[index]!, slot.tag, now, ...rotated, accountId, slot.kind, slot.id);
    }),
    // The stored keys open only with the old root: they go, as at a turn-off after Finish.
    removeStoredKeys(db, accountId, now, FINISHED, rotated),
  ]);
  if (results[0]?.meta.changes !== 1) throw changedMeanwhile();
  for (const row of connections) invalidateConnection(accountId, row.slug);
  return c.json({
    root_public_key: body.new_root_public_key,
    signing_public_key: body.new_signing_public_key,
    dropped_credentials: [...current.values()].filter((row) => !kept.has(ref(row.kind, row.id))).map((row) => ({ kind: row.kind, id: row.id })),
    provider_connections_without_key: connections
      .filter((row) => row.secret_blob !== null || (readCloudflareGateway(row.cloudflare_gateway_json)?.tokenBlob ?? "") !== "")
      .map((row) => row.slug),
  } satisfies OperationResponse<"rotateSplitKeyRoot">);
}

// ---------------------------------------------------------------------------
// App keys the browser made

export async function addSealedAppKey(c: AdminContext): Promise<Response> {
  const actor = personWhoManages(c);
  const appId = c.req.param("app")!;
  const body = await parseBody(c, SealedAppKeyCreateRequestSchema);
  requireApiKeyApp(await appRow(c.env.DB, actor.accountId, appId));
  const root = await rootTheBrowserUsed(c.env.DB, actor.accountId, body.root_public_key);
  const cap = await planCap(c.env, c.env.DB, actor.accountId, "appKey", appId);
  const tagged = body.tag === undefined ? undefined : { publicKey: body.public_key, tag: body.tag, signingPublicKey: root.signing_public_key };
  const blob = await sealKeySlot(c.env, actor.accountId, body.id, "api_key", body.sealed_root, tagged);
  const now = Date.now();
  const [written] = await uniquely(() =>
    c.env.DB.batch([
      c.env.DB.prepare(
        `INSERT INTO app_key (id, app_id, name, key_hash, key_prefix, status, created_at)
         SELECT ?, ?, ?, ?, ?, 'active', ? WHERE ${cap.condition} AND EXISTS (SELECT 1 FROM app WHERE id = ? AND account_id = ?) AND ${SAME_ROOT}`,
      ).bind(body.id, appId, body.name, body.key_hash, body.key_prefix, now, ...cap.binds, appId, actor.accountId, actor.accountId, body.root_public_key),
      insertKeySlot(c.env.DB, actor.accountId, body.id, "api_key", body.public_key, blob, body.tag ?? null, now),
    ]),
  );
  if (written?.meta.changes !== 1) {
    await assertSameRoot(c.env.DB, actor.accountId, body.root_public_key);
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
  const root = await rootTheBrowserUsed(c.env.DB, actor.accountId, body.root_public_key);
  // Shares count toward the app's ceiling on active keys (plan step 8j, "v2 decisions").
  const cap = await planCap(c.env, c.env.DB, actor.accountId, "appKey", appId);
  const tagged = body.tag === undefined ? undefined : { publicKey: body.public_key, tag: body.tag, signingPublicKey: root.signing_public_key };
  const blob = await sealKeySlot(c.env, actor.accountId, body.id, "ios_share", body.sealed_root, tagged);
  const now = Date.now();
  const [written] = await uniquely(() =>
    c.env.DB.batch([
      c.env.DB.prepare(
        `INSERT INTO app_key_share (id, app_id, name, status, created_at)
         SELECT ?, ?, ?, 'active', ? WHERE ${cap.condition} AND EXISTS (SELECT 1 FROM app WHERE id = ? AND account_id = ?) AND ${SAME_ROOT}`,
      ).bind(body.id, appId, body.name, now, ...cap.binds, appId, actor.accountId, actor.accountId, body.root_public_key),
      insertKeySlot(c.env.DB, actor.accountId, body.id, "ios_share", body.public_key, blob, body.tag ?? null, now),
    ]),
  );
  if (written?.meta.changes !== 1) {
    await assertSameRoot(c.env.DB, actor.accountId, body.root_public_key);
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

// ---------------------------------------------------------------------------
// Moving between modes (phase 4): off -> migrating -> on, and back to off
//
// Turning on makes the account's root in the vault, with the first passkey's
// keyslot and a temporary copy sealed with the KEK alone. While the account
// moves (`migrating`), requests are served exactly as with split keys off,
// from the keys the KEK alone opens, and an app key gets its keyslot the first
// time a request brings it (`../client-auth/key-enroll.ts`). Finish seals every
// provider key and Cloudflare token to the root's public key, deletes the
// temporary copy, and revokes the app keys that never got a keyslot, after a
// warning that lists them. Turning off before Finish deletes the root and
// everything made for it. Turning off after Finish also removes the stored
// keys, which only the root opens, and the customer enters them again (the
// plan's "every passkey lost" path).
//
// The root never reaches this Worker: the vault makes it, and every value
// that holds it comes back sealed.

interface ConnectionSecrets {
  id: string;
  slug: string;
  type: string;
  base_url: string | null;
  revision: number;
  secret_blob: string | null;
  cloudflare_gateway_json: string | null;
  passthrough_json: string | null;
}

/** One stored key of a connection, with the identity it is sealed under. */
interface StoredSecret {
  readonly kind: SealableKind;
  readonly identity: SecretIdentity<SealableKind>;
  readonly blob: string;
}

function accountConnections(db: D1Database, accountId: string): Promise<ConnectionSecrets[]> {
  return db
    .prepare("SELECT id, slug, type, base_url, revision, secret_blob, cloudflare_gateway_json, passthrough_json FROM provider_connection WHERE account_id = ? ORDER BY id")
    .bind(accountId)
    .all<ConnectionSecrets>()
    .then(({ results }) => results);
}

/** A connection's provider key and Cloudflare token, sealed, as the request path opens them. */
function storedSecrets(accountId: string, row: ConnectionSecrets): { key: StoredSecret | null; token: StoredSecret | null } {
  const gateway = readCloudflareGateway(row.cloudflare_gateway_json);
  const origin = keyOrigin({ type: row.type, baseUrl: row.base_url, cloudflareGateway: gateway });
  return {
    key:
      row.secret_blob === null
        ? null
        : { kind: "providerKey", identity: keyIdentity(accountId, row.id, row.type, origin, readCustomAuth(row.passthrough_json)), blob: row.secret_blob },
    // An empty token was removed by a turn-off after Finish, and not entered again: there is nothing to seal.
    token:
      gateway === null || gateway.tokenBlob === ""
        ? null
        : { kind: "cloudflareGatewayToken", identity: cloudflareTokenIdentity(accountId, row.id, gateway), blob: gateway.tokenBlob },
  };
}

/** A stored key sealed to the root's public key, in the vault. A key that does not open stops Finish. */
async function sealedToRoot(env: Env, slug: string, secret: StoredSecret, rootPublicKey: string): Promise<string> {
  try {
    return await vault(env).sealToRoot(secret.kind, secret.identity, secret.blob, rootPublicKey);
  } catch (error) {
    // Another Finish sealed it first (`vault/src/move.js` names this): not a key to save again.
    if (error instanceof Error && error.message.includes("already sealed to a root")) {
      throw new GatewayError(409, "conflict", "Split keys were turned on meanwhile, or a key changed; read the split-key state again");
    }
    throw new GatewayError(
      503,
      "service_unavailable",
      `The stored key of provider connection ${slug} could not be sealed to the account's root. Try again; if it keeps failing, save that connection's key again.`,
    );
  }
}

const BASE36 = "0123456789abcdefghijklmnopqrstuvwxyz";

function newPasskeyId(): string {
  let id = "";
  while (id.length < 20) {
    for (const byte of crypto.getRandomValues(new Uint8Array(32))) {
      // 252 is the largest multiple of 36 under 256: every letter is as likely.
      if (byte < 252 && id.length < 20) id += BASE36[byte % 36]!;
    }
  }
  return `psk_${id}`;
}

interface KeyProgressRow {
  id: string;
  name: string;
  key_prefix: string;
  app_id: string;
  app_name: string;
  enrolled: number;
}

/** The account's active app keys, each with whether it has its keyslot. */
function keyProgress(db: D1Database, accountId: string): Promise<KeyProgressRow[]> {
  return db
    .prepare(
      `SELECT k.id, k.name, k.key_prefix, k.app_id, a.name AS app_name, s.id IS NOT NULL AS enrolled
       FROM app_key k JOIN app a ON a.id = k.app_id
       LEFT JOIN key_slot s ON s.credential_kind = 'api_key' AND s.credential_id = k.id
       WHERE a.account_id = ? AND k.status = 'active'
       ORDER BY a.name, a.id, k.created_at, k.id`,
    )
    .bind(accountId)
    .all<KeyProgressRow>()
    .then(({ results }) => results);
}

/** The move's progress, from what the gateway keeps anyway: app keys with their keyslots, and iOS shares. */
async function moveProgress(db: D1Database, accountId: string, stored: string | null): Promise<NonNullable<OperationResponse<"getSplitKeys">["migration"]>> {
  const [keys, { results: apps }] = await Promise.all([
    keyProgress(db, accountId),
    db
      .prepare(
        `SELECT a.id, a.name,
           (SELECT count(*) FROM app_key_share sh JOIN key_slot s ON s.credential_kind = 'ios_share' AND s.credential_id = sh.id
             WHERE sh.app_id = a.id AND sh.status = 'active') AS active_shares
         FROM app a
         WHERE a.account_id = ? AND json_extract(a.config_json, '$.authentication.type') = 'apple_app_attest'
         ORDER BY a.name, a.id`,
      )
      .bind(accountId)
      .all<{ id: string; name: string; active_shares: number }>(),
  ]);
  const move = (stored === null ? null : JSON.parse(stored)) as SplitKeyMove | null;
  return {
    started_at: iso(move?.started_at ?? 0),
    api_keys: { active: keys.length, enrolled: keys.filter((key) => key.enrolled === 1).length },
    unenrolled_api_keys: keys
      .filter((key) => key.enrolled !== 1)
      .map((key) => ({ id: key.id, name: key.name, key_prefix: key.key_prefix, app_id: key.app_id, app_name: key.app_name })),
    ios_apps: apps.map((row) => ({ app_id: row.id, name: row.name, active_shares: row.active_shares })),
  };
}

/** Holds while the account is still in the move made with this root. */
const MOVING = "EXISTS (SELECT 1 FROM account_key_root WHERE account_id = ? AND mode = 'migrating' AND public_key = ?)";
/** Holds once Finish has put this root on. */
const FINISHED = "EXISTS (SELECT 1 FROM account_key_root WHERE account_id = ? AND mode = 'on' AND public_key = ?)";

function changedMeanwhile(): GatewayError {
  return new GatewayError(409, "conflict", "The account's split keys changed meanwhile; read them again and retry");
}

export async function turnOnSplitKeys(c: AdminContext): Promise<Response> {
  const actor = personWhoManages(c);
  const accountId = actor.accountId;
  const body = await parseBody(c, SplitKeysTurnOnRequestSchema);
  const current = await readRoot(c.env.DB, accountId);
  if (current !== null && current.mode !== "off") {
    throw new GatewayError(409, "conflict", `Split keys are already ${current.mode === "on" ? "on" : "being turned on"} for this account`);
  }
  const passkeyId = newPasskeyId();
  const root = await vault(c.env)
    .newAccountRoot(accountId, passkeyId, body.passkey.public_key)
    .catch((error: unknown) => {
      // The vault's own refusal of the key, as it names it (`vault/src/move.js`); anything else is not the caller's.
      if (error instanceof Error && error.message.includes("not a usable public key")) {
        throw new GatewayError(400, "invalid_request", "passkey.public_key: not a usable X25519 public key");
      }
      throw error;
    });
  const now = Date.now();
  const move: SplitKeyMove = { started_at: now, root_copy: root.rootCopy };
  const db = c.env.DB;
  const moving = [accountId, root.rootPublicKey];
  const [written] = await db.batch([
    // Any row means split keys are on, or someone turned them on first.
    db
      .prepare(
        `INSERT INTO account_key_root (account_id, public_key, signing_public_key, mode, migration_json, created_at, updated_at)
         VALUES (?, ?, ?, 'migrating', ?, ?, ?) ON CONFLICT (account_id) DO NOTHING`,
      )
      .bind(accountId, root.rootPublicKey, root.signingPublicKey, JSON.stringify(move), now, now),
    db
      .prepare(`INSERT INTO account_passkey (id, account_id, credential_id, name, public_key, created_at) SELECT ?, ?, ?, ?, ?, ? WHERE ${MOVING}`)
      .bind(passkeyId, accountId, body.passkey.credential_id, body.passkey.name, body.passkey.public_key, now, ...moving),
    db
      .prepare(
        `INSERT INTO key_slot (id, account_id, credential_kind, credential_id, public_key, sealed_root, tag, created_at)
         SELECT ?, ?, 'passkey', ?, ?, ?, ?, ? WHERE ${MOVING}`,
      )
      .bind(`slot_${passkeyId}`, accountId, passkeyId, body.passkey.public_key, root.passkeySlot, root.passkeyTag, now, ...moving),
  ]);
  if (written?.meta.changes !== 1) throw new GatewayError(409, "conflict", "Split keys were turned on for this account meanwhile");
  forgetEnrollments();
  return c.json((await splitKeysView(c.env, accountId)) satisfies OperationResponse<"turnOnSplitKeys">);
}

export async function finishSplitKeys(c: AdminContext): Promise<Response> {
  const actor = personWhoManages(c);
  const accountId = actor.accountId;
  const body = await parseBody(c, SplitKeysFinishRequestSchema);
  const listed = new Set(body.unenrolled_api_keys);
  const db = c.env.DB;
  const root = await readRoot(db, accountId);
  if (root === null || root.mode === "off") throw splitKeysOff();
  if (root.mode === "on") throw new GatewayError(409, "conflict", "Split keys are already on for this account: Finish has run");
  // Only keys the warning showed are revoked: one it did not show refuses Finish.
  const unseen = (await keyProgress(db, accountId)).filter((key) => key.enrolled !== 1 && !listed.has(key.id));
  if (unseen.length > 0) {
    throw new GatewayError(
      409,
      "conflict",
      "Some app keys without a keyslot are not in unenrolled_api_keys; read the split-key state again and pass every key it lists",
      undefined,
      { data: { unlisted: unseen.length } },
    );
  }
  const rootPublicKey = root.public_key;
  // Every stored key and token, sealed to the root's public key in the vault. Sealing needs no root.
  const connections = await accountConnections(db, accountId);
  const updates: { id: string; revision: number; secretBlob: string | null; cloudflareJson: string | null }[] = [];
  for (const row of connections) {
    const { key, token } = storedSecrets(accountId, row);
    let cloudflareJson = row.cloudflare_gateway_json;
    if (token !== null) {
      const stored = JSON.parse(row.cloudflare_gateway_json!) as Record<string, unknown>;
      cloudflareJson = JSON.stringify({ ...stored, token_blob: await sealedToRoot(c.env, row.slug, token, rootPublicKey) });
    }
    updates.push({ id: row.id, revision: row.revision, secretBlob: key === null ? null : await sealedToRoot(c.env, row.slug, key, rootPublicKey), cloudflareJson });
  }
  const revisions = JSON.stringify(Object.fromEntries(connections.map((row) => [row.id, row.revision])));
  const revoke = JSON.stringify([...listed]);
  const finished = [accountId, rootPublicKey];
  const now = Date.now();
  const results = await db.batch([
    // On only if every connection is as read here and no key the warning did not show lacks a keyslot.
    // Each statement after it holds only once this one has put the root on.
    db
      .prepare(
        `UPDATE account_key_root SET mode = 'on', migration_json = NULL, updated_at = ?
         WHERE account_id = ? AND mode = 'migrating' AND public_key = ?
           AND NOT EXISTS (SELECT 1 FROM provider_connection p WHERE p.account_id = ?
             AND NOT EXISTS (SELECT 1 FROM json_each(?) j WHERE j.key = p.id AND j.value = p.revision))
           AND NOT EXISTS (SELECT 1 FROM app_key k JOIN app a ON a.id = k.app_id
             WHERE a.account_id = ? AND k.status = 'active'
               AND NOT EXISTS (SELECT 1 FROM key_slot s WHERE s.credential_kind = 'api_key' AND s.credential_id = k.id)
               AND k.id NOT IN (SELECT value FROM json_each(?)))`,
      )
      .bind(now, accountId, rootPublicKey, accountId, revisions, accountId, revoke),
    // The keys the KEK alone opened are replaced; the revision moves on, so a save that read one before is refused.
    ...updates.map((update) =>
      db
        .prepare(
          `UPDATE provider_connection SET secret_blob = ?, cloudflare_gateway_json = ?, revision = revision + 1, updated_at = ?
           WHERE id = ? AND account_id = ? AND revision = ? AND ${FINISHED}`,
        )
        .bind(update.secretBlob, update.cloudflareJson, now, update.id, accountId, update.revision, ...finished),
    ),
    db
      .prepare(
        `UPDATE app_key SET status = 'revoked'
         WHERE status = 'active' AND id IN (SELECT value FROM json_each(?)) AND app_id IN (SELECT id FROM app WHERE account_id = ?)
           AND NOT EXISTS (SELECT 1 FROM key_slot s WHERE s.credential_kind = 'api_key' AND s.credential_id = app_key.id)
           AND ${FINISHED}
         RETURNING id`,
      )
      .bind(revoke, accountId, ...finished),
  ]);
  if (results[0]?.meta.changes !== 1) {
    throw new GatewayError(409, "conflict", "A provider connection or app key changed while Finish ran; read the split-key state again and try again");
  }
  for (const row of connections) invalidateConnection(accountId, row.slug);
  const revoked = ((results[updates.length + 1]?.results ?? []) as { id: string }[]).map((row) => row.id);
  return c.json({ mode: "on", revoked_api_keys: revoked } satisfies OperationResponse<"finishSplitKeys">);
}

/**
 * Removes every stored provider key and Cloudflare token of the account,
 * under `condition`: turning off after Finish, and rotating the root. The
 * key goes, and a Cloudflare token keeps its gateway with an empty blob, so
 * the route stays Cloudflare's until the token is entered again. The
 * revision moves on, so an edit read before is refused.
 */
function removeStoredKeys(db: D1Database, accountId: string, now: number, condition: string, binds: readonly string[]) {
  return db
    .prepare(
      `UPDATE provider_connection SET secret_blob = NULL, secret_hint = NULL,
         cloudflare_gateway_json = CASE WHEN cloudflare_gateway_json IS NULL THEN NULL
           ELSE json_set(cloudflare_gateway_json, '$.token_blob', '', '$.token_hint', NULL) END,
         revision = revision + 1, updated_at = ?
       WHERE account_id = ? AND ${condition}`,
    )
    .bind(now, accountId, ...binds);
}

export async function turnOffSplitKeys(c: AdminContext): Promise<Response> {
  const actor = personWhoManages(c);
  const accountId = actor.accountId;
  const body = await parseBody(c, SplitKeysTurnOffRequestSchema);
  const db = c.env.DB;
  const root = await readRoot(db, accountId);
  if (root === null || root.mode === "off") throw splitKeysOff();
  const finished = root.mode === "on";
  // After Finish the stored keys open only with the root, which no Worker holds: they are removed, and
  // the customer enters them again (the plan's "every passkey lost" path). Only when asked in so many words.
  if (finished && body.remove_provider_keys !== true) {
    throw new GatewayError(
      400,
      "invalid_request",
      "remove_provider_keys: after Finish, turning split keys off removes every stored provider key and Cloudflare token, and requests through those connections fail until each is entered again. Pass true to go on.",
    );
  }
  // Only the root read here: a move or Finish that lands meanwhile makes every statement a no-op.
  const same = `EXISTS (SELECT 1 FROM account_key_root WHERE account_id = ? AND mode = ? AND public_key = ?)`;
  const binds = [accountId, root.mode, root.public_key];
  const connections = finished ? await accountConnections(db, accountId) : [];
  const results = await db.batch([
    ...(finished ? [removeStoredKeys(db, accountId, Date.now(), same, binds)] : []),
    db.prepare(`DELETE FROM key_slot WHERE account_id = ? AND ${same}`).bind(accountId, ...binds),
    // A share opens nothing without the root. Tokens that carry one go on without it (`../client-auth/client-auth.ts`).
    db.prepare(`DELETE FROM app_key_share WHERE app_id IN (SELECT id FROM app WHERE account_id = ?) AND ${same}`).bind(accountId, ...binds),
    db.prepare(`DELETE FROM account_passkey WHERE account_id = ? AND ${same}`).bind(accountId, ...binds),
    // Last, with the temporary root copy in it while moving.
    db.prepare("DELETE FROM account_key_root WHERE account_id = ? AND mode = ? AND public_key = ?").bind(...binds),
  ]);
  if (results.at(-1)?.meta.changes !== 1) throw changedMeanwhile();
  for (const row of connections) invalidateConnection(accountId, row.slug);
  forgetEnrollments();
  return c.json((await splitKeysView(c.env, accountId)) satisfies OperationResponse<"turnOffSplitKeys">);
}
