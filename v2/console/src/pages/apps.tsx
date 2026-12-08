import { useMemo, useRef, useState, type ReactNode } from "react";
import { Link, useNavigate } from "react-router-dom";
import { useQueries } from "@tanstack/react-query";
import { AlertCircle, ArrowLeft, Check, ChevronRight, Copy, Loader2, Plus, Server, Smartphone } from "lucide-react";
import { toast } from "sonner";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import {
  AppAttestFields,
  IdentityProviderFields,
  signInConfig,
  signInDraftOf,
  signInIssues,
  SubscriptionFields,
  UserSourceFields,
  SIGN_IN_FIELDS,
  shownField,
  type AuthIssues,
  type SignInDraft,
} from "@/components/auth-fields";
import { BudgetCell } from "@/components/budget";
import { PageHeader } from "@/components/field";
import { GuardedButton } from "@/components/guarded-button";
import { Hint } from "@/components/hint";
import { MonthPicker } from "@/components/pickers";
import { StatCard } from "@/components/stat-card";
import { AppStatusBadge } from "@/components/status-badge";
import { call } from "@/lib/api";
import { currentMonth, formatCost, formatNumber, monthLabel } from "@/lib/format";
import { nanoToDollars } from "@/lib/money";
import { keys, useAccountUsage, useApps, useCreateApp, useReadSplitKeys, type UserQuery } from "@/lib/queries";
import { keysInBrowser, splitKeysActive } from "@/lib/split-keys";
import { cn } from "@/lib/utils";
import type { App, CreatedApp } from "@/lib/types";
import type { AuthenticationConfig } from "@contracts/app-config";

/** What kind of app it is, as a person reads it. */
export function appKind(app: App): string {
  return app.config.authentication.type === "apple_app_attest" ? "iOS (App Attest)" : "Server (secret key)";
}

/** The reads that count an app's users, as v1's list did: everyone sign-in recorded, and how many are blocked. */
const ALL_USERS: UserQuery = { limit: 1 };
const BLOCKED_USERS: UserQuery = { status: "blocked", limit: 1 };

/**
 * A server app whose server names its users in a header. Those users have no
 * sign-in record, so the users list cannot count them: the app's Users tab
 * lists them from its usage instead.
 */
const usersFromHeader = (app: App) => app.config.authentication.end_user.source === "header";

/** What the list says when there are no apps, with the header's own button. */
function NoApps({ onCreate }: { onCreate: () => void }) {
  return (
    <Card>
      <CardContent className="flex flex-col items-center gap-3 py-10 text-center">
        <div className="space-y-1">
          <p className="text-sm font-medium">No apps yet</p>
          <p className="text-sm text-pretty text-muted-foreground">
            One app per iOS app or backend. It decides who may call the gateway and what they may spend.
          </p>
        </div>
        <NewAppButton onClick={onCreate} />
      </CardContent>
    </Card>
  );
}

function NewAppButton({ onClick }: { onClick: () => void }) {
  return (
    <GuardedButton size="sm" onClick={onClick}>
      <Plus className="size-4" />
      New app
    </GuardedButton>
  );
}

