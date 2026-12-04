import { useRef, useState, type ComponentType, type ReactNode } from "react";
import { Link, Navigate } from "react-router-dom";
import { AlertCircle, Circle, CircleAlert, CircleCheck, CircleDashed, Plus, ShieldX } from "lucide-react";
import { toast } from "sonner";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import {
  AppAttestFields,
  IdentityProviderFields,
  SubscriptionFields,
  UserSourceFields,
  shownField,
  signInConfig,
  signInDraftOf,
  signInEdits,
  signInIssues,
  type AuthIssues,
  type SignInDraft,
} from "@/components/auth-fields";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Field, SectionHeader } from "@/components/field";
import { FormDialog } from "@/components/form-dialog";
import { GuardedButton } from "@/components/guarded-button";
import { LeaveGuard } from "@/components/leave-guard";
import { ProblemsShown } from "@/components/problem";
import { SaveBar } from "@/components/save-bar";
import { SecretRevealDialog } from "@/components/secret-reveal-dialog";
import { StaleDraftNotice } from "@/components/stale-draft-notice";
import { ApiError } from "@/lib/api";
import { useConsoleSession } from "@/lib/console-session";
import { formatRelative } from "@/lib/format";
import {
  useAppKeys,
  useCreateAppKey,
  useCreateAppKeyInBrowser,
  useReadSplitKeys,
  useRevokeAppKey,
  useSplitKeys,
  useSplitKeysSupport,
} from "@/lib/queries";
import { usePatchForm } from "@/lib/save-app";
import { splitKeysActive, UNSUPPORTED_BROWSER } from "@/lib/split-keys";
import type { App } from "@/lib/types";
import { cn } from "@/lib/utils";
import type { AuthenticationConfig } from "@contracts/app-config";

const readAuthentication = (app: App) => app.config.authentication as AuthenticationConfig;

/** One question of the policy, as v1's Auth policy asked it: a card headed by the question. */
function Level({ title, description, action, children }: { title: string; description?: string; action?: ReactNode; children: ReactNode }) {
  return (
    <Card>
      <CardHeader>
        <SectionHeader title={title} description={description} action={action} />
      </CardHeader>
      <CardContent className="space-y-4">{children}</CardContent>
    </Card>
  );
}

// ---------------------------------------------------------------------------
// The levels

/** The three levels of the policy, in v1's order, slugs and names. Each has its own address. */
export type AuthLevel = "identity" | "users" | "subscription";

export const DEFAULT_AUTH_LEVEL: AuthLevel = "identity";

export const AUTH_LEVELS: { slug: AuthLevel; label: string }[] = [
  { slug: "identity", label: "Application identity" },
  { slug: "users", label: "User sign-in (optional)" },
  { slug: "subscription", label: "Subscription check (optional)" },
];

/**
 * How a level stands, as v1 said it beside the level's name. `secure` is the
 * strictest answer the level offers; `optional` is an optional level left
 * off on purpose, which is normal, not a warning; `incomplete` means something is still missing or wrong; `off`
 * means the level does not apply until the level above changes.
 */
export interface LevelStatus {
  tone: "secure" | "optional" | "incomplete" | "off";
  text: string;
}

const STATUS_ICONS: Record<LevelStatus["tone"], { icon: ComponentType<{ className?: string }>; className: string }> = {
  secure: { icon: CircleCheck, className: "text-emerald-600 dark:text-emerald-400" },
  // An optional level left off on purpose: plain, not a warning.
  optional: { icon: Circle, className: "text-muted-foreground" },
  incomplete: { icon: CircleAlert, className: "text-destructive" },
  off: { icon: CircleDashed, className: "text-muted-foreground/60" },
};

/** Whether any problem sits at or under one of these paths inside `authentication`. */
const problemUnder = (issues: AuthIssues, ...paths: string[]) =>
  [...issues.keys()].some((where) => paths.some((path) => where === path || where.startsWith(`${path}.`)));

/** Problems with the identity provider itself, leaving out the paid check's claims. */
const providerProblem = (issues: AuthIssues) =>
  [...issues.keys()].some(
    (where) => (where === "end_user.issuer" || where.startsWith("end_user.issuer.")) && !where.startsWith("end_user.issuer.required_claims"),
  );

