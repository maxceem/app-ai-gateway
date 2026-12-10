import { useState, type ReactNode } from "react";
import { AlertCircle } from "lucide-react";
import { Alert, AlertDescription } from "@/components/ui/alert";
import { PasskeyLabel } from "@/components/passkey-label";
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

export function ConfirmDialog({
  open,
  onOpenChange,
  title,
  description,
  confirmLabel = "Confirm",
  confirmWord,
  destructive,
  pending,
  passkey = false,
  error,
  onConfirm,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  title: string;
  description: ReactNode;
  confirmLabel?: string;
  /** When set, the action stays disabled until the user retypes this value. */
  confirmWord?: string;
  destructive?: boolean;
  pending?: boolean;
  /** The confirm asks for your passkey: it shows the passkey icon before its label. */
  passkey?: boolean;
  /** Why the last try failed, shown in the dialog, which stays open: a toast would go before a long reason is read. */
  error?: string | null;
  onConfirm: () => void;
}) {
  const [typed, setTyped] = useState("");
  const ready = !confirmWord || typed === confirmWord;

  return (
    <Dialog
      open={open}
      onOpenChange={(next) => {
        if (!next) setTyped("");
        onOpenChange(next);
      }}
    >
      <DialogContent className="sm:max-w-md">
        <DialogHeader>
          <DialogTitle>{title}</DialogTitle>
        </DialogHeader>
        <DialogBody className="space-y-4">
          <DialogDescription asChild>
            <div className="space-y-2 text-sm text-muted-foreground">{description}</div>
          </DialogDescription>
          {error ? (
            <Alert variant="destructive">
              <AlertCircle />
              <AlertDescription className="text-pretty">{error}</AlertDescription>
            </Alert>
          ) : null}
          {confirmWord ? (
            <div className="space-y-2">
              <Label htmlFor="confirm-word" className="text-xs">
                Type <span className="font-mono text-foreground">{confirmWord}</span> to continue
              </Label>
              <Input
                id="confirm-word"
                value={typed}
                autoComplete="off"
                className="font-mono"
                onChange={(event) => setTyped(event.target.value)}
              />
            </div>
          ) : null}
        </DialogBody>
        <DialogFooter>
          <Button variant="outline" onClick={() => onOpenChange(false)}>
            Cancel
          </Button>
          <Button
            variant={destructive ? "destructive" : "default"}
            disabled={!ready || pending}
            onClick={onConfirm}
          >
            {passkey ? <PasskeyLabel pending={pending}>{confirmLabel}</PasskeyLabel> : confirmLabel}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
