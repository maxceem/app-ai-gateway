/**
 * Split keys in the management API (plan step 8j): the passkeys that unlock
 * an account's root in the console, and the app keys and iOS shares the
 * browser makes with it (phase 2); and moving between modes (phase 4), which
 * adds the first passkey. More passkeys come later (phase 5).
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
  SealedAppKeyCreateRequestSchema,
  SplitKeysFinishRequestSchema,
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

/**
 * Holds while the account's root is still the one the browser sealed into a
 * new keyslot: a keyslot is never stored once the move was turned off, or
 * the account has another root.
 */
const SAME_ROOT = "EXISTS (SELECT 1 FROM account_key_root WHERE account_id = ? AND public_key = ? AND mode IN ('migrating', 'on'))";

/** Explains a refused write when the account's root is no longer the one the browser used. */
async function assertSameRoot(db: D1Database, accountId: string, rootPublicKey: string): Promise<void> {
  const root = await readRoot(db, accountId);
  if (root === null || root.mode === "off") throw splitKeysOff();
  if (root.public_key !== rootPublicKey) {
    throw new GatewayError(409, "conflict", "The account's root is not the one this keyslot was sealed to; unlock again and make the credential again");
  }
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
  created_at: number;
}

const passkeyView = (row: PasskeyRow) => ({
  id: row.id,
  name: row.name,
  credential_id: row.credential_id,
  created_at: iso(row.created_at),
});

interface RootRow {
  public_key: string;
  mode: SplitKeyMode;
  migration_json: string | null;
}

function readRoot(db: D1Database, accountId: string): Promise<RootRow | null> {
  return db.prepare("SELECT public_key, mode, migration_json FROM account_key_root WHERE account_id = ?").bind(accountId).first<RootRow>();
}

