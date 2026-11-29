import { afterEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { RevealPage } from "./reveal";
import { renderPublic, stubApi } from "@/test/render";
import { fakePasskeys } from "@/test/passkeys";
import { holdsRoot, SPLIT_PASSKEY, splitAccount, tagged } from "@/test/split-keys";

const OPERATION_ID = "5ee48248-54f1-4fa5-9bf1-b69d702bceb5";
const STATUS_URL = `/v2/admin/operations/${OPERATION_ID}`;
const REVEAL_URL = `/v2/admin/operations/${OPERATION_ID}/reveal`;
const PLAINTEXT = "agw_revealed_once_0123456789";

function status(overrides: Record<string, unknown> = {}) {
  return {
    body: {
      id: OPERATION_ID,
      kind: "app.add.reserved",
      state: "completed",
      createdAt: "2026-10-01T10:00:00.000Z",
      expiresAt: "2026-10-01T10:15:00.000Z",
      result: {
        app: { id: "weather-k3j9", name: "Weather", revision: 1, status: "active" },
        api_key: { id: "key_1", name: "Default key", key_prefix: "agw_reve", created_at: "2026-10-01T10:00:00.000Z" },
      },
      reveal_url: `https://console.example.test/v2/reveal/${OPERATION_ID}`,
      ...overrides,
    },
  };
}

const REVEALED = {
  body: {
    id: OPERATION_ID,
    kind: "app.add.reserved",
    result: { api_key: { id: "key_1", name: "Default key", key: PLAINTEXT, key_prefix: "agw_reve", created_at: "2026-10-01T10:00:00.000Z" } },
  },
};

function renderReveal() {
  return renderPublic(<RevealPage />, { route: `/reveal/${OPERATION_ID}`, path: "/reveal/:id" });
}

/** Whether the page has asked the gateway to hand the key over. */
function revealed(fetchMock: ReturnType<typeof stubApi>): boolean {
  return fetchMock.mock.calls.some(([url]) => String(url).startsWith(REVEAL_URL));
}

afterEach(() => {
  vi.unstubAllGlobals();
});

describe("RevealPage", () => {
  it("shows what would be revealed and reveals nothing until the person asks", async () => {
    // The reveal route is listed first: its URL starts with the status URL.
    const fetchMock = stubApi({ [REVEAL_URL]: REVEALED, [STATUS_URL]: status() });
    renderReveal();

    expect(await screen.findByText(/the key of the new app "weather"/i)).toBeTruthy();
    expect(screen.getByText("weather-k3j9")).toBeTruthy();
    expect(screen.queryByDisplayValue(PLAINTEXT)).toBeNull();
    expect(revealed(fetchMock)).toBe(false);

    await userEvent.click(screen.getByRole("button", { name: /reveal the key/i }));
    expect(await screen.findByDisplayValue(PLAINTEXT)).toBeTruthy();
    const call = fetchMock.mock.calls.find(([url]) => String(url).startsWith(REVEAL_URL));
    expect(call![1]!.method).toBe("POST");

    await userEvent.click(screen.getByRole("button", { name: /saved this key/i }));
    expect(await screen.findByText(/key revealed/i)).toBeTruthy();
    expect(screen.queryByDisplayValue(PLAINTEXT)).toBeNull();
  });

  it("says why the key was not revealed", async () => {
    stubApi({
      [REVEAL_URL]: { status: 409, body: { error: { code: "already_revealed", message: "This key was already revealed" } } },
      [STATUS_URL]: status(),
    });
    renderReveal();

    await userEvent.click(await screen.findByRole("button", { name: /reveal the key/i }));
    expect(await screen.findByText(/already revealed\. it is shown only once/i)).toBeTruthy();
    expect((screen.getByRole("button", { name: /reveal the key/i }) as HTMLButtonElement).disabled).toBe(true);
  });

  it("refuses a person without the role in the gateway's words", async () => {
    stubApi({
      [REVEAL_URL]: { status: 403, body: { error: { code: "forbidden", message: "Forbidden" } } },
      [STATUS_URL]: status(),
    });
    renderReveal();

    await userEvent.click(await screen.findByRole("button", { name: /reveal the key/i }));
    expect(await screen.findByText(/only an owner or admin/i)).toBeTruthy();
  });

  it("offers no button once nothing is left to reveal", async () => {
    const fetchMock = stubApi({ [STATUS_URL]: status({ reveal_url: undefined, state: "pending", result: undefined }) });
    renderReveal();

    expect(await screen.findByText(/nothing to reveal/i)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /reveal the key/i })).toBeNull();
    await waitFor(() => expect(revealed(fetchMock)).toBe(false));
  });

  it("calls a key whose window passed unrevealed unavailable, not revealed", async () => {
    // Completed with a key that nobody revealed before its window closed: the
    // status holds no reveal_url, exactly as after a reveal.
    const fetchMock = stubApi({ [REVEAL_URL]: REVEALED, [STATUS_URL]: status({ reveal_url: undefined }) });
    renderReveal();

    expect(await screen.findByText(/no longer available/i)).toBeTruthy();
    expect(screen.getByText(/can no longer be revealed here/i)).toBeTruthy();
    expect(screen.queryByText(/already revealed/i)).toBeNull();
    expect(screen.queryByRole("button", { name: /reveal the key/i })).toBeNull();
    expect(revealed(fetchMock)).toBe(false);
  });

  it("lets the reveal decide when the status is read in another selected account", async () => {
    const fetchMock = stubApi({
      [REVEAL_URL]: REVEALED,
      [STATUS_URL]: { status: 404, body: { error: { code: "operation_not_found", message: "No operation of your account has this id" } } },
    });
    renderReveal();

    await userEvent.click(await screen.findByRole("button", { name: /reveal the key/i }));
    expect(await screen.findByDisplayValue(PLAINTEXT)).toBeTruthy();
    expect(revealed(fetchMock)).toBe(true);
  });

  it("explains an operation none of the person's accounts has", async () => {
    stubApi({
      [REVEAL_URL]: { status: 404, body: { error: { code: "operation_not_found", message: "No operation of your account has this id" } } },
      [STATUS_URL]: { status: 404, body: { error: { code: "operation_not_found", message: "No operation of your account has this id" } } },
    });
    renderReveal();

    await userEvent.click(await screen.findByRole("button", { name: /reveal the key/i }));
    expect(await screen.findByText(/signed in to the account the key was created in/i)).toBeTruthy();
  });
});

