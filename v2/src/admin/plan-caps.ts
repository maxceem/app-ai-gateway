/**
 * The plan ceilings on stored settings: how many apps, provider connections
 * and active app keys an account may have (v1's `plan-caps.ts`, ported).
 *
 * The number comes from the plan and nowhere else. A plan without the key
 * leaves the resource unlimited, and a deployment with no billing service
 * (self-hosted) leaves every resource unlimited.
 *
 * The count and the insert are one SQL statement: the insert's `WHERE` holds
 * the count, so two creates at the same moment cannot both slip under the
 * ceiling. A hosted deployment that cannot read the plan refuses the create
 * (503, or 402 with no plan) instead of guessing "no ceiling": rows created
 * over a ceiling are never removed later.
 */
import { sql, type SQL } from "drizzle-orm";
import {
  BILLING_UNAVAILABLE_RETRY_AFTER_SECONDS,
  billingPlanLimits,
  getBillingAccess,
  requireActiveBilling,
} from "../billing/access.ts";
import type { PlanLimitKey } from "../contracts/billing.ts";
import { GatewayError } from "../core/errors.ts";

const CAPPED = {
  app: {
    limit: "maxApps",
    count: "SELECT COUNT(*) FROM app WHERE account_id = ?",
    subject: "apps",
  },
  provider: {
    limit: "maxProviders",
    count: "SELECT COUNT(*) FROM provider_connection WHERE account_id = ?",
    subject: "provider connections",
  },
  // Revoking is the only change a key's status makes, so nothing moves back
  // into `active` behind this count. An App Attest app's iOS shares count as
  // its keys (split keys, plan step 8j); an app has only one kind. Written
  // with one placeholder, as every count here.
  appKey: {
    limit: "maxActiveKeysPerApp",
    count:
      "SELECT (SELECT COUNT(*) FROM app_key WHERE app_id = scope.id AND status = 'active') + (SELECT COUNT(*) FROM app_key_share WHERE app_id = scope.id AND status = 'active') FROM (SELECT ? AS id) AS scope",
    subject: "active keys per app",
  },
  // A key the browser makes, while an account prepares for split keys: only keys with a keyslot count, so an
  // app at its ceiling can get its replacement before its old keys go. Turning split keys on revokes every
  // old key, and once they are on every active key has a keyslot, so this is then the count above.
  sealedAppKey: {
    limit: "maxActiveKeysPerApp",
    count:
      "SELECT (SELECT COUNT(*) FROM app_key k WHERE k.app_id = scope.id AND k.status = 'active' AND EXISTS (SELECT 1 FROM key_slot s WHERE s.credential_kind = 'api_key' AND s.credential_id = k.id)) + (SELECT COUNT(*) FROM app_key_share WHERE app_id = scope.id AND status = 'active') FROM (SELECT ? AS id) AS scope",
    subject: "active keys per app",
  },
  // Beside `sealedAppKey`: all of an app's active keys, old ones too, at most twice the ceiling. Keys made
  // while preparing stay active after a turn-off, without their keyslots, so preparing again can't add
  // keys beyond this. Halved in SQL, so the count is held to the same ceiling.
  appKeyWithReplacements: {
    limit: "maxActiveKeysPerApp",
    count:
      "SELECT ((SELECT COUNT(*) FROM app_key WHERE app_id = scope.id AND status = 'active') + (SELECT COUNT(*) FROM app_key_share WHERE app_id = scope.id AND status = 'active')) / 2 FROM (SELECT ? AS id) AS scope",
    subject: "active keys per app, with their replacements",
  },
} as const satisfies Record<string, { limit: PlanLimitKey; count: string; subject: string }>;

export type CappedResource = keyof typeof CAPPED;

export interface PlanCap {
  /** SQL to AND into the insert's `WHERE`, with its values. `1` when there is no ceiling. */
  readonly condition: string;
  readonly binds: readonly unknown[];
  /**
   * Explains an insert that wrote nothing. The guard refuses silently, so a
   * caller cannot tell a reached ceiling from another conflict: this counts
   * again, only on that path, and throws `409 billing_plan_limit_reached` if
   * the ceiling is what stopped it.
   */
  assertNotReached(): Promise<void>;
}

const UNCAPPED: PlanCap = { condition: "1", binds: [], assertNotReached: () => Promise.resolve() };

/**
 * The account's ceiling on one resource. `scopeId` is what the count is taken
 * over: the account for apps and connections, the app for its keys.
 */
export async function planCap(env: Env, db: D1Database, accountId: string, resource: CappedResource, scopeId: string = accountId): Promise<PlanCap> {
  const capped = CAPPED[resource];
  const limit = await planCeiling(env, accountId, resource);
  if (limit === undefined) return UNCAPPED;
  return {
    condition: `(${capped.count}) < ?`,
    binds: [scopeId, limit],
    async assertNotReached() {
      const used = (await db.prepare(`SELECT (${capped.count}) AS used`).bind(scopeId).first<number>("used")) ?? 0;
      if (used < limit) return;
      throw new GatewayError(409, "billing_plan_limit_reached", `This plan allows at most ${limit} ${capped.subject}`, undefined, {
        data: { limit, used },
      });
    },
  };
}

/**
 * The account's ceiling on one resource, or undefined for none. Throws 503
 * when the plan cannot be read, and 402 with no plan.
 */
export async function planCeiling(env: Env, accountId: string, resource: CappedResource): Promise<number | undefined> {
  const capped = CAPPED[resource];
  const access = requireActiveBilling(await getBillingAccess(env, accountId));
  try {
    return billingPlanLimits(access, [capped.limit])[capped.limit];
  } catch (error) {
    // A ceiling the plan data cannot give is a plan that cannot be read:
    // refuse the write as temporary, never guess "no ceiling".
    if (!(error instanceof GatewayError) || error.code !== "billing_unavailable") throw error;
    throw new GatewayError(503, "billing_unavailable", "The plan's limits could not be read, so nothing was saved; retry shortly", {
      "Retry-After": String(BILLING_UNAVAILABLE_RETRY_AFTER_SECONDS),
    });
  }
}

/**
 * A ceiling's condition as a drizzle fragment, for a write the operation
 * engine commits in its own batch (`./handoffs.ts`). The same SQL and values
 * as {@link PlanCap.condition}.
 */
export function capCondition(cap: PlanCap): SQL {
  const pieces = cap.condition.split("?");
  const chunks: SQL[] = [];
  pieces.forEach((piece, index) => {
    chunks.push(sql.raw(piece));
    if (index < pieces.length - 1) chunks.push(sql`${cap.binds[index]}`);
  });
  return sql.join(chunks);
}
