/**
 * Enrollment on use (plan step 8j, phase 4): while an account moves to split
 * keys, an app key that has no keyslot yet gets one the first time a request
 * brings it. The request carries the key itself, which proves the caller
 * holds it; the vault seals the account's root to the key's public key from
 * the temporary root copy, and only that keyslot, still sealed, comes back,
 * with the key's root-made tag (phase 5).
 *
 * It never slows or fails the request: it runs after the answer is sent,
 * with a time limit, at most once per key in an isolate every few minutes,
 * and a failure is only logged. Accounts with split keys off or on never get
 * here: only a key the lookup marked `enrollable` does.
 */
import { withDeadline } from "../core/background.ts";
import { errorFacts } from "../core/error-facts.ts";
import { log } from "../core/log.ts";
import { ttlCache } from "../core/ttl-cache.ts";
import type { SplitKeyMove } from "../db/schema.ts";
import { vault } from "../vault/client.ts";
import { forgetApiKey } from "./api-keys.ts";

/** How long one enrollment may take, after the answer. */
export const ENROLL_DEADLINE_MS = 10_000;

/** Keys this isolate tried lately: one attempt per key every 10 minutes, whatever came of it. */
const tried = ttlCache<string, true>({ name: "split-key-enroll", ttlMs: 10 * 60_000, maxEntries: 10_000 });

/** For the tests: forget which keys were tried. */
export function forgetEnrollments(): void {
  tried.clear();
}

/** How long the temporary root copy fills keyslots, as the vault seals it in (`vault/src/move.js`). */
const ROOT_COPY_TTL_MS = 30 * 24 * 60 * 60_000;

async function enroll(env: Env, accountId: string, appId: string, apiKeyId: string, secret: string): Promise<void> {
  const root = await env.DB.prepare("SELECT public_key, migration_json FROM account_key_root WHERE account_id = ? AND mode = 'migrating'")
    .bind(accountId)
    .first<{ public_key: string; migration_json: string | null }>();
  // The account has moved on since the key was read: Finish or turn-off.
  if (root === null || root.migration_json === null) return;
  const move = JSON.parse(root.migration_json) as SplitKeyMove;
  // Past the copy's own expiry the vault fills no keyslot: the key stays unenrolled, and Finish lists it.
  if (move.started_at + ROOT_COPY_TTL_MS <= Date.now()) return;
  const { publicKey, sealedRoot, tag } = await vault(env).enrollKey(secret, [accountId, apiKeyId, "api_key"], move.root_copy, root.public_key, appId);
  // Written only while the move is still the same one and the key is still this account's and active,
  // so a keyslot never lands after Finish, turn-off or a revoke. Another isolate's may have landed first.
  await env.DB.prepare(
    `INSERT INTO key_slot (id, account_id, credential_kind, credential_id, public_key, sealed_root, tag, created_at)
     SELECT ?, ?, 'api_key', ?, ?, ?, ?, ?
     WHERE EXISTS (SELECT 1 FROM account_key_root WHERE account_id = ? AND mode = 'migrating' AND public_key = ?)
       AND EXISTS (SELECT 1 FROM app_key k JOIN app a ON a.id = k.app_id WHERE k.id = ? AND k.app_id = ? AND k.status = 'active' AND a.account_id = ?)
     ON CONFLICT DO NOTHING`,
  )
    .bind(`slot_${apiKeyId}`, accountId, apiKeyId, publicKey, sealedRoot, tag, Date.now(), accountId, root.public_key, apiKeyId, appId, accountId)
    .run();
  await forgetApiKey(secret, apiKeyId);
}

/**
 * Fills an app key's keyslot from the account's temporary root copy. For
 * `waitUntil`, after the answer: it never throws, and logs a failure at
 * `warn` as `split_key_enroll_failed`.
 */
export async function enrollApiKey(env: Env, accountId: string, appId: string, apiKeyId: string, secret: string): Promise<void> {
  if (tried.get(apiKeyId) === true) return;
  tried.set(apiKeyId, true);
  try {
    await withDeadline(enroll(env, accountId, appId, apiKeyId, secret), ENROLL_DEADLINE_MS, "enrolling an app key");
  } catch (error) {
    log("warn", "split_key_enroll_failed", { account: accountId, apiKey: apiKeyId, error: errorFacts(error) });
  }
}
