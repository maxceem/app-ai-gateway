import { afterEach, describe, expect, it, vi } from "vitest";
import { act, screen, waitFor } from "@testing-library/react";
import { PayPage, sameOriginPath } from "./pay";
import type { PaddleEvent, PaddleJs } from "@/lib/paddle";
import { CAPABILITIES_URL, capabilities, renderPublic, stubApi } from "@/test/render";

afterEach(() => vi.unstubAllGlobals());

/** A stand-in for Paddle.js that records what the page asked of it. */
function fakePaddle() {
  let callback: ((event: PaddleEvent) => void) | null = null;
  const paddle = {
    Environment: { set: vi.fn() },
    Initialize: vi.fn((options: { eventCallback: (event: PaddleEvent) => void }) => {
      callback = options.eventCallback;
    }),
    Checkout: { open: vi.fn() },
  };
  const emit = (name: string) => act(() => callback?.({ name }));
  return { paddle, load: () => Promise.resolve(paddle as unknown as PaddleJs), emit };
}

const origin = window.location.origin;

describe("PayPage", () => {
  it("opens Paddle Checkout for the link's transaction, in the sandbox for a test token", async () => {
    stubApi({ [CAPABILITIES_URL]: capabilities({ billing: true, paddleClientToken: "test_abc" }) });
    const fake = fakePaddle();
    renderPublic(<PayPage loadPaddle={fake.load} />, { route: "/pay?_ptxn=txn_1", path: "/pay" });
    await waitFor(() => expect(fake.paddle.Checkout.open).toHaveBeenCalledWith({ transactionId: "txn_1" }));
    expect(fake.paddle.Environment.set).toHaveBeenCalledWith("sandbox");
    expect(fake.paddle.Initialize).toHaveBeenCalledWith(expect.objectContaining({ token: "test_abc" }));
  });

  it("uses the live environment for a live token, and returns to the success address on the console's own origin", async () => {
    stubApi({ [CAPABILITIES_URL]: capabilities({ billing: true, paddleClientToken: "live_abc" }) });
    const fake = fakePaddle();
    const success = encodeURIComponent(`${origin}/apps?checkout=success&plan=growth`);
    const { router } = renderPublic(<PayPage loadPaddle={fake.load} />, { route: `/pay?_ptxn=txn_1&success_url=${success}`, path: "/pay" });
    await waitFor(() => expect(fake.paddle.Checkout.open).toHaveBeenCalled());
    expect(fake.paddle.Environment.set).not.toHaveBeenCalled();
    fake.emit("checkout.completed");
    fake.emit("checkout.closed");
    await waitFor(() => expect(`${router.location.pathname}${router.location.search}`).toBe("/apps?checkout=success&plan=growth"));
  });

  it("never follows a return address on another site: it goes to Billing instead", async () => {
    stubApi({ [CAPABILITIES_URL]: capabilities({ billing: true, paddleClientToken: "test_abc" }) });
    const fake = fakePaddle();
    const cancel = encodeURIComponent("https://evil.test/billing");
    const { router } = renderPublic(<PayPage loadPaddle={fake.load} />, { route: `/pay?_ptxn=txn_1&cancel_url=${cancel}`, path: "/pay" });
    await waitFor(() => expect(fake.paddle.Checkout.open).toHaveBeenCalled());
    fake.emit("checkout.closed");
    await waitFor(() => expect(router.location.pathname).toBe("/billing"));
    expect(sameOriginPath("//evil.test/x", origin)).toBeNull();
    expect(sameOriginPath("/billing", origin)).toBe("/billing");
  });

  it("says what is wrong when the link has no transaction, the deployment has no token, or Paddle.js fails to load", async () => {
    stubApi({ [CAPABILITIES_URL]: capabilities({ billing: true, paddleClientToken: "test_abc" }) });
    const unused = fakePaddle();
    const first = renderPublic(<PayPage loadPaddle={unused.load} />, { route: "/pay", path: "/pay" });
    expect(await screen.findByText(/missing its transaction/i)).toBeTruthy();
    expect(unused.paddle.Checkout.open).not.toHaveBeenCalled();
    first.unmount();

    stubApi({ [CAPABILITIES_URL]: capabilities({ billing: true }) });
    const second = renderPublic(<PayPage loadPaddle={unused.load} />, { route: "/pay?_ptxn=txn_1", path: "/pay" });
    expect(await screen.findByText(/aren't set up/i)).toBeTruthy();
    second.unmount();

    stubApi({ [CAPABILITIES_URL]: capabilities({ billing: true, paddleClientToken: "test_abc" }) });
    renderPublic(<PayPage loadPaddle={() => Promise.reject(new Error("blocked"))} />, { route: "/pay?_ptxn=txn_1", path: "/pay" });
    expect(await screen.findByText(/could not load/i)).toBeTruthy();
    expect(screen.getByRole("link", { name: /go to billing/i }).getAttribute("href")).toBe("/billing");
  });
});
