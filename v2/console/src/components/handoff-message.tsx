import type { ReactNode } from "react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";

/*
 * How the handoff pages tell a person what happened, in one of three ways
 * only, so no page picks its own:
 *
 * - `HandoffDone`: it ended the way the person chose. Approved, declined,
 *   already done, key saved. A plain box.
 * - `HandoffFailed`: something stopped them, whatever the reason. A broken,
 *   unknown or used link, an expired request, no permission, a failed lookup.
 *   A red box.
 * - `FormError`: an action or a typed value failed, and the form stays for
 *   another try. A red line under the form.
 */

export function HandoffDone({ title, children }: { title: ReactNode; children: ReactNode }) {
  return (
    <Alert role="status">
      <AlertTitle>{title}</AlertTitle>
      <AlertDescription>{children}</AlertDescription>
    </Alert>
  );
}

export function HandoffFailed({ title, children }: { title: ReactNode; children: ReactNode }) {
  return (
    <Alert variant="destructive" role="alert">
      <AlertTitle>{title}</AlertTitle>
      <AlertDescription>{children}</AlertDescription>
    </Alert>
  );
}

export function FormError({ children }: { children: ReactNode }) {
  return (
    <p role="alert" className="text-sm text-destructive">
      {children}
    </p>
  );
}

type Words = readonly [title: string, text: string];

/**
 * A request already answered, or past its time: approved and declined are
 * how the person chose to end it, so a plain box; expired (or withdrawn)
 * stopped them, so a red one. Each page gives its own words.
 */
export function HandoffSettled({
  state,
  completed,
  denied,
  expired,
}: {
  state: string;
  completed: Words;
  denied: Words;
  expired: Words;
}) {
  if (state === "completed") return <HandoffDone title={completed[0]}>{completed[1]}</HandoffDone>;
  if (state === "denied") return <HandoffDone title={denied[0]}>{denied[1]}</HandoffDone>;
  return <HandoffFailed title={expired[0]}>{expired[1]}</HandoffFailed>;
}
