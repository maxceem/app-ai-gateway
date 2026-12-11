/**
 * An app's model rewrites and Custom Endpoints, as v1's console edited them, each a
 * form with one save. Both live in the app configuration, and every other
 * part of it is sent back as it was read.
 */
import { useState } from "react";
import { AlertCircle, ArrowRight, ChevronDown, CircleSlash, Plug, Plus, Trash2 } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Textarea } from "@/components/ui/textarea";
import { hasProviderMark, ProviderIcon } from "@/components/brand-icon";
import { EmptyState, Field } from "@/components/field";
import { GuardedButton } from "@/components/guarded-button";
import { Hint } from "@/components/hint";
import { useConsoleSession } from "@/lib/console-session";
import { usePrices, useProviders } from "@/lib/queries";
import { modelKind, suggestedModels } from "@/lib/model-prices";
import { capabilitiesOf, capabilityOfKind, endpointChoicesOf } from "@/lib/providers";
import { SuggestInput } from "@/components/suggest-input";
import { StaleDraftNotice } from "@/components/stale-draft-notice";
import { Problem, ProblemArea, ProblemsShown } from "@/components/problem";
import { usePatchForm } from "@/lib/save-app";
import { LeaveGuard } from "@/components/leave-guard";
import { PageAction } from "@/components/page-action";
import { SaveBar } from "@/components/save-bar";
import { cn } from "@/lib/utils";
import type { App, PriceList, ProviderConnection } from "@/lib/types";
import { CUSTOM_ENDPOINT_SLUG_PATTERN, CustomEndpointsConfigSchema, RoutingConfigSchema, type CustomEndpoint } from "@contracts/app-config";
import { sameJson } from "@contracts/canonical-json";
import { CUSTOM_PROVIDER_TYPE, customDescription } from "@providers/custom";
import { BUILT_IN_PROVIDERS } from "@providers/index";
import type { ProviderDescription } from "@providers/declaration";
import { customEndpointDeclarationProblem, customEndpointShape } from "@providers/custom-endpoints";
import { compiled, providerEndpointOf } from "@providers/provider-endpoint";
import { sentence } from "@/lib/format";

// ---------------------------------------------------------------------------
// Model rewrites

type RewriteRow = { from: string; to: string };
type Rewrites = Record<string, string> | undefined;

const readRewrites = (app: App): Rewrites => app.config.routing.model_rewrites;
const rowsOf = (stored: Rewrites): RewriteRow[] => Object.entries(stored ?? {}).map(([from, to]) => ({ from, to }));
const mapOf = (rows: RewriteRow[]): Rewrites =>
  rows.length === 0 ? undefined : Object.fromEntries(rows.map((row) => [row.from.trim(), row.to.trim()]));

/** What is wrong with each row, if anything, in words: the form's own rules, then the contract's. */
export function rewriteProblems(rows: RewriteRow[]): (string | undefined)[] {
  const problems: (string | undefined)[] = rows.map((row) => (row.from.trim() === "" || row.to.trim() === "" ? "Fill in both models, or remove the row." : undefined));
  const seen = new Set<string>();
  rows.forEach((row, index) => {
    const source = row.from.trim();
    if (problems[index] === undefined && seen.has(source)) problems[index] = `${source} is rewritten twice. Keep one row for it.`;
    seen.add(source);
  });
  if (problems.some((problem) => problem !== undefined)) return problems;
  for (const issue of RoutingConfigSchema.shape.model_rewrites.safeParse(mapOf(rows)).error?.issues ?? []) {
    // Under the row it is about, or the first row when it is about none.
    const at = Math.max(0, rows.findIndex((row) => row.from.trim() === String(issue.path[0])));
    problems[at] ??= sentence(issue.message);
  }
  return problems;
}

/** The models the app's providers offer, for the rewrite fields to suggest: none until the price list loads. */
function reachableModels(app: App, connections: readonly ProviderConnection[], prices: PriceList | undefined): string[] {
  if (prices === undefined) return [];
  const { all_providers: all, providers } = app.config.routing;
  const reached = connections.filter((connection) => all === true || Object.hasOwn(providers ?? {}, connection.slug));
  return [...new Set(reached.flatMap((connection) => suggestedModels(connection, prices)))].sort((a, b) => a.localeCompare(b));
}

/**
 * Model rewrites: the model a request names, and the model it is sent and
 * billed as. One step only: a rewrite's target is never rewritten again.
 */
