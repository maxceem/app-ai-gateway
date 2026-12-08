import { useId, useState, type ReactNode } from "react";
import { Link, useLocation } from "react-router-dom";
import {
  AlertCircle,
  Check,
  ChevronDown,
  Loader2,
  Plus,
  ShieldCheck,
} from "lucide-react";
import { toast } from "sonner";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Field, PageHeader } from "@/components/field";
import { FormDialog } from "@/components/form-dialog";
import { GuardedButton } from "@/components/guarded-button";
import { RelativeTime } from "@/components/relative-time";
import { PUBLISHABLE_KEY_NOTE, revealSecret } from "@/components/secret-reveal-dialog";
import { useCreateAppKeyInBrowser, useFinishSplitKeys, useRevokeAppKey, useSplitKeys, useSplitKeysSupport } from "@/lib/queries";
import { UNSUPPORTED_BROWSER, type SplitKeys } from "@/lib/split-keys";
import { cn } from "@/lib/utils";
import { SplitKeysIllustration } from "@/components/split-keys-illustration";
import { messageOf, StopMigrationDialog, TurnOn } from "@/pages/split-keys";
import { DontUseSplitKeysDialog, SplitKeysDisabled } from "@/components/split-keys-choice";
import { WaitingForRequest } from "@/components/getting-started";

type Preparation = NonNullable<SplitKeys["migration"]>;
type OldKey = Preparation["unenrolled_api_keys"][number];
type IosApp = Preparation["ios_apps"][number];

/** A server app as this page shows it: its keys made with split keys, and its old keys, which turning on revokes. */
interface ServerApp {
  appId: string;
  name: string;
  readyKeys: number;
  readyKeyLastUsedAt: string | null;
  oldKeys: OldKey[];
}

/** Where an app stands: nothing left to do, something for you to do, or waiting for your app to use what you made. */
type Progress = "done" | "todo" | "waiting";

/** An app as the list and the last step count it. */
interface AppState {
  id: string;
  name: string;
  kind: "Server" | "iOS";
  progress: Progress;
}

/** One step of an app's checklist. */
interface AppStep {
  text: ReactNode;
  done: boolean;
  /** More about the step, under its text, while it is not done. */
  detail?: ReactNode;
  /** Whether it waits for an earlier step that the gateway sees, such as a first request with the new key. */
  blocked?: boolean;
  /** What to click for it, while it is not done and not blocked. */
  action?: ReactNode;
}

/**
 * Every server app, with its old keys. An old key of an app that no longer uses
 * app keys gets no row here, since no key can be made or revoked for it: the
 * turn-on dialog still lists it.
 */
export function serverApps(preparation: Preparation): ServerApp[] {
  const rows = new Map<string, ServerApp>();
  for (const app of preparation.server_apps ?? []) {
    rows.set(app.app_id, { appId: app.app_id, name: app.name, readyKeys: app.ready_keys, readyKeyLastUsedAt: app.ready_key_last_used_at, oldKeys: [] });
  }
  for (const key of preparation.unenrolled_api_keys) rows.get(key.app_id)?.oldKeys.push(key);
  return [...rows.values()];
}

/**
 * A server app is migrated once its old keys are revoked: after a request used
 * its new key, you revoke them yourself. An app with no old key has nothing
 * to migrate.
 */
export function serverAppProgress(app: ServerApp): Progress {
  if (app.oldKeys.length === 0) return "done";
  if (app.readyKeys === 0) return "todo";
  return app.readyKeyLastUsedAt === null ? "waiting" : "todo";
}

/** An iOS app is ready once an install sent its publishable key: a version that sends one is out. */
export function iosAppProgress(app: IosApp): Progress {
  if (app.active_keys === 0) return "todo";
  return app.key_last_used_at ? "done" : "waiting";
}

/** Every app the list shows, server apps first, with where each stands. */
export function appStates(preparation: Preparation): AppState[] {
  return [
    ...serverApps(preparation).map((app) => ({ id: app.appId, name: app.name, kind: "Server" as const, progress: serverAppProgress(app) })),
    ...preparation.ios_apps.map((app) => ({ id: app.app_id, name: app.name, kind: "iOS" as const, progress: iosAppProgress(app) })),
  ];
}


/**
 * Migrate to split keys, the split keys setup (plan step 8j, phase 4). It is
 * the same for the move to V2 and for an account that turned split keys off
 * and turns them on again. With split keys off it explains them and starts
 * preparing. While the account prepares it lists every server app and iOS
 * app with its own steps, lets you make new app keys and revoke old ones
 * here, and lets you set an app aside to update after finishing. Finishing
 * the migration turns split keys on in one step, once every app is ready or
 * set aside. The sidebar's "Migrate to V2" and Settings lead here until split keys
 * are on; afterwards the page says the migration is complete.
 */
