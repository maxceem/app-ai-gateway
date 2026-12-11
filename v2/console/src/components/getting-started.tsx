import { useState, type ReactNode } from "react";
import { Check, ExternalLink, RefreshCw } from "lucide-react";
import { Link } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { GuardedButton } from "@/components/guarded-button";
import { FirstRequestDialog, QUICKSTART_URL } from "@/components/first-request";
import { NewAppDialog } from "@/pages/apps";
import { AddProviderButton } from "@/pages/providers";
import { currentMonth } from "@/lib/format";
import { useAccountUsage, useApps, useProviders } from "@/lib/queries";
import { cn } from "@/lib/utils";


/**
 * One row of the checklist: its number, what to do, and the control that does
 * it, or a check in the control's place once it is done. A finished step
 * keeps its place and its number, so someone coming back sees what they have
 * done as readily as what is left.
 */
function Step({
  index,
  label,
  done,
  completedLabel,
  action,
  children,
}: {
  index: number;
  label: string;
  done: boolean;
  completedLabel: string;
  action?: ReactNode;
  children?: ReactNode;
}) {
  return (
    <li className="grid grid-cols-[auto_minmax(0,1fr)_auto] items-center gap-x-2.5 gap-y-1.5 px-1 py-1">
      <span aria-hidden className="tabular w-3 text-right text-xs font-semibold text-muted-foreground">
        {index}
      </span>
      <span className={cn("truncate text-sm font-medium", done && "text-muted-foreground")}>{label}</span>
      <span className="flex h-6 shrink-0 items-center">
        {done ? (
          <span role="img" aria-label={completedLabel} className="flex size-6 items-center justify-center text-primary">
            <Check className="size-4" aria-hidden />
          </span>
        ) : (
          action
        )}
      </span>
      {children ? <div className="col-span-2 col-start-2 min-w-0">{children}</div> : null}
    </li>
  );
}

/**
 * The third step's state for as long as the checklist exists. Nothing in the
 * console can finish it: the first request does, from the app.
 *
 * v1 asked again every 15 seconds. v2 reads it once per load and again on
 * "Check again", as the app's first-call check does (owner, 2026-11-22), so
 * the dot does not pulse.
 */
export function WaitingForRequest({
  checking,
  onCheck,
  label = "Waiting for the first request",
}: {
  checking: boolean;
  onCheck: () => void;
  /** What it waits for, without the trailing dots. */
  label?: string;
}) {
  // A check can finish in a few milliseconds, too fast to see. A click spins the arrows for at
  // least one full turn, and they stop only at the end of a turn, once the check is done.
  const [spinning, setSpinning] = useState(false);
  return (
    <div className="flex items-center gap-1">
      <p className="flex items-center gap-2 text-xs text-muted-foreground" role="status" aria-label={label}>
        <span aria-hidden className="relative inline-flex size-2 rounded-full bg-primary" />
        {label}…
      </p>
      <Button
        variant="ghost"
        size="icon-xs"
        aria-label="Check again"
        title="Check again"
        disabled={checking || spinning}
        onClick={() => {
          setSpinning(true);
          onCheck();
        }}
      >
        <RefreshCw
          className={cn((checking || spinning) && "animate-spin")}
          onAnimationIteration={() => {
            if (!checking) setSpinning(false);
          }}
        />
      </Button>
    </div>
  );
}

/** The steps, read only while the panel is up. */
function Checklist({ checking, onCheck }: { checking: boolean; onCheck: () => void }) {
  const providers = useProviders();
  const apps = useApps();
  const [creating, setCreating] = useState(false);
  const [exampleOpen, setExampleOpen] = useState(false);

  const hasProvider = (providers.data?.providers.length ?? 0) > 0;
  const hasApp = (apps.data?.apps.length ?? 0) > 0;
  const ready = hasProvider && hasApp;

  return (
    // A card rather than a section of the rail: the rail's sections are permanent, and this one is passing through.
    <section aria-label="Start in 3 steps" className="mx-3 mb-3 rounded-lg border border-sidebar-border bg-sidebar-accent/40 px-2 py-2.5">
      <h2 className="px-1 pb-1.5 text-xs font-semibold text-muted-foreground">Start in 3 steps</h2>
      <ol>
        <Step index={1} label="Add provider" done={hasProvider} completedLabel="Provider added" action={<AddProviderButton size="xs" label="Add" />} />
        <Step
          index={2}
          label="Create app"
          done={hasApp}
          completedLabel="App created"
          action={
            <GuardedButton size="xs" onClick={() => setCreating(true)}>
              Create
            </GuardedButton>
          }
        />
        <Step index={3} label="Send a request" done={false} completedLabel="Received">
          {ready ? (
            <div className="space-y-2">
              <Button size="xs" variant="outline" onClick={() => setExampleOpen(true)}>
                Show code example
              </Button>
              <WaitingForRequest checking={checking} onCheck={onCheck} />
            </div>
          ) : (
            <Button asChild size="xs" variant="outline">
              <a href={QUICKSTART_URL} target="_blank" rel="noopener">
                Quickstart
                <ExternalLink />
              </a>
            </Button>
          )}
        </Step>
      </ol>

      <NewAppDialog open={creating} onOpenChange={setCreating} />

      <FirstRequestDialog apps={apps.data?.apps ?? []} open={exampleOpen} onOpenChange={setExampleOpen} />
    </section>
  );
}

