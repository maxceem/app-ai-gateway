/**

 * App keys, of server apps and iOS apps, with split keys on or moving (plan
 * step 8j): made in this browser after the passkey unlocks the account's root,
 * shown once, and never sent anywhere. With split keys off, a server app's
 * keys are made as before, and an iOS app has none.
 */
import { afterEach, describe, expect, it, onTestFinished, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Route, Routes } from "react-router-dom";
import { toast } from "sonner";
import { AppDetailPage } from "./app-detail";
import { AppsPage } from "./apps";
import { SidebarContent } from "@/components/app-sidebar";
import { testApp } from "@/test/fixtures";
import { fakePasskeys } from "@/test/passkeys";
import { membership, renderAuthenticated, testSession } from "@/test/render";
import { firstPasskeyGateway, holdsRoot, SPLIT_OFF, splitAccount } from "@/test/split-keys";

/** Why the open dialog's last try failed: shown in the dialog, not in a toast that goes before it is read. */
const dialogFailure = () => within(screen.getByRole("dialog")).queryByRole("alert")?.textContent ?? "";

const APP_URL = "/v2/admin/apps/my-app";
const NO_KEYS = { body: { app_id: "my-app", keys: [] } };
const ATTEST_APP = testApp({
  config: {
    ...testApp().config,
    authentication: { type: "apple_app_attest", end_user: { source: "app_install" }, app_attest: { team_id: "ABCDE12345", bundle_id: "com.example.app", environments: ["production"], verify_on: "every_request" } },
  },
});

type Answer = { status?: number; body: unknown };
const NO_USAGE = { charges: 0, failed: 0, unpriced: 0, cost_nano: 0, cost_usd: 0, input_tokens: 0, cached_input_tokens: 0, cache_write_tokens: 0, output_tokens: 0, session_ms: 0 };

/** Routes by `METHOD path`; any other read is the app itself, as in the app page's own tests. */
function stub(routes: Record<string, Answer>, app = testApp(), gateway?: ReturnType<typeof firstPasskeyGateway>) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const answer =
      (await gateway?.answer(`${init?.method ?? "GET"} ${url}`, init?.body === undefined ? "" : String(init.body))) ??
      routes[`${init?.method ?? "GET"} ${url}`] ??
      (url === `${APP_URL}/snippet`
        ? { body: { app_id: "my-app", base_url: "https://gateway.test", examples: [], notes: [] } }
        : url === `${APP_URL}/check`
          ? { body: { app_id: "my-app", ready: true, providers: [], limitations: [] } }
          : url === "/v2/admin/providers"
            ? { body: { providers: [] } }
            : url.startsWith(`${APP_URL}/charges`)
              ? { body: { app_id: "my-app", limit: 1, next_before: null, charges: [] } }
              : url.startsWith(`${APP_URL}/usage`)
                ? { body: { app_id: "my-app", month: "2026-11", ...NO_USAGE, first_usage_day: null } }
                : { body: { app } });
    return Response.json(answer.body, { status: answer.status ?? 200 });
  });
  vi.stubGlobal("fetch", fetchMock);
  const calls = () => fetchMock.mock.calls.map(([input, init]) => ({ route: `${init?.method ?? "GET"} ${String(input)}`, body: init?.body === undefined ? "" : String(init.body) }));
  return {
    fetchMock,
    calls,
    sent: (route: string) => calls().filter((call) => call.route === route).map((call) => JSON.parse(call.body)),
    /** Whether a value left the page: in any request's address or body. */
    leaked: (value: string) => calls().some((call) => call.route.includes(value) || call.body.includes(value)),
  };
}

function renderTab(tab: string) {
  return renderAuthenticated(
    <Routes>
      <Route path="/apps/:appId/:tab" element={<AppDetailPage />} />
    </Routes>,
    { route: `/apps/my-app/${tab}` },
  );
}

/** The page beside the sidebar, which lists the app's sections and names it, as in v1. */
function renderWithRail(tab: string) {
  return renderAuthenticated(
    <>
      <SidebarContent />
      <Routes>
        <Route path="/apps/:appId/:tab" element={<AppDetailPage />} />
      </Routes>
    </>,
    { route: `/apps/my-app/${tab}` },
  );
}

async function createKey() {
  await userEvent.click(await screen.findByRole("button", { name: /new key/i }));
  await userEvent.type(screen.getByLabelText(/key name/i), "CI");
  await userEvent.click(screen.getByRole("button", { name: /create key/i }));
}

