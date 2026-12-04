/**
 * Step 7b-8: the hosted billing page's operations (v1's `billing.test.ts` and
 * `plan-features.test.ts`, ported), the token exchange and `/me` left free of
 * billing, and the plan and allowance `account status` shows.
 *
 * The billing service is always a fake here: nothing is bought, charged or
 * sent to a payment provider.
 */
import { env } from "cloudflare:workers";
import { createExecutionContext, waitOnExecutionContext } from "cloudflare:test";
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi, type MockInstance } from "vitest";
import worker from "../src/index.ts";
import {
  BILLING_ACCESS_CACHE_TTL_MS,
  CONSOLE_BILLING_DEADLINE_MS,
  getAppTrafficBillingAccess,
  getBillingAccess,
  requirePlanFeature,
} from "../src/billing/access.ts";
import { BILLING_CHECKOUT_DEADLINE_MS, paymentPage, readCatalog } from "../src/admin/billing.ts";
import type { BillingRuntime } from "../src/billing/contract.ts";
import { clearCaches, LOAD_MANAGEMENT_TIMEOUT_MS, loadManagement, seedHuman, seedManagementKey, useFakeClock } from "./helpers.ts";

beforeAll(loadManagement, LOAD_MANAGEMENT_TIMEOUT_MS);

const API = "https://gateway.test";
const CONSOLE = "https://console.gateway.test";

let errorLog: MockInstance<typeof console.error>;

/** The events logged at the error level, by name. */
function loggedErrors(): string[] {
  return errorLog.mock.calls.map((call) => {
    try {
      return (JSON.parse(String(call[0])) as { message: string }).message;
    } catch {
      return "";
    }
  });
}

beforeEach(() => {
  clearCaches();
  vi.spyOn(console, "warn").mockImplementation(() => undefined);
  errorLog = vi.spyOn(console, "error").mockImplementation(() => undefined);
  vi.spyOn(console, "log").mockImplementation(() => undefined);
});

afterEach(() => {
  vi.useRealTimers();
  vi.restoreAllMocks();
});

/**
 * Holds the clock still at the moment the test runs, and answers the monthly
 * period the fake subscription (anchored on the 1st) is in then, so no
 * expectation depends on the day the suite runs.
 */
function frozenPeriod(): { periodStart: string; resetAt: string } {
  const now = Date.now();
  vi.useFakeTimers({ toFake: ["Date"], now });
  const at = new Date(now);
  return {
    periodStart: new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth(), 1)).toISOString(),
    resetAt: new Date(Date.UTC(at.getUTCFullYear(), at.getUTCMonth() + 1, 1)).toISOString(),
  };
}

type Caller = { cookie: string } | { key: string };

async function send(caller: Caller, method: string, path: string, body?: unknown, environment: Env = env) {
  const headers = new Headers({ "content-type": "application/json" });
  if ("key" in caller) headers.set("authorization", `Bearer ${caller.key}`);
  else {
    headers.set("cookie", caller.cookie);
    headers.set("x-console-request", "1");
  }
  const ctx = createExecutionContext();
  const response = await worker.fetch(
    new Request(`${API}${path}`, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) }),
    environment,
    ctx,
  );
  await waitOnExecutionContext(ctx);
  const text = await response.text();
  return { status: response.status, body: (text ? JSON.parse(text) : null) as Record<string, any> };
}

const SUBSCRIPTION = {
  subscriptionId: "sub_1",
  status: "active",
  planKey: "growth",
  planName: "Growth",
  billingPeriod: "month",
  renewsAt: "2027-01-01T00:00:00.000Z",
  endsAt: null,
  trialEndsAt: null,
  source: "paddle",
  createdAt: "2026-11-01T00:00:00.000Z",
  updatedAt: "2026-11-01T00:00:00.000Z",
  billingAnchorDay: 1,
  billingAnchorAt: "2026-11-01T00:00:00.000Z",
  billingScheduleUpdatedAt: "2026-11-01T00:00:00.000Z",
} as const;

const PLANS = [
  { planKey: "free", name: "Free", description: "To start", features: ["1,000 requests"], trialDays: 0, prices: [] },
  {
    planKey: "growth",
    name: "Growth",
    description: "For apps in production",
    features: ["100,000 requests"],
    trialDays: 14,
    prices: [{ billingPeriod: "month", priceAmountCents: 1900, priceCurrency: "USD" }],
  },
];

