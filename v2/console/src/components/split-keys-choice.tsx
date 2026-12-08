import { useState } from "react";
import { AlertTriangle, ShieldOff } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { toast } from "sonner";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { useConsoleSession } from "@/lib/console-session";
import { useTurnOffSplitKeys } from "@/lib/queries";
import { cn } from "@/lib/utils";
import { firstPasskeyNeeded, PasskeyToConfirm, type FirstPasskey, type SplitKeys } from "@/lib/split-keys";

const messageOf = (error: unknown, fallback: string) => (error instanceof Error && error.message ? error.message : fallback);

/**
 * The confirmation before someone chooses not to use split keys, for an
 * account that never set them up: from the "Migrate to V2" invitation,
 * Settings, or a first key or share in a browser that can't make passkeys.
 * Turning off is remembered, so the console stops offering split keys.
 */
export function DontUseSplitKeysDialog({ open, onOpenChange, onDone }: { open: boolean; onOpenChange: (open: boolean) => void; onDone?: () => void }) {
  const turnOff = useTurnOffSplitKeys();
  const confirm = async () => {
    try {
      await turnOff.mutateAsync({});
      onOpenChange(false);
      toast.success("Split keys are off. You can turn them on in Settings at any time.");
      onDone?.();
    } catch (error) {
      toast.error(messageOf(error, "Could not turn split keys off"));
    }
  };
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={onOpenChange}
      title="Disable split keys?"
      description={<LessSafe />}
      confirmLabel="Disable split keys"
      destructive
      pending={turnOff.isPending}
      onConfirm={() => void confirm()}
    />
  );
}

/**
 * Why turning split keys off is not recommended, said the same way wherever
 * someone can do it: what changes first, then the warning, last in the dialog.
 */
export function LessSafe() {
  return (
    <>
      <p className="flex gap-2 font-medium text-foreground">
        <AlertTriangle aria-hidden className="mt-0.5 size-4 shrink-0 text-amber-600 dark:text-amber-400" />
        <span>
          This is less safe, and we strongly recommend against it. With split keys, the key that opens your provider keys
          is split in two halves: one stays in the gateway, and the other stays with you and your apps. Neither half opens
          your provider keys alone, which keeps them much safer. Do this only if you really can't use a passkey.
        </span>
      </p>
    </>
  );
}

/**
 * Split keys disabled on purpose: the same warning on the "Migrate to split
 * keys" page and in Settings, in the words the "Disable split keys?"
 * confirmation used.
 */
export function SplitKeysDisabled({ className }: { className?: string }) {
  return (
    <Alert className={cn("border-destructive/30 bg-destructive/5 [&>svg]:text-destructive", className)}>
      <ShieldOff />
      <AlertTitle className="text-destructive">Split keys are disabled</AlertTitle>
      <AlertDescription>
        <p>
          With split keys, your provider keys can be opened only together with a key that you hold, which keeps them much
          safer. You can enable them at any time.
        </p>
      </AlertDescription>
    </Alert>
  );
}

/**
 * The first passkey, for a dialog that makes an app key or an iOS share:
 * while the account has split keys on by default and has not set them up,
 * the dialog makes the passkey first, in the same click. `first` goes with
 * the action; `caught` keeps a passkey to confirm for the next click.
 */
export function useFirstPasskey(split: SplitKeys | undefined) {
  const { session, account } = useConsoleSession();
  const [confirm, setConfirm] = useState<string | null>(null);
  const needed = firstPasskeyNeeded(split);
  const person = session.user.email ?? session.user.name;
  const first: FirstPasskey | null = needed ? { person: { name: `${person} (${account.name})`, displayName: account.name }, confirm } : null;
  return {
    needed,
    first,
    confirming: needed && confirm !== null,
    /** True when the error only asks to confirm the new passkey: the dialog then waits for that click. */
    caught: (error: unknown) => {
      if (!(error instanceof PasskeyToConfirm)) return false;
      setConfirm(error.credentialId);
      return true;
    },
    done: () => setConfirm(null),
  };
}

/** What a first key or share dialog says before it makes the passkey, with the way out for someone who can't use one. */
export function FirstPasskeyNote({ confirming, onDontUse }: { confirming: boolean; onDontUse: () => void }) {
  if (confirming) {
    return <p className="text-sm text-muted-foreground">The passkey was made. Confirm with the same passkey to go on.</p>;
  }
  return (
    <div className="space-y-2 rounded-lg border border-emerald-500/30 bg-emerald-500/5 p-3 text-sm">
      <p className="font-medium">First, your browser asks you to make a passkey</p>
      <p className="text-muted-foreground">
        It protects your keys: your provider keys open only together with a key you hold, so not even the gateway can
        read them. The passkey unlocks your keys in this console. It isn't a way to sign in.
      </p>
      <p className="text-xs text-muted-foreground">
        Can't use a passkey?{" "}
        <button type="button" className="underline underline-offset-4 hover:text-foreground" onClick={onDontUse}>
          Disable split keys
        </button>
      </p>
    </div>
  );
}

/** For an account whose split keys aren't set up yet, in a browser that can't make passkeys: the way out. */
export function UnsupportedWayOut({ onDontUse }: { onDontUse: () => void }) {
  return (
    <p className="mt-2">
      Or{" "}
      <button type="button" className="font-medium underline underline-offset-4" onClick={onDontUse}>
        disable split keys
      </button>
      , which is less safe.
    </p>
  );
}
