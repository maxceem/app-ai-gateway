/**
 * Writing a migration run into a v2 deployment, through Wrangler only: the
 * D1 rows with `wrangler d1 execute`, and the ledger history and stored
 * conversations through the import Worker (`./import-worker.ts`), deployed
 * for the run and deleted when it ends, whatever ends it.
 *
 * Wrangler runs with its logs sanitized. The import Worker's token is made
 * here, uploaded as its only secret from a file only this user can read,
 * deleted straight after, and never printed.
 */
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AppConfig } from "../../src/contracts/app-config.ts";
import type { ImportedKind, LedgerImport } from "../../src/ledger/import.ts";
import { deployedVar, latestVersionIds, relayUrlFromDeployOutput } from "../deploy-lib.ts";
import type { HistoryTarget, TargetConnection } from "./history.ts";
import type { CopyAnswer } from "./import-worker.ts";

const V2_DIR = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const REPO_DIR = dirname(V2_DIR);

/** The parts of a v2 Wrangler config a run reads. */
export interface V2Config {
  readonly name: string;
  readonly compatibility_date?: string;
  readonly account_id?: string;
  readonly placement?: unknown;
  readonly vars?: Record<string, unknown>;
  readonly r2_buckets?: readonly { readonly binding?: string; readonly bucket_name?: string }[];
  readonly d1_databases?: readonly { readonly binding?: string; readonly database_name?: string; readonly database_id?: string }[];
}

/** What a run writes into, as the confirmation names it: the v2 Worker, and its database. */
export function targetNames(config: V2Config): { worker: string; database: string } {
  const db = v2Database(config);
  return { worker: config.name, database: `${db.name} (${db.id})` };
}

/**
 * The v2 config's `DB` binding, named and with its database id: every remote
 * read and write goes to it, so a config without one is refused before any.
 */
export function v2Database(config: V2Config): { name: string; id: string } {
  // `wrangler d1 execute DB` takes the first entry whose binding or database name is DB: only one may be.
  const matching = (config.d1_databases ?? []).filter((one) => one.binding === "DB" || one.database_name === "DB");
  if (matching.length > 1) throw new Error("the v2 config has more than one database whose binding or name is DB: keep one, so every read and write goes to it");
  const db = config.d1_databases?.find((one) => one.binding === "DB");
  if (typeof db?.database_id !== "string" || db.database_id === "" || typeof db.database_name !== "string" || db.database_name === "") {
    throw new Error("the v2 config has no DB binding with a database name and id: name the database explicitly");
  }
  return { name: db.database_name, id: db.database_id };
}

/**
 * The import Worker's name: the v2 Worker's, cut to leave room, then
 * `-import-` and a random part made for this run. Never the v2 Worker's own
 * name, and never one an earlier run could have left, so the clean-up only
 * ever deletes this run's Worker (it also refuses to deploy over a Worker
 * that already exists).
 */
export function importWorkerName(v2Name: string, suffix = randomBytes(4).toString("hex")): string {
  const tail = `-import-${suffix}`;
  const name = `${v2Name.slice(0, 63 - tail.length).replace(/-+$/u, "")}${tail}`;
  if (name === v2Name) throw new Error("the import Worker's name would be the v2 Worker's own: rename one of them");
  return name;
}

export async function readV2Config(path: string): Promise<V2Config> {
  const { experimental_readRawConfig } = await import("wrangler");
  let config: V2Config;
  try {
    config = (experimental_readRawConfig({ config: path }) as { rawConfig: V2Config }).rawConfig;
  } catch {
    // Wrangler's own words can quote the file: a fixed message instead.
    throw new Error("the v2 Wrangler config cannot be read");
  }
  if (typeof config.name !== "string" || config.name === "") throw new Error("the v2 config names no Worker");
  v2Database(config);
  return config;
}

/** v2's conversation bucket, by name, or null when the deployment has none. */
export function v2ConversationBucket(config: V2Config): string | null {
  return config.r2_buckets?.find((bucket) => bucket.binding === "CONVERSATIONS")?.bucket_name ?? null;
}

function wranglerBin(): string {
  const found = [process.env.APP_AI_GATEWAY_WRANGLER_BIN, join(V2_DIR, "node_modules/.bin/wrangler"), join(REPO_DIR, "node_modules/.bin/wrangler")].find(
    (path): path is string => path !== undefined && path !== "" && existsSync(path),
  );
  if (found === undefined) throw new Error("Wrangler is not installed; run pnpm install first");
  return found;
}

/** The environment Wrangler runs with: the shell's, without CLOUDFLARE_ENV, its logs sanitized. */
function wranglerEnv(): NodeJS.ProcessEnv {
  const { CLOUDFLARE_ENV: _ignored, ...shell } = process.env;
  // No log on disk, and no output file, which would keep what Wrangler printed (as the release's deploy runs it).
  return { ...shell, WRANGLER_LOG_SANITIZE: "true", WRANGLER_WRITE_LOGS: "false", WRANGLER_OUTPUT_FILE_PATH: "", WRANGLER_OUTPUT_FILE_DIRECTORY: "" };
}

