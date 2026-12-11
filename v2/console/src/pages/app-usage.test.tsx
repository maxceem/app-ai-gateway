import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { render, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { ChargeMeasure, UsageTab } from "./app-usage";
import { testApp } from "@/test/fixtures";
import { findByHint, renderAuthenticated, stubApi } from "@/test/render";
import type { App, Charge } from "@/lib/types";

const BASE = "/v2/admin/apps/my-app";

function charge(overrides: Partial<Charge> = {}): Charge {
  return {
    id: "c1",
    kind: "attempt",
    owner_type: "call",
    owner_id: "call-1",
    corrects_charge_id: null,
    correction_kind: null,
    status: "ok",
    http_status: 200,
    error_code: null,
    provider_type: "openai",
    provider_connection_id: "p1",
    provider_endpoint: "POST /v1/chat/completions",
    custom_endpoint: null,
    model: "gpt-4o-mini",
    end_user_id: "user-1",
    install_id: null,
    cost_nano: 1_250_000,
    cost_usd: 0.00125,
    measured: "complete",
    price_source: "list_rate",
    price_is_estimate: false,
    input_tokens: 100,
    cached_input_tokens: 0,
    cache_write_tokens: 0,
    output_tokens: 20,
    unit: null,
    units: null,
    session_ms: null,
    latency_ms: 340,
    app_version: "1.2.3",
    auth_method: "api_key",
    client_trace_id: null,
    used_at: "2026-08-01T10:00:00.000Z",
    usage_day: "2026-08-01",
    ...overrides,
  };
}

const totals = { charges: 0, failed: 0, unpriced: 0, cost_nano: 0, cost_usd: 0, input_tokens: 0, cached_input_tokens: 0, cache_write_tokens: 0, output_tokens: 0, session_ms: 0 };

function renderUsage({
  charges = [] as Charge[],
  nextBefore = null as string | null,
  rows = [] as Record<string, unknown>[],
  app = testApp() as unknown as App,
  routes = {} as Parameters<typeof stubApi>[0],
} = {}) {
  const fetchMock = stubApi({
    ...routes,
    [`${BASE}/usage/timeseries`]: { body: { app_id: "my-app", from: "2026-08-01", to: "2026-08-30", buckets: [] } },
    [`${BASE}/usage/breakdown`]: { body: { app_id: "my-app", by: "model", from: "2026-08-01", to: "2026-08-30", rows } },
    [`${BASE}/charges`]: { body: { app_id: "my-app", limit: 25, next_before: nextBefore, charges } },
  });
  return { fetchMock, ...renderAuthenticated(<UsageTab app={app} />, { route: "/apps/my-app/usage" }) };
}

const urls = (fetchMock: ReturnType<typeof stubApi>, path: string) =>
  fetchMock.mock.calls.map(([input]) => String(input)).filter((url) => url.startsWith(`${BASE}${path}`));

afterEach(() => vi.unstubAllGlobals());

describe("Usage tab", () => {
  it("marks an estimate with ≈, says unpriced rather than $0, and shows — for a failure that cost nothing", async () => {
    renderUsage({
      charges: [
        charge({ id: "est", kind: "estimate", owner_type: "job", price_is_estimate: true, cost_usd: 0.05, cost_nano: 50_000_000 }),
        charge({ id: "unpriced", price_source: "unresolved", cost_usd: 0, cost_nano: 0 }),
        charge({ id: "fail", status: "provider_error", http_status: 500, error_code: "upstream_error", cost_usd: null, cost_nano: null }),
      ],
    });
    expect(await screen.findByText("≈$0.05")).toBeTruthy();
    await findByHint(/^An estimate: a job's charge before/u);
    expect(screen.getByText("unpriced")).toBeTruthy();
    expect(screen.getByText("upstream_error")).toBeTruthy();
    const failedRow = screen.getByText("upstream_error").closest("tr")!;
    expect(within(failedRow).getByText("—", { selector: "span" })).toBeTruthy();
    // A job estimate names its kind, so it is not read as an ordinary call.
    expect(screen.getByText("estimate")).toBeTruthy();
  });

  it("shows — for a failure the ledger wrote with no price and nothing billed, not unpriced (Sol 7b-6)", async () => {
    // As `call-charge.ts` writes a failed attempt with no usage on a model with no rate:
    // no cost, price source unresolved, measured complete.
    renderUsage({
      charges: [
        charge({ id: "free", status: "provider_error", http_status: 401, error_code: "upstream_error", cost_usd: null, cost_nano: null, price_source: "unresolved", measured: "complete", input_tokens: null, cached_input_tokens: null, cache_write_tokens: null, output_tokens: null }),
      ],
    });
    const row = (await screen.findByText("upstream_error")).closest("tr")!;
    expect(within(row).queryByText("unpriced")).toBeNull();
    expect(within(row).getByText("—", { selector: "span" })).toBeTruthy();
    await findByHint(/^Failed before the provider reported any usage/u);
  });

  it("shows what a job or session slice measured where it has no tokens, and shortens long ids", async () => {
    const longUser = "user-0123456789abcdef0123456789";
    renderUsage({
      charges: [
        charge({ id: "job", kind: "estimate", owner_type: "job", input_tokens: null, cached_input_tokens: null, cache_write_tokens: null, output_tokens: null, unit: "images", units: 3, end_user_id: longUser }),
        charge({ id: "slice", kind: "slice", owner_type: "session", input_tokens: null, cached_input_tokens: null, cache_write_tokens: null, output_tokens: null, session_ms: 90_000, end_user_id: null }),
      ],
    });
    expect(await screen.findByText("3 images")).toBeTruthy();
    expect(screen.getByText("2 min")).toBeTruthy();
    expect(screen.getByText("user-0…6789")).toBeTruthy();
    expect(screen.queryByText(longUser)).toBeNull();
  });

  it("shows a charge's own unit at its real scale, though its token columns hold 0 (Neon 7b-6)", async () => {
    // As the gateway writes a job estimate or a speech call: 0 in every token column, the count
    // in `units`, stored at a thousandth for a fractional unit.
    const zero = { input_tokens: 0, cached_input_tokens: 0, cache_write_tokens: 0, output_tokens: 0 };
    renderUsage({
      charges: [
        charge({ id: "video", kind: "estimate", owner_type: "job", ...zero, unit: "video_seconds", units: 5_000, model: "video-model" }),
        charge({ id: "audio", ...zero, unit: "audio_seconds", units: 2_700, model: "audio-model" }),
        charge({ id: "credits", ...zero, unit: "credits", units: 10_000, model: "credit-model" }),
        charge({ id: "less", kind: "correction", ...zero, unit: "video_seconds", units: -2_000, model: "less-model" }),
        charge({ id: "slice", kind: "slice", owner_type: "session", ...zero, unit: "session_seconds", units: 90_000, session_ms: 90_000, model: "slice-model" }),
      ],
    });
    const measure = async (model: string) => within((await screen.findByText(model)).closest("tr")!).getAllByRole("cell")[4]!.textContent;
    expect(await measure("video-model")).toBe("5.0 s");
    expect(await measure("audio-model")).toBe("2.7 s");
    expect(await measure("credit-model")).toBe("10 credits");
    expect(await measure("less-model")).toBe("-2.0 s");
    // A slice's session seconds are its connection time, shown once.
    expect(await measure("slice-model")).toBe("2 min");
  });

  it("shows unpriced, not —, for a failed attempt that did report usage (Neon 7b-6)", async () => {
    renderUsage({
      charges: [
        charge({ id: "used", status: "provider_error", error_code: "upstream_error", cost_usd: null, cost_nano: null, price_source: "unresolved", measured: "complete", input_tokens: 500, output_tokens: 100 }),
      ],
    });
    const row = (await screen.findByText("upstream_error")).closest("tr")!;
    expect(within(row).getByText("unpriced")).toBeTruthy();
  });

  it("names an install once when it is also the user, as on an App Attest app counting installs (Neon 7b-6)", async () => {
    const id = "install-0123456789abcdef0123";
    const base = testApp();
    const app = {
      ...base,
      config: { ...base.config, authentication: { type: "apple_app_attest", end_user: { source: "app_install" } } },
    } as unknown as App;
    renderUsage({ app, charges: [charge({ end_user_id: id, install_id: id })] });
    expect(await screen.findByRole("button", { name: `User ${id}` })).toBeTruthy();
  });

  it("shows a correction as its own row naming the charge it corrects", async () => {
    renderUsage({ charges: [charge({ id: "corr", kind: "correction", corrects_charge_id: "c1", correction_kind: "units", cost_usd: -0.001, cost_nano: -1_000_000 })] });
    expect(await screen.findByText("correction (units)")).toBeTruthy();
    await findByHint(/^Corrects charge c1/u);
  });

  it("goes back a page with the API's before cursor, and forward again", async () => {
    const user = userEvent.setup();
    const { fetchMock } = renderUsage({ charges: [charge()], nextBefore: "cursor-1" });
    await screen.findByText("gpt-4o-mini");
    // The provider endpoint, as the app's routing names it.
    expect(screen.getByRole("columnheader", { name: "Endpoint" })).toBeTruthy();
    expect(screen.getByText("POST /v1/chat/completions")).toBeTruthy();
    const older = screen.getByRole("button", { name: "Older" });
    await waitFor(() => expect(older.hasAttribute("disabled")).toBe(false));
    await user.click(older);
    await waitFor(() => expect(urls(fetchMock, "/charges").some((url) => url.includes("before=cursor-1"))).toBe(true));
    const newer = screen.getByRole("button", { name: "Newer" });
    await waitFor(() => expect(newer.hasAttribute("disabled")).toBe(false));
    await user.click(newer);
    await waitFor(() => expect(newer.hasAttribute("disabled")).toBe(true));
  });

  it("reads a breakdown from the charges over at most 31 days", async () => {
    const user = userEvent.setup();
    const { fetchMock } = renderUsage();
    await screen.findByText("No charges.");
    await user.click(screen.getByRole("combobox", { name: "Date range" }));
    await user.click(await screen.findByRole("option", { name: "Last 90 days" }));
    await user.click(screen.getByRole("combobox", { name: "Breakdown" }));
    await user.click(await screen.findByRole("option", { name: "By user" }));
    await waitFor(() => expect(urls(fetchMock, "/usage/breakdown").some((url) => url.includes("by=user"))).toBe(true));
    const byUser = new URL(urls(fetchMock, "/usage/breakdown").find((url) => url.includes("by=user"))!, "http://x");
    const span = (Date.parse(byUser.searchParams.get("to")!) - Date.parse(byUser.searchParams.get("from")!)) / 86_400_000 + 1;
    expect(span).toBe(31);
    // The day totals keep 400 days, so a model breakdown reads the whole 90.
    const modelSpans = urls(fetchMock, "/usage/breakdown")
      .filter((url) => url.includes("by=model"))
      .map((url) => new URL(url, "http://x"))
      .map((url) => (Date.parse(url.searchParams.get("to")!) - Date.parse(url.searchParams.get("from")!)) / 86_400_000 + 1);
    expect(modelSpans).toContain(90);
  });

  it("names each provider endpoint row's connection, so one endpoint on two connections reads as two rows", async () => {
    const user = userEvent.setup();
    const rows = [
      { key: "POST /v1/chat/completions", label: null, provider_type: "openai", connection: "p1", ...totals, charges: 2 },
      { key: "POST /v1/chat/completions", label: null, provider_type: "openai", connection: "deadbeefdeadbeef0123", ...totals, charges: 1 },
      // Imported passthrough charges have no endpoint, but keep their connection.
      { key: null, label: null, provider_type: "openai", connection: "p2", ...totals, charges: 3 },
      { key: null, label: null, provider_type: "openai", connection: "p3", ...totals, charges: 4 },
      // No endpoint and no connection, from two provider types: still two rows, each led by its mark.
      { key: null, label: null, provider_type: "openai", connection: null, ...totals, charges: 5 },
      { key: null, label: null, provider_type: "anthropic", connection: null, ...totals, charges: 6 },
    ];
    const errors = vi.spyOn(console, "error");
    // The second connection is gone from the list: it keeps its shortened id.
    const providers = [{ id: "p1", slug: "openai-main" }, { id: "p2", slug: "openai-second" }, { id: "p3", slug: "openai-third" }];
    renderUsage({ rows, routes: { "/v2/admin/providers": { body: { providers } } } });
    await user.click(screen.getByRole("combobox", { name: "Breakdown" }));
    await user.click(await screen.findByRole("option", { name: "By provider endpoint" }));
    expect(await screen.findByText("on openai-main")).toBeTruthy();
    expect(screen.getByText("on deadbe…0123")).toBeTruthy();
    expect(screen.getByText("on openai-second")).toBeTruthy();
    expect(screen.getByText("on openai-third")).toBeTruthy();
    const bare = screen.getAllByRole("row").filter((row) => row.querySelector("td")?.textContent === "none");
    expect(bare).toHaveLength(2);
    const marks = bare.map((row) => row.querySelector("td")!.querySelector("svg")?.outerHTML);
    expect(marks.every((mark) => mark !== undefined) && marks[0] !== marks[1]).toBe(true);
    expect(errors.mock.calls.some((call) => String(call[0]).includes("same key"))).toBe(false);
  });

  it("says how many charges in a breakdown row are still without a price", async () => {
    renderUsage({ rows: [{ key: "gpt-4o-mini", label: null, ...totals, charges: 4, failed: 1, unpriced: 2, cost_usd: 0.5, cost_nano: 500_000_000 }] });
    expect(await screen.findByText("2 unpriced")).toBeTruthy();
    expect(screen.getByText("1 failed")).toBeTruthy();
    expect(screen.getByText("$0.50")).toBeTruthy();
  });
  it("reads a status filter a window of days at a time, says which, and moves it back through the 90 kept (Sol 7b-6)", async () => {
    // A fixed day: a run that crossed UTC midnight would move the windows under the test.
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(Date.parse("2026-11-22T15:00:00Z"));
    onTestFinished(() => void vi.useRealTimers());
    const user = userEvent.setup();
    const { fetchMock } = renderUsage();
    await screen.findByText("No charges.");
    await user.click(screen.getByRole("combobox", { name: "Charge status" }));
    await user.click(await screen.findByRole("option", { name: "Every failure" }));
    const filtered = () =>
      urls(fetchMock, "/charges")
        .filter((url) => url.includes("status=failed"))
        .map((url) => new URL(url, "http://x").searchParams);
    await waitFor(() => expect(filtered().length).toBeGreaterThan(0));
    const first = filtered().at(-1)!;
    const span = (params: URLSearchParams) => (Date.parse(params.get("to")!) - Date.parse(params.get("from")!)) / 86_400_000 + 1;
    expect(span(first)).toBe(31);
    expect(screen.getByText(`${first.get("from")} to ${first.get("to")}`)).toBeTruthy();
    const earlier = screen.getByRole("button", { name: "Earlier days" });
    await user.click(earlier);
    await waitFor(() => expect(filtered().some((params) => params.get("to")! < first.get("from")!)).toBe(true));
    // Twice back reaches the oldest day kept, today and the 90 days before it, then no further (Sol 7b-6 round 2).
    await user.click(earlier);
    await waitFor(() => expect(earlier.hasAttribute("disabled")).toBe(true));
    const last = filtered().at(-1)!;
    expect((Date.parse(first.get("to")!) - Date.parse(last.get("from")!)) / 86_400_000 + 1).toBe(91);
    expect(span(last)).toBeLessThanOrEqual(31);
    expect(filtered().every((params) => !params.has("before"))).toBe(true);
  });
});

describe("ChargeMeasure", () => {
  it("shows a token charge's units correction, whose token columns are empty (Neon 7b-6 round 2)", () => {
    render(<ChargeMeasure tokens={null} charge={{ unit: "tokens", units: -1_200, session_ms: null }} />);
    expect(screen.getByText("-1,200")).toBeTruthy();
  });
});
