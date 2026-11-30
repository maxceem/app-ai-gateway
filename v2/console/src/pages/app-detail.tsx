import { Fragment, lazy, Suspense, useEffect, useRef, useState } from "react";
import { Link, Navigate, useNavigate, useParams } from "react-router-dom";
import { AlertCircle, ArrowLeft, Ban, CheckCircle2, CircleSlash, Copy, KeyRound, Loader2, Plus, RefreshCw, Trash2 } from "lucide-react";
import { toast } from "sonner";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Textarea } from "@/components/ui/textarea";
import { Switch } from "@/components/ui/switch";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Field } from "@/components/field";
import { FormDialog } from "@/components/form-dialog";
import { GuardedButton } from "@/components/guarded-button";
import { RelativeTime } from "@/components/relative-time";
import { RowAction, RowActions } from "@/components/row-actions";
import { SecretRevealDialog } from "@/components/secret-reveal-dialog";
import { useConsoleSession } from "@/lib/console-session";
import { linkedAccount } from "@/lib/auth-redirect";
import { currentSearch } from "@/lib/tab-account";
import { useSaveApp } from "@/lib/save-app";
import { formatCost, formatNumber } from "@/lib/format";
import { dollarsToNano, nanoToDollarText, nanoToDollars } from "@/lib/money";
import { operationsOf, providerLabel } from "@/lib/providers";
import {
  useApp,
  useFirstCall,
  useAppCheck,
  useAppSnippet,
  useAppJobs,
  JOBS_REFRESH_MS,
  useAppKeys,
  useAppSeenUsers,
  useAppUsers,
  useCreateAppKey,
  useCreateAppKeyInBrowser,
  useDeleteApp,
  useProviders,
  useRevokeAppKey,
  useReadSplitKeys,
  useSplitKeys,
  useSplitKeysSupport,
  useUserAction,
  useValidateApp,
  useSelectAccount,
} from "@/lib/queries";
import type { App, AppConfig, AppSnippetExample, JobSummary } from "@/lib/types";
import { ApiError, call } from "@/lib/api";
import { useQuery } from "@tanstack/react-query";
import { splitKeysActive, UNSUPPORTED_BROWSER, type SplitKeys } from "@/lib/split-keys";
import { IosSharesTab } from "@/pages/app-shares";
import { cn } from "@/lib/utils";
import { appKind } from "@/pages/apps";
import { SignInTab } from "@/pages/app-auth";
import { AppNotices } from "@/components/app-notices";
import { LeaveGuard } from "@/components/leave-guard";
import { ErrorsTab } from "@/pages/app-errors";
import { EndpointsTab, RewritesTab } from "@/pages/app-models";
import { CONVERSATION_RETENTION_DAYS } from "@contracts/app-config";

/** The Usage tab carries the chart library, so it loads only when opened. */
const UsageTab = lazy(async () => ({ default: (await import("@/pages/app-usage")).UsageTab }));

interface Tab {
  slug: string;
  label: string;
  /** Only for some apps: keys exist only for server apps, iOS shares only for iOS apps with split keys. */
  shown?: (app: App, split: SplitKeys | undefined) => boolean;
}

const TABS: Tab[] = [
  { slug: "overview", label: "Overview" },
  { slug: "usage", label: "Usage" },
  { slug: "errors", label: "Errors" },
  { slug: "sign-in", label: "Sign-in" },
  { slug: "providers", label: "Providers" },
  { slug: "rewrites", label: "Rewrites" },
  { slug: "endpoints", label: "Custom Endpoints" },
  { slug: "limits", label: "Limits" },
  { slug: "users", label: "Users" },
  { slug: "jobs", label: "Jobs" },
  { slug: "keys", label: "Keys", shown: (app) => app.config.authentication.type === "api_key" },
  { slug: "ios-shares", label: "iOS shares", shown: (app, split) => isAppAttest(app) && splitKeysActive(split) },
  { slug: "settings", label: "Settings" },
];

export const DEFAULT_APP_TAB = "overview";

const isAppAttest = (app: App) => app.config.authentication.type === "apple_app_attest";

/**
 * A Keys page link for another account than the tab's. A member is offered
 * to switch this tab to it, as the account menu does, which then shows the
 * app's Keys tab there; anyone else sees nothing of its keys. Membership is
 * read fresh, never taken from the link.
 */
function LinkedAccount({ accountId }: { accountId: string }) {
  const fresh = useQuery({ queryKey: ["linked-account", accountId], queryFn: () => call("getAdminSession"), staleTime: 0, gcTime: 0, retry: false });
  const select = useSelectAccount();
  if (fresh.isPending) return <Skeleton className="h-40 w-full" />;
  // A failed read says nothing about membership: offer to read again, never "not a member".
  if (fresh.isError) {
    return (
      <Alert variant="destructive">
        <AlertCircle />
        <AlertTitle>Could not check this link's account</AlertTitle>
        <AlertDescription className="space-y-2">
          <p>The console could not read your accounts. Try again.</p>
          <Button size="sm" variant="outline" disabled={fresh.isFetching} onClick={() => void fresh.refetch()}>
            Try again
          </Button>
        </AlertDescription>
      </Alert>
    );
  }
  const member = fresh.data.session.accounts.find((entry) => entry.id === accountId);
  if (member === undefined) {
    return (
      <Alert variant="destructive">
        <AlertCircle />
        <AlertTitle>This link is for another account</AlertTitle>
        <AlertDescription>
          The app belongs to an account you are not a member of. Sign in as a member of that account, or ask one of its owners
          or admins to make the key.
        </AlertDescription>
      </Alert>
    );
  }
  return (
    <Alert>
      <AlertCircle />
      <AlertTitle>This link is for {member.name}</AlertTitle>
      <AlertDescription className="space-y-2">
        <p>Switch this tab to that account to see the app's keys.</p>
        {select.isError ? <p>{select.error instanceof Error ? select.error.message : "Could not switch. Try again."}</p> : null}
        <Button size="sm" disabled={select.isPending} onClick={() => select.mutate(accountId)}>
          Switch to {member.name}
        </Button>
      </AlertDescription>
    </Alert>
  );
}