/**
 * A Wrangler command that failed. Its message is fixed text: what failed,
 * Wrangler's exit code and Cloudflare's error code where it printed one,
 * never Wrangler's own words, which can quote SQL values or paths.
 */
export class WranglerError extends Error {
  /** Wrangler's own output, for the checks below only: never printed. */
  readonly output: string;
  readonly cloudflareCode: number | null;
  constructor(what: string, status: number | null, output: string) {
    const code = /\[code: (\d+)\]/u.exec(output)?.[1];
    super(`${what} failed (Wrangler exited with ${status ?? "no code"}${code === undefined ? "" : `, Cloudflare error ${code}`}).`);
    this.name = "WranglerError";
    this.output = output;
    this.cloudflareCode = code === undefined ? null : Number(code);
  }
}

/** Runs Wrangler with `--env ""`, so no environment a shell or config names is ever picked (as `../deploy.ts` runs it). */
function wrangler(args: readonly string[], what: string): string {
  const run = spawnSync(wranglerBin(), [...args, "--env", ""], { cwd: V2_DIR, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: wranglerEnv(), maxBuffer: 256 * 1024 * 1024 });
  if (run.error !== undefined || run.status !== 0) throw new WranglerError(what, run.status, `${run.stderr ?? ""}\n${run.stdout ?? ""}`);
  return run.stdout;
}

/** The rows a read-only query of v2's D1 answers. */
function query<T>(configPath: string, sql: string): T[] {
  const out = wrangler(["d1", "execute", "DB", "--remote", "-c", configPath, "--json", "--command", sql], "Reading v2's database");
  return ((JSON.parse(out) as { results?: T[] }[])[0]?.results ?? []) as T[];
}

/** The accounts v2 holds: a first run writes only into a v2 whose every account is one it moves. */
export function v2AccountIds(configPath: string): string[] {
  return query<{ id: string }>(configPath, "SELECT id FROM mgmt_organization").map((row) => row.id);
}

/** The apps v2 holds, by id. Read only. */
export function v2AppIds(configPath: string): string[] {
  return query<{ id: string }>(configPath, "SELECT id FROM app").map((row) => row.id);
}

/** What v2 holds now, for the second run: its accounts, apps and connections. Read only. */
export function readV2Target(configPath: string): HistoryTarget {
  const accounts = new Set(query<{ id: string }>(configPath, "SELECT id FROM mgmt_organization").map((row) => row.id));
  const apps = new Map<string, { accountId: string; config: AppConfig | null }>();
  for (const row of query<{ id: string; account_id: string; config_json: string }>(configPath, "SELECT id, account_id, config_json FROM app")) {
    let config: AppConfig | null = null;
    try {
      config = JSON.parse(row.config_json) as AppConfig;
    } catch {
      config = null;
    }
    apps.set(row.id, { accountId: row.account_id, config });
  }
  const connections = new Map<string, Map<string, TargetConnection>>();
  for (const row of query<{ account_id: string; slug: string; type: string; rates_json: string | null }>(configPath, "SELECT account_id, slug, type, rates_json FROM provider_connection")) {
    (connections.get(row.account_id) ?? connections.set(row.account_id, new Map()).get(row.account_id)!).set(row.slug, { type: row.type, rates_json: row.rates_json });
  }
  return { accounts, apps, connections };
}

/** Runs a SQL file against v2's D1, as one import: if a row fails, none of the file stays. Says whether the account guard stopped it. */
export function applySqlFile(configPath: string, file: string, guard: RegExp): void {
  try {
    wrangler(["d1", "execute", "DB", "--remote", "-c", configPath, "--yes", "--file", file], "Writing to v2's database");
  } catch (error) {
    if (error instanceof WranglerError && guard.test(error.output)) {
      throw new Error("Nothing was written to D1: v2 now holds an account (a sign-up since the check?), and the import stopped as one.");
    }
    throw error;
  }
}

/** The import Worker, while it is deployed. */
export interface ImportClient {
  /** Refused once the deadline the Worker was deployed with has passed: the run's charge cutoff is no longer safe. */
  ledger(batch: LedgerImport): Promise<Record<ImportedKind, number>>;
  conversations(appId: string, accountId: string, cursor: string | null): Promise<CopyAnswer>;
  /** The app ids v1's bucket has a folder for. */
  v1Apps(): Promise<{ apps: string[]; other: number }>;
}

/** What the import Worker answers once the run's cutoff is no longer safe. */
export const DEADLINE_PASSED = "cutoff_expired";

