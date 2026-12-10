import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { OAuthConsentPage } from "./oauth-consent";
import { capabilities, CAPABILITIES_URL, renderPublic, stubApi } from "@/test/render";

const ID = "oauth-0123abcd";
const PATH = `/oauth/consent?id=${ID}`;
const PROOF = "p".repeat(43);
const DETAILS_URL = `/v2/console/oauth/consents/${ID}`;
const ALLOW_URL = `/v2/console/oauth/consents/${ID}/allow`;
const DENY_URL = `/v2/console/oauth/consents/${ID}/deny`;
const STORAGE_KEY = `app-ai-gateway:oauth-consent:${PATH}`;
const REDIRECT = "http://127.0.0.1:4567/callback?code=abc&state=xyz&iss=https%3A%2F%2Fexample.test";
/** The client's own claim for itself, which the page must never show: only its domain is vouched for. */
const DECLARED = "<img src=x onerror=alert(1)> Agent";

function details(overrides: Record<string, unknown> = {}) {
  return {
    body: {
      id: ID,
      state: "pending",
      client: { id: "https://agent.example/client.json", name: DECLARED, domain: "agent.example", source: "cimd" },
      redirectHost: "127.0.0.1",
      requestedGrant: "manage",
      expiresAt: new Date(Date.now() + 600_000).toISOString(),
      viewer: null,
      accounts: [],
      blockedBy: "sign_in_required",
      ...overrides,
    },
  };
}

const SIGNED_IN = {
  viewer: { name: "Ada Lovelace", email: "ada@example.test" },
  accounts: [
    { id: "acct-1", name: "Acme", role: "owner" },
    { id: "acct-2", name: "Globex", role: "member" },
  ],
  blockedBy: null,
};

function renderConsent(route = `${PATH}#${PROOF}`) {
  return renderPublic(<OAuthConsentPage />, { route, path: "/oauth/consent" });
}

const assign = vi.fn();

beforeEach(() => {
  sessionStorage.clear();
  assign.mockReset();
  vi.stubGlobal("location", { ...window.location, assign });
});

afterEach(() => {
  vi.unstubAllGlobals();
  sessionStorage.clear();
});

function bodyOf(fetchMock: ReturnType<typeof stubApi>, url: string) {
  const call = fetchMock.mock.calls.find(([input]) => String(input) === url);
  return call ? JSON.parse(String(call[1]!.body)) : undefined;
}

describe("OAuthConsentPage proof", () => {
  it("reads the proof from the fragment, sends it in a body, strips it and keeps it for the return", async () => {
    const fetchMock = stubApi({ [DETAILS_URL]: details() });
    const { router } = renderConsent();

    await screen.findByText("Connect agent.example");
    expect(bodyOf(fetchMock, DETAILS_URL)).toEqual({ proof: PROOF });
    await waitFor(() => expect(router.location.hash).toBe(""));
    expect(router.location.search).toBe(`?id=${ID}`);
    expect(JSON.parse(sessionStorage.getItem(STORAGE_KEY)!)).toMatchObject({ token: PROOF });
  });

  it("comes back to life from session storage after sign-in returns here without the fragment", async () => {
    sessionStorage.setItem(STORAGE_KEY, JSON.stringify({ token: PROOF, expiresAt: Date.now() + 600_000 }));
    const fetchMock = stubApi({ [DETAILS_URL]: details(SIGNED_IN) });
    renderConsent(PATH);

    expect(await screen.findByRole("button", { name: /^allow$/i })).toBeTruthy();
    expect(bodyOf(fetchMock, DETAILS_URL)).toEqual({ proof: PROOF });
  });

  it("explains a request that can no longer be decided", async () => {
    stubApi({ [DETAILS_URL]: { status: 410, body: { error: { code: "operation_expired", message: "Operation has expired" } } } });
    renderConsent();
    expect((await screen.findByRole("alert")).textContent).toMatch(/can no longer be approved/i);
  });
});

