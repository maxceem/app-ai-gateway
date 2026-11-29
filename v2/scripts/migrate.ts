/**
 * The v1-to-v2 migration (plan section 9.1). It reads a v1 database export
 * and moves what fits into a v2 deployment: settings once, at release, and
 * history (end users, usage, events, stored conversations) at release and
 * once more when v1 shuts down. It runs on the operator's machine, never
 * inside the gateway.
 *
 *   node --experimental-strip-types scripts/migrate.ts --from <v1 export.sql> \
 *     [--run first|second] (--dry-run | --out <folder> [--apply [--yes]]) \
 *     [--v1-vault <file> --v2-vault <file>] [-c <v2 config>] \
 *     [--v1-bucket <name> | --no-conversations]
 *
 * - `--from` is what `wrangler d1 export` writes for v1's database: the
 *   input of both halves, so v1 is read once, as one snapshot, and the
 *   script needs no access to v1 at all. It is read a piece at a time, so
 *   its size is not limited by memory.
 * - `--run first` (the default) moves the settings and the history. It needs
 *   `--v1-vault` and `--v2-vault`: each a file in the format of `.dev.vars`
 *   with that deployment's vault settings. Provider keys and gateway tokens
 *   are opened with v1's and sealed with v2's, in memory only. Neither file
 *   is printed or copied. Every moved account starts with split keys off.
 *   Its settings and end users are one import, written only into a v2 that
 *   holds no account. A first run that stopped is run again the same way,
 *   from the same export: when v2 already holds every account this export
 *   moves, the settings landed whole, so they are skipped (nothing deleted
 *   in v2 since comes back) and the history goes on. Anything in between is
 *   refused.
 * - `--run second`, when v1 shuts down, adds only history: rows keep their
 *   ids and are skipped where v2 has them, and no setting is written, so
 *   nothing set in v2 since is overwritten. It reads v2's accounts, apps and
 *   connections (read only) with `-c`, even in a dry run.
 * - Both runs skip charges older than 89 days, counted from when the script
 *   starts: v2 deletes charges at 90 days, and one it deleted during the run
 *   would be counted twice. They are counted in the report.
 * - `--dry-run` writes nothing anywhere. It prints the report: rows per
 *   table, what is left out or changed and why, and what needs a decision.
 * - `--out` without `--apply` writes the run's files and nothing else, each
 *   to a new file only this user can read, then renamed into place:
 *   - `settings.sql` (first run: settings and end users, one import; it holds
 *     sealed keys, password hashes and key hashes) or `end-users.sql`
 *     (second run);
 *   - `report.md` and `report.json`: ids, counts and fixed explanations only,
 *     safe to share;
 *   - `details.json`: what each line is about (connection names, URLs,
 *     paths, models), for the owner to act on. It is private.
 * - `--apply` writes the run into the v2 deployment `-c` names. It names the
 *   Worker and the database first and asks; `--yes` answers for a run with
 *   no terminal. It deploys an import Worker beside the v2 Worker for the
 *   run (`./migrate/import-worker.ts`), then writes the D1 file as one
 *   import, the ledger history and the stored conversations, and deletes the
 *   import Worker whatever ends the run, an interrupt included. A delete it
 *   cannot confirm fails the run. `--v1-bucket` names v1's conversation
 *   bucket, which must not be v2's; `--no-conversations` copies none, on
 *   purpose. One of the two is required. A run that lasts past the second
 *   UTC midnight since it started stops: run it again, and it takes a new
 *   charge cutoff. Every Wrangler call runs with `--env ""`, and writes no
 *   log or output file. The v2 config must name its `DB` binding's database
 *   and id.
 * - `--end-users-only`, with a first run's `--apply`: writes only the first
 *   run's end users, each skipped where v2 has it. For a v2 whose settings
 *   were imported alone (the step 8 script wrote no end users), which the
 *   first run refuses to finish until its end users are there.
 *
 * Before anything is written, every D1 row goes into a fresh v2 database
 * built from v2's migrations, and every ledger row into a fresh ledger, so a
 * row that does not fit stops the run here, not halfway. A key that does not
 * open is its row's problem, and a line in the report; a vault that cannot
 * be reached stops the run, and nothing is written.
 *
 * The terminal shows only the safe report. Running it on production (the
 * owner's call, rehearsed first on a copy):
 *
 * 1. Export v1's database, from a v1 checkout:
 *
 *      node scripts/wrangler.mjs --profile <name> d1 export DB --remote --output v1-export.sql
 *
 *    The export holds every secret v1 has. Provider keys and gateway tokens
 *    are sealed, and passwords and keys are hashes, but console session
 *    tokens and Google's sign-in tokens are in plain text. Keep it, the
 *    vault files and `--out` in a folder only you can read, and delete all of
 *    them once the run is done. While it runs, the script keeps a copy of
 *    the export in a private temporary folder, and deletes it when it ends,
 *    stops, or is interrupted.
 * 2. Write the two vault files, each with `SECRET_VAULT_MODE` and that mode's
 *    names, copied from the deployment's own secrets:
 *    - `local`: `SECRET_VAULT_LOCAL_KEK_V1`, every other
 *      `SECRET_VAULT_LOCAL_KEK_V<n>` the deployment has, and
 *      `SECRET_VAULT_LOCAL_KEK_CURRENT_VERSION` when it is not 1;
 *    - `kms`: `SECRET_VAULT_KMS_URL` and `SECRET_VAULT_KMS_TOKEN`.
 *    In `kms` mode the script calls both cf-kms services, v1's to open and
 *    v2's to seal, once per key and token.
 * 3. Run it with `--dry-run`, then with `--out`, as often as needed.
 * 4. Read `report.md`, starting with "Read before applying", and
 *    `details.json` for what each line is about. Fix what can be fixed in v1
 *    first, and run it again.
 * 5. Run it with `--out <folder> --apply -c <v2 config> --v1-bucket <name>`.
 *    v2's database holds v2's migrations and no account. If it stops, run
 *    the same command again.
 * 6. When v1 shuts down, at least 5 minutes after its last request (v1
 *    writes stored conversations within 5 minutes), export again and run it
 *    with `--run second`, the same way.
 * 7. To undo a finished first run, restore the database to a time before it
 *    with D1 Time Travel (`wrangler d1 time-travel restore`), or start again
 *    from a new, empty deployment.
 */
