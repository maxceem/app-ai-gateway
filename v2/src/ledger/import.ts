/**
 * The ledger's import (plan section 9.1 and step 8f): the statements that
 * copy an account's history from v1 into its ledger object. Its only caller
 * is the migration's import Worker (`scripts/migrate/import-worker.ts`),
 * which runs them in one transaction through the object's `query`.
 *
 * - Rows are written directly, not through the insert builders of
 *   `./write.ts`: those refuse any charge dated more than 30 days back
 *   (`./late-booking.ts`), and v1's history goes back 90.
 * - Every charge and event keeps its id and is inserted
 *   `ON CONFLICT(id) DO NOTHING`. So a second run, or a run started again,
 *   skips what is there, and the rollup trigger counts each charge once: it
 *   fires only for a row really inserted.
 * - v1's day totals for days whose events v1 has already deleted have no id.
 *   They are added to `usage_day` once per account, ever: the same
 *   transaction writes a mark (`ROLLUP_MARK`), and a later import with the
 *   mark there adds nothing.
 * - A row of another account is refused: an object holds one account's
 *   history only.
 */
import type { LedgerStatement } from "./database.ts";

/** A value as a ledger column holds it. */
export type ImportValue = string | number | null;
/** A row: column name to value. */
export type ImportRow = Readonly<Record<string, ImportValue>>;

/** The charge table's columns, all of them: an imported charge names each. */
export const CHARGE_IMPORT_COLUMNS = [
  "id", "kind", "account_id", "app_id", "end_user_id", "install_id", "apple_account_id", "app_key_id",
  "owner_type", "owner_id", "seq", "provider_type", "provider_connection_id", "operation", "preset", "model",
  "status", "http_status", "error_code", "cost_nano", "measured", "price_source", "price_is_estimate",
  "input_tokens", "cached_input_tokens", "cache_write_tokens", "output_tokens", "unit", "units",
  "measures_json", "rates_json", "session_ms", "correction_kind", "corrects_charge_id", "latency_ms",
  "app_version", "auth_method", "client_trace_id", "used_at", "usage_day", "written_at",
] as const;

export const REJECTION_IMPORT_COLUMNS = [
  "id", "app_id", "account_id", "user_id", "install_id", "app_key_id", "reason", "scope", "provider_slug",
  "model", "operation", "app_version", "auth_method", "latency_ms", "created_at",
] as const;

export const AUTH_EVENT_IMPORT_COLUMNS = [
  "id", "app_id", "account_id", "user_id", "event", "auth_method", "outcome", "reason", "app_version",
  "client_sdk", "network_asn", "network_name", "latency_ms", "claim_delay_ms", "created_at",
] as const;

/** `usage_day`'s key, then the sums an imported day adds to it. */
const ROLLUP_KEY = ["account_id", "app_id", "day", "provider_type", "provider_connection_id", "model", "outcome", "unit"] as const;
const ROLLUP_SUMS = ["charges", "unpriced_charges", "cost_nano", "input_tokens", "cached_input_tokens", "cache_write_tokens", "output_tokens", "units", "session_ms"] as const;
export const ROLLUP_IMPORT_COLUMNS = [...ROLLUP_KEY, ...ROLLUP_SUMS] as const;

/** The mark that v1's day totals were added to this account's ledger (`ledger_meta`). */
export const ROLLUP_MARK = "import_v1_day_totals";

/** One account's history, or a part of it. */
export interface LedgerImport {
  readonly accountId: string;
  readonly charges?: readonly ImportRow[];
  readonly rejections?: readonly ImportRow[];
  readonly authEvents?: readonly ImportRow[];
  /**
   * v1's day totals for days with no events left. Present, even empty, on
   * the one call that adds them: that call writes the mark. All of an
   * account's day totals go in that one call.
   */
  readonly dayTotals?: readonly ImportRow[];
}

/** What each statement of `importStatements` is, in order, so the caller can count what was really written. */
export type ImportedKind = "charge" | "rejection" | "auth_event" | "day_total" | "mark";

