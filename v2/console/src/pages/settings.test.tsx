import { describe, expect, it } from "vitest";
import { Route, Routes } from "react-router-dom";
import { screen } from "@testing-library/react";
import { SettingsPage } from "./settings";
import { renderAuthenticated } from "@/test/render";

/** Settings is only reachable through its section routes, so tests mount them. */
function renderSettings(route = "/settings/account") {
  return renderAuthenticated(
    <Routes>
      <Route path="/settings/:section" element={<SettingsPage />} />
    </Routes>,
    { route },
  );
}

describe("SettingsPage", () => {
  it("opens on the account section, titled by it", () => {
    renderSettings();

    expect(screen.getByRole("heading", { level: 1, name: "Account" })).toBeTruthy();
    expect(screen.getByText("ada@example.test")).toBeTruthy();
    // The sections are listed in the sidebar, not on the page.
    expect(screen.queryByRole("navigation")).toBeNull();
  });

  it("shows the section the address names", () => {
    renderSettings("/settings/password");

    expect(screen.getByRole("heading", { level: 1, name: "Change password" })).toBeTruthy();
    expect(screen.getByLabelText(/current password/i)).toBeTruthy();
    expect(screen.queryByText("ada@example.test")).toBeNull();
  });

  it("falls back to the account section for an unknown one", () => {
    const { router } = renderSettings("/settings/nonsense");

    expect(router.location.pathname).toBe("/settings/account");
    expect(screen.getByText("ada@example.test")).toBeTruthy();
  });
});
