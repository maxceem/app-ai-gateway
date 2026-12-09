import { useEffect, useRef, useState, type ReactNode } from "react";
import { Link, useLocation, useMatch, useNavigate } from "react-router-dom";
import { ArrowLeft, Bug, ChevronsUpDown, CreditCard, Eye, Headset, KeyRound, LayoutGrid, LifeBuoy, LogOut, MessageSquareHeart, Plug, Settings } from "lucide-react";
import type { SupportMessageKind } from "@contracts/support";
import { toast } from "sonner";
import { Badge } from "@/components/ui/badge";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuPortal,
  DropdownMenuSeparator,
  DropdownMenuSub,
  DropdownMenuSubContent,
  DropdownMenuSubTrigger,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { SUPPORT_COPY, SUPPORT_MESSAGE_ID, SupportDialog, useSupportAvailable } from "@/components/support-dialog";
import { entitledPlan } from "@/lib/billing";
import { Tooltip, TooltipContent, TooltipTrigger } from "@/components/ui/tooltip";
import { AccountMenuItems } from "@/components/account-switcher";
import { Brand } from "@/components/brand";
import { GettingStarted } from "@/components/getting-started";
import { MigrateBanner } from "@/components/migrate-banner";
import { PlanSummary } from "@/components/plan-summary";
import { AppStatusBadge } from "@/components/status-badge";
import { ThemeToggle } from "@/components/theme-toggle";
import { useConsoleSession } from "@/lib/console-session";
import { READ_ONLY_REASON } from "@/lib/permissions";
import { useApp, useBillingStatus, useProviders, useSignOut, useSplitKeys } from "@/lib/queries";
import { PROVIDER_TABS } from "@/pages/provider-detail";
import { SETTINGS_SECTIONS } from "@/pages/settings";
import { DisabledBadge } from "@/pages/providers";
import { useUnsavedDraft } from "@/lib/unsaved-draft";
import { appTabFor, isAppAttest, tabLabel, visibleAppTabs } from "@/pages/app-detail";
import { cn } from "@/lib/utils";

interface NavItem {
  to: string;
  label: string;
  icon: typeof LayoutGrid;
  /** Lists the destination holds besides its own, revealed once inside it. */
  sections?: { to: string; label: string; icon: typeof LayoutGrid }[];
}

/**
 * The console's places to be. Account administration lives in the user menu
 * at the foot of the sidebar rather than competing with them here.
 */
const NAV_ITEMS: NavItem[] = [
  { to: "/apps", label: "Apps", icon: LayoutGrid },
  { to: "/providers", label: "Providers", icon: Plug },
];

/** Read-only members see why the console looks restricted, once, above their account. */
function ReadOnlyBadge() {
  return (
    <Tooltip>
      <TooltipTrigger asChild>
        <Badge variant="secondary" className="w-full justify-start gap-1.5 py-1">
          <Eye className="size-3" />
          Read-only
        </Badge>
      </TooltipTrigger>
      <TooltipContent side="top">{READ_ONLY_REASON}</TooltipContent>
    </Tooltip>
  );
}

/** Two letters from the operator's name, or their email as a fallback. */
function initialsFor(name: string | null | undefined, email: string): string {
  const source = name?.trim() || email;
  const parts = source.split(/[\s@._-]+/).filter(Boolean);
  const letters = parts.length > 1 ? `${parts[0]![0]}${parts[1]![0]}` : source.slice(0, 2);
  return letters.toUpperCase();
}

const SUPPORT_ICONS: Record<SupportMessageKind, typeof LayoutGrid> = {
  bug: Bug,
  support: Headset,
  feedback: MessageSquareHeart,
};

/**
 * The Support submenu, for an account whose plan includes human support. Its
 * one label says why it is there (support comes with the plan) rather than a
 * badge on the row, which would read as something to buy (v1's).
 */
