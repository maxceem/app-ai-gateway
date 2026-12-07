import { afterEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { SignupPage } from "./signup";
import { CAPABILITIES_URL, capabilities, renderPublic, stubApi } from "@/test/render";

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("SignupPage", () => {
  it("replaces the form with an explanation when registration is disabled", async () => {
    stubApi({
      [CAPABILITIES_URL]: capabilities({ registrationOpen: false }),
    });

    renderPublic(<SignupPage />, { route: "/signup" });

    expect(await screen.findByText(/registration is closed/i)).toBeTruthy();
    expect(screen.queryByLabelText(/^name$/i)).toBeNull();
    expect(screen.queryByRole("button", { name: /create account/i })).toBeNull();
    expect(screen.getByRole("link", { name: /back to sign in/i })).toBeTruthy();
  });

  it("creates an account when registration is open", async () => {
    const fetchMock = stubApi({
      [CAPABILITIES_URL]: capabilities(),
      "/v2/auth/sign-up/email": { body: { token: "t", user: {} } },
    });

    renderPublic(<SignupPage />, { route: "/signup" });

    await userEvent.click(await screen.findByLabelText(/^name$/i));
    await userEvent.paste("Ada Lovelace");
    await userEvent.click(screen.getByLabelText(/email/i));
    await userEvent.paste("ada@example.test");
    await userEvent.click(screen.getByLabelText(/^password$/i));
    await userEvent.paste("correct-horse-42");
    await userEvent.click(screen.getByRole("button", { name: /create account/i }));

    await waitFor(() => {
      const call = fetchMock.mock.calls.find(([url]) => String(url).includes("/sign-up/email"));
      expect(call).toBeDefined();
      expect(JSON.parse(String(call![1]!.body))).toMatchObject({
        name: "Ada Lovelace",
        email: "ada@example.test",
      });
    });
  });

  it("puts Google sign-up before the email and password form", async () => {
    stubApi({
      [CAPABILITIES_URL]: capabilities({ googleAuth: true }),
    });

    renderPublic(<SignupPage />, { route: "/signup" });

    const google = await screen.findByRole("button", { name: /sign up with google/i });
    const name = screen.getByLabelText(/^name$/i);
    expect(
      Boolean(google.compareDocumentPosition(name) & Node.DOCUMENT_POSITION_FOLLOWING),
    ).toBe(true);
  });

  it("keeps submission disabled until the password is long enough", async () => {
    stubApi({
      [CAPABILITIES_URL]: capabilities(),
    });

    renderPublic(<SignupPage />, { route: "/signup" });

    await userEvent.click(await screen.findByLabelText(/^name$/i));
    await userEvent.paste("Ada");
    await userEvent.click(screen.getByLabelText(/email/i));
    await userEvent.paste("ada@example.test");
    await userEvent.click(screen.getByLabelText(/^password$/i));
    await userEvent.paste("short");

    expect(screen.getByRole("button", { name: /create account/i })).toHaveProperty("disabled", true);
    // Said once the person leaves the field.
    expect(screen.queryByText(/use at least 8 characters/i)).toBeNull();
    await userEvent.tab();
    expect(screen.getByText(/use at least 8 characters/i)).toBeTruthy();
  });

  it("shows an address the deployment does not admit under the form, so it can be changed", async () => {
    stubApi({
      [CAPABILITIES_URL]: capabilities(),
      "/v2/auth/sign-up/email": {
        status: 403,
        body: { error: { code: "registration_disabled", message: "Not allowed to register" } },
      },
    });

    renderPublic(<SignupPage />, { route: "/signup" });

    await userEvent.click(await screen.findByLabelText(/^name$/i));
    await userEvent.paste("Ada");
    await userEvent.click(screen.getByLabelText(/email/i));
    await userEvent.paste("ada@example.test");
    await userEvent.click(screen.getByLabelText(/^password$/i));
    await userEvent.paste("correct-horse-42");
    await userEvent.click(screen.getByRole("button", { name: /create account/i }));

    expect((await screen.findByRole("alert")).textContent).toMatch(/not allowed to register/i);
    expect(screen.queryByText(/registration is closed/i)).toBeNull();
    // The form stays, so the person can try another address.
    expect(screen.getByLabelText(/email/i)).toBeTruthy();
  });
});
