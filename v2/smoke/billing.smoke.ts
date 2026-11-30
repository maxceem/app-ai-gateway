/**
 * Hosted billing against a live deployment whose `BILLING` binding is the
 * billing mock (`smoke/billing-mock/`), which moves no money: its checkout is
 * a URL on `.invalid`, and its changes are acknowledged and do nothing. It
 * checks what the person saw as the real service does.
 *
 *   V2_BASE_URL=… V2_ALLOWANCE_MANAGEMENT_KEY=<a key for smoke-allowance> \
 *   V2_CONSOLE_URL=… V2_BILLING_MOCK=1 pnpm run smoke
 *
 * The first check needs the allowance account's key. The second signs up a
 * person at a random `example.test` address (a sign-up no API can delete, as
 * the email check does) and needs `V2_BILLING_MOCK=1`, to say the deployment's
 * billing is the mock and not a real one.
 */
import { test } from "node:test";
import { check, expectCode, expectResponse, POLL_DEADLINE_MS, readJson, same, send, TEST_TIMEOUT_MS } from "./support.ts";

const base = process.env.V2_BASE_URL ?? "";
const allowanceKey = process.env.V2_ALLOWANCE_MANAGEMENT_KEY ?? "";
const consoleUrl = process.env.V2_CONSOLE_URL ?? "";
const mock = process.env.V2_BILLING_MOCK === "1";

const skipKey = base === "" || allowanceKey === "" ? "V2_BASE_URL and V2_ALLOWANCE_MANAGEMENT_KEY are needed" : false;
const skipConsole =
  base === "" || consoleUrl === "" || !mock ? "V2_BASE_URL, V2_CONSOLE_URL and V2_BILLING_MOCK=1 are needed" : false;

/** Every billing operation, as the console calls it. */
const OPERATIONS = [
  ["GET", "/v2/admin/billing/plans"],
  ["GET", "/v2/admin/billing/status"],
  ["POST", "/v2/admin/billing/checkout", { planKey: "smoke-pro", billingPeriod: "month" }],
  ["POST", "/v2/admin/billing/change", { planKey: "smoke-pro", billingPeriod: "month", subscriptionId: null }],
  ["POST", "/v2/admin/billing/resume", { planKey: "smoke-pro", billingPeriod: "month", subscriptionId: null }],
  ["POST", "/v2/admin/billing/cancel", { subscriptionId: null }],
] as const;

