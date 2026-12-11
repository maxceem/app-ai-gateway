/**
 * Usage reads through the management API (v1's usage endpoints, read from the
 * v2 ledger).
 *
 * Totals come from the rollups. A day's totals are in `usage_day` for 400
 * days; after that the nightly run folds them into `usage_month`
 * (`../ledger/retention.ts`), a chunk at a time, so a month can sit partly in
 * each table. {@link monthUsageSql} is the one reader that adds both, and every
 * month total goes through it. Day ranges (a timeseries, a breakdown) read
 * `usage_day` alone: a month row has no day to place.
 *
 * The charges are the ledger's own rows, kept 90 days. A breakdown by a
 * dimension the rollups do not carry (the user, the provider endpoint, the price
 * source) is read from them, so it reaches back only 90 days.
 *
 * Every query is bound to the caller's account as well as the app: an app id
 * may come back in another account after its app was deleted, and the ledger
 * keeps the first account's rows.
 */
import { ledgerDb } from "../ledger/database.ts";
import { modelAuthor } from "../providers/model-author.ts";
import type { Context } from "hono";
import type { OperationResponse } from "../contracts/catalog.ts";
import {
  ChargeListQuerySchema,
  USAGE_CHARGE_RANGE_MAX_DAYS,
  USAGE_RANGE_MAX_DAYS,
  UsageBreakdownQuerySchema,
  UsageMonthQuerySchema,
  UsageRangeQuerySchema,
  type UsageDimension,
  type UsageTotals,
} from "../contracts/usage.ts";
import { GatewayError } from "../core/errors.ts";
import type { AdminVariables } from "./actor.ts";
import { currentMonth } from "./users.ts";

type AdminContext = Context<{ Bindings: Env; Variables: AdminVariables }>;

const DAY_MS = 86_400_000;

export function parseQuery<T>(c: AdminContext, schema: { safeParse(value: unknown): { success: true; data: T } | { success: false; error: { issues: readonly { message: string }[] } } }): T {
  const parsed = schema.safeParse(c.req.query());
  if (parsed.success) return parsed.data;
  throw new GatewayError(400, "invalid_request", parsed.error.issues[0]?.message ?? "The query is invalid");
}

export async function appExists(db: D1Database, accountId: string, appId: string): Promise<void> {
  const row = await db.prepare("SELECT 1 AS found FROM app WHERE id = ? AND account_id = ?").bind(appId, accountId).first();
  if (row === null) throw new GatewayError(404, "app_not_found", "App is not registered");
}

/** The sums of rollup rows (`usage_day` or `usage_month`), as the columns of {@link UsageTotals} in nano-dollars. */
const ROLLUP_SUMS = `
  COALESCE(SUM(charges), 0) AS charges,
  COALESCE(SUM(CASE WHEN outcome = 'failed' THEN charges ELSE 0 END), 0) AS failed,
  COALESCE(SUM(unpriced_charges), 0) AS unpriced,
  COALESCE(SUM(cost_nano), 0) AS cost_nano,
  COALESCE(SUM(input_tokens), 0) AS input_tokens,
  COALESCE(SUM(cached_input_tokens), 0) AS cached_input_tokens,
  COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
  COALESCE(SUM(output_tokens), 0) AS output_tokens,
  COALESCE(SUM(session_ms), 0) AS session_ms`;

/**
 * The same sums over charge rows: a correction changes the cost of a charge
 * already counted, so it is never counted itself. A charge is unpriced while it
 * has no price and no pricing correction has given it one, as the day totals
 * count it (the rollup trigger takes a priced charge back out).
 */
const CHARGE_SUMS = `
  COALESCE(SUM(kind <> 'correction'), 0) AS charges,
  COALESCE(SUM(kind <> 'correction' AND status <> 'ok'), 0) AS failed,
  COALESCE(SUM(kind <> 'correction' AND price_source IN ('unresolved', 'not_priced')
    AND NOT EXISTS (SELECT 1 FROM charge AS priced WHERE priced.corrects_charge_id = charge.id)), 0) AS unpriced,
  COALESCE(SUM(cost_nano), 0) AS cost_nano,
  COALESCE(SUM(input_tokens), 0) AS input_tokens,
  COALESCE(SUM(cached_input_tokens), 0) AS cached_input_tokens,
  COALESCE(SUM(cache_write_tokens), 0) AS cache_write_tokens,
  COALESCE(SUM(output_tokens), 0) AS output_tokens,
  COALESCE(SUM(session_ms), 0) AS session_ms`;