const TITLE = "Migrate to split keys";

export function SplitKeysSetupPage() {
  const split = useSplitKeys();

  if (split.isPending) return <Skeleton className="h-64 w-full" />;
  // A failed refresh keeps the page that is shown: a new key's dialog may be open on it, with its only copy.
  if (split.data === undefined) {
    return (
      <Alert variant="destructive">
        <AlertCircle />
        <AlertTitle>Could not load split keys</AlertTitle>
        <AlertDescription>{messageOf(split.error, "Reload to try again.")}</AlertDescription>
      </Alert>
    );
  }
  const data = split.data;

  if (data.mode === "on") {
    return (
      <div className="space-y-6">
        <PageHeader title={TITLE} />
        <section className="space-y-3 text-sm">
          <h2 className="flex items-center gap-2 text-base font-semibold">
            <ShieldCheck className="size-5 text-emerald-600 dark:text-emerald-400" />
            Migration complete
          </h2>
          <p>
            Split keys are on. Your provider keys open only together with a key you hold: a secret key in your
            server, a publishable key in your iOS app, or your passkey in this console.
          </p>
          <p>
            You can change split keys settings in{" "}
            <Link className="underline underline-offset-4" to="/settings/split-keys">
              Settings → Split keys
            </Link>
            .
          </p>
        </section>
      </div>
    );
  }

  // While preparing, the gateway says what each app still needs; before, the same page shows the steps ahead.
  const preparation = data.mode === "migrating" ? (data.migration ?? null) : null;
  return (
    <>
      {split.isError ? (
        <Alert variant="destructive" className="mb-6">
          <AlertCircle />
          <AlertTitle>Could not refresh</AlertTitle>
          <AlertDescription>{messageOf(split.error, "What is shown may be out of date. Refresh to try again.")}</AlertDescription>
        </Alert>
      ) : null}
      <Migration split={data} preparation={preparation} refreshing={split.isFetching} onRefresh={() => void split.refetch()} />
    </>
  );
}

/**
 * The migration as one page: how split keys work, then three steps. Before it
 * starts, step 1 makes the passkey. While preparing, step 1 is done, step 2
 * lists every app with its own steps, and step 3 finishes the migration once
 * every app is ready or you said you will update it later.
 */