export function RewritesTab({ app }: { app: App }) {
  const { readOnly } = useConsoleSession();
  const form = usePatchForm<Rewrites, RewriteRow[]>(app, "/config/routing/model_rewrites", readRewrites, { toDraft: rowsOf, toStored: mapOf });
  const rows = form.draft;
  const change = form.setDraft;
  const problems = rewriteProblems(rows);
  const disabled = readOnly || form.pending;
  const providers = useProviders();
  const prices = usePrices();
  const models = reachableModels(app, providers.data?.providers ?? [], prices.data?.prices);

  return (
    <ProblemsShown all={form.problemsShown}>
    <div className="space-y-4">
      <LeaveGuard dirty={form.dirty} />
      {form.stale ? <StaleDraftNotice onDiscard={form.discard} /> : null}
      <PageAction>
        <GuardedButton size="sm" disabled={disabled} onClick={() => change([...rows, { from: "", to: "" }])}>
          <Plus className="size-4" />
          Add rewrite
        </GuardedButton>
      </PageAction>
      <Card>
        <CardContent className="space-y-2">
          {rows.length === 0 ? <EmptyState>No rewrites. Clients get exactly the model they ask for.</EmptyState> : null}
          {rows.map((row, index) => (
            // A row's problem shows once the person has left the row.
            <ProblemArea key={index} className="space-y-1">
            <div className="flex items-center gap-2">
              <SuggestInput
                value={row.from}
                suggestions={models}
                aria-label={`Rewrite ${index + 1} source model`}
                placeholder="gpt-5.6-terra"
                className="flex-1"
                autoComplete="off"
                disabled={disabled}
                onChange={(from) => change(rows.map((item, position) => (position === index ? { ...item, from } : item)))}
              />
              <ArrowRight className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              <SuggestInput
                value={row.to}
                suggestions={models}
                aria-label={`Rewrite ${index + 1} target model`}
                placeholder="gpt-5.7"
                className="flex-1"
                autoComplete="off"
                disabled={disabled}
                onChange={(to) => change(rows.map((item, position) => (position === index ? { ...item, to } : item)))}
              />
              <Button type="button" variant="ghost" size="icon" aria-label={`Remove rewrite ${index + 1}`} disabled={disabled} onClick={() => change(rows.filter((_, position) => position !== index))}>
                <Trash2 className="size-4" />
              </Button>
            </div>
            <Problem>{problems[index]}</Problem>
            </ProblemArea>
          ))}
          <Problem className="pt-1 text-xs text-destructive">{form.refused?.message}</Problem>
        </CardContent>
      </Card>
      <SaveBar
        dirty={form.dirty}
        pending={form.pending}
        name={app.name}
        reason={form.stale ? "This app changed since you started editing. Discard your edits to load the latest version." : undefined}
        invalid={problems.some((problem) => problem !== undefined)}
        onShowProblems={form.showProblems}
        onSave={() => void form.save("Rewrites saved")}
        onDiscard={form.discard}
      />
    </div>
    </ProblemsShown>
  );
}

// ---------------------------------------------------------------------------
// Custom Endpoints

interface FallbackDraft {
  /** The stored fallback this row edits, kept whole so fields the form does not show survive. */
  original: Record<string, unknown> | null;
  provider: string;
  /** The provider endpoint it names, or empty for the first that fits. */
  providerEndpoint: string;
  model: string;
}

interface CustomEndpointDraft {
  /** Which card this is while its name is edited. */
  key: number;
  /** The stored Custom Endpoint this card edits, kept whole, or null for a new one. */
  original: Record<string, unknown> | null;
  slug: string;
  provider: string;
  providerEndpoint: string;
  model: string;
  maxOutputTokens: string;
  params: string;
  fallback: FallbackDraft[];
  /** The name it was stored under, or null for a new one. */
  originalSlug: string | null;
}

/**
 * Whether a card is new or saves as something other than what is stored:
 * only those meet their provider endpoint's rules, as the gateway judges only new or
 * changed Custom Endpoints. Compared as saved, so reformatted parameters alone are no change.
 */
function isChanged(draft: CustomEndpointDraft): boolean {
  if (draft.original === null || draft.slug !== draft.originalSlug) return true;
  try {
    return !sameJson(customEndpointsOf([draft])?.[draft.slug], draft.original);
  } catch {
    // Parameters that do not parse are a change; their own problem says so.
    return true;
  }
}

type CustomEndpoints = Record<string, CustomEndpoint> | undefined;

/** Keys for cards added in this form; stored ones are keyed by position, so the same app reads the same drafts. */
let nextKey = 1_000_000;

const textOf = (value: unknown) => (value === undefined ? "" : JSON.stringify(value, null, 2));

