/**
 * The hosted billing service's wire shapes, and the plan limits this gateway
 * reads out of a plan.
 *
 * Ported from v1's `src/contracts/billing.ts`: what the request path reads,
 * and the billing operations the console's billing page uses. The billing service is an optional service binding (`BILLING`):
 * a self-hosted deployment has none and has no plan allowance.
 *
 * Plain `zod`, as every contract module, so clients can import it.
 */
import { z } from "zod";

/** Subscription statuses, as spelled by the billing provider. */
export const BillingSubscriptionStatusSchema = z.enum([
  "on_trial",
  "active",
  "paused",
  "past_due",
  "unpaid",
  "cancelled",
  "expired",
]);

/**
 * Who bills the subscription. A plain string, not an enum: the billing service
 * may add a provider, and an account must never stop being read because of a
 * word this gateway does not know yet. A value it does not know offers no
 * self-service action.
 */
export const BillingSourceSchema = z.string().meta({
  description: "Who bills the subscription: `paddle`, `lemon_squeezy` or `manual` today. Others may be added; treat one you do not know as not self-service.",
});

/**
 * The only source whose subscriptions a person may cancel, resume or change
 * from the console. The billing service refuses any action on a Lemon Squeezy
 * subscription (`billing_subscription_other_provider`): it is managed from
 * Lemon Squeezy's own receipt email.
 */
export const SELF_SERVICE_BILLING_SOURCE = "paddle";

export const BillingPeriodSchema = z.enum(["month", "year"]);

/**
 * The plan an account is entitled to right now. `limits` is opaque to the
 * billing side and read only by this gateway (`PlanLimitsSchema`): a new
 * ceiling is a new key there and plan data on the billing side, never a change
 * to this shape.
 */
export const EntitledPlanSchema = z.object({
  planKey: z.string(),
  planName: z.string(),
  limits: z.unknown().optional(),
  /** True when it came from the service's default plan rather than a subscription. */
  isDefault: z.boolean(),
});

/** What the account is paying for, as the billing service stores it. */
export const SubscriptionStateSchema = z.object({
  subscriptionId: z.string().nullable(),
  status: BillingSubscriptionStatusSchema,
  planKey: z.string(),
  planName: z.string(),
  billingPeriod: BillingPeriodSchema.nullable(),
  renewsAt: z.string().nullable(),
  endsAt: z.string().nullable(),
  trialEndsAt: z.string().nullable(),
  source: BillingSourceSchema,
  /** This subscription generation. A new one starts a new allowance counter. */
  createdAt: z.string(),
  updatedAt: z.string(),
  /** The provider's renewal day, kept when a short month clamps the anchor. */
  billingAnchorDay: z.number().nullable(),
  /** The exact UTC origin of the subscription's monthly schedule. */
  billingAnchorAt: z.string(),
  billingScheduleUpdatedAt: z.string(),
});

/** What the billing service answers for one tenant. */
export const BillingAccessSchema = z.object({
  /** `null`: no entitlement at all, and app traffic is refused with 402. */
  plan: EntitledPlanSchema.nullable(),
  subscription: SubscriptionStateSchema.nullable(),
});

/**
 * The billing service's answer, plus the two states only the gateway can be
 * in: no billing service at all (self-hosted, unlimited), and a billing
 * service that could not be read (temporary; app traffic is served).
 */
export const GatewayBillingAccessSchema = z.discriminatedUnion("state", [
  z.object({ state: z.literal("self_hosted") }),
  z.object({ state: z.literal("unavailable"), billingErrorCode: z.string().optional() }),
  z.object({
    state: z.literal("billed"),
    plan: EntitledPlanSchema.nullable(),
    subscription: SubscriptionStateSchema.nullable(),
    /** The last reading the service gave, served while it cannot be reached. */
    stale: z.literal(true).optional(),
    billingErrorCode: z.string().optional(),
  }),
]);

/**
 * What a plan allows, read out of its opaque `limits` JSON. Every limit is a
 * whole count and every one is optional: absent means unlimited.
 *
 * `maxRequestsPerMonth` and `maxSessionMinutesPerMonth` are spent on the
 * request path, per plan period. `maxApps`, `maxProviders` and
 * `maxActiveKeysPerApp` are ceilings on stored settings, checked when an app,
 * a provider connection or an app key is created (v1's keys, without
 * `maxProviderGateways`: v2 has no gateway objects, D13).
 *
 * This is the plan allowance an account pays for. It never caps, and is never
 * read by, the limits an app sets on its own end users (`app_*`).
 */
