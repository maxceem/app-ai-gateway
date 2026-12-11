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
 * - A row of another account is refused: an object holds one account's
 *   history only.
 * - With a deadline, the transaction checks SQLite's clock against it first
 *   and last, and writes nothing once it has passed, a batch that crosses it
 *   included.
 */
import type { LedgerStatement } from "./database.ts";

/** A value as a ledger column holds it. */
export type ImportValue = string | number | null;
/** A row: column name to value. */
export type ImportRow = Readonly<Record<string, ImportValue>>;

/** The charge table's columns, all of them: an imported charge names each. */
export const CHARGE_IMPORT_COLUMNS = [
  "id", "kind", "account_id", "app_id", "end_user_id", "install_id", "apple_account_id", "app_key_id",
  "owner_type", "owner_id", "seq", "provider_type", "provider_connection_id", "provider_endpoint", "custom_endpoint", "model",
  "status", "http_status", "error_code", "cost_nano", "measured", "price_source", "price_is_estimate",
  "input_tokens", "cached_input_tokens", "cache_write_tokens", "output_tokens", "unit", "units",
  "measures_json", "rates_json", "session_ms", "correction_kind", "corrects_charge_id", "latency_ms",
  "app_version", "auth_method", "client_trace_id", "used_at", "usage_day", "written_at",
] as const;

export const REJECTION_IMPORT_COLUMNS = [
  "id", "app_id", "account_id", "user_id", "install_id", "app_key_id", "reason", "scope", "provider_slug",
  "model", "provider_endpoint", "app_version", "auth_method", "latency_ms", "created_at",
] as const;

export const AUTH_EVENT_IMPORT_COLUMNS = [
  "id", "app_id", "account_id", "user_id", "event", "auth_method", "outcome", "reason", "app_version",
  "client_sdk", "network_asn", "network_name", "latency_ms", "claim_delay_ms", "created_at",
] as const;

/** One account's history, or a part of it. */
export interface LedgerImport {
  readonly accountId: string;
  readonly charges?: readonly ImportRow[];
  readonly rejections?: readonly ImportRow[];
  readonly authEvents?: readonly ImportRow[];
}

/** What each statement of `importStatements` is, in order, so the caller can count what was really written. */
export type ImportedKind = "charge" | "rejection" | "auth_event";
/** What a statement of `importStatements` is: a row, or the deadline check before them. */
export type StatementKind = ImportedKind | "deadline";

/**
 * The first statement when the import has a deadline: it fails, and so
 * rolls back the whole transaction, once SQLite's clock (epoch ms) is past
 * it. Checked inside the transaction, so no row is written after it.
 */
const PAST_DEADLINE = `INSERT INTO ledger_meta (key, value) SELECT 'import_deadline_passed', NULL WHERE (julianday('now') - 2440587.5) * 86400000.0 >= ?`;

/** What the deadline check's failure reads like, so a caller can tell it from a row that does not fit. */
export const DEADLINE_FAILURE = /NOT NULL constraint failed: ledger_meta\.value/u;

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

/**
 * The statements that import `batch`, for one transaction, and what each one
 * is. Throws on a row that does not fit, before anything is sent.
 */
export function importStatements(batch: LedgerImport, deadline?: number): { statements: LedgerStatement[]; kinds: StatementKind[] } {
  const statements: LedgerStatement[] = [];
  const kinds: StatementKind[] = [];
  const add = (kind: StatementKind, sql: string, params: ImportValue[]) => {
    statements.push({ sql, params });
    kinds.push(kind);
  };
  if (deadline !== undefined) add("deadline", PAST_DEADLINE, [deadline]);
  for (const row of batch.charges ?? []) add("charge", INSERT_CHARGE, values(row, CHARGE_IMPORT_COLUMNS, batch.accountId, "charge"));
  for (const row of batch.rejections ?? []) add("rejection", INSERT_REJECTION, values(row, REJECTION_IMPORT_COLUMNS, batch.accountId, "rejection event"));
  for (const row of batch.authEvents ?? []) add("auth_event", INSERT_AUTH_EVENT, values(row, AUTH_EVENT_IMPORT_COLUMNS, batch.accountId, "sign-in event"));
  // Again last, so a batch that crosses the deadline rolls back whole.
  if (deadline !== undefined) add("deadline", PAST_DEADLINE, [deadline]);
  return { statements, kinds };
}

/** How many rows of each kind a run of `importStatements` really wrote, from each statement's count of rows written. */
export function importedCounts(kinds: readonly StatementKind[], changes: readonly number[]): Record<ImportedKind, number> {
  const counts: Record<ImportedKind, number> = { charge: 0, rejection: 0, auth_event: 0 };
  kinds.forEach((kind, index) => {
    if (kind !== "deadline" && (changes[index] ?? 0) > 0) counts[kind] += 1;
  });
  return counts;
}
