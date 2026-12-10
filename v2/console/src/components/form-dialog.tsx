import type { ReactNode } from "react";
import { PasskeyLabel } from "@/components/passkey-label";
import { AlertCircle, Loader2 } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import {
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import { GuardedButton } from "@/components/guarded-button";
import { ProblemsShown, useShowAllProblems } from "@/components/problem";
import { useConsoleSession } from "@/lib/console-session";

/**
 * The shell every "create a thing" modal in the console shares: a titled
 * dialog whose body is a form, so Enter submits, and whose primary action is
 * guarded for read-only members and shows its own pending state.
 *
 * Creation stays in the modal from the first field to the last confirmation —
 * pages keep a single "New …" button rather than an inline form.
 */
export function FormDialog({
  open,
  onOpenChange,
  title,
  description,
  submitLabel,
  passkey = false,
  pending,
  disabled,
  onSubmit,
  secondaryAction,
  anyRole,
  className,
  error,
  children,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description?: ReactNode;
  submitLabel: string;
  /** The submit asks for your passkey: it shows the passkey icon before its label. */
  passkey?: boolean;
  pending?: boolean;
  disabled?: boolean;
  onSubmit: () => void;
  secondaryAction?: ReactNode;
  /**
   * For a form that changes nothing in the account — a message to support —
   * which a read-only member may send as well.
   */
  anyRole?: boolean;
  className?: string;
  /**
   * Why the last try failed, shown at the top of the dialog until the caller
   * clears it: a toast would go before a long reason is read.
   */
  error?: string | null;
  children: ReactNode;
}) {
  // Enter submits the form, which would bypass the guarded button that is the
  // only visible control a read-only member sees disabled.
  const { readOnly } = useConsoleSession();
  const blocked = (readOnly && !anyRole) || disabled || pending;
  // The dialog's own form: its problems show by the console's one rule (see `Problem`), and every one of them
  // once a submit is tried. Nothing from the page behind it leaks in.
  const problems = useShowAllProblems();
  const Submit = anyRole ? Button : GuardedButton;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) problems.hideAll();
        onOpenChange(next);
      }}
    >
      <DialogContent
        className={className ?? "sm:max-w-md"}
        // Radix points the content at a description id it renders itself, and
        // warns when no description exists to match it. A title and labelled
        // fields are enough for some forms, so the pointer is dropped instead.
        {...(description ? {} : { "aria-describedby": undefined })}
      >
        <form
          // The form, not the content, is the column the regions lay out in:
          // it is the only child DialogContent has.
          className="flex min-h-0 flex-1 flex-col"
          // Credential fields sit in these forms, and a text input beside a
          // password reads to a browser as a sign-in it should autofill.
          autoComplete="off"
          onSubmit={(event) => {
            event.preventDefault();
            problems.showAll();
            if (blocked) return;
            onSubmit();
          }}
        >
          <DialogHeader>
            <DialogTitle className="text-balance">{title}</DialogTitle>
          </DialogHeader>

          <DialogBody className="space-y-4">
            {description ? (
              <DialogDescription className="text-pretty">{description}</DialogDescription>
            ) : null}
            {error ? (
              <Alert variant="destructive">
                <AlertCircle />
                <AlertDescription className="text-pretty">{error}</AlertDescription>
              </Alert>
            ) : null}
            {/* Every field and action is locked while the form saves, so what
                the dialog shows is always what was sent. It spaces the fields
                itself: the body's spacing reaches only its direct children. */}
            <fieldset disabled={pending} className="min-w-0 space-y-4">
              <ProblemsShown all={problems.all}>{children}</ProblemsShown>
            </fieldset>
          </DialogBody>

          <DialogFooter>
            {/* Anything the form offers besides finishing it — a dry run of the
                credential, say. It opens the footer row, so the caller can hold
                it away from Cancel, and it must never submit. */}
            <fieldset disabled={pending} className="contents">
              {secondaryAction}
            </fieldset>
            <Button type="button" variant="outline" onClick={() => onOpenChange(false)}>
              Cancel
            </Button>
            <Submit type="submit" disabled={disabled || pending}>
              {passkey ? (
                <PasskeyLabel pending={pending}>{submitLabel}</PasskeyLabel>
              ) : (
                <>
                  {pending ? <Loader2 className="size-4 animate-spin" /> : null}
                  {submitLabel}
                </>
              )}
            </Submit>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