/** A billing service fake that records every call, answering with `access` until told otherwise. */
function billingFake(initial: { plan: unknown; subscription: unknown } | "down" | "stalled") {
  const calls: { method: string; input: Record<string, unknown> }[] = [];
  const state = {
    access: initial,
    fail: null as string | null,
    /** What createCheckout waits for before answering; unset answers at once. */
    checkoutGate: null as Promise<void> | null,
    checkoutUrl: "https://checkout.example.test/c/1",
    actionUrl: "https://pay.example.test/confirm",
  };
  const record = (method: string, input: Record<string, unknown>) => {
    calls.push({ method, input });
    if (state.fail !== null) {
      const error = new Error("refused");
      error.name = `BillingHttpError:${state.fail}`;
      throw error;
    }
  };
  const service = {
    getTenantAccess: async (input: Record<string, unknown>) => {
      calls.push({ method: "getTenantAccess", input });
      if (state.access === "stalled") return new Promise(() => undefined);
      if (state.access === "down") throw new Error("billing down");
      return state.access;
    },
    listPlans: async (input: Record<string, unknown>) => (record("listPlans", input), { plans: PLANS }),
    createCheckout: async (input: Record<string, unknown>) => {
      record("createCheckout", input);
      if (state.checkoutGate) await state.checkoutGate;
      return { url: state.checkoutUrl };
    },
    changePlan: async (input: Record<string, unknown>) => (record("changePlan", input), { ok: true }),
    resumeSubscription: async (input: Record<string, unknown>) => (record("resumeSubscription", input), { ok: true, requiredActionUrl: state.actionUrl }),
    cancelSubscription: async (input: Record<string, unknown>) => (record("cancelSubscription", input), { ok: true }),
  };
  // The fake's pages are on example.test, the only payment host these tests allow.
  return { env: { ...env, BILLING: service, BILLING_PAYMENT_HOSTS: "example.test" } as unknown as Env, calls, state };
}

/** The subscription as the console showed it: the fake's own. */
const SHOWN = { subscriptionId: "sub_1" } as const;
/** The price the console showed for growth, monthly: the fake catalog's. */
const SHOWN_PRICE = { priceAmountCents: 1900 } as const;

const growth = (limits: Record<string, unknown> = { maxRequestsPerMonth: 100 }) => ({
  plan: { planKey: "growth", planName: "Growth", isDefault: false, limits },
  subscription: SUBSCRIPTION,
});

async function person() {
  const human = await seedHuman();
  return { ...human, caller: { cookie: human.cookie } as const };
}

async function apiKeyApp(caller: Caller, environment: Env) {
  const created = await send(caller, "POST", "/v2/admin/apps", {
    name: "Billed",
    config: { authentication: { type: "api_key", end_user: { source: "none" } }, routing: { providers: {} } },
  }, environment);
  expect(created.status).toBe(201);
  return { id: created.body.app.id as string, key: created.body.api_key.key as string };
}

