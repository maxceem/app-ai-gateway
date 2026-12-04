import { afterEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { SidebarContent } from "./app-sidebar";
import { LeaveGuard } from "./leave-guard";
import { APP_TABS } from "@/pages/app-detail";
import { UnsavedDraftProvider } from "@/lib/unsaved-draft";
import { testApp } from "@/test/fixtures";
import { renderAuthenticated, stubApi, type StubRoute } from "@/test/render";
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
    // No iOS shares on an app called with a key.
    expect(sectionLinks(nav)).toEqual(APP_TABS.filter((tab) => tab.slug !== "ios-shares").map((tab) => tab.label));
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

  it("keeps the console's places for an address that names no provider, such as v1's /providers/gateways", async () => {
    stub({ "/v2/admin/providers": { body: { providers: [OPENAI] } } });
    renderAuthenticated(<SidebarContent />, { route: "/providers/gateways" });
    expect(await screen.findByRole("link", { name: "Apps" })).toBeTruthy();
    expect(screen.queryByRole("heading", { level: 1 })).toBeNull();
  });

  it("shows the id until the app is read, and lights Auth policy for a link to the keys", () => {
    stub({ "/v2/admin/apps/my-app": { body: { app: testApp() } } });
    renderAuthenticated(<SidebarContent />, { route: "/apps/my-app/keys" });
    expect(screen.getByRole("heading", { level: 1, name: "my-app" })).toBeTruthy();
    const nav = screen.getByRole("navigation", { name: "my-app sections" });
    expect(within(nav).getByRole("link", { name: "Auth policy" }).getAttribute("aria-current")).toBe("page");
  });

  it("keeps Auth policy marked on any of its levels", () => {
    stub({ "/v2/admin/apps/my-app": { body: { app: testApp() } } });
    renderAuthenticated(<SidebarContent />, { route: "/apps/my-app/sign-in/subscription" });
    const nav = screen.getByRole("navigation", { name: "my-app sections" });
    expect(within(nav).getByRole("link", { name: "Auth policy" }).getAttribute("aria-current")).toBe("page");
  });

  it("marks a turned-off app, and lists iOS shares after Auth policy once split keys are on", async () => {
    stub({
      "/v2/admin/apps/my-app": { body: { app: IOS_APP } },
      "/v2/admin/split-keys": { body: { ...SPLIT_OFF, mode: "on" } },
    });
    renderAuthenticated(<SidebarContent />, { route: "/apps/my-app/ios-shares" });
    const nav = await screen.findByRole("navigation", { name: "My app sections" });
    await waitFor(() => expect(within(nav).getByRole("link", { name: "iOS shares" }).getAttribute("aria-current")).toBe("page"));
    expect(sectionLinks(nav).slice(0, 3)).toEqual(["Auth policy", "iOS shares", "Provider access"]);
    expect(screen.getByText("disabled")).toBeTruthy();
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

  it("ticks the done steps, then shows the oldest app's first request and waits for it", async () => {
    const older = testApp({ id: "older", name: "Older", created_at: "2026-10-01T00:00:00.000Z" });
    const fetchMock = stub({
      "/v2/admin/usage": accountUsage(null),
      "/v2/admin/providers": { body: { providers: [OPENAI] } },
      "/v2/admin/apps/older/snippet": {
        body: {
          app_id: "older",
          base_url: "https://gateway.test",
          examples: [{ provider: "openai", operation: "openai.chat", style: "openai-chat", method: "POST", url: "https://gateway.test/v2/apps/older/proxy/openai/v1/chat/completions", model: "gpt-4o-mini", headers: {}, text: "curl https://gateway.test/older" }],
          notes: ["Set APP_AI_GATEWAY_KEY to one of this app's keys."],
        },
      },
      "/v2/admin/apps": { body: { apps: [testApp(), older] } },
    });
    renderAuthenticated(<SidebarContent />, { route: "/apps" });
    await checklist();
    expect(await screen.findByRole("img", { name: "Provider added" })).toBeTruthy();
    expect(screen.getByRole("img", { name: "App created" })).toBeTruthy();
    expect(screen.getByRole("status", { name: "Waiting for your first request" })).toBeTruthy();

    await userEvent.click(screen.getByRole("button", { name: "Show code example" }));
    const dialog = await screen.findByRole("dialog", { name: "Send your first request" });
    expect(await within(dialog).findByText("curl https://gateway.test/older")).toBeTruthy();
    expect(within(dialog).getByText("Set APP_AI_GATEWAY_KEY to one of this app's keys.")).toBeTruthy();
    expect(within(dialog).getByRole("link", { name: /quickstart guide/i }).getAttribute("href")).toBe("https://docs.appaigateway.com/quickstart/");
    await userEvent.click(within(dialog).getAllByRole("button", { name: "Close" })[0]!);
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());

    // Read once, and again only when asked: no live check.
    const usageReads = () => fetchMock.mock.calls.filter(([input]) => String(input).startsWith("/v2/admin/usage")).length;
    const before = usageReads();
    await userEvent.click(screen.getByRole("button", { name: "Check again" }));
    await waitFor(() => expect(usageReads()).toBe(before + 1));
  });
});