/** The rollup columns {@link ROLLUP_SUMS} reads, for a union of both rollup tables. */
const ROLLUP_COLUMNS =
  "app_id, outcome, charges, unpriced_charges, cost_nano, input_tokens, cached_input_tokens, cache_write_tokens, output_tokens, session_ms";

/**
 * One UTC month's rollup rows of an account, or of one of its apps: its
 * `usage_month` rows and whatever of it is still in `usage_day`. A month can
 * be in both at once (the fold moves it a chunk at a time, and a late row can
 * land in a day already folded), and never counts a row twice: the fold adds a
 * day to its month and deletes it in one transaction.
 *
 * Parameters: `?1` account, `?2` month (`YYYY-MM`), `?3` first day, `?4` the
 * first day of the next month, and with `oneApp`, `?5` the app.
 */
export function monthUsageSql(oneApp: boolean): string {
  const app = oneApp ? " AND app_id = ?5" : "";
  return `
    SELECT ${ROLLUP_COLUMNS} FROM usage_day WHERE account_id = ?1${app} AND day >= ?3 AND day < ?4
    UNION ALL
    SELECT ${ROLLUP_COLUMNS} FROM usage_month WHERE account_id = ?1${app} AND month = ?2`;
}

/** A month's first day and the next month's first day, `YYYY-MM-DD`, worked out as text, as v1 does. */
function monthDays(month: string): { first: string; next: string } {
  const year = Number(month.slice(0, 4));
  const number = Number(month.slice(5, 7));
  const next = number === 12 ? `${String(year + 1).padStart(4, "0")}-01` : `${month.slice(0, 4)}-${String(number + 1).padStart(2, "0")}`;
  return { first: `${month}-01`, next: `${next}-01` };
}

type SumRow = Omit<UsageTotals, "cost_usd">;

/** The columns of a {@link SumRow}, each summed the same way. */
const SUM_KEYS = [
  "charges",
  "failed",
  "unpriced",
  "cost_nano",
  "input_tokens",
  "cached_input_tokens",
  "cache_write_tokens",
  "output_tokens",
  "session_ms",
] as const satisfies readonly (keyof SumRow)[];

/** Nano-dollars become dollars only here, at the edge. */
function totals(row: Partial<SumRow> | null | undefined): UsageTotals {
  const value = (key: keyof SumRow) => Number(row?.[key] ?? 0);
  const costNano = value("cost_nano");
  return {
    charges: value("charges"),
    failed: value("failed"),
    unpriced: value("unpriced"),
    cost_nano: costNano,
    cost_usd: costNano / 1e9,
    input_tokens: value("input_tokens"),
    cached_input_tokens: value("cached_input_tokens"),
    cache_write_tokens: value("cache_write_tokens"),
    output_tokens: value("output_tokens"),
    session_ms: value("session_ms"),
  };
}

/**
 * An inclusive range of UTC days, by default the 30 days ending today (or
 * fewer, within `maxDays`); at most `maxDays` days. Each day is a real one:
 * the query schemas check that (`DaySchema`).
 */
export function dayRange(from: string | undefined, to: string | undefined, maxDays = USAGE_RANGE_MAX_DAYS, now = Date.now()): { from: string; to: string } {
  const end = to ?? new Date(now).toISOString().slice(0, 10);
  const endMs = Date.parse(`${end}T00:00:00Z`);
  // A default start never goes before the first day a range may name.
  const start = from ?? new Date(Math.max(0, endMs - (Math.min(30, maxDays) - 1) * DAY_MS)).toISOString().slice(0, 10);
  const startMs = Date.parse(`${start}T00:00:00Z`);
  if (start > end) throw new GatewayError(400, "invalid_request", "from must not be after to");
  if ((endMs - startMs) / DAY_MS + 1 > maxDays) {
    throw new GatewayError(400, "invalid_request", `A range covers at most ${maxDays} days${maxDays < USAGE_RANGE_MAX_DAYS ? " for this read" : ""}`);
  }
  return { from: start, to: end };
}

