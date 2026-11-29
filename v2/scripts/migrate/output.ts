/**
 * What a migration run writes, and the checks it runs before writing it.
 *
 * - The rows as SQL INSERT statements, one per row, for
 *   `wrangler d1 execute --file`. Plain INSERTs, into a v2 that holds no
 *   account yet: the file starts with a guard that aborts the whole import
 *   when it holds one (`accountGuardStatement`), and a first run whose
 *   settings landed skips them when run again (`firstRunSettings`). A text value holding a NUL byte is written as
 *   `CAST(X'…' AS TEXT)`, which a quoted literal cannot carry.
 * - Before that, the rows go into a fresh database built from v2's own
 *   migrations, here in memory. A row the v2 tables refuse stops the run.
 *   Then each moved app is judged by the console's save checks
 *   (`checkAppConfig`), against the moved connections. An app they refuse is
 *   still moved (it served in v1), and the report says why it would not save
 *   unchanged.
 * - End users as INSERTs that add a user only where v2 has none yet.
 * - The ledger's rows tried in a fresh ledger, as a ledger object runs them.
 * - The report, as Markdown for people and JSON for tools. Its first section,
 *   "Read before applying", holds every line marked `first` and every row
 *   left out. The printed report (`printedReport`) holds ids, counts and
 *   fixed explanations only.
 */
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { DatabaseSync, type SQLInputValue } from "node:sqlite";
import { checkAppConfig } from "../../src/admin/apps.ts";
import { LEDGER_SCHEMA } from "../../src/ledger/schema.ts";
import { importedCounts, importStatements, type ImportedKind, type LedgerImport } from "../../src/ledger/import.ts";
import { explain } from "./codes.ts";
import { TABLE_ORDER, type MigrationResult, type ReportLine, type Row, type V2Rows } from "./settings.ts";

/** A SQL literal for one value. */
function literal(value: Row[string]): string {
  if (value === null) return "NULL";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) throw new Error("a row holds a number SQL cannot write");
    return String(value);
  }
  if (value.includes("\0")) return `CAST(X'${Buffer.from(value, "utf8").toString("hex")}' AS TEXT)`;
  return `'${value.replaceAll("'", "''")}'`;
}

/** One row's INSERT, with what names the row in an error. */
export interface Statement {
  readonly table: string;
  /** The row's id, or its key columns where it has no id. */
  readonly row: string;
  readonly sql: string;
}

/**
 * End users as INSERT statements that add a user only where v2 has none
 * yet: a status set in v2 since the first run is never changed.
 */
export function endUserStatements(rows: readonly Row[]): Statement[] {
  return rows.map((row) => {
    const columns = Object.keys(row);
    return {
      table: "app_end_user",
      row: `${row.app_id} ${row.id}`,
      sql: `INSERT INTO app_end_user (${columns.map((column) => `"${column}"`).join(", ")}) VALUES (${columns.map((column) => literal(row[column]!)).join(", ")}) ON CONFLICT(app_id, id) DO NOTHING;`,
    };
  });
}

/** Every row as INSERT statements, table by table in `TABLE_ORDER`. */
export function insertStatements(rows: V2Rows): Statement[] {
  return TABLE_ORDER.flatMap((table) =>
    rows[table].map((row) => {
      const columns = Object.keys(row);
      return {
        table,
        row: String(row.id ?? `${row.app_id} ${row.key_id}`),
        sql: `INSERT INTO ${table} (${columns.map((column) => `"${column}"`).join(", ")}) VALUES (${columns.map((column) => literal(row[column]!)).join(", ")});`,
      };
    }),
  );
}

/** A fixed code for why SQLite refused a statement, never its message, which can quote a value. */
export function sqliteCode(error: unknown): string {
  const message = error instanceof Error ? error.message : "";
  const constraint = /^(UNIQUE|NOT NULL|CHECK|FOREIGN KEY|PRIMARY KEY) constraint failed/u.exec(message)?.[1];
  if (constraint !== undefined) return `${constraint.toLowerCase().replace(" ", "_")}_constraint`;
  if (message.startsWith("table ") && message.includes(" has no column ")) return "unknown_column";
  return "sqlite_error";
}