describe("billing operations", () => {
  it("answer 404 on a deployment without billing, and the session carries no plan", async () => {
    const { caller } = await person();
    for (const [method, path, body] of [
      ["GET", "/v2/admin/billing/plans"],
      ["GET", "/v2/admin/billing/status"],
      ["POST", "/v2/admin/billing/checkout", { planKey: "growth", billingPeriod: "month" }],
      ["POST", "/v2/admin/billing/change", { planKey: "growth", billingPeriod: "month", subscriptionId: null }],
      ["POST", "/v2/admin/billing/resume", { planKey: "growth", billingPeriod: "month", subscriptionId: null }],
      ["POST", "/v2/admin/billing/cancel", { subscriptionId: null }],
    ] as const) {
      expect(await send(caller, method, path, body), path).toMatchObject({ status: 404, body: { error: { code: "not_found" } } });
    }
    const session = await send(caller, "GET", "/v2/admin/session");
    expect(session.status).toBe(200);
    expect(session.body.session).not.toHaveProperty("billing");
  });

  it("need a person in the console: a management key is refused", async () => {
    const { env: hosted } = billingFake(growth());
    const key = await seedManagementKey();
    expect(await send({ key }, "GET", "/v2/admin/billing/status", undefined, hosted)).toMatchObject({
      status: 403,
      body: { error: { code: "session_required" } },
    });
  });

  it("report the plan, its enforced limits and features, this period's allowance, and the subscription's actions", async () => {
    const { caller } = await person();
    const { env: hosted } = billingFake(growth({ maxRequestsPerMonth: "100", maxApps: 3, includes: [] }));
    const period = frozenPeriod();
    const status = await send(caller, "GET", "/v2/admin/billing/status", undefined, hosted);
    expect(status.status).toBe(200);
    expect(status.body).toMatchObject({
      access: { state: "billed", plan: { planKey: "growth" } },
      limits: { maxRequestsPerMonth: 100, maxApps: 3 },
      features: { conversationStorage: false },
      allowance: { used: 0, limit: 100, periodStart: period.periodStart, resetAt: period.resetAt },
      actions: { cancel: true, resume: false, manual: false },
    });
    const plans = await send(caller, "GET", "/v2/admin/billing/plans", undefined, hosted);
    expect(plans).toMatchObject({ status: 200, body: { plans: [{ planKey: "free" }, { planKey: "growth" }] } });
  });

  it("report no allowance for a plan without a monthly limit, and offer resume for a cancelled subscription", async () => {
    const { caller } = await person();
    const { env: hosted } = billingFake({
      plan: { planKey: "free", planName: "Free", isDefault: true },
      subscription: { ...SUBSCRIPTION, status: "cancelled" },
    });
    const status = await send(caller, "GET", "/v2/admin/billing/status", undefined, hosted);
    expect(status.body).toMatchObject({ allowance: null, features: { conversationStorage: true }, actions: { cancel: false, resume: true } });
  });

  it("offer actions on any provider's subscription, never on a grant made by hand", async () => {
    const { caller } = await person();
    const actionsFor = async (subscription: Record<string, unknown>) => {
      const { env: hosted } = billingFake({ ...growth(), subscription: { ...SUBSCRIPTION, ...subscription } });
      const status = await send(caller, "GET", "/v2/admin/billing/status", undefined, hosted);
      expect(status.status).toBe(200);
      return status.body.actions;
    };
    const none = { cancel: false, resume: false, manual: false };
    expect(await actionsFor({})).toEqual({ ...none, cancel: true });
    expect(await actionsFor({ status: "cancelled" })).toEqual({ ...none, resume: true });
    // A paused subscription can be cancelled (at once, by the provider). The console offers no change on it.
    expect(await actionsFor({ status: "paused" })).toEqual({ ...none, cancel: true });
    // A resume keeps the subscription's own period, so one without a period offers none.
    expect(await actionsFor({ status: "cancelled", billingPeriod: null })).toEqual(none);
    // A cancellation that has already taken effect, before its webhook says so, can't be resumed.
    expect(await actionsFor({ status: "cancelled", endsAt: new Date(Date.now() - 60_000).toISOString() })).toEqual(none);
    expect(await actionsFor({ status: "cancelled", endsAt: new Date(Date.now() + 86_400_000).toISOString() })).toEqual({ ...none, resume: true });
    // A no-card trial names its provider but has no subscription to change yet.
    expect(await actionsFor({ status: "on_trial", subscriptionId: null })).toEqual(none);
    // Lemon Squeezy's are the same as Paddle's: the billing service acts on either.
    expect(await actionsFor({ source: "lemon_squeezy" })).toEqual({ ...none, cancel: true });
    expect(await actionsFor({ source: "lemon_squeezy", status: "cancelled" })).toEqual({ ...none, resume: true });
    // A provider this gateway does not know yet is the same: the billing service acts on it.
    expect(await actionsFor({ source: "some_new_provider" })).toEqual({ ...none, cancel: true });
    // A grant made by hand offers no self-service action.
    expect(await actionsFor({ source: "manual" })).toEqual({ ...none, manual: true });
  });

  it("always allow Paddle's customer portal, and add the hosts BILLING_PAYMENT_HOSTS names", () => {
    const plain = { ...env, BILLING_PAYMENT_HOSTS: undefined } as unknown as Env;
    for (const url of [
      "https://customer-portal.paddle.com/cpl_1",
      "https://sandbox-customer-portal.paddle.com/cpl_1",
    ]) {
      expect(paymentPage(plain, url), url).toBe(url);
    }
    // Paddle's checkout opens on the billing service's own page, which the deployment names.
    for (const url of ["https://paddle.com/pay", "https://billing.example.test/pay?_ptxn=txn_1", "https://store.lemonsqueezy.com/checkout/1"]) {
      expect(() => paymentPage(plain, url), url).toThrow();
    }
    const named = { ...env, BILLING_PAYMENT_HOSTS: "billing.example.test" } as unknown as Env;
    expect(paymentPage(named, "https://billing.example.test/pay?_ptxn=txn_1")).toBe("https://billing.example.test/pay?_ptxn=txn_1");
    expect(paymentPage(named, "https://customer-portal.paddle.com/cpl_1")).toBe("https://customer-portal.paddle.com/cpl_1");
  });

  it("start a checkout for the account, returning to the console's own pages whatever the caller sends, and read the plan afresh after it", async () => {
    const { caller, accountId } = await person();
    const fake = billingFake({ plan: { planKey: "free", planName: "Free", isDefault: true }, subscription: null });
    const checkout = await send(caller, "POST", "/v2/admin/billing/checkout", {
      planKey: "growth",
      billingPeriod: "month",
      accountId,
      // Ignored: the gateway picks the return pages (Sol 7b-8).
      successUrl: "https://evil.example/thanks",
    }, fake.env);
    expect(checkout).toMatchObject({ status: 200, body: { url: "https://checkout.example.test/c/1" } });
    expect(fake.calls.find((call) => call.method === "createCheckout")?.input).toEqual({
      serviceId: "app-ai-gateway",
      tenantId: accountId,
      planKey: "growth",
      billingPeriod: "month",
      successUrl: `${CONSOLE}/apps?checkout=success&plan=growth&account=${encodeURIComponent(accountId)}`,
      cancelUrl: `${CONSOLE}/billing`,
    });
    // The status reads the billing service every time: the plan bought shows at once.
    fake.state.access = growth();
    const after = await send(caller, "GET", "/v2/admin/billing/status", undefined, fake.env);
    expect(after.body).toMatchObject({ access: { plan: { planKey: "growth" } } });
  });

  it("leave each checkout to the billing service: the gateway holds no reservation of its own (Sol 7b-8)", async () => {
    const { caller } = await person();
    const fake = billingFake({ plan: { planKey: "free", planName: "Free", isDefault: true }, subscription: null });
    const body = { planKey: "growth", billingPeriod: "month" };
    expect(await send(caller, "POST", "/v2/admin/billing/checkout", body, fake.env)).toMatchObject({ status: 200 });
    // A refusal from the billing service leaves nothing behind: the next one is asked again.
    fake.state.fail = "billing_subscription_already_active";
    expect(await send(caller, "POST", "/v2/admin/billing/checkout", body, fake.env)).toMatchObject({ status: 409, body: { error: { code: "billing_conflict" } } });
    fake.state.fail = null;
    expect(await send(caller, "POST", "/v2/admin/billing/checkout", body, fake.env)).toMatchObject({ status: 200 });
    expect(fake.calls.filter((call) => call.method === "createCheckout")).toHaveLength(3);
  });

  it("pass on a payment page only on an HTTPS payment host (Sol 7b-8)", async () => {
    const { caller } = await person();
    const fake = billingFake({ plan: { planKey: "free", planName: "Free", isDefault: true }, subscription: null });
    fake.state.checkoutUrl = "https://evil.example/pay";
    expect(await send(caller, "POST", "/v2/admin/billing/checkout", { planKey: "growth", billingPeriod: "month" }, fake.env)).toMatchObject({
      status: 502,
      body: { error: { code: "billing_unavailable" } },
    });
    // With Paddle, a payment page in a change's or resume's answer means
    // nothing changed yet. One that cannot be opened is an error, never a
    // finished change.
    const paid = billingFake(growth());
    paid.state.actionUrl = "http://pay.example.test/confirm";
    const resumed = await send(caller, "POST", "/v2/admin/billing/resume", { planKey: "growth", billingPeriod: "month", ...SHOWN }, paid.env);
    expect(resumed).toMatchObject({ status: 502, body: { error: { code: "billing_unavailable" } } });
    expect(resumed.body.error.message).toContain("not finished");
    expect(paid.calls.some((call) => call.method === "resumeSubscription")).toBe(true);
    expect(loggedErrors()).toContain("billing_payment_page_refused");
  });

  it("send the billing service what the dialog showed, and ask it nothing else first", async () => {
    const { caller, accountId } = await person();
    const fake = billingFake(growth());
    const selection = { planKey: "growth", billingPeriod: "month", ...SHOWN, price: SHOWN_PRICE };
    for (const [path, body] of [
      ["/v2/admin/billing/change", selection],
      ["/v2/admin/billing/resume", selection],
      ["/v2/admin/billing/cancel", SHOWN],
    ] as const) {
      expect((await send(caller, "POST", path, body, fake.env)).status, path).toBe(200);
    }
    // The billing service checks them just before it calls the provider: the
    // gateway reads neither the subscription nor the plans before a write.
    const tenant = { serviceId: "app-ai-gateway", tenantId: accountId };
    const resumed = { ...tenant, planKey: "growth", billingPeriod: "month", expectedSubscriptionId: "sub_1" };
    expect(fake.calls).toEqual([
      { method: "changePlan", input: { ...resumed, expectedPriceAmountCents: 1900 } },
      // A resume keeps the subscription's own price, so it names none, even when the console sent one.
      { method: "resumeSubscription", input: resumed },
      { method: "cancelSubscription", input: { ...tenant, expectedSubscriptionId: "sub_1" } },
    ]);
    // A dialog that showed no subscription sends `null`, which the billing service reads as "none".
    fake.calls.length = 0;
    expect((await send(caller, "POST", "/v2/admin/billing/cancel", { subscriptionId: null }, fake.env)).status).toBe(200);
    expect(fake.calls).toEqual([{ method: "cancelSubscription", input: { ...tenant, expectedSubscriptionId: null } }]);
  });

  it("refuse a write that names no subscription, or a change with no whole price", async () => {
    const { caller } = await person();
    const fake = billingFake(growth());
    for (const [path, body] of [
      ["/v2/admin/billing/change", { planKey: "growth", billingPeriod: "month", price: SHOWN_PRICE }],
      ["/v2/admin/billing/change", { planKey: "growth", billingPeriod: "month", ...SHOWN }],
      ["/v2/admin/billing/change", { planKey: "growth", billingPeriod: "month", ...SHOWN, price: { priceAmountCents: 19.5 } }],
      ["/v2/admin/billing/resume", { planKey: "growth", billingPeriod: "month" }],
      ["/v2/admin/billing/cancel", {}],
    ] as const) {
      expect((await send(caller, "POST", path, body, fake.env)).status, `${path} ${JSON.stringify(body)}`).toBe(400);
    }
    expect(fake.calls).toEqual([]);
  });

  it("answer the billing service's checks of what the dialog showed in the gateway's own words", async () => {
    const { caller } = await person();
    const fake = billingFake(growth());
    const selection = { planKey: "growth", billingPeriod: "month", ...SHOWN, price: SHOWN_PRICE };
    fake.state.fail = "billing_subscription_changed";
    for (const [path, body] of [
      ["/v2/admin/billing/change", selection],
      ["/v2/admin/billing/resume", selection],
      ["/v2/admin/billing/cancel", SHOWN],
    ] as const) {
      const refused = await send(caller, "POST", path, body, fake.env);
      expect(refused, path).toMatchObject({ status: 409, body: { error: { code: "subscription_changed" } } });
      expect(refused.body.error.message, path).toContain("Reload the page");
    }
    fake.state.fail = "billing_price_changed";
    expect(await send(caller, "POST", "/v2/admin/billing/change", selection, fake.env)).toMatchObject({ status: 409, body: { error: { code: "price_changed" } } });
    // A resume on another plan, or a change while a cancellation is scheduled,
    // comes only from a page read before the subscription changed: the page reads it again.
    for (const code of ["billing_resume_plan_change", "billing_resume_first"]) {
      fake.state.fail = code;
      expect(await send(caller, "POST", "/v2/admin/billing/resume", { planKey: "growth", billingPeriod: "year", ...SHOWN }, fake.env), code)
        .toMatchObject({ status: 409, body: { error: { code: "subscription_changed" } } });
    }
    // Neither is a fault of the billing service, so neither is logged as one.
    expect(loggedErrors()).not.toContain("billing_action_failed");
  });

  it("answer billing_unavailable when the plans on offer cannot be read in time (Sol 7b-8)", async () => {
    const stalled = { listPlans: () => new Promise(() => undefined) } as unknown as BillingRuntime;
    await expect(readCatalog(stalled, "app-ai-gateway", 20)).rejects.toMatchObject({ status: 502, code: "billing_unavailable" });
  });

  it("change, resume, cancel and start a trial for the account", async () => {
    const { caller, accountId } = await person();
    const fake = billingFake(growth());
    const selection = { planKey: "growth", billingPeriod: "month", ...SHOWN };
    expect(await send(caller, "POST", "/v2/admin/billing/change", { ...selection, price: SHOWN_PRICE }, fake.env)).toMatchObject({ status: 200, body: { ok: true } });
    expect(await send(caller, "POST", "/v2/admin/billing/resume", { ...selection, price: SHOWN_PRICE }, fake.env)).toMatchObject({
      status: 200,
      body: { ok: true, requiredActionUrl: "https://pay.example.test/confirm" },
    });
    expect(await send(caller, "POST", "/v2/admin/billing/cancel", { ...SHOWN }, fake.env)).toMatchObject({ status: 200, body: { ok: true } });
    for (const method of ["changePlan", "resumeSubscription", "cancelSubscription"]) {
      expect(fake.calls.find((call) => call.method === method)?.input, method).toMatchObject({ serviceId: "app-ai-gateway", tenantId: accountId });
    }
  });

  it("ask the billing service named in BILLING_SERVICE_ID", async () => {
    const { caller } = await person();
    const fake = billingFake({ plan: { planKey: "free", planName: "Free", isDefault: true }, subscription: null });
    const named = { ...fake.env, BILLING_SERVICE_ID: "app-ai-gateway-v2" } as typeof fake.env;
    expect((await send(caller, "GET", "/v2/admin/billing/status", undefined, named)).status).toBe(200);
    expect((await send(caller, "GET", "/v2/admin/billing/plans", undefined, named)).status).toBe(200);
    expect((await send(caller, "POST", "/v2/admin/billing/checkout", { planKey: "growth", billingPeriod: "month" }, named)).status).toBe(200);
    for (const method of ["getTenantAccess", "listPlans", "createCheckout"]) {
      expect(fake.calls.find((call) => call.method === method)?.input, method).toMatchObject({ serviceId: "app-ai-gateway-v2" });
    }
  });

  it("never answer app traffic with a reading cached for another billing service", async () => {
    const { accountId } = await person();
    const fake = billingFake({ plan: { planKey: "free", planName: "Free", isDefault: true }, subscription: null });
    const named = { ...fake.env, BILLING_SERVICE_ID: "app-ai-gateway-v2" } as typeof fake.env;
    await getBillingAccess(fake.env, accountId);
    await getBillingAccess(named, accountId);
    const reads = fake.calls.filter((call) => call.method === "getTenantAccess").map((call) => (call.input as { serviceId: string }).serviceId);
    expect(reads).toEqual(["app-ai-gateway", "app-ai-gateway-v2"]);
  });

  it("never fall back on a last known plan from another billing service", async () => {
    const { accountId } = await person();
    const fake = billingFake(growth());
    const named = { ...fake.env, BILLING_SERVICE_ID: "app-ai-gateway-v2" } as typeof fake.env;
    expect(await getBillingAccess(fake.env, accountId)).toMatchObject({ state: "billed", plan: { planKey: "growth" } });
    fake.state.access = "down";
    expect(await getBillingAccess(named, accountId)).toMatchObject({ state: "unavailable" });
  });

  it("say the outcome is unknown when the billing service does not answer a checkout in time (Sol 7b-8)", async () => {
    const { caller } = await person();
    const fake = billingFake({ plan: { planKey: "free", planName: "Free", isDefault: true }, subscription: null });
    fake.state.checkoutGate = new Promise(() => undefined);
    useFakeClock();
    const pending = send(caller, "POST", "/v2/admin/billing/checkout", { planKey: "growth", billingPeriod: "month" }, fake.env);
    await vi.waitFor(() => expect(fake.calls.some((call) => call.method === "createCheckout")).toBe(true));
    await vi.advanceTimersByTimeAsync(BILLING_CHECKOUT_DEADLINE_MS);
    expect(await pending).toMatchObject({ status: 504, body: { error: { code: "billing_outcome_unknown" } } });
  });

  it("leave buying, changing and cancelling to owners and admins; a member may read", async () => {
    const { caller, accountId, userId } = await person();
    await env.DB.prepare("UPDATE mgmt_organization_user SET role = 'member' WHERE organization_id = ? AND user_id = ?").bind(accountId, userId).run();
    const fake = billingFake(growth());
    expect((await send(caller, "GET", "/v2/admin/billing/status", undefined, fake.env)).status).toBe(200);
    for (const [path, body] of [
      ["/v2/admin/billing/checkout", { planKey: "growth", billingPeriod: "month" }],
      ["/v2/admin/billing/change", { planKey: "growth", billingPeriod: "month", ...SHOWN, price: SHOWN_PRICE }],
      ["/v2/admin/billing/cancel", { ...SHOWN }],
    ] as const) {
      expect(await send(caller, "POST", path, body, fake.env), path).toMatchObject({ status: 403, body: { error: { code: "forbidden" } } });
    }
    expect(fake.calls.filter((call) => call.method !== "getTenantAccess")).toEqual([]);
  });

  it("say a previous checkout is still open when billing could not close it, and make no new one", async () => {
    const { caller } = await person();
    const fake = billingFake({ plan: { planKey: "free", planName: "Free", isDefault: true }, subscription: null });
    fake.state.fail = "billing_checkout_not_closed";
    const refused = await send(caller, "POST", "/v2/admin/billing/checkout", { planKey: "growth", billingPeriod: "month" }, fake.env);
    expect(refused).toMatchObject({ status: 409, body: { error: { code: "billing_conflict" } } });
    expect(refused.body.error.message).toContain("Try again in a few minutes");
    expect(loggedErrors()).not.toContain("billing_action_failed");
  });

  it("turn the billing service's refusals into the gateway's codes", async () => {
    const { caller } = await person();
    const fake = billingFake(growth());
    const selection = { planKey: "growth", billingPeriod: "month", ...SHOWN, price: SHOWN_PRICE };
    for (const [code, status, ours] of [
      ["billing_plan_not_found", 404, "billing_not_found"],
      ["billing_plan_price_not_found", 404, "billing_not_found"],
      ["billing_manually_managed", 403, "billing_action_forbidden"],
      ["billing_subscription_already_active", 409, "billing_conflict"],
      ["billing_subscription_paused", 409, "billing_conflict"],
      ["billing_subscription_other_provider", 403, "billing_action_forbidden"],
      ["something_new", 502, "billing_unavailable"],
    ] as const) {
      fake.state.fail = code;
      expect(await send(caller, "POST", "/v2/admin/billing/change", selection, fake.env), code).toMatchObject({
        status,
        body: { error: { code: ours } },
      });
    }
    // A resume can meet another subscription that already renews. A resume
    // from a page read before the subscription went, or stopped being
    // cancelled, reads the page again.
    for (const [code, status, ours] of [
      ["billing_subscription_already_active", 409, "billing_conflict"],
      ["billing_subscription_not_found", 409, "subscription_changed"],
      ["billing_subscription_not_cancelled", 409, "subscription_changed"],
    ] as const) {
      fake.state.fail = code;
      expect(await send(caller, "POST", "/v2/admin/billing/resume", { planKey: "growth", billingPeriod: "month", ...SHOWN }, fake.env), code).toMatchObject({
        status,
        body: { error: { code: ours } },
      });
    }
  });
});

