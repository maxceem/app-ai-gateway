import { afterEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { LoginPage } from "./login";
import { CAPABILITIES_URL, capabilities, renderPublic, stubApi } from "@/test/render";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("LoginPage", () => {
  it("signs in with email and password", async () => {
    const fetchMock = stubApi({
      [CAPABILITIES_URL]: capabilities(),
      "/v2/auth/sign-in/email": { body: { redirect: false, token: "t", user: {} } },
    });

    renderPublic(<LoginPage />, { route: "/login" });

    await userEvent.click(screen.getByLabelText(/email/i));
    await userEvent.paste("ada@example.test");
    await userEvent.click(screen.getByLabelText(/password/i));
    await userEvent.paste("correct-horse-42");
    await userEvent.click(screen.getByRole("button", { name: /sign in/i }));

    await waitFor(() => {
      const call = fetchMock.mock.calls.find(([url]) => String(url).includes("/sign-in/email"));
      expect(call).toBeDefined();
      expect(JSON.parse(String(call![1]!.body))).toMatchObject({
        email: "ada@example.test",
        password: "correct-horse-42",
      });
    });
  });

  it("shows a readable message when the credentials are wrong", async () => {
    stubApi({
      [CAPABILITIES_URL]: capabilities(),
      "/v2/auth/sign-in/email": {
        status: 401,
        body: { code: "INVALID_EMAIL_OR_PASSWORD", message: "Invalid email or password" },
      },
    });

    renderPublic(<LoginPage />, { route: "/login" });

    await userEvent.click(screen.getByLabelText(/email/i));
    await userEvent.paste("ada@example.test");
    await userEvent.click(screen.getByLabelText(/password/i));
    await userEvent.paste("wrong");
    await userEvent.click(screen.getByRole("button", { name: /sign in/i }));

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/email and password combination is not correct/i);
  });

  it("hides the Google button unless the deployment enables it", async () => {
    stubApi({
      [CAPABILITIES_URL]: capabilities(),
    });

    renderPublic(<LoginPage />, { route: "/login" });

    await screen.findByRole("button", { name: /sign in/i });
    expect(screen.queryByRole("button", { name: /google/i })).toBeNull();
  });

  it("offers Google sign-in when the capability is present", async () => {
    stubApi({
      [CAPABILITIES_URL]: capabilities({ googleAuth: true }),
    });

    renderPublic(<LoginPage />, { route: "/login" });

    const google = await screen.findByRole("button", { name: /continue with google/i });
    const email = screen.getByLabelText(/email/i);

    expect(
      Boolean(google.compareDocumentPosition(email) & Node.DOCUMENT_POSITION_FOLLOWING),
    ).toBe(true);
  });

  it("hides the sign-up link when registration is closed", async () => {
    stubApi({
      [CAPABILITIES_URL]: capabilities({ registrationOpen: false }),
    });

    renderPublic(<LoginPage />, { route: "/login" });

    await screen.findByRole("button", { name: /sign in/i });
    await waitFor(() => expect(screen.queryByRole("link", { name: /create one/i })).toBeNull());
  });

  it("links to sign-up when registration is open", async () => {
    stubApi({
      [CAPABILITIES_URL]: capabilities(),
    });

    renderPublic(<LoginPage />, { route: "/login" });

    expect(await screen.findByRole("link", { name: /create one/i })).toBeTruthy();
  });
});

describe("LoginPage OAuth failures", () => {
  it("explains a cancelled Google consent instead of showing a bare form", async () => {
    stubApi({ [CAPABILITIES_URL]: capabilities({ googleAuth: true }) });

    renderPublic(<LoginPage />, { route: "/login?error=access_denied" });

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/google sign-in was cancelled/i);
  });

});

describe("LoginPage deep links", () => {
  it("returns the operator to the page they were sent away from", async () => {
    stubApi({
      [CAPABILITIES_URL]: capabilities(),
      "/v2/auth/sign-in/email": { body: { redirect: false, token: "t", user: {} } },
      "/v2/admin/session": { body: { session: {} } },
    });

    const { router } = renderPublic(<LoginPage />, {
      route: "/login?from=%2Fapps%2Fmy-app%2Fusage",
    });

    await userEvent.click(screen.getByLabelText(/email/i));
    await userEvent.paste("ada@example.test");
    await userEvent.click(screen.getByLabelText(/password/i));
    await userEvent.paste("correct-horse-42");
    await userEvent.click(screen.getByRole("button", { name: /sign in/i }));

    await waitFor(() => {
      expect(router.location.pathname).toBe("/apps/my-app/usage");
    });
  });

});
