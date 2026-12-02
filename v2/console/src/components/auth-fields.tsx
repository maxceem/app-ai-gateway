/**
 * An app's sign-in as the console edits it, shared by the app's Sign-in tab
 * and the new-app wizard: how an iOS app proves itself (App Attest), who may
 * call (the end-user source and, for signed-in users, the identity
 * provider), and whether they must have paid.
 *
 * The form edits a `SignInDraft`, with explicit types for what the person is
 * working on, and `signInConfig` turns it into the stored block in one place.
 * Each part keeps the stored object it came from, so a field the form does
 * not show, or one the person did not touch, is written back as it was; and
 * the rules are the contract's own schema.
 *
 * One rule for remembering earlier answers: each choice (who may call, the
 * identity provider, a claim's match type) keeps what the other answers
 * held inside the draft, so switching away and back brings them back. A new
 * draft, after a save or a discard, starts from the stored block alone.
 *
 * The paid check is the one choice that does not remember its claims, on
 * purpose: choosing Don't require a subscription clears them, so choosing Require a subscription
 * only again starts from a blank claim. Discard brings the stored ones back.
 */
import { useEffect, useRef, useState, type KeyboardEvent } from "react";
import { Braces, Plus, Trash2, TriangleAlert, X } from "lucide-react";
import { AuthBrandIcon } from "@/components/brand-icon";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { ChoiceList, type Choice } from "@/components/choice-list";
import { Field } from "@/components/field";
import { Problem } from "@/components/problem";
import {
  ISSUER_PRESETS,
  REVENUECAT_CLAIM_PATH,
  buildIssuer,
  emptyIssuer,
  issuerPreset,
  matchIssuerPreset,
  missingInputs,
  type IssuerProvider,
} from "@/lib/issuer-presets";
import {
  APP_ATTEST_ENVIRONMENTS,
  AuthenticationConfigSchema,
  DEFAULT_END_USER_HEADER,
  type AppAttestEnvironment,
  type AuthenticationConfig,
  type ClaimRequirement,
  type IssuerAuthentication,
} from "@contracts/app-config";
import { sameJson } from "@contracts/canonical-json";
import { sentence } from "@/lib/format";
import { cn } from "@/lib/utils";

// ---------------------------------------------------------------------------
// The draft

export type UserSource = AuthenticationConfig["end_user"]["source"];
export type ClaimMode = "contains" | "string" | "number" | "boolean";

/** What a claim row holds in one match type: the values it contains, or the text it equals. */
interface ClaimAnswer {
  values: string[];
  text: string;
}

/** One claim the token must carry, as the form edits it. */
export interface ClaimRow {
  /** The stored claim this row edits, or null for a new one. */
  original: ClaimRequirement | null;
  path: string;
  mode: ClaimMode;
  /** `contains` values, one per tag, kept exactly as typed or stored. */
  values: string[];
  /** Whether the stored `contains` was a list: one value of one that was not stays a plain string. */
  listed: boolean;
  /** The `equals` value as typed: text, a number being typed, or `true`, `false`, or "" for not chosen yet. */
  text: string;
  /** What each other match type last held, brought back when it is chosen again. */
  earlier: Partial<Record<ClaimMode, ClaimAnswer>>;
}

/** The issuer fields a provider's editor holds. */
interface IssuerAnswer {
  values: Record<string, string>;
  jwks_url: string;
  issuer: string[];
  audience: string[];
}

/** The identity provider and paid check, as the form edits them. */
export interface IssuerForm {
  /** The stored issuer, kept for the fields the form does not show (`token_header` and the like). */
  original: IssuerAuthentication;
  /** The editor shown: a named provider, or `custom` with every field. */
  provider: IssuerProvider;
  /** A named provider's own inputs. */
  values: Record<string, string>;
  /** The custom editor's fields. */
  jwks_url: string;
  issuer: string[];
  audience: string[];
  claims: ClaimRow[];
  /** What each other provider's editor last held. */
  earlier: Partial<Record<IssuerProvider, IssuerAnswer>>;
}

type AppAttestSettings = Extract<AuthenticationConfig, { type: "apple_app_attest" }>["app_attest"];

/**
 * An app's sign-in as the form edits it. The header and the issuer are kept
 * whichever caller choice is made, so choosing another and coming back finds
 * them as they were.
 */
export interface SignInDraft {
  /** The stored block, kept for the fields the form does not show. */
  original: AuthenticationConfig;
  appAttest: AppAttestSettings | null;
  /** Who may call; null until the wizard's question is answered. */
  source: UserSource | null;
  header: string;
  issuer: IssuerForm;
}

function rowOf(claim: ClaimRequirement): ClaimRow {
  const row: ClaimRow = { original: claim, path: claim.path, mode: "contains", values: [], listed: false, text: "", earlier: {} };
  if (claim.equals !== undefined) {
    const mode: ClaimMode = typeof claim.equals === "number" ? "number" : typeof claim.equals === "boolean" ? "boolean" : "string";
    return { ...row, mode, text: String(claim.equals) };
  }
  const contains = claim.contains ?? "";
  return { ...row, values: Array.isArray(contains) ? [...contains] : [contains], listed: Array.isArray(contains) };
}

/** A new claim row, contains, with no values yet. */
export function newClaimRow(path = ""): ClaimRow {
  return { original: null, path, mode: "contains", values: [], listed: false, text: "", earlier: {} };
}

function issuerFormOf(stored: IssuerAuthentication): IssuerForm {
  const { preset, values } = matchIssuerPreset(stored);
  return {
    original: stored,
    provider: preset.id,
    values,
    jwks_url: stored.jwks_url,
    issuer: [...stored.issuer],
    audience: [...stored.audience],
    claims: stored.required_claims.map(rowOf),
    earlier: {},
  };
}

