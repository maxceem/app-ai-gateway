/**
 * An app's Usage tab: v1's chart, breakdown and recent requests, read from
 * the v2 ledger (`getAppUsageTimeseries`, `getAppUsageBreakdown`,
 * `listAppCharges`).
 *
 * What is shaped differently from v1, and why:
 * - v1 listed usage events, one per request; v2 lists charges, one per
 *   upstream attempt, session slice or job estimate, and each correction as a
 *   row of its own that names the charge it corrects.
 * - Costs are integer nano-dollars on the wire; the dollars shown are the
 *   API's `cost_usd`, worked out from them once on the server.
 * - "Requests" is "Charges": a correction changes a charge's cost and is never
 *   counted as one.
 * - v1's route and cost source are v2's provider_endpoint and price source. v1's
 *   endpoint breakdown is v2's custom_endpoint. v1's gateway, credential source,
 *   model author and service mode have no breakdown: v2 records none of
 *   them on a charge.
 * - Pages go back with the `before` cursor the API hands out, not a numeric id.
 */
import { useMemo, useState } from "react";
import { Bar, BarChart, CartesianGrid, XAxis, YAxis } from "recharts";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import {
  ChartContainer,
  ChartLegend,
  ChartLegendContent,
  ChartTooltip,
  ChartTooltipContent,
  type ChartConfig,
} from "@/components/ui/chart";
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@/components/ui/select";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { EmptyState, SectionHeader } from "@/components/field";
import { Hint } from "@/components/hint";
import { DateWindowNav, KEPT_DAYS } from "@/components/date-window";
import { usePagedList } from "@/lib/paged-list";
import { RangePicker } from "@/components/pickers";
import { AuthOutcomeBadge } from "@/components/status-badge";
import { ProviderIcon, ProviderName } from "@/components/brand-icon";
import {
  cachedInputRate,
  daysAgo,
  formatCompact,
  formatCost,
  formatDateTime,
  formatDuration,
  formatEventTime,
  formatNumber,
  formatPercent,
  formatUnits,
  inputTokens,
  today,
} from "@/lib/format";
import { FullIds, shortId } from "@/components/short-id";
import { useAppCharges, useProviders, useUsageBreakdown, useUsageTimeseries, type ChargeQuery } from "@/lib/queries";
import type { App, Charge, UsageDimension } from "@/lib/types";
import { axisTicks, formatAxisCost, OTHER, pivot, stackedBounds, type Metric } from "@/lib/usage-pivot";
import { cn } from "@/lib/utils";
import { CHARGE_STATUS_FILTERS, USAGE_CHARGE_DIMENSIONS, USAGE_CHARGE_RANGE_MAX_DAYS } from "@contracts/usage";

/** The categorical slots, in their validated order; `pivot` folds anything past the last into `OTHER`. */
const CHART_COLORS = ["var(--chart-1)", "var(--chart-2)", "var(--chart-3)", "var(--chart-4)", "var(--chart-5)", "var(--chart-6)", "var(--chart-7)"];

/**
 * Each breakdown, and its table's first column. `provider_endpoint` is the
 * provider's own endpoint, such as `POST /v1/chat/completions`;
 * `custom_endpoint` is the app's own Custom Endpoint.
 */
const BREAKDOWNS: { value: UsageDimension; label: string; column: string }[] = [
  { value: "model", label: "By model", column: "Model" },
  { value: "provider", label: "By provider", column: "Provider" },
  { value: "connection", label: "By connection", column: "Connection" },
  { value: "user", label: "By user", column: "User" },
  { value: "install", label: "By install", column: "Install" },
  { value: "status", label: "By status", column: "Status" },
  { value: "price_source", label: "By price source", column: "Price source" },
  { value: "measured", label: "By measurement", column: "Measurement" },
  { value: "provider_endpoint", label: "By provider endpoint", column: "Provider endpoint" },
  { value: "custom_endpoint", label: "By custom endpoint", column: "Custom endpoint" },
  { value: "unit", label: "By unit", column: "Unit" },
  { value: "app_version", label: "By app version", column: "App version" },
];

/** Breakdowns read from the charges themselves: kept 90 days, over at most 31 at a time. */
const FROM_CHARGES: ReadonlySet<string> = new Set(USAGE_CHARGE_DIMENSIONS);