describe("the token exchange and /me, left free of billing (Sol 7b-8)", () => {
  it("never ask billing: an account with no plan is served as before, and a billing service that never answers holds nothing up", async () => {
    const { caller } = await person();
    const fake = billingFake(growth());
    const app = await apiKeyApp(caller, fake.env);
    const call = (method: string, path: string) => send({ key: app.key }, method, path, method === "POST" ? {} : undefined, fake.env);
    for (const access of [{ plan: null, subscription: null }, "stalled"] as const) {
      fake.state.access = access;
      clearCaches();
      fake.calls.length = 0;
      // Straight to the app's own answer (this app names no end users and signs nobody in):
      // a billing read that never resolves would hang these calls if either awaited it.
      expect(await call("GET", `/v2/apps/${app.id}/me`)).toMatchObject({ status: 404, body: { error: { code: "auth_method_not_supported" } } });
      expect(await call("POST", `/v2/apps/${app.id}/auth/token`)).toMatchObject({ status: 400, body: { error: { code: "auth_method_not_supported" } } });
      expect(fake.calls.filter((entry) => entry.method === "getTenantAccess")).toEqual([]);
    }
  });
});

describe("the billing page's allowance", () => {
  it("shows no figure, and still loads, when the account's limiter cannot answer (Sol 7b-8)", async () => {
    const { caller } = await person();
    const fake = billingFake(growth());
    const failing = {
      ...fake.env,
      ACCOUNT_LIMITER: { getByName: () => ({ usage: async () => { throw new Error("limiter down"); } }) },
    } as unknown as Env;
    const status = await send(caller, "GET", "/v2/admin/billing/status", undefined, failing);
    expect(status).toMatchObject({ status: 200, body: { access: { plan: { planKey: "growth" } }, allowance: null } });
  });
});