/** The stored block as the form starts editing it. */
export function signInDraftOf(stored: AuthenticationConfig, { unanswered = false }: { unanswered?: boolean } = {}): SignInDraft {
  const endUser = stored.end_user;
  return {
    original: stored,
    appAttest: stored.type === "apple_app_attest" ? structuredClone(stored.app_attest) : null,
    source: unanswered ? null : endUser.source,
    header: endUser.source === "header" ? endUser.header : DEFAULT_END_USER_HEADER,
    issuer: issuerFormOf(endUser.source === "issuer" ? endUser.issuer : emptyIssuer()),
  };
}

/** Whether a row still says what its stored claim said, however it got there. */
function pristine(row: ClaimRow): boolean {
  if (row.original === null) return false;
  const stored = rowOf(row.original);
  return row.path === stored.path && row.mode === stored.mode && sameJson(row.values, stored.values) && row.text === stored.text;
}

/** A claim row as the gateway stores it. A row back at its stored claim is that claim, exactly. */
function claimOf(row: ClaimRow): ClaimRequirement {
  if (row.original !== null && pristine(row)) return row.original;
  const { contains: _contains, equals: _equals, ...kept } = row.original ?? { path: "" };
  const claim: ClaimRequirement = { ...kept, path: row.path };
  if (row.mode === "contains") claim.contains = !row.listed && row.values.length === 1 ? row.values[0]! : row.values;
  else if (row.mode === "string") claim.equals = row.text;
  else if (row.mode === "number") claim.equals = exactNumber(row.text) ? Number(row.text.trim()) : row.text;
  else claim.equals = row.text === "true" ? true : row.text === "false" ? false : row.text;
  return claim;
}

/** The issuer fields the editor shown writes: a named provider's built from its inputs, the custom editor's as typed. */
function issuerFields(form: IssuerForm): Pick<IssuerAuthentication, "jwks_url" | "issuer" | "audience"> {
  if (form.provider === "custom") return { jwks_url: form.jwks_url, issuer: form.issuer, audience: form.audience };
  const built = buildIssuer(issuerPreset(form.provider), form.values);
  return { jwks_url: built.jwks_url, issuer: [built.issuer], audience: [built.audience] };
}

function issuerOf(form: IssuerForm): IssuerAuthentication {
  const issuer: IssuerAuthentication = { ...form.original, ...issuerFields(form), required_claims: form.claims.map(claimOf) };
  // Choosing Don't require a subscription drops the console's own label for the check it ends; otherwise the label stays as stored.
  if (form.claims.length === 0 && form.original.required_claims.length > 0) delete issuer.entitlement;
  // The provider label is written only when the editor shown is not the one the stored issuer opens in.
  if (form.provider !== matchIssuerPreset(form.original).preset.id) issuer.provider = form.provider;
  return issuer;
}

/** The block a draft saves as: the one place the draft becomes configuration. */
export function signInConfig(draft: SignInDraft): AuthenticationConfig {
  const { original } = draft;
  const source = draft.source ?? original.end_user.source;
  const kept = original.end_user.source === source ? original.end_user : { source };
  const endUser =
    source === "header"
      ? { ...kept, source, header: draft.header }
      : source === "issuer"
        ? { ...kept, source, issuer: issuerOf(draft.issuer) }
        : { ...(kept as object), source };
  const config = { ...original, end_user: endUser } as AuthenticationConfig;
  if (config.type === "apple_app_attest" && draft.appAttest !== null) config.app_attest = draft.appAttest;
  return config;
}

/** Whether a row's value is still being typed: a number that is not one yet, or a true or false not chosen. */
function unfinished(row: ClaimRow): boolean {
  if (pristine(row)) return false;
  if (row.mode === "number") return !exactNumber(row.text);
  if (row.mode === "boolean") return row.text !== "true" && row.text !== "false";
  return false;
}

/**
 * What of a draft counts as an edit: the block it would save, and any row
 * still being typed. A value back at its stored one is no edit, whatever it
 * passed through, and what the other choices remember is not an edit either.
 */
export function signInEdits(draft: SignInDraft): unknown {
  return { save: signInConfig(draft), typing: draft.issuer.claims.map((row) => (unfinished(row) ? [row.mode, row.text] : null)) };
}

// ---------------------------------------------------------------------------
// Checks

/**
 * The fields the Sign-in cards say problems beside, by path inside
 * `authentication`, grouped as the wizard asks them. A problem elsewhere is
 * said above the save button instead.
 */
export const SIGN_IN_FIELDS = {
  identity: ["app_attest.team_id", "app_attest.bundle_id", "app_attest.environments"],
  users: ["end_user.header"],
  provider: ["end_user.issuer.preset", "end_user.issuer.jwks_url", "end_user.issuer.issuer", "end_user.issuer.audience"],
  paid: ["end_user.issuer.required_claims"],
} as const;

/** Whether a problem at this path is said beside a field the cards show. */
export function shownField(path: string, fields: readonly string[] = Object.values(SIGN_IN_FIELDS).flat()): boolean {
  return fields.some((field) => path === field || path.startsWith(`${field}.`));
}

/** Problems by path inside `authentication`, such as `app_attest.team_id`. */
export type AuthIssues = Map<string, string>;

/** A field's label inside a sentence: lower case, except a brand or an acronym that leads it ("Firebase project id", "API identifier"). */
function inSentence(label: string): string {
  const first = label.split(" ")[0] ?? "";
  const kept = first === first.toUpperCase() || ["Firebase", "Supabase", "Auth0", "Clerk"].includes(first);
  return kept ? label : label[0]!.toLowerCase() + label.slice(1);
}

