import { useState, type ReactNode } from "react";
import { Link, Navigate, useNavigate, useParams } from "react-router-dom";
import { AlertCircle } from "lucide-react";
import { toast } from "sonner";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Skeleton } from "@/components/ui/skeleton";
import { Switch } from "@/components/ui/switch";
import { CloudflareGatewayIcon, ProviderIcon } from "@/components/brand-icon";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { PageHeader, SectionHeader } from "@/components/field";
import { GuardedButton } from "@/components/guarded-button";
import { useConsoleSession } from "@/lib/console-session";
import { cloudflareCapable, providerLabel } from "@/lib/providers";
import { useApps, useDeleteProvider, useProviders, useUpdateProvider } from "@/lib/queries";
import type { ProviderConnection } from "@/lib/types";
import {
  appsNaming,
  CloudflareDialog,
  EndpointsDialog,
  errorMessage,
  HostDialog,
  PricesDialog,
  ReferencingApps,
  RenameDialog,
  ReplaceKeyDialog,
} from "@/pages/providers";

/** A provider page's sections, as an app's: one for now, its settings. */
export const PROVIDER_TABS = [{ slug: "settings", label: "Settings" }] as const;
export const DEFAULT_PROVIDER_TAB = PROVIDER_TABS[0].slug;

/**
 * One provider, opened from the list as an app is: the sidebar names it, and
 * its settings hold everything done to it, each change in its own dialog.
 * An address that names no provider, such as v1's `/providers/gateways`,
 * goes back to the list.
 */
export function ProviderPage() {
  const { providerId = "", tab = DEFAULT_PROVIDER_TAB } = useParams();
  const list = useProviders();

  if (list.isPending) return <Skeleton className="h-40 w-full" />;
  // A later read that fails keeps the list it had: an open dialog and its draft stay.
  if (list.data === undefined) {
    return (
      <Alert variant="destructive">
        <AlertCircle />
        <AlertTitle>Could not load this provider</AlertTitle>
        <AlertDescription>
          {errorMessage(list.error, "Try again in a moment.")}
          <Link to="/providers" className="underline underline-offset-4">
            Back to providers
          </Link>
        </AlertDescription>
      </Alert>
    );
  }
  const provider = list.data.providers.find((entry) => entry.id === providerId);
  if (provider === undefined) return <Navigate to="/providers" replace />;
  if (!PROVIDER_TABS.some((entry) => entry.slug === tab)) return <Navigate to={`/providers/${encodeURIComponent(providerId)}/${DEFAULT_PROVIDER_TAB}`} replace />;

  return (
    <div className="space-y-6">
      <PageHeader title="Settings" description="How the gateway reaches this provider, and what it charges for it." />
      {/* Keyed by the provider, so no dialog or draft carries over to another one. */}
      <ProviderSettings key={provider.id} provider={provider} />
    </div>
  );
}

type Opened = "rename" | "key" | "host" | "cloudflare" | "endpoints" | "prices";

/** One setting: what it is and its value on the left, the way to change it on the right. */
function SettingRow({ label, value, action }: { label: string; value: ReactNode; action?: ReactNode }) {
  return (
    <div className="flex items-center justify-between gap-4">
      <div className="min-w-0 space-y-0.5">
        <p className="text-sm font-medium">{label}</p>
        <div className="text-sm break-words text-muted-foreground">{value}</div>
      </div>
      {action}
    </div>
  );
}