function SupportMenu({ onChoose }: { onChoose: (kind: SupportMessageKind) => void }) {
  const { capabilities, account } = useConsoleSession();
  const plan = entitledPlan(useBillingStatus(capabilities.billing, account.id).data?.access);
  return (
    <DropdownMenuSub>
      <DropdownMenuSubTrigger>
        <LifeBuoy className="size-4" />
        Human Support
      </DropdownMenuSubTrigger>
      {/* Portalled: the menu it opens from animates with a transform, which
          would otherwise become the containing block it is positioned in. */}
      <DropdownMenuPortal>
        <DropdownMenuSubContent className="min-w-52">
          {plan ? <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">Included with your {plan.planName} plan</DropdownMenuLabel> : null}
          {(Object.keys(SUPPORT_COPY) as SupportMessageKind[]).map((kind) => {
            const Icon = SUPPORT_ICONS[kind];
            return (
              <DropdownMenuItem key={kind} onSelect={() => onChoose(kind)}>
                <Icon className="size-4" />
                {SUPPORT_COPY[kind].menuLabel}
              </DropdownMenuItem>
            );
          })}
        </DropdownMenuSubContent>
      </DropdownMenuPortal>
    </DropdownMenuSub>
  );
}

/**
 * The account block. Names the operator and nothing else; opening it reveals
 * Settings (which holds Account access and Billing too), the accounts they can act in,
 * support where their plan includes it, and sign-out.
 */
function UserMenu({ onNavigate }: { onNavigate?: () => void }) {
  const navigate = useNavigate();
  const { session } = useConsoleSession();
  const signOut = useSignOut();
  const supportAvailable = useSupportAvailable();
  const [support, setSupport] = useState<SupportMessageKind | null>(null);
  // Set when a support item is chosen, read once the menu has closed: a ref,
  // so the menu's closing reads it as it stands then.
  const openingSupport = useRef(false);
  const chooseSupport = (kind: SupportMessageKind) => {
    openingSupport.current = true;
    setSupport(kind);
  };

  const logout = async () => {
    try {
      await signOut.mutateAsync();
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not sign out");
      return;
    }
    await navigate("/login", { replace: true });
  };

  const email = session.user.email ?? "Operator";
  const name = session.user.name?.trim() || email;

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger
          className={cn(
            "flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left transition-colors",
            "hover:bg-sidebar-accent hover:text-sidebar-accent-foreground",
            "data-[state=open]:bg-sidebar-accent data-[state=open]:text-sidebar-accent-foreground",
            "outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50",
          )}
        >
          <span
            aria-hidden
            className="grid size-8 shrink-0 place-items-center rounded-full bg-primary text-[11px] font-semibold text-primary-foreground"
          >
            {initialsFor(session.user.name, email)}
          </span>
          <span className="min-w-0 flex-1 truncate text-sm font-medium">{name}</span>
          <ChevronsUpDown className="size-4 shrink-0 text-muted-foreground" />
        </DropdownMenuTrigger>
        <DropdownMenuContent
          side="top"
          align="start"
          sideOffset={8}
          className="w-(--radix-dropdown-menu-trigger-width) min-w-56"
          // The menu hands focus back to its trigger once it has closed, after
          // the support dialog it opened took focus. Send it to the message
          // instead: the last move wins, whatever the animations' timing.
          onCloseAutoFocus={(event) => {
            if (!openingSupport.current) return;
            openingSupport.current = false;
            event.preventDefault();
            document.getElementById(SUPPORT_MESSAGE_ID)?.focus();
          }}
        >
          <DropdownMenuItem asChild>
            <Link to="/settings" onClick={onNavigate}>
              <Settings className="size-4" />
              Settings
            </Link>
          </DropdownMenuItem>
          <AccountMenuItems />
          {supportAvailable ? (
            <>
              <DropdownMenuSeparator />
              <SupportMenu onChoose={chooseSupport} />
            </>
          ) : null}
          <DropdownMenuSeparator />
          <DropdownMenuItem disabled={signOut.isPending} onSelect={() => void logout()}>
            <LogOut className="size-4" />
            Sign out
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      {/* Outside the menu, which unmounts its content as it closes. */}
      {supportAvailable ? <SupportDialog kind={support} onOpenChange={(open) => !open && setSupport(null)} /> : null}
    </>
  );
}

/** A row of the rail, whether it names a destination or a section of one. */
function RailLink({
  to,
  label,
  icon: Icon,
  current,
  onNavigate,
  className,
}: {
  to: string;
  label: string;
  icon?: typeof LayoutGrid;
  current: boolean;
  onNavigate?: () => void;
  className?: string;
}) {
  return (
    <Link
      to={to}
      onClick={onNavigate}
      aria-current={current ? "page" : undefined}
      className={cn(
        "flex h-10 items-center gap-2.5 rounded-lg px-3 text-sm font-medium transition-colors",
        "outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50",
        current
          ? "bg-sidebar-accent text-sidebar-accent-foreground"
          : "text-muted-foreground hover:bg-sidebar-accent/60 hover:text-sidebar-accent-foreground",
        className,
      )}
    >
      {Icon ? <Icon className="size-4 shrink-0" /> : null}
      <span className="truncate">{label}</span>
    </Link>
  );
}