export function AppsPage() {
  const apps = useApps();
  const [creating, setCreating] = useState(false);
  const [month, setMonth] = useState(currentMonth());
  // The month the cards are for, named on each: "in December 2026".
  const inMonth = `in ${monthLabel(month)}`;
  // The account's month: totals over every app, deleted ones included (their usage is kept), and a line per app.
  const usage = useAccountUsage(month);
  const list = apps.data?.apps ?? [];
  const hasApps = list.length > 0;
  // Only a read that succeeded is shown: after a failed refresh the query keeps its old data,
  // and no figure, line or detail may show it under an error.
  const shown = usage.isSuccess ? usage.data : undefined;
  const usageOf = new Map((shown?.apps ?? []).map((line) => [line.app_id, line]));
  const totals = shown?.totals;
  const deleted = (shown?.apps ?? []).filter((line) => line.deleted).length;
  const figure = (value: string, width = "w-16") =>
    usage.isPending ? <Skeleton className={cn("h-6", width)} /> : usage.isError ? "—" : value;
  const detail = (text: string) => (usage.isSuccess ? text : usage.isError ? "unavailable" : undefined);

  // Each app's users, counted the way v1's list counted them. The API has no
  // per-app count in the list, so each app's users list is read for its total.
  const counted = list.filter((app) => !usersFromHeader(app));
  const userReads = useQueries({
    queries: counted.flatMap((app) =>
      [ALL_USERS, BLOCKED_USERS].map((query) => ({
        queryKey: keys.users(app.id, query),
        queryFn: () => call("listAppUsers", { params: { app: app.id }, query }),
      })),
    ),
  });
  const usersOf = new Map(
    counted.map((app, index) => {
      const all = userReads[index * 2]!;
      const blocked = userReads[index * 2 + 1]!;
      return [
        app.id,
        {
          pending: all.isPending || blocked.isPending,
          failed: all.isError || blocked.isError,
          total: all.data?.total ?? 0,
          blocked: blocked.data?.total ?? 0,
        },
      ] as const;
    }),
  );
  const userCounts = [...usersOf.values()];
  const usersTotal = userCounts.reduce((sum, entry) => sum + entry.total, 0);
  const usersValue = apps.isPending || userCounts.some((entry) => entry.pending)
    ? <Skeleton className="h-6 w-12" />
    : apps.isError || userCounts.some((entry) => entry.failed)
      ? "—"
      : formatNumber(usersTotal);

  const spendNotes = [
    ...(deleted > 0 ? [`includes ${formatNumber(deleted)} deleted ${deleted === 1 ? "app" : "apps"}`] : []),
    ...(totals && totals.unpriced > 0 ? [`${formatNumber(totals.unpriced)} unpriced`] : []),
  ];

  return (
    <div className="space-y-6">
      <PageHeader
        title="Apps"
        action={
          <>
            <MonthPicker value={month} onChange={setMonth} />
            <NewAppButton onClick={() => setCreating(true)} />
          </>
        }
      />

      {apps.isError ? (
        <Alert variant="destructive">
          <AlertCircle />
          <AlertTitle>Could not load apps</AlertTitle>
          <AlertDescription>{apps.error instanceof Error ? apps.error.message : "Unknown error"}</AlertDescription>
        </Alert>
      ) : null}

      <div className="grid gap-3 sm:grid-cols-2 lg:grid-cols-4">
        <StatCard
          label="Spend"
          value={figure(formatCost(totals?.cost_usd), "w-20")}
          detail={detail([inMonth, ...spendNotes].join(" · "))}
        />
        {/* Requests are v2's charges: calls, live-session slices and job estimates. */}
        <StatCard label="Requests" value={figure(formatNumber(totals?.charges))} detail={detail(inMonth)} />
        <StatCard
          label="Errors"
          value={figure(formatNumber(totals?.failed))}
          detail={detail(totals && totals.charges > 0 ? `${inMonth} · ${shareOf(totals.failed, totals.charges)} of requests` : inMonth)}
        />
        {/* Last, and "all time": the one card that is not for the month above. */}
        <StatCard label="Users" value={usersValue} detail="all time" />
      </div>

      {/* Kept while the list loads, so the skeleton rows stand in for it. */}
      {apps.isPending || hasApps ? (
        <Card className="overflow-hidden py-0">
          <Table>
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                <TableHead>App</TableHead>
                {/* The order the cards above read in. */}
                <TableHead className="text-right">Budget</TableHead>
                <TableHead className="text-right">Requests</TableHead>
                <TableHead className="text-right">Errors</TableHead>
                <TableHead className="text-right">Users</TableHead>
                <TableHead className="w-8" />
              </TableRow>
            </TableHeader>
            <TableBody>
              {apps.isPending
                ? [0, 1, 2].map((row) => (
                    <TableRow key={row}>
                      <TableCell colSpan={6}>
                        <Skeleton className="h-8 w-full" />
                      </TableCell>
                    </TableRow>
                  ))
                : list.map((app) => {
                    const line = usageOf.get(app.id);
                    const users = usersOf.get(app.id);
                    const budget = app.config.limits.per_app.spending.monthly_nano;
                    const usageCell = (content: ReactNode) =>
                      usage.isPending ? <Skeleton className="ml-auto h-4 w-12" /> : usage.isError ? "—" : content;
                    return (
                      <TableRow key={app.id} className="group relative h-13">
                        <TableCell>
                          {/* The name is the row's only link, stretched over the row so the whole row opens the app. */}
                          <Link
                            to={`/apps/${encodeURIComponent(app.id)}`}
                            className="block after:absolute after:inset-0 after:content-['']"
                          >
                            <div className="flex items-center gap-2 font-medium">
                              {app.name}
                              <AppStatusBadge status={app.status} />
                            </div>
                          </Link>
                        </TableCell>
                        <TableCell className="tabular text-right">
                          {usageCell(
                            <>
                              <BudgetCell spent={line?.cost_usd ?? 0} budget={budget === null ? null : nanoToDollars(budget)} />
                              {/* So an app whose charges are unpriced does not just read as its dollars. */}
                              {(line?.unpriced ?? 0) > 0 ? (
                                <span className="block text-[11px] text-amber-600 dark:text-amber-400">
                                  {formatNumber(line?.unpriced)} unpriced
                                </span>
                              ) : null}
                            </>,
                          )}
                        </TableCell>
                        <TableCell className="tabular text-right">
                          {usageCell(formatNumber(line?.charges ?? 0))}
                        </TableCell>
                        <TableCell className="tabular text-right">
                          {usageCell(
                            (line?.failed ?? 0) > 0 ? (
                              <span className="text-amber-600 dark:text-amber-400">{formatNumber(line?.failed)}</span>
                            ) : (
                              formatNumber(0)
                            ),
                          )}
                        </TableCell>
                        <TableCell className="tabular text-right">
                          {users === undefined ? (
                            <Hint content="Users your server names in a header are listed on the app's Users tab.">
                              <span className="relative text-muted-foreground">—</span>
                            </Hint>
                          ) : users.pending ? (
                            <Skeleton className="ml-auto h-4 w-8" />
                          ) : users.failed ? (
                            "—"
                          ) : (
                            <>
                              {formatNumber(users.total)}
                              {users.blocked > 0 ? (
                                <span className="block text-[11px] text-destructive">{formatNumber(users.blocked)} blocked</span>
                              ) : null}
                            </>
                          )}
                        </TableCell>
                        <TableCell>
                          <ChevronRight className="size-4 text-muted-foreground transition-transform group-hover:translate-x-0.5" />
                        </TableCell>
                      </TableRow>
                    );
                  })}
            </TableBody>
          </Table>
        </Card>
      ) : apps.isSuccess ? (
        <NoApps onCreate={() => setCreating(true)} />
      ) : null}

      <NewAppDialog open={creating} onOpenChange={setCreating} />
    </div>
  );
}

