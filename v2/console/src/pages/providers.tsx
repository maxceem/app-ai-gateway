import { useEffect, useRef, useState } from "react";
import {
  AlertCircle,
  ChevronDown,
  ChevronRight,
  CircleCheck,
  CircleDollarSign,
  CirclePlay,
  CircleSlash,
  CircleX,
  Cloud,
  Globe,
  Info,
  ListTree,
  Pencil,
  Plus,
  RotateCw,
  Trash2,
} from "lucide-react";
import { toast } from "sonner";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { DropdownMenuItem, DropdownMenuSeparator } from "@/components/ui/dropdown-menu";
import { Input } from "@/components/ui/input";
import { Select, SelectContent, SelectItem, SelectSeparator, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { CloudflareGatewayIcon, ProviderIcon, ProviderName } from "@/components/brand-icon";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { EmptyState, Field, PageHeader } from "@/components/field";
import { FormDialog } from "@/components/form-dialog";
import { GuardedButton } from "@/components/guarded-button";
import { RowAction, RowActions } from "@/components/row-actions";
import { PLAIN_FIELD, SECRET_FIELD } from "@/lib/secret-field";
import { cloudflareCapable, keyDestinationText, PROVIDER_TYPES, providerLabel, suggestedPath, type ConnectionRoute } from "@/lib/providers";
import { cloudflareIdProblem, normalizedBaseUrl } from "@providers/destinations";
import { ApiError } from "@/lib/api";
import { useApps, useCreateProvider, useDeleteProvider, useFreshProvider, useProviders, useTestProvider, useUpdateProvider } from "@/lib/queries";
import { emptyRow, formCanShow, hiddenFields, jsonPriceProblem, pricingOf, rowProblems, rowsOf, severalUnits, TOKEN_FIELDS, UNIT_FIELDS, type PriceRow } from "@/lib/pricing-form";
import type { App, ProviderConnection, ProviderTestResult } from "@/lib/types";
import { cn } from "@/lib/utils";
import { emptyPathRow, KIND_LABELS, listedOf, METHODS, pathRowProblems, pathsOfRows, rowsChanged, rowsOfPaths, type Method, type PathKind, type PathProblem, type PathRow } from "@/lib/path-rows";


const errorMessage = (error: unknown, fallback: string) => (error instanceof Error ? error.message : fallback);

/** The muted marker a turned-off connection carries in the list. */
function DisabledBadge() {
  return (
    <Badge variant="outline" className="border-muted-foreground/30 text-muted-foreground">
      disabled
    </Badge>
  );
}

/** One labelled thing a row authenticates with, beside its siblings. */
function AuthLine({ label, value }: { label: string; value: string }) {
  return (
    <div>
      {label}: <span className="font-mono text-xs">{value}</span>
    </div>
  );
}

/**
 * How the connection authenticates: the tail of its own key, the host it is
 * sent to when that is not the provider's own, and the gateway it goes
 * through, if any.
 */
function Auth({ provider }: { provider: ProviderConnection }) {
  const viaGateway = Boolean(provider.cloudflareGateway);
  return (
    <div className="space-y-0.5">
      {provider.secretHint ? (
        <AuthLine label="API key" value={`…${provider.secretHint}`} />
      ) : viaGateway ? null : (
        <div>API key</div>
      )}
      {provider.baseUrl ? <AuthLine label="Base URL" value={provider.baseUrl} /> : null}
      {viaGateway ? (
        <div className="inline-flex items-center gap-1.5">
          {/* The space keeps "Gateway: Cloudflare AI Gateway" one phrase when read as text. */}
          Gateway:{" "}
          <CloudflareGatewayIcon />
          Cloudflare AI Gateway
        </div>
      ) : null}
    </div>
  );
}

/**
 * The apps whose settings name a connection's slug: in their routing, or in a
 * Custom Endpoint or its fallbacks.
 */
function appsNaming(apps: readonly App[], slug: string): string[] {
  return apps
    .filter((app) => {
      const config = app.config;
      if (Object.hasOwn(config.routing.providers, slug)) return true;
      return Object.values(config.endpoints ?? {}).some(
        (endpoint) => endpoint.provider === slug || (endpoint.fallback ?? []).some((fallback) => fallback.provider === slug),
      );
    })
    .map((app) => app.name);
}

function ReferencingApps({ slug, names }: { slug: string; names: string[] }) {
  if (names.length === 0) return null;
  return (
    <p>
      <span className="font-medium text-foreground">{names.join(", ")}</span> {names.length === 1 ? "names" : "name"}{" "}
      <span className="font-mono text-foreground">{slug}</span> in its configuration.
    </p>
  );
}

/**
 * Provider connections: one provider's key, saved once and used by every app
 * that names the connection. The key is write-only: the gateway never sends
 * it back, only its last characters.
 */
export function ProvidersPage() {
  const list = useProviders();
  const update = useUpdateProvider();
  const remove = useDeleteProvider();
  // Informational only: the warnings name the apps that will notice.
  const apps = useApps();
  const [adding, setAdding] = useState(false);
  // By id, so the dialog always saves at the revision the list last read.
  const [rotatingId, setRotatingId] = useState<string | null>(null);
  const rotating = list.data?.providers.find((provider) => provider.id === rotatingId) ?? null;
  // A connection removed elsewhere ends the replace, so its draft never moves
  // to the next connection.
  useEffect(() => {
    if (rotatingId !== null && list.data && rotating === null) setRotatingId(null);
  }, [rotatingId, list.data, rotating]);
  // By id too, for the same reason.
  const [cloudflareId, setCloudflareId] = useState<string | null>(null);
  const routing = list.data?.providers.find((provider) => provider.id === cloudflareId) ?? null;
  useEffect(() => {
    if (cloudflareId !== null && list.data && routing === null) setCloudflareId(null);
  }, [cloudflareId, list.data, routing]);
  const [removing, setRemoving] = useState<ProviderConnection | null>(null);
  const [disabling, setDisabling] = useState<ProviderConnection | null>(null);
  // By id too, for the same reason.
  const [endpointsId, setEndpointsId] = useState<string | null>(null);
  const listing = list.data?.providers.find((provider) => provider.id === endpointsId) ?? null;
  const [pricesId, setPricesId] = useState<string | null>(null);
  const pricing = list.data?.providers.find((provider) => provider.id === pricesId) ?? null;
  const [renamingId, setRenamingId] = useState<string | null>(null);
  const renaming = list.data?.providers.find((provider) => provider.id === renamingId) ?? null;
  const [hostId, setHostId] = useState<string | null>(null);
  const hosting = list.data?.providers.find((provider) => provider.id === hostId) ?? null;
  useEffect(() => {
    if (endpointsId !== null && list.data && listing === null) setEndpointsId(null);
  }, [endpointsId, list.data, listing]);

  const providers = list.data?.providers ?? [];
  const referencingApps = (slug: string) => appsNaming(apps.data?.apps ?? [], slug);

  const setStatus = async (provider: ProviderConnection, status: "active" | "disabled") => {
    try {
      await update.mutateAsync({ id: provider.id, body: { revision: provider.revision, status } });
      toast.success(status === "active" ? `Enabled ${provider.name}` : `Disabled ${provider.name}`);
      return true;
    } catch (error) {
      toast.error(errorMessage(error, status === "active" ? "Could not enable the provider" : "Could not disable the provider"));
      return false;
    }
  };

  const confirmDisable = async () => {
    if (!disabling) return;
    if (await setStatus(disabling, "disabled")) setDisabling(null);
  };

  const confirmRemove = async () => {
    if (!removing) return;
    try {
      await remove.mutateAsync(removing.id);
      toast.success(`Deleted ${removing.name}`);
      setRemoving(null);
    } catch (error) {
      toast.error(errorMessage(error, "Could not delete the provider"));
    }
  };

  return (
    <div className="space-y-6">
      <PageHeader
        title="Providers"
        description="Set up the AI providers your apps use."
        action={
          <GuardedButton size="sm" onClick={() => setAdding(true)}>
            <Plus className="size-4" />
            Add provider
          </GuardedButton>
        }
      />

      {list.isError ? (
        <Alert variant="destructive">
          <AlertCircle />
          <AlertTitle>Could not load providers</AlertTitle>
          <AlertDescription>{errorMessage(list.error, "Unknown error")}</AlertDescription>
        </Alert>
      ) : null}

      <Card className="overflow-hidden py-0">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Name</TableHead>
              <TableHead>Provider</TableHead>
              <TableHead>Slug</TableHead>
              <TableHead>Auth</TableHead>
              <TableHead className="text-right">Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {list.isPending ? (
              [0, 1, 2].map((row) => (
                <TableRow key={row}>
                  <TableCell colSpan={5}>
                    <Skeleton className="h-5 w-full" />
                  </TableCell>
                </TableRow>
              ))
            ) : providers.length === 0 ? (
              <TableRow>
                <TableCell colSpan={5} className="py-10 text-center text-sm text-muted-foreground">
                  No providers yet. Add a key per provider, or route one through a gateway.
                </TableCell>
              </TableRow>
            ) : (
              providers.map((provider) => (
                <TableRow key={provider.id}>
                  <TableCell className="font-medium">
                    <span className="flex items-center gap-2">
                      {provider.name}
                      {provider.status === "disabled" ? <DisabledBadge /> : null}
                    </span>
                  </TableCell>
                  <TableCell>
                    <Badge variant="secondary">
                      <ProviderIcon type={provider.type} />
                      {providerLabel(provider.type)}
                    </Badge>
                  </TableCell>
                  {/* The slug is a URL segment, so it is shown exactly as typed. */}
                  <TableCell className="font-mono text-xs">{provider.slug}</TableCell>
                  <TableCell className="text-sm text-muted-foreground">
                    <Auth provider={provider} />
                  </TableCell>
                  <TableCell className="text-right">
                    <RowActions label={provider.name}>
                      {/* Pricing is readable by anyone; its dialog guards the save. */}
                      <DropdownMenuItem onSelect={() => setPricesId(provider.id)}>
                        <CircleDollarSign />
                        Pricing
                      </DropdownMenuItem>
                      <RowAction onSelect={() => setRotatingId(provider.id)}>
                        <RotateCw />
                        Update key
                      </RowAction>
                      <RowAction onSelect={() => setRenamingId(provider.id)}>
                        <Pencil />
                        Rename
                      </RowAction>
                      {provider.type !== "custom" && !provider.cloudflareGateway ? (
                        <RowAction onSelect={() => setHostId(provider.id)}>
                          <Globe />
                          Base URL
                        </RowAction>
                      ) : null}
                      {cloudflareCapable(provider.type) ? (
                        <RowAction onSelect={() => setCloudflareId(provider.id)}>
                          <Cloud />
                          Cloudflare AI Gateway
                        </RowAction>
                      ) : null}
                      {/* A built-in provider's passthrough endpoints are listed in each app's settings. */}
                      {provider.type === "custom" ? (
                        <RowAction onSelect={() => setEndpointsId(provider.id)}>
                          <ListTree />
                          Endpoints
                        </RowAction>
                      ) : null}
                      <DropdownMenuSeparator />
                      {provider.status === "disabled" ? (
                        <RowAction onSelect={() => void setStatus(provider, "active")}>
                          <CirclePlay />
                          Enable provider
                        </RowAction>
                      ) : (
                        <RowAction onSelect={() => setDisabling(provider)}>
                          <CircleSlash />
                          Disable provider
                        </RowAction>
                      )}
                      <RowAction destructive onSelect={() => setRemoving(provider)}>
                        <Trash2 />
                        Delete provider
                      </RowAction>
                    </RowActions>
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </Card>

      <AddProviderDialog open={adding} onOpenChange={setAdding} providers={providers} />
      {/* Keyed by connection, so each replace starts with an empty draft. */}
      <ReplaceKeyDialog key={rotatingId ?? "none"} provider={rotating} onClose={() => setRotatingId(null)} />
      <CloudflareDialog key={`cf-${cloudflareId ?? "none"}`} provider={routing} onClose={() => setCloudflareId(null)} />
      <EndpointsDialog key={`endpoints-${endpointsId ?? "none"}`} provider={listing} onClose={() => setEndpointsId(null)} />
      <PricesDialog key={`prices-${pricesId ?? "none"}`} provider={pricing} onClose={() => setPricesId(null)} />
      <RenameDialog key={`rename-${renamingId ?? "none"}`} provider={renaming} onClose={() => setRenamingId(null)} />
      <HostDialog key={`host-${hostId ?? "none"}`} provider={hosting} onClose={() => setHostId(null)} />

      <ConfirmDialog
        open={removing !== null}
        onOpenChange={(open) => {
          if (!open) setRemoving(null);
        }}
        title="Delete provider"
        description={
          <>
            <p>
              Apps using{" "}
              <span className="font-medium text-foreground">{removing ? providerLabel(removing.type) : ""}</span> start
              failing within a minute, and any custom pricing on this provider is deleted with it.
            </p>
            {removing ? <ReferencingApps slug={removing.slug} names={referencingApps(removing.slug)} /> : null}
            <p>
              This cannot be undone. Update the key instead if you only want to replace it, or disable the provider to
              pause it and keep the key.
            </p>
          </>
        }
        confirmLabel="Delete provider"
        destructive
        pending={remove.isPending}
        onConfirm={() => void confirmRemove()}
      />

      <ConfirmDialog
        open={disabling !== null}
        onOpenChange={(open) => {
          if (!open) setDisabling(null);
        }}
        title="Disable provider"
        description={
          <>
            <p>
              Requests to <span className="font-mono text-foreground">{disabling?.slug ?? ""}</span> start failing within
              a minute.
            </p>
            {disabling ? <ReferencingApps slug={disabling.slug} names={referencingApps(disabling.slug)} /> : null}
          </>
        }
        confirmLabel="Disable provider"
        pending={update.isPending}
        onConfirm={() => void confirmDisable()}
      />
    </div>
  );
}

type TestStatus = "works" | "unconfirmed" | "failed";

/**
 * What a key test found, in words. Only `rejected` suggests the key is wrong;
 * anything else proves nothing either way and never stops a save. `type` names
 * the provider, and `viaGateway` says the answer came through Cloudflare AI
 * Gateway.
 */
export function testResultText(
  result: ProviderTestResult,
  type = "",
  viaGateway = false,
): { ok: boolean; status: TestStatus; text: string } {
  if (result.validated) return { ok: true, status: "works", text: "Works. The provider accepted this credential." };
  const label = type ? providerLabel(type) : "The provider";
  const responder = viaGateway ? "The gateway" : label;
  const answered = result.status === undefined ? "answered unexpectedly" : `answered with HTTP ${result.status}`;
  switch (result.reason) {
    case "rejected":
      return {
        ok: false,
        status: "failed",
        text: viaGateway
          ? `The gateway ${answered}. Check that it holds a stored key for ${label}, or that the key you entered is right.`
          : `${label} ${answered}, so this key could not be used, unless it is restricted so it cannot list models.`,
      };
    case "no_probe":
      return { ok: true, status: "unconfirmed", text: `There is no test call for ${label}, so nothing was checked. Save it if you know it is right.` };
    case "unreachable":
      return { ok: true, status: "unconfirmed", text: `${responder} did not answer in time, so nothing is proven either way.` };
    default:
      return { ok: true, status: "unconfirmed", text: `${responder} ${answered}, so nothing is proven either way.` };
  }
}

/** A test's answer, or why the test itself could not run. */
type TestOutcome = ProviderTestResult | { failed: string } | null;

const TEST_STYLES = {
  works: { icon: CircleCheck, className: "bg-emerald-500/10 text-emerald-700 dark:text-emerald-400" },
  unconfirmed: { icon: Info, className: "bg-muted text-muted-foreground" },
  failed: { icon: AlertCircle, className: "bg-destructive/10 text-destructive" },
} as const;

function TestResult({ result, type, viaGateway = false }: { result: TestOutcome; type: string; viaGateway?: boolean }) {
  if (!result) return null;
  const { status, text } = "failed" in result ? { status: "failed" as const, text: result.failed } : testResultText(result, type, viaGateway);
  const { icon: Icon, className } = TEST_STYLES[status];
  return (
    <p role="status" className={cn("flex items-start gap-2 rounded-md px-3 py-2 text-xs", className)}>
      <Icon className="mt-px size-3.5 shrink-0" />
      {text}
    </p>
  );
}

const SLUG = /^[a-z0-9][a-z0-9-]{0,62}$/u;

/**
 * Runs a key test and keeps only its answer: the mutation, which holds the
 * key, is reset as soon as it settles.
 */
function useKeyTest() {
  const test = useTestProvider();
  const [result, setResult] = useState<TestOutcome>(null);
  // Each run and each clear starts a new generation, so an answer that comes
  // back after the key was edited or the dialog closed is dropped.
  const generation = useRef(0);
  const run = (body: {
    type: string;
    secret?: string;
    baseUrl?: string;
    cloudflareGateway?: Required<CloudflareBody>;
    auth?: { header: string; format: string };
  }) => {
    const mine = ++generation.current;
    setResult(null);
    const keep = (outcome: TestOutcome) => {
      if (generation.current === mine) setResult(outcome);
    };
    test
      .mutateAsync(body)
      .then(keep, (error: unknown) => keep({ failed: errorMessage(error, "The credential could not be checked") }))
      .finally(() => test.reset());
  };
  const clear = () => {
    generation.current += 1;
    setResult(null);
  };
  return { run, result, pending: test.isPending, clear };
}

/** A Cloudflare AI Gateway setting as a form holds it (D13). */
interface CloudflareDraft {
  on: boolean;
  accountId: string;
  gatewayId: string;
  token: string;
}

type CloudflareBody = { accountId: string; gatewayId: string; token?: string };

const NO_CLOUDFLARE: CloudflareDraft = { on: false, accountId: "", gatewayId: "", token: "" };

/** Complete enough to send: the ids, and a token unless the stored one may be kept. */
/** A connection's stored Cloudflare ids: kept as they are, they are not judged again. */
type StoredIds = { readonly accountId: string; readonly gatewayId: string } | null;

function cloudflareReady(draft: CloudflareDraft, tokenOptional: boolean, stored: StoredIds = null): boolean {
  return (
    !draft.on ||
    (draft.accountId.trim() !== "" &&
      draft.gatewayId.trim() !== "" &&
      idProblem(draft.accountId, stored?.accountId) === null &&
      idProblem(draft.gatewayId, stored?.gatewayId) === null &&
      (tokenOptional || draft.token !== ""))
  );
}

/** Why a typed Cloudflare id cannot be saved, by the gateway's own rule, said beside the field; null while it is empty or fine. */
function idProblem(text: string, stored?: string): string | null {
  const id = text.trim();
  // An older connection's id, kept as stored, keeps saving: the gateway judges only a new or changed one.
  if (id === "" || id === stored) return null;
  const problem = cloudflareIdProblem(id);
  return problem === null ? null : `This ID ${problem}.`;
}

function cloudflareBody(draft: CloudflareDraft): CloudflareBody {
  return { accountId: draft.accountId.trim(), gatewayId: draft.gatewayId.trim(), ...(draft.token ? { token: draft.token } : {}) };
}

const CLOUDFLARE_TOKEN_DOCS = "https://developers.cloudflare.com/ai-gateway/configuration/authentication/";

/** The account, the gateway and its token: what Cloudflare AI Gateway is reached with. */
function CloudflareFields({
  draft,
  onChange,
  tokenOptional = false,
  stored = null,
}: {
  draft: CloudflareDraft;
  onChange: (draft: CloudflareDraft) => void;
  tokenOptional?: boolean;
  stored?: StoredIds;
}) {
  return (
    <>
      <Field label="Cloudflare Account ID" htmlFor="cloudflare-account">
        <Input
          id="cloudflare-account"
          {...PLAIN_FIELD}
          value={draft.accountId}
          // The token belongs to the account and gateway it was typed for.
          onChange={(event) => onChange({ ...draft, accountId: event.target.value, token: "" })}
        />
        {idProblem(draft.accountId, stored?.accountId) === null ? null : <p className="text-sm text-destructive">{idProblem(draft.accountId, stored?.accountId)}</p>}
      </Field>
      <Field label="Cloudflare Gateway ID" htmlFor="cloudflare-gateway">
        <Input
          id="cloudflare-gateway"
          {...PLAIN_FIELD}
          value={draft.gatewayId}
          onChange={(event) => onChange({ ...draft, gatewayId: event.target.value, token: "" })}
        />
        {idProblem(draft.gatewayId, stored?.gatewayId) === null ? null : <p className="text-sm text-destructive">{idProblem(draft.gatewayId, stored?.gatewayId)}</p>}
      </Field>
      <Field
        label="Gateway token"
        htmlFor="cloudflare-token"
        hint={
          tokenOptional ? (
            "Leave it empty to keep the stored token. A new account or gateway needs its token."
          ) : (
            <a className="underline underline-offset-4" href={CLOUDFLARE_TOKEN_DOCS} target="_blank" rel="noreferrer">
              How to create the token
            </a>
          )
        }
      >
        <Input
          id="cloudflare-token"
          {...SECRET_FIELD}
          value={draft.token}
          onChange={(event) => onChange({ ...draft, token: event.target.value })}
        />
      </Field>
    </>
  );
}

/**
 * A button that opens the add-provider dialog wherever it is placed, as v1's
 * did: the Getting started panel in the sidebar uses it.
 */
export function AddProviderButton({ label = "Add provider", size = "sm" }: { label?: string; size?: "sm" | "xs" }) {
  const [open, setOpen] = useState(false);
  const list = useProviders();
  return (
    <>
      <GuardedButton size={size} onClick={() => setOpen(true)}>
        {label}
      </GuardedButton>
      <AddProviderDialog open={open} onOpenChange={setOpen} providers={list.data?.providers ?? []} />
    </>
  );
}

/**
 * The add form's Provider choice for Cloudflare AI Gateway. It is not a
 * provider type: a connection through the gateway is saved as the provider
 * behind it, with `cloudflareGateway` set. The `@` keeps it apart from every
 * type.
 */
const VIA_CLOUDFLARE = "@cloudflare-ai-gateway";

/** The add form's first group: every provider type called directly. Vercel AI Gateway and Custom come after. */
const DIRECT_TYPES = PROVIDER_TYPES.filter((entry) => entry.type !== "vercel" && entry.type !== "custom");

/** The provider types Cloudflare AI Gateway can route to. */
const CLOUDFLARE_TYPES = PROVIDER_TYPES.filter((entry) => cloudflareCapable(entry.type));
/** The choice the add form starts on, in both lists: OpenAI, else the list's first. */
const startOn = (types: readonly { type: string }[]) => (types.some((entry) => entry.type === "openai") ? "openai" : (types[0]?.type ?? ""));

function AddProviderDialog({
  open,
  onOpenChange,
  providers,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  providers: readonly ProviderConnection[];
}) {
  const create = useCreateProvider();
  const test = useKeyTest();
  const [choice, setChoice] = useState(startOn(DIRECT_TYPES));
  const [behind, setBehind] = useState(startOn(CLOUDFLARE_TYPES));
  // Through the gateway, the connection is saved as the provider behind it.
  const viaCloudflare = choice === VIA_CLOUDFLARE;
  const type = viaCloudflare ? behind : choice;
  const [name, setName] = useState("");
  const [slug, setSlug] = useState("");
  const [slugTaken, setSlugTaken] = useState(false);
  const [cloudflare, setCloudflare] = useState<CloudflareDraft>(NO_CLOUDFLARE);
  const [custom, setCustom] = useState<CustomDraft>(NO_CUSTOM);
  const [host, setHost] = useState("");
  const [moreOptions, setMoreOptions] = useState(false);
  const slugInput = useRef<HTMLInputElement>(null);
  // Focus follows the person's own action: opening the dialog must not take it off the first field.
  const focusSlug = useRef(false);
  useEffect(() => {
    if (!focusSlug.current || !slugInput.current) return;
    focusSlug.current = false;
    slugInput.current.focus();
  });
  // Only the default slug being taken asks for one; a refused save asks in every case the console cannot see.
  // A turned-off connection keeps its slug, so it counts too.
  const defaultSlugTaken = (candidate: string) => providers.some((provider) => provider.slug === candidate);
  const slugRequired = slugTaken || defaultSlugTaken(type);
  const slugInvalid = slug !== "" && !SLUG.test(slug);
  const isCustom = type === "custom";
  // The base URL is judged only on the route that uses it.
  const hostChecked = !isCustom && !viaCloudflare ? checkedHost(host) : null;
  const hostProblem = hostChecked !== null && !hostChecked.ok ? hostChecked.message : null;
  // Every host the key would be sent to, as the gateway routes it once it has saved the base URL. A key is kept only for these.
  const customChecked = isCustom ? checkedHost(custom.baseUrl) : null;
  const savedBase = (checked: ReturnType<typeof checkedHost>) => (checked !== null && checked.ok ? checked.baseUrl : null);
  const destinations = keyDestinationText(type, {
    baseUrl: isCustom ? savedBase(customChecked) : savedBase(hostChecked),
    cloudflareGateway: viaCloudflare ? { accountId: cloudflare.accountId.trim(), gatewayId: cloudflare.gatewayId.trim() } : null,
  });
  const [secret, setSecret, keyCleared] = useBoundSecret(JSON.stringify([type, destinations, isCustom ? [custom.header.trim().toLowerCase(), custom.format] : null]));
  const keyHint =
    keyCleared && secret === ""
      ? "Enter the key again: it was cleared when the address changed."
      : viaCloudflare
        ? "Leave it empty to use the provider keys stored in your Cloudflare AI Gateway."
        : isCustom
          ? "Sent in the API key header you set above."
          : undefined;

  const reset = () => {
    setChoice(startOn(DIRECT_TYPES));
    setBehind(startOn(CLOUDFLARE_TYPES));
    setHost("");
    setMoreOptions(false);
    setName("");
    setSlug("");
    setSlugTaken(false);
    setSecret("");
    setCloudflare(NO_CLOUDFLARE);
    setCustom(NO_CUSTOM);
    test.clear();
  };
  // Through Cloudflare, the key is optional: Cloudflare can use the keys it stores.
  const ready = cloudflareReady({ ...cloudflare, on: viaCloudflare }, false) && (secret !== "" || viaCloudflare) && (!isCustom || customReady(custom)) && hostProblem === null;
  // A new setting always carries its token.
  const route = viaCloudflare
    ? { cloudflareGateway: { accountId: cloudflare.accountId.trim(), gatewayId: cloudflare.gatewayId.trim(), token: cloudflare.token } }
    : isCustom
      ? { baseUrl: custom.baseUrl.trim(), auth: { header: custom.header.trim().toLowerCase(), format: storedFormat(custom.format) } }
      : host.trim() !== ""
        ? { baseUrl: host.trim() }
        : {};

  // The slug follows the type that is saved: the provider behind the gateway, through Cloudflare.
  const slugFor = (nextType: string) => {
    setSlugTaken(false);
    test.clear();
    if (defaultSlugTaken(nextType)) focusSlug.current = true;
    // The field is about to disappear; a hidden value must not be sent.
    else setSlug("");
  };

  const chooseProvider = (value: string) => {
    setChoice(value);
    setCloudflare(NO_CLOUDFLARE);
    setCustom(NO_CUSTOM);
    setHost("");
    slugFor(value === VIA_CLOUDFLARE ? behind : value);
  };

  // The gateway's own fields stay: they name the gateway, not the provider behind it.
  const chooseBehind = (value: string) => {
    setBehind(value);
    slugFor(value);
  };

  const submit = async () => {
    try {
      await create.mutateAsync({ type, name: name.trim(), ...(secret ? { secret } : {}), ...(slugRequired && slug ? { slug } : {}), ...route });
      toast.success(`Added ${providerLabel(type)}`);
      reset();
      onOpenChange(false);
    } catch (error) {
      // A slug the console could not see is taken: ask for one.
      if (error instanceof ApiError && error.status === 409 && error.code === "conflict") {
        setSlugTaken(true);
        focusSlug.current = true;
      }
      toast.error(errorMessage(error, "Could not store the credential"));
    } finally {
      create.reset();
    }
  };

  return (
    <FormDialog
      open={open}
      onOpenChange={(next) => {
        if (!next) reset();
        onOpenChange(next);
      }}
      title="Add a provider"
      submitLabel="Add provider"
      pending={create.isPending}
      disabled={!type || !name.trim() || !ready || (slugRequired && (slug === "" || slugInvalid))}
      onSubmit={() => void submit()}
      secondaryAction={
        <Button
          type="button"
          variant="secondary"
          // Away from Cancel and Add provider: a dry run is not a way out of the form.
          className="sm:mr-auto"
          disabled={!ready || test.pending}
          onClick={() => test.run({ type, ...(secret ? { secret } : {}), ...route })}
        >
          Test provider
        </Button>
      }
    >
      <Field label="Name" htmlFor="provider-name" hint="How this provider is named in the list.">
        <Input
          id="provider-name"
          {...PLAIN_FIELD}
          value={name}
          maxLength={100}
          placeholder="Prod OpenAI"
          autoFocus
          onChange={(event) => setName(event.target.value)}
        />
      </Field>
      <Field label="Provider" htmlFor="provider-type">
        <Select value={choice} onValueChange={chooseProvider}>
          <SelectTrigger id="provider-type" className="w-full">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {DIRECT_TYPES.map((entry) => (
              <SelectItem key={entry.type} value={entry.type}>
                <ProviderName type={entry.type} />
              </SelectItem>
            ))}
            <SelectSeparator />
            <SelectItem value="vercel">
              <ProviderName type="vercel" />
            </SelectItem>
            <SelectItem value={VIA_CLOUDFLARE}>
              <span className="inline-flex items-center gap-1.5">
                <CloudflareGatewayIcon />
                Cloudflare AI Gateway
              </span>
            </SelectItem>
            <SelectItem value="custom">
              <ProviderName type="custom" />
            </SelectItem>
          </SelectContent>
        </Select>
      </Field>
      {/* Right under the choice, before any setting: what a custom provider gets. */}
      {isCustom ? <TrustNotice kind="custom" /> : null}
      {viaCloudflare ? (
        <>
          <Field label="Provider behind the gateway" htmlFor="provider-behind">
            <Select value={behind} onValueChange={chooseBehind}>
              <SelectTrigger id="provider-behind" className="w-full">
                <SelectValue />
              </SelectTrigger>
              <SelectContent>
                {CLOUDFLARE_TYPES.map((entry) => (
                  <SelectItem key={entry.type} value={entry.type}>
                    <ProviderName type={entry.type} />
                  </SelectItem>
                ))}
              </SelectContent>
            </Select>
          </Field>
          <CloudflareFields
            draft={cloudflare}
            onChange={(next) => {
              setCloudflare(next);
              test.clear();
            }}
          />
        </>
      ) : null}
      {isCustom ? (
        <CustomFields
          draft={custom}
          onChange={(next) => {
            setCustom(next);
            test.clear();
          }}
        />
      ) : null}
      <Field label={viaCloudflare ? "Provider API key (optional)" : "API key"} htmlFor="provider-secret" hint={keyHint}>
        <Input
          id="provider-secret"
          {...SECRET_FIELD}
          value={secret}
          placeholder="sk-…"
          onChange={(event) => {
            setSecret(event.target.value);
            test.clear();
          }}
        />
      </Field>
      {slugRequired ? (
        <Field
          label="Slug"
          htmlFor="provider-slug"
          hint={
            <>
              Another instance already uses <code className="font-mono">{type}</code>, so this one needs its own{" "}
              <code className="font-mono">/proxy/&lt;slug&gt;/*</code> segment.
            </>
          }
        >
          <Input
            id="provider-slug"
            ref={slugInput}
            {...PLAIN_FIELD}
            className="font-mono"
            value={slug}
            placeholder={`${type}-dev`}
            aria-invalid={slugInvalid || undefined}
            onChange={(event) => setSlug(event.target.value)}
          />
          {slugInvalid ? <p className="text-sm text-destructive">Use lowercase letters, digits and dashes.</p> : null}
        </Field>
      ) : null}
      {!isCustom && !viaCloudflare ? (
        <div className="space-y-4">
          <button
            type="button"
            className="inline-flex items-center gap-1 text-sm font-medium text-muted-foreground hover:text-foreground"
            aria-expanded={moreOptions || host !== ""}
            aria-controls="provider-more-options"
            onClick={() => setMoreOptions((open) => !(open || host !== ""))}
          >
            {moreOptions || host !== "" ? <ChevronDown className="size-4" /> : <ChevronRight className="size-4" />}
            Additional options
          </button>
          {/* Open while it holds a base URL, so a value in use is never hidden. */}
          {moreOptions || host !== "" ? (
            <div id="provider-more-options">
              <HostField
                id="provider-host"
                label="Base URL (optional)"
                value={host}
                problem={hostProblem}
                onChange={(next) => {
                  setHost(next);
                  test.clear();
                }}
              />
            </div>
          ) : null}
        </div>
      ) : null}
      <TestResult result={test.result} type={type} viaGateway={viaCloudflare} />
    </FormDialog>
  );
}


/** A custom provider's base URL and key header, as the add form holds them, and the trust choice. */
interface CustomDraft {
  baseUrl: string;
  header: string;
  format: string;
}

/**
 * Where the key goes in a custom provider's key format, as the form shows it.
 * The API's own word for it is `{key}`; `storedFormat` turns one into the other.
 */
const KEY_PLACEHOLDER = "{API_KEY}";

/** The format as the API takes it: `{API_KEY}` becomes `{key}`, and a `{key}` typed as it is stays. */
function storedFormat(format: string): string {
  return format.split(KEY_PLACEHOLDER).join("{key}");
}

const NO_CUSTOM: CustomDraft = { baseUrl: "", header: "authorization", format: `Bearer ${KEY_PLACEHOLDER}` };

/** Complete enough to send: an https base URL, a header, and a format with the key's place once. */
function customReady(draft: CustomDraft): boolean {
  return (
    draft.baseUrl.trim().startsWith("https://") &&
    draft.header.trim() !== "" &&
    storedFormat(draft.format).split("{key}").length === 2
  );
}

/**
 * What the gateway does, and does not, for the endpoints a person lists (plan
 * section 4.5), said where they are listed. An app's passthrough endpoints
 * have no price. A custom provider's API-style endpoints are priced by
 * model, and its passthrough endpoints may have a flat price per request.
 */
export function TrustNotice({ kind }: { kind: "passthrough" | "custom" }) {
  const subject = kind === "custom" ? "Custom providers" : "Passthrough endpoints";
  const supported =
    kind === "custom"
      ? [
          "Your API key stays protected in the gateway, never in your app.",
          "Request limits apply.",
          "An endpoint of an API style is counted from each answer and priced at your model prices, so spending limits apply.",
          "A passthrough endpoint with a price counts that price for each request, so spending limits apply.",
        ]
      : ["Your API key stays protected in the gateway, never in your app.", "Request limits apply."];
  const unsupported =
    kind === "custom"
      ? [
          "Counting what a passthrough endpoint really costs: it counts your price, not the provider's.",
          "A passthrough endpoint without a price counts at no cost, and goes through even when a spending limit is reached.",
        ]
      : ["Requests are not counted in usage cost.", "Budget limit is not applied, even if reached."];
  return (
    <Alert>
      <AlertDescription className="space-y-3">
        <div>
          <p className="flex items-center gap-1.5 font-medium text-foreground">
            <CircleCheck aria-hidden className="size-4 text-emerald-600 dark:text-emerald-400" />
            {subject} support:
          </p>
          <ul className="pl-[1.375rem]">
            {supported.map((line) => (
              <li key={line} className="flex gap-1.5">
                <span aria-hidden>•</span>
                {line}
              </li>
            ))}
          </ul>
        </div>
        <div>
          <p className="flex items-center gap-1.5 font-medium text-foreground">
            <CircleX aria-hidden className="size-4 text-red-600 dark:text-red-400" />
            {subject} don't support:
          </p>
          <ul className="pl-[1.375rem]">
            {unsupported.map((line) => (
              <li key={line} className="flex gap-1.5">
                <span aria-hidden>•</span>
                {line}
              </li>
            ))}
          </ul>
        </div>
      </AlertDescription>
    </Alert>
  );
}

function CustomFields({ draft, onChange }: { draft: CustomDraft; onChange: (draft: CustomDraft) => void }) {
  return (
    <>
      <Field label="Base URL" htmlFor="custom-base-url">
        <Input
          id="custom-base-url"
          value={draft.baseUrl}
          placeholder="https://llm.example.com/v1/"
          autoComplete="off"
          onChange={(event) => onChange({ ...draft, baseUrl: event.target.value })}
        />
      </Field>
      <Field label="API key header" htmlFor="custom-header">
        <Input id="custom-header" value={draft.header} autoComplete="off" onChange={(event) => onChange({ ...draft, header: event.target.value })} />
      </Field>
      <Field label="API key format" htmlFor="custom-format" hint={`${KEY_PLACEHOLDER} is replaced with the API key.`}>
        <Input id="custom-format" value={draft.format} autoComplete="off" onChange={(event) => onChange({ ...draft, format: event.target.value })} />
      </Field>
    </>
  );
}

type ListedPath = NonNullable<ProviderConnection["passthrough"]>[number];

export type FieldSetting = NonNullable<ListedPath["set_fields"]>[number];

/** An endpoint with field settings: a custom provider's, or an app's passthrough endpoint. */
type SettingsPath = { method: string; path: string; websocket?: boolean | undefined; set_fields?: readonly FieldSetting[] | undefined };

/**
 * The key a listed endpoint's field settings are kept under while its row is
 * edited: the method and the path, with each part's name left out, so
 * renaming `{file_id}` to `{id}` keeps the same settings, and whether it is a
 * WebSocket path, so a plain GET at the same address keeps its own.
 */
export const pathKey = (path: { method: string; path: string; websocket?: boolean }) =>
  `${path.method} ${path.path.replace(/^\/+/u, "").replace(/\{[^}]*\}/gu, "{}")}${path.websocket === true ? " websocket" : ""}`;

/**
 * A field setting as shown: for a field the provider suggests, its short
 * name, why it is there, and the value it suggests. Shown only, never sent.
 */
type ShownField = FieldSetting & { label?: string; reason?: string; suggested_value?: unknown };

/** A field setting as it is saved: without what is only shown about it. */
function settingOnly({ label: _label, reason: _reason, suggested_value: _suggested, ...setting }: ShownField): FieldSetting {
  return setting;
}

/**
 * The endpoints to save: each line, with its field settings as they stand in
 * the draft. An endpoint the draft has no settings for is sent without any, so
 * a newly listed one gets the provider's safe defaults and a kept one keeps
 * what it has; an empty list sets none.
 */
export function pathsToSave<Path extends SettingsPath>(paths: readonly Path[], fields: Readonly<Record<string, readonly FieldSetting[]>>): Path[] {
  return paths.map((path) => {
    const set = fields[pathKey(path)];
    return set === undefined ? path : { ...path, set_fields: [...set] };
  });
}

/** What a field's value reads as: JSON, and a time from now in seconds. */
function valueText(field: { value?: unknown; suggested_value?: unknown; as?: string }, value: unknown = field.value): string {
  const text = JSON.stringify(value);
  return field.as === "time_from_now" ? `${text} seconds from sending` : text;
}

/** The key a field's typed text is kept under in the draft. */
const textKey = (path: SettingsPath, field: { in: string; name: string }) => `${pathKey(path)}|${field.in}:${field.name}`;

/**
 * The field settings shown for a listed endpoint: its own, or for a newly
 * listed one the provider's safe defaults that saving will write in. A field
 * the provider suggests shows its label and reason, read from the provider
 * here, as only the settings are saved.
 */
function shownFields(type: string, path: SettingsPath, isNew: boolean, fields: readonly FieldSetting[] | undefined, route?: ConnectionRoute): ShownField[] {
  const suggested = suggestedPath(type, path.method, path.path, route);
  return fields !== undefined
      ? fields.map((field) => {
          const known = suggested?.fields.find((entry) => entry.in === field.in && entry.name === field.name);
          return known === undefined ? field : { ...field, label: known.label, reason: known.reason, suggested_value: known.value };
        })
      : isNew && suggested !== null
        ? suggested.fields.map((field) => ({
            in: field.in,
            name: field.name,
            value: field.value,
            ...(field.as !== undefined ? { as: field.as } : {}),
            ...(field.aliases !== undefined ? { aliases: [...field.aliases] } : {}),
            label: field.label,
            reason: field.reason,
            suggested_value: field.value,
          }))
        : [];
}

/**
 * Whether any field value shown for these endpoints is typed so it does not
 * read as JSON: saving waits until it does, or until it is removed.
 */
export function unreadableValues(
  type: string,
  paths: readonly SettingsPath[],
  saved: ReadonlySet<string>,
  fields: Readonly<Record<string, readonly FieldSetting[]>>,
  texts: Readonly<Record<string, string>>,
  route?: ConnectionRoute,
): boolean {
  return paths.some((path) =>
    shownFields(type, path, !saved.has(pathKey(path)), fields[pathKey(path)], route).some((field) => {
      const typed = texts[textKey(path, field)];
      if (typed === undefined) return false;
      try {
        JSON.parse(typed);
        return false;
      } catch {
        return true;
      }
    }),
  );
}

/** What to say when a value typed for a field does not read as JSON. */
export const UNREADABLE_VALUE = 'Write each value as JSON, such as 60 or "true".';

/**
 * A listed endpoint's field settings, and for a newly listed one the
 * provider's safe defaults that saving will write in (plan section 4.5): each
 * with its label, the reason, and its value, which a person can change or
 * remove.
 */
export function SafeDefaults({
  type,
  path,
  isNew,
  fields,
  onChange,
  textOf,
  onText,
  route,
}: {
  type: string;
  path: SettingsPath;
  isNew: boolean;
  fields: readonly FieldSetting[] | undefined;
  onChange: (fields: FieldSetting[]) => void;
  /** A field's text as typed so far, kept in the draft so it survives while a path is briefly invalid. */
  textOf: (key: string) => string | undefined;
  onText: (key: string, text: string) => void;
  /** Where the connection sends its requests, which decides which suggested endpoint a path is. */
  route?: ConnectionRoute;
}) {
  const shown = shownFields(type, path, isNew, fields, route);
  if (shown.length === 0) return null;
  return (
    <div className="space-y-2 rounded-md border p-3 text-sm" data-testid="safe-defaults">
      <p className="font-medium">
        Safe defaults · {path.method} {path.path}
      </p>
      {fields === undefined ? <p className="text-muted-foreground">Set when you save. You can change or remove them.</p> : null}
      {shown.map((field, index) => (
        <div key={`${field.in}:${field.name}`} className="space-y-1">
          <div className="flex items-center justify-between gap-2">
            <span>
              <span className="font-medium">{field.label ?? field.name}</span>{" "}
              <code className="text-xs text-muted-foreground">
                {field.in} {field.name}
              </code>
            </span>
            <Button type="button" variant="ghost" size="sm" onClick={() => onChange(shown.filter((_, other) => other !== index).map(settingOnly))}>
              Remove
            </Button>
          </div>
          {field.reason !== undefined ? <p className="text-muted-foreground">{field.reason}</p> : null}
          <Input
            aria-label={`Value of ${field.label ?? field.name}`}
            className="font-mono text-xs"
            value={textOf(textKey(path, field)) ?? JSON.stringify(field.value)}
            // The draft follows every keystroke, so pressing Enter saves the value shown, not the last one read on blur.
            onChange={(event) => {
              onText(textKey(path, field), event.target.value);
              let value: unknown;
              try {
                value = JSON.parse(event.target.value) as unknown;
              } catch {
                return;
              }
              onChange(shown.map((other, at) => settingOnly(at === index ? { ...other, value } : other)));
            }}
          />
          {field.suggested_value !== undefined && JSON.stringify(field.suggested_value) !== JSON.stringify(field.value) ? (
            <p className="text-xs text-muted-foreground">Suggested: {valueText(field, field.suggested_value)}</p>
          ) : null}
        </div>
      ))}
    </div>
  );
}

/**
 * What a live-session token endpoint gives up (plan D4), said where a person
 * lists one. The known holes are named, not hidden.
 */
export function LiveTokenNotice() {
  return (
    <Alert>
      <AlertCircle />
      <AlertTitle>Live-session tokens are not metered, not capped</AlertTitle>
      <AlertDescription>
        <ul className="list-disc space-y-1 pl-4">
          <li>An endpoint here mints a short-lived secret. The live call it starts goes straight to the provider, so the gateway cannot count its cost or end it.</li>
          <li>Each mint still needs the app's sign-in and counts toward its request limits.</li>
          <li>Its safe defaults let the secret start a call for 60 seconds only, where the provider lets the request set it.</li>
          <li>ElevenLabs' token carries a link that can start more calls within about 15 minutes.</li>
          <li>One OpenAI client secret can start several calls before it expires.</li>
        </ul>
      </AlertDescription>
    </Alert>
  );
}

/** The field settings a saved list holds, by endpoint. */
export function fieldsOf(listed: readonly SettingsPath[]): Record<string, FieldSetting[]> {
  return Object.fromEntries(listed.filter((path) => path.set_fields !== undefined).map((path) => [pathKey(path), [...path.set_fields!]]));
}

/**
 * A custom provider's endpoints: every one it serves, each with its method,
 * path, price and type. The trust choice was made when it was added.
 */
export function EndpointsDialog({ provider, onClose }: { provider: ProviderConnection | null; onClose: () => void }) {
  const update = useUpdateProvider();
  // The endpoints the draft was made from, saved at the revision it was opened at (`useOpenedRevision`).
  const [listed, setListed] = useState(provider?.passthrough ?? []);
  const [rows, setRows] = useState<PathRow[]>(() => rowsOfPaths(listed));
  const [fields, setFields] = useState<Record<string, FieldSetting[]>>(() => fieldsOf(listed));
  // Field values as typed so far, by endpoint and field (`textKey`): saving checks the ones still shown.
  const [texts, setTexts] = useState<Record<string, string>>({});
  const opened = useOpenedRevision(
    provider,
    (latest) => {
      const now = latest.passthrough ?? [];
      setListed(now);
      setRows(rowsOfPaths(now));
      setFields(fieldsOf(now));
      setTexts({});
    },
    onClose,
  );
  const problems = pathRowProblems(rows, true, pathKey);
  const paths = pathsOfRows(rows, true, pathKey);
  const type = provider?.type ?? "";
  const saved = new Set(listed.map(pathKey));
  // Saving is offered only when it would change something: a blank row lists nothing, so adding one changes nothing.
  const changed = rowsChanged(rows, listed, true) || JSON.stringify(fields) !== JSON.stringify(fieldsOf(listed)) || Object.keys(texts).length > 0;
  const setRow = (index: number, change: Partial<PathRow>) => setRows(rows.map((row, at) => (at === index ? { ...row, ...change } : row)));

  const save = async () => {
    if (!provider || paths === null) return;
    if (unreadableValues(type, paths, saved, fields, texts)) {
      toast.error(UNREADABLE_VALUE);
      return;
    }
    try {
      await update.mutateAsync({ id: provider.id, body: { revision: opened.revision, passthrough: paths.length === 0 ? null : pathsToSave(paths, fields) } });
      if (!opened.mounted.current) return;
      toast.success(paths.length === 0 ? "No endpoints listed" : "Endpoints saved");
      onClose();
    } catch (error) {
      opened.failed(error, "Could not save the endpoints");
    } finally {
      update.reset();
    }
  };

  return (
    <FormDialog
      open={provider !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title="Endpoints"
      description="Every endpoint this provider serves."
      submitLabel="Save endpoints"
      className="sm:max-w-3xl"
      pending={update.isPending}
      disabled={opened.conflict || opened.reloading || paths === null || !changed}
      onSubmit={() => void save()}
    >
      {opened.conflict ? (
        <ConflictNotice
          reloading={opened.reloading}
          onReload={() => void opened.reload()}
          title="These endpoints changed since you opened them"
          body="Someone else saved this provider. Reload to see their endpoints, then make your change again."
          label="Reload endpoints"
        />
      ) : null}
      <fieldset className="space-y-3" disabled={opened.reloading} aria-busy={opened.reloading}>
        {rows.length === 0 ? <EmptyState>No endpoints listed.</EmptyState> : null}
        {rows.map((row, index) => {
          const path = listedOf(row, true);
          return (
            <PathRowFields
              key={row.key}
              row={row}
              custom
              problem={problems[index] ?? null}
              onChange={(change) => setRow(index, change)}
              onRemove={() => setRows(rows.filter((_, at) => at !== index))}
            >
              {path !== null ? (
                <SafeDefaults
                  type={type}
                  path={path}
                  isNew={!saved.has(pathKey(path))}
                  fields={fields[pathKey(path)]}
                  onChange={(next) => setFields((current) => ({ ...current, [pathKey(path)]: next }))}
                  textOf={(key) => texts[key]}
                  onText={(key, typed) => setTexts((current) => ({ ...current, [key]: typed }))}
                />
              ) : null}
            </PathRowFields>
          );
        })}
        <Button type="button" variant="outline" size="sm" onClick={() => setRows([...rows, emptyPathRow()])}>
          <Plus className="size-4" />
          Add endpoint
        </Button>
      </fieldset>
      <ul className="list-disc space-y-1 pl-4 text-xs text-muted-foreground">
        <li>
          <span className="font-medium text-foreground">Path</span>: you can add placeholders in braces, for example:{" "}
          <code>{"models/{model_id}/versions/{version_id}"}</code>.
        </li>
        <li>
          <span className="font-medium text-foreground">Price</span>: what one request to a passthrough endpoint costs you, in dollars, the same every time,
          as search and scraping APIs charge. Leave it empty to count its requests at no cost.
        </li>
        <li>
          <span className="font-medium text-foreground">Type</span>: an endpoint of an API style, such as OpenAI chat completions, is read like that API
          and priced by model, at this provider's prices. A passthrough endpoint is sent as it is. A live WebSocket endpoint is priced by the minute.
        </li>
      </ul>
      <TrustNotice kind="custom" />
    </FormDialog>
  );
}

/**
 * One listed endpoint: its method and path on one line, and on a custom
 * provider its price and type. An endpoint of an API style is a POST priced
 * by model; a live WebSocket endpoint is a GET priced by the minute. An app's
 * passthrough endpoint has no price and no type.
 */
export function PathRowFields({
  row,
  custom,
  problem,
  onChange,
  onRemove,
  children,
}: {
  row: PathRow;
  custom: boolean;
  problem: PathProblem | null;
  onChange: (change: Partial<PathRow>) => void;
  onRemove: () => void;
  /** What the endpoint sets on each request, shown under it. */
  children?: React.ReactNode;
}) {
  const styled = row.kind !== "passthrough" && row.kind !== "websocket";
  const method = row.kind === "websocket" ? "GET" : styled ? "POST" : row.method;
  const name = row.path.trim() === "" ? "New endpoint" : row.path.trim();
  return (
    <div className="space-y-2" role="group" aria-label={name}>
      <div className="flex flex-wrap items-center gap-2">
        <Select value={method} disabled={row.kind !== "passthrough"} onValueChange={(value) => onChange({ method: value as Method })}>
          <SelectTrigger aria-label="Method" className="w-28 font-mono text-xs">
            <SelectValue />
          </SelectTrigger>
          <SelectContent>
            {METHODS.map((entry) => (
              <SelectItem key={entry} value={entry} className="font-mono text-xs">
                {entry}
              </SelectItem>
            ))}
          </SelectContent>
        </Select>
        <Input
          aria-label="Path"
          className="min-w-48 flex-1 font-mono text-xs"
          placeholder={custom ? "predictions/{prediction_id}" : "v1/files/{file_id}"}
          value={row.path}
          autoComplete="off"
          spellCheck={false}
          aria-invalid={problem?.on === "path" ? true : undefined}
          onChange={(event) => onChange({ path: event.target.value })}
        />
        {!custom ? null : styled ? (
          <span className="w-44 text-xs text-muted-foreground">Priced by model</span>
        ) : (
          <div className="flex w-44 items-center gap-1.5">
            <div className="relative flex-1">
              <span className="pointer-events-none absolute top-1/2 left-2.5 -translate-y-1/2 text-xs text-muted-foreground">$</span>
              <Input
                aria-label={row.kind === "websocket" ? "Price per minute" : "Price per request"}
                className="pl-5 text-xs"
                inputMode="decimal"
                placeholder={row.kind === "websocket" ? "0.06" : "Not priced"}
                value={row.price}
                autoComplete="off"
                aria-invalid={problem?.on === "price" ? true : undefined}
                onChange={(event) => onChange({ price: event.target.value })}
              />
            </div>
            <span className="shrink-0 text-xs text-muted-foreground">{row.kind === "websocket" ? "/ min" : "/ request"}</span>
          </div>
        )}
        {custom ? (
          <Select value={row.kind} onValueChange={(value) => onChange({ kind: value as PathKind })}>
            <SelectTrigger aria-label="Type" className="w-52 text-xs">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              {(Object.keys(KIND_LABELS) as PathKind[]).map((kind) => (
                <SelectItem key={kind} value={kind} className="text-xs">
                  {KIND_LABELS[kind]}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        ) : null}
        <Button type="button" variant="ghost" size="icon" aria-label={`Remove ${name}`} onClick={onRemove}>
          <Trash2 className="size-4" />
        </Button>
      </div>
      {problem !== null ? <p className="text-sm text-destructive">{problem.text}</p> : null}
      {children}
    </div>
  );
}

function ReplaceKeyDialog({ provider, onClose }: { provider: ProviderConnection | null; onClose: () => void }) {
  const update = useUpdateProvider();
  const test = useKeyTest();
  const opened = useOpenedRevision(provider, () => test.clear(), onClose);
  // Where the key goes, from the connection as the list now has it: a host moved elsewhere clears the key.
  const destinations = provider
    ? keyDestinationText(provider.type, { baseUrl: provider.baseUrl, cloudflareGateway: provider.cloudflareGateway ?? null })
    : "";
  const [secret, setSecret] = useBoundSecret(JSON.stringify([destinations, opened.revision, opened.conflict]));

  const submit = async () => {
    if (!provider) return;
    try {
      await update.mutateAsync({ id: provider.id, body: { revision: opened.revision, secret } });
      if (!opened.mounted.current) return;
      toast.success(`Updated the key for ${provider.name}`);
      onClose();
    } catch (error) {
      opened.failed(error, "Could not update the credential");
    } finally {
      update.reset();
    }
  };

  return (
    <FormDialog
      open={provider !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title={`Update the key for ${provider?.name ?? ""}`}
      description="The new credential replaces the old one in place. Custom pricing is kept, and requests pick it up within a minute."
      submitLabel="Update key"
      pending={update.isPending}
      disabled={opened.conflict || opened.reloading || !secret}
      onSubmit={() => void submit()}
      secondaryAction={
        // Through Cloudflare the key goes to the gateway, whose token stays at the gateway: there is nothing to test it with here.
        provider?.cloudflareGateway ? null : (
          <Button
            type="button"
            variant="secondary"
            className="sm:mr-auto"
            disabled={!secret || !provider || test.pending || opened.conflict}
            // Against the connection's own host, if it has one.
            onClick={() =>
              provider &&
              test.run({ type: provider.type, secret, ...(provider.baseUrl ? { baseUrl: provider.baseUrl } : {}), ...(provider.auth ? { auth: provider.auth } : {}) })
            }
          >
            Test key
          </Button>
        )
      }
    >
      {opened.conflict ? <ConflictNotice reloading={opened.reloading} onReload={() => void opened.reload()} /> : null}
      <Field label="New API key" htmlFor="provider-new-secret">
        <Input
          id="provider-new-secret"
          {...SECRET_FIELD}
          value={secret}
          disabled={opened.conflict}
          onChange={(event) => {
            setSecret(event.target.value);
            test.clear();
          }}
        />
      </Field>
      <TestResult result={test.result} type={provider?.type ?? ""} />
    </FormDialog>
  );
}

/**
 * A built-in provider's own host, replaced: a self-hosted server, a regional
 * host or Azure OpenAI. Requests are still priced from our list.
 */
function HostField({
  id,
  label,
  value,
  problem,
  onChange,
}: {
  id: string;
  label: string;
  value: string;
  problem: string | null;
  onChange: (value: string) => void;
}) {
  return (
    <Field
      label={label}
      htmlFor={id}
      hint="Only if the provider runs somewhere else, such as Azure, vLLM, a regional host or your own proxy. Enter the base address only, without an endpoint path."
    >
      <Input
        id={id}
        {...PLAIN_FIELD}
        className="font-mono"
        value={value}
        placeholder="https://my-vllm.example.com/v1/"
        aria-invalid={problem !== null || undefined}
        onChange={(event) => onChange(event.target.value)}
      />
      {problem !== null ? <p className="text-sm text-destructive">{problem}</p> : null}
    </Field>
  );
}

/** A typed base URL as the gateway would save it, or its refusal; null when empty. */
function checkedHost(typed: string, stored: string | null = null): ReturnType<typeof normalizedBaseUrl> | null {
  return typed.trim() === "" ? null : normalizedBaseUrl(typed, stored);
}

/**
 * A typed key, kept only for the binding it was typed under: where it would
 * go (every host the gateway can send it to) and, for an existing connection,
 * the revision the dialog holds and whether that revision was refused. Once
 * any of them changes, the key is deleted, not hidden: going back to an
 * earlier destination never brings it back, so a test or a save can only send
 * a key to where the person typed it for.
 */
function useBoundSecret(binding: string): [string, (value: string) => void, boolean] {
  const [state, setState] = useState({ binding, value: "", cleared: false });
  const set = (value: string) => setState({ binding, value, cleared: false });
  if (state.binding !== binding) {
    // Whether a typed key was dropped, so the form can say why the field is empty.
    const cleared = state.value !== "" || state.cleared;
    setState({ binding, value: "", cleared });
    return ["", set, cleared];
  }
  return [state.value, set, state.cleared];
}

/**
 * The revision a connection dialog was opened at, kept until the person
 * reloads: a save never takes a newer revision the list loaded since, so
 * another admin's change is refused rather than overwritten. `mounted` says
 * whether the dialog is still the one for this connection when an answer
 * comes back.
 */
function useOpenedRevision(provider: ProviderConnection | null, onLoaded: (latest: ProviderConnection) => void, onGone: () => void) {
  const fresh = useFreshProvider();
  const [revision, setRevision] = useState(provider?.revision ?? 0);
  const [conflict, setConflict] = useState(false);
  const [reloading, setReloading] = useState(false);
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
    };
  }, []);
  const reload = async () => {
    if (!provider) return;
    setReloading(true);
    try {
      const latest = await fresh(provider.id);
      if (!mounted.current) return;
      if (latest === null) {
        toast.error("This provider was deleted");
        onGone();
        return;
      }
      setRevision(latest.revision);
      onLoaded(latest);
      setConflict(false);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not reload the connection");
    } finally {
      if (mounted.current) setReloading(false);
    }
  };
  /** Records a save's failure: a conflict shows the reload, anything else a toast. */
  const failed = (error: unknown, fallback: string) => {
    if (!mounted.current) return;
    if (error instanceof ApiError && error.status === 409) setConflict(true);
    else toast.error(error instanceof Error ? error.message : fallback);
  };
  return { revision, conflict, reloading, reload, failed, mounted };
}

function ConflictNotice({
  reloading,
  onReload,
  title = "This connection changed since you opened it",
  body = "Someone else saved it. Reload to see their change, then make yours again.",
  label = "Reload",
}: {
  reloading: boolean;
  onReload: () => void;
  title?: string;
  body?: string;
  label?: string;
}) {
  return (
    <Alert variant="destructive">
      <AlertCircle />
      <AlertTitle>{title}</AlertTitle>
      <AlertDescription>
        <p>{body}</p>
        <Button type="button" variant="outline" size="sm" disabled={reloading} onClick={onReload}>
          {label}
        </Button>
      </AlertDescription>
    </Alert>
  );
}

/** A new name for a connection. The slug apps use stays as it is. */
function RenameDialog({ provider, onClose }: { provider: ProviderConnection | null; onClose: () => void }) {
  const update = useUpdateProvider();
  const [name, setName] = useState(provider?.name ?? "");
  const [stored, setStored] = useState(provider?.name ?? "");
  const opened = useOpenedRevision(
    provider,
    (latest) => {
      setName(latest.name);
      setStored(latest.name);
    },
    onClose,
  );
  const trimmed = name.trim();

  const submit = async () => {
    if (!provider) return;
    try {
      await update.mutateAsync({ id: provider.id, body: { revision: opened.revision, name: trimmed } });
      if (!opened.mounted.current) return;
      toast.success(`Renamed to ${trimmed}`);
      onClose();
    } catch (error) {
      opened.failed(error, "Could not rename the provider");
    } finally {
      update.reset();
    }
  };

  return (
    <FormDialog
      open={provider !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title="Rename provider"
      description={provider ? `Only the display name changes. Apps keep calling it by its slug, ${provider.slug}.` : undefined}
      submitLabel="Save name"
      pending={update.isPending}
      disabled={opened.conflict || opened.reloading || trimmed === "" || trimmed === stored}
      onSubmit={() => void submit()}
    >
      {opened.conflict ? <ConflictNotice reloading={opened.reloading} onReload={() => void opened.reload()} /> : null}
      <Field label="Name" htmlFor="provider-rename">
        <Input id="provider-rename" {...PLAIN_FIELD} value={name} maxLength={100} readOnly={opened.reloading} onChange={(event) => setName(event.target.value)} />
      </Field>
    </FormDialog>
  );
}

/**
 * Where a built-in provider's requests go: its own host, or a base URL. A key
 * goes only where it was given: a new base URL needs a key typed for it, and
 * going back to the provider's own hosts sends the stored key there only when
 * the person says so, or takes a replacement key. Every confirmation names
 * every host the key would reach.
 */
function HostDialog({ provider, onClose }: { provider: ProviderConnection | null; onClose: () => void }) {
  const update = useUpdateProvider();
  const test = useKeyTest();
  const [stored, setStored] = useState(provider?.baseUrl ?? "");
  const [host, setHost] = useState(provider?.baseUrl ?? "");
  const [keepKey, setKeepKey] = useState(false);
  const opened = useOpenedRevision(
    provider,
    (latest) => {
      // Now through Cloudflare, whose own dialog sets where it goes.
      if (latest.cloudflareGateway) {
        toast.info("This connection now goes through Cloudflare AI Gateway");
        onClose();
        return;
      }
      setStored(latest.baseUrl ?? "");
      setHost(latest.baseUrl ?? "");
      setKeepKey(false);
      test.clear();
    },
    onClose,
  );
  const next = host.trim();
  const type = provider?.type ?? "";
  // As the gateway would save it: the hosts named, and the key's binding, follow the saved form.
  const checked = checkedHost(next, stored === "" ? null : stored);
  const invalid = checked !== null && !checked.ok;
  const saved = checked !== null && checked.ok ? checked.baseUrl : "";
  const destinations = keyDestinationText(type, { baseUrl: saved === "" ? null : saved, cloudflareGateway: null });
  const [secret, setSecret] = useBoundSecret(JSON.stringify([destinations, opened.revision, opened.conflict]));
  const changed = (next === "" ? "" : invalid ? next : saved) !== stored;
  // A new base URL needs a key typed for it.
  const needsKey = changed && next !== "";
  // Back to the provider's own hosts: the stored key goes there only when the person says so.
  const toOwnHost = changed && next === "";
  const ready = changed && !invalid && (needsKey ? secret !== "" : !toOwnHost || keepKey || secret !== "");

  const save = async () => {
    if (!provider) return;
    try {
      await update.mutateAsync({
        id: provider.id,
        body: { revision: opened.revision, baseUrl: next === "" ? null : next, ...(secret ? { secret } : {}) },
      });
      if (!opened.mounted.current) return;
      toast.success(next === "" ? "Connection uses the provider's own host" : "Base URL saved");
      onClose();
    } catch (error) {
      opened.failed(error, "Could not change the host");
    } finally {
      update.reset();
    }
  };

  return (
    <FormDialog
      open={provider !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title="Base URL"
      submitLabel="Save"
      pending={update.isPending}
      disabled={opened.conflict || opened.reloading || !ready}
      onSubmit={() => void save()}
      secondaryAction={
        needsKey || toOwnHost ? (
          <Button
            type="button"
            variant="secondary"
            className="sm:mr-auto"
            disabled={!secret || invalid || !provider || test.pending || opened.conflict}
            onClick={() => provider && test.run({ type: provider.type, secret, ...(next === "" ? {} : { baseUrl: next }) })}
          >
            Test key
          </Button>
        ) : null
      }
    >
      {opened.conflict ? <ConflictNotice reloading={opened.reloading} onReload={() => void opened.reload()} /> : null}
      <HostField
        id="provider-host-change"
        label="Base URL"
        value={host}
        problem={checked !== null && !checked.ok ? checked.message : null}
        onChange={(value) => {
          setHost(value);
          setKeepKey(false);
          test.clear();
        }}
      />
      {toOwnHost ? (
        <label className="flex items-center gap-2 text-sm">
          <Checkbox checked={keepKey} disabled={secret !== "" || opened.conflict} onCheckedChange={(checked) => setKeepKey(checked === true)} />
          Send the current key to {destinations}
        </label>
      ) : null}
      {needsKey || toOwnHost ? (
        <>
          <Field
            label={toOwnHost ? "Or a replacement key" : "API key"}
            htmlFor="provider-host-secret"
            hint={`${toOwnHost ? "A key typed here replaces the current one." : "The stored key is never sent to a new origin, so a new host needs it again."} Sent only to ${destinations}. Changing the address clears it.`}
          >
            <Input
              id="provider-host-secret"
              {...SECRET_FIELD}
              value={secret}
              disabled={opened.conflict}
              onChange={(event) => {
                setSecret(event.target.value);
                if (event.target.value !== "") setKeepKey(false);
                test.clear();
              }}
            />
          </Field>
          <TestResult result={test.result} type={type} />
        </>
      ) : null}
    </FormDialog>
  );
}

/**
 * Sending an existing connection through Cloudflare AI Gateway, changing it,
 * or stopping. The key's origin moves with it, so a connection that keeps a
 * key needs it again, or uses the keys stored in Cloudflare instead.
 */
function CloudflareDialog({ provider, onClose }: { provider: ProviderConnection | null; onClose: () => void }) {
  const update = useUpdateProvider();
  const [stored, setStored] = useState(provider?.cloudflareGateway ?? null);
  const [draft, setDraft] = useState<CloudflareDraft>(
    stored ? { on: true, accountId: stored.accountId, gatewayId: stored.gatewayId, token: "" } : { ...NO_CLOUDFLARE, on: true },
  );
  const [storedKeys, setStoredKeys] = useState(false);
  // Going direct again is its own step, which asks for the provider's key for where it then goes.
  const [stopping, setStopping] = useState(false);
  // A connection with a base URL loses it once its traffic goes through Cloudflare: the person confirms that, by name.
  const [dropBase, setDropBase] = useState(false);
  const [base, setBase] = useState(provider?.baseUrl ?? null);
  const opened = useOpenedRevision(
    provider,
    (latest) => {
      const now = latest.cloudflareGateway ?? null;
      setStored(now);
      setDraft(now ? { on: true, accountId: now.accountId, gatewayId: now.gatewayId, token: "" } : { ...NO_CLOUDFLARE, on: true });
      setStoredKeys(false);
      setStopping(false);
      setDropBase(false);
      setBase(latest.baseUrl ?? null);
    },
    onClose,
  );
  const sameGateway = stored !== null && draft.accountId.trim() === stored.accountId && draft.gatewayId.trim() === stored.gatewayId;
  const type = provider?.type ?? "";
  // Where a key typed here goes: the gateway being set, or, when stopping, the provider's own route.
  const throughGateway = keyDestinationText(type, {
    baseUrl: null,
    cloudflareGateway: { accountId: draft.accountId.trim(), gatewayId: draft.gatewayId.trim() },
  });
  const direct = keyDestinationText(type, { baseUrl: base, cloudflareGateway: null });
  // The gateway's address is named only once both ids are filled.
  const gatewayNamed = draft.accountId.trim() !== "" && draft.gatewayId.trim() !== "" && throughGateway !== "";
  // Turning Cloudflare on for a connection with a base URL removes the base URL in the same save.
  const removesBase = stored === null && base !== null;
  const [secret, setSecret] = useBoundSecret(JSON.stringify([stopping ? direct : throughGateway, opened.revision, opened.conflict]));

  const save = async (body: Record<string, unknown>, done: string) => {
    if (!provider) return;
    try {
      await update.mutateAsync({ id: provider.id, body: { revision: opened.revision, ...body } });
      if (!opened.mounted.current) return;
      toast.success(done);
      onClose();
    } catch (error) {
      opened.failed(error, "Could not change the connection");
    } finally {
      update.reset();
    }
  };
  // Ticking "use the keys stored in Cloudflare" means no key, whatever was typed.
  const key = storedKeys ? { secret: null } : secret ? { secret } : {};
  // A new gateway, or turning it on, moves the key: it must be sent again, or given up for Cloudflare's own.
  const moving = !sameGateway;
  const blocked = opened.conflict || opened.reloading;

  if (stopping) {
    return (
      <FormDialog
        open={provider !== null}
        onOpenChange={(open) => {
          if (!open) onClose();
        }}
        title="Stop using Cloudflare AI Gateway"
        description={`Requests go straight to ${direct} again. A key is never moved there from the gateway: enter the provider's key for it.`}
        submitLabel="Go direct"
        pending={update.isPending}
        disabled={blocked || !secret}
        onSubmit={() => void save({ cloudflareGateway: null, secret }, "Connection goes direct again")}
      >
        {opened.conflict ? <ConflictNotice reloading={opened.reloading} onReload={() => void opened.reload()} /> : null}
        <Field label="The provider's API key" htmlFor="cloudflare-direct-secret" hint={`Sent only to ${direct}.`}>
          <Input
            id="cloudflare-direct-secret"
            {...SECRET_FIELD}
            value={secret}
            disabled={blocked}
            onChange={(event) => setSecret(event.target.value)}
          />
        </Field>
        <Button type="button" variant="outline" size="sm" onClick={() => setStopping(false)}>
          Back
        </Button>
      </FormDialog>
    );
  }

  return (
    <FormDialog
      open={provider !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title="Cloudflare AI Gateway"
      description="Requests go to your Cloudflare AI Gateway, which passes them to the provider. Costs are read from the provider's own answers."
      submitLabel="Save"
      pending={update.isPending}
      disabled={blocked || !cloudflareReady(draft, sameGateway, stored) || (moving && !secret && !storedKeys) || (removesBase && !dropBase)}
      onSubmit={() =>
        void save({ cloudflareGateway: cloudflareBody(draft), ...(removesBase ? { baseUrl: null } : {}), ...key }, "Cloudflare AI Gateway saved")
      }
    >
      {opened.conflict ? <ConflictNotice reloading={opened.reloading} onReload={() => void opened.reload()} /> : null}
      <CloudflareFields draft={draft} onChange={(next) => setDraft({ ...next, on: true })} tokenOptional={sameGateway} stored={stored} />
      {removesBase ? (
        <label className="flex items-center gap-2 text-sm">
          <Checkbox checked={dropBase} disabled={blocked} onCheckedChange={(checked) => setDropBase(checked === true)} />
          Remove the base URL {base}: Cloudflare AI Gateway sends requests to the provider itself
        </label>
      ) : null}
      <Field
        label="API key"
        htmlFor="cloudflare-provider-secret"
        hint={`A connection's key goes only where it was given. Send it for a new gateway, or use the keys stored in Cloudflare.${gatewayNamed ? ` Sent only to ${throughGateway}.` : ""} Changing the account or gateway clears it.`}
      >
        <Input
          id="cloudflare-provider-secret"
          {...SECRET_FIELD}
          value={secret}
          disabled={storedKeys || blocked}
          onChange={(event) => setSecret(event.target.value)}
        />
      </Field>
      <label className="flex items-center gap-2 text-sm">
        <Checkbox
          checked={storedKeys}
          onCheckedChange={(checked) => {
            setStoredKeys(checked === true);
            if (checked === true) setSecret("");
          }}
        />
        Use the keys stored in Cloudflare, and remove this connection&apos;s key
      </label>
      {stored ? (
        <Button type="button" variant="outline" disabled={blocked} onClick={() => setStopping(true)}>
          Stop using Cloudflare AI Gateway
        </Button>
      ) : null}
    </FormDialog>
  );
}

/**
 * The prices text a person edits: the connection's own prices as JSON, or
 * empty when it has none.
 */
export function pricesText(pricing: ProviderConnection["pricing"]): string {
  return pricing === null || Object.keys(pricing).length === 0 ? "" : JSON.stringify(pricing, null, 2);
}

/** What the prices text saves: null for none, the prices, or a problem to show. */
export function parsePricesText(
  text: string,
  stored = "",
): { pricing: NonNullable<ProviderConnection["pricing"]> | null } | { problem: string } {
  if (text.trim() === "") return { pricing: null };
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch {
    return { problem: "Write the prices as JSON: an object with one entry per model." };
  }
  if (typeof value !== "object" || value === null || Array.isArray(value)) return { problem: "Write the prices as an object with one entry per model." };
  // Each amount as written, by the gateway's money rule: a float may read some as another figure.
  // Amounts already saved (`stored`) are not judged again: an old price never locks the editor.
  const amounts = jsonPriceProblem(text, stored);
  if (amounts !== null) return { problem: amounts };
  // The server checks every price; the console only checks the shape.
  return { pricing: Object.keys(value).length === 0 ? null : (value as NonNullable<ProviderConnection["pricing"]>) };
}

/**
 * A connection's own prices, in dollars: for a model our price list does not
 * have, such as a fal model priced per job, or to replace a listed price. The
 * server checks every price when it is saved.
 *
 * The form shows the common rates per model. Anything else a price carries
 * stays exactly as stored; "Edit as JSON" shows and edits all of it.
 *
 * `addModels` opens it with a new row for each of those models it has no
 * price for yet, as an app's provider settings do for a model they name.
 */
export function PricesDialog({
  provider,
  addModels = [],
  onClose,
}: {
  provider: ProviderConnection | null;
  addModels?: readonly string[];
  onClose: () => void;
}) {
  const update = useUpdateProvider();
  // Prices the form cannot show without losing something open as JSON.
  const [mode, setMode] = useState<"form" | "json">(() => (formCanShow(provider?.pricing ?? null) ? "form" : "json"));
  const [rows, setRows] = useState<PriceRow[]>(() => (formCanShow(provider?.pricing ?? null) ? withModels(rowsOf(provider?.pricing ?? null), addModels) : []));
  const [saved, setSaved] = useState<ProviderConnection["pricing"]>(provider?.pricing ?? null);
  const [modeProblem, setModeProblem] = useState<string | null>(null);
  const [text, setText] = useState(() => pricesText(provider?.pricing ?? null));
  // The JSON text "Edit as JSON" showed: while it is unchanged, going back to the form keeps the rows as they were.
  const [jsonFrom, setJsonFrom] = useState<string | null>(null);
  const opened = useOpenedRevision(
    provider,
    (latest) => {
      setSaved(latest.pricing);
      setText(pricesText(latest.pricing));
      setJsonFrom(null);
      setModeProblem(null);
      if (formCanShow(latest.pricing)) setRows(rowsOf(latest.pricing));
      else {
        setRows([]);
        setMode("json");
      }
    },
    onClose,
  );
  const reloading = opened.reloading;
  const problems = rows.map((row) => rowProblems(row, rows));
  const formValid = problems.every((found) => Object.keys(found).length === 0);
  const parsed =
    mode === "json" ? parsePricesText(text, pricesText(saved)) : formValid ? { pricing: pricingOf(rows) } : { problem: "Fix the prices marked below." };
  const untouchedJson = mode === "json" && text === jsonFrom;

  const switchMode = () => {
    setModeProblem(null);
    if (mode === "form") {
      // The form's prices when they are complete; otherwise the saved prices, as they are.
      const shown = pricesText("problem" in parsed ? saved : parsed.pricing);
      setText(shown);
      setJsonFrom(shown);
      if ("problem" in parsed) setModeProblem("The form had changes that are not complete, so this shows the saved prices.");
      setMode("json");
      return;
    }
    if (untouchedJson) {
      setMode("form");
      return;
    }
    if ("problem" in parsed) return;
    if (!formCanShow(parsed.pricing)) {
      setModeProblem("Some entries are not prices the form can show, such as a model whose value is not an object. Keep editing them as JSON.");
      return;
    }
    setRows(rowsOf(parsed.pricing));
    setMode("form");
  };

  const submit = async () => {
    if (!provider || "problem" in parsed) return;
    try {
      await update.mutateAsync({ id: provider.id, body: { revision: opened.revision, pricing: parsed.pricing } });
      toast.success(`Updated pricing for ${provider.name}`);
      if (opened.mounted.current) onClose();
    } catch (error) {
      opened.failed(error, "Could not save the pricing");
    } finally {
      update.reset();
    }
  };

  const setRow = (index: number, change: Partial<PriceRow>) => setRows(rows.map((row, at) => (at === index ? { ...row, ...change } : row)));

  return (
    <FormDialog
      open={provider !== null}
      onOpenChange={(open) => {
        if (!open) onClose();
      }}
      title="Custom model pricing"
      description="For models the built-in price list does not cover, or prices it in a way you disagree with. Enter $0 for a model that is genuinely free. A cache price left blank bills at the input price."
      submitLabel="Save pricing"
      className="sm:max-w-3xl"
      pending={update.isPending}
      disabled={opened.conflict || reloading || "problem" in parsed}
      onSubmit={() => void submit()}
    >
      {opened.conflict ? (
        <ConflictNotice
          reloading={reloading}
          onReload={() => void opened.reload()}
          title="These prices changed since you opened them"
          body="Someone else saved this provider. Reload to see their prices, then make your change again."
          label="Reload prices"
        />
      ) : null}
      {mode === "form" ? (
        <fieldset className="space-y-3" disabled={reloading} aria-busy={reloading}>
          {rows.length === 0 ? <EmptyState>No custom prices for this provider.</EmptyState> : null}
          {rows.map((row, index) => (
            <PriceRowFields
              key={row.key}
              row={row}
              problems={problems[index]!}
              onChange={(change) => setRow(index, change)}
              onRemove={() => setRows(rows.filter((_, at) => at !== index))}
            />
          ))}
          <Button type="button" variant="outline" size="sm" onClick={() => setRows([...rows, emptyRow()])}>
            <Plus className="size-4" />
            Add model
          </Button>
        </fieldset>
      ) : (
        <>
          <Field
            label="Prices by model"
            htmlFor="provider-prices"
            hint={
              'One entry per model. Tokens are per million; other rates are per their unit: per_request (a job or call), per_image, per_video, per_unit (the provider\'s own billed unit), per_second, per_minute. For example: {"fal-ai/some-model": {"per_request": 0.02}}. Leave it empty to use only our price list.'
            }
          >
            <Textarea
              id="provider-prices"
              className="min-h-40 font-mono text-xs"
              value={text}
              spellCheck={false}
              // While a reload is reading the server's prices, nothing typed can be lost to its answer.
              readOnly={reloading}
              aria-busy={reloading}
              onChange={(event) => setText(event.target.value)}
            />
          </Field>
          {"problem" in parsed && text.trim() !== "" ? <p className="text-sm text-destructive">{parsed.problem}</p> : null}
        </>
      )}
      {modeProblem ? <p className="text-sm text-muted-foreground">{modeProblem}</p> : null}
      <Button type="button" variant="link" size="sm" className="px-0" disabled={mode === "json" && !untouchedJson && "problem" in parsed} onClick={switchMode}>
        {mode === "form" ? "Edit as JSON" : "Edit as a form"}
      </Button>
    </FormDialog>
  );
}

/** The rows with a new one for each model none of them prices yet. */
function withModels(rows: PriceRow[], models: readonly string[]): PriceRow[] {
  const priced = new Set(rows.map((row) => row.model));
  return [...rows, ...models.filter((model) => !priced.has(model)).map((model) => ({ ...emptyRow(), model }))];
}

/** One model's row in the prices form. */
function PriceRowFields({
  row,
  problems,
  onChange,
  onRemove,
}: {
  row: PriceRow;
  problems: Record<string, string>;
  onChange: (change: Partial<PriceRow>) => void;
  onRemove: () => void;
}) {
  const id = row.key;
  const kept = hiddenFields(row);
  const locked = severalUnits(row);
  return (
    <div className="space-y-2 rounded-md border p-3" role="group" aria-label={row.model.trim() === "" ? "New model" : row.model}>
      <div className="flex items-end gap-2">
        <Field label="Model" htmlFor={`${id}-model`} className="flex-1">
          <Input
            id={`${id}-model`}
            value={row.model}
            autoComplete="off"
            aria-invalid={problems.model ? true : undefined}
            onChange={(event) => onChange({ model: event.target.value })}
          />
        </Field>
        <Button type="button" variant="ghost" size="icon" aria-label={`Remove ${row.model.trim() || "this model"}`} onClick={onRemove}>
          <Trash2 className="size-4" />
        </Button>
      </div>
      {problems.model ? <p className="text-sm text-destructive">{problems.model}</p> : null}
      <div className="grid grid-cols-3 gap-2">
        {TOKEN_FIELDS.map(({ field, label }) => (
          <Field key={field} label={`${field === "cached_input" ? "Cached" : label} $/1M`} htmlFor={`${id}-${field}`}>
            <Input
              id={`${id}-${field}`}
              inputMode="decimal"
              value={row.tokens[field]}
              autoComplete="off"
              aria-invalid={problems[field] ? true : undefined}
              onChange={(event) => onChange({ tokens: { ...row.tokens, [field]: event.target.value } })}
            />
          </Field>
        ))}
      </div>
      {TOKEN_FIELDS.map(({ field }) => (problems[field] ? <p key={field} className="text-sm text-destructive">{problems[field]}</p> : null))}
      <div className="flex items-end gap-2">
        <Field label="Unit rate $" htmlFor={`${id}-unit-amount`} className="w-32">
          <Input
            id={`${id}-unit-amount`}
            inputMode="decimal"
            value={row.unitAmount}
            autoComplete="off"
            disabled={locked || row.unitField === ""}
            aria-invalid={problems.unit ? true : undefined}
            onChange={(event) => onChange({ unitAmount: event.target.value })}
          />
        </Field>
        <Field label="Unit" htmlFor={`${id}-unit`} className="flex-1">
          <Select disabled={locked} value={row.unitField === "" ? "none" : row.unitField} onValueChange={(value) => onChange({ unitField: value === "none" ? "" : value })}>
            <SelectTrigger id={`${id}-unit`} className="w-full">
              <SelectValue />
            </SelectTrigger>
            <SelectContent>
              <SelectItem value="none">No unit rate</SelectItem>
              {UNIT_FIELDS.map((entry) => (
                <SelectItem key={entry.field} value={entry.field}>
                  {entry.label}
                </SelectItem>
              ))}
            </SelectContent>
          </Select>
        </Field>
      </div>
      {problems.unit ? <p className="text-sm text-destructive">{problems.unit}</p> : null}
      {locked ? <p className="text-xs text-muted-foreground">This model has several unit rates. Edit them as JSON.</p> : null}
      {problems.row ? <p className="text-sm text-destructive">{problems.row}</p> : null}
      {kept.length > 0 ? (
        <p className="text-xs text-muted-foreground">Also kept as saved: {kept.join(", ")}. Edit them as JSON.</p>
      ) : null}
    </div>
  );
}
