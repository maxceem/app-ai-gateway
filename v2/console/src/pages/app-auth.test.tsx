import { afterEach, describe, expect, it, vi } from "vitest";
import { act, screen, waitFor, within } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import { Route, Routes } from "react-router-dom";
import { toast } from "sonner";
import { AppDetailPage } from "./app-detail";
import { appServer } from "@/test/app-server";
import { testApp } from "@/test/fixtures";
import { renderAuthenticated } from "@/test/render";
import { chooseOption } from "@/test/select";

const IOS_AUTH = {
  type: "apple_app_attest",
  end_user: { source: "app_install" },
  app_attest: { team_id: "ABCDE12345", bundle_id: "com.example.app", environments: ["production"], verify_on: "every_request" },
};

const FIREBASE_ISSUER = {
  provider: "firebase",
  jwks_url: "https://www.googleapis.com/service_accounts/v1/jwk/securetoken@system.gserviceaccount.com",
  issuer: ["https://securetoken.google.com/my-project"],
  audience: ["my-project"],
  user_id_claim: "sub",
  required_claims: [],
  max_token_lifetime_seconds: 86400,
};

function appWith(authentication: unknown) {
  return testApp({ config: { ...testApp().config, authentication } });
}

/** Opens Auth policy at one of its levels, or at its own address when none is named. */
function renderSignIn(level?: string) {
  return renderAuthenticated(
    <Routes>
      <Route path="/apps/:appId/:tab" element={<AppDetailPage />} />
      <Route path="/apps/:appId/:tab/:section" element={<AppDetailPage />} />
    </Routes>,
    { route: `/apps/my-app/sign-in${level ? `/${level}` : ""}` },
  );
}

/** The list of levels on the left. */
const levelList = () => screen.getByRole("navigation", { name: "Auth policy levels" });

/** Opens a level from the list, as a person would. */
async function openLevel(name: string) {
  await userEvent.click(within(levelList()).getByRole("link", { name: new RegExp(`^${name.replace(/[()]/gu, "\\$&")}`) }));
}

/** The field a label names: its label, input and any problem said under it. */
const fieldOf = (label: string) => screen.getByLabelText(label).closest("div.space-y-2") as HTMLElement;

/** The values of a claim's contains rule, as tags, in order. */
const tagsOf = (claim: number) =>
  within(screen.getByRole("list", { name: `Values of claim ${claim}` }))
    .getAllByRole("listitem")
    .map((tag) => tag.querySelector("span")!.textContent);

/** v1's save bar: shown only while there is something to save. */
const saveButton = () => screen.getByRole("button", { name: "Save changes" });

/** Whether nothing can be saved: no save bar, or its button is disabled. */
const saveDisabled = () => {
  const button = screen.queryByRole("button", { name: "Save changes" });
  return button === null || button.hasAttribute("disabled");
};

/**
 * Whether Save refuses to save: no save bar, its button disabled, or a click
 * that shows the form's problems instead of saving (see `Problem`).
 */
async function saveBlocked(): Promise<boolean> {
  if (saveDisabled()) return true;
  await userEvent.click(saveButton());
  // Problems show at once, as the click is handled; a save would have gone on its way instead.
  return screen.queryByRole("button", { name: "Save changes" }) !== null && screen.queryAllByRole("alert").length > 0;
}

/** Saves, and waits until the page shows the save went through and the form is clean again. */
async function saveAndSettle() {
  const saved = vi.spyOn(toast, "success");
  await userEvent.click(saveButton());
  await waitFor(() => expect(saved).toHaveBeenCalledWith("Auth policy saved"));
  await waitFor(() => expect(saveDisabled()).toBe(true));
}

