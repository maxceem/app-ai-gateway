import { useState, type ReactNode } from "react";
import { Link, useLocation } from "react-router-dom";
import {
  AlertCircle,
  Check,
  CircleCheck,
  CircleDashed,
  Clock,
  Loader2,
  Plus,
  RefreshCw,
  ShieldCheck,
} from "lucide-react";
import { toast } from "sonner";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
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
import { SecretRevealDialog } from "@/components/secret-reveal-dialog";
import { useCreateAppKeyInBrowser, useFinishSplitKeys, useRevokeAppKey, useSplitKeys, useSplitKeysSupport } from "@/lib/queries";
import { UNSUPPORTED_BROWSER, type SplitKeys } from "@/lib/split-keys";
import { cn } from "@/lib/utils";
import { SplitKeysIllustration } from "@/components/split-keys-illustration";
import { messageOf, StopMigrationDialog, TurnOn } from "@/pages/split-keys";
import { DontUseSplitKeysDialog, SplitKeysDisabled } from "@/components/split-keys-choice";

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

export function serverAppProgress(app: ServerApp): { progress: Progress; next: string } {
  if (app.oldKeys.length === 0) return { progress: "done", next: "" };
  if (app.readyKeys === 0) return { progress: "todo", next: "Make a new secret key, and put it in your server." };
  if (app.readyKeyLastUsedAt === null) return { progress: "waiting", next: "Put the new key in your server. This updates once a request uses it." };
  return { progress: "todo", next: `Your server uses the new key. Revoke the old ${app.oldKeys.length === 1 ? "one" : "ones"}.` };
}

export function iosAppProgress(app: IosApp): { progress: Progress; next: string } {
  if (app.active_keys === 0) return { progress: "todo", next: "Make a new publishable key, and release an app update that includes it." };
  if (!app.key_last_used_at) return { progress: "waiting", next: "Release an app update that includes the new key. This updates once an install sends it." };
  return { progress: "done", next: "" };
}

/**
 * Migrate to split keys, the split keys setup (plan step 8j, phase 4). It is
 * the same for the move to V2 and for an account that turned split keys off
 * and turns them on again. With split keys off it explains them and starts
 * preparing. While the account prepares
 * it lists every server app and iOS app with what each still needs, lets you
 * make new app keys and revoke old ones here, and turns split keys on in one
 * step. The sidebar's "Migrate to V2" and Settings lead here until split keys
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
        <Card>
          <CardHeader>
            <CardTitle className="flex items-center gap-2">
              <ShieldCheck className="size-5 text-emerald-600 dark:text-emerald-400" />
              Migration complete
            </CardTitle>
            <CardDescription>
              Split keys are on. Your provider keys open only together with a key you hold: a secret key in
              your server, a publishable key in your iOS app, or your passkey in this console.
            </CardDescription>
          </CardHeader>
          <CardContent className="text-sm text-muted-foreground">
            Manage your passkeys, or rotate your root, in{" "}
            <Link className="underline underline-offset-4" to="/settings/split-keys">
              Settings → Split keys
            </Link>
            .
          </CardContent>
        </Card>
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
 * lists every app with what it still needs, and step 3 turns split keys on.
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
            state={preparing ? "current" : "next"}
            action={preparing ? <AppList preparation={preparation} split={split} refreshing={refreshing} onRefresh={onRefresh} /> : undefined}
          >
            Make new keys for each server app or iOS app you use, and update the code that calls the gateway. We will
            guide you through each app.
          </Step>
          <Step number={3} title="Finish the migration" state="next" action={preparing ? <Finish preparation={preparation} /> : undefined}>
            One click, and from then on all your apps call the gateway only the new, safer way, with split keys.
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
          state === "done" && "bg-emerald-500/15 text-emerald-600 dark:text-emerald-400",
          state === "current" && "bg-primary text-primary-foreground",
          state === "next" && "bg-muted",
        )}
      >
        {state === "done" ? <Check aria-label="Done" className="size-3.5" /> : <span aria-hidden>{number}</span>}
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
 * Step 2 while preparing: one list of every app, with what each still needs.
 * What needs you comes first, then what waits for your app, then what is
 * ready, which only says so.
 */