export const PlanLimitsSchema = z.object({
  maxRequestsPerMonth: z.number().int().optional()
    .meta({ description: "Requests the account may send to providers per plan period." }),
  maxSessionMinutesPerMonth: z.number().int().optional()
    .meta({ description: "Live session minutes the account may use per plan period. Enforced once live sessions exist." }),
  maxApps: z.number().int().optional().meta({ description: "Apps the account may have." }),
  maxProviders: z.number().int().optional().meta({ description: "Provider connections the account may have, disabled ones included." }),
  maxActiveKeysPerApp: z.number().int().optional().meta({ description: "Active app keys one app may have." }),
});

/** Every plan limit key this gateway reads. */
export const PLAN_LIMIT_KEYS = [
  "maxRequestsPerMonth",
  "maxSessionMinutesPerMonth",
  "maxApps",
  "maxProviders",
  "maxActiveKeysPerApp",
] as const;
export type PlanLimitKey = (typeof PLAN_LIMIT_KEYS)[number];

/**
 * One plan limit as plan data may carry it. JSON has no integer type, so
 * `10000`, `10000.0` and `"10000"` mean the same; a fraction, a negative, a
 * boolean, `null`, an object or an empty string is not a count.
 */
export const PlanLimitInputSchema = z.union([z.number(), z.string().trim().min(1)])
  .transform(Number)
  .pipe(z.number().int().nonnegative())
  .optional();

/**
 * The features a plan can include or leave out, as a list of names under
 * `limits.includes` (v1's rule: no list means every feature). Renaming one is
 * a breaking change for every plan that lists it.
 */
export const PLAN_FEATURES = ["conversationStorage", "humanSupport"] as const;
export const PlanFeatureSchema = z.enum(PLAN_FEATURES);

/** Whether the account's plan includes each feature, as the gateway decides it. */
export const PlanFeatureAccessSchema = z.object(
  Object.fromEntries(PLAN_FEATURES.map((feature) => [feature, z.boolean()])) as Record<(typeof PLAN_FEATURES)[number], z.ZodBoolean>,
);

/**
 * The current plan period against the plan's request allowance. Only the
 * request path writes this count, so this is where a person sees it before
 * the allowance runs out.
 */
export const PlanAllowanceSchema = z.object({
  periodId: z.string().meta({ description: "The period: the plan's schedule and the period's start." }),
  periodStart: z.string().meta({ description: "When this period began (UTC, inclusive)." }),
  periodEnd: z.string().meta({ description: "When this period ends (UTC, exclusive)." }),
  used: z.number().int().meta({ description: "Requests sent to providers in this period, across all apps." }),
  limit: z.number().int().meta({ description: "The period's request limit." }),
  resetAt: z.string().meta({ description: "When the count resets; the same as periodEnd." }),
});

/** What a person may do about the subscription, decided here so no client restates the billing provider's rules. */
export const SubscriptionActionsSchema = z.object({
  cancel: z.boolean().meta({ description: "A self-service subscription can be cancelled: at the end of its period, or at once while it is paused." }),
  resume: z.boolean().meta({ description: "A cancelled self-service subscription can be resumed, on its own plan and period." }),
  change: z.boolean().meta({ description: "A live self-service subscription can move to another paid plan. Not while it is paused or cancelled." }),
  manual: z.boolean().meta({ description: "A grant made by hand, which no self-service action may change." }),
});

export const BillingStatusResponseSchema = z.object({
  access: GatewayBillingAccessSchema,
  limits: PlanLimitsSchema,
  features: PlanFeatureAccessSchema,
  allowance: PlanAllowanceSchema.nullable().meta({
    description: "Null when billing cannot be read, no plan resolves, or the plan sets no monthly request limit, which counts nothing.",
  }),
  actions: SubscriptionActionsSchema,
}).meta({ id: "BillingStatusResponse" });

export const BillingPlanOfferPriceSchema = z.object({
  billingPeriod: BillingPeriodSchema,
  priceAmountCents: z.number(),
  priceCurrency: z.string(),
});

export const BillingPlanOfferSchema = z.object({
  planKey: z.string(),
  name: z.string(),
  description: z.string(),
  features: z.array(z.string()),
  limits: z.unknown().optional(),
  trialDays: z.number(),
  prices: z.array(BillingPlanOfferPriceSchema),
});

export const BillingPlansResponseSchema = z.object({ plans: z.array(BillingPlanOfferSchema) }).meta({ id: "BillingPlansResponse" });