function Migration({
  split,
  preparation,
  refreshing,
  onRefresh,
}: {
  split: SplitKeys;
  preparation: Preparation | null;
  refreshing: boolean;
  onRefresh: () => void;
}) {
  const [unconfirmed, setUnconfirmed] = useState<string | null>(null);
  const [declining, setDeclining] = useState(false);
  const [stopping, setStopping] = useState(false);
  // Arriving from the invitation, which already said how it works: step 1 is under way, its dialog open.
  const started = (useLocation().state as { start?: unknown } | null)?.start === true;
  const preparing = preparation !== null;
  // The apps you said you will update after finishing, remembered in this browser.
  const [later, setLater] = useState<ReadonlySet<string>>(() => readLater(split.account_id));
  const markLater = (appId: string, value: boolean) =>
    setLater((current) => {
      const next = new Set(current);
      if (value) next.add(appId);
      else next.delete(appId);
      rememberLater(split.account_id, next);
      return next;
    });
  const states = preparation === null ? [] : appStates(preparation);
  const appsDone = states.every((app) => app.progress === "done");
  const appsHandled = states.every((app) => app.progress === "done" || later.has(app.id));

  return (
    <div className="max-w-3xl space-y-10">
      <PageHeader title={TITLE} />

      {started ? null : (
        <section className="space-y-4">
          <div className="space-y-1">
            <h2 className="text-base font-semibold">How “Split Keys” works</h2>
            <p className="text-sm text-muted-foreground">
              The key that opens your provider keys is split in two halves. One stays in the gateway, the other stays with you
              and your apps. Without your half, not even the gateway can read your provider keys.
            </p>
          </div>
          <SplitKeysIllustration className="rounded-xl bg-muted/50 px-4 py-6 sm:px-6 sm:py-8" />
        </section>
      )}

      {preparing || split.turned_off_at === undefined ? null : (
        // Someone chose not to use split keys: say so before the steps, which are how to turn them on again.
        <SplitKeysDisabled />
      )}

      <section className="space-y-4">
        <div className="space-y-1">
          <h2 className="text-base font-semibold">Three steps</h2>
          <p className="text-sm text-muted-foreground">Follow these steps, and all your apps keep working without interruption during the whole migration.</p>
        </div>
        <ol className="space-y-6">
          <Step
            number={1}
            title="Make a passkey"
            state={preparing ? "done" : "current"}
            action={
              preparing ? undefined : (
                <TurnOn split={split} unconfirmed={unconfirmed} setUnconfirmed={setUnconfirmed} label="Make a passkey" defaultOpen={started} />
              )
            }
          >
            {preparing
              ? "Your passkey is made."
              : "Use Face ID, Touch ID or a security key. It unlocks your keys in this console. Nothing will break after this step."}
          </Step>
          <Step
            number={2}
            title="Update your apps"
            state={!preparing ? "next" : appsDone ? "done" : "current"}
            action={
              preparing ? (
                <AppList preparation={preparation} split={split} later={later} onLater={markLater} refreshing={refreshing} onRefresh={onRefresh} />
              ) : undefined
            }
          >
            Make a new key for each server app or iOS app, and update the app to use it. We will guide you through each
            app.
          </Step>
          <Step
            number={3}
            title="Finish the migration"
            state={preparing && appsHandled ? "current" : "next"}
            action={preparing ? <Finish preparation={preparation} states={states} later={later} /> : undefined}
          >
            When you click Finish migration, all old secret keys are revoked, and iOS apps can't get tokens without a new
            publishable key. All apps you migrated to a new secret key or a new publishable key keep working.
          </Step>
        </ol>
      </section>

      {preparing ? (
        <p className="text-xs text-muted-foreground">
          Changed your mind? <QuietAction onClick={() => setStopping(true)}>Stop the migration</QuietAction>
        </p>
      ) : split.turned_off_at === undefined ? (
        // Only while nobody has said no: after that, this page is how someone turns split keys on again.
        <p className="text-xs text-muted-foreground">
          Don't want split keys? <QuietAction onClick={() => setDeclining(true)}>Disable split keys</QuietAction>
        </p>
      ) : null}
      <DontUseSplitKeysDialog open={declining} onOpenChange={setDeclining} />
      <StopMigrationDialog open={stopping} onOpenChange={setStopping} />
    </div>
  );
}

/** Where this browser keeps the apps you chose to update later, per account. */
const laterKey = (accountId: string) => `agw.split-keys.update-later.${accountId}`;

function readLater(accountId: string): ReadonlySet<string> {
  try {
    const stored: unknown = JSON.parse(localStorage.getItem(laterKey(accountId)) ?? "[]");
    return new Set(Array.isArray(stored) ? stored.filter((id): id is string => typeof id === "string") : []);
  } catch {
    // Storage that can't be read (a private window, say): every app asks again.
    return new Set();
  }
}

function rememberLater(accountId: string, apps: ReadonlySet<string>): void {
  try {
    if (apps.size === 0) localStorage.removeItem(laterKey(accountId));
    else localStorage.setItem(laterKey(accountId), JSON.stringify([...apps]));
  } catch {
    // Not kept: the choice holds for this visit only, which is harmless.
  }
}

/** A small text action at the foot of the page, for a choice we don't recommend. */
function QuietAction({ onClick, children }: { onClick: () => void; children: ReactNode }) {
  return (
    <GuardedButton variant="link" className="h-auto p-0 text-xs text-muted-foreground underline underline-offset-4 hover:text-foreground" onClick={onClick}>
      {children}
    </GuardedButton>
  );
}

type StepState = "done" | "current" | "next";

function Step({
  number,
  title,
  state,
  action,
  children,
}: {
  number: number;
  title: string;
  state: StepState;
  /** What to do for this step, under its text: a button, or the list of apps. */
  action?: ReactNode;
  children: ReactNode;
}) {
  return (
    <li className="flex gap-3" aria-current={state === "current" ? "step" : undefined}>
      <span
        className={cn(
          "grid size-6 shrink-0 place-items-center rounded-full text-xs font-semibold",
          // A done step is a plain blue tick, as in the getting-started checklist.
          state === "done" && "text-primary",
          state === "current" && "bg-primary text-primary-foreground",
          state === "next" && "bg-muted",
        )}
      >
        {state === "done" ? <Check aria-label="Done" className="size-4" /> : <span aria-hidden>{number}</span>}
      </span>
      <div className="min-w-0 flex-1 space-y-0.5 text-sm">
        <p className="font-medium">{title}</p>
        <p className="text-muted-foreground">{children}</p>
        {action === undefined ? null : <div className="pt-3">{action}</div>}
      </div>
    </li>
  );
}

