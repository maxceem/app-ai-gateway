import { afterEach, describe, expect, it, vi } from "vitest";
import { act, screen, waitFor } from "@testing-library/react";
import { PayPage, sameOriginUrl } from "./pay";
import type { PaddleJs } from "@/lib/paddle";
import { CAPABILITIES_URL, capabilities, renderPublic, stubApi } from "@/test/render";

afterEach(() => vi.unstubAllGlobals());

type PaddleEventCallback = (event: { name?: string }) => void;

/** A stand-in for Paddle.js that records what the page asked of it. */
function fakePaddle() {
  let callback: PaddleEventCallback | null = null;
  const paddle = {
    Environment: { set: vi.fn() },
    Initialize: vi.fn((options: { eventCallback: PaddleEventCallback }) => {
      callback = options.eventCallback;
    }),
    Checkout: { open: vi.fn(), close: vi.fn() },
  };
  const emit = (name: string) => act(() => callback?.({ name }));
  return { paddle, load: () => Promise.resolve(paddle as unknown as PaddleJs), emit };
}

const origin = window.location.origin;

/** Renders the payment page for `route`, with Paddle.js faked and every exit recorded. */
function renderPay(route: string, token: string | null = "test_abc", email: string | null = null) {
  stubApi({ [CAPABILITIES_URL]: capabilities({ billing: true, ...(token === null ? {} : { paddleClientToken: token }) }) });
  const fake = fakePaddle();
  const leave = vi.fn();
  const readEmail = vi.fn(() => Promise.resolve(email));
  const rendered = renderPublic(<PayPage loadPaddle={fake.load} readEmail={readEmail} leave={leave} />, {
    route,
    path: "/pay",
  });
  return { ...fake, leave, readEmail, rendered };
}

const fromBilling = `success_url=${encodeURIComponent(`${origin}/apps?checkout=success`)}`;

