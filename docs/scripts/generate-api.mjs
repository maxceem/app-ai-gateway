import { mkdir, rm, writeFile } from "node:fs/promises";
import { createOpenAPIDocument } from "../../v2/src/contracts/openapi.ts";
import { generateFiles } from "fumadocs-openapi";
import { createOpenAPI } from "fumadocs-openapi/server";

const output = new URL("../content/docs/api/", import.meta.url);
const schema = new URL("../public/openapi.json", import.meta.url).pathname;
const document = createOpenAPIDocument();
await mkdir(new URL("../public/", import.meta.url), { recursive: true });
await writeFile(schema, JSON.stringify(document, null, 2) + "\n");

// Search results show a page's meta description, and an operation's own
// description is long, technical, or missing. So every endpoint page gets a
// short one built from what the reader is looking for: the action, the
// endpoint, and the credential it takes. Fumadocs hands the frontmatter hook
// only the title, which is the operation's summary, so operations are found by
// summary, and a summary must name one operation.
const MAX_DESCRIPTION = 155;
const MIN_DESCRIPTION = 70;
const operations = new Map();
for (const [path, item] of Object.entries(document.paths ?? {})) {
  for (const [method, operation] of Object.entries(item)) {
    if (!operation?.operationId) continue;
    if (operations.has(operation.summary)) {
      throw new Error(`Two operations share the summary "${operation.summary}"; each endpoint page needs its own title.`);
    }
    operations.set(operation.summary, { method: method.toUpperCase(), path, security: operation.security });
  }
}

function credential(security) {
  const schemes = new Set((security ?? []).flatMap((requirement) => Object.keys(requirement)));
  if (schemes.has("ManagementBearer")) return "Accepts a management key, MCP OAuth token or console session.";
  if (schemes.has("ConsoleSession")) return "Accepts a console session only.";
  if (schemes.has("GatewayBearer")) return "Accepts a gateway token or an app API key.";
  if (schemes.has("CliPollProof")) return "Accepts the CLI's private operation token.";
  // Public operations still prove something in their body or headers, so
  // claiming they need nothing would mislead.
  return undefined;
}

function metaDescription(summary) {
  const operation = operations.get(summary);
  if (!operation) throw new Error(`No operation has the summary "${summary}".`);
  const endpoint = `${summary} (${operation.method} ${operation.path})`;
  let text = `${endpoint} in the App AI Gateway API.`;
  if (text.length > MAX_DESCRIPTION) return `${endpoint}.`;
  const access = credential(operation.security);
  if (access && `${text} ${access}`.length <= MAX_DESCRIPTION) text = `${text} ${access}`;
  if (text.length < MIN_DESCRIPTION) text = `${text} See its request, responses and error codes.`;
  return text;
}

await rm(output, { recursive: true, force: true });
await generateFiles({
  input: createOpenAPI({ input: [schema] }),
  output: output.pathname,
  includeDescription: true,
  frontmatter: (title, _description, context) =>
    context.type === "operation" ? { description: metaDescription(title) } : {},
  groupBy: "tag",
  meta: true,
});

await writeFile(new URL("index.mdx", output), `---
title: API reference
description: App management and integration endpoints from the gateway's OpenAPI 3.1 contract.
---

The endpoint pages cover app management and integration. Provider requests
follow each provider's own API: see [Calling the provider proxy](/integrate/proxy).
Download the [OpenAPI document](/openapi.json) for request and response schemas.

## Endpoint groups

<Cards>
  <Card title="App sign-in" href="/api/app-sign-in/appAuthChallenge" description="App Attest registration and gateway token exchange." />
  <Card title="Live sessions" href="/api/live-sessions/startSession" description="Start a voice or other live session through the relay." />
  <Card title="Admin applications" href="/api/admin-applications/listApps" description="Create, check, change and delete apps." />
  <Card title="Admin providers" href="/api/admin-providers/listProviders" description="Provider connections and their keys." />
  <Card title="Admin usage" href="/api/admin-usage/getAppUsage" description="Totals, daily usage and recent charges." />
  <Card title="Admin access" href="/api/admin-access/createManagementKey" description="Accounts, management keys, and CLI and MCP sign-ins." />
</Cards>
`);
