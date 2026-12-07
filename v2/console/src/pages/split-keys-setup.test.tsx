import { afterEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { iosAppProgress, serverAppProgress, serverApps, SplitKeysSetupPage } from "./split-keys-setup";
import type { SplitKeys } from "@/lib/split-keys";
import { fakePasskeys } from "@/test/passkeys";
import { renderAuthenticated } from "@/test/render";
import { holdsRoot, SPLIT_OFF, splitAccount } from "@/test/split-keys";

type Answer = { status?: number; body: unknown };
type Route = Answer | ((body: any) => Answer);

/** The gateway's routes, by `METHOD path`: a route may be a function of the request's body. */
function gateway(routes: Record<string, Route>) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const route = routes[`${init?.method ?? "GET"} ${String(input)}`];
    if (route === undefined) return Response.json({ error: { code: "not_found", message: "Not found" } }, { status: 404 });
    const answer = typeof route === "function" ? route(init?.body === undefined ? undefined : JSON.parse(String(init.body))) : route;
    return Response.json(answer.body, { status: answer.status ?? 200 });
  });
  vi.stubGlobal("fetch", fetchMock);
  return {
    sent: (route: string) =>
      fetchMock.mock.calls
        .filter(([input, init]) => `${init?.method ?? "GET"} ${String(input)}` === route)
        .map(([, init]) => (init?.body === undefined ? undefined : JSON.parse(String(init.body)))),
    /** Whether any request carried `secret`, in its address or its body. */
    leaked: (secret: string) => fetchMock.mock.calls.some(([input, init]) => String(input).includes(secret) || String(init?.body ?? "").includes(secret)),
  };
}

type Preparation = NonNullable<SplitKeys["migration"]>;

const OLD_CI = { id: "key_aaaaaaaaaaaaaaaaaaaa", name: "CI", key_prefix: "agw_AbCdEfGh", app_id: "backend", app_name: "Backend", last_used_at: "2026-12-01T00:00:00.000Z" };
const OLD_LAPTOP = { id: "key_bbbbbbbbbbbbbbbbbbbb", name: "Old laptop", key_prefix: "agw_ZyXwVuTs", app_id: "worker", app_name: "Worker", last_used_at: null };

const PREPARATION: Preparation = {
  started_at: "2026-12-01T00:00:00.000Z",
  api_keys: { active: 3, enrolled: 1 },
  unenrolled_api_keys: [OLD_CI, OLD_LAPTOP],
  ios_apps: [
    { app_id: "phone", name: "Phone", active_keys: 0, key_last_used_at: null },
    { app_id: "tablet", name: "Tablet", active_keys: 1, key_last_used_at: null },
    { app_id: "watch", name: "Watch", active_keys: 1, key_last_used_at: "2026-12-02T00:00:00.000Z" },
  ],
  server_apps: [
    { app_id: "backend", name: "Backend", ready_keys: 1, ready_key_last_used_at: "2026-12-02T00:00:00.000Z" },
    { app_id: "worker", name: "Worker", ready_keys: 0, ready_key_last_used_at: null },
    { app_id: "done", name: "Done app", ready_keys: 1, ready_key_last_used_at: "2026-12-02T00:00:00.000Z" },
  ],
  stored_keys: 3,
};

const PASSKEY = { id: "psk_aaaaaaaaaaaaaaaaaaaa", name: "Laptop", credential_id: "Y3JlZGVudGlhbC1pZC0wMQ", created_at: "2026-11-20T00:00:00.000Z" };
const PREPARING: SplitKeys = { ...SPLIT_OFF, mode: "migrating", root_public_key: "A".repeat(43), passkeys: [PASSKEY], migration: PREPARATION };
const ON: SplitKeys = { ...PREPARING, mode: "on", migration: null };

const renderPage = () => renderAuthenticated(<SplitKeysSetupPage />, { route: "/split-keys" });

afterEach(() => vi.unstubAllGlobals());