describe("the console's own billing read, apart from app traffic's (Sol 7b-8)", () => {
  /** The fake's `getTenantAccess`, to hold its answers back. */
  function tenantAccess(fake: ReturnType<typeof billingFake>) {
    return (fake.env as unknown as { BILLING: { getTenantAccess: (input: Record<string, unknown>) => Promise<unknown> } }).BILLING;
  }
  const asked = (fake: ReturnType<typeof billingFake>) => fake.calls.filter((call) => call.method === "getTenantAccess").length;

  it("never takes away the plan app traffic falls back on while billing cannot answer", async () => {
    const { caller, accountId } = await person();
    const fake = billingFake(growth());
    const waitUntil = () => undefined;
    const now = Date.now();
    vi.useFakeTimers({ toFake: ["Date"], now });
    // App traffic has read the plan.
    expect(await getAppTrafficBillingAccess(fake.env, accountId, waitUntil)).toMatchObject({ state: "billed", plan: { planKey: "growth" } });
    // Billing goes down; the console starts a checkout, and the billing page says billing is unavailable.
    fake.state.access = "down";
    await send(caller, "POST", "/v2/admin/billing/checkout", { planKey: "growth", billingPeriod: "month" }, fake.env);
    expect(await send(caller, "GET", "/v2/admin/billing/status", undefined, fake.env)).toMatchObject({
      status: 503,
      body: { error: { code: "billing_unavailable" } },
    });
    // Once the isolate's cached reading has expired, app traffic still has its known plan, marked stale.
    vi.setSystemTime(now + 31_000);
    expect(await getAppTrafficBillingAccess(fake.env, accountId, waitUntil)).toMatchObject({ state: "billed", stale: true, plan: { planKey: "growth" } });
  });

  it("drops a read that answers too late: it never shows up in a later read, the console's or app traffic's", async () => {
    const { caller, accountId } = await person();
    const fake = billingFake({ plan: { planKey: "free", planName: "Free", isDefault: true }, subscription: null });
    const service = tenantAccess(fake);
    const original = service.getTenantAccess;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    service.getTenantAccess = async (input) => {
      const answer = await original(input);
      await gate;
      return answer;
    };
    // The console's read is held past its 1 s deadline.
    useFakeClock();
    const held = send(caller, "GET", "/v2/admin/billing/status", undefined, fake.env);
    await vi.waitFor(() => expect(asked(fake)).toBe(1));
    await vi.advanceTimersByTimeAsync(CONSOLE_BILLING_DEADLINE_MS);
    expect((await held).status).toBe(503);
    // Its old answer arrives late, after the plan has changed.
    service.getTenantAccess = original;
    fake.state.access = growth();
    release();
    await gate;
    expect(await send(caller, "GET", "/v2/admin/billing/status", undefined, fake.env)).toMatchObject({ status: 200, body: { access: { plan: { planKey: "growth" } } } });
    expect(await getAppTrafficBillingAccess(fake.env, accountId, () => undefined)).toMatchObject({ plan: { planKey: "growth" } });
  });
});

