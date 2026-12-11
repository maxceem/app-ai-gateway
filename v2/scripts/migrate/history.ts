/**
 * The history half of the v1-to-v2 migration (plan section 9.1): end users,
 * usage, sign-in and rejection events, and the list of stored
 * conversations to copy. Settings are the other half (`./settings.ts`).
 *
 * It runs twice: at release with the settings (`first`), and once more when
 * v1 shuts down (`second`), which adds only what is new.
 *
 * - **Every row keeps its id**: a usage event's `event_id` is its charge's
 *   id, an event's `event_id` is its own. The ledger takes each id once
 *   (`../../src/ledger/import.ts`), so the second run, or a run started
 *   again, copies only what is new, and the rollup trigger counts each
 *   charge once.
 * - **End users** are added, never changed: a status set in v2 since the
 *   first run stays.
 * - **Usage** moves in full: each of v1's usage events (90 days at most)
 *   becomes a ledger charge with the labels of the table map
 *   (`v2-prep/v1-v2-table-map.md`, section 3.2). Its cost moves once to whole
 *   nano-dollars, and a paid one never becomes free. v1's mark for a service
 *   mode priced at the closest known price is kept as v2 marks it
 *   (`price_is_estimate`, with the mode in the measures).
 * - **v1's day totals** (`app_usage_rollup`) are not moved. v1 writes them
 *   only for usage older than 90 days, which the cutoff below leaves out
 *   anyway. A rollup row is counted in the report as left out.
 * - **Both runs skip any charge older than 89 days**, one day short of v2's
 *   charge retention, from a time fixed when the script starts. v2's nightly
 *   retention may delete a charge that old during a run, and copying it again
 *   would count it twice in the rollups. Skipped charges are counted in the
 *   report.
 * - **Rejection events** keep a model only when v2 knows it on that
 *   connection, and a provider only when the account has that connection or
 *   the app that endpoint; anything else is stored as `unrecognized`, as v2's
 *   own writer does. The app version is kept only when it is shaped like one.
 * - History of an account or app that is not in v2 has no owner there and
 *   is left out, counted in the report.
 */
import type { AppConfig } from "../../src/contracts/app-config.ts";
import { storedAppVersion } from "../../src/core/app-version.ts";
import { storedClientSdk } from "../../src/core/client-sdk.ts";
import { REJECTION_REASONS, UNRECOGNIZED } from "../../src/diagnostics/rejection-reasons.ts";
import type { ImportRow, LedgerImport } from "../../src/ledger/import.ts";
import { knownModel, priceSources } from "../../src/pricing/billability.ts";
import { reportedUnits } from "../../src/pricing/tokens.ts";
import { BUILT_IN_PROVIDERS } from "../../src/providers/index.ts";
import { ProviderMatcher } from "../../src/providers/matcher.ts";
import { providerEndpointOf } from "../../src/providers/provider-endpoint.ts";
import { usageMeasures } from "../../src/usage/measures.ts";
import type { ModalityTokens, TokenVariants, UsageObservation } from "../../src/usage/observation.ts";
import { STANDARD_MODE } from "../../src/usage/service-modes.ts";
import type { DatabaseSync } from "node:sqlite";
import { explain, type ReportCode } from "./codes.ts";
import { v1TimeMs, type ReportLine, type Row } from "./settings.ts";
import { pages, rowCount, type V1App, type V1AuthEvent, type V1EndUser, type V1Provider, type V1RejectionEvent, type V1UsageEvent } from "./v1-rows.ts";

export type Run = "first" | "second";

/** A v2 connection, as the model check of a refusal reads it. */
export interface TargetConnection {
  readonly type: string;
  readonly rates_json: string | null;
}

/** What v2 holds, or will hold once the first run's settings are applied: the owners history can go to. */
export interface HistoryTarget {
  readonly accounts: ReadonlySet<string>;
  readonly apps: ReadonlyMap<string, { readonly accountId: string; readonly config: AppConfig | null }>;
  /** Per account, its connections by slug. */
  readonly connections: ReadonlyMap<string, ReadonlyMap<string, TargetConnection>>;
}

/** The v1 rows history needs beside the export's history tables. */
export interface HistoryContext {
  readonly v1Apps: readonly V1App[];
  readonly v1Providers: readonly V1Provider[];
}

/** How many rows of each kind went where. Filled while `ledger()` runs. */
export interface HistoryCounts {
  charges: number;
  rejections: number;
  authEvents: number;
  /** Rows left out, by report code, with the subjects they belong to. */
  leftOut: Map<string, Map<string, number>>;
  /** Rows moved with something changed, by report code. */
  changed: Map<string, Map<string, number>>;
}

