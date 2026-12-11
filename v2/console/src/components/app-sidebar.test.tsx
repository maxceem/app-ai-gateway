import { afterEach, describe, expect, it, vi } from "vitest";
import type { App } from "@/lib/types";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Link } from "react-router-dom";
import { SidebarContent } from "./app-sidebar";
import { LeaveGuard } from "./leave-guard";
import { APP_TABS, tabLabel } from "@/pages/app-detail";
import { UnsavedDraftProvider } from "@/lib/unsaved-draft";
import { testApp } from "@/test/fixtures";
import { renderAuthenticated, stubApi, type StubRoute } from "@/test/render";
import { chooseOption } from "@/test/select";
import { SPLIT_OFF } from "@/test/split-keys";

afterEach(() => vi.unstubAllGlobals());

const IOS_APP = testApp({
  status: "disabled",
  config: {
    ...testApp().config,
    authentication: { type: "apple_app_attest", end_user: { source: "app_install" }, app_attest: { team_id: "ABCDE12345", bundle_id: "com.example.app", environments: ["production"], verify_on: "every_request" } },
  },
});

const OPENAI = { id: "p1", type: "openai", slug: "openai", name: "OpenAI main", status: "active", secretHint: "abcd", baseUrl: null, pricing: null, revision: 1, createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-01T00:00:00.000Z" };
const NO_USAGE = { charges: 0, failed: 0, unpriced: 0, cost_nano: 0, cost_usd: 0, input_tokens: 0, cached_input_tokens: 0, cache_write_tokens: 0, output_tokens: 0, session_ms: 0 };

/** The account's month: `firstDay` null while it has never made a call. */
const accountUsage = (firstDay: string | null): StubRoute => ({ body: { month: "2026-12", totals: NO_USAGE, apps: [], first_usage_day: firstDay } });

/** Prefix routes, most specific first: `stubApi` answers with the first that matches. */
function stub(routes: Record<string, StubRoute>) {
  return stubApi({ "/v2/admin/usage": accountUsage("2026-11-20"), ...routes });
}

const sectionLinks = (nav: HTMLElement) => within(nav).getAllByRole("link").map((link) => link.textContent);

describe("the sidebar", () => {
  it("lists the console's places when no app is open", async () => {
    stub({});
    renderAuthenticated(<SidebarContent />, { route: "/providers" });
    expect(screen.getByRole("link", { name: "Apps" }).getAttribute("href")).toBe("/apps");
    expect(screen.getByRole("link", { name: "Providers" }).getAttribute("aria-current")).toBe("page");
    expect(screen.queryByRole("heading", { level: 1 })).toBeNull();
  });

  it("turns into the open app's menu: the way back, its name, and its sections in the page's order (v1)", async () => {
    stub({ "/v2/admin/apps/my-app": { body: { app: testApp() } } });
    renderAuthenticated(<SidebarContent />, { route: "/apps/my-app/limits" });
    expect(screen.getByRole("link", { name: "Apps" }).getAttribute("href")).toBe("/apps");
    expect(await screen.findByRole("heading", { level: 1, name: "My app" })).toBeTruthy();
    const nav = screen.getByRole("navigation", { name: "My app sections" });
    // A server app has every section, its secret keys first.
    expect(sectionLinks(nav)).toEqual(APP_TABS.map((tab) => tabLabel(tab, testApp() as unknown as App)));
    expect(sectionLinks(nav)[0]).toBe("Secret keys");
    expect(within(nav).getByRole("link", { name: "Limits" }).getAttribute("aria-current")).toBe("page");
    expect(within(nav).getByRole("link", { name: "Auth policy" }).getAttribute("href")).toBe("/apps/my-app/sign-in");
    expect(screen.queryByText("disabled")).toBeNull();
    expect(screen.queryByRole("link", { name: "Providers" })).toBeNull();
  });

  it("turns into the open provider's menu, as an app's: the way back, its name, a disabled mark, and Settings", async () => {
    stub({ "/v2/admin/providers": { body: { providers: [{ ...OPENAI, status: "disabled" }] } } });
    renderAuthenticated(<SidebarContent />, { route: "/providers/p1/settings" });
    expect(screen.getByRole("link", { name: "Providers" }).getAttribute("href")).toBe("/providers");
    expect(await screen.findByRole("heading", { level: 1, name: "OpenAI main" })).toBeTruthy();
    expect(screen.getByText("disabled")).toBeTruthy();
    const nav = screen.getByRole("navigation", { name: "OpenAI main sections" });
    expect(sectionLinks(nav)).toEqual(["Settings"]);
    expect(within(nav).getByRole("link", { name: "Settings" }).getAttribute("aria-current")).toBe("page");
  });

  it("turns into Settings' menu on its pages, Access and Billing included, with the way back", async () => {
    stub({});
    renderAuthenticated(<SidebarContent />, { route: "/access" });
    expect(screen.getByRole("heading", { level: 1, name: "Settings" })).toBeTruthy();
    // Back goes to the last page outside Settings.
    expect(screen.getByRole("link", { name: "Back" }).getAttribute("href")).not.toMatch(/^\/(settings|access|billing)/u);
    const nav = screen.getByRole("navigation", { name: "Settings sections" });
    expect(sectionLinks(nav)).toEqual(["Account", "Change password", "Split keys", "Account access"]);
    expect(within(nav).getByRole("link", { name: "Account access" }).getAttribute("aria-current")).toBe("page");
    expect(screen.queryByRole("link", { name: "Providers" })).toBeNull();
  });

  it("keeps the console's places for an address that names no provider, such as v1's /providers/gateways", async () => {
    stub({ "/v2/admin/providers": { body: { providers: [OPENAI] } } });
    renderAuthenticated(<SidebarContent />, { route: "/providers/gateways" });
    expect(await screen.findByRole("link", { name: "Apps" })).toBeTruthy();
    expect(screen.queryByRole("heading", { level: 1 })).toBeNull();
  });

  it("shows the id until the app is read, and lights its keys for a link to them once it is", async () => {
    stub({ "/v2/admin/apps/my-app": { body: { app: testApp() } } });
    renderAuthenticated(<SidebarContent />, { route: "/apps/my-app/keys" });
    expect(screen.getByRole("heading", { level: 1, name: "my-app" })).toBeTruthy();
    // Until the app is read, only the sections every app has are listed.
    expect(screen.queryByRole("link", { name: "Secret keys" })).toBeNull();
    const nav = await screen.findByRole("navigation", { name: "My app sections" });
    expect((await within(nav).findByRole("link", { name: "Secret keys" })).getAttribute("aria-current")).toBe("page");
  });

  it("keeps Auth policy marked on any of its levels", () => {
    stub({ "/v2/admin/apps/my-app": { body: { app: testApp() } } });
    renderAuthenticated(<SidebarContent />, { route: "/apps/my-app/sign-in/subscription" });
    const nav = screen.getByRole("navigation", { name: "my-app sections" });
    expect(within(nav).getByRole("link", { name: "Auth policy" }).getAttribute("aria-current")).toBe("page");
  });

  it("marks a turned-off app, and lists an iOS app's keys first once split keys are on, also from the old address", async () => {
    stub({
      "/v2/admin/apps/my-app": { body: { app: IOS_APP } },
      "/v2/admin/split-keys": { body: { ...SPLIT_OFF, mode: "on" } },
    });
    renderAuthenticated(<SidebarContent />, { route: "/apps/my-app/ios-shares" });
    const nav = await screen.findByRole("navigation", { name: "My app sections" });
    await waitFor(() => expect(within(nav).getByRole("link", { name: "Publishable keys" }).getAttribute("aria-current")).toBe("page"));
    expect(sectionLinks(nav).slice(0, 3)).toEqual(["Publishable keys", "Auth policy", "Provider access"]);
    expect(screen.getByText("disabled")).toBeTruthy();
  });

  it("shows Migrate to V2 above the account until split keys are on, to someone who can make the change", async () => {
    for (const mode of ["off", "migrating", "on"] as const) {
      stub({ "/v2/admin/split-keys": { body: { ...SPLIT_OFF, mode } } });
      const { unmount, client } = renderAuthenticated(<SidebarContent />, { route: "/apps" });
      await waitFor(() => expect(client.getQueryData(["split-keys"])).toBeDefined());
      // Not started: a button that opens the invitation, which says how split keys work. Under way: a link to the steps.
      const banner = screen.queryByRole(mode === "off" ? "button" : "link", { name: /migrate to v2/iu });
      if (mode === "on") expect(screen.queryByText("Migrate to V2")).toBeNull();
      else {
        if (mode === "migrating") expect(banner?.getAttribute("href")).toBe("/split-keys");
        expect(banner?.textContent).toMatch(mode === "off" ? /security update/u : /in progress/iu);
      }
      unmount();
      vi.unstubAllGlobals();
    }
    // Not for an account with split keys on by default, nor once someone chose not to use them.
    for (const state of [{ ...SPLIT_OFF, on_by_default: true }, { ...SPLIT_OFF, turned_off_at: "2026-12-07T00:00:00.000Z" }]) {
      stub({ "/v2/admin/split-keys": { body: state } });
      const { unmount, client } = renderAuthenticated(<SidebarContent />, { route: "/apps" });
      await waitFor(() => expect(client.getQueryData(["split-keys"])).toBeDefined());
      expect(screen.queryByText("Migrate to V2")).toBeNull();
      unmount();
      vi.unstubAllGlobals();
    }
    // A read-only member can't migrate, so they get no banner and no read of split keys.
    stub({ "/v2/admin/split-keys": { body: SPLIT_OFF } });
    const { client } = renderAuthenticated(<SidebarContent />, { route: "/apps", session: { role: "member" } });
    await screen.findByRole("link", { name: "Apps" });
    expect(screen.queryByText("Migrate to V2")).toBeNull();
    expect(client.getQueryData(["split-keys"])).toBeUndefined();
  });

  it("says Unsaved beside the app's name while a section holds unsaved changes", async () => {
    stub({ "/v2/admin/apps/my-app": { body: { app: testApp() } } });
    renderAuthenticated(
      <UnsavedDraftProvider>
        <SidebarContent />
        <LeaveGuard dirty />
      </UnsavedDraftProvider>,
      { route: "/apps/my-app/limits" },
    );
    expect(await screen.findByText("Unsaved")).toBeTruthy();
  });
});

describe("Getting started", () => {
  const checklist = () => screen.findByRole("region", { name: "Start in 3 steps" });
  const step = (label: string) => screen.getByText(label, { selector: "span" }).closest("li")!;

  it("is gone once the account has made a call", async () => {
    const fetchMock = stub({});
    renderAuthenticated(<SidebarContent />, { route: "/apps" });
    await waitFor(() => expect(fetchMock.mock.calls.some(([input]) => String(input).startsWith("/v2/admin/usage"))).toBe(true));
    await waitFor(() => expect(screen.queryByRole("region", { name: "Start in 3 steps" })).toBeNull());
  });

  it("offers each step, and the quickstart, before there is a provider and an app", async () => {
    stub({ "/v2/admin/usage": accountUsage(null), "/v2/admin/providers": { body: { providers: [] } }, "/v2/admin/apps": { body: { apps: [] } } });
    renderAuthenticated(<SidebarContent />, { route: "/apps" });
    await checklist();
    expect(within(step("Add provider")).getByText("1")).toBeTruthy();
    expect(within(step("Add provider")).getByRole("button", { name: "Add" })).toBeTruthy();
    expect(within(step("Create app")).getByRole("button", { name: "Create" })).toBeTruthy();
    const sending = step("Send a request");
    expect(within(sending).queryByRole("button", { name: "Show code example" })).toBeNull();
    expect(within(sending).getByRole("link", { name: /quickstart/i }).getAttribute("href")).toBe("https://docs.appaigateway.com/quickstart/");

    // The same dialogs the pages use.
    await userEvent.click(within(step("Create app")).getByRole("button", { name: "Create" }));
    expect(await screen.findByRole("dialog", { name: "Create a new application" })).toBeTruthy();
  });

  it("is not shown in Settings", async () => {
    stub({ "/v2/admin/usage": accountUsage(null), "/v2/admin/providers": { body: { providers: [] } }, "/v2/admin/apps": { body: { apps: [] } } });
    // The card is up outside Settings, with its data loaded, so its going is the rule, not missing data.
    renderAuthenticated(
      <>
        <SidebarContent />
        <Link to="/settings/split-keys">Open settings</Link>
      </>,
      { route: "/apps" },
    );
    await checklist();
    await userEvent.click(screen.getByRole("link", { name: "Open settings" }));
    expect(await screen.findByRole("link", { name: "Back" })).toBeTruthy();
    expect(screen.queryByRole("region", { name: "Start in 3 steps" })).toBeNull();
  });

  it("ticks the done steps, then shows the newest app's simplest request as code, any app's on request, and waits for it", async () => {
    const older = testApp({ id: "older", name: "Older", created_at: "2026-10-01T00:00:00.000Z" });
    const ios = testApp({
      id: "ios",
      name: "iOS app",
      created_at: "2026-09-01T00:00:00.000Z",
      config: { ...testApp().config, authentication: { type: "apple_app_attest", end_user: { source: "app_install" }, app_attest: { team_id: "ABCDE12345", bundle_id: "com.example.app", environments: ["production"], verify_on: "every_request" } } } as App["config"],
    });
    const chat = { provider: "openai", provider_endpoint: "POST /v1/chat/completions", style: "openai-chat", method: "POST", model: "gpt-4o-mini", headers: {} };
    const fetchMock = stub({
      "/v2/admin/usage": accountUsage(null),
      "/v2/admin/providers": { body: { providers: [OPENAI] } },
      "/v2/admin/apps/my-app/snippet": {
        body: {
          app_id: "my-app",
          base_url: "https://gateway.test",
          examples: [
            { ...chat, provider_endpoint: "POST /v1/embeddings", style: "openai-embeddings", model: "text-embedding-3-small", url: "https://gateway.test/embeddings", text: "curl embeddings", curl: "curl embeddings", node: "node embeddings", python: "python embeddings" },
            { ...chat, url: "https://gateway.test/v2/apps/my-app/proxy/openai/v1/chat/completions", text: "curl newest", curl: "curl newest", node: "node newest", python: "python newest" },
          ],
          notes: ["Set APP_AI_GATEWAY_KEY to one of this app's keys.", "openai: openai.speech has no example here."],
          setup: ["Set APP_AI_GATEWAY_KEY to one of this app's keys."],
        },
      },
      "/v2/admin/apps/older/snippet": {
        body: { app_id: "older", base_url: "https://gateway.test", examples: [{ ...chat, url: "https://gateway.test/older", text: "curl older", curl: "curl older", node: "node older", python: "python older" }], notes: [] },
      },
      "/v2/admin/apps/ios/snippet": {
        body: { app_id: "ios", base_url: "https://gateway.test", examples: [{ ...chat, url: "https://gateway.test/ios", text: "POST https://gateway.test/ios", swift: "swift ios" }], notes: ["Use the Swift SDK."] },
      },
      "/v2/admin/apps": { body: { apps: [ios, testApp(), older] } },
    });
    renderAuthenticated(<SidebarContent />, { route: "/apps" });
    await checklist();
    expect(await screen.findByRole("img", { name: "Provider added" })).toBeTruthy();
    expect(screen.getByRole("img", { name: "App created" })).toBeTruthy();
    expect(screen.getByRole("status", { name: "Waiting for the first request" })).toBeTruthy();

    await userEvent.click(screen.getByRole("button", { name: "Show code example" }));
    const dialog = await screen.findByRole("dialog", { name: "Send your first request" });
    // The newest app first, its chat request only, as cURL, with how to send it and nothing about other requests.
    expect(within(dialog).getByRole("combobox", { name: "App" }).textContent).toBe("My app");
    expect(await within(dialog).findByText("curl newest")).toBeTruthy();
    expect(within(dialog).queryByText("curl embeddings")).toBeNull();
    expect(within(dialog).queryByRole("combobox", { name: "Request" })).toBeNull();
    expect(within(dialog).getByText("Set APP_AI_GATEWAY_KEY to one of this app's keys.")).toBeTruthy();
    expect(within(dialog).queryByText("openai: openai.speech has no example here.")).toBeNull();
    expect(within(dialog).getByRole("link", { name: /quickstart guide/i }).getAttribute("href")).toBe("https://docs.appaigateway.com/quickstart/");
    await userEvent.click(within(dialog).getByRole("tab", { name: "Python" }));
    expect(within(dialog).getByText("python newest")).toBeTruthy();
    // Another app keeps the language.
    await chooseOption(within(dialog).getByRole("combobox", { name: "App" }), "Older");
    expect(await within(dialog).findByText("python older")).toBeTruthy();
    // An iOS app gets Swift only, and the iOS guide.
    await chooseOption(within(dialog).getByRole("combobox", { name: "App" }), "iOS app");
    expect(await within(dialog).findByText("swift ios")).toBeTruthy();
    expect(within(dialog).queryByRole("tab")).toBeNull();
    expect(within(dialog).getByRole("link", { name: /ios integration guide/i })).toBeTruthy();
    await userEvent.click(within(dialog).getAllByRole("button", { name: "Close" })[0]!);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    // Read once, and again only when asked: no live check.
    const usageReads = () => fetchMock.mock.calls.filter(([input]) => String(input).startsWith("/v2/admin/usage")).length;
    const before = usageReads();
    await userEvent.click(screen.getByRole("button", { name: "Check again" }));
    await waitFor(() => expect(usageReads()).toBe(before + 1));
  });

  it("says all is set when the first request lands while it waits, until Done", async () => {
    // Routes read on every call, so the account's first request can land between two reads.
    const routes: Record<string, StubRoute> = {
      "/v2/admin/usage": accountUsage(null),
      "/v2/admin/providers": { body: { providers: [OPENAI] } },
      "/v2/admin/apps": { body: { apps: [testApp()] } },
    };
    stubApi(routes);
    renderAuthenticated(<SidebarContent />, { route: "/apps" });
    await checklist();
    expect(await screen.findByRole("status", { name: "Waiting for the first request" })).toBeTruthy();

    routes["/v2/admin/usage"] = { body: { month: "2026-12", totals: { ...NO_USAGE, charges: 1 }, apps: [{ app_id: "my-app", name: "My app", deleted: false, ...NO_USAGE, charges: 1 }], first_usage_day: "2026-12-11" } };
    await userEvent.click(screen.getByRole("button", { name: "Check again" }));
    const done = await screen.findByRole("region", { name: "You’re all set" });
    expect(screen.queryByRole("region", { name: "Start in 3 steps" })).toBeNull();
    for (const label of ["Provider added", "App created", "Received"]) expect(within(done).getByRole("img", { name: label })).toBeTruthy();
    expect(within(done).getByRole("status").textContent).toBe("Your first request reached the gateway.");
    expect(within(done).getByRole("link", { name: "See usage" }).getAttribute("href")).toBe("/apps/my-app/usage");

    // No timer takes it away: only Done does, folding it away first. The test ends the fold, as a browser would.
    await userEvent.click(within(done).getByRole("button", { name: "Done" }));
    fireEvent.transitionEnd(done.parentElement!.parentElement!);
    await waitFor(() => expect(screen.queryByRole("region", { name: "You’re all set" })).toBeNull());
  });
});
