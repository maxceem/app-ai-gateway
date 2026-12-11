/**
 * The built-in commands that change things: the ones that need this machine,
 * because a provider key comes from a hidden prompt, stdin or a browser, or a
 * new app key is made in the browser with a passkey (with split keys off, it
 * goes to a private file). Every other change is a gateway command, built
 * from its tool list.
 */
import { readFile, unlink } from "node:fs/promises";
import { APP_STATUSES, CUSTOM_PROVIDER_TYPE } from "../../src/contracts/admin.ts";
import type { OperationResponse } from "../../src/contracts/catalog.ts";
import { parsePathLines, type ListedPath } from "../../src/contracts/path-lines.ts";
import { CliError, fail } from "./common.ts";
import type { Context } from "./context.ts";
import { secret } from "./input.ts";
import { flagList, type Flags } from "./parser.ts";
import type { KeyOutput } from "./state.ts";

type Provider = OperationResponse<"getProvider">["provider"];
type CreatedKey = NonNullable<OperationResponse<"createApp">["api_key"]>;
type OperationStatus = OperationResponse<"getOperation">;
/** A key a person made in the browser: its name and id, never the key. */
type BrowserKey = NonNullable<NonNullable<OperationStatus["result"]>["api_key"]>;

/** A key step not waited for (`--json`, `--no-input`): where a person makes the key, and the operation to wait on. */
export interface KeyStep {
  id: string;
  url: string;
  expiresAt: string;
}

/** What a new app key looks like once it is in its file: everything but the key. */
export interface StoredKey {
  id: string;
  name: string;
  key_prefix: string;
  created_at: string;
  /** The private file the key was written to. */
  storagePath: string;
}

export interface ProviderResult {
  provider: Provider;
}

export interface AppAddResult {
  app: OperationResponse<"createApp">["app"];
  /** The first key of a server app, in its file, with split keys off. Null otherwise. */
  key: StoredKey | null;
  /** With split keys on: the first key the person made in the browser, by name and id. */
  browser_key?: BrowserKey;
  /** With split keys on, when not waited for: where the person makes the first key. */
  key_step?: KeyStep;
  /** With split keys on, when the key step could not be opened: the app's Keys page, where the person makes its key. */
  make_key_at?: string;
}

export interface AppValidateResult {
  valid: true;
  dryRun: true;
}

export interface AppKeyAddResult {
  app_id: string;
  /** With split keys off: the key, in its file. */
  key?: StoredKey;
  /** With split keys on: the key the person made in the browser, by name and id. */
  browser_key?: BrowserKey;
  /** With split keys on, when not waited for: where the person makes the key. */
  key_step?: KeyStep;
}

export interface AppUpdateResult {
  app: OperationResponse<"patchApp">["app"];
}

/** A value given inline, or read from the file `@path` names. */
async function jsonFlag(name: string, value: string): Promise<unknown> {
  let text = value;
  if (value.startsWith("@")) {
    try {
      text = await readFile(value.slice(1), "utf8");
    } catch {
      fail("invalid_input", `--${name}: cannot read ${value.slice(1)}.`);
    }
  }
  try {
    return JSON.parse(text);
  } catch {
    fail("invalid_input", `--${name} must be JSON, inline or as @file.`);
  }
}

/** A provider connection by its id or its slug. */
async function findProvider(ctx: Context, reference: string): Promise<Provider> {
  const { data } = await ctx.call("listProviders");
  const provider = data.providers.find((entry) => entry.id === reference) ?? data.providers.find((entry) => entry.slug === reference);
  if (!provider)
    fail("provider_not_found", "None of your provider connections has that id or slug.", "Run agw provider list to see them.", 4);
  return provider;
}

/** Refuses a browser link that is not on the selected gateway's own origin. */
function assertOwnPage(ctx: Context, url: string): void {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    fail("invalid_response", "The gateway answered with an unusable approval link.", undefined, 3);
  }
  if (parsed.origin !== ctx.url || parsed.username || parsed.password)
    fail("invalid_response", "The approval link is not on this gateway's own console, so agw will not open it.", undefined, 3);
}

