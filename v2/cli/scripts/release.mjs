// Builds the gateway release agw 2 installs (v1's `cli/scripts/release.mjs`,
// ported to v2's three Workers), then the CLI bundle that carries its digests:
//
//   pnpm --filter @app-ai-gateway/agw-v2 release:build
//
// writes
// - `v2/cli/dist/release/<version>/`: the release tree, which a CLI built from
//   this checkout installs directly (the contributor flow);
// - `v2/cli/dist/gateway-<version>.tar.gz`: the same tree, the GitHub release
//   asset a published CLI downloads;
// - `v2/cli/dist/release-integrity.json`: where that asset will be and what it
//   hashes to, which `build.mjs` inlines into the bundle.
//
// The tree:
// - `gateway/worker/index.js` and `gateway/console/`: `v2/scripts/build-prebuilt.ts`'s
//   build, from the tracked `wrangler.jsonc` alone;
// - `gateway/migrations/`: the D1 migrations;
// - `vault/src/` and `relay/src/`: the plain files as they are, with no build;
// - `<worker>/wrangler.json`: each tracked `wrangler.jsonc`, as JSON;
// - `manifest.json`: every file's SHA-256.
//
// It runs in the release's build job, which holds no secret.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import { cp, mkdir, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { gzipSync } from "node:zlib";

const cli = fileURLToPath(new URL("../", import.meta.url));
const v2 = join(cli, "..");
const packaged = JSON.parse(await readFile(join(cli, "package.json"), "utf8"));
const gatewayVersion = JSON.parse(await readFile(join(v2, "package.json"), "utf8")).version;
const version = packaged.version;
// The CLI installs exactly one gateway release: its own number.
if (version !== gatewayVersion) throw new Error(`v2/cli/package.json is ${version} but v2/package.json is ${gatewayVersion}; raise them together.`);
const wrangler = packaged.dependencies?.wrangler;
if (typeof wrangler !== "string" || !/^\d+\.\d+\.\d+$/u.test(wrangler)) throw new Error("v2/cli/package.json must pin wrangler to an exact version");
const declared = packaged.upgradeFrom ?? [];
if (!Array.isArray(declared) || declared.some((v) => typeof v !== "string" || !/^\d+\.\d+\.\d+$/u.test(v) || v === version))
  throw new Error("v2/cli/package.json upgradeFrom must list earlier released versions only");
// A release always accepts its own version; anything earlier is a claim about the schema only a person can make.
const upgradeFrom = [version, ...declared];

const dist = join(cli, "dist");
const out = join(dist, "release", version);
await rm(join(dist, "release"), { recursive: true, force: true });
await mkdir(out, { recursive: true });
for (const entry of await readdir(dist)) if (entry.startsWith("gateway-") && entry.endsWith(".tar.gz")) await rm(join(dist, entry), { force: true });

function run(command, args, cwd) {
  const result = spawnSync(command, args, { cwd, stdio: "inherit", env: { ...process.env, WRANGLER_SEND_METRICS: "false" } });
  if (result.status !== 0) throw new Error(`${command} ${args.join(" ")} failed`);
}
const prebuilt = join(v2, "dist", "agw-release");
run(process.execPath, ["--experimental-strip-types", join(v2, "scripts", "build-prebuilt.ts"), prebuilt], v2);
await cp(join(prebuilt, "worker"), join(out, "gateway", "worker"), { recursive: true });
await cp(join(prebuilt, "console"), join(out, "gateway", "console"), { recursive: true });
await rm(prebuilt, { recursive: true, force: true });
await cp(join(v2, "migrations"), join(out, "gateway", "migrations"), { recursive: true, filter: (source) => !source.split("/").includes("meta") });
for (const worker of ["vault", "relay"]) await cp(join(v2, worker, "src"), join(out, worker, "src"), { recursive: true });

const { experimental_readRawConfig } = await import("wrangler");
const tracked = (path) => {
  const { $schema: _schema, ...config } = experimental_readRawConfig({ config: path }).rawConfig;
  return config;
};
const gateway = tracked(join(v2, "wrangler.jsonc"));
// The prebuilt bundle, its console and its migrations; the install names the database.
gateway.main = "./worker/index.js";
gateway.no_bundle = true;
gateway.assets = { ...gateway.assets, directory: "./console" };
gateway.d1_databases = [{ binding: "DB", migrations_dir: "migrations" }];
await writeFile(join(out, "gateway", "wrangler.json"), JSON.stringify(gateway, null, 2) + "\n");
for (const worker of ["vault", "relay"]) {
  const config = tracked(join(v2, worker, "wrangler.jsonc"));
  if (config.main !== "src/index.js" || config.no_bundle !== true) throw new Error(`v2/${worker}/wrangler.jsonc must upload src/index.js unbundled`);
  await writeFile(join(out, worker, "wrangler.json"), JSON.stringify(config, null, 2) + "\n");
}

const files = {};
async function walk(dir) {
  for (const entry of await readdir(join(out, dir), { withFileTypes: true })) {
    const path = dir ? `${dir}/${entry.name}` : entry.name;
    if (entry.isDirectory()) await walk(path);
    else if (entry.isFile()) files[path] = createHash("sha256").update(await readFile(join(out, path))).digest("hex");
    else throw new Error("A release cannot contain links");
  }
}
await walk("");
const serialized = JSON.stringify({ format: 1, version, node: "22.19.0", wrangler, schema: 1, upgradeFrom, files }, null, 2) + "\n";
await writeFile(join(out, "manifest.json"), serialized);

// Packed with the system's tar, in ustar, which is the only format `src/archive.ts` reads back.
const members = (await readdir(out)).sort();
const packed = spawnSync("tar", ["--format", "ustar", "--numeric-owner", "-cf", "-", "-C", out, ...members], { maxBuffer: 256 * 1024 * 1024 });
if (packed.status !== 0 || !packed.stdout?.length) throw new Error(`Packing the release archive failed: ${packed.stderr ?? ""}`);
const compressed = gzipSync(packed.stdout, { level: 9 });
await writeFile(join(dist, `gateway-${version}.tar.gz`), compressed);

// A fork publishing its own builds points this at its own releases.
const base = process.env.AGW_RELEASE_URL_BASE ?? "https://github.com/maxceem/app-ai-gateway/releases/download";
await writeFile(
  join(dist, "release-integrity.json"),
  JSON.stringify({
    version,
    url: `${base}/v${version}/gateway-${version}.tar.gz`,
    sha256: createHash("sha256").update(compressed).digest("hex"),
    manifest: createHash("sha256").update(serialized).digest("hex"),
  }),
);
// Last, so the bundle inlines the integrity file just written.
await import("./build.mjs");
console.log(`Built the gateway release ${version} and agw with its digests.`);
