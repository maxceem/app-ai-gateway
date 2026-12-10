/** The gateway's own CLI, `agw`, as the gateway registers it (`CLI_CLIENT_ID` in `src/auth/identity.ts`). */
const GATEWAY_CLI_CLIENT_ID = "agw-cli";

/**
 * Whether the client asking the browser sign-in page is the gateway's own
 * CLI. The page then neither names it nor offers a grant: its name tells the
 * person nothing, and it always asks to manage, which the person gets with
 * the role they have. Any other client is named, because its name is how the
 * person tells which app asks, and offered the grant choice.
 */
export function isGatewayCli(client: { id: string; source: "cimd" | "registered" }): boolean {
  return client.source === "registered" && client.id === GATEWAY_CLI_CLIENT_ID;
}
