import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { cacheEnabled, passedWith, rememberPass, SCOPES, scopeKey } from "../scripts/check-cache.mjs";

/** A git repository with a v1 file, a v2 file, a shared root file and an ignored one. */
function repository() {
  const root = mkdtempSync(join(tmpdir(), "agw-check-cache-"));
  const git = (...args) => execFileSync("git", args, { cwd: root, stdio: "ignore" });
  git("init", "-q");
  mkdirSync(join(root, "src"));
  mkdirSync(join(root, "v2"));
  writeFileSync(join(root, "src", "a.ts"), "v1\n");
  writeFileSync(join(root, "v2", "b.ts"), "v2\n");
  writeFileSync(join(root, "package.json"), "{}\n");
  writeFileSync(join(root, ".gitignore"), ".dev.vars\n");
  git("add", ".");
  git("-c", "user.name=t", "-c", "user.email=t@example.test", "commit", "-q", "-m", "first");
  return { root, git, keys: () => ({ v1: scopeKey(root, SCOPES.v1), v2: scopeKey(root, SCOPES.v2) }) };
}

test("a scope's key changes only when a file in that scope changes, and a commit alone changes nothing", (t) => {
  const { root, git, keys } = repository();
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const first = keys();

  writeFileSync(join(root, "v2", "b.ts"), "v2 changed\n");
  const edited = keys();
  assert.equal(edited.v1, first.v1, "a v2 edit leaves v1 alone");
  assert.notEqual(edited.v2, first.v2);

  git("add", ".");
  git("-c", "user.name=t", "-c", "user.email=t@example.test", "commit", "-q", "-m", "second");
  assert.deepEqual(keys(), edited, "committing the same files keeps both keys");

  writeFileSync(join(root, "package.json"), '{"a":1}\n');
  const shared = keys();
  assert.notEqual(shared.v1, edited.v1, "a shared root file is in both scopes");
  assert.notEqual(shared.v2, edited.v2);

  writeFileSync(join(root, "src", "new.ts"), "new\n");
  assert.notEqual(keys().v1, shared.v1, "a new file counts before it is added");

  rmSync(join(root, "src", "a.ts"));
  const removed = keys();
  writeFileSync(join(root, ".dev.vars"), "SECRET=x\n");
  assert.deepEqual(keys(), removed, "an ignored file does not count");
  writeFileSync(join(root, "src", "a.ts"), "v1\n");
  assert.notEqual(keys().v1, removed.v1, "a deleted file counts");
});

test("a pass is remembered per step and key, and CI or CHECK_CACHE=0 skips nothing", (t) => {
  const root = mkdtempSync(join(tmpdir(), "agw-check-cache-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  assert.equal(passedWith(root, "v2:test", "k1"), false);
  rememberPass(root, "v2:test", "k1");
  assert.equal(passedWith(root, "v2:test", "k1"), true);
  assert.equal(passedWith(root, "v2:test", "k2"), false);
  assert.equal(passedWith(root, "test:worker", "k1"), false);

  assert.equal(cacheEnabled({}), true);
  assert.equal(cacheEnabled({ CI: "" }), false, "CI counts as set even when empty");
  assert.equal(cacheEnabled({ CHECK_CACHE: "0" }), false);
});