describe("PayPage", () => {
  it("opens a checkout started from Billing with the signed-in person's email filled in", async () => {
    const fake = renderPay(`/pay?_ptxn=txn_1&${fromBilling}`, "test_abc", "owner@example.com");
    await waitFor(() =>
      expect(fake.paddle.Checkout.open).toHaveBeenCalledWith({ transactionId: "txn_1", customer: { email: "owner@example.com" } }),
    );
    // Opened once Paddle.js is ready, so its events still reach the page.
    expect(fake.paddle.Initialize.mock.invocationCallOrder[0]).toBeLessThan(fake.paddle.Checkout.open.mock.invocationCallOrder[0]!);
    fake.emit("checkout.completed");
    expect(fake.leave).toHaveBeenCalledWith(`${origin}/apps?checkout=success`);
  });

  it("leaves the checkout to Paddle when nobody is signed in", async () => {
    const fake = renderPay(`/pay?_ptxn=txn_1&${fromBilling}`, "test_abc", null);
    await waitFor(() => expect(fake.paddle.Initialize).toHaveBeenCalled());
    expect(fake.readEmail).toHaveBeenCalled();
    expect(fake.paddle.Checkout.open).not.toHaveBeenCalled();
  });

  it("leaves a link from one of Paddle's emails to Paddle, which already knows the customer", async () => {
    const fake = renderPay("/pay?_ptxn=txn_1", "test_abc", "owner@example.com");
    await waitFor(() => expect(fake.paddle.Initialize).toHaveBeenCalled());
    expect(fake.readEmail).not.toHaveBeenCalled();
    expect(fake.paddle.Checkout.open).not.toHaveBeenCalled();
  });

  it("starts Paddle.js with the token, in the sandbox for a test token, and leaves opening the link's checkout to it", async () => {
    const fake = renderPay("/pay?_ptxn=txn_1");
    await waitFor(() => expect(fake.paddle.Initialize).toHaveBeenCalledWith(expect.objectContaining({ token: "test_abc" })));
    expect(fake.paddle.Environment.set).toHaveBeenCalledWith("sandbox");
    expect(fake.paddle.Checkout.open).not.toHaveBeenCalled();
  });

  it("uses the live environment for a live token, and leaves for the success address on the console's own origin", async () => {
    const success = encodeURIComponent(`${origin}/apps?checkout=success&plan=growth`);
    const fake = renderPay(`/pay?_ptxn=txn_1&success_url=${success}`, "live_abc");
    await waitFor(() => expect(fake.paddle.Initialize).toHaveBeenCalled());
    expect(fake.paddle.Environment.set).not.toHaveBeenCalled();
    fake.emit("checkout.completed");
    fake.emit("checkout.closed");
    expect(fake.leave.mock.calls).toEqual([[`${origin}/apps?checkout=success&plan=growth`]]);
  });

  it("leaves for the cancel address on the console's own origin when the checkout is closed", async () => {
    const fake = renderPay(`/pay?_ptxn=txn_1&cancel_url=${encodeURIComponent(`${origin}/billing?from=pay`)}`);
    await waitFor(() => expect(fake.paddle.Initialize).toHaveBeenCalled());
    fake.emit("checkout.closed");
    expect(fake.leave).toHaveBeenCalledWith(`${origin}/billing?from=pay`);
  });

  it("never follows a return address on another site: it goes to Billing instead", async () => {
    const fake = renderPay(`/pay?_ptxn=txn_1&cancel_url=${encodeURIComponent("https://evil.test/billing")}`);
    await waitFor(() => expect(fake.paddle.Initialize).toHaveBeenCalled());
    fake.emit("checkout.closed");
    expect(fake.leave).toHaveBeenCalledWith(`${origin}/billing`);
    expect(sameOriginUrl("//evil.test/x", origin)).toBeNull();
  });

  it("keeps a return address whose path starts with two slashes on the console's origin", async () => {
    const fake = renderPay(`/pay?_ptxn=txn_1&cancel_url=${encodeURIComponent(`${origin}//evil.test/x`)}`);
    await waitFor(() => expect(fake.paddle.Initialize).toHaveBeenCalled());
    fake.emit("checkout.closed");
    const [target] = fake.leave.mock.calls[0] as [string];
    expect(new URL(target).origin).toBe(origin);
    expect(new URL(target, origin).href).toBe(target);
  });

  it("closes Paddle's frame on a checkout error and keeps the message, even after the close that follows", async () => {
    const fake = renderPay("/pay?_ptxn=txn_cancelled");
    await waitFor(() => expect(fake.paddle.Initialize).toHaveBeenCalled());
    fake.emit("checkout.error");
    fake.emit("checkout.closed");
    expect(fake.paddle.Checkout.close).toHaveBeenCalledTimes(1);
    expect(fake.leave).not.toHaveBeenCalled();
    expect(await screen.findByText(/may be out of date/i)).toBeTruthy();
    expect(screen.getByRole("link", { name: /go to plans/i }).getAttribute("href")).toBe("/billing");
  });

  it("says what is wrong when the link has no transaction, the deployment has no token, or Paddle.js fails to load", async () => {
    const first = renderPay("/pay");
    expect(await screen.findByText(/missing its transaction/i)).toBeTruthy();
    expect(first.paddle.Initialize).not.toHaveBeenCalled();
    first.rendered.unmount();

    const second = renderPay("/pay?_ptxn=txn_1", null);
    expect(await screen.findByText(/aren't set up/i)).toBeTruthy();
    second.rendered.unmount();

    stubApi({ [CAPABILITIES_URL]: capabilities({ billing: true, paddleClientToken: "test_abc" }) });
    renderPublic(<PayPage loadPaddle={() => Promise.reject(new Error("blocked"))} leave={vi.fn()} />, { route: "/pay?_ptxn=txn_1", path: "/pay" });
    expect(await screen.findByText(/could not load/i)).toBeTruthy();
  });
});