/**
 * A browser step: the person types the provider key in the console, never in
 * this terminal. The page is opened here, and the command waits for it unless
 * it was asked not to, in which case it answers the pending operation.
 */
async function browserStep(
  ctx: Context,
  opened: OperationResponse<"openProviderHandoff">,
): Promise<ProviderResult | OperationStatus> {
  assertOwnPage(ctx, opened.url);
  if (opened.notice) ctx.say(`Note: ${opened.notice.replace(/[\p{Cc}\p{Cf}]/gu, " ")}`);
  // The link carries the page's proof, so it is never printed: a browser
  // opened here gets it, and otherwise it goes to a private file.
  const shown = !ctx.flags["no-open"] && (await ctx.io.openBrowser(opened.url));
  let file: string | undefined;
  if (shown) ctx.say(`Enter the key in the browser window that opened.\nOperation: ${opened.id}`);
  else {
    file = await ctx.store.handoffFile(opened.id, opened.url);
    ctx.say(`Open the link saved in ${file} (readable only by you) to enter the key.\nOperation: ${opened.id}`);
  }
  if (ctx.flags.json || ctx.flags["no-input"]) {
    const { data } = await ctx.call("getOperation", { params: { id: opened.id } });
    return data;
  }
  try {
    const done = await waitFor(ctx, opened.id, 900);
    return done.result?.provider ? { provider: done.result.provider } : done;
  } finally {
    // Once this command stops waiting, the link has done its work here.
    if (file) await unlink(file).catch(() => {});
  }
}

/** Polls an operation until it completes, or fails once it lapses or is declined. */
export async function waitFor(ctx: Context, id: string, seconds: number): Promise<OperationStatus> {
  const end = ctx.io.clock.now() + seconds * 1000;
  for (;;) {
    const { data } = await ctx.call("getOperation", { params: { id } });
    if (data.state === "completed") return data;
    if (data.state === "expired") {
      if (data.denied) fail("operation_denied", "The browser step was declined.", "Run the command again to start over.", 4, { id });
      fail("operation_expired", "The browser step lapsed before it was completed.", "Run the command again to start over.", 4, { id });
    }
    if (ctx.io.clock.now() >= end)
      // Exit 5: this CLI stopped waiting, but the operation is still open.
      fail("operation_pending", "The browser step is still waiting.", `Run agw operation wait ${id} to keep waiting.`, 5, {
        id,
        state: data.state,
        expiresAt: data.expiresAt,
      });
    await ctx.io.clock.sleep(2000);
  }
}

/** `agw provider add`. */
export async function providerAdd(ctx: Context, flags: Flags): Promise<ProviderResult | OperationStatus> {
  const type = flags.type?.trim();
  const name = flags.name?.trim() || type;
  if (!type) fail("invalid_input", "--type is required, such as --type openai.", "Run agw provider list or agw model list to see the types.");
  const pricing = flags.pricing === undefined ? undefined : await jsonFlag("pricing", flags.pricing);
  const cloudflare = cloudflareIds(flags);
  const custom = customFields(type!, flags);
  const common = {
    type,
    name: name!,
    ...(flags.slug === undefined ? {} : { slug: flags.slug }),
    ...(flags["base-url"] === undefined ? {} : { baseUrl: flags["base-url"] }),
    ...(pricing === undefined ? {} : { pricing: pricing as never }),
  };
  if (flags.browser) {
    if (custom !== null)
      fail(
        "invalid_input",
        "A custom provider cannot be added through a browser step: its paths are a choice made where it is added.",
        "Add it with --key-stdin or --key-prompt, or in the console.",
      );
    const { data } = await ctx.call("openProviderHandoff", { body: { ...common, ...(cloudflare === null ? {} : { cloudflareGateway: cloudflare }) } });
    return browserStep(ctx, data);
  }
  const key = await secret(flags, "Provider API key");
  if (!key) fail("input_required", "A provider key is required.", "Pipe it with --key-stdin, type it with --key-prompt, or use --browser.");
  const { data } = await ctx.call("createProvider", { body: { ...common, ...(custom ?? {}), secret: key } });
  return { provider: data.provider };
}

