// @ts-check
/**
 * The test deployment's vault entry point: the `main` of its own gitignored
 * `vault/wrangler.<profile>.jsonc`, never of the tracked config. It is the
 * normal vault (`src/index.js`), plus Cloudflare AI Gateway's stand-in, the
 * smoke mock, read from the `TEST_CLOUDFLARE_AI_GATEWAY_ORIGIN` variable. The
 * normal entry point never reads that variable, so a released vault that
 * inherits it still sends only to Cloudflare. The deploy takes this file only
 * beside a gateway built with the same stand-in, and never in a prebuilt
 * deploy (`scripts/deploy-lib.ts`).
 */
import Vault, { RelayKeys as Keys } from "./src/index.js";
import { useCloudflareStandIn } from "./src/call.js";

/** @typedef {import("./src/seal.js").VaultEnv} VaultEnv */

export default class TestVault extends Vault {
  /** @param {ExecutionContext} ctx @param {VaultEnv} env */
  constructor(ctx, env) {
    useCloudflareStandIn(env.TEST_CLOUDFLARE_AI_GATEWAY_ORIGIN);
    super(ctx, env);
  }
}

export class RelayKeys extends Keys {
  /** @param {ExecutionContext} ctx @param {VaultEnv} env */
  constructor(ctx, env) {
    useCloudflareStandIn(env.TEST_CLOUDFLARE_AI_GATEWAY_ORIGIN);
    super(ctx, env);
  }
}
