import { Hint } from "@/components/hint";
import { cn } from "@/lib/utils";
import { formatCost } from "@/lib/format";

/** The fill tone for each state of the budget, as v1 drew it. */
const BUDGET_FILL = {
  normal: "bg-primary",
  warning: "bg-amber-500",
  destructive: "bg-destructive",
} as const;

/** Where the fill turns amber. */
const BUDGET_WARNING_RATIO = 0.8;

/**
 * An app's spend this month drawn against the budget set for the whole app
 * (`limits.per_app.spending`). Not the plan allowance: that is another limit.
 *
 * Draws nothing when there is no budget: an empty track would read as an
 * untouched budget, not a missing one.
 */
export function BudgetBar({
  spent,
  budget,
  className,
}: {
  spent: number;
  /** In dollars. `null` is no budget. */
  budget: number | null;
  className?: string;
}) {
  if (budget === null) return null;
  // A budget of zero allows no spend at all, so it reads as fully spent.
  const ratio = budget > 0 ? Math.min(spent / budget, 1) : 1;
  const tone = ratio >= 1 ? "destructive" : ratio >= BUDGET_WARNING_RATIO ? "warning" : "normal";

  return (
    <div
      className={cn("h-1 w-full overflow-hidden rounded-full bg-muted", className)}
      role="progressbar"
      aria-label="Monthly budget used"
      aria-valuemin={0}
      aria-valuemax={budget}
      aria-valuenow={spent}
      aria-valuetext={`${formatCost(spent)} of ${formatCost(budget)}`}
    >
      {/* Any spend keeps a visible bar, so a tiny share does not look like none. */}
      <div
        className={cn("h-full rounded-full", BUDGET_FILL[tone])}
        style={{ width: `${spent > 0 ? Math.max(ratio * 100, 2) : 0}%` }}
      />
    </div>
  );
}

/** Every budget bar has the same width, so rows can be compared. */
const BAR_WIDTH = "w-28";

/** The month's spend, the budget it counts against, and the bar between them, as v1's Budget column. */
export function BudgetCell({
  spent,
  budget,
}: {
  spent: number;
  /** In dollars. `null` is no budget. */
  budget: number | null;
}) {
  return (
    <div className="inline-flex flex-col items-end gap-1">
      <div className="whitespace-nowrap">
        {formatCost(spent)}
        <span className="text-muted-foreground">
          {" / "}
          {budget === null ? (
            <Hint content="No monthly budget">
              <span>&#8734;</span>
            </Hint>
          ) : (
            formatCost(budget)
          )}
        </span>
      </div>
      <BudgetBar spent={spent} budget={budget} className={BAR_WIDTH} />
    </div>
  );
}