function AppList({
  preparation,
  split,
  refreshing,
  onRefresh,
}: {
  preparation: Preparation;
  split: SplitKeys;
  refreshing: boolean;
  onRefresh: () => void;
}) {
  const rows = [
    ...serverApps(preparation).map((app) => ({ progress: serverAppProgress(app).progress, row: <ServerAppRow key={app.appId} app={app} split={split} /> })),
    ...preparation.ios_apps.map((app) => ({ progress: iosAppProgress(app).progress, row: <IosAppRow key={app.app_id} app={app} /> })),
  ];
  const order: Record<Progress, number> = { todo: 0, waiting: 1, done: 2 };
  rows.sort((a, b) => order[a.progress] - order[b.progress]);
  return (
    <div className="space-y-2">
      <Card className="gap-0 py-0">
        {rows.length === 0 ? (
          <p className="px-5 py-4 text-sm text-muted-foreground">You have no apps to update.</p>
        ) : (
          <ul className="divide-y" aria-label="Your apps">
            {rows.map((entry) => entry.row)}
          </ul>
        )}
      </Card>
      {/* A new key's first use shows up here; this checks again without reloading the page. */}
      <Button size="sm" variant="ghost" className="-ml-3 text-muted-foreground" disabled={refreshing} onClick={onRefresh}>
        <RefreshCw className={cn("size-4", refreshing && "animate-spin")} />
        Refresh
      </Button>
    </div>
  );
}

