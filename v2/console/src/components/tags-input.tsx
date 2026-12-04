import { useId, useMemo } from "react";
import * as combobox from "@zag-js/combobox";
import { mergeProps, normalizeProps, useMachine } from "@zag-js/react";
import * as tagsInput from "@zag-js/tags-input";
import { X } from "lucide-react";
import { cn } from "@/lib/utils";

/**
 * Several values in one field, each shown as a tag. The typing rules come
 * from Zag's tags-input, the state machine behind Ark UI and Chakra:
 *
 * - Enter, a delimiter or leaving the field adds what was typed;
 * - pasting "a, b c" adds each value;
 * - Backspace in the empty input picks the last tag, and a second press removes it;
 * - the arrow keys move between tags, and a double click edits one;
 * - a value already there is not added twice.
 *
 * `delimiter` is a comma by default. Pass a pattern such as `/[\s,]+/` to also
 * split on spaces.
 *
 * `suggestions` open in a list under the field as it is typed in or clicked,
 * from Zag's combobox on the same input, as Ark UI pairs the two. The arrow
 * keys and Enter, or a click, pick one and add it as a tag. Enter with none
 * picked adds what was typed, so any other value can still be added.
 * `flagged` marks a tag in amber, with `flaggedTitle` as its tooltip.
 */