export function AppDetailPage() {
  const { appId = "", tab = DEFAULT_APP_TAB } = useParams();
  const app = useApp(appId);
  // Only an iOS app's page asks: its iOS shares tab exists only with split keys on or moving.
  const split = useSplitKeys(app.data !== undefined && isAppAttest(app.data.app));
  const { account } = useConsoleSession();
  // A Keys page link names its app's account (split keys on); only this page reads it.
  const linked = tab === "keys" ? linkedAccount(currentSearch()) : null;

  if (linked !== null && linked !== account.id) return <LinkedAccount accountId={linked} />;
  if (app.isPending) return <Skeleton className="h-40 w-full" />;
  if (app.isError || !app.data) {
    return (
      <Alert variant="destructive">
        <AlertCircle />
        <AlertTitle>Could not load this app</AlertTitle>
        <AlertDescription>{app.error instanceof Error ? app.error.message : "It may have been deleted."}</AlertDescription>
      </Alert>
    );
  }
  const data = app.data.app;
  // A link straight to the iOS shares waits for the split-key state rather than leaving it.
  if (tab === "ios-shares" && isAppAttest(data) && split.isPending) return <Skeleton className="h-40 w-full" />;
  const tabs = TABS.filter((entry) => entry.shown?.(data, split.data) ?? true);
  const active = tabs.find((entry) => entry.slug === tab);
  if (!active) return <Navigate to={`/apps/${encodeURIComponent(appId)}/${DEFAULT_APP_TAB}`} replace />;

  return (
    <div className="space-y-6">
      <div className="space-y-1">
        <Link to="/apps" className="inline-flex items-center gap-1 text-sm text-muted-foreground hover:text-foreground">
          <ArrowLeft className="size-4" />
          Apps
        </Link>
        <h1 className="text-2xl font-semibold tracking-tight">{data.name}</h1>
        <p className="text-sm text-muted-foreground">
          {appKind(data)} · <span className="font-mono">{data.id}</span>
          {data.status === "disabled" ? " · Off" : null}
        </p>
      </div>

      <nav aria-label="App sections" className="flex gap-1 overflow-x-auto border-b">
        {tabs.map((entry) => (
          <Link
            key={entry.slug}
            to={`/apps/${encodeURIComponent(appId)}/${entry.slug}`}
            aria-current={entry.slug === active.slug ? "page" : undefined}
            className={cn(
              "-mb-px border-b-2 px-3 py-2 text-sm font-medium",
              entry.slug === active.slug
                ? "border-primary text-foreground"
                : "border-transparent text-muted-foreground hover:text-foreground",
            )}
          >
            {entry.label}
          </Link>
        ))}
      </nav>

      <AppNotices app={data} />

      {/* Keyed by the app, so moving straight from one cached app to another starts every
          tab afresh: no page cursor, filter or draft carries over to the wrong app. */}
      <Fragment key={data.id}>
        {active.slug === "overview" ? <OverviewTab app={data} /> : null}
        {active.slug === "usage" ? (
          <Suspense fallback={<Skeleton className="h-40 w-full" />}>
            <UsageTab app={data} />
          </Suspense>
        ) : null}
        {active.slug === "errors" ? <ErrorsTab appId={data.id} /> : null}
        {active.slug === "sign-in" ? <SignInTab app={data} /> : null}
        {active.slug === "providers" ? <ProvidersTab app={data} /> : null}
        {active.slug === "rewrites" ? <RewritesTab app={data} /> : null}
        {active.slug === "endpoints" ? <EndpointsTab app={data} /> : null}
        {active.slug === "limits" ? <LimitsTab app={data} /> : null}
        {active.slug === "users" ? <UsersTab app={data} /> : null}
        {active.slug === "jobs" ? <JobsTab app={data} /> : null}
        {active.slug === "keys" ? <KeysTab app={data} /> : null}
        {active.slug === "ios-shares" && splitKeysActive(split.data) ? <IosSharesTab app={data} split={split.data} /> : null}
        {active.slug === "settings" ? <SettingsTab app={data} /> : null}
      </Fragment>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Overview

/**
 * Whether the app has made a call, v1's first-request check (`useFirstCall`),
 * read once when the page loads. No live check: "Check again" reads it once more.
 */
export function FirstCall({ app }: { app: App }) {
  const first = useFirstCall(app.id);
  const checkAgain = (
    <Button
      variant="ghost"
      size="icon-xs"
      aria-label="Check again"
      title="Check again"
      disabled={first.isFetching}
      onClick={first.refresh}
    >
      <RefreshCw className={cn(first.isFetching && "animate-spin")} />
    </Button>
  );
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-sm">First call</CardTitle>
        <CardDescription>Whether this app has called a provider through the gateway.</CardDescription>
      </CardHeader>
      <CardContent className="text-sm">
        {first.isPending ? (
          <Skeleton className="h-5 w-48" />
        ) : first.isError ? (
          <p className="flex items-center gap-2 text-destructive">
            Could not check for calls.
            {checkAgain}
          </p>
        ) : first.firstDay ? (
          <p className="flex items-center gap-2">
            <CheckCircle2 className="size-4 text-primary" />
            <span>
              {/* A first day from month totals alone is a month, `YYYY-MM`: "in" it, not "on" it. */}
              This app has made calls, {first.isFirst ? "the first" : "one"} {first.firstDay.length === 7 ? "in" : "on"} {first.firstDay}.{" "}
              <Link className="underline" to={`/apps/${encodeURIComponent(app.id)}/usage`}>See usage</Link>.
            </span>
          </p>
        ) : (
          <p className="flex items-center gap-2 text-muted-foreground">
            No calls yet.
            {checkAgain}
          </p>
        )}
      </CardContent>
    </Card>
  );
}

function OverviewTab({ app }: { app: App }) {
  const check = useAppCheck(app.id);
  const base = `${window.location.origin}/v2/apps/${encodeURIComponent(app.id)}/proxy/`;
  return (
    <div className="space-y-4">
      <FirstCall app={app} />
      <Card>
        <CardHeader>
          <CardTitle className="text-sm">Ready to serve</CardTitle>
          <CardDescription>Whether the provider connections this app names are in place.</CardDescription>
        </CardHeader>
        <CardContent className="space-y-3 text-sm">
          {check.isPending ? (
            <Skeleton className="h-5 w-48" />
          ) : check.isError || !check.data ? (
            <p className="text-destructive">Could not check the app.</p>
          ) : (
            <>
              <p className="flex items-center gap-2 font-medium">
                {check.data.ready ? <CheckCircle2 className="size-4 text-primary" /> : <CircleSlash className="size-4 text-muted-foreground" />}
                {check.data.ready ? "Ready" : "Not ready yet"}
              </p>
              {check.data.providers.length === 0 ? (
                <p className="text-muted-foreground">
                  It names no provider yet. <Link className="underline" to={`/apps/${encodeURIComponent(app.id)}/providers`}>Allow one</Link>.
                </p>
              ) : (
                <ul className="space-y-1">
                  {check.data.providers.map((provider) => (
                    <li key={provider.slug}>
                      <span className="font-mono">{provider.slug}</span>:{" "}
                      {provider.status === "active" ? "on" : provider.status === "disabled" ? "turned off" : "removed"}
                    </li>
                  ))}
                </ul>
              )}
              {check.data.limitations.map((line) => (
                <p key={line} className="text-xs text-muted-foreground">{line}</p>
              ))}
            </>
          )}
        </CardContent>
      </Card>
      <FirstRequests app={app} base={base} />
    </div>
  );
}

/**
 * The app's first requests, as the gateway builds them (`getAppSnippet`), so
 * the console and `agw app snippet` always show the same ones.
 */
export function FirstRequests({ app, base }: { app: App; base: string }) {
  const snippet = useAppSnippet(app.id);
  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-sm">First requests</CardTitle>
        <CardDescription>
          Your app sends a provider's own request to <span className="font-mono break-all">{base}&lt;provider slug&gt;/…</span>. These are
          requests it can send today.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4 text-sm">
        {snippet.isPending ? (
          <Skeleton className="h-16 w-full" />
        ) : snippet.isError || !snippet.data ? (
          <p className="text-destructive">Could not load the example requests.</p>
        ) : (
          <>
            {snippet.data.examples.map((example) => (
              <SnippetExample key={`${example.provider ?? ""}/${example.endpoint ?? ""}/${example.style ?? example.operation}`} example={example} />
            ))}
            {snippet.data.notes.map((note) => (
              <p key={note} className="text-xs break-words text-muted-foreground">{note}</p>
            ))}
          </>
        )}
      </CardContent>
    </Card>
  );
}

