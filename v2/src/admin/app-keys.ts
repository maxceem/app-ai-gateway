/**
 * App keys in the management API, for both kinds of app.
 *
 * - A server app (`api_key`) calls the gateway with its secret key. The key
 *   lives in `app_key`, and its keyslot, if any, has the credential kind
 *   `api_key`.
 * - An iOS app (`apple_app_attest`) has publishable keys only with split keys:
 *   it ships one and sends it at `/auth/token`, and App Attest still checks
 *   each install. The vault calls this key an iOS share: it lives in `app_key_share`, and
 *   its keyslot has the credential kind `ios_share`. Those internal names stay,
 *   because the vault signs the kind into each tag.
 *
 * The server makes a server app's key only while split keys are not on. The
 * browser makes every other key with the account's root, and sends only what
 * a request is checked against (`addSealedAppKey`).
 */
import type { Context } from "hono";
import { AppKeyCreateRequestSchema } from "../contracts/admin.ts";
import type { OperationResponse } from "../contracts/catalog.ts";
import { SealedAppKeyCreateRequestSchema } from "../contracts/split-keys.ts";
import { GatewayError } from "../core/errors.ts";
import { appKeyMode, serverKeyRefused, serverKeyWrite } from "../vault/split-keys.ts";
import { requireManage, type AdminVariables } from "./actor.ts";
import { appRow, createKey, keysPage, parseBody, type AppRow } from "./apps.ts";
import { planCap } from "./plan-caps.ts";
import { assertSameRoot, insertKeySlot, personWhoManages, rootTheBrowserUsed, SAME_ROOT, sealKeySlot, uniquely } from "./split-keys.ts";

type AdminContext = Context<{ Bindings: Env; Variables: AdminVariables }>;

const iso = (ms: number) => new Date(ms).toISOString();

export type AppKind = "server" | "ios";

/** The app's kind, from its authentication. Other kinds have no app keys. */
export function appKind(row: AppRow): AppKind {
  const config = JSON.parse(row.config_json) as { authentication?: { type?: unknown } };
  if (config.authentication?.type === "api_key") return "server";
  if (config.authentication?.type === "apple_app_attest") return "ios";
  throw new GatewayError(400, "invalid_request", "App keys can only be managed for api_key and apple_app_attest apps");
}

/** The refusal for an iOS app's keys while split keys are off for its account. */
function iosKeysOff(): GatewayError {
  return new GatewayError(
    409,
    "split_keys_off",
    "This iOS app has publishable keys only with split keys, and they are off for your account. App Attest checks each install on its own. Turn split keys on in the console to give the app publishable keys.",
  );
}

/** An iOS app's keys exist only while split keys are not off for the account. */
export async function requireIosKeys(env: Env, accountId: string): Promise<void> {
  if ((await appKeyMode(env, accountId)) === "off") throw iosKeysOff();
}

interface KeyRow {
  id: string;
  name: string;
  key_prefix: string;
  status: "active" | "revoked";
  created_at: number;
  last_used_at: number | null;
}

const keyView = (row: KeyRow) => ({
  id: row.id,
  name: row.name,
  key_prefix: row.key_prefix,
  status: row.status,
  created_at: iso(row.created_at),
  last_used_at: row.last_used_at === null ? null : iso(row.last_used_at),
});

/** An iOS app's key starts with its id, so its first 12 characters are those of the id. */
const KEY_COLUMNS = {
  server: "SELECT id, name, key_prefix, status, created_at, last_used_at FROM app_key",
  ios: "SELECT id, name, substr(id, 1, 12) AS key_prefix, status, created_at, last_used_at FROM app_key_share",
} as const;

