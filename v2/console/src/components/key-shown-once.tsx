import { useState, type ReactNode } from "react";
import { Check, Copy } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";

/**
 * A credential's value with its Copy button. The value stays on screen, so a
 * failed copy can still be done by hand. Shared by the console's reveal dialog
 * and the handoff pages, so a new key looks the same wherever it is shown.
 */
export function CopySecret({ label, secret, footnote }: { label: string; secret: string; footnote?: ReactNode }) {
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
  return (
    <div className="space-y-2">
      <Label htmlFor="revealed-secret">{label}</Label>
      <div className="flex gap-2">
        <Input id="revealed-secret" value={secret} readOnly className="font-mono text-xs" onFocus={(event) => event.currentTarget.select()} />
        <Button type="button" variant="outline" className="min-w-24" onClick={() => void copy()}>
          {copied ? <Check className="size-4" /> : <Copy className="size-4" />}
          {copied ? "Copied" : "Copy"}
        </Button>
      </div>
      {footnote ? <p className="text-xs text-muted-foreground">{footnote}</p> : null}
    </div>
  );
}

/**
 * A new key, shown once inside a handoff page's card: what to do with it, the
 * key to copy, and the button that says it is saved. The same words as the
 * console's reveal dialog (`PUBLISHABLE_KEY_NOTE`, `SECRET_KEY_NOTE`).
 */
export function KeyShownOnce({ note, label, secret, onSaved }: { note: ReactNode; label: string; secret: string; onSaved: () => void }) {
  return (
    <div className="space-y-4">
      <div className="space-y-2 text-sm text-pretty text-muted-foreground">{note}</div>
      <CopySecret label={label} secret={secret} />
      <Button className="w-full" onClick={onSaved}>
        I’ve saved this key
      </Button>
    </div>
  );
}