type Kind = "ios" | "server";

const KINDS: Array<{ id: Kind; label: string; description: string; icon: typeof Smartphone }> = [
  { id: "ios", label: "iOS application", description: "Calls AI providers straight from the app.", icon: Smartphone },
  { id: "server", label: "Server", description: "A backend you run, using a private API key.", icon: Server },
];

type AppAttestSettings = NonNullable<SignInDraft["appAttest"]>;

/** The sign-in a new app of each kind starts from: no sign-in required, which the person may change. */
function startingDraft(kind: Kind, identity?: AppAttestSettings): SignInDraft {
  // Only what the person answers is sent: App Attest's environments and checking are left to their defaults.
  const stored = (
    kind === "ios"
      ? { type: "apple_app_attest", end_user: { source: "app_install" }, app_attest: identity ?? { team_id: "", bundle_id: "" } }
      : { type: "api_key", end_user: { source: "none" } }
  ) as AuthenticationConfig;
  return signInDraftOf(stored);
}

type StepId = "basics" | "identity" | "users" | "provider" | "paid";

/** One count as a share of another, for a card's detail line: "2.5%", or "<0.1%" for a share too small to round to it. */
function shareOf(part: number, whole: number): string {
  const percent = (part / whole) * 100;
  if (part > 0 && percent < 0.1) return "<0.1%";
  return `${Number(percent.toFixed(1))}%`;
}

/** v1's steps: the name read out for each footer dot, and the heading and line above each step after the first. */
const STEPS: Record<StepId, { label: string; subtitle?: string; text?: string }> = {
  basics: { label: "Basics" },
  identity: {
    label: "Application identity",
    subtitle: "Application identity",
    text: "Set your app's identity so that only this app can call AI providers through this gateway.",
  },
  users: {
    label: "User sign-in",
    subtitle: "User sign-in (optional)",
  },
  provider: {
    label: "Identity provider",
    subtitle: "Identity provider",
    text: "Where your users sign in. The gateway verifies their sign-in tokens against it.",
  },
  paid: {
    label: "Subscription check",
    subtitle: "Subscription check (optional)",
  },
};