export interface HistoryPlan {
  /** `app_end_user` rows, added only where none is there yet. */
  readonly endUsers: Row[];
  /** The ledger's history, per account, a page of v1 rows at a time. Run it once. */
  readonly ledger: () => Generator<LedgerImport>;
  /** The apps whose stored conversations are copied, with their v2 account. */
  readonly conversations: readonly { readonly appId: string; readonly accountId: string }[];
  readonly counts: HistoryCounts;
  /** The report lines of what `ledger()` counted. Call it after `ledger()` has run. */
  readonly report: () => ReportLine[];
}

const DAY_MS = 86_400_000;

/**
 * How many days v2 keeps charges: `USAGE_DETAIL_RETENTION_DAYS` of
 * `src/ledger/retention.ts`, which cannot load outside Workers. A test checks
 * the two agree (`test/migration-import.test.ts`).
 */
export const V2_KEEPS_CHARGES_DAYS = 90;

/**
 * Until when a run that started at `now` may write its charges: the second
 * UTC midnight after it. Until then, v2's retention (charges dated before
 * the day 90 days back) cannot reach the oldest day the cutoff keeps (89
 * days back). The import Worker refuses ledger writes after it, and the
 * script asks to run again, which takes a new cutoff.
 */
export function cutoffSafeUntil(now: Date): number {
  return Date.UTC(now.getUTCFullYear(), now.getUTCMonth(), now.getUTCDate()) + 2 * DAY_MS;
}

/** A v1 dollar figure as whole nano-dollars, once: a paid figure never becomes free (table map 3.1). */
export function costNano(usd: number): number {
  if (!Number.isFinite(usd) || usd <= 0) return 0;
  return Math.max(1, Math.round(usd * 1_000_000_000));
}

function utcDay(ms: number): string {
  return new Date(ms).toISOString().slice(0, 10);
}

/** Matchers for every built-in type, to name the provider endpoint a v1 route used. */
const MATCHERS = new Map(Object.values(BUILT_IN_PROVIDERS).map((description) => [description.type, new ProviderMatcher(description)]));

/**
 * The v2 provider endpoint a v1 route (`slug/path`) used on a provider type, or null. v1 never stored a
 * method: a route is read as a POST, as v1 served it.
 */
function providerEndpointFor(type: string, route: string | null): string | null {
  if (route === null) return null;
  const at = route.indexOf("/");
  if (at < 0) return null;
  const matched = MATCHERS.get(type)?.match("POST", route.slice(at + 1));
  return matched?.kind === "declared" ? providerEndpointOf(matched.declaration) : null;
}

/** v1's `error` column: why an attempt failed, as v2's status, HTTP status and error code. */
function failure(error: string | null): { status: string; httpStatus: number | null; errorCode: string | null } {
  if (error === "timeout") return { status: "timeout", httpStatus: null, errorCode: null };
  if (error === "connection_failed") return { status: "network_error", httpStatus: null, errorCode: null };
  const answered = error === null ? null : /^(\d{3})(?: (.+))?$/u.exec(error);
  if (answered !== null && answered !== undefined) return { status: "provider_error", httpStatus: Number(answered[1]), errorCode: answered[2] ?? null };
  return { status: "provider_error", httpStatus: null, errorCode: error === null || error === "provider_error" ? null : error };
}

function json<T>(text: string | null): T | undefined {
  if (text === null || text === "") return undefined;
  try {
    const value = JSON.parse(text) as unknown;
    return value !== null && typeof value === "object" ? (value as T) : undefined;
  } catch {
    return undefined;
  }
}

function count(map: Map<string, Map<string, number>>, code: string, subject: string, n = 1): void {
  const bySubject = map.get(code) ?? map.set(code, new Map()).get(code)!;
  bySubject.set(subject, (bySubject.get(subject) ?? 0) + n);
}

/** The models each v1 provider row has its own price for, by row id: a `computed` cost there was probably the customer's rate. */
function customerPriced(providers: readonly V1Provider[]): Map<string, Set<string>> {
  const byId = new Map<string, Set<string>>();
  for (const provider of providers) {
    const pricing = json<Record<string, unknown>>(provider.pricing_json);
    if (pricing !== undefined) byId.set(provider.id, new Set(Object.keys(pricing)));
  }
  return byId;
}

