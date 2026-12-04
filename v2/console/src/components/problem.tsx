import { createContext, useCallback, useContext, useState, type ComponentProps, type FocusEvent, type ReactNode } from "react";

/*
 * When the console says what is wrong with a form. One rule for every form:
 *
 * - a field's problem shows once the person has left that field, or the group
 *   of fields it belongs to, such as a row (`ProblemArea`; every `Field` is one);
 * - every problem shows once they try to save (`ProblemsShown`);
 * - so a field they have not been to yet, such as a row just added, never
 *   starts out red. A problem they fix goes away at once.
 *
 * `Problem` says it, and the shared inputs turn red (`aria-invalid`) only when
 * it shows. Forms work out their problems as before and need no rule of their own.
 */

/** Whether the form's every problem shows: after a try to save. */
const AllShown = createContext(false);
/** Whether the area around a field was left; null outside any area, where problems show at once. */
const AreaLeft = createContext<boolean | null>(null);

/** Shows every problem in a form, once the person has tried to save it. */
export function ProblemsShown({ all, children }: { all: boolean; children: ReactNode }) {
  return <AllShown.Provider value={all}>{children}</AllShown.Provider>;
}

/** A form's "show every problem" switch: on when a save is tried, off again when the form is saved or discarded. */
export function useShowAllProblems() {
  const [all, setAll] = useState(false);
  const showAll = useCallback(() => setAll(true), []);
  const hideAll = useCallback(() => setAll(false), []);
  return { all, showAll, hideAll };
}

/** Whether a problem at this place in a form shows now. */
export function useProblemShown(): boolean {
  const all = useContext(AllShown);
  const left = useContext(AreaLeft);
  return all || left !== false;
}

/** Whether focus moved out of the area. Going into a select's or a menu's list, which opens elsewhere on the page, is not leaving. */
function leftArea(event: FocusEvent<HTMLElement>): boolean {
  const next = event.relatedTarget;
  if (!(next instanceof Node)) return true;
  if (event.currentTarget.contains(next)) return false;
  return !(next instanceof Element && next.closest("[data-radix-popper-content-wrapper], [role=listbox], [role=menu]"));
}

/** A field or a group of fields, such as a row, whose problems show once the person has left it. */
export function ProblemArea({ onBlur, children, ...props }: ComponentProps<"div">) {
  const [left, setLeft] = useState(false);
  return (
    <AreaLeft.Provider value={left}>
      <div
        {...props}
        onBlur={(event) => {
          onBlur?.(event);
          if (!left && leftArea(event)) setLeft(true);
        }}
      >
        {children}
      </div>
    </AreaLeft.Provider>
  );
}

/** What is wrong with a field, said under it: nothing when nothing is wrong, or before it shows (see above). */
export function Problem({ children, className }: { children: string | null | undefined; className?: string }) {
  const shown = useProblemShown();
  return children && shown ? (
    <p role="alert" className={className ?? "text-xs text-destructive"}>
      {children}
    </p>
  ) : null;
}
