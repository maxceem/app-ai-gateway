/**
 * An example request as code to copy and run: Node.js and Python for an app
 * called with a key, Swift for an iOS app. Plain functions with no Worker code
 * (`./app-snippet.ts` builds the requests), like the curl in
 * `./snippet-request.ts`.
 *
 * Every value the app's settings control (a URL, a model, a header) goes into
 * the code only as a string literal of that language, never as code. A value
 * with a control or invisible character never reaches here: the example is
 * left out before (`holdsControl` in `./app-snippet.ts`). The credential is
 * read from an environment variable, as in the curl, and never written in.
 */
import type { SnippetCredential, SnippetRequest, TokenExchange } from "./snippet-request.ts";

/** A JavaScript string literal. JSON is valid JavaScript. */
const js = (text: string) => JSON.stringify(text);

/** A Python string literal. The escapes JSON writes are all valid in Python. */
const py = (text: string) => JSON.stringify(text);

/** A value as a Python literal: JSON with Python's `True`, `False` and `None`. */
function pyValue(value: unknown, indent: string): string {
  if (value === null || value === undefined) return "None";
  if (value === true) return "True";
  if (value === false) return "False";
  if (typeof value === "string") return py(value);
  if (typeof value === "number") return JSON.stringify(value);
  const inner = `${indent}    `;
  if (Array.isArray(value)) {
    if (value.length === 0) return "[]";
    return `[\n${value.map((item) => `${inner}${pyValue(item, inner)},`).join("\n")}\n${indent}]`;
  }
  const entries = Object.entries(value as Record<string, unknown>);
  if (entries.length === 0) return "{}";
  return `{\n${entries.map(([key, item]) => `${inner}${py(key)}: ${pyValue(item, inner)},`).join("\n")}\n${indent}}`;
}

/** A Swift string literal: only `\` and `"` need escaping, as no control character gets this far. */
const swift = (text: string) => `"${swiftInner(text)}"`;

/** Text as it goes inside a Swift string literal. */
const swiftInner = (text: string) => text.replaceAll("\\", "\\\\").replaceAll('"', '\\"');

/** A Swift raw string literal holding `text` as it is: enough `#` that nothing in it ends the literal. */
function swiftRaw(text: string): string {
  let hashes = "#";
  while (text.includes(`"${hashes}`)) hashes += "#";
  return `${hashes}"${text}"${hashes}`;
}

/** The header that carries the credential, or the gateway token after an exchange, as a JavaScript property. */
function jsHeaders(request: SnippetRequest, authorization: string | null, indent: string): string {
  const lines = [
    ...(authorization === null ? [] : [`${indent}Authorization: ${authorization},`]),
    ...Object.entries(request.headers).map(([name, value]) => `${indent}${js(name)}: ${js(value)},`),
  ];
  return `{\n${lines.join("\n")}\n${indent.slice(2)}}`;
}

/**
 * The request as a Node.js script, the credential read from its environment
 * variable. With `exchange`, it first exchanges the app key and the user's
 * token for a gateway token, as the curl does.
 */
export function nodeCode(request: SnippetRequest, credential: SnippetCredential, exchange?: TokenExchange): string {
  const form = request.form !== undefined || request.file !== undefined;
  const lines = [`// Node.js 20 or later. Save as request.mjs, then run: node request.mjs`];
  if (request.file !== undefined) lines.push(`import { openAsBlob } from "node:fs";`);
  lines.push("");
  let authorization = `\`${credential.scheme} \${process.env.${credential.variable}}\``;
  if (exchange !== undefined) {
    lines.push(
      `const exchange = await fetch(${js(exchange.url)}, {`,
      `  method: "POST",`,
      `  headers: { "Content-Type": "application/json" },`,
      `  body: JSON.stringify({ api_key: process.env.${exchange.keyVariable}, issuer_token: process.env.${exchange.tokenVariable} }),`,
      `});`,
      `if (!exchange.ok) throw new Error(\`Token exchange failed: \${exchange.status} \${await exchange.text()}\`);`,
      `const { access_token: token } = await exchange.json();`,
      "",
    );
    authorization = `\`${credential.scheme} \${token}\``;
  }
  if (form) {
    lines.push(`const form = new FormData();`);
    for (const [name, value] of Object.entries(request.form ?? {})) lines.push(`form.append(${js(name)}, ${js(value)});`);
    if (request.file !== undefined) lines.push(`form.append(${js(request.file.field)}, await openAsBlob(${js(request.file.name)}), ${js(request.file.name)});`);
    lines.push("");
  }
  lines.push(`const response = await fetch(${js(request.url)}, {`, `  method: ${js(request.method)},`, `  headers: ${jsHeaders(request, authorization, "    ")},`);
  if (request.body !== undefined) lines.push(`  body: JSON.stringify(${JSON.stringify(request.body, null, 2).replaceAll("\n", "\n  ")}),`);
  if (form) lines.push(`  body: form,`);
  lines.push(`});`, `console.log(response.status, await response.text());`);
  return lines.join("\n");
}

/**
 * The request as a Python script with `requests`, the credential read from
 * its environment variable. With `exchange`, it first exchanges for a gateway
 * token, as the curl does.
 */
