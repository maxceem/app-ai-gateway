/**
 * Rejection events: provider requests refused before they reached the
 * provider, ported from v1.
 *
 * Sampled, as v1 does: a refusal caused by the app's settings is recorded at
 * most once a minute per user and reason; any other refusal at most once a
 * minute per user. A failure to sample or record is logged and never changes
 * the answer the app already got.
 */
import { storedAppVersion } from "../core/app-version.ts";
import { errorFacts } from "../core/error-facts.ts";
import { claimDiagnosticSample } from "../core/flood-limit.ts";
import { timeOrderedId } from "../core/ids.ts";
import { log } from "../core/log.ts";
import { ledgerDb } from "../ledger/database.ts";
import { deletePass, type Pass } from "../core/chunked-delete.ts";
import type { GatewayIdentity } from "../core/types.ts";
import { CONFIG_REJECTION_REASONS, UNRECOGNIZED } from "./rejection-reasons.ts";

// The lists live in a module with no imports, which the migration script reads too.
export { CONFIG_REJECTION_REASONS, REJECTION_REASONS, UNRECOGNIZED } from "./rejection-reasons.ts";

export const REJECTION_SAMPLE_WINDOW_MS = 60_000;
export const REJECTION_RETENTION_DAYS = 90;

export interface RejectionEventInput {
  readonly identity: GatewayIdentity;
  /** The account that owns the app, as the request read it. */
  readonly accountId: string;
  readonly reason: string;
  readonly scope: string | null;
  /** A provider or endpoint the app has, or {@link UNRECOGNIZED}. */
  readonly providerSlug: string | null;
  /** The model the request named. Stored only when trusted, or when `modelKnown` says the gateway knows it. */
  readonly model: string | null;
  /**
   * For a model that is the caller's text: whether the gateway knows it.
   * Asked only once a refusal is sampled, so a served request never pays for
   * it; a model from the app's settings or a signed job id needs none.
   */
  readonly modelKnown?: () => boolean;
  /** The provider endpoint the request reached, once known. */
  readonly providerEndpoint: string | null;
  readonly appVersion: string | null;
  readonly latencyMs: number;
}

export async function recordRejectionEvent(env: Env, input: RejectionEventInput): Promise<void> {
  const { identity } = input;
  const byConfig = CONFIG_REJECTION_REASONS.has(input.reason);
  const subject = JSON.stringify([
    identity.appId,
    identity.userId === null ? "api_key" : "user",
    identity.userId ?? identity.apiKeyId ?? "app",
    ...(byConfig ? [input.reason] : []),
  ]);
  try {
    if (!(await claimDiagnosticSample(env, byConfig ? "refused-config" : "blocked-usage", subject, REJECTION_SAMPLE_WINDOW_MS))) {
      return;
    }
  } catch {
    return;
  }
  const id = timeOrderedId();
  try {
    const model = input.model === null || input.modelKnown === undefined || input.modelKnown() ? input.model : UNRECOGNIZED;
    await ledgerDb(env, input.accountId)
      .prepare(
        // In the ledger of the account the caller was verified for (plan, step
        // 8f): only that account ever reads it. No check that the account still
        // owns the app: the app's settings are in D1, and an event of an app
        // deleted meanwhile fades with the retention.
        `INSERT INTO app_rejection_event
          (id, app_id, account_id, user_id, install_id, app_key_id, reason, scope, provider_slug, model, provider_endpoint,
           app_version, auth_method, latency_ms, created_at)
         VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
         ON CONFLICT(id) DO NOTHING`,
      )
      .bind(
        id,
        identity.appId,
        input.accountId,
        identity.userId,
        identity.installId,
        identity.apiKeyId ?? null,
        input.reason,
        input.scope,
        input.providerSlug,
        model,
        input.providerEndpoint,
        storedAppVersion(input.appVersion),
        identity.authMethod,
        input.latencyMs,
        Date.now(),
      )
      .run();
  } catch (error) {
    log("warn", "rejection_record_failed", { app: identity.appId, error: errorFacts(error) });
  }
}

/**
 * The nightly pass deleting rejection events older than the retention, a chunk at
 * a time (`../core/chunked-delete.ts`). Served by `app_rejection_event_created`.
 */
export function rejectionEventsPass(now: number): Pass {
  return deletePass("rejection_events_prune", {
    table: "app_rejection_event",
    rowids: "SELECT rowid FROM app_rejection_event WHERE created_at < ?",
    params: [now - REJECTION_RETENTION_DAYS * 86_400_000],
  });
}
