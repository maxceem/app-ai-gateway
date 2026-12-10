import { afterEach, describe, expect, it, vi } from "vitest";

import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { fromBase64Url } from "@vault/split.js";
import { SplitKeysSection } from "./split-keys";
import { SplitKeysSetupPage } from "./split-keys-setup";
import { passkeyPublicKey, type SplitKeys } from "@/lib/split-keys";
import { fakePasskeys } from "@/test/passkeys";
import { renderAuthenticated } from "@/test/render";
import { SPLIT_OFF, SPLIT_PASSKEY, SPLIT_SALT, splitAccount } from "@/test/split-keys";

/** Why the open dialog's last try failed: shown in the dialog, not in a toast that goes before it is read. */
const dialogFailure = () => within(screen.getByRole("dialog")).queryByRole("alert")?.textContent ?? "";

type Answer = { status?: number; body: unknown };
type Route = Answer | ((body: any) => Answer);

/** The gateway's split-key routes, by `METHOD path`: a route may be a function of the request's body. */
function gateway(routes: Record<string, Route>) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const route = routes[`${init?.method ?? "GET"} ${String(input)}`];
    if (route === undefined) return Response.json({ error: { code: "not_found", message: "Not found" } }, { status: 404 });
    const answer = typeof route === "function" ? route(init?.body === undefined ? undefined : JSON.parse(String(init.body))) : route;
    return Response.json(answer.body, { status: answer.status ?? 200 });
  });
  vi.stubGlobal("fetch", fetchMock);
  return {
    fetchMock,
    /** The bodies sent to one route. */
    sent: (route: string) =>
      fetchMock.mock.calls
        .filter(([input, init]) => `${init?.method ?? "GET"} ${String(input)}` === route)
        .map(([, init]) => (init?.body === undefined ? undefined : JSON.parse(String(init.body)))),
  };
}

const MIGRATION: NonNullable<SplitKeys["migration"]> = {
  started_at: "2026-11-20T00:00:00.000Z",
  api_keys: { active: 3, enrolled: 1 },
  unenrolled_api_keys: [
    { id: "key_aaaaaaaaaaaaaaaaaaaa", name: "CI", key_prefix: "agw_AbCdEfGh", app_id: "backend", app_name: "Backend", last_used_at: null },
    { id: "key_bbbbbbbbbbbbbbbbbbbb", name: "Old laptop", key_prefix: "agw_ZyXwVuTs", app_id: "backend", app_name: "Backend", last_used_at: null },
  ],
  ios_apps: [
    { app_id: "phone", name: "Phone", active_keys: 0, key_last_used_at: null },
    { app_id: "tablet", name: "Tablet", active_keys: 2, key_last_used_at: "2026-11-21T00:00:00.000Z" },
  ],
  server_apps: [{ app_id: "backend", name: "Backend", ready_keys: 1, ready_key_last_used_at: null }],
  stored_keys: 2,
};

const PASSKEY = { id: "psk_aaaaaaaaaaaaaaaaaaaa", name: "Laptop", credential_id: "Y3JlZGVudGlhbC1pZC0wMQ", created_at: "2026-11-20T00:00:00.000Z" };
const MOVING: SplitKeys = { ...SPLIT_OFF, mode: "migrating", root_public_key: "A".repeat(43), passkeys: [PASSKEY], migration: MIGRATION };
const ON: SplitKeys = { ...MOVING, mode: "on", migration: null };

const renderSection = () => renderAuthenticated(<SplitKeysSection />);
const renderSetup = () => renderAuthenticated(<SplitKeysSetupPage />, { route: "/split-keys" });

afterEach(() => vi.unstubAllGlobals());

