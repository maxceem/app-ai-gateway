import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";

// A type check rather than `node --check`: the CLI is TypeScript now, and
// syntax was never what these files needed checking for. The same compiler the
// rest of the repository uses (`scripts/typecheck.mjs`), over `tsconfig.json`,
// which covers `src` and `test`.
const result = spawnSync(
  process.execPath,
  [fileURLToPath(new URL("../../../scripts/typecheck.mjs", import.meta.url)), fileURLToPath(new URL("../", import.meta.url))],
  { stdio: "inherit" },
);
if (result.status) process.exit(result.status);
await import("./build.mjs");