/** The run lasted past the time its charge cutoff is safe until. */
export class CutoffExpired extends Error {
  constructor() {
    super("The run lasted past the second UTC midnight since it started, so its charge cutoff is no longer safe. Nothing after that point was written. Run the same command again: it takes a new cutoff and skips what is there.");
    this.name = "CutoffExpired";
  }
}

/** The error an interrupt (Ctrl-C, SIGTERM) stops the run with. */
export class Interrupted extends Error {
  constructor() {
    super("The run was interrupted.");
    this.name = "Interrupted";
  }
}

async function call<T>(url: string, token: string, path: string, body: unknown, signal: AbortSignal): Promise<T> {
  // Each call is safe to repeat: rows keep their ids, and objects already copied are skipped.
  let last: Error = new Error("the import Worker did not answer");
  for (let attempt = 0; attempt < 6; attempt += 1) {
    if (attempt > 0) await new Promise((resolve) => setTimeout(resolve, 2_000 * attempt));
    if (signal.aborted) throw new Interrupted();
    let response: Response;
    try {
      response = await fetch(`${url}${path}`, {
        method: body === undefined ? "GET" : "POST",
        headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
        signal,
      });
    } catch (error) {
      if (signal.aborted) throw new Interrupted();
      last = error instanceof Error ? error : new Error(String(error));
      continue;
    }
    if (response.ok) return (await response.json()) as T;
    const answer = (await response.json().catch(() => ({}))) as { error?: unknown; code?: unknown };
    if (answer.code === DEADLINE_PASSED) throw new CutoffExpired();
    // Only the Worker's own code, never its words, which may quote a value.
    last = new Error(`the import Worker answered ${response.status}${typeof answer.code === "string" && /^[a-z_]{1,40}$/u.test(answer.code) ? ` (${answer.code})` : ""}`);
    // A new workers.dev address may answer 404 for a moment; any other refusal is final.
    if (response.status < 500 && response.status !== 404) throw last;
  }
  throw last;
}

/** Waits without the event loop, between two tries of a Wrangler command. */
function pause(ms: number): void {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Whether a Worker of this name exists in the account the config names, by
 * Wrangler's lookup of its deployments: a list means it exists, Cloudflare's
 * "no such Worker" (10007) means it does not, anything else is not known.
 */
function workerExists(workerConfig: string, name: string): boolean | null {
  try {
    wrangler(["deployments", "list", "-c", workerConfig, "--name", name, "--json"], "Looking up the import Worker");
    return true;
  } catch (error) {
    return error instanceof WranglerError && error.cloudflareCode === NO_SUCH_WORKER ? false : null;
  }
}

/** The run mark (`IMPORT_RUN_ID`) the Worker's live version carries, or null when it cannot be read. */
function runMarker(workerConfig: string, name: string): string | null {
  try {
    const versions = latestVersionIds(wrangler(["deployments", "list", "-c", workerConfig, "--name", name, "--json"], "Looking up the import Worker"));
    if (versions.length !== 1) return null;
    return deployedVar(wrangler(["versions", "view", versions[0]!, "-c", workerConfig, "--name", name, "--json"], "Reading the import Worker's version"), "IMPORT_RUN_ID") ?? null;
  } catch {
    return null;
  }
}

/**
 * For a Worker this run is not sure it made: deletes it only when its live
 * version carries this run's mark. Otherwise says so and leaves it.
 */
export function deleteIfOurs(workerConfig: string, name: string, runId: string): "absent" | "deleted" | "left" {
  const found = workerExists(workerConfig, name);
  if (found === false) return "absent";
  const mark = runMarker(workerConfig, name);
  if (mark === runId) {
    deleteImportWorker(workerConfig, name);
    return "deleted";
  }
  console.error(
    `A Worker named ${name} ${found === true ? "exists" : "may exist"}, and this run cannot confirm it made it (its run mark ${mark === null ? "could not be read" : "is another run's"}). It was left as it is: check it in the Cloudflare dashboard.`,
  );
  return "left";
}

/** Cloudflare's code for a Worker that does not exist. */
const NO_SUCH_WORKER = 10007;

/**
 * Deletes this run's import Worker, trying three times, and confirms it is
 * gone with a lookup. Throws, saying so plainly, when it cannot confirm it.
 */
function deleteImportWorker(workerConfig: string, name: string): void {
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (attempt > 0) pause(3_000);
    try {
      wrangler(["delete", "-c", workerConfig, "--name", name, "--force"], "Deleting the import Worker");
    } catch {
      // Judged by the lookup below, never by the delete's own words.
    }
    if (workerExists(workerConfig, name) === false) return;
  }
  throw new Error(
    `The import Worker ${name} could not be confirmed deleted. It holds a token that writes history into any account of the v2 deployment: delete it now, with \`wrangler delete --name ${name}\` or in the Cloudflare dashboard.`,
  );
}