/** The level a problem's path belongs to, or null for one no level shows. */
function levelOfProblem(where: string): AuthLevel | null {
  if (where.startsWith("app_attest.")) return "identity";
  if (where.startsWith("end_user.issuer.required_claims")) return "subscription";
  if (where.startsWith("end_user.header") || where.startsWith("end_user.issuer")) return "users";
  return null;
}

/**
 * Each level's status, read off the draft and its problems. `keysActive` is
 * whether a server app has an active API key, or undefined while unknown.
 */
export function levelStatuses(draft: SignInDraft, issues: AuthIssues, keysActive: boolean | undefined): Record<AuthLevel, LevelStatus> {
  const attest = draft.appAttest;
  const identity: LevelStatus =
    attest !== null
      ? !attest.team_id.trim() || !attest.bundle_id.trim()
        ? { tone: "incomplete", text: "Team or bundle id missing" }
        : problemUnder(issues, "app_attest.team_id", "app_attest.bundle_id")
          ? { tone: "incomplete", text: "Team or bundle id invalid" }
          : problemUnder(issues, "app_attest")
            ? { tone: "incomplete", text: "No environment chosen" }
            : { tone: "secure", text: "Verified with App Attest" }
      : keysActive === false
        ? { tone: "incomplete", text: "No active API key" }
        : { tone: "secure", text: "Verified with API keys" };

  const users: LevelStatus = (() => {
    switch (draft.source) {
      case "issuer":
        return providerProblem(issues)
          ? { tone: "incomplete", text: "Identity provider not finished" }
          : { tone: "secure", text: "Signed-in users only" };
      case "header":
        return problemUnder(issues, "end_user.header")
          ? { tone: "incomplete", text: "Header name missing or not allowed" }
          : { tone: "optional", text: "Your server sends the user id" };
      case "app_install":
        return { tone: "optional", text: "Sign-in not required" };
      case "none":
        return { tone: "optional", text: "Users not identified" };
      case null:
        return { tone: "incomplete", text: "Not chosen yet" };
    }
  })();

  const subscription: LevelStatus =
    draft.source !== "issuer"
      ? { tone: "off", text: "Needs sign-in" }
      : draft.issuer.claims.length > 0
        ? problemUnder(issues, "end_user.issuer.required_claims")
          ? { tone: "incomplete", text: "Subscription check not finished" }
          : { tone: "secure", text: "Subscription required" }
        : { tone: "optional", text: "Subscription not required" };

  return { identity, users, subscription };
}

/** One level in the list: its address, its name, and how it stands. A level that does not apply is not a link. */
function LevelRow({ to, label, status, current }: { to: string; label: string; status: LevelStatus; current: boolean }) {
  const { icon: Icon, className } = STATUS_ICONS[status.tone];
  const body = (
    <>
      <Icon className={cn("mt-0.5 size-4 shrink-0", className)} aria-hidden="true" />
      <span className="min-w-0">
        <span className="block text-sm font-medium">{label}</span>
        <span className="block text-xs text-muted-foreground">{status.text}</span>
      </span>
    </>
  );
  const rowClass = "flex items-start gap-3 rounded-lg px-3 py-2.5 text-left transition-colors";
  if (status.tone === "off") {
    // Not a place to go yet: the level above has to change first.
    return (
      <div aria-disabled="true" className={cn(rowClass, "opacity-60")}>
        {body}
      </div>
    );
  }
  return (
    <Link
      to={to}
      aria-current={current ? "page" : undefined}
      className={cn(rowClass, "outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50", current ? "bg-muted" : "hover:bg-muted/60")}
    >
      {body}
    </Link>
  );
}

// ---------------------------------------------------------------------------
// The tab

/**
 * Who may call this app, as v1's Auth policy asked it: how the app proves
 * itself, whether its users must be signed in and where, and whether they
 * must have paid. As in v1, the list on the left shows every level and how it
 * stands, and the card on the right holds the open level's settings. The
 * three levels are one form: switching levels keeps unsaved edits, and a
 * save sends the fields the person changed, nothing else.
 *
 * `level` is the address's level. No level opens the default one; a level
 * that is unknown or does not apply goes to the default's address.
 */
