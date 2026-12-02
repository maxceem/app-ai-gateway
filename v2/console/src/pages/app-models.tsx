/**
 * An app's model rewrites and endpoints, as v1's console edited them, each a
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
import { useConsoleSession } from "@/lib/console-session";
import { useProviders } from "@/lib/queries";
import { StaleDraftNotice } from "@/components/stale-draft-notice";
import { Problem } from "@/components/problem";
import { usePatchForm } from "@/lib/save-app";
import { LeaveGuard } from "@/components/leave-guard";
import { PageAction } from "@/components/page-action";
import { SaveBar } from "@/components/save-bar";
import { cn } from "@/lib/utils";
import type { App, ProviderConnection } from "@/lib/types";
import { ENDPOINT_SLUG_PATTERN, EndpointsConfigSchema, RoutingConfigSchema, type Endpoint } from "@contracts/app-config";
import { sameJson } from "@contracts/canonical-json";
import { CUSTOM_PROVIDER_TYPE, customDescription } from "@providers/custom";
import { BUILT_IN_PROVIDERS } from "@providers/index";
import type { ProviderDescription } from "@providers/operation";
import { declaredOperation, endpointOperationProblem, endpointShape } from "@providers/endpoints";
import { sentence } from "@/lib/format";

// ---------------------------------------------------------------------------
// Model rewrites

type RewriteRow = { from: string; to: string };
type Rewrites = Record<string, string> | undefined;

const readRewrites = (app: App): Rewrites => app.config.routing.model_rewrites;
const rowsOf = (stored: Rewrites): RewriteRow[] => Object.entries(stored ?? {}).map(([from, to]) => ({ from, to }));
const mapOf = (rows: RewriteRow[]): Rewrites =>
  rows.length === 0 ? undefined : Object.fromEntries(rows.map((row) => [row.from.trim(), row.to.trim()]));

/** What is wrong with the rows, if anything, in words: the form's own rules, then the contract's. */
export function rewriteProblem(rows: RewriteRow[]): string | undefined {
  if (rows.some((row) => row.from.trim() === "" || row.to.trim() === "")) return "Fill in both models on every row, or remove the row.";
  const seen = new Set<string>();
  for (const row of rows) {
    const source = row.from.trim();
    if (seen.has(source)) return `${source} is rewritten twice. Keep one row for it.`;
    seen.add(source);
  }
  const parsed = RoutingConfigSchema.shape.model_rewrites.safeParse(mapOf(rows));
  if (parsed.success) return undefined;
  const issue = parsed.error.issues[0];
  const where = issue?.path[0] === undefined ? "" : `${String(issue.path[0])}: `;
  return `${where}${issue?.message ?? "is not valid"}`;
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
  const problem = rewriteProblem(rows);
  const disabled = readOnly || form.pending;

  return (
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
            <div key={index} className="flex items-center gap-2">
              <Input
                value={row.from}
                aria-label={`Rewrite ${index + 1} source model`}
                placeholder="gpt-5.6-terra"
                className="flex-1 font-mono text-xs"
                autoComplete="off"
                disabled={disabled}
                onChange={(event) => change(rows.map((item, position) => (position === index ? { ...item, from: event.target.value } : item)))}
              />
              <ArrowRight className="size-4 shrink-0 text-muted-foreground" aria-hidden="true" />
              <Input
                value={row.to}
                aria-label={`Rewrite ${index + 1} target model`}
                placeholder="gpt-5.7"
                className="flex-1 font-mono text-xs"
                autoComplete="off"
                disabled={disabled}
                onChange={(event) => change(rows.map((item, position) => (position === index ? { ...item, to: event.target.value } : item)))}
              />
              <Button type="button" variant="ghost" size="icon" aria-label={`Remove rewrite ${index + 1}`} disabled={disabled} onClick={() => change(rows.filter((_, position) => position !== index))}>
                <Trash2 className="size-4" />
              </Button>
            </div>
          ))}
          <Problem className="pt-1 text-xs text-destructive">{problem}</Problem>
          <Problem className="pt-1 text-xs text-destructive">{form.refused?.message}</Problem>
        </CardContent>
      </Card>
      <SaveBar
        dirty={form.dirty}
        pending={form.pending}
        name={app.name}
        reason={
          form.stale
            ? "This app changed since you started editing. Discard your edits to load the latest version."
            : problem === undefined
              ? undefined
              : "Fix the rewrites marked above."
        }
        onSave={() => void form.save("Rewrites saved")}
        onDiscard={form.discard}
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Endpoints

