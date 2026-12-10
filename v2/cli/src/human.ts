/**
 * The built-in commands' results as a terminal shows them. `--json` prints the
 * same results as one document instead.
 */
import type { SupportResult } from "./support.ts";
import type { CommandName } from "./parser.ts";
import type { CommandResult, DeploymentStatusResult, OperationStatus } from "./results.ts";
import type { AppAddResult, AppKeyAddResult, AppUpdateResult, KeyStep, ProviderResult, StoredKey } from "./commands.ts";
import type { LoginResult, LogoutResult } from "./context.ts";
import type { SetupResult, UpdateResult } from "./deployment.ts";
import { plain, type Style } from "./style.ts";

/** Where a result was produced, for the lines that name it. */
export interface OutputContext {
  url: string;
  accountId?: string;
}

/** Remote text, made safe to print: no control characters. */
const clean = (value: unknown): string => String(value ?? "").replace(/[\p{Cc}\p{Cf}]/gu, " ");

function keyLines(key: StoredKey, style: Style): string[] {
  return [
    `Key ${clean(key.name)} (${clean(key.id)}), starting ${clean(key.key_prefix)}`,
    `${style.headline("Written to:")} ${clean(key.storagePath)} (readable only by you)`,
    style.dim("The gateway never shows this key again. Move it to where your server reads its secrets."),
  ];
}

/** A key the person made in the browser: what agw knows of it. */
function browserKeyLines(key: NonNullable<AppKeyAddResult["browser_key"]>, style: Style): string[] {
  return [
    `Key ${clean(key.name)} (${clean(key.id)}), starting ${clean(key.key_prefix)}`,
    style.dim("You copied it in the browser. The gateway never shows it again."),
  ];
}

/** A key step not waited for: where the person makes the key, and how to wait. */
function keyStepLines(step: KeyStep, style: Style): string[] {
  return [
    `${style.headline("Make the key at:")} ${clean(step.url)}`,
    style.dim(`You make it there with your passkey, by ${clean(step.expiresAt)}. Run agw operation wait ${clean(step.id)} to wait for it.`),
  ];
}

function signedIn(result: LoginResult, style: Style): string[] {
  return [
    `${style.headline("Signed in")} to ${clean(result.url)}`,
    `As ${clean(result.user.email ?? result.user.name ?? result.user.id)}, ${clean(result.role)} of ${clean(result.account.name)} (${clean(result.account.id)})`,
    `Access: ${clean(result.grant)}${result.credential === "environment" ? ", from AGW_MANAGEMENT_KEY" : ""}`,
  ];
}

function status(result: DeploymentStatusResult, style: Style): string[] {
  const lines = [`${style.headline("Gateway:")} ${clean(result.url)}`];
  if (result.serverVersion !== undefined) lines.push(`Version: ${clean(result.serverVersion)}`);
  if (!result.signedIn) {
    lines.push("Not signed in. Run agw account login, or set AGW_MANAGEMENT_KEY.");
    return lines;
  }
  if (result.user) lines.push(`Signed in as ${clean(result.user.email ?? result.user.name ?? result.user.id)}`);
  if (result.account) lines.push(`Account: ${clean(result.account.name)} (${clean(result.account.id)}), ${clean(result.role)}`);
  lines.push(`Access: ${clean(result.grant)}, ${result.credential === "environment" ? "from AGW_MANAGEMENT_KEY" : "this CLI's sign-in"}`);
  return lines;
}

function operation(result: OperationStatus, style: Style): string[] {
  if (result.state === "pending")
    return [
      `${style.warn("Waiting for a person")} to finish operation ${clean(result.id)} in the browser, until ${clean(result.expiresAt)}.`,
      `Run agw operation wait ${clean(result.id)} to wait for it.`,
    ];
  if (result.state === "expired") return [`Operation ${clean(result.id)} ${result.denied ? "was declined" : "lapsed"}.`];
  const provider = result.result?.provider;
  const key = result.result?.api_key;
  if (provider) return [`Operation ${clean(result.id)} completed: provider ${clean(provider.slug)} (${clean(provider.id)}) is saved.`];
  if (key && !result.reveal_url) return [`Operation ${clean(result.id)} completed: key ${clean(key.name)} (${clean(key.id)}) is made.`];
  return [`Operation ${clean(result.id)} completed.`];
}

