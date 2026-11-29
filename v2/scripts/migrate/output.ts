/**
 * What a migration run writes, and the checks it runs before writing it.
 *
 * - The rows as SQL INSERT statements, one per row, for
 *   `wrangler d1 execute --file`. Plain INSERTs: a row that already exists
 *   stops the import instead of being overwritten, so the target must be an
 *   empty v2 database. A text value holding a NUL byte is written as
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
      throw new Error(`the ${table} row ${row} does not fit v2's tables (${(error as Error).message})`, { cause: error });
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

/** The report as Markdown: what to read before applying first, then the counts, then each other line by kind and subject. */
export function reportMarkdown(rows: V2Rows, report: readonly ReportLine[], moment: Date, history: TableCounts = []): string {
  const sorted = (lines: readonly ReportLine[]) => [...lines].sort((a, b) => a.subject.localeCompare(b.subject));
  const bullet = (line: ReportLine) => `- **${line.subject}:** ${line.what}`;
  const first = report.filter(readFirst);
  const lines = [
    "# v1 to v2 migration",
    "",
    `Run at ${moment.toISOString()}.`,
    "",
    `## Read before applying (${first.length})`,
    "",
    "Rows left out, access that widens, and changes that make an installed app fail. Decide on each before you apply the run.",
    "",
  ];
  if (first.length === 0) lines.push("Nothing.");
  const decisions = first.filter((line) => !ROUTINE.has(line.subject));
  for (const kind of ["left_out", "changed", "check"] as const) {
    const matching = sorted(decisions.filter((line) => line.kind === kind));
    if (matching.length === 0) continue;
    lines.push(`### ${HEADINGS[kind]} (${matching.length})`, "", ...matching.map(bullet), "");
  }
  const routine = sorted(first.filter((line) => ROUTINE.has(line.subject)));
  if (routine.length > 0) lines.push(`### Routine, no action (${routine.length})`, "", ...routine.map(bullet), "");
  lines.push("", "## Rows written", "", "| Table | Rows |", "| --- | --- |");
  for (const table of TABLE_ORDER) lines.push(`| ${table} | ${rows[table].length} |`);
  for (const [table, count] of history) lines.push(`| ${table} | ${count} |`);
  for (const kind of ["changed", "check"] as const) {
    const matching = sorted(report.filter((line) => line.kind === kind && !readFirst(line)));
    lines.push("", `## ${HEADINGS[kind]} (${matching.length})`, "");
    if (matching.length === 0) lines.push("Nothing.");
    lines.push(...matching.map(bullet));
  }
  return `${lines.join("\n")}\n`;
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
export function importLocally(db: DatabaseSync, batch: LedgerImport, now: number): Record<ImportedKind, number> {
  const { statements, kinds } = importStatements(batch, now);
  const changes: number[] = [];
  db.exec("BEGIN");
  try {
    for (const statement of statements) changes.push(Number(db.prepare(statement.sql).run(...(statement.params as SQLInputValue[])).changes));
    db.exec("COMMIT");
  } catch (error) {
    db.exec("ROLLBACK");
    throw error;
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
    const byCode = new Map<string, ReportLine[]>();
    for (const line of matching) (byCode.get(line.code) ?? byCode.set(line.code, []).get(line.code)!).push(line);
    for (const [code, group] of [...byCode].sort(([x], [y]) => (x < y ? -1 : x > y ? 1 : 0))) {
      const subjects = [...new Set(group.map((line) => printedSubject(line.subject)))].sort();
      lines.push(`  - ${explain(group[0]!.code)} [${code}]`, `    ${subjects.join(", ")}`);
    }
  };
  section("Needs your attention", first);
  section("Moved, but changed", report.filter((line) => !readFirst(line) && line.kind === "changed"));
  section("Moved, worth a look", report.filter((line) => !readFirst(line) && line.kind === "check"));
  return `${lines.join("\n")}\n`;
}
