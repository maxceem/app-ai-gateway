import { createContext, useContext, useState, type ReactNode } from "react";
import { createPortal } from "react-dom";

const Slot = createContext<HTMLElement | null>(null);

/**
 * The lines under an approval page's card: who is signed in, and, while the
 * card asks for a decision, which account it applies to. The card holds only
 * what to do; these say who does it and where.
 *
 * `lines` are the page's own; a step inside the card adds its line with
 * `UnderCard`, which lands right after them.
 */
export function CardWithLines({ card, lines }: { card: ReactNode; lines: ReactNode }) {
  const [slot, setSlot] = useState<HTMLElement | null>(null);
  return (
    <Slot.Provider value={slot}>
      {card}
      <div className="space-y-1 px-1">
        {lines}
        <div ref={setSlot} className="empty:hidden" />
      </div>
    </Slot.Provider>
  );
}

/** Puts a line under the card, from a step drawn inside it. */
export function UnderCard({ children }: { children: ReactNode }) {
  const slot = useContext(Slot);
  return slot ? createPortal(children, slot) : null;
}