import { mkdirSync, renameSync, rmSync, writeFileSync } from "node:fs";
import { randomBytes } from "node:crypto";
import { dirname, join, resolve } from "node:path";
import { createInterface } from "node:readline/promises";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type { ImportedKind } from "../src/ledger/import.ts";
import { applySqlFile, CutoffExpired, Interrupted, readV2Config, readV2Target, targetNames, v2AccountIds, v2EndUsersFound, v2ConversationBucket, withImportWorker, type V2Config } from "./migrate/apply.ts";
import { cutoffSafeUntil, planHistory, type HistoryTarget, type Run } from "./migrate/history.ts";
import {
  accountGuardStatement,
  checkAgainstV2,
  detailsJson,
  emptyLedgerDatabase,
  endUserStatements,
  firstRunSettings,
  GUARD_FAILURE,
  importLocally,
  insertStatements,
  printedReport,
  readFirst,
  reportJson,
  reportMarkdown,
  retireStatements,
  sqliteCode,
  type Statement,
  type TableCounts,
} from "./migrate/output.ts";
import { migrateSettings, TABLE_ORDER, type MigrationResult, type ReportLine } from "./migrate/settings.ts";
import { openV1Export, readV1Settings } from "./migrate/v1-rows.ts";
import { readVaultFile, vaultResealer } from "./migrate/vault.ts";

const USAGE = `usage: migrate.ts --from <v1 export.sql> [--run first|second] (--dry-run | --out <folder> [--apply [--yes]])
       [--v1-vault <file> --v2-vault <file>] [-c <v2 config>] [--v1-bucket <name> | --no-conversations]`;

/** The v2 folder, where the migrations are. */
const V2_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
/** The folder the command was run in (`pnpm run` moves to the package's own; `INIT_CWD` keeps the caller's). */
const CALLER_DIR = process.env.INIT_CWD ?? process.cwd();

/** A message as printed: a connection by its id, never its name. */
function printable(message: string): string {
  return message.replace(/connection \S+ \(([^()\s]+)\) of account /gu, "connection $1 of account ");
}

/**
 * An error as printed: this script's own text, or a fixed code for what is
 * not, so SQLite's or a parser's words, which can quote a value, never are.
 */
