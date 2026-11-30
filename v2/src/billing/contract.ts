/**
 * The hosted billing service, as this gateway calls it through the optional
 * `BILLING` service binding (v1's contract, ported).
 *
 * Only the hosted deployment binds it, in its gitignored deployment config.
 * A deployment without it is self-hosted: no plan, no allowance, and every
 * billing operation answers 404.
 *
 * Keep this file free of implementation: it is the wire contract with
 * whatever Worker is bound on the other side, and a changed field breaks it.
 */
import type {
  BillingAccess,
  BillingCancelResponse,
  BillingChangeResponse,
  BillingCheckoutResponse,
  BillingPeriod,
  BillingPlanOffer,
} from "../contracts/billing.ts";

/**
 * The RPC surface the binding exposes. Every call names this product
 * (`serviceId`) and, where it acts on one, the account (`tenantId`).
 */
export interface BillingRuntime {
  getTenantAccess(input: { serviceId: string; tenantId: string }): Promise<BillingAccess>;
  listPlans(input: { serviceId: string }): Promise<{ plans: BillingPlanOffer[] }>;
  createCheckout(input: {
    serviceId: string;
    tenantId: string;
    planKey: string;
    billingPeriod: BillingPeriod;
    successUrl?: string | undefined;
    cancelUrl?: string | undefined;
  }): Promise<BillingCheckoutResponse>;
  changePlan(input: BillingPlanChangeInput): Promise<BillingChangeResponse>;
  /**
   * A resume keeps the subscription's own plan, period and price, which may
   * differ from today's catalog: it takes no price. Another plan or period is
   * `billing_resume_plan_change` (409).
   */
  resumeSubscription(input: BillingResumeInput): Promise<BillingChangeResponse>;
  cancelSubscription(input: { serviceId: string; tenantId: string } & ExpectedSubscription): Promise<BillingCancelResponse>;
}

/**
 * The subscription the person saw, as `getTenantAccess` reported it. The
 * billing service refuses the call with `billing_subscription_changed` (409)
 * when the subscription it would act on has another id. `null` means the
 * person saw none. Checked only when it is sent.
 */
export interface ExpectedSubscription {
  expectedSubscriptionId?: string | null;
}

/** A resume: the subscription's own plan and period. */
export interface BillingResumeInput extends ExpectedSubscription {
  serviceId: string;
  tenantId: string;
  planKey: string;
  billingPeriod: BillingPeriod;
}

/**
 * A change. The price is the amount the person saw in `listPlans` for this
 * plan and period. The billing service refuses another amount with
 * `billing_price_changed` (409).
 */
export interface BillingPlanChangeInput extends BillingResumeInput {
  expectedPriceAmountCents?: number;
}

/** The binding, if this deployment has one. It is not in the tracked `wrangler.jsonc`, so not in `Env`. */
export function billingBinding(env: Env): BillingRuntime | null {
  const binding = (env as { BILLING?: BillingRuntime }).BILLING;
  return binding === undefined || binding === null ? null : binding;
}

const ERROR_NAME_PREFIX = "BillingHttpError";

/**
 * The billing service's stable error code from anything it threw. Workers RPC
 * keeps only the standard `Error` fields, so the code is also in `name`
 * (`BillingHttpError:service_not_found`); this reads whichever arrived.
 */
export function billingErrorCodeOf(error: unknown): string | null {
  if (typeof error !== "object" || error === null) return null;
  const code = (error as { code?: unknown }).code;
  if (typeof code === "string" && code.length > 0) return code;
  const name = (error as { name?: unknown }).name;
  if (typeof name === "string" && name.startsWith(`${ERROR_NAME_PREFIX}:`)) {
    return name.slice(ERROR_NAME_PREFIX.length + 1) || null;
  }
  return null;
}
