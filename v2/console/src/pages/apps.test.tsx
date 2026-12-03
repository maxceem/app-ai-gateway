import { afterEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AppsPage } from "./apps";
import { testApp } from "@/test/fixtures";
import { renderAuthenticated } from "@/test/render";

afterEach(() => vi.unstubAllGlobals());

const NO_USAGE = { charges: 0, failed: 0, unpriced: 0, cost_nano: 0, cost_usd: 0, input_tokens: 0, cached_input_tokens: 0, cache_write_tokens: 0, output_tokens: 0, session_ms: 0 };

/** An iOS app with a $10 monthly budget for the whole app, whose users sign-in records. */
const IOS_APP = testApp({
  config: {
    ...testApp().config,
    authentication: { type: "apple_app_attest", end_user: { source: "app_install" }, app_attest: { team_id: "ABCDE12345", bundle_id: "com.example.app" } },
    limits: {
      ...testApp().config.limits,
      per_app: { requests: { per_minute: null, per_day: null }, spending: { monthly_nano: 10_000_000_000 } },
    },
  },
});

/** The header's "New app" button: with no apps, the empty card offers a second one. */
async function openNewApp() {
  await userEvent.click((await screen.findAllByRole("button", { name: /new app/i }))[0]!);
}

describe("AppsPage", () => {
  it("lists apps as v1 did: the name linking to the app, v1's columns, and the row's arrow", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ apps: [testApp()] }))));
    renderAuthenticated(<AppsPage />);
    const link = await screen.findByRole("link", { name: "My app" });
    expect(link.getAttribute("href")).toBe("/apps/my-app");
    expect(screen.getAllByRole("columnheader").map((cell) => cell.textContent)).toEqual(["App", "Budget", "Requests", "Errors", "Users", ""]);
    // No subtitle under the title, as in v1.
    expect(screen.queryByText(/Each app calls AI providers/u)).toBeNull();
    // An app that is on carries no badge; v2's Kind, Providers, Status and Updated columns are gone.
    expect(screen.queryByText("disabled")).toBeNull();
    expect(screen.queryByText("Server (app key)")).toBeNull();
  });

  it("marks an app that is off, as v1 did", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ apps: [testApp({ status: "disabled" })] }))));
    renderAuthenticated(<AppsPage />);
    expect(await screen.findByText("disabled")).toBeTruthy();
  });

  it("shows v1's empty card, with its own New app button, when there are no apps", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ apps: [] }))));
    renderAuthenticated(<AppsPage />);
    expect(await screen.findByText("No apps yet")).toBeTruthy();
    expect(screen.queryByRole("table")).toBeNull();
    const buttons = screen.getAllByRole("button", { name: /new app/i });
    expect(buttons).toHaveLength(2);
    await userEvent.click(buttons[1]!);
    expect(screen.getByRole("dialog", { name: "Create a new application" })).toBeTruthy();
  });

  it("shows the month's totals, deleted apps included, and each app's budget, users and charges", async () => {
    const usage = {
      month: "2026-11",
      totals: { ...NO_USAGE, charges: 12, failed: 2, unpriced: 1, cost_nano: 3_500_000_000, cost_usd: 3.5, input_tokens: 1_000, output_tokens: 500 },
      apps: [
        { app_id: "my-app", name: "My app", deleted: false, ...NO_USAGE, charges: 7, failed: 2, unpriced: 3, cost_nano: 2_000_000_000, cost_usd: 2 },
        { app_id: "gone-app", name: null, deleted: true, ...NO_USAGE, charges: 5, cost_nano: 1_500_000_000, cost_usd: 1.5 },
      ],
      first_usage_day: "2026-10-03",
    };
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      if (url.startsWith("/v2/admin/usage")) return Response.json(usage);
      if (url.startsWith("/v2/admin/apps/my-app/users")) {
        const total = url.includes("status=blocked") ? 1 : 5;
        return Response.json({ app_id: "my-app", month: "2026-11", total, limit: 1, offset: 0, users: [] });
      }
      return Response.json({ apps: [IOS_APP] });
    });
    vi.stubGlobal("fetch", fetchMock);
    renderAuthenticated(<AppsPage />);
    expect(await screen.findByText("$3.50")).toBeTruthy();
    expect(screen.getByText(/^in \w+ \d{4} · includes 1 deleted app · 1 unpriced$/u)).toBeTruthy();
    expect(screen.getByText("12")).toBeTruthy();
    // Errors: the failed requests, and their share of all requests.
    expect(screen.getByText(/^in \w+ \d{4} · 16\.7% of requests$/u)).toBeTruthy();
    expect(screen.getByText("all time")).toBeTruthy();
    // The app's users, as the card's total and its own cell, with the blocked ones under it.
    await waitFor(() => expect(screen.getAllByText("5")).toHaveLength(2));
    expect(screen.getByText("1 blocked")).toBeTruthy();
    // The app's own line: its spend against its budget, its requests, and its errors.
    expect(screen.getByRole("progressbar", { name: "Monthly budget used" }).getAttribute("aria-valuetext")).toBe("$2.00 of $10.00");
    expect(screen.getByText("7")).toBeTruthy();
    expect(screen.getByText("2", { selector: "span" })).toBeTruthy();
    // So an app whose charges are unpriced does not just read as its dollars.
    expect(screen.getByText("3 unpriced")).toBeTruthy();
    expect(fetchMock.mock.calls.some(([input]) => /^\/v2\/admin\/usage\?month=\d{4}-\d{2}$/u.test(String(input)))).toBe(true);
  });

  it("does not count users a server names in a header, which only its Users tab lists", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) =>
      String(input).startsWith("/v2/admin/usage")
        ? Response.json({ month: "2026-11", totals: NO_USAGE, apps: [], first_usage_day: null })
        : Response.json({ apps: [testApp()] }),
    );
    vi.stubGlobal("fetch", fetchMock);
    renderAuthenticated(<AppsPage />);
    await screen.findByRole("link", { name: "My app" });
    expect(fetchMock.mock.calls.some(([input]) => String(input).includes("/users"))).toBe(false);
  });

  it("shows unavailable, never old figures, when the month's usage cannot be read (Neon 7b-6)", async () => {
    const fetchMock = vi.fn(async (input: RequestInfo | URL) =>
      String(input).startsWith("/v2/admin/usage")
        ? new Response(JSON.stringify({ error: { code: "internal_error", message: "No" } }), { status: 500 })
        : new Response(JSON.stringify({ apps: [testApp()] })),
    );
    vi.stubGlobal("fetch", fetchMock);
    renderAuthenticated(<AppsPage />);
    // Spend, Requests and Errors; Users comes from another read.
    expect((await screen.findAllByText("unavailable")).length).toBe(3);
    expect(screen.queryByText(/^in \w+ \d{4}/u)).toBeNull();
    expect(screen.queryByText(/of requests$/u)).toBeNull();
  });

  it("creates a server app and shows its first key once, as v1 did", async () => {
    const created = { app: testApp({ id: "new-app" }), api_key: { id: "k1", name: "Default", key: "agw_app_secret", key_prefix: "agw_app_", created_at: "2026-11-01T00:00:00.000Z" } };
    // The server makes the first key only once the state says split keys are off.
    const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) =>
      init?.method === "POST"
        ? new Response(JSON.stringify(created), { status: 201 })
        : String(input) === "/v2/admin/split-keys"
          ? Response.json({ account_id: "acct-1", mode: "off", root_public_key: null, prf_salt: "s", passkeys: [] })
          : new Response(JSON.stringify({ apps: [] })),
    );
    vi.stubGlobal("fetch", fetchMock);
    const { router } = renderAuthenticated(<AppsPage />);

    await openNewApp();
    expect(screen.getByRole("dialog", { name: "Create a new application" })).toBeTruthy();
    // No type is chosen at first, so the first step cannot be passed on a name alone.
    await userEvent.click(screen.getByLabelText("Application name"));
    await userEvent.paste("Backend");
    expect(screen.getByRole("button", { name: "Next" }).hasAttribute("disabled")).toBe(true);
    await userEvent.click(screen.getByRole("radio", { name: /server/i }));
    await userEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(screen.getByRole("heading", { name: "User sign-in (optional)" })).toBeTruthy();
    // Sign-in is optional: no user identity is chosen to start with, and the app can be created as it is.
    expect(screen.getByRole("radio", { name: /Don't identify users/ }).getAttribute("aria-checked")).toBe("true");
    expect(screen.getByRole("button", { name: /create app/i }).hasAttribute("disabled")).toBe(false);
    await userEvent.click(screen.getByRole("button", { name: /create app/i }));

    await waitFor(() => {
      const post = fetchMock.mock.calls.find(([, init]) => init?.method === "POST");
      expect(post && JSON.parse(String(post[1]!.body))).toEqual({
        name: "Backend",
        config: { authentication: { type: "api_key", end_user: { source: "none" } }, routing: { all_providers: true, providers: {} } },
      });
    });
    expect(await screen.findByRole("dialog", { name: "Your application is ready" })).toBeTruthy();
    expect(screen.getByDisplayValue("agw_app_secret")).toBeTruthy();
    expect(screen.getByText("Base URL")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: /saved this key/i }));
    // As v1, the new app opens on its providers.
    await waitFor(() => expect(router.location.pathname).toBe("/apps/new-app/providers"));
  });

  it("will not create an iOS app without a valid team id and bundle id", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ apps: [] }))));
    renderAuthenticated(<AppsPage />);
    await openNewApp();
    await userEvent.type(screen.getByLabelText("Application name"), "Phone");
    await userEvent.click(screen.getByRole("radio", { name: /iOS application/ }));
    await userEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(screen.getByRole("heading", { name: "Application identity" })).toBeTruthy();
    await userEvent.type(screen.getByLabelText(/team id/i), "short");
    await userEvent.type(screen.getByLabelText(/bundle id/i), "com.example.app");
    expect(screen.getByText("Must be 10 uppercase letters or digits, like ABCDE12345.")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Next" }).hasAttribute("disabled")).toBe(true);
  });

  it("creates an iOS app for signed-in, paid users, going back without losing an answer", async () => {
    const fetchMock = vi.fn(async (_input: RequestInfo | URL, init?: RequestInit) =>
      init?.method === "POST"
        ? new Response(JSON.stringify({ app: testApp({ id: "phone" }) }), { status: 201 })
        : new Response(JSON.stringify({ apps: [] })),
    );
    vi.stubGlobal("fetch", fetchMock);
    const { router } = renderAuthenticated(<AppsPage />);

    await openNewApp();
    await userEvent.type(screen.getByLabelText("Application name"), "Phone");
    await userEvent.click(screen.getByRole("radio", { name: /iOS application/ }));
    await userEvent.click(screen.getByRole("button", { name: "Next" }));
    await userEvent.type(screen.getByLabelText(/team id/i), "abcde12345");
    await userEvent.type(screen.getByLabelText(/bundle id/i), "com.example.app");
    await userEvent.click(screen.getByRole("checkbox", { name: /Development/ }));
    await userEvent.click(screen.getByRole("button", { name: "Next" }));
    // An iOS app starts with sign-in not required either.
    expect(screen.getByRole("radio", { name: /Don't require sign-in/ }).getAttribute("aria-checked")).toBe("true");
    await userEvent.click(screen.getByRole("radio", { name: /Require sign-in/ }));
    await userEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(screen.getByRole("button", { name: "Next" }).hasAttribute("disabled")).toBe(true);
    // Nothing is pointed out on arrival; leaving the field empty does.
    expect(screen.queryByText("Enter the Firebase project id.")).toBeNull();
    expect(screen.queryByText(/too small/i)).toBeNull();
    await userEvent.click(screen.getByLabelText("Firebase project id"));
    await userEvent.tab();
    expect(screen.getByText("Enter the Firebase project id.")).toBeTruthy();
    await userEvent.type(screen.getByLabelText("Firebase project id"), "my-project");
    await userEvent.click(screen.getByRole("button", { name: "Back" }));
    expect(screen.getByRole("radio", { name: /Require sign-in/ }).getAttribute("aria-checked")).toBe("true");
    await userEvent.click(screen.getByRole("button", { name: "Next" }));
    expect((screen.getByLabelText("Firebase project id") as HTMLInputElement).value).toBe("my-project");
    await userEvent.click(screen.getByRole("button", { name: "Next" }));
    expect(screen.getByRole("heading", { name: "Subscription check (optional)" })).toBeTruthy();
    await userEvent.click(screen.getByRole("radio", { name: /Require a subscription/ }));
    expect(screen.getByRole("button", { name: /create app/i }).hasAttribute("disabled")).toBe(true);
    await userEvent.click(screen.getByRole("button", { name: "RevenueCat preset" }));
    await userEvent.type(screen.getByLabelText("Value 1"), "pro{Enter}");
    await userEvent.click(screen.getByRole("button", { name: /create app/i }));

    await waitFor(() => {
      const post = fetchMock.mock.calls.find(([, init]) => init?.method === "POST");
      expect(post && JSON.parse(String(post[1]!.body))).toEqual({
        name: "Phone",
        config: {
          authentication: {
            type: "apple_app_attest",
            app_attest: { team_id: "ABCDE12345", bundle_id: "com.example.app", environments: ["production", "development"] },
            end_user: {
              source: "issuer",
              issuer: {
                provider: "firebase",
                jwks_url: "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com",
                issuer: ["https://securetoken.google.com/my-project"],
                audience: ["my-project"],
                user_id_claim: "sub",
                required_claims: [{ path: "revenueCatEntitlements", contains: "pro" }],
                max_token_lifetime_seconds: 86400,
              },
            },
          },
          routing: { all_providers: true, providers: {} },
        },
      });
    });
    await waitFor(() => expect(router.location.pathname).toBe("/apps/phone/providers"));
  });

  it("lets someone without the provider's details go back and allow every install, as v1 did", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ apps: [] }))));
    renderAuthenticated(<AppsPage />);
    await openNewApp();
    await userEvent.type(screen.getByLabelText("Application name"), "Phone");
    await userEvent.click(screen.getByRole("radio", { name: /iOS application/ }));
    await userEvent.click(screen.getByRole("button", { name: "Next" }));
    await userEvent.type(screen.getByLabelText(/team id/i), "ABCDE12345");
    await userEvent.type(screen.getByLabelText(/bundle id/i), "com.example.app");
    await userEvent.click(screen.getByRole("button", { name: "Next" }));
    await userEvent.click(screen.getByRole("radio", { name: /Require sign-in/ }));
    await userEvent.click(screen.getByRole("button", { name: "Next" }));
    await userEvent.click(screen.getByRole("button", { name: "Allow unauthenticated users for now" }));
    expect(screen.getByRole("heading", { name: "User sign-in (optional)" })).toBeTruthy();
    expect(screen.getByRole("radio", { name: /Don't require sign-in/ }).getAttribute("aria-checked")).toBe("true");
    expect(screen.getByRole("button", { name: /create app/i }).hasAttribute("disabled")).toBe(false);
  });

  it("forgets a paid answer when the app's type changes, but keeps the iOS identity typed", async () => {
    vi.stubGlobal("fetch", vi.fn(async () => new Response(JSON.stringify({ apps: [] }))));
    renderAuthenticated(<AppsPage />);

    await openNewApp();
    await userEvent.type(screen.getByLabelText("Application name"), "Backend");
    await userEvent.click(screen.getByRole("radio", { name: /iOS application/ }));
    await userEvent.click(screen.getByRole("button", { name: "Next" }));
    await userEvent.type(screen.getByLabelText(/team id/i), "ABCDE12345");
    await userEvent.type(screen.getByLabelText(/bundle id/i), "com.example.app");
    await userEvent.click(screen.getByRole("button", { name: "Back" }));
    await userEvent.click(screen.getByRole("radio", { name: /server/i }));
    await userEvent.click(screen.getByRole("button", { name: "Next" }));
    await userEvent.click(screen.getByRole("radio", { name: /Require sign-in/ }));
    await userEvent.click(screen.getByRole("button", { name: "Next" }));
    await userEvent.type(screen.getByLabelText("Firebase project id"), "my-project");
    await userEvent.click(screen.getByRole("button", { name: "Next" }));
    await userEvent.click(screen.getByRole("radio", { name: /Require a subscription/ }));

    for (let step = 0; step < 3; step += 1) await userEvent.click(screen.getByRole("button", { name: "Back" }));
    await userEvent.click(screen.getByRole("radio", { name: /iOS application/ }));
    await userEvent.click(screen.getByRole("button", { name: "Next" }));
    expect((screen.getByLabelText(/team id/i) as HTMLInputElement).value).toBe("ABCDE12345");
    expect((screen.getByLabelText(/bundle id/i) as HTMLInputElement).value).toBe("com.example.app");
    await userEvent.click(screen.getByRole("button", { name: "Next" }));
    await userEvent.click(screen.getByRole("radio", { name: /Require sign-in/ }));
    await userEvent.click(screen.getByRole("button", { name: "Next" }));
    await userEvent.type(screen.getByLabelText("Firebase project id"), "my-project");
    await userEvent.click(screen.getByRole("button", { name: "Next" }));

    expect(screen.getByRole("radio", { name: /Don't require a subscription/ }).getAttribute("aria-checked")).toBe("true");
    expect(screen.getByRole("button", { name: /create app/i }).hasAttribute("disabled")).toBe(false);
  });
});