function draftsOf(stored: CustomEndpoints): CustomEndpointDraft[] {
  return Object.entries(stored ?? {}).map(([slug, customEndpoint], index) => ({
    key: index,
    original: customEndpoint as unknown as Record<string, unknown>,
    originalSlug: slug,
    slug,
    provider: customEndpoint.provider,
    providerEndpoint: customEndpoint.provider_endpoint,
    model: customEndpoint.model,
    maxOutputTokens: customEndpoint.max_output_tokens === undefined ? "" : String(customEndpoint.max_output_tokens),
    params: textOf(customEndpoint.params),
    fallback: (customEndpoint.fallback ?? []).map((one) => ({
      original: one as unknown as Record<string, unknown>,
      provider: one.provider,
      providerEndpoint: one.provider_endpoint ?? "",
      model: one.model,
    })),
  }));
}

/** A row's field, written onto a copy of what was stored only when it moved. */
function edited(target: Record<string, unknown>, key: string, value: unknown) {
  if (value === undefined) delete target[key];
  else target[key] = value;
}

/**
 * The stored Custom Endpoints the drafts save as. Each Custom Endpoint and fallback starts from
 * a copy of the stored object, and only the fields the person changed are
 * written, so a field this console does not show, or a stored empty list,
 * stays as it was. Call only for drafts with no problems.
 */
function customEndpointsOf(drafts: CustomEndpointDraft[]): CustomEndpoints {
  if (drafts.length === 0) return undefined;
  return Object.fromEntries(
    drafts.map((draft) => {
      const original = draft.original ?? {};
      const customEndpoint = structuredClone(original);
      customEndpoint.provider = draft.provider;
      customEndpoint.provider_endpoint = draft.providerEndpoint;
      customEndpoint.model = draft.model.trim();
      if (draft.maxOutputTokens !== (original.max_output_tokens === undefined ? "" : String(original.max_output_tokens))) {
        edited(customEndpoint, "max_output_tokens", draft.maxOutputTokens.trim() === "" ? undefined : Number(draft.maxOutputTokens.trim()));
      }
      if (draft.params !== textOf(original.params)) {
        edited(customEndpoint, "params", draft.params.trim() === "" ? undefined : (JSON.parse(draft.params) as unknown));
      }
      const fallback = draft.fallback.map((one) => {
        const row = structuredClone(one.original ?? {});
        row.provider = one.provider;
        edited(row, "provider_endpoint", one.providerEndpoint === "" ? undefined : one.providerEndpoint);
        row.model = one.model.trim();
        return row;
      });
      // Without fallbacks: a Custom Endpoint that had none keeps having none, a stored empty list stays as it was, and removing every row removes the list.
      const stored = original.fallback;
      edited(customEndpoint, "fallback", fallback.length > 0 ? fallback : Array.isArray(stored) && stored.length === 0 ? stored : undefined);
      return [draft.slug, customEndpoint as unknown as CustomEndpoint];
    }),
  );
}

/**
 * The provider endpoints of a connection a Custom Endpoint may use: a call measured from its
 * answer, a POST, naming its model where the Custom Endpoint can set it. The gateway
 * checks the rest when the Custom Endpoint is saved. A path v1 served by its shape
 * alone, which the provider does not document, is not offered. One already saved still shows.
 */
export function customEndpointChoices(connection: { type: string; baseUrl?: string | null; passthrough?: ProviderConnection["passthrough"] }): string[] {
  const description = describe(connection);
  if (description === null) return [];
  // The gateway's own rule (`customEndpointDeclarationProblem`), on the endpoints at the paths this connection really has.
  const endpoints = description.endpoints
    .filter((declaration) => declaration.v1Layout !== true && customEndpointDeclarationProblem(description, declaration) === null)
    .map(providerEndpointOf);
  return [...new Set(endpoints)];
}

/**
 * A connection's description, as the gateway builds it: a built-in type's
 * own, or a custom provider's from its base URL and listed paths. The key
 * header does not change which endpoints it has, so a stand-in is used.
 */
function describe(connection: { type: string; baseUrl?: string | null; passthrough?: ProviderConnection["passthrough"] }): ProviderDescription | null {
  if (Object.hasOwn(BUILT_IN_PROVIDERS, connection.type)) return BUILT_IN_PROVIDERS[connection.type]!;
  if (connection.type !== CUSTOM_PROVIDER_TYPE || !connection.baseUrl) return null;
  return customDescription({ baseUrl: connection.baseUrl, auth: { header: "authorization", format: "{key}" }, paths: connection.passthrough ?? [] });
}