/**
 * Step 2 while preparing: one list of every app, each with its own steps.
 * Server apps come first, then iOS apps, in the order the gateway lists them.
 * The order never changes with an app's progress, so an app stays where it
 * was while you work on it.
 */
function AppList({
  preparation,
  split,
  later,
  onLater,
  refreshing,
  onRefresh,
}: {
  preparation: Preparation;
  split: SplitKeys;
  later: ReadonlySet<string>;
  onLater: (appId: string, value: boolean) => void;
  refreshing: boolean;
  onRefresh: () => void;
}) {
  const check: Recheck = { checking: refreshing, onCheck: onRefresh };
  const rows = [
    ...serverApps(preparation).map((app) => (
      <ServerAppRow key={app.appId} app={app} split={split} later={later.has(app.appId)} onLater={(value) => onLater(app.appId, value)} check={check} />
    )),
    ...preparation.ios_apps.map((app) => (
      <IosAppRow key={app.app_id} app={app} split={split} later={later.has(app.app_id)} onLater={(value) => onLater(app.app_id, value)} check={check} />
    )),
  ];
  return (
    <div className="space-y-2">
      {rows.length === 0 ? (
        <Card className="py-0">
          <p className="px-5 py-4 text-sm text-muted-foreground">You have no apps to update.</p>
        </Card>
      ) : (
        // Each app is its own card: its header and its steps belong together.
        <ul className="space-y-3" aria-label="Your apps">
          {rows}
        </ul>
      )}
    </div>
  );
}

/**
 * Step 3 while preparing: finishing waits until every app is ready, or you
 * said you will update it later.
 */
function Finish({ preparation, states, later }: { preparation: Preparation; states: AppState[]; later: ReadonlySet<string> }) {
  const [finishing, setFinishing] = useState(false);
  const left = states.filter((app) => app.progress !== "done" && !later.has(app.id));
  return (
    <div className="space-y-3">
      {left.length > 0 ? (
        <p className="text-muted-foreground">
          Review each app in the list above. Either migrate it, or tick “I'll update this app later” to confirm that it stops
          working after you finish the migration.
        </p>
      ) : null}
      <GuardedButton
        reason={left.length > 0 ? "Finish the steps for each app first, or tick that you'll update it later." : undefined}
        onClick={() => setFinishing(true)}
      >
        Finish migration
      </GuardedButton>
      <FinishDialog open={finishing} onOpenChange={setFinishing} preparation={preparation} states={states} />
    </div>
  );
}

const PROGRESS: Record<Progress | "later", { label: string; className: string }> = {
  done: { label: "Migrated", className: "text-emerald-600 dark:text-emerald-400" },
  todo: { label: "To do", className: "text-amber-600 dark:text-amber-400" },
  waiting: { label: "Waiting for a request with the new key", className: "text-sky-600 dark:text-sky-400" },
  // A decision made, not a task left: you confirmed the app stops working until you update it.
  later: { label: "Confirmed", className: "text-emerald-600 dark:text-emerald-400" },
};

/**
 * One app in the list: its name and status. An app that isn't ready shows
 * two choices: its steps, or updating it after finishing. Once you confirm
 * the second, only that choice is shown, until you untick it. A ready app
 * just says Migrated.
 */
function AppRow({
  progress,
  name,
  to,
  steps,
  later,
  onLater,
  whatStops,
}: {
  progress: Progress;
  name: string;
  to: string;
  steps: AppStep[];
  later: boolean;
  onLater: (value: boolean) => void;
  /** What stops working for this app when you finish without it. */
  whatStops: string;
}) {
  const shown = PROGRESS[progress !== "done" && later ? "later" : progress];
  const stepList = (
    <ol className="space-y-3" aria-label={`Steps for ${name}`}>
      {steps.map((step, index) => (
        // The first step comes first; once it is done, every step left that isn't blocked is yours to do.
        <AppStepRow key={index} number={index + 1} step={step} current={!step.done && !step.blocked && (index === 0 || steps[0]!.done)} />
      ))}
    </ol>
  );
  return (
    <li className="overflow-hidden rounded-xl border bg-card text-card-foreground shadow-sm">
      <div className="flex items-center gap-3 border-b bg-muted/40 px-5 py-3">
        <p className="min-w-0 flex-1 text-sm">
          <Link className="font-medium underline-offset-4 hover:underline" to={to}>
            {name}
          </Link>
        </p>
        <span className={cn("text-xs font-medium", shown.className)}>{shown.label}</span>
      </div>
      {progress === "done" ? (
        <Migrated stepsDone={steps.length > 0 && steps.every((step) => step.done)}>
          {stepList}
        </Migrated>
      ) : (
        <div className="space-y-4 px-5 py-4">
          {/* Two choices: update the app now, or let it stop working until you do. */}
          {later ? null : <AppOption title="Update the app now">{stepList}</AppOption>}
          {later ? null : (
            <div aria-hidden className="flex items-center gap-3 text-xs text-muted-foreground">
              <span className="h-px flex-1 bg-border" />
              or
              <span className="h-px flex-1 bg-border" />
            </div>
          )}
          <AppOption title="Update it later">
            <LaterChoice name={name} later={later} onLater={onLater} whatStops={whatStops} />
          </AppOption>
        </div>
      )}
    </li>
  );
}

