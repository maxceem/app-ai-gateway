/**
 * Split keys on the gateway's side (plan step 8j): which root a new key of an
 * account is sealed to. The crypto is the vault's (`v2/vault/src/split.js`);
 * this Worker only reads the account's public key and passes it on.
 */
import { eq, sql, type SQL } from "drizzle-orm";
import { GatewayError } from "../core/errors.ts";
import { database } from "../db/index.ts";
import { accountKeyRoot, type SplitKeyMode } from "../db/schema.ts";

/** The account's split-key root and mode, or null for an account that never had one (split keys off). */
export async function splitKeyState(env: Env, accountId: string): Promise<{ readonly mode: SplitKeyMode; readonly publicKey: string } | null> {
  const row = await database(env.DB).query.accountKeyRoot.findFirst({
    columns: { publicKey: true, mode: true },
    where: eq(accountKeyRoot.accountId, accountId),
  });
  return row ?? null;
}

/** The account's split-key mode: `off` when it never had a root. Read only when saving, never on a request. */
export async function splitKeyMode(env: Env, accountId: string): Promise<SplitKeyMode> {
  return (await splitKeyState(env, accountId))?.mode ?? "off";
}

/**
 * The server-made app key refused, for an account with split keys on: its
 * keys are made in the browser, so the server never sees one (plan step 8j,
 * "v2 decisions"). An older `agw` shows this message as it is. For a key of
 * an app, `makeKeyAt` is the app's Keys page in the console: the message
 * names it, and the body carries it as `data.make_key_at`.
 */
export function serverKeyRefused(makeKeyAt: string | null = null): GatewayError {
  const refusal = "This account has split keys on, so its app keys are made in the console, where a passkey unlocks them.";
  // `reason` tells this refusal apart from the other `split_keys_unsupported` ones (an ElevenLabs agent check):
  // `first_key` for a new app's first key, which `without_first_key` avoids, `app_key` for another key.
  if (makeKeyAt === null) {
    return new GatewayError(409, "split_keys_unsupported", `${refusal} Create the key in the console.`, undefined, { data: { reason: "first_key" } });
  }
  return new GatewayError(409, "split_keys_unsupported", `${refusal} Make the key on the app's Keys page: ${makeKeyAt}`, undefined, {
    data: { reason: "app_key", make_key_at: makeKeyAt },
  });
}

const PRF_SALT_LABEL = "agw passkey prf v1\u0000";

/**
 * The salt every passkey of the account evaluates its PRF with: fixed for
 * the account, so each passkey gives the same secret every time. Public; the
 * PRF output it leads to never leaves the browser.
 */
export async function prfSalt(accountId: string): Promise<string> {
  const digest = new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(`${PRF_SALT_LABEL}${accountId}`)));
  let binary = "";
  for (const byte of digest) binary += String.fromCharCode(byte);
  return btoa(binary).replaceAll("+", "-").replaceAll("/", "_").replace(/=+$/u, "");
}

/**
 * The root public key new provider keys of the account are sealed to, or
 * undefined unless split keys are on. Read from D1 each time: only saving a
 * key asks, never a request. While the account moves to split keys
 * (`migrating`), new keys are sealed with the KEK alone, as before, so every
 * request keeps working; Finish seals them to the root (phase 4).
 */
export async function sealingRoot(env: Env, accountId: string): Promise<string | undefined> {
  const row = await splitKeyState(env, accountId);
  return row?.mode === "on" ? row.publicKey : undefined;
}

/**
 * Moving a stored key to another address needs the key again when split
 * keys are on: the key is sealed to its address inside the root's seal too,
 * and this Worker and the vault cannot open the root without the customer
 * (a passkey, once the console has them).
 */
export function keyNeededToMove(): GatewayError {
  return new GatewayError(
    400,
    "invalid_request",
    "secret: with split keys on, moving a stored key to another address needs the key in the same request",
  );
}

const KEK_ONLY = "NOT EXISTS (SELECT 1 FROM account_key_root WHERE account_id = ? AND mode = 'on')";
const TO_ROOT = "EXISTS (SELECT 1 FROM account_key_root WHERE account_id = ? AND mode = 'on' AND public_key = ?)";

/**
 * The condition a new connection's keys are written under (phase 4): sealed
 * with the KEK alone (`root` undefined), never once split keys are on; sealed
 * to a root, only while that root is the account's and on. So a create that
 * read the account just before Finish can't land a key the KEK alone opens
 * after it. A change to an existing connection needs nothing more: Finish
 * moves every connection's revision on, so a save that read one before it is
 * refused as changed.
 */
export function sealedForWrite(accountId: string, root: string | undefined): { readonly condition: string; readonly binds: readonly string[] } {
  return root === undefined ? { condition: KEK_ONLY, binds: [accountId] } : { condition: TO_ROOT, binds: [accountId, root] };
}

/** {@link sealedForWrite}, as a Drizzle condition. */
export function sealedForWriteSql(accountId: string, root: string | undefined): SQL {
  return root === undefined
    ? sql`NOT EXISTS (SELECT 1 FROM account_key_root WHERE account_id = ${accountId} AND mode = 'on')`
    : sql`EXISTS (SELECT 1 FROM account_key_root WHERE account_id = ${accountId} AND mode = 'on' AND public_key = ${root})`;
}

/**
 * The condition a key the server makes is written under: never once split
 * keys are on (phase 4). So a create that read the account just before
 * Finish can't land a key with no keyslot after it.
 */
export function serverKeyWrite(accountId: string): { readonly condition: string; readonly binds: readonly string[] } {
  return { condition: KEK_ONLY, binds: [accountId] };
}

/** {@link serverKeyWrite}, as a Drizzle condition. */
export function serverKeyWriteSql(accountId: string): SQL {
  return sealedForWriteSql(accountId, undefined);
}
