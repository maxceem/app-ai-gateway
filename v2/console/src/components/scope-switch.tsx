import { Switch as SwitchPrimitive } from "radix-ui";
import { cn } from "@/lib/utils";

/**
 * A switch between "all" and a list of chosen ones: a white knob on a light
 * gray track carries the chosen word and slides across. It stays quiet, so it
 * does not pull the eye from the settings around it. On is "all", so a screen
 * reader says it as a switch: on, or off. It is as tall as a button or an
 * input, with the same size of text.
 */
export function ScopeSwitch({
  id,
  all,
  onChange,
  allLabel = "All",
  someLabel = "Only these",
  disabled,
  className,
  "aria-label": ariaLabel,
}: {
  id?: string;
  all: boolean;
  onChange: (all: boolean) => void;
  allLabel?: string;
  someLabel?: string;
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
        "h-9 p-[3px] text-sm",
        "focus-visible:ring-[3px] focus-visible:ring-ring/50 disabled:cursor-not-allowed disabled:opacity-50",
        "bg-muted",
        className,
      )}
    >
      <SwitchPrimitive.Thumb
        className={cn(
          "pointer-events-none absolute rounded-full border bg-background shadow-sm transition-[translate] duration-200 dark:border-input dark:bg-input",
          "top-[3px] left-[3px] h-[calc(100%-6px)] w-[calc(50%-3px)]",
          "data-[state=checked]:translate-x-0 data-[state=unchecked]:translate-x-full",
        )}
      />
      <span
        aria-hidden
        className={cn("relative z-10 whitespace-nowrap text-center", "px-4", "text-muted-foreground transition-colors group-data-[state=checked]/scope:font-medium group-data-[state=checked]/scope:text-foreground")}
      >
        {allLabel}
      </span>
      <span
        aria-hidden
        className={cn("relative z-10 whitespace-nowrap text-center", "px-4", "text-muted-foreground transition-colors group-data-[state=unchecked]/scope:font-medium group-data-[state=unchecked]/scope:text-foreground")}
      >
        {someLabel}
      </span>
    </SwitchPrimitive.Root>
  );
}