/**
 * A migrated app's card: the header says Migrated, and the steps you did,
 * all ticked, are one click away. `stepsDone` is false for an app that had
 * nothing to migrate.
 */
function Migrated({ stepsDone, children }: { stepsDone: boolean; children: ReactNode }) {
  const [open, setOpen] = useState(false);
  if (!stepsDone) return <p className="px-5 py-4 text-sm text-muted-foreground">This app has no old keys, so there is nothing to migrate.</p>;
  return (
    <div className="space-y-4 px-5 py-3">
      <Button variant="ghost" size="sm" className="-ml-3 text-muted-foreground" aria-expanded={open} onClick={() => setOpen(!open)}>
        <ChevronDown className={cn("size-4 transition-transform", open && "rotate-180")} />
        {open ? "Hide completed steps" : "Show completed steps"}
      </Button>
      {open ? children : null}
    </div>
  );
}

/** One of an app's two choices, under its own heading. */
function AppOption({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section aria-label={title} className="space-y-3">
      <h3 className="text-sm font-medium">{title}</h3>
      {children}
    </section>
  );
}

/**
 * One step of an app: done, current (yours to do now) or next. Its details
 * and its button sit under its text.
 */
function AppStepRow({ number, step, current }: { number: number; step: AppStep; current: boolean }) {
  return (
    <li className="flex items-start gap-3 text-sm" aria-current={current ? "step" : undefined}>
      <span
        className={cn(
          "mt-px grid size-5 shrink-0 place-items-center rounded-full text-[11px] font-semibold",
          step.done && "text-primary",
          current && "bg-primary text-primary-foreground",
          !step.done && !current && "bg-muted text-muted-foreground",
        )}
      >
        {step.done ? <Check aria-label="Done" className="size-4" /> : <span aria-hidden>{number}</span>}
      </span>
      <div className="min-w-0 flex-1 space-y-1">
        <p className={current ? undefined : "text-muted-foreground"}>{step.text}</p>
        {step.done || step.detail === undefined ? null : <div className="text-xs text-muted-foreground">{step.detail}</div>}
        {step.done || step.blocked || step.action === undefined ? null : <div className="pt-1">{step.action}</div>}
      </div>
    </li>
  );
}

/** Reading the progress again, for the step that waits for a first request. */
interface Recheck {
  checking: boolean;
  onCheck: () => void;
}

/**
 * The choice to finish the migration before this app is updated, for an app
 * you can do without for a while. Ticking it asks you to confirm that the
 * app stops working until you update it.
 */
function LaterChoice({
  name,
  later,
  onLater,
  whatStops,
}: {
  name: string;
  later: boolean;
  onLater: (value: boolean) => void;
  whatStops: string;
}) {
  const id = useId();
  const [asking, setAsking] = useState(false);
  return (
    <div className="flex items-start gap-2">
      <Checkbox id={id} checked={later} onCheckedChange={(value) => (value === true ? setAsking(true) : onLater(false))} />
      <Label htmlFor={id} className="cursor-pointer text-sm leading-snug font-normal">
        I'll update this app later. It stops working when I finish the migration.
      </Label>
      <ConfirmDialog
        open={asking}
        onOpenChange={setAsking}
        title={`Let “${name}” stop working?`}
        description={
          <>
            <p>{whatStops}</p>
            <p>Confirm only if it's okay for “{name}” to stop working after the migration, until you update it.</p>
          </>
        }
        confirmLabel="Yes, it can stop working"
        destructive
        onConfirm={() => {
          onLater(true);
          setAsking(false);
        }}
      />
    </div>
  );
}

function LastUsed({ value, never = "Never used" }: { value: string | null | undefined; never?: string }) {
  if (!value) return <span>{never}</span>;
  return (
    <span>
      Last used <RelativeTime value={value} />
    </span>
  );
}