const SEALED_KEY_ANSWER = { status: 201, body: { id: "key_x", name: "CI", key_prefix: "agw_xxxxxxxx", status: "active", created_at: "2026-11-29T00:00:00.000Z", last_used_at: null } };

afterEach(() => vi.unstubAllGlobals());

describe("app keys", () => {
  // While split keys are being prepared, the same hook makes the key: split-keys-setup.test.tsx makes one then.
  it("are made in the browser with split keys on, and only the hash, public key and keyslot are sent", async () => {
    const passkeys = fakePasskeys();
    const account = await splitAccount(passkeys);
    const api = stub({ ...account.routes, [`GET ${APP_URL}/keys`]: NO_KEYS, [`POST ${APP_URL}/keys/sealed`]: SEALED_KEY_ANSWER });
    renderTab("keys");
    await createKey();

    const key = ((await screen.findByLabelText("Secret key")) as HTMLInputElement).value;
    expect(key).toMatch(/^sec_[0-9A-Za-z]{48}$/u);
    expect(screen.getByText(/Put it in your server. Never put it in an iOS app./u)).toBeTruthy();
    expect(passkeys.get).toHaveBeenCalledOnce();
    const [body] = api.sent(`POST ${APP_URL}/keys/sealed`);
    expect(body).toMatchObject({ name: "CI", key_prefix: key.slice(0, 12), root_public_key: account.rootPublicKey });
    expect(await holdsRoot(key, body.id, "api_key", body.sealed_root, account.rootPublicKey)).toBe(true);
    expect(api.sent(`POST ${APP_URL}/keys`)).toHaveLength(0);
    expect(api.leaked(key)).toBe(false);
  });

  it("open the first key's dialog once for a new app, and call later keys by their own name", async () => {
    const account = await splitAccount(fakePasskeys());
    stub({ ...account.routes, [`GET ${APP_URL}/keys`]: NO_KEYS });
    const { router } = renderAuthenticated(
      <Routes>
        <Route path="/apps/:appId/:tab" element={<AppDetailPage />} />
      </Routes>,
      { route: "/apps/my-app/keys", state: { newKey: true } },
    );
    expect(await screen.findByRole("dialog", { name: "Create the app's first secret key" })).toBeTruthy();
    // The flag leaves the history entry, so a reload or a step back doesn't open the dialog again.
    await waitFor(() => expect(router.location.state ?? null).toBeNull());
    await userEvent.click(screen.getByRole("button", { name: "Cancel" }));
    await userEvent.click(await screen.findByRole("button", { name: /new key/i }));
    expect(await screen.findByRole("dialog", { name: "Create a secret key" })).toBeTruthy();
  });

  it("shows the server's 409 as it is", async () => {
    const account = await splitAccount(fakePasskeys());
    const message = "The account's root is not the one this keyslot was sealed to; unlock again and make the credential again";
    stub({ ...account.routes, [`GET ${APP_URL}/keys`]: NO_KEYS, [`POST ${APP_URL}/keys/sealed`]: { status: 409, body: { error: { code: "conflict", message } } } });
    renderTab("keys");
    await createKey();
    await waitFor(() => expect(dialogFailure()).toBe(message));
  });

  it("are made on the server as before with split keys off, with no passkey prompt", async () => {
    const passkeys = fakePasskeys();
    const api = stub({
      "GET /v2/admin/split-keys": { body: SPLIT_OFF },
      [`GET ${APP_URL}/keys`]: NO_KEYS,
      [`POST ${APP_URL}/keys`]: { body: { id: "k2", name: "CI", key: "agw_app_new", key_prefix: "agw_app_", created_at: "2026-11-01T00:00:00.000Z" } },
    });
    renderTab("keys");
    await createKey();
    expect(await screen.findByDisplayValue("agw_app_new")).toBeTruthy();
    expect(passkeys.get).not.toHaveBeenCalled();
    expect(api.sent(`POST ${APP_URL}/keys`)).toEqual([{ name: "CI" }]);
    // The state reads are the only new requests: on opening the tab, and again right before the server makes the key.
    expect(api.calls().filter((call) => call.route.includes("split-keys")).map((call) => call.route)).toEqual(["GET /v2/admin/split-keys", "GET /v2/admin/split-keys"]);
  });

  it("are not made on the server when another tab turned split keys on meanwhile (Sol, #282 round 1)", async () => {
    const passkeys = fakePasskeys();
    const account = await splitAccount(passkeys);
    let state = SPLIT_OFF;
    const api = stub({ [`GET ${APP_URL}/keys`]: NO_KEYS });
    const route = api.fetchMock.getMockImplementation()!;
    api.fetchMock.mockImplementation(async (input, init) =>
      String(input) === "/v2/admin/split-keys" ? Response.json(state) : route(input, init),
    );
    renderTab("keys");
    await userEvent.click(await screen.findByRole("button", { name: /new key/i }));
    state = account.state;
    await userEvent.type(screen.getByLabelText(/key name/i), "CI");
    await userEvent.click(screen.getByRole("button", { name: /create key/i }));
    await waitFor(() => expect(dialogFailure()).toMatch(/^Split keys are on for this account now/u));
    expect(api.calls().some((call) => call.route === `POST ${APP_URL}/keys`)).toBe(false);
    expect(passkeys.get).not.toHaveBeenCalled();
    // The tab now knows: trying again makes the key in this browser, with the passkey.
    await userEvent.click(screen.getByRole("button", { name: /create key/i }));
    await waitFor(() => expect(passkeys.get).toHaveBeenCalled());
    expect(api.calls().some((call) => call.route === `POST ${APP_URL}/keys`)).toBe(false);
  });

  it("are never made on the server when the split-key state can't be read (Gemini Neon, #282 round 1)", async () => {
    const failing = { status: 503, body: { error: { code: "service_unavailable", message: "D1 is down" } } };
    let reads = 0;
    const api = stub({ [`GET ${APP_URL}/keys`]: NO_KEYS });
    const route = api.fetchMock.getMockImplementation()!;
    // First the page's read fails; then the page's read works but the read again before the create fails.
    for (const failFirst of [true, false]) {
      reads = 0;
      api.fetchMock.mockImplementation(async (input, init) => {
        if (String(input) !== "/v2/admin/split-keys") return route(input, init);
        reads += 1;
        return failFirst || reads > 1 ? Response.json(failing.body, { status: failing.status }) : Response.json(SPLIT_OFF);
      });
      const view = renderTab("keys");
      await createKey();
      await waitFor(() => expect(dialogFailure()).toMatch(/^Could not read whether split keys are on/u));
      expect(api.calls().some((call) => call.route === `POST ${APP_URL}/keys`)).toBe(false);
      view.unmount();
    }
  });

  it("are made on the server only when the state read again says off in so many words (Sol, #282 round 2)", async () => {
    const api = stub({ [`GET ${APP_URL}/keys`]: NO_KEYS });
    const route = api.fetchMock.getMockImplementation()!;
    // An empty body and an HTML page both read as no answer: one of them is enough.
    for (const answer of [() => new Response("", { status: 200 }), () => Response.json({ ...SPLIT_OFF, mode: "paused" })]) {
      let reads = 0;
      api.fetchMock.mockImplementation(async (input, init) => {
        if (String(input) !== "/v2/admin/split-keys") return route(input, init);
        reads += 1;
        return reads === 1 ? Response.json(SPLIT_OFF) : answer();
      });
      const view = renderTab("keys");
      await createKey();
      await waitFor(() => expect(dialogFailure()).toMatch(/^Could not read whether split keys are on/u));
      expect(api.calls().some((call) => call.route === `POST ${APP_URL}/keys`)).toBe(false);
      view.unmount();
    }
  });

  it("say a supported browser is needed, and can't be made, in a browser without passkeys (Sol, #282 round 1)", async () => {
    const account = await splitAccount(fakePasskeys());
    vi.stubGlobal("PublicKeyCredential", undefined);
    stub({ ...account.routes, [`GET ${APP_URL}/keys`]: NO_KEYS });
    renderTab("keys");
    expect(await screen.findByText("A supported browser is needed")).toBeTruthy();
    expect(screen.getByRole("button", { name: /new key/i }).hasAttribute("disabled")).toBe(true);
  });
});

