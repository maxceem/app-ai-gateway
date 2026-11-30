/**
 * The billing page (v1's tests, ported). The billing service is stubbed:
 * nothing is bought or charged.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { BillingPage } from "./billing";
import { renderAuthenticated } from "@/test/render";
import type {
  BillingAccess,
  EntitledPlan,
  PlanAllowance,
  SubscriptionState,
} from "@/lib/types";

const PLANS = [
  {
    planKey: "free",
    name: "Free",
    description: "Get started at no cost",
    features: ["1,000 requests per month"],
    trialDays: 0,
    // A default plan is not purchasable, so it carries no price rows at all.
    prices: [],
  },
  {
    planKey: "pro",
    name: "Pro",
    description: "For production workloads",
    features: ["Unlimited apps", "Priority support"],
    trialDays: 14,
    prices: [
      { billingPeriod: "month", priceAmountCents: 2000, priceCurrency: "USD" },
      { billingPeriod: "year", priceAmountCents: 20000, priceCurrency: "USD" },
    ],
  },
];

const PAID_PLAN: EntitledPlan = { planKey: "pro", planName: "Pro", isDefault: false };
const FREE_PLAN: EntitledPlan = {
  planKey: "free",
  planName: "Free",
  limits: { maxRequestsPerMonth: 1000 },
  isDefault: true,
};

const QUOTA: PlanAllowance = {
  periodId: "2026-09",
  periodStart: "2026-09-01T00:00:00.000Z",
  periodEnd: "2026-10-01T00:00:00.000Z",
  used: 250,
  limit: 1000,
  resetAt: "2026-10-01T00:00:00.000Z",
};

const subscription = (overrides: Partial<SubscriptionState> = {}): SubscriptionState => ({
  subscriptionId: "sub-console-page",
  status: "active",
  planKey: "pro",
  planName: "Pro",
  billingPeriod: "month",
  renewsAt: null,
  endsAt: null,
  trialEndsAt: null,
  source: "paddle",
  createdAt: "2025-01-01T00:00:00.000Z",
  updatedAt: "2025-01-01T00:00:00.000Z",
  billingAnchorDay: 1,
  billingAnchorAt: "2025-01-01T00:00:00.000Z",
  billingScheduleUpdatedAt: "2025-01-01T00:00:00.000Z",
  ...overrides,
});

const billed = (
  plan: EntitledPlan | null,
  sub: SubscriptionState | null = null,
): BillingAccess => ({ state: "billed", plan, subscription: sub });

/**
 * What the gateway's status endpoint says alongside the access it read, as a
 * stand-in for the server: the page no longer works these out itself.
 */
function actionsFor(access: BillingAccess) {
  const sub = access.state === "billed" ? access.subscription : null;
  const live = sub !== null && ["on_trial", "active", "paused", "past_due"].includes(sub.status);
  const selfService = Boolean(sub?.subscriptionId) && sub?.source === "paddle";
  return {
    cancel: selfService && live,
    resume: selfService && sub?.status === "cancelled" && sub.billingPeriod !== null,
    change: selfService && live && sub?.status !== "paused",
    manual: sub?.source === "manual" && live,
  };
}

function limitsFor(access: BillingAccess) {
  const limits = access.state === "billed" ? access.plan?.limits : undefined;
  return typeof limits === "object" && limits !== null ? limits : {};
}

function stubBilling(
  access: BillingAccess,
  checkoutUrl = "https://checkout.example/session",
  allowance: PlanAllowance | null = null,
  plans: unknown[] = PLANS,
) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    if (url.includes("/billing/plans")) {
      return new Response(JSON.stringify({ plans }), { status: 200 });
    }
    if (url.includes("/billing/checkout")) {
      return new Response(JSON.stringify({ url: checkoutUrl }), { status: 200 });
    }
    if (init?.method === "POST") return new Response(JSON.stringify({ ok: true }), { status: 200 });
    return new Response(JSON.stringify({
      access,
      allowance,
      limits: limitsFor(access),
      features: { conversationStorage: true },
      actions: actionsFor(access),
    }), { status: 200 });
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

