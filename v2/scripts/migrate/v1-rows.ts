/**
 * The v1 rows the migration reads, as a v1 database export holds them, and
 * the one place they are read from that export: settings whole, history a
 * page at a time (`pages`).
 *
 * A v1 export is what `wrangler d1 export` writes: SQL that creates every table
 * and inserts every row. It is read a piece at a time into a SQLite database
 * (`node:sqlite`) in a private temporary folder, so an export larger than
 * memory still loads, and read from there with plain SELECTs. The script needs
 * no access to v1 at all.
 */
import { createReadStream, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DatabaseSync } from "node:sqlite";

type Text = string;
type Nullable<T> = T | null;

export interface V1User {
  id: Text;
  name: Text;
  email: Nullable<Text>;
  kind: Text;
  email_verified: number;
  image: Nullable<Text>;
  created_at: number;
  updated_at: number;
}

export interface V1Login {
  id: Text;
  account_id: Text;
  provider_id: Text;
  user_id: Text;
  password: Nullable<Text>;
  created_at: number;
  updated_at: number;
}

/** A console sign-in. Its token is a live credential: it is written only to the private settings file. */
export interface V1Session {
  id: Text;
  expires_at: number;
  token: Text;
  created_at: number;
  updated_at: number;
  ip_address: Nullable<Text>;
  user_agent: Nullable<Text>;
  user_id: Text;
}

export interface V1Account {
  id: Text;
  name: Text;
  expires_at: Nullable<Text>;
  created_by_user_id: Text;
  created_at: Text;
  updated_at: Text;
}

export interface V1Member {
  id: Text;
  organization_id: Text;
  user_id: Text;
  role: Text;
  status: Text;
  joined_at: Text;
  last_active_at: Nullable<Text>;
}

export interface V1Invitation {
  id: Text;
  organization_id: Text;
  email: Text;
  role: Text;
  token_hash: Text;
  invited_by_user_id: Nullable<Text>;
  created_at: Text;
  expires_at: Text;
  response: Nullable<Text>;
  responded_at: Nullable<Text>;
  responded_by_user_id: Nullable<Text>;
}

export interface V1ManagementKey {
  id: Text;
  user_id: Text;
  organization_id: Text;
  name: Text;
  token_hash: Text;
  token_hint: Text;
  enabled: number;
  expires_at: Nullable<number>;
  created_at: number;
  revoked_at: Nullable<number>;
  source: Text;
  label: Nullable<Text>;
  grant: Text;
  client_id: Nullable<Text>;
  resource: Nullable<Text>;
  credential_type: Text;
}

export interface V1App {
  id: Text;
  organization_id: Text;
  name: Text;
  config_json: Text;
  status: Text;
  created_at: Text;
  updated_at: Text;
}

export interface V1AppKey {
  id: Text;
  app_id: Text;
  name: Text;
  key_hash: Text;
  key_prefix: Text;
  status: Text;
  created_at: Text;
  last_used_at: Nullable<Text>;
}

export interface V1AttestKey {
  app_id: Text;
  key_id: Text;
  public_key: Text;
  environment: Text;
  user_id: Nullable<Text>;
  created_at: Text;
  last_seen_at: Text;
}

export interface V1Provider {
  id: Text;
  organization_id: Text;
  type: Text;
  slug: Text;
  name: Text;
  secret_blob: Nullable<Text>;
  secret_hint: Nullable<Text>;
  provider_gateway_id: Nullable<Text>;
  base_url: Nullable<Text>;
  gateway_route_json: Nullable<Text>;
  pricing_json: Nullable<Text>;
  status: Text;
  created_by: Text;
  created_at: Text;
  updated_at: Text;
}

export interface V1Gateway {
  id: Text;
  organization_id: Text;
  type: Text;
  name: Text;
  config_json: Text;
  secret_blob: Text;
  secret_hint: Text;
  status: Text;
}

