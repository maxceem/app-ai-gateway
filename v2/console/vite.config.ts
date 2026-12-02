import path from "node:path";
import { PRICE_FILE } from "../src/pricing/price-file.ts";
import type { Plugin } from "vite";
import { defineConfig } from "vitest/config";
import react from "@vitejs/plugin-react";
import tailwindcss from "@tailwindcss/vite";

/**
 * The v2 Worker's price list, published beside the console as
 * `/models.json`, as v1 publishes its own: a static file anyone can read.
 * The same merged file the gateway prices with: v1's, plus v2's own prices.
 */
function modelPrices(): Plugin {
  return {
    name: "model-prices",
    apply: "build",
    generateBundle() {
      this.emitFile({
        type: "asset",
        fileName: "models.json",
        source: `${JSON.stringify(PRICE_FILE, null, 2)}\n`,
      });
    },
  };
}

/** The paths the v2 Worker answers itself, sent to `wrangler dev` while developing. */
const WORKER_PATHS = ["/v2", "/mcp", "/oauth/authorize", "/oauth/token", "/oauth/revoke", "/oauth/device_authorization", "/.well-known"];

export default defineConfig({
  plugins: [react(), tailwindcss(), modelPrices()],
  resolve: {
    alias: {
      "@": path.resolve(import.meta.dirname, "./src"),
      // The v2 API's contracts: the operation catalog and its schemas. Plain
      // zod, with no Hono or Worker code behind it.
      "@contracts": path.resolve(import.meta.dirname, "../src/contracts"),
      // The built-in provider descriptions, for their operation names. The
      // contracts already import them, so the bundle gains nothing new.
      "@providers": path.resolve(import.meta.dirname, "../src/providers"),
      // The vault's own HPKE and keyslot code (plain WebCrypto, no Worker
      // code), so a keyslot the browser seals or opens is made exactly as the
      // vault makes and opens it (split keys, plan step 8j).
      "@vault": path.resolve(import.meta.dirname, "../vault/src"),
    },
  },
  server: {
    port: 5174,
    strictPort: true,
    // Run the v2 Worker with `wrangler dev` beside this server, on 8787 or on
    // the port `V2_WORKER_PORT` names. The browser's own host is passed on, so
    // the Worker builds its addresses (Google's return through
    // OAUTH_RELAY_URL, for one) for the console's origin, not for the Worker's.
    proxy: Object.fromEntries(
      WORKER_PATHS.map((prefix) => [prefix, { target: `http://localhost:${process.env.V2_WORKER_PORT || "8787"}`, changeOrigin: false }]),
    ),
  },
  test: {
    environment: "happy-dom",
    setupFiles: ["./src/test/setup.ts"],
    reporters: ["default", ["../../scripts/test-ledger/reporter.mjs", { suite: "v2-console" }]],
    restoreMocks: true,
    // The same settings as v1's console suite, for the same reasons: building
    // the test window is the cost, so workers reuse it across files.
    pool: "threads",
    isolate: false,
    testTimeout: 20_000,
  },
  build: {
    // The Worker serves `dist/` as its static assets, so a file at
    // `dist/assets/x.js` answers `/assets/x.js`.
    outDir: "dist",
    emptyOutDir: true,
    sourcemap: false,
  },
});