/** The console's own destinations, shown whenever no record has the rail. */
function RootNav({ onNavigate }: { onNavigate?: () => void }) {
  const location = useLocation();

  return (
    <nav className="flex flex-col gap-1 p-3">
      {NAV_ITEMS.map((item) => {
        const active = location.pathname.startsWith(item.to);
        const sections = active ? item.sections : undefined;
        // The destination holds its own list, so it is the current page
        // whenever none of the sections under it is.
        const current = active && !sections?.some((entry) => entry.to === location.pathname);
        return (
          <div key={item.to} className="flex flex-col gap-1">
            <RailLink
              to={item.to}
              label={item.label}
              icon={item.icon}
              current={current}
              onNavigate={onNavigate}
            />

            {sections ? (
              // Nothing draws the nesting: a section's mark starts where its
              // destination's label does, which says it belongs to it without
              // a rule down the side of the rail. The pills stay one column
              // wide. (px-3 + a size-4 mark + gap-2.5 is the 9.5 below.)
              <div className="flex flex-col gap-1">
                {sections.map((section) => (
                  <RailLink
                    key={section.to}
                    to={section.to}
                    label={section.label}
                    icon={section.icon}
                    current={location.pathname === section.to}
                    onNavigate={onNavigate}
                    className="h-9 pr-3 pl-9.5"
                  />
                ))}
              </div>
            ) : null}
          </div>
        );
      })}
    </nav>
  );
}

/**
 * The rail one record takes over while it is open (v1's): the way back out,
 * the record's name, then its sections. The name is the page's heading: the
 * content beside the rail does not repeat it. `badge` sits under the name for
 * a state worth seeing from every section, such as disabled; `mark` sits
 * across from the way out, for a state of the visit, such as unsaved changes.
 */
function DrillInRail({
  back,
  mark,
  title,
  badge,
  items,
  onNavigate,
}: {
  back: { to: string; label: string };
  mark?: ReactNode;
  title: string;
  badge?: ReactNode;
  items: { to: string; label: string; icon?: typeof LayoutGrid; current: boolean }[];
  onNavigate?: () => void;
}) {
  return (
    <div className="flex flex-col">
      <div className="flex flex-col gap-2 border-b border-sidebar-border px-3 pb-3">
        <div className="flex items-center justify-between gap-2 pr-2">
          <Link
            to={back.to}
            onClick={onNavigate}
            className={cn(
              "flex h-8 w-fit items-center gap-1.5 rounded-lg px-2 text-sm text-muted-foreground transition-colors",
              "hover:bg-sidebar-accent/60 hover:text-sidebar-accent-foreground",
              "outline-none focus-visible:ring-[3px] focus-visible:ring-ring/50",
            )}
          >
            <ArrowLeft className="size-3.5 shrink-0" />
            {back.label}
          </Link>
          {mark}
        </div>

        <div className="min-w-0 space-y-1.5 px-2 pt-1 pb-1">
          <h1 className="line-clamp-2 text-lg leading-snug font-semibold tracking-tight break-words">{title}</h1>
          {badge}
        </div>
      </div>

      <nav aria-label={`${title} sections`} className="flex flex-col gap-1 p-3">
        {items.map((item) => (
          <RailLink key={item.to} to={item.to} label={item.label} icon={item.icon} current={item.current} onNavigate={onNavigate} />
        ))}
      </nav>
    </div>
  );
}

/**
 * The rail for one app. The name is read from the same query the app's page
 * uses, so opening an app costs no extra request; until it is read, the id
 * stands in. The sections are the page's own (`APP_TABS`), in its order, with
 * an iOS app's keys only where the page has them.
 */
function AppRail({ appId, onNavigate }: { appId: string; onNavigate?: () => void }) {
  const app = useApp(appId);
  const data = app.data?.app;
  // The page asks the same, for the same reason: an iOS app has publishable keys only with split keys.
  const split = useSplitKeys(data !== undefined && isAppAttest(data));
  const unsaved = useUnsavedDraft();
  // Any address under a section, such as one of Auth policy's levels, keeps that section marked.
  const tabMatch = useMatch("/apps/:appId/:tab/*");
  const open = tabMatch?.params.tab === undefined ? undefined : appTabFor(tabMatch.params.tab);

  return (
    <DrillInRail
      back={{ to: "/apps", label: "Apps" }}
      mark={
        unsaved ? (
          <Badge className="border-transparent bg-amber-100 text-amber-800 dark:bg-amber-900/50 dark:text-amber-200">Unsaved</Badge>
        ) : undefined
      }
      title={data?.name ?? appId}
      badge={data ? <AppStatusBadge status={data.status} /> : undefined}
      items={visibleAppTabs(data, split.data).map((tab) => ({
        to: `/apps/${encodeURIComponent(appId)}/${tab.slug}`,
        label: tabLabel(tab, data),
        icon: tab.icon,
        current: tab.slug === open,
      }))}
      onNavigate={onNavigate}
    />
  );
}

