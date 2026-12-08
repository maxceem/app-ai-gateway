import { useState, useSyncExternalStore } from "react";
import { useNavigate } from "react-router-dom";
import { Button } from "@/components/ui/button";
import { Dialog, DialogBody, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { MIGRATE_PATH } from "@/components/migrate-banner";
import { DontUseSplitKeysDialog } from "@/components/split-keys-choice";
import { SplitKeysIllustration } from "@/components/split-keys-illustration";
import { useConsoleSession } from "@/lib/console-session";
import { useSplitKeys } from "@/lib/queries";
import { offeredMigration } from "@/lib/split-keys";

/** Where this browser keeps that the invitation was answered, for one account. */
const answeredKey = (accountId: string) => `agw.migrate-v2-answered.${accountId}`;

function wasAnswered(accountId: string): boolean {
  try {
    return localStorage.getItem(answeredKey(accountId)) !== null;
  } catch {
    // Storage that can't be read (a private window, say): ask, and answering closes it for this visit.
    return false;
  }
}

function rememberAnswer(accountId: string): void {
  try {
    localStorage.setItem(answeredKey(accountId), new Date().toISOString());
  } catch {
    // Not kept: the invitation shows again next time, which is harmless.
  }
}

/** Set while someone asked for the invitation, from the sidebar's "Start migration". */
let requested = false;
const listeners = new Set<() => void>();
function setRequested(next: boolean) {
  requested = next;
  for (const listener of listeners) listener();
}
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => listeners.delete(listener);
};

/**
 * Opens the invitation again, which says how split keys work: the one way in
 * to the migration from the sidebar, so it always starts with the explanation.
 */
export function openMigrateInvite(): void {
  setRequested(true);
}

/**
 * Asks an account that existed before split keys were on by default, and has
 * not started or turned them off, once in this browser, to migrate to V2
 * (split keys): what it gives, and that nothing has to change. "Migrate
 * later", or closing it, is remembered in this browser for the account, and
 * the sidebar's banner stays until split keys are on. "Disable split keys"
 * is remembered by the gateway, and the banner goes too. The banner's
 * "Start migration" opens it again ({@link openMigrateInvite}).
 */
export function MigrateInvite() {
  const { canManage, account } = useConsoleSession();
  const split = useSplitKeys(canManage).data;
  const navigate = useNavigate();
  // Read once per account: closed at once on an answer, whether or not storage keeps it.
  const [answered, setAnswered] = useState<Record<string, boolean>>({});
  // While the "Disable split keys" confirmation is open, it takes this dialog's place; cancelling it comes back.
  const [choosingOff, setChoosingOff] = useState(false);
  const asked = useSyncExternalStore(subscribe, () => requested);
  const asking =
    canManage && split?.mode === "off" && offeredMigration(split) && (asked || !(answered[account.id] ?? wasAnswered(account.id)));

  const answer = (start: boolean) => {
    setRequested(false);
    rememberAnswer(account.id);
    setAnswered((all) => ({ ...all, [account.id]: true }));
    if (start) void navigate(MIGRATE_PATH, { state: { start: true } });
  };

  return (
    <>
    <DontUseSplitKeysDialog open={asking && choosingOff} onOpenChange={setChoosingOff} onDone={() => answer(false)} />
    <Dialog open={asking && !choosingOff} onOpenChange={(next) => !next && answer(false)}>
      <DialogContent className="sm:max-w-3xl">
        <DialogHeader>
          <DialogTitle className="text-xl">Migrate to V2</DialogTitle>
        </DialogHeader>
        <DialogBody className="space-y-6 text-sm sm:text-base">
          <DialogDescription className="text-sm text-muted-foreground sm:text-base">
            V2 of App AI Gateway adds split keys, which make your provider API keys much safer. The key that opens your provider keys is
            split into two halves. One half stays in the gateway, and the other half stays with you, inside your apps. Your
            provider keys can be opened only with both halves, so the gateway can't read them without your half.
          </DialogDescription>
          <SplitKeysIllustration className="rounded-xl bg-muted/50 px-4 py-6 sm:px-6 sm:py-8 sm:text-base" />
          <p className="text-muted-foreground">
            To keep your apps working, you will need to update each app, so that it uses a new key when it calls the
            gateway. You can start the migration now, or later from the sidebar. Your apps keep working either way.
          </p>
        </DialogBody>
        <DialogFooter className="sm:items-center">
          <Button variant="link" className="mr-auto px-0 text-muted-foreground" onClick={() => setChoosingOff(true)}>
            Disable split keys
          </Button>
          <Button size="lg" variant="outline" onClick={() => answer(false)}>
            Migrate later
          </Button>
          <Button size="lg" onClick={() => answer(true)}>
            Start migration
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
    </>
  );
}