/**
 * What is wrong with a draft, by the contract's schema and the form's own
 * rules, keyed by where. Fields this console does not know, which a newer
 * gateway may have written, are left to the gateway: they are sent back as
 * stored, and only the fields the form knows are judged here.
 */
export function signInIssues(draft: SignInDraft): AuthIssues {
  const issues: AuthIssues = new Map();
  const parsed = AuthenticationConfigSchema.safeParse(signInConfig(draft));
  if (!parsed.success) {
    for (const issue of parsed.error.issues) {
      if (issue.code === "unrecognized_keys") continue;
      const where = issue.path.map(String).join(".");
      if (!issues.has(where)) issues.set(where, sentence(issue.message));
    }
  }
  if (draft.source === "issuer") {
    const form = draft.issuer;
    // A named provider asks for its own inputs; a custom issuer is judged by the gateway's schema alone.
    const missing = form.provider === "custom" ? undefined : missingInputs(issuerPreset(form.provider), form.values)[0];
    if (missing) issues.set("end_user.issuer.preset", `Enter the ${inSentence(missing.label)}.`);
    form.claims.forEach((row, index) => {
      if (!unfinished(row)) return;
      issues.set(
        `end_user.issuer.required_claims.${index}.equals`,
        row.mode === "boolean"
          ? "Choose true or false."
          : NUMBER.test(row.text.trim())
            ? "This number cannot be kept exactly. A large id must be text, in the token and in this rule: choose equals text."
            : "Enter a number, such as 3 or 1.05.",
      );
    });
  }
  return issues;
}

/** The first problem at or under a path. */
export function issueAt(issues: AuthIssues, path: string): string | undefined {
  for (const [where, message] of issues) {
    if (where === path || where.startsWith(`${path}.`)) return message;
  }
  return undefined;
}

/** Whether a number as typed is whole: every digit after its decimal point, once the exponent moves it, is zero. */
function typedWhole(typed: string): boolean {
  const [mantissa = "", exponent = "0"] = typed.replace(/^-/u, "").split(/[eE]/u);
  const [whole = "", fraction = ""] = mantissa.split(".");
  const digits = whole + fraction;
  const point = whole.length + Number(exponent);
  return /^0*$/u.test(point <= 0 ? digits : digits.slice(point));
}

/** A number as typed: digits, an optional fraction, an optional exponent. */
const NUMBER = /^-?\d+(?:\.\d+)?(?:[eE][+-]?\d+)?$/u;

/**
 * Whether typed text is a number JSON keeps exactly. A whole number, however
 * it is written (`9007199254740992`, `9007199254740992.0`, `9.007199254740992e15`),
 * must be within the safe range: beyond it, `9007199254740993` would become
 * `9007199254740992`, and the rule would check another value. Any other
 * number must be a plain decimal that reads back as written (trailing zeros
 * aside).
 */
function exactNumber(text: string): boolean {
  const trimmed = text.trim();
  if (!NUMBER.test(trimmed)) return false;
  const value = Number(trimmed);
  if (!Number.isFinite(value)) return false;
  // A value that reads as whole must be whole as typed too: no non-zero digit
  // after the point was rounded away (`9007199254740991.1`, `1e-400` read as 0).
  if (Number.isInteger(value)) return Number.isSafeInteger(value) && typedWhole(trimmed);
  if (/[eE]/u.test(trimmed)) return false;
  const written = trimmed.replace(/0+$/u, "").replace(/\.$/u, "").replace(/^(-?)0+(?=\d)/u, "$1");
  return String(value) === written;
}

// ---------------------------------------------------------------------------
// App Attest

const ENVIRONMENTS: Record<AppAttestEnvironment, { label: string; hint: string }> = {
  production: { label: "Production", hint: "Builds signed for TestFlight and the App Store." },
  development: { label: "Development", hint: "Builds run from Xcode, which attest in Apple's development environment." },
};

/**
 * The team and bundle Apple attests, and which environments are accepted.
 * `detailed` adds the warning shown while Development is on; the wizard leaves it out.
 *
 * When the assertion is checked (`verify_on`) is not shown: every request, the
 * default, is right for every app. An app set to check once per token keeps
 * that setting, since a save sends only what changed; the API, the CLI and MCP
 * still set it.
 */
