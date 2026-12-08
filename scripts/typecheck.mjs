// Type checks one TypeScript program: `node scripts/typecheck.mjs [project]`.
// The project is a folder with a tsconfig.json, or the tsconfig itself, and
// defaults to the current folder. Other arguments go to the compiler.
//
// TYPECHECK_COMPILER picks the compiler:
// - `tsrs`, the default on your machine: a Rust port of the TypeScript 7
//   compiler. It checks the same rules three to five times faster than tsgo.
// - `tsgo`, the default when CI is set: TypeScript's own native compiler. CI
//   keeps it, so the compiler TypeScript ships stays the gate.
//
// Each program runs on one thread. `pnpm run check` already runs several
// programs side by side, so more threads would only compete for the CPU.
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

const COMPILERS = ["tsrs", "tsgo"];

const chosen = process.env.TYPECHECK_COMPILER || (process.env.CI === undefined ? "tsrs" : "tsgo");
if (!COMPILERS.includes(chosen)) {
  console.error(`TYPECHECK_COMPILER is "${chosen}". Use one of: ${COMPILERS.join(", ")}.`);
  process.exit(2);
}

const [project = ".", ...rest] = process.argv.slice(2);
const bin = fileURLToPath(new URL(`../node_modules/.bin/${chosen}`, import.meta.url));
const result = spawnSync(bin, ["--noEmit", "--singleThreaded", "--project", project, ...rest], { stdio: "inherit" });
if (result.error) {
  console.error(`Could not run ${chosen}: ${result.error.message}`);
  process.exit(2);
}
process.exit(result.status ?? 1);