export async function getAccountUsage(c: AdminContext): Promise<Response> {
  const actor = c.get("actor");
  const month = parseQuery(c, UsageMonthQuerySchema).month ?? currentMonth();
  const { first, next } = monthDays(month);
  const db = ledgerDb(c.env, actor.accountId);
  const [perApp, oldest] = await db.batch([
    db
      .prepare(`SELECT app_id, ${ROLLUP_SUMS} FROM (${monthUsageSql(false)}) GROUP BY app_id`)
      .bind(actor.accountId, month, first, next),
    // The oldest usage kept: a month total sorts before the days of its own month.
    db
      .prepare(
        `SELECT min(COALESCE(d, m), COALESCE(m, d)) AS first FROM (
           SELECT (SELECT MIN(day) FROM usage_day WHERE account_id = ?1) AS d,
                  (SELECT MIN(month) FROM usage_month WHERE account_id = ?1) AS m)`,
      )
      .bind(actor.accountId),
  ]);
  const rows = (perApp?.results ?? []) as (SumRow & { app_id: string })[];
  const names = rows.length === 0
    ? new Map<string, string>()
    : new Map(
        (
          await c.env.DB
            .prepare("SELECT id, name FROM app WHERE account_id = ? AND id IN (SELECT value FROM json_each(?))")
            .bind(actor.accountId, JSON.stringify(rows.map((row) => row.app_id)))
            .all<{ id: string; name: string }>()
        ).results.map((row) => [row.id, row.name]),
      );
  const apps = rows
    .map((row) => ({ app_id: row.app_id, name: names.get(row.app_id) ?? null, deleted: !names.has(row.app_id), ...totals(row) }))
    .sort((a, b) => b.cost_nano - a.cost_nano || b.charges - a.charges || a.app_id.localeCompare(b.app_id));
  const sums = Object.fromEntries(
    SUM_KEYS.map((key) => [key, rows.reduce((total, row) => total + Number(row[key] ?? 0), 0)]),
  ) as SumRow;
  return c.json({
    month,
    totals: totals(sums),
    apps,
    first_usage_day: ((oldest?.results[0] as { first?: string | null } | undefined)?.first ?? null),
  } satisfies OperationResponse<"getAccountUsage">);
}

export async function getAppUsage(c: AdminContext): Promise<Response> {
  const actor = c.get("actor");
  const appId = c.req.param("app")!;
  const month = parseQuery(c, UsageMonthQuerySchema).month ?? currentMonth();
  await appExists(c.env.DB, actor.accountId, appId);
  const { first, next } = monthDays(month);
  const db = ledgerDb(c.env, actor.accountId);
  const [sums, oldest] = await db.batch([
    db.prepare(`SELECT ${ROLLUP_SUMS} FROM (${monthUsageSql(true)})`).bind(actor.accountId, month, first, next, appId),
    // The app's oldest usage kept, read through the rollups' keys: whether it
    // has ever made a call, long after its charges are gone (Sol 7b-6).
    db
      .prepare(
        `SELECT min(COALESCE(d, m), COALESCE(m, d)) AS first FROM (
           SELECT (SELECT MIN(day) FROM usage_day WHERE account_id = ?1 AND app_id = ?2) AS d,
                  (SELECT MIN(month) FROM usage_month WHERE account_id = ?1 AND app_id = ?2) AS m)`,
      )
      .bind(actor.accountId, appId),
  ]);
  const row = (sums?.results[0] ?? null) as SumRow | null;
  return c.json({
    app_id: appId,
    month,
    ...totals(row),
    first_usage_day: ((oldest?.results[0] as { first?: string | null } | undefined)?.first ?? null),
  } satisfies OperationResponse<"getAppUsage">);
}

export async function getAppUsageTimeseries(c: AdminContext): Promise<Response> {
  const actor = c.get("actor");
  const appId = c.req.param("app")!;
  const query = parseQuery(c, UsageRangeQuerySchema);
  const range = dayRange(query.from, query.to);
  await appExists(c.env.DB, actor.accountId, appId);
  const { results } = await ledgerDb(c.env, actor.accountId).prepare(
    `SELECT day, provider_type, ${ROLLUP_SUMS} FROM usage_day
      WHERE app_id = ? AND account_id = ? AND day >= ? AND day <= ?
      GROUP BY day, provider_type
      ORDER BY day, provider_type`,
  )
    .bind(appId, actor.accountId, range.from, range.to)
    .all<SumRow & { day: string; provider_type: string }>();
  return c.json({
    app_id: appId,
    ...range,
    buckets: results.map((row) => ({ day: row.day, provider_type: row.provider_type, ...totals(row) })),
  } satisfies OperationResponse<"getAppUsageTimeseries">);
}

