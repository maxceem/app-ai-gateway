/**
 * The gateway release agw 2 installs (`src/release.ts`): what stands between a
 * self-hosted deployment and a substituted gateway, vault or relay is the pair
 * of digests built into the bundle. Every archive here is built locally and
 * the download is always stubbed; no test reaches the network.
 */
import { test, type TestContext } from "node:test";
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { gzipSync } from "node:zlib";
import { release, type ReleaseSource } from "../src/release.ts";
import { VERSION, WRANGLER_VERSION, type ReleaseIntegrity } from "../src/manifest.ts";
import { hasCode } from "./helpers.ts";

const digest = (data: Buffer | string): string => createHash("sha256").update(data).digest("hex");

const FILES: Record<string, string> = {
  "gateway/worker/index.js": "export default {};\n",
  "gateway/migrations/0000_initial.sql": "SELECT 1;\n",
  "gateway/wrangler.json": JSON.stringify({ name: "app-ai-gateway-v2", main: "./worker/index.js" }),
  "vault/src/index.js": "export default {};\n",
  "vault/wrangler.json": JSON.stringify({ name: "app-ai-gateway-v2-vault", main: "src/index.js" }),
  "relay/src/index.js": "export default {};\n",
  "relay/wrangler.json": JSON.stringify({ name: "app-ai-gateway-v2-relay", main: "src/index.js" }),
};

/** A release tree as `scripts/release.mjs` lays it out, with `files` over the defaults. */
async function tree(directory: string, files: Record<string, string> = {}, listed = FILES): Promise<string> {
  const all = { ...FILES, ...files };
  for (const [path, text] of Object.entries(all)) {
    await mkdir(dirname(join(directory, path)), { recursive: true });
    await writeFile(join(directory, path), text);
  }
  const serialized = JSON.stringify({
    format: 1,
    version: VERSION,
    node: "22.19.0",
    wrangler: WRANGLER_VERSION,
    schema: 1,
    upgradeFrom: [VERSION],
    files: Object.fromEntries(Object.keys(listed).map((path) => [path, digest(FILES[path]!)])),
  }, null, 2) + "\n";
  await writeFile(join(directory, "manifest.json"), serialized);
  return serialized;
}

function pack(directory: string): Buffer {
  const packed = spawnSync("tar", ["--format", "ustar", "--numeric-owner", "-cf", "-", "-C", directory, "gateway", "manifest.json", "relay", "vault"]);
  assert.equal(packed.status, 0, String(packed.stderr));
  return gzipSync(packed.stdout, { level: 9 });
}

async function fixture(t: TestContext, files: Record<string, string> = {}) {
  const root = await mkdtemp(join(tmpdir(), "agw-v2-release-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const serialized = await tree(join(root, "tree"), files);
  const archive = pack(join(root, "tree"));
  const integrity: ReleaseIntegrity = { url: "https://example.invalid/gateway.tar.gz", sha256: digest(archive), manifest: digest(serialized) };
  return { root, cache: join(root, "cache"), installed: join(root, "installed"), archive, integrity };
}

const noDownload = async (): Promise<Buffer> => {
  throw new Error("the release was downloaded when it should not have been");
};

test("a downloaded release is verified, cached, read as three Workers, and not downloaded again", async (t) => {
  const f = await fixture(t);
  const asked: string[] = [];
  const source: ReleaseSource = { cache: f.cache, integrity: f.integrity, download: async (url) => (asked.push(url), f.archive) };
  const first = await release(f.installed, source);
  assert.deepEqual(asked, [f.integrity.url]);
  assert.deepEqual(Object.keys(first.configs), ["gateway", "vault", "relay"]);
  assert.equal(first.configs.vault.name, "app-ai-gateway-v2-vault");
  const second = await release(f.installed, source);
  assert.equal(asked.length, 1);
  assert.equal(second.directory, first.directory);
  assert.deepEqual(await readdir(f.cache), [VERSION]);
});

test("an archive that does not match the built-in digest never reaches the disk", async (t) => {
  const f = await fixture(t);
  const other = await fixture(t, { "vault/src/index.js": "export default { substituted: true };\n" });
  await assert.rejects(release(f.installed, { cache: f.cache, integrity: f.integrity, download: async () => other.archive }), hasCode("release_integrity"));
  assert.deepEqual(await readdir(f.cache).catch(() => []), []);
});

test("a vault file changed inside a correctly hashed archive is caught by its own digest", async (t) => {
  const f = await fixture(t);
  await writeFile(join(f.root, "tree", "vault/src/index.js"), "export default { swapped: true };\n");
  const archive = pack(join(f.root, "tree"));
  const integrity = { ...f.integrity, sha256: digest(archive) };
  await assert.rejects(release(f.installed, { cache: f.cache, integrity, download: async () => archive }), (error: unknown) => hasCode("release_integrity")(error) && (error as Error).message === "Release asset integrity check failed.");
});

test("a release whose manifest leaves out a Worker's config is refused", async (t) => {
  const root = await mkdtemp(join(tmpdir(), "agw-v2-release-"));
  t.after(() => rm(root, { recursive: true, force: true }));
  const { "relay/wrangler.json": _relay, ...listed } = FILES;
  await tree(join(root, "installed", "release", VERSION), {}, listed);
  await assert.rejects(release(join(root, "installed"), { integrity: null, download: noDownload }), hasCode("release_integrity"));
});

test("a local archive is accepted without the network, and a build with no release refuses", async (t) => {
  const f = await fixture(t);
  const path = join(f.root, `gateway-${VERSION}.tar.gz`);
  await writeFile(path, f.archive);
  const artifact = await release(f.installed, { cache: f.cache, integrity: f.integrity, archive: path, download: noDownload });
  assert.equal(JSON.parse(await readFile(join(artifact.directory, "manifest.json"), "utf8")).version, VERSION);
  await assert.rejects(release(join(f.root, "elsewhere"), { cache: join(f.root, "c2"), integrity: null, download: noDownload }), hasCode("release_missing"));
});