/** The API style of a connection's provider endpoint, or undefined when it has none or no such endpoint. */
function styleOf(connection: ProviderConnection | undefined, endpoint: string): string | undefined {
  const description = connection === undefined ? null : describe(connection);
  return description === null ? undefined : (compiled(description).declaration(endpoint)?.style ?? undefined);
}

/** Whether a parsed value holds a number JSON cannot carry: one too large, which reads as Infinity and would be sent as null. */
function hasNonFinite(value: unknown): boolean {
  if (typeof value === "number") return !Number.isFinite(value);
  if (Array.isArray(value)) return value.some(hasNonFinite);
  if (typeof value === "object" && value !== null) return Object.values(value).some(hasNonFinite);
  return false;
}

/** What is wrong with one Custom Endpoint draft, by field, in words: the form's own rules, and the chosen endpoint's. */
function customEndpointProblems(draft: CustomEndpointDraft, slugs: string[], connections: ProviderConnection[]): Record<string, string> {
  const problems: Record<string, string> = {};
  if (!CUSTOM_ENDPOINT_SLUG_PATTERN.test(draft.slug)) problems.slug = "Use 1 to 64 characters from a-z, 0-9 and -.";
  else if (slugs.filter((slug) => slug === draft.slug).length > 1) problems.slug = "Another Custom Endpoint has this name.";
  if (draft.provider === "") problems.provider = "Choose a provider.";
  if (draft.providerEndpoint === "") problems.provider_endpoint = "Choose a provider endpoint.";
  if (draft.model.trim() === "") problems.model = "Name the model.";
  if (draft.maxOutputTokens.trim() !== "" && !/^[1-9]\d*$/u.test(draft.maxOutputTokens.trim())) problems.max_output_tokens = "Use a whole number, or leave it empty.";
  if (draft.params.trim() !== "") {
    try {
      const parsed: unknown = JSON.parse(draft.params);
      if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) problems.params = "Write a JSON object, such as {\"temperature\": 0.2}.";
      else if (hasNonFinite(parsed)) problems.params = "A number is too large to send, such as 1e400. Use a smaller one.";
    } catch {
      problems.params = "Not valid JSON.";
    }
  }
  draft.fallback.forEach((one, index) => {
    if (one.provider === "" || one.model.trim() === "") problems[`fallback.${index}`] = "Choose a provider and name the model.";
  });
  // The gateway's own shape rules (`customEndpointShape`), for a new or changed Custom Endpoint only, as the gateway judges them.
  if (Object.keys(problems).length > 0 || !isChanged(draft)) return problems;
  const customEndpoint = customEndpointsOf([draft])![draft.slug]!;
  const shape = customEndpointShape(customEndpoint, (slug) => {
    const connection = connections.find((item) => item.slug === slug);
    return connection === undefined ? null : { type: connection.type, description: describe(connection) };
  });
  if (!shape.ok) {
    const [first, position] = shape.path.split(".");
    problems[first === "fallback" ? `fallback.${position}` : (first ?? "provider_endpoint")] = shape.message;
  }
  return problems;
}

const NO_PROVIDER = "An endpoint calls one of your providers. Add a provider first.";

/** A model field's example where its provider offers none, or the price list has not loaded. */
const EXAMPLE_MODEL = "gpt-5.5-mini";

/**
 * The models a Custom Endpoint's model field suggests: the provider's priced models,
 * leaving out those the price list says are for another use than the
 * endpoint's, such as a speech model for a chat endpoint.
 */
function customEndpointModels(connection: ProviderConnection | undefined, endpoint: string, prices: PriceList | undefined): string[] {
  if (connection === undefined || prices === undefined) return [];
  const all = suggestedModels(connection, prices);
  const choices = endpointChoicesOf(connection);
  const use = choices.find((choice) => choice.endpoint === endpoint)?.capability;
  if (use === undefined) return all;
  const uses = capabilitiesOf(choices);
  return all.filter((model) => {
    const fits = capabilityOfKind(modelKind(connection, model, prices), uses);
    return fits === undefined || fits === use;
  });
}

/**
 * Custom Endpoints, as in v1. The app calls a Custom Endpoint by its name and
 * sends only the request's content; the Custom Endpoint names the provider, the
 * model, fixed parameters, an output cap and what to try if the call fails.
 */