describe("OAuthConsentPage signed in", () => {
  it("names the client by the domain that vouches for it, never its own claimed name, and allows with the chosen account and grant", async () => {
    // The details path is a prefix of the allow and deny paths, so those are listed first.
    const fetchMock = stubApi({ [ALLOW_URL]: { body: { redirect: REDIRECT } }, [DETAILS_URL]: details({ ...SIGNED_IN, requestedGrant: "read" }) });
    const { container } = renderConsent();

    expect(await screen.findByText("Connect agent.example")).toBeTruthy();
    // The name is the client's own claim: it is not shown, as text or otherwise.
    expect(container.querySelector("img")).toBeNull();
    expect(screen.queryByText(/Agent/u)).toBeNull();
    expect(screen.getByText("ada@example.test")).toBeTruthy();

    // Several accounts, and no console account among them: none chosen until the person picks one.
    const allow = screen.getByRole("button", { name: /^allow$/i });
    expect(allow).toHaveProperty("disabled", true);
    await userEvent.click(screen.getByRole("button", { name: /choose an organization/i }));
    await userEvent.click(await screen.findByRole("button", { name: /globex/i }));
    expect(await screen.findByText("Globex")).toBeTruthy();

    // The grant starts at what the client asked for, and the person may change it.
    const grants = screen.getByRole("radiogroup", { name: /grant for this app/i });
    expect(within(grants).getByRole("radio", { name: "Read only" }).getAttribute("aria-checked")).toBe("true");
    await userEvent.click(screen.getByRole("radio", { name: /^manage/i }));
    await userEvent.click(allow);

    await waitFor(() => expect(assign).toHaveBeenCalledWith(REDIRECT));
    expect(bodyOf(fetchMock, ALLOW_URL)).toEqual({ proof: PROOF, accountId: "acct-2", grant: "manage" });
    expect(await screen.findByText(/returning you to 127\.0\.0\.1/i)).toBeTruthy();
    expect(sessionStorage.getItem(STORAGE_KEY)).toBeNull();
  });

  it("names a client the deployment registers by its configured name", async () => {
    stubApi({
      [DETAILS_URL]: details({
        ...SIGNED_IN,
        client: { id: "deploy-tool", name: "Deploy tool", domain: null, source: "registered" },
        accounts: [SIGNED_IN.accounts[0]],
      }),
    });
    renderConsent();
    expect(await screen.findByText("Connect Deploy tool")).toBeTruthy();
  });

  it("asks nothing about the account when there is only one", async () => {
    stubApi({ [DETAILS_URL]: details({ ...SIGNED_IN, accounts: [SIGNED_IN.accounts[0]] }) });
    renderConsent();
    expect(await screen.findByRole("button", { name: /^allow$/i })).toHaveProperty("disabled", false);
    expect(screen.queryByText(/connects to/i)).toBeNull();
  });

  it("neither names the gateway's own CLI nor offers it a grant, and allows what it asked for", async () => {
    const fetchMock = stubApi({
      [ALLOW_URL]: { body: { redirect: REDIRECT } },
      [DETAILS_URL]: details({
        ...SIGNED_IN,
        client: { id: "agw-cli", name: "App AI Gateway CLI", domain: null, source: "registered" },
        requestedGrant: "manage",
        accounts: [SIGNED_IN.accounts[0]],
      }),
    });
    renderConsent();

    expect(await screen.findByText("Connect a CLI")).toBeTruthy();
    expect(screen.getByText("ada@example.test")).toBeTruthy();
    expect(screen.queryByText("App AI Gateway CLI")).toBeNull();
    expect(screen.queryByRole("radiogroup", { name: /grant/i })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: /^allow$/i }));

    await waitFor(() => expect(assign).toHaveBeenCalledWith(REDIRECT));
    expect(bodyOf(fetchMock, ALLOW_URL)).toEqual({ proof: PROOF, accountId: "acct-1", grant: "manage" });
  });

  it("denies back to the client", async () => {
    const denied = "http://127.0.0.1:4567/callback?error=access_denied&state=xyz";
    const fetchMock = stubApi({ [DENY_URL]: { body: { redirect: denied } }, [DETAILS_URL]: details(SIGNED_IN) });
    renderConsent();

    await userEvent.click(await screen.findByRole("button", { name: /^deny$/i }));
    await waitFor(() => expect(assign).toHaveBeenCalledWith(denied));
    expect(bodyOf(fetchMock, DENY_URL)).toEqual({ proof: PROOF });
    expect(await screen.findByText(/connection declined/i)).toBeTruthy();
  });
});

describe("OAuthConsentPage nobody signed in", () => {
  it("offers signing in and registering, each returning here", async () => {
    stubApi({ [DETAILS_URL]: details(), [CAPABILITIES_URL]: capabilities() });
    renderConsent();

    const signIn = await screen.findByRole("link", { name: /^sign in$/i });
    expect(signIn.getAttribute("href")).toBe(`/login?from=${encodeURIComponent(PATH)}`);
    expect((await screen.findByRole("link", { name: /create an account/i })).getAttribute("href")).toBe(
      `/signup?from=${encodeURIComponent(PATH)}`,
    );
    expect(screen.queryByRole("button", { name: /continue with google/i })).toBeNull();
    // Unclaimed accounts are gone in v2: there is no door without an account.
    expect(screen.queryByRole("button", { name: /continue without an account/i })).toBeNull();
  });

  it("offers Google where the deployment has it, and no registration where it is closed", async () => {
    stubApi({ [DETAILS_URL]: details(), [CAPABILITIES_URL]: capabilities({ registrationOpen: false, googleAuth: true }) });
    renderConsent();

    expect(await screen.findByRole("button", { name: /continue with google/i })).toBeTruthy();
    expect(screen.getByRole("link", { name: /^sign in$/i })).toBeTruthy();
    expect(screen.queryByRole("link", { name: /create an account/i })).toBeNull();
  });
});

describe("OAuthConsentPage refusals", () => {
  it("tells a person with no usable account so, and offers signing out", async () => {
    stubApi({ [DETAILS_URL]: details({ viewer: SIGNED_IN.viewer, accounts: [], blockedBy: "no_account" }) });
    renderConsent();

    const alert = await screen.findByRole("alert");
    expect(alert.textContent).toMatch(/no permission/i);
    expect(alert.textContent).toMatch(/ask an organization owner to give you access/i);
    expect(screen.getByRole("button", { name: /^sign out$/i })).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^allow$/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /^deny$/i })).toBeNull();
  });

  it("offers nothing on an authorization already decided", async () => {
    stubApi({ [DETAILS_URL]: details({ ...SIGNED_IN, state: "completed" }) });
    renderConsent();

    expect(await screen.findByText(/already approved/i)).toBeTruthy();
    expect(screen.queryByRole("button", { name: /^allow$/i })).toBeNull();
    expect(screen.queryByRole("button", { name: /^deny$/i })).toBeNull();
  });
});