/** One v1 usage event: one upstream attempt (`app_usage_event`). */
export interface V1UsageEvent {
  event_id: Text;
  app_id: Text;
  organization_id: Text;
  user_id: Nullable<Text>;
  api_key_id: Nullable<Text>;
  install_id: Nullable<Text>;
  apple_account_id: Nullable<Text>;
  provider_type: Text;
  provider_id: Nullable<Text>;
  provider_slug: Nullable<Text>;
  model: Text;
  route: Text;
  endpoint_slug: Nullable<Text>;
  input_tokens: number;
  cached_input_tokens: number;
  cache_write_tokens: number;
  output_tokens: number;
  modality_tokens: Nullable<Text>;
  token_variants: Nullable<Text>;
  service_mode: Nullable<Text>;
  cost_usd: number;
  cost_source: Nullable<Text>;
  app_version: Nullable<Text>;
  auth_method: Nullable<Text>;
  status: Text;
  error: Nullable<Text>;
  client_aborted: Nullable<number>;
  latency_ms: Nullable<number>;
  client_trace_id: Nullable<Text>;
  created_at: Text;
}

/** One sampled v1 refusal (`app_rejection_event`). */
export interface V1RejectionEvent {
  event_id: Text;
  app_id: Text;
  user_id: Nullable<Text>;
  api_key_id: Nullable<Text>;
  install_id: Nullable<Text>;
  reason: Text;
  scope: Nullable<Text>;
  provider_slug: Nullable<Text>;
  model: Nullable<Text>;
  route: Nullable<Text>;
  endpoint_slug: Nullable<Text>;
  app_version: Nullable<Text>;
  auth_method: Nullable<Text>;
  latency_ms: Nullable<number>;
  created_at: Text;
}

/** One v1 sign-in attempt (`app_auth_event`). */
export interface V1AuthEvent {
  event_id: Text;
  app_id: Text;
  user_id: Nullable<Text>;
  event: Text;
  auth_method: Nullable<Text>;
  outcome: Text;
  reason: Nullable<Text>;
  app_version: Nullable<Text>;
  client_sdk: Nullable<Text>;
  network_asn: Nullable<number>;
  network_name: Nullable<Text>;
  latency_ms: Nullable<number>;
  claim_delay_ms: Nullable<number>;
  created_at: Text;
}

/** One v1 end user of an app (`app_user`). */
export interface V1EndUser {
  app_id: Text;
  id: Text;
  status: Text;
  created_at: Text;
  last_seen_at: Nullable<Text>;
  claim_pending_since: Nullable<Text>;
}

/** Everything the settings half moves, read from one v1 export. */
export interface V1Settings {
  users: V1User[];
  logins: V1Login[];
  /** Console sign-ins, so people stay signed in across the switch. */
  sessions: V1Session[];
  accounts: V1Account[];
  members: V1Member[];
  invitations: V1Invitation[];
  managementKeys: V1ManagementKey[];
  apps: V1App[];
  appKeys: V1AppKey[];
  attestKeys: V1AttestKey[];
  providers: V1Provider[];
  gateways: V1Gateway[];
  /** App ids v1 still names in its history, though the app is gone: never given out again in v2. */
  historyAppIds: string[];
  /** Accounts v1 marked activated (`account_activation`), whatever their owners' addresses. */
  activatedAccountIds: string[];
  /** Per app, the `slug/path` routes its usage shows it called, as v1 recorded them. */
  usageRoutes: Record<string, string[]>;
}

/** The tables whose rows name app ids, for the ids of deleted apps. */
const HISTORY_TABLES = ["app_usage_event", "app_usage_rollup", "app_rejection_event", "app_auth_event"] as const;

function tableExists(db: DatabaseSync, name: string): boolean {
  return db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined;
}

/**
 * The v1 tables a whole export always has. One missing means the export is
 * cut short or of something else: the run stops rather than read it as empty.
 */
