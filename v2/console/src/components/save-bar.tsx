import { Loader2 } from "lucide-react";
import { Button } from "@/components/ui/button";
import { GuardedButton } from "@/components/guarded-button";

/**
 * v1's bar along the foot of an app's page: shown only while the open
 * section has unsaved changes, with the way to discard them or save them.
 * Each section saves its own part of the app, so each draws its own bar.
 * `reason` says why the changes cannot be saved at all, such as a newer
 * version of the app. `invalid` changes have problems: Save then shows every
 * one of them, through `onShowProblems`, instead of saving (see `Problem`).
 */
export function SaveBar({
  dirty,
  pending,
  name,
  disabled,
  reason,
  invalid = false,
  onShowProblems,
  onSave,
  onDiscard,
}: {
  dirty: boolean;
  pending: boolean;
  /** The app's name, as the bar says whose changes these are. */
  name: string;
  disabled?: boolean;
  reason?: string | undefined;
  invalid?: boolean;
  onShowProblems?: () => void;
  onSave: () => void;
  onDiscard: () => void;
}) {
  // Kept up while a save runs, so the save's answer is seen where it was asked for.
  if (!dirty && !pending) return null;
  return (
    <div className="fixed inset-x-0 bottom-0 z-40 border-t-2 border-amber-500 bg-amber-50/95 backdrop-blur dark:bg-amber-950/70">
      <div className="mx-auto flex max-w-7xl items-center gap-3 px-4 py-4 sm:px-6">
        <span className="text-sm font-medium">
          Unsaved changes to <span className="font-semibold">{name}</span>
        </span>
        <div className="ml-auto flex gap-2">
          <Button type="button" variant="outline" size="sm" onClick={onDiscard} disabled={pending}>
            Discard
          </Button>
          <GuardedButton size="sm" reason={reason} onClick={invalid ? onShowProblems : onSave} disabled={disabled || pending}>
            {pending ? <Loader2 className="size-4 animate-spin" /> : null}
            Save changes
          </GuardedButton>
        </div>
      </div>
    </div>
  );
}
