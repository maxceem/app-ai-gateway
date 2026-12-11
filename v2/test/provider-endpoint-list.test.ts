/**
 * Apps store provider endpoints by their text, such as `POST /v1/chat/completions`:
 * in their routing, their Custom Endpoints and their fallbacks. A built-in
 * endpoint whose text changes, or that goes away, would leave those apps
 * naming something the gateway no longer has. `provider-endpoints.json` lists
 * every declared endpoint, by provider type, in declared order.
 *
 * - A new endpoint is added to the list.
 * - A listed one is never removed or written differently: its apps would stop
 *   working.
 */
import { describe, expect, it } from "vitest";
import { BUILT_IN_PROVIDERS } from "../src/providers/index.ts";
import { providerEndpointOf } from "../src/providers/provider-endpoint.ts";
import listed from "./provider-endpoints.json";

const LISTED: Readonly<Record<string, readonly string[]>> = listed;

describe("the checked-in provider endpoint list", () => {
  it("lists every declared endpoint, in declared order", () => {
    const declared = Object.fromEntries(Object.entries(BUILT_IN_PROVIDERS).map(([type, description]) => [type, description.endpoints.map(providerEndpointOf)]));
    expect(declared, "add a new endpoint to test/provider-endpoints.json; never remove or rewrite a listed one, or apps that name it stop working").toEqual(LISTED);
  });
});