export async function listAppKeys(c: AdminContext): Promise<Response> {
  const accountId = c.get("actor").accountId;
  const appId = c.req.param("app")!;
  const kind = appKind(await appRow(c.env.DB, accountId, appId));
  if (kind === "ios") await requireIosKeys(c.env, accountId);
  const { results } = await c.env.DB.prepare(`${KEY_COLUMNS[kind]} WHERE app_id = ? ORDER BY created_at, id`).bind(appId).all<KeyRow>();
  return c.json({ app_id: appId, keys: results.map(keyView) } satisfies OperationResponse<"listAppKeys">);
}

/**
 * Refuses a key the server would make for an iOS app: `split_keys_off` while
 * split keys are off, and otherwise `split_keys_unsupported` with the app's
 * Keys page, as for a server app once split keys are on. Used by
 * `createAppKey` and by an agent's reserved key (`./handoffs.ts`).
 */
export async function refuseServerMadeIosKey(env: Env, accountId: string, appId: string, row: AppRow): Promise<void> {
  if (appKind(row) !== "ios") return;
  await requireIosKeys(env, accountId);
  const page = keysPage(env, accountId, appId);
  throw new GatewayError(
    409,
    "split_keys_unsupported",
    `An iOS app's publishable key is made in the console with your passkey.${page === null ? "" : ` Make it on the app's Keys page: ${page}`}`,
    undefined,
    { data: { reason: "app_key", ...(page === null ? {} : { make_key_at: page }) } },
  );
}

export async function createAppKey(c: AdminContext): Promise<Response> {
  const actor = c.get("actor");
  requireManage(actor);
  const appId = c.req.param("app")!;
  const body = await parseBody(c, AppKeyCreateRequestSchema);
  await refuseServerMadeIosKey(c.env, actor.accountId, appId, await appRow(c.env.DB, actor.accountId, appId));
  if ((await appKeyMode(c.env, actor.accountId)) === "on") throw serverKeyRefused("app_key", keysPage(c.env, actor.accountId, appId));
  const cap = await planCap(c.env, c.env.DB, actor.accountId, "appKey", appId);
  // Written only while split keys are not on, so Finish can't land between the check and the write.
  const serverKey = serverKeyWrite(actor.accountId);
  const key = await createKey(c.env.DB, appId, body.name, Date.now(), true, {
    condition: `${cap.condition} AND ${serverKey.condition}`,
    binds: [...cap.binds, ...serverKey.binds],
  });
  const result = await key.statement.run();
  if (result.meta.changes !== 1) {
    if ((await appKeyMode(c.env, actor.accountId)) === "on") throw serverKeyRefused("app_key", keysPage(c.env, actor.accountId, appId));
    await cap.assertNotReached();
    throw new GatewayError(404, "app_not_found", "App is not registered");
  }
  return c.json(key.created satisfies OperationResponse<"createAppKey">, 201);
}