/** Whether a step's own answers are complete: judged by the problems under its part only. */
function stepDone(step: StepId, name: string, kind: Kind | null, draft: SignInDraft, issues: AuthIssues): boolean {
  switch (step) {
    case "basics":
      return name.trim() !== "" && kind !== null;
    case "identity":
    case "provider":
      return [...issues.keys()].every((path) => !shownField(path, SIGN_IN_FIELDS[step]));
    case "users":
      return draft.source !== null && [...issues.keys()].every((path) => !shownField(path, SIGN_IN_FIELDS.users));
    case "paid":
      return issues.size === 0;
  }
}

/** What creating an app came to, for the dialog that opened the wizard. */
interface Created {
  result: CreatedApp;
  /** The account has split keys, so the first key is made in this browser, in the dialog that opens next. */
  browserKeys: boolean;
}

/**
 * Creating an app, as v1's wizard asked it: its name and type, how an iOS app
 * proves itself, who may call, and for signed-in users, where they sign in and
 * whether they must have paid. The same fields as the app's Sign-in tab.
 */
export function NewAppDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const navigate = useNavigate();
  const [revealed, setRevealed] = useState<CreatedApp | null>(null);

  const openApp = (appId: string, tab: string, state?: Record<string, boolean>) =>
    void navigate(`/apps/${encodeURIComponent(appId)}/${tab}`, state === undefined ? undefined : { state });

  const created = ({ result, browserKeys }: Created) => {
    onOpenChange(false);
    // With split keys, the app's first key is the next step of creating it: its dialog opens at once.
    if (browserKeys && (result.app.config.authentication.type === "apple_app_attest" || !result.api_key)) {
      openApp(result.app.id, "keys", { newKey: true });
      return;
    }
    // A server app's first key is in the answer, shown once before moving on.
    if (result.api_key) {
      setRevealed(result);
      return;
    }
    toast.success(`Created ${result.app.id}`);
    openApp(result.app.id, "providers");
  };

  return (
    <>
      <Dialog open={open} onOpenChange={onOpenChange}>
        <DialogContent className="sm:max-w-2xl" aria-describedby={undefined}>
          <DialogHeader>
            <DialogTitle>Create a new application</DialogTitle>
          </DialogHeader>
          {/* Mounted with the dialog's content, so every opening starts afresh. */}
          <NewAppSteps onCancel={() => onOpenChange(false)} onCreated={created} />
        </DialogContent>
      </Dialog>

      <NewAppKeyDialog
        created={revealed}
        onDone={(appId) => {
          setRevealed(null);
          toast.success(`Created ${appId}`);
          openApp(appId, "providers");
        }}
      />
    </>
  );
}