export function SignInTab({ app, level }: { app: App; level?: string | undefined }) {
  const { readOnly } = useConsoleSession();
  const form = usePatchForm<AuthenticationConfig, SignInDraft>(app, "/config/authentication", readAuthentication, {
    toDraft: (stored) => signInDraftOf(stored),
    toStored: signInConfig,
    edits: signInEdits,
  });
  const draft = form.draft;
  const isServer = draft.appAttest === null;
  const keys = useAppKeys(app.id, isServer);
  const keyList = keys.data?.keys;
  const keysActive = Array.isArray(keyList) ? keyList.some((key) => key.status === "active") : undefined;
  const issues = signInIssues(draft);
  // A refusal from the gateway is shown where it applies, until the form changes.
  const refused = form.refused;
  const refusedAt = refused?.path.startsWith("authentication.") ? refused.path.slice("authentication.".length) : null;
  // Only a refusal about a field the levels show is said beside it; any other is said above the save bar.
  const refusedHere = refusedAt !== null && shownField(refusedAt) ? refusedAt : null;
  if (refused && refusedHere !== null && !issues.has(refusedHere)) issues.set(refusedHere, refused.message);
  const disabled = readOnly || form.pending;
  const statuses = levelStatuses(draft, issues, keysActive);

  const base = `/apps/${encodeURIComponent(app.id)}/sign-in`;
  const known = AUTH_LEVELS.some((entry) => entry.slug === level);
  const current: AuthLevel = known && statuses[level as AuthLevel].tone !== "off" ? (level as AuthLevel) : DEFAULT_AUTH_LEVEL;
  // Any address of this tab shows the same draft, so moving between levels asks nothing.
  const samePage = (pathname: string) => pathname === base || pathname.startsWith(`${base}/`);

  // Problems on a level that is not open are named, since its fields are out of view.
  const elsewhere = AUTH_LEVELS.find(
    (entry) => entry.slug !== current && [...issues.keys()].some((where) => levelOfProblem(where) === entry.slug),
  );
  const problemsHere = [...issues.keys()].some((where) => levelOfProblem(where) === current || levelOfProblem(where) === null);

  const setIssuer = (issuer: SignInDraft["issuer"]) => form.setDraft({ ...draft, issuer });

  return (
    <ProblemsShown all={form.problemsShown}>
    <div className="space-y-4">
      <LeaveGuard dirty={form.dirty} samePage={samePage} />
      {form.stale ? <StaleDraftNotice onDiscard={form.discard} /> : null}
      {level !== undefined && level !== current ? <Navigate to={`${base}/${current}`} replace /> : null}

      <div className="grid gap-6 lg:grid-cols-[16rem_minmax(0,1fr)]">
        <nav aria-label="Auth policy levels" className="flex flex-col gap-1 lg:sticky lg:top-6 lg:self-start">
          {AUTH_LEVELS.map((entry) => (
            <LevelRow key={entry.slug} to={`${base}/${entry.slug}`} label={entry.label} status={statuses[entry.slug]} current={entry.slug === current} />
          ))}
        </nav>

        <div className="min-w-0 space-y-4">
          {current === "identity" ? (
            draft.appAttest !== null ? (
              <Level
                title="Application identity"
                description="An iOS application. Only builds signed with this team and bundle id can call AI providers through this gateway."
              >
                <AppAttestFields value={draft.appAttest} issues={issues} disabled={disabled} onChange={(appAttest) => form.setDraft({ ...draft, appAttest })} />
              </Level>
            ) : (
              <ServerKeys app={app} exchanged={draft.source === "issuer"} />
            )
          ) : null}

          {current === "users" ? (
            <Level title="User sign-in (optional)">
              <UserSourceFields draft={draft} issues={issues} disabled={disabled} onChange={form.setDraft} />
              {draft.source === "issuer" ? (
                <div className="space-y-4 border-t pt-6">
                  <SectionHeader title="Identity provider" description="Where your users sign in. The gateway verifies their sign-in tokens against it." />
                  <IdentityProviderFields form={draft.issuer} issues={issues} disabled={disabled} onChange={setIssuer} />
                </div>
              ) : null}
            </Level>
          ) : null}

          {current === "subscription" ? (
            <Level
              title="Subscription check (optional)"
            >
              <SubscriptionFields form={draft.issuer} issues={issues} disabled={disabled} onChange={setIssuer} />
            </Level>
          ) : null}

          {refused && refusedHere === null ? (
            <Alert variant="destructive">
              <AlertCircle />
              <AlertTitle>Not saved</AlertTitle>
              <AlertDescription>{refused.message}</AlertDescription>
            </Alert>
          ) : null}
        </div>
      </div>

      <SaveBar
        dirty={form.dirty}
        pending={form.pending}
        name={app.name}
        reason={form.stale ? "This app changed since you started editing. Discard your edits to load the latest version." : undefined}
        invalid={issues.size > 0}
        onShowProblems={() => {
          form.showProblems();
          // Problems only on a level that is not open are out of view, so the level is named.
          if (!problemsHere && elsewhere !== undefined) toast.error(`Open ${elsewhere.label} and fix the fields marked there.`);
        }}
        onSave={() => void form.save("Auth policy saved")}
        onDiscard={form.discard}
      />
    </div>
    </ProblemsShown>
  );
}

