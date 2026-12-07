import { Link, useLocation } from "react-router-dom";
import { PartyPopper } from "lucide-react";
import { buttonVariants } from "@/components/ui/button";
import { useConsoleSession } from "@/lib/console-session";
import { useSplitKeys } from "@/lib/queries";
import { offeredMigration } from "@/lib/split-keys";
import { cn } from "@/lib/utils";

/** The page the banner opens: "Migrate to split keys". */
export const MIGRATE_PATH = "/split-keys";

/**
 * "Migrate to V2", at the foot of the sidebar above the account, for a person
 * who can make the change, in an account that existed before split keys were
 * on by default: it opens the "Migrate to split keys" page, which explains
 * them first, until split keys are on, and then it is gone. It is not shown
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
  return (
    <Link
      to={MIGRATE_PATH}
      onClick={onNavigate}
      aria-current={current ? "page" : undefined}
      className={cn(
        "group block rounded-lg px-3 py-3 transition-colors hover:bg-sidebar-accent",
        "outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50",
        current && "bg-sidebar-accent",
      )}
    >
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
    </Link>
  );
}