/** Where a server app sends its requests in v2, with the part that changed from v1 in bold. */
const v2Path = (appId: string) => (
  <code className="font-mono break-all">
    /<b>v2</b>/apps/{appId}/
  </code>
);

function ServerAppRow({ app, split, later, onLater, check }: { app: ServerApp; split: SplitKeys; later: boolean; onLater: (value: boolean) => void; check: Recheck }) {
  const progress = serverAppProgress(app);
  const used = app.readyKeyLastUsedAt !== null;
  // Once they are revoked, the done step still reads as you did it: one old key, as most apps have.
  const one = app.oldKeys.length <= 1;
  const steps: AppStep[] = [
    {
      text: "Make a new secret key.",
      done: app.readyKeys > 0 || used,
      // Named after the key it replaces.
      action: (
        <NewKeyButton
          appId={app.appId}
          appName={app.name}
          kind="server"
          defaultName={app.oldKeys.length === 1 ? app.oldKeys[0]!.name : `${app.name} key`}
          split={split}
        />
      ),
    },
    {
      text: "Replace the old key with the new secret key in your server code.",
      done: used,
      detail: <>Make sure your server calls the v2 endpoint: {v2Path(app.appId)}</>,
    },
    {
      text: "Test your server app by sending at least one request with the new secret key.",
      done: used,
      detail: app.readyKeys > 0 ? <WaitingForRequest {...check} /> : undefined,
    },
    {
      // Once the new key is in use, you revoke the old ones: the app is migrated only then.
      text: one
        ? "Revoke the old key to avoid confusion. It will stop working after the migration is finished anyway."
        : "Revoke the old keys to avoid confusion. They will stop working after the migration is finished anyway.",
      done: app.oldKeys.length === 0,
      blocked: !used,
      action: (
        <ul className="space-y-3" aria-label={`Old keys of ${app.name}`}>
          {app.oldKeys.map((key) => (
            <OldKeyRow key={key.id} appId={app.appId} oldKey={key} />
          ))}
        </ul>
      ),
    },
  ];
  return (
    <AppRow
      progress={progress}
      name={app.name}
      to={`/apps/${encodeURIComponent(app.appId)}/keys`}
      steps={steps}
      later={later}
      onLater={onLater}
      whatStops={
        used
          ? `When you finish the migration, the old secret ${one ? "key" : "keys"} of “${app.name}” ${one ? "is" : "are"} revoked. A server that still uses ${one ? "it" : "them"} stops working.`
          : `When you finish the migration, the old secret ${one ? "key" : "keys"} of “${app.name}” ${one ? "is" : "are"} revoked, and its server's requests are refused until it uses a new key.`
      }
    />
  );
}

function OldKeyRow({ appId, oldKey }: { appId: string; oldKey: OldKey }) {
  const revoke = useRevokeAppKey(appId);
  const [confirming, setConfirming] = useState(false);

  const confirm = async () => {
    try {
      await revoke.mutateAsync(oldKey.id);
      setConfirming(false);
      toast.success(`The old key "${oldKey.name}" was revoked.`);
    } catch (error) {
      toast.error(messageOf(error, "Could not revoke the key"));
    }
  };

  return (
    <li className="space-y-2 text-sm">
      <p className="min-w-0">
        {oldKey.name} <span className="font-mono text-xs text-muted-foreground">{oldKey.key_prefix}…</span>{" "}
        <span className="text-xs text-muted-foreground">
          · <LastUsed value={oldKey.last_used_at} />
        </span>
      </p>
      <GuardedButton size="sm" onClick={() => setConfirming(true)}>
        Revoke old key
      </GuardedButton>
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title="Revoke the old key"
        description={<p>Requests with this key are refused, usually within a minute. Make sure your server uses its new key first.</p>}
        confirmLabel="Revoke key"
        destructive
        pending={revoke.isPending}
        onConfirm={() => void confirm()}
      />
    </li>
  );
}

