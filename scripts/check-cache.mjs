import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { lstatSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";

// Remembers which steps of `scripts/check.mjs` passed on this machine, and on
// which files. A step whose files are the same as when it last passed is
// skipped. Most work touches only v1 or only v2, so `verify` then runs only
// the half that changed.
//
// A step's files are the git-tracked and new (not ignored) files in its scope,
// read as they are on disk. The key is built from their contents, not from the
// commit, so committing alone does not make a step run again. A change to an
// ignored file, such as `.dev.vars`, does not count.
//
// Nothing is skipped when CI is set, or when CHECK_CACHE=0.

/** Top-level folders only v1 uses. v2 reads none of them. */
const V1_ONLY = ["app-ai-gateway-swift/", "assets/", "cli/", "console/", "deploy/", "docs/", "examples/", "migrations/", "openapi/", "smoke/", "src/", "test/"];

/**
 * Which files each scope covers. Shared root files, such as `package.json`,
 * the lockfile and `scripts/`, are in both, so a change there runs both.
 */
export const SCOPES = {
  all: () => true,
  v1: (path) => !path.startsWith("v2/"),
  v2: (path) => !V1_ONLY.some((folder) => path.startsWith(folder)),
};

/** Whether this run may skip steps. */
export function cacheEnabled(env = process.env) {
  return env.CI === undefined && env.CHECK_CACHE !== "0";
}

const git = (root, args, input) => execFileSync("git", args, { cwd: root, encoding: "utf8", input, maxBuffer: 64 * 1024 * 1024 });

/**
 * A hash of the contents of every file in a scope, plus `salt`. It changes
 * when any of those files is changed, added or removed.
 */
export function scopeKey(root, inScope, salt = "") {
  const blobs = new Map();
  for (const entry of git(root, ["ls-files", "--stage", "-z"]).split("\0")) {
    if (entry === "") continue;
    const tab = entry.indexOf("\t");
    const path = entry.slice(tab + 1);
    if (inScope(path)) blobs.set(path, entry.slice(0, tab).split(" ")[1]);
  }
  // Files that differ from the index, or that git does not track yet: read from disk.
  const changed = [];
  for (const entry of git(root, ["status", "--porcelain=v1", "-z", "--untracked-files=all", "--no-renames"]).split("\0")) {
    if (entry.length < 4) continue;
    const path = entry.slice(3);
    if (!inScope(path)) continue;
    blobs.delete(path);
    let file = false;
    try {
      file = lstatSync(join(root, path)).isFile();
    } catch {
      // Deleted: it stays out of the key.
    }
    if (file) changed.push(path);
  }
  if (changed.length > 0) {
    const hashes = git(root, ["hash-object", "--stdin-paths"], `${changed.join("\n")}\n`).trim().split("\n");
    changed.forEach((path, index) => blobs.set(path, hashes[index]));
  }
  const hash = createHash("sha256").update(`${salt}\0`);
  for (const path of [...blobs.keys()].sort()) hash.update(`${path}\0${blobs.get(path)}\0`);
  return hash.digest("hex");
}

/** Where the key of each step's last pass is kept. Inside `node_modules`, so it is never committed. */
const keyFile = (root, step) => join(root, "node_modules", ".cache", "check", `${step.replaceAll(/[^\w.-]/gu, "_")}.key`);

/** Whether `step` last passed with exactly this key. */
export function passedWith(root, step, key) {
  try {
    return readFileSync(keyFile(root, step), "utf8") === key;
  } catch {
    return false;
  }
}

/** Remembers that `step` passed with this key. */
export function rememberPass(root, step, key) {
  const file = keyFile(root, step);
  mkdirSync(join(file, ".."), { recursive: true });
  writeFileSync(file, key);
}