export async function addSealedAppKey(c: AdminContext): Promise<Response> {
  const actor = personWhoManages(c);
  const appId = c.req.param("app")!;
  const body = await parseBody(c, SealedAppKeyCreateRequestSchema);
  const kind = appKind(await appRow(c.env.DB, actor.accountId, appId));
  if (kind === "ios") {
    await requireIosKeys(c.env, actor.accountId);
    if (!body.id.startsWith("pub_")) throw new GatewayError(400, "invalid_request", "id: an iOS app's publishable key id starts with pub_");
    if (body.key_hash !== undefined || body.key_prefix !== undefined) {
      throw new GatewayError(400, "invalid_request", "key_hash and key_prefix are for a server app's secret key only");
    }
  } else {
    if (!body.id.startsWith("key_")) throw new GatewayError(400, "invalid_request", "id: a server app's secret key id starts with key_");
    if (body.key_hash === undefined || body.key_prefix === undefined) {
      throw new GatewayError(400, "invalid_request", "key_hash and key_prefix are required for a server app's secret key");
    }
  }
  const root = await rootTheBrowserUsed(c.env.DB, actor.accountId, body.root_public_key);
  // An iOS app's keys count toward the app's ceiling on active keys, as a server app's.
  const cap = await planCap(c.env, c.env.DB, actor.accountId, kind === "ios" ? "appKey" : "sealedAppKey", appId);
  const total = kind === "ios" ? null : await planCap(c.env, c.env.DB, actor.accountId, "appKeyWithReplacements", appId);
  const credentialKind = kind === "ios" ? "ios_share" : "api_key";
  const blob = await sealKeySlot(c.env, actor.accountId, body.id, credentialKind, body.sealed_root, {
    publicKey: body.public_key,
    tag: body.tag,
    signingPublicKey: root.signing_public_key,
    appId,
  });
  const now = Date.now();
  const guard = `${cap.condition}${total === null ? "" : ` AND ${total.condition}`} AND EXISTS (SELECT 1 FROM app WHERE id = ? AND account_id = ?) AND ${SAME_ROOT}`;
  const guardBinds = [...cap.binds, ...(total?.binds ?? []), appId, actor.accountId, actor.accountId, body.root_public_key];
  const insert =
    kind === "ios"
      ? c.env.DB.prepare(`INSERT INTO app_key_share (id, app_id, name, status, created_at) SELECT ?, ?, ?, 'active', ? WHERE ${guard}`).bind(
          body.id,
          appId,
          body.name,
          now,
          ...guardBinds,
        )
      : c.env.DB.prepare(
          `INSERT INTO app_key (id, app_id, name, key_hash, key_prefix, status, created_at) SELECT ?, ?, ?, ?, ?, 'active', ? WHERE ${guard}`,
        ).bind(body.id, appId, body.name, body.key_hash, body.key_prefix, now, ...guardBinds);
  const [written] = await uniquely(() =>
    c.env.DB.batch([insert, insertKeySlot(c.env.DB, actor.accountId, body.id, credentialKind, body.public_key, blob, body.tag, now)]),
  );
  if (written?.meta.changes !== 1) {
    await assertSameRoot(c.env.DB, actor.accountId, body.root_public_key);
    await cap.assertNotReached();
    await total?.assertNotReached();
    throw new GatewayError(404, "app_not_found", "App is not registered");
  }
  return c.json(
    keyView({
      id: body.id,
      name: body.name,
      key_prefix: body.key_prefix ?? body.id.slice(0, 12),
      status: "active",
      created_at: now,
      last_used_at: null,
    }) satisfies OperationResponse<"addSealedAppKey">,
    201,
  );
}

export async function revokeAppKey(c: AdminContext): Promise<Response> {
  const actor = c.get("actor");
  requireManage(actor);
  const appId = c.req.param("app")!;
  const keyId = c.req.param("key")!;
  const kind = appKind(await appRow(c.env.DB, actor.accountId, appId));
  if (kind === "ios") await requireIosKeys(c.env, actor.accountId);
  const table = kind === "ios" ? "app_key_share" : "app_key";
  const credentialKind = kind === "ios" ? "ios_share" : "api_key";
  await c.env.DB.batch([
    c.env.DB.prepare(`UPDATE ${table} SET status = 'revoked' WHERE id = ? AND app_id = ?`).bind(keyId, appId),
    // Split keys (plan step 8j): a revoked key's keyslot goes with it.
    c.env.DB.prepare(
      `DELETE FROM key_slot WHERE credential_kind = '${credentialKind}' AND credential_id = ? AND account_id = ? AND EXISTS (SELECT 1 FROM ${table} WHERE id = ? AND app_id = ?)`,
    ).bind(keyId, actor.accountId, keyId, appId),
  ]);
  const row = await c.env.DB.prepare(`${KEY_COLUMNS[kind]} WHERE id = ? AND app_id = ?`).bind(keyId, appId).first<KeyRow>();
  if (row === null) throw new GatewayError(404, "key_not_found", "App key not found");
  return c.json({ app_id: appId, key: keyView(row) } satisfies OperationResponse<"revokeAppKey">);
}