/** The plan and period a purchase, change or resume names. */
export const BillingPlanSelectionSchema = z.object({
  planKey: z.string().min(1).max(100),
  billingPeriod: BillingPeriodSchema,
}).meta({ id: "BillingPlanSelection" });

/**
 * The subscription the console showed when the dialog opened: its id, `null`
 * where it showed none. The billing service refuses a write on another
 * subscription (`subscription_changed`) rather than act on what the person
 * never saw.
 */
const ShownSubscription = {
  subscriptionId: z.string().min(1).max(200).nullable(),
};

/**
 * The price the console showed for the plan and period asked for, in the
 * catalog's smallest unit. A change bills without another screen, so the
 * billing service refuses another amount (`price_changed`) rather than
 * charge it.
 */
export const ShownPriceSchema = z.object({
  priceAmountCents: z.number().int(),
}).meta({ id: "BillingShownPrice" });

/**
 * A checkout. The gateway chooses where the provider sends the person back
 * (the console's own pages); there is nothing to choose here.
 */
export const BillingCheckoutRequestSchema = BillingPlanSelectionSchema.extend({}).meta({ id: "BillingCheckoutRequest" });

/** A change, on the subscription the console showed, at the price it showed. */
export const BillingChangeRequestSchema = BillingPlanSelectionSchema.extend({
  ...ShownSubscription,
  price: ShownPriceSchema,
}).meta({ id: "BillingChangeRequest" });

/**
 * A resume, on the subscription the console showed, on that subscription's
 * own plan and period. It continues at the subscription's own price, which
 * may differ from today's catalog, so it names none.
 */
export const BillingResumeRequestSchema = BillingPlanSelectionSchema.extend({ ...ShownSubscription }).meta({
  id: "BillingResumeRequest",
});

/** A cancel, on the account and subscription the console showed. */
export const BillingCancelRequestSchema = z.object(ShownSubscription).meta({ id: "BillingCancelRequest" });

export const BillingCheckoutResponseSchema = z.object({ url: z.string() }).meta({ id: "BillingCheckoutResponse" });

/** A change or a resume. `requiredActionUrl` is the provider page a payment method has to be confirmed on first. */
export const BillingChangeResponseSchema = z.object({
  ok: z.literal(true),
  requiredActionUrl: z.string().optional(),
}).meta({ id: "BillingChangeResponse" });

export const BillingCancelResponseSchema = z.object({ ok: z.literal(true) }).meta({ id: "BillingCancelResponse" });


/**
 * The account's plan, as `account status` shows it beside who is calling.
 * Left out on a deployment without billing.
 */
export const SessionBillingSchema = z.object({
  state: z.enum(["billed", "unavailable"]),
  planName: z.string().nullable().meta({ description: "A name to show; null when there is none or it cannot be read." }),
  allowance: PlanAllowanceSchema.pick({ used: true, limit: true, resetAt: true }).nullable().meta({
    description: "This period's requests against its limit; null when there is no limit or it cannot be read.",
  }),
});

export type BillingSubscriptionStatus = z.infer<typeof BillingSubscriptionStatusSchema>;
export type EntitledPlan = z.infer<typeof EntitledPlanSchema>;
export type SubscriptionState = z.infer<typeof SubscriptionStateSchema>;
export type BillingAccess = z.infer<typeof BillingAccessSchema>;
export type GatewayBillingAccess = z.infer<typeof GatewayBillingAccessSchema>;
export type PlanLimits = z.infer<typeof PlanLimitsSchema>;
export type PlanFeature = (typeof PLAN_FEATURES)[number];
export type PlanFeatureAccess = z.infer<typeof PlanFeatureAccessSchema>;
export type PlanAllowance = z.infer<typeof PlanAllowanceSchema>;
export type SubscriptionActions = z.infer<typeof SubscriptionActionsSchema>;
export type BillingStatusResponse = z.infer<typeof BillingStatusResponseSchema>;
export type BillingPeriod = z.infer<typeof BillingPeriodSchema>;
export type BillingPlanOffer = z.infer<typeof BillingPlanOfferSchema>;
export type BillingCheckoutResponse = z.infer<typeof BillingCheckoutResponseSchema>;
export type BillingChangeResponse = z.infer<typeof BillingChangeResponseSchema>;
export type BillingCancelResponse = z.infer<typeof BillingCancelResponseSchema>;
export type SessionBilling = z.infer<typeof SessionBillingSchema>;
export type BillingChangeRequest = z.infer<typeof BillingChangeRequestSchema>;
