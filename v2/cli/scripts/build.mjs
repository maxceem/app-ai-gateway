import { build } from "esbuild";
import { chmod, mkdir, readFile } from "node:fs/promises";

const manifest = JSON.parse(await readFile(new URL("../package.json", import.meta.url), "utf8"));
const wrangler = manifest.dependencies?.wrangler;
if (typeof wrangler !== "string" || !/^\d+\.\d+\.\d+$/u.test(wrangler))
  throw new Error(`v2/cli/package.json must pin wrangler to an exact version; found ${JSON.stringify(wrangler)}`);

/**
 * Where the bundle expects its gateway release, and what it must hash to:
 * `scripts/release.mjs` writes it, then builds the bundle, which inlines it.
 * Anything but a complete record for this exact version counts as no release,
 * so a file left by an earlier build is ignored.
 */
async function releaseIntegrity() {
  let recorded;
  try {
    recorded = JSON.parse(await readFile(new URL("../dist/release-integrity.json", import.meta.url), "utf8"));
  } catch {
    return null;
  }
  const sha = (value) => typeof value === "string" && /^[0-9a-f]{64}$/u.test(value);
  if (recorded.version !== manifest.version || typeof recorded.url !== "string" || !sha(recorded.sha256) || !sha(recorded.manifest)) return null;
  return { url: recorded.url, sha256: recorded.sha256, manifest: recorded.manifest };
}

await mkdir(new URL("../dist", import.meta.url), { recursive: true });
await build({
  entryPoints: [new URL("../src/bin.ts", import.meta.url).pathname],
  outfile: new URL("../dist/agw.mjs", import.meta.url).pathname,
  bundle: true,
  platform: "node",
  format: "esm",
  target: "node22",
  banner: { js: "#!/usr/bin/env node" },
  // Wrangler is a dependency of the package, run as its own process.
  external: ["wrangler"],
  // Inlines the version, the pinned Wrangler and the release's digests, so the
  // bundle reads no `package.json`. Running the sources directly reads the same file.
  define: { __AGW_MANIFEST__: JSON.stringify({ version: manifest.version, wrangler, release: await releaseIntegrity() }) },
});
await chmod(new URL("../dist/agw.mjs", import.meta.url), 0o755);
