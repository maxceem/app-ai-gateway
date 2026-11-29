import { afterEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { toast } from "sonner";
import { fromBase64Url } from "@vault/split.js";
import { SplitKeysSection } from "./split-keys";
import { passkeyPublicKey, type SplitKeys } from "@/lib/split-keys";
import { fakePasskeys } from "@/test/passkeys";
import { renderAuthenticated } from "@/test/render";
import { SPLIT_OFF, SPLIT_SALT } from "@/test/split-keys";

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
    { id: "key_aaaaaaaaaaaaaaaaaaaa", name: "CI", key_prefix: "agw_AbCdEfGh", app_id: "backend", app_name: "Backend" },
    { id: "key_bbbbbbbbbbbbbbbbbbbb", name: "Old laptop", key_prefix: "agw_ZyXwVuTs", app_id: "backend", app_name: "Backend" },
  ],
  ios_apps: [
    { app_id: "phone", name: "Phone", active_shares: 0 },
    { app_id: "tablet", name: "Tablet", active_shares: 2 },
  ],
};

const PASSKEY = { id: "psk_aaaaaaaaaaaaaaaaaaaa", name: "Laptop", credential_id: "Y3JlZGVudGlhbC1pZC0wMQ", created_at: "2026-11-20T00:00:00.000Z" };
const MOVING: SplitKeys = { ...SPLIT_OFF, mode: "migrating", root_public_key: "A".repeat(43), passkeys: [PASSKEY], migration: MIGRATION };
const ON: SplitKeys = { ...MOVING, mode: "on", migration: null };

const renderSection = () => renderAuthenticated(<SplitKeysSection />);

afterEach(() => vi.unstubAllGlobals());