/**
 * What a first run does with its settings, from the accounts v2 holds: the
 * settings are one import, so they have landed whole or not at all.
 * - v2 holds none of them, and nothing else: write them.
 * - v2 holds every one of them, and nothing else: they are done. Skip them
 *   (and the end users that go with them), so nothing deleted in v2 since
 *   comes back, and go on with history.
 * - Anything else is refused.
 * - Settings in v2 without the export's end users: an import of settings
 *   alone (the step 8 script wrote no end users). Refused with
 *   "end_users_missing", so the blocked users are written first
 *   (`--end-users-only`). `endUsers` says how many the export has, and how
 *   many of a sample of them v2 holds.
 */
export function firstRunSettings(
  v2Accounts: readonly string[],
  movedAccounts: ReadonlySet<string>,
  endUsers: { readonly inExport: number; readonly inV2: number } = { inExport: 0, inV2: 0 },
): "write" | "done" | "end_users_missing" | { refused: string } {
  const foreign = v2Accounts.filter((id) => !movedAccounts.has(id)).length;
  const held = v2Accounts.filter((id) => movedAccounts.has(id)).length;
  if (foreign > 0) return { refused: `v2 holds ${foreign} account(s) this export does not move` };
  if (held === 0) return "write";
  if (held === movedAccounts.size) return endUsers.inExport > 0 && endUsers.inV2 === 0 ? "end_users_missing" : "done";
  return { refused: `v2 holds ${held} of the ${movedAccounts.size} accounts this export moves, which one settings import never leaves` };
}

/** What the guard writes when it stops an import, so the script can name the reason. */
export const GUARD_FAILURE = /NOT NULL constraint failed: retired_app_id\.retired_at/u;

/**
 * The first statement of a first run's import: it fails, and so aborts the
 * whole import (one transaction), when v2 holds any account but `accountIds`
 * (none, as the script writes it: settings go only into a v2 with no account).
 * So a sign-up between the script's own check and the import stops the
 * import instead of mixing with it. It writes nothing when it passes.
 */
export function accountGuardStatement(accountIds: readonly string[]): Statement {
  const others = accountIds.length === 0 ? "" : ` WHERE id NOT IN (${accountIds.map((id) => literal(id)).join(", ")})`;
  return {
    table: "mgmt_organization",
    row: "guard",
    sql: `INSERT INTO retired_app_id (id, retired_at) SELECT 'guard: v2 holds an account this export does not', NULL WHERE EXISTS (SELECT 1 FROM mgmt_organization${others});`,
  };
}

/** Retires app ids, skipping one already retired. */
export function retireStatements(ids: readonly string[], at: number): Statement[] {
  return ids.map((id) => ({ table: "retired_app_id", row: id, sql: `INSERT INTO retired_app_id (id, retired_at) VALUES (${literal(id)}, ${at}) ON CONFLICT DO NOTHING;` }));
}

/** A fresh, empty v2 database, built from v2's migrations. */
export function emptyV2Database(migrationsDir: string): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("PRAGMA foreign_keys = ON;");
  for (const file of readdirSync(migrationsDir).filter((name) => name.endsWith(".sql")).sort()) {
    db.exec(readFileSync(join(migrationsDir, file), "utf8"));
  }
  return db;
}

/** Just enough of D1 for the admin checks: `prepare().bind().first()` and `.all()`, read only. */
function d1Reader(db: DatabaseSync): D1Database {
  const statement = (sql: string, values: SQLInputValue[]) => ({
    bind: (...next: SQLInputValue[]) => statement(sql, next),
    first: async (column?: string) => {
      const row = db.prepare(sql).get(...values) as Record<string, unknown> | undefined;
      if (row === undefined) return null;
      return column === undefined ? row : row[column];
    },
    all: async () => ({ results: db.prepare(sql).all(...values), success: true, meta: {} }),
  });
  return { prepare: (sql: string) => statement(sql, []) } as unknown as D1Database;
}

/**
 * Writes the statements into a fresh v2 database, then judges every moved
 * app there. Throws when a row does not fit the v2 tables; returns the
 * report lines for apps v2's save checks would refuse.
 */
