import { createRequire } from "node:module";

/**
 * Where this CLI's gateway release is published, and what it must hash to
 * (v1's, unchanged). The release is not inside the npm package: it is one
 * asset on a GitHub release, downloaded once and cached. These two digests
 * are built into the bundle, so npm's own signature covers them, and GitHub is
 * only ever allowed to supply bytes that match them.
 */
export interface ReleaseIntegrity {
  url: string;
  /** Of the `.tar.gz`, checked before a byte of it is extracted. */
  sha256: string;
  /** Of the release's `manifest.json`, which names every file's digest. */
  manifest: string;
}

/** What the bundle is built with, from `v2/cli/package.json`. */
interface CliManifest {
  version: string;
  /** The Wrangler the deployment commands drive, pinned to an exact version. */
  wrangler: string;
  /** Null in a checkout that has not run the release build (`scripts/release.mjs`). */
  release: ReleaseIntegrity | null;
}

/**
 * `esbuild` inlines it through `define` when the bundle is built, so the
 * published `dist/agw.mjs` reads no file. Running the sources straight from
 * the repository, as the tests do, reads `package.json` instead, with no
 * release: a source run uses the release tree a contributor built.
 */
declare const __AGW_MANIFEST__: CliManifest | undefined;

function fromPackageJson(): CliManifest {
  const packaged = createRequire(import.meta.url)("../package.json") as { version?: unknown; dependencies?: Record<string, unknown> };
  const wrangler = packaged.dependencies?.["wrangler"];
  if (typeof packaged.version !== "string" || typeof wrangler !== "string")
    throw new Error("v2/cli/package.json must declare a version and a pinned wrangler dependency");
  return { version: packaged.version, wrangler, release: null };
}

const manifest: CliManifest = typeof __AGW_MANIFEST__ === "object" && __AGW_MANIFEST__ !== null ? __AGW_MANIFEST__ : fromPackageJson();

export const VERSION: string = manifest.version;

/** The Wrangler a packaged release is built with and must be driven by. */
export const WRANGLER_VERSION: string = manifest.wrangler;

/** The published gateway archive this bundle accepts, or null in a checkout. */
export const RELEASE: ReleaseIntegrity | null = manifest.release ?? null;