/**
 * Deploys the import Worker beside the v2 Worker, runs `work` with it, and
 * deletes it, whatever ends `work`: an error, or `signal` (an interrupt).
 * Its token file and config are deleted with it. A delete that cannot be
 * confirmed fails the run. `v1Bucket` is v1's conversation bucket, or null
 * to copy none.
 */
export async function withImportWorker<T>(configPath: string, v1Bucket: string | null, deadline: number, signal: AbortSignal, work: (client: ImportClient) => Promise<T>): Promise<T> {
  const config = await readV2Config(configPath);
  const name = importWorkerName(config.name);
  const v2Bucket = v2ConversationBucket(config);
  const token = randomBytes(32).toString("base64url");
  // This run's mark on its Worker, so a clean-up that is not sure the Worker is its own can check before deleting.
  const runId = randomBytes(16).toString("hex");
  const folder = mkdtempSync(join(tmpdir(), "agw-v2-import-"));
  const workerConfig = join(folder, "wrangler.json");
  writeFileSync(
    workerConfig,
    JSON.stringify({
      name,
      main: join(V2_DIR, "scripts", "migrate", "import-worker.ts"),
      // The one compatibility date, the v2 Worker's own.
      ...(config.compatibility_date === undefined ? {} : { compatibility_date: config.compatibility_date }),
      ...(config.account_id === undefined ? {} : { account_id: config.account_id }),
      // Placed as the v2 Worker is: a ledger object starts near the request that first reaches it. A fixed
      // region, as the hosted deployment uses, holds from the first request. Smart Placement does not: a new
      // Worker has no traffic to learn from yet, so its first ledgers may start near the machine running this.
      ...(config.placement === undefined ? {} : { placement: config.placement }),
      workers_dev: true,
      preview_urls: false,
      durable_objects: { bindings: [{ name: "ACCOUNT_LEDGER", class_name: "AccountLedger", script_name: config.name }] },
      ...(v1Bucket !== null && v2Bucket !== null
        ? { r2_buckets: [{ binding: "V1_CONVERSATIONS", bucket_name: v1Bucket }, { binding: "CONVERSATIONS", bucket_name: v2Bucket }] }
        : {}),
      vars: { CUTOFF_SAFE_UNTIL: String(deadline), IMPORT_RUN_ID: runId },
    }),
    { mode: 0o600 },
  );
  const secrets = join(folder, "secrets.json");
  /** Whether this run may have made the Worker: only after the lookup found no Worker of its name. */
  let ours = false;
  let deployed = false;
  let failure: unknown;
  try {
    if (signal.aborted) throw new Interrupted();
    const before = workerExists(workerConfig, name);
    if (before !== false) throw new Error(`A Worker named ${name} ${before === true ? "already exists" : "may already exist (the lookup did not answer)"}: nothing was deployed over it.`);
    ours = true;
    writeFileSync(secrets, JSON.stringify({ IMPORT_TOKEN: token }), { mode: 0o600, flag: "wx" });
    let output: string;
    try {
      output = wrangler(["deploy", "-c", workerConfig, "--secrets-file", secrets], "Deploying the import Worker");
      deployed = true;
    } finally {
      rmSync(secrets, { force: true });
    }
    const url = relayUrlFromDeployOutput(output, name);
    if (url === undefined) throw new Error("Wrangler did not print the import Worker's workers.dev address");
    // A new workers.dev address can take a moment to answer.
    await call<{ ok: boolean }>(url, token, "/health", undefined, signal);
    return await work({
      ledger: async (batch) => (await call<{ written: Record<ImportedKind, number> }>(url, token, "/ledger", batch, signal)).written,
      conversations: (appId, accountId, cursor) => call<CopyAnswer>(url, token, "/conversations", { appId, accountId, cursor }, signal),
      v1Apps: async () => {
        const apps: string[] = [];
        let other = 0;
        let cursor: string | null = null;
        do {
          const page: { apps: string[]; other: number; cursor: string | null } = await call(url, token, "/v1-apps", { cursor }, signal);
          apps.push(...page.apps);
          other += page.other;
          cursor = page.cursor;
        } while (cursor !== null);
        return { apps, other };
      },
    });
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    try {
      if (deployed) deleteImportWorker(workerConfig, name);
      // A deploy that failed or was interrupted may still have made it.
      else if (ours) deleteIfOurs(workerConfig, name, runId);
    } catch (error) {
      // The Worker may still be up: that is the run's failure now, said with what stopped it before.
      const before = failure === undefined ? "" : ` The run had already stopped: ${(failure as Error).message}`;
      // eslint-disable-next-line no-unsafe-finally
      throw new Error(`${(error as Error).message}${before}`, { cause: error });
    } finally {
      rmSync(folder, { recursive: true, force: true });
    }
  }
}