/**
 * The rail for one provider, as an app's: its name from the list the page
 * reads too, and its sections. Until the list is read, the id stands in; an
 * address that names no provider leaves the rail to the console's own.
 */
function ProviderRail({ providerId, onNavigate }: { providerId: string; onNavigate?: () => void }) {
  const list = useProviders();
  const provider = list.data?.providers.find((entry) => entry.id === providerId);
  const tabMatch = useMatch("/providers/:providerId/:tab/*");
  if (list.isSuccess && provider === undefined) return <RootNav onNavigate={onNavigate} />;
  return (
    <DrillInRail
      back={{ to: "/providers", label: "Providers" }}
      title={provider?.name ?? providerId}
      badge={provider?.status === "disabled" ? <DisabledBadge /> : undefined}
      items={PROVIDER_TABS.map((tab) => ({
        to: `/providers/${encodeURIComponent(providerId)}/${tab.slug}`,
        label: tab.label,
        icon: Settings,
        current: tab.slug === tabMatch?.params.tab,
      }))}
      onNavigate={onNavigate}
    />
  );
}

/** The addresses Settings' rail holds: its own sections, Account access (`/access`) and Billing. */
const SETTINGS_PATHS = ["/settings", "/access", "/billing"];
const inSettings = (pathname: string) => SETTINGS_PATHS.some((path) => pathname === path || pathname.startsWith(`${path}/`));

/**
 * Where Back in Settings goes: the last place outside Settings, so leaving it
 * returns to the page it was opened from. Module state, so the mobile drawer,
 * which mounts afresh each time, reads what the desktop rail last saw.
 */
let outsideSettings = "/apps";

/**
 * The rail Settings takes over while one of its pages is open, as an app's:
 * the way back, its name, then its sections, Account access and Billing.
 */
function SettingsRail({ onNavigate }: { onNavigate?: () => void }) {
  const { capabilities } = useConsoleSession();
  const location = useLocation();
  const items = [
    ...SETTINGS_SECTIONS.map((section) => ({ to: `/settings/${section.slug}`, label: section.label, icon: section.icon })),
    { to: "/access", label: "Account access", icon: KeyRound },
    // Only where the deployment sells plans: a self-hosted console shows no billing at all.
    ...(capabilities.billing ? [{ to: "/billing", label: "Billing", icon: CreditCard }] : []),
  ];
  return (
    <DrillInRail
      back={{ to: outsideSettings, label: "Back" }}
      title="Settings"
      items={items.map((item) => ({ ...item, current: location.pathname === item.to }))}
      onNavigate={onNavigate}
    />
  );
}

/**
 * Sidebar body, shared by the fixed desktop rail and the mobile drawer.
 * `onNavigate` lets the drawer close itself once a destination is chosen.
 *
 * Opening an app hands the rail to that app, as in v1, rather than nesting
 * its sections under Apps.
 */
export function SidebarContent({ onNavigate }: { onNavigate?: () => void }) {
  const { readOnly } = useConsoleSession();
  const appMatch = useMatch("/apps/:appId/*");
  const providerMatch = useMatch("/providers/:providerId/*");
  const location = useLocation();
  const settings = inSettings(location.pathname);
  useEffect(() => {
    if (!settings) outsideSettings = `${location.pathname}${location.search}`;
  }, [settings, location.pathname, location.search]);

  return (
    <div className="flex h-full flex-col bg-sidebar text-sidebar-foreground">
      <div className="flex h-14 items-center justify-between gap-2 px-3">
        <Brand className="px-1" onClick={onNavigate} />
        <ThemeToggle />
      </div>

      {/* The one region that scrolls, so the account block stays put. */}
      <div className="flex min-h-0 flex-1 flex-col overflow-y-auto">
        {settings ? (
          <SettingsRail onNavigate={onNavigate} />
        ) : appMatch?.params.appId ? (
          <AppRail appId={appMatch.params.appId} onNavigate={onNavigate} />
        ) : providerMatch?.params.providerId ? (
          <ProviderRail providerId={providerMatch.params.providerId} onNavigate={onNavigate} />
        ) : (
          <RootNav onNavigate={onNavigate} />
        )}

        {/* Right under whichever rail is up, where it is seen first: the step
            left after an app is created is finished from inside that app.
            Not in Settings, which has nothing to do with these steps. */}
        {settings ? null : <GettingStarted />}
      </div>

      <div className="flex flex-col gap-1 border-t border-sidebar-border p-3">
        <MigrateBanner onNavigate={onNavigate} />
        <PlanSummary onNavigate={onNavigate} />
        {readOnly ? (
          <div className="px-1 pb-1.5">
            <ReadOnlyBadge />
          </div>
        ) : null}
        <UserMenu onNavigate={onNavigate} />
      </div>
    </div>
  );
}