export function pythonCode(request: SnippetRequest, credential: SnippetCredential, exchange?: TokenExchange): string {
  const lines = [`# pip install requests`, `import os`, ``, `import requests`, ``];
  let authorization = `f"${credential.scheme} {os.environ['${credential.variable}']}"`;
  if (exchange !== undefined) {
    lines.push(
      `exchange = requests.post(`,
      `    ${py(exchange.url)},`,
      `    json={"api_key": os.environ["${exchange.keyVariable}"], "issuer_token": os.environ["${exchange.tokenVariable}"]},`,
      `)`,
      `exchange.raise_for_status()`,
      `token = exchange.json()["access_token"]`,
      ``,
    );
    authorization = `f"${credential.scheme} {token}"`;
  }
  const headers = [`        "Authorization": ${authorization},`, ...Object.entries(request.headers).map(([name, value]) => `        ${py(name)}: ${py(value)},`)];
  lines.push(`response = requests.request(`, `    ${py(request.method)},`, `    ${py(request.url)},`, `    headers={\n${headers.join("\n")}\n    },`);
  if (request.body !== undefined) lines.push(`    json=${pyValue(request.body, "    ")},`);
  if (request.form !== undefined) lines.push(`    data=${pyValue(request.form, "    ")},`);
  if (request.file !== undefined) lines.push(`    files={${py(request.file.field)}: open(${py(request.file.name)}, "rb")},`);
  lines.push(`)`, `print(response.status_code, response.text)`);
  return lines.join("\n");
}

/** Where a Swift example sends its request: a provider route, or a Custom Endpoint. */
export type SwiftTarget = { readonly provider: string; readonly providerPath: string } | { readonly customEndpoint: string };

export interface SwiftClient {
  readonly appId: string;
  readonly baseUrl: string;
  /** Whether the app's users sign in with an issuer, rather than each install being the user. */
  readonly issuer: boolean;
  /** Whether the client must send the app's publishable key: split keys are on, or being set up, for the account. */
  readonly publishableKey: boolean;
}

/**
 * The request as Swift, sent from an iOS app with the Swift SDK, which adds
 * the gateway token, the App Attest proof and the app's version. Headers the
 * SDK does not set, such as `anthropic-version`, are added to the request it
 * builds, which keeps its proof valid.
 */
export function swiftCode(request: SnippetRequest, target: SwiftTarget, client: SwiftClient): string {
  const auth = client.issuer
    ? [
        `    authMode: .appAttest(issuerTokenProvider: { forceRefresh in`,
        `        // Return the signed-in user's ID token from your sign-in provider.`,
        `        try await currentUserIDToken(forceRefresh: forceRefresh)`,
        `    })${client.publishableKey ? "," : ""}`,
      ]
    : [`    authMode: .appAttestInstall${client.publishableKey ? "," : ""}`];
  const lines = [
    `import AppAIGateway`,
    `import Foundation`,
    ``,
    `// Make the client once, and keep it for the app's lifetime.`,
    `let gateway = AppAIGatewayClient(`,
    `    appID: ${swift(client.appId)},`,
    `    baseURL: URL(string: ${swift(client.baseUrl)})!,`,
    ...auth,
    ...(client.publishableKey ? [`    publishableKey: "<this app's publishable key>"`] : []),
    `)`,
    ``,
    `func sendRequest() async throws {`,
  ];
  const form = request.form !== undefined || request.file !== undefined;
  let body: string | null = null;
  let contentType: string | null = null;
  if (request.body !== undefined) {
    body = `Data(${swiftRaw(JSON.stringify(request.body))}.utf8)`;
    contentType = swift("application/json");
  } else if (form) {
    lines.push(`    let boundary = UUID().uuidString`, `    var body = Data()`);
    for (const [name, value] of Object.entries(request.form ?? {})) {
      lines.push(`    body.append(Data("--\\(boundary)\\r\\nContent-Disposition: form-data; name=\\"${swiftInner(name)}\\"\\r\\n\\r\\n${swiftInner(value)}\\r\\n".utf8))`);
    }
    if (request.file !== undefined) {
      lines.push(
        `    // The recording to send, such as one bundled with the app.`,
        `    let audio = try Data(contentsOf: Bundle.main.url(forResource: ${swift(request.file.name)}, withExtension: nil)!)`,
        `    body.append(Data("--\\(boundary)\\r\\nContent-Disposition: form-data; name=\\"${swiftInner(request.file.field)}\\"; filename=\\"${swiftInner(request.file.name)}\\"\\r\\n\\r\\n".utf8))`,
        `    body.append(audio)`,
        `    body.append(Data("\\r\\n".utf8))`,
      );
    }
    lines.push(`    body.append(Data("--\\(boundary)--\\r\\n".utf8))`, ``);
    body = "body";
    contentType = `"multipart/form-data; boundary=\\(boundary)"`;
  }
  const where = "customEndpoint" in target ? [`        endpointSlug: ${swift(target.customEndpoint)},`] : [`        provider: ${swift(target.provider)},`, `        providerPath: ${swift(target.providerPath)},`];
  const options = [
    ...where,
    ...(request.method === "POST" ? [] : [`        method: ${swift(request.method)},`]),
    ...(body === null ? [] : [`        body: ${body},`]),
    ...(contentType === null ? [] : [`        contentType: ${contentType}`]),
  ];
  // The last argument before the closure takes no comma.
  options[options.length - 1] = options.at(-1)!.replace(/,$/u, "");
  // Content-Type goes through `contentType`; the SDK sets the app's version itself.
  const extra = Object.entries(request.headers).filter(([name]) => !["content-type", "x-app-version"].includes(name.toLowerCase()));
  const send =
    extra.length === 0
      ? [`    ) { try await URLSession.shared.data(for: $0) }`]
      : [
          `    ) { request in`,
          `        var request = request`,
          ...extra.map(([name, value]) => `        request.setValue(${swift(value)}, forHTTPHeaderField: ${swift(name)})`),
          `        return try await URLSession.shared.data(for: request)`,
          `    }`,
        ];
  lines.push(`    let (data, response) = try await gateway.withAuthorizedRequest(`, ...options, ...send);
  lines.push(`    print((response as! HTTPURLResponse).statusCode, String(decoding: data, as: UTF8.self))`, `}`);
  return lines.join("\n");
}