test("account status shows the plan and this period's allowance; billing operations are a person's alone", { skip: skipKey, timeout: TEST_TIMEOUT_MS }, async () => {
  const headers = { authorization: `Bearer ${allowanceKey}`, "content-type": "application/json" };
  // The session never waits for its plan line: a read that runs out of the gateway's one-second
  // budget shows no figure (`sessionBilling`), as it can on a Worker or limiter object that has just
  // started, right after a deploy. So while the figure alone is missing, the session is read again.
  // Every answer must still show the billed plan. All the reads share one minute.
  // No read starts after the minute, and one cut off by it reports the missing figure.
  const deadline = AbortSignal.timeout(POLL_DEADLINE_MS);
  const missing = "the session did not show the plan's allowance within a minute";
  let billing;
  for (;;) {
    check(!deadline.aborted, missing);
    let read;
    try {
      const response = await send("/v2/admin/session", base, { headers, signal: deadline });
      await expectResponse(response, 200, "the session");
      read = (await readJson(response)).session.billing;
    } catch (error) {
      check(!deadline.aborted, missing);
      throw error;
    }
    check(read !== undefined && read !== null, "the session carries no billing on a hosted deployment");
    same(read.state, "billed", "the session's billing is not billed");
    same(read.planName, "Smoke", "the session does not name the mock's plan");
    if (read.allowance !== null) {
      billing = read;
      break;
    }
    // real-timer: waits between reads of a live deployment, within the shared minute.
    await new Promise((resolve) => setTimeout(resolve, 2_000));
  }
  same(billing.allowance.limit, 3, "the allowance is not the mock plan's limit");
  check(Number.isInteger(billing.allowance.used) && billing.allowance.used >= 0, "the allowance's count is not a count");
  check(!Number.isNaN(Date.parse(billing.allowance.resetAt)), "the allowance's reset is not a time");

  // A key that could buy or cancel would hand over more than itself.
  for (const [method, path, body] of OPERATIONS) {
    const refused = await send(path, base, { method, headers, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    await expectResponse(refused, 403, "a billing operation with a management key");
    expectCode(await readJson(refused), "session_required", "a billing operation with a management key");
  }
});

test("a person reads the plans and the plan held, and starts a checkout that returns to the console", { skip: skipConsole, timeout: TEST_TIMEOUT_MS }, async () => {
  const origin = new URL(consoleUrl).origin;
  const signedUp = await send("/v2/auth/sign-up/email", consoleUrl, {
    method: "POST",
    headers: { origin, "content-type": "application/json" },
    body: JSON.stringify({ name: "Smoke billing", email: `smoke-billing-${crypto.randomUUID()}@example.test`, password: `smoke-${crypto.randomUUID()}` }),
  });
  await expectResponse(signedUp, 200, "the sign-up");
  const cookie = signedUp.headers.getSetCookie().map((value) => value.split(";")[0]).join("; ");
  check(cookie.includes("session_token="), "the sign-up set no session cookie");
  const asConsole = (path: string, json?: unknown, headers: Record<string, string> = {}) =>
    send(path, consoleUrl, {
      method: json === undefined ? "GET" : "POST",
      headers: { cookie, "x-console-request": "1", origin, "content-type": "application/json", ...headers },
      ...(json === undefined ? {} : { body: JSON.stringify(json) }),
    });

  const plans = await asConsole("/v2/admin/billing/plans");
  await expectResponse(plans, 200, "the plans");
  const offers = (await readJson(plans)).plans as { planKey: string }[];
  check(offers.some((offer) => offer.planKey === "smoke-pro"), "the plans do not include the mock's paid plan");

  // A new account is on the mock's default plan, with no ceiling and every feature.
  const status = await asConsole("/v2/admin/billing/status");
  await expectResponse(status, 200, "the billing status");
  const read = await readJson(status);
  same(read.access.state, "billed", "the status is not billed");
  same(read.access.plan.planKey, "free", "a new account is not on the default plan");
  same(read.allowance, null, "a plan with no monthly limit reports an allowance");
  same(read.features.conversationStorage, true, "a plan with no feature list does not include conversations");
  same(read.actions, { cancel: false, resume: false, manual: false }, "an account with no subscription is offered actions");

  // Each console tab names the account it acts in (x-account-id): its own
  // account is served, one the person is not a member of is refused.
  const session = await asConsole("/v2/admin/session");
  await expectResponse(session, 200, "the session");
  const accountId = (await readJson(session)).session.account.id as string;
  check(typeof accountId === "string" && accountId !== "", "the session names no account");
  const named = await asConsole("/v2/admin/session", undefined, { "x-account-id": accountId });
  await expectResponse(named, 200, "a session naming its own account");
  same((await readJson(named)).session.account.id, accountId, "a session naming its own account");
  const notMember = await asConsole("/v2/admin/session", undefined, { "x-account-id": "acc_not_a_member" });
  await expectResponse(notMember, 403, "a session naming an account the person is not a member of");
  expectCode(await readJson(notMember), "account_forbidden", "a session naming an account the person is not a member of");

  // A return page the caller sends is ignored: the gateway picks the console's own.
  const checkout = await asConsole("/v2/admin/billing/checkout", {
    planKey: "smoke-pro",
    billingPeriod: "month",
    successUrl: "https://elsewhere.invalid/thanks",
  });
  await expectResponse(checkout, 200, "the checkout");
  same((await readJson(checkout)).url, "https://checkout.invalid/smoke/smoke-pro", "the checkout is not the mock's");

  // An older checkout the billing service could not close blocks a new one:
  // nothing was made, and the person is told to try again later.
  const blocked = await asConsole("/v2/admin/billing/checkout", { planKey: "smoke-checkout-not-closed", billingPeriod: "month" });
  await expectResponse(blocked, 503, "a checkout while an older one is still open");
  check(blocked.headers.get("retry-after") !== null, "a checkout while an older one is still open says no time to retry");
  expectCode(await readJson(blocked), "billing_checkout_open", "a checkout while an older one is still open");

  // A write on a subscription the dialog did not show is refused, and the
  // billing service makes that check: this account holds none, so a
  // subscription shown by id is not its own. The mock refuses as the real
  // service does, and the gateway answers in its own words.
  // This replaced a check on `subscriptionUpdatedAt`, which billing no longer reads.
  for (const [path, body] of [
    ["/v2/admin/billing/cancel", { subscriptionId: "sub_smoke_gone" }],
    ["/v2/admin/billing/change", { planKey: "smoke-pro", billingPeriod: "month", subscriptionId: "sub_smoke_gone", price: { priceAmountCents: 1900 } }],
    ["/v2/admin/billing/resume", { planKey: "smoke-pro", billingPeriod: "month", subscriptionId: "sub_smoke_gone", price: { priceAmountCents: 1900 } }],
  ] as const) {
    const changed = await asConsole(path, body);
    await expectResponse(changed, 409, `${path} on a subscription the dialog did not show`);
    expectCode(await readJson(changed), "subscription_changed", `${path} on a subscription the dialog did not show`);
  }

  // A change or a resume at a price the catalog no longer has is refused the same way.
  for (const path of ["/v2/admin/billing/change", "/v2/admin/billing/resume"] as const) {
    const moved = await asConsole(path, { planKey: "smoke-pro", billingPeriod: "month", subscriptionId: null, price: { priceAmountCents: 1500 } });
    await expectResponse(moved, 409, `${path} at a price changed since it was shown`);
    expectCode(await readJson(moved), "price_changed", `${path} at a price changed since it was shown`);
  }

  // A resume keeps the subscription's plan and period: another one is a change, made after it.
  const otherPeriod = await asConsole("/v2/admin/billing/resume", { planKey: "smoke-pro", billingPeriod: "year", subscriptionId: null, price: { priceAmountCents: 19000 } });
  await expectResponse(otherPeriod, 409, "a resume on another period than the subscription's");
  expectCode(await readJson(otherPeriod), "resume_plan_change", "a resume on another period than the subscription's");

  // What the dialog showed is what the gateway sends: the mock acknowledges a
  // write only when it carries its checks and they match. It changes nothing.
  for (const [path, body] of [
    ["/v2/admin/billing/change", { planKey: "smoke-pro", billingPeriod: "month", subscriptionId: null, price: { priceAmountCents: 1900 } }],
    ["/v2/admin/billing/resume", { planKey: "smoke-pro", billingPeriod: "month", subscriptionId: null, price: { priceAmountCents: 1900 } }],
    ["/v2/admin/billing/cancel", { subscriptionId: null }],
  ] as const) {
    const acknowledged = await asConsole(path, body);
    await expectResponse(acknowledged, 200, `${path} as the dialog showed it`);
    same(await readJson(acknowledged), { ok: true }, `${path} as the dialog showed it`);
  }

  // A plan the billing service does not sell is its refusal, in the gateway's words.
  const unknown = await asConsole("/v2/admin/billing/change", {
    planKey: "no-such-plan",
    billingPeriod: "month",
    subscriptionId: null,
    subscriptionUpdatedAt: null,
    price: { priceAmountCents: 1000, priceCurrency: "USD" },
  });
  await expectResponse(unknown, 404, "a change to an unknown plan");
  expectCode(await readJson(unknown), "billing_not_found", "a change to an unknown plan");
});