describe("app traffic's plan cache across a change the account makes (Sol 7b-8)", () => {
  /** A plan change from the free plan, which has no subscription, to growth at its catalog price. */
  const FREE_TO_GROWTH = { planKey: "growth", billingPeriod: "month", subscriptionId: null, price: SHOWN_PRICE };

  it("never keeps the old plan from a read that began before the change and finished after it", async () => {
    const { caller, accountId } = await person();
    const fake = billingFake({ plan: { planKey: "free", planName: "Free", isDefault: true }, subscription: null });
    const service = (fake.env as unknown as { BILLING: { getTenantAccess: (input: Record<string, unknown>) => Promise<unknown> } }).BILLING;
    const original = service.getTenantAccess;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    service.getTenantAccess = async (input) => {
      const answer = await original(input);
      await gate;
      return answer;
    };
    // App traffic starts reading the free plan, and is held.
    const before = getAppTrafficBillingAccess(fake.env, accountId, () => undefined, 60_000);
    // Meanwhile the account changes to growth.
    service.getTenantAccess = original;
    expect((await send(caller, "POST", "/v2/admin/billing/change", FREE_TO_GROWTH, fake.env)).status).toBe(200);
    fake.state.access = growth();
    release();
    expect(await before).toMatchObject({ plan: { planKey: "free" } });
    // The next read asks billing again rather than serving the old answer from the cache.
    expect(await getAppTrafficBillingAccess(fake.env, accountId, () => undefined)).toMatchObject({ plan: { planKey: "growth" } });
    // And the old plan was never kept to fall back on: with billing down and the cache expired,
    // app traffic falls back on growth, read after the change.
    fake.state.access = "down";
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + 31_000 });
    expect(await getAppTrafficBillingAccess(fake.env, accountId, () => undefined)).toMatchObject({ stale: true, plan: { planKey: "growth" } });
  });

  it("does not keep the old plan to fall back on when nothing read after the change", async () => {
    const { caller, accountId } = await person();
    const fake = billingFake({ plan: { planKey: "free", planName: "Free", isDefault: true }, subscription: null });
    const service = (fake.env as unknown as { BILLING: { getTenantAccess: (input: Record<string, unknown>) => Promise<unknown> } }).BILLING;
    const original = service.getTenantAccess;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    service.getTenantAccess = async (input) => {
      const answer = await original(input);
      await gate;
      return answer;
    };
    const before = getAppTrafficBillingAccess(fake.env, accountId, () => undefined, 60_000);
    service.getTenantAccess = original;
    expect((await send(caller, "POST", "/v2/admin/billing/change", FREE_TO_GROWTH, fake.env)).status).toBe(200);
    release();
    await before;
    fake.state.access = "down";
    expect(await getAppTrafficBillingAccess(fake.env, accountId, () => undefined)).toMatchObject({ state: "unavailable" });
  });
});