/** Whether the person asked for less motion. Without a way to tell, as in tests, it closes at once. */
function prefersLessMotion(): boolean {
  return typeof window.matchMedia !== "function" || window.matchMedia("(prefers-reduced-motion: reduce)").matches;
}

/**
 * The checklist once the first request has landed while it was on screen: every
 * step ticked and a line that says so. It stays until "Done", with no timer,
 * since the person is often in their terminal or app when the request lands.
 * "Done" folds it away; with less motion asked for, it just goes.
 */
function AllSet({ usageLink, onDone }: { usageLink: string; onDone: () => void }) {
  const [closing, setClosing] = useState(false);
  return (
    <div
      className={cn(
        "grid transition-[grid-template-rows,opacity] duration-200 ease-out motion-reduce:transition-none",
        closing ? "grid-rows-[0fr] opacity-0" : "grid-rows-[1fr]",
      )}
      onTransitionEnd={(event) => {
        if (closing && event.target === event.currentTarget) onDone();
      }}
    >
      <div className="min-h-0 overflow-hidden">
        <section aria-label="You’re all set" className="mx-3 mb-3 rounded-lg border border-sidebar-border bg-sidebar-accent/40 px-2 py-2.5">
          <h2 className="px-1 pb-1.5 text-xs font-semibold">You’re all set</h2>
          <ol>
            <Step index={1} label="Add provider" done completedLabel="Provider added" />
            <Step index={2} label="Create app" done completedLabel="App created" />
            <Step index={3} label="Send a request" done completedLabel="Received" />
          </ol>
          <p role="status" className="px-1 pt-1.5 text-xs text-muted-foreground">
            Your first request reached the gateway.
          </p>
          <div className="flex items-center justify-between gap-2 px-1 pt-2">
            <Button asChild size="xs" variant="outline">
              <Link to={usageLink}>See usage</Link>
            </Button>
            <Button
              size="xs"
              onClick={() => {
                if (prefersLessMotion()) onDone();
                else setClosing(true);
              }}
            >
              Done
            </Button>
          </div>
        </section>
      </div>
    </div>
  );
}

/**
 * v1's first-run checklist, in the sidebar until the account's first request
 * lands. Completion is read from the data, not remembered: the account has a
 * provider, has an app, has made a call. So it is right for someone who did
 * any of it elsewhere, such as with the CLI.
 *
 * "Has made a call" is the account usage's `first_usage_day`, which is null
 * only while the account has never made one (v1's `has_proxied_requests`).
 * The same read as the apps page's, so on that page it costs nothing extra.
 *
 * A first request that lands while the checklist is on screen turns it into
 * "You’re all set" until "Done". Nothing is stored: on the next load the
 * account has a request, so neither shows. One made before the page loaded
 * shows nothing, as the person never saw the checklist wait for it.
 */
export function GettingStarted() {
  const usage = useAccountUsage(currentMonth());
  const [sawWaiting, setSawWaiting] = useState(false);
  const [done, setDone] = useState(false);
  if (!usage.isSuccess) return null;
  const waiting = usage.data.first_usage_day === null;
  if (waiting) {
    if (!sawWaiting) setSawWaiting(true);
    return <Checklist checking={usage.isFetching} onCheck={() => void usage.refetch({ cancelRefetch: false })} />;
  }
  if (!sawWaiting || done) return null;
  // The app that made the request, when there is one to open; otherwise the apps page, with the month's totals.
  const app = usage.data.apps.find((line) => !line.deleted);
  return <AllSet usageLink={app ? `/apps/${encodeURIComponent(app.app_id)}/usage` : "/apps"} onDone={() => setDone(true)} />;
}
