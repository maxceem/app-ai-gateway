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
 * Secrets go to Wrangler only in a `--secrets-file` that is readable only by
 * this user and deleted right after the deploy, never as an argument, and are
 * never printed. The vault's secrets go to the vault alone. Afterwards the
 * names (never the values) of each Worker's secrets are read back and checked.
 *
 * Setup is resumable: its record (`<state>/installations/<id>.json`, private)
 * says where it stopped, and holds the gateway's generated secrets only until
 * the gateway has them. In `local` vault mode the vault key is also kept in a
 * private file beside it, as the backup: without it, stored provider keys can
 * never be opened again outside the vault Worker. A KMS token is never written
 * to disk except in the moment of the deploy.
 *
 * Update needs no record: it reads what it needs from the three Workers, so it
 * works from any machine. A v1 gateway is never updated: v2 is installed as
 * new Workers beside it (plan section 9.1).
 */
import { generateKeyPairSync, randomBytes, randomUUID } from "node:crypto";
import { cp, open, readFile, readdir, rename, rm } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as delay } from "node:timers/promises";
import { deployProblems, prebuiltProblems, secretProblems, type WorkerConfig } from "../../scripts/deploy-lib.ts";
import { Cloudflare, resultOf, type CloudflareClient, type D1Database, type WorkerBinding, type WorkerDomain, type WorkerScript } from "./cloudflare.ts";
import { fail } from "./common.ts";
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

