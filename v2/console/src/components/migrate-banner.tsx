import { Link, useLocation } from "react-router-dom";
import { PartyPopper } from "lucide-react";
import { buttonVariants } from "@/components/ui/button";
import { openMigrateInvite } from "@/components/migrate-invite";
import { useConsoleSession } from "@/lib/console-session";
import { useSplitKeys } from "@/lib/queries";
import { offeredMigration } from "@/lib/split-keys";
import { cn } from "@/lib/utils";

/** The page the banner opens: "Migrate to split keys". */
export const MIGRATE_PATH = "/split-keys";

/**
 * "Migrate to V2", at the foot of the sidebar above the account, for a person
 * who can make the change, in an account that existed before split keys were
 * on by default, until split keys are on, and then it is gone. Before the
 * migration starts, it opens the invitation, which explains split keys; once
 * under way, it opens the "Migrate to split keys" page. It is not shown
 * once someone turned split keys off: Settings leads to that page instead.
 */
export function MigrateBanner({ onNavigate }: { onNavigate?: () => void }) {
  const { canManage } = useConsoleSession();
  const split = useSplitKeys(canManage).data;
  const mode = split?.mode;
  const location = useLocation();
  if (!canManage || !offeredMigration(split)) return null;

  const current = location.pathname === MIGRATE_PATH;
  const migrating = mode === "migrating";
  const className = cn(
    "group block w-full rounded-lg px-3 py-3 text-left transition-colors hover:bg-sidebar-accent",
    "outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50",
    current && "bg-sidebar-accent",
  );
  const body = (
    <>
      <span className="flex items-center gap-2">
        <PartyPopper aria-hidden className="size-4 shrink-0 text-amber-500 dark:text-amber-400" />
        <span className="text-sm font-semibold tracking-tight">Migrate to V2</span>
      </span>
      <span className="mt-0.5 block text-xs text-muted-foreground">
        {migrating ? "In progress: continue where you left off" : "A big security update for your keys"}
      </span>
      <span className={cn(buttonVariants({ size: "sm", variant: "outline" }), "mt-3 w-full")}>
        {migrating ? "Continue" : "Start migration"}
      </span>
    </>
  );
  // Under way: straight back to the steps. Not started: the invitation first, which says how split keys work.
  return migrating ? (
    <Link to={MIGRATE_PATH} onClick={onNavigate} aria-current={current ? "page" : undefined} className={className}>
      {body}
    </Link>
  ) : (
    <button
      type="button"
      className={className}
      onClick={() => {
        onNavigate?.();
        openMigrateInvite();
      }}
    >
      {body}
    </button>
  );
}
