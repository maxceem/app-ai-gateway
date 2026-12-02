import { createContext, useContext, type ReactNode } from "react";
import { createPortal } from "react-dom";

/**
 * Where an app's section puts the action that creates its rows: beside the
 * section's title, as v1's app page did.
 *
 * The app page heads every section, so a section with such an action hands it
 * up through this slot instead of drawing a header of its own. `undefined`
 * means no page offers a slot (a section rendered on its own, as in a test),
 * and the action is drawn in place. `null` means the page's slot is not
 * mounted yet, and the action waits for it.
 */
const PageActionSlot = createContext<HTMLElement | null | undefined>(undefined);

export const PageActionProvider = PageActionSlot.Provider;

export function PageAction({ children }: { children: ReactNode }) {
  const slot = useContext(PageActionSlot);
  if (slot === undefined) return <>{children}</>;
  if (slot === null) return null;
  return createPortal(children, slot);
}
