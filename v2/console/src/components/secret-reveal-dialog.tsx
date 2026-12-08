import { useState, useSyncExternalStore, type ReactNode } from "react";
import { Check, Copy } from "lucide-react";
import { toast } from "sonner";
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
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

/**
 * What a new credential's dialog shows. `onAcknowledge` runs once the person
 * says they saved it, for the flow to drop its own copy, such as a mutation's
 * cached result.
 */
export interface SecretReveal {
  title: string;
  description: ReactNode;
  label: string;
  secret: string;
  acknowledgeLabel?: string;
  footnote?: ReactNode;
  onAcknowledge?: () => void;
}

// The credentials waiting to be shown, oldest first. They live here, not in
// the component that made them: that component may be gone by the time the
// key arrives, for example when the progress read again hides its button,
// and the key would be lost with it.
let waiting: readonly { id: number; reveal: SecretReveal }[] = [];
let lastId = 0;
const listeners = new Set<() => void>();
const changed = (next: typeof waiting) => {
  waiting = next;
  for (const listener of listeners) listener();
};
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

/**
 * Shows a new credential, once, in the console's one reveal dialog
 * ({@link SecretReveals}). Use it for every credential whose plaintext the
 * console sees only once: it stays on screen until the person acknowledges
 * it, whatever happens to the page that made it.
 */
export function revealSecret(reveal: SecretReveal): void {
  lastId += 1;
  changed([...waiting, { id: lastId, reveal }]);
}

/**
 * What a new publishable key's dialog says, wherever it is made. It is made in
 * the browser, because it holds the account's half of the key that opens the
 * provider keys.
 */
export const PUBLISHABLE_KEY_NOTE = (
  <>
    <p>This is a publishable key, so it is safe to include in your iOS app.</p>
    <p>
      It holds your half of the key that opens your provider keys. That is why it was made here, in your browser, and the gateway
      never saw it.
    </p>
    <p className="font-medium text-foreground">This is the only time it is shown, so save it now.</p>
    <p>
      Pass it to the SDK as <span className="font-mono">publishableKey</span>.
    </p>
  </>
);

/** Forgets every waiting credential. For tests, between tests. */
export function clearSecretReveals(): void {
  changed([]);
}

/** The console's one reveal dialog, mounted once at its root. It shows waiting credentials one at a time. */
export function SecretReveals() {
  const current = useSyncExternalStore(subscribe, () => waiting[0]);
  if (current === undefined) return null;
  const { onAcknowledge, ...shown } = current.reveal;
  return (
    <SecretRevealDialog
      // A new key gets a fresh dialog: no "Copied" left from the one before.
      key={current.id}
      open
      {...shown}
      onAcknowledge={() => {
        changed(waiting.filter((entry) => entry !== current));
        onAcknowledge?.();
      }}
    />
  );
}

/**
 * The last step of a creation flow that mints a credential. Show one with
 * {@link revealSecret}, not by mounting this dialog in the flow.
 *
 * The plaintext exists only in the response that opened this dialog, so it
 * closes on the acknowledgement alone: Escape and outside clicks are ignored,
 * and a copy failure stays recoverable because the value is still on screen.
 */
export function SecretRevealDialog({
  open,
  title,
  description,
  label,
  secret,
  acknowledgeLabel = "I’ve saved this key",
  footnote,
  onAcknowledge,
}: {
  open: boolean;
  title: string;
  description: ReactNode;
  label: string;
  secret: string;
  acknowledgeLabel?: string;
  footnote?: ReactNode;
  onAcknowledge: () => void;
}) {
  const [copied, setCopied] = useState(false);

  const copy = async () => {
    try {
      await navigator.clipboard.writeText(secret);
      setCopied(true);
      toast.success("Copied to clipboard");
    } catch {
      toast.error("Could not copy. Select the value and copy it manually.");
    }
  };

  const acknowledge = () => {
    setCopied(false);
    onAcknowledge();
  };

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) acknowledge();
      }}
    >
      <DialogContent
        showCloseButton={false}
        className="sm:max-w-lg"
        onEscapeKeyDown={(event) => event.preventDefault()}
      >
        <DialogHeader>
          <DialogTitle className="text-balance">{title}</DialogTitle>
        </DialogHeader>

        <DialogBody className="space-y-4">
          {/* A block, so a description may hold paragraphs. */}
          <DialogDescription asChild>
            <div className="space-y-2 text-pretty">{description}</div>
          </DialogDescription>
          <div className="space-y-2">
            <Label htmlFor="revealed-secret">{label}</Label>
            <div className="flex gap-2">
              <Input
                id="revealed-secret"
                value={secret}
                readOnly
                className="font-mono text-xs"
                onFocus={(event) => event.currentTarget.select()}
              />
              <Button
                type="button"
                variant="outline"
                className="min-w-24"
                onClick={() => void copy()}
              >
                {copied ? <Check className="size-4" /> : <Copy className="size-4" />}
                {copied ? "Copied" : "Copy"}
              </Button>
            </div>
            {footnote ? <p className="text-xs text-muted-foreground">{footnote}</p> : null}
          </div>
        </DialogBody>

        <DialogFooter>
          <Button onClick={acknowledge}>
            {acknowledgeLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
