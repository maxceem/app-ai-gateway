import { afterEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Route, Routes } from "react-router-dom";
import { MigrateBanner } from "./migrate-banner";
import { MigrateInvite } from "./migrate-invite";
import { SplitKeysSetupPage } from "@/pages/split-keys-setup";
import { fakePasskeys } from "@/test/passkeys";
import { renderAuthenticated } from "@/test/render";
import { SPLIT_OFF } from "@/test/split-keys";

afterEach(() => {
  vi.unstubAllGlobals();
  localStorage.clear();
});

/** The gateway, answering the split-key state as given, and a turn-off as remembered. */
function gateway(state: Record<string, unknown>) {
  let current = state;
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const route = `${init?.method ?? "GET"} ${String(input)}`;
    if (route === "GET /v2/admin/split-keys") return Response.json(current);
    if (route === "POST /v2/admin/split-keys/turn-off") {
      current = { ...state, turned_off_at: "2026-12-07T00:00:00.000Z" };
      return Response.json(current);
    }
    return Response.json({ error: { code: "not_found", message: "Not found" } }, { status: 404 });
  });
  vi.stubGlobal("fetch", fetchMock);
  return fetchMock;
}

const withSetupPage = (
  <>
    <MigrateInvite />
    <Routes>
      <Route path="/split-keys" element={<SplitKeysSetupPage />} />
      <Route path="*" element={null} />
    </Routes>
  </>
);

describe("the invitation to migrate to V2", () => {
  it("opens again from the sidebar's Start migration, after it was answered", async () => {
    localStorage.setItem("agw.migrate-v2-answered.acct-1", "2026-12-01T00:00:00.000Z");
    gateway(SPLIT_OFF);
    renderAuthenticated(
      <>
        <MigrateBanner />
        {withSetupPage}
      </>,
      { route: "/apps" },
    );
    await userEvent.click(await screen.findByRole("button", { name: /Migrate to V2/u }));
    const dialog = await screen.findByRole("dialog", { name: "Migrate to V2" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Migrate later" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
  });

  it("asks once in this browser; Migrate later closes it for good and changes nothing else", async () => {
    gateway(SPLIT_OFF);
    const first = renderAuthenticated(withSetupPage, { route: "/apps" });
    expect(await screen.findByRole("dialog", { name: "Migrate to V2" })).toBeTruthy();
    expect(screen.getByText(/Your apps keep working either way/u)).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Migrate later" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(first.router.location.pathname).toBe("/apps");
    first.unmount();

    // Opened again, it is not asked.
    const again = renderAuthenticated(withSetupPage, { route: "/apps" });
    await waitFor(() => expect(again.client.getQueryData(["split-keys"])).toBeDefined());
    expect(screen.queryByRole("dialog")).toBeNull();
  });

  it("starts the migration: step 1 is under way, with its passkey dialog open", async () => {
    fakePasskeys();
    gateway(SPLIT_OFF);
    const { router } = renderAuthenticated(withSetupPage, { route: "/apps" });
    await userEvent.click(await screen.findByRole("button", { name: "Start migration" }));
    await waitFor(() => expect(router.location.pathname).toBe("/split-keys"));
    // The invitation already said how it works.
    expect(screen.queryByText("How “Split Keys” works")).toBeNull();
    expect(document.querySelector('[aria-current="step"]')?.textContent).toMatch(/^1Make a passkey/u);
    expect(await screen.findByRole("dialog", { name: "Make a passkey" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Make a passkey" })).toBeTruthy();
  });

  it("can be answered with Disable split keys, behind its warning; cancelling the warning comes back", async () => {
    const fetchMock = gateway(SPLIT_OFF);
    const { client } = renderAuthenticated(withSetupPage, { route: "/apps" });
    await userEvent.click(await screen.findByRole("button", { name: "Disable split keys" }));
    const warning = await screen.findByRole("dialog", { name: "Disable split keys?" });
    await userEvent.click(within(warning).getByRole("button", { name: "Cancel" }));
    expect(await screen.findByRole("dialog", { name: "Migrate to V2" })).toBeTruthy();

    await userEvent.click(screen.getByRole("button", { name: "Disable split keys" }));
    await userEvent.click(within(await screen.findByRole("dialog", { name: "Disable split keys?" })).getByRole("button", { name: "Disable split keys" }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(fetchMock.mock.calls.filter(([input, init]) => init?.method === "POST" && String(input) === "/v2/admin/split-keys/turn-off").map(([, init]) => init?.body)).toEqual(["{}"]);
    await waitFor(() => expect(client.getQueryData<{ turned_off_at?: string }>(["split-keys"])?.turned_off_at).toBeDefined());
  });

  it("is not shown to an account with split keys on by default, nor once someone turned them off", async () => {
    for (const state of [{ ...SPLIT_OFF, on_by_default: true }, { ...SPLIT_OFF, turned_off_at: "2026-12-07T00:00:00.000Z" }]) {
      gateway(state);
      const { client, unmount } = renderAuthenticated(<MigrateInvite />, { route: "/apps" });
      await waitFor(() => expect(client.getQueryData(["split-keys"])).toBeDefined());
      expect(screen.queryByRole("dialog")).toBeNull();
      unmount();
      vi.unstubAllGlobals();
    }
  });

  it("is not shown once split keys are being prepared or on, nor to someone who can't make the change", async () => {
    for (const mode of ["migrating", "on"] as const) {
      gateway({ ...SPLIT_OFF, mode });
      const { client, unmount } = renderAuthenticated(<MigrateInvite />, { route: "/apps" });
      await waitFor(() => expect(client.getQueryData(["split-keys"])).toBeDefined());
      expect(screen.queryByRole("dialog")).toBeNull();
      unmount();
      vi.unstubAllGlobals();
    }

    gateway(SPLIT_OFF);
    renderAuthenticated(<MigrateInvite />, { route: "/apps", session: { role: "member" } });
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(vi.mocked(fetch)).not.toHaveBeenCalled();
  });
});
