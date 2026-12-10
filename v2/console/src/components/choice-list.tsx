import { useId } from "react";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { cn } from "@/lib/utils";

export interface Choice<T extends string> {
  value: T;
  label: string;
  description: string;
}

/**
 * One question, several answers, exactly one chosen. Plain radio rows rather
 * than cards: the answers are short and the question is asked once, so there
 * is nothing for a border to separate.
 *
 * Built on the console's `RadioGroup`, so its radios look and behave like
 * every other radio in the console: one tab stop, and the arrow keys move
 * both focus and the choice. The whole row chooses.
 *
 * `describedBy` names the reason the list cannot be operated, for a read-only
 * member, so assistive tech announces the question and then why it is inert.
 */
export function ChoiceList<T extends string>({
  label,
  choices,
  value,
  disabled = false,
  describedBy,
  onChange,
}: {
  label: string;
  choices: Choice<T>[];
  value: T | null;
  disabled?: boolean;
  describedBy?: string;
  onChange: (next: T) => void;
}) {
  const group = useId();
  return (
    <RadioGroup
      aria-label={label}
      aria-describedby={describedBy}
      value={value ?? ""}
      disabled={disabled}
      onValueChange={(next) => onChange(next as T)}
      className="gap-1"
    >
      {choices.map((choice) => {
        const id = `${group}-${choice.value}`;
        return (
          <label
            key={choice.value}
            htmlFor={id}
            className={cn(
              "flex w-full items-start gap-3.5 rounded-lg px-3 py-3 transition-colors",
              disabled ? "cursor-not-allowed opacity-60" : "cursor-pointer hover:bg-muted/50",
            )}
          >
            <RadioGroupItem
              id={id}
              value={choice.value}
              aria-labelledby={`${id}-label`}
              aria-describedby={`${id}-description`}
              className="mt-0.5"
            />
            <span className="min-w-0 flex-1">
              <span id={`${id}-label`} className="block text-sm font-medium">
                {choice.label}
              </span>
              <span id={`${id}-description`} className="mt-0.5 block text-sm text-muted-foreground">
                {choice.description}
              </span>
            </span>
          </label>
        );
      })}
    </RadioGroup>
  );
}