function fixedMessage(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === "ERR_SQLITE_ERROR") return `SQLite refused a statement (${sqliteCode(error)})`;
  // A file error, without the path or value given.
  if (typeof code === "string" && /^E[A-Z]+$/u.test(code)) return `a file given cannot be read (${code})`;
  if (error instanceof SyntaxError) return "an answer could not be read as JSON";
  if (error instanceof TypeError || error instanceof RangeError) return `an unexpected error (${error.name})`;
  return printable(error instanceof Error ? error.message : "an unexpected error");
}

function stop(message: string): never {
  console.error(printable(message));
  process.exit(1);
}

let values: Record<string, string | boolean | undefined>;
try {
  ({ values } = parseArgs({
    args: process.argv.slice(2).filter((arg) => arg !== "--"),
    options: {
      from: { type: "string" },
      run: { type: "string" },
      out: { type: "string" },
      "dry-run": { type: "boolean" },
      apply: { type: "boolean" },
      yes: { type: "boolean" },
      "v1-vault": { type: "string" },
      "v2-vault": { type: "string" },
      config: { type: "string", short: "c" },
      "v1-bucket": { type: "string" },
      "no-conversations": { type: "boolean" },
      "end-users-only": { type: "boolean" },
    },
    strict: true,
  }) as { values: Record<string, string | boolean | undefined> });
} catch {
  // Not the parser's words, which repeat what was given.
  stop(`The arguments are not right.\n${USAGE}`);
}
const text = (name: string) => (typeof values[name] === "string" ? (values[name] as string) : undefined);
const path = (value: string) => resolve(CALLER_DIR, value);
const from = text("from");
const out = text("out");
const dryRun = values["dry-run"] === true;
const apply = values.apply === true;
const configPath = text("config") === undefined ? undefined : path(text("config")!);
const v1Bucket = text("v1-bucket") ?? null;
const noConversations = values["no-conversations"] === true;
const endUsersOnly = values["end-users-only"] === true;
const run = (text("run") ?? "first") as Run;
if (from === undefined || (run !== "first" && run !== "second")) stop(USAGE);
if (dryRun === (out !== undefined)) stop(`Give either --dry-run or --out.\n${USAGE}`);
if (dryRun && apply) stop("--dry-run writes nothing, so it cannot --apply.");
if ((apply || run === "second") && configPath === undefined) stop(`${apply ? "--apply" : "--run second"} needs -c, the v2 deployment's Wrangler config.`);
if (endUsersOnly && (!apply || text("run") === "second")) stop("--end-users-only writes a first run's end users into v2: it goes with --apply, and not with --run second.");
if (apply && !endUsersOnly && (v1Bucket === null) === !noConversations) stop("--apply needs --v1-bucket <name> to copy stored conversations, or --no-conversations to copy none on purpose (not both).");
if (run === "first" && (text("v1-vault") === undefined || text("v2-vault") === undefined)) stop(`--run first moves provider keys: it needs --v1-vault and --v2-vault.\n${USAGE}`);
// One moment for the whole run, fixed now: the charge cutoff never moves during it.
const now = new Date();

let reseal;
if (run === "first") {
  try {
    reseal = vaultResealer(readVaultFile(path(text("v1-vault")!)), readVaultFile(path(text("v2-vault")!)));
  } catch (error) {
    // The vault's own messages name a setting, never its value; a file error never repeats its path.
    stop(`A vault file does not work: ${fixedMessage(error)}`);
  }
}

// The second run's owners: what v2 holds now. Read before the export is opened, so a v2 that cannot be read stops the run first.
let v2Config: V2Config | undefined;
let secondTarget: HistoryTarget | undefined;
if (configPath !== undefined) {
  try {
    v2Config = await readV2Config(configPath);
    if (run === "second") secondTarget = readV2Target(configPath);
  } catch (error) {
    stop(`The v2 deployment cannot be read: ${fixedMessage(error)}`);
  }
}
const conversationBucket = v2Config === undefined ? null : v2ConversationBucket(v2Config);
// One bucket for both: v1's nightly clean-up deletes every folder of an app v1 does not know, which is all of v2's.
if (apply && v1Bucket !== null && v1Bucket === conversationBucket) stop("--v1-bucket is v2's own conversation bucket. v1's nightly clean-up would delete v2's folders there: give v2 a bucket of its own.");