function SnippetExample({ example }: { example: AppSnippetExample }) {
  // The gateway's own text: curl for an app called with a key, the whole request for an iOS app.
  const kind = example.style ?? example.operation;
  const title = example.endpoint !== undefined ? `Custom Endpoint ${example.endpoint}` : example.provider ?? "";
  return (
    <CommandBlock
      label={`${title} ${kind}`}
      text={example.text}
      caveat={example.caveat}
      heading={
        <>
          <span className="font-mono">{title}</span> · {kind}
          {example.model === null ? null : (
            <>
              {" "}· <span className="font-mono">{example.model}</span>
            </>
          )}
        </>
      }
    />
  );
}

/** A command or request to copy, as the gateway wrote it, with its heading. */
function CommandBlock({ label, text, heading, caveat }: { label: string; text: string; heading?: React.ReactNode; caveat?: string | undefined }) {
  const copy = async () => {
    try {
      await navigator.clipboard.writeText(text);
      toast.success("Copied");
    } catch {
      toast.error("Could not copy. Select the text and copy it manually.");
    }
  };
  return (
    <section aria-label={label} className="space-y-1">
      <div className="flex items-center justify-between gap-2">
        <p className="text-xs">{heading ?? label}</p>
        <Button type="button" variant="ghost" size="icon-xs" aria-label={`Copy: ${label}`} title="Copy" onClick={() => void copy()}>
          <Copy />
        </Button>
      </div>
      {/* Plain text beside the command, never part of what is copied. */}
      {caveat === undefined ? null : <p className="text-xs text-muted-foreground">{caveat}</p>}
      <pre className="overflow-x-auto rounded-md bg-muted p-3 font-mono text-xs whitespace-pre">{text}</pre>
    </section>
  );
}

// ---------------------------------------------------------------------------
// Providers: which connections, operations and models the app may use

interface RoutingDraft {
  allowed: boolean;
  operations: string[];
  models: string;
  maxOutputTokens: string;
}

type ProviderRouting = AppConfig["routing"]["providers"][string];

function draftOf(routing: ProviderRouting | undefined): RoutingDraft {
  return {
    allowed: routing !== undefined,
    operations: routing?.operations ?? [],
    models: routing?.models?.join(", ") ?? "",
    maxOutputTokens: routing?.max_output_tokens === undefined ? "" : String(routing.max_output_tokens),
  };
}

/** The routing entry a draft saves as, or null for a connection the app does not use. */
export function routingOf(draft: RoutingDraft): ProviderRouting | null {
  if (!draft.allowed) return null;
  const models = draft.models.split(",").map((model) => model.trim()).filter(Boolean);
  const max = draft.maxOutputTokens.trim();
  return {
    operations: draft.operations,
    ...(models.length > 0 ? { models: [...new Set(models)] } : {}),
    ...(max ? { max_output_tokens: Number(max) } : {}),
  };
}