function setup(result: SetupResult, style: Style): string[] {
  const headline = result.dryRun ? "Would install" : result.alreadyInstalled ? "Already installed" : "Installed";
  return [
    `${style.headline(headline)} App AI Gateway ${clean(result.version)} in Cloudflare account ${clean(result.accountId)}`,
    `Gateway: ${clean(result.workers.gateway)} at ${clean(result.url)}`,
    `Vault: ${clean(result.workers.vault)}, ${result.vaultMode} mode`,
    `Relay: ${clean(result.workers.relay)} at ${clean(result.relayUrl)}`,
    `Who may sign up: ${clean(result.allowedEmails)}`,
    ...(result.vaultKeyFile ? [style.warn(`Back up the vault key file: ${clean(result.vaultKeyFile)}`), style.dim("Without it, stored provider keys cannot be opened if the vault Worker is lost.")] : []),
    ...(result.dryRun ? ["Nothing was changed."] : []),
    ...(result.next ? [result.next] : []),
  ];
}

/** The text for one built-in command's result. */
export function humanResult(command: CommandName, result: CommandResult, _context: OutputContext, style: Style = plain): string {
  let lines: string[];
  if (command === "account login" || command === "deployment connect") lines = signedIn(result as LoginResult, style);
  else if (command === "deployment status") lines = status(result as DeploymentStatusResult, style);
  else if (command === "deployment setup") lines = setup(result as SetupResult, style);
  else if (command === "deployment update") {
    const out = result as UpdateResult;
    lines = [
      `${style.headline(out.dryRun ? "Would update" : "Updated")} ${clean(out.workers.gateway)}, ${clean(out.workers.vault)} and ${clean(out.workers.relay)} from ${clean(out.fromVersion)} to ${clean(out.toVersion)}`,
      `Gateway: ${clean(out.url)}`,
      ...(out.dryRun ? ["Nothing was changed."] : []),
    ];
  }
  else if (command === "account logout") {
    const out = result as LogoutResult;
    lines = [out.revoked ? "Signed out. The gateway ended this CLI's sign-in." : "Signed out on this machine."];
  } else if ("state" in result && "kind" in result) lines = operation(result as OperationStatus, style);
  else if (command === "provider add" || command === "provider rotate-key") {
    const { provider } = result as ProviderResult;
    lines = [
      `${style.headline(command === "provider add" ? "Added" : "Replaced the key of")} provider ${clean(provider.slug)} (${clean(provider.type)}, ${clean(provider.id)})`,
      ...(provider.secretHint ? [`Key ends in …${clean(provider.secretHint)}`] : []),
    ];
  } else if (command === "app add") {
    if ("dryRun" in result) lines = ["The app document is valid. Nothing was created."];
    else {
      const out = result as AppAddResult;
      lines = [
        `${style.headline("Created app")} ${clean(out.app.name)} (${clean(out.app.id)})`,
        ...(out.key ? keyLines(out.key, style) : []),
        ...(out.browser_key ? browserKeyLines(out.browser_key, style) : []),
        ...(out.key_step ? keyStepLines(out.key_step, style) : []),
        ...(out.make_key_at ? [`${style.headline("Make its key at:")} ${clean(out.make_key_at)}`, style.dim("You make the key there with your passkey.")] : []),
      ];
    }
  } else if (command === "app key add") {
    const out = result as AppKeyAddResult;
    lines = out.key_step
      ? [`A key for ${clean(out.app_id)} is waiting for you.`, ...keyStepLines(out.key_step, style)]
      : [
          `${style.headline("Created a key")} for ${clean(out.app_id)}`,
          ...(out.key ? keyLines(out.key, style) : []),
          ...(out.browser_key ? browserKeyLines(out.browser_key, style) : []),
        ];
  } else if (command === "support send") {
    const out = result as SupportResult;
    lines = [
      style.headline(
        out.duplicate ? `Already sent as ${clean(out.reference)} in the last ten minutes; nothing new was sent.` : `Sent to human support as ${clean(out.reference)}.`,
      ),
      `Replies go to ${clean(out.replyTo)}`,
    ];
  } else if (command === "app update") {
    const { app } = result as AppUpdateResult;
    lines = [`${style.headline("Saved")} app ${clean(app.name)} (${clean(app.id)}): ${clean(app.status)}, revision ${clean(app.revision)}`];
  } else lines = [JSON.stringify(result, null, 2)];
  return lines.join("\n") + "\n";
}