/** What the configs are built from: a fresh install's choices, or what the three Workers hold now. */
interface Target {
  accountId: string;
  names: Names;
  database: { id: string; name: string };
  vars: Record<WorkerName, Record<string, unknown>>;
  domains: Record<WorkerName, string[]>;
  /** The optional bucket for stored conversations. */
  conversations?: string;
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
  const routes = (worker: WorkerName) =>
    target.domains[worker].length ? { routes: target.domains[worker].map((pattern) => ({ pattern, custom_domain: true })) } : {};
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
    ...routes(worker),
  });
  return {
    vault: base("vault", "./release/vault/src/index.js"),
    gateway: {
      ...base("gateway", "./release/gateway/worker/index.js"),
      no_bundle: true,
      assets: { ...configs.gateway.assets, directory: "./release/gateway/console" },
      services: rename(configs.gateway),
      d1_databases: [{ binding: "DB", database_id: target.database.id, database_name: target.database.name, migrations_dir: "./release/gateway/migrations" }],
      ...(target.conversations === undefined ? {} : { r2_buckets: [{ binding: "CONVERSATIONS", bucket_name: target.conversations }] }),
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
  await cp(artifact.directory, join(dir, "release"), { recursive: true });
  for (const worker of WORKERS) await writePrivate(join(dir, `${worker}.json`), JSON.stringify(configs[worker], null, 2) + "\n");
  return dir;
}

// ---------------------------------------------------------------------------
// Cloudflare.

/** One Wrangler run against one Worker's generated config, pinned to its top level. */
function wrangler(cf: CloudflareClient, dir: string, worker: WorkerName, args: string[], options: { redact?: string[]; secretNames?: string[] } = {}): Promise<string> {
  return cf.run([...args, "--config", join(dir, `${worker}.json`), "--env", ""], { cwd: dir, ...options });
}

/** Deploys one Worker, with `secrets` in a private file that is deleted right after. */
async function deployWorker(cf: CloudflareClient, dir: string, worker: WorkerName, secrets?: Record<string, string>): Promise<void> {
  if (secrets === undefined) {
    await wrangler(cf, dir, worker, ["deploy"]);
    return;
  }
  const path = join(dir, `${worker}.secrets.json`);
  await rm(path, { force: true });
  try {
    await writePrivate(path, JSON.stringify(secrets));
    await wrangler(cf, dir, worker, ["deploy", "--secrets-file", path], { redact: Object.values(secrets), secretNames: Object.keys(secrets) });
  } finally {
    await rm(path, { force: true });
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
// Setup.

export async function deploymentSetup(ctx: Context, flags: Flags, deps: DeploymentDeps = defaultDeps()): Promise<SetupResult> {
  const artifact = await deps.loadRelease(flags["release-archive"]);
  const version = artifact.manifest.version;
  await deps.cf.authenticate(flags);
  const names = workerNames(flags.name ?? (await prompt("Gateway Worker name", flags, { defaultValue: DEFAULT_NAME })));
  const accountId = await deps.cf.account(flags);
  const recorded = await findRecord(deps.home, accountId, names.gateway);
  const workers = await deps.cf.all<WorkerScript>(`/accounts/${accountId}/workers/scripts`);
  const taken = WORKERS.map((worker) => names[worker]).filter((name) => workers.some((script) => script.id === name));
  if (taken.length > 0 && !recorded)
    fail(
      "worker_name_collision",
      `A Worker already uses the name ${taken.join(", ")}.`,
      "Choose another --name: setup never takes over existing Workers. To upgrade a v2 gateway, run agw deployment update. A v1 gateway stays as it is: install v2 beside it.",
    );
  if (recorded && taken.includes(names.gateway)) {
    const deployed = varsOf((await bindingsOf(deps.cf, accountId, names.gateway)) ?? []).DEPLOYMENT_ID;
    if (deployed !== undefined && deployed !== recorded.id)
      fail("deployment_identity_mismatch", `The Worker ${names.gateway} is not the installation this machine started.`, "Choose another --name.");
  }
  const mode = recorded?.vaultMode ?? vaultModeOf(flags["vault-mode"]);
  if (recorded && flags["vault-mode"] !== undefined && flags["vault-mode"] !== recorded.vaultMode)
    fail("conflicting_flags", `This installation was started in ${recorded.vaultMode} vault mode.`, `Run the same command without --vault-mode, or with --vault-mode ${recorded.vaultMode}.`);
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
    await verify(deps, accountId, names, await vaultVarsNow(deps, accountId, names), { gateway: recorded.url, relay: recorded.relayUrl }, recorded.version);
    return { alreadyInstalled: true, ...result(recorded), next: "Already installed. Run agw deployment update to install a newer release." };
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
    next: `Open ${url}/v2/ and sign up with ${allowedEmails.split(",")[0]}. Then run agw deployment connect --url ${url}.`,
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
      ? { ...releaseVault, RELAY_TICKET_PUBLIC_KEY: record.ticketPublicKey }
      : { ...Object.fromEntries(Object.entries(releaseVault).filter(([name]) => !name.startsWith("SECRET_VAULT_LOCAL_"))), SECRET_VAULT_MODE: "kms", RELAY_TICKET_PUBLIC_KEY: record.ticketPublicKey };
  return {
    accountId: record.accountId,
    names: record.names,
    database: { id: record.databaseId ?? "", name: record.databaseName },
    vars: {
      gateway: { CONSOLE_ORIGIN: record.url, DEPLOYMENT_ID: record.id, ALLOWED_REGISTRATION_EMAILS: record.allowedEmails, RELAY_URL: record.relayUrl },
      vault,
      relay: { ...(artifact.configs.relay.vars ?? {}), RELAY_TICKET_PUBLIC_KEY: record.ticketPublicKey },
    },
    domains: { gateway: [], vault: [], relay: [] },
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
  await deployWorker(cf, dir, "vault", vaultSecrets);
  if (record.phase === "prepared") await advance(home, record, "vault");
  ctx.say("Applying the database migrations.");
  await wrangler(cf, dir, "gateway", ["d1", "migrations", "apply", "DB", "--remote"]);
  ctx.say(`Deploying the gateway, ${record.names.gateway}.`);
  await deployWorker(cf, dir, "gateway", record.gatewaySecrets);
  // The gateway holds them now: they leave this machine for good.
  await advance(home, record, "deployed", { gatewaySecrets: undefined });
  ctx.say(`Deploying the relay, ${record.names.relay}.`);
  await deployWorker(cf, dir, "relay");
  ctx.say("Checking the deployment.");
  await verify(deps, record.accountId, record.names, vaultVars, { gateway: record.url, relay: record.relayUrl }, record.version);
  await advance(home, record, "ready");
}

async function vaultVarsNow(deps: DeploymentDeps, accountId: string, names: Names): Promise<Record<string, unknown>> {
  return varsOf((await bindingsOf(deps.cf, accountId, names.vault)) ?? []);
}

// ---------------------------------------------------------------------------
// Update.

/** The binding names a release's config declares, which an update keeps. */
function declaredBindings(config: ReleaseConfig): Set<string> {
  return new Set(
    [
      ...(config.services ?? []).map((service) => service.binding),
      ...(config.d1_databases ?? []).map((db) => db["binding"]),
      ...(config.durable_objects?.bindings ?? []).map((binding) => binding.name),
      config.assets?.["binding"],
    ].filter((name): name is string => typeof name === "string"),
  );
}

/** Bindings an update would drop: anything but variables, secrets and what the release declares. */
function unsupportedBindings(bindings: readonly WorkerBinding[], config: ReleaseConfig, extra: readonly string[] = []): string[] {
  const declared = declaredBindings(config);
  return bindings
    .filter((binding) => !["plain_text", "json", "secret_text"].includes(binding.type) && !declared.has(binding.name) && !extra.includes(binding.name))
    .map((binding) => binding.name);
}

export async function deploymentUpdate(ctx: Context, flags: Flags, deps: DeploymentDeps = defaultDeps()): Promise<UpdateResult> {
  const artifact = await deps.loadRelease(flags["release-archive"]);
  const toVersion = artifact.manifest.version;
  await deps.cf.authenticate(flags);
  const name = workerNames(flags.name ?? (await prompt("Gateway Worker name", flags, { defaultValue: DEFAULT_NAME }))).gateway;
  const accountId = await deps.cf.account(flags);
  const gateway = await bindingsOf(deps.cf, accountId, name);
  if (gateway === null) fail("worker_not_found", `There is no Worker named ${name} in Cloudflare account ${accountId}.`, "Check --name and --cloudflare-account-id.");
  const vaultBinding = gateway.find((binding) => binding.type === "service" && binding.name === "VAULT");
  if (!vaultBinding?.service)
    fail(
      "not_v2_gateway",
      `${name} is not a v2 gateway: it has no VAULT binding.`,
      "A v1 gateway is never updated to v2. Install v2 as new Workers beside it with agw deployment setup and another --name, then move your apps.",
    );
  const names: Names = { gateway: name, vault: vaultBinding.service, relay: workerNames(name).relay };
  const vault = await bindingsOf(deps.cf, accountId, names.vault);
  const relay = await bindingsOf(deps.cf, accountId, names.relay);
  if (vault === null) fail("worker_not_found", `The vault Worker ${names.vault} that ${name} is bound to does not exist.`, "Deploy it first with v2's deploy script.");
  if (relay === null || relay.find((binding) => binding.name === "MAIN")?.service !== name)
    fail("relay_not_found", `There is no relay Worker ${names.relay} bound to ${name}.`, "An update needs the relay named after the gateway, <name>-relay. Deploy with v2's deploy script instead.");
  const database = gateway.find((binding) => binding.type === "d1" && binding.name === "DB");
  if (!database?.id) fail("deployment_binding_missing", `${name} has no D1 DB binding.`);
  const conversations = gateway.find((binding) => binding.type === "r2_bucket" && binding.name === "CONVERSATIONS")?.bucket_name;
  const unsupported = [
    ...unsupportedBindings(gateway, artifact.configs.gateway, ["CONVERSATIONS"]).map((binding) => `${names.gateway}: ${binding}`),
    ...unsupportedBindings(vault, artifact.configs.vault).map((binding) => `${names.vault}: ${binding}`),
    ...unsupportedBindings(relay, artifact.configs.relay).map((binding) => `${names.relay}: ${binding}`),
  ];
  if (unsupported.length > 0)
    fail("deployment_binding_unsupported", `An update would drop bindings this release does not declare: ${unsupported.join(", ")}.`, "Keep deploying this customized gateway with v2's deploy script and your own profile.");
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
  const fromVersion = (await json(deps, `${url}/v2/console/capabilities`))?.serverVersion;
  if (typeof fromVersion !== "string") fail("gateway_unreachable", `The gateway at ${url} does not say which release it runs.`, "Check that it answers, then run the same command again.", 3);
  if (!artifact.manifest.upgradeFrom.includes(fromVersion))
    fail("unsupported_upgrade", `Release ${toVersion} cannot update a gateway at release ${fromVersion}.`, "Install the agw release that can, first. Nothing was changed.");
  const plan: UpdateResult = { accountId, workers: names, url, fromVersion, toVersion, vaultMode: vaultVars.SECRET_VAULT_MODE === "kms" ? "kms" : "local" };
  const domains = await deps.cf.all<WorkerDomain>(`/accounts/${accountId}/workers/domains`);
  const domainsOf = (worker: string) => domains.filter((domain) => domain.service === worker).map((domain) => domain.hostname);
  const dbName = (await resultOf<D1Database>(deps.cf, `/accounts/${accountId}/d1/database/${encodeURIComponent(database.id)}`)).name;
  // What the three Workers hold now: their variables, custom domains, database and bucket stay as they are.
  const target: Target = {
    accountId,
    names,
    database: { id: database.id, name: dbName },
    vars: { gateway: current.gateway, vault: vaultVars, relay: current.relay },
    domains: { gateway: domainsOf(names.gateway), vault: domainsOf(names.vault), relay: domainsOf(names.relay) },
    ...(conversations === undefined ? {} : { conversations }),
  };
  if (flags["dry-run"]) {
    checkConfigs(buildConfigs(artifact, target));
    return { dryRun: true, ...plan };
  }
  await confirm(`Update ${names.gateway}, ${names.vault} and ${names.relay} from ${fromVersion} to ${toVersion}? Database migrations cannot be rolled back automatically.`, flags);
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
