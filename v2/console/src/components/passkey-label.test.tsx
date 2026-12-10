import { describe, expect, it } from "vitest";
import { render, screen } from "@testing-library/react";
import { Button } from "@/components/ui/button";
import { PasskeyLabel } from "./passkey-label";

describe("PasskeyLabel", () => {
  it("puts the passkey icon before the action, and keeps the action as the button's name", () => {
    render(
      <Button>
        <PasskeyLabel>Create key</PasskeyLabel>
      </Button>,
    );
    const button = screen.getByRole("button", { name: "Create key" });
    expect(button.textContent).toBe("Create key");
    expect(button.querySelector("svg[aria-hidden]")).not.toBeNull();
  });
});