interface FallbackDraft {
  /** The stored fallback this row edits, kept whole so fields the form does not show survive. */
  original: Record<string, unknown> | null;
  provider: string;
  operation: string;
  model: string;
}

interface EndpointDraft {
  /** Which card this is while its name is edited. */
  key: number;
  /** The stored endpoint this card edits, kept whole, or null for a new one. */
  original: Record<string, unknown> | null;
  slug: string;
  provider: string;
  operation: string;
  model: string;
  maxOutputTokens: string;
  params: string;
  fallback: FallbackDraft[];
  /** The name it was stored under, or null for a new one. */
  originalSlug: string | null;
}

/**
 * Whether a card is new or saves as something other than what is stored:
 * only those meet their operation's rules, as the gateway judges only new or
 * changed endpoints. Compared as saved, so reformatted parameters alone are no change.
 */
function isChanged(draft: EndpointDraft): boolean {
  if (draft.original === null || draft.slug !== draft.originalSlug) return true;
  try {
    return !sameJson(endpointsOf([draft])?.[draft.slug], draft.original);
  } catch {
    // Parameters that do not parse are a change; their own problem says so.
    return true;
  }
}

type Endpoints = Record<string, Endpoint> | undefined;

/** Keys for cards added in this form; stored ones are keyed by position, so the same app reads the same drafts. */
let nextKey = 1_000_000;

const textOf = (value: unknown) => (value === undefined ? "" : JSON.stringify(value, null, 2));