/** Step 3 while preparing: how many apps aren't ready, and turning split keys on. */
function Finish({ preparation }: { preparation: Preparation }) {
  const [turningOn, setTurningOn] = useState(false);
  const left =
    serverApps(preparation).filter((app) => serverAppProgress(app).progress !== "done").length +
    preparation.ios_apps.filter((app) => iosAppProgress(app).progress !== "done").length;
  return (
    <div className="space-y-3">
      <p className="text-muted-foreground">
        {left === 0 ? "All apps are ready." : `${left === 1 ? "1 app isn't" : `${left} apps aren't`} ready yet. You can still turn on: you'll see what stops working first.`}
      </p>
      <GuardedButton onClick={() => setTurningOn(true)}>Turn split keys on</GuardedButton>
      <TurnOnDialog open={turningOn} onOpenChange={setTurningOn} preparation={preparation} />
    </div>
  );
}

const PROGRESS: Record<Progress, { label: string; icon: typeof CircleCheck; className: string }> = {
  done: { label: "Ready", icon: CircleCheck, className: "border-emerald-500/40 text-emerald-600 dark:text-emerald-400" },
  todo: { label: "To do", icon: CircleDashed, className: "border-amber-500/40 text-amber-600 dark:text-amber-400" },
  waiting: { label: "Waiting for your app", icon: Clock, className: "border-sky-500/40 text-sky-600 dark:text-sky-400" },
};

/**
 * One app in the list: its status mark, name and kind, and what to do next
 * only when there is something. A ready app just says Ready.
 */
function AppRow({ progress, name, to, kind, next, action, children }: { progress: Progress; name: string; to: string; kind: string; next: string; action?: ReactNode; children?: ReactNode }) {
  const { icon: Icon, className, label } = PROGRESS[progress];
  return (
    <li className="flex gap-3 px-5 py-4">
      <Icon aria-label={label} className={cn("mt-0.5 size-4 shrink-0", className)} />
      <div className="min-w-0 flex-1 space-y-2">
        <div className="flex flex-wrap items-center justify-between gap-x-3 gap-y-2">
          <div className="min-w-0">
            <p className="text-sm">
              <Link className="font-medium underline-offset-4 hover:underline" to={to}>
                {name}
              </Link>
              <span className="ml-2 text-xs text-muted-foreground">{kind}</span>
            </p>
            {progress === "done" ? null : <p className="text-sm text-muted-foreground">{next}</p>}
          </div>
          {progress === "done" ? <span className="text-sm text-muted-foreground">Ready</span> : action}
        </div>
        {children}
      </div>
    </li>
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

function ServerAppRow({ app, split }: { app: ServerApp; split: SplitKeys }) {
  const { progress, next } = serverAppProgress(app);
  // The old keys are named only when it is time to revoke them: the new key is in use.
  const revoking = app.readyKeys > 0 && app.readyKeyLastUsedAt !== null;
  return (
    <AppRow
      progress={progress}
      name={app.name}
      to={`/apps/${encodeURIComponent(app.appId)}/keys`}
      kind="Server"
      next={next}
      action={app.readyKeys === 0 ? <NewKeyButton app={app} split={split} /> : null}
    >
      {revoking && app.oldKeys.length > 0 ? (
        <ul className="space-y-1" aria-label={`Old keys of ${app.name}`}>
          {app.oldKeys.map((key) => (
            <OldKeyRow key={key.id} appId={app.appId} oldKey={key} />
          ))}
        </ul>
      ) : null}
    </AppRow>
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
    <li className="flex flex-wrap items-center justify-between gap-2 text-sm">
      <span className="min-w-0 text-muted-foreground">
        <span className="text-foreground">{oldKey.name}</span> <span className="font-mono text-xs">{oldKey.key_prefix}…</span> ·{" "}
        <LastUsed value={oldKey.last_used_at} />
      </span>
      <GuardedButton variant="outline" size="sm" aria-label={`Revoke ${oldKey.name}`} onClick={() => setConfirming(true)}>
        Revoke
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
function NewKeyButton({ app, split }: { app: ServerApp; split: SplitKeys }) {
  const create = useCreateAppKeyInBrowser(app.appId);
  const supported = useSplitKeysSupport(true);
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState("");
  const [created, setCreated] = useState<string | null>(null);

  const submit = async () => {
    try {
      setCreated(await create.mutateAsync({ split, name: name.trim() }));
      setNaming(false);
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
          setName((app.oldKeys.length === 1 ? app.oldKeys[0]!.name : `${app.name} key`).slice(0, 100));
          setNaming(true);
        }}
      >
        <Plus className="size-4" />
        New key
      </GuardedButton>
      <FormDialog
        open={naming}
        onOpenChange={setNaming}
        title={`New key for ${app.name}`}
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
        <Field label="Key name" htmlFor={`new-key-${app.appId}`} hint="Name it so you can tell keys apart in the list.">
          <Input
            id={`new-key-${app.appId}`}
            value={name}
            maxLength={100}
            autoFocus
            autoComplete="off"
            onChange={(event) => setName(event.target.value)}
          />
        </Field>
      </FormDialog>
      <SecretRevealDialog
        open={created !== null}
        title="Copy your new secret key now"
        description={
          <>
            Keep this key secret. Never put it in an iOS app. This is the only time the key is available — you will not see it
            again. Put it in your server in place of the old key. It was made in this browser, and the gateway stores only its hash.
          </>
        }
        label="Secret key"
        secret={created ?? ""}
        onAcknowledge={() => {
          setCreated(null);
          // The plaintext also sits in the mutation's cached result; drop it.
          create.reset();
        }}
      />
    </>
  );
}

function IosAppRow({ app }: { app: IosApp }) {
  const { progress, next } = iosAppProgress(app);
  const keys = `/apps/${encodeURIComponent(app.app_id)}/keys`;
  return (
    <AppRow
      progress={progress}
      name={app.name}
      to={keys}
      kind="iOS"
      next={next}
      action={
        app.active_keys === 0 ? (
          <Button size="sm" asChild>
            <Link to={keys} state={{ newKey: true }}>
              <Plus className="size-4" />
              New key
            </Link>
          </Button>
        ) : null
      }
    />
  );
}

/** Turning split keys on, after a warning that lists exactly what stops working. */
function TurnOnDialog({ open, onOpenChange, preparation }: { open: boolean; onOpenChange: (open: boolean) => void; preparation: Preparation }) {
  const finish = useFinishSplitKeys();
  const oldKeys = preparation.unenrolled_api_keys;
  const noKey = preparation.ios_apps.filter((app) => app.active_keys === 0);
  const unused = preparation.ios_apps.filter((app) => app.active_keys > 0 && !app.key_last_used_at);
  // The tick holds for the list it was given against: a list read again with any change needs a new tick.
  const shown = JSON.stringify([oldKeys.map((key) => key.id), noKey.map((app) => app.app_id), unused.map((app) => app.app_id)]);
  const [understoodFor, setUnderstoodFor] = useState<string | null>(null);
  const understood = understoodFor === shown;
  const setUnderstood = (value: boolean) => setUnderstoodFor(value ? shown : null);
  const close = (next: boolean) => {
    if (!next) setUnderstood(false);
    onOpenChange(next);
  };

  const confirm = async () => {
    try {
      const result = await finish.mutateAsync({ unenrolled_api_keys: oldKeys.map((key) => key.id) });
      close(false);
      const revoked = result.revoked_api_keys.length;
      toast.success(revoked === 0 ? "Split keys are on." : `Split keys are on. ${revoked} old ${revoked === 1 ? "key was" : "keys were"} revoked.`);
    } catch (error) {
      // The state is read again either way, so the list here is current for the next try.
      toast.error(messageOf(error, "Could not turn split keys on"));
    }
  };

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Turn split keys on</DialogTitle>
        </DialogHeader>
        <DialogBody className="space-y-4 text-sm">
          <p className="text-muted-foreground">
            Your provider keys are locked so that only your credentials open them. This is the one step that stops things that
            worked before. Read what stops working:
          </p>
          <ul className="list-disc space-y-2 pl-5">
            {oldKeys.length > 0 ? (
              <li>
                These old secret keys are revoked:
                <ul className="mt-1 list-[circle] pl-5" aria-label="Old secret keys turning on revokes">
                  {oldKeys.map((key) => (
                    <li key={key.id}>
                      {key.name} <span className="font-mono text-xs">{key.key_prefix}…</span> ({key.app_name}) ·{" "}
                      <span className="text-muted-foreground">
                        <LastUsed value={key.last_used_at} />
                      </span>
                    </li>
                  ))}
                </ul>
              </li>
            ) : null}
            {noKey.length > 0 ? (
              <li>
                These iOS apps have no publishable key, so none of their installs can get a new token:
                <ul className="mt-1 list-[circle] pl-5" aria-label="iOS apps without a key">
                  {noKey.map((app) => (
                    <li key={app.app_id}>{app.name}</li>
                  ))}
                </ul>
              </li>
            ) : null}
            {unused.length > 0 ? (
              <li>
                No install has sent the new key yet for these iOS apps, so their current versions may stop getting tokens:
                <ul className="mt-1 list-[circle] pl-5" aria-label="iOS apps whose key is not used yet">
                  {unused.map((app) => (
                    <li key={app.app_id}>{app.name}</li>
                  ))}
                </ul>
              </li>
            ) : null}
            {preparation.ios_apps.length > 0 ? <li>Installs of an iOS app version that sends no publishable key can't get a new token.</li> : null}
            <li>A token given without its app's credential stops working until the app gets a new one, within an hour.</li>
            <li>A job still running, such as a fal job, is no longer checked, and keeps its estimated charge.</li>
          </ul>
          <div className="flex items-start gap-2">
            <Checkbox id="turn-on-understood" checked={understood} onCheckedChange={(value) => setUnderstood(value === true)} />
            <Label htmlFor="turn-on-understood" className="text-sm leading-snug font-normal">
              I understand that what is listed here stops working.
            </Label>
          </div>
        </DialogBody>
        <DialogFooter>
          <Button variant="outline" onClick={() => close(false)}>
            Cancel
          </Button>
          <Button disabled={!understood || finish.isPending} onClick={() => void confirm()}>
            {finish.isPending ? <Loader2 className="size-4 animate-spin" /> : null}
            Turn split keys on
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