/**
 * A custom provider's key header and format, and the endpoints it serves,
 * each `--path` one line (`METHOD path`, then `$<dollars>` or an API style,
 * or `websocket $<dollars>/min` for a live WebSocket endpoint). Null for a
 * built-in type, which takes none of them: an app lists the passthrough
 * endpoints it needs in its own config.
 */
export function customFields(type: string, flags: Flags): { auth: { header: string; format: string }; passthrough?: ListedPath[] } | null {
  const lines = flagList(flags.path);
  if (type !== CUSTOM_PROVIDER_TYPE) {
    const given = (["key-header", "key-format"] as const).filter((name) => flags[name] !== undefined).map((name) => `--${name}`);
    if (lines.length > 0) given.push("--path");
    if (given.length > 0)
      fail(
        "invalid_input",
        `${given.join(", ")} ${given.length === 1 ? "is" : "are"} only for --type custom.`,
        "A built-in provider has no endpoints of its own to list. Add passthrough endpoints to each app's config instead, at routing.providers.<slug>.passthrough, in the console or with agw app update --patch.",
      );
    return null;
  }
  // The console's defaults: a bearer token in Authorization.
  const auth = { header: flags["key-header"]?.trim() || "authorization", format: flags["key-format"] ?? "Bearer {key}" };
  const parsed = parsePathLines(lines.join("\n"));
  // Each --path is one line, so a problem names the flag by its place.
  if ("problem" in parsed) fail("invalid_input", `--path: ${parsed.problem.replace(/^Line (\d+)/u, "path $1")}`, "Run agw provider types to see the API styles.");
  return { auth, ...(parsed.paths.length === 0 ? {} : { passthrough: parsed.paths }) };
}

/**
 * The Cloudflare AI Gateway a new connection goes through, or null. Its
 * token is a secret no flag carries: a person enters it in the browser step,
 * so the ids come only with `--browser`.
 */
function cloudflareIds(flags: Flags): { accountId: string; gatewayId: string } | null {
  const accountId = flags["cloudflare-account-id"]?.trim();
  const gatewayId = flags["cloudflare-gateway-id"]?.trim();
  if (accountId === undefined && gatewayId === undefined) return null;
  if (!accountId || !gatewayId) fail("invalid_input", "--cloudflare-account-id and --cloudflare-gateway-id go together.");
  if (!flags.browser)
    fail(
      "invalid_input",
      "Through Cloudflare AI Gateway, a person enters the Cloudflare token, and the provider key if any, in the browser.",
      "Add --browser.",
    );
  return { accountId, gatewayId };
}

/** `agw provider rotate-key <id or slug>`. */
export async function providerRotateKey(ctx: Context, reference: string, flags: Flags): Promise<ProviderResult | OperationStatus> {
  const provider = await findProvider(ctx, reference);
  if (flags.browser) {
    const { data } = await ctx.call("openProviderKeyHandoff", { params: { id: provider.id }, body: { revision: provider.revision } });
    return browserStep(ctx, data);
  }
  const key = await secret(flags, "New provider API key");
  if (!key) fail("input_required", "The new key is required.", "Pipe it with --key-stdin, type it with --key-prompt, or use --browser.");
  const { data } = await ctx.call("updateProvider", { params: { id: provider.id }, body: { revision: provider.revision, secret: key } });
  return { provider: data.provider };
}

/** A list flag's values, given once per value or separated by commas. */
function listOf(value: string | string[] | undefined): string[] {
  return flagList(value)
    .flatMap((entry) => entry.split(","))
    .map((entry) => entry.trim())
    .filter((entry) => entry !== "");
}

