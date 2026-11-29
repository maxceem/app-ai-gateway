/**
 * The gateway release `agw deployment setup` and `update` install (v1's
 * `cli/src/release.ts`, ported to v2's three Workers).
 *
 * One archive, `gateway-<version>.tar.gz`, built by `scripts/release.mjs`:
 *
 * - `gateway/`: the prebuilt gateway (`worker/index.js`), its console and its
 *   D1 migrations;
 * - `vault/src/` and `relay/src/`: the vault and the relay, plain files with no
 *   build, exactly as the tag has them;
 * - one `wrangler.json` per Worker, from its tracked `wrangler.jsonc`;
 * - `manifest.json`, naming every file's SHA-256.
 *
 * The archive is matched against the digest built into this bundle before a
 * byte of it is extracted, and every file against the manifest before it is
 * used.
 */
import { readFile, lstat, mkdir, rename, rm, writeFile } from "node:fs/promises";
import { join, dirname } from "node:path";
import { fileURLToPath } from "node:url";
import { createHash, randomBytes } from "node:crypto";
import { fail } from "./common.ts";
import { readArchive, ARCHIVE_LIMIT } from "./archive.ts";
import { VERSION, WRANGLER_VERSION, RELEASE, type ReleaseIntegrity } from "./manifest.ts";
import { cacheDirectory, protectedDirectory } from "./state.ts";

/** The deployable gateway release this CLI installs. */
export interface ReleaseManifest {
  format: number;
  version: string;
  node: string;
  wrangler: string;
  schema: number;
  /** The gateway releases this one may update, its own included. */
  upgradeFrom: string[];
  files: Record<string, string>;
}

/** A Wrangler configuration the packaged release deploys with. */
export interface ReleaseConfig {
  name?: string;
  main?: string;
  vars?: Record<string, unknown>;
  services?: { binding?: string; service?: string; entrypoint?: string }[];
  assets?: Record<string, unknown>;
  d1_databases?: Record<string, unknown>[];
  durable_objects?: { bindings?: { name?: string; class_name?: string }[] };
  [key: string]: unknown;
}

export const WORKERS = ["gateway", "vault", "relay"] as const;
export type WorkerName = (typeof WORKERS)[number];

export interface ReleaseArtifact {
  directory: string;
  manifest: ReleaseManifest;
  configs: Record<WorkerName, ReleaseConfig>;
}

/**
 * The seams around obtaining the archive, all of them defaulted. `integrity`
 * is a parameter only so the tests can exercise the download and cache paths
 * without a published build; no command passes it.
 */
export interface ReleaseSource {
  /** A `.tar.gz` already on disk, for a firewalled or air-gapped install. */
  archive?: string | undefined;
  /** Where verified releases are kept, one directory per version. */
  cache?: string | undefined;
  integrity?: ReleaseIntegrity | null | undefined;
  download?: ((url: string) => Promise<Buffer>) | undefined;
}

const digest = (data: Buffer | string): string => createHash("sha256").update(data).digest("hex");

const DOWNLOAD_HINT = "Check network access, or pass --release-archive with a copy downloaded elsewhere.";

/** Fetches the archive, with nothing trusted about what comes back but its size. */
async function fetchArchive(url: string): Promise<Buffer> {
  let response: Response;
  try {
    response = await fetch(url, { redirect: "follow", signal: AbortSignal.timeout(300_000), headers: { "user-agent": `agw/${VERSION}` } });
  } catch {
    fail("release_download", `Cannot download the gateway release from ${url}.`, DOWNLOAD_HINT, 3);
  }
  if (!response.ok) fail("release_download", `Downloading the gateway release from ${url} failed with HTTP ${response.status}.`, DOWNLOAD_HINT, 3);
  const body = Buffer.from(await response.arrayBuffer());
  // Only a memory guard: whether these are the right bytes is the digest's to say.
  if (body.length > ARCHIVE_LIMIT) fail("release_download", "The downloaded gateway release exceeds its size limit.", undefined, 3);
  return body;
}

/** Writes the verified members of an archive into a directory of its own. */
async function extract(archive: Buffer, directory: string): Promise<void> {
  await mkdir(directory, { recursive: true, mode: 0o700 });
  for (const entry of readArchive(archive)) {
    const path = join(directory, entry.path);
    if (entry.directory) {
      await mkdir(path, { recursive: true, mode: 0o700 });
      continue;
    }
    await mkdir(dirname(path), { recursive: true, mode: 0o700 });
    // `wx` into a directory this call created: two entries claiming one path fail here.
    await writeFile(path, entry.data, { mode: 0o600, flag: "wx" });
  }
}