describe("what each app still needs", () => {
  const server = (overrides: Partial<ReturnType<typeof serverApps>[number]>) => ({ appId: "a", name: "A", readyKeys: 0, readyKeyLastUsedAt: null, oldKeys: [OLD_CI], ...overrides });

  it("leads a server app from a new key, to using it, to revoking the old one", () => {
    expect(serverAppProgress(server({}))).toMatchObject({ progress: "todo", next: expect.stringMatching(/^Make a new secret key/u) });
    expect(serverAppProgress(server({ readyKeys: 1 }))).toMatchObject({ progress: "waiting", next: expect.stringMatching(/^Put the new key in your server/u) });
    expect(serverAppProgress(server({ readyKeys: 1, readyKeyLastUsedAt: "2026-12-02T00:00:00.000Z" }))).toMatchObject({
      progress: "todo",
      next: "Your server uses the new key. Revoke the old one.",
    });
    expect(serverAppProgress(server({ readyKeys: 1, oldKeys: [] }))).toMatchObject({ progress: "done" });
    expect(serverAppProgress(server({ oldKeys: [] }))).toMatchObject({ progress: "done" });
  });

  it("leads an iOS app from a share, to a release that sends it", () => {
    expect(iosAppProgress(PREPARATION.ios_apps[0]!).progress).toBe("todo");
    expect(iosAppProgress(PREPARATION.ios_apps[1]!).progress).toBe("waiting");
    expect(iosAppProgress(PREPARATION.ios_apps[2]!).progress).toBe("done");
  });

  it("lists each server app with its old keys, and no row for an old key of an app that no longer uses app keys", () => {
    expect(serverApps(PREPARATION).map((app) => [app.appId, app.oldKeys.map((key) => key.id)])).toEqual([
      ["backend", [OLD_CI.id]],
      ["worker", [OLD_LAPTOP.id]],
      ["done", []],
    ]);
    expect(serverApps({ ...PREPARATION, server_apps: [] })).toEqual([]);
  });
});

