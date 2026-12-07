import { describe, expect, it } from "vitest";
import { render } from "@testing-library/react";
import { ISSUER_PRESETS } from "@/lib/issuer-presets";
import { PROVIDER_TYPES, providerLabel } from "@/lib/providers";
import { AuthBrandIcon, ProviderName } from "./brand-icon";

/** Provider types shown without a mark. A new type needs a mark, or a place here. */
const UNMARKED_PROVIDERS = new Set<string>();

describe("brand marks", () => {
  it("names every provider type, with its mark when it has one", () => {
    for (const { type } of PROVIDER_TYPES) {
      const { container, unmount } = render(<ProviderName type={type} />);
      expect(container.textContent, type).toBe(providerLabel(type));
      expect(container.querySelector("svg") === null, type).toBe(UNMARKED_PROVIDERS.has(type));
      unmount();
    }
  });

  it("marks every identity provider unless it names no vendor", () => {
    for (const { id } of ISSUER_PRESETS) {
      const { container, unmount } = render(<AuthBrandIcon id={id} />);
      expect(container.querySelector("svg") === null, id).toBe(id === "custom");
      unmount();
    }
  });
});
