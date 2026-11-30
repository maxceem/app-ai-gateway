/**
 * A mock of the hosted billing service, for the v2 test deployment only
 * (plan D17), through a `BillingWorker` entrypoint, as the real service is:
 * the read the request path makes (`getTenantAccess`), and the billing page's
 * calls (plans, checkout, change, resume, cancel, trial).
 *
 * It holds no state and moves no money. Its checkout is a URL on `.invalid`,
 * which never resolves; a change, resume or cancel is acknowledged and
 * changes nothing.
 *
 * It makes the real service's checks of what the person saw:
 * - a change, resume or cancel that names another subscription than the one
 *   it reports (none) is `billing_subscription_changed`;
 * - a change at another price than its catalog's is `billing_price_changed`;
 * - a resume on another plan or period than the subscription's is
 *   `billing_resume_plan_change`.
 *
 * Unlike the real service, it also refuses a write that leaves a check out,
 * or a resume that names a price, because this gateway never sends one.
 *
 * Plans come from the `PLANS` variable in this Worker's config: JSON mapping
 * an account (tenant) id to its plan's `limits`. Every other account gets the
 * default plan, which has no limits. Change the variable and redeploy to
 * change a plan.
 *
 * Deploy: `pnpm exec wrangler deploy -c smoke/billing-mock/wrangler.jsonc`.
 */
import { WorkerEntrypoint } from "cloudflare:workers";

interface MockEnv {
  PLANS?: string;
}

/** The same shape the gateway reads (`src/contracts/billing.ts`). */
interface TenantAccess {
  plan: { planKey: string; planName: string; limits?: unknown; isDefault: boolean } | null;
  subscription: null;
}

function plans(env: MockEnv): Record<string, Record<string, unknown>> {
  try {
    const parsed: unknown = JSON.parse(env.PLANS ?? "{}");
    return typeof parsed === "object" && parsed !== null ? (parsed as Record<string, Record<string, unknown>>) : {};
  } catch {
    return {};
  }
}

/** The plans on offer: the free default, and one paid plan whose prices are fixtures. */
const OFFERS = [
  { planKey: "free", name: "Free", description: "The default plan", features: ["No card needed"], trialDays: 0, prices: [] },
  {
    planKey: "smoke-pro",
    name: "Smoke Pro",
    description: "A paid plan for the smoke checks",
    features: ["More requests"],
    trialDays: 14,
    prices: [{ billingPeriod: "month", priceAmountCents: 1900, priceCurrency: "USD" }],
  },
];

/** Not a plan: a checkout for it is refused as one blocked by an older checkout. */
const CHECKOUT_NOT_CLOSED_PLAN = "smoke-checkout-not-closed";

/** A refusal as the real service throws it: its code in the error's name, which survives RPC. */
function refusal(code: string): Error {
  const error = new Error(code);
  error.name = `BillingHttpError:${code}`;
  return error;
}

/** What the gateway sends with a change or a resume: what the person saw. */
interface PlanChangeInput {
  planKey: string;
  billingPeriod: string;
  expectedSubscriptionId?: string | null;
  expectedPriceAmountCents?: number;
}

function offered(planKey: string): void {
  if (!OFFERS.some((offer) => offer.planKey === planKey && offer.prices.length > 0)) throw refusal("billing_plan_not_found");
}

/** Every account holds no subscription here, so only `null` is the one it reports. */
function sameSubscription(input: { expectedSubscriptionId?: string | null }): void {
  if (input.expectedSubscriptionId === undefined) throw refusal("mock_expected_subscription_missing");
  if (input.expectedSubscriptionId !== null) throw refusal("billing_subscription_changed");
}

function samePrice(input: PlanChangeInput): void {
  const price = OFFERS.find((offer) => offer.planKey === input.planKey)?.prices.find((entry) => entry.billingPeriod === input.billingPeriod);
  if (price === undefined) throw refusal("billing_plan_price_not_found");
  if (input.expectedPriceAmountCents === undefined) throw refusal("mock_expected_price_missing");
  if (input.expectedPriceAmountCents !== price.priceAmountCents) throw refusal("billing_price_changed");
}

/**
 * What a resume acts on here: a cancelled subscription on the paid plan,
 * monthly. A resume keeps its plan and period, as the real service's does.
 */
const RESUMED = { planKey: "smoke-pro", billingPeriod: "month" };

/** A change, checked as the real service checks it. */
function planChange(input: PlanChangeInput): { ok: true } {
  offered(input.planKey);
  samePrice(input);
  sameSubscription(input);
  return { ok: true };
}

/** A resume: the subscription's own plan and period, at its own price, so no price is checked. */
function resumed(input: PlanChangeInput): { ok: true } {
  offered(input.planKey);
  if (input.planKey !== RESUMED.planKey || input.billingPeriod !== RESUMED.billingPeriod) {
    throw refusal("billing_resume_plan_change");
  }
  if (input.expectedPriceAmountCents !== undefined) throw refusal("mock_resume_price_sent");
  sameSubscription(input);
  return { ok: true };
}

export class BillingWorker extends WorkerEntrypoint<MockEnv> {
  async listPlans(): Promise<{ plans: typeof OFFERS }> {
    return { plans: OFFERS };
  }

  async createCheckout(input: { tenantId: string; planKey: string }): Promise<{ url: string }> {
    // A plan key the smoke checks use to stand for "an older checkout could
    // not be closed": the real service then makes no new checkout.
    if (input.planKey === CHECKOUT_NOT_CLOSED_PLAN) throw refusal("billing_checkout_not_closed");
    offered(input.planKey);
    // `.invalid` never resolves: nothing can be bought here.
    return { url: `https://checkout.invalid/smoke/${encodeURIComponent(input.planKey)}` };
  }

  async changePlan(input: PlanChangeInput): Promise<{ ok: true }> {
    return planChange(input);
  }

  async resumeSubscription(input: PlanChangeInput): Promise<{ ok: true }> {
    return resumed(input);
  }

  async cancelSubscription(input: { expectedSubscriptionId?: string | null }): Promise<{ ok: true }> {
    sameSubscription(input);
    return { ok: true };
  }

  async getTenantAccess(input: { serviceId: string; tenantId: string }): Promise<TenantAccess> {
    const limits = plans(this.env)[input.tenantId];
    // A default plan for every account: a plan with limits is still the
    // default one, so its months run from the account's creation day.
    return {
      plan: limits === undefined
        ? { planKey: "free", planName: "Free", isDefault: true }
        : { planKey: "smoke", planName: "Smoke", limits, isDefault: true },
      subscription: null,
    };
  }
}

export default {
  fetch(): Response {
    return new Response("Billing mock: reached only through its service binding.\n", { status: 404 });
  },
};