type AppDocument = { name: string; config: unknown; status?: (typeof APP_STATUSES)[number] };

/**
 * The app document `app add` sends: the one `--file` holds, or one built from
 * flags. A setting is written only when a flag names it, so everything else
 * keeps the gateway's default. The gateway judges every value.
 */
async function appDocument(flags: Flags): Promise<AppDocument> {
  if (flags.file !== undefined) {
    const document = await jsonFlag("file", flags.file.startsWith("@") ? flags.file : `@${flags.file}`);
    if (typeof document !== "object" || document === null || Array.isArray(document))
      fail("invalid_input", "--file must hold an app document: {name, config, status?}.");
    return document as AppDocument;
  }
  const name = flags.name?.trim();
  if (!name) fail("invalid_input", "--name is required, or --file with a whole app document.");
  if (flags.status !== undefined && !STATUSES.has(flags.status)) fail("invalid_input", `--status must be one of ${APP_STATUSES.join(", ")}.`);
  const status = flags.status === undefined ? {} : { status: flags.status as AppDocument["status"] & string };
  const routing = routingOf(flagList(flags.provider));
  const type = flags.type ?? "ios";
  if (type === "ios") {
    if (!flags["team-id"] || !flags["bundle-id"])
      fail("invalid_input", "An iOS app needs --team-id and --bundle-id.", "Find them in your Apple developer account and in Xcode.");
    const environments = listOf(flags["attest-environments"]);
    return {
      name,
      config: {
        authentication: {
          type: "apple_app_attest",
          end_user: { source: "app_install" },
          app_attest: {
            team_id: flags["team-id"].trim(),
            bundle_id: flags["bundle-id"].trim(),
            ...(environments.length === 0 ? {} : { environments }),
          },
        },
        ...routing,
      },
      ...status,
    };
  }
  if (type !== "server") fail("invalid_input", "--type must be ios or server.");
  // As before: a server app ignores --team-id and --bundle-id; only this release's iOS flags are refused.
  const foreign = (["attest-environments"] as const).filter((flag) => flags[flag] !== undefined);
  if (foreign.length > 0) fail("invalid_input", `A server app takes no ${foreign.map((flag) => `--${flag}`).join(", ")}: ${foreign.length === 1 ? "it is" : "they are"} for iOS apps.`);
  const header = flags["user-header"]?.trim();
  return {
    name,
    config: { authentication: { type: "api_key", end_user: header ? { source: "header", header } : { source: "none" } }, ...routing },
    ...status,
  };
}

/**
 * `--provider`, as the app's routing. Each one is a `slug`, or
 * `slug=ENDPOINT` with one provider endpoint, such as
 * `openai="POST /v1/chat/completions"`; repeat it to allow more endpoints on
 * the same connection. A bare slug allows everything the connection offers,
 * as the console does when a connection is allowed: its entry names no
 * provider endpoints. An app's own passthrough endpoints go in the app config
 * instead (`--file`, or `agw app update --patch`). Nothing when the flag is
 * not given. The gateway checks each endpoint when the app is saved.
 */
function routingOf(entries: string[]): { routing?: { providers: Record<string, { provider_endpoints?: string[] }> } } {
  if (entries.length === 0) return {};
  const hint = 'Write a slug, or slug="METHOD /path", such as openai="POST /v1/chat/completions".';
  const named = new Map<string, string[] | null>();
  for (const entry of entries) {
    const at = entry.indexOf("=");
    const slug = (at < 0 ? entry : entry.slice(0, at)).trim();
    if (slug === "") fail("invalid_input", `--provider ${entry} names no provider connection.`, hint);
    const endpoint = at < 0 ? null : entry.slice(at + 1).trim().replace(/\s+/gu, " ");
    if (endpoint === "") fail("invalid_input", `--provider ${slug}= names no provider endpoint.`, hint);
    const before = named.get(slug);
    if (before !== undefined && (before === null || endpoint === null))
      fail("invalid_input", `--provider names ${slug} alone and with an endpoint.`, "A slug alone allows every endpoint: give it alone, or name each endpoint.");
    if (endpoint === null) named.set(slug, null);
    else if (before?.includes(endpoint)) fail("invalid_input", `--provider names ${slug}="${endpoint}" twice.`);
    else named.set(slug, [...(before ?? []), endpoint]);
  }
  const providers = Object.fromEntries([...named].map(([slug, endpoints]) => [slug, endpoints === null ? {} : { provider_endpoints: endpoints }]));
  return { routing: { providers } };
}

