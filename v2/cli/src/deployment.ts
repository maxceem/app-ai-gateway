/**
 * `agw deployment setup` and `agw deployment update`: install and upgrade a
 * self-hosted v2 on Cloudflare (plan step 13). v2 is three Workers, deployed
 * in the order their bindings need, as `v2/scripts/deploy.ts` does it:
 *
 *   1. the vault (`<name>-vault`), the only Worker that holds the vault's secrets;
 *   2. the D1 migrations, then the gateway (`<name>`);
 *   3. the relay (`<name>-relay`), which holds no secrets.
 *
 * The code comes from the release this CLI was built with (`./release.ts`),
 * checked against the digests built into it. The configs are checked with the
 * same rules as `deploy.ts` (`v2/scripts/deploy-lib.ts`) before anything is
 * deployed.
 *
 * Secrets reach Wrangler only on stdin (`wrangler secret bulk`, as
 * `secrets:upload` sends them), right after the Worker's deploy: never as an
 * argument, never in a file Wrangler reads, never printed. The vault's
 * secrets go to the vault alone. Afterwards the names (never the values) of
 * each Worker's secrets are read back and checked.
 *
 * Setup is resumable: its record (`<state>/installations/<id>.json`, private)
 * says where it stopped, and holds the gateway's generated secrets only until
 * the gateway has them. In `local` vault mode the vault key is also kept in a
 * private file beside it, as the backup: without it, stored provider keys can
 * never be opened again outside the vault Worker. A KMS token is never written
 * to disk.
 *
 * Each Worker under one of the three names must be this installation's before
 * anything is deployed over it, and again right before its secrets go on it:
 * all three carry the installation's id as `DEPLOYMENT_ID`, and the gateway's
 * and the relay's bindings name the expected vault and gateway. So a retry
 * never takes over a Worker someone else made under a name in between. Two
 * setups of the same names in one account at the same moment are not locked
 * against each other: the second one's check before its secrets stops it, but
 * not its deploys.
 *
 * Update needs no record: it reads what it needs from the three Workers, so it
 * works from any machine, and checks the same identity among them. A v1
 * gateway is never updated: v2 is installed as new Workers beside it (plan
 * section 9.1).
 */
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { copyFile, mkdir, open, readFile, readdir, rename, rm } from "node:fs/promises";
import { dirname, join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { deployProblems, prebuiltProblems, secretProblems, type WorkerConfig } from "../../scripts/deploy-lib.ts";
import { Cloudflare, resultOf, type CloudflareClient, type D1Database, type WorkerBinding } from "./cloudflare.ts";
import { CliError, fail } from "./common.ts";
import type { Context } from "./context.ts";
import { confirm, prompt, secret } from "./input.ts";
import type { Flags } from "./parser.ts";
import { release, WORKERS, type ReleaseArtifact, type ReleaseConfig, type WorkerName } from "./release.ts";
import { protectedDirectory, stateDirectory } from "./state.ts";

const DEFAULT_NAME = "app-ai-gateway-v2";

/** What the commands reach out through; the tests stand doubles in for each. */
export interface DeploymentDeps {
  cf: CloudflareClient;
  loadRelease: (archive: string | undefined) => Promise<ReleaseArtifact>;
  /** Where installation records and generated configs are kept. */
  home: string;
  fetch: typeof globalThis.fetch;
  sleep: (ms: number) => Promise<void>;
  /** A secret from a hidden prompt, or from stdin with `--key-stdin`. */
  readSecret: (flags: Flags, label: string) => Promise<string | undefined>;
}

export function defaultDeps(): DeploymentDeps {
  return {
    cf: new Cloudflare(),
    loadRelease: (archive) => release(undefined, { archive }),
    home: stateDirectory(),
    fetch: globalThis.fetch,
    sleep: (ms) => delay(ms),
    readSecret: secret,
  };
}

type VaultMode = "local" | "kms";
type Names = Record<WorkerName, string>;

/** One installation's record: where setup stopped, and what it made. */
interface Installation {
  id: string;
  accountId: string;
  names: Names;
  databaseName: string;
  databaseId?: string;
  url: string;
  relayUrl: string;
  vaultMode: VaultMode;
  ticketPublicKey: string;
  allowedEmails: string;
  version: string;
  /** `prepared`: nothing deployed; `vault`: the vault holds its secrets; `deployed`: so does the gateway; `ready`: checked. */
  phase: "prepared" | "vault" | "deployed" | "ready";
  /** The gateway's generated secrets, only until the gateway holds them. */
  gatewaySecrets?: Record<string, string>;
}

/** Whether a Worker answers on its workers.dev address, and on preview addresses. */
interface Exposure {
  workers_dev: boolean;
  preview_urls: boolean;
}

/** The gateway's optional bindings a person may add in the dashboard, which an update keeps as they are. */
interface OptionalBindings {
  r2_buckets?: Record<string, unknown>[];
  send_email?: Record<string, unknown>[];
  analytics_engine_datasets?: Record<string, unknown>[];
  services?: Record<string, unknown>[];
}

/** What the configs are built from: a fresh install's choices, or what the three Workers hold now. */
interface Target {
  accountId: string;
  names: Names;
  database: { id: string; name: string };
  vars: Record<WorkerName, Record<string, unknown>>;
  /** Each Worker's live workers.dev and preview settings, on an update; the release's on a setup. */
  exposure?: Record<WorkerName, Exposure>;
  optional?: OptionalBindings;
}

export interface SetupResult {
  dryRun?: true;
  installed?: true;
  alreadyInstalled?: true;
  accountId: string;
  workers: Names;
  url: string;
  relayUrl: string;
  vaultMode: VaultMode;
  version: string;
  allowedEmails: string;
  deploymentId?: string;
  /** In `local` mode, the private file that backs up the vault key. */
  vaultKeyFile?: string;
  next?: string;
}

export interface UpdateResult {
  dryRun?: true;
  updated?: true;
  accountId: string;
  workers: Names;
  url: string;
  fromVersion: string;
  toVersion: string;
  vaultMode: VaultMode;
}

/** The gateway's secrets, generated once per installation. */
function gatewaySecrets(): { secrets: Record<string, string>; publicKey: string } {
  const jwk = generateKeyPairSync("ed25519").privateKey.export({ format: "jwk" });
  return {
    secrets: {
      JWT_SECRET: randomBytes(48).toString("base64url"),
      BETTER_AUTH_SECRET: randomBytes(48).toString("base64url"),
      // Signs live-session tickets; the relay and the vault get its public half as a plain var.
      RELAY_TICKET_PRIVATE_KEY: `${jwk.x}.${jwk.d}`,
    },
    publicKey: String(jwk.x),
  };
}

/** Names of the three Workers from the gateway's: the vault and the relay add a suffix. */
export function workerNames(name: string): Names {
  if (!/^[a-z](?:[a-z0-9-]{0,55}[a-z0-9])?$/u.test(name))
    fail("invalid_input", "--name must be a lowercase slug of at most 57 characters, ending in a letter or digit: the vault and the relay add -vault and -relay to it.");
  return { gateway: name, vault: `${name}-vault`, relay: `${name}-relay` };
}

function vaultModeOf(value: string | undefined): VaultMode {
  if (value === undefined || value === "local" || value === "kms") return value ?? "local";
  fail("invalid_input", "--vault-mode must be local or kms.");
}

function emailsOf(value: string): string {
  const emails = value.split(",").map((email) => email.trim()).filter(Boolean);
  if (emails.length === 0 || emails.some((email) => !/^[^\s@,]+@[^\s@,]+\.[^\s@,]+$/u.test(email)))
    fail("invalid_input", "--email must be one email address, or several separated by commas: only they may sign up.");
  return emails.join(",");
}

function kmsUrlOf(value: string): string {
  let url: URL;
  try {
    url = new URL(value);
  } catch {
    fail("invalid_input", "--kms-url must be the KMS Worker's https address.");
  }
  if (url.protocol !== "https:" || url.username || url.password) fail("invalid_input", "--kms-url must be the KMS Worker's https address.");
  return value;
}

// ---------------------------------------------------------------------------
// Files: the installation records and the generated configs.

/** Writes `text` to a new private file and moves it over `path`, so a reader never sees half of it. */
async function writePrivate(path: string, text: string): Promise<void> {
  const temp = `${path}.${randomBytes(6).toString("hex")}.tmp`;
  const handle = await open(temp, "wx", 0o600);
  try {
    await handle.writeFile(text);
    await handle.sync();
  } finally {
    await handle.close();
  }
  await rename(temp, path);
}

const installationsDir = (home: string) => join(home, "installations");
const recordPath = (home: string, id: string) => join(installationsDir(home), `${id}.json`);
export const vaultKeyPath = (home: string, id: string) => join(installationsDir(home), `${id}.vault-key.env`);

async function saveRecord(home: string, record: Installation): Promise<void> {
  await protectedDirectory(installationsDir(home));
  await writePrivate(recordPath(home, record.id), JSON.stringify(record, null, 2) + "\n");
}

/** Moves a record to a phase, with what changes beside it, in one write. A patched `undefined` drops a field. */
async function advance(home: string, record: Installation, phase: Installation["phase"], patch: Partial<Installation> = {}): Promise<void> {
  const fields = record as unknown as Record<string, unknown>;
  for (const [field, value] of Object.entries(patch)) {
    if (value === undefined) delete fields[field];
    else fields[field] = value;
  }
  record.phase = phase;
  await saveRecord(home, record);
}

async function findRecord(home: string, accountId: string, gateway: string): Promise<Installation | undefined> {
  const files = await readdir(installationsDir(home)).catch(() => [] as string[]);
  for (const file of files.filter((name) => name.endsWith(".json"))) {
    const record = JSON.parse(await readFile(join(installationsDir(home), file), "utf8")) as Installation;
    if (record.accountId === accountId && record.names?.gateway === gateway) return record;
  }
  return undefined;
}

/** The local vault key, kept as a dotenv line so `secrets:upload --dir` could read it back. */
async function readVaultKey(home: string, id: string): Promise<string> {
  const text = await readFile(vaultKeyPath(home, id), "utf8").catch(() =>
    fail("vault_key_missing", "The vault key this installation made is missing.", `Restore ${vaultKeyPath(home, id)} from your backup, then run the same command again.`, 4),
  );
  const value = /^SECRET_VAULT_LOCAL_KEK_V1=(\S+)$/mu.exec(text)?.[1];
  if (value === undefined) fail("vault_key_missing", "The vault key file is not readable.", `Restore ${vaultKeyPath(home, id)} from your backup.`, 4);
  return value;
}

/** The three configs for `target`, from the release's. */
export function buildConfigs(artifact: ReleaseArtifact, target: Target): Record<WorkerName, ReleaseConfig> {
  const { configs } = artifact;
  const rename = (config: ReleaseConfig) =>
    (config.services ?? []).map((service) =>
      service.binding === "VAULT" ? { ...service, service: target.names.vault } : service.binding === "MAIN" ? { ...service, service: target.names.gateway } : service,
    );
  const base = (worker: WorkerName, main: string) => ({
    ...configs[worker],
    name: target.names[worker],
    account_id: target.accountId,
    main,
    vars: target.vars[worker],
    ...(target.exposure === undefined ? {} : target.exposure[worker]),
  });
  const { services: optionalServices = [], ...optional } = target.optional ?? {};
  return {
    vault: base("vault", "./release/vault/src/index.js"),
    gateway: {
      ...base("gateway", "./release/gateway/worker/index.js"),
      no_bundle: true,
      assets: { ...configs.gateway.assets, directory: "./release/gateway/console" },
      services: [...rename(configs.gateway), ...optionalServices],
      d1_databases: [{ binding: "DB", database_id: target.database.id, database_name: target.database.name, migrations_dir: "./release/gateway/migrations" }],
      ...optional,
    },
    relay: { ...base("relay", "./release/relay/src/index.js"), services: rename(configs.relay) },
  };
}

/** Refuses configs `deploy.ts` would refuse, before anything is deployed. */
function checkConfigs(configs: Record<WorkerName, ReleaseConfig>): void {
  const asWorker = (config: ReleaseConfig) => config as unknown as WorkerConfig;
  const problems = [
    ...deployProblems(asWorker(configs.gateway), asWorker(configs.vault), asWorker(configs.relay)),
    ...prebuiltProblems({ gateway: asWorker(configs.gateway), vault: asWorker(configs.vault), relay: asWorker(configs.relay) }),
  ];
  if (problems.length > 0)
    fail("deployment_config_invalid", "The three Workers' settings don't fit together; nothing was deployed.", "Fix what each line names, then run the same command again.", 2, { problems: problems.join("\n") });
}

/** Writes the release and the three configs into a private folder of their own, after the deploy checks pass. */
async function writeConfigs(home: string, artifact: ReleaseArtifact, target: Target): Promise<string> {
  const configs = buildConfigs(artifact, target);
  checkConfigs(configs);
  const dir = join(home, "deployments", target.accountId, target.names.gateway);
  await protectedDirectory(dir);
  await rm(join(dir, "release"), { recursive: true, force: true });
  // Only what the release's manifest vouches for: nothing else the cache folder may hold is uploaded.
  for (const path of [...Object.keys(artifact.manifest.files), "manifest.json"]) {
    await mkdir(dirname(join(dir, "release", path)), { recursive: true, mode: 0o700 });
    await copyFile(join(artifact.directory, path), join(dir, "release", path));
  }
  for (const worker of WORKERS) await writePrivate(join(dir, `${worker}.json`), JSON.stringify(configs[worker], null, 2) + "\n");
  return dir;
}

// ---------------------------------------------------------------------------
// Cloudflare.

/** One Wrangler run against one Worker's generated config, pinned to its top level. */
function wrangler(
  cf: CloudflareClient,
  dir: string,
  worker: WorkerName,
  args: string[],
  options: { input?: string; redact?: string[]; secretNames?: string[]; private?: boolean } = {},
): Promise<string> {
  return cf.run([...args, "--config", join(dir, `${worker}.json`), "--env", ""], { cwd: dir, ...options });
}

/**
 * Deploys one Worker, then puts `secrets` on it through Wrangler's stdin,
 * never in a file or an argument, once `stillOurs` has checked again that the
 * Worker under that name is this installation's.
 */
async function deployWorker(
  cf: CloudflareClient,
  dir: string,
  worker: WorkerName,
  secrets?: Record<string, string>,
  stillOurs?: () => Promise<void>,
): Promise<void> {
  await wrangler(cf, dir, worker, ["deploy"]);
  if (secrets === undefined) return;
  await stillOurs?.();
  try {
    await wrangler(cf, dir, worker, ["secret", "bulk"], { input: JSON.stringify(secrets), redact: Object.values(secrets), secretNames: Object.keys(secrets), private: true });
  } catch (error) {
    if (!(error instanceof CliError) || error.code !== "wrangler_failed") throw error;
    // The Worker's own name, from the config just deployed; Wrangler's output stays out of it.
    const name = (JSON.parse(await readFile(join(dir, `${worker}.json`), "utf8")) as { name?: string }).name ?? worker;
    fail("wrangler_failed", `Putting the secrets on ${name} failed: ${error.message}`, error.nextAction, 3);
  }
}

/** A Worker's bindings, or null when there is no such Worker. */
async function bindingsOf(cf: CloudflareClient, accountId: string, name: string): Promise<WorkerBinding[] | null> {
  const data = await cf.request<{ bindings?: WorkerBinding[] }>(`/accounts/${accountId}/workers/scripts/${encodeURIComponent(name)}/settings`, { allow404: true });
  return data === null ? null : (data.result?.bindings ?? []);
}

const varsOf = (bindings: readonly WorkerBinding[]): Record<string, unknown> =>
  Object.fromEntries(
    bindings.flatMap((binding): [string, unknown][] =>
      binding.type === "plain_text" ? [[binding.name, binding.text ?? ""]] : binding.type === "json" ? [[binding.name, binding.json]] : [],
    ),
  );
const secretsOf = (bindings: readonly WorkerBinding[]): string[] => bindings.filter((binding) => binding.type === "secret_text").map((binding) => binding.name);

/** The secrets each Worker must hold: the gateway's three, and the vault's for its mode. */
function requiredSecrets(vaultVars: Record<string, unknown>): Record<WorkerName, string[]> {
  const kms = vaultVars.SECRET_VAULT_MODE === "kms";
  return {
    gateway: ["JWT_SECRET", "BETTER_AUTH_SECRET", "RELAY_TICKET_PRIVATE_KEY"],
    vault: kms ? ["SECRET_VAULT_KMS_URL", "SECRET_VAULT_KMS_TOKEN"] : [`SECRET_VAULT_LOCAL_KEK_V${String(vaultVars.SECRET_VAULT_LOCAL_KEK_CURRENT_VERSION ?? "1")}`],
    relay: [],
  };
}

/** Why the secrets the three Workers hold, by name, are wrong: one in the wrong Worker, or one missing. */
export function secretCheck(held: Record<WorkerName, readonly string[]>, vaultVars: Record<string, unknown>): string[] {
  const problems = secretProblems(held, { vars: vaultVars });
  const required = requiredSecrets(vaultVars);
  for (const worker of WORKERS) {
    const missing = required[worker].filter((name) => !held[worker].includes(name));
    if (missing.length > 0) problems.push(`The ${worker} Worker is missing its secret ${missing.join(", ")}.`);
  }
  return problems;
}

async function heldSecrets(cf: CloudflareClient, accountId: string, names: Names): Promise<Record<WorkerName, string[]>> {
  const held = {} as Record<WorkerName, string[]>;
  for (const worker of WORKERS) held[worker] = secretsOf((await bindingsOf(cf, accountId, names[worker])) ?? []);
  return held;
}

/** A JSON answer from `url`, or undefined when there is none yet. */
async function json(deps: DeploymentDeps, url: string): Promise<Record<string, unknown> | undefined> {
  try {
    const response = await deps.fetch(url, { redirect: "error", signal: AbortSignal.timeout(10_000), headers: { accept: "application/json" } });
    if (!response.ok) return undefined;
    const body: unknown = await response.json();
    return typeof body === "object" && body !== null ? (body as Record<string, unknown>) : undefined;
  } catch {
    return undefined;
  }
}

/** Asks until `ready` holds, for about two minutes: a new workers.dev address can take that long to answer. */
async function waitUntil(deps: DeploymentDeps, url: string, ready: (body: Record<string, unknown>) => boolean): Promise<Record<string, unknown> | undefined> {
  let last: Record<string, unknown> | undefined;
  for (let attempt = 0; attempt < 40; attempt++) {
    last = await json(deps, url);
    if (last !== undefined && ready(last)) return last;
    await deps.sleep(3_000);
  }
  return last;
}

/**
 * After a deploy: each Worker holds the secrets it should and no other's (by
 * name), the gateway answers healthy with its vault ready and at this
 * release, and the relay answers.
 */
async function verify(deps: DeploymentDeps, accountId: string, names: Names, vaultVars: Record<string, unknown>, urls: { gateway: string; relay: string }, version: string): Promise<void> {
  const problems = secretCheck(await heldSecrets(deps.cf, accountId, names), vaultVars);
  if (problems.length > 0)
    fail("deployment_secrets", "The deployed Workers' secrets are not where they belong.", "Fix what each line names, then run the same command again.", 3, { problems: problems.join("\n") });
  const health = await waitUntil(deps, `${urls.gateway}/v2/healthz`, (body) => body.ok === true && body.vault === "ok");
  if (health?.ok !== true || health.vault !== "ok")
    fail(
      "deployment_unhealthy",
      health === undefined ? `The gateway at ${urls.gateway} does not answer its health check yet.` : `The gateway at ${urls.gateway} answers, but its vault is ${String(health.vault)}.`,
      `Open ${urls.gateway}/v2/healthz. Once it answers "vault":"ok", run the same command again.`,
      3,
    );
  const capabilities = await waitUntil(deps, `${urls.gateway}/v2/console/capabilities`, (body) => body.serverVersion === version);
  if (capabilities?.serverVersion !== version)
    fail("deployment_version", `The gateway answers as release ${String(capabilities?.serverVersion)}, not ${version}.`, "Run the same command again.", 3);
  const relay = await waitUntil(deps, `${urls.relay}/v2/relay/healthz`, (body) => body.ok === true);
  if (relay?.ok !== true) fail("deployment_unhealthy", `The relay at ${urls.relay} does not answer its health check yet.`, "Run the same command again once it does.", 3);
}


// ---------------------------------------------------------------------------
// Identity.

/** The three Workers' bindings as they are now, null for one that doesn't exist. */
type Live = Record<WorkerName, WorkerBinding[] | null>;

async function liveWorkers(cf: CloudflareClient, accountId: string, names: Names): Promise<Live> {
  return {
    gateway: await bindingsOf(cf, accountId, names.gateway),
    vault: await bindingsOf(cf, accountId, names.vault),
    relay: await bindingsOf(cf, accountId, names.relay),
  };
}

const serviceOf = (bindings: readonly WorkerBinding[], name: string): string | undefined =>
  bindings.find((binding) => binding.type === "service" && binding.name === name)?.service;

/**
 * Why the Workers that exist under the three names are not one installation's,
 * or an empty list: each carries `id` as its `DEPLOYMENT_ID`, the gateway's and
 * the relay's `VAULT` bindings name the vault, and the relay's `MAIN` binding
 * names the gateway. A missing value counts as a different one.
 */
export function identityProblems(live: Live, names: Names, id: string): string[] {
  const problems: string[] = [];
  for (const worker of WORKERS) {
    const bindings = live[worker];
    if (bindings !== null && varsOf(bindings).DEPLOYMENT_ID !== id) problems.push(`${names[worker]} has another DEPLOYMENT_ID, or none.`);
  }
  for (const worker of ["gateway", "relay"] as const) {
    const bindings = live[worker];
    if (bindings !== null && serviceOf(bindings, "VAULT") !== names.vault) problems.push(`${names[worker]}'s VAULT binding does not name ${names.vault}.`);
  }
  if (live.relay !== null && serviceOf(live.relay, "MAIN") !== names.gateway) problems.push(`${names.relay} is not bound to ${names.gateway}.`);
  return problems;
}

/** Stops unless the Worker for `worker` is still this installation's, right before its secrets go on it. */
function stillOurs(cf: CloudflareClient, accountId: string, names: Names, id: string, worker: WorkerName): () => Promise<void> {
  return async () => {
    const live: Live = { gateway: null, vault: null, relay: null };
    live[worker] = (await bindingsOf(cf, accountId, names[worker])) ?? [];
    const problems = identityProblems(live, names, id);
    if (problems.length > 0)
      fail(
        "deployment_identity_mismatch",
        `${names[worker]} stopped being this installation's while it was deployed: ${problems.join(" ")}`,
        "Its secrets were not sent. Check who else deploys under these names, then choose another --name.",
        3,
      );
  };
}

/** Whether a Worker answers on workers.dev and on previews, as it is now. */
async function exposureOf(cf: CloudflareClient, accountId: string, name: string): Promise<Exposure> {
  const live = await resultOf<{ enabled?: boolean; previews_enabled?: boolean }>(cf, `/accounts/${accountId}/workers/scripts/${encodeURIComponent(name)}/subdomain`);
  return { workers_dev: live.enabled === true, preview_urls: live.previews_enabled === true };
}

// ---------------------------------------------------------------------------
// Setup.

/** The next step that checks a kms vault for real, and how to fix its address or token. */
const kmsNext = (names: Names): string =>
  `Save one provider key in the console: that is the real check that the vault reaches your KMS. If it fails, fix the token with npx wrangler secret put SECRET_VAULT_KMS_TOKEN --name ${names.vault}, or the address with SECRET_VAULT_KMS_URL.`;

/** Which Workers a record's phase says exist by now. */
function expectedWorkers(phase: Installation["phase"]): WorkerName[] {
  if (phase === "ready") return ["vault", "gateway", "relay"];
  if (phase === "deployed") return ["vault", "gateway"];
  if (phase === "vault") return ["vault"];
  return [];
}

export async function deploymentSetup(ctx: Context, flags: Flags, deps: DeploymentDeps = defaultDeps()): Promise<SetupResult> {
  if (flags["vault-mode"] !== "kms" && (flags["kms-url"] !== undefined || flags["key-stdin"]))
    fail("conflicting_flags", "--kms-url and --key-stdin are for the kms vault mode.", "Add --vault-mode kms, or leave them out for the local mode.");
  const artifact = await deps.loadRelease(flags["release-archive"]);
  const version = artifact.manifest.version;
  await deps.cf.authenticate(flags);
  const names = workerNames(flags.name ?? (await prompt("Gateway Worker name", flags, { defaultValue: DEFAULT_NAME })));
  const accountId = await deps.cf.account(flags);
  const recorded = await findRecord(deps.home, accountId, names.gateway);
  const live = await liveWorkers(deps.cf, accountId, names);
  const taken = WORKERS.filter((worker) => live[worker] !== null).map((worker) => names[worker]);
  if (taken.length > 0 && !recorded)
    fail(
      "worker_name_collision",
      `A Worker already uses the name ${taken.join(", ")}.`,
      "Choose another --name: setup never takes over existing Workers. To upgrade a v2 gateway, run agw deployment update. A v1 gateway stays as it is: install v2 beside it.",
    );
  if (recorded) {
    const missing = expectedWorkers(recorded.phase).filter((worker) => live[worker] === null);
    if (missing.length > 0)
      fail(
        "installation_record_stale",
        `This machine's record of ${names.gateway} says ${missing.map((worker) => names[worker]).join(", ")} exist, but Cloudflare has no such Worker: they were deleted.`,
        `To install again from the start, delete the record, then run the same command:\n${recordPath(deps.home, recorded.id)}`,
      );
    const strangers = identityProblems(live, names, recorded.id);
    if (strangers.length > 0)
      fail(
        "deployment_identity_mismatch",
        `A Worker under one of these names is not the installation this machine started: ${strangers.join(" ")}`,
        "Nothing was deployed. Choose another --name.",
      );
    // A setup retry deploys the record's ticket key: over a key someone rotated since, it would undo the rotation.
    const rotated = (["vault", "relay"] as const).filter((worker) => live[worker] !== null && varsOf(live[worker]!).RELAY_TICKET_PUBLIC_KEY !== recorded.ticketPublicKey);
    if (rotated.length > 0)
      fail(
        "ticket_key_changed",
        `The live session ticket key of ${rotated.map((worker) => names[worker]).join(" and ")} is not the one this setup made, so it was rotated since; nothing was written.`,
        `Finish the rotation on the Workers themselves: the same RELAY_TICKET_PUBLIC_KEY on ${names.vault} and ${names.relay}, and its private half as RELAY_TICKET_PRIVATE_KEY on ${names.gateway}. ` +
          `Then, once all three exist, run agw deployment update --name ${names.gateway}, which keeps the live keys.`,
      );
  }
  const mode = recorded?.vaultMode ?? vaultModeOf(flags["vault-mode"]);
  if (recorded && flags["vault-mode"] !== undefined && flags["vault-mode"] !== recorded.vaultMode)
    fail("conflicting_flags", `This installation was started in ${recorded.vaultMode} vault mode.`, `Run the same command without --vault-mode, or with --vault-mode ${recorded.vaultMode}.`);
  // A secret already on the wrong one of these Workers is refused before anything is written.
  const misplaced = secretProblems(
    { gateway: secretsOf(live.gateway ?? []), vault: secretsOf(live.vault ?? []), relay: secretsOf(live.relay ?? []) },
    { vars: { SECRET_VAULT_MODE: mode } },
  );
  if (misplaced.length > 0)
    fail("deployment_secrets", "The Workers' secrets are not where they belong; nothing was deployed.", "Fix what each line names, then run the same command again.", 3, { problems: misplaced.join("\n") });
  const result = (record: Installation): SetupResult => ({
    accountId,
    workers: names,
    url: record.url,
    relayUrl: record.relayUrl,
    vaultMode: record.vaultMode,
    version: record.version,
    allowedEmails: record.allowedEmails,
    deploymentId: record.id,
    ...(record.vaultMode === "local" ? { vaultKeyFile: vaultKeyPath(deps.home, record.id) } : {}),
  });
  if (recorded?.phase === "ready") {
    const newer = recorded.version !== version ? ` To install ${version}, run agw deployment update --name ${names.gateway}.` : "";
    return { alreadyInstalled: true, ...result(recorded), next: `Already installed.${newer}${recorded.vaultMode === "kms" ? ` ${kmsNext(names)}` : ""}` };
  }
  const allowedEmails = recorded?.allowedEmails ?? emailsOf(flags.email ?? (await prompt("Email that may sign up (comma-separate several)", flags)));
  const needsVaultSecrets = !recorded || recorded.phase === "prepared";
  const kmsUrl = mode === "kms" && needsVaultSecrets ? kmsUrlOf(flags["kms-url"] ?? (await prompt("KMS Worker address (https)", flags))) : undefined;
  const subdomain = (await resultOf<{ subdomain?: string }>(deps.cf, `/accounts/${accountId}/workers/subdomain`)).subdomain;
  if (!subdomain) fail("workers_subdomain_required", "Turn on your account's workers.dev subdomain in the Cloudflare dashboard before setup.");
  const url = recorded?.url ?? `https://${names.gateway}.${subdomain}.workers.dev`;
  const relayUrl = recorded?.relayUrl ?? `https://${names.relay}.${subdomain}.workers.dev`;
  const plan: SetupResult = { accountId, workers: names, url, relayUrl, vaultMode: mode, version, allowedEmails };
  if (flags["dry-run"]) {
    // The same checks a real run makes, with a stand-in ticket key and database.
    const sample = { ...plan, names, id: "dry-run", databaseName: "dry-run", ticketPublicKey: gatewaySecrets().publicKey };
    checkConfigs(buildConfigs(artifact, setupTarget(artifact, sample)));
    return { dryRun: true, ...plan };
  }
  await confirm(`Install App AI Gateway ${version} as ${names.gateway}, ${names.vault} and ${names.relay} in Cloudflare account ${accountId}, at ${url}?`, flags);
  const kmsToken = kmsUrl === undefined ? undefined : await deps.readSecret(flags, "KMS token");
  if (kmsUrl !== undefined && !kmsToken) fail("input_required", "The KMS token is required in kms mode.", "Run again and type it in the hidden prompt, or pipe it with --key-stdin.");
  const record = recorded ?? (await prepare(deps.home, { accountId, names, url, relayUrl, vaultMode: mode, allowedEmails, version }));
  // A newer agw resuming a setup installs its own release.
  if (record.version !== version) await advance(deps.home, record, record.phase, { version });
  const vaultSecrets: Record<string, string> | undefined =
    record.phase !== "prepared"
      ? undefined
      : mode === "local"
        ? { SECRET_VAULT_LOCAL_KEK_V1: await readVaultKey(deps.home, record.id) }
        : { SECRET_VAULT_KMS_URL: kmsUrl!, SECRET_VAULT_KMS_TOKEN: kmsToken! };
  await install(ctx, deps, artifact, record, vaultSecrets);
  return {
    installed: true,
    ...result(record),
    next: `Open ${url}/v2/ and sign up with ${allowedEmails.split(",")[0]}. Then run agw deployment connect --url ${url}.${mode === "kms" ? ` ${kmsNext(names)}` : ""}`,
  };
}

/** A new installation's record, with its generated secrets and, in local mode, its vault key file. */
async function prepare(home: string, choices: Omit<Installation, "id" | "databaseName" | "ticketPublicKey" | "phase" | "gatewaySecrets">): Promise<Installation> {
  const id = randomUUID();
  const { secrets, publicKey } = gatewaySecrets();
  await protectedDirectory(installationsDir(home));
  if (choices.vaultMode === "local") {
    // Exactly 32 bytes, base64. Made once, before anything is deployed, and never replaced.
    const handle = await open(vaultKeyPath(home, id), "wx", 0o600);
    try {
      await handle.writeFile(`# The vault key of ${choices.names.vault}. Back it up: without it, stored provider keys cannot be opened.\nSECRET_VAULT_LOCAL_KEK_V1=${randomBytes(32).toString("base64")}\n`);
      await handle.sync();
    } finally {
      await handle.close();
    }
  }
  const record: Installation = { id, databaseName: `${choices.names.gateway}-${id.slice(0, 8)}`, ticketPublicKey: publicKey, phase: "prepared", gatewaySecrets: secrets, ...choices };
  await saveRecord(home, record);
  return record;
}

/** What a fresh installation's configs are built from. */
function setupTarget(artifact: ReleaseArtifact, record: Pick<Installation, "accountId" | "names" | "databaseId" | "databaseName" | "vaultMode" | "ticketPublicKey" | "url" | "relayUrl" | "id" | "allowedEmails">): Target {
  const releaseVault = artifact.configs.vault.vars ?? {};
  const vault =
    record.vaultMode === "local"
      ? { ...releaseVault, DEPLOYMENT_ID: record.id, RELAY_TICKET_PUBLIC_KEY: record.ticketPublicKey }
      : {
          ...Object.fromEntries(Object.entries(releaseVault).filter(([name]) => !name.startsWith("SECRET_VAULT_LOCAL_"))),
          SECRET_VAULT_MODE: "kms",
          DEPLOYMENT_ID: record.id,
          RELAY_TICKET_PUBLIC_KEY: record.ticketPublicKey,
        };
  return {
    accountId: record.accountId,
    names: record.names,
    database: { id: record.databaseId ?? "", name: record.databaseName },
    vars: {
      gateway: { CONSOLE_ORIGIN: record.url, DEPLOYMENT_ID: record.id, ALLOWED_REGISTRATION_EMAILS: record.allowedEmails, RELAY_URL: record.relayUrl },
      vault,
      relay: { ...(artifact.configs.relay.vars ?? {}), DEPLOYMENT_ID: record.id, RELAY_TICKET_PUBLIC_KEY: record.ticketPublicKey },
    },
  };
}

/** Carries one installation from wherever it stopped to `ready`. Every step can run again. */
async function install(ctx: Context, deps: DeploymentDeps, artifact: ReleaseArtifact, record: Installation, vaultSecrets: Record<string, string> | undefined): Promise<void> {
  const { cf, home } = deps;
  if (!record.databaseId) {
    const path = `/accounts/${record.accountId}/d1/database`;
    const database =
      (await cf.all<D1Database>(path)).find((db) => db.name === record.databaseName) ??
      (await resultOf<D1Database>(cf, path, { method: "POST", body: { name: record.databaseName } }));
    await advance(home, record, record.phase, { databaseId: database.uuid });
  }
  const target = setupTarget(artifact, record);
  const vaultVars = target.vars.vault;
  const dir = await writeConfigs(home, artifact, target);
  ctx.say(`Deploying the vault, ${record.names.vault}.`);
  await deployWorker(cf, dir, "vault", vaultSecrets, stillOurs(cf, record.accountId, record.names, record.id, "vault"));
  if (record.phase === "prepared") await advance(home, record, "vault");
  ctx.say("Applying the database migrations.");
  await wrangler(cf, dir, "gateway", ["d1", "migrations", "apply", "DB", "--remote"]);
  ctx.say(`Deploying the gateway, ${record.names.gateway}.`);
  await deployWorker(cf, dir, "gateway", record.gatewaySecrets, stillOurs(cf, record.accountId, record.names, record.id, "gateway"));
  // The gateway holds them now: they leave this machine for good.
  await advance(home, record, "deployed", { gatewaySecrets: undefined });
  ctx.say(`Deploying the relay, ${record.names.relay}.`);
  await deployWorker(cf, dir, "relay");
  ctx.say("Checking the deployment.");
  await verify(deps, record.accountId, record.names, vaultVars, { gateway: record.url, relay: record.relayUrl }, record.version);
  await advance(home, record, "ready");
}

// ---------------------------------------------------------------------------
// Update.

type BindingKind = WorkerBinding["type"];

/** Each binding name a release's config declares, with the kind it must be. */
function declaredBindings(config: ReleaseConfig): Map<string, BindingKind> {
  const declared = new Map<string, BindingKind>();
  for (const service of config.services ?? []) if (typeof service.binding === "string") declared.set(service.binding, "service");
  for (const db of config.d1_databases ?? []) if (typeof db["binding"] === "string") declared.set(db["binding"], "d1");
  for (const binding of config.durable_objects?.bindings ?? []) if (typeof binding.name === "string") declared.set(binding.name, "durable_object_namespace");
  if (typeof config.assets?.["binding"] === "string") declared.set(config.assets["binding"], "assets");
  return declared;
}

/** The gateway's optional bindings a person may add in the dashboard, which an update keeps (`v2/README.md`). */
const OPTIONAL_GATEWAY_BINDINGS: ReadonlyMap<string, BindingKind> = new Map([
  ["CONVERSATIONS", "r2_bucket"],
  ["EMAIL", "send_email"],
  ["MANAGEMENT_ANALYTICS", "analytics_engine"],
  ["ANALYTICS", "service"],
]);

/** Bindings an update would drop or get wrong: an undeclared kind of binding, or a known name of another kind. */
function unsupportedBindings(bindings: readonly WorkerBinding[], config: ReleaseConfig, optional: ReadonlyMap<string, BindingKind> = new Map()): string[] {
  const known = new Map([...declaredBindings(config), ...optional]);
  return bindings
    .filter((binding) => !["plain_text", "json", "secret_text"].includes(binding.type) && known.get(binding.name) !== binding.type)
    .map((binding) => (known.has(binding.name) ? `${binding.name} (a ${binding.type}, not a ${known.get(binding.name)})` : binding.name));
}

/** The gateway's optional bindings as they are now, in config form, each kept as it is. */
function optionalBindings(bindings: readonly WorkerBinding[]): OptionalBindings {
  const optional: OptionalBindings = {};
  const named = (name: string) => bindings.find((binding) => binding.name === name && binding.type === OPTIONAL_GATEWAY_BINDINGS.get(name));
  const bucket = named("CONVERSATIONS");
  if (bucket) optional.r2_buckets = [{ binding: bucket.name, bucket_name: bucket.bucket_name, ...(bucket.jurisdiction ? { jurisdiction: bucket.jurisdiction } : {}) }];
  const email = named("EMAIL");
  if (email)
    optional.send_email = [
      {
        name: email.name,
        ...(email.destination_address ? { destination_address: email.destination_address } : {}),
        ...(email.allowed_destination_addresses ? { allowed_destination_addresses: email.allowed_destination_addresses } : {}),
        ...(email.allowed_sender_addresses ? { allowed_sender_addresses: email.allowed_sender_addresses } : {}),
      },
    ];
  const dataset = named("MANAGEMENT_ANALYTICS");
  if (dataset) optional.analytics_engine_datasets = [{ binding: dataset.name, ...(dataset.dataset ? { dataset: dataset.dataset } : {}) }];
  const hook = named("ANALYTICS");
  if (hook) optional.services = [{ binding: hook.name, service: hook.service, ...(hook.entrypoint ? { entrypoint: hook.entrypoint } : {}) }];
  return optional;
}

export async function deploymentUpdate(ctx: Context, flags: Flags, deps: DeploymentDeps = defaultDeps()): Promise<UpdateResult> {
  const artifact = await deps.loadRelease(flags["release-archive"]);
  const toVersion = artifact.manifest.version;
  await deps.cf.authenticate(flags);
  const name = workerNames(flags.name ?? (await prompt("Gateway Worker name", flags, { defaultValue: DEFAULT_NAME }))).gateway;
  const accountId = await deps.cf.account(flags);
  const gateway = await bindingsOf(deps.cf, accountId, name);
  if (gateway === null) fail("worker_not_found", `There is no Worker named ${name} in Cloudflare account ${accountId}.`, "Check --name and --cloudflare-account-id.");
  if (serviceOf(gateway, "VAULT") === undefined)
    fail(
      "not_v2_gateway",
      `${name} is not a v2 gateway: it has no VAULT binding.`,
      "A v1 gateway is never updated to v2. Install v2 as new Workers beside it with agw deployment setup and another --name, then move your apps.",
    );
  const names = workerNames(name);
  const vault = await bindingsOf(deps.cf, accountId, names.vault);
  const relay = await bindingsOf(deps.cf, accountId, names.relay);
  if (vault === null) fail("worker_not_found", `There is no vault Worker ${names.vault}.`, "An update needs the vault named after the gateway, <name>-vault. Deploy with v2's deploy script instead.");
  if (relay === null) fail("relay_not_found", `There is no relay Worker ${names.relay}.`, "An update needs the relay named after the gateway, <name>-relay. Deploy with v2's deploy script instead.");
  // The same identity a setup gives the three, read from them: no record is needed.
  const id = varsOf(gateway).DEPLOYMENT_ID;
  const strangers = typeof id !== "string" || id === "" ? [`${name} has no DEPLOYMENT_ID.`] : identityProblems({ gateway, vault, relay }, names, id);
  if (strangers.length > 0)
    fail(
      "deployment_identity_mismatch",
      `These three Workers are not one installation agw made: ${strangers.join(" ")}`,
      "Nothing was deployed. Deploy them with v2's deploy script and your own profiles instead.",
    );
  const database = gateway.find((binding) => binding.type === "d1" && binding.name === "DB");
  if (!database?.id) fail("deployment_binding_missing", `${name} has no D1 DB binding.`);
  const unsupported = [
    ...unsupportedBindings(gateway, artifact.configs.gateway, OPTIONAL_GATEWAY_BINDINGS).map((binding) => `${names.gateway}: ${binding}`),
    ...unsupportedBindings(vault, artifact.configs.vault).map((binding) => `${names.vault}: ${binding}`),
    ...unsupportedBindings(relay, artifact.configs.relay).map((binding) => `${names.relay}: ${binding}`),
  ];
  if (unsupported.length > 0)
    fail("deployment_binding_unsupported", `An update would drop or change bindings this release does not declare: ${unsupported.join(", ")}.`, "Keep deploying this customized gateway with v2's deploy script and your own profile.");
  const current = { gateway: varsOf(gateway), vault: varsOf(vault), relay: varsOf(relay) };
  // A vault without a mode is in local mode; it gets the release's local settings.
  const vaultVars = current.vault.SECRET_VAULT_MODE === undefined ? { ...(artifact.configs.vault.vars ?? {}), ...current.vault } : current.vault;
  // Wrangler keeps secrets through a deploy, so a vault secret the gateway holds would stay there: refused before anything changes.
  const problems = secretCheck({ gateway: secretsOf(gateway), vault: secretsOf(vault), relay: secretsOf(relay) }, vaultVars);
  if (problems.length > 0)
    fail("deployment_secrets", "The Workers' secrets are not where they belong; nothing was deployed.", "Fix what each line names, then run the same command again.", 3, { problems: problems.join("\n") });
  const subdomain = (await resultOf<{ subdomain?: string }>(deps.cf, `/accounts/${accountId}/workers/subdomain`)).subdomain;
  const consoleOrigin = typeof current.gateway.CONSOLE_ORIGIN === "string" && current.gateway.CONSOLE_ORIGIN !== "" ? current.gateway.CONSOLE_ORIGIN : undefined;
  const url = consoleOrigin ?? (subdomain ? `https://${name}.${subdomain}.workers.dev` : fail("gateway_unreachable", `${name} has no CONSOLE_ORIGIN and the account has no workers.dev subdomain.`));
  const relayUrl = typeof current.gateway.RELAY_URL === "string" ? current.gateway.RELAY_URL : fail("deployment_binding_missing", `${name} has no RELAY_URL.`, "Deploy it with v2's deploy script, which sets it.");
  // A gateway that doesn't answer is still updated: that may be what repairs it.
  const answered = (await json(deps, `${url}/v2/console/capabilities`))?.serverVersion;
  const fromVersion = typeof answered === "string" ? answered : "unknown";
  if (fromVersion !== "unknown" && !artifact.manifest.upgradeFrom.includes(fromVersion))
    fail("unsupported_upgrade", `Release ${toVersion} cannot update a gateway at release ${fromVersion}.`, "Install the agw release that can, first. Nothing was changed.");
  const plan: UpdateResult = { accountId, workers: names, url, fromVersion, toVersion, vaultMode: vaultVars.SECRET_VAULT_MODE === "kms" ? "kms" : "local" };
  const dbName = (await resultOf<D1Database>(deps.cf, `/accounts/${accountId}/d1/database/${encodeURIComponent(database.id)}`)).name;
  // What the three Workers hold now: their variables, addresses, database and optional bindings stay as they are. The
  // configs list no routes or custom domains, so Wrangler leaves those as they are too.
  const target: Target = {
    accountId,
    names,
    database: { id: database.id, name: dbName },
    vars: { gateway: current.gateway, vault: vaultVars, relay: current.relay },
    exposure: {
      gateway: await exposureOf(deps.cf, accountId, names.gateway),
      vault: await exposureOf(deps.cf, accountId, names.vault),
      relay: await exposureOf(deps.cf, accountId, names.relay),
    },
    optional: optionalBindings(gateway),
  };
  if (flags["dry-run"]) {
    checkConfigs(buildConfigs(artifact, target));
    return { dryRun: true, ...plan };
  }
  const from = fromVersion === "unknown" ? "a release it does not report (it may not be answering)" : fromVersion;
  await confirm(`Update ${names.gateway}, ${names.vault} and ${names.relay} from ${from} to ${toVersion}? Database migrations cannot be rolled back automatically.`, flags);
  const dir = await writeConfigs(deps.home, artifact, target);
  ctx.say(`Deploying the vault, ${names.vault}.`);
  await deployWorker(deps.cf, dir, "vault");
  ctx.say("Applying the database migrations.");
  await wrangler(deps.cf, dir, "gateway", ["d1", "migrations", "apply", "DB", "--remote"]);
  ctx.say(`Deploying the gateway, ${names.gateway}.`);
  await deployWorker(deps.cf, dir, "gateway");
  ctx.say(`Deploying the relay, ${names.relay}.`);
  await deployWorker(deps.cf, dir, "relay");
  ctx.say("Checking the deployment.");
  await verify(deps, accountId, names, vaultVars, { gateway: url, relay: relayUrl }, toVersion);
  return { updated: true, ...plan };
}