/** One v1 usage event as a ledger charge (table map 3.2), or the reason it is left out. */
export function chargeOf(event: V1UsageEvent, customerRated: ReadonlyMap<string, ReadonlySet<string>>): { charge: ImportRow; codes: string[] } | { leftOut: string } {
  const usedAt = v1TimeMs(event.created_at);
  if (usedAt === null) return { leftOut: "history_time_unreadable" };
  const codes: string[] = [];
  const source = event.cost_source;
  const aborted = event.client_aborted === 1;
  const passthrough = source === null;
  const tokens = [event.input_tokens, event.cached_input_tokens, event.cache_write_tokens, event.output_tokens];
  const hasUsage = !passthrough || tokens.some((value) => value > 0);
  const usage: UsageObservation = {
    inputTokens: event.input_tokens,
    cachedInputTokens: event.cached_input_tokens,
    cacheWriteTokens: event.cache_write_tokens,
    outputTokens: event.output_tokens,
    ...(json<ModalityTokens>(event.modality_tokens) !== undefined ? { modalityTokens: json<ModalityTokens>(event.modality_tokens)! } : {}),
    ...(json<TokenVariants>(event.token_variants) !== undefined ? { tokenVariants: json<TokenVariants>(event.token_variants)! } : {}),
  };
  const measures = hasUsage ? usageMeasures(usage, STANDARD_MODE) : {};
  // v1 names a mode as v2 does (`serviceModeName`): kept as the price key it is.
  if (event.service_mode !== null && event.service_mode !== "") measures.service_mode = event.service_mode;
  const units = hasUsage ? reportedUnits(usage) : null;

  let priceSource: string;
  let measured = "complete";
  let cost: number | null;
  switch (source) {
    case "reported":
      priceSource = "provider_usd";
      cost = costNano(event.cost_usd);
      break;
    case "computed":
    case "estimated":
      // v1 never stored which price it used: a model the row has its own price for was most likely priced at it.
      priceSource = source === "computed" && event.provider_id !== null && customerRated.get(event.provider_id)?.has(event.model) === true ? "customer_rate" : "list_rate";
      if (priceSource === "customer_rate") codes.push("charge_customer_rate_guess");
      if (source === "estimated") codes.push("charge_estimate_kept");
      cost = costNano(event.cost_usd);
      break;
    case "unresolved":
      // It stays unresolved, with no open work: the sweep never prices old history again.
      // A cost v1 still counted in budgets is kept, so budget totals rebuild as v1 had them.
      priceSource = "unresolved";
      measured = "partial";
      cost = event.cost_usd > 0 ? costNano(event.cost_usd) : null;
      break;
    case null:
      priceSource = "not_priced";
      cost = null;
      break;
    default:
      priceSource = "unresolved";
      measured = "partial";
      cost = null;
      codes.push("charge_cost_source_unknown");
  }
  if (aborted) measured = "partial";
  const failed = event.status === "ok" ? null : failure(event.error);
  // A route v2 declares records its endpoint. A v1 passthrough call records none: v1 kept no method,
  // and passthrough allowed any, so even a path a declaration matches names no one endpoint.
  // An unmatched route that is not passthrough records none too, and is reported.
  const providerEndpoint = passthrough ? null : providerEndpointFor(event.provider_type, event.route);
  if (providerEndpoint === null && !passthrough) codes.push("charge_provider_endpoint_unrecognized");
  const charge: ImportRow = {
    id: event.event_id,
    kind: "attempt",
    account_id: event.organization_id,
    app_id: event.app_id,
    end_user_id: event.user_id,
    install_id: event.install_id,
    apple_account_id: event.apple_account_id,
    app_key_id: event.api_key_id,
    owner_type: "call",
    // v1 kept no request id: each attempt is its own call.
    owner_id: event.event_id,
    seq: null,
    provider_type: event.provider_type,
    provider_connection_id: event.provider_id,
    provider_endpoint: providerEndpoint,
    custom_endpoint: event.endpoint_slug,
    model: event.model === "" ? null : event.model,
    status: failed?.status ?? (aborted ? "client_aborted" : "ok"),
    http_status: failed?.httpStatus ?? null,
    error_code: failed?.errorCode ?? null,
    cost_nano: cost,
    measured,
    price_source: priceSource,
    price_is_estimate: source === "estimated" ? 1 : 0,
    input_tokens: hasUsage ? event.input_tokens : null,
    cached_input_tokens: hasUsage ? event.cached_input_tokens : null,
    cache_write_tokens: hasUsage ? event.cache_write_tokens : null,
    output_tokens: hasUsage ? event.output_tokens : null,
    unit: units?.unit ?? null,
    units: units?.units ?? null,
    measures_json: JSON.stringify(measures),
    // v1 never stored the rates it priced with; a migrated charge is final and is never corrected.
    rates_json: null,
    session_ms: null,
    correction_kind: null,
    corrects_charge_id: null,
    latency_ms: event.latency_ms,
    app_version: storedAppVersion(event.app_version),
    auth_method: event.auth_method,
    client_trace_id: event.client_trace_id,
    used_at: usedAt,
    usage_day: utcDay(usedAt),
    // v1 has one time only. The migration's own time would make every copy look written on one day.
    written_at: usedAt,
  };
  return { charge, codes };
}

