import { afterEach, describe, expect, it, vi } from "vitest";
import { cleanup, screen, waitFor, within } from "@testing-library/react";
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

/** Ticks "I'll update this app later" for one app, and confirms it. */
async function setAside(name: string) {
  const row = (await screen.findByRole("link", { name })).closest("li") as HTMLElement;
  await userEvent.click(within(row).getByRole("checkbox"));
  await userEvent.click(within(await screen.findByRole("dialog", { name: `Let “${name}” stop working?` })).getByRole("button", { name: "Yes, it can stop working" }));
  await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
}

/** Sets aside every app of PREPARATION that isn't ready, so finishing is allowed. */
async function setAsideUnready() {
  for (const name of ["Backend", "Worker", "Phone", "Tablet"]) await setAside(name);
}

describe("what each app still needs", () => {
  const server = (overrides: Partial<ReturnType<typeof serverApps>[number]>) => ({ appId: "a", name: "A", readyKeys: 0, readyKeyLastUsedAt: null, oldKeys: [OLD_CI], ...overrides });

  it("leads a server app from a new key, to a request with it, to revoking the old one", () => {
    expect(serverAppProgress(server({}))).toBe("todo");
    expect(serverAppProgress(server({ readyKeys: 1 }))).toBe("waiting");
    expect(serverAppProgress(server({ readyKeys: 1, readyKeyLastUsedAt: "2026-12-02T00:00:00.000Z" }))).toBe("todo");
    expect(serverAppProgress(server({ readyKeys: 1, readyKeyLastUsedAt: "2026-12-02T00:00:00.000Z", oldKeys: [] }))).toBe("done");
    expect(serverAppProgress(server({ oldKeys: [] }))).toBe("done");
  });

  it("leads an iOS app from a new key, to a release that sends it", () => {
    expect(PREPARATION.ios_apps.map(iosAppProgress)).toEqual(["todo", "waiting", "done"]);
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
  it("lists every app in one fixed order, with its steps only where something is left", async () => {
    gateway({ "GET /v2/admin/split-keys": { body: PREPARING } });
    renderPage();
    // The list is step 2, under way, after the passkey of step 1.
    await screen.findByRole("list", { name: "Your apps" });
    expect(document.querySelector('[aria-current="step"]')?.textContent).toMatch(/^2Update your apps/u);
    expect(screen.getByText("Your passkey is made.")).toBeTruthy();
    const names = within(screen.getByRole("list", { name: "Your apps" }))
      .getAllByRole("link")
      .map((link) => link.textContent)
      .filter((name) => name !== "New key");
    // Server apps, then iOS apps, as the gateway lists them: progress never moves an app.
    expect(names).toEqual(["Backend", "Worker", "Done app", "Phone", "Tablet", "Watch"]);

    // Backend uses its new key: it is migrated only once you revoke the old key, its last step, now current.
    const backend = screen.getByRole("link", { name: "Backend" }).closest("li") as HTMLElement;
    expect(within(backend).getByText("To do")).toBeTruthy();
    const backendSteps = within(within(backend).getByRole("list", { name: "Steps for Backend" })).getAllByRole("listitem", { current: "step" });
    expect(backendSteps.map((step) => step.querySelector("p")?.textContent)).toEqual(["Revoke the old key to avoid confusion. It will stop working after the migration is finished anyway."]);
    expect(within(within(backend).getByRole("list", { name: "Old keys of Backend" })).getByText("CI")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Backend" }).getAttribute("href")).toBe("/apps/backend/keys");

    // Worker's steps: a new key, then its server code on v2's endpoint, and a test request.
    const workerSteps = within(screen.getByRole("list", { name: "Steps for Worker" }));
    expect(workerSteps.getAllByRole("listitem").map((step) => step.querySelector("p")?.textContent)).toEqual([
      "Make a new secret key.",
      "Replace the old key with the new secret key in your server code.",
      "Test your server app by sending at least one request with the new secret key.",
      "Revoke the old key to avoid confusion. It will stop working after the migration is finished anyway.",
    ]);
    expect(workerSteps.getAllByRole("listitem")[1]!.textContent).toContain("Make sure your server calls the v2 endpoint: /v2/apps/worker/");
    // Without a key, only the first step is current.
    expect(workerSteps.getAllByRole("listitem").map((step) => step.getAttribute("aria-current"))).toEqual(["step", null, null, null]);
    // Its old key is named only once it is time to revoke it.
    const worker = screen.getByRole("link", { name: "Worker" }).closest("li") as HTMLElement;
    expect(within(worker).queryByText("Old laptop")).toBeNull();

    const done = screen.getByRole("link", { name: "Done app" }).closest("li") as HTMLElement;
    expect(within(done).getByText("Migrated")).toBeTruthy();
    // A migrated app keeps the steps you did, all ticked, behind one click.
    expect(within(done).queryByRole("list", { name: "Steps for Done app" })).toBeNull();
    await userEvent.click(within(done).getByRole("button", { name: "Show completed steps" }));
    expect(within(within(done).getByRole("list", { name: "Steps for Done app" })).getAllByLabelText("Done")).toHaveLength(4);

    const phone = screen.getByRole("link", { name: "Phone" }).closest("li") as HTMLElement;
    expect(within(phone).getByRole("button", { name: /new key/iu })).toBeTruthy();
    // Tablet has its key: only the release and its first use are left.
    const tabletSteps = within(screen.getByRole("list", { name: "Steps for Tablet" }));
    expect(tabletSteps.getAllByLabelText("Done")).toHaveLength(1);
    // With its key made, every step left is current, and the last one waits for a request.
    expect(tabletSteps.getAllByRole("listitem").filter((step) => step.getAttribute("aria-current") === "step")).toHaveLength(2);
    expect(tabletSteps.getByRole("status", { name: "Waiting for a request with the new key" })).toBeTruthy();
    expect(tabletSteps.getByRole("button", { name: "Check again" })).toBeTruthy();
    expect(tabletSteps.getByText(/Swift package 2\.x or newer/u)).toBeTruthy();
    // Nothing to do for provider keys, so they are not listed.
    expect(screen.queryByText(/Stored provider keys/u)).toBeNull();
    // Backend, Worker, Phone and Tablet aren't migrated, so finishing waits.
    expect(screen.getByText(/^Review each app in the list above\./u)).toBeTruthy();
    expect(screen.getByRole("button", { name: "Finish migration" }).hasAttribute("disabled")).toBe(true);
  });

  it("sets an app aside for later only after you confirm that it stops working, and then lets you finish", async () => {
    gateway({ "GET /v2/admin/split-keys": { body: PREPARING } });
    renderPage();
    let phone = (await screen.findByRole("link", { name: "Phone" })).closest("li") as HTMLElement;
    await userEvent.click(within(phone).getByRole("checkbox"));
    const dialog = await screen.findByRole("dialog", { name: "Let “Phone” stop working?" });
    expect(within(dialog).getByText(/installs of “Phone” that send no publishable key can't get new tokens/u)).toBeTruthy();
    await userEvent.click(within(dialog).getByRole("button", { name: "Cancel" }));
    expect(within(phone).getByRole("checkbox").getAttribute("aria-checked")).toBe("false");

    await setAside("Phone");
    // The decision is shown alone: the steps are hidden until you untick it.
    expect(within(phone).getByText("Will stop working")).toBeTruthy();
    expect(within(phone).queryByRole("list", { name: "Steps for Phone" })).toBeNull();
    await setAside("Worker");
    expect(screen.getByRole("button", { name: "Finish migration" }).hasAttribute("disabled")).toBe(true);
    await setAside("Tablet");
    await setAside("Backend");
    expect(screen.queryByText(/^Review each app in the list above\./u)).toBeNull();
    expect(screen.getByRole("button", { name: "Finish migration" }).hasAttribute("disabled")).toBe(false);
    // The choice is remembered in this browser: a new visit shows it still made.
    cleanup();
    renderPage();
    expect(within(await screen.findByRole("link", { name: "Phone" }).then((link) => link.closest("li") as HTMLElement)).getByText("Will stop working")).toBeTruthy();
    phone = screen.getByRole("link", { name: "Phone" }).closest("li") as HTMLElement;
    // Unticking needs no confirmation, and finishing waits again.
    await userEvent.click(within(phone).getByRole("checkbox"));
    expect(screen.queryByRole("dialog")).toBeNull();
    expect(within(phone).getByRole("list", { name: "Steps for Phone" })).toBeTruthy();
    expect(screen.getByRole("button", { name: "Finish migration" }).hasAttribute("disabled")).toBe(true);
  });

  it("finishes only once the warning is confirmed, revoking exactly the keys it listed, and then says the migration is complete", async () => {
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
    await setAsideUnready();
    await userEvent.click(screen.getByRole("button", { name: "Finish migration" }));
    const dialog = await screen.findByRole("dialog");
    // The summary: the apps set aside, each old key, and the migrated apps that keep working.
    const rows = (name: string) =>
      within(within(dialog).getByRole("table", { name }))
        .getAllByRole("row")
        .slice(1)
        .map((row) => [...row.querySelectorAll("td")].map((cell) => cell.textContent));
    expect(rows("These apps stop working until you update them")).toEqual([
      ["Backend", "Server"],
      ["Worker", "Server"],
      ["Phone", "iOS"],
      ["Tablet", "iOS"],
    ]);
    expect(rows("These old keys will be revoked when you click Finish migration").map(([key, app]) => [key, app])).toEqual([
      ["CI agw_AbCdEfGh…", "Backend"],
      ["Old laptop agw_ZyXwVuTs…", "Worker"],
    ]);
    expect(rows("These apps are migrated and keep working")).toEqual([
      ["Done app", "Server"],
      ["Watch", "iOS"],
    ]);
    // One tick for each part that breaks something, and finishing needs both.
    const turnOn = within(dialog).getByRole("button", { name: "Confirm and finish migration" });
    await userEvent.click(within(dialog).getByRole("checkbox", { name: /these apps will stop working/u }));
    expect(turnOn.hasAttribute("disabled")).toBe(true);
    await userEvent.click(within(dialog).getByRole("checkbox", { name: /these keys will be revoked/u }));
    await userEvent.click(turnOn);

    await waitFor(() => expect(api.sent("POST /v2/admin/split-keys/finish")).toEqual([{ unenrolled_api_keys: [OLD_CI.id, OLD_LAPTOP.id] }]));
    expect(success).toHaveBeenCalledWith("Migration finished. 2 old keys were revoked.");
    expect(await screen.findByText("Migration complete")).toBeTruthy();
    expect(screen.getByText(/Split keys are on\. Your provider keys open only together with a key you hold/u)).toBeTruthy();
  });

  it("shows a refused finish as the server words it, and needs a new tick when the list read again has changed", async () => {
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
    await setAsideUnready();
    await userEvent.click(screen.getByRole("button", { name: "Finish migration" }));
    const dialog = await screen.findByRole("dialog");
    const appsTick = within(dialog).getByRole("checkbox", { name: /these apps will stop working/u });
    const keysTick = within(dialog).getByRole("checkbox", { name: /these keys will be revoked/u });
    await userEvent.click(appsTick);
    await userEvent.click(keysTick);
    await userEvent.click(within(dialog).getByRole("button", { name: "Confirm and finish migration" }));
    await waitFor(() => expect(error).toHaveBeenCalledWith("Some app keys without a keyslot are not in unenrolled_api_keys"));
    expect(await within(dialog).findByText(/Added later/u)).toBeTruthy();
    // Only the list that changed needs its tick again.
    expect(keysTick.getAttribute("aria-checked")).toBe("false");
    expect(appsTick.getAttribute("aria-checked")).toBe("true");
    expect(within(dialog).getByRole("button", { name: "Confirm and finish migration" }).hasAttribute("disabled")).toBe(true);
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
    const ci = (await screen.findByText("CI")).closest("li") as HTMLElement;
    await userEvent.click(within(ci).getByRole("button", { name: "Revoke old key" }));
    await userEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Revoke key" }));
    await waitFor(() => expect(api.sent(`POST /v2/admin/apps/backend/keys/${OLD_CI.id}/revoke`)).toHaveLength(1));
    await waitFor(() => expect(screen.queryByRole("list", { name: "Old keys of Backend" })).toBeNull());
    const backend = screen.getByRole("link", { name: "Backend" }).closest("li") as HTMLElement;
    expect(within(backend).getByText("Migrated")).toBeTruthy();
  });

  it("makes a server app's new key in the browser, sends only its hash, public key and keyslot, and shows the key even once its step is done", async () => {
    const passkeys = fakePasskeys();
    const account = await splitAccount(passkeys, { mode: "migrating", migration: PREPARATION });
    const routes: Record<string, Route> = {
      ...account.routes,
      // Once the key is saved, the progress read again says Worker has it: its step is done, and its button goes.
      "POST /v2/admin/apps/worker/keys/sealed": () => {
        const before = routes["GET /v2/admin/split-keys"] as Answer;
        const server_apps = PREPARATION.server_apps!.map((app) => (app.app_id === "worker" ? { ...app, ready_keys: 1 } : app));
        routes["GET /v2/admin/split-keys"] = { body: { ...(before.body as SplitKeys), migration: { ...PREPARATION, server_apps } } };
        return {
          status: 201,
          body: { id: "key_x", name: "Old laptop", key_prefix: "agw_xxxxxxxx", status: "active", created_at: "2026-12-03T00:00:00.000Z", last_used_at: null },
        };
      },
    };
    const api = gateway(routes);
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
    // The button that made it is gone, and the key is still on screen until you say you saved it.
    await waitFor(() => expect(within(worker).queryByRole("button", { name: /new key/iu })).toBeNull());
    expect((screen.getByLabelText("Secret key") as HTMLInputElement).value).toBe(key);
    await userEvent.click(screen.getByRole("button", { name: "I’ve saved this key" }));
    expect(screen.queryByLabelText("Secret key")).toBeNull();
  });

  it("makes an iOS app's publishable key here too, without leaving the page", async () => {
    const passkeys = fakePasskeys();
    const account = await splitAccount(passkeys, { mode: "migrating", migration: PREPARATION });
    const api = gateway({
      ...account.routes,
      "POST /v2/admin/apps/phone/keys/sealed": {
        status: 201,
        body: { id: "shr_x", name: "First version", key_prefix: "shr_x", status: "active", created_at: "2026-12-03T00:00:00.000Z", last_used_at: null },
      },
    });
    const { router } = renderPage();
    const phone = (await screen.findByRole("link", { name: "Phone" })).closest("li") as HTMLElement;
    const newKey = within(phone).getByRole("button", { name: /new key/iu });
    await waitFor(() => expect(newKey.hasAttribute("disabled")).toBe(false));
    await userEvent.click(newKey);
    expect((screen.getByLabelText(/key name/iu) as HTMLInputElement).value).toBe("First version");
    await userEvent.click(screen.getByRole("button", { name: "Make key" }));

    const share = ((await screen.findByLabelText("Publishable key")) as HTMLInputElement).value;
    const [body] = api.sent("POST /v2/admin/apps/phone/keys/sealed");
    expect(share.startsWith(`${body.id}.`)).toBe(true);
    expect(router.location.pathname).toBe("/split-keys");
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
  it("shows only the steps, starting with a passkey, while split keys are off", async () => {
    gateway({ "GET /v2/admin/split-keys": { body: SPLIT_OFF } });
    renderPage();
    expect(await screen.findByRole("heading", { name: "Migrate to split keys" })).toBeTruthy();
    expect(screen.getByText(/^Follow these steps/u)).toBeTruthy();
    // How split keys work is told in the invitation and in Settings, never here.
    expect(screen.queryByText(/How .Split Keys. works/u)).toBeNull();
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
    expect(await screen.findByRole("button", { name: "Make a passkey" })).toBeTruthy();
  });

  it("says setup is complete once split keys are on", async () => {
    gateway({ "GET /v2/admin/split-keys": { body: ON } });
    renderPage();
    expect(await screen.findByText("Migration complete")).toBeTruthy();
    expect(screen.getByRole("link", { name: "Settings → Split keys" }).getAttribute("href")).toBe("/settings/split-keys");
    expect(screen.queryByRole("button", { name: "Finish migration" })).toBeNull();
  });
});
