import { Fragment, lazy, Suspense, useEffect, useRef, useState } from "react";
import { Link, Navigate, useNavigate, useParams } from "react-router-dom";
import {
  AlertCircle,
  ArrowLeftRight,
  Ban,
  ChartNoAxesColumn,
  Check,
  CheckCircle2,
  ChevronDown,
  CircleSlash,
  Copy,
  Gauge,
  Hourglass,
  KeySquare,
  Loader2,
  Plug,
  Plus,
  RotateCcw,
  Route,
  Search,
  Settings,
  ShieldAlert,
  ShieldCheck,
  Trash2,
  TriangleAlert,
  Users,
  Waypoints,
} from "lucide-react";
import { toast } from "sonner";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Switch } from "@/components/ui/switch";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { hasProviderMark, ProviderIcon } from "@/components/brand-icon";
import { BudgetCell } from "@/components/budget";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { EmptyState, Field, PageHeader, SectionHeader } from "@/components/field";
import { GuardedButton } from "@/components/guarded-button";
import { Hint } from "@/components/hint";
import { PageAction, PageActionProvider } from "@/components/page-action";
import { Problem, ProblemArea, ProblemsShown, useShowAllProblems } from "@/components/problem";
import { MonthPicker } from "@/components/pickers";
import { RelativeTime } from "@/components/relative-time";
import { SaveBar } from "@/components/save-bar";
import { AllOrSelected } from "@/components/all-or-selected";
import { ScopeSwitch } from "@/components/scope-switch";
import { TagsInput } from "@/components/tags-input";
import {
  fieldsOf,
  GoAddProvider,
  LiveTokenNotice,
  PathRowFields,
  pathKey,
  pathsToSave,
  PricesDialog,
  SafeDefaults,
  TrustNotice,
  unreadableValues,
  type FieldSetting,
} from "@/pages/providers";
import { blankRow, emptyPathRow, listedOf, pathRowProblems, pathsOfRows, rowsOfPaths, type PathRow } from "@/lib/path-rows";
import { modelHasPrice, modelKind, suggestedModels } from "@/lib/model-prices";
import { useConsoleSession } from "@/lib/console-session";
import { linkedAccount } from "@/lib/auth-redirect";
import { currentSearch } from "@/lib/tab-account";
import { useSaveApp } from "@/lib/save-app";
import { currentMonth, formatCompact, formatCost, formatNumber, formatRelative } from "@/lib/format";
import { dollarsToNano, nanoToDollarText, nanoToDollars } from "@/lib/money";
import { CAPABILITIES, capabilitiesOf, capabilityOfKind, everythingOf, operationsOf, suggestedPath, type Capability, type ConnectionRoute, type OperationChoice } from "@/lib/providers";
import {
  useApp,
  useAppSnippet,
  useAppJobs,
  JOBS_REFRESH_MS,
  useAppSeenUsers,
  useAppUsers,
  useDeleteApp,
  usePrices,
  useProviders,
  useSplitKeys,
  useUserAction,
  useSelectAccount,
} from "@/lib/queries";
import type { App, AppConfig, AppSnippetExample, EndUser, JobSummary } from "@/lib/types";
import { call } from "@/lib/api";
import { useQuery } from "@tanstack/react-query";
import { keysInBrowser, type SplitKeys } from "@/lib/split-keys";
import { AppKeysTab, appKeyName, appKeysDescription } from "@/pages/app-keys";
import { cn } from "@/lib/utils";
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
  /** For some sections, the label depends on the app: a server app's keys are secret keys, an iOS app's publishable keys. */
  labelFor?: (app: App) => string;
  /** The mark beside the section in the sidebar, as v1 had. */
  icon: typeof ShieldCheck;
  /** The line under the section's title, as v1 had on a few sections; for some, it depends on the app. */
  description?: string | ((app: App) => string);
  /** Only for some apps: an iOS app has app keys only with split keys. */
  shown?: (app: App, split: SplitKeys | undefined) => boolean;
}

/**
 * An app's sections, in v1's names, marks and order: the configuration
 * first, then what it produced, then the record itself. The sidebar lists
 * them while an app is open, as v1's did. Keys come first, for both kinds
 * of app: a server app always has them, and an iOS app only with split keys.
 * Sections v1 did not have sit beside the closest one: Jobs after Usage.
 */
export const APP_TABS: Tab[] = [
  {
    slug: "keys",
    label: "Keys",
    labelFor: (app) => appKeyName(app).title,
    icon: KeySquare,
    description: appKeysDescription,
    shown: (app, split) => !isAppAttest(app) || keysInBrowser(split),
  },
  { slug: "sign-in", label: "Auth policy", icon: ShieldCheck, description: "What the gateway checks before this app's users can call your providers." },
  { slug: "providers", label: "Provider access", icon: Waypoints, description: "The providers this app can call." },
  { slug: "rewrites", label: "Model rewrites", icon: ArrowLeftRight, description: "When the app asks for one model, use another instead." },
  { slug: "endpoints", label: "Custom endpoints", icon: Route, description: "Your custom endpoints that call real provider endpoints underneath." },
  { slug: "limits", label: "Limits", icon: Gauge },
  { slug: "users", label: "Users", icon: Users },
  { slug: "usage", label: "Usage", icon: ChartNoAxesColumn },
  { slug: "jobs", label: "Jobs", icon: Hourglass },
  { slug: "errors", label: "Errors", icon: ShieldAlert },
  { slug: "settings", label: "Settings", icon: Settings },
];

/** The section an app's address opens. An app without it (an iOS app with split keys off) opens its first section. */
export const DEFAULT_APP_TAB = "keys";

/** Slugs that open another section: older addresses, such as an iOS app's former `ios-shares`. */
const TAB_ALIASES: Record<string, string> = { "ios-shares": "keys", auth: "sign-in", "custom-endpoints": "endpoints" };

/** The section a URL's tab segment opens. */
export const appTabFor = (requested: string): string => TAB_ALIASES[requested] ?? requested;

/** The sections this app has. Before the app is read, those every app has. */
export function visibleAppTabs(app: App | undefined, split: SplitKeys | undefined): Tab[] {
  return APP_TABS.filter((entry) => entry.shown === undefined || (app !== undefined && entry.shown(app, split)));
}

/** A section's label for this app. */
export const tabLabel = (tab: Tab, app: App | undefined): string => (app !== undefined && tab.labelFor !== undefined ? tab.labelFor(app) : tab.label);

export const isAppAttest = (app: App) => app.config.authentication.type === "apple_app_attest";

/**
 * A Keys page link for another account than the tab's. A member is offered
 * to switch this tab to it, as the account menu does, which then shows the
 * app's keys there; anyone else sees nothing of its keys. Membership is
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

/**
 * One app. As in v1, the sidebar names it and lists its sections, and the
 * content is headed by the section it shows, in the sidebar's own words.
 */