/** v1's refusal reasons v2 names otherwise. */
const RENAMED_REASONS: Readonly<Record<string, string>> = { api_style_not_supported: "path_not_allowed" };
const AUTH_EVENTS: ReadonlySet<string> = new Set(["challenge", "register", "token_exchange"]);

/** Builds the history plan from a v1 export, for the owners `target` names. */
export function planHistory(db: DatabaseSync, context: HistoryContext, target: HistoryTarget, now: Date): HistoryPlan {
  const counts: HistoryCounts = { charges: 0, rejections: 0, authEvents: 0, leftOut: new Map(), changed: new Map() };
  const v1Accounts = new Map(context.v1Apps.map((app) => [app.id, app.organization_id]));
  const customerRated = customerPriced(context.v1Providers);
  /** The v2 owner of a v1 app's history: its v1 account, when v2 holds the app under it. */
  const ownerOf = (appId: string): string | null => {
    const app = target.apps.get(appId);
    return app !== undefined && app.accountId === v1Accounts.get(appId) && target.accounts.has(app.accountId) ? app.accountId : null;
  };

  const endUsers: Row[] = [];
  for (const page of pages<V1EndUser>(db, "app_user")) {
    for (const user of page) {
      if (ownerOf(user.app_id) === null) {
        count(counts.leftOut, "history_app_missing", `app ${user.app_id}`);
        continue;
      }
      const createdAt = v1TimeMs(user.created_at) ?? now.getTime();
      endUsers.push({
        app_id: user.app_id,
        id: user.id,
        status: user.status === "blocked" ? "blocked" : "active",
        created_at: createdAt,
        last_seen_at: v1TimeMs(user.last_seen_at),
        claim_pending_since: v1TimeMs(user.claim_pending_since),
      });
      if (user.status === "blocked") count(counts.changed, "end_user_blocked", `app ${user.app_id}`);
    }
  }

  // No run copies a charge v2 may delete during it (`V2_KEEPS_CHARGES_DAYS`), with a day to spare.
  const oldestDay = utcDay(now.getTime() - (V2_KEEPS_CHARGES_DAYS - 1) * DAY_MS);

  // What the end users counted, so each run of `ledger()` starts from it.
  const usersLeftOut = counts.leftOut;
  const usersChanged = counts.changed;
  const copy = (map: Map<string, Map<string, number>>) => new Map([...map].map(([code, bySubject]) => [code, new Map(bySubject)]));

  function* ledger(): Generator<LedgerImport> {
    Object.assign(counts, { charges: 0, rejections: 0, authEvents: 0, leftOut: copy(usersLeftOut), changed: copy(usersChanged) });
    const grouped = <T>(rows: readonly T[], account: (row: T) => string): Map<string, T[]> => {
      const by = new Map<string, T[]>();
      for (const row of rows) (by.get(account(row)) ?? by.set(account(row), []).get(account(row))!).push(row);
      return by;
    };
    for (const page of pages<V1UsageEvent>(db, "app_usage_event")) {
      const charges: ImportRow[] = [];
      for (const event of page) {
        const subject = `account ${event.organization_id}`;
        if (!target.accounts.has(event.organization_id)) {
          count(counts.leftOut, "history_account_missing", subject);
          continue;
        }
        const built = chargeOf(event, customerRated);
        if ("leftOut" in built) {
          count(counts.leftOut, built.leftOut, subject);
          continue;
        }
        if ((built.charge.usage_day as string) < oldestDay) {
          count(counts.leftOut, "charge_too_old", subject);
          continue;
        }
        for (const code of built.codes) count(counts.changed, code, subject);
        charges.push(built.charge);
      }
      for (const [accountId, rows] of grouped(charges, (row) => row.account_id as string)) {
        counts.charges += rows.length;
        yield { accountId, charges: rows };
      }
    }

    for (const page of pages<V1RejectionEvent>(db, "app_rejection_event")) {
      const rows: ImportRow[] = [];
      for (const event of page) {
        const subject = `app ${event.app_id}`;
        const accountId = ownerOf(event.app_id);
        const createdAt = v1TimeMs(event.created_at);
        if (accountId === null) {
          count(counts.leftOut, "history_app_missing", subject);
          continue;
        }
        if (createdAt === null) {
          count(counts.leftOut, "history_time_unreadable", subject);
          continue;
        }
        const reason = RENAMED_REASONS[event.reason] ?? event.reason;
        if (!REJECTION_REASONS.has(reason)) {
          count(counts.leftOut, "rejection_reason_unknown", subject);
          continue;
        }
        if (reason !== event.reason) count(counts.changed, "rejection_reason_renamed", subject);
        const app = target.apps.get(event.app_id)!;
        const connection = event.provider_slug === null ? undefined : target.connections.get(accountId)?.get(event.provider_slug);
        const endpoint = event.provider_slug !== null && app.config?.custom_endpoints !== undefined && Object.hasOwn(app.config.custom_endpoints, event.provider_slug);
        const providerSlug = event.provider_slug === null || connection !== undefined || endpoint ? event.provider_slug : UNRECOGNIZED;
        let model = event.model;
        if (model !== null && !(connection !== undefined && knownModel(app.config?.routing.providers[event.provider_slug!] ?? {}, app.config?.routing.model_rewrites, priceSources(connection), model))) {
          model = UNRECOGNIZED;
        }
        if (providerSlug !== event.provider_slug || model !== event.model) count(counts.changed, "rejection_value_unrecognized", subject);
        rows.push({
          id: event.event_id,
          app_id: event.app_id,
          account_id: accountId,
          user_id: event.user_id,
          install_id: event.install_id,
          app_key_id: event.api_key_id,
          reason,
          scope: event.scope,
          provider_slug: providerSlug,
          model,
          provider_endpoint: connection === undefined ? null : providerEndpointFor(connection.type, event.route),
          app_version: storedAppVersion(event.app_version),
          auth_method: event.auth_method,
          latency_ms: event.latency_ms,
          created_at: createdAt,
        });
      }
      for (const [accountId, batch] of grouped(rows, (row) => row.account_id as string)) {
        counts.rejections += batch.length;
        yield { accountId, rejections: batch };
      }
    }

    for (const page of pages<V1AuthEvent>(db, "app_auth_event")) {
      const rows: ImportRow[] = [];
      for (const event of page) {
        const subject = `app ${event.app_id}`;
        const accountId = ownerOf(event.app_id);
        const createdAt = v1TimeMs(event.created_at);
        if (accountId === null) {
          count(counts.leftOut, "history_app_missing", subject);
          continue;
        }
        if (createdAt === null || !AUTH_EVENTS.has(event.event)) {
          count(counts.leftOut, createdAt === null ? "history_time_unreadable" : "auth_event_unknown", subject);
          continue;
        }
        rows.push({
          id: event.event_id,
          app_id: event.app_id,
          account_id: accountId,
          user_id: event.user_id,
          event: event.event,
          auth_method: event.auth_method,
          outcome: event.outcome,
          reason: event.reason,
          app_version: storedAppVersion(event.app_version),
          client_sdk: storedClientSdk(event.client_sdk),
          network_asn: event.network_asn,
          network_name: event.network_name,
          latency_ms: event.latency_ms,
          claim_delay_ms: event.claim_delay_ms,
          created_at: createdAt,
        });
      }
      for (const [accountId, batch] of grouped(rows, (row) => row.account_id as string)) {
        counts.authEvents += batch.length;
        yield { accountId, authEvents: batch };
      }
    }

  }

  const conversations = context.v1Apps.flatMap((app) => {
    const accountId = ownerOf(app.id);
    return accountId === null ? [] : [{ appId: app.id, accountId }];
  });

  // v1's day totals hold only usage older than the cutoff: none moves, and the report counts them.
  const rollups = rowCount(db, "app_usage_rollup");

  const report = (): ReportLine[] => {
    const lines: ReportLine[] = [];
    if (rollups > 0) lines.push({ kind: "left_out", code: "rollup_left_out", subject: "v1 day totals", what: `${explain("rollup_left_out")} (${rollups} ${rollups === 1 ? "row" : "rows"})`, count: rollups });
    for (const [kind, map] of [["left_out", counts.leftOut], ["changed", counts.changed]] as const) {
      for (const [code, bySubject] of map) {
        for (const [subject, n] of bySubject) {
          const known = code as ReportCode;
          lines.push({ kind: kind === "left_out" ? "left_out" : known === "charge_provider_endpoint_unrecognized" ? "check" : "changed", code: known, subject, what: `${explain(known)} (${n} ${n === 1 ? "row" : "rows"})`, count: n });
        }
      }
    }
    return lines;
  };

  return { endUsers, ledger, conversations, counts, report };
}