export async function checkAgainstV2(result: MigrationResult | null, statements: readonly Statement[], migrationsDir: string): Promise<ReportLine[]> {
  const db = emptyV2Database(migrationsDir);
  // The second run writes end users of apps already in v2, which this empty copy lacks.
  if (result === null) db.exec("PRAGMA foreign_keys = OFF;");
  for (const { table, row, sql } of statements) {
    try {
      db.exec(sql);
    } catch (error) {
      throw new Error(`the ${table} row ${row} does not fit v2's tables (${sqliteCode(error)})`, { cause: error });
    }
  }
  const lines: ReportLine[] = [];
  const reader = d1Reader(db);
  for (const [id, app] of result?.apps ?? []) {
    try {
      await checkAppConfig(reader, app.accountId, app.config);
    } catch (error) {
      lines.push({
        kind: "check",
        code: "app_save_refused",
        subject: `app ${id}`,
        what: `Moved as it was, but the console would refuse to save it unchanged: ${(error as Error).message}. Its calls are served by v2's rules as they stand; fix it before its next edit.`,
      });
    }
  }
  db.close();
  return lines;
}

const HEADINGS: Record<ReportLine["kind"], string> = {
  left_out: "Not moved",
  changed: "Moved, but changed",
  check: "Moved, worth a look",
};

/** Lines left out by design, which need no decision: listed last in "Read before applying". */
const ROUTINE: ReadonlySet<string> = new Set(["invitations", "people", "CLI and MCP sign-ins", "App Attest keys"]);

/** Whether a line belongs in "Read before applying": every row left out, and every line marked `first`. */
export function readFirst(line: ReportLine): boolean {
  return line.kind === "left_out" || line.first === true;
}

/** A report line as it may be shared: its fixed explanation, ids and counts, never what it is about in detail. */
export interface SafeLine {
  readonly kind: ReportLine["kind"];
  readonly code: ReportLine["code"];
  readonly explanation: string;
  readonly subject: string;
  readonly read_first: boolean;
  readonly apps?: readonly string[];
  readonly count?: number;
}

export function safeLine(line: ReportLine): SafeLine {
  return {
    kind: line.kind,
    code: line.code,
    explanation: explain(line.code),
    subject: printedSubject(line.subject),
    read_first: readFirst(line),
    ...(line.apps === undefined ? {} : { apps: [...line.apps].sort() }),
    ...(line.count === undefined ? {} : { count: line.count }),
  };
}

/** Lines grouped by code, each code once with its explanation and the subjects it is about (apps added for a widening). */
function byCode(lines: readonly ReportLine[]): { code: string; explanation: string; subjects: string[] }[] {
  const groups = new Map<string, ReportLine[]>();
  for (const line of lines) (groups.get(line.code) ?? groups.set(line.code, []).get(line.code)!).push(line);
  return [...groups]
    .sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0))
    .map(([code, group]) => ({
      code,
      explanation: explain(group[0]!.code),
      subjects: [...new Set(group.map((line) => `${printedSubject(line.subject)}${line.apps === undefined ? "" : ` (apps ${[...line.apps].sort().join(", ")})`}`))].sort(),
    }));
}

/** Where the detail behind the report is, and that it stays private. */
export const DETAILS_NOTE =
  "This report holds ids, counts and fixed explanations only, so it can be shared. What each line is about in detail (connection names, URLs, paths, models) is in details.json in the same folder. details.json is private: do not share it.";

/**
 * The report as Markdown, safe to share: what to read before applying first,
 * then the counts, then each other line, by code. Built from the same parts
 * as the printed report.
 */
export function reportMarkdown(title: string, tables: TableCounts, report: readonly ReportLine[]): string {
  const first = report.filter(readFirst);
  const bullets = (lines: readonly ReportLine[]) => byCode(lines).flatMap((group) => [`- ${group.explanation} \`${group.code}\``, `  - ${group.subjects.join(", ")}`]);
  const lines = ["# v1 to v2 migration", "", title, "", DETAILS_NOTE, "", `## Read before applying (${first.length})`, "", "Rows left out, access that widens, and changes that make an installed app fail. Decide on each before you apply the run.", ""];
  if (first.length === 0) lines.push("Nothing.");
  const decisions = first.filter((line) => !ROUTINE.has(line.subject));
  for (const kind of ["left_out", "changed", "check"] as const) {
    const matching = decisions.filter((line) => line.kind === kind);
    if (matching.length > 0) lines.push(`### ${HEADINGS[kind]} (${matching.length})`, "", ...bullets(matching), "");
  }
  const routine = first.filter((line) => ROUTINE.has(line.subject));
  if (routine.length > 0) lines.push(`### Routine, no action (${routine.length})`, "", ...bullets(routine), "");
  lines.push("", "## Rows", "", "| Table | Rows |", "| --- | --- |");
  for (const [table, count] of tables) lines.push(`| ${table} | ${count} |`);
  for (const kind of ["changed", "check"] as const) {
    const matching = report.filter((line) => line.kind === kind && !readFirst(line));
    lines.push("", `## ${HEADINGS[kind]} (${matching.length})`, "");
    if (matching.length === 0) lines.push("Nothing.");
    lines.push(...bullets(matching));
  }
  return `${lines.join("\n")}\n`;
}