afterEach(() => {
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe("Sign-in tab", () => {
  it("saves only the App Attest fields that changed, at the read revision", async () => {
    const server = appServer(appWith(IOS_AUTH));
    renderSignIn();

    const team = await screen.findByLabelText("Apple Team ID");
    await userEvent.clear(team);
    await userEvent.type(team, "zyxwv98765");
    await userEvent.click(screen.getByRole("checkbox", { name: /Development/ }));
    await saveAndSettle();

    expect(server.patches).toEqual([
      {
        revision: 2,
        operations: [
          { op: "replace", path: "/config/authentication/app_attest/team_id", value: "ZYXWV98765" },
          { op: "replace", path: "/config/authentication/app_attest/environments", value: ["production", "development"] },
        ],
      },
    ]);
    expect(server.state.app.revision).toBe(3);
  });

  it("does not show when App Attest is checked, and keeps an app's once-per-token setting through a save", async () => {
    const server = appServer(appWith({ ...IOS_AUTH, app_attest: { ...IOS_AUTH.app_attest, verify_on: "token_exchange" } }));
    renderSignIn();

    const team = await screen.findByLabelText("Apple Team ID");
    expect(screen.queryByRole("radio", { name: /token exchange|every request/i })).toBeNull();
    await userEvent.clear(team);
    await userEvent.type(team, "ZYXWV98765");
    await saveAndSettle();

    expect(server.patches[0]!.operations).toEqual([{ op: "replace", path: "/config/authentication/app_attest/team_id", value: "ZYXWV98765" }]);
  });

  it("says what is wrong with a team id inside its field, and will not save it", async () => {
    appServer(appWith(IOS_AUTH));
    renderSignIn();

    const team = await screen.findByLabelText("Apple Team ID");
    await userEvent.clear(team);
    await userEvent.type(team, "short");
    // Said once the person leaves the field.
    expect(within(fieldOf("Apple Team ID")).queryByRole("alert")).toBeNull();
    // Tab would stay in the field, on the link in its hint.
    await userEvent.click(document.body);

    expect(within(fieldOf("Apple Team ID")).getByRole("alert").textContent).toBe("Must be 10 uppercase letters or digits, like ABCDE12345.");
    expect(await saveBlocked()).toBe(true);
  });

  it("says nothing about an empty claim until the person leaves it", async () => {
    appServer(appWith({ type: "api_key", end_user: { source: "issuer", issuer: FIREBASE_ISSUER } }));
    renderSignIn("subscription");

    await userEvent.click(await screen.findByRole("radio", { name: /Require a subscription/ }));
    expect(screen.queryByText("Enter a claim name and at least one value.")).toBeNull();
    await userEvent.click(screen.getByLabelText("Claim 1"));
    await userEvent.tab();
    // Still in the claim's row: its match type.
    expect(screen.queryByText("Enter a claim name and at least one value.")).toBeNull();
    await userEvent.click(document.body);
    // One plain message under the claim, not one per field.
    expect(screen.getAllByText("Enter a claim name and at least one value.")).toHaveLength(1);
    expect(await saveBlocked()).toBe(true);
  });

  it("signs a server app's users in through Auth0, paid users only, with a RevenueCat entitlement", async () => {
    const server = appServer(testApp());
    renderSignIn("users");

    await userEvent.click(await screen.findByRole("radio", { name: /Require sign-in/ }));
    await chooseOption("Identity provider", "Auth0");
    await userEvent.type(screen.getByLabelText("Tenant domain"), "my-tenant.us.auth0.com");
    await userEvent.type(screen.getByLabelText("API identifier"), "https://api.my-app.com");
    await openLevel("Subscription check");
    await userEvent.click(screen.getByRole("radio", { name: /Require a subscription/ }));
    await userEvent.click(screen.getByRole("button", { name: "RevenueCat preset" }));
    await userEvent.type(screen.getByLabelText("Value 1"), "pro{Enter}");
    await saveAndSettle();

    expect(server.state.app.config).toEqual({
      ...testApp().config,
      authentication: {
        type: "api_key",
        end_user: {
          source: "issuer",
          issuer: {
            provider: "auth0",
            jwks_url: "https://my-tenant.us.auth0.com/.well-known/jwks.json",
            issuer: ["https://my-tenant.us.auth0.com/"],
            audience: ["https://api.my-app.com"],
            user_id_claim: "sub",
            required_claims: [{ path: "revenueCatEntitlements", contains: "pro" }],
            max_token_lifetime_seconds: 86400,
          },
        },
      },
    });
  });

  it("reopens a Firebase issuer on its project, and saves only the paid check, leaving the stored lists and fields alone", async () => {
    const server = appServer(appWith({ type: "api_key", end_user: { source: "issuer", issuer: { ...FIREBASE_ISSUER, token_header: "x-user-token" } } }));
    renderSignIn("users");

    expect(((await screen.findByLabelText("Firebase project id")) as HTMLInputElement).value).toBe("my-project");
    await openLevel("Subscription check");
    await userEvent.click(screen.getByRole("radio", { name: /Require a subscription/ }));
    await userEvent.click(screen.getByRole("button", { name: "RevenueCat preset" }));
    await userEvent.type(screen.getByLabelText("Value 1"), "pro{Enter}");
    await userEvent.type(screen.getByLabelText("Value 1"), "pro_test{Enter}");
    await saveAndSettle();

    expect(server.patches[0]!.operations).toEqual([
      { op: "replace", path: "/config/authentication/end_user/issuer/required_claims", value: [{ path: "revenueCatEntitlements", contains: ["pro", "pro_test"] }] },
    ]);
  });

  it("opens an issuer no preset reproduces in the custom editor, one input per audience", async () => {
    const server = appServer(
      appWith({ type: "api_key", end_user: { source: "issuer", issuer: { ...FIREBASE_ISSUER, audience: ["my-project", "my-other-project"] } } }),
    );
    renderSignIn("users");

    expect((await screen.findByRole("combobox", { name: "Identity provider" })).textContent).toContain("Custom issuer");
    expect((screen.getByLabelText("Audience (aud)") as HTMLInputElement).value).toBe("my-project");
    expect((screen.getByLabelText("Audience 2") as HTMLInputElement).value).toBe("my-other-project");
    await userEvent.click(screen.getByRole("button", { name: "Add audience" }));
    await userEvent.type(screen.getByLabelText("Audience 3"), "third");
    await saveAndSettle();

    expect(server.patches[0]!.operations).toEqual([
      { op: "replace", path: "/config/authentication/end_user/issuer/audience", value: ["my-project", "my-other-project", "third"] },
    ]);
  });

  it("brings a source's settings back when it is chosen again", async () => {
    appServer(appWith({ type: "api_key", end_user: { source: "issuer", issuer: FIREBASE_ISSUER } }));
    renderSignIn("users");

    await userEvent.click(await screen.findByRole("radio", { name: /Your server sends the user id/ }));
    expect(screen.queryByLabelText("Firebase project id")).toBeNull();
    await userEvent.click(screen.getByRole("radio", { name: /Require sign-in/ }));

    expect((screen.getByLabelText("Firebase project id") as HTMLInputElement).value).toBe("my-project");
    expect(saveDisabled()).toBe(true);
  });

  it("asks for a provider's own inputs, such as a Supabase project ref", async () => {
    appServer(appWith({ type: "api_key", end_user: { source: "issuer", issuer: FIREBASE_ISSUER } }));
    renderSignIn("users");

    await screen.findByLabelText("Firebase project id");
    await chooseOption("Identity provider", "Supabase Auth");

    // The message waits until the field is left empty, or a save is tried.
    expect(screen.queryByText("Enter the project ref.")).toBeNull();
    await userEvent.click(screen.getByLabelText("Project ref"));
    await userEvent.tab();
    expect(screen.getByText("Enter the project ref.")).toBeTruthy();
    expect(await saveBlocked()).toBe(true);
  });

  it("stores an equals claim as the type chosen, starting from the empty claim paid users only adds", async () => {
    const server = appServer(appWith({ type: "api_key", end_user: { source: "issuer", issuer: FIREBASE_ISSUER } }));
    renderSignIn("subscription");

    // Choosing paid users only adds an empty claim, which cannot be saved as it is.
    await userEvent.click(await screen.findByRole("radio", { name: /Require a subscription/ }));
    expect(screen.getAllByLabelText(/^Claim \d+$/u)).toHaveLength(1);
    expect(await saveBlocked()).toBe(true);

    await userEvent.type(screen.getByLabelText("Claim 1"), "tier");
    await chooseOption("Match 1", "equals number");
    await userEvent.type(screen.getByLabelText("Value 1"), "x");
    expect(screen.getByText("Enter a number, such as 3 or 1.05.")).toBeTruthy();
    await userEvent.clear(screen.getByLabelText("Value 1"));
    await userEvent.type(screen.getByLabelText("Value 1"), "1.05");
    expect((screen.getByLabelText("Value 1") as HTMLInputElement).value).toBe("1.05");
    await saveAndSettle();

    const issuer = (server.state.app.config as { authentication: { end_user: { issuer: { required_claims: unknown } } } }).authentication.end_user.issuer;
    expect(issuer.required_claims).toEqual([{ path: "tier", equals: 1.05 }]);
  });

  it("keeps a paid check made outside the console, its last claim staying until Don't require a subscription is chosen", async () => {
    const server = appServer(appWith({ type: "api_key", end_user: { source: "issuer", issuer: { ...FIREBASE_ISSUER, required_claims: [{ path: "paid", equals: true }] } } }));
    renderSignIn("subscription");

    expect((await screen.findByRole("radio", { name: /Require a subscription/ })).getAttribute("aria-checked")).toBe("true");
    expect(screen.getByRole("combobox", { name: "Value 1" }).textContent).toContain("true");
    // The last claim stays: the check is turned off only by choosing Don't require a subscription.
    expect(screen.queryByRole("button", { name: "Remove claim 1" })).toBeNull();

    await userEvent.click(screen.getByRole("radio", { name: /Don't require a subscription/ }));
    await saveAndSettle();
    expect(server.patches[0]!.operations).toEqual([{ op: "replace", path: "/config/authentication/end_user/issuer/required_claims", value: [] }]);
  });

  it("forgets what another caller choice held once a new draft starts", async () => {
    const server = appServer(appWith({ type: "api_key", end_user: { source: "header", header: "x-user" } }));
    renderSignIn("users");

    await userEvent.click(await screen.findByRole("radio", { name: /Don't identify users/ }));
    await saveAndSettle();
    await userEvent.click(screen.getByRole("radio", { name: /Your server sends the user id/ }));

    // Not the header the last draft held: the saved app has none, so this starts afresh.
    expect((screen.getByLabelText("Header name") as HTMLInputElement).value).toBe("x-end-user-id");
    expect(server.patches).toHaveLength(1);
  });

  it("keeps each stored audience exactly as stored, line breaks and spaces included, when another is edited", async () => {
    const server = appServer(
      appWith({ type: "api_key", end_user: { source: "issuer", issuer: { ...FIREBASE_ISSUER, audience: ["staff\ninternal", "main"] } } }),
    );
    renderSignIn("users");

    // The value with a line break is shown as it is, not in an input that would change it.
    const first = await screen.findByLabelText("Audience 1");
    expect(first.tagName).toBe("PRE");
    expect(first.textContent).toBe("staff\ninternal");
    expect(screen.getByText(/Contains a line break, so it cannot be edited here/)).toBeTruthy();
    await userEvent.type(screen.getByLabelText("Audience 2"), "-2");
    await saveAndSettle();

    expect(server.patches[0]!.operations).toEqual([
      { op: "replace", path: "/config/authentication/end_user/issuer/audience", value: ["staff\ninternal", "main-2"] },
    ]);
  });

  it("can remove a value with a line break", async () => {
    const server = appServer(
      appWith({ type: "api_key", end_user: { source: "issuer", issuer: { ...FIREBASE_ISSUER, audience: ["staff\ninternal", "main"] } } }),
    );
    renderSignIn("users");

    await userEvent.click(await screen.findByRole("button", { name: "Remove audience 1" }));
    await saveAndSettle();

    expect(server.patches[0]!.operations).toEqual([{ op: "replace", path: "/config/authentication/end_user/issuer/audience", value: ["main"] }]);
  });

  it("saves a paid claim for an issuer whose stored values a preset would not accept", async () => {
    const server = appServer(appWith({ type: "api_key", end_user: { source: "issuer", issuer: { ...FIREBASE_ISSUER, issuer: [" ", "main"] } } }));
    renderSignIn("subscription");

    await userEvent.click(await screen.findByRole("radio", { name: /Require a subscription/ }));
    await userEvent.click(screen.getByRole("button", { name: "RevenueCat preset" }));
    await userEvent.type(screen.getByLabelText("Value 1"), "pro{Enter}");
    await saveAndSettle();

    expect(server.patches[0]!.operations.map((operation) => operation.path)).toEqual(["/config/authentication/end_user/issuer/required_claims"]);
  });

  it("edits a stored entitlement row with its own path", async () => {
    const issuer = { ...FIREBASE_ISSUER, entitlement: "revenuecat", required_claims: [{ path: "entitlements", contains: "pro" }] };
    const server = appServer(appWith({ type: "api_key", end_user: { source: "issuer", issuer } }));
    renderSignIn("subscription");

    await userEvent.type(await screen.findByLabelText("Value 1"), "max{Enter}");
    await saveAndSettle();

    expect(server.patches[0]!.operations).toEqual([
      { op: "replace", path: "/config/authentication/end_user/issuer/required_claims", value: [{ path: "entitlements", contains: ["pro", "max"] }] },
    ]);
  });

  it("keeps a comma inside a stored entitlement literal when another is edited", async () => {
    const issuer = { ...FIREBASE_ISSUER, entitlement: "revenuecat", required_claims: [{ path: "revenueCatEntitlements", contains: ["paid,trial", "pro"] }] };
    const server = appServer(appWith({ type: "api_key", end_user: { source: "issuer", issuer } }));
    renderSignIn("subscription");

    await screen.findByLabelText("Value 1");
    expect(tagsOf(1)).toEqual(["paid,trial", "pro"]);
    // A comma does not split what is typed either: Enter alone adds it, as one value.
    await userEvent.type(screen.getByLabelText("Value 1"), "max,plus{Enter}");
    expect(tagsOf(1)).toEqual(["paid,trial", "pro", "max,plus"]);
    await saveAndSettle();

    expect(server.patches[0]!.operations).toEqual([
      {
        op: "replace",
        path: "/config/authentication/end_user/issuer/required_claims",
        value: [{ path: "revenueCatEntitlements", contains: ["paid,trial", "pro", "max,plus"] }],
      },
    ]);
  });

  it("adds a typed value as a tag on Enter, and another on leaving the field, saving one value as text and two as a list", async () => {
    const server = appServer(appWith({ type: "api_key", end_user: { source: "issuer", issuer: FIREBASE_ISSUER } }));
    renderSignIn("subscription");

    await userEvent.click(await screen.findByRole("radio", { name: /Require a subscription/ }));
    await userEvent.type(screen.getByLabelText("Claim 1"), "tier");
    // Enter on nothing, or on spaces, adds no tag.
    await userEvent.type(screen.getByLabelText("Value 1"), "{Enter}   {Enter}");
    expect(screen.queryByRole("list", { name: "Values of claim 1" })).toBeNull();
    await userEvent.type(screen.getByLabelText("Value 1"), "gold{Enter}");
    expect(tagsOf(1)).toEqual(["gold"]);
    expect((screen.getByLabelText("Value 1") as HTMLInputElement).value).toBe("");
    await saveAndSettle();
    expect(server.patches[0]!.operations).toEqual([
      { op: "replace", path: "/config/authentication/end_user/issuer/required_claims", value: [{ path: "tier", contains: "gold" }] },
    ]);

    // Leaving the field adds what was typed, too.
    await userEvent.type(screen.getByLabelText("Value 1"), "platinum");
    await userEvent.tab();
    expect(tagsOf(1)).toEqual(["gold", "platinum"]);
    await saveAndSettle();
    expect(server.patches[1]!.operations).toEqual([
      { op: "replace", path: "/config/authentication/end_user/issuer/required_claims", value: [{ path: "tier", contains: ["gold", "platinum"] }] },
    ]);
  });

  it("removes a tag with its ×, and the last tag with Backspace in the empty input", async () => {
    const issuer = { ...FIREBASE_ISSUER, required_claims: [{ path: "plan", contains: ["pro", "max", "team"] }] };
    const server = appServer(appWith({ type: "api_key", end_user: { source: "issuer", issuer } }));
    renderSignIn("subscription");

    await userEvent.click(await screen.findByRole("button", { name: "Remove pro" }));
    expect(tagsOf(1)).toEqual(["max", "team"]);
    // Backspace first deletes what is typed; only in the empty input does it remove a tag.
    await userEvent.type(screen.getByLabelText("Value 1"), "x{Backspace}");
    expect(tagsOf(1)).toEqual(["max", "team"]);
    await userEvent.keyboard("{Backspace}");
    expect(tagsOf(1)).toEqual(["max"]);
    await saveAndSettle();

    expect(server.patches[0]!.operations).toEqual([
      { op: "replace", path: "/config/authentication/end_user/issuer/required_claims", value: [{ path: "plan", contains: ["max"] }] },
    ]);
  });

  it("keeps a value with a line break as a tag that can only be removed, saving it exactly as stored", async () => {
    const issuer = { ...FIREBASE_ISSUER, required_claims: [{ path: "plan", contains: ["staff\ninternal", "pro"] }] };
    const server = appServer(appWith({ type: "api_key", end_user: { source: "issuer", issuer } }));
    renderSignIn("subscription");

    await screen.findByLabelText("Value 1");
    expect(tagsOf(1)).toEqual(["staff\ninternal", "pro"]);
    // No input holds it, so nothing can change it here.
    expect(screen.getAllByRole("textbox").some((input) => (input as HTMLInputElement).value.includes("internal"))).toBe(false);
    expect(screen.getByText(/A value with a line break can only be removed here/)).toBeTruthy();
    await userEvent.type(screen.getByLabelText("Value 1"), "max{Enter}");
    await saveAndSettle();
    expect(server.patches[0]!.operations).toEqual([
      { op: "replace", path: "/config/authentication/end_user/issuer/required_claims", value: [{ path: "plan", contains: ["staff\ninternal", "pro", "max"] }] },
    ]);

    await userEvent.click(screen.getByRole("button", { name: "Remove staff internal" }));
    expect(tagsOf(1)).toEqual(["pro", "max"]);
    expect(screen.queryByText(/A value with a line break/)).toBeNull();
  });

  it("says a claim's one problem under it once the person leaves the claim, and keeps the number rule's own words", async () => {
    appServer(appWith({ type: "api_key", end_user: { source: "issuer", issuer: FIREBASE_ISSUER } }));
    renderSignIn("subscription");

    await userEvent.click(await screen.findByRole("radio", { name: /Require a subscription/ }));
    await userEvent.type(screen.getByLabelText("Claim 1"), "tier");
    expect(screen.queryByRole("alert")).toBeNull();
    // Into the value field and out of the claim, with no value given.
    await userEvent.click(screen.getByLabelText("Value 1"));
    await userEvent.click(document.body);
    expect(screen.getByRole("alert").textContent).toBe("Enter a claim name and at least one value.");
    expect(screen.getByLabelText("Value 1").getAttribute("aria-invalid")).toBe("true");
    await userEvent.type(screen.getByLabelText("Value 1"), "gold{Enter}");
    expect(screen.queryByRole("alert")).toBeNull();

    await chooseOption("Match 1", "equals number");
    await userEvent.clear(screen.getByLabelText("Value 1"));
    await userEvent.type(screen.getByLabelText("Value 1"), "x");
    expect(screen.getByRole("alert").textContent).toBe("Enter a number, such as 3 or 1.05.");
  });

  it("names each claim's fields by its number, with the column titles shown once", async () => {
    const issuer = { ...FIREBASE_ISSUER, required_claims: [{ path: "roles", contains: "member" }, { path: "plan", equals: "team" }] };
    appServer(appWith({ type: "api_key", end_user: { source: "issuer", issuer } }));
    renderSignIn("subscription");

    expect(((await screen.findByLabelText("Claim 2")) as HTMLInputElement).value).toBe("plan");
    expect(screen.getByRole("combobox", { name: "Match 2" }).textContent).toContain("equals text");
    expect((screen.getByLabelText("Value 2") as HTMLInputElement).value).toBe("team");
    expect(screen.getAllByText("Claim", { exact: true })).toHaveLength(1);
    expect(screen.getAllByText("Value", { exact: true })).toHaveLength(1);
    expect(screen.queryByRole("button", { name: "Add value" })).toBeNull();
    await userEvent.click(screen.getByRole("button", { name: "Remove claim 1" }));
    expect(((await screen.findByLabelText("Claim 1")) as HTMLInputElement).value).toBe("plan");
    expect(screen.queryByRole("button", { name: /^Remove claim/u })).toBeNull();
  });

  it("shows a stored billing.entitlements row as it is, with nothing to save", async () => {
    const issuer = { ...FIREBASE_ISSUER, entitlement: "revenuecat", required_claims: [{ path: "billing.entitlements", contains: "pro" }] };
    appServer(appWith({ type: "api_key", end_user: { source: "issuer", issuer } }));
    renderSignIn("subscription");

    expect(((await screen.findByLabelText("Claim 1")) as HTMLInputElement).value).toBe("billing.entitlements");
    expect(tagsOf(1)).toEqual(["pro"]);
    expect(saveDisabled()).toBe(true);
  });

  it("adds a RevenueCat entitlement as one more row, keeping the claims already there", async () => {
    const issuer = { ...FIREBASE_ISSUER, required_claims: [{ path: "roles", contains: "member" }, { path: "plan", equals: "team" }] };
    const server = appServer(appWith({ type: "api_key", end_user: { source: "issuer", issuer } }));
    renderSignIn("subscription");

    await userEvent.click(await screen.findByRole("button", { name: "RevenueCat preset" }));
    await userEvent.type(screen.getByLabelText("Value 3"), "pro{Enter}");
    await saveAndSettle();

    expect(server.patches[0]!.operations).toEqual([
      {
        op: "replace",
        path: "/config/authentication/end_user/issuer/required_claims",
        value: [{ path: "roles", contains: "member" }, { path: "plan", equals: "team" }, { path: "revenueCatEntitlements", contains: "pro" }],
      },
    ]);
  });

  it("keeps false when a claim moves from true or false to text and back", async () => {
    const issuer = { ...FIREBASE_ISSUER, required_claims: [{ path: "suspended", equals: false }] };
    appServer(appWith({ type: "api_key", end_user: { source: "issuer", issuer } }));
    renderSignIn("subscription");

    await screen.findByLabelText("Claim 1");
    await chooseOption("Match 1", "equals text");
    expect((screen.getByLabelText("Value 1") as HTMLInputElement).value).toBe("false");
    await chooseOption("Match 1", "equals true or false");
    expect(screen.getByRole("combobox", { name: "Value 1" }).textContent).toContain("false");
    // The same claim as stored: nothing to save.
    expect(saveDisabled()).toBe(true);
  });

  it("asks for true or false when a value cannot become one", async () => {
    const issuer = { ...FIREBASE_ISSUER, required_claims: [{ path: "tier", equals: "gold" }] };
    appServer(appWith({ type: "api_key", end_user: { source: "issuer", issuer } }));
    renderSignIn("subscription");

    await screen.findByLabelText("Claim 1");
    await chooseOption("Match 1", "equals true or false");
    expect(await saveBlocked()).toBe(true);
    expect(screen.getByText("Choose true or false.")).toBeTruthy();
  });

  it("saves a change of a claim's match type alone, text 3 becoming the number 3", async () => {
    const issuer = { ...FIREBASE_ISSUER, entitlement: "custom", required_claims: [{ path: "tier", equals: "3" }] };
    const server = appServer(appWith({ type: "api_key", end_user: { source: "issuer", issuer } }));
    renderSignIn("subscription");

    await screen.findByLabelText("Claim 1");
    expect(saveDisabled()).toBe(true);
    await chooseOption("Match 1", "equals number");
    expect(saveDisabled()).toBe(false);
    await saveAndSettle();

    expect(server.patches[0]!.operations).toEqual([{ op: "replace", path: "/config/authentication/end_user/issuer/required_claims", value: [{ path: "tier", equals: 3 }] }]);
  });

  it("lets a field a newer gateway wrote through, sending only what changed", async () => {
    const server = appServer(appWith({ ...IOS_AUTH, app_attest: { ...IOS_AUTH.app_attest, future_setting: "kept" } }));
    renderSignIn();

    await userEvent.click(await screen.findByRole("checkbox", { name: /Development/ }));
    expect(saveDisabled()).toBe(false);
    await saveAndSettle();

    expect(server.patches[0]!.operations).toEqual([
      { op: "replace", path: "/config/authentication/app_attest/environments", value: ["production", "development"] },
    ]);
  });

  it("keeps a paid-users choice through a refresh, as an edit made before the app changed", async () => {
    const server = appServer(appWith({ type: "api_key", end_user: { source: "issuer", issuer: FIREBASE_ISSUER } }));
    const { client } = renderSignIn("subscription");

    await userEvent.click(await screen.findByRole("radio", { name: /Require a subscription/ }));
    server.changeElsewhere((app) => ({ ...app, name: "Renamed elsewhere" }));
    await act(() => client.invalidateQueries());

    expect(await screen.findByText("This app changed since you started editing")).toBeTruthy();
    expect(screen.getByRole("radio", { name: /Require a subscription/ }).getAttribute("aria-checked")).toBe("true");
  });

  it("brings a claim's earlier values back when its match type returns", async () => {
    const issuer = { ...FIREBASE_ISSUER, required_claims: [{ path: "plan", contains: ["pro", "max"] }] };
    appServer(appWith({ type: "api_key", end_user: { source: "issuer", issuer } }));
    renderSignIn("subscription");

    await screen.findByLabelText("Claim 1");
    await chooseOption("Match 1", "equals text");
    expect((screen.getByLabelText("Value 1") as HTMLInputElement).value).toBe("pro");
    await chooseOption("Match 1", "contains");
    expect(tagsOf(1)).toEqual(["pro", "max"]);
    expect(saveDisabled()).toBe(true);
  });

  it("counts a number back at its stored value as no edit", async () => {
    const issuer = { ...FIREBASE_ISSUER, required_claims: [{ path: "tier", equals: 1.05 }] };
    appServer(appWith({ type: "api_key", end_user: { source: "issuer", issuer } }));
    renderSignIn("subscription");

    await screen.findByLabelText("Claim 1");
    await chooseOption("Match 1", "equals text");
    expect(saveDisabled()).toBe(false);
    await chooseOption("Match 1", "equals number");
    expect((screen.getByLabelText("Value 1") as HTMLInputElement).value).toBe("1.05");
    expect(saveDisabled()).toBe(true);
  });

  it("adds a second RevenueCat entitlement to the same row, as an alternative", async () => {
    const server = appServer(appWith({ type: "api_key", end_user: { source: "issuer", issuer: FIREBASE_ISSUER } }));
    renderSignIn("subscription");

    await userEvent.click(await screen.findByRole("radio", { name: /Require a subscription/ }));
    await userEvent.click(screen.getByRole("button", { name: "RevenueCat preset" }));
    await userEvent.type(screen.getByLabelText("Value 1"), "pro{Enter}");
    await userEvent.click(screen.getByRole("button", { name: "RevenueCat preset" }));
    // The second one goes into the same claim's value field, which has the focus.
    expect(document.activeElement).toBe(screen.getByLabelText("Value 1"));
    await userEvent.type(screen.getByLabelText("Value 1"), "max{Enter}");
    expect(screen.getAllByLabelText(/^Claim \d+$/u)).toHaveLength(1);
    await saveAndSettle();

    expect(server.patches[0]!.operations).toEqual([
      { op: "replace", path: "/config/authentication/end_user/issuer/required_claims", value: [{ path: "revenueCatEntitlements", contains: ["pro", "max"] }] },
    ]);
  });

  it("adds an entitlement to a RevenueCat row whose stored path has a trailing space", async () => {
    const issuer = { ...FIREBASE_ISSUER, required_claims: [{ path: "revenueCatEntitlements ", contains: "pro" }] };
    const server = appServer(appWith({ type: "api_key", end_user: { source: "issuer", issuer } }));
    renderSignIn("subscription");

    await userEvent.click(await screen.findByRole("button", { name: "RevenueCat preset" }));
    await userEvent.type(screen.getByLabelText("Value 1"), "max{Enter}");
    expect(screen.getAllByLabelText(/^Claim \d+$/u)).toHaveLength(1);
    await saveAndSettle();

    expect(server.patches[0]!.operations).toEqual([
      { op: "replace", path: "/config/authentication/end_user/issuer/required_claims", value: [{ path: "revenueCatEntitlements ", contains: ["pro", "max"] }] },
    ]);
  });

  it("reads any signed-in user from a label with no claims, and leaves the label alone when another field is edited", async () => {
    const issuer = { ...FIREBASE_ISSUER, provider: "custom", entitlement: "revenuecat", required_claims: [] };
    const server = appServer(appWith({ type: "api_key", end_user: { source: "issuer", issuer } }));
    renderSignIn("subscription");

    expect((await screen.findByRole("radio", { name: /Don't require a subscription/ })).getAttribute("aria-checked")).toBe("true");
    await openLevel("User sign-in (optional)");
    await userEvent.type(screen.getByLabelText("JWKS URL"), "?v=2");
    await saveAndSettle();

    expect(server.patches[0]!.operations).toEqual([
      { op: "replace", path: "/config/authentication/end_user/issuer/jwks_url", value: `${FIREBASE_ISSUER.jwks_url}?v=2` },
    ]);
  });

  it("refuses a number JSON cannot keep exactly, asking for a large id as text", async () => {
    appServer(appWith({ type: "api_key", end_user: { source: "issuer", issuer: { ...FIREBASE_ISSUER, required_claims: [{ path: "uid", equals: "1" }] } } }));
    renderSignIn("subscription");

    await screen.findByLabelText("Claim 1");
    await chooseOption("Match 1", "equals number");
    await userEvent.clear(screen.getByLabelText("Value 1"));
    await userEvent.type(screen.getByLabelText("Value 1"), "9007199254740993");

    expect(await saveBlocked()).toBe(true);
    expect(screen.getByText(/This number cannot be kept exactly. A large id must be text/)).toBeTruthy();

    // The same limit, however the whole number is written.
    for (const spelling of ["9007199254740992.0", "9.007199254740992e15"]) {
      await userEvent.clear(screen.getByLabelText("Value 1"));
      await userEvent.type(screen.getByLabelText("Value 1"), spelling);
      expect(screen.getByText(/This number cannot be kept exactly. A large id must be text/)).toBeTruthy();
      expect(await saveBlocked()).toBe(true);
    }

    // A safe whole number written with a fraction or an exponent is fine.
    await userEvent.clear(screen.getByLabelText("Value 1"));
    await userEvent.type(screen.getByLabelText("Value 1"), "3.0");
    expect(screen.queryByText(/cannot be kept exactly|Enter a number/)).toBeNull();
    await userEvent.clear(screen.getByLabelText("Value 1"));
    await userEvent.type(screen.getByLabelText("Value 1"), "3e2");
    expect(screen.queryByText(/cannot be kept exactly|Enter a number/)).toBeNull();
    expect(saveDisabled()).toBe(false);
  });

  it("asks for an equals rule on RevenueCat's claim to be changed by hand, adding no row", async () => {
    const issuer = { ...FIREBASE_ISSUER, required_claims: [{ path: "revenueCatEntitlements", equals: "pro" }] };
    appServer(appWith({ type: "api_key", end_user: { source: "issuer", issuer } }));
    renderSignIn("subscription");

    await userEvent.click(await screen.findByRole("button", { name: "RevenueCat preset" }));

    expect(screen.getByRole("status").textContent).toMatch(/already compares it with equals/);
    expect(screen.getAllByLabelText(/^Claim \d+$/u)).toHaveLength(1);
    expect(saveDisabled()).toBe(true);
  });

  it("brings a custom issuer's audiences back after a look at another provider", async () => {
    const server = appServer(
      appWith({ type: "api_key", end_user: { source: "issuer", issuer: { ...FIREBASE_ISSUER, provider: "custom", audience: ["one", "two", "three"] } } }),
    );
    renderSignIn("users");

    await screen.findByLabelText("Audience (aud)");
    await chooseOption("Identity provider", "Auth0");
    expect(screen.getByLabelText("Tenant domain")).toBeTruthy();
    await chooseOption("Identity provider", "Custom issuer");

    expect((screen.getByLabelText("Audience (aud)") as HTMLInputElement).value).toBe("one");
    expect((screen.getByLabelText("Audience 2") as HTMLInputElement).value).toBe("two");
    expect((screen.getByLabelText("Audience 3") as HTMLInputElement).value).toBe("three");
    expect(saveDisabled()).toBe(true);
    expect(server.patches).toEqual([]);
  });

  it("opens an issuer without a provider label in the custom editor, guessing nothing", async () => {
    const { provider: _label, ...unlabelled } = FIREBASE_ISSUER;
    appServer(appWith({ type: "api_key", end_user: { source: "issuer", issuer: unlabelled } }));
    renderSignIn("users");

    expect((await screen.findByRole("combobox", { name: "Identity provider" })).textContent).toContain("Custom issuer");
    expect((screen.getByLabelText("JWKS URL") as HTMLInputElement).value).toBe(FIREBASE_ISSUER.jwks_url);
    expect(saveDisabled()).toBe(true);
  });

  it("refuses a number whose typed digits a whole reading would lose", async () => {
    appServer(appWith({ type: "api_key", end_user: { source: "issuer", issuer: { ...FIREBASE_ISSUER, required_claims: [{ path: "uid", equals: "1" }] } } }));
    renderSignIn("subscription");

    await screen.findByLabelText("Claim 1");
    await chooseOption("Match 1", "equals number");
    for (const typed of ["9007199254740991.1", "1.00000000000000001", "1e-400", "1.00000000000000001e15"]) {
      await userEvent.clear(screen.getByLabelText("Value 1"));
      await userEvent.type(screen.getByLabelText("Value 1"), typed);
      expect(await saveBlocked()).toBe(true);
      expect(screen.getByText(/This number cannot be kept exactly/)).toBeTruthy();
    }
  });

  it("says a refusal about a field the cards do not show above the save button, leaving Save usable", async () => {
    const server = appServer(appWith({ type: "api_key", end_user: { source: "issuer", issuer: FIREBASE_ISSUER } }));
    server.state.refuse = { status: 400, code: "invalid_request", message: "config.authentication.end_user.issuer.token_header: cannot be xi-api-key: the gateway already uses that header" };
    renderSignIn("subscription");

    await userEvent.click(await screen.findByRole("radio", { name: /Require a subscription/ }));
    await userEvent.click(screen.getByRole("button", { name: "RevenueCat preset" }));
    await userEvent.type(screen.getByLabelText("Value 1"), "pro{Enter}");
    await userEvent.click(saveButton());

    const notice = (await screen.findByText("Not saved")).closest("[role=alert]") as HTMLElement;
    expect(within(notice).getByText("cannot be xi-api-key: the gateway already uses that header")).toBeTruthy();
    expect(saveDisabled()).toBe(false);
  });

  it("says what is wrong when the only value with a line break is removed", async () => {
    appServer(appWith({ type: "api_key", end_user: { source: "issuer", issuer: { ...FIREBASE_ISSUER, provider: "custom", audience: ["staff\ninternal"] } } }));
    renderSignIn("users");

    await userEvent.click(await screen.findByRole("button", { name: "Remove audience 1" }));

    expect(await saveBlocked()).toBe(true);
    const field = screen.getByText("Audience (aud)").closest("div.space-y-2") as HTMLElement;
    expect(within(field).getByRole("alert")).toBeTruthy();
  });

  it("drops the console's label for a paid check when Don't require a subscription ends it", async () => {
    const issuer = { ...FIREBASE_ISSUER, entitlement: "revenuecat", required_claims: [{ path: "revenueCatEntitlements", contains: "pro" }] };
    const server = appServer(appWith({ type: "api_key", end_user: { source: "issuer", issuer } }));
    renderSignIn("subscription");

    await userEvent.click(await screen.findByRole("radio", { name: /Don't require a subscription/ }));
    await saveAndSettle();

    expect(server.patches[0]!.operations).toEqual([
      { op: "replace", path: "/config/authentication/end_user/issuer/required_claims", value: [] },
      { op: "remove", path: "/config/authentication/end_user/issuer/entitlement" },
    ]);
  });

  it("shows a refusal about the sign-in inside the field it names", async () => {
    const server = appServer(testApp());
    server.state.refuse = { status: 400, code: "invalid_request", message: "config.authentication.end_user.header: cannot be xi-api-key: the gateway already uses that header" };
    renderSignIn("users");

    const header = await screen.findByLabelText("Header name");
    await userEvent.clear(header);
    await userEvent.type(header, "x-user");
    await userEvent.click(saveButton());

    await waitFor(() => expect(within(fieldOf("Header name")).queryByRole("alert")).not.toBeNull());
    expect(within(fieldOf("Header name")).getByRole("alert").textContent).toBe("cannot be xi-api-key: the gateway already uses that header");
  });

  it("explains a refusal about another part of the app, such as per-user limits", async () => {
    const server = appServer(testApp());
    server.state.refuse = { status: 400, code: "invalid_request", message: "config.limits.per_user: needs an authentication.end_user source other than none" };
    renderSignIn("users");

    await userEvent.click(await screen.findByRole("radio", { name: /Don't identify users/ }));
    await userEvent.click(saveButton());

    const notice = (await screen.findByText("Not saved")).closest("[role=alert]") as HTMLElement;
    expect(within(notice).getByText("needs an authentication.end_user source other than none")).toBeTruthy();
  });

  it("keeps an edit made before the app changed elsewhere, and will not save it at the newer revision", async () => {
    const server = appServer(appWith(IOS_AUTH));
    const { client } = renderSignIn();

    const team = await screen.findByLabelText("Apple Team ID");
    await userEvent.clear(team);
    await userEvent.type(team, "ZYXWV98765");
    server.changeElsewhere((app) => ({ ...app, name: "Renamed elsewhere" }));
    await act(() => client.invalidateQueries());

    expect(await screen.findByText("This app changed since you started editing")).toBeTruthy();
    expect((screen.getByLabelText("Apple Team ID") as HTMLInputElement).value).toBe("ZYXWV98765");
    expect(saveDisabled()).toBe(true);
    expect(server.patches).toEqual([]);

    await userEvent.click(screen.getByRole("button", { name: "Discard my edits" }));
    expect((screen.getByLabelText("Apple Team ID") as HTMLInputElement).value).toBe("ABCDE12345");
    expect(screen.queryByText("This app changed since you started editing")).toBeNull();
  });

  it("follows a newer version of the app while nothing is edited", async () => {
    const server = appServer(appWith(IOS_AUTH));
    const { client } = renderSignIn();

    await screen.findByLabelText("Apple Team ID");
    server.changeElsewhere((app) => ({ ...app, config: { ...(app.config as object), authentication: { ...IOS_AUTH, app_attest: { ...IOS_AUTH.app_attest, team_id: "NEWTEAM123" } } } }));
    await act(() => client.invalidateQueries());

    await waitFor(() => expect((screen.getByLabelText("Apple Team ID") as HTMLInputElement).value).toBe("NEWTEAM123"));
    await userEvent.click(screen.getByRole("checkbox", { name: /Development/ }));
    await saveAndSettle();
    expect(server.patches[0]!.revision).toBe(3);
  });

  it("offers nothing to save until something changes", async () => {
    appServer(appWith(IOS_AUTH));
    renderSignIn();
    await screen.findByLabelText("Apple Team ID");
    expect(screen.queryByRole("button", { name: "Save changes" })).toBeNull();
  });
});

describe("Auth policy levels (v1's layout)", () => {
  /** A level's row in the list: its link, or the plain row of a level that does not apply yet. */
  const levelRow = (name: string) => within(levelList()).getByText(name).closest("a, [aria-disabled]") as HTMLElement;

  it("lists the three levels, each with how it stands, and opens the first", async () => {
    appServer(appWith(IOS_AUTH));
    renderSignIn();

    await screen.findByLabelText("Apple Team ID");
    expect(levelRow("Application identity").textContent).toContain("Verified with App Attest");
    expect(levelRow("Application identity").getAttribute("aria-current")).toBe("page");
    expect(levelRow("User sign-in (optional)").textContent).toContain("Sign-in not required");
    // Paid users need sign-in: without it the check is shown but cannot be opened.
    expect(levelRow("Subscription check (optional)").textContent).toContain("Needs sign-in");
    expect(levelRow("Subscription check (optional)").tagName).not.toBe("A");
    expect(within(levelList()).queryByRole("link", { name: /Subscription check/ })).toBeNull();

    // The status follows the draft.
    await userEvent.clear(screen.getByLabelText("Apple Team ID"));
    expect(levelRow("Application identity").textContent).toContain("Team or bundle id missing");
  });

  it("says how a server app's levels stand when only paid, signed-in users may call", async () => {
    const issuer = { ...FIREBASE_ISSUER, required_claims: [{ path: "revenueCatEntitlements", contains: "pro" }] };
    appServer(appWith({ type: "api_key", end_user: { source: "issuer", issuer } }));
    renderSignIn();

    expect(await screen.findByRole("heading", { name: "Application identity" })).toBeTruthy();
    expect(levelRow("Application identity").textContent).toContain("Verified with API keys");
    expect(levelRow("User sign-in (optional)").textContent).toContain("Signed-in users only");
    expect(levelRow("Subscription check (optional)").textContent).toContain("Subscription required");
    expect(levelRow("Subscription check (optional)").tagName).toBe("A");
  });

  it("says a server app's user id comes from its server", async () => {
    appServer(testApp());
    renderSignIn("users");

    expect(await screen.findByLabelText("Header name")).toBeTruthy();
    expect(levelRow("User sign-in (optional)").textContent).toContain("Your server sends the user id");
    await userEvent.click(screen.getByRole("radio", { name: /Don't identify users/ }));
    expect(levelRow("User sign-in (optional)").textContent).toContain("Users not identified");
  });

  it("gives each level its own address, showing only that level's card", async () => {
    appServer(appWith({ type: "api_key", end_user: { source: "issuer", issuer: FIREBASE_ISSUER } }));
    const { router } = renderSignIn();

    expect(await screen.findByRole("heading", { name: "Application identity" })).toBeTruthy();
    expect(levelRow("User sign-in (optional)").getAttribute("href")).toBe("/apps/my-app/sign-in/users");

    await openLevel("User sign-in (optional)");
    expect(router.location.pathname).toBe("/apps/my-app/sign-in/users");
    expect(screen.getByRole("heading", { name: "User sign-in (optional)" })).toBeTruthy();
    // The identity provider sits inside this level's card when sign-in is required.
    expect(screen.getByRole("heading", { name: "Identity provider" })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "Application identity" })).toBeNull();
    expect(levelRow("User sign-in (optional)").getAttribute("aria-current")).toBe("page");

    await openLevel("Subscription check");
    expect(router.location.pathname).toBe("/apps/my-app/sign-in/subscription");
    expect(screen.getByRole("radio", { name: /Don't require a subscription/ })).toBeTruthy();
    expect(screen.queryByRole("heading", { name: "User sign-in (optional)" })).toBeNull();
  });

  it("sends an unknown level to the first one", async () => {
    appServer(appWith(IOS_AUTH));
    const { router } = renderSignIn("nope");

    expect(await screen.findByLabelText("Apple Team ID")).toBeTruthy();
    await waitFor(() => expect(router.location.pathname).toBe("/apps/my-app/sign-in/identity"));
  });

  it("sends the subscription check to the first level while sign-in is not required", async () => {
    appServer(appWith(IOS_AUTH));
    const { router } = renderSignIn("subscription");

    expect(await screen.findByLabelText("Apple Team ID")).toBeTruthy();
    await waitFor(() => expect(router.location.pathname).toBe("/apps/my-app/sign-in/identity"));
  });

  it("keeps unsaved edits on every level when switching between them, and saves them together", async () => {
    const server = appServer(appWith(IOS_AUTH));
    renderSignIn();

    const team = await screen.findByLabelText("Apple Team ID");
    await userEvent.clear(team);
    await userEvent.type(team, "ZYXWV98765");

    await openLevel("User sign-in (optional)");
    // Another level of the same form: nothing asks about leaving.
    expect(screen.queryByText("Leave without saving?")).toBeNull();
    await userEvent.click(screen.getByRole("radio", { name: /Require sign-in/ }));
    // Sign-in is now required, so the subscription check can be opened.
    expect(levelRow("Subscription check (optional)").tagName).toBe("A");

    await openLevel("Application identity");
    expect((screen.getByLabelText("Apple Team ID") as HTMLInputElement).value).toBe("ZYXWV98765");
    await openLevel("User sign-in (optional)");
    expect(screen.getByRole("radio", { name: /Require sign-in/ }).getAttribute("aria-checked")).toBe("true");

    // Back to not requiring sign-in leaves only the team id to save.
    await userEvent.click(screen.getByRole("radio", { name: /Don't require sign-in/ }));
    await saveAndSettle();
    expect(server.patches).toEqual([
      { revision: 2, operations: [{ op: "replace", path: "/config/authentication/app_attest/team_id", value: "ZYXWV98765" }] },
    ]);
  });
});