describe("the first key of an account with split keys on by default", () => {
  const SETUP_ROUTES = ["POST /v2/admin/split-keys/turn-on", "POST /v2/admin/split-keys/finish", "POST /v2/admin/split-keys/passkeys/psk_aaaaaaaaaaaaaaaaaaaa/unlock"];

  it("makes the passkey in the same dialog, sets split keys up, then makes the key with the new root", async () => {
    const passkeys = fakePasskeys();
    const gateway = firstPasskeyGateway();
    const api = stub({ [`GET ${APP_URL}/keys`]: NO_KEYS, [`POST ${APP_URL}/keys/sealed`]: SEALED_KEY_ANSWER }, testApp(), gateway);
    renderTab("keys");
    await userEvent.click(await screen.findByRole("button", { name: /new key/i }));
    // Making the passkey is part of creating the key: only the button's passkey icon says so, and nothing offers a way out.
    const dialog = screen.getByRole("dialog");
    expect(within(dialog).getByRole("button", { name: "Create key" }).querySelector("svg[aria-hidden]")).not.toBeNull();
    expect(within(dialog).queryAllByText(/passkey|split keys/iu)).toHaveLength(0);
    expect(within(dialog).queryByRole("button", { name: "Disable split keys" })).toBeNull();
    await userEvent.type(screen.getByLabelText(/key name/i), "CI");
    await userEvent.click(screen.getByRole("button", { name: "Create key" }));

    const key = ((await screen.findByLabelText("Secret key")) as HTMLInputElement).value;
    expect(passkeys.create).toHaveBeenCalledOnce();
    expect(passkeys.get).not.toHaveBeenCalled();
    const routes = api.calls().map((call) => call.route);
    const order = [...SETUP_ROUTES, `POST ${APP_URL}/keys/sealed`].map((route) => routes.indexOf(route));
    expect(order.every((at) => at >= 0)).toBe(true);
    expect([...order].sort((a, b) => a - b)).toEqual(order);
    expect(api.sent("POST /v2/admin/split-keys/finish")).toEqual([{ unenrolled_api_keys: [] }]);
    const [body] = api.sent(`POST ${APP_URL}/keys/sealed`);
    expect(await holdsRoot(key, body.id, "api_key", body.sealed_root, gateway.rootPublicKey())).toBe(true);
    expect(api.sent(`POST ${APP_URL}/keys`)).toHaveLength(0);
    expect(api.leaked(key)).toBe(false);
  });

  it("asks to confirm with the new passkey when the authenticator gives its key only on use", async () => {
    const passkeys = fakePasskeys({ prfAtCreate: false });
    const gateway = firstPasskeyGateway();
    const api = stub({ [`GET ${APP_URL}/keys`]: NO_KEYS, [`POST ${APP_URL}/keys/sealed`]: SEALED_KEY_ANSWER }, testApp(), gateway);
    renderTab("keys");
    await userEvent.click(await screen.findByRole("button", { name: /new key/i }));
    await userEvent.type(screen.getByLabelText(/key name/i), "CI");
    await userEvent.click(screen.getByRole("button", { name: "Create key" }));
    await userEvent.click(await screen.findByRole("button", { name: "Confirm with the passkey" }));
    expect(((await screen.findByLabelText("Secret key")) as HTMLInputElement).value).toMatch(/^sec_/u);
    expect(passkeys.create).toHaveBeenCalledOnce();
    expect(passkeys.get).toHaveBeenCalledOnce();
    expect(api.sent("POST /v2/admin/split-keys/turn-on")).toHaveLength(1);
  });

  it("makes an iOS app's first key the same way, on its Publishable keys section, which its old address still opens", async () => {
    fakePasskeys();
    const gateway = firstPasskeyGateway();
    const api = stub(
      {
        [`GET ${APP_URL}/keys`]: NO_KEYS,
        [`POST ${APP_URL}/keys/sealed`]: { status: 201, body: { id: "shr_new", name: "First version", key_prefix: "shr_new", status: "active", created_at: "2026-12-07T00:00:00.000Z", last_used_at: null } },
      },
      ATTEST_APP,
      gateway,
    );
    renderWithRail("ios-shares");
    expect((await screen.findByRole("link", { name: "Publishable keys" })).getAttribute("aria-current")).toBe("page");
    await userEvent.click(await screen.findByRole("button", { name: /new key/i }));
    await userEvent.click(screen.getByLabelText(/key name/i));
    await userEvent.paste("First version");
    await userEvent.click(screen.getByRole("button", { name: "Create key" }));
    const share = ((await screen.findByLabelText("Publishable key")) as HTMLInputElement).value;
    expect(screen.getByText(/so it.s safe to put in your iOS app\./u)).toBeTruthy();
    const [body] = api.sent(`POST ${APP_URL}/keys/sealed`);
    expect(body).not.toHaveProperty("key_hash");
    expect(await holdsRoot(share, body.id, "ios_share", body.sealed_root, gateway.rootPublicKey())).toBe(true);
    expect(api.sent("POST /v2/admin/split-keys/finish")).toHaveLength(1);
  });

  it("offers not to use split keys only after the passkey failed, behind its warning, and makes no key then", async () => {
    fakePasskeys({ prf: false });
    const api = stub({
      [`GET ${APP_URL}/keys`]: NO_KEYS,
      "GET /v2/admin/split-keys": { body: { ...SPLIT_OFF, on_by_default: true } },
      "POST /v2/admin/split-keys/turn-off": { body: { ...SPLIT_OFF, turned_off_at: "2026-12-07T00:00:00.000Z" } },
    });
    renderTab("keys");
    await userEvent.click(await screen.findByRole("button", { name: /new key/i }));
    await userEvent.type(screen.getByLabelText(/key name/i), "CI");
    await userEvent.click(screen.getByRole("button", { name: "Create key" }));
    await waitFor(() => expect(within(screen.getByRole("dialog")).queryByRole("alert")).not.toBeNull());
    await userEvent.click(screen.getByRole("button", { name: "Disable split keys" }));
    const confirm = await screen.findByRole("dialog", { name: "Disable split keys?" });
    expect(within(confirm).getByText(/less safe, and we strongly recommend against it/u)).toBeTruthy();
    await userEvent.click(within(confirm).getByRole("button", { name: "Disable split keys" }));
    await waitFor(() => expect(api.sent("POST /v2/admin/split-keys/turn-off")).toEqual([{}]));
    expect(api.calls().some((call) => call.route.includes("/keys/sealed") || call.route === `POST ${APP_URL}/keys`)).toBe(false);
  });
});

