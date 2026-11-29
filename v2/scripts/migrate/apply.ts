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
import { relayUrlFromDeployOutput } from "../deploy-lib.ts";
import type { HistoryTarget, TargetConnection } from "./history.ts";
import type { CopyAnswer } from "./import-worker.ts";

const V2_DIR = dirname(dirname(dirname(fileURLToPath(import.meta.url))));
const REPO_DIR = dirname(V2_DIR);

/** The parts of a v2 Wrangler config a run reads. */
export interface V2Config {
  readonly name: string;
  readonly compatibility_date?: string;
  readonly account_id?: string;
  readonly vars?: Record<string, unknown>;
  readonly r2_buckets?: readonly { readonly binding?: string; readonly bucket_name?: string }[];
  readonly d1_databases?: readonly { readonly binding?: string; readonly database_name?: string; readonly database_id?: string }[];
}

/** What a run writes into, as the confirmation names it: the v2 Worker, and its database. */
export function targetNames(config: V2Config): { worker: string; database: string } {
  const db = config.d1_databases?.find((one) => one.binding === "DB");
  return { worker: config.name, database: `${db?.database_name ?? "(unnamed)"}${db?.database_id === undefined ? "" : ` (${db.database_id})`}` };
}

/**
 * The import Worker's name: the v2 Worker's, cut to leave room, with
 * `-import` after it. Never the v2 Worker's own name, which a deploy would
 * overwrite and the clean-up would then delete.
 */
export function importWorkerName(v2Name: string): string {
  const name = `${v2Name.slice(0, 63 - "-import".length).replace(/-+$/u, "")}-import`;
  if (name === v2Name) throw new Error("the import Worker's name would be the v2 Worker's own: rename one of them");
  return name;
}

export async function readV2Config(path: string): Promise<V2Config> {
  const { experimental_readRawConfig } = await import("wrangler");
  const config = (experimental_readRawConfig({ config: path }) as { rawConfig: V2Config }).rawConfig;
  if (typeof config.name !== "string" || config.name === "") throw new Error("the v2 config names no Worker");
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
  return { ...shell, WRANGLER_LOG_SANITIZE: "true" };
}

function wrangler(args: readonly string[], what: string): string {
  const run = spawnSync(wranglerBin(), args, { cwd: V2_DIR, encoding: "utf8", stdio: ["ignore", "pipe", "pipe"], env: wranglerEnv(), maxBuffer: 256 * 1024 * 1024 });
  if (run.error !== undefined || run.status !== 0) {
    // Wrangler's own words, which name commands and files, never a bound value: they are sanitized.
    throw new Error(`${what} failed: ${(run.stderr || run.stdout || String(run.error)).trim().split("\n").slice(-5).join(" ")}`);
  }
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

/** Runs a SQL file against v2's D1, as one import: if a row fails, none of the file stays. */
export function applySqlFile(configPath: string, file: string): void {
  wrangler(["d1", "execute", "DB", "--remote", "-c", configPath, "--yes", "--file", file], "Writing to v2's database");
}

/** The import Worker, while it is deployed. */
export interface ImportClient {
  ledger(batch: LedgerImport): Promise<Record<ImportedKind, number>>;
  conversations(appId: string, accountId: string, cursor: string | null): Promise<CopyAnswer>;
  /** The app ids v1's bucket has a folder for. */
  v1Apps(): Promise<string[]>;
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
    const answer = (await response.json().catch(() => ({}))) as { error?: unknown };
    last = new Error(`the import Worker answered ${response.status}${typeof answer.error === "string" ? ` (${answer.error})` : ""}`);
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
 * Deletes the import Worker, trying three times. A Worker already gone counts
 * as deleted. Throws, saying so plainly, when the delete cannot be confirmed.
 */
function deleteImportWorker(workerConfig: string, name: string): void {
  let last = "";
  for (let attempt = 0; attempt < 3; attempt += 1) {
    if (attempt > 0) pause(3_000);
    try {
      wrangler(["delete", "-c", workerConfig, "--force"], "Deleting the import Worker");
      return;
    } catch (error) {
      last = (error as Error).message;
      if (/does not exist|10007/u.test(last)) return;
    }
  }
  throw new Error(
    `The import Worker ${name} could not be confirmed deleted (${last}). It holds a token that writes history into any account of the v2 deployment: delete it now, with \`wrangler delete --name ${name}\` or in the Cloudflare dashboard.`,
  );
}

/**
 * Deploys the import Worker beside the v2 Worker, runs `work` with it, and
 * deletes it, whatever ends `work`: an error, or `signal` (an interrupt).
 * Its token file and config are deleted with it. A delete that cannot be
 * confirmed fails the run. `v1Bucket` is v1's conversation bucket, or null
 * to copy none.
 */
export async function withImportWorker<T>(configPath: string, v1Bucket: string | null, signal: AbortSignal, work: (client: ImportClient) => Promise<T>): Promise<T> {
  const config = await readV2Config(configPath);
  const name = importWorkerName(config.name);
  const v2Bucket = v2ConversationBucket(config);
  const token = randomBytes(32).toString("base64url");
  const folder = mkdtempSync(join(tmpdir(), "agw-v2-import-"));
  const workerConfig = join(folder, "wrangler.json");
  const hint = config.vars?.LEDGER_LOCATION_HINT;
  writeFileSync(
    workerConfig,
    JSON.stringify({
      name,
      main: join(V2_DIR, "scripts", "migrate", "import-worker.ts"),
      // The one compatibility date, the v2 Worker's own.
      ...(config.compatibility_date === undefined ? {} : { compatibility_date: config.compatibility_date }),
      ...(config.account_id === undefined ? {} : { account_id: config.account_id }),
      workers_dev: true,
      preview_urls: false,
      durable_objects: { bindings: [{ name: "ACCOUNT_LEDGER", class_name: "AccountLedger", script_name: config.name }] },
      ...(v1Bucket !== null && v2Bucket !== null
        ? { r2_buckets: [{ binding: "V1_CONVERSATIONS", bucket_name: v1Bucket }, { binding: "CONVERSATIONS", bucket_name: v2Bucket }] }
        : {}),
      ...(typeof hint === "string" ? { vars: { LEDGER_LOCATION_HINT: hint } } : {}),
    }),
    { mode: 0o600 },
  );
  const secrets = join(folder, "secrets.json");
  let deployed = false;
  let failure: unknown;
  try {
    if (signal.aborted) throw new Interrupted();
    writeFileSync(secrets, JSON.stringify({ IMPORT_TOKEN: token }), { mode: 0o600, flag: "wx" });
    let output: string;
    try {
      deployed = true;
      output = wrangler(["deploy", "-c", workerConfig, "--secrets-file", secrets], "Deploying the import Worker");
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
        let cursor: string | null = null;
        do {
          const page: { apps: string[]; cursor: string | null } = await call(url, token, "/v1-apps", { cursor }, signal);
          apps.push(...page.apps);
          cursor = page.cursor;
        } while (cursor !== null);
        return apps;
      },
    });
  } catch (error) {
    failure = error;
    throw error;
  } finally {
    try {
      if (deployed) deleteImportWorker(workerConfig, name);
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