/**
 * How a server app proves itself: the API keys its backend sends, as v1's
 * Application identity showed them. With split keys on or moving, a key is
 * made in this browser after the passkey unlocks the account's keys.
 * `exchanged` is whether the app has an identity provider: the key is then
 * sent to the token exchange, not with every request.
 */
export function ServerKeys({ app, exchanged }: { app: App; exchanged: boolean }) {
  const keysList = useAppKeys(app.id);
  const create = useCreateAppKey(app.id);
  const split = useSplitKeys();
  const inBrowser = useCreateAppKeyInBrowser(app.id);
  const revoke = useRevokeAppKey(app.id);
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState("");
  const [created, setCreated] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<string | null>(null);
  const list = keysList.data?.keys ?? [];
  const browserMade = splitKeysActive(split.data);
  const supported = useSplitKeysSupport(browserMade);
  const readSplitKeys = useReadSplitKeys();
  const unsupported = browserMade && supported === false;
  const switched = "Split keys are on for this account now, so the key is made in this browser with your passkey. Try again.";
  const unknown = "Could not read whether split keys are on for this account, so no key was made. Try again.";

  // One attempt at a time, locked before the state is read, so a second click can't start another.
  const submitting = useRef(false);
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    try {
      const state = split.data;
      // Not knowing is never taken as off: the server would make a key it sees.
      if (state === undefined) {
        void split.refetch();
        toast.error(unknown);
        return;
      }
      if (splitKeysActive(state)) {
        setCreated(await inBrowser.mutateAsync({ split: state, name: name.trim() }));
      } else {
        // Read again first: another tab may have turned split keys on, and the server would then make a key it sees.
        // Only an answer that says off in so many words lets the server make the key.
        const fresh = await readSplitKeys().catch(() => undefined);
        if (fresh?.mode !== "off") {
          toast.error(splitKeysActive(fresh) ? switched : unknown);
          return;
        }
        setCreated((await create.mutateAsync(name.trim())).key);
      }
      setNaming(false);
      setName("");
    } catch (error) {
      if (error instanceof ApiError && error.code === "split_keys_unsupported") {
        // Split keys were turned on since the page read them: the next try makes the key here.
        void split.refetch();
        toast.error(switched);
        return;
      }
      toast.error(error instanceof Error ? error.message : "Could not create the API key");
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  };

  const confirmRevoke = async () => {
    if (!revoking) return;
    try {
      await revoke.mutateAsync(revoking);
      toast.success("API key revoked");
      setRevoking(null);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not revoke the API key");
    }
  };

  return (
    <>
      <Level
        title="Application identity"
        description="A server application. Your backend proves itself with one of these API keys."
        action={
          <GuardedButton
            size="sm"
            reason={unsupported ? "This browser can't use split keys." : undefined}
            onClick={() => {
              setName("");
              setNaming(true);
            }}
          >
            <Plus className="size-4" />
            New key
          </GuardedButton>
        }
      >
        {exchanged ? null : (
          <p className="text-xs text-muted-foreground">
            Your backend sends one of these keys as an Authorization bearer credential. Revoking takes effect within a minute.
          </p>
        )}
        {unsupported ? (
          <Alert variant="destructive">
            <AlertCircle />
            <AlertTitle>A supported browser is needed</AlertTitle>
            <AlertDescription>{UNSUPPORTED_BROWSER}</AlertDescription>
          </Alert>
        ) : null}
        <div className="overflow-hidden rounded-md border">
          <Table>
            <TableHeader>
              <TableRow>
                <TableHead>Name</TableHead>
                <TableHead>Prefix</TableHead>
                <TableHead>Last used</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="w-24" />
              </TableRow>
            </TableHeader>
            <TableBody>
              {keysList.isPending ? (
                <TableRow>
                  <TableCell colSpan={5}>
                    <Skeleton className="h-5 w-full" />
                  </TableCell>
                </TableRow>
              ) : keysList.isError ? (
                <TableRow>
                  <TableCell colSpan={5} className="py-8 text-center text-sm text-destructive">
                    Could not load the keys. {keysList.error instanceof Error ? keysList.error.message : ""}
                  </TableCell>
                </TableRow>
              ) : list.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={5} className="py-8 text-center text-sm text-muted-foreground">
                    No API keys yet.
                  </TableCell>
                </TableRow>
              ) : (
                list.map((key) => (
                  <TableRow key={key.id}>
                    <TableCell>{key.name}</TableCell>
                    <TableCell className="font-mono text-xs">{key.key_prefix}…</TableCell>
                    <TableCell className="text-xs text-muted-foreground">{formatRelative(key.last_used_at)}</TableCell>
                    <TableCell>
                      <Badge variant={key.status === "active" ? "secondary" : "outline"}>{key.status}</Badge>
                    </TableCell>
                    <TableCell className="text-right">
                      <GuardedButton
                        variant="ghost"
                        size="sm"
                        className="text-destructive"
                        aria-label={`Revoke ${key.name}`}
                        disabled={key.status === "revoked" || revoke.isPending}
                        onClick={() => setRevoking(key.id)}
                      >
                        <ShieldX className="size-3.5" />
                        Revoke
                      </GuardedButton>
                    </TableCell>
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>
        </div>
      </Level>

      <FormDialog
        open={naming}
        onOpenChange={setNaming}
        title="Create an API key"
        description={browserMade ? "Your passkey unlocks your keys, and the key is made in this browser." : undefined}
        submitLabel="Create key"
        pending={busy || create.isPending || inBrowser.isPending || split.isPending || (browserMade && supported === undefined)}
        disabled={!name.trim() || unsupported}
        onSubmit={() => void submit()}
      >
        <Field label="Key name" htmlFor="api-key-name" hint="Name it so you can tell keys apart in the list.">
          <Input
            id="api-key-name"
            value={name}
            placeholder="Production Worker"
            maxLength={100}
            autoFocus
            autoComplete="off"
            onChange={(event) => setName(event.target.value)}
          />
        </Field>
      </FormDialog>

      <SecretRevealDialog
        open={created !== null}
        title="Copy your new key now"
        description={
          browserMade ? (
            <>This is the only time the key is available — you will not see it again. It was made in this browser, and the gateway never saw it.</>
          ) : (
            <>This is the only time the key is available — you will not see it again. The gateway stores only a hash.</>
          )
        }
        label="API key"
        secret={created ?? ""}
        onAcknowledge={() => {
          setCreated(null);
          // The plaintext also sits in the mutations' cached results; drop it.
          create.reset();
          inBrowser.reset();
        }}
      />

      <ConfirmDialog
        open={revoking !== null}
        onOpenChange={(open) => {
          if (!open) setRevoking(null);
        }}
        title="Revoke API key"
        description={<p>Requests with this key are refused, usually within a minute. This cannot be undone.</p>}
        confirmLabel="Revoke key"
        destructive
        pending={revoke.isPending}
        onConfirm={() => void confirmRevoke()}
      />
    </>
  );
}