describe("while the account prepares", () => {
  it("lists every app in one list, what needs you first, with details only where something is left", async () => {
    gateway({ "GET /v2/admin/split-keys": { body: PREPARING } });
    renderPage();
    // The list is step 2, under way, after the passkey of step 1.
    await screen.findByRole("list", { name: "Your apps" });
    expect(document.querySelector('[aria-current="step"]')?.textContent).toMatch(/^2Update your apps/u);
    expect(screen.getByLabelText("Done")).toBeTruthy();
    const names = within(screen.getByRole("list", { name: "Your apps" }))
      .getAllByRole("link")
      .map((link) => link.textContent)
      .filter((name) => name !== "New key");
    // To do (Backend, Worker, Phone), then waiting for the app (Tablet), then ready (Done app, Watch).
    expect(names).toEqual(["Backend", "Worker", "Phone", "Tablet", "Done app", "Watch"]);

    const backend = screen.getByRole("link", { name: "Backend" }).closest("li") as HTMLElement;
    expect(within(backend).getByText("Your server uses the new key. Revoke the old one.")).toBeTruthy();
    expect(within(within(backend).getByRole("list", { name: "Old keys of Backend" })).getByText("CI")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Backend" }).getAttribute("href")).toBe("/apps/backend/keys");

    const worker = screen.getByRole("link", { name: "Worker" }).closest("li") as HTMLElement;
    expect(within(worker).getByText(/^Make a new secret key/u)).toBeTruthy();
    // Its old key is named only once it is time to revoke it.
    expect(within(worker).queryByText("Old laptop")).toBeNull();

    const done = screen.getByRole("link", { name: "Done app" }).closest("li") as HTMLElement;
    expect(within(done).getByText("Ready")).toBeTruthy();
    expect(within(done).queryByRole("button")).toBeNull();

    const phone = screen.getByRole("link", { name: "Phone" }).closest("li") as HTMLElement;
    expect(within(phone).getByRole("link", { name: "New key" }).getAttribute("href")).toBe("/apps/phone/keys");
    expect(within(phone).getByText("Make a new publishable key, and release an app update that includes it.")).toBeTruthy();
    const tablet = screen.getByRole("link", { name: "Tablet" }).closest("li") as HTMLElement;
    expect(within(tablet).getByText(/^Release an app update that includes the new key/u)).toBeTruthy();
    // Nothing to do for provider keys, so they are not listed.
    expect(screen.queryByText(/Stored provider keys/u)).toBeNull();
    // Backend, Worker, Phone and Tablet aren't ready.
    expect(screen.getByText(/4 apps aren't ready yet/u)).toBeTruthy();
  });

  it("turns on only once the warning is confirmed, revoking exactly the keys it listed, and then says setup is complete", async () => {
    const success = vi.spyOn(toast, "success");
    let state = PREPARING;
    const api = gateway({
      "GET /v2/admin/split-keys": () => ({ body: state }),
      "POST /v2/admin/split-keys/finish": () => {
        state = ON;
        return { body: { mode: "on", revoked_api_keys: [OLD_CI.id, OLD_LAPTOP.id] } };
      },
    });
    renderPage();
    await userEvent.click(await screen.findByRole("button", { name: "Turn split keys on" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(within(dialog).getByRole("list", { name: "Old secret keys turning on revokes" })).getAllByRole("listitem")).toHaveLength(2);
    expect(within(within(dialog).getByRole("list", { name: "iOS apps without a key" })).getByText("Phone")).toBeTruthy();
    expect(within(within(dialog).getByRole("list", { name: "iOS apps whose key is not used yet" })).getByText("Tablet")).toBeTruthy();
    expect(within(dialog).queryByText("Watch")).toBeNull();
    const turnOn = within(dialog).getByRole("button", { name: "Turn split keys on" });
    expect(turnOn.hasAttribute("disabled")).toBe(true);
    await userEvent.click(within(dialog).getByRole("checkbox"));
    await userEvent.click(turnOn);

    await waitFor(() => expect(api.sent("POST /v2/admin/split-keys/finish")).toEqual([{ unenrolled_api_keys: [OLD_CI.id, OLD_LAPTOP.id] }]));
    expect(success).toHaveBeenCalledWith("Split keys are on. 2 old keys were revoked.");
    expect(await screen.findByText("Migration complete")).toBeTruthy();
    expect(screen.getByText(/Split keys are on\. Your provider keys open only together with a key you hold/u)).toBeTruthy();
  });

  it("shows a refused turn-on as the server words it, and needs a new tick when the list read again has changed", async () => {
    const error = vi.spyOn(toast, "error");
    const later = { ...OLD_LAPTOP, id: "key_cccccccccccccccccccc", name: "Added later" };
    let state = PREPARING;
    const api = gateway({
      "GET /v2/admin/split-keys": () => ({ body: state }),
      "POST /v2/admin/split-keys/finish": () => {
        state = { ...PREPARING, migration: { ...PREPARATION, unenrolled_api_keys: [...PREPARATION.unenrolled_api_keys, later] } };
        return { status: 409, body: { error: { code: "conflict", message: "Some app keys without a keyslot are not in unenrolled_api_keys" } } };
      },
    });
    renderPage();
    await userEvent.click(await screen.findByRole("button", { name: "Turn split keys on" }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(within(dialog).getByRole("checkbox"));
    await userEvent.click(within(dialog).getByRole("button", { name: "Turn split keys on" }));
    await waitFor(() => expect(error).toHaveBeenCalledWith("Some app keys without a keyslot are not in unenrolled_api_keys"));
    expect(await within(dialog).findByText(/Added later/u)).toBeTruthy();
    expect(within(dialog).getByRole("checkbox").getAttribute("aria-checked")).toBe("false");
    expect(within(dialog).getByRole("button", { name: "Turn split keys on" }).hasAttribute("disabled")).toBe(true);
    expect(api.sent("POST /v2/admin/split-keys/finish")).toHaveLength(1);
  });

  it("revokes an old key after a confirmation, and reads the progress again", async () => {
    let state = PREPARING;
    const api = gateway({
      "GET /v2/admin/split-keys": () => ({ body: state }),
      [`POST /v2/admin/apps/backend/keys/${OLD_CI.id}/revoke`]: () => {
        state = { ...PREPARING, migration: { ...PREPARATION, unenrolled_api_keys: [OLD_LAPTOP] } };
        return { body: { ...OLD_CI, status: "revoked", created_at: "2026-11-01T00:00:00.000Z" } };
      },
    });
    renderPage();
    await userEvent.click(await screen.findByRole("button", { name: "Revoke CI" }));
    await userEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Revoke key" }));
    await waitFor(() => expect(api.sent(`POST /v2/admin/apps/backend/keys/${OLD_CI.id}/revoke`)).toHaveLength(1));
    await waitFor(() => expect(screen.queryByRole("list", { name: "Old keys of Backend" })).toBeNull());
    const backend = screen.getByRole("link", { name: "Backend" }).closest("li") as HTMLElement;
    expect(within(backend).getByText("Ready")).toBeTruthy();
  });

  it("makes a server app's new key in the browser, and sends only its hash, public key and keyslot", async () => {
    const passkeys = fakePasskeys();
    const account = await splitAccount(passkeys, { mode: "migrating", migration: PREPARATION });
    const api = gateway({
      ...account.routes,
      "POST /v2/admin/apps/worker/keys/sealed": {
        status: 201,
        body: { id: "key_x", name: "Old laptop", key_prefix: "agw_xxxxxxxx", status: "active", created_at: "2026-12-03T00:00:00.000Z", last_used_at: null },
      },
    });
    renderPage();
    const worker = (await screen.findByRole("link", { name: "Worker" })).closest("li") as HTMLElement;
    const newKey = within(worker).getByRole("button", { name: /new key/iu });
    await waitFor(() => expect(newKey.hasAttribute("disabled")).toBe(false));
    await userEvent.click(newKey);
    // Named after the key it replaces.
    expect((screen.getByLabelText(/key name/iu) as HTMLInputElement).value).toBe("Old laptop");
    await userEvent.click(screen.getByRole("button", { name: "Make key" }));

    const key = ((await screen.findByLabelText("Secret key")) as HTMLInputElement).value;
    expect(key).toMatch(/^sec_[0-9A-Za-z]{48}$/u);
    const [body] = api.sent("POST /v2/admin/apps/worker/keys/sealed");
    expect(body).toMatchObject({ name: "Old laptop", key_prefix: key.slice(0, 12), root_public_key: account.rootPublicKey });
    expect(await holdsRoot(key, body.id, "api_key", body.sealed_root, account.rootPublicKey)).toBe(true);
    expect(api.leaked(key)).toBe(false);
  });

  it("keeps a new key's dialog open when the progress can't be read again, and says so", async () => {
    const passkeys = fakePasskeys();
    const account = await splitAccount(passkeys, { mode: "migrating", migration: PREPARATION });
    const routes: Record<string, Route> = {
      ...account.routes,
      // Once the key is saved, reading the progress again fails.
      "POST /v2/admin/apps/worker/keys/sealed": () => {
        routes["GET /v2/admin/split-keys"] = { status: 500, body: { error: { code: "internal_error", message: "Try again later" } } };
        return {
          status: 201,
          body: { id: "key_x", name: "Old laptop", key_prefix: "agw_xxxxxxxx", status: "active", created_at: "2026-12-03T00:00:00.000Z", last_used_at: null },
        };
      },
    };
    gateway(routes);
    renderPage();
    const worker = (await screen.findByRole("link", { name: "Worker" })).closest("li") as HTMLElement;
    const newKey = within(worker).getByRole("button", { name: /new key/iu });
    await waitFor(() => expect(newKey.hasAttribute("disabled")).toBe(false));
    await userEvent.click(newKey);
    await userEvent.click(screen.getByRole("button", { name: "Make key" }));

    expect(await screen.findByText("Could not refresh")).toBeTruthy();
    expect((screen.getByLabelText("Secret key") as HTMLInputElement).value).toMatch(/^sec_/u);
  });
});

describe("before and after preparing", () => {
  it("explains V2 and starts with a passkey while split keys are off", async () => {
    gateway({ "GET /v2/admin/split-keys": { body: SPLIT_OFF } });
    renderPage();
    expect(await screen.findByRole("heading", { name: "Migrate to split keys" })).toBeTruthy();
    expect(screen.getByText("Three steps")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Make a passkey" })).toBeTruthy();
    expect(screen.queryByText("Split keys are disabled")).toBeNull();
  });

  it("lets someone who never said no choose not to use split keys, behind the warning", async () => {
    let state: SplitKeys = SPLIT_OFF;
    const api = gateway({
      "GET /v2/admin/split-keys": () => ({ body: state }),
      "POST /v2/admin/split-keys/turn-off": () => {
        state = { ...SPLIT_OFF, turned_off_at: "2026-12-07T00:00:00.000Z" };
        return { body: state };
      },
    });
    renderPage();
    await userEvent.click(await screen.findByRole("button", { name: "Disable split keys" }));
    const dialog = await screen.findByRole("dialog", { name: "Disable split keys?" });
    expect(within(dialog).getByText(/less safe/u)).toBeTruthy();
    await userEvent.click(within(dialog).getByRole("button", { name: "Disable split keys" }));
    await waitFor(() => expect(api.sent("POST /v2/admin/split-keys/turn-off")).toEqual([{}]));
    // Once the choice is made, the page says so, and is only how to turn split keys on again.
    expect(await screen.findByText("Split keys are disabled")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Disable split keys" })).toBeNull();
    expect(screen.getByRole("button", { name: "Make a passkey" })).toBeTruthy();
  });

  it("stops the migration while preparing, inline, behind a confirmation", async () => {
    let state: SplitKeys = PREPARING;
    const api = gateway({
      "GET /v2/admin/split-keys": () => ({ body: state }),
      "POST /v2/admin/split-keys/turn-off": () => {
        state = { ...SPLIT_OFF, turned_off_at: "2026-12-07T00:00:00.000Z" };
        return { body: state };
      },
    });
    renderPage();
    await userEvent.click(await screen.findByRole("button", { name: "Stop the migration" }));
    const dialog = await screen.findByRole("dialog", { name: "Stop the migration?" });
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(api.sent("POST /v2/admin/split-keys/turn-off")).toHaveLength(0);
    await userEvent.click(screen.getByRole("button", { name: "Stop the migration" }));
    await userEvent.click(within(await screen.findByRole("dialog", { name: "Stop the migration?" })).getByRole("button", { name: "Stop the migration" }));
    await waitFor(() => expect(api.sent("POST /v2/admin/split-keys/turn-off")).toEqual([{}]));
    expect(await screen.findByRole("heading", { name: "Three steps" })).toBeTruthy();
  });

  it("says setup is complete once split keys are on", async () => {
    gateway({ "GET /v2/admin/split-keys": { body: ON } });
    renderPage();
    expect(await screen.findByText("Migration complete")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Settings → Split keys" }).getAttribute("href")).toBe("/settings/split-keys");
    expect(screen.queryByRole("button", { name: "Turn split keys on" })).toBeNull();
  });
});