/** Makes a new key for a server app here, with the passkey: the gateway stores only its hash. */
function NewKeyButton({
  appId,
  appName,
  kind,
  defaultName,
  split,
}: {
  appId: string;
  appName: string;
  kind: "server" | "ios";
  /** What the name field starts with. */
  defaultName: string;
  split: SplitKeys;
}) {
  const create = useCreateAppKeyInBrowser(appId, kind);
  const ios = kind === "ios";
  const supported = useSplitKeysSupport(true);
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState("");

  const submit = async () => {
    try {
      const key = await create.mutateAsync({ split, name: name.trim() });
      setNaming(false);
      // Shown at the console's root: once the key exists, this step is done and its button goes away.
      revealSecret({
        title: `Copy your new ${ios ? "publishable" : "secret"} key now`,
        description: ios ? (
          PUBLISHABLE_KEY_NOTE
        ) : (
          <>
            Keep this key secret. Never put it in an iOS app. This is the only time the key is available — you will not see it
            again. Put it in your server in place of the old key. It was made in this browser, and the gateway stores only its hash.
          </>
        ),
        label: ios ? "Publishable key" : "Secret key",
        secret: key,
        // The plaintext also sits in the mutation's cached result; drop it.
        onAcknowledge: () => create.reset(),
      });
    } catch (error) {
      toast.error(messageOf(error, "Could not make the key"));
    }
  };

  return (
    <>
      <GuardedButton
        size="sm"
        reason={supported === false ? "This browser can't use split keys." : undefined}
        onClick={() => {
          setName(defaultName.slice(0, 100));
          setNaming(true);
        }}
      >
        <Plus className="size-4" />
        New key
      </GuardedButton>
      <FormDialog
        open={naming}
        onOpenChange={setNaming}
        title={`New key for ${appName}`}
        description="Your passkey unlocks your keys, and the key is made in this browser. The gateway stores only its hash."
        submitLabel="Make key"
        pending={create.isPending || supported === undefined}
        disabled={!name.trim() || supported === false}
        onSubmit={() => void submit()}
      >
        {supported === false ? (
          <Alert variant="destructive">
            <AlertCircle />
            <AlertTitle>A supported browser is needed</AlertTitle>
            <AlertDescription>{UNSUPPORTED_BROWSER}</AlertDescription>
          </Alert>
        ) : null}
        <Field label="Key name" htmlFor={`new-key-${appId}`} hint="Name it so you can tell keys apart in the list.">
          <Input
            id={`new-key-${appId}`}
            value={name}
            maxLength={100}
            autoFocus
            autoComplete="off"
            onChange={(event) => setName(event.target.value)}
          />
        </Field>
      </FormDialog>
    </>
  );
}

function IosAppRow({ app, split, later, onLater, check }: { app: IosApp; split: SplitKeys; later: boolean; onLater: (value: boolean) => void; check: Recheck }) {
  const keys = `/apps/${encodeURIComponent(app.app_id)}/keys`;
  const used = Boolean(app.key_last_used_at);
  const steps: AppStep[] = [
    {
      text: "Make a new publishable key.",
      done: app.active_keys > 0,
      action: <NewKeyButton appId={app.app_id} appName={app.name} kind="ios" defaultName="First version" split={split} />,
    },
    {
      text: "Release an app update with the new publishable key configured.",
      done: used,
      detail: "Make sure to use the Swift package 2.x or newer. Version 1.x is not supported.",
    },
    {
      text: "Test your iOS app by sending at least one request from the updated version.",
      done: used,
      detail: app.active_keys > 0 ? <WaitingForRequest {...check} /> : undefined,
    },
  ];
  return (
    <AppRow
      progress={iosAppProgress(app)}
      name={app.name}
      to={keys}
      steps={steps}
      later={later}
      onLater={onLater}
      whatStops={`When you finish the migration, installs of “${app.name}” that send no publishable key can't get new tokens, so they stop working within an hour.`}
    />
  );
}

/**
 * Finishing the migration, which turns split keys on, after a summary of what
 * happens to each old key and each app, which you confirm with a tick.
 */
