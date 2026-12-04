import { useId, useMemo, type ComponentProps } from "react";
import * as combobox from "@zag-js/combobox";
import { mergeProps, normalizeProps, useMachine } from "@zag-js/react";
import { Input } from "@/components/ui/input";
import { SUGGESTION_ITEM, SUGGESTION_LIST } from "@/components/tags-input";
import { cn } from "@/lib/utils";

/**
 * One value in a plain input, with `suggestions` in a list under it, as
 * `TagsInput` offers them for several values. Typing filters the list; the
 * arrow keys and Enter, or a click, pick one. Any other value can still be
 * typed: Enter with none picked keeps what was typed.
 */
export function SuggestInput({
  value,
  onChange,
  suggestions,
  id,
  disabled,
  className,
  inputClassName,
  ...props
}: Omit<ComponentProps<"input">, "value" | "onChange" | "defaultValue"> & {
  value: string;
  onChange: (next: string) => void;
  suggestions: readonly string[];
  /** Classes for the input itself; `className` is for the field around it and its list. */
  inputClassName?: string;
}) {
  const machineId = useId();
  const typed = value.trim().toLowerCase();
  const offered = suggestions.filter((suggestion) => suggestion !== value && suggestion.toLowerCase().includes(typed));
  // A new collection only when what is offered changes, not on every render.
  const offeredKey = offered.join("\n");
  const collection = useMemo(() => combobox.collection({ items: offeredKey === "" ? [] : offeredKey.split("\n") }), [offeredKey]);
  const service = useMachine(combobox.machine, {
    id: machineId,
    // The input keeps an id given for a label's `htmlFor`.
    ...(id !== undefined ? { ids: { input: id } } : {}),
    collection,
    value: [],
    allowCustomValue: true,
    // Enter keeps what was typed unless a suggestion was picked with the arrow keys.
    inputBehavior: "none",
    // What is typed belongs to the field, not the list: the list only offers values for it.
    selectionBehavior: "preserve",
    openOnClick: true,
    disabled,
    positioning: { placement: "bottom-start", sameWidth: true, strategy: "fixed", gutter: 4 },
    onSelect: ({ itemValue }) => {
      if (itemValue !== undefined) onChange(itemValue);
    },
  });
  const list = combobox.connect(service, normalizeProps);
  // The list's own copy of the text would be written back into the field a moment late, losing keys.
  const { defaultValue: _, onChange: __, ...inputProps } = list.getInputProps();

  return (
    <div {...list.getControlProps()} className={cn("min-w-0", className)}>
      <Input
        {...mergeProps(inputProps, props)}
        value={value}
        disabled={disabled}
        className={cn("font-mono text-xs", inputClassName)}
        onChange={(event) => {
          onChange(event.target.value);
          list.setOpen(true);
        }}
      />
      <div {...list.getPositionerProps()} className="z-50">
        {/* Nothing left to offer for what is typed: the list stays closed rather than empty. */}
        <ul {...list.getContentProps()} className={cn(SUGGESTION_LIST, offered.length === 0 && "hidden")}>
          {offered.map((suggestion) => (
            <li key={suggestion} {...list.getItemProps({ item: suggestion })} className={SUGGESTION_ITEM}>
              {suggestion}
            </li>
          ))}
        </ul>
      </div>
    </div>
  );
}