export function AppAttestFields({
  value,
  issues,
  disabled,
  detailed = true,
  onChange,
}: {
  value: AppAttestSettings;
  issues: AuthIssues;
  disabled?: boolean;
  detailed?: boolean;
  onChange: (next: AppAttestSettings) => void;
}) {
  const environments = value.environments ?? ["production"];
  const toggle = (environment: AppAttestEnvironment, on: boolean) => {
    const next = APP_ATTEST_ENVIRONMENTS.filter((item) => (item === environment ? on : environments.includes(item)));
    onChange({ ...value, environments: next });
  };
  return (
    <div className="space-y-4">
      <div className="grid gap-4 sm:grid-cols-2">
        <Field
          label="Apple Team ID"
          htmlFor="apple-team-id"
          hint={
            <>
              In your Apple Developer account under{" "}
              <a href="https://developer.apple.com/account#MembershipDetailsCard" target="_blank" rel="noreferrer" className="underline underline-offset-4">
                Membership details
              </a>
              .
            </>
          }
        >
          <Input
            id="apple-team-id"
            value={value.team_id}
            placeholder="ABCDE12345"
            className="font-mono text-xs"
            autoComplete="off"
            disabled={disabled}
            aria-invalid={issueAt(issues, "app_attest.team_id") && value.team_id ? true : undefined}
            onChange={(event) => onChange({ ...value, team_id: event.target.value.toUpperCase() })}
          />
          <Problem>{value.team_id ? issueAt(issues, "app_attest.team_id") : undefined}</Problem>
        </Field>
        <Field
          label="Bundle ID"
          htmlFor="apple-bundle-id"
          hint={
            <>
              In Xcode, on your target&apos;s{" "}
              <a
                href="https://developer.apple.com/documentation/xcode/configuring-the-build-settings-of-a-target#Set-the-bundle-ID"
                target="_blank"
                rel="noreferrer"
                className="underline underline-offset-4"
              >
                Signing &amp; Capabilities
              </a>{" "}
              tab.
            </>
          }
        >
          <Input
            id="apple-bundle-id"
            value={value.bundle_id}
            placeholder="com.example.app"
            className="font-mono text-xs"
            autoComplete="off"
            disabled={disabled}
            aria-invalid={issueAt(issues, "app_attest.bundle_id") && value.bundle_id ? true : undefined}
            onChange={(event) => onChange({ ...value, bundle_id: event.target.value })}
          />
          <Problem>{value.bundle_id ? issueAt(issues, "app_attest.bundle_id") : undefined}</Problem>
        </Field>
      </div>
      <fieldset className="space-y-2">
        <legend className="text-sm font-medium">iOS app environment</legend>
        {APP_ATTEST_ENVIRONMENTS.map((environment) => (
          <div key={environment} className="flex items-start gap-2.5">
            <Checkbox
              id={`env-${environment}`}
              checked={environments.includes(environment)}
              disabled={disabled}
              onCheckedChange={(checked) => toggle(environment, checked === true)}
            />
            <div className="-mt-0.5">
              <Label htmlFor={`env-${environment}`} className="text-sm font-normal">
                {ENVIRONMENTS[environment].label}
              </Label>
              <p className="text-xs text-muted-foreground">{ENVIRONMENTS[environment].hint}</p>
            </div>
          </div>
        ))}
        {environments.includes("development") && detailed ? (
          <p className="flex items-start gap-2 rounded-md bg-amber-500/[0.08] p-2.5 text-xs leading-relaxed text-amber-700 dark:text-amber-400">
            <TriangleAlert className="mt-0.5 size-3.5 shrink-0" />
            <span>
              Don't use this app for builds you publish to the App Store: use it only for development and testing. With Development on,
              any device with your team's development profile can call through this app, not only real installs of your app.
            </span>
          </p>
        ) : null}
        <Problem>{issueAt(issues, "app_attest.environments")}</Problem>
      </fieldset>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Who may call

export const IOS_USER_CHOICES: Choice<UserSource>[] = [
  { value: "app_install", label: "Don't require sign-in", description: "Anyone using your app can call. Each install counts as one user." },
  { value: "issuer", label: "Require sign-in", description: "Only users signed in to your app can call. Each account counts as one user." },
];

export const SERVER_USER_CHOICES: Choice<UserSource>[] = [
  { value: "none", label: "Don't identify users", description: "Calls are not linked to any user." },
  { value: "header", label: "Your server sends the user id", description: `In the ${DEFAULT_END_USER_HEADER} header of each call. Each id counts as one user.` },
  { value: "issuer", label: "Require sign-in", description: "Your server passes on each user's sign-in token. Each account counts as one user." },
];

/** Who may call: the choice, and the header a server sends the user id in. */
export function UserSourceFields({
  draft,
  issues,
  disabled,
  onChange,
}: {
  draft: SignInDraft;
  issues: AuthIssues;
  disabled?: boolean;
  onChange: (next: SignInDraft) => void;
}) {
  return (
    <div className="space-y-4">
      <ChoiceList
        label="User sign-in"
        choices={draft.original.type === "api_key" ? SERVER_USER_CHOICES : IOS_USER_CHOICES}
        value={draft.source}
        disabled={disabled}
        onChange={(source) => onChange({ ...draft, source })}
      />
      {draft.source === "header" ? (
        <Field
          label="Header name"
          htmlFor="end-user-header"
          hint={`Lowercased, and removed before the request reaches the provider. Defaults to ${DEFAULT_END_USER_HEADER}.`}
        >
          <Input
            id="end-user-header"
            value={draft.header}
            placeholder={DEFAULT_END_USER_HEADER}
            className="max-w-[320px] font-mono text-xs"
            autoComplete="off"
            disabled={disabled}
            onChange={(event) => onChange({ ...draft, header: event.target.value })}
          />
          <Problem>{issueAt(issues, "end_user.header")}</Problem>
        </Field>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Values, one input each

/**
 * A list of values, one input per value, each kept exactly as typed or
 * stored. A value with a line break is shown as it is, because a one-line
 * input would change it; it can only be removed.
 */
function ValuesEditor({
  id,
  label,
  values,
  issuePath,
  issues,
  disabled,
  onChange,
}: {
  id: string;
  label: string;
  values: string[];
  issuePath: string;
  issues: AuthIssues;
  disabled?: boolean;
  onChange: (next: string[]) => void;
}) {
  return (
    <div className="space-y-2">
      {values.map((item, index) => {
        const multiline = /[\r\n]/u.test(item);
        const inputId = index === 0 ? id : `${id}-${index}`;
        return (
          <div key={index} className="space-y-1">
            <div className="flex items-center gap-2">
              {multiline ? (
                <div className="flex-1 space-y-0.5">
                  <pre id={inputId} aria-label={`${label} ${index + 1}`} className="rounded-md border bg-muted/40 px-3 py-1.5 font-mono text-xs whitespace-pre-wrap">
                    {item}
                  </pre>
                  <p className="text-xs text-muted-foreground">Contains a line break, so it cannot be edited here. Edit it through the CLI or the API.</p>
                </div>
              ) : (
                <Input
                  id={inputId}
                  aria-label={index === 0 ? undefined : `${label} ${index + 1}`}
                  value={item}
                  className="font-mono text-xs"
                  autoComplete="off"
                  disabled={disabled}
                  onChange={(event) => onChange(values.map((entry, position) => (position === index ? event.target.value : entry)))}
                />
              )}
              {values.length > 1 || multiline ? (
                <Button
                  type="button"
                  variant="ghost"
                  size="icon"
                  aria-label={`Remove ${label.toLowerCase()} ${index + 1}`}
                  disabled={disabled}
                  onClick={() => onChange(values.filter((_, position) => position !== index))}
                >
                  <Trash2 className="size-4" />
                </Button>
              ) : null}
            </div>
            <Problem>{issueAt(issues, `${issuePath}.${index}`) ?? (values.length === 1 ? issues.get(issuePath) : undefined)}</Problem>
          </div>
        );
      })}
      {values.length !== 1 ? <Problem>{issues.get(issuePath)}</Problem> : null}
      <Button type="button" variant="outline" size="sm" disabled={disabled} onClick={() => onChange([...values, ""])}>
        <Plus className="size-3.5" />
        Add {label.toLowerCase()}
      </Button>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Identity provider

/** Where users sign in: a provider, and the few things it needs, or every field for a custom issuer. */
export function IdentityProviderFields({
  form,
  issues,
  disabled,
  onChange,
}: {
  form: IssuerForm;
  issues: AuthIssues;
  disabled?: boolean;
  onChange: (next: IssuerForm) => void;
}) {
  const preset = issuerPreset(form.provider);
  // A missing value is pointed out under its own field, once the person has left that field: never on arrival.
  const [visited, setVisited] = useState<ReadonlySet<string>>(new Set());
  const choose = (provider: IssuerProvider) => {
    if (provider === form.provider) return;
    // What this editor holds is remembered; another editor gets back what it held, or starts afresh.
    const earlier = { ...form.earlier, [form.provider]: { values: form.values, jwks_url: form.jwks_url, issuer: form.issuer, audience: form.audience } };
    const back = earlier[provider];
    const start = back ?? (provider === "custom" ? { values: {}, ...issuerFields(form) } : { values: {}, jwks_url: form.jwks_url, issuer: form.issuer, audience: form.audience });
    onChange({ ...form, provider, ...start, earlier });
  };
  const problem = issueAt(issues, "end_user.issuer.jwks_url") ?? issueAt(issues, "end_user.issuer.issuer") ?? issueAt(issues, "end_user.issuer.audience");
  return (
    <div className="space-y-4">
      <Field label="Identity provider" htmlFor="issuer-provider">
        <Select value={form.provider} disabled={disabled} onValueChange={(id) => choose(id as IssuerProvider)}>
          <SelectTrigger id="issuer-provider" className="w-full sm:w-80">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {ISSUER_PRESETS.map((item) => (
              <SelectItem key={item.id} value={item.id}>
                {/* v1's preset names: led by the vendor's mark, or by braces for a custom issuer, which names no vendor. */}
                <span className="inline-flex items-center gap-1.5">
                  <AuthBrandIcon id={item.id} />
                  {item.id === "custom" ? <Braces aria-hidden className="size-[1.15em] shrink-0 text-current" strokeWidth={1.8} /> : null}
                  {item.label}
                </span>
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <p className="text-xs text-muted-foreground">{preset.description}</p>
      </Field>
      {form.provider === "custom" ? (
        <>
          <Field label="JWKS URL" htmlFor="issuer-jwks_url" hint="Where the issuer publishes its keys, over HTTPS.">
            <Input
              id="issuer-jwks_url"
              value={form.jwks_url}
              placeholder="https://issuer.example.com/.well-known/jwks.json"
              className="font-mono text-xs"
              autoComplete="off"
              disabled={disabled}
              onChange={(event) => onChange({ ...form, jwks_url: event.target.value })}
            />
            <Problem>{issueAt(issues, "end_user.issuer.jwks_url")}</Problem>
          </Field>
          <Field label="Issuer (iss)" htmlFor="issuer-issuer" hint="Exactly as your tokens carry it, trailing slash included. With several, a token from any of them is accepted.">
            <ValuesEditor
              id="issuer-issuer"
              label="Issuer"
              values={form.issuer}
              issuePath="end_user.issuer.issuer"
              issues={issues}
              disabled={disabled}
              onChange={(issuer) => onChange({ ...form, issuer })}
            />
          </Field>
          <Field label="Audience (aud)" htmlFor="issuer-audience" hint="With several, a token for any of them is accepted.">
            <ValuesEditor
              id="issuer-audience"
              label="Audience"
              values={form.audience}
              issuePath="end_user.issuer.audience"
              issues={issues}
              disabled={disabled}
              onChange={(audience) => onChange({ ...form, audience })}
            />
          </Field>
        </>
      ) : (
        <>
          {preset.inputs.map((input, index) => {
            const empty = (form.values[input.key] ?? "").trim() === "";
            const last = index === preset.inputs.length - 1;
            // Under the field it is about, before its hint, as every field's problem is. A value still missing is
            // named first; what the preset builds from the values is judged, under the last one, once none is.
            const shown = !visited.has(input.key)
              ? undefined
              : empty
                ? `Enter the ${inSentence(input.label)}.`
                : last && missingInputs(preset, form.values).length === 0
                  ? problem
                  : undefined;
            return (
              <Field key={input.key} label={input.label} htmlFor={`issuer-${input.key}`} hint={input.hint}>
                <Input
                  id={`issuer-${input.key}`}
                  value={form.values[input.key] ?? ""}
                  placeholder={input.placeholder}
                  className="font-mono text-xs"
                  autoComplete="off"
                  // Not `required`: browsers then show their own "fill out this field" tooltip; the form says it in its own words.
                  aria-required
                  disabled={disabled}
                  onBlur={() => setVisited((seen) => new Set(seen).add(input.key))}
                  onChange={(event) => onChange({ ...form, values: { ...form.values, [input.key]: event.target.value } })}
                />
                <Problem>{shown}</Problem>
              </Field>
            );
          })}
        </>
      )}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Subscription check

type Subscription = "any" | "paid";

const SUBSCRIPTION_CHOICES: Choice<Subscription>[] = [
  { value: "any", label: "Don't require a subscription", description: "Any signed-in user can call." },
  { value: "paid", label: "Require a subscription", description: "Only users who paid can call. Your sign-in provider marks them as paid." },
];

/**
 * Whether signed-in users must also have paid, and which claims say so. Paid
 * means there is at least one claim, as the gateway checks it: choosing it
 * adds an empty claim to fill in, the last claim cannot be removed, and the
 * check is turned off only by choosing Don't require a subscription. RevenueCat is a
 * helper that adds an entitlement in the shape it writes, not a mode.
 */
export function SubscriptionFields({
  form,
  issues,
  disabled,
  onChange,
}: {
  form: IssuerForm;
  issues: AuthIssues;
  disabled?: boolean;
  onChange: (next: IssuerForm) => void;
}) {
  const paid = form.claims.length > 0;
  const choose = (next: Subscription) => {
    if (next === (paid ? "paid" : "any")) return;
    onChange({ ...form, claims: next === "paid" ? [newClaimRow()] : [] });
  };
  return (
    <div className="space-y-4">
      <ChoiceList label="Subscription check (optional)" choices={SUBSCRIPTION_CHOICES} value={paid ? "paid" : "any"} disabled={disabled} onChange={choose} />
      {paid ? (
        <div className="space-y-4 border-t pt-6">
          <ClaimsEditor rows={form.claims} issues={issues} disabled={disabled} onChange={(claims) => onChange({ ...form, claims })} />
        </div>
      ) : null}
    </div>
  );
}

const CLAIM_MODE_LABELS: Record<ClaimMode, string> = {
  contains: "contains",
  string: "equals text",
  number: "equals number",
  boolean: "equals true or false",
};

/**
 * A row in another match type. What it held is remembered for its type; a
 * type it held before gets its answer back; otherwise what can be carried
 * over is, and true or false starts unanswered when the value is neither.
 */
function rowIn(row: ClaimRow, mode: ClaimMode): ClaimRow {
  if (mode === row.mode) return row;
  const earlier = { ...row.earlier, [row.mode]: { values: row.values, text: row.text } };
  const back = earlier[mode];
  if (back !== undefined) return { ...row, mode, values: back.values, text: back.text, earlier };
  const carried = row.mode === "contains" ? (row.values[0] ?? "") : row.text;
  // An empty text becomes no value at all: a tag is never empty.
  if (mode === "contains") return { ...row, mode, values: carried === "" ? [] : [carried], earlier };
  if (mode === "boolean") return { ...row, mode, text: carried === "true" || carried === "false" ? carried : "", earlier };
  return { ...row, mode, text: carried, earlier };
}

/** No problems, for claim rows not yet visited. */
const NO_ISSUES: AuthIssues = new Map();

/** What a claim row with no name, or no value, says under it. */
const CLAIM_INCOMPLETE = "Enter a claim name and at least one value.";

/**
 * The columns of a claim row once there is room for one line: claim, match,
 * value, remove. The column titles use the same ones, so they line up. With
 * less room, a row stacks its fields instead, and the titles are hidden.
 */
const CLAIM_COLUMNS = "@xl:grid-cols-[minmax(0,1fr)_12rem_minmax(0,1.5fr)_2.25rem]";

/** Whether a value has a line break, which a one-line input would change. */
const multiline = (value: string) => /[\r\n]/u.test(value);

/**
 * A claim's `contains` values, as tags in one field. Enter, or leaving the
 * field, adds what was typed as one more tag. A comma does not: a value may
 * contain one. Backspace in the empty input removes the last tag. An empty
 * value is never added. A value with a line break shows as it is and can
 * only be removed, because a one-line input would change it.
 *
 * The values are exactly the tags, in order. What is typed but not yet added
 * is not part of them.
 */
function ClaimValueTags({
  id,
  claim,
  values,
  invalid,
  disabled,
  onChange,
}: {
  id: string;
  /** The claim's number, counted from 1, for the names screen readers say. */
  claim: number;
  values: string[];
  invalid?: boolean;
  disabled?: boolean;
  onChange: (next: string[]) => void;
}) {
  const [typed, setTyped] = useState("");
  const input = useRef<HTMLInputElement>(null);
  const add = () => {
    if (typed.trim() !== "") onChange([...values, typed]);
    setTyped("");
  };
  const onKeyDown = (event: KeyboardEvent<HTMLInputElement>) => {
    if (event.key === "Enter") {
      // Never submits a form. Enter that ends an input method's composition is not an add.
      event.preventDefault();
      if (!event.nativeEvent.isComposing) add();
    } else if (event.key === "Backspace" && typed === "" && values.length > 0) {
      event.preventDefault();
      onChange(values.slice(0, -1));
    }
  };
  return (
    <div
      className={cn(
        "flex min-h-9 w-full min-w-0 flex-wrap items-center gap-1 rounded-md border border-input bg-transparent px-1 py-0.5 shadow-xs transition-[color,box-shadow] dark:bg-input/30",
        "focus-within:border-ring focus-within:ring-[3px] focus-within:ring-ring/50",
        invalid && "border-destructive ring-destructive/20 dark:ring-destructive/40",
        disabled && "cursor-not-allowed opacity-50",
      )}
      // A click on the field's empty space types into it, as in any input.
      onClick={(event) => {
        if (event.target === event.currentTarget) input.current?.focus();
      }}
    >
      {values.length > 0 ? (
        <ul role="list" aria-label={`Values of claim ${claim}`} className="contents">
          {values.map((value, index) => (
            <li
              key={index}
              className="inline-flex max-w-full min-w-0 items-center gap-0.5 rounded bg-muted py-0.5 pr-0.5 pl-1.5 font-mono text-xs"
              title={multiline(value) ? "This value has a line break, so you can only remove it here." : undefined}
            >
              <span className="min-w-0 break-all whitespace-pre-wrap">{value}</span>
              <button
                type="button"
                aria-label={`Remove ${value.replace(/\s+/gu, " ").trim()}`}
                className="shrink-0 rounded-sm p-0.5 text-muted-foreground outline-none hover:bg-background hover:text-foreground focus-visible:ring-2 focus-visible:ring-ring/50 disabled:pointer-events-none"
                disabled={disabled}
                onClick={() => {
                  onChange(values.filter((_, position) => position !== index));
                  input.current?.focus();
                }}
              >
                <X className="size-3" />
              </button>
            </li>
          ))}
        </ul>
      ) : null}
      <input
        ref={input}
        id={id}
        aria-label={`Value ${claim}`}
        aria-invalid={invalid || undefined}
        value={typed}
        placeholder="Type and press Enter"
        className="h-7 min-w-32 flex-1 bg-transparent px-1.5 font-mono text-xs outline-none placeholder:font-sans placeholder:text-muted-foreground disabled:cursor-not-allowed"
        autoComplete="off"
        disabled={disabled}
        onChange={(event) => setTyped(event.target.value)}
        onKeyDown={onKeyDown}
        onBlur={add}
      />
    </div>
  );
}

/** Every claim the token must carry, one line each. */
function ClaimsEditor({
  rows,
  issues,
  disabled,
  onChange,
}: {
  rows: ClaimRow[];
  issues: AuthIssues;
  disabled?: boolean;
  onChange: (next: ClaimRow[]) => void;
}) {
  const [helperNote, setHelperNote] = useState<string | null>(null);
  // A claim row's problems are pointed out once the person has left one of its fields: never on arrival.
  const [visited, setVisited] = useState<ReadonlySet<number>>(new Set());
  const visit = (index: number) => setVisited((seen) => (seen.has(index) ? seen : new Set(seen).add(index)));
  // The value field to focus once the row it belongs to is on the page.
  const focusValue = useRef<number | null>(null);
  useEffect(() => {
    if (focusValue.current === null) return;
    document.getElementById(`claim-value-${focusValue.current}`)?.focus();
    focusValue.current = null;
  });
  const replace = (index: number, row: ClaimRow) => {
    setHelperNote(null);
    onChange(rows.map((item, position) => (position === index ? row : item)));
  };
  const addRevenueCat = () => {
    // Matched as the gateway reads a path: trimmed.
    const atPath = rows.filter((row) => row.path.trim() === REVENUECAT_CLAIM_PATH);
    if (atPath.some((row) => row.mode !== "contains")) {
      // An equals rule there says something else; changing it is the person's call, made on that row.
      setHelperNote(`A rule on ${REVENUECAT_CLAIM_PATH} already compares it with equals. Change that rule to contains to list entitlements.`);
      return;
    }
    setHelperNote(null);
    // One RevenueCat row: a second entitlement is another value of it, so either admits the user. Its value field is
    // where that value is typed, so it gets the focus.
    const index = rows.findIndex((row) => row.path.trim() === REVENUECAT_CLAIM_PATH);
    if (index !== -1) {
      document.getElementById(`claim-value-${index}`)?.focus();
      return;
    }
    // A claim not started yet, such as the one choosing paid users adds, becomes the RevenueCat one.
    const blank = rows.findIndex((row) => row.original === null && row.path.trim() === "" && row.mode === "contains" && row.values.every((value) => value === ""));
    focusValue.current = blank !== -1 ? blank : rows.length;
    if (blank !== -1) onChange(rows.map((row, position) => (position === blank ? newClaimRow(REVENUECAT_CLAIM_PATH) : row)));
    else onChange([...rows, newClaimRow(REVENUECAT_CLAIM_PATH)]);
  };
  return (
    <div className="@container space-y-3">
      <div className="space-y-1">
        <h4 className="text-sm font-medium">Subscription claims</h4>
        <p className="text-xs text-muted-foreground">The sign-in token must have every claim below.</p>
      </div>
      <div className="space-y-4 @xl:space-y-2">
        {/* The column titles, once. Each field also has its own name, such as "Claim 1", for screen readers. */}
        <div aria-hidden className={cn("hidden gap-2 text-xs font-medium text-muted-foreground @xl:grid", CLAIM_COLUMNS)}>
          <span>Claim</span>
          <span>Match</span>
          <span>Value</span>
        </div>
        {rows.map((row, index) => {
          const claim = index + 1;
          const rowIssues = visited.has(index) ? issues : NO_ISSUES;
          const at = `end_user.issuer.required_claims.${index}`;
          const valueAt = `${at}.${row.mode === "contains" ? "contains" : "equals"}`;
          const nameMissing = row.path.trim() === "";
          // True or false not chosen yet has its own message.
          const valueMissing = row.mode === "contains" ? row.values.length === 0 : row.mode !== "boolean" && row.text.trim() === "";
          const wrong = issueAt(rowIssues, at) !== undefined;
          // One message per claim, under it: the first of its problems, the claim name before the value. Anything
          // not under one field is said too, so no problem is ever hidden.
          const problem = !wrong
            ? undefined
            : nameMissing || valueMissing
              ? CLAIM_INCOMPLETE
              : (issueAt(rowIssues, `${at}.path`) ?? issueAt(rowIssues, valueAt) ?? issueAt(rowIssues, at));
          const pathWrong = wrong && (nameMissing || issueAt(rowIssues, `${at}.path`) !== undefined);
          const valueWrong = wrong && (valueMissing || issueAt(rowIssues, valueAt) !== undefined);
          return (
            <div key={index} className="space-y-1.5" onBlur={() => visit(index)}>
              {/* One line with room for it; stacked without. Every field is the same height. */}
              <div className={cn("grid grid-cols-[minmax(0,1fr)_2.25rem] items-start gap-2", CLAIM_COLUMNS)}>
                <Input
                  id={`claim-path-${index}`}
                  aria-label={`Claim ${claim}`}
                  aria-invalid={pathWrong || undefined}
                  value={row.path}
                  placeholder="entitlements"
                  className="col-start-1 row-start-1 font-mono text-xs @xl:col-start-1 @xl:row-start-1"
                  autoComplete="off"
                  disabled={disabled}
                  onChange={(event) => replace(index, { ...row, path: event.target.value })}
                />
                <Select value={row.mode} disabled={disabled} onValueChange={(mode) => replace(index, rowIn(row, mode as ClaimMode))}>
                  <SelectTrigger
                    id={`claim-mode-${index}`}
                    aria-label={`Match ${claim}`}
                    className="col-start-1 row-start-2 w-full @xl:col-start-2 @xl:row-start-1"
                  >
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    {(Object.keys(CLAIM_MODE_LABELS) as ClaimMode[]).map((item) => (
                      <SelectItem key={item} value={item}>
                        {CLAIM_MODE_LABELS[item]}
                      </SelectItem>
                    ))}
                  </SelectContent>
                </Select>
                <div className="col-start-1 row-start-3 min-w-0 @xl:col-start-3 @xl:row-start-1">
                  {row.mode === "boolean" ? (
                    <Select value={row.text} disabled={disabled} onValueChange={(text) => replace(index, { ...row, text })}>
                      <SelectTrigger id={`claim-value-${index}`} aria-label={`Value ${claim}`} aria-invalid={valueWrong || undefined} className="w-full">
                        <SelectValue placeholder="Choose" />
                      </SelectTrigger>
                      <SelectContent>
                        <SelectItem value="true">true</SelectItem>
                        <SelectItem value="false">false</SelectItem>
                      </SelectContent>
                    </Select>
                  ) : row.mode === "contains" ? (
                    <ClaimValueTags
                      id={`claim-value-${index}`}
                      claim={claim}
                      values={row.values}
                      invalid={valueWrong}
                      disabled={disabled}
                      onChange={(values) => replace(index, { ...row, values })}
                    />
                  ) : (
                    <Input
                      id={`claim-value-${index}`}
                      aria-label={`Value ${claim}`}
                      aria-invalid={valueWrong || undefined}
                      value={row.text}
                      inputMode={row.mode === "number" ? "decimal" : undefined}
                      placeholder={row.mode === "number" ? "3" : "pro"}
                      className="font-mono text-xs"
                      autoComplete="off"
                      disabled={disabled}
                      onChange={(event) => replace(index, { ...row, text: event.target.value })}
                    />
                  )}
                </div>
                {/* The last claim stays: the paid check is turned off only by choosing Don't require a subscription. */}
                {rows.length > 1 ? (
                  <Button
                    type="button"
                    variant="ghost"
                    size="icon"
                    className="col-start-2 row-start-1 text-muted-foreground @xl:col-start-4 @xl:row-start-1"
                    aria-label={`Remove claim ${claim}`}
                    disabled={disabled}
                    onClick={() => onChange(rows.filter((_, position) => position !== index))}
                  >
                    <X className="size-4" />
                  </Button>
                ) : null}
              </div>
              <Problem>{problem}</Problem>
              {row.mode === "contains" && row.values.some(multiline) ? (
                <p className="text-xs text-muted-foreground">A value with a line break can only be removed here. To change it, use the CLI or the API.</p>
              ) : null}
              {row.path.trim() === REVENUECAT_CLAIM_PATH ? (
                <p className="text-xs text-muted-foreground">
                  Use the entitlement identifier from RevenueCat (Product catalog → Entitlements). Any one of these values is enough.
                </p>
              ) : null}
            </div>
          );
        })}
      </div>
      <div className="-ml-2.5 flex flex-wrap gap-1">
        <Button type="button" variant="ghost" size="sm" disabled={disabled} onClick={() => onChange([...rows, newClaimRow()])}>
          <Plus className="size-3.5" />
          Add claim
        </Button>
        {/* A helper, not a mode: it adds an entitlement in the shape RevenueCat's Firebase function kit writes. */}
        <Button type="button" variant="ghost" size="sm" disabled={disabled} onClick={addRevenueCat}>
          <Plus className="size-3.5" />
          RevenueCat preset
        </Button>
      </div>
      {helperNote ? (
        <p role="status" className="text-xs text-amber-700 dark:text-amber-400">
          {helperNote}
        </p>
      ) : null}
    </div>
  );
}