function renderBilling(role: "owner" | "member" = "owner") {
  return renderAuthenticated(<BillingPage />, {
    capabilities: { billing: true },
    session: { role },
  });
}

afterEach(() => vi.unstubAllGlobals());

describe("BillingPage", () => {
  it("names the plan held and when it renews, on one line each", async () => {
    stubBilling(billed(PAID_PLAN, subscription({ renewsAt: "2026-10-01T00:00:00.000Z" })));
    renderBilling();

    // The title renders before the status arrives, so wait for the plan in it.
    const title = await screen.findByText(/current plan:/i);
    await waitFor(() => expect(title.textContent).toMatch(/Current plan:\s*Pro/));
    expect(await screen.findByText(/renews/i)).toBeTruthy();
    // The subscription's own state is the banner's job, not a badge's.
    expect(screen.queryByText("Active")).toBeNull();
  });

  it("shows the allowance used this period, and nothing else about it", async () => {
    stubBilling(billed(FREE_PLAN), undefined, QUOTA);
    renderBilling();

    expect(await screen.findByText("Requests this period")).toBeTruthy();
    expect(await screen.findByText("250 of 1,000 requests")).toBeTruthy();
    expect(screen.queryByText(/current period/i)).toBeNull();
    expect(screen.queryByText(/^resets /i)).toBeNull();
  });

  it("puts the renewal date under the allowance", async () => {
    stubBilling(
      billed(PAID_PLAN, subscription({ renewsAt: "2026-10-01T00:00:00.000Z" })),
      undefined,
      QUOTA,
    );
    renderBilling();

    const renews = await screen.findByText(/renews/i);
    // Below the count, not beside the status badge.
    expect(renews.compareDocumentPosition(await screen.findByText("250 of 1,000 requests")))
      .toBe(Node.DOCUMENT_POSITION_PRECEDING);
  });

  /** The catalog is monthly-only, so the plan already held has nothing to buy. */
  it("states the current plan in the button every other card offers", async () => {
    stubBilling(billed(PAID_PLAN, subscription()));
    renderBilling();

    const proCard = (await screen.findByText("For production workloads"))
      .closest("[data-slot=card]") as HTMLElement;
    const button = within(proCard).getByRole("button");
    expect(button.textContent).toMatch(/current plan/i);
    expect(button).toHaveProperty("disabled", true);
  });

  it("lists plans with prices for the selected billing period", async () => {
    stubBilling(billed(FREE_PLAN));
    renderBilling();

    expect(await screen.findByText("Pro")).toBeTruthy();
    expect(await screen.findByText("$20/mo")).toBeTruthy();

    await userEvent.click(screen.getByRole("tab", { name: /yearly/i }));
    expect(await screen.findByText("$200/yr")).toBeTruthy();
  });

  /**
   * The default plan has no price rows on either period, and nothing to buy. A
   * dash and a dead Subscribe button would read as a broken paid plan.
   */
  it("renders a price-less plan as Free on both periods, with nothing to buy", async () => {
    stubBilling(billed(FREE_PLAN));
    renderBilling();

    const freeCard = () =>
      screen.getByText("Get started at no cost").closest("[data-slot=card]") as HTMLElement;
    await screen.findByText("Get started at no cost");

    for (const tab of ["monthly", "yearly"]) {
      await userEvent.click(screen.getByRole("tab", { name: new RegExp(tab, "iu") }));
      // The plan title and its price both read "Free"; neither period shows a
      // dash, which is how a paid plan says it has no price for that period.
      await waitFor(() => expect(within(freeCard()).getAllByText("Free")).toHaveLength(2));
      expect(within(freeCard()).queryByRole("button", { name: /upgrade|subscribe/iu })).toBeNull();
    }
  });

  it("marks the entitled plan as current, default plans included", async () => {
    stubBilling(billed(FREE_PLAN));
    renderBilling();

    expect(await screen.findByRole("button", { name: /current plan/i })).toBeTruthy();
  });

  /**
   * Direction, not a bare "subscribe": the operator is choosing against the plan
   * they already hold, and the catalog carries no order of its own to say which
   * way each card moves them.
   */
  it("names each plan's direction from the one currently held", async () => {
    stubBilling(billed(PAID_PLAN, subscription()));
    renderBilling();

    // Pro is $20/mo and the only other priced plan is the $200/yr-only Free…
    expect(await screen.findByRole("button", { name: /current plan/i })).toBeTruthy();
    expect(screen.getByRole("button", { name: /downgrade to Free/i })).toBeTruthy();
  });

  /**
   * The billing service has no price to change *to* on the default plan, so the
   * button that leaves a paid plan is the cancellation, confirmation included.
   */
  it("leaves a paid plan through the cancellation dialog", async () => {
    stubBilling(billed(PAID_PLAN, subscription()));
    renderBilling();

    await userEvent.click(await screen.findByRole("button", { name: /downgrade to Free/i }));
    expect(await screen.findByRole("heading", { name: /cancel subscription/i })).toBeTruthy();
  });

  it("says traffic moved to the default plan when a subscription ends", async () => {
    stubBilling(billed(FREE_PLAN, subscription({ status: "expired" })));
    renderBilling();

    expect(await screen.findByText(/subscription has ended/i)).toBeTruthy();
    expect(await screen.findByText(/Free plan \(1,000 requests\/month\)/)).toBeTruthy();
  });

  it("stays quiet for a fresh account on the default plan", async () => {
    stubBilling(billed(FREE_PLAN));
    renderBilling();

    await screen.findByText("Pro");
    expect(screen.queryByText(/subscription has ended/i)).toBeNull();
    expect(screen.queryByText(/no active plan/i)).toBeNull();
  });

  it("warns and offers plans when no plan resolves at all", async () => {
    stubBilling(billed(null));
    renderBilling();

    expect(await screen.findByText(/no active plan/i)).toBeTruthy();
  });

  it("sends an owner to the provider checkout", async () => {
    const assign = vi.fn();
    vi.stubGlobal("location", { ...window.location, origin: "https://console.test", assign });
    const fetchMock = stubBilling(billed(FREE_PLAN));
    renderBilling();

    await userEvent.click(await screen.findByRole("button", { name: /upgrade to Pro/i }));

    await waitFor(() => {
      const call = fetchMock.mock.calls.find(([url]) => String(url).includes("/billing/checkout"));
      expect(call).toBeDefined();
      // The account the page showed; where to come back to is the gateway's to choose.
      expect(JSON.parse(String(call![1]!.body))).toEqual({
        planKey: "pro",
        billingPeriod: "month",
      });
    });
    await waitFor(() => expect(assign).toHaveBeenCalledWith("https://checkout.example/session"));
  });

  it("starts one checkout for two quick clicks, and offers no second one while the tab leaves for it", async () => {
    const assign = vi.fn();
    vi.stubGlobal("location", { ...window.location, origin: "https://console.test", assign });
    const fetchMock = stubBilling(billed(FREE_PLAN));
    renderBilling();

    const button = await screen.findByRole("button", { name: /upgrade to Pro/i });
    // Both clicks land before the page renders again.
    fireEvent.click(button);
    fireEvent.click(button);
    await waitFor(() => expect(assign).toHaveBeenCalledWith("https://checkout.example/session"));
    expect(fetchMock.mock.calls.filter(([url]) => String(url).includes("/billing/checkout"))).toHaveLength(1);
    // The checkout answered, but the tab is on its way to the payment page.
    expect((screen.getByRole("button", { name: /upgrade to Pro/i }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("says a previous checkout is still open when billing could not close it, and offers the checkout again", async () => {
    const error = vi.spyOn(toast, "error");
    const fetchMock = stubBilling(billed(FREE_PLAN));
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) =>
      String(input).includes("/billing/checkout")
        ? new Response(JSON.stringify({ error: { code: "billing_checkout_open", message: "A previous checkout is still open or being paid. Try again in a few minutes" } }), { status: 503 })
        : answer(input, init));
    renderBilling();
    await userEvent.click(await screen.findByRole("button", { name: /upgrade to Pro/i }));
    await waitFor(() => expect(error).toHaveBeenCalledWith("A previous checkout is still open or being paid. Try again in a few minutes"));
    expect((screen.getByRole("button", { name: /upgrade to Pro/i }) as HTMLButtonElement).disabled).toBe(false);
  });

  const TEAM = (prices: { billingPeriod: "month" | "year"; priceAmountCents: number }[]) => ({
    planKey: "team",
    name: "Team",
    description: "For teams",
    features: [],
    trialDays: 0,
    prices: prices.map((price) => ({ ...price, priceCurrency: "USD" })),
  });

  it("shows, confirms and submits a change at the subscription's own period and price (Sol 7b-8)", async () => {
    const fetchMock = stubBilling(
      billed(PAID_PLAN, subscription({ billingPeriod: "year" })),
      undefined,
      null,
      [...PLANS, TEAM([{ billingPeriod: "month", priceAmountCents: 5000 }, { billingPeriod: "year", priceAmountCents: 50000 }])],
    );
    renderBilling();

    // The page's toggle reads Monthly, but a yearly subscription changes at the yearly price.
    const team = (await screen.findByText("Team")).closest("[data-slot=card]") as HTMLElement;
    expect(within(team).getByText("$500/yr")).toBeTruthy();
    await userEvent.click(within(team).getByRole("button", { name: /upgrade to Team/i }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("$500/yr")).toBeTruthy();
    await userEvent.click(within(dialog).getByRole("button", { name: "Change plan" }));
    await waitFor(() => {
      const call = fetchMock.mock.calls.find(([url]) => String(url).includes("/billing/change"));
      expect(JSON.parse(String(call![1]!.body))).toEqual({
        planKey: "team",
        billingPeriod: "year",
        price: { priceAmountCents: 50000 },
        subscriptionId: "sub-console-page",
      });
    });
  });

  it("reads the catalog afresh as the change dialog opens, and confirms and sends the price it reads (Sol 7b-8)", async () => {
    let planReads = 0;
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes("/billing/plans")) {
        planReads += 1;
        // The tab's copy says $50/mo; by the time the dialog opens it is $60.
        const cents = planReads === 1 ? 5000 : 6000;
        return new Response(JSON.stringify({ plans: [...PLANS, TEAM([{ billingPeriod: "month", priceAmountCents: cents }])] }), { status: 200 });
      }
      if (init?.method === "POST") return new Response(JSON.stringify({ ok: true }), { status: 200 });
      const access = billed(PAID_PLAN, subscription());
      return new Response(JSON.stringify({ access, allowance: null, limits: {}, features: { conversationStorage: true }, actions: actionsFor(access) }), {
        status: 200,
      });
    });
    vi.stubGlobal("fetch", fetchMock);
    renderBilling();

    const team = (await screen.findByText("Team")).closest("[data-slot=card]") as HTMLElement;
    expect(within(team).getByText("$50/mo")).toBeTruthy();
    await userEvent.click(within(team).getByRole("button", { name: /upgrade to Team/i }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("$60/mo")).toBeTruthy();
    await userEvent.click(within(dialog).getByRole("button", { name: "Change plan" }));
    await waitFor(() => {
      const call = fetchMock.mock.calls.find(([url]) => String(url).includes("/billing/change"));
      expect(JSON.parse(String(call![1]!.body))).toMatchObject({ price: { priceAmountCents: 6000 } });
    });
  });

  it("offers no change to a plan with no price at the subscription's period", async () => {
    stubBilling(billed(PAID_PLAN, subscription({ billingPeriod: "year" })), undefined, null, [
      ...PLANS,
      TEAM([{ billingPeriod: "month", priceAmountCents: 5000 }]),
    ]);
    renderBilling();

    const team = (await screen.findByText("Team")).closest("[data-slot=card]") as HTMLElement;
    expect(within(team).getByRole("button", { name: /upgrade to Team/i })).toHaveProperty("disabled", true);
  });

  it("cancels the subscription the page showed", async () => {
    const fetchMock = stubBilling(billed(PAID_PLAN, subscription()));
    renderBilling();

    await userEvent.click(await screen.findByRole("button", { name: /cancel subscription/i }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel subscription" }));
    await waitFor(() => {
      const call = fetchMock.mock.calls.find(([url]) => String(url).includes("/billing/cancel"));
      expect(JSON.parse(String(call![1]!.body))).toEqual({ subscriptionId: "sub-console-page" });
    });
  });

  it("reads the plan and the plans again, and says why, when billing refuses a write on what the page no longer shows", async () => {
    const error = vi.spyOn(toast, "error");
    const fetchMock = stubBilling(billed(PAID_PLAN, subscription()));
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) =>
      String(input).includes("/billing/cancel")
        ? new Response(JSON.stringify({ error: { code: "subscription_changed", message: "Your subscription changed since this page was loaded" } }), { status: 409 })
        : answer(input, init),
    );
    renderBilling();

    await userEvent.click(await screen.findByRole("button", { name: /cancel subscription/i }));
    const reads = (part: string) => fetchMock.mock.calls.filter(([url]) => String(url).includes(part)).length;
    const statusReads = reads("/billing/status");
    const planReads = reads("/billing/plans");
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel subscription" }));
    await waitFor(() => expect(error).toHaveBeenCalledWith("Your subscription changed since this page was loaded"));
    await waitFor(() => {
      expect(reads("/billing/status")).toBeGreaterThan(statusReads);
      expect(reads("/billing/plans")).toBeGreaterThan(planReads);
    });
  });

  it("offers nothing on a Lemon Squeezy subscription, and says where it is managed", async () => {
    stubBilling(billed(PAID_PLAN, subscription({ source: "lemon_squeezy" })));
    renderBilling();
    // Said once on the subscription card, and as the reason each plan card is off: no checkout is offered.
    expect((await screen.findAllByText(/billed through Lemon Squeezy/)).length).toBeGreaterThan(0);
    expect((screen.getByRole("button", { name: /upgrade to|downgrade to/i }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.queryByRole("button", { name: /cancel subscription/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /resume subscription/i })).toBeNull();
  });

  it("says a paused subscription ends at once when it is cancelled", async () => {
    stubBilling(billed(PAID_PLAN, subscription({ status: "paused" })));
    renderBilling();
    await userEvent.click(await screen.findByRole("button", { name: /cancel subscription/i }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/it ends now, not at the end of a period/)).toBeTruthy();
  });

  it("offers cancel for a live subscription and resume for a cancelled one", async () => {
    stubBilling(billed(PAID_PLAN, subscription({ renewsAt: "2026-10-01T00:00:00.000Z" })));
    const { unmount } = renderBilling();
    expect(await screen.findByRole("button", { name: /cancel subscription/i })).toBeTruthy();
    unmount();

    vi.unstubAllGlobals();
    stubBilling(billed(
      PAID_PLAN,
      subscription({ status: "cancelled", endsAt: "2026-09-15T00:00:00.000Z" }),
    ));
    renderBilling();
    expect(await screen.findByRole("button", { name: /resume subscription/i })).toBeTruthy();
  });

  /**
   * The buttons act on the subscription, not on the entitled plan: an
   * account that has fallen back to Free can still un-cancel.
   */
  it("still offers resume once a cancelled subscription has dropped to the default plan", async () => {
    stubBilling(billed(FREE_PLAN, subscription({ status: "cancelled" })));
    renderBilling();

    expect(await screen.findByRole("button", { name: /resume subscription/i })).toBeTruthy();
  });

  it("confirms a resume on the subscription's current terms, with no catalog price, and sends no price", async () => {
    const fetchMock = stubBilling(billed(PAID_PLAN, subscription({ status: "cancelled", endsAt: "2026-09-15T00:00:00.000Z" })));
    renderBilling();
    const planReads = () => fetchMock.mock.calls.filter(([url]) => String(url).includes("/billing/plans")).length;
    await userEvent.click(await screen.findByRole("button", { name: /resume subscription/i }));
    const readsBefore = planReads();
    const dialog = await screen.findByRole("dialog");
    // A resume keeps the subscription's own price, which may not be today's catalog price.
    expect(within(dialog).getByText(/Pro continues on its current terms/)).toBeTruthy();
    expect(within(dialog).queryByText(/\$/)).toBeNull();
    expect(planReads()).toBe(readsBefore);
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/billing/resume"))).toBe(false);
    await userEvent.click(within(dialog).getByRole("button", { name: "Resume subscription" }));
    await waitFor(() => {
      const call = fetchMock.mock.calls.find(([url]) => String(url).includes("/billing/resume"));
      expect(JSON.parse(String(call![1]!.body))).toEqual({
        planKey: "pro",
        billingPeriod: "month",
        subscriptionId: "sub-console-page",
      });
    });
  });

  it("resumes on the subscription's own plan and period, whatever the page's toggle shows, and only resumes", async () => {
    const fetchMock = stubBilling(billed(FREE_PLAN, subscription({ status: "cancelled", billingPeriod: "year", source: "paddle", endsAt: "2026-09-15T00:00:00.000Z" })));
    renderBilling();
    await userEvent.click(await screen.findByRole("button", { name: /resume subscription/i }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(within(dialog).getByRole("button", { name: "Resume subscription" }));
    await waitFor(() => {
      const call = fetchMock.mock.calls.find(([url]) => String(url).includes("/billing/resume"));
      expect(JSON.parse(String(call![1]!.body))).toEqual({
        planKey: "pro",
        billingPeriod: "year",
        subscriptionId: "sub-console-page",
      });
    });
    // Another plan would be a change of its own, after the resume: one click sends one write.
    expect(fetchMock.mock.calls.some(([url]) => String(url).includes("/billing/change"))).toBe(false);
  });

  it("says a checkout's outcome is unknown and reads the plan again when the billing service did not answer in time (Sol 7b-8)", async () => {
    const error = vi.spyOn(toast, "error");
    const fetchMock = stubBilling(billed(FREE_PLAN));
    const answer = fetchMock.getMockImplementation()!;
    fetchMock.mockImplementation(async (input, init) =>
      String(input).includes("/billing/checkout")
        ? new Response(JSON.stringify({ error: { code: "billing_outcome_unknown", message: "The billing service did not answer in time. Check Billing before trying again" } }), { status: 504 })
        : answer(input, init));
    renderBilling();
    await userEvent.click(await screen.findByRole("button", { name: /upgrade to Pro/i }));
    await waitFor(() => expect(error).toHaveBeenCalledWith("The billing service did not answer in time. Check Billing before trying again"));
    const statusReads = () => fetchMock.mock.calls.filter(([url]) => String(url).includes("/billing/status")).length;
    await waitFor(() => expect(statusReads()).toBeGreaterThanOrEqual(2));
    // The button works again.
    expect((screen.getByRole("button", { name: /upgrade to Pro/i }) as HTMLButtonElement).disabled).toBe(false);
  });

  it("says when the plans cannot be read, with a way to try again", async () => {
    const fetchMock = stubBilling(billed(FREE_PLAN));
    const answer = fetchMock.getMockImplementation()!;
    let plansUp = false;
    fetchMock.mockImplementation(async (input, init) =>
      String(input).includes("/billing/plans") && !plansUp
        ? new Response(JSON.stringify({ error: { code: "billing_unavailable", message: "The billing service is unavailable" } }), { status: 502 })
        : answer(input, init));
    renderBilling();
    expect(await screen.findByText("Could not load the plans")).toBeTruthy();
    expect(screen.getByText("The billing service is unavailable")).toBeTruthy();
    plansUp = true;
    await userEvent.click(screen.getByRole("button", { name: "Try again" }));
    expect(await screen.findByRole("button", { name: /upgrade to Pro/i })).toBeTruthy();
    expect(screen.queryByText("Could not load the plans")).toBeNull();
  });

  it("offers no subscription action to an account that never subscribed", async () => {
    stubBilling(billed(FREE_PLAN));
    renderBilling();

    await screen.findByText("Pro");
    expect(screen.queryByRole("button", { name: /cancel subscription/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /resume subscription/i })).toBeNull();
  });

  it("disables billing actions for a read-only member", async () => {
    stubBilling(billed(FREE_PLAN));
    renderBilling("member");

    // Billing changes are mutations; the server rejects them for members.
    expect(await screen.findByRole("button", { name: /upgrade to Pro/i }))
      .toHaveProperty("disabled", true);
  });
});
