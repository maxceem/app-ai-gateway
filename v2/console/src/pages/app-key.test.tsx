/**
 * The page a CLI or agent sends a person to for a new app key, with split
 * keys on: made in this browser with the passkey, as on the Keys page, shown
 * once, and reported to the asker by name and id, never the key.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { AppKeyPage } from "./app-key";
import { testApp } from "@/test/fixtures";
import { fakePasskeys } from "@/test/passkeys";
import { membership, renderAuthenticated } from "@/test/render";
import { splitAccount } from "@/test/split-keys";

const APP_URL = "/v2/admin/apps/my-app";
const PROOF = "proof_0123456789abcdefghij";
const STEP_URL = `${APP_URL}/key-handoffs/op_1`;
const PENDING = { body: { id: "op_1", state: "pending", expiresAt: new Date(Date.now() + 600_000).toISOString(), app_id: "my-app", name: "Deploy bot" } };
const SEALED_KEY_ANSWER = { status: 201, body: { id: "key_x", name: "Deploy bot", key_prefix: "agw_xxxxxxxx", status: "active", created_at: "2026-11-29T00:00:00.000Z", last_used_at: null } };

type Answer = { status?: number; body: unknown };

/** Routes by `METHOD path`; the app itself answers any other read. */
function stub(routes: Record<string, Answer>) {
  const fetchMock = vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const answer = routes[`${init?.method ?? "GET"} ${String(input)}`] ?? { body: { app: testApp() } };
    return Response.json(answer.body, { status: answer.status ?? 200 });
  });
  vi.stubGlobal("fetch", fetchMock);
  const calls = () => fetchMock.mock.calls.map(([input, init]) => ({ route: `${init?.method ?? "GET"} ${String(input)}`, body: init?.body === undefined ? "" : String(init.body) }));
  return {
    sent: (route: string) => calls().filter((call) => call.route === route).map((call) => JSON.parse(call.body)),
    /** Whether a value left the page: in any request's address or body. */
    leaked: (value: string) => calls().some((call) => call.route.includes(value) || call.body.includes(value)),
  };
}

function renderStep(options: Parameters<typeof renderAuthenticated>[1] = {}, account = "acct-1") {
  return renderAuthenticated(<AppKeyPage />, { route: `/app-key/op_1?app=my-app&account_id=${account}&proof=${PROOF}`, path: "/app-key/:id", ...options });
}

afterEach(() => {
  vi.unstubAllGlobals();
  sessionStorage.clear();
});

describe("the app key page", () => {
  it("makes the key with the passkey, shows it once, and tells the asker its id, never the key", async () => {
    const account = await splitAccount(fakePasskeys());
    const api = stub({
      ...account.routes,
      [`POST ${STEP_URL}`]: PENDING,
      [`POST ${APP_URL}/keys/sealed`]: SEALED_KEY_ANSWER,
      [`POST ${STEP_URL}/complete`]: { body: { state: "completed" } },
    });
    const { router } = renderStep();

    expect(await screen.findByText("Make a secret key")).toBeTruthy();
    expect(screen.getByText("Deploy bot")).toBeTruthy();
    // The proof leaves the address bar once it is kept.
    await waitFor(() => expect(router.location.search).toBe(""));
    const create = await screen.findByRole("button", { name: "Create key" });
    await waitFor(() => expect((create as HTMLButtonElement).disabled).toBe(false));
    await userEvent.click(create);

    const key = ((await screen.findByLabelText("Secret key")) as HTMLInputElement).value;
    const [sealed] = api.sent(`POST ${APP_URL}/keys/sealed`);
    await waitFor(() => expect(api.sent(`POST ${STEP_URL}/complete`)).toEqual([{ proof: PROOF, key_id: sealed.id }]));
    expect(api.sent(`POST ${STEP_URL}`)).toEqual([{ proof: PROOF }]);
    expect(api.leaked(key)).toBe(false);

    await userEvent.click(screen.getByRole("button", { name: /saved this key/i }));
    expect(await screen.findByText("Key created")).toBeTruthy();
    expect(screen.queryByDisplayValue(key)).toBeNull();
  });

  it("lets the person decline instead", async () => {
    const account = await splitAccount(fakePasskeys());
    const api = stub({ ...account.routes, [`POST ${STEP_URL}`]: PENDING, [`POST ${STEP_URL}/deny`]: { body: { state: "denied" } } });
    renderStep();
    await userEvent.click(await screen.findByRole("button", { name: "Deny" }));
    expect(await screen.findByText("Declined")).toBeTruthy();
    expect(api.sent(`POST ${STEP_URL}/deny`)).toEqual([{ proof: PROOF }]);
    expect(api.sent(`POST ${APP_URL}/keys/sealed`)).toHaveLength(0);
  });

  it("offers nothing for a key already made", async () => {
    const account = await splitAccount(fakePasskeys());
    stub({ ...account.routes, [`POST ${STEP_URL}`]: { body: { ...PENDING.body, state: "completed" } } });
    renderStep();
    expect(await screen.findByText("Already made")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Create key" })).toBeNull();
    expect(screen.queryByRole("button", { name: "Deny" })).toBeNull();
  });

  it("says when the link no longer works", async () => {
    const account = await splitAccount(fakePasskeys());
    stub({ ...account.routes, [`POST ${STEP_URL}`]: { status: 404, body: { error: { code: "not_found", message: "Nothing" } } } });
    renderStep();
    expect(await screen.findByText("This request can no longer be answered")).toBeTruthy();
  });

  it("asks for nothing without the link's proof", async () => {
    stub({});
    renderAuthenticated(<AppKeyPage />, { route: "/app-key/op_1", path: "/app-key/:id" });
    expect(await screen.findByText(/missing its proof/i)).toBeTruthy();
  });

  it("tells a member without the role that they can't make it", async () => {
    stub({ [`POST ${STEP_URL}`]: PENDING });
    renderStep({ session: { role: "member" } });
    expect(await screen.findByText("No permission")).toBeTruthy();
    expect(screen.queryByRole("button", { name: "Create key" })).toBeNull();
  });

  it("switches this tab to the request's organization when the person belongs to it", async () => {
    const api = stub({ "POST /v2/admin/accounts/select": { body: { session: { account: { id: "acct-2" } } } } });
    renderStep({ session: { accounts: [membership("acct-1", "Acme"), membership("acct-2", "Globex")] } }, "acct-2");
    await waitFor(() => expect(api.sent("POST /v2/admin/accounts/select")).toEqual([{ accountId: "acct-2" }]));
  });

  it("tells someone outside the request's organization that they can't make it", async () => {
    stub({});
    renderStep({}, "acct-9");
    expect(await screen.findByText("No permission")).toBeTruthy();
  });
});