function FinishDialog({
  open,
  onOpenChange,
  preparation,
  states,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  preparation: Preparation;
  states: AppState[];
}) {
  const finish = useFinishSplitKeys();
  const oldKeys = preparation.unenrolled_api_keys;
  // Finishing waits until every app is migrated or set aside, so every app that isn't migrated is set aside.
  const stopping = states.filter((app) => app.progress !== "done");
  const working = states.filter((app) => app.progress === "done");
  // A tick for each part that breaks something. Each holds for the list it was given against: a list read again with
  // any change needs a new tick.
  const appsShown = JSON.stringify(stopping.map((app) => app.id));
  const keysShown = JSON.stringify(oldKeys.map((key) => key.id));
  const [appsAckFor, setAppsAckFor] = useState<string | null>(null);
  const [keysAckFor, setKeysAckFor] = useState<string | null>(null);
  const appsAck = appsAckFor === appsShown;
  const keysAck = keysAckFor === keysShown;
  const confirmed = (stopping.length === 0 || appsAck) && (oldKeys.length === 0 || keysAck);
  const close = (next: boolean) => {
    if (!next) {
      setAppsAckFor(null);
      setKeysAckFor(null);
    }
    onOpenChange(next);
  };

  const confirm = async () => {
    try {
      const result = await finish.mutateAsync({ unenrolled_api_keys: oldKeys.map((key) => key.id) });
      close(false);
      const revoked = result.revoked_api_keys.length;
      toast.success(
        revoked === 0 ? "Migration finished. Only the new keys work now." : `Migration finished. ${revoked} old ${revoked === 1 ? "key was" : "keys were"} revoked.`,
      );
    } catch (error) {
      // The state is read again either way, so the summary here is current for the next try.
      toast.error(messageOf(error, "Could not finish the migration"));
    }
  };

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent className="sm:max-w-xl">
        <DialogHeader>
          <DialogTitle>Finish the migration</DialogTitle>
        </DialogHeader>
        <DialogBody className="space-y-5 text-sm">
          <p>After you click Finish migration, this is what happens:</p>
          {stopping.length > 0 ? (
            <SummaryTable
              title="These apps stop working until you update them"
              columns={["App", "Type"]}
              acknowledge={
                <Acknowledge id="finish-apps" checked={appsAck} onChange={(value) => setAppsAckFor(value ? appsShown : null)}>
                  I acknowledge that all these apps will stop working until I update them, when I click Finish migration.
                </Acknowledge>
              }
            >
              {stopping.map((app) => (
                <AppSummaryRow key={app.id} app={app} />
              ))}
            </SummaryTable>
          ) : null}
          {oldKeys.length > 0 ? (
            <SummaryTable
              title="These old keys will be revoked when you click Finish migration"
              columns={["Key", "App", "Last used"]}
              acknowledge={
                <Acknowledge id="finish-keys" checked={keysAck} onChange={(value) => setKeysAckFor(value ? keysShown : null)}>
                  I acknowledge that these keys will be revoked when I click Finish migration.
                </Acknowledge>
              }
            >
              {oldKeys.map((key) => (
                <TableRow key={key.id}>
                  <TableCell>
                    {key.name} <span className="font-mono text-xs text-muted-foreground">{key.key_prefix}…</span>
                  </TableCell>
                  <TableCell>{key.app_name}</TableCell>
                  <TableCell className="text-muted-foreground">
                    <LastUsed value={key.last_used_at} never="Never" />
                  </TableCell>
                </TableRow>
              ))}
            </SummaryTable>
          ) : null}
          {working.length > 0 ? (
            <SummaryTable title="These apps are migrated and keep working" columns={["App", "Type"]}>
              {working.map((app) => (
                <AppSummaryRow key={app.id} app={app} />
              ))}
            </SummaryTable>
          ) : null}
        </DialogBody>
        <DialogFooter>
          <Button variant="outline" onClick={() => close(false)}>
            Cancel
          </Button>
          <Button disabled={!confirmed || finish.isPending} onClick={() => void confirm()}>
            {finish.isPending ? <Loader2 className="size-4 animate-spin" /> : null}
            Confirm and finish migration
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

/** A tick under a part of the finish summary that breaks something. */
function Acknowledge({
  id,
  checked,
  onChange,
  children,
}: {
  id: string;
  checked: boolean;
  onChange: (value: boolean) => void;
  children: ReactNode;
}) {
  return (
    <div className="flex items-start gap-2 pt-1">
      <Checkbox id={id} checked={checked} onCheckedChange={(value) => onChange(value === true)} />
      {/* Red: each tick accepts that something stops working. */}
      <Label htmlFor={id} className="text-sm leading-snug font-normal text-destructive">
        {children}
      </Label>
    </div>
  );
}

/** One part of the finish summary: a heading and a table, and a tick to acknowledge it when it breaks something. */
function SummaryTable({ title, columns, acknowledge, children }: { title: string; columns: string[]; acknowledge?: ReactNode; children: ReactNode }) {
  return (
    <section className="space-y-1.5">
      <h3 className="font-medium">{title}</h3>
      <div className="overflow-hidden rounded-lg border">
        <Table aria-label={title} className="text-xs [--table-inset:0.75rem]">
          <TableHeader className="bg-muted/50">
            <TableRow>
              {columns.map((column) => (
                <TableHead key={column} className="h-8 text-xs">
                  {column}
                </TableHead>
              ))}
            </TableRow>
          </TableHeader>
          <TableBody>{children}</TableBody>
        </Table>
      </div>
      {acknowledge}
    </section>
  );
}

function AppSummaryRow({ app }: { app: AppState }) {
  return (
    <TableRow>
      <TableCell>{app.name}</TableCell>
      <TableCell className="text-muted-foreground">{app.kind}</TableCell>
    </TableRow>
  );
}
