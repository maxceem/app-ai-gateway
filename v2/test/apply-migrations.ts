import { env } from "cloudflare:workers";
import { abortAllDurableObjects, applyD1Migrations, reset } from "cloudflare:test";
import { afterAll, beforeAll, beforeEach, vi } from "vitest";
import { clearCaches, forgetTestAccount, pauseLedgerWork } from "./helpers.ts";
import { localVault } from "./local-vault.ts";
import { forgetSplitKeys } from "./split-keys.ts";
import { setVaultForTests } from "../src/vault/client.ts";

// The files of one Vitest worker share one Workers runtime (`isolate: false`
// in `vitest.config.ts`), so the app's modules load once per worker, not once
// per file. Each file still starts as if it had the runtime to itself: empty
// storage, fresh Durable Objects, empty caches, and the real clock and globals.
beforeAll(async () => {
  await reset();
  await abortAllDurableObjects();
  await applyD1Migrations(env.DB, env.TEST_MIGRATIONS);
  forgetTestAccount();
  forgetSplitKeys();
  clearCaches();
  setVaultForTests(localVault);
});

afterAll(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

// The ledger objects set no alarm unless a test lets them (`allowLedgerWork()`):
// an alarm would run the real sweep and nightly clean-up at the real time, over
// rows each test dates at its own, and an alarm left set keeps the run from
// ending. Paused from the start, so writes in `beforeAll` set none either.
pauseLedgerWork();
beforeEach(() => pauseLedgerWork());