/** The column each breakdown dimension groups by: the day totals' own, or the charges'. */
const TOTALS_COLUMNS: Partial<Record<UsageDimension, string>> = {
  model: "model",
  provider: "provider_type",
  connection: "provider_connection_id",
  status: "outcome",
  unit: "unit",
};
const CHARGE_COLUMNS: Partial<Record<UsageDimension, string>> = {
  user: "end_user_id",
  install: "install_id",
  provider_endpoint: "provider_endpoint",
  custom_endpoint: "custom_endpoint",
  price_source: "price_source",
  measured: "measured",
  app_version: "app_version",
};

export async function getAppUsageBreakdown(c: AdminContext): Promise<Response> {
  const actor = c.get("actor");
  const appId = c.req.param("app")!;
  const query = parseQuery(c, UsageBreakdownQuerySchema);
  // A column name cannot be bound: each is a lookup in the tables above, never caller text.
  const totalsColumn = TOTALS_COLUMNS[query.by];
  // A breakdown from the charges groups every charge in its range, so its range is shorter.
  const range = dayRange(query.from, query.to, totalsColumn === undefined ? USAGE_CHARGE_RANGE_MAX_DAYS : USAGE_RANGE_MAX_DAYS);
  await appExists(c.env.DB, actor.accountId, appId);
  const db = ledgerDb(c.env, actor.accountId);
  const order = "ORDER BY cost_nano DESC, charges DESC, key LIMIT ?";
  const byEndpoint = query.by === "provider_endpoint";
  const { results } = totalsColumn !== undefined
    ? await db
        .prepare(
          `SELECT NULLIF(${totalsColumn}, '') AS key, ${ROLLUP_SUMS} FROM usage_day
            WHERE app_id = ? AND account_id = ? AND day >= ? AND day <= ?
            GROUP BY key ${order}`,
        )
        .bind(appId, actor.accountId, range.from, range.to, query.limit)
        .all<SumRow & { key: string | null; provider_type?: string; provider_connection_id?: string | null }>()
    : await db
        .prepare(
          // An endpoint's text is unique within its provider type only: its rows are one per connection and endpoint.
          `SELECT ${CHARGE_COLUMNS[query.by]!} AS key${byEndpoint ? ", provider_type, provider_connection_id" : ""}, ${CHARGE_SUMS} FROM charge
            WHERE app_id = ? AND account_id = ? AND used_at >= ? AND used_at < ?
            GROUP BY ${byEndpoint ? "provider_type, provider_connection_id, " : ""}key ${order}`,
        )
        .bind(appId, actor.accountId, Date.parse(`${range.from}T00:00:00Z`), Date.parse(`${range.to}T00:00:00Z`) + DAY_MS, query.limit)
        .all<SumRow & { key: string | null; provider_type?: string; provider_connection_id?: string | null }>();
  // A connection reads better by its slug; a deleted one keeps its id and no label.
  const slugs = query.by === "connection" && results.length > 0
    ? new Map(
        (
          await c.env.DB
            .prepare("SELECT id, slug FROM provider_connection WHERE account_id = ? AND id IN (SELECT value FROM json_each(?))")
            .bind(actor.accountId, JSON.stringify(results.map((row) => row.key).filter((key) => key !== null)))
            .all<{ id: string; slug: string }>()
        ).results.map((row) => [row.id, row.slug]),
      )
    : null;
  return c.json({
    app_id: appId,
    by: query.by,
    ...range,
    rows: results.map((row) => ({
      key: row.key,
      ...(slugs === null ? {} : { label: row.key === null ? null : (slugs.get(row.key) ?? null) }),
      ...(byEndpoint ? { provider_type: row.provider_type!, connection: row.provider_connection_id ?? null } : {}),
      ...totals(row),
    })),
  } satisfies OperationResponse<"getAppUsageBreakdown">);
}

/** A charge as D1 returns it: the response's shape, before dollars, flags and times are made readable. */
type ChargeRowOut = Omit<OperationResponse<"listAppCharges">["charges"][number], "cost_usd" | "price_is_estimate" | "used_at"> & {
  price_is_estimate: number;
  used_at: number;
};

/** A page position: the last charge's time and id, so equal times still page in order. */
function parseBefore(before: string): { usedAt: number; id: string } {
  const at = before.indexOf(".");
  const usedAt = Number(before.slice(0, at));
  if (at <= 0 || !Number.isSafeInteger(usedAt)) throw new GatewayError(400, "invalid_request", "before is not a page position this API gave");
  return { usedAt, id: before.slice(at + 1) };
}

