/**
 * The v1-to-v2 migration (plan section 9.1). It reads a v1 database export
 * and moves what fits into a v2 deployment: settings once, at release, and
 * history (end users, usage, events, stored conversations) at release and
 * once more when v1 shuts down. It runs on the operator's machine, never
 * inside the gateway.
 *
 *   node --experimental-strip-types scripts/migrate.ts --from <v1 export.sql> \
 *     [--run first|second] (--dry-run | --out <folder> [--apply]) \
 *     [--v1-vault <file> --v2-vault <file>] [-c <v2 config>] [--v1-bucket <name>] [--now <ISO time>]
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
 * - `--run second`, when v1 shuts down, adds only history: rows that keep
 *   their ids are skipped where v2 has them, and no setting is written, so
 *   nothing set in v2 since is overwritten. It reads v2's accounts, apps and
 *   connections (read only) with `-c`, even in a dry run. It also finishes a
 *   first run that stopped after its settings were applied.
 * - `--dry-run` writes nothing anywhere. It prints the report: rows per
 *   table, what is left out or changed and why, and what needs a decision.
 *   The printed report names ids and counts only, never a setting, a key or
 *   other customer data.
 * - `--out` without `--apply` writes the run's files and nothing else:
 *   `settings.sql` (first run; it holds sealed keys, password hashes and key
 *   hashes), `end-users.sql`, and `report.md` and `report.json` in detail.
 *   Each is written to a new file only this user can read, then renamed into
 *   place.
 * - `--apply` writes the run into the v2 deployment `-c` names, after the
 *   same checks: `settings.sql` (first run, and only into a v2 that holds no
 *   account yet), `end-users.sql`, then the ledger history and the stored
 *   conversations through an import Worker it deploys beside the v2 Worker
 *   and deletes when it ends (`./migrate/import-worker.ts`). `--v1-bucket`
 *   names v1's conversation bucket; without it, no conversation is copied.
 *
 * Before anything is written, every D1 row goes into a fresh v2 database
 * built from v2's migrations, and every ledger row into a fresh ledger, so a
 * row that does not fit stops the run here, not halfway. A key that does not
 * open is its row's problem, and a line in the report; a vault that cannot
 * be reached stops the run, and nothing is written.
 *
 * Running it on production (the owner's call, rehearsed first on a copy):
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
 * 4. Read `report.md`, starting with "Read before applying": every row left
 *    out, every access that widens, and every change that makes an installed
 *    app fail. Fix what can be fixed in v1 first, and run it again.
 * 5. Run it with `--out <folder> --apply -c <v2 config> --v1-bucket <name>`.
 *    The v2 database must hold v2's migrations and nothing else yet, no
 *    sign-up included. Each SQL file is one import: if a row fails, none of
 *    the file stays.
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
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import type { ImportedKind } from "../src/ledger/import.ts";
import { applySqlFile, readV2Config, readV2Target, v2AccountCount, v2ConversationBucket, withImportWorker } from "./migrate/apply.ts";
import { planHistory, type HistoryTarget, type Run } from "./migrate/history.ts";
import { checkAgainstV2, emptyLedgerDatabase, endUserStatements, importLocally, insertStatements, printedReport, readFirst, reportMarkdown, type Statement, type TableCounts } from "./migrate/output.ts";
import { migrateSettings, TABLE_ORDER, type MigrationResult, type ReportLine } from "./migrate/settings.ts";
import { openV1Export, readV1Settings } from "./migrate/v1-rows.ts";
import { readVaultFile, vaultResealer } from "./migrate/vault.ts";

const USAGE = `usage: migrate.ts --from <v1 export.sql> [--run first|second] (--dry-run | --out <folder> [--apply])
       [--v1-vault <file> --v2-vault <file>] [-c <v2 config>] [--v1-bucket <name>] [--now <ISO time>]`;

/** The v2 folder, where the migrations are. */
const V2_DIR = dirname(dirname(fileURLToPath(import.meta.url)));
/** The folder the command was run in (`pnpm run` moves to the package's own; `INIT_CWD` keeps the caller's). */
const CALLER_DIR = process.env.INIT_CWD ?? process.cwd();