/**
 * The cached release for this version, downloaded and verified if it is
 * absent. It is extracted beside the cache path and renamed into place only
 * once the archive and its manifest both match, so a refused or interrupted
 * download never leaves anything a later run would trust.
 */
async function cachedRelease(version: string, integrity: ReleaseIntegrity, source: ReleaseSource): Promise<string> {
  const root = source.cache ?? join(cacheDirectory(), "releases");
  const directory = join(root, version);
  const cached = await readFile(join(directory, "manifest.json")).catch(() => null);
  if (cached && digest(cached) === integrity.manifest) return directory;
  const supplied = source.archive ?? process.env["AGW_RELEASE_ARCHIVE"] ?? undefined;
  const archive = supplied
    ? await readFile(supplied).catch(() =>
        fail("release_unavailable", `Cannot read the gateway release archive at ${supplied}.`, "Supply the gateway-<version>.tar.gz asset published with this CLI release.", 4),
      )
    : await (source.download ?? fetchArchive)(integrity.url);
  if (digest(archive) !== integrity.sha256)
    fail("release_integrity", "The gateway release archive does not match the digest built into this CLI.", "Nothing was extracted. Obtain the archive published with this CLI version.", 4);
  await protectedDirectory(root);
  const staging = join(root, `.${version}-${randomBytes(8).toString("hex")}`);
  try {
    await extract(archive, staging);
    const manifest = await readFile(join(staging, "manifest.json")).catch(() => null);
    if (!manifest || digest(manifest) !== integrity.manifest)
      fail("release_integrity", "The gateway release archive does not contain the expected manifest.", "Nothing was installed. Obtain the archive published with this CLI version.", 4);
    await rm(directory, { recursive: true, force: true });
    await rename(staging, directory);
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
  return directory;
}

const RELEASE_MISSING_HINT = "Install a published release; repository contributors run pnpm --filter @app-ai-gateway/agw-v2 release:build.";

export async function release(base: string = dirname(fileURLToPath(import.meta.url)), source: ReleaseSource = {}): Promise<ReleaseArtifact> {
  const [major, minor] = process.versions.node.split(".").map(Number);
  if (major === undefined || minor === undefined || major < 22 || (major === 22 && minor < 19)) fail("unsupported_runtime", "Node.js 22.19.0 or newer is required.");
  const integrity = source.integrity === undefined ? RELEASE : source.integrity;
  // A release tree beside the bundle wins: the contributor flow, where the
  // release build has just made the gateway this CLI is tried against. A
  // published CLI never has one.
  const packaged = join(base, "release", VERSION);
  const local = await lstat(packaged).catch(() => null);
  let directory: string;
  if (local?.isDirectory()) directory = packaged;
  else if (integrity) directory = await cachedRelease(VERSION, integrity, source);
  else fail("release_missing", "This CLI build does not know where to obtain its deployable release.", RELEASE_MISSING_HINT, 4);
  let serialized: string;
  try {
    serialized = await readFile(join(directory, "manifest.json"), "utf8");
  } catch {
    fail("release_missing", "The deployable release is missing its manifest.", RELEASE_MISSING_HINT, 4);
  }
  // Every file digest below is read out of this document, so it is worth only what its own digest is.
  if (integrity && digest(serialized) !== integrity.manifest) fail("release_integrity", "Release manifest integrity check failed.", undefined, 4);
  const manifest = JSON.parse(serialized) as ReleaseManifest;
  if (manifest.format !== 1 || manifest.version !== VERSION || manifest.wrangler !== WRANGLER_VERSION || manifest.schema !== 1 || !Array.isArray(manifest.upgradeFrom))
    fail("release_incompatible", "Release compatibility does not match this CLI.", undefined, 4);
  for (const [path, hash] of Object.entries(manifest.files)) {
    if (path.startsWith("/") || path.split(/[\\/]/u).some((part) => part === ".." || part === "")) fail("release_integrity", "Release includes an unsafe path.", undefined, 4);
    const info = await lstat(join(directory, path)).catch(() => null);
    if (!info?.isFile() || info.isSymbolicLink() || digest(await readFile(join(directory, path))) !== hash)
      fail("release_integrity", "Release asset integrity check failed.", undefined, 4);
  }
  const configs = {} as Record<WorkerName, ReleaseConfig>;
  for (const worker of WORKERS) {
    const path = `${worker}/wrangler.json`;
    // Only files the manifest vouches for are read.
    if (manifest.files[path] === undefined) fail("release_integrity", `Release is missing ${path}.`, undefined, 4);
    configs[worker] = JSON.parse(await readFile(join(directory, path), "utf8")) as ReleaseConfig;
  }
  return { directory, manifest, configs };
}