function draftsOf(stored: Endpoints): EndpointDraft[] {
  return Object.entries(stored ?? {}).map(([slug, endpoint], index) => ({
    key: index,
    original: endpoint as unknown as Record<string, unknown>,
    originalSlug: slug,
    slug,
    provider: endpoint.provider,
    operation: endpoint.operation,
    model: endpoint.model,
    maxOutputTokens: endpoint.max_output_tokens === undefined ? "" : String(endpoint.max_output_tokens),
    params: textOf(endpoint.params),
    fallback: (endpoint.fallback ?? []).map((one) => ({
      original: one as unknown as Record<string, unknown>,
      provider: one.provider,
      operation: one.operation ?? "",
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
 * The stored endpoints the drafts save as. Each endpoint and fallback starts from
 * a copy of the stored object, and only the fields the person changed are
 * written, so a field this console does not show, or a stored empty list,
 * stays as it was. Call only for drafts with no problems.
 */
function endpointsOf(drafts: EndpointDraft[]): Endpoints {
  if (drafts.length === 0) return undefined;
  return Object.fromEntries(
    drafts.map((draft) => {
      const original = draft.original ?? {};
      const endpoint = structuredClone(original);
      endpoint.provider = draft.provider;
      endpoint.operation = draft.operation;
      endpoint.model = draft.model.trim();
      if (draft.maxOutputTokens !== (original.max_output_tokens === undefined ? "" : String(original.max_output_tokens))) {
        edited(endpoint, "max_output_tokens", draft.maxOutputTokens.trim() === "" ? undefined : Number(draft.maxOutputTokens.trim()));
      }
      if (draft.params !== textOf(original.params)) {
        edited(endpoint, "params", draft.params.trim() === "" ? undefined : (JSON.parse(draft.params) as unknown));
      }
      const fallback = draft.fallback.map((one) => {
        const row = structuredClone(one.original ?? {});
        row.provider = one.provider;
        edited(row, "operation", one.operation === "" ? undefined : one.operation);
        row.model = one.model.trim();
        return row;
      });
      // Without fallbacks: an endpoint that had none keeps having none, a stored empty list stays as it was, and removing every row removes the list.
      const stored = original.fallback;
      edited(endpoint, "fallback", fallback.length > 0 ? fallback : Array.isArray(stored) && stored.length === 0 ? stored : undefined);
      return [draft.slug, endpoint as unknown as Endpoint];
    }),
  );
}

/**
 * The operations of a connection an endpoint may use: a call measured from its
 * answer, a POST, naming its model where the endpoint can set it. The gateway
 * checks the rest when the endpoint is saved.
 */
export function endpointOperations(connection: { type: string; baseUrl?: string | null; passthrough?: ProviderConnection["passthrough"] }): string[] {
  const description = describe(connection);
  if (description === null) return [];
  // The gateway's own rule (`endpointOperationProblem`), on the operations at the paths this connection really has.
  const names = description.operations.filter((operation) => endpointOperationProblem(description, operation) === null).map((operation) => operation.name);
  return [...new Set(names)];
}

/**
 * A connection's description, as the gateway builds it: a built-in type's
 * own, or a custom provider's from its base URL and listed paths. The key
 * header does not change which operations it has, so a stand-in is used.
 */
function describe(connection: { type: string; baseUrl?: string | null; passthrough?: ProviderConnection["passthrough"] }): ProviderDescription | null {
  if (Object.hasOwn(BUILT_IN_PROVIDERS, connection.type)) return BUILT_IN_PROVIDERS[connection.type]!;
  if (connection.type !== CUSTOM_PROVIDER_TYPE || !connection.baseUrl) return null;
  return customDescription({ baseUrl: connection.baseUrl, auth: { header: "authorization", format: "{key}" }, paths: connection.passthrough ?? [] });
}

/** Whether a parsed value holds a number JSON cannot carry: one too large, which reads as Infinity and would be sent as null. */
function hasNonFinite(value: unknown): boolean {
  if (typeof value === "number") return !Number.isFinite(value);
  if (Array.isArray(value)) return value.some(hasNonFinite);
  if (typeof value === "object" && value !== null) return Object.values(value).some(hasNonFinite);
  return false;
}

/** What is wrong with one endpoint draft, by field, in words: the form's own rules, and the chosen operation's. */
function endpointProblems(draft: EndpointDraft, slugs: string[], connections: ProviderConnection[]): Record<string, string> {
  const problems: Record<string, string> = {};
  if (!ENDPOINT_SLUG_PATTERN.test(draft.slug)) problems.slug = "Use 1 to 64 characters from a-z, 0-9 and -.";
  else if (slugs.filter((slug) => slug === draft.slug).length > 1) problems.slug = "Another Custom Endpoint has this name.";
  if (draft.provider === "") problems.provider = "Choose a provider.";
  if (draft.operation === "") problems.operation = "Choose an operation.";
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
  // The gateway's own shape rules (`endpointShape`), for a new or changed endpoint only, as the gateway judges them.
  if (Object.keys(problems).length > 0 || !isChanged(draft)) return problems;
  const endpoint = endpointsOf([draft])![draft.slug]!;
  const shape = endpointShape(endpoint, (slug) => {
    const connection = connections.find((item) => item.slug === slug);
    return connection === undefined ? null : { type: connection.type, description: describe(connection) };
  });
  if (!shape.ok) {
    const [first, position] = shape.path.split(".");
    problems[first === "fallback" ? `fallback.${position}` : (first ?? "operation")] = shape.message;
  }
  return problems;
}

const NO_PROVIDER = "An endpoint calls one of your providers. Add a provider first.";

const count = (n: number, noun: string) => `${n} ${noun}${n === 1 ? "" : "s"}`;

/** What a closed row says the endpoint does, in one line, as v1's list did. */
function endpointSummary(draft: EndpointDraft): string {
  return [
    draft.operation || "no operation",
    `${draft.provider || "no provider"} → ${draft.model.trim() || "no model"}`,
    ...(draft.fallback.length > 0 ? [count(draft.fallback.length, "fallback")] : []),
    ...(/^[1-9]\d*$/u.test(draft.maxOutputTokens.trim()) ? [`up to ${Number(draft.maxOutputTokens.trim()).toLocaleString("en-US")} output tokens`] : []),
  ].join(" · ");
}

/**
 * Custom Endpoints, as in v1. The app calls an endpoint by its name and
 * sends only the request's content; the endpoint names the provider, the
 * model, fixed parameters, an output cap and what to try if the call fails.
 */
export function EndpointsTab({ app }: { app: App }) {
  const { readOnly } = useConsoleSession();
  const providers = useProviders();
  const form = usePatchForm<Endpoints, EndpointDraft[]>(app, "/config/endpoints", (from) => from.config.endpoints, { toDraft: draftsOf, toStored: endpointsOf });
  // Which rows are open, by draft. A row starts closed: the list is for reading what the app serves.
  const [expanded, setExpanded] = useState<Record<number, boolean>>({});
  const drafts = form.draft;
  const change = form.setDraft;
  const refused = form.refused;
  const update = (key: number, next: Partial<EndpointDraft>) => change(drafts.map((draft) => (draft.key === key ? { ...draft, ...next } : draft)));
  const connections = providers.data?.providers ?? [];
  const slugs = drafts.map((draft) => draft.slug);
  const problems = new Map(drafts.map((draft) => [draft.key, endpointProblems(draft, slugs, connections)]));
  // The contract's own rules, each said under the field it is about. Fields this console does not
  // know, which a newer gateway may have written, are sent back as stored and left to the gateway.
  let schemaProblem: string | undefined;
  if ([...problems.values()].every((found) => Object.keys(found).length === 0)) {
    for (const issue of EndpointsConfigSchema.safeParse(endpointsOf(drafts) ?? {}).error?.issues ?? []) {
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

  /** A refusal about a field of one endpoint, shown under that field. */
  const refusedAt = (slug: string, field: string): string | undefined => {
    if (!refused) return undefined;
    const where = `endpoints.${slug}.${field}`;
    return refused.path === where || refused.path.startsWith(`${where}.`) ? refused.message : undefined;
  };
  const refusedElsewhere = refused !== null && !drafts.some((draft) => refused.path.startsWith(`endpoints.${draft.slug}.`)) ? refused : null;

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
    change([...drafts, { key, original: null, slug: "", provider: "", operation: "", model: "", maxOutputTokens: "", params: "", fallback: [], originalSlug: null }]);
    // A new endpoint starts open: it has nothing to read yet.
    setExpanded((current) => ({ ...current, [key]: true }));
  };

  return (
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
                const operations = connection ? endpointOperations(connection) : [];
                const style = declaredOperation(draft.operation)?.style;
                const open = expanded[draft.key] ?? false;
                const name = draft.slug || "new endpoint";
                const panelId = `endpoint-${draft.key}`;
                const firstProblem = Object.values(found)[0];
                return (
                  <li key={draft.key}>
                    <div className="flex items-center gap-3 px-6 py-3">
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
                          <span className="text-sm font-medium">{draft.slug || "New endpoint"}</span>
                          <span className="truncate font-mono text-xs text-muted-foreground">
                            POST /v2/apps/{app.id}/endpoints/{draft.slug || "<slug>"}
                          </span>
                          {draft.provider && !connection ? (
                            <Badge variant="outline" className="border-muted-foreground/30 text-[11px] font-normal text-muted-foreground">
                              provider not configured
                            </Badge>
                          ) : null}
                        </div>
                        <p className="mt-0.5 truncate text-xs text-muted-foreground">
                          {endpointSummary(draft)}
                          {firstProblem && !open ? (
                            <>
                              {" · "}
                              <span className="text-destructive">{firstProblem}</span>
                            </>
                          ) : null}
                        </p>
                      </div>
                      <Button
                        variant="ghost"
                        size="icon"
                        className="size-8"
                        aria-label={`Edit ${name}`}
                        aria-expanded={open}
                        aria-controls={panelId}
                        onClick={() => setExpanded((current) => ({ ...current, [draft.key]: !open }))}
                      >
                        <ChevronDown className={cn("size-4 transition-transform", open && "rotate-180")} />
                      </Button>
                    </div>
                    {open ? (
                      <div id={panelId} className="space-y-5 border-t bg-muted/30 px-6 py-4">
                        <div className="flex flex-wrap gap-3">
                          <Field label="Slug" htmlFor={`endpoint-slug-${draft.key}`} className="min-w-[180px] flex-1">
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
                          <Field label="Provider" htmlFor={`endpoint-provider-${draft.key}`} className="min-w-[180px] flex-1">
                            <Select
                              value={draft.provider}
                              disabled={disabled}
                              onValueChange={(slug) => {
                                const next = connections.find((item) => item.slug === slug);
                                const offered = next ? endpointOperations(next) : [];
                                // The chosen operation stays when the new provider has it too; otherwise the person chooses one, never another API picked for them.
                                update(draft.key, { provider: slug, operation: offered.includes(draft.operation) ? draft.operation : "" });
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
                          <Field label="Operation" htmlFor={`endpoint-operation-${draft.key}`} className="min-w-[180px] flex-1">
                            <Select value={draft.operation} disabled={disabled || connection === undefined} onValueChange={(operation) => update(draft.key, { operation })}>
                              <SelectTrigger id={`endpoint-operation-${draft.key}`} className="w-full bg-background">
                                <SelectValue placeholder="Select an operation" />
                              </SelectTrigger>
                              <SelectContent>
                                {/* A stored operation this build does not list still shows, so it is not lost. */}
                                {[...new Set([...(draft.operation ? [draft.operation] : []), ...operations])].map((operationName) => (
                                  <SelectItem key={operationName} value={operationName}>
                                    {operationName}
                                  </SelectItem>
                                ))}
                              </SelectContent>
                            </Select>
                            <Problem>{found.operation ?? refusedAt(draft.slug, "operation")}</Problem>
                          </Field>
                        </div>
                        <Field
                          label="Model"
                          htmlFor={`endpoint-model-${draft.key}`}
                          hint="Swap this at any time; clients keep calling the same slug. Only models with configured pricing are accepted."
                        >
                          <Input
                            id={`endpoint-model-${draft.key}`}
                            value={draft.model}
                            placeholder="Model ID"
                            className="bg-background font-mono text-xs"
                            autoComplete="off"
                            disabled={disabled}
                            onChange={(event) => update(draft.key, { model: event.target.value })}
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
                              onClick={() => update(draft.key, { fallback: [...draft.fallback, { original: null, provider: "", operation: "", model: "" }] })}
                            >
                              <Plus className="size-3.5" />
                              Add fallback
                            </Button>
                          </div>
                          {draft.fallback.length === 0 ? <EmptyState>No fallback. A failing provider is returned to the client as-is.</EmptyState> : null}
                          {draft.fallback.map((one, index) => {
                            const fallbackConnection = connections.find((item) => item.slug === one.provider);
                            const fallbackOperations = (fallbackConnection ? endpointOperations(fallbackConnection) : []).filter(
                              (operationName) => style === undefined || declaredOperation(operationName)?.style === style,
                            );
                            const setFallback = (next: Partial<FallbackDraft>) =>
                              update(draft.key, { fallback: draft.fallback.map((item, position) => (position === index ? { ...item, ...next } : item)) });
                            return (
                              <div key={index} className="space-y-1">
                                <div className="flex flex-wrap items-end gap-2">
                                  <div className="min-w-[150px] flex-1 space-y-1.5">
                                    <Label htmlFor={`fallback-provider-${draft.key}-${index}`} className="text-xs text-muted-foreground">
                                      Provider
                                    </Label>
                                    {/* A named operation is kept as it is: where the new provider does not offer it, the row says so and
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
                                    <Label htmlFor={`fallback-operation-${draft.key}-${index}`} className="text-xs text-muted-foreground">
                                      Operation
                                    </Label>
                                    <Select
                                      value={one.operation || "first"}
                                      disabled={disabled || fallbackConnection === undefined}
                                      onValueChange={(operation) => setFallback({ operation: operation === "first" ? "" : operation })}
                                    >
                                      <SelectTrigger id={`fallback-operation-${draft.key}-${index}`} className="w-full bg-background">
                                        <SelectValue />
                                      </SelectTrigger>
                                      <SelectContent>
                                        <SelectItem value="first">The first that fits</SelectItem>
                                        {[...new Set([...(one.operation ? [one.operation] : []), ...fallbackOperations])].map((operationName) => (
                                          <SelectItem key={operationName} value={operationName}>
                                            {operationName}
                                          </SelectItem>
                                        ))}
                                      </SelectContent>
                                    </Select>
                                  </div>
                                  <div className="min-w-[200px] flex-[2] space-y-1.5">
                                    <Label htmlFor={`fallback-model-${draft.key}-${index}`} className="text-xs text-muted-foreground">
                                      Model
                                    </Label>
                                    <Input
                                      id={`fallback-model-${draft.key}-${index}`}
                                      value={one.model}
                                      placeholder="Model ID"
                                      className="bg-background font-mono text-xs"
                                      autoComplete="off"
                                      disabled={disabled}
                                      onChange={(event) => setFallback({ model: event.target.value })}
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
                              </div>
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
        reason={
          form.stale
            ? "This app changed since you started editing. Discard your edits to load the latest version."
            : valid
              ? undefined
              : "Fix the endpoints marked above."
        }
        onSave={() => void submit()}
        onDiscard={form.discard}
      />
    </div>
  );
}
