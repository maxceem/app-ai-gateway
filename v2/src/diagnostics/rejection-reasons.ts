/**
 * The fixed lists of rejection events (`./rejection-events.ts`), in a module
 * of their own, with no imports, so the migration script can read them
 * outside Workers.
 */

/** Refusals caused by how the app is set up, rather than by who asked or how much. */
export const CONFIG_REJECTION_REASONS: ReadonlySet<string> = new Set([
  "path_not_allowed",
  "model_not_allowed",
  "provider_not_configured",
  "provider_disabled",
  "pricing_not_configured",
  "max_output_tokens_exceeded",
  "endpoint_not_found",
]);

/** Every refusal recorded as a rejection event, as v1's list. */
export const REJECTION_REASONS: ReadonlySet<string> = new Set([
  ...CONFIG_REJECTION_REASONS,
  "blocked_user",
  "blocked_app_rate",
  "blocked_app_budget",
  "blocked_session_limit",
  "blocked_billing",
  "blocked_replay",
  "payload_too_large",
]);

/**
 * What a refusal records instead of a requested model the gateway does not
 * know (`knownModel`), or a provider or endpoint the app does not have: those
 * are the caller's text, and a key or a prompt put there by mistake must
 * never be stored or shown.
 *
 * So every stored `model` and `provider_slug` was checked by this writer, and
 * a read shows them as stored. Only this writer sets `account_id`, and a read
 * never shows a row without one; a copy from v1 must check its models the
 * same way, or store this marker, before it sets an account.
 */
export const UNRECOGNIZED = "unrecognized";