describe("the last known plan (Sol 7b-8)", () => {
  it("is never overwritten by an older read that a newer one replaced", async () => {
    const { accountId } = await person();
    const fake = billingFake({ plan: { planKey: "free", planName: "Free", isDefault: true }, subscription: null });
    const service = (fake.env as unknown as { BILLING: { getTenantAccess: (input: Record<string, unknown>) => Promise<unknown> } }).BILLING;
    const original = service.getTenantAccess;
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    service.getTenantAccess = async (input) => {
      const answer = await original(input);
      await gate;
      return answer;
    };
    const now = Date.now();
    vi.useFakeTimers({ toFake: ["Date"], now });
    // An old read of the free plan is held.
    const older = getBillingAccess(fake.env, accountId);
    // Once the cache's 30 s are up, a newer read replaces it and answers growth.
    service.getTenantAccess = original;
    fake.state.access = growth();
    vi.setSystemTime(now + 31_000);
    expect(await getBillingAccess(fake.env, accountId)).toMatchObject({ plan: { planKey: "growth" } });
    // The older read lands last.
    release();
    expect(await older).toMatchObject({ plan: { planKey: "free" } });
    // With billing down and the cache expired, app traffic falls back on growth, not free.
    fake.state.access = "down";
    vi.setSystemTime(now + 70_000);
    expect(await getAppTrafficBillingAccess(fake.env, accountId, () => undefined)).toMatchObject({ stale: true, plan: { planKey: "growth" } });
  });
});

