import { useId } from "react";
import { RadioGroup, RadioGroupItem } from "@/components/ui/radio-group";
import { Label } from "@/components/ui/label";

/**
 * A choice between "all" and a list of chosen ones, as two radio buttons, one
 * under the other. Its text matches the checkboxes and inputs around it. `id` goes on the
 * group, and `labelledBy` names the heading that asks the question.
 */
export function AllOrSelected({
  id,
  labelledBy,
  all,
  onChange,
  allLabel,
  someLabel,
  disabled,
}: {
  id?: string;
  labelledBy?: string;
  all: boolean;
  onChange: (all: boolean) => void;
  allLabel: string;
  someLabel: string;
  disabled?: boolean;
}) {
  const key = useId();
  return (
    <RadioGroup
      id={id}
      aria-labelledby={labelledBy}
      orientation="vertical"
      className="flex flex-col gap-2.5"
      value={all ? "all" : "selected"}
      disabled={disabled}
      onValueChange={(value) => onChange(value === "all")}
    >
      {(
        [
          ["all", allLabel],
          ["selected", someLabel],
        ] as const
      ).map(([value, label]) => (
        <div key={value} className="flex items-center gap-2">
          <RadioGroupItem id={`${key}-${value}`} value={value} />
          <Label htmlFor={`${key}-${value}`} className="font-normal">
            {label}
          </Label>
        </div>
      ))}
    </RadioGroup>
  );
}