function stop(message: string): never {
  console.error(message);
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
      "v1-vault": { type: "string" },
      "v2-vault": { type: "string" },
      config: { type: "string", short: "c" },
      "v1-bucket": { type: "string" },
      now: { type: "string" },
    },
    strict: true,
  }) as { values: Record<string, string | boolean | undefined> });
} catch (error) {
  stop(`${(error as Error).message}\n${USAGE}`);
}
const text = (name: string) => (typeof values[name] === "string" ? (values[name] as string) : undefined);
const path = (value: string) => resolve(CALLER_DIR, value);
const from = text("from");
const out = text("out");
const dryRun = values["dry-run"] === true;
const apply = values.apply === true;
const configPath = text("config") === undefined ? undefined : path(text("config")!);
const v1Bucket = text("v1-bucket") ?? null;
const run = (text("run") ?? "first") as Run;
if (from === undefined || (run !== "first" && run !== "second")) stop(USAGE);
if (dryRun === (out !== undefined)) stop(`Give either --dry-run or --out.\n${USAGE}`);
if (dryRun && apply) stop("--dry-run writes nothing, so it cannot --apply.");
if ((apply || run === "second") && configPath === undefined) stop(`${apply ? "--apply" : "--run second"} needs -c, the v2 deployment's Wrangler config.`);
if (run === "first" && (text("v1-vault") === undefined || text("v2-vault") === undefined)) stop(`--run first moves provider keys: it needs --v1-vault and --v2-vault.\n${USAGE}`);
const now = text("now") === undefined ? new Date() : new Date(text("now")!);
if (Number.isNaN(now.getTime())) stop("--now: not a time");

let reseal;
if (run === "first") {
  try {
    reseal = vaultResealer(readVaultFile(path(text("v1-vault")!)), readVaultFile(path(text("v2-vault")!)));
  } catch (error) {
    // The vault's own messages name a setting, never its value.
    stop(`A vault file does not work: ${(error as Error).message}`);
  }
}

// The second run's owners: what v2 holds now. Read before the export is opened, so a v2 that cannot be read stops the run first.
let secondTarget: HistoryTarget | undefined;
let conversationBucket: string | null = null;
if (configPath !== undefined) {
  try {
    conversationBucket = v2ConversationBucket(await readV2Config(configPath));
    if (run === "second") secondTarget = readV2Target(configPath);
  } catch (error) {
    stop(`The v2 deployment cannot be read: ${(error as Error).message}`);
  }
}

let exported;
try {
  exported = await openV1Export(path(from));
} catch (error) {
  stop(`The v1 export does not load: ${(error as Error).message}`);
}
// The copy holds the export's secrets: it goes whatever ends the run (`openV1Export` handles an interrupt).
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

const sum = (counts: Record<ImportedKind, number>, into: Record<ImportedKind, number>) => {
  for (const kind of Object.keys(into) as ImportedKind[]) into[kind] += counts[kind];
};