/** Writes a new key to its reserved file; a failure says which key was made, so it can be revoked. */
async function storeKey(output: KeyOutput, minted: CreatedKey, appId: string): Promise<StoredKey> {
  try {
    await output.write(minted.key + "\n");
  } catch {
    fail(
      "key_output_failed",
      "The key was created, but its file could not be written, and the gateway never shows it again.",
      `Revoke it with agw app key revoke ${appId} ${minted.id}, then create another with agw app key add.`,
      4,
      { appId, keyId: minted.id, storagePath: output.path },
    );
  }
  return { id: minted.id, name: minted.name, key_prefix: minted.key_prefix, created_at: minted.created_at, storagePath: output.path };
}

/**
 * A key step: its console page opens in the browser, where the person
 * makes the key with their passkey and copies it. Its link is printed too:
 * the link alone does nothing, since the page needs the person's own sign-in
 * as an owner or admin, and the key their passkey. The command waits unless asked not to, and then gets the
 * key's name and id, never the key.
 */
async function keyStep(ctx: Context, app: string, name: string): Promise<{ browser_key: BrowserKey } | { key_step: KeyStep }> {
  return waitForKey(ctx, app, (await ctx.call("openAppKeyHandoff", { params: { app }, body: { name } })).data);
}

/** The rest of a key step, once it is open: the browser, the link, and the wait. */
async function waitForKey(ctx: Context, app: string, opened: OperationResponse<"openAppKeyHandoff">): Promise<{ browser_key: BrowserKey } | { key_step: KeyStep }> {
  assertOwnPage(ctx, opened.url);
  if (opened.notice) ctx.say(`Note: ${opened.notice.replace(/[\p{Cc}\p{Cf}]/gu, " ")}`);
  const url = new URL(opened.url).href;
  const shown = !ctx.flags["no-open"] && (await ctx.io.openBrowser(url));
  ctx.say(
    shown
      ? `Make the key with your passkey in the browser window that opened, then copy it there.\nIf your browser didn't open, go to ${url}`
      : `Make the key with your passkey at ${url}, then copy it there.`,
  );
  if (ctx.flags.json || ctx.flags["no-input"]) return { key_step: { id: opened.id, url, expiresAt: opened.expiresAt } };
  const done = await waitFor(ctx, opened.id, 900);
  const key = done.result?.api_key;
  if (!key) fail("invalid_response", "The key step completed without naming the key it made.", `Check the app's keys with agw app key list ${app}.`, 3, { id: opened.id });
  return { browser_key: key };
}

/**
 * A new app's first key step. The app exists already, so a step that can't
 * open still answers the app, with its Keys page and a note why: running the
 * command again would make a second app. A gateway without key steps (older
 * than this agw) leaves the app as it did: a server app with its Keys page,
 * an iOS app with none. So does split keys being off, for an iOS app, which
 * then has no keys. Once the step is open, a decline or a lapse is an error
 * that names the app.
 */
