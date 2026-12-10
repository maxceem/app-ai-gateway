import { afterEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { DevicePage, normalizeUserCode } from "./device";
import { capabilities, CAPABILITIES_URL, renderPublic, stubApi, testSession } from "@/test/render";

const ID = "device-0123abcd";
const CODE = "ABCD-EFGH";
const GET_SESSION_URL = "/v2/auth/get-session";
const SESSION_URL = "/v2/admin/session";
const LOOKUP_URL = "/v2/console/device/lookup";
const DETAILS_URL = `/v2/console/device/${ID}`;
const APPROVE_URL = `/v2/console/device/${ID}/approve`;
const DENY_URL = `/v2/console/device/${ID}/deny`;

const SIGNED_IN = {
  [GET_SESSION_URL]: { body: { session: { id: "s" }, user: { id: "user-1" } } },
  [SESSION_URL]: { body: { session: testSession() } },
};

function details(overrides: Record<string, unknown> = {}) {
  return {
    body: {
      id: ID,
      state: "pending",
      client: { id: "agw-cli", name: "App AI Gateway CLI", domain: null, source: "registered" },
      requestedGrant: "manage",
      userCode: CODE,
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
      accounts: [
        { id: "acct-1", name: "Acme", role: "owner" },
        { id: "acct-2", name: "Globex", role: "member" },
      ],
      ...overrides,
    },
  };
}

/**
 * The stub matches by prefix, and the details path is a prefix of the approve
 * and deny paths, so those are listed first.
 */
function stubDevice(extra: Record<string, { status?: number; body: unknown }> = {}, request = details()) {
  return stubApi({
    ...extra,
    ...SIGNED_IN,
    [LOOKUP_URL]: { body: { id: ID, expiresAt: new Date(Date.now() + 600_000).toISOString() } },
    [DETAILS_URL]: request,
  });
}

function renderDevice(route = "/device") {
  return renderPublic(<DevicePage />, { route, path: "/device" });
}

function bodyOf(fetchMock: ReturnType<typeof stubApi>, url: string) {
  const call = fetchMock.mock.calls.find(([input]) => String(input) === url);
  return call ? JSON.parse(String(call[1]!.body)) : undefined;
}

async function enterCode(code = CODE) {
  await userEvent.type(await screen.findByLabelText(/^pairing code$/i), code);
  await userEvent.click(screen.getByRole("button", { name: /continue/i }));
}

afterEach(() => vi.unstubAllGlobals());

describe("normalizeUserCode", () => {
  it("ignores case and separators, and refuses anything that is not eight letters and digits", () => {
    expect(normalizeUserCode("abcd efgh")).toBe(CODE);
    expect(normalizeUserCode("ABCDEFGH")).toBe(CODE);
    expect(normalizeUserCode("ABC-DEF")).toBeNull();
  });
});

describe("DevicePage", () => {
  it("asks a signed-out person to sign in, coming back with the code still in the address", async () => {
    stubApi({ [GET_SESSION_URL]: { body: null }, [CAPABILITIES_URL]: capabilities() });
    renderDevice(`/device?user_code=${CODE}`);

    const signIn = await screen.findByRole("link", { name: /^sign in$/i });
    expect(signIn.getAttribute("href")).toBe(`/login?from=${encodeURIComponent(`/device?user_code=${CODE}`)}`);
  });

  it("finds the sign-in by its code and allows the CLI into the chosen account, with what it asked for", async () => {
    const fetchMock = stubDevice({ [APPROVE_URL]: { body: { state: "completed" } } });
    renderDevice();

    await enterCode("abcd efgh");
    expect(bodyOf(fetchMock, LOOKUP_URL)).toEqual({ userCode: CODE });
    expect(await screen.findByText(CODE)).toBeTruthy();
    expect(screen.getByText(/check that it matches the code in your terminal/i)).toBeTruthy();
    expect(bodyOf(fetchMock, DETAILS_URL)).toEqual({ userCode: CODE });

    // Who is signed in is shown; the CLI is neither named nor offered a grant.
    expect(screen.getByText("ada@example.test")).toBeTruthy();
    expect(screen.queryByText("App AI Gateway CLI")).toBeNull();
    expect(screen.queryByRole("radiogroup", { name: /grant/i })).toBeNull();

    // The account starts as the one the console works in, named in plain text; Switch picks another.
    expect(screen.getByText("Acme")).toBeTruthy();
    await userEvent.click(screen.getByRole("button", { name: /^switch$/i }));
    await userEvent.click(await screen.findByRole("button", { name: /globex/i }));
    await waitFor(() => expect(screen.queryByRole("dialog")).toBeNull());
    expect(screen.getByText("Globex")).toBeTruthy();

    // Nothing is allowed until the person says the code matches.
    const allow = screen.getByRole("button", { name: /^allow$/i });
    expect(allow).toHaveProperty("disabled", true);
    await userEvent.click(screen.getByRole("checkbox", { name: /code on my terminal/i }));
    await userEvent.click(allow);

    expect(await screen.findByText(/return to your terminal/i)).toBeTruthy();
    expect(bodyOf(fetchMock, APPROVE_URL)).toEqual({ userCode: CODE, accountId: "acct-2", grant: "manage" });
  });

  it("asks nothing about the account when there is only one", async () => {
    const fetchMock = stubDevice(
      { [APPROVE_URL]: { body: { state: "completed" } } },
      details({ accounts: [{ id: "acct-1", name: "Acme", role: "owner" }] }),
    );
    renderDevice();

    await enterCode();
    await userEvent.click(await screen.findByRole("checkbox", { name: /code on my terminal/i }));
    expect(screen.queryByText(/connects to/i)).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: /^allow$/i }));

    expect(await screen.findByText(/return to your terminal/i)).toBeTruthy();
    expect(bodyOf(fetchMock, APPROVE_URL)).toEqual({ userCode: CODE, accountId: "acct-1", grant: "manage" });
  });

  it("goes straight to the approval for a code from the link, approving nothing until the person allows", async () => {
    const fetchMock = stubDevice();
    renderDevice(`/device?user_code=${CODE.toLowerCase()}`);

    expect(await screen.findByRole("button", { name: /^allow$/i })).toHaveProperty("disabled", true);
    expect(screen.queryByLabelText(/^pairing code$/i)).toBeNull();
    expect(bodyOf(fetchMock, LOOKUP_URL)).toEqual({ userCode: CODE });
    expect(screen.getByText(CODE)).toBeTruthy();
    expect(fetchMock.mock.calls.some(([url]) => String(url) === APPROVE_URL)).toBe(false);
  });

  it("shows the box with the link's code when that code matches nothing", async () => {
    stubApi({ ...SIGNED_IN, [LOOKUP_URL]: { status: 404, body: { error: { code: "not_found", message: "No." } } } });
    renderDevice(`/device?user_code=${CODE}`);

    expect(await screen.findByText(/no request matches that code/i)).toBeTruthy();
    expect((screen.getByLabelText(/^pairing code$/i) as HTMLInputElement).value).toBe(CODE);
    // No request is known yet, so there is nothing to decline: leaving is the way out.
    expect(screen.getByText("Did not start this? Close this tab.")).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^deny$/i })).toBeNull();
  });

  it("offers no Deny when the person has no permission: nothing is asked", async () => {
    stubDevice({}, details({ accounts: [] }));
    renderDevice(`/device?user_code=${CODE}`);

    expect(await screen.findByText(/no permission/i)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^deny$/i })).toBeNull();
    expect(screen.getByRole("button", { name: /^sign out$/i })).toBeTruthy();
  });

  it("locks the code while its lookup runs, so the answer is for the code shown", async () => {
    let answer: (response: Response) => void = () => {};
    const fetchMock = vi.fn((input: RequestInfo | URL) => {
      const url = String(input);
      if (url === LOOKUP_URL) return new Promise<Response>((resolve) => (answer = resolve));
      if (url.startsWith(GET_SESSION_URL)) return Promise.resolve(new Response(JSON.stringify(SIGNED_IN[GET_SESSION_URL].body)));
      if (url.startsWith(SESSION_URL)) return Promise.resolve(new Response(JSON.stringify(SIGNED_IN[SESSION_URL].body)));
      return Promise.resolve(new Response("{}", { status: 404 }));
    });
    vi.stubGlobal("fetch", fetchMock);
    renderDevice();

    await enterCode();
    const input = screen.getByLabelText(/^pairing code$/i) as HTMLInputElement;
    await waitFor(() => expect(input.disabled).toBe(true));
    answer(new Response(JSON.stringify({ id: ID, expiresAt: new Date(Date.now() + 600_000).toISOString() })));
  });

  it("denies the sign-in", async () => {
    const fetchMock = stubDevice({ [DENY_URL]: { body: { state: "denied" } } });
    renderDevice();

    await enterCode();
    await userEvent.click(await screen.findByRole("button", { name: /^deny$/i }));

    expect(await screen.findByText(/request declined/i)).toBeTruthy();
    expect(bodyOf(fetchMock, DENY_URL)).toEqual({ userCode: CODE });
  });

  it("says plainly when no request matches the code", async () => {
    stubApi({
      ...SIGNED_IN,
      [LOOKUP_URL]: { status: 404, body: { error: { code: "not_found", message: "No sign-in is waiting for this code." } } },
    });
    renderDevice();

    await enterCode();
    expect((await screen.findByRole("alert")).textContent).toMatch(/no request matches that code/i);
  });

  it("does not blame the code when the lookup was refused for another reason", async () => {
    stubApi({
      ...SIGNED_IN,
      [LOOKUP_URL]: { status: 429, body: { error: { code: "rate_limited", message: "Too many attempts. Try again in a minute." } } },
    });
    renderDevice();

    await enterCode();
    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/too many attempts/i);
    expect(alert.textContent).not.toMatch(/no request matches/i);
  });

  it("refuses a code of the wrong shape before asking the gateway", async () => {
    const fetchMock = stubDevice();
    renderDevice();

    await enterCode("ABC");
    expect((await screen.findByRole("alert")).textContent).toMatch(/eight letters and digits/i);
    await waitFor(() => expect(fetchMock.mock.calls.some(([url]) => String(url) === LOOKUP_URL)).toBe(false));
  });
});