try {
  let result: MigrationResult | null = null;
  let settingsStatements: Statement[] = [];
  let report: ReportLine[] = [];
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
    throw new Error(`Nothing was written: ${(error as Error).message}`, { cause: error });
  }
  const history = planHistory(exported.db, { v1Apps: v1.apps, v1Providers: v1.providers }, target, run, now);
  const userStatements = endUserStatements(history.endUsers);

  // Every row is tried before anything is written: D1's in a fresh v2 database, the ledger's in a fresh ledger.
  let tried: Record<ImportedKind, number>;
  try {
    report.push(...(await checkAgainstV2(result, [...settingsStatements, ...userStatements], join(V2_DIR, "migrations"))));
    tried = { charge: 0, rejection: 0, auth_event: 0, day_total: 0, mark: 0 };
    const scratch = emptyLedgerDatabase();
    for (const batch of history.ledger()) {
      sum(importLocally(scratch, batch, now.getTime()), tried);
      // Only the checks matter here: rows are dropped once tried, so memory stays small.
      scratch.exec("DELETE FROM charge; DELETE FROM app_rejection_event; DELETE FROM app_auth_event; DELETE FROM budget_day; DELETE FROM ledger_meta;");
    }
    scratch.close();
  } catch (error) {
    throw new Error(`Nothing was written: ${(error as Error).message}`, { cause: error });
  }
  report.push(...history.report());
  const copyConversations = history.conversations.length > 0;
  if (copyConversations && configPath !== undefined && conversationBucket === null) {
    report.push({ kind: "left_out", code: "conversations_no_bucket", subject: "stored conversations", what: "The v2 deployment has no CONVERSATIONS bucket, so no stored conversation is copied." });
  }

  const tables: [string, number | string][] = [
    ...(result === null ? [] : TABLE_ORDER.map((table) => [table, result!.rows[table].length] as [string, number])),
    ["app_end_user", history.endUsers.length],
    ["charge", tried.charge],
    ["app_rejection_event", tried.rejection],
    ["app_auth_event", tried.auth_event],
    ["usage_day (v1 day totals)", history.counts.dayTotals],
    ["stored conversations (apps)", history.conversations.length],
  ];
  const title = `v1 to v2 migration, ${run} run, at ${now.toISOString()}.`;

  if (dryRun) {
    process.stdout.write(printedReport(`${title} Dry run: nothing was written.`, tables, report));
  } else {
    const folder = path(out!);
    mkdirSync(folder, { recursive: true, mode: 0o700 });
    const writeReport = (lines: readonly ReportLine[], counts: TableCounts) => {
      const historyCounts = counts.filter(([table]) => !(TABLE_ORDER as readonly string[]).includes(table));
      writePrivately(folder, "report.md", reportMarkdown(result?.rows ?? (Object.fromEntries(TABLE_ORDER.map((table) => [table, []])) as never), lines, now, historyCounts));
      writePrivately(folder, "report.json", `${JSON.stringify({ ran_at: now.toISOString(), run, rows: Object.fromEntries(counts), report: lines.map((line) => ({ ...line, read_first: readFirst(line) })) }, null, 2)}\n`);
    };
    const settingsFile = run === "first" ? writePrivately(folder, "settings.sql", `${settingsStatements.map((statement) => statement.sql).join("\n")}\n`) : null;
    const usersFile = writePrivately(folder, "end-users.sql", `${userStatements.map((statement) => statement.sql).join("\n")}\n`);
    writeReport(report, tables);
    console.log(`Wrote the run to ${folder}. Read before applying: ${report.filter(readFirst).length} lines, at the top of report.md.`);

    if (apply) {
      if (settingsFile !== null) {
        if (v2AccountCount(configPath!) > 0) throw new Error("v2 already holds accounts, so the settings were not written: they go only into an empty v2. To add only history, run --run second.");
        applySqlFile(configPath!, settingsFile);
        console.log(`Wrote ${settingsStatements.length} settings rows.`);
      }
      if (userStatements.length > 0) applySqlFile(configPath!, usersFile);
      const written: Record<ImportedKind, number> = { charge: 0, rejection: 0, auth_event: 0, day_total: 0, mark: 0 };
      const copied = { copied: 0, skipped: 0, split: 0, unreadable: 0, unexpected: 0 };
      const conversationLines: ReportLine[] = [];
      await withImportWorker(configPath!, conversationBucket === null ? null : v1Bucket, async (client) => {
        for (const batch of history.ledger()) sum(await client.ledger(batch), written);
        if (v1Bucket === null || conversationBucket === null) return;
        for (const { appId, accountId } of history.conversations) {
          let cursor: string | null = null;
          try {
            do {
              const answer = await client.conversations(appId, accountId, cursor);
              for (const key of Object.keys(copied) as (keyof typeof copied)[]) copied[key] += answer[key];
              if (answer.split > 0) conversationLines.push({ kind: "changed", code: "conversation_batch_split", subject: `app ${appId}`, what: `${answer.split} batches split by day.` });
              if (answer.unreadable > 0) conversationLines.push({ kind: "left_out", code: "conversation_unreadable", subject: `app ${appId}`, what: `${answer.unreadable} batches could not be read.` });
              cursor = answer.cursor;
            } while (cursor !== null);
          } catch (error) {
            conversationLines.push({ kind: "left_out", code: "conversation_copy_failed", subject: `app ${appId}`, what: (error as Error).message });
          }
        }
      });
      const final: [string, number | string][] = [
        ...tables,
        ["charge, written now", written.charge],
        ["app_rejection_event, written now", written.rejection],
        ["app_auth_event, written now", written.auth_event],
        ["usage_day (v1 day totals), added now", written.day_total],
        ["stored conversation objects, copied / already there / split", `${copied.copied} / ${copied.skipped} / ${copied.split}`],
      ];
      const lines = [...report, ...conversationLines];
      writeReport(lines, final);
      process.stdout.write(printedReport(`${title} Applied.`, final, lines));
    }
  }
} catch (error) {
  close();
  stop((error as Error).message);
}
close();
