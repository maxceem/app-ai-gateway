import { availableParallelism } from "node:os";
import { fileURLToPath } from "node:url";
import { cacheEnabled, passedWith, rememberPass, SCOPES, scopeKey } from "./check-cache.mjs";
import { runStep, silenceLimitMs } from "./check-step.mjs";

const projectRoot = fileURLToPath(new URL("..", import.meta.url));

// Every step is a package.json script, run exactly as `pnpm run <name>` would
// run it. This file only decides what runs alongside what; the commands
// themselves live in package.json and are not repeated here.
//
// One scheduler behind three entry points, so each tier gets the same pooling:
//
//   check   the type checks and the generated-document check, a few seconds
//   test    both suites, a couple of minutes, because every Vitest worker boots
//           the Workers runtime and replays the D1 migrations
//   verify  everything, and no slower than `test` alone: the checks finish
//           inside the shadow of the suites rather than after them
//
// Declared longest-first, which is the order the scheduler starts them in, so
// the two slow suites claim a slot before the short steps can crowd them out.
// `verify` is every step rather than a third list, so a step added here reaches
// it without being named twice.
//
// Each step names the files it reads: `v1` is everything but `v2/`, `v2` is
// `v2/` with the shared root files, and `all` is the whole repository
// (`scripts/check-cache.mjs`). Locally, a step is skipped when no file in its
// scope changed since it last passed, so a v2 change skips v1's suites.
const steps = [
  { name: "cli:check", tier: "check", scope: "v1" },
  { name: "cli:test", tier: "test", scope: "v1" },
  { name: "test:worker", tier: "test", scope: "v1", watch: true },
  { name: "v2:test", tier: "test", scope: "v2", watch: true },
  { name: "console:test", tier: "test", scope: "v1" },
  { name: "v2:console:test", tier: "test", scope: "v2" },
  { name: "v2:scripts:test", tier: "test", scope: "v2" },
  { name: "docs:typecheck", tier: "check", scope: "all" },
  { name: "typecheck:bindings", tier: "check", scope: "v1" },
  { name: "openapi:check", tier: "check", scope: "v1" },
  { name: "suites:check", tier: "check", scope: "v1" },
  { name: "typecheck:worker", tier: "check", scope: "v1" },
  { name: "console:typecheck", tier: "check", scope: "v1" },
  { name: "test:deploy-script", tier: "test", scope: "v1" },
  { name: "test:swift-publish", tier: "test", scope: "v1" },
  { name: "test:release-script", tier: "test", scope: "v1" },
  { name: "test:prices-deploy", tier: "test", scope: "v1" },
  { name: "test:price-update", tier: "test", scope: "v1" },
  { name: "test:indexnow", tier: "test", scope: "v1" },
  { name: "test:test-ledger", tier: "test", scope: "all" },
  { name: "test:check-script", tier: "test", scope: "all" },
  { name: "smoke:check", tier: "check", scope: "v1" },
  { name: "smoke:test", tier: "test", scope: "v1" },
  { name: "v2:check", tier: "check", scope: "v2" },
  { name: "v2:console:check", tier: "check", scope: "v2" },
  { name: "v2:cli:check", tier: "check", scope: "v2" },
  { name: "v2:cli:test", tier: "test", scope: "v2" },
  { name: "v2:timers:check", tier: "check", scope: "v2" },
];

const tier = process.argv[2];
if (tier !== "check" && tier !== "test" && tier !== "verify") {
  console.error("usage: node scripts/check.mjs <check|test|verify>");
  process.exit(2);
}
const selected = steps
  .filter((step) => tier === "verify" || step.tier === tier)
  .map((step) => step.name);
const scopeOf = new Map(steps.map((step) => [step.name, step.scope]));

// The key of each scope's files as they are now, and the steps it lets this run skip.
// CHECK_CACHE=0 still records each pass, so the next run can skip it.
const salt = [process.version, process.platform, process.arch, process.env.TYPECHECK_COMPILER ?? ""].join(" ");
const keys = new Map();
if (process.env.CI === undefined) {
  for (const scope of new Set(selected.map((name) => scopeOf.get(name)).filter(Boolean))) {
    keys.set(scope, scopeKey(projectRoot, SCOPES[scope], salt));
  }
}
const keyOf = (name) => keys.get(scopeOf.get(name));
const skipped = cacheEnabled() ? selected.filter((name) => keyOf(name) !== undefined && passedWith(projectRoot, name, keyOf(name))) : [];

const pnpm = process.env.npm_execpath ?? "pnpm";
const runsUnderNode = pnpm.endsWith(".cjs") || pnpm.endsWith(".js") || pnpm.endsWith(".mjs");

// A watched step that prints nothing for this long is stopped and fails
// (`scripts/check-step.mjs`). Only the Worker test suites are watched: their
// test pool can freeze, and they print as each test file finishes. Other steps,
// such as a type check, may stay silent for their whole run.
const watched = new Set(steps.filter((step) => step.watch).map((step) => step.name));
let silenceMs;
try {
  silenceMs = silenceLimitMs();
} catch (error) {
  console.error(error.message);
  process.exit(2);
}

function run(name) {
  const args = ["run", name];
  const options = { cwd: projectRoot, silenceMs: watched.has(name) ? silenceMs : 0 };
  return runsUnderNode ? runStep(name, process.execPath, [pnpm, ...args], options) : runStep(name, pnpm, args, options);
}

// A pool rather than fixed lanes: the steps differ in cost by more than an
// order of magnitude, so hand-pairing them into lanes leaves one idle. Three
// slots is the useful width — the two test suites already run their own worker
// pools underneath, and a fourth concurrent step only makes them contend.
const slots = Math.max(2, Math.min(3, Math.floor(availableParallelism() / 4)));

for (const name of selected) console.log(`  ${skipped.includes(name) ? "SKIP" : "..."} ${name}`);
if (skipped.length > 0) {
  console.log(`\nSkipped ${skipped.length} step${skipped.length === 1 ? "" : "s"}: no file in their scope changed since they last passed. CHECK_CACHE=0 runs them.`);
}

const started = Date.now();
const queue = selected.filter((name) => !skipped.includes(name));
const results = [];
let failed = false;

await Promise.all(
  Array.from({ length: slots }, async () => {
    // Stop taking work once something has failed: the run already has to be
    // fixed and repeated, so later steps would only add noise and delay.
    while (queue.length > 0 && !failed) {
      const result = await run(queue.shift());
      results.push(result);
      if (!result.ok) failed = true;
      else if (keyOf(result.name) !== undefined) rememberPass(projectRoot, result.name, keyOf(result.name));
    }
  }),
);

const failures = results.filter((result) => !result.ok);
for (const failure of failures) {
  console.error(`\n${"=".repeat(70)}\n${failure.name} failed\n${"=".repeat(70)}\n${failure.output}`);
}

const total = Math.round((Date.now() - started) / 1000);
if (failures.length > 0) {
  const notRun = selected.length - skipped.length - results.length;
  console.error(
    `\n${tier} failed in ${total}s: ${failures.map((f) => f.name).join(", ")}` +
      (notRun > 0 ? ` (${notRun} step${notRun === 1 ? "" : "s"} not run)` : ""),
  );
  process.exit(1);
}
console.log(`\n${tier} passed in ${total}s`);