async function firstKeyStep(
  ctx: Context,
  app: OperationResponse<"createApp">["app"],
  name: string,
  makeKeyAt: string | undefined,
): Promise<{ browser_key: BrowserKey } | { key_step: KeyStep } | { make_key_at?: string }> {
  const ios = makeKeyAt === undefined;
  const where = makeKeyAt ?? `${ctx.url}/apps/${encodeURIComponent(app.id)}/keys`;
  let opened: OperationResponse<"openAppKeyHandoff">;
  try {
    opened = (await ctx.call("openAppKeyHandoff", { params: { app: app.id }, body: { name } })).data;
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    if (ios && error.code === "split_keys_off") return {};
    if (error.code === "not_found" && error.details?.status === 404) return ios ? {} : { make_key_at: where };
    ctx.say(`The app is created, but its key step could not open: ${error.message.replace(/[\p{Cc}\p{Cf}]/gu, " ")}`);
    return { make_key_at: where };
  }
  try {
    return await waitForKey(ctx, app.id, opened);
  } catch (error) {
    if (!(error instanceof CliError)) throw error;
    fail(error.code, `Created app ${app.name} (${app.id}), but its key was not made: ${error.message}`, `Make its key in the console at ${where}.`, error.exitCode, {
      ...error.details,
      appId: app.id,
    });
  }
}

/** `agw app add`: an iOS or server app. With split keys on, the person makes its first key in the browser. */
export async function appAdd(ctx: Context, flags: Flags): Promise<AppAddResult | AppValidateResult> {
  const document = await appDocument(flags);
  if (flags["dry-run"]) {
    await ctx.call("validateAppDraft", { body: document as never });
    return { valid: true, dryRun: true };
  }
  const isServer =
    (document.config as { authentication?: { type?: unknown } } | null)?.authentication?.type === "api_key";
  if (isServer && flags["key-output"] !== undefined && (document as { without_first_key?: unknown }).without_first_key === true)
    fail("conflicting_flags", "--key-output has no key to write: the document asks for an app with no first key (without_first_key).", "Leave out --key-output, or without_first_key.");
  // Reserved before anything is created, so a path that is taken fails first.
  const output = isServer ? await ctx.store.keyOutput(flags["key-output"]) : null;
  try {
    const { data } = await ctx.call("createApp", { body: document as never });
    const key = data.api_key && output ? await storeKey(output, data.api_key, data.app.id) : null;
    if (!isServer && isAppAttest(document)) {
      // An iOS app has keys only with split keys; with them on, the person makes its first one now.
      return { app: data.app, key: null, ...(await firstKeyStep(ctx, data.app, "First version", undefined)) };
    }
    // A document that asked for no first key, with split keys on: where the person makes it.
    return { app: data.app, key, ...(data.make_key_at === undefined ? {} : { make_key_at: data.make_key_at }) };
  } catch (error) {
    // Split keys on: the gateway makes no key. Without a key file asked for, make the app with none, and
    // the person makes its key on the app's Keys page. With one asked for, create nothing, so a rerun
    // never makes a second app.
    if (!(error instanceof CliError) || error.code !== "split_keys_unsupported" || error.details?.reason !== "first_key" || !isServer) throw error;
    if (flags["key-output"] !== undefined)
      fail(error.code, error.message, "Run agw app add again without --key-output: you make the key in the browser with your passkey, and copy it there.", error.exitCode);
    const { data } = await ctx.call("createApp", { body: { ...(document as object), without_first_key: true } as never });
    // Split keys turned off meanwhile: the gateway made the key after all, so it is kept as on the first try.
    if (data.api_key) return { app: data.app, key: output ? await storeKey(output, data.api_key, data.app.id) : null };
    // No key file is needed while the person makes the key, which may take minutes.
    await output?.cancel();
    return { app: data.app, key: null, ...(await firstKeyStep(ctx, data.app, "Initial key", data.make_key_at ?? `${ctx.url}/apps/${encodeURIComponent(data.app.id)}/keys`)) };
  } finally {
    await output?.cancel();
  }
}

/** Whether an app document is an iOS app's. */
function isAppAttest(document: { config?: unknown }): boolean {
  return (document.config as { authentication?: { type?: unknown } } | null)?.authentication?.type === "apple_app_attest";
}