// From here every way out goes through the clean-up below: an interrupt only asks the run to stop.
const stopping = new AbortController();
const interrupted = () => {
  if (!stopping.signal.aborted) console.error("Stopping: cleaning up first (the import Worker, the copy of the export). Wait for it.");
  stopping.abort();
};
process.on("SIGINT", interrupted);
process.on("SIGTERM", interrupted);
const checkStop = () => {
  if (stopping.signal.aborted) throw new Interrupted();
};

let exported;
try {
  exported = await openV1Export(path(from));
} catch (error) {
  stop(`The v1 export does not load: ${fixedMessage(error)}`);
}
// The copy holds the export's secrets: it goes whatever ends the run.
const { close } = exported;

/** Writes `body` to a new file only this user can read, then renames it over `name`, so no reader ever sees a part, or a wider mode. */
function writePrivately(folder: string, name: string, body: string): string {
  const target = join(folder, name);
  const temporary = join(folder, `.${name}.${randomBytes(6).toString("hex")}.tmp`);
  try {
    writeFileSync(temporary, body, { mode: 0o600, flag: "wx" });
    renameSync(temporary, target);
  } catch (error) {
    rmSync(temporary, { force: true });
    throw error;
  }
  return target;
}

const zero = (): Record<ImportedKind, number> => ({ charge: 0, rejection: 0, auth_event: 0 });
const sum = (counts: Record<ImportedKind, number>, into: Record<ImportedKind, number>) => {
  for (const kind of Object.keys(into) as ImportedKind[]) into[kind] += counts[kind];
};

/** A run that did all it was asked to before the end of the main path (`--end-users-only`). */
class Finished extends Error {}

/** Asks before writing, naming what is written into. */
async function confirmed(config: V2Config): Promise<boolean> {
  const target = targetNames(config);
  console.log(`This writes the ${run} run into the v2 Worker ${target.worker} and its database ${target.database}, with your current Wrangler login.`);
  if (values.yes === true) return true;
  if (!process.stdin.isTTY) throw new Error("Nothing was written: there is no terminal to ask. Run it again with --yes once the target is right.");
  const prompt = createInterface({ input: process.stdin, output: process.stdout });
  try {
    return /^y(es)?$/iu.test((await prompt.question("Write it? [y/N] ")).trim());
  } finally {
    prompt.close();
  }
}

