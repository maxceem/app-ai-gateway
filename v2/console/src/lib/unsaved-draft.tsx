import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";

/**
 * Whether the page being read holds unsaved changes, for the sidebar to say
 * beside the app's name (v1's `unsaved-draft`). Each part of the page with a
 * draft reports it; the rail reads whether any does. Without a provider, as
 * in a test that renders a page on its own, reporting does nothing.
 */
const UnsavedDraft = createContext<{ unsaved: boolean; report: (change: 1 | -1) => void }>({
  unsaved: false,
  report: () => {},
});

export function UnsavedDraftProvider({ children }: { children: ReactNode }) {
  // A count, not a flag: two drafts on one page each report, and one saved leaves the other.
  const [count, setCount] = useState(0);
  const report = useCallback((change: 1 | -1) => setCount((current) => current + change), []);
  const value = useMemo(() => ({ unsaved: count > 0, report }), [count, report]);
  return <UnsavedDraft.Provider value={value}>{children}</UnsavedDraft.Provider>;
}

export const useUnsavedDraft = () => useContext(UnsavedDraft).unsaved;

/** Reports a draft's state for as long as the part of the page holding it is open. */
export function useReportUnsaved(dirty: boolean) {
  const { report } = useContext(UnsavedDraft);
  useEffect(() => {
    if (!dirty) return;
    report(1);
    return () => report(-1);
  }, [dirty, report]);
}