/** What a price source means, for the hint beside an amount. */
const PRICE_SOURCE_TEXT: Record<Charge["price_source"], string> = {
  provider_usd: "The provider reported what it charged.",
  list_rate: "Priced from the price list.",
  customer_rate: "Priced from your own rate for this model.",
  unresolved: "Not priced yet: the usage is kept, and a correction prices it once a price exists.",
  not_priced: "A passthrough endpoint with no price: counted, not charged.",
};

/** Whether the app's traffic names installs: App Attest apps only. */
function namesInstalls(app: App): boolean {
  return app.config.authentication.type === "apple_app_attest";
}

/** The first day of a range ending `to`, at most `maxDays` long. */
function clampedFrom(from: string, to: string, maxDays: number): string {
  const earliest = new Date(Date.parse(`${to}T00:00:00Z`) - (maxDays - 1) * 86_400_000).toISOString().slice(0, 10);
  return from < earliest ? earliest : from;
}

export function UsageTab({ app }: { app: App }) {
  const installs = namesInstalls(app);
  const breakdowns = BREAKDOWNS.filter((entry) => entry.value !== "install" || installs);
  const [days, setDays] = useState("30");
  const [metric, setMetric] = useState<Metric>("cost_nano");
  const [dimension, setDimension] = useState<UsageDimension>("model");
  // Filters, days and pages held together: a filter change always starts at page one.
  const list = usePagedList({ status: "all" as string });
  const status = list.filters.status;
  const dateWindow = list.range;
  // A status filter has no index of its own, so it reads a window of days the list shows and moves.
  const windowed = status !== "all";

  const to = today();
  const from = daysAgo(Number(days) - 1);
  // A breakdown from the charges reads at most 31 days, so a longer range is cut to its last 31.
  const breakdownFrom = FROM_CHARGES.has(dimension) ? clampedFrom(from, to, USAGE_CHARGE_RANGE_MAX_DAYS) : from;
  const series = useUsageTimeseries(app.id, { from, to });
  const breakdown = useUsageBreakdown(app.id, { by: dimension, from: breakdownFrom, to, limit: 50 });
  const chargeQuery: ChargeQuery = {
    limit: 25,
    ...(status === "all" ? {} : { status: status as NonNullable<ChargeQuery["status"]> }),
    ...(windowed ? { from: dateWindow.from, to: dateWindow.to } : {}),
    ...(list.before !== undefined ? { before: list.before } : {}),
  };
  const charges = useAppCharges(app.id, chargeQuery);

  const chart = useMemo(() => pivot(series.data?.buckets ?? [], from, to, metric), [series.data, from, to, metric]);
  // Keys are generated (`s0`…) and colours fixed: a provider's name is only ever a label, shown as text.
  const colorOf = (provider: string, index: number) => (provider === OTHER ? "var(--chart-other)" : CHART_COLORS[index]!);
  const config: ChartConfig = Object.fromEntries(
    chart.series.map(({ key, provider }, index) => [
      key,
      // A provider type is named with its mark, as v1 did.
      { label: provider === OTHER ? `Other (${chart.foldedCount})` : <ProviderName type={provider} />, color: colorOf(provider, index) },
    ]),
  );
  const formatMetric = (value: number) => (metric === "cost_nano" ? formatCost(value / 1e9) : formatCompact(value));
  // Our own ticks, at whole steps, each labelled with its step's precision,
  // running below zero when a day's corrections took back more than it charged.
  const axis = useMemo(() => {
    const bounds = stackedBounds(chart.rows);
    return axisTicks(bounds.max, bounds.min, metric === "cost_nano" ? 10_000_000 : 1);
  }, [chart.rows, metric]);
  const formatTick = (value: number) => (metric === "cost_nano" ? formatAxisCost(value, axis.step) : formatCompact(value));

  return (
    <div className="space-y-4">
      <Card>
        <CardHeader>
          <SectionHeader
            title="Daily usage by provider"
            description={`${from} to ${to}`}
            action={
              <div className="flex gap-2">
                <Select value={metric} onValueChange={(next) => setMetric(next as Metric)}>
                  <SelectTrigger className="w-[130px]" size="sm" aria-label="Metric">
                    <SelectValue />
                  </SelectTrigger>
                  <SelectContent>
                    <SelectItem value="cost_nano">Cost</SelectItem>
                    <SelectItem value="charges">Charges</SelectItem>
                    <SelectItem value="tokens">Tokens</SelectItem>
                  </SelectContent>
                </Select>
                <RangePicker value={days} onChange={setDays} />
              </div>
            }
          />
        </CardHeader>
        <CardContent>
          {series.isPending ? (
            <Skeleton className="h-[220px] w-full" />
          ) : series.isError ? (
            <EmptyState>Could not load usage.</EmptyState>
          ) : chart.series.length === 0 ? (
            <EmptyState>No usage recorded in this range.</EmptyState>
          ) : (
            <ChartContainer config={config} className="h-[220px] w-full">
              {/* Each sign stacks apart around zero: a correction never sits on another provider's spend. */}
              <BarChart data={chart.rows} margin={{ left: 4, right: 4 }} stackOffset="sign">
                <CartesianGrid vertical={false} strokeDasharray="3 3" />
                <XAxis dataKey="date" tickLine={false} axisLine={false} tickMargin={8} minTickGap={24} tickFormatter={(value: string) => value.slice(5)} />
                <YAxis
                  tickLine={false}
                  axisLine={false}
                  width={64}
                  domain={[axis.ticks[0]!, axis.ticks.at(-1)!]}
                  ticks={axis.ticks}
                  tickFormatter={(value: number) => formatTick(value)}
                />
                <ChartTooltip content={<ChartTooltipContent valueFormatter={(value) => formatMetric(Number(value))} />} />
                <ChartLegend content={<ChartLegendContent />} />
                {chart.series.map(({ key, provider }, index) => (
                  <Bar key={key} dataKey={key} stackId="usage" fill={colorOf(provider, index)} radius={[2, 2, 0, 0]} />
                ))}
              </BarChart>
            </ChartContainer>
          )}
        </CardContent>
      </Card>

      <Card className="py-0">
        <CardHeader className="pt-6">
          <SectionHeader
            title="Breakdown"
            // Said only when this breakdown reads fewer days than the chart: one from the charges reads at most 31.
            description={
              breakdownFrom === from ? undefined : `${breakdownFrom} to ${to}: this breakdown reads at most ${USAGE_CHARGE_RANGE_MAX_DAYS} days.`
            }
            action={
              <Select value={dimension} onValueChange={(next) => setDimension(next as UsageDimension)}>
                <SelectTrigger className="w-[170px]" size="sm" aria-label="Breakdown">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  {breakdowns.map((entry) => (
                    <SelectItem key={entry.value} value={entry.value}>
                      {entry.label}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            }
          />
        </CardHeader>
        <CardContent className="px-0 pb-0">
          <Table>
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                <TableHead>{BREAKDOWNS.find((item) => item.value === dimension)?.column ?? dimension}</TableHead>
                <TableHead className="text-right">Charges</TableHead>
                {/* Every prompt token, cached and cache-written ones included: the two columns after it are shares of it. */}
                <TableHead className="text-right">Total input</TableHead>
                <TableHead className="text-right">Cached input</TableHead>
                <TableHead className="text-right">Cache write</TableHead>
                <TableHead className="text-right">Output</TableHead>
                <TableHead className="text-right">Cost</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {breakdown.isPending ? (
                <TableRow>
                  <TableCell colSpan={7}>
                    <Skeleton className="h-8 w-full" />
                  </TableCell>
                </TableRow>
              ) : breakdown.isError ? (
                <TableRow>
                  <TableCell colSpan={7} className="py-8 text-center text-sm text-muted-foreground">
                    Could not load the breakdown.
                  </TableCell>
                </TableRow>
              ) : breakdown.data?.rows.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={7} className="py-8 text-center text-sm text-muted-foreground">
                    Nothing recorded in this range.
                  </TableCell>
                </TableRow>
              ) : (
                breakdown.data?.rows.map((row) => (
                  // One endpoint text may come from several connections, or provider types: each is a row of its own.
                  <TableRow key={`${row.provider_type ?? ""}\u0000${row.connection ?? ""}\u0000${row.key === null ? "none:" : `key:${row.key}`}`}>
                    <TableCell className="font-mono text-xs">
                      {row.key === null ? (
                        <span className="inline-flex items-center gap-1.5 font-sans text-muted-foreground">
                          {dimension === "provider_endpoint" && row.provider_type !== undefined ? <ProviderIcon type={row.provider_type} /> : null}
                          none
                          {/* An imported passthrough or unmatched charge has no endpoint but keeps its connection. */}
                          {dimension === "provider_endpoint" && row.connection != null ? <ConnectionName id={row.connection} /> : null}
                        </span>
                      ) : (
                        <span className="inline-flex items-center gap-1.5">
                          {/* By provider, each key is a provider type: led by its mark, as v1 did. */}
                          {dimension === "provider" ? <ProviderIcon type={row.key} /> : null}
                          {dimension === "provider_endpoint" && row.provider_type !== undefined ? <ProviderIcon type={row.provider_type} /> : null}
                          {row.label ?? row.key}
                          {dimension === "provider_endpoint" && row.connection != null ? <ConnectionName id={row.connection} /> : null}
                        </span>
                      )}
                    </TableCell>
                    <TableCell className="tabular text-right">
                      {formatNumber(row.charges)}
                      {row.failed > 0 ? <span className="block text-[11px] text-amber-600 dark:text-amber-400">{formatNumber(row.failed)} failed</span> : null}
                    </TableCell>
                    <TableCell className="tabular text-right">{formatCompact(inputTokens(row))}</TableCell>
                    <TableCell className="tabular text-right">
                      <span className="block">{formatCompact(row.cached_input_tokens)}</span>
                      <span className="block text-[11px] text-muted-foreground">{formatPercent(cachedInputRate(row))} of input</span>
                    </TableCell>
                    <TableCell className="tabular text-right">{formatCompact(row.cache_write_tokens)}</TableCell>
                    <TableCell className="tabular text-right">{formatCompact(row.output_tokens)}</TableCell>
                    <TableCell className="tabular text-right">
                      {formatCost(row.cost_usd)}
                      {/* Charges still without a price count as $0 here; saying how many keeps the total honest. */}
                      {row.unpriced > 0 ? (
                        <Hint content="Charges with no price yet count as $0 until a correction prices them. This may include failed attempts that cost nothing, where the provider reports its own price.">
                          <span className="block text-[11px] text-amber-600 dark:text-amber-400">{formatNumber(row.unpriced)} unpriced</span>
                        </Hint>
                      ) : null}
                    </TableCell>
                  </TableRow>
                ))
              )}
            </TableBody>
          </Table>
        </CardContent>
      </Card>

      <Card className="py-0">
        <CardHeader className="pt-6">
          <SectionHeader
            title="Recent charges"
            description={
              windowed
                ? `Filtered by status: ${dateWindow.from} to ${dateWindow.to}, at most 31 days at a time. Move back through the ${KEPT_DAYS} days kept below.`
                : `Each upstream attempt, session slice and job estimate, and each correction, newest first. Kept ${KEPT_DAYS} days.`
            }
            action={
              <Select
                value={status}
                onValueChange={(next) => list.setFilters({ status: next })}
              >
                <SelectTrigger className="w-[170px]" size="sm" aria-label="Charge status">
                  <SelectValue />
                </SelectTrigger>
                <SelectContent>
                  <SelectItem value="all">All statuses</SelectItem>
                  {CHARGE_STATUS_FILTERS.map((value) => (
                    <SelectItem key={value} value={value}>
                      {value === "failed" ? "Every failure" : value}
                    </SelectItem>
                  ))}
                </SelectContent>
              </Select>
            }
          />
        </CardHeader>
        <CardContent className="px-0 pb-0">
          <Table>
            <TableHeader>
              <TableRow className="hover:bg-transparent">
                <TableHead>When</TableHead>
                <TableHead>{installs ? "User / install" : "User"}</TableHead>
                <TableHead>Model</TableHead>
                <TableHead>Endpoint</TableHead>
                <TableHead className="text-right">Tokens</TableHead>
                <TableHead className="text-right">Latency</TableHead>
                <TableHead className="text-right">Cost</TableHead>
              </TableRow>
            </TableHeader>
            <TableBody>
              {charges.isPending ? (
                <TableRow>
                  <TableCell colSpan={7}>
                    <Skeleton className="h-8 w-full" />
                  </TableCell>
                </TableRow>
              ) : charges.isError ? (
                <TableRow>
                  <TableCell colSpan={7} className="py-8 text-center text-sm text-muted-foreground">
                    Could not load charges.{" "}
                    <Button variant="outline" size="sm" onClick={() => void charges.refetch()}>
                      Retry
                    </Button>
                  </TableCell>
                </TableRow>
              ) : charges.data?.charges.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={7} className="py-8 text-center text-sm text-muted-foreground">
                    No charges.
                  </TableCell>
                </TableRow>
              ) : (
                charges.data?.charges.map((charge) => <ChargeRow key={charge.id} charge={charge} installs={installs} />)
              )}
            </TableBody>
          </Table>
          <div className="flex flex-wrap items-center justify-end gap-2 border-t px-6 py-3">
            {windowed ? (
              <div className="mr-auto">
                <DateWindowNav range={dateWindow} disabled={charges.isFetching} onEarlier={list.earlier} onLater={list.later} />
              </div>
            ) : null}
            <Button variant="outline" size="sm" disabled={charges.isFetching || !list.canNewer} onClick={list.newer}>
              Newer
            </Button>
            <Button
              variant="outline"
              size="sm"
              disabled={charges.isFetching || !charges.data?.next_before}
              onClick={() => list.older(charges.data!.next_before as string, list.range)}
            >
              Older
            </Button>
          </div>
        </CardContent>
      </Card>
    </div>
  );
}

/**
 * The connection a provider endpoint's row came through, by its slug: one endpoint on two
 * connections is two rows. A connection deleted since keeps its shortened id.
 */
function ConnectionName({ id }: { id: string }) {
  const providers = useProviders();
  const slug = providers.data?.providers.find((provider) => provider.id === id)?.slug;
  return <span className="font-sans text-muted-foreground">on {slug ?? shortId(id)}</span>;
}

/**
 * What a charge measured. A charge billed in tokens shows its tokens. One
 * billed in another unit (a job's images or seconds, a speech call's
 * characters) shows that count, read at its real scale (`formatUnits`), and
 * any tokens it also reported; a session slice its connection time. The
 * gateway writes 0, not null, into the token columns of such a charge, so
 * the unit decides, not the tokens. A dash only when it carries none.
 */
export function ChargeMeasure({ tokens, charge }: { tokens: number | null; charge: Pick<Charge, "unit" | "units" | "session_ms"> }) {
  const otherUnit = charge.unit !== null && charge.unit !== "tokens" && charge.units !== null;
  if (!otherUnit && tokens !== null) return <>{formatCompact(tokens)}</>;
  // A units correction of a token charge carries its token delta in `units`, its token columns empty.
  if (!otherUnit && tokens === null && charge.unit === "tokens" && charge.units !== null) return <>{formatCompact(charge.units)}</>;
  const sessionShown = charge.session_ms !== null && charge.session_ms > 0;
  const parts: string[] = [];
  // A slice's session seconds are its connection time, shown once below.
  if (otherUnit && !(charge.unit === "session_seconds" && sessionShown)) parts.push(formatUnits(charge.unit!, charge.units!));
  if (otherUnit && tokens !== null && tokens !== 0) parts.push(`${formatCompact(tokens)} tokens`);
  if (sessionShown) parts.push(formatDuration(charge.session_ms));
  return parts.length === 0 ? <>—</> : <span className="whitespace-nowrap">{parts.join(" · ")}</span>;
}

/** A charge's tokens, all buckets; null where the charge carries none. */
function chargeTokens(charge: Charge): number | null {
  const parts = [charge.input_tokens, charge.cached_input_tokens, charge.cache_write_tokens, charge.output_tokens];
  return parts.every((part) => part === null) ? null : parts.reduce<number>((sum, part) => sum + (part ?? 0), 0);
}

function ChargeRow({ charge, installs }: { charge: Charge; installs: boolean }) {
  const failed = charge.status !== "ok";
  const tokens = chargeTokens(charge);
  return (
    // A failed attempt is tinted whole, so it stands out from the served rows around it.
    <TableRow className={cn(failed && "bg-destructive/5 hover:bg-destructive/10 dark:bg-destructive/10 dark:hover:bg-destructive/15")}>
      <TableCell className="text-xs whitespace-nowrap text-muted-foreground">
        <Hint content={formatDateTime(charge.used_at)}>
          <span>{formatEventTime(charge.used_at)}</span>
        </Hint>
      </TableCell>
      <TableCell className="font-mono text-xs">
        {/* Long ids are shortened, with the full values on hover, as v1 shows them. */}
        <FullIds
          ids={[
            ...(charge.end_user_id ? [{ label: "User", value: charge.end_user_id }] : []),
            ...(installs && charge.install_id && charge.install_id !== charge.end_user_id ? [{ label: "Install", value: charge.install_id }] : []),
          ]}
        >
          <span className="block">
            {charge.end_user_id ? <span className="block">{shortId(charge.end_user_id)}</span> : <span className="block font-sans text-muted-foreground">No end user</span>}
            {installs && charge.install_id && charge.install_id !== charge.end_user_id ? (
              <span className="block text-muted-foreground">{shortId(charge.install_id)}</span>
            ) : null}
          </span>
        </FullIds>
      </TableCell>
      <TableCell className="font-mono text-xs">
        <span className="block">{charge.model ?? <span className="font-sans text-muted-foreground">none</span>}</span>
        <span className="flex items-center gap-1.5 text-muted-foreground">
          <ProviderIcon type={charge.provider_type} />
          {charge.provider_type}
        </span>
      </TableCell>
      <TableCell className="max-w-56 font-mono text-xs whitespace-normal text-muted-foreground">
        {charge.custom_endpoint ? <span className="block">{charge.custom_endpoint} →</span> : null}
        <span className="block">{charge.provider_endpoint ?? <span className="font-sans">none</span>}</span>
        {charge.kind === "correction" ? (
          <Hint content={`Corrects charge ${charge.corrects_charge_id ?? "of its owner"}: a later figure changed its cost.`}>
            <span className="block font-sans text-amber-600 dark:text-amber-400">correction{charge.correction_kind ? ` (${charge.correction_kind})` : ""}</span>
          </Hint>
        ) : charge.kind !== "attempt" ? (
          <span className="block font-sans">{charge.kind}</span>
        ) : null}
      </TableCell>
      <TableCell className="tabular text-right text-xs">
        <ChargeMeasure tokens={tokens} charge={charge} />
      </TableCell>
      <TableCell className="tabular text-right text-xs whitespace-nowrap">
        {charge.latency_ms === null ? "—" : `${formatNumber(charge.latency_ms)} ms`}
      </TableCell>
      <TableCell className="tabular text-right text-xs">
        <ChargeCost charge={charge} />
        {/* Only a failure is marked: a badge on every served row would hide the few that failed. */}
        {failed ? (
          <span className="mt-1 flex justify-end">
            <AuthOutcomeBadge outcome={charge.error_code ?? charge.status} />
          </span>
        ) : null}
      </TableCell>
    </TableRow>
  );
}

type ChargeCostFields = Pick<
  Charge,
  | "cost_usd"
  | "price_source"
  | "price_is_estimate"
  | "measured"
  | "status"
  | "input_tokens"
  | "cached_input_tokens"
  | "cache_write_tokens"
  | "output_tokens"
  | "units"
  | "session_ms"
>;

/** Whether the provider reported any usage for a charge: the same test as the ledger's no-usage branch. */
function reportedUsage(charge: ChargeCostFields): boolean {
  return [charge.input_tokens, charge.cached_input_tokens, charge.cache_write_tokens, charge.output_tokens, charge.units, charge.session_ms].some(
    (value) => value !== null,
  );
}

/**
 * A charge's cost. A failed attempt that cost nothing has none, shown as —
 * rather than $0.00. An unpriced charge says so rather than claim $0, and an
 * estimate (a job before its final figure, or a mode with no exact price)
 * reads ≈.
 */
export function ChargeCost({ charge }: { charge: ChargeCostFields }) {
  // A failed attempt that reported no usage was billed nothing: its cost is
  // empty and its measure complete, whatever price source it was written
  // with (`call-charge.ts`). That is not a cost still unknown. A failed
  // attempt that did report usage, on a model with no price yet, is unpriced.
  if (charge.cost_usd === null && charge.status !== "ok" && charge.measured === "complete" && !reportedUsage(charge)) {
    return (
      <Hint content="Failed before the provider reported any usage: nothing was billed.">
        <span className="text-muted-foreground">—</span>
      </Hint>
    );
  }
  if (charge.price_source === "unresolved" || charge.price_source === "not_priced") {
    return (
      <Hint content={PRICE_SOURCE_TEXT[charge.price_source]}>
        <span className="text-amber-600 dark:text-amber-400">{charge.price_source === "unresolved" ? "unpriced" : "not priced"}</span>
      </Hint>
    );
  }
  if (charge.cost_usd === null) return <span className="text-muted-foreground">—</span>;
  if (charge.price_is_estimate) {
    return (
      <Hint content="An estimate: a job's charge before the provider's final figure corrects it, or the closest known price for a mode with no exact one.">
        <span className="text-amber-600 dark:text-amber-400">≈{formatCost(charge.cost_usd)}</span>
      </Hint>
    );
  }
  return (
    <Hint content={PRICE_SOURCE_TEXT[charge.price_source]}>
      <span>{formatCost(charge.cost_usd)}</span>
    </Hint>
  );
}
