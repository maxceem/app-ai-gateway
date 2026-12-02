import { describe, expect, it } from "vitest";
import { render } from "@testing-library/react";
import { ISSUER_PRESETS } from "@/lib/issuer-presets";
import { PROVIDER_TYPES, providerLabel } from "@/lib/providers";
import { AuthBrandIcon, CloudflareGatewayIcon, ProviderName } from "./brand-icon";

/** Provider types shown without a mark. A new type needs a mark, or a place here. */
const UNMARKED_PROVIDERS = new Set<string>();

describe("brand marks", () => {
  it.each(PROVIDER_TYPES.map((entry) => entry.type))("names the %s provider type, with its mark when it has one", (type) => {
    const { container } = render(<ProviderName type={type} />);
    expect(container.textContent).toBe(providerLabel(type));
    expect(container.querySelector("svg") === null).toBe(UNMARKED_PROVIDERS.has(type));
  });

  it("draws {} for a custom provider", () => {
    const { container } = render(<ProviderName type="custom" />);
    expect(container.querySelector("svg.lucide-braces")).not.toBeNull();
  });

  it("draws Cloudflare AI Gateway's mark", () => {
    const { container } = render(<CloudflareGatewayIcon />);
    expect(container.querySelector("svg")).not.toBeNull();
    expect(container.textContent).toBe("");
  });

  it.each(ISSUER_PRESETS.map((preset) => preset.id))("marks the %s identity provider unless it names no vendor", (id) => {
    const { container } = render(<AuthBrandIcon id={id} />);
    expect(container.querySelector("svg") === null).toBe(id === "custom");
  });
});
