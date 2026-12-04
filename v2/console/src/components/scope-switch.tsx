import { Switch as SwitchPrimitive } from "radix-ui";
import { cn } from "@/lib/utils";

/**
 * A switch between "all" and a list of chosen ones: a white knob on a light
 * gray track carries the chosen word and slides across. It stays quiet, so it
 * does not pull the eye from the settings around it. On is "all", so a screen
 * reader says it as a switch: on, or off. A blue circle at the knob's left
 * end makes it read like an on/off switch with the colors swapped.
 */
export function ScopeSwitch({
  id,
  all,
  onChange,
  allLabel = "All",
  someLabel = "Only these",
  size = "default",
  disabled,
  className,
  "aria-label": ariaLabel,
}: {
  id?: string;
  all: boolean;
  onChange: (all: boolean) => void;
  allLabel?: string;
  someLabel?: string;
  /** "lg" for a choice that leads a page section, such as which providers an app can call. */
  size?: "default" | "lg";
  disabled?: boolean;
  className?: string;
  "aria-label"?: string;
}) {
  return (
    <SwitchPrimitive.Root
      id={id}
      checked={all}
      onCheckedChange={onChange}
      disabled={disabled}
      aria-label={ariaLabel}
      className={cn(
        "group/scope relative inline-grid shrink-0 grid-cols-2 items-center rounded-full transition-colors outline-none",
        size === "lg" ? "h-10 p-1 text-sm" : "h-7 p-[3px] text-xs",
        "focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50",
        "bg-muted",
        className,
      )}
    >
      <SwitchPrimitive.Thumb
        className={cn(
          "pointer-events-none absolute rounded-full border bg-background shadow-sm transition-[translate] duration-200 dark:border-input dark:bg-input",
          size === "lg" ? "top-1 left-1 h-[calc(100%-8px)] w-[calc(50%-4px)]" : "top-[3px] left-[3px] h-[calc(100%-6px)] w-[calc(50%-3px)]",
          "data-[state=checked]:translate-x-0 data-[state=unchecked]:translate-x-full",
        )}
      >
        <span className={cn("absolute top-1/2 -translate-y-1/2 rounded-full bg-primary", size === "lg" ? "left-[3px] size-6" : "left-[2px] size-4")} />
      </SwitchPrimitive.Thumb>
      <span
        aria-hidden
        className={cn("relative z-10 whitespace-nowrap text-center", size === "lg" ? "pr-5 pl-10" : "pr-3 pl-7", "text-muted-foreground transition-colors group-data-[state=checked]/scope:font-medium group-data-[state=checked]/scope:text-foreground")}
      >
        {allLabel}
      </span>
      <span
        aria-hidden
        className={cn("relative z-10 whitespace-nowrap text-center", size === "lg" ? "pr-5 pl-10" : "pr-3 pl-7", "text-muted-foreground transition-colors group-data-[state=unchecked]/scope:font-medium group-data-[state=unchecked]/scope:text-foreground")}
      >
        {someLabel}
      </span>
    </SwitchPrimitive.Root>
  );
}