function NewAppSteps({ onCancel, onCreated }: { onCancel: () => void; onCreated: (created: Created) => void }) {
  const create = useCreateApp();
  const readSplitKeys = useReadSplitKeys();
  const [name, setName] = useState("");
  // No type is chosen at first, as in v1.
  const [kind, setKind] = useState<Kind | null>(null);
  // The sign-in answers; who may call has no default answer, as v1 asked it.
  const [draft, setDraft] = useState<SignInDraft>(() => startingDraft("server"));
  // The iOS identity typed before the type was switched away, so switching back keeps it.
  const [appleIdentity, setAppleIdentity] = useState<AppAttestSettings | undefined>(undefined);
  const [stepIndex, setStepIndex] = useState(0);

  const issuer = draft.source === "issuer";
  const steps: StepId[] = ["basics", ...(kind === "ios" ? (["identity"] as const) : []), "users", ...(issuer ? (["provider", "paid"] as const) : [])];
  const step = steps[Math.min(stepIndex, steps.length - 1)]!;
  const last = stepIndex >= steps.length - 1;
  const issues = useMemo(() => signInIssues(draft), [draft]);
  const done = stepDone(step, name, kind, draft, issues);
  const { subtitle, text } = STEPS[step];

  const chooseType = (next: Kind) => {
    if (next === kind) return;
    if (draft.appAttest !== null) setAppleIdentity(draft.appAttest);
    setKind(next);
    // Another type asks every sign-in question again, but the iOS identity already typed.
    setDraft(startingDraft(next, draft.appAttest ?? appleIdentity));
  };

  // Someone who chose sign-in without the provider's details yet takes the answer that needs nothing,
  // and is shown it on the question before the app is created.
  const deferSignIn = () => {
    setDraft({ ...draft, source: kind === "ios" ? "app_install" : "none" });
    setStepIndex(steps.indexOf("users"));
  };

  // One attempt at a time, locked before the state is read, so a second click can't start another.
  const submitting = useRef(false);
  const [busy, setBusy] = useState(false);
  const pending = busy || create.isPending;

  const submit = async () => {
    if (submitting.current || kind === null) return;
    submitting.current = true;
    setBusy(true);
    try {
      // A server app's first key: the split-key state is read right before, and not knowing is never
      // taken as off, since the server would make a key it sees. With split keys on or preparing, the app
      // is made with no key, and its Keys tab makes the first one in this browser with the passkey.
      let browserKeys = false;
      if (kind === "server") {
        // Only an answer that says off, on or preparing in so many words is used.
        const split = await readSplitKeys().catch(() => undefined);
        if (split?.mode !== "off" && !splitKeysActive(split)) {
          toast.error("Could not read whether split keys are on for this account, so the app was not created. Try again.");
          return;
        }
        browserKeys = keysInBrowser(split);
      } else {
        // An iOS app gets no key from the server either way: with split keys, its first key is made next.
        browserKeys = keysInBrowser(await readSplitKeys().catch(() => undefined));
      }
      const result = await create.mutateAsync({
        name: name.trim(),
        // A new app reaches every provider, as in v1: Provider access, which opens next, narrows it.
        config: { authentication: signInConfig(draft), routing: { all_providers: true, providers: {} } },
        ...(browserKeys ? { without_first_key: true } : {}),
      });
      onCreated({ result, browserKeys });
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not create the app");
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  };

  return (
    <>
      <DialogBody className="space-y-6">
        {subtitle ? (
          <div className="space-y-1.5">
            <h3 className="text-base font-semibold">{subtitle}</h3>
            {text ? <p className="text-sm text-pretty text-muted-foreground">{text}</p> : null}
          </div>
        ) : null}

        {step === "basics" ? (
          <>
            <div className="space-y-2.5">
              <Label htmlFor="app-name">Application name</Label>
              <Input
                id="app-name"
                value={name}
                placeholder="Calorie Tracker"
                maxLength={100}
                autoFocus
                autoComplete="off"
                onChange={(event) => setName(event.target.value)}
              />
            </div>

            <fieldset className="space-y-3">
              <legend className="text-sm font-medium">Application type</legend>
              <div className="grid gap-4 sm:grid-cols-2" role="radiogroup">
                {KINDS.map((option) => {
                  const Icon = option.icon;
                  const selected = kind === option.id;
                  return (
                    <button
                      key={option.id}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      className={cn(
                        "group min-h-32 rounded-xl bg-background p-5 text-left shadow-sm ring-1 ring-border transition-[box-shadow,background-color] hover:bg-muted/40 hover:shadow-md focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none",
                        selected && "bg-primary/[0.04] shadow-md ring-2 ring-primary",
                      )}
                      onClick={() => chooseType(option.id)}
                    >
                      <span
                        className={cn(
                          "mb-3 flex size-10 items-center justify-center rounded-lg bg-muted text-muted-foreground transition-[background-color,color]",
                          selected && "bg-primary text-primary-foreground",
                        )}
                      >
                        <Icon className="size-5" />
                      </span>
                      <span className="block text-sm font-semibold">{option.label}</span>
                      <span className="mt-1 block text-xs leading-relaxed text-muted-foreground">{option.description}</span>
                    </button>
                  );
                })}
              </div>
            </fieldset>
          </>
        ) : null}

        {step === "identity" && draft.appAttest !== null ? (
          <AppAttestFields value={draft.appAttest} issues={issues} detailed={false} onChange={(appAttest) => setDraft({ ...draft, appAttest })} />
        ) : null}

        {step === "users" ? <UserSourceFields draft={draft} issues={issues} onChange={setDraft} /> : null}

        {step === "provider" ? (
          <>
            <IdentityProviderFields form={draft.issuer} issues={issues} onChange={(form) => setDraft({ ...draft, issuer: form })} />
            <p className="text-sm text-muted-foreground">
              Don&apos;t have these details yet?{" "}
              <button
                type="button"
                className="font-medium text-primary-ink underline decoration-primary-ink/40 underline-offset-4 transition-colors hover:decoration-primary-ink"
                onClick={deferSignIn}
              >
                {kind === "ios" ? "Allow unauthenticated users for now" : "Continue without user identity for now"}
              </button>{" "}
              and set this up later.
            </p>
          </>
        ) : null}

        {step === "paid" ? <SubscriptionFields form={draft.issuer} issues={issues} onChange={(form) => setDraft({ ...draft, issuer: form })} /> : null}
      </DialogBody>

      <DialogFooter className="items-center sm:justify-between">
        {stepIndex > 0 ? (
          <Button variant="ghost" onClick={() => setStepIndex((current) => current - 1)} disabled={pending}>
            <ArrowLeft className="size-4" />
            Back
          </Button>
        ) : (
          <Button variant="outline" onClick={onCancel}>
            Cancel
          </Button>
        )}
        <StepDots steps={steps} current={stepIndex} onSelect={setStepIndex} />
        <Button disabled={!done || pending} onClick={() => (last ? void submit() : setStepIndex((current) => current + 1))}>
          {pending ? <Loader2 className="size-4 animate-spin" /> : null}
          {last ? "Create app" : "Next"}
        </Button>
      </DialogFooter>
    </>
  );
}

/**
 * Where the person is, as v1 showed it. Dots for the steps passed are buttons,
 * so an earlier answer can be revisited; the ones ahead are not.
 */
function StepDots({ steps, current, onSelect }: { steps: StepId[]; current: number; onSelect: (index: number) => void }) {
  return (
    <ol className="flex items-center gap-2" aria-label="Steps">
      {steps.map((step, index) => {
        const done = index < current;
        const active = index === current;
        const { label } = STEPS[step];
        const dot = (
          <span className={cn("block size-2 rounded-full transition-colors", active ? "bg-primary" : done ? "bg-primary/40" : "bg-border")} />
        );
        return (
          <li key={step} aria-current={active ? "step" : undefined}>
            {done ? (
              <button
                type="button"
                aria-label={`Back to ${label}`}
                className="flex size-5 items-center justify-center rounded-full hover:bg-muted focus-visible:ring-2 focus-visible:ring-ring focus-visible:outline-none"
                onClick={() => onSelect(index)}
              >
                {dot}
              </button>
            ) : (
              <span className="flex size-5 items-center justify-center" aria-label={`${label}${active ? ", current step" : ""}`}>
                {dot}
              </span>
            )}
          </li>
        );
      })}
    </ol>
  );
}

/**
 * A new server app's first key, shown once, with the address the app calls,
 * as v1 showed it. It closes only on the acknowledgement.
 */
function NewAppKeyDialog({ created, onDone }: { created: CreatedApp | null; onDone: (appId: string) => void }) {
  const [copied, setCopied] = useState(false);
  const appId = created?.app.id ?? "";
  const key = created?.api_key?.key ?? "";

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(key);
      setCopied(true);
      toast.success("Secret key copied");
    } catch {
      toast.error("Could not copy the secret key");
    }
  };

  const finish = () => {
    setCopied(false);
    onDone(appId);
  };

  return (
    <Dialog
      open={created !== null}
      onOpenChange={(next) => {
        if (!next) finish();
      }}
    >
      <DialogContent showCloseButton={false} className="sm:max-w-lg" onEscapeKeyDown={(event) => event.preventDefault()}>
        <DialogHeader>
          <DialogTitle className="text-balance">Your application is ready</DialogTitle>
        </DialogHeader>

        <DialogBody className="space-y-5">
          <DialogDescription className="text-pretty">
            This is the secret key for <span className="font-mono text-foreground">{appId}</span>. It is shown only once, so
            copy it now.
          </DialogDescription>
          <div className="space-y-2">
            <Label htmlFor="created-api-key">Secret key</Label>
            <div className="flex gap-2">
              <Input
                id="created-api-key"
                value={key}
                readOnly
                className="font-mono text-xs"
                onFocus={(event) => event.currentTarget.select()}
              />
              <Button type="button" variant="outline" className="min-w-24" onClick={() => void copy()}>
                {copied ? <Check className="size-4" /> : <Copy className="size-4" />}
                {copied ? "Copied" : "Copy"}
              </Button>
            </div>
          </div>

          <div className="space-y-2">
            <p className="text-sm font-medium">Base URL</p>
            <code className="block rounded-md bg-muted px-3 py-2 font-mono text-xs break-all text-muted-foreground">
              {window.location.origin}/v2/apps/
              <span className="text-foreground">{encodeURIComponent(appId)}</span>
              /proxy/&#123;provider&#125;/&#123;provider_path&#125;
            </code>
          </div>
        </DialogBody>

        <DialogFooter>
          <Button onClick={finish}>I’ve saved this key</Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
