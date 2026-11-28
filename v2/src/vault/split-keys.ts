/**
 * Split keys on the gateway's side (plan step 8j): which root a new key of an
 * account is sealed to. The crypto is the vault's (`v2/vault/src/split.js`);
 * this Worker only reads the account's public key and passes it on.
 */
import { eq } from "drizzle-orm";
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
 * "v2 decisions"). An older `agw` shows this message as it is.
 */
export function serverKeyRefused(): GatewayError {
  return new GatewayError(
    409,
    "split_keys_unsupported",
    "This account has split keys on, so its app keys are made in the console, where a passkey unlocks them. Create the key in the console.",
  );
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
 * key asks, never a request. (`migrating` comes with phase 4, which decides
 * how a key is sealed during the move.)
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