export function CustomEndpointsTab({ app }: { app: App }) {
  const { readOnly } = useConsoleSession();
  const providers = useProviders();
  const form = usePatchForm<CustomEndpoints, CustomEndpointDraft[]>(app, "/config/custom_endpoints", (from) => from.config.custom_endpoints, { toDraft: draftsOf, toStored: customEndpointsOf });
  // Which rows are open, by draft. A row starts closed: the list is for reading what the app serves.
  const [expanded, setExpanded] = useState<Record<number, boolean>>({});
  const drafts = form.draft;
  const change = form.setDraft;
  const refused = form.refused;
  const update = (key: number, next: Partial<CustomEndpointDraft>) => change(drafts.map((draft) => (draft.key === key ? { ...draft, ...next } : draft)));
  const connections = providers.data?.providers ?? [];
  const prices = usePrices();
  const priceList = prices.data?.prices;
  const slugs = drafts.map((draft) => draft.slug);
  const problems = new Map(drafts.map((draft) => [draft.key, customEndpointProblems(draft, slugs, connections)]));
  // The contract's own rules, each said under the field it is about. Fields this console does not
  // know, which a newer gateway may have written, are sent back as stored and left to the gateway.
  let schemaProblem: string | undefined;
  if ([...problems.values()].every((found) => Object.keys(found).length === 0)) {
    for (const issue of CustomEndpointsConfigSchema.safeParse(customEndpointsOf(drafts) ?? {}).error?.issues ?? []) {
      if (issue.code === "unrecognized_keys") continue;
      const [slug, field, position] = issue.path.map(String);
      const owner = drafts.find((draft) => draft.slug === slug);
      const where = field === "fallback" && position !== undefined ? `fallback.${position}` : field;
      const found = owner === undefined || where === undefined ? undefined : problems.get(owner.key);
      if (found !== undefined && where !== undefined) found[where] ??= sentence(issue.message);
      else schemaProblem ??= sentence(issue.message);
    }
  }
  const valid = [...problems.values()].every((found) => Object.keys(found).length === 0) && schemaProblem === undefined;
  const disabled = readOnly || form.pending;

  const submit = async () => {
    if (!valid) return;
    await form.save("Custom endpoints saved");
  };

  /** A refusal about a field of one Custom Endpoint, shown under that field. */
  const refusedAt = (slug: string, field: string): string | undefined => {
    if (!refused) return undefined;
    const where = `custom_endpoints.${slug}.${field}`;
    return refused.path === where || refused.path.startsWith(`${where}.`) ? refused.message : undefined;
  };
  const refusedElsewhere = refused !== null && !drafts.some((draft) => refused.path.startsWith(`custom_endpoints.${draft.slug}.`)) ? refused : null;

  if (providers.isPending) return <Skeleton className="h-24 w-full" />;
  if (providers.isError) {
    return (
      <Alert variant="destructive">
        <AlertCircle />
        <AlertTitle>Could not load your providers</AlertTitle>
        <AlertDescription>{providers.error instanceof Error ? providers.error.message : "Try again in a moment."}</AlertDescription>
      </Alert>
    );
  }

  const add = () => {
    const key = nextKey++;
    change([...drafts, { key, original: null, slug: "", provider: "", providerEndpoint: "", model: "", maxOutputTokens: "", params: "", fallback: [], originalSlug: null }]);
    // A new Custom Endpoint starts open: it has nothing to read yet.
    setExpanded((current) => ({ ...current, [key]: true }));
  };

  return (
    <ProblemsShown all={form.problemsShown}>
    <div className="space-y-4">
      <LeaveGuard dirty={form.dirty} />
      {form.stale ? <StaleDraftNotice onDiscard={form.discard} /> : null}
      <PageAction>
        <GuardedButton size="sm" reason={connections.length === 0 ? NO_PROVIDER : undefined} disabled={disabled} onClick={add}>
          <Plus className="size-4" />
          Add endpoint
        </GuardedButton>
      </PageAction>
      <Card className="gap-0 py-0">
        <CardContent className="px-0">
          {drafts.length === 0 ? (
            <div className="px-6 py-5">
              <EmptyState>No custom endpoints. Clients of this app call the provider proxy directly.</EmptyState>
            </div>
          ) : (
            <ul className="divide-y">
              {drafts.map((draft) => {
                const found = problems.get(draft.key) ?? {};
                const connection = connections.find((item) => item.slug === draft.provider);
                const endpoints = connection ? customEndpointChoices(connection) : [];
                const style = styleOf(connection, draft.providerEndpoint);
                const models = customEndpointModels(connection, draft.providerEndpoint, priceList);
                const open = expanded[draft.key] ?? false;
                const name = draft.slug || "new endpoint";
                const panelId = `endpoint-${draft.key}`;
                const toggle = () => setExpanded((current) => ({ ...current, [draft.key]: !open }));
                return (
                  <li key={draft.key}>
                    {/* As a provider's row: the whole header opens the settings for a mouse; the chevron button stays the way in
                        for a keyboard or screen reader. */}
                    <div
                      className="flex cursor-pointer items-center gap-3 px-6 py-3 transition-colors hover:bg-muted/50"
                      onClick={(event) => {
                        if (!(event.target as HTMLElement).closest("button")) toggle();
                      }}
                    >
                      <span className="flex size-7 shrink-0 items-center justify-center rounded-md bg-muted text-muted-foreground">
                        {connection === undefined ? (
                          <CircleSlash className="size-4" />
                        ) : hasProviderMark(connection.type) ? (
                          <ProviderIcon type={connection.type} className="size-4" />
                        ) : (
                          <Plug className="size-4" />
                        )}
                      </span>
                      <div className="min-w-0 flex-1">
                        <div className="flex flex-wrap items-center gap-x-2 gap-y-1">
                          {/* The slug as a path, "/chat"; the full address the app calls it at shows on hover. */}
                          {draft.slug ? (
                            <Hint content={`POST ${window.location.origin}/v2/apps/${app.id}/endpoints/${draft.slug}`}>
                              <span className="font-mono text-sm font-medium">/{draft.slug}</span>
                            </Hint>
                          ) : (
                            <span className="text-sm font-medium">New endpoint</span>
                          )}
                          {draft.provider && !connection ? (
                            <Badge variant="outline" className="border-muted-foreground/30 text-[11px] font-normal text-muted-foreground">
                              provider not configured
                            </Badge>
                          ) : null}
                        </div>
                      </div>
                      <Button
                        variant="ghost"
                        size="icon"
                        className="size-8"
                        aria-label={`Edit ${name}`}
                        aria-expanded={open}
                        aria-controls={panelId}
                        onClick={toggle}
                      >
                        <ChevronDown className={cn("size-4 transition-transform", open && "rotate-180")} />
                      </Button>
                    </div>
                    {open ? (
                      <div id={panelId} className="space-y-5 border-t bg-muted/30 px-6 py-4">
                        <Field label="Slug" htmlFor={`endpoint-slug-${draft.key}`}>
                          <Input
                            id={`endpoint-slug-${draft.key}`}
                            value={draft.slug}
                            placeholder="chat"
                            className="bg-background font-mono text-xs"
                            autoComplete="off"
                            disabled={disabled}
                            onChange={(event) => update(draft.key, { slug: event.target.value })}
                          />
                          <Problem>{found.slug}</Problem>
                        </Field>
                        <Field label="Provider" htmlFor={`endpoint-provider-${draft.key}`}>
                          <Select
                            value={draft.provider}
                            disabled={disabled}
                            onValueChange={(slug) => {
                              const next = connections.find((item) => item.slug === slug);
                              const offered = next ? customEndpointChoices(next) : [];
                              // The chosen endpoint stays when the new provider has it too; otherwise the person chooses one, never another API picked for them.
                              update(draft.key, { provider: slug, providerEndpoint: offered.includes(draft.providerEndpoint) ? draft.providerEndpoint : "" });
                            }}
                          >
                            <SelectTrigger id={`endpoint-provider-${draft.key}`} className="w-full bg-background">
                              <SelectValue placeholder="Select a provider" />
                            </SelectTrigger>
                            <SelectContent>
                              {connections.map((item) => (
                                <SelectItem key={item.slug} value={item.slug}>
                                  <span className="inline-flex items-center gap-1.5">
                                    <ProviderIcon type={item.type} />
                                    {item.slug}
                                  </span>
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                          <Problem>{found.provider ?? refusedAt(draft.slug, "provider")}</Problem>
                        </Field>
                        <Field label="Provider endpoint" htmlFor={`endpoint-provider-endpoint-${draft.key}`}>
                          <Select
                            value={draft.providerEndpoint}
                            disabled={disabled || connection === undefined}
                            onValueChange={(providerEndpoint) => update(draft.key, { providerEndpoint })}
                          >
                            <SelectTrigger id={`endpoint-provider-endpoint-${draft.key}`} className="w-full bg-background">
                              <SelectValue placeholder="Select an endpoint" />
                            </SelectTrigger>
                            <SelectContent>
                              {/* A stored endpoint this build does not list still shows, so it is not lost. */}
                              {[...new Set([...(draft.providerEndpoint ? [draft.providerEndpoint] : []), ...endpoints])].map((endpoint) => (
                                <SelectItem key={endpoint} value={endpoint}>
                                  {endpoint}
                                </SelectItem>
                              ))}
                            </SelectContent>
                          </Select>
                          <Problem>{found.provider_endpoint ?? refusedAt(draft.slug, "provider_endpoint")}</Problem>
                        </Field>
                        <Field
                          label="Model"
                          htmlFor={`endpoint-model-${draft.key}`}
                          hint="Swap this at any time; clients keep calling the same slug. Only models with configured pricing are accepted."
                        >
                          <SuggestInput
                            id={`endpoint-model-${draft.key}`}
                            value={draft.model}
                            suggestions={models}
                            placeholder={models[0] ?? EXAMPLE_MODEL}
                            inputClassName="bg-background"
                            autoComplete="off"
                            disabled={disabled}
                            onChange={(model) => update(draft.key, { model })}
                          />
                          <Problem>{found.model ?? refusedAt(draft.slug, "model")}</Problem>
                        </Field>
                        <Field
                          label="Parameters"
                          htmlFor={`endpoint-params-${draft.key}`}
                          hint="Merged over the client body as JSON; the server wins on conflicts. Leave empty for none."
                        >
                          <Textarea
                            id={`endpoint-params-${draft.key}`}
                            value={draft.params}
                            placeholder={'{"temperature": 0.2}'}
                            className="min-h-20 bg-background font-mono text-xs"
                            spellCheck={false}
                            disabled={disabled}
                            onChange={(event) => update(draft.key, { params: event.target.value })}
                          />
                          <Problem>{found.params ?? refusedAt(draft.slug, "params")}</Problem>
                        </Field>
                        <Field
                          label="Max output tokens"
                          htmlFor={`endpoint-max-${draft.key}`}
                          hint="Empty = unrestricted. If set, requests above this are rejected and requests without the field get this value injected."
                        >
                          <Input
                            id={`endpoint-max-${draft.key}`}
                            inputMode="numeric"
                            value={draft.maxOutputTokens}
                            placeholder="4096"
                            className="max-w-[200px] bg-background"
                            autoComplete="off"
                            disabled={disabled}
                            onChange={(event) => update(draft.key, { maxOutputTokens: event.target.value })}
                          />
                          <Problem>{found.max_output_tokens ?? refusedAt(draft.slug, "max_output_tokens")}</Problem>
                        </Field>
                        <div className="space-y-2">
                          <div className="flex items-center justify-between">
                            <Label className="text-sm">Fallback chain</Label>
                            <Button
                              type="button"
                              variant="outline"
                              size="sm"
                              disabled={disabled || connections.length === 0}
                              onClick={() => update(draft.key, { fallback: [...draft.fallback, { original: null, provider: "", providerEndpoint: "", model: "" }] })}
                            >
                              <Plus className="size-3.5" />
                              Add fallback
                            </Button>
                          </div>
                          {draft.fallback.length === 0 ? <EmptyState>No fallback. A failing provider is returned to the client as-is.</EmptyState> : null}
                          {draft.fallback.map((one, index) => {
                            const fallbackConnection = connections.find((item) => item.slug === one.provider);
                            const fallbackEndpoints = (fallbackConnection ? customEndpointChoices(fallbackConnection) : []).filter(
                              (endpoint) => style === undefined || styleOf(fallbackConnection, endpoint) === style,
                            );
                            // A fallback with no endpoint named speaks the Custom Endpoint's API, so its models are judged by that.
                            const fallbackModels = customEndpointModels(fallbackConnection, one.providerEndpoint || draft.providerEndpoint, priceList);
                            const setFallback = (next: Partial<FallbackDraft>) =>
                              update(draft.key, { fallback: draft.fallback.map((item, position) => (position === index ? { ...item, ...next } : item)) });
                            return (
                              // A fallback's problem shows once the person has left its row.
                              <ProblemArea key={index} className="space-y-1">
                                <div className="flex flex-wrap items-end gap-2">
                                  <div className="min-w-[150px] flex-1 space-y-1.5">
                                    <Label htmlFor={`fallback-provider-${draft.key}-${index}`} className="text-xs text-muted-foreground">
                                      Provider
                                    </Label>
                                    {/* A named endpoint is kept as it is: where the new provider does not offer it, the row says so and
                                        Save waits for a choice, and going back to the first provider finds it unchanged. */}
                                    <Select value={one.provider} disabled={disabled} onValueChange={(provider) => setFallback({ provider })}>
                                      <SelectTrigger id={`fallback-provider-${draft.key}-${index}`} className="w-full bg-background">
                                        <SelectValue placeholder="Select a provider" />
                                      </SelectTrigger>
                                      <SelectContent>
                                        {connections.map((item) => (
                                          <SelectItem key={item.slug} value={item.slug}>
                                            <span className="inline-flex items-center gap-1.5">
                                              <ProviderIcon type={item.type} />
                                              {item.slug}
                                            </span>
                                          </SelectItem>
                                        ))}
                                      </SelectContent>
                                    </Select>
                                  </div>
                                  <div className="min-w-[150px] flex-1 space-y-1.5">
                                    <Label htmlFor={`fallback-provider-endpoint-${draft.key}-${index}`} className="text-xs text-muted-foreground">
                                      Endpoint
                                    </Label>
                                    <Select
                                      value={one.providerEndpoint || "first"}
                                      disabled={disabled || fallbackConnection === undefined}
                                      onValueChange={(endpoint) => setFallback({ providerEndpoint: endpoint === "first" ? "" : endpoint })}
                                    >
                                      <SelectTrigger id={`fallback-provider-endpoint-${draft.key}-${index}`} className="w-full bg-background">
                                        <SelectValue />
                                      </SelectTrigger>
                                      <SelectContent>
                                        <SelectItem value="first">The first that fits</SelectItem>
                                        {[...new Set([...(one.providerEndpoint ? [one.providerEndpoint] : []), ...fallbackEndpoints])].map((endpoint) => (
                                          <SelectItem key={endpoint} value={endpoint}>
                                            {endpoint}
                                          </SelectItem>
                                        ))}
                                      </SelectContent>
                                    </Select>
                                  </div>
                                  <div className="min-w-[200px] flex-[2] space-y-1.5">
                                    <Label htmlFor={`fallback-model-${draft.key}-${index}`} className="text-xs text-muted-foreground">
                                      Model
                                    </Label>
                                    <SuggestInput
                                      id={`fallback-model-${draft.key}-${index}`}
                                      value={one.model}
                                      suggestions={fallbackModels}
                                      placeholder={fallbackModels[0] ?? EXAMPLE_MODEL}
                                      inputClassName="bg-background"
                                      autoComplete="off"
                                      disabled={disabled}
                                      onChange={(model) => setFallback({ model })}
                                    />
                                  </div>
                                  <Button
                                    type="button"
                                    variant="ghost"
                                    size="icon"
                                    aria-label={`Remove fallback ${index + 1}`}
                                    disabled={disabled}
                                    onClick={() => update(draft.key, { fallback: draft.fallback.filter((_, position) => position !== index) })}
                                  >
                                    <Trash2 className="size-4" />
                                  </Button>
                                </div>
                                <Problem>{found[`fallback.${index}`] ?? refusedAt(draft.slug, `fallback.${index}`)}</Problem>
                              </ProblemArea>
                            );
                          })}
                          <p className="text-xs text-muted-foreground">
                            Tried in order when the provider call gets no answer, rate limits, or returns a server error. A fallback must speak the
                            same API as the endpoint. Each try is one charge; a try that fails costs nothing.
                          </p>
                        </div>
                        {/* Last, apart from the fields: removing is a decision about the row, not an edit to it. */}
                        <div className="flex justify-end border-t pt-4">
                          <Button
                            type="button"
                            variant="outline"
                            size="sm"
                            className="text-destructive hover:text-destructive"
                            disabled={disabled}
                            onClick={() => change(drafts.filter((item) => item.key !== draft.key))}
                          >
                            <Trash2 className="size-3.5" />
                            Remove endpoint
                          </Button>
                        </div>
                      </div>
                    ) : null}
                  </li>
                );
              })}
            </ul>
          )}
        </CardContent>
      </Card>
      <Problem>{schemaProblem}</Problem>
      {refusedElsewhere ? (
        <Alert variant="destructive">
          <AlertCircle />
          <AlertTitle>Not saved</AlertTitle>
          <AlertDescription>{refusedElsewhere.message}</AlertDescription>
        </Alert>
      ) : null}
      <SaveBar
        dirty={form.dirty}
        pending={form.pending}
        name={app.name}
        reason={form.stale ? "This app changed since you started editing. Discard your edits to load the latest version." : undefined}
        invalid={!valid}
        onShowProblems={() => {
          form.showProblems();
          // A closed row shows nothing of its problems, so every row with one opens.
          const withProblems = drafts.filter((draft) => Object.keys(problems.get(draft.key) ?? {}).length > 0);
          setExpanded((current) => ({ ...current, ...Object.fromEntries(withProblems.map((draft) => [draft.key, true])) }));
        }}
        onSave={() => void submit()}
        onDiscard={form.discard}
      />
    </div>
    </ProblemsShown>
  );
}