function ProviderSettings({ provider }: { provider: ProviderConnection }) {
  const navigate = useNavigate();
  const { readOnly } = useConsoleSession();
  const update = useUpdateProvider();
  const remove = useDeleteProvider();
  // Informational only: the warnings name the apps that will notice.
  const apps = useApps();
  const using = appsNaming(apps.data?.apps ?? [], provider.slug);
  const [opened, setOpened] = useState<Opened | null>(null);
  const [disabling, setDisabling] = useState(false);
  const [deleting, setDeleting] = useState(false);
  const close = () => setOpened(null);
  /** The provider for the dialog `which`, while it is open: each dialog starts afresh every time it opens. */
  const dialogOf = (which: Opened) => (opened === which ? provider : null);

  const viaGateway = Boolean(provider.cloudflareGateway);
  const custom = provider.type === "custom";
  const priced = Object.keys(provider.pricing ?? {}).length;

  const setStatus = async (status: "active" | "disabled") => {
    try {
      await update.mutateAsync({ id: provider.id, body: { revision: provider.revision, status } });
      toast.success(status === "active" ? `Enabled ${provider.name}` : `Disabled ${provider.name}`);
      return true;
    } catch (error) {
      toast.error(errorMessage(error, status === "active" ? "Could not enable the provider" : "Could not disable the provider"));
      return false;
    }
  };

  const confirmDelete = async () => {
    try {
      await remove.mutateAsync(provider.id);
      toast.success(`Deleted ${provider.name}`);
      await navigate("/providers", { replace: true });
    } catch (error) {
      toast.error(errorMessage(error, "Could not delete the provider"));
    }
  };

  /** The button that opens a setting's dialog. `name` says what it changes where its label alone would not, such as "Change". */
  const change = (which: Opened, label: string, name?: string) => (
    <GuardedButton variant="outline" size="sm" className="shrink-0" aria-label={name} onClick={() => setOpened(which)}>
      {label}
    </GuardedButton>
  );

  return (
    <div className="space-y-4">
      <Card>
        <CardContent className="space-y-5">
          <SettingRow label="Name" value={provider.name} action={change("rename", "Rename")} />
          <SettingRow
            label="Provider"
            value={
              <span className="inline-flex items-center gap-1.5">
                <ProviderIcon type={provider.type} />
                {providerLabel(provider.type)}
              </span>
            }
          />
          <SettingRow
            label="Slug"
            value={<span className="font-mono text-xs text-foreground">{provider.slug}</span>}
          />
        </CardContent>
      </Card>

      <Card>
        <CardContent className="space-y-5">
          {/* Through Cloudflare, the key is set in the gateway's own dialog, with the rest of its settings. */}
          {!viaGateway ? (
            <SettingRow
              label="API key"
              value={provider.secretHint ? <span className="font-mono text-xs">…{provider.secretHint}</span> : "Saved"}
              action={change("key", "Update key")}
            />
          ) : null}
          {!custom && !viaGateway ? (
            <SettingRow
              label="Base URL"
              value={provider.baseUrl ? <span className="font-mono text-xs">{provider.baseUrl}</span> : "The provider's own"}
              action={change("host", "Change", "Change base URL")}
            />
          ) : null}
          {custom ? (
            <SettingRow
              label="Base URL"
              value={<span className="font-mono text-xs">{provider.baseUrl}</span>}
            />
          ) : null}
          {cloudflareCapable(provider.type) ? (
            <SettingRow
              label="Cloudflare AI Gateway"
              value={
                provider.cloudflareGateway ? (
                  <>
                    <span className="inline-flex items-center gap-1.5">
                      <CloudflareGatewayIcon />
                      <span className="font-mono text-xs">{provider.cloudflareGateway.gatewayId}</span>
                    </span>
                    <span className="block text-xs">
                      {provider.secretHint ? (
                        <>
                          API key <span className="font-mono">…{provider.secretHint}</span>
                        </>
                      ) : (
                        "Uses the keys stored in Cloudflare"
                      )}
                    </span>
                  </>
                ) : (
                  "Not used"
                )
              }
              action={
                provider.cloudflareGateway
                  ? change("cloudflare", "Change", "Change Cloudflare AI Gateway")
                  : change("cloudflare", "Set up", "Set up Cloudflare AI Gateway")
              }
            />
          ) : null}
          {/* A built-in provider's passthrough endpoints are listed in each app's settings. */}
          {custom ? (
            <SettingRow
              label="Endpoints"
              value={(provider.passthrough ?? []).length === 0 ? "None yet" : `${(provider.passthrough ?? []).length} listed`}
              action={change("endpoints", "Edit endpoints")}
            />
          ) : null}
        </CardContent>
      </Card>

      <Card>
        <CardContent>
          {/* Pricing is readable by anyone; its dialog guards the save. */}
          <SettingRow
            label="Pricing"
            value={priced === 0 ? "Our price list only." : `Your own prices for ${priced} model${priced === 1 ? "" : "s"}; our price list for the rest.`}
            action={
              <Button variant="outline" size="sm" className="shrink-0" onClick={() => setOpened("prices")}>
                Edit prices
              </Button>
            }
          />
        </CardContent>
      </Card>

      <Card>
        <CardContent>
          <div className="flex items-center justify-between gap-4">
            <div className="space-y-1">
              <p className="text-sm font-medium">Provider enabled</p>
              <p className="text-xs text-muted-foreground">
                Turned off, requests to it fail within a minute. The key and slug are kept, and turning it back on restores it.
              </p>
            </div>
            <Switch
              aria-label="Provider enabled"
              checked={provider.status === "active"}
              disabled={readOnly || update.isPending}
              onCheckedChange={(checked) => (checked ? void setStatus("active") : setDisabling(true))}
            />
          </div>
        </CardContent>
      </Card>

      <Card className="border-destructive/40">
        <CardHeader>
          <SectionHeader
            title="Delete this provider"
            description="Apps using it start failing within a minute, and its custom prices are deleted with it."
            action={
              <GuardedButton variant="destructive" size="sm" disabled={remove.isPending} onClick={() => setDeleting(true)}>
                Delete provider
              </GuardedButton>
            }
          />
        </CardHeader>
      </Card>

      <RenameDialog key={`rename-${opened === "rename"}`} provider={dialogOf("rename")} onClose={close} />
      <ReplaceKeyDialog key={`key-${opened === "key"}`} provider={dialogOf("key")} onClose={close} />
      <HostDialog key={`host-${opened === "host"}`} provider={dialogOf("host")} onClose={close} />
      <CloudflareDialog key={`cf-${opened === "cloudflare"}`} provider={dialogOf("cloudflare")} onClose={close} />
      <EndpointsDialog key={`endpoints-${opened === "endpoints"}`} provider={dialogOf("endpoints")} onClose={close} />
      <PricesDialog key={`prices-${opened === "prices"}`} provider={dialogOf("prices")} onClose={close} />

      <ConfirmDialog
        open={disabling}
        onOpenChange={setDisabling}
        title="Disable provider"
        description={
          <>
            <p>
              Are you sure you want to disable <span className="font-medium text-foreground">{provider.name}</span>? The key is kept, and you can turn it
              back on at any time.
            </p>
            <ReferencingApps names={using} />
          </>
        }
        confirmLabel="Disable provider"
        pending={update.isPending}
        onConfirm={() => void setStatus("disabled").then((done) => done && setDisabling(false))}
      />

      <ConfirmDialog
        open={deleting}
        onOpenChange={setDeleting}
        title="Delete provider"
        description={
          <>
            <p>
              Are you sure you want to delete <span className="font-medium text-foreground">{provider.name}</span>? Its key and custom prices are
              deleted with it, and this cannot be undone.
            </p>
            <ReferencingApps names={using} />
          </>
        }
        confirmLabel="Delete provider"
        destructive
        pending={remove.isPending}
        onConfirm={() => void confirmDelete()}
      />
    </div>
  );
}