export const REQUIRED_TABLES = [
  "mgmt_user",
  "mgmt_user_account",
  "mgmt_organization",
  "mgmt_organization_user",
  "mgmt_organization_invitation",
  "mgmt_api_key",
  "app",
  "app_api_key",
  "app_attest_key",
  "app_user",
  "provider",
  "provider_gateway",
  "account_activation",
  "app_usage_event",
] as const;

/** Tables read only for the ids of deleted apps: an export of a v1 that never had them is still whole. */
export const OPTIONAL_TABLES = ["app_usage_rollup", "app_rejection_event", "app_auth_event"] as const;

/**
 * Every row of a table, each text value whole. node:sqlite on Node 22 cuts a
 * text value at its first NUL byte when it reads it, so a value holding one
 * is read as hex as well, and decoded here.
 */
function rows<T>(db: DatabaseSync, table: string): T[] {
  return selectRows<T>(db, table, "", []);
}

/** The rows of a table that `tail` (a WHERE, ORDER and LIMIT, or nothing) picks, read as `rows` reads them. */
function selectRows<T>(db: DatabaseSync, table: string, tail: string, params: readonly (string | number)[]): T[] {
  if (!tableExists(db, table)) return [];
  const columns = (db.prepare(`PRAGMA table_info("${table}")`).all() as { name: string }[]).map((column) => column.name);
  const quoted = (name: string) => `"${name.replaceAll('"', '""')}"`;
  const withNul = (name: string) => `CASE WHEN typeof(${quoted(name)}) = 'text' AND instr(CAST(${quoted(name)} AS BLOB), X'00') > 0 THEN hex(${quoted(name)}) END`;
  const read = db
    .prepare(`SELECT rowid AS "row_key", ${columns.map((name, index) => `${quoted(name)}, ${withNul(name)} AS "nul_hex_${index}"`).join(", ")} FROM ${quoted(table)} ${tail}`)
    .all(...params) as Record<string, unknown>[];
  return read.map((raw) => {
    const row: Record<string, unknown> = {};
    columns.forEach((name, index) => {
      const hex = raw[`nul_hex_${index}`];
      row[name] = typeof hex === "string" ? Buffer.from(hex, "hex").toString("utf8") : raw[name];
    });
    // The read position, for `pages`; not a column of the table.
    Object.defineProperty(row, ROW_KEY, { value: raw.row_key, enumerable: false });
    return row as T;
  });
}

const ROW_KEY = Symbol("rowid");

/**
 * Every row of a table, a page at a time, in the order SQLite stored them:
 * history tables can be larger than memory. A table the export lacks has none.
 */
export function* pages<T>(db: DatabaseSync, table: string, size = 2_000): Generator<T[]> {
  let after = -Infinity;
  for (;;) {
    const page = selectRows<T>(db, table, "WHERE rowid > ? ORDER BY rowid LIMIT ?", [after === -Infinity ? Number.MIN_SAFE_INTEGER : after, size]);
    if (page.length === 0) return;
    yield page;
    after = (page.at(-1) as Record<symbol, number>)[ROW_KEY]!;
  }
}

/** How many rows a table holds; 0 when the export lacks it. */
export function rowCount(db: DatabaseSync, table: string): number {
  return tableExists(db, table) ? (db.prepare(`SELECT COUNT(*) AS n FROM "${table}"`).get() as { n: number }).n : 0;
}