let exitCode = 0;
try {
  let result: MigrationResult | null = null;
  let settingsStatements: Statement[] = [];
  const report: ReportLine[] = [];
  let target: HistoryTarget;
  let v1;
  try {
    v1 = readV1Settings(exported.db);
    if (run === "first") {
      result = await migrateSettings(v1, { now, reseal: reseal! });
      settingsStatements = insertStatements(result.rows);
      const moved = result;
      target = {
        accounts: new Set(moved.rows.mgmt_organization.map((row) => row.id as string)),
        apps: new Map([...moved.apps].map(([id, app]) => [id, { accountId: app.accountId, config: app.config }])),
        connections: moved.rows.provider_connection.reduce((map, row) => {
          const account = row.account_id as string;
          (map.get(account) ?? map.set(account, new Map()).get(account)!).set(row.slug as string, { type: row.type as string, rates_json: row.rates_json as string | null });
          return map;
        }, new Map<string, Map<string, { type: string; rates_json: string | null }>>()),
      };
      report.push(...result.report);
      if (target.accounts.size > 0) report.push({ kind: "changed", code: "split_keys_off", subject: "accounts", what: "Every moved account starts with split keys off, as a new account does: no root key or keyslot is written." });
    } else {
      target = secondTarget!;
    }
  } catch (error) {
    if (error instanceof Interrupted) throw error;
    throw new Error(`Nothing was written: ${(error as Error).message}`, { cause: error });
  }
  checkStop();
  const history = planHistory(exported.db, { v1Apps: v1.apps, v1Providers: v1.providers }, target, now);
  const userStatements = endUserStatements(history.endUsers);

  // Every row is tried before anything is written: D1's in a fresh v2 database, the ledger's in a fresh ledger.
  const tried = zero();
  try {
    report.push(...(await checkAgainstV2(result, [...settingsStatements, ...userStatements], join(V2_DIR, "migrations"))));
    const scratch = emptyLedgerDatabase();
    for (const batch of history.ledger()) {
      sum(importLocally(scratch, batch), tried);
      // Only the checks matter here: rows are dropped once tried, so memory stays small.
      scratch.exec("DELETE FROM charge; DELETE FROM app_rejection_event; DELETE FROM app_auth_event; DELETE FROM budget_day; DELETE FROM usage_day;");
    }
    scratch.close();
  } catch (error) {
    throw new Error(`Nothing was written: ${(error as Error).message}`, { cause: error });
  }
  checkStop();
  report.push(...history.report());
  if (history.conversations.length > 0 && configPath !== undefined && conversationBucket === null) {
    report.push({ kind: "left_out", code: "conversations_no_bucket", subject: "stored conversations", what: "The v2 deployment has no CONVERSATIONS bucket, so no stored conversation is copied." });
  }
  const copying = apply && !noConversations && conversationBucket !== null;
  if (!copying) report.push({ kind: "left_out", code: "conversations_not_copied", subject: "stored conversations", what: apply ? "--no-conversations, or no v2 bucket" : "The run did not apply." });

  const tables: [string, number | string][] = [
    ...(result === null ? [] : TABLE_ORDER.map((table) => [table, result!.rows[table].length] as [string, number])),
    ["app_end_user", history.endUsers.length],
    ["charge", tried.charge],
    ["app_rejection_event", tried.rejection],
    ["app_auth_event", tried.auth_event],
    ["stored conversations (apps)", history.conversations.length],
  ];
  const title = `v1 to v2 migration, ${run} run, at ${now.toISOString()}.`;

  if (dryRun) {
    process.stdout.write(printedReport(`${title} Dry run: nothing was written.`, tables, report));
  } else {
    const folder = path(out!);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const writeReport = (heading: string, lines: readonly ReportLine[], counts: TableCounts) => {
      writePrivately(folder, "report.md", reportMarkdown(heading, counts, lines));
      writePrivately(folder, "report.json", reportJson(now, run, counts, lines));
      writePrivately(folder, "details.json", detailsJson(now, lines));
    };
    // The first run's settings and end users are one import, so blocked users are blocked from the first request; it starts with the guard.
    // A first run whose settings already landed writes none of it again (`firstRunSettings`): only the retired ids from v1's bucket.
    const d1Statements = (extra: readonly Statement[], settingsDone: boolean) =>
      run === "first" && !settingsDone ? [accountGuardStatement([]), ...insertStatements(result!.rows), ...userStatements, ...extra] : [...(run === "first" ? [] : userStatements), ...extra];
    const d1Name = run === "first" ? "settings.sql" : "end-users.sql";
    const writeD1 = (extra: readonly Statement[], settingsDone = false) =>
      writePrivately(folder, settingsDone ? "retired.sql" : d1Name, `${d1Statements(extra, settingsDone).map((statement) => statement.sql).join("\n")}\n`);
    writeD1([]);
    writeReport(title, report, tables);
    console.log(`Wrote the run to ${folder}. Read before applying: ${report.filter(readFirst).length} lines, at the top of report.md. details.json there is private.`);

    if (apply) {
      let settingsDone = false;
      if (run === "first") {
        const accounts = v2AccountIds(configPath!);
        const sample = history.endUsers.slice(0, 50);
        const found = accounts.length > 0 && sample.length > 0 ? v2EndUsersFound(configPath!, sample) : 0;
        const state = firstRunSettings(accounts, target.accounts, { inExport: history.endUsers.length, inV2: found });
        if (typeof state === "object") throw new Error(`Nothing was written: ${state.refused}. A first run writes into a v2 with no account, or finishes one whose settings it already wrote.`);
        if (endUsersOnly) {
          if (state === "write") throw new Error("Nothing was written: v2 holds none of this export's accounts, so there are no settings to add end users to. Run without --end-users-only.");
          if (!(await confirmed(v2Config!))) throw new Error("Nothing was written: not confirmed.");
          applySqlFile(configPath!, writePrivately(folder, "end-users.sql", `${userStatements.map((statement) => statement.sql).join("\n")}\n`), GUARD_FAILURE);
          console.log(`Wrote the first run's ${userStatements.length} end users into v2's database, each skipped where v2 has it. Now run the same command without --end-users-only.`);
          throw new Finished();
        }
        if (state === "end_users_missing") {
          throw new Error("Nothing was written: the settings are in v2 but the end users are not (settings imported alone). Run the same command with --end-users-only first, then run it again without.");
        }
        settingsDone = state === "done";
        if (settingsDone) console.log("v2 already holds every account of this export: its settings landed in an earlier run, so they are not written again. Going on with history.");
      }
      if (!(await confirmed(v2Config!))) throw new Error("Nothing was written: not confirmed.");
      checkStop();
      const written = zero();
      const totals = { copied: 0, skipped: 0, split: 0, unreadable: 0, unexpected: 0 };
      const lines: ReportLine[] = [];
      const safeUntil = cutoffSafeUntil(now);
      // The deadline is the Worker's own setting, made at deploy: no request can move it.
      await withImportWorker(configPath!, copying ? v1Bucket : null, safeUntil, stopping.signal, async (client) => {
        // Deleted apps' ids that only v1's bucket still names are retired too, in the same import.
        let retire: string[] = [];
        if (copying) {
          const known = new Set([...target.apps.keys(), ...(result?.rows.retired_app_id.map((row) => row.id as string) ?? [])]);
          const found = await client.v1Apps();
          retire = found.apps.filter((id) => !known.has(id)).sort();
          if (retire.length > 0) lines.push({ kind: "changed", code: "retired_from_bucket", subject: "app ids in v1's bucket", what: `${retire.length}: ${retire.join(", ")}`, apps: retire, count: retire.length });
          if (found.other > 0) lines.push({ kind: "check", code: "bucket_folder_unexpected", subject: "v1's conversation bucket", what: `${found.other} folders`, count: found.other });
        }
        checkStop();
        const statements = d1Statements(retireStatements(retire, now.getTime()), settingsDone);
        if (statements.length > 0) {
          applySqlFile(configPath!, writeD1(retireStatements(retire, now.getTime()), settingsDone), GUARD_FAILURE);
          console.log(`Wrote ${settingsDone ? "retired.sql" : d1Name} into v2's database.`);
        }
        for (const batch of history.ledger()) {
          checkStop();
          if (Date.now() >= safeUntil) throw new CutoffExpired();
          sum(await client.ledger(batch), written);
        }
        if (!copying) return;
        for (const { appId, accountId } of history.conversations) {
          const app = { copied: 0, skipped: 0, split: 0, unreadable: 0, unexpected: 0 };
          let cursor: string | null = null;
          try {
            do {
              checkStop();
              const answer = await client.conversations(appId, accountId, cursor);
              for (const key of Object.keys(app) as (keyof typeof app)[]) app[key] += answer[key];
              cursor = answer.cursor;
            } while (cursor !== null);
          } catch (error) {
            if (error instanceof Interrupted) throw error;
            lines.push({ kind: "left_out", code: "conversation_copy_failed", subject: `app ${appId}`, what: fixedMessage(error) });
          }
          for (const key of Object.keys(totals) as (keyof typeof totals)[]) totals[key] += app[key];
          const subject = `app ${appId}`;
          if (app.split > 0) lines.push({ kind: "changed", code: "conversation_batch_split", subject, what: `${app.split} batches split by day.` });
          if (app.unreadable > 0) lines.push({ kind: "left_out", code: "conversation_unreadable", subject, what: `${app.unreadable} batches could not be read.` });
          if (app.unexpected > 0) lines.push({ kind: "check", code: "conversation_unexpected", subject, what: `${app.unexpected} objects left where they are.`, count: app.unexpected });
        }
        lines.push({ kind: "changed", code: "conversations_copied", subject: "stored conversations", what: `${totals.copied} copied, ${totals.skipped} already there.` });
      });
      const final: [string, number | string][] = [
        ...tables,
        ["charge, written now", written.charge],
        ["app_rejection_event, written now", written.rejection],
        ["app_auth_event, written now", written.auth_event],
        ...(copying
          ? ([["stored conversation objects, copied / already there / split / unreadable / unexpected", `${totals.copied} / ${totals.skipped} / ${totals.split} / ${totals.unreadable} / ${totals.unexpected}`]] as [string, string][])
          : []),
      ];
      const all = [...report, ...lines];
      writeReport(`${title} Applied.`, all, final);
      process.stdout.write(printedReport(`${title} Applied.`, final, all));
    }
  }
} catch (error) {
  if (!(error instanceof Finished)) {
    exitCode = error instanceof Interrupted ? 130 : 1;
    console.error(fixedMessage(error));
  }
} finally {
  close();
}
process.exit(exitCode);