export function AppDetailPage() {
  const { appId = "", tab: requested = DEFAULT_APP_TAB, section } = useParams();
  const tab = appTabFor(requested);
  const app = useApp(appId);
  // Only an iOS app's page asks: its Publishable keys section exists only with split keys on or moving.
  const split = useSplitKeys(app.data !== undefined && isAppAttest(app.data.app));
  const { account } = useConsoleSession();
  // A Keys page link names its app's account (split keys on); only this page reads it.
  const linked = requested === "keys" ? linkedAccount(currentSearch()) : null;
  // Where a section puts the action that creates its rows, beside the title.
  const [actionSlot, setActionSlot] = useState<HTMLElement | null>(null);

  if (linked !== null && linked !== account.id) return <LinkedAccount accountId={linked} />;
  if (app.isPending) return <Skeleton className="h-40 w-full" />;
  if (app.isError || !app.data) {
    return (
      <Alert variant="destructive">
        <AlertCircle />
        <AlertTitle>Could not load this app</AlertTitle>
        <AlertDescription>
          {app.error instanceof Error ? app.error.message : "It may have been deleted."}
          <Link to="/apps" className="underline underline-offset-4">
            Back to apps
          </Link>
        </AlertDescription>
      </Alert>
    );
  }
  const data = app.data.app;
  // A link straight to an iOS app's keys waits for the split-key state rather than leaving it.
  if (tab === "keys" && isAppAttest(data) && split.isPending) return <Skeleton className="h-40 w-full" />;
  const tabs = visibleAppTabs(data, split.data);
  const active = tabs.find((entry) => entry.slug === tab);
  // A section this app doesn't have, such as an iOS app's keys with split keys off, opens its first one.
  if (!active) return <Navigate to={`/apps/${encodeURIComponent(appId)}/${tabs[0]?.slug ?? "sign-in"}`} replace />;
  // Only Auth policy has parts with their own address (its levels); any other section goes to its own address.
  if (section !== undefined && active.slug !== "sign-in") return <Navigate to={`/apps/${encodeURIComponent(appId)}/${active.slug}`} replace />;
  // Under app_install every user is an install, so the list is named for what its rows are.
  const installsOnly = isAppAttest(data) && data.config.authentication.end_user.source === "app_install";
  const title = active.slug === "users" && installsOnly ? "Installs" : tabLabel(active, data);
  const description = typeof active.description === "function" ? active.description(data) : active.description;

  return (
    // Room at the foot for the bar a section with unsaved changes shows there.
    <div className="space-y-6 pb-24">
      <PageHeader title={title} description={description} action={<div ref={setActionSlot} className="flex items-center gap-2 empty:hidden" />} />

      {/* Not on the keys section, where the keys themselves are in view. */}
      <AppNotices app={data} keysInView={active.slug === "keys"} />

      {/* Keyed by the app, so moving straight from one cached app to another starts every
          tab afresh: no page cursor, filter or draft carries over to the wrong app. */}
      <PageActionProvider value={actionSlot}>
        <Fragment key={data.id}>
          {active.slug === "usage" ? (
            <Suspense fallback={<Skeleton className="h-40 w-full" />}>
              <UsageTab app={data} />
            </Suspense>
          ) : null}
          {active.slug === "keys" ? <AppKeysTab app={data} /> : null}
          {active.slug === "errors" ? <ErrorsTab appId={data.id} /> : null}
          {active.slug === "sign-in" ? <SignInTab app={data} level={section} /> : null}
          {active.slug === "providers" ? <ProvidersTab app={data} /> : null}
          {active.slug === "rewrites" ? <RewritesTab app={data} /> : null}
          {active.slug === "endpoints" ? <EndpointsTab app={data} /> : null}
          {active.slug === "limits" ? <LimitsTab app={data} /> : null}
          {active.slug === "users" ? <UsersTab app={data} installsOnly={installsOnly} /> : null}
          {active.slug === "jobs" ? <JobsTab app={data} /> : null}
          {active.slug === "settings" ? <SettingsTab app={data} /> : null}
        </Fragment>
      </PageActionProvider>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Example requests

/**
 * The example requests and their notes, as the gateway wrote them, for the
 * Getting started panel's code example.
 */
export function SnippetExamples({ appId }: { appId: string }) {
  const snippet = useAppSnippet(appId);
  if (snippet.isPending) return <Skeleton className="h-16 w-full" />;
  if (snippet.isError || !snippet.data) return <p className="text-destructive">Could not load the example requests.</p>;
  return (
    <>
      {snippet.data.examples.map((example) => (
        <SnippetExample key={`${example.provider ?? ""}/${example.endpoint ?? ""}/${example.style ?? example.operation}`} example={example} />
      ))}
      {snippet.data.notes.map((note) => (
        <p key={note} className="text-xs break-words text-muted-foreground">{note}</p>
      ))}
    </>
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
// Providers: which connections the app may use, what for, and which models

interface RoutingDraft {
  /** Switched on, under "Selected providers". "All providers" reaches every one. */
  allowed: boolean;
  /** Everything the provider offers, now and as it grows: no operations named. */
  everything: boolean;
  /** The operations it allows when not everything: whole capabilities, as the boxes tick them. */
  operations: string[];
  models: string[];
  maxOutputTokens: string;
  /** "Selected models" was chosen, though none is typed yet: empty still allows every model. */
  choosingModels?: boolean;
  /** The app's passthrough endpoints on this provider, as rows. Apart from the endpoints above: never part of "all". */
  rows: PathRow[];
  /** Their field settings, by endpoint (`pathKey`). An endpoint with none here is sent without any. */
  fields: Record<string, FieldSetting[]>;
  /** Field values as typed so far, by endpoint and field: saving checks the ones still shown. */
  texts: Record<string, string>;
}

type ProviderRouting = AppConfig["routing"]["providers"][string];
type PassthroughEndpoint = NonNullable<ProviderRouting["passthrough"]>[number];

const NO_LIMITS: Partial<RoutingDraft> = {
  everything: true,
  operations: [],
  models: [],
  maxOutputTokens: "",
  choosingModels: false,
  rows: [],
  fields: {},
  texts: {},
};

export function draftOf(routing: ProviderRouting | undefined): RoutingDraft {
  const passthrough = routing?.passthrough ?? [];
  return {
    allowed: routing !== undefined,
    // Only a route with no list is everything. A list stays a list, even one naming every operation there is now,
    // so an operation the provider adds later is not allowed by it.
    everything: routing?.operations === undefined,
    operations: routing?.operations ?? [],
    models: routing?.models ?? [],
    maxOutputTokens: routing?.max_output_tokens === undefined ? "" : String(routing.max_output_tokens),
    // Keyed by place, so the rows keep their keys while the draft is rebuilt on each render, before the first change.
    rows: rowsOfPaths(passthrough, false).map((row, index) => ({ ...row, key: `saved-${index}` })),
    fields: fieldsOf(passthrough),
    texts: {},
  };
}

const modelsOf = (draft: RoutingDraft) => [...new Set(draft.models.map((model) => model.trim()).filter(Boolean))];

/** Whether a draft lists any passthrough endpoint: blank rows list nothing. */
const listsEndpoints = (draft: RoutingDraft) => draft.rows.some((row) => !blankRow(row));

/** Whether a draft limits its provider at all, or adds to it: what it is for, its models, its output, or passthrough endpoints. */
function limits(draft: RoutingDraft): boolean {
  return !draft.everything || modelsOf(draft).length > 0 || draft.maxOutputTokens.trim() !== "" || listsEndpoints(draft);
}

/**
 * The passthrough endpoints a draft saves, with their field settings: null
 * while a row has a problem. An endpoint with no settings in the draft is
 * sent without any, so a new one gets the provider's safe defaults and a kept
 * one keeps what it has.
 */
function endpointsOf(draft: RoutingDraft): PassthroughEndpoint[] | null {
  const paths = pathsOfRows(draft.rows, false, pathKey);
  return paths === null ? null : pathsToSave(paths.map(({ method, path }): PassthroughEndpoint => ({ method, path })), draft.fields);
}

/**
 * The routing entry a draft saves as. Everything names no operations, so what
 * the provider gains later comes with it. Selected with none ticked names
 * none: the app then reaches only its passthrough endpoints.
 */
export function routingOf(draft: RoutingDraft): ProviderRouting {
  const models = modelsOf(draft);
  const max = draft.maxOutputTokens.trim();
  const passthrough = endpointsOf(draft) ?? [];
  return {
    ...(draft.everything ? {} : { operations: draft.operations }),
    ...(models.length > 0 ? { models } : {}),
    ...(max ? { max_output_tokens: Number(max) } : {}),
    ...(passthrough.length > 0 ? { passthrough } : {}),
  };
}

/** What stops a provider's draft from saving, in words that finish "Check the settings of <slug>: …", or null. */
function draftProblem(draft: RoutingDraft, type: string, saved: ReadonlySet<string>, route: ConnectionRoute): string | null {
  const endpoints = endpointsOf(draft);
  const max = draft.maxOutputTokens.trim();
  if (endpoints === null) return "fix the passthrough endpoints.";
  if (!draft.everything && draft.operations.length === 0 && endpoints.length === 0) return "choose at least one use, or add a passthrough endpoint.";
  if (max !== "" && !/^[1-9]\d*$/u.test(max)) return "use a whole number for max output tokens.";
  if (unreadableValues(type, endpoints, saved, draft.fields, draft.texts, route)) return 'write each value as JSON, such as 60 or "true".';
  return null;
}

/**
 * A draft as it would save, to tell whether it changed anything: a blank
 * row, or a switch flipped and back, changes nothing. A value typed for a
 * field counts as a change, as it may not read yet.
 */
function draftShape(draft: RoutingDraft, switchable: boolean): string {
  // Switched off, nothing else it holds is saved.
  if (switchable && !draft.allowed) return JSON.stringify([false]);
  const problems = pathRowProblems(draft.rows, false, pathKey).filter((problem) => problem !== null);
  // Only text typed for an endpoint still listed counts: a removed row's leaves nothing to save.
  const listed = draft.rows.flatMap((row) => {
    const path = listedOf(row, false);
    return path === null ? [] : [`${pathKey(path)}|`];
  });
  const typed = Object.keys(draft.texts).some((key) => listed.some((prefix) => key.startsWith(prefix)));
  return JSON.stringify([switchable ? draft.allowed : null, routingOf(draft), problems, typed]);
}

/** The capabilities a set of operations covers, in the console's order. */
function chosenCapabilities(names: readonly string[], operations: readonly OperationChoice[]): Capability[] {
  const chosen = new Set(names);
  return capabilitiesOf(operations).filter((capability) =>
    operations.some((operation) => operation.capability === capability && chosen.has(operation.name)),
  );
}

/** The small muted marker on a row whose provider is turned off or gone. */
function RowStateBadge({ state }: { state: "disabled" | "deleted" }) {
  return (
    <Badge variant="outline" className="border-muted-foreground/30 text-[11px] font-normal text-muted-foreground">
      {state}
    </Badge>
  );
}

type ProviderMode = "all" | "selected";

/** One provider's limits, opened under its row. */
function RoutingPanel({
  id,
  slug,
  draft,
  operations,
  suggestions,
  hasPrice,
  kindOf,
  pending,
  off,
  onLockedClick,
  type,
  route,
  saved,
  onChange,
  onAddPrices,
}: {
  id: string;
  slug: string;
  draft: RoutingDraft;
  operations: readonly OperationChoice[];
  /** Models to offer as they are typed: the priced ones. */
  suggestions: readonly string[];
  /** Whether a model has a price; every model does until the price list loads. */
  hasPrice: (model: string) => boolean;
  /** The kind our price list names a model as, such as `text`: none until the list loads, or when it doesn't have the model. */
  kindOf: (model: string) => string | undefined;
  pending: boolean;
  /** The provider is switched off: its settings show, but cannot change until it is on. */
  off: boolean;
  /** A click on the settings while the provider is off: the row points at its switch. */
  onLockedClick: () => void;
  /** The provider's type, for its suggested passthrough endpoints. */
  type: string;
  /** Where the connection sends its requests, which decides which suggested endpoint a path is. */
  route: ConnectionRoute;
  /** The passthrough endpoints saved for this app, by `pathKey`: only a new one gets the suggested safe defaults. */
  saved: ReadonlySet<string>;
  onChange: (next: Partial<RoutingDraft>) => void;
  /** Opens this provider's custom pricing with these models added. */
  onAddPrices: (models: string[]) => void;
}) {
  // Every field is locked while a save runs, so its answer never wipes a later edit.
  const disabled = pending || off;
  const modelMode = draft.models.length > 0 || draft.choosingModels ? "selected" : "all";
  const unpriced = draft.models.filter((model) => !hasPrice(model));
  const capabilities = capabilitiesOf(operations);
  const ticked = new Set(chosenCapabilities(draft.operations, operations));
  const namesOf = (capability: Capability) => operations.filter((operation) => operation.capability === capability).map((operation) => operation.name);
  const max = draft.maxOutputTokens.trim();
  const maxProblem = max !== "" && !/^[1-9]\d*$/u.test(max) ? "Use a whole number." : undefined;
  const select = (capability: Capability) => onChange({ operations: [...new Set([...draft.operations, ...namesOf(capability)])] });
  // Listed models whose use isn't selected: the app could not call them. Only a warning, as the price list may not know every way a model answers.
  const unreachable = draft.everything
    ? []
    : capabilities.flatMap((capability) => {
        if (ticked.has(capability)) return [];
        const models = draft.models.filter((model) => capabilityOfKind(kindOf(model), capabilities) === capability);
        return models.length > 0 ? [{ capability, models }] : [];
      });
  // Sections sit well apart and each heading stays close to its own field, so each section reads as one setting.
  return (
    <div id={id} className="relative space-y-8 border-t bg-muted/30 px-6 py-5">
      {off ? (
        <>
          <p className="sr-only">Switch {slug} on to change these settings.</p>
          {/* Over the locked fields, which take no clicks of their own: a click here points at the switch instead. */}
          <div aria-hidden className="absolute inset-0 z-10 cursor-not-allowed" onClick={onLockedClick} />
        </>
      ) : null}
      <div className="space-y-3">
        <div className="space-y-3">
          <Label id={`uses-mode-${slug}-label`} className="w-fit">Endpoints this app can call</Label>
          <AllOrSelected
            id={`uses-mode-${slug}`}
            labelledBy={`uses-mode-${slug}-label`}
            allLabel="All supported endpoints"
            someLabel="Selected endpoints"
            all={draft.everything}
            disabled={disabled}
            onChange={(all) =>
              onChange(
                all
                  ? { everything: true }
                  // Choosing starts from what it allowed: everything, unless it had a choice already.
                  : { everything: false, operations: draft.everything || draft.operations.length === 0 ? everythingOf(operations, true) : draft.operations },
              )
            }
          />
        </div>
        {draft.everything ? (
          capabilities.includes("agents") && modelMode === "all" ? (
            <p className="text-xs text-muted-foreground">Voice agents are left out until you list their agent ids under Models.</p>
          ) : null
        ) : (
          // Its problem shows once the person has left the uses (see `Problem`).
          <ProblemArea className="space-y-2">
            {/* In a box like the models field, so the uses read as the part "Selected endpoints" opens, not more choices beside it. */}
            <div className="flex flex-wrap gap-x-5 gap-y-2.5 rounded-md border bg-background px-3 py-2.5 shadow-xs dark:bg-input/30">
              {capabilities.map((capability) => {
                // The real requests each choice allows, shown on hover: older path forms kept for v1 apps are left out.
                const endpoints = [
                  ...new Set(operations.filter((operation) => operation.capability === capability && !operation.alias).flatMap((operation) => operation.endpoints)),
                ];
                return (
                  <Hint
                    key={capability}
                    description={endpoints.join(", ")}
                    content={
                      <ul className="space-y-0.5 font-mono text-[11px]">
                        {endpoints.map((endpoint) => (
                          <li key={endpoint}>{endpoint}</li>
                        ))}
                      </ul>
                    }
                  >
                    <label className="flex items-center gap-2 text-sm">
                      <Checkbox
                        checked={ticked.has(capability)}
                        disabled={disabled}
                        onCheckedChange={(checked) => {
                          const names = new Set(namesOf(capability));
                          if (checked === true) select(capability);
                          else onChange({ operations: draft.operations.filter((name) => !names.has(name)) });
                        }}
                      />
                      {CAPABILITIES[capability]}
                    </label>
                  </Hint>
                );
              })}
            </div>
            {ticked.size === 0 && listsEndpoints(draft) ? <p className="text-xs text-muted-foreground">Only the passthrough endpoints below.</p> : null}
            <Problem>{ticked.size === 0 && !listsEndpoints(draft) ? "Choose at least one, or add a passthrough endpoint." : undefined}</Problem>
            {ticked.has("agents") && modelMode === "all" ? (
              <p className="text-xs text-muted-foreground">Voice agents need their agent ids listed under Models.</p>
            ) : null}
          </ProblemArea>
        )}
      </div>
      <div className="space-y-3">
        <div className="space-y-3">
          <Label id={`models-mode-${slug}-label`} className="w-fit">Models this provider serves</Label>
          <AllOrSelected
            id={`models-mode-${slug}`}
            labelledBy={`models-mode-${slug}-label`}
            allLabel="All models"
            someLabel="Selected models"
            all={modelMode === "all"}
            disabled={disabled}
            onChange={(all) => onChange(all ? { models: [], choosingModels: false } : { choosingModels: true })}
          />
        </div>
        {modelMode === "selected" ? (
          // The choice above already says these are the models, so the field needs no label of its own.
          <div className="space-y-2">
            <TagsInput
              id={`models-${slug}`}
              aria-label="Models"
              aria-describedby={
                [unpriced.length > 0 ? `models-unpriced-${slug}` : null, unreachable.length > 0 ? `models-unreachable-${slug}` : null].filter(Boolean).join(" ") || undefined
              }
              values={draft.models}
              // A model name never has a space or a comma, so either one ends it.
              delimiter={/[\s,]+/u}
              placeholder="Type a model and press Enter"
              suggestions={suggestions}
              flagged={(model) => !hasPrice(model)}
              flaggedTitle="No price for this model yet"
              disabled={disabled}
              onChange={(models) => onChange({ models })}
            />
            {unpriced.length > 0 ? (
              <div id={`models-unpriced-${slug}`} className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-amber-800 dark:text-amber-300">
                <span className="flex items-center gap-1.5">
                  <TriangleAlert className="size-3.5 shrink-0" />
                  {unpriced.length === 1 ? `${unpriced[0]} has no price yet.` : `${unpriced.join(", ")} have no price yet.`} The app can be saved once{" "}
                  {unpriced.length === 1 ? "it has one" : "they have one"}.
                </span>
                <Button type="button" variant="link" size="sm" className="h-auto p-0 text-xs" disabled={disabled} onClick={() => onAddPrices(unpriced)}>
                  Add a price
                </Button>
              </div>
            ) : null}
            {unreachable.length > 0 ? (
              <div id={`models-unreachable-${slug}`} className="space-y-1">
                {unreachable.map(({ capability, models }) => (
                  <div key={capability} className="flex flex-wrap items-center gap-x-3 gap-y-1 text-xs text-amber-800 dark:text-amber-300">
                    <span className="flex items-center gap-1.5">
                      <TriangleAlert className="size-3.5 shrink-0" />
                      {models.map((model) => `"${model}"`).join(", ")} {models.length === 1 ? "needs" : "need"} "{CAPABILITIES[capability]}" endpoint selected.
                    </span>
                    <Button type="button" variant="link" size="sm" className="h-auto p-0 text-xs" disabled={disabled} onClick={() => select(capability)}>
                      Select "{CAPABILITIES[capability]}"
                    </Button>
                  </div>
                ))}
              </div>
            ) : null}
          </div>
        ) : null}
      </div>
      <Field label="Max output tokens" htmlFor={`max-${slug}`}>
        <Input
          id={`max-${slug}`}
          inputMode="numeric"
          className="max-w-[200px] bg-background"
          value={draft.maxOutputTokens}
          placeholder="No cap"
          disabled={disabled}
          autoComplete="off"
          aria-invalid={maxProblem !== undefined || undefined}
          onChange={(event) => onChange({ maxOutputTokens: event.target.value })}
        />
        <Problem>{maxProblem}</Problem>
      </Field>
      <PassthroughEndpoints slug={slug} draft={draft} type={type} route={route} saved={saved} disabled={disabled} onChange={onChange} />
      {/* Back to all endpoints, all models and no output cap: what a provider has before it is customized. */}
      {limits(draft) ? (
        <div className="flex justify-end">
          <Button type="button" variant="ghost" size="sm" className="-mr-2 text-muted-foreground" disabled={disabled} onClick={() => onChange(NO_LIMITS)}>
            <RotateCcw />
            Reset to defaults
          </Button>
        </div>
      ) : null}
    </div>
  );
}

/**
 * The app's own passthrough endpoints on one provider: endpoints the gateway
 * doesn't support, sent to the provider as they are. Apart from "All
 * supported endpoints" and "Selected endpoints": the app reaches one only by
 * listing it here. Saved with the app.
 */
function PassthroughEndpoints({
  slug,
  draft,
  type,
  route,
  saved,
  disabled,
  onChange,
}: {
  slug: string;
  draft: RoutingDraft;
  type: string;
  route: ConnectionRoute;
  saved: ReadonlySet<string>;
  disabled: boolean;
  onChange: (next: Partial<RoutingDraft>) => void;
}) {
  const problems = pathRowProblems(draft.rows, false, pathKey);
  const setRow = (index: number, change: Partial<PathRow>) =>
    onChange({ rows: draft.rows.map((row, at) => (at === index ? { ...row, ...change } : row)) });
  const anyTokens = draft.rows.some((row) => {
    const path = listedOf(row, false);
    return path !== null && suggestedPath(type, path.method, path.path, route)?.liveToken === true;
  });
  return (
    <div className="space-y-3">
      <div className="space-y-1">
        <p id={`passthrough-${slug}`} className="text-sm leading-none font-medium">
          Passthrough endpoints
        </p>
        <p className="text-xs text-muted-foreground">Endpoints the gateway doesn't support. Sent to the provider as they are.</p>
      </div>
      <fieldset className="space-y-3" disabled={disabled} aria-labelledby={`passthrough-${slug}`}>
        {draft.rows.map((row, index) => {
          const path = listedOf(row, false);
          return (
            <PathRowFields
              key={row.key}
              row={row}
              custom={false}
              problem={problems[index] ?? null}
              onChange={(change) => setRow(index, change)}
              onRemove={() => onChange({ rows: draft.rows.filter((_, at) => at !== index) })}
            >
              {path !== null ? (
                <SafeDefaults
                  type={type}
                  route={route}
                  path={path}
                  isNew={!saved.has(pathKey(path))}
                  fields={draft.fields[pathKey(path)]}
                  onChange={(next) => onChange({ fields: { ...draft.fields, [pathKey(path)]: next } })}
                  textOf={(key) => draft.texts[key]}
                  onText={(key, typed) => onChange({ texts: { ...draft.texts, [key]: typed } })}
                />
              ) : null}
            </PathRowFields>
          );
        })}
        <Button type="button" variant="outline" size="sm" className="bg-background" onClick={() => onChange({ rows: [...draft.rows, emptyPathRow()] })}>
          <Plus className="size-4" />
          Add endpoint
        </Button>
      </fieldset>
      {draft.rows.length > 0 ? <TrustNotice kind="passthrough" /> : null}
      {anyTokens ? <LiveTokenNotice /> : null}
    </div>
  );
}

/**
 * Which providers the app may call, as v1's Provider access: all of them, now
 * and later, or the ones switched on here. Any provider can be opened to limit
 * it: what the app may use it for, in plain capabilities that each stand for
 * every operation doing it, which models, and how much output. A row with
 * limits of its own is marked, so under "All providers" the exceptions stand
 * out.
 */
function ProvidersTab({ app }: { app: App }) {
  const providers = useProviders();
  const prices = usePrices();
  // Until the price list loads, or if it cannot, nothing is flagged: the save check still judges every model.
  const priceList = prices.data?.prices;
  // The provider whose custom pricing is open, with the models to add to it.
  const [pricing, setPricing] = useState<{ id: string; models: string[] } | null>(null);
  const { save, pending } = useSaveApp(app);
  const routing = app.config.routing.providers;
  const storedMode: ProviderMode = app.config.routing.all_providers === true ? "all" : "selected";
  const [drafts, setDrafts] = useState<Record<string, RoutingDraft>>({});
  const [modeDraft, setModeDraft] = useState<ProviderMode | null>(null);
  // Settings left for deleted providers that the next save drops.
  const [dropped, setDropped] = useState<ReadonlySet<string>>(new Set());
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  // The provider whose switch says, for a moment, to switch it on: after a click on its locked settings.
  const [nudged, setNudged] = useState<string | null>(null);
  useEffect(() => {
    if (nudged === null) return;
    const timer = setTimeout(() => setNudged(null), 2500);
    return () => clearTimeout(timer);
  }, [nudged]);
  useEffect(() => {
    setDrafts({});
    setModeDraft(null);
    setDropped(new Set());
  }, [app.revision]);

  const connections = providers.data?.providers ?? [];
  const known = new Set(connections.map((connection) => connection.slug));
  const removed = Object.keys(routing).filter((slug) => !known.has(slug));
  const leftovers = removed.filter((slug) => !dropped.has(slug));
  const choices = Object.fromEntries(connections.map((connection) => [connection.slug, operationsOf(connection)]));
  const mode = modeDraft ?? storedMode;
  const draftFor = (slug: string) => drafts[slug] ?? draftOf(routing[slug]);
  // From the latest drafts, so two changes made in one event both stay.
  const change = (slug: string, next: Partial<RoutingDraft>) =>
    setDrafts((current) => ({ ...current, [slug]: { ...(current[slug] ?? draftOf(routing[slug])), ...next } }));
  const reaches = (draft: RoutingDraft) => mode === "all" || draft.allowed;
  const savedEndpoints = (slug: string) => new Set((routing[slug]?.passthrough ?? []).map(pathKey));
  // Save is offered only when a draft would save something else than what is stored.
  const dirty =
    mode !== storedMode ||
    dropped.size > 0 ||
    Object.entries(drafts).some(([slug, draft]) => draftShape(draft, mode === "selected") !== draftShape(draftOf(routing[slug]), mode === "selected"));

  const setMode = (next: ProviderMode) => {
    setModeDraft(next === storedMode ? null : next);
    // Selecting starts from what "all" allowed: every provider switched on, with its limits.
    if (next === "selected" && storedMode === "all") {
      setDrafts(Object.fromEntries(connections.map((connection) => [connection.slug, { ...draftFor(connection.slug), allowed: true }])));
    }
  };

  const problemsOf = connections.flatMap((connection) => {
    const draft = draftFor(connection.slug);
    const problem = reaches(draft) ? draftProblem(draft, connection.type, savedEndpoints(connection.slug), connection) : null;
    return problem === null ? [] : [{ slug: connection.slug, text: `Check the settings of ${connection.slug}: ${problem}` }];
  });
  // A try to save with problems shows every one of them, opens each provider that has one, and names the first.
  const shown = useShowAllProblems();
  const showProblems = () => {
    shown.showAll();
    setExpanded((current) => ({ ...current, ...Object.fromEntries(problemsOf.map(({ slug }) => [slug, true])) }));
    toast.error(problemsOf[0]!.text);
  };

  const submit = async () => {
    const next: Record<string, ProviderRouting> = {};
    // A deleted provider's entry stays as it was, or goes: the gateway keeps it only unchanged.
    for (const slug of leftovers) next[slug] = routing[slug]!;
    for (const connection of connections) {
      const draft = drafts[connection.slug];
      // Untouched, an entry stays exactly as stored.
      if (draft === undefined) {
        if (routing[connection.slug] !== undefined && (mode === "selected" || limits(draftFor(connection.slug)))) next[connection.slug] = routing[connection.slug]!;
        continue;
      }
      // Under "All providers", only a provider with limits needs an entry.
      if (mode === "all" ? limits(draft) : draft.allowed) next[connection.slug] = routingOf(draft);
    }
    const { all_providers: _, ...rest } = app.config.routing;
    // Only the providers change: the rest of routing, such as model rewrites, is kept.
    const saved = await save(
      { config: { ...app.config, routing: { ...rest, ...(mode === "all" ? { all_providers: true } : {}), providers: next } } },
      "Providers saved",
    );
    if (saved) {
      setDrafts({});
      setModeDraft(null);
      setDropped(new Set());
      shown.hideAll();
    }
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


  return (
    <ProblemsShown all={shown.all}>
    <div className="space-y-4">
      <LeaveGuard dirty={dirty} />
      {/* Beside the section's title. Providers are shared by all your apps, so it goes to the Providers page to add one. */}
      <PageAction>
        <GoAddProvider />
      </PageAction>
      {/* The section's subtitle asks the question, so the switch needs no label of its own. */}
      <div className="flex justify-center pb-2">
        <ScopeSwitch
          id="provider-access-mode"
          size="lg"
          aria-label="All providers"
          allLabel="All providers"
          someLabel="Selected providers"
          all={mode === "all"}
          disabled={pending}
          onChange={(all) => setMode(all ? "all" : "selected")}
        />
      </div>
      <Card className="gap-0 py-0">
        <CardContent className="px-0">
          {connections.length === 0 && leftovers.length === 0 ? (
            <div className="px-6 py-5">
              <EmptyState>
                {mode === "all"
                  ? "No providers yet. Add one and this app can use it right away."
                  : "No providers yet. Add one, then switch it on for this app."}
              </EmptyState>
            </div>
          ) : (
            <ul className="divide-y">
              {connections.map((connection) => {
                const operations = choices[connection.slug]!;
                const draft = draftFor(connection.slug);
                const on = reaches(draft);
                const customized = on && limits(draft);
                // A provider that is off still opens, to show its settings read-only.
                const open = expanded[connection.slug] ?? false;
                const panelId = `routing-${connection.slug}`;
                const toggle = () => setExpanded((current) => ({ ...current, [connection.slug]: !open }));
                return (
                  <li key={connection.id}>
                    {/* The whole header opens the settings for a mouse; the chevron button stays the way in for a keyboard or screen reader.
                        A click on the switch or the chevron is theirs alone. */}
                    <div
                      className="relative flex cursor-pointer items-center gap-3 px-6 py-3 transition-colors hover:bg-muted/50"
                      onClick={(event) => {
                        if (!(event.target as HTMLElement).closest("button")) toggle();
                      }}
                    >
                      {/* A quiet mark for a provider with settings of its own for this app, explained on hover. */}
                      {customized ? (
                        <Hint content="This provider has custom settings for this app.">
                          <span role="img" aria-label="Custom settings" className="absolute top-1.5 left-1.5 flex size-4 items-center justify-center">
                            <span className="size-1.5 rounded-full bg-muted-foreground/60" />
                          </span>
                        </Hint>
                      ) : null}
                      <span
                        className={cn(
                          "flex size-7 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground",
                          !on && "opacity-60",
                        )}
                      >
                        {/* A provider type v1 had no mark for gets the Providers page's own glyph. */}
                        {hasProviderMark(connection.type) ? <ProviderIcon type={connection.type} className="size-4" /> : <Plug className="size-4" />}
                      </span>
                      <div className={cn("min-w-0 flex-1", !on && "opacity-60")}>
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                          <span className="text-sm font-medium">{connection.name}</span>
                          {/* The slug alone; the address the app calls it at shows on hover. */}
                          <Hint content={`${window.location.origin}/v2/apps/${app.id}/proxy/${connection.slug}/`}>
                            <span className="font-mono text-xs text-muted-foreground">{connection.slug}</span>
                          </Hint>
                          {connection.status === "disabled" ? <RowStateBadge state="disabled" /> : null}
                        </div>
                      </div>
                      {/* Under "All providers" every provider is on, so there is nothing to switch. */}
                      {mode === "selected" ? (
                        <Tooltip open={nudged === connection.slug && !on}>
                          {/* On a wrapper: the trigger sets its own `data-state`, which would replace the switch's checked state and its colors. */}
                          <TooltipTrigger asChild>
                            <span className="inline-flex">
                              <Switch
                                aria-label={`Enable ${connection.slug}`}
                                checked={draft.allowed}
                                // Every field is locked while a save runs, so its answer never wipes a later edit.
                                disabled={pending}
                                onCheckedChange={(checked) => change(connection.slug, { allowed: checked })}
                              />
                            </span>
                          </TooltipTrigger>
                          <TooltipContent>Switch {connection.slug} on to change these settings.</TooltipContent>
                        </Tooltip>
                      ) : null}
                      <Button
                        variant="ghost"
                        size="icon"
                        className="size-8"
                        aria-label={`Limits for ${connection.slug}`}
                        aria-expanded={open}
                        aria-controls={panelId}
                        onClick={toggle}
                      >
                        <ChevronDown className={cn("size-4 transition-transform", open && "rotate-180")} />
                      </Button>
                    </div>
                    {open ? (
                      <RoutingPanel
                        id={panelId}
                        slug={connection.slug}
                        draft={draft}
                        operations={operations}
                        suggestions={priceList ? suggestedModels(connection, priceList) : []}
                        hasPrice={(model) => priceList === undefined || modelHasPrice(connection, model, priceList)}
                        kindOf={(model) => (priceList ? modelKind(connection, model, priceList) : undefined)}
                        pending={pending}
                        off={!on}
                        onLockedClick={() => setNudged(connection.slug)}
                        type={connection.type}
                        route={connection}
                        saved={savedEndpoints(connection.slug)}
                        onChange={(next) => change(connection.slug, next)}
                        onAddPrices={(models) => setPricing({ id: connection.id, models })}
                      />
                    ) : null}
                  </li>
                );
              })}
              {leftovers.map((slug) => {
                const open = expanded[slug] ?? false;
                const panelId = `routing-${slug}`;
                const toggle = () => setExpanded((current) => ({ ...current, [slug]: !open }));
                return (
                  <li key={slug}>
                    {/* Opens as every other row does: from anywhere on it, or by the chevron. */}
                    <div
                      className="flex cursor-pointer items-center gap-3 px-6 py-3 transition-colors hover:bg-muted/50"
                      onClick={(event) => {
                        if (!(event.target as HTMLElement).closest("button")) toggle();
                      }}
                    >
                      <span className="flex size-7 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
                        <CircleSlash className="size-4" />
                      </span>
                      <div className="flex min-w-0 flex-1 flex-wrap items-center gap-x-2 gap-y-1">
                        <span className="font-mono text-sm font-medium">{slug}</span>
                        <RowStateBadge state="deleted" />
                      </div>
                      <Button
                        variant="ghost"
                        size="icon"
                        className="size-8"
                        aria-label={`Settings for ${slug}`}
                        aria-expanded={open}
                        aria-controls={panelId}
                        onClick={toggle}
                      >
                        <ChevronDown className={cn("size-4 transition-transform", open && "rotate-180")} />
                      </Button>
                    </div>
                    {open ? (
                      <div id={panelId} className="space-y-3 border-t bg-muted/30 px-6 py-5">
                        <p className="text-sm text-muted-foreground">
                          No provider has this slug any more, but this app still keeps its settings. Add a provider with this slug to bring it back, or
                          delete its settings from this app.
                        </p>
                        <Button
                          type="button"
                          variant="destructive"
                          size="sm"
                          disabled={pending}
                          onClick={() => setDropped((current) => new Set([...current, slug]))}
                        >
                          <Trash2 className="size-4" />
                          Delete settings for {slug}
                        </Button>
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}
        </CardContent>
      </Card>
      <SaveBar
        dirty={dirty}
        pending={pending}
        name={app.name}
        invalid={problemsOf.length > 0}
        onShowProblems={showProblems}
        onSave={() => void submit()}
        onDiscard={() => {
          setDrafts({});
          setModeDraft(null);
          setDropped(new Set());
          shown.hideAll();
        }}
      />
      {/* A price is the provider's, not the app's: it saves on its own, and every app calling the provider uses it. */}
      <PricesDialog
        key={pricing ? `prices-${pricing.id}-${pricing.models.join(",")}` : "prices-none"}
        provider={pricing ? (connections.find((connection) => connection.id === pricing.id) ?? null) : null}
        addModels={pricing?.models}
        onClose={() => setPricing(null)}
      />
    </div>
    </ProblemsShown>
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

/**
 * Whose month a budget is, as the hint under it finishes "per … per month".
 * On an iOS app `user` is always a signed-in person; a server app's user is
 * whoever its server names, so there it stays plain.
 */
const BUDGET_SCOPE_NOUNS = {
  apple_account: "Apple Account",
  install: "install",
  user: "signed-in user",
} as const;

type BudgetScope = keyof typeof BUDGET_SCOPE_NOUNS;

/** The hint under a budget once one is set: how much, per whom, and when it stops. */
function budgetHint(dollars: string, per: string): string | undefined {
  const nano = dollars.trim() === "" ? null : dollarsToNano(dollars);
  return nano === null ? undefined : `${formatCost(nanoToDollars(nano))} per ${per} per month. Settled from completed requests, so it stops the request after the one that crosses it.`;
}

function ScopeFields({
  id,
  draft,
  disabled,
  per,
  requestsHint,
  onChange,
  children,
}: {
  id: string;
  draft: ScopeDraft;
  disabled?: boolean;
  /** Who one budget belongs to, for the hint under it. */
  per: string;
  /** What one count of requests belongs to, said under the request fields. */
  requestsHint?: string;
  onChange: (next: Partial<ScopeDraft>) => void;
  children?: React.ReactNode;
}) {
  return (
    <>
      <div className="grid gap-4 sm:grid-cols-2">
        <Field label="Requests per minute" htmlFor={`${id}-minute`}>
          <Input id={`${id}-minute`} inputMode="numeric" placeholder="Unlimited" disabled={disabled} value={draft.perMinute} onChange={(event) => onChange({ perMinute: event.target.value })} />
        </Field>
        <Field label="Requests per day" htmlFor={`${id}-day`}>
          <Input id={`${id}-day`} inputMode="numeric" placeholder="Unlimited" disabled={disabled} value={draft.perDay} onChange={(event) => onChange({ perDay: event.target.value })} />
        </Field>
        {requestsHint ? <p className="text-xs text-muted-foreground sm:col-span-2">{requestsHint}</p> : null}
      </div>
      <div className="space-y-4 border-t pt-4">
        <Field label="Monthly spending budget (USD)" htmlFor={`${id}-budget`} hint={budgetHint(draft.monthlyDollars, per)}>
          <Input id={`${id}-budget`} inputMode="decimal" placeholder="Unlimited" disabled={disabled} value={draft.monthlyDollars} onChange={(event) => onChange({ monthlyDollars: event.target.value })} />
        </Field>
        {children}
      </div>
    </>
  );
}

const NOT_A_LIMIT = "Use whole numbers for requests, and an amount like 25 or 0.50 for the budget.";

function LimitsTab({ app }: { app: App }) {
  const { save, pending } = useSaveApp(app);
  const { limits, authentication } = app.config;
  const [perUser, setPerUser] = useState(() => scopeDraft(limits.per_user));
  const [perApp, setPerApp] = useState(() => scopeDraft(limits.per_app));
  const [budgetScope, setBudgetScope] = useState(limits.per_user.spending.scope ?? "");
  // Every problem shows once a save is tried, until the form starts again (see `Problem`).
  const shown = useShowAllProblems();
  const reset = () => {
    setPerUser(scopeDraft(limits.per_user));
    setPerApp(scopeDraft(limits.per_app));
    setBudgetScope(limits.per_user.spending.scope ?? "");
    shown.hideAll();
  };
  useEffect(reset, [app.revision, limits]);

  // An app that names no end users has nobody for a per-user limit to apply to.
  const identifiesUsers = authentication.end_user.source !== "none";
  // An iOS app's request limits count per install; its budget per the scope chosen below.
  const perInstall = authentication.type === "apple_app_attest";
  const userScopeAllowed = perInstall && authentication.end_user.source === "issuer";
  // An unwritten scope is the gateway's default: the Apple Account on an iOS app.
  const shownScope: BudgetScope = perInstall ? ((budgetScope || "apple_account") as BudgetScope) : "user";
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
    <ProblemsShown all={shown.all}>
    <div className="space-y-4">
      <LeaveGuard dirty={limitsDirty} />
      <div className="grid gap-4 lg:grid-cols-2">
        <Card>
          <CardHeader>
            {/* Not "per-install" on an iOS app: only its request limits are, and its budget follows the scope chosen below. */}
            <CardTitle className="text-sm">{perInstall ? "End-user limits" : "Per-user limits"}</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            {/* The card's fields share one message, shown once the person has left them (see `Problem`). */}
            <ProblemArea className="space-y-4">
            <ScopeFields
              id="per-user"
              draft={perUser}
              per={perInstall ? BUDGET_SCOPE_NOUNS[shownScope] : "user"}
              requestsHint={perInstall ? "Requests are counted per install: one copy of the app on one device." : undefined}
              disabled={!identifiesUsers || pending}
              onChange={(next) => setPerUser({ ...perUser, ...next })}
            >
              {perInstall ? (
                <Field label="Budget measured per" htmlFor="budget-scope" hint="Who one monthly budget belongs to. Open the list for what each option counts together.">
                  <Select
                    value={shownScope}
                    disabled={pending}
                    // The default stays unwritten, as the gateway reads an absent scope.
                    onValueChange={(value) => setBudgetScope(value === "apple_account" && limits.per_user.spending.scope === undefined ? "" : value)}
                  >
                    <SelectTrigger id="budget-scope" className="w-[180px]" size="sm" aria-label="Budget measured per">
                      <SelectValue />
                    </SelectTrigger>
                    <SelectContent className="w-80 max-w-[calc(100vw-2rem)]">
                      <SelectItem value="apple_account" description="One budget per Apple Account, across all devices and reinstalls.">
                        Apple Account
                      </SelectItem>
                      <SelectItem value="install" description="One budget per install. Reinstalling the app resets it.">
                        Install
                      </SelectItem>
                      <SelectItem
                        value="user"
                        disabled={!userScopeAllowed}
                        description={userScopeAllowed ? "One budget per signed-in person, on all their devices." : "Needs sign-in. Set it up under Auth policy → User sign-in."}
                      >
                        Signed-in user
                      </SelectItem>
                    </SelectContent>
                  </Select>
                </Field>
              ) : null}
            </ScopeFields>
            <Problem>{user === null ? NOT_A_LIMIT : undefined}</Problem>
            </ProblemArea>
            {identifiesUsers ? null : (
              <Alert role="status">
                <TriangleAlert />
                <AlertDescription>
                  <p>
                    Per-user limits cannot be set.{" "}
                    <Link to={`/apps/${encodeURIComponent(app.id)}/sign-in/users`} className="underline underline-offset-4">
                      Turn on user authentication
                    </Link>{" "}
                    to use them.
                  </p>
                </AlertDescription>
              </Alert>
            )}
          </CardContent>
        </Card>
        <Card>
          <CardHeader>
            <CardTitle className="text-sm">Per-app limits</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">
            <ProblemArea className="space-y-4">
              <ScopeFields id="per-app" draft={perApp} per="application" disabled={pending} onChange={(next) => setPerApp({ ...perApp, ...next })} />
              <Problem>{whole === null ? NOT_A_LIMIT : undefined}</Problem>
            </ProblemArea>
          </CardContent>
        </Card>
      </div>
      <SaveBar
        dirty={limitsDirty}
        pending={pending}
        name={app.name}
        invalid={!user || !whole}
        onShowProblems={shown.showAll}
        onSave={() => void submit()}
        onDiscard={reset}
      />
    </div>
    </ProblemsShown>
  );
}

// ---------------------------------------------------------------------------
// Users

const PAGE = 50;

function UsersTab({ app, installsOnly }: { app: App; installsOnly: boolean }) {
  const appAttest = app.config.authentication.type === "apple_app_attest";
  const noun = installsOnly ? "install" : "user";
  const perUser = app.config.limits.per_user.spending;
  const budget = perUser.monthly_nano === null ? null : nanoToDollars(perUser.monthly_nano);
  // Whose month the budget is: the scope, or the gateway's default for the app.
  const budgetScope = perUser.scope ?? (appAttest ? "apple_account" : "user");
  // A row's spend is what the budget measures only when the row is what the
  // budget belongs to: a user, or one install under an install budget.
  const budgetIsRows = (user: EndUser) => budgetScope === "user" || (budgetScope === "install" && user.is_install);
  const partialSpendTitle = (user: EndUser) =>
    budget === null
      ? "No monthly budget"
      : `${user.is_install ? "Spent by this install" : "Spent across this user's installs"}; the ${formatCost(budget)} budget applies to each ${budgetScope === "apple_account" ? "Apple Account, across all of its installs" : "install"}`;
  const [month, setMonth] = useState(currentMonth());
  const [search, setSearch] = useState("");
  const [status, setStatus] = useState<"all" | "active" | "blocked">("all");
  const [offset, setOffset] = useState(0);
  const [pendingUser, setPendingUser] = useState<EndUser | null>(null);
  // The gateway reads the current month and every status unless told otherwise.
  const users = useAppUsers(app.id, {
    query: search.trim() || undefined,
    ...(month === currentMonth() ? {} : { month }),
    ...(status === "all" ? {} : { status }),
    limit: PAGE,
    offset,
  });
  const action = useUserAction(app.id);
  const list = users.data?.users ?? [];
  const total = users.data?.total ?? 0;
  const pages = Math.max(1, Math.ceil(total / PAGE));
  const page = Math.floor(offset / PAGE);

  const apply = async () => {
    if (!pendingUser) return;
    const block = pendingUser.status === "active";
    try {
      await action.mutateAsync({ userId: pendingUser.id, block });
      toast.success(block ? `Blocked ${pendingUser.id}` : `Unblocked ${pendingUser.id}`);
      setPendingUser(null);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not update the user");
    }
  };

  return (
    <div className="space-y-4">
      <div className="flex flex-wrap items-center gap-2">
        <div className="relative min-w-[220px] flex-1">
          <Search className="absolute top-1/2 left-2.5 size-3.5 -translate-y-1/2 text-muted-foreground" />
          <Input
            aria-label={installsOnly ? "Search install id" : "Search user id"}
            value={search}
            placeholder={installsOnly ? "Search install id" : "Search user id"}
            className="h-9 pl-8 font-mono text-xs"
            onChange={(event) => {
              setSearch(event.target.value);
              setOffset(0);
            }}
          />
        </div>
        <Select
          value={status}
          onValueChange={(next) => {
            setStatus(next as typeof status);
            setOffset(0);
          }}
        >
          <SelectTrigger className="w-[140px]" size="sm" aria-label="Status">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            <SelectItem value="all">{installsOnly ? "All installs" : "All users"}</SelectItem>
            <SelectItem value="active">Active</SelectItem>
            <SelectItem value="blocked">Blocked</SelectItem>
          </SelectContent>
        </Select>
        <MonthPicker
          value={month}
          onChange={(next) => {
            setMonth(next);
            setOffset(0);
          }}
        />
      </div>

      <Card className="overflow-hidden py-0">
        <Table>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead>{installsOnly ? "Install" : "User"}</TableHead>
              <TableHead>{appAttest && !installsOnly ? "Installs" : "Attestation"}</TableHead>
              <TableHead>Last seen</TableHead>
              <TableHead className="text-right">Requests</TableHead>
              <TableHead className="text-right">Tokens</TableHead>
              <TableHead className="text-right">Budget</TableHead>
              <TableHead className="w-24" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {users.isPending ? (
              [0, 1, 2].map((row) => (
                <TableRow key={row}>
                  <TableCell colSpan={7}>
                    <Skeleton className="h-8 w-full" />
                  </TableCell>
                </TableRow>
              ))
            ) : users.isError ? (
              <TableRow>
                <TableCell colSpan={7} className="py-10 text-center text-sm text-destructive">
                  Could not load the {noun}s. {users.error instanceof Error ? users.error.message : ""}
                </TableCell>
              </TableRow>
            ) : list.length === 0 ? (
              <TableRow>
                <TableCell colSpan={7} className="py-10 text-center text-sm text-muted-foreground">
                  No {noun}s yet. A row appears once a client completes its first token exchange.
                </TableCell>
              </TableRow>
            ) : (
              list.map((user) => (
                <TableRow key={user.id}>
                  <TableCell>
                    <div className="flex items-center gap-2">
                      <span className="font-mono text-xs break-all">{user.id}</span>
                      {user.status === "blocked" ? (
                        <Badge variant="outline" className="border-destructive/40 text-destructive">
                          blocked
                        </Badge>
                      ) : null}
                    </div>
                  </TableCell>
                  <TableCell>
                    {appAttest && !installsOnly && user.installs > 0 ? (
                      <Hint content="App Attest keys this user holds: one per install">
                        <span className="tabular text-xs">{formatNumber(user.installs)}</span>
                      </Hint>
                    ) : user.is_install ? (
                      <Badge variant="secondary" className="text-[11px] font-normal">
                        registered
                      </Badge>
                    ) : (
                      <span className="text-xs text-muted-foreground">{user.is_virtual ? "server attributed" : "issuer token"}</span>
                    )}
                  </TableCell>
                  <TableCell className="text-xs text-muted-foreground">{formatRelative(user.last_seen_at)}</TableCell>
                  <TableCell className="tabular text-right">{formatNumber(user.usage.charges)}</TableCell>
                  <TableCell className="tabular text-right">
                    {formatCompact(user.usage.input_tokens + user.usage.cached_input_tokens + user.usage.output_tokens)}
                  </TableCell>
                  <TableCell className="tabular text-right">
                    {budgetIsRows(user) ? (
                      <BudgetCell spent={nanoToDollars(user.usage.cost_nano)} budget={budget} />
                    ) : (
                      // The budget is each install's or each Apple Account's, and this row is
                      // not one of them: no single bar says where anyone stands.
                      <Hint content={partialSpendTitle(user)}>
                        <span className="whitespace-nowrap">{formatCost(nanoToDollars(user.usage.cost_nano))}</span>
                      </Hint>
                    )}
                  </TableCell>
                  <TableCell className="text-right">
                    {/* A user only usage names has no record to block. */}
                    <GuardedButton
                      variant="ghost"
                      size="sm"
                      disabled={user.is_virtual}
                      onClick={() => setPendingUser(user)}
                      className={user.status === "active" ? "text-destructive" : undefined}
                    >
                      {user.status === "active" ? (
                        <>
                          <Ban className="size-3.5" />
                          Block
                        </>
                      ) : (
                        <>
                          <CheckCircle2 className="size-3.5" />
                          Unblock
                        </>
                      )}
                    </GuardedButton>
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </Card>

      <div className="flex items-center justify-between text-xs text-muted-foreground">
        <span>
          {formatNumber(total)} {noun}s · page {page + 1} of {pages}
        </span>
        <div className="flex gap-2">
          <Button variant="outline" size="sm" disabled={offset === 0} onClick={() => setOffset(Math.max(0, offset - PAGE))}>
            Previous
          </Button>
          <Button variant="outline" size="sm" disabled={page + 1 >= pages} onClick={() => setOffset(offset + PAGE)}>
            Next
          </Button>
        </div>
      </div>

      <SeenUsers appId={app.id} search={search.trim()} month={month} />

      <ConfirmDialog
        open={pendingUser !== null}
        onOpenChange={(open) => {
          if (!open) setPendingUser(null);
        }}
        title={pendingUser?.status === "active" ? `Block ${pendingUser.id}?` : `Unblock ${pendingUser?.id ?? ""}?`}
        description={
          pendingUser?.status === "active" ? (
            <p>Their sign-in and requests are refused within ten seconds, even with an unexpired gateway token, and their live sessions stop.</p>
          ) : (
            <p>Their requests are served again within ten seconds.</p>
          )
        }
        confirmLabel={pendingUser?.status === "active" ? "Block user" : "Unblock user"}
        destructive={pendingUser?.status === "active"}
        pending={action.isPending}
        onConfirm={() => void apply()}
      />
    </div>
  );
}

/**
 * User ids only the app's usage names, such as a server app's end-user
 * header: a second list under the users sign-in recorded, paged on its own
 * from a cursor. A page can hold fewer than a full page and still have a next.
 */
function SeenUsers({ appId, search, month }: { appId: string; search: string; month: string }) {
  // The cursor of each page shown so far; the last is the current one.
  const [cursors, setCursors] = useState<(string | undefined)[]>([undefined]);
  const cursor = cursors.at(-1);
  const seen = useAppSeenUsers(appId, { query: search || undefined, ...(month === currentMonth() ? {} : { month }), limit: PAGE, cursor });
  const list = seen.data?.users ?? [];
  const next = seen.data?.next_cursor ?? null;
  const first = cursors.length === 1;
  useEffect(() => setCursors([undefined]), [search, month]);
  // Shown once the first page has someone, or a next page, or failed to load (so the failure is
  // seen). A later page keeps the section, with Previous and Next, while it loads and when it fails.
  if (first && !seen.isError && (seen.isPending || (list.length === 0 && next === null))) return null;

  return (
    <section className="space-y-3" aria-label="Also seen in usage">
      <SectionHeader title="Also seen in usage" description="User ids the app's requests named that sign-in never recorded, such as an end-user header." />
      <Card className="overflow-hidden py-0">
        <Table>
          <TableHeader>
            <TableRow className="hover:bg-transparent">
              <TableHead>User</TableHead>
              <TableHead>Last seen</TableHead>
              <TableHead className="text-right">Requests</TableHead>
              <TableHead className="text-right">Tokens</TableHead>
              <TableHead className="text-right">Cost</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {seen.isPending ? (
              <TableRow>
                <TableCell colSpan={5}>
                  <Skeleton className="h-8 w-full" />
                </TableCell>
              </TableRow>
            ) : seen.isError ? (
              <TableRow>
                <TableCell colSpan={5} className="py-6 text-center text-sm text-destructive">
                  Could not load this page. {seen.error instanceof Error ? seen.error.message : ""}
                </TableCell>
              </TableRow>
            ) : list.length === 0 ? (
              <TableRow>
                <TableCell colSpan={5} className="py-6 text-center text-sm text-muted-foreground">
                  None on this page.
                </TableCell>
              </TableRow>
            ) : (
              list.map((user) => (
                <TableRow key={user.id}>
                  <TableCell className="font-mono text-xs break-all">{user.id}</TableCell>
                  <TableCell className="text-xs text-muted-foreground">{formatRelative(user.last_seen_at)}</TableCell>
                  <TableCell className="tabular text-right">{formatNumber(user.usage.charges)}</TableCell>
                  <TableCell className="tabular text-right">
                    {formatCompact(user.usage.input_tokens + user.usage.cached_input_tokens + user.usage.output_tokens)}
                  </TableCell>
                  <TableCell className="tabular text-right">{formatCost(nanoToDollars(user.usage.cost_nano))}</TableCell>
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
        Long-running requests this app started, such as image and video jobs, newest first.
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
// Settings: name, on or off, conversation storage, and deleting

function SettingsTab({ app }: { app: App }) {
  const navigate = useNavigate();
  const { readOnly } = useConsoleSession();
  const { save, pending } = useSaveApp(app, { keepsEdits: true });
  const remove = useDeleteApp();
  const [conversationChanged, setConversationChanged] = useState(false);
  const releaseLeave = useRef<(() => void) | null>(null);
  const [name, setName] = useState(app.name);
  const [deleting, setDeleting] = useState(false);
  const [copied, setCopied] = useState(false);
  // What the name draft started from. When the saved name changes, an untouched
  // draft follows it, and so does one that now matches it (such as after its
  // own save). An edited draft is kept, and the page says the saved version
  // changed, so nothing typed is lost.
  const [nameBase, setNameBase] = useState(app.name);
  const [changedElsewhere, setChangedElsewhere] = useState(false);
  useEffect(() => {
    if (app.name === nameBase) return;
    if (name === nameBase || name.trim() === app.name) setName(app.name);
    else setChangedElsewhere(true);
    setNameBase(app.name);
  }, [app.name, nameBase, name]);
  // Once the draft matches what is saved, by a save or by discarding, the
  // conflict is over: a later edit starts fresh.
  const draftsSaved = name.trim() === app.name;
  useEffect(() => {
    if (changedElsewhere && draftsSaved) setChangedElsewhere(false);
  }, [changedElsewhere, draftsSaved]);
  const saveName = async () => {
    const saved = await save({ name: name.trim() }, "App renamed");
    if (!saved) return;
    setName(saved.name);
    setNameBase(saved.name);
  };
  const discardDrafts = () => {
    setName(app.name);
    setChangedElsewhere(false);
  };

  const confirmDelete = async () => {
    try {
      await remove.mutateAsync(app.id);
      toast.success(`Deleted ${app.name}`);
      // Nothing is left to save once the app is gone.
      releaseLeave.current?.();
      await navigate("/apps", { replace: true });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not delete the app");
    }
  };

  const copyId = async () => {
    try {
      await navigator.clipboard.writeText(app.id);
      setCopied(true);
      toast.success("Application id copied");
    } catch {
      toast.error("Could not copy the application id");
    }
  };
  const authentication = app.config.authentication;
  const exchanges = authentication.type === "apple_app_attest" || authentication.end_user.source === "issuer";

  return (
    <div className="space-y-4">
      <LeaveGuard dirty={!draftsSaved || conversationChanged} releaseRef={releaseLeave} />
      {changedElsewhere && !draftsSaved ? (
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
        <CardContent className="space-y-5">
          <Field label="Name" htmlFor="app-rename">
            <div className="flex max-w-md items-center gap-2">
              <Input id="app-rename" value={name} maxLength={100} disabled={readOnly || pending} onChange={(event) => setName(event.target.value)} />
              <GuardedButton variant="outline" disabled={!name.trim() || name.trim() === app.name || pending} onClick={() => void saveName()}>
                Rename
              </GuardedButton>
            </div>
          </Field>
          <Field label="Application id">
            <div className="flex items-center gap-1">
              <code className="rounded-md bg-muted px-2 py-1 font-mono text-xs">{app.id}</code>
              <Button
                type="button"
                variant="ghost"
                size="icon"
                className="size-7 text-muted-foreground"
                aria-label="Copy application id"
                onClick={() => void copyId()}
              >
                {copied ? <Check className="size-3.5" /> : <Copy className="size-3.5" />}
              </Button>
            </div>
          </Field>
          <Field label="Client base URL">
            <code className="block rounded-md bg-muted px-3 py-2 font-mono text-xs break-all">
              {window.location.origin}/v2/apps/{app.id}/proxy/&#123;provider&#125;/&#123;provider_path&#125;
            </code>
            {exchanges ? null : (
              <p className="text-xs text-muted-foreground">
                Clients send their API key as the <span className="font-mono">Authorization</span> bearer credential; this app has no token
                exchange.
              </p>
            )}
          </Field>
        </CardContent>
      </Card>

      <Card>
        <CardContent>
          <div className="flex items-center justify-between gap-4">
            <div className="space-y-1">
              <p className="text-sm font-medium">App enabled</p>
              <p className="text-xs text-muted-foreground">
                Turned off, this app refuses every request. Nothing is deleted, and turning it back on restores it as it was.
              </p>
            </div>
            <Switch
              aria-label="App enabled"
              checked={app.status === "active"}
              disabled={readOnly || pending}
              onCheckedChange={(checked) => void save({ status: checked ? "active" : "disabled" }, checked ? "App turned on" : "App turned off")}
            />
          </div>
        </CardContent>
      </Card>

      <ConversationStorage app={app} onChanged={setConversationChanged} />

      <Card className="border-destructive/40">
        <CardHeader>
          <SectionHeader
            title="Delete this app"
            description="Clients of this app stop working immediately. Registered users and App Attest keys are removed. Usage history is kept for accounting."
            action={
              <GuardedButton variant="destructive" size="sm" disabled={remove.isPending} onClick={() => setDeleting(true)}>
                Delete app
              </GuardedButton>
            }
          />
        </CardHeader>
      </Card>

      <ConfirmDialog
        open={deleting}
        onOpenChange={setDeleting}
        title={`Delete ${app.name}?`}
        description={
          <>
            <p>
              Clients of this app stop working immediately. Registered users and App Attest keys are removed; usage history is kept for
              accounting.
            </p>
            <p>This cannot be undone.</p>
          </>
        }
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
  ["files", "Other files"],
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
      <CardContent className="space-y-4">
        <div className="flex items-center justify-between gap-4">
          <div className="space-y-1">
            <p className="text-sm font-medium">Conversation history</p>
            <p className="text-xs text-muted-foreground">
              {available ? (
                <>
                  Keeps a history of each request and response. Download it with <code>agw app conversations</code>.
                </>
              ) : (
                "Not set up on this deployment: it needs a CONVERSATIONS bucket."
              )}
            </p>
          </div>
          <Switch
            aria-label="Conversation history"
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
              <p className="text-xs text-muted-foreground">Nightly maintenance deletes stored days older than this.</p>
              <Problem>
                {daysValid ? undefined : `Use a whole number from ${CONVERSATION_RETENTION_DAYS.min} to ${CONVERSATION_RETENTION_DAYS.max}.`}
              </Problem>
            </Field>
          </>
        ) : null}
        {changed || pending ? (
          <GuardedButton size="sm" disabled={(draft.store && !daysValid) || pending} onClick={() => void submit()}>
            {pending ? <Loader2 className="size-4 animate-spin" /> : null}
            Save conversation history
          </GuardedButton>
        ) : null}
      </CardContent>
    </Card>
  );
}