function values(row: ImportRow, columns: readonly string[], accountId: string, what: string): ImportValue[] {
  const extra = Object.keys(row).filter((column) => !columns.includes(column));
  if (extra.length > 0) throw new Error(`an imported ${what} has columns the ledger lacks: ${extra.join(", ")}`);
  if (row.account_id !== accountId) throw new Error(`an imported ${what} belongs to another account`);
  return columns.map((column) => {
    const value = row[column];
    if (value === undefined) throw new Error(`an imported ${what} has no ${column}`);
    if (value !== null && typeof value !== "string" && typeof value !== "number") throw new Error(`an imported ${what}'s ${column} is not a value SQL holds`);
    return value;
  });
}

function insert(table: string, columns: readonly string[]): string {
  return `INSERT INTO ${table} (${columns.join(", ")}) VALUES (${columns.map(() => "?").join(", ")}) ON CONFLICT(id) DO NOTHING`;
}

const INSERT_CHARGE = insert("charge", CHARGE_IMPORT_COLUMNS);
const INSERT_REJECTION = insert("app_rejection_event", REJECTION_IMPORT_COLUMNS);
const INSERT_AUTH_EVENT = insert("app_auth_event", AUTH_EVENT_IMPORT_COLUMNS);
/** A WHERE clause also keeps SQLite from reading ON CONFLICT as part of the SELECT. */
const ADD_DAY_TOTAL = `INSERT INTO usage_day (${ROLLUP_IMPORT_COLUMNS.join(", ")})
  SELECT ${ROLLUP_IMPORT_COLUMNS.map(() => "?").join(", ")} WHERE NOT EXISTS (SELECT 1 FROM ledger_meta WHERE key = '${ROLLUP_MARK}')
  ON CONFLICT (${ROLLUP_KEY.join(", ")}) DO UPDATE SET ${ROLLUP_SUMS.map((column) => `${column} = ${column} + excluded.${column}`).join(", ")}`;
const WRITE_MARK = `INSERT INTO ledger_meta (key, value) VALUES ('${ROLLUP_MARK}', ?) ON CONFLICT(key) DO NOTHING`;

/**
 * The statements that import `batch`, for one transaction, and what each one
 * is. Throws on a row that does not fit, before anything is sent.
 */
export function importStatements(batch: LedgerImport, now: number): { statements: LedgerStatement[]; kinds: ImportedKind[] } {
  const statements: LedgerStatement[] = [];
  const kinds: ImportedKind[] = [];
  const add = (kind: ImportedKind, sql: string, params: ImportValue[]) => {
    statements.push({ sql, params });
    kinds.push(kind);
  };
  for (const row of batch.charges ?? []) add("charge", INSERT_CHARGE, values(row, CHARGE_IMPORT_COLUMNS, batch.accountId, "charge"));
  for (const row of batch.rejections ?? []) add("rejection", INSERT_REJECTION, values(row, REJECTION_IMPORT_COLUMNS, batch.accountId, "rejection event"));
  for (const row of batch.authEvents ?? []) add("auth_event", INSERT_AUTH_EVENT, values(row, AUTH_EVENT_IMPORT_COLUMNS, batch.accountId, "sign-in event"));
  if (batch.dayTotals !== undefined) {
    for (const row of batch.dayTotals) add("day_total", ADD_DAY_TOTAL, values(row, ROLLUP_IMPORT_COLUMNS, batch.accountId, "day total"));
    // Last, so the day totals before it still see no mark.
    add("mark", WRITE_MARK, [String(now)]);
  }
  return { statements, kinds };
}

/** How many rows of each kind a run of `importStatements` really wrote, from each statement's count of rows written. */
export function importedCounts(kinds: readonly ImportedKind[], changes: readonly number[]): Record<ImportedKind, number> {
  const counts: Record<ImportedKind, number> = { charge: 0, rejection: 0, auth_event: 0, day_total: 0, mark: 0 };
  kinds.forEach((kind, index) => {
    if ((changes[index] ?? 0) > 0) counts[kind] += 1;
  });
  return counts;
}