describe("turning split keys on", () => {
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
    renderSection();
    expect(await screen.findByText("Off")).toBeTruthy();
    const turnOn = await screen.findByRole("button", { name: "Turn on split keys" });
    await waitFor(() => expect(turnOn.hasAttribute("disabled")).toBe(false));
    await userEvent.click(turnOn);
    expect(screen.getByText(/belongs to this console's address/u)).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Make a passkey and turn on" }));

    await waitFor(() => expect(api.sent("POST /v2/admin/split-keys/turn-on")).toHaveLength(1));
    const created = (await passkeys.create.mock.results[0]!.value) as { id: string };
    const request = passkeys.create.mock.calls[0]![0].publicKey!;
    expect(request.authenticatorSelection?.userVerification).toBe("required");
    expect(new Uint8Array(request.extensions!.prf!.eval!.first as ArrayBuffer)).toEqual(fromBase64Url(SPLIT_SALT));
    expect(api.sent("POST /v2/admin/split-keys/turn-on")[0]).toEqual({
      passkey: { credential_id: created.id, name: "Passkey", public_key: await passkeyPublicKey(await passkeys.prfOf(created.id, SPLIT_SALT)) },
    });
    expect(await screen.findByText("Moving")).toBeTruthy();
  });

  it("asks once more when the passkey gives its PRF output only when it is used", async () => {
    const passkeys = fakePasskeys({ prfAtCreate: false });
    const api = gateway({ "GET /v2/admin/split-keys": { body: SPLIT_OFF }, "POST /v2/admin/split-keys/turn-on": { body: MOVING } });
    renderSection();
    const turnOn = await screen.findByRole("button", { name: "Turn on split keys" });
    await waitFor(() => expect(turnOn.hasAttribute("disabled")).toBe(false));
    await userEvent.click(turnOn);
    await userEvent.click(screen.getByRole("button", { name: "Make a passkey and turn on" }));
    await userEvent.click(await screen.findByRole("button", { name: "Confirm with the passkey" }));

    await waitFor(() => expect(api.sent("POST /v2/admin/split-keys/turn-on")).toHaveLength(1));
    const created = (await passkeys.create.mock.results[0]!.value) as { id: string };
    expect(passkeys.get).toHaveBeenCalledOnce();
    expect(api.sent("POST /v2/admin/split-keys/turn-on")[0].passkey.public_key).toBe(await passkeyPublicKey(await passkeys.prfOf(created.id, SPLIT_SALT)));
  });

  it("confirms with the same passkey when turning on failed, so a retry makes no second passkey (Fable, #282 round 1)", async () => {
    const error = vi.spyOn(toast, "error");
    const passkeys = fakePasskeys();
    let refuse = true;
    const api = gateway({
      "GET /v2/admin/split-keys": { body: SPLIT_OFF },
      "POST /v2/admin/split-keys/turn-on": () =>
        refuse ? ((refuse = false), { status: 503, body: { error: { code: "service_unavailable", message: "The vault is down" } } }) : { body: MOVING },
    });
    renderSection();
    const turnOn = await screen.findByRole("button", { name: "Turn on split keys" });
    await waitFor(() => expect(turnOn.hasAttribute("disabled")).toBe(false));
    await userEvent.click(turnOn);
    await userEvent.click(screen.getByRole("button", { name: "Make a passkey and turn on" }));
    await waitFor(() => expect(error).toHaveBeenCalledWith("The vault is down"));
    await userEvent.click(await screen.findByRole("button", { name: "Confirm with the passkey" }));
    await waitFor(() => expect(api.sent("POST /v2/admin/split-keys/turn-on")).toHaveLength(2));
    const created = (await passkeys.create.mock.results[0]!.value) as { id: string };
    expect(passkeys.create).toHaveBeenCalledOnce();
    expect(api.sent("POST /v2/admin/split-keys/turn-on")[1].passkey.credential_id).toBe(created.id);
  });

  it("says a supported browser is needed, with no way around it", async () => {
    vi.stubGlobal("PublicKeyCredential", undefined);
    gateway({ "GET /v2/admin/split-keys": { body: SPLIT_OFF } });
    renderSection();
    expect(await screen.findByText("A supported browser is needed")).toBeTruthy();
    expect(screen.getByRole("button", { name: "Turn on split keys" }).hasAttribute("disabled")).toBe(true);
  });

  it("turns nothing on when the passkey has no PRF, and says why", async () => {
    const error = vi.spyOn(toast, "error");
    fakePasskeys({ prf: false });
    const api = gateway({ "GET /v2/admin/split-keys": { body: SPLIT_OFF } });
    renderSection();
    const turnOn = await screen.findByRole("button", { name: "Turn on split keys" });
    await waitFor(() => expect(turnOn.hasAttribute("disabled")).toBe(false));
    await userEvent.click(turnOn);
    await userEvent.click(screen.getByRole("button", { name: "Make a passkey and turn on" }));
    await waitFor(() => expect(error).toHaveBeenCalledWith(expect.stringMatching(/can't use split keys/u)));
    expect(api.sent("POST /v2/admin/split-keys/turn-on")).toHaveLength(0);
  });

  it("shows the server's refusal as it is", async () => {
    const error = vi.spyOn(toast, "error");
    fakePasskeys();
    gateway({
      "GET /v2/admin/split-keys": { body: SPLIT_OFF },
      "POST /v2/admin/split-keys/turn-on": { status: 403, body: { error: { code: "session_required", message: "Only a person signed in to the console can do this" } } },
    });
    renderSection();
    const turnOn = await screen.findByRole("button", { name: "Turn on split keys" });
    await waitFor(() => expect(turnOn.hasAttribute("disabled")).toBe(false));
    await userEvent.click(turnOn);
    await userEvent.click(screen.getByRole("button", { name: "Make a passkey and turn on" }));
    await waitFor(() => expect(error).toHaveBeenCalledWith("Only a person signed in to the console can do this"));
  });

});

describe("while the account moves", () => {
  it("shows the keys not moved yet and each iOS app's shares", async () => {
    gateway({ "GET /v2/admin/split-keys": { body: MOVING } });
    renderSection();
    expect(await screen.findByText("Moving")).toBeTruthy();
    expect(screen.getByText("1 of 3")).toBeTruthy();
    const keys = screen.getByRole("table", { name: "App keys not moved yet" });
    expect(within(keys).getByText("CI")).toBeTruthy();
    expect(within(keys).getByText("Old laptop")).toBeTruthy();
    const apps = screen.getByRole("table", { name: "iOS apps and their shares" });
    expect(within(apps).getByText(/needs a share/u).closest("tr")!.textContent).toContain("0");
    expect(within(apps).getByRole("link", { name: "Phone" }).getAttribute("href")).toBe("/apps/phone/ios-shares");
  });

  it("finishes only once the warning is confirmed, revoking exactly the keys it listed", async () => {
    const success = vi.spyOn(toast, "success");
    let state = MOVING;
    const api = gateway({
      "GET /v2/admin/split-keys": () => ({ body: state }),
      "POST /v2/admin/split-keys/finish": () => {
        state = ON;
        return { body: { mode: "on", revoked_api_keys: MIGRATION.unenrolled_api_keys.map((key) => key.id) } };
      },
    });
    renderSection();
    await userEvent.click(await screen.findByRole("button", { name: "Finish" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(within(dialog).getByRole("list", { name: "App keys Finish revokes" })).getAllByRole("listitem")).toHaveLength(2);
    expect(within(within(dialog).getByRole("list", { name: "iOS apps without a share" })).getByText("Phone")).toBeTruthy();
    expect(within(dialog).queryByText("Tablet")).toBeNull();
    const finish = within(dialog).getByRole("button", { name: "Finish" });
    expect(finish.hasAttribute("disabled")).toBe(true);
    await userEvent.click(within(dialog).getByRole("checkbox"));
    await userEvent.click(finish);

    await waitFor(() => expect(api.sent("POST /v2/admin/split-keys/finish")).toEqual([{ unenrolled_api_keys: ["key_aaaaaaaaaaaaaaaaaaaa", "key_bbbbbbbbbbbbbbbbbbbb"] }]));
    expect(success).toHaveBeenCalledWith("Split keys are on. 2 app keys were revoked.");
    expect(await screen.findByText("On")).toBeTruthy();
  });

  it("shows a refused Finish as the server words it, and reads the list again", async () => {
    const error = vi.spyOn(toast, "error");
    const api = gateway({
      "GET /v2/admin/split-keys": { body: MOVING },
      "POST /v2/admin/split-keys/finish": {
        status: 409,
        body: { error: { code: "conflict", message: "Some app keys without a keyslot are not in unenrolled_api_keys; read the split-key state again and pass every key it lists" } },
      },
    });
    renderSection();
    await userEvent.click(await screen.findByRole("button", { name: "Finish" }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(within(dialog).getByRole("checkbox"));
    await userEvent.click(within(dialog).getByRole("button", { name: "Finish" }));
    await waitFor(() => expect(error).toHaveBeenCalledWith(expect.stringMatching(/^Some app keys without a keyslot are not in unenrolled_api_keys/u)));
    await waitFor(() => expect(api.sent("GET /v2/admin/split-keys").length).toBeGreaterThan(1));
  });

  it("needs a new tick when the list read again after a refusal has changed (Sol, #282 round 1)", async () => {
    const later = { id: "key_cccccccccccccccccccc", name: "Added later", key_prefix: "agw_LaterKey1", app_id: "backend", app_name: "Backend" };
    let state = MOVING;
    const api = gateway({
      "GET /v2/admin/split-keys": () => ({ body: state }),
      "POST /v2/admin/split-keys/finish": () => {
        state = { ...MOVING, migration: { ...MIGRATION, unenrolled_api_keys: [...MIGRATION.unenrolled_api_keys, later] } };
        return { status: 409, body: { error: { code: "conflict", message: "Some app keys without a keyslot are not in unenrolled_api_keys" } } };
      },
    });
    renderSection();
    await userEvent.click(await screen.findByRole("button", { name: "Finish" }));
    const dialog = await screen.findByRole("dialog");
    await userEvent.click(within(dialog).getByRole("checkbox"));
    await userEvent.click(within(dialog).getByRole("button", { name: "Finish" }));
    expect(await within(dialog).findByText(/Added later/u)).toBeTruthy();
    expect(within(dialog).getByRole("checkbox").getAttribute("aria-checked")).toBe("false");
    expect(within(dialog).getByRole("button", { name: "Finish" }).hasAttribute("disabled")).toBe(true);
    expect(api.sent("POST /v2/admin/split-keys/finish")).toHaveLength(1);
  });

  it("closes an open turn-off confirmation when Finish lands in another tab (Sol, #282 round 2)", async () => {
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
    expect(await screen.findByText("Off")).toBeTruthy();
  });
});

describe("once split keys are on", () => {
  it("turns off after a confirmation that says every provider key must be entered again", async () => {
    const api = gateway({ "GET /v2/admin/split-keys": { body: ON }, "POST /v2/admin/split-keys/turn-off": { body: SPLIT_OFF } });
    renderSection();
    expect(await screen.findByText("On")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: "Turn off split keys" }));
    const dialog = await screen.findByRole("dialog");
    expect(within(dialog).getByText("You must enter every provider key again.")).toBeTruthy();
    expect(api.sent("POST /v2/admin/split-keys/turn-off")).toHaveLength(0);
    await userEvent.click(within(dialog).getByRole("button", { name: "Remove provider keys and turn off" }));
    await waitFor(() => expect(api.sent("POST /v2/admin/split-keys/turn-off")).toEqual([{ remove_provider_keys: true }]));
  });
});