/** The account's split-key state, with the move's progress while it moves to split keys. */
async function splitKeysView(env: Env, accountId: string): Promise<OperationResponse<"getSplitKeys">> {
  const [root, { results }] = await Promise.all([
    readRoot(env.DB, accountId),
    env.DB.prepare("SELECT id, name, credential_id, created_at FROM account_passkey WHERE account_id = ? ORDER BY created_at, id")
      .bind(accountId)
      .all<PasskeyRow>(),
  ]);
  const mode = root?.mode ?? "off";
  return {
    account_id: accountId,
    mode,
    root_public_key: root !== null && mode !== "off" ? root.public_key : null,
    prf_salt: await prfSalt(accountId),
    passkeys: results.map(passkeyView),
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
         SELECT ?, ?, ?, ?, ?, 'active', ? WHERE ${cap.condition} AND EXISTS (SELECT 1 FROM app WHERE id = ? AND account_id = ?) AND ${SAME_ROOT}`,
      ).bind(body.id, appId, body.name, body.key_hash, body.key_prefix, now, ...cap.binds, appId, actor.accountId, actor.accountId, body.root_public_key),
      insertKeySlot(c.env.DB, actor.accountId, body.id, "api_key", body.public_key, blob, now),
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
  await requireSplitKeys(c.env, actor.accountId);
  // Shares count toward the app's ceiling on active keys (plan step 8j, "v2 decisions").
  const cap = await planCap(c.env, c.env.DB, actor.accountId, "appKey", appId);
  const blob = await sealKeySlot(c.env, actor.accountId, body.id, "ios_share", body.sealed_root);
  const now = Date.now();
  const [written] = await uniquely(() =>
    c.env.DB.batch([
      c.env.DB.prepare(
        `INSERT INTO app_key_share (id, app_id, name, status, created_at)
         SELECT ?, ?, ?, 'active', ? WHERE ${cap.condition} AND EXISTS (SELECT 1 FROM app WHERE id = ? AND account_id = ?) AND ${SAME_ROOT}`,
      ).bind(body.id, appId, body.name, now, ...cap.binds, appId, actor.accountId, actor.accountId, body.root_public_key),
      insertKeySlot(c.env.DB, actor.accountId, body.id, "ios_share", body.public_key, blob, now),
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
// keyslot and a temporary copy sealed with the KEK alone, and seals every
// provider key and Cloudflare token to the root, kept aside until Finish.
// While the account moves (`migrating`), requests are served exactly as with
// split keys off, from the keys the KEK alone opens, and an app key gets its
// keyslot the first time a request brings it (`../client-auth/key-enroll.ts`).
// Finish puts the keys sealed to the root in place, deletes the temporary
// copy, and revokes the app keys that never got a keyslot, after a warning
// that lists them. Turning off while moving deletes the root and everything
// made for it; the keys the KEK alone opens were never replaced. Turning off
// after Finish also removes the stored keys, which only the root opens, and
// the customer enters them again (the plan's "every passkey lost" path).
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
    // An empty key was removed by a turn-off after Finish, and not entered again: there is nothing to seal.
    key:
      row.secret_blob === null || row.secret_blob === ""
        ? null
        : { kind: "providerKey", identity: keyIdentity(accountId, row.id, row.type, origin, readCustomAuth(row.passthrough_json)), blob: row.secret_blob },
    // An empty token was removed by a turn-off after Finish, and not entered again: there is nothing to seal.
    token:
      gateway === null || gateway.tokenBlob === ""
        ? null
        : { kind: "cloudflareGatewayToken", identity: cloudflareTokenIdentity(accountId, row.id, gateway), blob: gateway.tokenBlob },
  };
}

async function digest(text: string): Promise<string> {
  const bytes = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(text)));
  return Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
}

/** A stored key sealed to the root's public key, in the vault. A key that does not open stops the move. */
async function sealedToRoot(env: Env, slug: string, secret: StoredSecret, rootPublicKey: string): Promise<string> {
  try {
    return await vault(env).sealToRoot(secret.kind, secret.identity, secret.blob, rootPublicKey);
  } catch {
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

interface AppProgressRow {
  id: string;
  name: string;
  active_shares: number;
  with_share: number;
  without_share: number;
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

/** The move's progress: counts the gateway keeps anyway, and the exchanges counted while it moves. */
async function moveProgress(db: D1Database, accountId: string, stored: string | null): Promise<NonNullable<OperationResponse<"getSplitKeys">["migration"]>> {
  const [keys, { results: apps }] = await Promise.all([
    keyProgress(db, accountId),
    db
      .prepare(
        `SELECT a.id, a.name,
           (SELECT count(*) FROM app_key_share sh JOIN key_slot s ON s.credential_kind = 'ios_share' AND s.credential_id = sh.id
             WHERE sh.app_id = a.id AND sh.status = 'active') AS active_shares,
           coalesce(p.with_share, 0) AS with_share, coalesce(p.without_share, 0) AS without_share
         FROM app a LEFT JOIN split_key_move_app p ON p.account_id = a.account_id AND p.app_id = a.id
         WHERE a.account_id = ? AND json_extract(a.config_json, '$.authentication.type') = 'apple_app_attest'
         ORDER BY a.name, a.id`,
      )
      .bind(accountId)
      .all<AppProgressRow>(),
  ]);
  let startedAt = 0;
  try {
    const move = (stored === null ? null : JSON.parse(stored)) as Partial<SplitKeyMove> | null;
    if (typeof move?.started_at === "number") startedAt = move.started_at;
  } catch {
    // Shown as the epoch: the move itself still works.
  }
  return {
    started_at: iso(startedAt),
    api_keys: { active: keys.length, enrolled: keys.filter((key) => key.enrolled === 1).length },
    unenrolled_api_keys: keys
      .filter((key) => key.enrolled !== 1)
      .map((key) => ({ id: key.id, name: key.name, key_prefix: key.key_prefix, app_id: key.app_id, app_name: key.app_name })),
    ios_apps: apps.map((row) => ({
      app_id: row.id,
      name: row.name,
      active_shares: row.active_shares,
      exchanges_with_share: row.with_share,
      exchanges_without_share: row.without_share,
    })),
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
  // Every stored key, sealed to the root now and kept aside: Finish puts them in place.
  const aside: { connectionId: string; kind: SealableKind; sourceDigest: string; blob: string }[] = [];
  for (const row of await accountConnections(c.env.DB, accountId)) {
    const { key, token } = storedSecrets(accountId, row);
    for (const secret of [key, token]) {
      if (secret === null) continue;
      aside.push({ connectionId: row.id, kind: secret.kind, sourceDigest: await digest(secret.blob), blob: await sealedToRoot(c.env, row.slug, secret, root.rootPublicKey) });
    }
  }
  const now = Date.now();
  const move: SplitKeyMove = { started_at: now, root_copy: root.rootCopy };
  const db = c.env.DB;
  const moving = [accountId, root.rootPublicKey];
  const [written] = await uniquely(() =>
    db.batch([
      // A row left with split keys off is taken over; any other means someone else turned them on first.
      db
        .prepare(
          `INSERT INTO account_key_root (account_id, public_key, mode, migration_json, created_at, updated_at)
           VALUES (?, ?, 'migrating', ?, ?, ?)
           ON CONFLICT (account_id) DO UPDATE SET public_key = excluded.public_key, mode = 'migrating', migration_json = excluded.migration_json,
             created_at = excluded.created_at, updated_at = excluded.updated_at
           WHERE account_key_root.mode = 'off'`,
        )
        .bind(accountId, root.rootPublicKey, JSON.stringify(move), now, now),
      db.prepare(`DELETE FROM split_key_move_app WHERE account_id = ? AND ${MOVING}`).bind(accountId, ...moving),
      db.prepare(`DELETE FROM split_key_move_secret WHERE account_id = ? AND ${MOVING}`).bind(accountId, ...moving),
      db
        .prepare(`INSERT INTO account_passkey (id, account_id, credential_id, name, created_at) SELECT ?, ?, ?, ?, ? WHERE ${MOVING}`)
        .bind(passkeyId, accountId, body.passkey.credential_id, body.passkey.name, now, ...moving),
      db
        .prepare(
          `INSERT INTO key_slot (id, account_id, credential_kind, credential_id, public_key, sealed_root, created_at)
           SELECT ?, ?, 'passkey', ?, ?, ?, ? WHERE ${MOVING}`,
        )
        .bind(`slot_${passkeyId}`, accountId, passkeyId, body.passkey.public_key, root.passkeySlot, now, ...moving),
      ...aside.map((item) =>
        db
          .prepare(
            `INSERT INTO split_key_move_secret (account_id, connection_id, kind, source_digest, blob, created_at)
             SELECT ?, ?, ?, ?, ?, ? WHERE ${MOVING}
             ON CONFLICT (connection_id, kind) DO UPDATE SET account_id = excluded.account_id, source_digest = excluded.source_digest,
               blob = excluded.blob, created_at = excluded.created_at`,
          )
          .bind(accountId, item.connectionId, item.kind, item.sourceDigest, item.blob, now, ...moving),
      ),
    ]),
  );
  if (written?.meta.changes !== 1) throw new GatewayError(409, "conflict", "Split keys were turned on for this account meanwhile");
  forgetEnrollments();
  return c.json((await splitKeysView(c.env, accountId)) satisfies OperationResponse<"turnOnSplitKeys">);
}

/** How many times Finish reads the account again when a connection changed while it ran. */
const FINISH_ATTEMPTS = 3;

export async function finishSplitKeys(c: AdminContext): Promise<Response> {
  const actor = personWhoManages(c);
  const accountId = actor.accountId;
  const body = await parseBody(c, SplitKeysFinishRequestSchema);
  const listed = new Set(body.unenrolled_api_keys);
  const db = c.env.DB;
  /** The move this Finish was asked for: a retry never finishes another one. */
  let pinned: string | undefined;
  for (let attempt = 0; attempt < FINISH_ATTEMPTS; attempt += 1) {
    const root = await readRoot(db, accountId);
    if (root === null || root.mode === "off") throw splitKeysOff();
    if (root.mode === "on") throw new GatewayError(409, "conflict", "Split keys are already on for this account: Finish has run");
    pinned ??= root.public_key;
    if (root.public_key !== pinned) throw changedMeanwhile();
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
    const { results: kept } = await db
      .prepare("SELECT connection_id, kind, source_digest, blob FROM split_key_move_secret WHERE account_id = ?")
      .bind(accountId)
      .all<{ connection_id: string; kind: SealableKind; source_digest: string; blob: string }>();
    const aside = new Map(kept.map((row) => [`${row.connection_id}\u0000${row.kind}`, row]));
    /** The value sealed at turn-on, unless the key was saved again since: then sealed now. */
    const toRoot = async (row: ConnectionSecrets, secret: StoredSecret) => {
      const made = aside.get(`${row.id}\u0000${secret.kind}`);
      if (made !== undefined && made.source_digest === (await digest(secret.blob))) return made.blob;
      return sealedToRoot(c.env, row.slug, secret, rootPublicKey);
    };
    const connections = await accountConnections(db, accountId);
    const updates: { id: string; revision: number; secretBlob: string | null; cloudflareJson: string | null }[] = [];
    for (const row of connections) {
      const { key, token } = storedSecrets(accountId, row);
      let cloudflareJson = row.cloudflare_gateway_json;
      if (token !== null) {
        const stored = JSON.parse(row.cloudflare_gateway_json!) as Record<string, unknown>;
        cloudflareJson = JSON.stringify({ ...stored, token_blob: await toRoot(row, token) });
      }
      // A key still waiting to be entered again (`""`, from a turn-off after an earlier Finish) stays as it is.
      updates.push({ id: row.id, revision: row.revision, secretBlob: key === null ? row.secret_blob : await toRoot(row, key), cloudflareJson });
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
      db.prepare(`DELETE FROM split_key_move_secret WHERE account_id = ? AND ${FINISHED}`).bind(accountId, ...finished),
      db.prepare(`DELETE FROM split_key_move_app WHERE account_id = ? AND ${FINISHED}`).bind(accountId, ...finished),
    ]);
    if (results[0]?.meta.changes !== 1) continue;
    for (const row of connections) invalidateConnection(accountId, row.slug);
    const revoked = ((results[updates.length + 1]?.results ?? []) as { id: string }[]).map((row) => row.id);
    return c.json({ mode: "on", revoked_api_keys: revoked } satisfies OperationResponse<"finishSplitKeys">);
  }
  throw new GatewayError(409, "conflict", "A provider connection or app key changed while Finish ran; try again");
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
    ...(finished
      ? [
          // Each goes, leaving an empty blob that says it is to be entered again: a connection with a key
          // stays unavailable until its key is entered again or the customer saves `secret: null`, and a
          // Cloudflare token keeps its gateway, so the route stays Cloudflare's. A connection that kept its
          // keys in Cloudflare keeps no key. The revision moves on, so an edit read before is refused.
          db
            .prepare(
              `UPDATE provider_connection SET secret_blob = CASE WHEN secret_blob IS NULL THEN NULL ELSE '' END, secret_hint = NULL,
                 cloudflare_gateway_json = CASE WHEN cloudflare_gateway_json IS NULL THEN NULL
                   ELSE json_set(cloudflare_gateway_json, '$.token_blob', '', '$.token_hint', NULL) END,
                 revision = revision + 1, updated_at = ?
               WHERE account_id = ? AND ${same}`,
            )
            .bind(Date.now(), accountId, ...binds),
        ]
      : []),
    db.prepare(`DELETE FROM key_slot WHERE account_id = ? AND ${same}`).bind(accountId, ...binds),
    // A share opens nothing without the root: revoked before Finish, deleted after it, with the root that
    // made it. Tokens that carry one go on without it (`../client-auth/client-auth.ts`).
    db
      .prepare(
        finished
          ? `DELETE FROM app_key_share WHERE app_id IN (SELECT id FROM app WHERE account_id = ?) AND ${same}`
          : `UPDATE app_key_share SET status = 'revoked' WHERE status = 'active' AND app_id IN (SELECT id FROM app WHERE account_id = ?) AND ${same}`,
      )
      .bind(accountId, ...binds),
    db.prepare(`DELETE FROM account_passkey WHERE account_id = ? AND ${same}`).bind(accountId, ...binds),
    db.prepare(`DELETE FROM split_key_move_secret WHERE account_id = ? AND ${same}`).bind(accountId, ...binds),
    db.prepare(`DELETE FROM split_key_move_app WHERE account_id = ? AND ${same}`).bind(accountId, ...binds),
    // Last, with the temporary root copy in it while moving.
    db.prepare("DELETE FROM account_key_root WHERE account_id = ? AND mode = ? AND public_key = ?").bind(...binds),
  ]);
  if (results.at(-1)?.meta.changes !== 1) throw changedMeanwhile();
  for (const row of connections) invalidateConnection(accountId, row.slug);
  forgetEnrollments();
  return c.json((await splitKeysView(c.env, accountId)) satisfies OperationResponse<"turnOffSplitKeys">);
}