/** The report as JSON, safe to share. */
export function reportJson(ranAt: Date, run: string, tables: TableCounts, report: readonly ReportLine[]): string {
  return `${JSON.stringify({ ran_at: ranAt.toISOString(), run, rows: Object.fromEntries(tables), lines: report.map(safeLine) }, null, 2)}\n`;
}

/** The detail behind each line, for the owner to act on: private, never printed or shared. */
export function detailsJson(ranAt: Date, report: readonly ReportLine[]): string {
  return `${JSON.stringify({ ran_at: ranAt.toISOString(), private: true, lines: report.map((line) => ({ kind: line.kind, code: line.code, subject: line.subject, what: line.what, ...(line.details === undefined ? {} : { details: line.details }), ...(line.apps === undefined ? {} : { apps: line.apps }) })) }, null, 2)}\n`;
}

/**
 * A fresh ledger, as a ledger object starts (`src/do/AccountLedger.ts`): its
 * bookkeeping table and every schema version, rollup trigger included. Here
 * in memory, so each import batch is tried before anything is sent.
 */
export function emptyLedgerDatabase(): DatabaseSync {
  const db = new DatabaseSync(":memory:");
  db.exec("CREATE TABLE IF NOT EXISTS ledger_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)");
  for (const version of LEDGER_SCHEMA) for (const statement of version) db.exec(statement);
  return db;
}

/**
 * Runs one import batch on a ledger database in one transaction, as the
 * ledger object runs it (`query` with a transaction), and says how many rows
 * of each kind were really written. Throws, writing nothing, on a row the
 * ledger refuses.
 */
export function importLocally(db: DatabaseSync, batch: LedgerImport): Record<ImportedKind, number> {
  const { statements, kinds } = importStatements(batch);
  const changes: number[] = [];
  db.exec("BEGIN");
  try {
    for (const statement of statements) changes.push(Number(db.prepare(statement.sql).run(...(statement.params as SQLInputValue[])).changes));
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    // The statement's number and a fixed code: SQLite's own words can quote a value.
    throw new Error(`a ledger row of account ${batch.accountId} does not fit (statement ${changes.length + 1} of the batch, ${sqliteCode(error)})`, { cause: error });
  }
  return importedCounts(kinds, changes);
}

/** A subject as printed: a connection by its id, never its name (`connection <slug> (<id>) of account <id>`). */
export function printedSubject(subject: string): string {
  const connection = /^connection .* \(([^()\s]+)\) of account (\S+)$/u.exec(subject);
  return connection === null ? subject : `connection ${connection[1]} of account ${connection[2]}`;
}

/** The counts the printed report gives, table by table. */
export type TableCounts = readonly (readonly [table: string, rows: number | string])[];

/**
 * The report as printed: counts per table, then every line by kind, each as
 * its subject (ids only) and the plain explanation of its code. It names no
 * setting, path, URL, model or key: what each line is about in detail is in
 * `report.md`, in the run's private folder.
 */
export function printedReport(title: string, tables: TableCounts, report: readonly ReportLine[]): string {
  const first = report.filter(readFirst);
  const lines = [title, "", "Rows:"];
  const width = Math.max(...tables.map(([table]) => table.length), 5);
  for (const [table, rows] of tables) lines.push(`  ${table.padEnd(width)}  ${rows}`);
  const section = (heading: string, matching: readonly ReportLine[]) => {
    lines.push("", `${heading} (${matching.length}):`);
    if (matching.length === 0) lines.push("  Nothing.");
    for (const group of byCode(matching)) lines.push(`  - ${group.explanation} [${group.code}]`, `    ${group.subjects.join(", ")}`);
  };
  section("Needs your attention", first);
  section("Moved, but changed", report.filter((line) => !readFirst(line) && line.kind === "changed"));
  section("Moved, worth a look", report.filter((line) => !readFirst(line) && line.kind === "check"));
  return `${lines.join("\n")}\n`;
}