describe("an iOS app's keys", () => {
  it("have no section with split keys off, are never asked for, and their address opens Auth policy", async () => {
    const api = stub({ "GET /v2/admin/split-keys": { body: SPLIT_OFF } }, ATTEST_APP);
    renderWithRail("keys");
    expect(await screen.findByRole("heading", { name: "Auth policy" })).toBeTruthy();
    expect(await screen.findByRole("link", { name: "Provider access" })).toBeTruthy();
    expect(screen.queryByRole("link", { name: "Publishable keys" })).toBeNull();
    expect(api.calls().some((call) => call.route === `GET ${APP_URL}/keys`)).toBe(false);
  });
  it("are listed with when each was made and last used, made in the browser, shown once, and revoked", async () => {
    const passkeys = fakePasskeys();
    const account = await splitAccount(passkeys);
    const KEYS = {
      app_id: "my-app",
      keys: [
        { id: "shr_aaaaaaaaaaaaaaaaaaaa", name: "Release 1.0", key_prefix: "shr_aaaaaaaa", status: "active", created_at: "2026-11-21T00:00:00.000Z", last_used_at: "2026-11-28T00:00:00.000Z" },
        { id: "shr_bbbbbbbbbbbbbbbbbbbb", name: "Beta", key_prefix: "shr_bbbbbbbb", status: "revoked", created_at: "2026-11-20T00:00:00.000Z", last_used_at: null },
      ],
    };
    const api = stub(
      {
        ...account.routes,
        [`GET ${APP_URL}/keys`]: { body: KEYS },
        [`POST ${APP_URL}/keys/sealed`]: { status: 201, body: { id: "shr_new", name: "Release 2.0", key_prefix: "shr_new", status: "active", created_at: "2026-11-29T00:00:00.000Z", last_used_at: null } },
        [`POST ${APP_URL}/keys/shr_aaaaaaaaaaaaaaaaaaaa/revoke`]: { body: { app_id: "my-app", key: { ...KEYS.keys[0], status: "revoked" } } },
      },
      ATTEST_APP,
    );
    renderTab("keys");
    const row = (await screen.findByText("Release 1.0")).closest("tr")!;
    expect(within(row).getByText("shr_aaaaaaaa…")).toBeTruthy();
    expect(within(row).getAllByRole("time")).toHaveLength(2);
    expect(within(screen.getByText("Beta").closest("tr")!).getByText("Never")).toBeTruthy();

    await userEvent.click(screen.getByRole("button", { name: /new key/i }));
    await userEvent.click(screen.getByLabelText(/key name/i));
    await userEvent.paste("Release 2.0");
    await userEvent.click(screen.getByRole("button", { name: "Create key" }));
    const share = ((await screen.findByLabelText("Publishable key")) as HTMLInputElement).value;
    const [body] = api.sent(`POST ${APP_URL}/keys/sealed`);
    expect(share.startsWith(`${body.id}.`)).toBe(true);
    expect(body).toMatchObject({ name: "Release 2.0", root_public_key: account.rootPublicKey });
    expect(await holdsRoot(share, body.id, "ios_share", body.sealed_root, account.rootPublicKey)).toBe(true);
    expect(api.leaked(share.slice(body.id.length + 1))).toBe(false);
    await userEvent.click(screen.getByRole("button", { name: /saved this key/i }));

    // A revoked key gets no menu.
    expect(within(screen.getByText("Beta").closest("tr")!).queryByRole("button", { name: "Actions for Beta" })).toBeNull();
    await userEvent.click(within(screen.getByText("Release 1.0").closest("tr")!).getByRole("button", { name: "Actions for Release 1.0" }));
    await userEvent.click(within(await screen.findByRole("menu")).getByRole("menuitem", { name: "Revoke key" }));
    await userEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Revoke key" }));
    await waitFor(() => expect(api.calls().some((call) => call.route === `POST ${APP_URL}/keys/shr_aaaaaaaaaaaaaaaaaaaa/revoke`)).toBe(true));
  });
});