/** `agw app key add <app>`. With split keys on, the person makes the key in the browser. */
export async function appKeyAdd(ctx: Context, app: string, flags: Flags): Promise<AppKeyAddResult> {
  const name = flags.name?.trim();
  if (!name) fail("invalid_input", "--name is required, to tell the key apart in agw app key list.");
  const output = await ctx.store.keyOutput(flags["key-output"]);
  try {
    const { data } = await ctx.call("createAppKey", { params: { app }, body: { name } });
    return { app_id: app, key: await storeKey(output, data, app) };
  } catch (error) {
    // Split keys on, or an iOS app: the gateway makes no key, so the person makes it in the browser.
    if (!(error instanceof CliError) || error.code !== "split_keys_unsupported" || error.details?.reason !== "app_key") throw error;
    if (flags["key-output"] !== undefined)
      fail(error.code, error.message, "Run agw app key add again without --key-output: you make the key in the browser with your passkey, and copy it there.", error.exitCode);
    // No key file is needed while the person makes the key, which may take minutes.
    await output.cancel();
    try {
      return { app_id: app, ...(await keyStep(ctx, app, name)) };
    } catch (stepError) {
      // A gateway without key steps (older than this agw): its own refusal, which names the Keys page.
      if (stepError instanceof CliError && stepError.code === "not_found" && stepError.details?.status === 404) throw error;
      throw stepError;
    }
  } finally {
    await output.cancel();
  }
}

const STATUSES: ReadonlySet<string> = new Set(APP_STATUSES);

/**
 * `agw app update <app>`: `--name` and `--status` as shortcuts, or
 * `--patch` (a JSON Patch) with `--revision`, applied by the gateway's
 * `patchApp`. A shortcut reads the app's current revision first, and is sent
 * once more when someone else changed the app in between, since a new name or
 * status cannot clash with their change.
 */
export async function appUpdate(ctx: Context, app: string, flags: Flags): Promise<AppUpdateResult> {
  const shortcuts: { op: "replace"; path: string; value: string }[] = [];
  if (flags.name !== undefined) {
    if (!flags.name.trim()) fail("invalid_input", "--name cannot be empty.");
    shortcuts.push({ op: "replace", path: "/name", value: flags.name.trim() });
  }
  if (flags.status !== undefined) {
    if (!STATUSES.has(flags.status)) fail("invalid_input", `--status must be one of ${APP_STATUSES.join(", ")}.`);
    shortcuts.push({ op: "replace", path: "/status", value: flags.status });
  }
  if (flags.patch !== undefined) {
    if (shortcuts.length) fail("conflicting_flags", "--patch cannot be combined with --name or --status.");
    if (flags.revision === undefined)
      fail("invalid_input", "--patch needs --revision, the revision agw app show printed.", "Run agw app show to read it.");
    const revision = Number(flags.revision);
    if (!Number.isInteger(revision) || revision < 1) fail("invalid_input", "--revision must be a whole number.");
    const operations = await jsonFlag("patch", flags.patch);
    const { data } = await ctx.call("patchApp", { params: { app }, body: { revision, operations } as never });
    return { app: data.app };
  }
  if (!shortcuts.length)
    fail("invalid_input", "Name what to change: --name, --status, or --patch with --revision.", "Run agw app update --help.");
  // The shortcuts read the current revision themselves.
  if (flags.revision !== undefined) fail("conflicting_flags", "--revision goes with --patch, not with --name or --status.");
  for (let attempt = 0; ; attempt++) {
    const { data: current } = await ctx.call("getApp", { params: { app } });
    try {
      const { data } = await ctx.call("patchApp", {
        params: { app },
        body: { revision: current.app.revision, operations: shortcuts } as never,
      });
      return { app: data.app };
    } catch (error) {
      if (attempt === 0 && error instanceof CliError && error.code === "app_revision_conflict") continue;
      throw error;
    }
  }
}
