import { useState, type ReactNode } from "react";
import { Check, ExternalLink, RefreshCw } from "lucide-react";
import { Button } from "@/components/ui/button";
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { GuardedButton } from "@/components/guarded-button";
import { SnippetExamples } from "@/pages/app-detail";
import { NewAppDialog } from "@/pages/apps";
import { AddProviderButton } from "@/pages/providers";
import { currentMonth } from "@/lib/format";
import { useAccountUsage, useApps, useProviders } from "@/lib/queries";
import type { App } from "@/lib/types";
import { cn } from "@/lib/utils";

/** Where the docs walk through the first request end to end. */
export const QUICKSTART_URL = "https://docs.appaigateway.com/quickstart/";
/** The Swift package guide: adding it, choosing an auth mode, sending a request. */
const IOS_GUIDE_URL = "https://docs.appaigateway.com/integrate/ios/";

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
 * console can finish it: the whole panel goes once the first request lands.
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

/** The oldest app: the one the first request is most likely to come from. */
function oldestApp(apps: readonly App[]): App | undefined {
  return apps.reduce<App | undefined>((first, app) => (!first || app.created_at < first.created_at ? app : first), undefined);
}

/** The steps, read only while the panel is up. */
function Checklist({ checking, onCheck }: { checking: boolean; onCheck: () => void }) {
  const providers = useProviders();
  const apps = useApps();
  const [creating, setCreating] = useState(false);
  const [exampleOpen, setExampleOpen] = useState(false);

  const hasProvider = (providers.data?.providers.length ?? 0) > 0;
  const firstApp = oldestApp(apps.data?.apps ?? []);
  const ready = hasProvider && firstApp !== undefined;
  const ios = firstApp?.config.authentication.type === "apple_app_attest";

  return (
    // A card rather than a section of the rail: the rail's sections are permanent, and this one is passing through.
    <section aria-label="Start in 3 steps" className="mx-3 mb-3 rounded-lg border border-sidebar-border bg-sidebar-accent/40 px-2 py-2.5">
      <h2 className="px-1 pb-1.5 text-xs font-semibold text-muted-foreground">Start in 3 steps</h2>
      <ol>
        <Step index={1} label="Add provider" done={hasProvider} completedLabel="Provider added" action={<AddProviderButton size="xs" label="Add" />} />
        <Step
          index={2}
          label="Create app"
          done={firstApp !== undefined}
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

      {firstApp ? (
        <Dialog open={exampleOpen} onOpenChange={setExampleOpen}>
          <DialogContent className="sm:max-w-2xl" dismissOnOutsideInteraction aria-describedby={undefined}>
            <DialogHeader>
              <DialogTitle>Send your first request</DialogTitle>
            </DialogHeader>
            <DialogBody className="space-y-3 text-sm">
              {/* The gateway's own examples for this app, the same ones its Overview shows. */}
              <SnippetExamples appId={firstApp.id} />
              <p className="text-sm text-muted-foreground">
                <a
                  href={ios ? IOS_GUIDE_URL : QUICKSTART_URL}
                  target="_blank"
                  rel="noreferrer noopener"
                  className="inline-flex items-center gap-0.5 underline decoration-border underline-offset-4 transition-colors hover:text-foreground hover:decoration-foreground"
                >
                  {ios ? "iOS integration guide" : "Quickstart guide"}
                  <ExternalLink className="size-3" />
                </a>
              </p>
            </DialogBody>
            <DialogFooter showCloseButton />
          </DialogContent>
        </Dialog>
      ) : null}
    </section>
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
 */
export function GettingStarted() {
  const usage = useAccountUsage(currentMonth());
  if (!usage.isSuccess || usage.data.first_usage_day !== null) return null;
  return <Checklist checking={usage.isFetching} onCheck={() => void usage.refetch({ cancelRefetch: false })} />;
}
