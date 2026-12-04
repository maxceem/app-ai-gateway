import { afterEach, describe, expect, it, vi } from "vitest";
import { fireEvent, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Link, Route, Routes } from "react-router-dom";
import { toast } from "sonner";
import { AppDetailPage, JOB_CHECK_OVERDUE_MS, draftOf, jobCheckOverdue, routingOf, scopeOf } from "./app-detail";
import { SidebarContent } from "@/components/app-sidebar";
import { testApp } from "@/test/fixtures";
import { renderAuthenticated, settled } from "@/test/render";
import { chooseOption } from "@/test/select";
import { emptyPathRow } from "@/lib/path-rows";
import { pathKey } from "@/pages/providers";
import { operationsOf, suggestedPath } from "@/lib/providers";

const APP_URL = "/v2/admin/apps/my-app";

const PROVIDERS = {
  providers: [
    { id: "p1", type: "openai", slug: "openai", name: "OpenAI main", status: "active", secretHint: "abcd", baseUrl: null, pricing: null, revision: 1, createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-01T00:00:00.000Z" },
    { id: "p2", type: "openai", slug: "openai-eu", name: "OpenAI EU", status: "active", secretHint: "efgh", baseUrl: null, pricing: null, revision: 1, createdAt: "2026-11-01T00:00:00.000Z", updatedAt: "2026-11-01T00:00:00.000Z" },
  ],
};

const USERS = {
  app_id: "my-app",
  month: "2026-11",
  total: 2,
  limit: 50,
  offset: 0,
  users: [
    { id: "user-a", status: "active", installs: 0, is_install: false, created_at: "2026-11-01T00:00:00.000Z", last_seen_at: null, is_virtual: false, usage: { charges: 3, failed: 0, cost_nano: 1_500_000_000, input_tokens: 1, cached_input_tokens: 0, output_tokens: 1 } },
    { id: "header-only", status: "active", installs: 0, is_install: false, created_at: null, last_seen_at: null, is_virtual: true, usage: { charges: 1, failed: 0, cost_nano: 0, input_tokens: 0, cached_input_tokens: 0, output_tokens: 0 } },
  ],
};

type Answer = { status?: number; body: unknown };

/** Routes by method and path; anything else is the app itself. */
const NO_USAGE = { charges: 0, failed: 0, unpriced: 0, cost_nano: 0, cost_usd: 0, input_tokens: 0, cached_input_tokens: 0, cache_write_tokens: 0, output_tokens: 0, session_ms: 0 };

function stub(routes: Record<string, Answer> = {}) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    const answer =
      routes[`${method} ${url}`] ??
      (url === "/v2/admin/providers"
        ? { body: PROVIDERS }
        : url === `${APP_URL}/snippet`
          ? { body: { app_id: "my-app", base_url: "https://gateway.test", examples: [], notes: [] } }
          : url.startsWith(`${APP_URL}/charges`)
          ? { body: { app_id: "my-app", limit: 1, next_before: null, charges: [] } }
          : url.startsWith(`${APP_URL}/usage`)
            ? { body: { app_id: "my-app", month: "2026-11", ...NO_USAGE, first_usage_day: null } }
            : { body: { app: testApp() } });
    return new Response(JSON.stringify(answer.body), { status: answer.status ?? 200 });
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

const putBody = (fetchMock: ReturnType<typeof stub>) => {
  const found = fetchMock.mock.calls.find(([input, init]) => String(input) === APP_URL && init?.method === "PUT");
  return found ? JSON.parse(String(found[1]!.body)) : undefined;
};

function renderTab(tab: string, capabilities: { conversationStorage?: boolean } = {}) {
  return renderAuthenticated(
    <Routes>
      <Route path="/apps/:appId/:tab" element={<AppDetailPage />} />
    </Routes>,
    { route: `/apps/my-app/${tab}`, capabilities },
  );
}

/** The page beside the sidebar, which lists the app's sections while it is open, as in v1. */
function renderWithRail(tab: string, capabilities: { conversationStorage?: boolean } = {}) {
  return renderAuthenticated(
    <>
      <SidebarContent />
      <Routes>
        <Route path="/apps/:appId/:tab" element={<AppDetailPage />} />
      </Routes>
    </>,
    { route: `/apps/my-app/${tab}`, capabilities },
  );
}

afterEach(() => vi.unstubAllGlobals());

describe("routingOf and scopeOf", () => {
  it("saves a connection's draft as its routing entry, naming no operations for everything it offers", () => {
    const none = { rows: [], fields: {}, texts: {} };
    expect(routingOf({ allowed: true, everything: false, operations: ["openai.chat"], models: [" gpt-a", "gpt-b", "gpt-a "], maxOutputTokens: "500", ...none })).toEqual({
      operations: ["openai.chat"],
      models: ["gpt-a", "gpt-b"],
      max_output_tokens: 500,
    });
    expect(routingOf({ allowed: true, everything: true, operations: ["openai.chat"], models: [], maxOutputTokens: "", ...none })).toEqual({});
  });

  it("saves passthrough endpoints apart from the operations, and none ticked as operations: []", () => {
    const rows = [
      { ...emptyPathRow(), method: "GET" as const, path: " v1/files/{file_id} " },
      // A blank row lists nothing.
      emptyPathRow(),
      { ...emptyPathRow(), method: "POST" as const, path: "v1/realtime/client_secrets" },
    ];
    const kept = { in: "body" as const, name: "expires_after", value: { anchor: "created_at", seconds: 30 } };
    expect(
      routingOf({ allowed: true, everything: false, operations: [], models: [], maxOutputTokens: "", rows, fields: { [pathKey(rows[2]!)]: [kept] }, texts: {} }),
    ).toEqual({
      operations: [],
      passthrough: [
        // No settings in the draft: sent without any, so a new one gets the provider's safe defaults.
        { method: "GET", path: "v1/files/{file_id}" },
        { method: "POST", path: "v1/realtime/client_secrets", set_fields: [kept] },
      ],
    });
  });

  it("reads a passthrough-only route as Selected, even on a provider with no endpoints of its own", () => {
    const draft = draftOf({ operations: [], passthrough: [{ method: "GET", path: "v1/files/{file_id}" }] });
    expect(draft.everything).toBe(false);
    expect(routingOf(draft)).toEqual({ operations: [], passthrough: [{ method: "GET", path: "v1/files/{file_id}" }] });
  });

  it("turns typed limits into numbers and nano-dollars, refusing what is not a number", () => {
    expect(scopeOf({ perMinute: "10", perDay: "", monthlyDollars: "2.5" })).toEqual({
      requests: { per_minute: 10, per_day: null },
      monthly_nano: 2_500_000_000,
    });
    expect(scopeOf({ perMinute: "0", perDay: "", monthlyDollars: "" })).toBeNull();
    expect(scopeOf({ perMinute: "", perDay: "", monthlyDollars: "lots" })).toBeNull();
  });
});

describe("AppDetailPage", () => {
  it("sends a section that has no parts of its own back to its own address", async () => {
    stub({});
    const { router } = renderAuthenticated(
      <Routes>
        <Route path="/apps/:appId/:tab" element={<AppDetailPage />} />
        <Route path="/apps/:appId/:tab/:section" element={<AppDetailPage />} />
      </Routes>,
      { route: "/apps/my-app/limits/whatever" },
    );
    await waitFor(() => expect(router.location.pathname).toBe("/apps/my-app/limits"));
  });

  it("allows another connection for everything it offers, saving at the read revision", async () => {
    const fetchMock = stub({ [`PUT ${APP_URL}`]: { body: { app: testApp({ revision: 3 }) } } });
    renderTab("providers");

    await userEvent.click(await screen.findByRole("switch", { name: "Enable openai-eu" }));
    await userEvent.click(screen.getByRole("button", { name: /save changes/i }));

    await waitFor(() => expect(putBody(fetchMock)).toBeTruthy());
    const body = putBody(fetchMock);
    expect(body.revision).toBe(2);
    expect(body.config.routing.all_providers).toBeUndefined();
    expect(body.config.routing.providers).toEqual({ openai: { operations: ["openai.chat"] }, "openai-eu": {} });
  });

  it("opens and closes a provider's settings from anywhere on its row", async () => {
    stub();
    renderTab("providers");

    const chevron = await screen.findByRole("button", { name: "Limits for openai" });
    // The row shows the slug; the address the app calls it at shows on hover.
    expect(screen.getByText("openai", { selector: "span" }).getAttribute("aria-description")).toBe(`${window.location.origin}/v2/apps/my-app/proxy/openai/`);
    await userEvent.click(screen.getByText("OpenAI main"));
    expect(chevron.getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByRole("checkbox", { name: "Chat and text" })).toBeTruthy();
    await userEvent.click(screen.getByText("OpenAI main"));
    expect(chevron.getAttribute("aria-expanded")).toBe("false");
    // The chevron toggles once, not twice through the row as well.
    await userEvent.click(chevron);
    expect(chevron.getAttribute("aria-expanded")).toBe("true");
  });

  it("names the real endpoints behind each use, on hover", async () => {
    stub();
    renderTab("providers");

    await userEvent.click(await screen.findByRole("button", { name: "Limits for openai" }));
    // openai allows chat only, so its uses are listed one by one.
    const chat = screen.getByText("Chat and text").closest("label")!;
    expect(chat.getAttribute("aria-description")).toContain("POST v1/chat/completions");
    expect(chat.getAttribute("aria-description")).toContain("POST v1/responses");
    // Older path forms kept for v1 apps are not listed.
    expect(chat.getAttribute("aria-description")).not.toContain("openai/v1/chat/completions");
    await userEvent.hover(chat);
    expect((await screen.findByRole("tooltip")).textContent).toContain("POST v1/chat/completions");
  });

  it("opens a provider that is off, with its settings read-only until it is switched on", async () => {
    stub();
    renderTab("providers");

    await userEvent.click(await screen.findByText("OpenAI EU"));
    expect(screen.getByRole("button", { name: "Limits for openai-eu" }).getAttribute("aria-expanded")).toBe("true");
    expect(screen.getByText("Switch openai-eu on to change these settings.")).toBeTruthy();
    const endpoints = () => screen.getByRole("radio", { name: "Selected endpoints" }) as HTMLButtonElement;
    expect(endpoints().disabled).toBe(true);
    await userEvent.click(screen.getByRole("switch", { name: "Enable openai-eu" }));
    expect(endpoints().disabled).toBe(false);
    expect(screen.queryByText("Switch openai-eu on to change these settings.")).toBeNull();
  });

  it("takes a provider's models as tags, ended by Enter, a space or a comma", async () => {
    const fetchMock = stub({ [`PUT ${APP_URL}`]: { body: { app: testApp({ revision: 3 }) } } });
    renderTab("providers");

    await userEvent.click(await screen.findByRole("button", { name: "Limits for openai" }));
    await userEvent.click(screen.getByRole("radio", { name: "Selected models" }));
    const models = screen.getByRole("textbox", { name: "Models" }) as HTMLInputElement;
    // The field clears itself through the input's native value setter, which userEvent's typing does not track, so
    // each step sets the text as the browser has it after a key: a word, then the key that ends it.
    const typed = (text: string) => fireEvent.input(models, { target: { value: text } });
    const tags = () => [...document.querySelectorAll("[data-part=item-text]")].map((tag) => tag.textContent);
    await userEvent.click(models);
    typed("gpt-a");
    typed("gpt-a ");
    await waitFor(() => expect(tags()).toEqual(["gpt-a"]));
    expect(models.value).toBe("");
    typed("gpt-b");
    typed("gpt-b,");
    await waitFor(() => expect(tags()).toEqual(["gpt-a", "gpt-b"]));
    typed("gpt-c");
    fireEvent.keyDown(models, { key: "Enter" });
    await waitFor(() => expect(tags()).toEqual(["gpt-a", "gpt-b", "gpt-c"]));
    // A model already there is not added twice.
    typed("gpt-a");
    fireEvent.keyDown(models, { key: "Enter" });
    expect(screen.getByRole("button", { name: "Delete tag gpt-c" })).toBeTruthy();
    // Text that arrives whole, as a paste or an autofill does, adds each model in it.
    fireEvent.input(models, { target: { value: "gpt-d, gpt-e" }, inputType: "insertFromPaste" });
    fireEvent.keyDown(models, { key: "Enter" });
    await waitFor(() => expect(tags()).toEqual(["gpt-a", "gpt-b", "gpt-c", "gpt-d", "gpt-e"]));
    await userEvent.click(screen.getByRole("button", { name: /save changes/i }));

    await waitFor(() => expect(putBody(fetchMock)).toBeTruthy());
    expect(putBody(fetchMock).config.routing.providers.openai.models).toEqual(["gpt-a", "gpt-b", "gpt-c", "gpt-d", "gpt-e"]);
  });

  it("warns when a listed model needs a use that isn't selected, and selects it", async () => {
    stub({ "GET /v2/admin/prices": { body: { prices: { openai: { "gpt-a": { kind: "text", input: 1, output: 2 }, "voice-a": { kind: "speech", input: 1, output: 2 } } } } } });
    renderTab("providers");

    // openai allows chat only.
    await userEvent.click(await screen.findByRole("button", { name: "Limits for openai" }));
    await userEvent.click(screen.getByRole("radio", { name: "Selected models" }));
    const models = (await screen.findByRole("combobox", { name: "Models" })) as HTMLInputElement;
    const tags = () => [...document.querySelectorAll("[data-part=item-text]")].map((tag) => tag.textContent);
    await userEvent.click(models);
    for (const model of ["gpt-a", "voice-a"]) {
      fireEvent.input(models, { target: { value: model } });
      await waitFor(() => expect(models.value).toBe(model));
      fireEvent.keyDown(models, { key: "Enter" });
      await waitFor(() => expect(tags()).toContain(model));
    }
    expect(await screen.findByText('"voice-a" needs "Text to speech" endpoint selected.')).toBeTruthy();
    expect(screen.queryByText(/"gpt-a" needs/)).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: 'Select "Text to speech"' }));
    expect(screen.getByRole("checkbox", { name: "Text to speech" }).getAttribute("aria-checked")).toBe("true");
    expect(screen.queryByText(/needs "Text to speech"/)).toBeNull();
  });

  it("flags a model with no price, suggests the priced ones, and opens the provider's pricing to add one", async () => {
    stub({
      "GET /v2/admin/prices": {
        body: { prices: { openai: { "gpt-a": { input: 1, output: 2 }, "gpt-old": { input: 1, output: 2, unlisted_since: "2026-01-01" } } } },
      },
    });
    renderTab("providers");

    await userEvent.click(await screen.findByRole("button", { name: "Limits for openai" }));
    await userEvent.click(screen.getByRole("radio", { name: "Selected models" }));
    // With suggestions, the field is a combobox: it offers a list, and still takes any name typed.
    const models = (await screen.findByRole("combobox", { name: "Models" })) as HTMLInputElement;
    // Only the models still offered are suggested, in a list under the field.
    await userEvent.click(models);
    expect((await screen.findAllByRole("option")).map((option) => option.textContent)).toEqual(["gpt-a"]);

    const tags = () => [...document.querySelectorAll("[data-part=item-text]")].map((tag) => tag.textContent);
    await userEvent.click(models);
    for (const model of ["gpt-a", "gpt-x"]) {
      fireEvent.input(models, { target: { value: model } });
      await waitFor(() => expect(models.value).toBe(model));
      fireEvent.keyDown(models, { key: "Enter" });
      await waitFor(() => expect(tags()).toContain(model));
    }

    const warning = await screen.findByText(/gpt-x has no price yet/);
    expect(warning.textContent).not.toContain("gpt-a");
    expect(screen.getByText("gpt-x").closest("[data-flagged]")).toBeTruthy();
    expect(screen.getByText("gpt-a").closest("[data-flagged]")).toBeNull();

    await userEvent.click(screen.getByRole("button", { name: "Add a price" }));
    const dialog = await screen.findByRole("dialog", { name: "Custom model pricing" });
    expect(within(dialog).getByRole("group", { name: "gpt-x" })).toBeTruthy();
  });

  it("adds a suggested model picked from the list, without the text typed to find it", async () => {
    stub({ "GET /v2/admin/prices": { body: { prices: { openai: { "gpt-a": { input: 1, output: 2 }, "gpt-b": { input: 1, output: 2 } } } } } });
    renderTab("providers");

    await userEvent.click(await screen.findByRole("button", { name: "Limits for openai" }));
    await userEvent.click(screen.getByRole("radio", { name: "Selected models" }));
    const models = (await screen.findByRole("combobox", { name: "Models" })) as HTMLInputElement;
    const tags = () => [...document.querySelectorAll("[data-part=item-text]")].map((tag) => tag.textContent);
    await userEvent.click(models);
    fireEvent.input(models, { target: { value: "b" } });
    // The list narrows to what is typed.
    await waitFor(() => expect(screen.getAllByRole("option").map((option) => option.textContent)).toEqual(["gpt-b"]));
    await userEvent.click(screen.getByRole("option", { name: "gpt-b" }));

    await waitFor(() => expect(tags()).toEqual(["gpt-b"]));
    expect(models.value).toBe("");
  });

  it("narrows a provider to the uses ticked, in plain words, without v1's other paths", async () => {
    const fetchMock = stub({ [`PUT ${APP_URL}`]: { body: { app: testApp({ revision: 3 }) } } });
    renderTab("providers");

    await userEvent.click(await screen.findByRole("button", { name: "Limits for openai" }));
    expect(screen.getByRole("checkbox", { name: "Chat and text" })).toBeTruthy();
    expect(screen.queryByText("openai.chat.bare")).toBeNull();
    await userEvent.click(screen.getByRole("checkbox", { name: "Images" }));
    await userEvent.click(screen.getByRole("button", { name: /save changes/i }));

    await waitFor(() => expect(putBody(fetchMock)).toBeTruthy());
    expect(putBody(fetchMock).config.routing.providers.openai.operations).toEqual(["openai.chat", "openai.images", "openai.images.edits"]);
  });

  it("reaches every provider with All providers, keeping only the entries that limit one", async () => {
    const fetchMock = stub({ [`PUT ${APP_URL}`]: { body: { app: testApp({ revision: 3 }) } } });
    renderTab("providers");

    fireEvent.click(await screen.findByRole("radio", { name: "All providers" }));
    // Every provider is on, so no row has a switch.
    expect(screen.queryByRole("switch", { name: "Enable openai-eu" })).toBeNull();
    // openai allows chat only: settings of its own, marked with a dot on its row.
    expect(screen.getAllByRole("img", { name: "Custom settings" })).toHaveLength(1);
    await userEvent.click(screen.getByRole("button", { name: /save changes/i }));

    await waitFor(() => expect(putBody(fetchMock)).toBeTruthy());
    expect(putBody(fetchMock).config.routing).toEqual({ all_providers: true, providers: { openai: { operations: ["openai.chat"] } } });
  });

  it("shows a saved list naming every endpoint as Selected, so endpoints added later stay off", async () => {
    const every = operationsOf(PROVIDERS.providers[0]!).map((operation) => operation.name);
    const listed = testApp({ config: { ...testApp().config, routing: { providers: { openai: { operations: every } } } } });
    stub({ [`GET ${APP_URL}`]: { body: { app: listed } } });
    renderTab("providers");

    await userEvent.click(await screen.findByRole("button", { name: "Limits for openai" }));
    expect(screen.getByRole("radio", { name: "Selected endpoints" }).getAttribute("aria-checked")).toBe("true");
    for (const box of screen.getAllByRole("checkbox")) expect(box.getAttribute("aria-checked")).toBe("true");
  });

  it("drops a provider's entry under All providers once its limits are removed", async () => {
    const all = testApp({ config: { ...testApp().config, routing: { all_providers: true, providers: { openai: { operations: ["openai.chat"], max_output_tokens: 100 } } } } });
    const fetchMock = stub({ [`GET ${APP_URL}`]: { body: { app: all } }, [`PUT ${APP_URL}`]: { body: { app: all } } });
    renderTab("providers");

    await userEvent.click(await screen.findByRole("button", { name: "Limits for openai" }));
    await userEvent.click(screen.getByRole("button", { name: "Reset to defaults" }));
    expect(screen.queryByRole("button", { name: "Reset to defaults" })).toBeNull();
    expect(screen.queryByRole("img", { name: "Custom settings" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: /save changes/i }));

    await waitFor(() => expect(putBody(fetchMock)).toBeTruthy());
    expect(putBody(fetchMock).config.routing).toEqual({ all_providers: true, providers: {} });
  });

  it("keeps the app's model rewrites when the providers are saved", async () => {
    const withRewrites = testApp({ config: { ...testApp().config, routing: { ...testApp().config.routing, model_rewrites: { house: "gpt-a" } } } });
    const fetchMock = stub({ [`GET ${APP_URL}`]: { body: { app: withRewrites } }, [`PUT ${APP_URL}`]: { body: { app: withRewrites } } });
    renderTab("providers");

    await userEvent.click(await screen.findByRole("switch", { name: "Enable openai-eu" }));
    await userEvent.click(screen.getByRole("button", { name: /save changes/i }));

    await waitFor(() => expect(putBody(fetchMock)).toBeTruthy());
    expect(putBody(fetchMock).config.routing.model_rewrites).toEqual({ house: "gpt-a" });
  });

  it("saves limits in nano-dollars", async () => {
    const fetchMock = stub({ [`PUT ${APP_URL}`]: { body: { app: testApp({ revision: 3 }) } } });
    renderTab("limits");

    const budgets = await screen.findAllByLabelText(/monthly spending budget/i);
    await userEvent.type(budgets[0]!, "1.25");
    await userEvent.type(screen.getAllByLabelText(/requests per minute/i)[1]!, "600");
    await userEvent.click(screen.getByRole("button", { name: /save changes/i }));

    await waitFor(() => expect(putBody(fetchMock)).toBeTruthy());
    const { limits } = putBody(fetchMock).config;
    expect(limits.per_user.spending.monthly_nano).toBe(1_250_000_000);
    expect(limits.per_app.requests.per_minute).toBe(600);
  });

  it("keeps the app's session caps when another limit is saved (Gemini Neon 9a3 round 1)", async () => {
    const config = testApp().config;
    const withCaps = testApp({
      config: { ...config, limits: { ...config.limits, per_app: { ...config.limits.per_app, sessions: { conversational: 4, streaming: 20 } } } },
    });
    const fetchMock = stub({ [`GET ${APP_URL}`]: { body: { app: withCaps } }, [`PUT ${APP_URL}`]: { body: { app: withCaps } } });
    renderTab("limits");

    await userEvent.type((await screen.findAllByLabelText(/requests per minute/i))[1]!, "600");
    await userEvent.click(screen.getByRole("button", { name: /save changes/i }));

    await waitFor(() => expect(putBody(fetchMock)).toBeTruthy());
    const { limits } = putBody(fetchMock).config;
    expect(limits.per_app.requests.per_minute).toBe(600);
    expect(limits.per_app.sessions).toEqual({ conversational: 4, streaming: 20 });
  });

  it("explains a save refused because the app changed meanwhile", async () => {
    stub({ [`PUT ${APP_URL}`]: { status: 409, body: { error: { code: "app_revision_conflict", message: "stale" } } } });
    const error = vi.spyOn(toast, "error");
    renderTab("limits");
    await userEvent.type((await screen.findAllByLabelText(/requests per day/i))[1]!, "5");
    await userEvent.click(screen.getByRole("button", { name: /save changes/i }));
    await waitFor(() => expect(error).toHaveBeenCalledWith(expect.stringMatching(/changed since you opened it/i)));
  });

  it("lists users with their spend, and blocks only real ones", async () => {
    const fetchMock = stub({
      "GET /v2/admin/apps/my-app/users?limit=50&offset=0": { body: USERS },
      "POST /v2/admin/apps/my-app/users/user-a/block": { body: { app_id: "my-app", user_id: "user-a", blocked: true } },
    });
    renderTab("users");

    const row = (await screen.findByText("user-a")).closest("tr")!;
    expect(within(row).getByText("$1.50")).toBeTruthy();
    // A user only usage names has no record to block.
    expect((within(screen.getByText("header-only").closest("tr")!).getByRole("button", { name: /block/i }) as HTMLButtonElement).disabled).toBe(true);

    await userEvent.click(within(row).getByRole("button", { name: /block/i }));
    await userEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Block user" }));
    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([input, init]) => String(input) === "/v2/admin/apps/my-app/users/user-a/block" && init?.method === "POST")).toBe(true),
    );
  });

  it("lists user ids only usage names in a second list, paged on its own from a cursor", async () => {
    const seen = (users: string[], next: string | null) => ({
      body: {
        app_id: "my-app",
        month: "2026-11",
        limit: 50,
        next_cursor: next,
        users: users.map((id) => ({ id, status: "active", installs: 0, is_install: false, created_at: null, last_seen_at: null, is_virtual: true, usage: { charges: 1, failed: 0, cost_nano: 0, input_tokens: 0, cached_input_tokens: 0, output_tokens: 0 } })),
      },
    });
    const fetchMock = stub({
      "GET /v2/admin/apps/my-app/users?limit=50&offset=0": { body: { ...USERS, total: 1, users: [USERS.users[0]] } },
      "GET /v2/admin/apps/my-app/seen-users?limit=50": seen(["header-1"], "header-1"),
      "GET /v2/admin/apps/my-app/seen-users?limit=50&cursor=header-1": seen(["header-2"], null),
    });
    renderTab("users");

    const section = await screen.findByRole("region", { name: "Also seen in usage" });
    expect(await within(section).findByText("header-1")).toBeTruthy();
    await userEvent.click(within(section).getByRole("button", { name: "Next" }));
    expect(await within(section).findByText("header-2")).toBeTruthy();
    expect(fetchMock.mock.calls.some(([input]) => String(input) === "/v2/admin/apps/my-app/seen-users?limit=50&cursor=header-1")).toBe(true);
    expect((within(section).getByRole("button", { name: "Next" }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("keeps the second users list and its paging when a later page fails, and says so", async () => {
    stub({
      "GET /v2/admin/apps/my-app/users?limit=50&offset=0": { body: { ...USERS, total: 1, users: [USERS.users[0]] } },
      "GET /v2/admin/apps/my-app/seen-users?limit=50": {
        body: { app_id: "my-app", month: "2026-11", limit: 50, next_cursor: "header-1", users: [] },
      },
      "GET /v2/admin/apps/my-app/seen-users?limit=50&cursor=header-1": { status: 503, body: { error: { code: "service_unavailable", message: "busy" } } },
    });
    renderTab("users");

    const section = await screen.findByRole("region", { name: "Also seen in usage" });
    await userEvent.click(within(section).getByRole("button", { name: "Next" }));
    expect(await within(section).findByText(/could not load this page/i)).toBeTruthy();
    const previous = within(section).getByRole("button", { name: "Previous" }) as HTMLButtonElement;
    expect(previous.disabled).toBe(false);
    await userEvent.click(previous);
    expect(await within(section).findByText(/none on this page/i)).toBeTruthy();
  });

  it("shows the second users list with its error when its first page fails", async () => {
    stub({
      "GET /v2/admin/apps/my-app/users?limit=50&offset=0": { body: { ...USERS, total: 1, users: [USERS.users[0]] } },
      "GET /v2/admin/apps/my-app/seen-users?limit=50": { status: 503, body: { error: { code: "service_unavailable", message: "busy" } } },
    });
    renderTab("users");

    const section = await screen.findByRole("region", { name: "Also seen in usage" });
    expect(await within(section).findByText(/could not load this page/i)).toBeTruthy();
  });

  it("lists the app's jobs with their estimate, correction, total and state", async () => {
    stub({
      "GET /v2/admin/apps/my-app/jobs?limit=50&offset=0": {
        body: {
          app_id: "my-app",
          total: 2,
          limit: 50,
          offset: 0,
          jobs: [
            { id: "job-1", provider_slug: "fal", operation: "fal.queue", model: "fal-ai/flux/dev", end_user_id: "u", submitted_at: "2026-11-01T00:00:00.000Z", estimate_nano: 50_000_000, correction_nano: 50_000_000, total_nano: 100_000_000, measured: "estimated", price_source: "list_rate", state: "settled", settled_at: "2026-11-01T00:01:00.000Z" },
            { id: "job-2", provider_slug: "fal", operation: "fal.queue", model: "fal-ai/ltx-video", end_user_id: "u", submitted_at: "2026-11-01T00:00:00.000Z", estimate_nano: 20_000_000, correction_nano: null, total_nano: 20_000_000, measured: "estimated", price_source: "list_rate", state: "checking", settled_at: null },
          ],
        },
      },
    });
    renderTab("jobs");
    const settledRow = (await screen.findByText("fal-ai/flux/dev")).closest("tr")!;
    expect(within(settledRow).getByText("Settled")).toBeTruthy();
    expect(within(settledRow).getByText("$0.10")).toBeTruthy();
    const checkingRow = screen.getByText("fal-ai/ltx-video").closest("tr")!;
    expect(within(checkingRow).getByText("Checking")).toBeTruthy();
    expect(within(checkingRow).getByText("—")).toBeTruthy();
  });

  it("flags a job check that is well past its due time as overdue", async () => {
    stub({
      "GET /v2/admin/apps/my-app/jobs?limit=50&offset=0": {
        body: {
          app_id: "my-app",
          total: 2,
          limit: 50,
          offset: 0,
          jobs: [
            { id: "late", provider_slug: "fal", operation: "fal.queue", model: "fal-ai/flux/dev", end_user_id: "u", submitted_at: "2020-01-01T00:00:00.000Z", estimate_nano: 1, correction_nano: null, total_nano: 1, measured: "estimated", price_source: "list_rate", state: "checking", settled_at: null, next_check_at: "2020-01-01T00:02:00.000Z" },
            { id: "on-time", provider_slug: "fal", operation: "fal.queue", model: "fal-ai/ltx-video", end_user_id: "u", submitted_at: "2020-01-01T00:00:00.000Z", estimate_nano: 1, correction_nano: null, total_nano: 1, measured: "estimated", price_source: "list_rate", state: "checking", settled_at: null, next_check_at: "2999-01-01T00:00:00.000Z" },
          ],
        },
      },
    });
    renderTab("jobs");
    const lateRow = (await screen.findByText("fal-ai/flux/dev")).closest("tr")!;
    expect(within(lateRow).getByText(/overdue/i)).toBeTruthy();
    const onTimeRow = screen.getByText("fal-ai/ltx-video").closest("tr")!;
    expect(within(onTimeRow).queryByText(/overdue/i)).toBeNull();
  });

  it("marks a check overdue while the tab stays open, and asks for the jobs again", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, now: Date.parse("2026-11-01T12:00:00.000Z") });
    try {
      const fetchMock = stub({
        "GET /v2/admin/apps/my-app/jobs?limit=50&offset=0": {
          body: {
            app_id: "my-app",
            total: 1,
            limit: 50,
            offset: 0,
            jobs: [
              { id: "soon", provider_slug: "fal", operation: "fal.queue", model: "fal-ai/flux/dev", end_user_id: "u", submitted_at: "2026-11-01T11:59:00.000Z", estimate_nano: 1, correction_nano: null, total_nano: 1, measured: "estimated", price_source: "list_rate", state: "checking", settled_at: null, next_check_at: "2026-11-01T12:01:00.000Z" },
            ],
          },
        },
      });
      renderTab("jobs");
      const row = (await screen.findByText("fal-ai/flux/dev")).closest("tr")!;
      expect(within(row).queryByText(/overdue/i)).toBeNull();
      const jobCalls = () => fetchMock.mock.calls.filter(([input]) => String(input).startsWith("/v2/admin/apps/my-app/jobs")).length;
      const before = jobCalls();
      await vi.advanceTimersByTimeAsync(7 * 60_000);
      await waitFor(() => expect(within(screen.getByText("fal-ai/flux/dev").closest("tr")!).getByText(/overdue/i)).toBeTruthy());
      expect(jobCalls()).toBeGreaterThan(before);
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps the last jobs and their warnings when a background refresh fails", async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true, now: Date.parse("2026-11-01T12:10:00.000Z") });
    try {
      const routes: Record<string, Answer> = {
        "GET /v2/admin/apps/my-app/jobs?limit=50&offset=0": {
          body: {
            app_id: "my-app",
            total: 1,
            limit: 50,
            offset: 0,
            jobs: [
              { id: "late", provider_slug: "fal", operation: "fal.queue", model: "fal-ai/flux/dev", end_user_id: "u", submitted_at: "2026-11-01T11:59:00.000Z", estimate_nano: 1, correction_nano: null, total_nano: 1, measured: "estimated", price_source: "list_rate", state: "checking", settled_at: null, next_check_at: "2026-11-01T12:01:00.000Z" },
            ],
          },
        },
      };
      stub(routes);
      renderTab("jobs");
      const row = (await screen.findByText("fal-ai/flux/dev")).closest("tr")!;
      expect(within(row).getByText(/overdue/i)).toBeTruthy();
      routes["GET /v2/admin/apps/my-app/jobs?limit=50&offset=0"] = { status: 503, body: { error: { code: "unavailable", message: "Try again" } } };
      await vi.advanceTimersByTimeAsync(5 * 60_000);
      await waitFor(() => expect(screen.getByText(/could not refresh the jobs/i)).toBeTruthy());
      expect(within(screen.getByText("fal-ai/flux/dev").closest("tr")!).getByText(/overdue/i)).toBeTruthy();
      expect(screen.queryByText(/could not load the jobs/i)).toBeNull();
    } finally {
      vi.useRealTimers();
    }
  });

  it("keeps Previous while the next page loads or fails", async () => {
    const job = (id: string) => ({ id, provider_slug: "fal", operation: "fal.queue", model: `model-${id}`, end_user_id: "u", submitted_at: "2026-11-01T11:59:00.000Z", estimate_nano: 1, correction_nano: null, total_nano: 1, measured: "estimated", price_source: "list_rate", state: "settled", settled_at: "2026-11-01T12:00:00.000Z" });
    stub({
      "GET /v2/admin/apps/my-app/jobs?limit=50&offset=0": {
        body: { app_id: "my-app", total: 51, limit: 50, offset: 0, jobs: Array.from({ length: 50 }, (_, i) => job(`j${i}`)) },
      },
      "GET /v2/admin/apps/my-app/jobs?limit=50&offset=50": { status: 503, body: { error: { code: "unavailable", message: "Try again" } } },
    });
    renderTab("jobs");
    await screen.findByText("model-j0");
    await userEvent.click(screen.getByRole("button", { name: "Next" }));
    await waitFor(() => expect(screen.getByText(/could not load the jobs/i)).toBeTruthy());
    const previous = screen.getByRole("button", { name: "Previous" }) as HTMLButtonElement;
    expect(previous.disabled).toBe(false);
    expect((screen.getByRole("button", { name: "Next" }) as HTMLButtonElement).disabled).toBe(true);
    await userEvent.click(previous);
    expect(await screen.findByText("model-j0")).toBeTruthy();
  });

  it("calls a check overdue only once it is more than five minutes late", () => {
    const due = Date.parse("2026-11-01T00:00:00.000Z");
    const job = { state: "checking" as const, next_check_at: new Date(due).toISOString() };
    expect(jobCheckOverdue(job, due + JOB_CHECK_OVERDUE_MS)).toBe(false);
    expect(jobCheckOverdue(job, due + JOB_CHECK_OVERDUE_MS + 1)).toBe(true);
    expect(jobCheckOverdue({ ...job, state: "settled" }, due + 10 * JOB_CHECK_OVERDUE_MS)).toBe(false);
    expect(jobCheckOverdue({ state: "checking", next_check_at: undefined }, due)).toBe(false);
  });

  it("creates an app key and shows it once", async () => {
    stub({
      "GET /v2/admin/apps/my-app/keys": { body: { app_id: "my-app", keys: [] } },
      "POST /v2/admin/apps/my-app/keys": { body: { id: "k2", name: "CI", key: "agw_app_new", key_prefix: "agw_app_", created_at: "2026-11-01T00:00:00.000Z" } },
      // The server makes the key only once the state says split keys are off.
      "GET /v2/admin/split-keys": { body: { account_id: "acct-1", mode: "off", root_public_key: null, prf_salt: "s", passkeys: [] } },
    });
    renderTab("keys");
    await userEvent.click(await screen.findByRole("button", { name: /new key/i }));
    await userEvent.type(screen.getByLabelText(/key name/i), "CI");
    await userEvent.click(screen.getByRole("button", { name: /create key/i }));
    expect(await screen.findByDisplayValue("agw_app_new")).toBeTruthy();
  });

  it("has no keys tab for an App Attest app", async () => {
    stub({
      [`GET ${APP_URL}`]: {
        body: {
          app: testApp({
            config: {
              ...testApp().config,
              authentication: { type: "apple_app_attest", end_user: { source: "app_install" }, app_attest: { team_id: "ABCDE12345", bundle_id: "com.example.app", environments: ["production"], verify_on: "every_request" } },
            },
          }),
        },
      },
    });
    renderTab("keys");
    // Keys are part of Auth policy, and a server app's: an iOS app's link to them opens Auth policy without them.
    expect(await screen.findByRole("heading", { name: "Auth policy" })).toBeTruthy();
    expect(await screen.findByLabelText("Apple Team ID")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /new key/i })).toBeNull();
  });


  it("lists its sections in the sidebar, not in a row of its own (v1)", async () => {
    stub({});
    renderWithRail("settings");
    const sections = await screen.findByRole("navigation", { name: "My app sections" });
    expect(within(sections).getByRole("link", { name: "Usage" }).getAttribute("href")).toBe("/apps/my-app/usage");
    expect(within(sections).getByRole("link", { name: "Errors" }).getAttribute("href")).toBe("/apps/my-app/errors");
    expect(within(sections).getByRole("link", { name: "Settings" }).getAttribute("aria-current")).toBe("page");
    expect(within(sections).queryByRole("link", { name: "Overview" })).toBeNull();
    // Once: the page itself lists none.
    expect(screen.getAllByRole("navigation")).toHaveLength(1);
    expect(screen.getAllByRole("link", { name: "Usage" })).toHaveLength(1);
  });

  it("starts an app's tabs afresh when moving straight from one app to another (Neon 7b-6)", async () => {
    // Each app answers as itself, with an older page of sign-ins and refusals to go to. The
    // Errors tab pages like the Usage tab, with no chart to load.
    const fetchMock = vi.fn(async (input: RequestInfo | URL) => {
      const url = String(input);
      const id = /^\/v2\/admin\/apps\/([^/?]+)/u.exec(url)?.[1] ?? "";
      const page = { app_id: id, limit: 25, next_before: `cursor-of-${id}`, events: [] };
      const body = url.includes("/auth-events/summary")
        ? {
            app_id: id,
            days: 30,
            from: "2026-08-01",
            to: "2026-08-30",
            daily: [],
            failing_networks: [],
            failed_charges: [],
            rejection_samples: [],
            token_exchange: { total: 0, ok: 0, success_rate: null },
            claim_delay: { count: 0, avg_ms: null, p50_ms: null, p95_ms: null },
            pending_users: 0,
          }
        : url.includes("/auth-events") || url.includes("/rejection-events")
          ? page
          : url === "/v2/admin/providers"
            ? PROVIDERS
            : { app: testApp({ id, name: id }) };
      return new Response(JSON.stringify(body), { status: 200 });
    });
    vi.stubGlobal("fetch", fetchMock);
    const user = userEvent.setup({ delay: null });
    const { client } = renderAuthenticated(
      <>
        <SidebarContent />
        <Link to="/apps/app-one/errors">To app one</Link>
        <Link to="/apps/app-two/errors">To app two</Link>
        <Routes>
          <Route path="/apps/:appId/:tab" element={<AppDetailPage />} />
        </Routes>
      </>,
      { route: "/apps/app-two/errors" },
    );
    // App two is read once, so it is cached when the person comes back to it.
    await screen.findByText("app-two");
    await user.click(screen.getByRole("link", { name: "To app one" }));
    await screen.findByText("app-one");
    await settled(client);
    const listUrls = () =>
      fetchMock.mock.calls.map(([input]) => String(input)).filter((url) => /\/(auth|rejection)-events\?/u.test(url));
    for (const older of screen.getAllByRole("button", { name: "Older" })) await user.click(older);
    await waitFor(() => expect(listUrls().some((url) => url.includes("cursor-of-app-one"))).toBe(true));
    const before = listUrls().length;
    await user.click(screen.getByRole("link", { name: "To app two" }));
    await screen.findByText("app-two");
    await settled(client);
    // Back on app two, straight from the cache: its own first pages, never app one's cursors.
    expect(listUrls().slice(before).every((url) => !url.includes("before="))).toBe(true);
    for (const newer of screen.getAllByRole("button", { name: "Newer" })) expect(newer.hasAttribute("disabled")).toBe(true);
  });

  it("sends an explicit null configuration as typed, for the gateway to refuse", async () => {
    const fetchMock = stub({ [`PUT ${APP_URL}`]: { status: 400, body: { error: { code: "invalid_request", message: "config: required" } } } });
    renderTab("settings");
    const editor = await screen.findByLabelText("Configuration");
    await userEvent.clear(editor);
    await userEvent.type(editor, "null");
    await userEvent.click(screen.getByRole("button", { name: /save configuration/i }));
    await waitFor(() => expect(putBody(fetchMock)).toMatchObject({ config: null }));
  });

  it("deletes the app only with the typed id, which the request repeats", async () => {
    const fetchMock = stub({ [`DELETE ${APP_URL}?confirm=my-app`]: { body: { deleted: true } } });
    renderTab("settings");
    await userEvent.click(await screen.findByRole("button", { name: /^delete app$/i }));
    await userEvent.type(await screen.findByLabelText(/to continue/i), "my-app");
    const dialog = screen.getByRole("dialog");
    await userEvent.click(within(dialog).getByRole("button", { name: /^delete app$/i }));
    await waitFor(() =>
      expect(fetchMock.mock.calls.some(([input, init]) => String(input) === `${APP_URL}?confirm=my-app` && init?.method === "DELETE")).toBe(true),
    );
  });

  it("asks before leaving Settings with an unsaved conversation-history change, once for the whole tab", async () => {
    stub();
    const { router } = renderWithRail("settings", { conversationStorage: true });
    await userEvent.click(await screen.findByRole("switch", { name: "Conversation history" }));
    await userEvent.click(screen.getByRole("link", { name: "Limits" }));
    expect(await screen.findAllByText(/leave without saving/i)).toHaveLength(1);
    expect(router.location.pathname).toBe("/apps/my-app/settings");
    await userEvent.click(screen.getByRole("button", { name: /^leave$/i }));
    await waitFor(() => expect(router.location.pathname).toBe("/apps/my-app/limits"));
  });

  it("asks before leaving Settings with an unsaved configuration", async () => {
    stub();
    const { router } = renderWithRail("settings");
    const box = await screen.findByRole("textbox", { name: "Configuration" });
    fireEvent.change(box, { target: { value: "{}" } });
    await userEvent.click(screen.getByRole("link", { name: "Limits" }));
    expect(await screen.findByText(/leave without saving/i)).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: /cancel/i }));
    await waitFor(() => expect(screen.queryByText(/leave without saving/i)).toBeNull());
    expect(router.location.pathname).toBe("/apps/my-app/settings");
  });

  it("leaves without asking once the app it edits is deleted", async () => {
    stub({ [`DELETE ${APP_URL}?confirm=my-app`]: { body: { deleted: true } } });
    const { router } = renderTab("settings");
    const box = await screen.findByRole("textbox", { name: "Configuration" });
    fireEvent.change(box, { target: { value: "{}" } });
    await userEvent.click(screen.getByRole("button", { name: /^delete app$/i }));
    await userEvent.type(await screen.findByLabelText(/to continue/i), "my-app");
    await userEvent.click(within(screen.getByRole("dialog")).getByRole("button", { name: /^delete app$/i }));
    await waitFor(() => expect(router.location.pathname).toBe("/apps"));
    expect(screen.queryByText(/leave without saving/i)).toBeNull();
  });

  it("keeps an unsaved configuration when the app changed meanwhile, and says so", async () => {
    // Someone else changed the configuration; the rename's answer and every
    // later read carry that change.
    const changed = testApp({ name: "Renamed", revision: 3, config: { ...testApp().config, routing: { providers: {} } } });
    let renamed = false;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === APP_URL && init?.method === "PUT") renamed = true;
        if (url === "/v2/admin/providers") return new Response(JSON.stringify(PROVIDERS));
        return new Response(JSON.stringify({ app: renamed ? changed : testApp() }));
      }),
    );
    renderTab("settings");
    const editor = await screen.findByLabelText("Configuration");
    await userEvent.clear(editor);
    await userEvent.type(editor, '{{"mine":true}');
    const rename = screen.getByLabelText("Name");
    await userEvent.clear(rename);
    await userEvent.type(rename, "Renamed");
    await userEvent.click(screen.getByRole("button", { name: /^rename$/i }));
    expect(await screen.findByText(/changed since you started editing/i)).toBeTruthy();
    expect((screen.getByLabelText("Configuration") as HTMLTextAreaElement).value).toBe('{"mine":true}');
    await userEvent.click(screen.getByRole("button", { name: /discard my edits/i }));
    expect((screen.getByLabelText("Configuration") as HTMLTextAreaElement).value).toBe(JSON.stringify(changed.config, null, 2));
  });

  it("ends the conflict notice once the kept draft is saved, so a fresh edit does not bring it back", async () => {
    const changed = testApp({ name: "Renamed", revision: 3, config: { ...testApp().config, routing: { providers: {} } } });
    let current = testApp();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === "/v2/admin/providers") return new Response(JSON.stringify(PROVIDERS));
        if (url === APP_URL && init?.method === "PUT") {
          const body = JSON.parse(String(init.body));
          // The rename lands on top of someone else's change; a later save
          // stores what it sent.
          // Like the gateway, the stored config gets its omitted defaults.
          const withDefaults = (config: Record<string, unknown>) => ({ ...config, limits: testApp().config.limits });
          current = current.revision === 2 ? changed : testApp({ ...body, config: withDefaults(body.config), revision: current.revision + 1 });
        }
        return new Response(JSON.stringify({ app: current }));
      }),
    );
    const { client } = renderTab("settings");
    // The draft leaves out `limits`, which the gateway fills in on save.
    const { limits: _omitted, ...withoutLimits } = testApp().config;
    const mine = { ...withoutLimits, routing: { providers: { openai: { operations: ["openai.chat"], models: ["gpt-a"] } } } };
    fireEvent.change(await screen.findByLabelText("Configuration"), { target: { value: JSON.stringify(mine) } });
    const rename = screen.getByLabelText("Name");
    await userEvent.clear(rename);
    await userEvent.type(rename, "Renamed");
    await userEvent.click(screen.getByRole("button", { name: /^rename$/i }));
    expect(await screen.findByText(/changed since you started editing/i)).toBeTruthy();

    await userEvent.click(screen.getByRole("button", { name: /save configuration/i }));
    await waitFor(() => expect(screen.queryByText(/changed since you started editing/i)).toBeNull());
    const next = { ...mine, routing: { providers: { openai: { operations: ["openai.chat"], models: ["gpt-b"] } } } };
    fireEvent.change(screen.getByLabelText("Configuration"), { target: { value: JSON.stringify(next) } });
    await settled(client);
    expect(screen.queryByText(/changed since you started editing/i)).toBeNull();
  });

  it("locks the name and configuration while a save runs", async () => {
    let answer: (response: Response) => void = () => undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === "/v2/admin/providers") return new Response(JSON.stringify(PROVIDERS));
        if (url === APP_URL && init?.method === "PUT") return new Promise<Response>((resolve) => (answer = resolve));
        return new Response(JSON.stringify({ app: testApp() }));
      }),
    );
    renderTab("settings");
    const rename = await screen.findByLabelText("Name");
    await userEvent.clear(rename);
    await userEvent.type(rename, "Renamed");
    await userEvent.click(screen.getByRole("button", { name: /^rename$/i }));
    await waitFor(() => expect((screen.getByLabelText("Name") as HTMLInputElement).disabled).toBe(true));
    expect((screen.getByLabelText("Configuration") as HTMLTextAreaElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: /^check$/i }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole("button", { name: /save configuration/i }) as HTMLButtonElement).disabled).toBe(true);
    answer(new Response(JSON.stringify({ app: testApp({ name: "Renamed", revision: 3 }) })));
    await waitFor(() => expect((screen.getByLabelText("Name") as HTMLInputElement).disabled).toBe(false));
  });

  it("locks the limits and providers forms while their save runs", async () => {
    let answer: (response: Response) => void = () => undefined;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === "/v2/admin/providers") return new Response(JSON.stringify(PROVIDERS));
        if (url === APP_URL && init?.method === "PUT") return new Promise<Response>((resolve) => (answer = resolve));
        return new Response(JSON.stringify({ app: testApp() }));
      }),
    );
    const view = renderTab("limits");
    await userEvent.type((await screen.findAllByLabelText(/requests per minute/i))[1]!, "600");
    await userEvent.click(screen.getByRole("button", { name: /save changes/i }));
    await waitFor(() => expect((screen.getAllByLabelText(/requests per minute/i)[1] as HTMLInputElement).disabled).toBe(true));
    answer(new Response(JSON.stringify({ app: testApp({ revision: 3 }) })));
    view.unmount();

    renderTab("providers");
    await userEvent.click(await screen.findByLabelText("Enable openai-eu"));
    await userEvent.click(screen.getByRole("button", { name: /save changes/i }));
    await waitFor(() => expect((screen.getByLabelText("Enable openai") as HTMLButtonElement).disabled).toBe(true));
    answer(new Response(JSON.stringify({ app: testApp({ revision: 3 }) })));
  });

  it("keeps the conflict notice after a rename while the configuration draft is still unsaved", async () => {
    const changed = testApp({ name: "Renamed", revision: 3, config: { ...testApp().config, routing: { providers: {} } } });
    let current = testApp();
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === "/v2/admin/providers") return new Response(JSON.stringify(PROVIDERS));
        if (url === APP_URL && init?.method === "PUT") {
          const body = JSON.parse(String(init.body));
          current = current.revision === 2 ? changed : testApp({ ...current, name: body.name, revision: current.revision + 1 });
        }
        return new Response(JSON.stringify({ app: current }));
      }),
    );
    const { client } = renderTab("settings");
    const editor = await screen.findByLabelText("Configuration");
    await userEvent.clear(editor);
    await userEvent.type(editor, '{{"mine":true}');
    const rename = screen.getByLabelText("Name");
    await userEvent.clear(rename);
    await userEvent.type(rename, "Renamed");
    await userEvent.click(screen.getByRole("button", { name: /^rename$/i }));
    expect(await screen.findByText(/changed since you started editing/i)).toBeTruthy();

    await userEvent.clear(screen.getByLabelText("Name"));
    await userEvent.type(screen.getByLabelText("Name"), "Renamed again");
    await userEvent.click(screen.getByRole("button", { name: /^rename$/i }));
    await waitFor(() => expect((screen.getByLabelText("Name") as HTMLInputElement).disabled).toBe(false));
    await settled(client);
    expect(screen.getByText(/changed since you started editing/i)).toBeTruthy();
  });

  it("says the providers could not load, rather than that every connection was removed", async () => {
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL) =>
        String(input) === "/v2/admin/providers"
          ? new Response(JSON.stringify({ error: { code: "internal_error", message: "boom" } }), { status: 500 })
          : new Response(JSON.stringify({ app: testApp() })),
      ),
    );
    renderTab("providers");
    expect(await screen.findByText(/could not load your providers/i)).toBeTruthy();
    expect(screen.queryByText(/was removed/i)).toBeNull();
  });

  it("keeps the conflict notice after a configuration save while the name draft is still unresolved", async () => {
    let current = testApp();
    let puts = 0;
    vi.stubGlobal(
      "fetch",
      vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
        const url = String(input);
        if (url === "/v2/admin/providers") return new Response(JSON.stringify(PROVIDERS));
        if (url === APP_URL && init?.method === "PUT") {
          puts += 1;
          if (puts === 1) {
            current = testApp({ name: "Production", revision: 3 });
            return new Response(JSON.stringify({ error: { code: "app_revision_conflict", message: "stale" } }), { status: 409 });
          }
          const body = JSON.parse(String(init.body));
          current = testApp({ ...current, config: body.config, revision: current.revision + 1 });
        }
        return new Response(JSON.stringify({ app: current }));
      }),
    );
    const { client } = renderTab("settings");
    const rename = await screen.findByLabelText("Name");
    await userEvent.clear(rename);
    await userEvent.type(rename, "Mobile");
    fireEvent.change(screen.getByLabelText("Configuration"), {
      target: { value: JSON.stringify({ ...testApp().config, routing: { providers: {} } }) },
    });
    await userEvent.click(screen.getByRole("button", { name: /save configuration/i }));
    expect(await screen.findByText(/changed since you started editing/i)).toBeTruthy();

    await userEvent.click(screen.getByRole("button", { name: /save configuration/i }));
    await waitFor(() => expect(puts).toBe(2));
    await waitFor(() => expect((screen.getByLabelText("Configuration") as HTMLTextAreaElement).disabled).toBe(false));
    await settled(client);
    expect((screen.getByLabelText("Name") as HTMLInputElement).value).toBe("Mobile");
    expect(screen.getByText(/changed since you started editing/i)).toBeTruthy();
  });

  it("says the keys or users could not load, rather than that there are none", async () => {
    stub({
      "GET /v2/admin/apps/my-app/keys": { status: 503, body: { error: { code: "internal_error", message: "boom" } } },
      "GET /v2/admin/apps/my-app/users?limit=50&offset=0": { status: 503, body: { error: { code: "internal_error", message: "boom" } } },
    });
    const view = renderTab("keys");
    expect(await screen.findByText(/could not load the keys/i)).toBeTruthy();
    expect(screen.queryByText("No API keys yet.")).toBeNull();
    view.unmount();
    renderTab("users");
    expect(await screen.findByText(/could not load the users/i)).toBeTruthy();
    expect(screen.queryByText(/no users yet/i)).toBeNull();
  });

  it("saves the whole configuration as typed", async () => {
    const fetchMock = stub({ [`PUT ${APP_URL}`]: { body: { app: testApp({ revision: 3 }) } } });
    renderTab("settings");
    const editor = await screen.findByLabelText("Configuration");
    await userEvent.clear(editor);
    // The editor takes braces literally only when escaped for userEvent.
    await userEvent.type(editor, '{{"authentication":{{"type":"api_key","end_user":{{"source":"none"}}}');
    await userEvent.click(screen.getByRole("button", { name: /save configuration/i }));
    await waitFor(() => expect(putBody(fetchMock)?.config).toEqual({ authentication: { type: "api_key", end_user: { source: "none" } } }));
  });

  it("turns conversation history on with the kept media and days, keeping the rest of the configuration", async () => {
    const fetchMock = stub({ [`PUT ${APP_URL}`]: { body: { app: testApp({ revision: 3 }) } } });
    renderTab("settings", { conversationStorage: true });

    await userEvent.click(await screen.findByRole("switch", { name: "Conversation history" }));
    await userEvent.click(screen.getByRole("switch", { name: "Audio" }));
    const days = screen.getByLabelText("Keep for (days)");
    await userEvent.clear(days);
    await userEvent.type(days, "30");
    await userEvent.click(screen.getByRole("button", { name: /save conversation history/i }));

    await waitFor(() => expect(putBody(fetchMock)).toBeTruthy());
    const { config } = putBody(fetchMock);
    expect(config.conversations).toEqual({ store: true, keep: { images: true, audio: false, files: true }, retention_days: 30 });
    expect(config.routing).toEqual(testApp().config.routing);
  });

  it("refuses days out of range before saving", async () => {
    stub();
    renderTab("settings", { conversationStorage: true });
    await userEvent.click(await screen.findByRole("switch", { name: "Conversation history" }));
    const days = screen.getByLabelText("Keep for (days)");
    await userEvent.clear(days);
    await userEvent.type(days, "401");
    expect(screen.getByText(/whole number from 1 to 400/i)).toBeTruthy();
    expect((screen.getByRole("button", { name: /save conversation history/i }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("cannot turn conversation history on where the deployment has no bucket", async () => {
    stub();
    renderTab("settings");
    expect(((await screen.findByRole("switch", { name: "Conversation history" })) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText(/not set up on this deployment/i)).toBeTruthy();
  });

  it("can still turn conversation history off where the deployment has no bucket", async () => {
    const storing = testApp({ config: { ...testApp().config, conversations: { store: true, keep: { images: true, audio: true, files: true }, retention_days: 180 } } });
    const fetchMock = stub({ [`GET ${APP_URL}`]: { body: { app: storing } }, [`PUT ${APP_URL}`]: { body: { app: testApp({ revision: 3 }) } } });
    renderTab("settings");
    await userEvent.click(await screen.findByRole("switch", { name: "Conversation history" }));
    await userEvent.click(screen.getByRole("button", { name: /save conversation history/i }));
    await waitFor(() => expect(putBody(fetchMock)?.config.conversations).toEqual({ store: false, keep: { images: true, audio: true, files: true }, retention_days: 180 }));
  });
});

describe("passthrough endpoints on the app page", () => {
  const CUSTOM = {
    ...PROVIDERS.providers[0],
    id: "p3",
    type: "custom",
    slug: "my-llm",
    name: "My LLM",
    baseUrl: "https://llm.example.test/v1/",
    passthrough: [
      { method: "POST", path: "chat/completions", style: "openai-chat" },
      { method: "GET", path: "models/{model_id}" },
    ],
  };
  const appWith = (routing: object) => testApp({ config: { ...testApp().config, routing } });
  const saveButton = () => screen.queryByRole("button", { name: /save changes/i });

  /** Lists one more passthrough endpoint in the open provider's settings. */
  async function addEndpoint(method: string, path: string) {
    await userEvent.click(screen.getByRole("button", { name: "Add endpoint" }));
    const row = within(screen.getByRole("group", { name: "New endpoint" }));
    if (method !== "GET") await chooseOption(row.getByRole("combobox", { name: "Method" }), method);
    await userEvent.click(row.getByRole("textbox", { name: "Path" }));
    await userEvent.paste(path);
  }

  it("lists a passthrough endpoint for this app only, saved with the app", async () => {
    const fetchMock = stub({ [`PUT ${APP_URL}`]: { body: { app: testApp({ revision: 3 }) } } });
    renderTab("providers");

    await userEvent.click(await screen.findByRole("button", { name: "Limits for openai" }));
    expect(screen.getByText("All supported endpoints")).toBeTruthy();
    // Passthrough is no longer a use: it is listed on its own, and starts empty.
    expect(screen.queryByRole("checkbox", { name: /passthrough/i })).toBeNull();
    expect(screen.getByText("Passthrough endpoints")).toBeTruthy();
    expect(screen.getByText("Endpoints the gateway doesn't support. Sent to the provider as they are.")).toBeTruthy();
    expect(screen.queryByRole("textbox", { name: "Path" })).toBeNull();
    // A blank row lists nothing, so there is nothing to save.
    await userEvent.click(screen.getByRole("button", { name: "Add endpoint" }));
    expect(saveButton()).toBeNull();
    expect((screen.getByRole("textbox", { name: "Path" }) as HTMLInputElement).placeholder).toBe("v1/files/{file_id}");
    expect(screen.getByText(/requests are not counted in usage cost/i)).toBeTruthy();
    expect(screen.getByText(/budget limit is not applied/i)).toBeTruthy();
    await userEvent.click(screen.getByRole("textbox", { name: "Path" }));
    await userEvent.paste("v1/files/{file_id}");
    await userEvent.click(saveButton()!);

    await waitFor(() => expect(putBody(fetchMock)).toBeTruthy());
    expect(putBody(fetchMock).config.routing.providers.openai).toEqual({
      operations: ["openai.chat"],
      passthrough: [{ method: "GET", path: "v1/files/{file_id}" }],
    });
    // Nothing is saved on the provider.
    expect(fetchMock.mock.calls.some(([input, init]) => String(input).startsWith("/v2/admin/providers/") && init?.method === "PUT")).toBe(false);
  });

  it("checks each row before saving: a path with a space, or one listed twice", async () => {
    stub();
    renderTab("providers");

    await userEvent.click(await screen.findByRole("button", { name: "Limits for openai" }));
    await addEndpoint("GET", "v1/files/{file_id}");
    await addEndpoint("GET", "v1/files/{id}");
    expect(screen.getByText("This endpoint is listed twice.")).toBeTruthy();
    expect(screen.getByText("Check the settings of openai: fix the passthrough endpoints.")).toBeTruthy();
  });

  it("keeps the rows when switching between all and selected endpoints, and saves none ticked as operations: []", async () => {
    const fetchMock = stub({ [`PUT ${APP_URL}`]: { body: { app: testApp({ revision: 3 }) } } });
    renderTab("providers");

    await userEvent.click(await screen.findByRole("button", { name: "Limits for openai" }));
    await userEvent.click(screen.getByRole("checkbox", { name: "Chat and text" }));
    expect(screen.getByText("Choose at least one, or add a passthrough endpoint.")).toBeTruthy();
    await addEndpoint("POST", "v1/moderations");
    expect(screen.getByText("Only the passthrough endpoints below.")).toBeTruthy();
    // To all and back: the row stays.
    await userEvent.click(screen.getByRole("radio", { name: "All supported endpoints" }));
    expect(pathValue()).toEqual(["v1/moderations"]);
    await userEvent.click(screen.getByRole("radio", { name: "Selected endpoints" }));
    expect(pathValue()).toEqual(["v1/moderations"]);
    // Choosing again starts from every use: untick them for a passthrough-only route.
    for (const box of screen.getAllByRole("checkbox")) if ((box as HTMLButtonElement).getAttribute("aria-checked") === "true") await userEvent.click(box);
    await userEvent.click(saveButton()!);

    await waitFor(() => expect(putBody(fetchMock)).toBeTruthy());
    expect(putBody(fetchMock).config.routing.providers.openai).toEqual({ operations: [], passthrough: [{ method: "POST", path: "v1/moderations" }] });
  });

  it("keeps a provider with passthrough endpoints as an entry under All providers, and Reset clears them", async () => {
    const stored = appWith({ all_providers: true, providers: { openai: { passthrough: [{ method: "GET", path: "v1/files" }] } } });
    const fetchMock = stub({ [`GET ${APP_URL}`]: { body: { app: stored } }, [`PUT ${APP_URL}`]: { body: { app: stored } } });
    renderTab("providers");

    // An entry left untouched stays, as it adds endpoints.
    await userEvent.click(await screen.findByRole("button", { name: "Limits for openai-eu" }));
    await addEndpoint("GET", "v1/batches");
    await userEvent.click(saveButton()!);
    await waitFor(() => expect(putBody(fetchMock)).toBeTruthy());
    expect(putBody(fetchMock).config.routing).toEqual({
      all_providers: true,
      providers: { openai: { passthrough: [{ method: "GET", path: "v1/files" }] }, "openai-eu": { passthrough: [{ method: "GET", path: "v1/batches" }] } },
    });
  });

  it("drops the entry under All providers once Reset clears its passthrough endpoints", async () => {
    const stored = appWith({ all_providers: true, providers: { openai: { passthrough: [{ method: "GET", path: "v1/files" }] } } });
    const fetchMock = stub({ [`GET ${APP_URL}`]: { body: { app: stored } }, [`PUT ${APP_URL}`]: { body: { app: stored } } });
    renderTab("providers");

    await userEvent.click(await screen.findByRole("button", { name: "Limits for openai" }));
    expect(pathValue()).toEqual(["v1/files"]);
    await userEvent.click(screen.getByRole("button", { name: "Reset to defaults" }));
    expect(screen.queryByRole("textbox", { name: "Path" })).toBeNull();
    await userEvent.click(saveButton()!);
    await waitFor(() => expect(putBody(fetchMock)).toBeTruthy());
    expect(putBody(fetchMock).config.routing).toEqual({ all_providers: true, providers: {} });
  });

  it("shows a new suggested endpoint's safe defaults and the live-token warning, and lets the server write them in", async () => {
    const fetchMock = stub({ [`PUT ${APP_URL}`]: { body: { app: testApp({ revision: 3 }) } } });
    renderTab("providers");

    await userEvent.click(await screen.findByRole("button", { name: "Limits for openai" }));
    expect(screen.queryByText(/not metered, not capped/i)).toBeNull();
    await addEndpoint("POST", "v1/realtime/client_secrets");
    expect(await screen.findByText(/^live-session tokens are not metered, not capped$/i)).toBeTruthy();
    expect(screen.getByText("Token expiry")).toBeTruthy();
    expect(screen.getByText(/set when you save/i)).toBeTruthy();
    await userEvent.click(saveButton()!);

    await waitFor(() => expect(putBody(fetchMock)).toBeTruthy());
    expect(putBody(fetchMock).config.routing.providers.openai.passthrough).toEqual([{ method: "POST", path: "v1/realtime/client_secrets" }]);
  });

  it("removes a suggested default before it is ever set: the endpoint is sent with none", async () => {
    const fetchMock = stub({ [`PUT ${APP_URL}`]: { body: { app: testApp({ revision: 3 }) } } });
    renderTab("providers");

    await userEvent.click(await screen.findByRole("button", { name: "Limits for openai" }));
    await addEndpoint("POST", "v1/realtime/client_secrets");
    await userEvent.click(await screen.findByRole("button", { name: /^remove$/i }));
    await userEvent.click(saveButton()!);

    await waitFor(() => expect(putBody(fetchMock)).toBeTruthy());
    expect(putBody(fetchMock).config.routing.providers.openai.passthrough).toEqual([{ method: "POST", path: "v1/realtime/client_secrets", set_fields: [] }]);
  });

  it("shows a saved endpoint's settings with the provider's label and reason, and changes a value", async () => {
    const suggested = suggestedPath("openai", "POST", "v1/realtime/client_secrets")!.fields[0]!;
    const saved = { in: suggested.in, name: suggested.name, value: 120 };
    const stored = appWith({ providers: { openai: { operations: ["openai.chat"], passthrough: [{ method: "POST", path: "v1/realtime/client_secrets", set_fields: [saved] }] } } });
    const fetchMock = stub({ [`GET ${APP_URL}`]: { body: { app: stored } }, [`PUT ${APP_URL}`]: { body: { app: stored } } });
    renderTab("providers");

    await userEvent.click(await screen.findByRole("button", { name: "Limits for openai" }));
    expect(screen.getByText(suggested.reason)).toBeTruthy();
    expect(screen.getByText(/suggested:/i)).toBeTruthy();
    expect(screen.queryByText(/set when you save/i)).toBeNull();
    const value = screen.getByRole("textbox", { name: "Value of Token expiry" });
    await userEvent.clear(value);
    await userEvent.click(value);
    await userEvent.paste("30");
    await userEvent.click(saveButton()!);

    await waitFor(() => expect(putBody(fetchMock)).toBeTruthy());
    // Only the setting is sent: the label and reason are shown, never saved.
    expect(putBody(fetchMock).config.routing.providers.openai.passthrough).toEqual([
      { method: "POST", path: "v1/realtime/client_secrets", set_fields: [{ ...saved, value: 30 }] },
    ]);
  });

  it("does not save while a value shown is not JSON", async () => {
    const stored = appWith({ providers: { openai: { operations: ["openai.chat"], passthrough: [{ method: "GET", path: "v1/files", set_fields: [{ in: "query", name: "limit", value: 10 }] }] } } });
    stub({ [`GET ${APP_URL}`]: { body: { app: stored } } });
    renderTab("providers");

    await userEvent.click(await screen.findByRole("button", { name: "Limits for openai" }));
    const value = screen.getByRole("textbox", { name: "Value of limit" });
    await userEvent.clear(value);
    await userEvent.type(value, "[[1,");
    expect(await screen.findByText('Check the settings of openai: write each value as JSON, such as 60 or "true".')).toBeTruthy();
  });

  it("shows a custom provider's plain endpoints as Other endpoints, with their requests on hover", async () => {
    stub({ "GET /v2/admin/providers": { body: { providers: [...PROVIDERS.providers, CUSTOM] } } });
    renderTab("providers");

    await userEvent.click(await screen.findByRole("switch", { name: "Enable my-llm" }));
    await userEvent.click(screen.getByRole("button", { name: "Limits for my-llm" }));
    expect(screen.getByText("All supported endpoints")).toBeTruthy();
    await userEvent.click(screen.getByRole("radio", { name: "Selected endpoints" }));
    const other = screen.getByText("Other endpoints").closest("label")!;
    expect(other.getAttribute("aria-description")).toBe("GET models/{model_id}");
    expect(screen.getByRole("checkbox", { name: "Chat and text" })).toBeTruthy();
    // A custom provider takes the app's own passthrough endpoints too.
    expect(screen.getByText("Passthrough endpoints")).toBeTruthy();
  });
});

/** The paths of the open provider's passthrough endpoints, in order. */
const pathValue = () => screen.queryAllByRole("textbox", { name: "Path" }).map((field) => (field as HTMLInputElement).value);