describe("RevealPage with split keys on (phase 5)", () => {
  const SEALED_URL = "/v2/admin/apps/backend-k3j9/keys/sealed";
  const toMake = {
    body: {
      id: OPERATION_ID,
      kind: "app.key.add.reserved",
      state: "completed",
      createdAt: "2026-10-01T10:00:00.000Z",
      expiresAt: "2026-10-01T10:15:00.000Z",
      result: { app_id: "backend-k3j9", api_key: null, key_to_make: { name: "CI" } },
      reveal_url: `https://console.example.test/v2/reveal/${OPERATION_ID}`,
    },
  };
  const spent = { body: { id: OPERATION_ID, kind: "app.key.add.reserved", result: { app_id: "backend-k3j9", key_to_make: { name: "CI" } } } };

  async function routes(reveal: { status?: number; body: unknown } = spent) {
    const passkeys = fakePasskeys();
    const account = await splitAccount(passkeys);
    const fetchMock = stubApi({
      [REVEAL_URL]: reveal,
      [STATUS_URL]: toMake,
      [`/v2/admin/split-keys/passkeys/${SPLIT_PASSKEY}/unlock`]: account.routes[`POST /v2/admin/split-keys/passkeys/${SPLIT_PASSKEY}/unlock`]!,
      "/v2/admin/split-keys": { body: account.state },
      [SEALED_URL]: { status: 201, body: { id: "key_x", name: "CI", key_prefix: "agw_", status: "active", created_at: "2026-10-01T10:00:00.000Z", last_used_at: null } },
    });
    return { passkeys, account, fetchMock };
  }

  const urls = (fetchMock: ReturnType<typeof stubApi>) => fetchMock.mock.calls.map(([url]) => String(url));

  it("makes the key here with the passkey, spends the operation before sending it, and shows it once", async () => {
    const { passkeys, account, fetchMock } = await routes();
    renderReveal();
    expect(await screen.findByText("A new API key")).toBeTruthy();
    expect(screen.getByText(/gateway made no key/u)).toBeTruthy();
    const make = screen.getByRole("button", { name: "Make the key with your passkey" });
    await waitFor(() => expect(make.hasAttribute("disabled")).toBe(false));
    await userEvent.click(make);

    const key = ((await screen.findByLabelText("API key")) as HTMLInputElement).value;
    expect(key).toMatch(/^agw_[0-9A-Za-z]{48}$/u);
    expect(passkeys.get).toHaveBeenCalledOnce();
    const sent = urls(fetchMock);
    expect(sent.indexOf(REVEAL_URL)).toBeLessThan(sent.indexOf(SEALED_URL));
    const body = JSON.parse(String(fetchMock.mock.calls.find(([url]) => String(url) === SEALED_URL)![1]!.body));
    expect(body).toMatchObject({ name: "CI", key_prefix: key.slice(0, 12), root_public_key: account.rootPublicKey });
    expect(await holdsRoot(key, body.id, "api_key", body.sealed_root, account.rootPublicKey)).toBe(true);
    expect(await tagged(account.signingPublicKey, body, "api_key", "backend-k3j9")).toBe(true);
    expect(JSON.stringify(fetchMock.mock.calls)).not.toContain(key.slice(12));

    await userEvent.click(screen.getByRole("button", { name: /saved this key/i }));
    expect(await screen.findByText("Key made")).toBeTruthy();
  });

  it("says to switch accounts, and shows no key, when the operation is in another account", async () => {
    stubApi({ [REVEAL_URL]: spent, [STATUS_URL]: { status: 404, body: { error: { code: "operation_not_found", message: "No operation" } } } });
    renderReveal();
    await userEvent.click(await screen.findByRole("button", { name: /reveal the key/i }));
    expect(await screen.findByText("This key is made with your passkey")).toBeTruthy();
    expect(screen.queryByLabelText("API key")).toBeNull();
  });

  it("sends no key when the link was used already", async () => {
    const { fetchMock } = await routes({ status: 409, body: { error: { code: "already_revealed", message: "This key was already revealed" } } });
    renderReveal();
    const make = await screen.findByRole("button", { name: "Make the key with your passkey" });
    await waitFor(() => expect(make.hasAttribute("disabled")).toBe(false));
    await userEvent.click(make);
    expect(await screen.findByText(/already made from this link/u)).toBeTruthy();
    expect(urls(fetchMock)).not.toContain(SEALED_URL);
  });
});