describe("plan features", () => {
  it("are not included while the paid period has ended: an expired entitlement reports no humanSupport", async () => {
    const { caller } = await person();
    const ended = new Date(Date.now() - 60_000).toISOString();
    const { env: hosted } = billingFake({ ...growth({}), subscription: { ...SUBSCRIPTION, status: "cancelled", renewsAt: null, endsAt: ended } });
    const status = await send(caller, "GET", "/v2/admin/billing/status", undefined, hosted);
    expect(status.status).toBe(200);
    expect(status.body.features).toMatchObject({ humanSupport: false, conversationStorage: false });
  });

  it("keep settings writes strict: a plan kept through an outage never turns conversation storage on", async () => {
    const { accountId } = await person();
    const fake = billingFake(growth({ includes: ["conversationStorage"] }));
    await expect(requirePlanFeature(fake.env, accountId, "conversationStorage")).resolves.toBeUndefined();
    // Past the cache, billing fails: only the plan kept through the outage is left, which a write never trusts.
    fake.state.access = "down";
    vi.useFakeTimers({ toFake: ["Date"], now: Date.now() + BILLING_ACCESS_CACHE_TTL_MS + 1_000 });
    await expect(requirePlanFeature(fake.env, accountId, "conversationStorage")).rejects.toMatchObject({ status: 503, code: "billing_unavailable" });
  });
});

describe("account status", () => {
  it("shows the plan and this period's allowance on a hosted deployment, and only that it is unavailable when billing is down", async () => {
    const key = await seedManagementKey();
    const fake = billingFake(growth());
    const { resetAt } = frozenPeriod();
    const session = await send({ key }, "GET", "/v2/admin/session", undefined, fake.env);
    expect(session.body.session.billing).toEqual({ state: "billed", planName: "Growth", allowance: { used: 0, limit: 100, resetAt } });
    // `agw account status` reads it through the get_account tool, whose summary states it.
    const tool = await send({ key }, "POST", "/v2/cli/tools/get_account", {}, fake.env);
    expect(tool.status).toBe(200);
    expect(tool.body.summary).toContain("Plan: Growth. 0 of 100 requests used this period");
    fake.state.access = "down";
    clearCaches();
    const down = await send({ key }, "GET", "/v2/admin/session", undefined, fake.env);
    expect(down.status).toBe(200);
    expect(down.body.session.billing).toEqual({ state: "unavailable", planName: null, allowance: null });
  });
});