/** Each filter's column, compared for equality. Every one is a fixed name, never caller text. */
const CHARGE_FILTERS = {
  kind: "kind",
  provider: "provider_type",
  connection: "provider_connection_id",
  model: "model",
  user: "end_user_id",
  install: "install_id",
  provider_endpoint: "provider_endpoint",
  owner: "owner_id",
  price_source: "price_source",
  measured: "measured",
  trace: "client_trace_id",
} as const;

/** The charge filters no index serves: read inside at most 31 days, unless an owner or user narrows them. */
const UNINDEXED_FILTERS = ["kind", "provider", "connection", "model", "install", "provider_endpoint", "price_source", "measured", "trace"] as const;

export async function listAppCharges(c: AdminContext): Promise<Response> {
  const actor = c.get("actor");
  const appId = c.req.param("app")!;
  const query = parseQuery(c, ChargeListQuerySchema);
  await appExists(c.env.DB, actor.accountId, appId);
  // Served by `charge_app_account_used`: the app's charges by time, newest
  // first, and a page position found directly by its time and id.
  // With an owner, its few charges come from `charge_owner` instead: the `+`
  // keeps SQLite from walking the app's index for it, which it would prefer
  // for the order, through every charge of the app. With a user, from
  // `charge_app_user_used`: the `+` on the account alone leaves that index
  // the better match. Every other filter has no index of its own (each would
  // cost every charge a write): it walks the app's charges by time, so
  // without an owner or a user it is read inside at most 31 days, by default
  // the last 30.
  const byOwner = query.owner !== undefined ? "+" : "";
  const byUser = byOwner === "" && query.user !== undefined ? "+" : "";
  const where = [`${byOwner}app_id = ?`, `${byOwner}${byUser}account_id = ?`];
  const params: unknown[] = [appId, actor.accountId];
  const unindexed =
    query.owner === undefined &&
    query.user === undefined &&
    (query.status !== undefined || UNINDEXED_FILTERS.some((name) => query[name] !== undefined));
  if (unindexed || query.from !== undefined || query.to !== undefined) {
    const range = dayRange(query.from, query.to, unindexed ? USAGE_CHARGE_RANGE_MAX_DAYS : USAGE_RANGE_MAX_DAYS);
    where.push("used_at >= ?", "used_at < ?");
    params.push(Date.parse(`${range.from}T00:00:00Z`), Date.parse(`${range.to}T00:00:00Z`) + DAY_MS);
  }
  for (const [name, column] of Object.entries(CHARGE_FILTERS) as [keyof typeof CHARGE_FILTERS, string][]) {
    const value = query[name];
    if (value === undefined) continue;
    where.push(`${column} = ?`);
    params.push(value);
  }
  // An owner is found through `charge_owner`, which starts with its type.
  if (query.owner !== undefined) where.push("owner_type IN ('call', 'session', 'job')");
  if (query.status === "failed") where.push("status <> 'ok'");
  else if (query.status !== undefined) {
    where.push("status = ?");
    params.push(query.status);
  }
  if (query.before !== undefined) {
    const before = parseBefore(query.before);
    where.push("(used_at, id) < (?, ?)");
    params.push(before.usedAt, before.id);
  }
  const { results } = await ledgerDb(c.env, actor.accountId).prepare(
    `SELECT id, kind, owner_type, owner_id, corrects_charge_id, correction_kind, status, http_status, error_code,
            provider_type, provider_connection_id, provider_endpoint, custom_endpoint, model, end_user_id, install_id, cost_nano,
            measured, price_source, price_is_estimate, input_tokens, cached_input_tokens, cache_write_tokens,
            output_tokens, unit, units, session_ms, latency_ms, app_version, auth_method, client_trace_id,
            used_at, usage_day
       FROM charge
      WHERE ${where.join(" AND ")}
      ORDER BY used_at DESC, id DESC
      LIMIT ?`,
  )
    // One row past the page says whether an older page exists (Sol 7b-6).
    .bind(...params, query.limit + 1)
    .all<ChargeRowOut>();
  const page = results.slice(0, query.limit);
  const last = page.at(-1);
  return c.json({
    app_id: appId,
    limit: query.limit,
    next_before: results.length > query.limit && last !== undefined ? `${last.used_at}.${last.id}` : null,
    charges: page.map((row) => ({
      ...row,
      model_author: modelAuthor(row.provider_type, row.model),
      cost_usd: row.cost_nano === null ? null : row.cost_nano / 1e9,
      price_is_estimate: row.price_is_estimate === 1,
      used_at: new Date(row.used_at).toISOString(),
    })),
  } satisfies OperationResponse<"listAppCharges">);
}