export function TagsInput({
  id,
  values,
  onChange,
  delimiter = ",",
  placeholder = "Type and press Enter",
  suggestions = [],
  flagged,
  flaggedTitle,
  invalid,
  disabled,
  className,
  "aria-label": ariaLabel,
  "aria-describedby": describedBy,
}: {
  /** The id of the text input, for a label's `htmlFor`. */
  id?: string;
  values: string[];
  onChange: (next: string[]) => void;
  delimiter?: string | RegExp;
  placeholder?: string;
  suggestions?: readonly string[];
  flagged?: (value: string) => boolean;
  flaggedTitle?: string;
  invalid?: boolean;
  disabled?: boolean;
  className?: string;
  "aria-label"?: string;
  "aria-describedby"?: string;
}) {
  const machineId = useId();
  // The two machines share the input, and the list is placed under the whole field.
  const inputId = id ?? `${machineId}-input`;
  const controlId = `${machineId}-control`;
  const contentId = `${machineId}-content`;
  const service = useMachine(tagsInput.machine, {
    id: machineId,
    ids: { input: inputId, control: controlId },
    value: values,
    // Text that reaches a tag whole, such as an autofill or a drop that then blurs, still splits at the delimiter,
    // and a paste such as "a, ,b" leaves an empty piece: a tag is never empty and never repeated.
    onValueChange: (details) => onChange(tidy(details.value, delimiter)),
    delimiter,
    addOnPaste: true,
    blurBehavior: "add",
    placeholder,
    invalid,
    disabled,
    // A click in the list is not leaving the field: it must not add the half-typed text first.
    onInteractOutside: (event) => {
      const target = event.detail.target;
      if (target instanceof Node && document.getElementById(contentId)?.contains(target)) event.preventDefault();
    },
  });
  const api = tagsInput.connect(service, normalizeProps);

  const typed = api.inputValue.trim().toLowerCase();
  const offered = suggestions.filter((suggestion) => !api.value.includes(suggestion) && suggestion.toLowerCase().includes(typed));
  // A new collection only when what is offered changes, not on every render.
  const offeredKey = offered.join("\n");
  const collection = useMemo(() => combobox.collection({ items: offeredKey === "" ? [] : offeredKey.split("\n") }), [offeredKey]);
  const listService = useMachine(combobox.machine, {
    id: `${machineId}-list`,
    ids: { input: inputId, control: controlId, content: contentId },
    collection,
    // What is typed belongs to the tags; the list only filters by it.
    inputValue: api.inputValue,
    value: [],
    allowCustomValue: true,
    // Enter adds what was typed unless a suggestion was picked with the arrow keys.
    inputBehavior: "none",
    selectionBehavior: "clear",
    openOnClick: true,
    disabled,
    positioning: { placement: "bottom-start", sameWidth: true, strategy: "fixed", gutter: 4 },
    onSelect: ({ itemValue }) => {
      if (itemValue === undefined) return;
      api.addValue(itemValue);
      api.clearInputValue();
    },
  });
  const list = combobox.connect(listService, normalizeProps);
  const showList = suggestions.length > 0;

  return (
    <div {...api.getRootProps()} className={cn("w-full min-w-0", className)}>
      <div
        {...api.getControlProps()}
        className={cn(
          "flex min-h-9 w-full min-w-0 flex-wrap items-center gap-1 rounded-md border border-input bg-background px-1 py-0.5 shadow-xs transition-[color,box-shadow] dark:bg-input/30",
          "data-[focus]:border-ring data-[focus]:ring-[3px] data-[focus]:ring-ring/50",
          "data-[invalid]:border-destructive data-[invalid]:ring-destructive/20 dark:data-[invalid]:ring-destructive/40",
          "data-[disabled]:cursor-not-allowed data-[disabled]:opacity-50",
        )}
      >
        {api.value.map((value, index) => (
          <span key={`${index}-${value}`} {...api.getItemProps({ index, value })} className="flex max-w-full min-w-0 items-center">
            <span
              {...api.getItemPreviewProps({ index, value })}
              title={flagged?.(value) ? flaggedTitle : undefined}
              data-flagged={flagged?.(value) ? "" : undefined}
              className={cn(
                "inline-flex max-w-full min-w-0 items-center gap-0.5 rounded bg-muted py-0.5 pr-0.5 pl-1.5 font-mono text-xs data-[highlighted]:ring-2 data-[highlighted]:ring-ring/50 data-[hidden]:hidden",
                "data-[flagged]:bg-amber-500/15 data-[flagged]:text-amber-800 dark:data-[flagged]:text-amber-300",
              )}
            >
              <span {...api.getItemTextProps({ index, value })} className="min-w-0 break-all">
                {value}
              </span>
              <button
                {...api.getItemDeleteTriggerProps({ index, value })}
                className="shrink-0 rounded-sm p-0.5 text-muted-foreground outline-none hover:bg-background hover:text-foreground disabled:pointer-events-none"
              >
                <X className="size-3" />
              </button>
            </span>
            <input
              {...api.getItemInputProps({ index, value })}
              className="h-6 rounded bg-muted px-1.5 font-mono text-xs outline-none data-[hidden]:hidden"
            />
          </span>
        ))}
        <input
          {...(showList ? mergeProps(api.getInputProps(), list.getInputProps()) : api.getInputProps())}
          aria-label={ariaLabel}
          aria-describedby={describedBy}
          // What is typed matches the tags; the placeholder's style is the console's one, in index.css.
          className="h-7 min-w-32 flex-1 bg-transparent px-2 font-mono text-xs outline-none disabled:cursor-not-allowed"
        />
      </div>
      {showList ? (
        <div {...list.getPositionerProps()} className="z-50">
          <ul
            {...list.getContentProps()}
            // Nothing left to offer for what is typed: the list stays closed rather than empty.
            className={cn(SUGGESTION_LIST, offered.length === 0 && "hidden")}
          >
            {offered.map((suggestion) => (
              <li
                key={suggestion}
                {...list.getItemProps({ item: suggestion })}
                className={SUGGESTION_ITEM}
              >
                {suggestion}
              </li>
            ))}
          </ul>
        </div>
      ) : null}
      <input {...api.getHiddenInputProps()} />
    </div>
  );
}

/** The list of suggestions under a field, and one suggestion in it: shared with `SuggestInput`. */
export const SUGGESTION_LIST = "max-h-60 overflow-y-auto rounded-md border bg-popover p-1 text-popover-foreground shadow-md outline-none";
export const SUGGESTION_ITEM =
  "cursor-default rounded-sm px-2 py-1.5 font-mono text-xs outline-none select-none data-[highlighted]:bg-accent data-[highlighted]:text-accent-foreground";

/** Every value split at the delimiter, trimmed, without empty or repeated ones. */
function tidy(values: string[], delimiter: string | RegExp): string[] {
  const pieces = values.flatMap((value) => value.split(delimiter)).map((value) => value.trim());
  return [...new Set(pieces.filter(Boolean))];
}