/** Reads every settings row from a v1 database. Throws when a required table is missing. */
export function readV1Settings(db: DatabaseSync): V1Settings {
  const missing = REQUIRED_TABLES.filter((table) => !tableExists(db, table));
  if (missing.length > 0) throw new Error(`the export has no ${missing.join(", ")} table${missing.length === 1 ? "" : "s"}: it is not a whole v1 export`);
  const historyAppIds = new Set<string>();
  for (const table of HISTORY_TABLES) {
    if (!tableExists(db, table)) continue;
    for (const row of db.prepare(`SELECT DISTINCT app_id FROM ${table}`).all() as { app_id: string | null }[]) {
      if (typeof row.app_id === "string" && row.app_id !== "") historyAppIds.add(row.app_id);
    }
  }
  const usageRoutes: Record<string, string[]> = {};
  for (const row of db.prepare("SELECT DISTINCT app_id, route FROM app_usage_event WHERE route IS NOT NULL ORDER BY route").all() as { app_id: string; route: string | null }[]) {
    if (row.route !== null) (usageRoutes[row.app_id] ??= []).push(row.route);
  }
  return {
    users: rows(db, "mgmt_user"),
    logins: rows(db, "mgmt_user_account"),
    sessions: rows(db, "mgmt_user_session"),
    accounts: rows(db, "mgmt_organization"),
    members: rows(db, "mgmt_organization_user"),
    invitations: rows(db, "mgmt_organization_invitation"),
    managementKeys: rows(db, "mgmt_api_key"),
    apps: rows(db, "app"),
    appKeys: rows(db, "app_api_key"),
    attestKeys: rows(db, "app_attest_key"),
    providers: rows(db, "provider"),
    gateways: rows(db, "provider_gateway"),
    historyAppIds: [...historyAppIds].sort(),
    activatedAccountIds: rows<{ organization_id: string }>(db, "account_activation").map((row) => row.organization_id),
    usageRoutes,
  };
}

/**
 * Splits SQL text into whole statements, a piece at a time, with one scanner.
 * A `;` ends a statement only:
 * - outside a quoted string or name (`'…'`, `"…"`, `` `…` ``, `[…]`; a
 *   doubled quote stays inside);
 * - outside a comment (`-- …` to the end of the line, `/* … *\/`);
 * - and, in a `CREATE TRIGGER`, only after the `END` that closes its `BEGIN`
 *   (a `CASE … END` inside counts as a pair of its own).
 * Comments stay in the statement, which SQLite skips. node:sqlite has no
 * statement-completeness check to lean on.
 */
export class StatementSplitter {
  private pending = "";
  /** What the scan is inside: a closing quote character, `--`, `/*`, or nothing. */
  private inside: string | null = null;
  /** Where scanning resumes in `pending`. */
  private scanned = 0;
  /** The current statement's first words, upper-cased, up to four. */
  private head: string[] = [];
  /** Inside a trigger: how many `BEGIN` and `CASE` are open. */
  private depth = 0;

  /** The statements `chunk` completes. */
  push(chunk: string): string[] {
    this.pending += chunk;
    const done: string[] = [];
    let start = 0;
    let at = this.scanned;
    scan: for (; at < this.pending.length; at += 1) {
      const char = this.pending[at]!;
      const next = this.pending[at + 1];
      if (this.inside === "--") {
        if (char === "\n") this.inside = null;
        continue;
      }
      if (this.inside === "/*") {
        if (char === "*") {
          if (next === undefined) break;
          if (next === "/") {
            this.inside = null;
            at += 1;
          }
        }
        continue;
      }
      if (this.inside !== null) {
        if (char === this.inside) this.inside = null;
        continue;
      }
      if (char === "'" || char === '"' || char === "`") {
        this.inside = char;
      } else if (char === "[") {
        this.inside = "]";
      } else if (char === "-" || char === "/") {
        // A comment opener may be cut between two pieces: wait for the next.
        if (next === undefined) break;
        if (char === "-" && next === "-") this.inside = "--";
        else if (char === "/" && next === "*") this.inside = "/*";
        if (this.inside !== null) at += 1;
      } else if (/[A-Za-z_]/u.test(char)) {
        let stop = at;
        while (stop < this.pending.length && /[A-Za-z0-9_$]/u.test(this.pending[stop]!)) stop += 1;
        // A word may be cut between two pieces: read it whole next time.
        if (stop === this.pending.length) break scan;
        this.word(this.pending.slice(at, stop).toUpperCase());
        at = stop - 1;
      } else if (char === ";") {
        if (this.inTrigger() && this.depth > 0) continue;
        done.push(this.pending.slice(start, at + 1));
        start = at + 1;
        this.head = [];
        this.depth = 0;
      }
    }
    this.pending = this.pending.slice(start);
    this.scanned = at - start;
    return done;
  }