function ProvidersTab({ app }: { app: App }) {
  const providers = useProviders();
  const { save, pending } = useSaveApp(app);
  const routing = app.config.routing.providers;
  const [drafts, setDrafts] = useState<Record<string, RoutingDraft>>({});
  useEffect(() => setDrafts({}), [app.revision]);

  const connections = providers.data?.providers ?? [];
  const known = new Set(connections.map((connection) => connection.slug));
  const removed = Object.keys(routing).filter((slug) => !known.has(slug));
  const draftFor = (slug: string) => drafts[slug] ?? draftOf(routing[slug]);
  const change = (slug: string, next: Partial<RoutingDraft>) =>
    setDrafts((current) => ({ ...current, [slug]: { ...draftFor(slug), ...next } }));
  const dirty = Object.keys(drafts).length > 0;

  const invalid = connections.some((connection) => {
    const draft = draftFor(connection.slug);
    const max = draft.maxOutputTokens.trim();
    return draft.allowed && (draft.operations.length === 0 || (max !== "" && !/^[1-9]\d*$/u.test(max)));
  });

  const submit = async () => {
    const next: Record<string, ProviderRouting> = {};
    // A removed connection's entry stays as it was: the gateway keeps it only unchanged.
    for (const slug of removed) next[slug] = routing[slug]!;
    for (const connection of connections) {
      const entry = routingOf(draftFor(connection.slug));
      if (entry) next[connection.slug] = entry;
    }
    // Only the providers change: the rest of routing, such as model rewrites, is kept.
    if (await save({ config: { ...app.config, routing: { ...app.config.routing, providers: next } } }, "Providers saved")) setDrafts({});
  };

  if (providers.isPending) return <Skeleton className="h-24 w-full" />;
  // Without the list, every allowed connection would look removed.
  if (providers.isError) {
    return (
      <Alert variant="destructive">
        <AlertCircle />
        <AlertTitle>Could not load your providers</AlertTitle>
        <AlertDescription>{providers.error instanceof Error ? providers.error.message : "Try again in a moment."}</AlertDescription>
      </Alert>
    );
  }
  if (connections.length === 0 && removed.length === 0) {
    return (
      <Alert>
        <AlertTitle>No providers yet</AlertTitle>
        <AlertDescription>
          <span>
            Add a provider first, then come back to allow it. <Link className="underline" to="/providers">Go to providers</Link>.
          </span>
        </AlertDescription>
      </Alert>
    );
  }

  return (
    <div className="space-y-4">
      <LeaveGuard dirty={dirty} />
      <p className="text-sm text-muted-foreground">
        The app may call only what is allowed here. Leave models empty to allow every model with a price.
      </p>
      {connections.map((connection) => {
        const draft = draftFor(connection.slug);
        const operations = operationsOf(connection);
        return (
          <Card key={connection.id}>
            <CardContent className="space-y-3">
              <label className="flex items-center gap-2 text-sm font-medium">
                <Checkbox
                  checked={draft.allowed}
                  // Every field is locked while a save runs, so its answer never wipes a later edit.
                  disabled={pending}
                  aria-label={`Allow ${connection.slug}`}
                  onCheckedChange={(checked) =>
                    change(connection.slug, {
                      allowed: checked === true,
                      // The first operation, so a newly allowed connection is valid as it stands.
                      operations: checked === true && draft.operations.length === 0 && operations[0] ? [operations[0].name] : draft.operations,
                    })
                  }
                />
                {connection.name} <span className="font-mono text-xs text-muted-foreground">{connection.slug}</span>
                <span className="text-xs font-normal text-muted-foreground">{providerLabel(connection.type)}</span>
                {connection.status === "disabled" ? <span className="text-xs font-normal text-muted-foreground">(turned off)</span> : null}
              </label>
              {draft.allowed ? (
                <div className="space-y-3 pl-6">
                  <div className="space-y-1">
                    <p className="text-sm">Operations</p>
                    <div className="flex flex-wrap gap-x-4 gap-y-1">
                      {operations.map((operation) => (
                        <label key={operation.name} className="flex items-center gap-1.5 text-sm">
                          <Checkbox
                            checked={draft.operations.includes(operation.name)}
                            disabled={pending}
                            onCheckedChange={(checked) =>
                              change(connection.slug, {
                                operations: checked === true
                                  ? [...draft.operations, operation.name]
                                  : draft.operations.filter((name) => name !== operation.name),
                              })
                            }
                          />
                          <span className="font-mono text-xs">{operation.name}</span>
                          {operation.session ? <span className="text-xs text-muted-foreground">(live session)</span> : null}
                        </label>
                      ))}
                    </div>
                    {draft.operations.length === 0 ? <p className="text-sm text-destructive">Allow at least one operation.</p> : null}
                  </div>
                  <div className="grid gap-3 sm:grid-cols-2">
                    <Field label="Models" htmlFor={`models-${connection.slug}`} hint="Separated by commas. Empty allows every priced model.">
                      <Input
                        id={`models-${connection.slug}`}
                        value={draft.models}
                        disabled={pending}
                        autoComplete="off"
                        onChange={(event) => change(connection.slug, { models: event.target.value })}
                      />
                    </Field>
                    <Field label="Most output tokens" htmlFor={`max-${connection.slug}`} hint="Optional.">
                      <Input
                        id={`max-${connection.slug}`}
                        inputMode="numeric"
                        value={draft.maxOutputTokens}
                        disabled={pending}
                        autoComplete="off"
                        onChange={(event) => change(connection.slug, { maxOutputTokens: event.target.value })}
                      />
                    </Field>
                  </div>
                </div>
              ) : null}
            </CardContent>
          </Card>
        );
      })}
      {removed.map((slug) => (
        <Alert key={slug}>
          <AlertTitle>
            <span className="font-mono">{slug}</span> was removed
          </AlertTitle>
          <AlertDescription>
            Its settings stay as they were. Add a provider with this slug to bring it back.
          </AlertDescription>
        </Alert>
      ))}
      <GuardedButton disabled={!dirty || invalid || pending} onClick={() => void submit()}>
        {pending ? <Loader2 className="size-4 animate-spin" /> : null}
        Save providers
      </GuardedButton>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Limits

interface ScopeDraft {
  perMinute: string;
  perDay: string;
  monthlyDollars: string;
}

type LimitScope = AppConfig["limits"]["per_app"];

function scopeDraft(scope: LimitScope): ScopeDraft {
  return {
    perMinute: scope.requests.per_minute === null ? "" : String(scope.requests.per_minute),
    perDay: scope.requests.per_day === null ? "" : String(scope.requests.per_day),
    monthlyDollars: scope.spending.monthly_nano === null ? "" : nanoToDollarText(scope.spending.monthly_nano),
  };
}

const WHOLE = /^[1-9]\d*$/u;

/** A scope's draft as the config saves it, or null when something in it is not a valid number. */
export function scopeOf(draft: ScopeDraft): { requests: { per_minute: number | null; per_day: number | null }; monthly_nano: number | null } | null {
  const count = (text: string) => (text.trim() === "" ? null : WHOLE.test(text.trim()) ? Number(text.trim()) : undefined);
  const perMinute = count(draft.perMinute);
  const perDay = count(draft.perDay);
  const monthly = draft.monthlyDollars.trim() === "" ? null : dollarsToNano(draft.monthlyDollars);
  if (perMinute === undefined || perDay === undefined || (draft.monthlyDollars.trim() !== "" && monthly === null)) return null;
  return { requests: { per_minute: perMinute, per_day: perDay }, monthly_nano: monthly };
}

const BUDGET_SCOPE_LABELS = {
  install: "Each install",
  user: "Each signed-in user",
  apple_account: "Each Apple Account",
} as const;

function ScopeFields({
  id,
  draft,
  disabled,
  onChange,
}: {
  id: string;
  draft: ScopeDraft;
  disabled?: boolean;
  onChange: (next: Partial<ScopeDraft>) => void;
}) {
  return (
    <div className="grid gap-3 sm:grid-cols-3">
      <Field label="Requests per minute" htmlFor={`${id}-minute`}>
        <Input id={`${id}-minute`} inputMode="numeric" disabled={disabled} value={draft.perMinute} onChange={(event) => onChange({ perMinute: event.target.value })} />
      </Field>
      <Field label="Requests per day" htmlFor={`${id}-day`}>
        <Input id={`${id}-day`} inputMode="numeric" disabled={disabled} value={draft.perDay} onChange={(event) => onChange({ perDay: event.target.value })} />
      </Field>
      <Field label="Monthly budget ($)" htmlFor={`${id}-budget`}>
        <Input id={`${id}-budget`} inputMode="decimal" disabled={disabled} value={draft.monthlyDollars} onChange={(event) => onChange({ monthlyDollars: event.target.value })} />
      </Field>
    </div>
  );
}

function LimitsTab({ app }: { app: App }) {
  const { save, pending } = useSaveApp(app);
  const { limits, authentication } = app.config;
  const [perUser, setPerUser] = useState(() => scopeDraft(limits.per_user));
  const [perApp, setPerApp] = useState(() => scopeDraft(limits.per_app));
  const [budgetScope, setBudgetScope] = useState(limits.per_user.spending.scope ?? "");
  useEffect(() => {
    setPerUser(scopeDraft(limits.per_user));
    setPerApp(scopeDraft(limits.per_app));
    setBudgetScope(limits.per_user.spending.scope ?? "");
  }, [app.revision, limits]);

  const namesUsers = authentication.end_user.source !== "none";
  const scopes = authentication.type === "api_key"
    ? (["user"] as const)
    : authentication.end_user.source === "issuer"
      ? (["install", "user", "apple_account"] as const)
      : (["install", "apple_account"] as const);
  const user = scopeOf(perUser);
  const whole = scopeOf(perApp);
  const limitsDirty =
    JSON.stringify(perUser) !== JSON.stringify(scopeDraft(limits.per_user)) ||
    JSON.stringify(perApp) !== JSON.stringify(scopeDraft(limits.per_app)) ||
    budgetScope !== (limits.per_user.spending.scope ?? "");

  const submit = async () => {
    if (!user || !whole) return;
    // Only what this tab edits is rebuilt: anything else under limits, such as
    // the app's session caps set through the API or agw, is kept as it is.
    const next = {
      ...limits,
      per_user: {
        ...limits.per_user,
        requests: user.requests,
        spending: { monthly_nano: user.monthly_nano, ...(budgetScope ? { scope: budgetScope } : {}) },
      },
      per_app: { ...limits.per_app, requests: whole.requests, spending: { monthly_nano: whole.monthly_nano } },
    };
    await save({ config: { ...app.config, limits: next } }, "Limits saved");
  };

  return (
    <div className="space-y-4">
      <LeaveGuard dirty={limitsDirty} />
      <p className="text-sm text-muted-foreground">Leave a field empty for no limit. Budgets are in dollars a month.</p>
      <Card>
        <CardHeader>
          <CardTitle className="text-sm">For each of the app's users</CardTitle>
          {!namesUsers ? <CardDescription>This app names no end users, so it can only be limited as a whole.</CardDescription> : null}
        </CardHeader>
        <CardContent className="space-y-3">
          <ScopeFields id="per-user" draft={perUser} disabled={!namesUsers || pending} onChange={(next) => setPerUser({ ...perUser, ...next })} />
          {namesUsers ? (
            <Field label="Whose month the budget counts" htmlFor="budget-scope">
              <Select value={budgetScope || "default"} disabled={pending} onValueChange={(value) => setBudgetScope(value === "default" ? "" : value)}>
                <SelectTrigger id="budget-scope" className="w-64">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="default">The default for this app</SelectItem>
                  {scopes.map((scope) => (
                    <SelectItem key={scope} value={scope}>{BUDGET_SCOPE_LABELS[scope]}</SelectItem>
                  ))}
                </SelectContent>
              </Select>
            </Field>
          ) : null}
          {user === null ? <p className="text-sm text-destructive">Use whole numbers for requests, and an amount like 25 or 0.50 for the budget.</p> : null}
        </CardContent>
      </Card>
      <Card>
        <CardHeader>
          <CardTitle className="text-sm">For the whole app</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <ScopeFields id="per-app" draft={perApp} disabled={pending} onChange={(next) => setPerApp({ ...perApp, ...next })} />
          {whole === null ? <p className="text-sm text-destructive">Use whole numbers for requests, and an amount like 25 or 0.50 for the budget.</p> : null}
        </CardContent>
      </Card>
      <GuardedButton disabled={!user || !whole || pending} onClick={() => void submit()}>
        {pending ? <Loader2 className="size-4 animate-spin" /> : null}
        Save limits
      </GuardedButton>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Users

const PAGE = 50;

function UsersTab({ app }: { app: App }) {
  const [search, setSearch] = useState("");
  const [offset, setOffset] = useState(0);
  const users = useAppUsers(app.id, { query: search.trim() || undefined, limit: PAGE, offset });
  const action = useUserAction(app.id);
  const list = users.data?.users ?? [];
  const total = users.data?.total ?? 0;

  const act = async (userId: string, block: boolean) => {
    try {
      await action.mutateAsync({ userId, block });
      toast.success(block ? "User blocked" : "User unblocked");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not change the user");
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <p className="text-sm text-muted-foreground">
          The app's users this month{users.data ? ` (${users.data.month})` : ""}, with what they spent.
        </p>
        <Input
          aria-label="Search users"
          placeholder="Search by user id"
          className="h-8 w-64"
          value={search}
          onChange={(event) => {
            setSearch(event.target.value);
            setOffset(0);
          }}
        />
      </div>
      <Card className="overflow-hidden py-0">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>User</TableHead>
              <TableHead>Status</TableHead>
              <TableHead className="text-right">Requests</TableHead>
              <TableHead className="text-right">Cost</TableHead>
              <TableHead>Last seen</TableHead>
              <TableHead className="text-right">Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {users.isPending ? (
              <TableRow>
                <TableCell colSpan={6}>
                  <Skeleton className="h-5 w-full" />
                </TableCell>
              </TableRow>
            ) : users.isError ? (
              <TableRow>
                <TableCell colSpan={6} className="py-10 text-center text-sm text-destructive">
                  Could not load the users. {users.error instanceof Error ? users.error.message : ""}
                </TableCell>
              </TableRow>
            ) : list.length === 0 ? (
              <TableRow>
                <TableCell colSpan={6} className="py-10 text-center text-sm text-muted-foreground">
                  No users yet.
                </TableCell>
              </TableRow>
            ) : (
              list.map((user) => (
                <TableRow key={user.id}>
                  <TableCell className="max-w-72 font-mono text-xs break-all">{user.id}</TableCell>
                  <TableCell>{user.status === "blocked" ? <span className="text-destructive">Blocked</span> : "Active"}</TableCell>
                  <TableCell className="text-right tabular-nums">{formatNumber(user.usage.charges)}</TableCell>
                  <TableCell className="text-right tabular-nums">{formatCost(nanoToDollars(user.usage.cost_nano))}</TableCell>
                  <TableCell className="text-muted-foreground">{user.last_seen_at ? <RelativeTime value={user.last_seen_at} /> : "—"}</TableCell>
                  <TableCell className="text-right">
                    {/* A user only usage names has no record to block. */}
                    {user.is_virtual ? null : (
                      <RowActions label={user.id}>
                        {user.status === "blocked" ? (
                          <RowAction onSelect={() => void act(user.id, false)}>
                            <CheckCircle2 />
                            Unblock
                          </RowAction>
                        ) : (
                          <RowAction destructive onSelect={() => void act(user.id, true)}>
                            <Ban />
                            Block
                          </RowAction>
                        )}
                      </RowActions>
                    )}
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </Card>
      {total > PAGE ? (
        <div className="flex items-center justify-end gap-2 text-sm">
          <span className="text-muted-foreground">
            {offset + 1}–{Math.min(offset + PAGE, total)} of {total}
          </span>
          <Button size="sm" variant="outline" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))}>
            Previous
          </Button>
          <Button size="sm" variant="outline" disabled={offset + PAGE >= total} onClick={() => setOffset(offset + PAGE)}>
            Next
          </Button>
        </div>
      ) : null}
      <SeenUsers appId={app.id} search={search.trim()} />
    </div>
  );
}

/**
 * User ids only the app's usage names, such as a server app's end-user
 * header: a second list under the users sign-in recorded, paged on its own
 * from a cursor. A page can hold fewer than a full page and still have a next.
 */
function SeenUsers({ appId, search }: { appId: string; search: string }) {
  // The cursor of each page shown so far; the last is the current one.
  const [cursors, setCursors] = useState<(string | undefined)[]>([undefined]);
  const cursor = cursors.at(-1);
  const seen = useAppSeenUsers(appId, { query: search || undefined, limit: PAGE, cursor });
  const list = seen.data?.users ?? [];
  const next = seen.data?.next_cursor ?? null;
  const first = cursors.length === 1;
  useEffect(() => setCursors([undefined]), [search]);
  // Shown once the first page has someone, or a next page, or failed to load (so the failure is
  // seen). A later page keeps the section, with Previous and Next, while it loads and when it fails.
  if (first && !seen.isError && (seen.isPending || (list.length === 0 && next === null))) return null;

  return (
    <section className="space-y-2" aria-label="Also seen in usage">
      <h3 className="text-sm font-medium">Also seen in usage</h3>
      <p className="text-sm text-muted-foreground">User ids the app's requests named that sign-in never recorded, such as an end-user header.</p>
      <Card className="overflow-hidden py-0">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>User</TableHead>
              <TableHead className="text-right">Requests</TableHead>
              <TableHead className="text-right">Cost</TableHead>
              <TableHead>Last seen</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {seen.isPending ? (
              <TableRow>
                <TableCell colSpan={4}>
                  <Skeleton className="h-5 w-full" />
                </TableCell>
              </TableRow>
            ) : seen.isError ? (
              <TableRow>
                <TableCell colSpan={4} className="py-6 text-center text-sm text-destructive">
                  Could not load this page. {seen.error instanceof Error ? seen.error.message : ""}
                </TableCell>
              </TableRow>
            ) : list.length === 0 ? (
              <TableRow>
                <TableCell colSpan={4} className="py-6 text-center text-sm text-muted-foreground">
                  None on this page.
                </TableCell>
              </TableRow>
            ) : (
              list.map((user) => (
                <TableRow key={user.id}>
                  <TableCell className="max-w-72 font-mono text-xs break-all">{user.id}</TableCell>
                  <TableCell className="text-right tabular-nums">{formatNumber(user.usage.charges)}</TableCell>
                  <TableCell className="text-right tabular-nums">{formatCost(nanoToDollars(user.usage.cost_nano))}</TableCell>
                  <TableCell className="text-muted-foreground">{user.last_seen_at ? <RelativeTime value={user.last_seen_at} /> : "—"}</TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </Card>
      {first && next === null ? null : (
        <div className="flex items-center justify-end gap-2 text-sm">
          <Button size="sm" variant="outline" disabled={first} onClick={() => setCursors(cursors.slice(0, -1))}>
            Previous
          </Button>
          <Button size="sm" variant="outline" disabled={next === null} onClick={() => next !== null && setCursors([...cursors, next])}>
            Next
          </Button>
        </div>
      )}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Jobs

/** A job's state, in words. */
const JOB_STATE_TEXT: Record<JobSummary["state"], string> = {
  settled: "Settled",
  checking: "Checking",
  estimate_kept: "Estimate kept",
  gave_up: "Gave up",
};

/** How late a check may run before the Jobs tab calls it overdue (plan section 4.2). */
export const JOB_CHECK_OVERDUE_MS = 5 * 60_000;

/** Whether a job's next check is well past its due time. */
export function jobCheckOverdue(job: Pick<JobSummary, "state" | "next_check_at">, now: number): boolean {
  if (job.state !== "checking" || job.next_check_at === undefined || job.next_check_at === null) return false;
  const due = Date.parse(job.next_check_at);
  return Number.isFinite(due) && now - due > JOB_CHECK_OVERDUE_MS;
}

/** A cost in nano-dollars, or a dash when there is none. */
function jobCost(nano: number | null): string {
  return nano === null ? "—" : formatCost(nanoToDollars(nano));
}

/** The current time, moved on every `everyMs`, so a check that becomes late shows "Overdue" on its own. */
function useNow(everyMs: number): number {
  const [now, setNow] = useState(() => Date.now());
  useEffect(() => {
    const timer = setInterval(() => setNow(Date.now()), everyMs);
    return () => clearInterval(timer);
  }, [everyMs]);
  return now;
}

function JobsTab({ app }: { app: App }) {
  const [offset, setOffset] = useState(0);
  const jobs = useAppJobs(app.id, { limit: PAGE, offset });
  const now = useNow(JOBS_REFRESH_MS);
  const list = jobs.data?.jobs ?? [];
  // The last total seen stays while another page loads or fails, so the pager, and with it the
  // way back to a page already seen, never disappears.
  const [lastTotal, setLastTotal] = useState(0);
  const loadedTotal = jobs.data?.total;
  useEffect(() => {
    if (loadedTotal !== undefined) setLastTotal(loadedTotal);
  }, [loadedTotal]);
  const total = loadedTotal ?? lastTotal;

  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">
        Jobs the app submitted, such as image and video jobs, newest first. Each is charged an estimate when it is submitted, and corrected to what
        the provider billed once its result is read. A cancelled job ends in one of three ways, whether it was cancelled here or at the provider: a
        queued job the provider confirms with no billed units is free; a cancel or failure the provider bills is charged at the job's saved rate
        (by the reported units, or one job for a flat price per job); and if the provider's billed units cannot be read, the estimate stays.
      </p>
      {jobs.isError && jobs.data !== undefined ? (
        // A failed background refresh keeps the last rows and their warnings.
        <p role="status" className="text-sm text-destructive">
          Could not refresh the jobs; showing the last list. {jobs.error instanceof Error ? jobs.error.message : ""}
        </p>
      ) : null}
      <Card className="overflow-hidden py-0">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Model</TableHead>
              <TableHead>State</TableHead>
              <TableHead className="text-right">Estimate</TableHead>
              <TableHead className="text-right">Correction</TableHead>
              <TableHead className="text-right">Total</TableHead>
              <TableHead>Submitted</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {jobs.isPending ? (
              <TableRow>
                <TableCell colSpan={6}>
                  <Skeleton className="h-5 w-full" />
                </TableCell>
              </TableRow>
            ) : jobs.isError && jobs.data === undefined ? (
              <TableRow>
                <TableCell colSpan={6} className="py-10 text-center text-sm text-destructive">
                  Could not load the jobs. {jobs.error instanceof Error ? jobs.error.message : ""}
                </TableCell>
              </TableRow>
            ) : list.length === 0 ? (
              <TableRow>
                <TableCell colSpan={6} className="py-10 text-center text-sm text-muted-foreground">
                  No jobs yet.
                </TableCell>
              </TableRow>
            ) : (
              list.map((job) => (
                <TableRow key={job.id}>
                  <TableCell className="max-w-72 text-xs break-all">
                    <span className="font-mono">{job.model ?? "—"}</span>
                    {job.provider_slug ? <span className="block text-muted-foreground">{job.provider_slug}</span> : null}
                  </TableCell>
                  <TableCell>
                    {JOB_STATE_TEXT[job.state]}
                    {jobCheckOverdue(job, now) ? (
                      <span className="block text-xs text-destructive">Overdue: the check is late</span>
                    ) : job.state === "settled" ? null : (
                      <span className="block text-xs text-muted-foreground">Estimate</span>
                    )}
                  </TableCell>
                  <TableCell className="text-right tabular-nums">{jobCost(job.estimate_nano)}</TableCell>
                  <TableCell className="text-right tabular-nums">{jobCost(job.correction_nano)}</TableCell>
                  <TableCell className="text-right tabular-nums">{jobCost(job.total_nano)}</TableCell>
                  <TableCell className="text-muted-foreground">
                    <RelativeTime value={job.submitted_at} />
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </Card>
      {total > PAGE || offset > 0 ? (
        <div className="flex items-center justify-end gap-2 text-sm">
          <span className="text-muted-foreground">
            {offset + 1}–{Math.min(offset + PAGE, Math.max(total, offset + 1))} of {total}
          </span>
          <Button size="sm" variant="outline" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))}>
            Previous
          </Button>
          <Button
            size="sm"
            variant="outline"
            disabled={jobs.data === undefined || offset + PAGE >= total}
            onClick={() => setOffset(offset + PAGE)}
          >
            Next
          </Button>
        </div>
      ) : null}
    </div>
  );
}

// ---------------------------------------------------------------------------
// Keys (server apps)

function KeysTab({ app }: { app: App }) {
  const keysList = useAppKeys(app.id);
  const create = useCreateAppKey(app.id);
  // With split keys on or moving, the key is made in this browser after the passkey unlocks the account's keys.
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
      toast.error(error instanceof Error ? error.message : "Could not create the key");
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  };

  const confirmRevoke = async () => {
    if (!revoking) return;
    try {
      await revoke.mutateAsync(revoking);
      toast.success("App key revoked");
      setRevoking(null);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not revoke the key");
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex items-center justify-between gap-2">
        <p className="text-sm text-muted-foreground">Your server sends one of these keys with every call.</p>
        <GuardedButton size="sm" reason={unsupported ? "This browser can't use split keys." : undefined} onClick={() => setNaming(true)}>
          <Plus className="size-4" />
          New key
        </GuardedButton>
      </div>
      {unsupported ? (
        <Alert variant="destructive">
          <AlertCircle />
          <AlertTitle>A supported browser is needed</AlertTitle>
          <AlertDescription>{UNSUPPORTED_BROWSER}</AlertDescription>
        </Alert>
      ) : null}
      <Card className="overflow-hidden py-0">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Name</TableHead>
              <TableHead>Key</TableHead>
              <TableHead>Created</TableHead>
              <TableHead>Last used</TableHead>
              <TableHead>Status</TableHead>
              <TableHead className="text-right">Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {keysList.isPending ? (
              <TableRow>
                <TableCell colSpan={6}>
                  <Skeleton className="h-5 w-full" />
                </TableCell>
              </TableRow>
            ) : keysList.isError ? (
              <TableRow>
                <TableCell colSpan={6} className="py-10 text-center text-sm text-destructive">
                  Could not load the keys. {keysList.error instanceof Error ? keysList.error.message : ""}
                </TableCell>
              </TableRow>
            ) : list.length === 0 ? (
              <TableRow>
                <TableCell colSpan={6} className="py-10 text-center text-sm text-muted-foreground">No keys.</TableCell>
              </TableRow>
            ) : (
              list.map((key) => (
                <TableRow key={key.id}>
                  <TableCell className="font-medium">{key.name}</TableCell>
                  <TableCell className="font-mono text-xs text-muted-foreground">{key.key_prefix}…</TableCell>
                  <TableCell className="text-muted-foreground"><RelativeTime value={key.created_at} /></TableCell>
                  <TableCell className="text-muted-foreground">{key.last_used_at ? <RelativeTime value={key.last_used_at} /> : "Never"}</TableCell>
                  <TableCell>{key.status === "active" ? "Active" : <span className="text-muted-foreground">Revoked</span>}</TableCell>
                  <TableCell className="text-right">
                    {key.status === "active" ? (
                      <RowActions label={key.name}>
                        <RowAction destructive onSelect={() => setRevoking(key.id)}>
                          <KeyRound />
                          Revoke key
                        </RowAction>
                      </RowActions>
                    ) : null}
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </Card>

      <FormDialog
        open={naming}
        onOpenChange={setNaming}
        title="Create an app key"
        description={browserMade ? "Your passkey unlocks your keys, and the key is made in this browser." : undefined}
        submitLabel="Create key"
        pending={busy || create.isPending || inBrowser.isPending || split.isPending || (browserMade && supported === undefined)}
        disabled={!name.trim() || unsupported}
        onSubmit={() => void submit()}
      >
        <Field label="Key name" htmlFor="app-key-name">
          <Input id="app-key-name" value={name} maxLength={100} autoFocus autoComplete="off" onChange={(event) => setName(event.target.value)} />
        </Field>
      </FormDialog>

      <SecretRevealDialog
        open={created !== null}
        title="Copy your app key now"
        description={
          browserMade ? (
            <>This is the only time the key is shown. It was made in this browser, and the gateway never saw it.</>
          ) : (
            <>This is the only time the key is shown. The gateway stores only a hash.</>
          )
        }
        label="App key"
        secret={created ?? ""}
        onAcknowledge={() => {
          setCreated(null);
          create.reset();
          inBrowser.reset();
        }}
      />

      <ConfirmDialog
        open={revoking !== null}
        onOpenChange={(open) => {
          if (!open) setRevoking(null);
        }}
        title="Revoke app key"
        description={<p>Calls with this key are refused, usually within a minute. This cannot be undone.</p>}
        confirmLabel="Revoke key"
        destructive
        pending={revoke.isPending}
        onConfirm={() => void confirmRevoke()}
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
/** Whether typed JSON means the same as the stored text, ignoring layout. */
function sameJson(typed: string, stored: string): boolean {
  try {
    return JSON.stringify(JSON.parse(typed), null, 2) === stored;
  } catch {
    return false;
  }
}

// Settings: name, on or off, the whole configuration, and deleting

function SettingsTab({ app }: { app: App }) {
  const navigate = useNavigate();
  const { readOnly } = useConsoleSession();
  const { save, pending } = useSaveApp(app, { keepsEdits: true });
  const validate = useValidateApp(app.id);
  const remove = useDeleteApp();
  const stored = JSON.stringify(app.config, null, 2);
  const [conversationChanged, setConversationChanged] = useState(false);
  const releaseLeave = useRef<(() => void) | null>(null);
  const [name, setName] = useState(app.name);
  const [text, setText] = useState(stored);
  const [deleting, setDeleting] = useState(false);
  // What each draft started from. When the stored value changes, an untouched
  // draft follows it, and so does one that now matches it (such as after its
  // own save). An edited draft is kept, and the page says the saved version
  // changed, so nothing typed is lost and the next save uses the new revision.
  const [nameBase, setNameBase] = useState(app.name);
  const [textBase, setTextBase] = useState(stored);
  const [changedElsewhere, setChangedElsewhere] = useState(false);
  useEffect(() => {
    if (app.name === nameBase) return;
    if (name === nameBase || name.trim() === app.name) setName(app.name);
    else setChangedElsewhere(true);
    setNameBase(app.name);
  }, [app.name, nameBase, name]);
  useEffect(() => {
    if (stored === textBase) return;
    if (text === textBase || sameJson(text, stored)) setText(stored);
    else setChangedElsewhere(true);
    setTextBase(stored);
  }, [stored, textBase, text]);
  // Once both drafts match what is saved, by a save or by discarding, the
  // conflict is over: a later edit starts fresh.
  const draftsSaved = name.trim() === app.name && sameJson(text, stored);
  useEffect(() => {
    if (changedElsewhere && draftsSaved) setChangedElsewhere(false);
  }, [changedElsewhere, draftsSaved]);
  // A saved draft becomes what the gateway stored, defaults filled in, and
  // ends any conflict: comparing the two could differ only by those defaults.
  const saveName = async () => {
    const saved = await save({ name: name.trim() }, "App renamed");
    if (!saved) return;
    setName(saved.name);
    setNameBase(saved.name);
    // The conflict ends only once the configuration draft is saved or
    // discarded too: the `draftsSaved` effect clears it then.
  };
  const saveConfig = async () => {
    const saved = await save({ config: parsed }, "Configuration saved");
    if (!saved) return;
    const text = JSON.stringify(saved.config, null, 2);
    setText(text);
    setTextBase(text);
    // The draft now matches what was stored exactly, so the `draftsSaved`
    // effect ends the conflict once the name draft matches too.
  };
  const discardDrafts = () => {
    setName(app.name);
    setText(stored);
    setChangedElsewhere(false);
  };

  let parsed: unknown = undefined;
  let parseError: string | null = null;
  try {
    parsed = JSON.parse(text);
  } catch (error) {
    parseError = error instanceof Error ? error.message : "Not valid JSON";
  }

  const check = async () => {
    try {
      // The saved name, as Save sends: renaming has its own button.
      await validate.mutateAsync({ name: app.name, config: parsed, status: app.status });
      toast.success("The configuration is valid");
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "The configuration is not valid");
    }
  };

  const confirmDelete = async () => {
    try {
      await remove.mutateAsync(app.id);
      toast.success("App deleted");
      // Nothing is left to save once the app is gone.
      releaseLeave.current?.();
      await navigate("/apps", { replace: true });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not delete the app");
    }
  };

  return (
    <div className="space-y-4">
      <LeaveGuard dirty={!draftsSaved || conversationChanged} releaseRef={releaseLeave} />
      {changedElsewhere && (name.trim() !== app.name || !sameJson(text, stored)) ? (
        <Alert>
          <AlertCircle />
          <AlertTitle>This app was changed since you started editing</AlertTitle>
          <AlertDescription>
            <p>Your unsaved edits are kept below. Saving them replaces the latest saved version.</p>
            <Button type="button" size="sm" variant="outline" className="mt-2" onClick={discardDrafts}>
              Discard my edits
            </Button>
          </AlertDescription>
        </Alert>
      ) : null}

      <Card>
        <CardHeader>
          <CardTitle className="text-sm">Name and status</CardTitle>
        </CardHeader>
        <CardContent className="space-y-3">
          <div className="flex max-w-md items-end gap-2">
            <div className="flex-1 space-y-2">
              <Label htmlFor="app-rename">Name</Label>
              <Input id="app-rename" value={name} maxLength={100} disabled={readOnly || pending} onChange={(event) => setName(event.target.value)} />
            </div>
            <GuardedButton variant="outline" disabled={!name.trim() || name.trim() === app.name || pending} onClick={() => void saveName()}>
              Rename
            </GuardedButton>
          </div>
          <div className="flex items-center gap-3 text-sm">
            <span>{app.status === "active" ? "The app is on and serves calls." : "The app is off: every call is refused."}</span>
            <GuardedButton
              size="sm"
              variant="outline"
              disabled={pending}
              onClick={() => void save({ status: app.status === "active" ? "disabled" : "active" }, app.status === "active" ? "App turned off" : "App turned on")}
            >
              {app.status === "active" ? "Turn off" : "Turn on"}
            </GuardedButton>
          </div>
        </CardContent>
      </Card>

      <ConversationStorage app={app} onChanged={setConversationChanged} />

      <Card>
        <CardHeader>
          <CardTitle className="text-sm">Configuration</CardTitle>
          <CardDescription>
            The whole configuration: sign-in, providers and limits. Checked in full before it is saved.
          </CardDescription>
        </CardHeader>
        <CardContent className="space-y-3">
          <Textarea
            aria-label="Configuration"
            className="min-h-72 font-mono text-xs"
            spellCheck={false}
            value={text}
            // Locked while a save runs, so its answer never overwrites a later edit.
            disabled={readOnly || pending}
            onChange={(event) => setText(event.target.value)}
          />
          {parseError ? <p className="text-sm text-destructive">Not valid JSON: {parseError}</p> : null}
          <div className="flex gap-2">
            <Button type="button" variant="outline" disabled={parseError !== null || validate.isPending || pending} onClick={() => void check()}>
              Check
            </Button>
            <GuardedButton disabled={parseError !== null || pending} onClick={() => void saveConfig()}>
              {pending ? <Loader2 className="size-4 animate-spin" /> : null}
              Save configuration
            </GuardedButton>
          </div>
        </CardContent>
      </Card>

      <Card>
        <CardHeader>
          <CardTitle className="text-sm">Delete this app</CardTitle>
          <CardDescription>Every call it makes is refused, and its keys stop working.</CardDescription>
        </CardHeader>
        <CardContent>
          <GuardedButton variant="destructive" onClick={() => setDeleting(true)}>
            <Trash2 className="size-4" />
            Delete app
          </GuardedButton>
        </CardContent>
      </Card>

      <ConfirmDialog
        open={deleting}
        onOpenChange={setDeleting}
        title="Delete app"
        description={<p>This deletes <span className="font-medium text-foreground">{app.name}</span>. It cannot be undone.</p>}
        confirmLabel="Delete app"
        confirmWord={app.id}
        destructive
        pending={remove.isPending}
        onConfirm={() => void confirmDelete()}
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Conversation history (v1's setting, ported)

const MEDIA_KINDS = [
  ["images", "Images"],
  ["audio", "Audio"],
  ["files", "Files"],
] as const;

type KeptMedia = Record<(typeof MEDIA_KINDS)[number][0], boolean>;

/**
 * Whether the gateway keeps a copy of this app's requests and responses, and
 * for how long. Shown on every deployment, but only switchable on where the
 * deployment has a bucket to keep them in, so one without learns why it is
 * off. A plan that does not include it is refused on save, with the reason.
 * An app storing them can always switch it off.
 */
function ConversationStorage({ app, onChanged }: { app: App; onChanged: (changed: boolean) => void }) {
  const { readOnly, capabilities } = useConsoleSession();
  const { save, pending } = useSaveApp(app);
  const available = capabilities.conversationStorage === true;
  const stored = app.config.conversations;
  const draftOf = () => ({
    store: stored?.store ?? false,
    keep: {
      images: stored?.keep?.images ?? true,
      audio: stored?.keep?.audio ?? true,
      files: stored?.keep?.files ?? true,
    } satisfies KeptMedia,
    days: String(stored?.retention_days ?? CONVERSATION_RETENTION_DAYS.default),
  });
  const [draft, setDraft] = useState(draftOf);
  // Follows the saved setting each time the app is saved.
  useEffect(() => setDraft(draftOf()), [app.revision]);

  const days = Number(draft.days);
  const daysValid = Number.isInteger(days) && days >= CONVERSATION_RETENTION_DAYS.min && days <= CONVERSATION_RETENTION_DAYS.max;
  const saved = draftOf();
  const changed = draft.store !== saved.store || (draft.store && (draft.days !== saved.days || MEDIA_KINDS.some(([kind]) => draft.keep[kind] !== saved.keep[kind])));
  // The Settings tab asks before leaving with this unsaved too: one question for the whole tab.
  useEffect(() => {
    onChanged(changed);
    return () => onChanged(false);
  }, [changed, onChanged]);

  const submit = async () => {
    const conversations = { store: draft.store, keep: draft.keep, retention_days: draft.store ? days : (stored?.retention_days ?? CONVERSATION_RETENTION_DAYS.default) };
    await save({ config: { ...app.config, conversations } }, draft.store ? "Conversation history is on" : "Conversation history is off");
  };

  return (
    <Card>
      <CardHeader>
        <CardTitle className="text-sm">Conversation history</CardTitle>
        <CardDescription>
          {available ? (
            <>
              Keeps a copy of each request and response. Download them with <code>agw app conversations</code>.
            </>
          ) : (
            "Not set up on this deployment: it needs a CONVERSATIONS bucket."
          )}
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-4">
        <div className="flex max-w-md items-center justify-between gap-4">
          <Label htmlFor="conversation-store">Store conversations</Label>
          <Switch
            id="conversation-store"
            checked={draft.store}
            disabled={readOnly || pending || (!available && !draft.store)}
            onCheckedChange={(checked) => setDraft({ ...draft, store: checked })}
          />
        </div>
        {draft.store ? (
          <>
            <Field label="Keep">
              <div className="space-y-2">
                {MEDIA_KINDS.map(([kind, label]) => (
                  <div key={kind} className="flex max-w-64 items-center justify-between gap-4">
                    <span className="text-sm">{label}</span>
                    <Switch
                      aria-label={label}
                      checked={draft.keep[kind]}
                      disabled={readOnly || pending}
                      onCheckedChange={(checked) => setDraft({ ...draft, keep: { ...draft.keep, [kind]: checked } })}
                    />
                  </div>
                ))}
              </div>
              <p className="text-xs text-muted-foreground">Messages are always kept.</p>
            </Field>
            <Field label="Keep for (days)" htmlFor="conversation-retention">
              <Input
                id="conversation-retention"
                type="number"
                inputMode="numeric"
                min={CONVERSATION_RETENTION_DAYS.min}
                max={CONVERSATION_RETENTION_DAYS.max}
                value={draft.days}
                disabled={readOnly || pending}
                className="max-w-32"
                onChange={(event) => setDraft({ ...draft, days: event.target.value })}
              />
              {daysValid ? (
                <p className="text-xs text-muted-foreground">Stored days older than this are deleted once a day.</p>
              ) : (
                <p className="text-sm text-destructive">
                  Use a whole number from {CONVERSATION_RETENTION_DAYS.min} to {CONVERSATION_RETENTION_DAYS.max}.
                </p>
              )}
            </Field>
          </>
        ) : null}
        <GuardedButton disabled={!changed || (draft.store && !daysValid) || pending} onClick={() => void submit()}>
          {pending ? <Loader2 className="size-4 animate-spin" /> : null}
          Save conversation history
        </GuardedButton>
      </CardContent>
    </Card>
  );
}