describe("creating a server app", () => {
  async function createServerApp() {
    await userEvent.click(await screen.findByRole("button", { name: /new app/i }));
    await userEvent.click(screen.getByLabelText("Application name"));
    await userEvent.paste("Backend");
    await userEvent.click(screen.getByRole("radio", { name: /server/i }));
    await userEvent.click(screen.getByRole("button", { name: "Next" }));
    await userEvent.click(screen.getByRole("radio", { name: /Don't identify users/ }));
    await userEvent.click(screen.getByRole("button", { name: /create app/i }));
  }

  it("creates nothing when the split-key state can't be read (Gemini Neon, #282 round 1)", async () => {
    const error = vi.spyOn(toast, "error");
    const api = stub({
      "GET /v2/admin/apps": { body: { apps: [] } },
      "GET /v2/admin/split-keys": { status: 503, body: { error: { code: "service_unavailable", message: "D1 is down" } } },
    });
    renderAuthenticated(<AppsPage />);
    await createServerApp();
    await waitFor(() => expect(error).toHaveBeenCalledWith(expect.stringMatching(/^Could not read whether split keys are on/u)));
    expect(api.sent("POST /v2/admin/apps")).toHaveLength(0);
  });

  it("creates nothing when the state read says neither off, on nor moving (Sol, #282 round 2)", async () => {
    const error = vi.spyOn(toast, "error");
    const api = stub({ "GET /v2/admin/apps": { body: { apps: [] } }, "GET /v2/admin/split-keys": { body: { error: "not json the gateway sends" } } });
    renderAuthenticated(<AppsPage />);
    await createServerApp();
    await waitFor(() => expect(error).toHaveBeenCalledWith(expect.stringMatching(/^Could not read whether split keys are on/u)));
    expect(api.sent("POST /v2/admin/apps")).toHaveLength(0);
  });

  it("with split keys on, creates the app with no first key and opens its Keys tab, with no prompt (Fable, #282 round 1)", async () => {
    const passkeys = fakePasskeys();
    const account = await splitAccount(passkeys);
    const api = stub({
      ...account.routes,
      "GET /v2/admin/apps": { body: { apps: [] } },
      "POST /v2/admin/apps": { status: 201, body: { app: testApp({ id: "new-app" }), api_key: null } },
    });
    const { router } = renderAuthenticated(<AppsPage />);
    await createServerApp();
    await waitFor(() => expect(router.location.pathname).toBe("/apps/new-app/keys"));
    expect(api.sent("POST /v2/admin/apps")).toEqual([
      {
        name: "Backend",
        config: { authentication: { type: "api_key", end_user: { source: "none" } }, routing: { all_providers: true, providers: {} } },
        without_first_key: true,
      },
    ]);
    expect(passkeys.get).not.toHaveBeenCalled();
  });

  it("with split keys on by default, creates the app with no first key and opens its first key's dialog", async () => {
    const api = stub({
      "GET /v2/admin/split-keys": { body: { ...SPLIT_OFF, on_by_default: true } },
      "GET /v2/admin/apps": { body: { apps: [] } },
      "POST /v2/admin/apps": { status: 201, body: { app: testApp({ id: "new-app" }), api_key: null, make_key_at: "https://console.test/apps/new-app/keys" } },
    });
    const { router } = renderAuthenticated(<AppsPage />);
    await createServerApp();
    await waitFor(() => expect(router.location.pathname).toBe("/apps/new-app/keys"));
    expect(router.location.state).toEqual({ newKey: true });
    expect(api.sent("POST /v2/admin/apps")[0]).toMatchObject({ without_first_key: true });
  });

  it("asks for a first key as before with split keys off, after reading the state right before", async () => {
    const api = stub({
      "GET /v2/admin/split-keys": { body: SPLIT_OFF },
      "GET /v2/admin/apps": { body: { apps: [] } },
      "POST /v2/admin/apps": { status: 201, body: { app: testApp({ id: "new-app" }), api_key: { id: "k1", name: "Initial key", key: "agw_app_secret", key_prefix: "agw_app_", created_at: "2026-11-29T00:00:00.000Z" } } },
    });
    renderAuthenticated(<AppsPage />);
    await createServerApp();
    expect(await screen.findByDisplayValue("agw_app_secret")).toBeTruthy();
    expect(api.sent("POST /v2/admin/apps")[0]).not.toHaveProperty("without_first_key");
    expect(api.fetchMock.mock.invocationCallOrder[api.calls().findIndex((call) => call.route === "GET /v2/admin/split-keys")]!).toBeLessThan(
      api.fetchMock.mock.invocationCallOrder[api.calls().findIndex((call) => call.route === "POST /v2/admin/apps")]!,
    );
  });
});

describe("a Keys page link for another account (Sol, #284 rounds 2 and 3)", () => {
  /** The console's session as read fresh, with the person a member of `accounts`. */
  const sessionWith = (accounts: { id: string; name: string }[]) => ({
    body: { session: testSession({ accounts: [membership("acct-1", "Acme"), ...accounts.map((entry) => membership(entry.id, entry.name))] }) },
  });

  function at(path: string) {
    window.history.replaceState(null, "", path);
    onTestFinished(() => window.history.replaceState(null, "", "/"));
  }

  it("offers a member to switch this tab to it, and switches as the account menu does", async () => {
    const reload = vi.fn();
    const real = window.location;
    vi.stubGlobal("location", { get href() { return real.href; }, get pathname() { return real.pathname; }, get search() { return real.search; }, get origin() { return real.origin; }, reload });
    at("/apps/my-app/keys?account_id=acct-2");
    const api = stub({
      "GET /v2/admin/session": sessionWith([{ id: "acct-2", name: "Beta" }]),
      "POST /v2/admin/accounts/select": { body: { session: testSession({ account: { id: "acct-2", name: "Beta" } }) } },
    });
    renderTab("keys");
    expect(await screen.findByText("This link is for Beta")).toBeTruthy();
    expect(api.sent(`GET ${APP_URL}/keys`)).toHaveLength(0);
    await userEvent.click(screen.getByRole("button", { name: "Switch to Beta" }));
    await waitFor(() => expect(reload).toHaveBeenCalledOnce());
    expect(api.sent("POST /v2/admin/accounts/select")).toEqual([{ accountId: "acct-2" }]);
    // The reload shows the app's Keys tab, on the new account, with the link's account gone from the address.
    expect(real.pathname).toBe("/apps/my-app/keys");
    expect(real.search).toBe("");
  });

  it("tells anyone else the link is for another account, and shows none of its keys", async () => {
    at("/apps/my-app/keys?account_id=acct-9");
    const api = stub({ "GET /v2/admin/session": sessionWith([]) });
    renderTab("keys");
    expect(await screen.findByText("This link is for another account")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /Switch to/u })).toBeNull();
    expect(api.sent(`GET ${APP_URL}/keys`)).toHaveLength(0);
  });

  it("is ignored on every other page of the app", async () => {
    at("/apps/my-app/settings?account_id=acct-9");
    stub({ "GET /v2/admin/session": sessionWith([]) });
    renderWithRail("settings");
    expect(await screen.findByRole("heading", { name: "Settings" })).toBeTruthy();
    expect(await screen.findByRole("heading", { name: testApp().name })).toBeTruthy();
    expect(screen.queryByText(/This link is for/u)).toBeNull();
  });
});