  /** What is left once the text has ended: nothing but blanks and comments in a whole export. */
  rest(): string {
    return this.pending.replace(/--[^\n]*(\n|$)/gu, "").replace(/\/\*[\s\S]*?\*\//gu, "").trim();
  }

  private inTrigger(): boolean {
    const [first, second, third] = this.head;
    return first === "CREATE" && (second === "TRIGGER" || ((second === "TEMP" || second === "TEMPORARY") && third === "TRIGGER"));
  }

  private word(word: string): void {
    if (this.head.length < 4) this.head.push(word);
    if (!this.inTrigger()) return;
    if (word === "BEGIN" || word === "CASE") this.depth += 1;
    else if (word === "END" && this.depth > 0) this.depth -= 1;
  }
}

/** How many statements are run at once while loading. */
const BATCH = 500;

/**
 * Loads an export's text into `db` as it arrives, in one transaction. Foreign
 * keys are not enforced: an export writes each table's rows right after the
 * table, so a row can come before the table it refers to.
 */
class ExportLoader {
  private readonly db: DatabaseSync;
  private readonly splitter = new StatementSplitter();
  private batch: string[] = [];

  constructor(db: DatabaseSync) {
    this.db = db;
    db.exec("BEGIN");
  }

  push(chunk: string): void {
    for (const statement of this.splitter.push(chunk)) {
      this.batch.push(statement);
      if (this.batch.length >= BATCH) this.flush();
    }
  }

  finish(): void {
    this.flush();
    if (this.splitter.rest() !== "") throw new Error("the export ends inside a statement: it is cut short");
    this.db.exec("COMMIT");
  }

  private flush(): void {
    if (this.batch.length > 0) this.db.exec(this.batch.join("\n"));
    this.batch = [];
  }
}

/** A v1 export held as text, loaded into a fresh in-memory database (for tests and small exports). */
export function loadV1Export(sql: string): DatabaseSync {
  const db = new DatabaseSync(":memory:", { enableForeignKeyConstraints: false });
  const loader = new ExportLoader(db);
  loader.push(sql);
  loader.finish();
  return db;
}

/**
 * A v1 export file, read a piece at a time into a database in a new private
 * temporary folder. `close` deletes the folder: the database holds the same
 * secrets as the export. While it loads, SIGINT and SIGTERM delete it and
 * exit; once it is loaded, the caller handles them and calls `close`.
 */
export async function openV1Export(path: string): Promise<{ db: DatabaseSync; close: () => void }> {
  // The handlers come first, so no moment exists where the folder holds the export's secrets and an interrupt would leave it.
  let folder: string | undefined;
  let db: DatabaseSync | undefined;
  const close = (): void => {
    process.off("SIGINT", interrupted);
    process.off("SIGTERM", interrupted);
    if (db?.isOpen === true) db.close();
    if (folder !== undefined) rmSync(folder, { recursive: true, force: true });
  };
  function interrupted(): void {
    close();
    process.exit(130);
  }
  process.once("SIGINT", interrupted);
  process.once("SIGTERM", interrupted);
  folder = mkdtempSync(join(tmpdir(), "agw-v1-export-"));
  db = new DatabaseSync(join(folder, "v1.sqlite"), { enableForeignKeyConstraints: false });
  try {
    const loader = new ExportLoader(db!);
    for await (const chunk of createReadStream(path, { encoding: "utf8", highWaterMark: 1 << 20 })) loader.push(chunk as string);
    loader.finish();
    // Loaded: from here the caller's own interrupt handling runs, and calls `close` when it ends.
    process.off("SIGINT", interrupted);
    process.off("SIGTERM", interrupted);
    return { db: db!, close };
  } catch (error) {
    close();
    throw error;
  }
}