describe("preparing for split keys, on the Migrate to split keys page", () => {
  it("makes a passkey with PRF and sends only its id, name and public key", async () => {
    const passkeys = fakePasskeys();
    let state = SPLIT_OFF;
    const api = gateway({
      "GET /v2/admin/split-keys": () => ({ body: state }),
      "POST /v2/admin/split-keys/turn-on": () => {
        state = { ...MOVING, migration: { ...MIGRATION, unenrolled_api_keys: [], ios_apps: [] } };
        return { body: state };
      },
    });
    const { router } = renderSetup();
    const turnOn = await screen.findByRole("button", { name: "Make a passkey" });
    await waitFor(() => expect(turnOn.hasAttribute("disabled")).toBe(false));
    await userEvent.click(turnOn);
    expect(screen.getByRole("dialog", { name: "Make a passkey" })).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Make a passkey" }));

    await waitFor(() => expect(api.sent("POST /v2/admin/split-keys/turn-on")).toHaveLength(1));
    const created = (await passkeys.create.mock.results[0]!.value) as { id: string };
    const request = passkeys.create.mock.calls[0]![0].publicKey!;
    expect(request.authenticatorSelection?.userVerification).toBe("required");
    expect(new Uint8Array(request.extensions!.prf!.eval!.first as ArrayBuffer)).toEqual(fromBase64Url(SPLIT_SALT));
    expect(api.sent("POST /v2/admin/split-keys/turn-on")[0]).toEqual({
      passkey: { credential_id: created.id, name: "Passkey", public_key: await passkeyPublicKey(await passkeys.prfOf(created.id, SPLIT_SALT)) },
    });
    // The page moves on to the list of apps, where the apps' keys are replaced and split keys turned on.
    expect(await screen.findByRole("button", { name: "Finish migration" })).toBeTruthy();
    expect(router.location.pathname).toBe("/split-keys");
  });

  it("asks once more when the passkey gives its PRF output only when it is used", async () => {
    const passkeys = fakePasskeys({ prfAtCreate: false });
    const api = gateway({ "GET /v2/admin/split-keys": { body: SPLIT_OFF }, "POST /v2/admin/split-keys/turn-on": { body: MOVING } });
    renderSetup();
    const turnOn = await screen.findByRole("button", { name: "Make a passkey" });
    await waitFor(() => expect(turnOn.hasAttribute("disabled")).toBe(false));
    await userEvent.click(turnOn);
    await userEvent.click(screen.getByRole("button", { name: "Make a passkey" }));
    await userEvent.click(await screen.findByRole("button", { name: "Confirm with the passkey" }));

    await waitFor(() => expect(api.sent("POST /v2/admin/split-keys/turn-on")).toHaveLength(1));
    const created = (await passkeys.create.mock.results[0]!.value) as { id: string };
    expect(passkeys.get).toHaveBeenCalledOnce();
    expect(api.sent("POST /v2/admin/split-keys/turn-on")[0].passkey.public_key).toBe(await passkeyPublicKey(await passkeys.prfOf(created.id, SPLIT_SALT)));
  });

  it("confirms with the same passkey when turning on failed, so a retry makes no second passkey (Fable, #282 round 1)", async () => {
    const passkeys = fakePasskeys();
    let refuse = true;
    const api = gateway({
      "GET /v2/admin/split-keys": { body: SPLIT_OFF },
      "POST /v2/admin/split-keys/turn-on": () =>
        refuse ? ((refuse = false), { status: 503, body: { error: { code: "service_unavailable", message: "The vault is down" } } }) : { body: MOVING },
    });
    renderSetup();
    const turnOn = await screen.findByRole("button", { name: "Make a passkey" });
    await waitFor(() => expect(turnOn.hasAttribute("disabled")).toBe(false));
    await userEvent.click(turnOn);
    await userEvent.click(screen.getByRole("button", { name: "Make a passkey" }));
    await waitFor(() => expect(dialogFailure()).toBe("The vault is down"));
    await userEvent.click(await screen.findByRole("button", { name: "Confirm with the passkey" }));
    await waitFor(() => expect(api.sent("POST /v2/admin/split-keys/turn-on")).toHaveLength(2));
    const created = (await passkeys.create.mock.results[0]!.value) as { id: string };
    expect(passkeys.create).toHaveBeenCalledOnce();
    expect(api.sent("POST /v2/admin/split-keys/turn-on")[1].passkey.credential_id).toBe(created.id);
  });

  it("says a supported browser is needed, with no way around it", async () => {
    vi.stubGlobal("PublicKeyCredential", undefined);
    gateway({ "GET /v2/admin/split-keys": { body: SPLIT_OFF } });
    renderSetup();
    expect(await screen.findByText("A supported browser is needed")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Make a passkey" }).hasAttribute("disabled")).toBe(true);
  });

  it("turns nothing on when the passkey has no PRF, and names the password manager that saved it", async () => {
    fakePasskeys({ prf: false, aaguid: "d548826e-79b4-db40-a3d8-11116f7e8349" });
    const api = gateway({ "GET /v2/admin/split-keys": { body: SPLIT_OFF } });
    renderSetup();
    const turnOn = await screen.findByRole("button", { name: "Make a passkey" });
    await waitFor(() => expect(turnOn.hasAttribute("disabled")).toBe(false));
    await userEvent.click(turnOn);
    await userEvent.click(screen.getByRole("button", { name: "Make a passkey" }));
    await waitFor(() => expect(dialogFailure()).toMatch(/^Your passkey was made in Bitwarden, but Bitwarden doesn't support the passkey PRF feature that split keys need\./u));
    expect(api.sent("POST /v2/admin/split-keys/turn-on")).toHaveLength(0);
  });

  it("shows the server's refusal as it is", async () => {
    fakePasskeys();
    gateway({
      "GET /v2/admin/split-keys": { body: SPLIT_OFF },
      "POST /v2/admin/split-keys/turn-on": { status: 403, body: { error: { code: "session_required", message: "Only a person signed in to the console can do this" } } },
    });
    renderSetup();
    const turnOn = await screen.findByRole("button", { name: "Make a passkey" });
    await waitFor(() => expect(turnOn.hasAttribute("disabled")).toBe(false));
    await userEvent.click(turnOn);
    await userEvent.click(screen.getByRole("button", { name: "Make a passkey" }));
    await waitFor(() => expect(dialogFailure()).toBe("Only a person signed in to the console can do this"));
  });

  it("leads there from Settings while split keys are off, also after they were turned off", async () => {
    for (const state of [SPLIT_OFF, { ...SPLIT_OFF, turned_off_at: "2026-12-01T00:00:00.000Z" }]) {
      gateway({ "GET /v2/admin/split-keys": { body: state } });
      const { unmount } = renderSection();
      expect((await screen.findByRole("link", { name: "Enable split keys" })).getAttribute("href")).toBe("/split-keys");
      // Disabled on purpose: the warning says what that means.
      expect(screen.queryByText("Split keys are disabled") !== null).toBe(state.turned_off_at !== undefined);
      // No passkey is made in Settings: the page explains split keys first.
      expect(screen.queryByRole("button", { name: /make a passkey|prepare split keys/iu })).toBeNull();
      unmount();
      vi.unstubAllGlobals();
    }
  });
});

describe("while the account prepares", () => {
  it("says split keys protect nothing yet, and leads to the setup page", async () => {
    gateway({ "GET /v2/admin/split-keys": { body: MOVING } });
    renderSection();
    expect(await screen.findByText("Split keys are being set up")).toBeTruthy();
    expect(screen.getByText(/don't protect your provider keys yet/u)).toBeTruthy();
    expect(screen.getByRole("link", { name: "Continue the migration" }).getAttribute("href")).toBe("/split-keys");
    // Turning on is on the setup page only.
    expect(screen.queryByRole("button", { name: /turn split keys on|finish/iu })).toBeNull();
  });

  it("closes an open turn-off confirmation when split keys are turned on in another tab (Sol, #282 round 2)", async () => {
    let state = MOVING;
    const api = gateway({ "GET /v2/admin/split-keys": () => ({ body: state }) });
    const { client } = renderSection();
    await userEvent.click(await screen.findByRole("button", { name: "Turn off split keys" }));
    expect(await screen.findByRole("button", { name: "Turn off" })).toBeTruthy();
    state = ON;
    await client.invalidateQueries();
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.queryByRole("button", { name: "Remove provider keys and turn off" })).toBeNull();
    expect(api.sent("POST /v2/admin/split-keys/turn-off")).toHaveLength(0);
  });

  it("turns off at once, asking for nothing to be entered again", async () => {
    let state = MOVING;
    const api = gateway({
      "GET /v2/admin/split-keys": () => ({ body: state }),
      "POST /v2/admin/split-keys/turn-off": () => {
        state = SPLIT_OFF;
        return { body: state };
      },
    });
    renderSection();
    await userEvent.click(await screen.findByRole("button", { name: "Turn off split keys" }));
    expect(screen.getByText(/nothing needs to be entered again/u)).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Turn off" }));
    await waitFor(() => expect(api.sent("POST /v2/admin/split-keys/turn-off")).toEqual([{}]));
    expect(await screen.findByRole("link", { name: "Enable split keys" })).toBeTruthy();
    expect(screen.queryByText("Split keys are being set up")).toBeNull();
  });
});

describe("once split keys are on", () => {
  it("turns off after a confirmation that says every provider key must be entered again", async () => {
    const api = gateway({ "GET /v2/admin/split-keys": { body: ON }, "POST /v2/admin/split-keys/turn-off": { body: SPLIT_OFF } });
    renderSection();
    expect(await screen.findByText("Split keys are on")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Turn off split keys" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText(/Your apps stop working until you enter every provider key again/u)).toBeTruthy();
    expect(api.sent("POST /v2/admin/split-keys/turn-off")).toHaveLength(0);
    await userEvent.click(within(dialog).getByRole("button", { name: "Remove provider keys and turn off" }));
    await waitFor(() => expect(api.sent("POST /v2/admin/split-keys/turn-off")).toEqual([{ remove_provider_keys: true }]));
  });
});

describe("passkeys (phase 5)", () => {
  it("lists the passkeys, and never offers to remove the last one", async () => {
    gateway({ "GET /v2/admin/split-keys": { body: ON } });
    renderSection();
    const table = await screen.findByRole("table", { name: "Passkeys" });
    expect(within(table).getByText("Laptop")).toBeTruthy();
    const remove = within(table).getByRole("button", { name: "Remove Laptop" });
    expect(remove.hasAttribute("disabled")).toBe(true);
    // The reason is the button's description, shown as its tooltip.
    expect(document.getElementById(remove.getAttribute("aria-describedby")!)?.textContent).toBe("Your last passkey can't be removed. Add another one first.");
  });

  it("adds a passkey in two prompts, the new one and then one that unlocks, and lists it once", async () => {
    const passkeys = fakePasskeys();
    const account = await splitAccount(passkeys);
    let state = account.state;
    const api = gateway({
      ...account.routes,
      "GET /v2/admin/split-keys": () => ({ body: state }),
      "POST /v2/admin/split-keys/passkeys": (body: { id: string; name: string; credential_id: string }) => {
        state = { ...state, passkeys: [...state.passkeys, { id: body.id, name: body.name, credential_id: body.credential_id, created_at: "2026-11-29T00:00:00.000Z" }] };
        return { status: 201, body: state };
      },
    });
    renderSection();
    await userEvent.click(await screen.findByRole("button", { name: "Add a passkey" }));
    await userEvent.type(screen.getByLabelText("Name"), "Phone");
    const make = screen.getByRole("button", { name: "Make the new passkey" });
    await waitFor(() => expect(make.hasAttribute("disabled")).toBe(false));
    await userEvent.click(make);
    await userEvent.click(await screen.findByRole("button", { name: "Unlock and add the passkey" }));
    await waitFor(() => expect(api.sent("POST /v2/admin/split-keys/passkeys")).toHaveLength(1));

    expect(passkeys.create).toHaveBeenCalledOnce();
    expect(passkeys.get).toHaveBeenCalledOnce();
    // The unlock asks only for the passkeys that already unlock.
    expect(passkeys.get.mock.calls[0]![0].publicKey!.allowCredentials).toHaveLength(1);
    const created = (await passkeys.create.mock.results[0]!.value) as { id: string };
    const newPrf = await passkeys.prfOf(created.id, SPLIT_SALT);
    expect(api.sent("POST /v2/admin/split-keys/passkeys")[0]).toMatchObject({
      credential_id: created.id,
      name: "Phone",
      public_key: await passkeyPublicKey(newPrf),
      root_public_key: account.rootPublicKey,
    });
    // The list shows the new passkey, once (Sol and Fable, #284 round 1: two sections once shared a React key).
    const table = await screen.findByRole("table", { name: "Passkeys" });
    await waitFor(() => expect(within(table).getAllByText("Phone")).toHaveLength(1));
    expect(screen.getAllByRole("table", { name: "Passkeys" })).toHaveLength(1);
  });

  it("removes a passkey after a confirmation, and shows the server's refusal as it is", async () => {
    const error = vi.spyOn(toast, "error");
    const two = { ...ON, passkeys: [PASSKEY, { ...PASSKEY, id: "psk_bbbbbbbbbbbbbbbbbbbb", name: "Phone", credential_id: "cGhvbmUtY3JlZGVudGlhbA" }] };
    const message = "This is the account's last passkey, so it can't be removed. Add another passkey first, or turn split keys off.";
    const api = gateway({
      "GET /v2/admin/split-keys": { body: two },
      "DELETE /v2/admin/split-keys/passkeys/psk_bbbbbbbbbbbbbbbbbbbb": { status: 409, body: { error: { code: "conflict", message } } },
    });
    renderSection();
    await userEvent.click(await screen.findByRole("button", { name: "Remove Phone" }));
    await userEvent.click(within(await screen.findByRole("dialog")).getByRole("button", { name: "Remove the passkey" }));
    await waitFor(() => expect(error).toHaveBeenCalledWith(message));
    expect(api.sent("DELETE /v2/admin/split-keys/passkeys/psk_bbbbbbbbbbbbbbbbbbbb")).toHaveLength(1);
  });
});

describe("rotating the root (phase 5)", () => {
  /** An account with split keys on, its passkey's tag, and a key planted with a tag no root made. */
  async function rotating() {
    const passkeys = fakePasskeys();
    const account = await splitAccount(passkeys);
    const planted = { kind: "api_key", id: "key_plantedplantedplan", app_id: "backend", public_key: account.passkeyKey, tag: "A".repeat(86) };
    const credentials = [{ kind: "passkey", id: SPLIT_PASSKEY, app_id: null, public_key: account.passkeyKey, tag: account.passkeyTag }, planted];
    return { passkeys, account, planted, credentials };
  }

  /** Opens the confirmation: nothing is asked for yet. */
  async function openRotation() {
    const open = await screen.findByRole("button", { name: "Rotate the root" });
    await waitFor(() => expect(open.hasAttribute("disabled")).toBe(false));
    await userEvent.click(open);
    const confirm = await screen.findByRole("button", { name: "Remove provider keys and rotate" });
    return { confirm, dialog: confirm.closest<HTMLElement>('[role="dialog"]')! };
  }

  it("asks for the passkey only once confirmed, lists what it leaves out, and sends once after a second yes", async () => {
    const { passkeys, account, planted, credentials } = await rotating();
    let answer: (value: Response) => void = () => undefined;
    const api = gateway({ ...account.routes, "GET /v2/admin/split-keys/credentials": { body: { credentials } } });
    const send = vi.fn(() => new Promise<Response>((resolve) => (answer = resolve)));
    const fetchMock = api.fetchMock.getMockImplementation()!;
    api.fetchMock.mockImplementation(async (input, init) => (`${init?.method} ${String(input)}` === "POST /v2/admin/split-keys/rotate" ? send() : fetchMock(input, init)));
    renderSection();

    const { confirm, dialog } = await openRotation();
    expect(passkeys.get).not.toHaveBeenCalled();
    expect(within(dialog).getByText("You must enter every provider key again.")).toBeTruthy();
    expect(within(dialog).getByText(/revoke or remove it first, then rotate/u)).toBeTruthy();

    await userEvent.click(confirm);
    const again = await within(dialog).findByRole("button", { name: "Rotate without them" });
    expect(passkeys.get).toHaveBeenCalledOnce();
    expect(send).not.toHaveBeenCalled();
    expect(within(within(dialog).getByRole("list", { name: "Credentials the rotation leaves out" })).getByText(planted.id)).toBeTruthy();

    // Two clicks send one request.
    await userEvent.dblClick(again);
    await waitFor(() => expect(send).toHaveBeenCalledOnce());
    const body = JSON.parse(String(api.fetchMock.mock.calls.find(([input, init]) => init?.method === "POST" && String(input).endsWith("/rotate"))![1]!.body));
    expect(body).toMatchObject({ root_public_key: account.rootPublicKey, remove_provider_keys: true, dropped: [{ kind: "api_key", id: planted.id, app_id: "backend", public_key: planted.public_key }] });
    expect(body.keyslots.map((slot: { id: string }) => slot.id)).toEqual([SPLIT_PASSKEY]);

    answer(
      Response.json({
        root_public_key: body.new_root_public_key,
        signing_public_key: body.new_signing_public_key,
        dropped_credentials: [{ kind: "api_key", id: planted.id }],
        provider_connections_without_key: ["openai-main"],
      }),
    );
    const done = await screen.findByRole("status");
    expect(within(done).getByText("Your root was rotated")).toBeTruthy();
    expect(within(within(done).getByRole("list", { name: "Connections whose key must be entered again" })).getByText("openai-main")).toBeTruthy();
    expect(within(done).getByRole("link", { name: "Providers" }).getAttribute("href")).toBe("/providers");
    expect(send).toHaveBeenCalledOnce();
  });

  it("rotates in the same click as the passkey when nothing is left out", async () => {
    const { passkeys, account, credentials } = await rotating();
    const api = gateway({
      ...account.routes,
      "GET /v2/admin/split-keys/credentials": { body: { credentials: credentials.filter((credential) => credential.kind === "passkey") } },
      "POST /v2/admin/split-keys/rotate": { body: { root_public_key: "C".repeat(43), signing_public_key: null, dropped_credentials: [], provider_connections_without_key: [] } },
    });
    renderSection();
    const { confirm } = await openRotation();
    await userEvent.click(confirm);
    expect(await screen.findByText("Your root was rotated")).toBeTruthy();
    expect(passkeys.get).toHaveBeenCalledOnce();
    expect(api.sent("POST /v2/admin/split-keys/rotate")).toHaveLength(1);
  });

  it("drops the rotation, sending nothing, when the root changed after the unlock (Sol and Gemini Neon, #284 round 1)", async () => {
    const error = vi.spyOn(toast, "error");
    const { account, credentials } = await rotating();
    let state = account.state;
    const api = gateway({
      ...account.routes,
      "GET /v2/admin/split-keys": () => ({ body: state }),
      "GET /v2/admin/split-keys/credentials": { body: { credentials } },
    });
    renderSection();
    const { confirm, dialog } = await openRotation();
    await userEvent.click(confirm);
    const again = await within(dialog).findByRole("button", { name: "Rotate without them" });
    // Another tab rotated meanwhile.
    state = { ...state, root_public_key: "B".repeat(43) };
    await userEvent.click(again);
    await waitFor(() => expect(error).toHaveBeenCalledWith(expect.stringMatching(/changed, or could not be read/u)));
    expect(api.sent("POST /v2/admin/split-keys/rotate")).toHaveLength(0);
    await waitFor(() => expect(screen.queryByRole("button", { name: "Rotate without them" })).toBeNull());
  });

  it("sends nothing when the prompt is closed, and a refused rotation is never sent again", async () => {
    const { passkeys, account, credentials } = await rotating();
    const message = "Something changed since the credentials were read; read them again and retry";
    const api = gateway({
      ...account.routes,
      "GET /v2/admin/split-keys/credentials": { body: { credentials } },
      "POST /v2/admin/split-keys/rotate": { status: 409, body: { error: { code: "conflict", message } } },
    });
    renderSection();
    const { confirm, dialog } = await openRotation();
    passkeys.state.refuse = true;
    await userEvent.click(confirm);
    await waitFor(() => expect(dialogFailure()).toMatch(/closed or timed out/u));
    expect(api.sent("GET /v2/admin/split-keys/credentials")).toHaveLength(0);

    passkeys.state.refuse = false;
    await userEvent.click(confirm);
    await userEvent.click(await within(dialog).findByRole("button", { name: "Rotate without them" }));
    await waitFor(() => expect(dialogFailure()).toBe(message));
    expect(api.sent("POST /v2/admin/split-keys/rotate")).toHaveLength(1);
    expect(within(dialog).getByRole("button", { name: "Remove provider keys and rotate" })).toBeTruthy();
  });

  it("is offered only once split keys are on", async () => {
    gateway({ "GET /v2/admin/split-keys": { body: MOVING } });
    renderSection();
    expect(await screen.findByText("Split keys are being set up")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Rotate the root" })).toBeNull();
  });
});
