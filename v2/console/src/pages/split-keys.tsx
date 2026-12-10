import { useRef, useState, type ReactNode } from "react";
import { Link, useNavigate } from "react-router-dom";
import { AlertCircle, Check, Clock } from "lucide-react";
import { toast } from "sonner";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { FormDialog } from "@/components/form-dialog";
import { GuardedButton } from "@/components/guarded-button";
import { PasskeyIcon } from "@/components/passkey-label";
import { RelativeTime } from "@/components/relative-time";
import { DontUseSplitKeysDialog, LessSafe } from "@/components/split-keys-choice";
import { SplitKeysIllustration } from "@/components/split-keys-illustration";
import { useConsoleSession } from "@/lib/console-session";
import { cn } from "@/lib/utils";
import type { OperationResponse } from "@contracts/catalog";
import {
  useAddPasskey,
  usePlanRotation,
  useReadSplitKeys,
  useRemovePasskey,
  useRotateSplitKeyRoot,
  useSplitKeys,
  useSplitKeysSupport,
  useTurnOffSplitKeys,
  useTurnOnSplitKeys,
  type NewPasskey,
} from "@/lib/queries";
import {
  createPasskey,
  evaluatePasskey,
  passkeyPublicKey,
  UNSUPPORTED_BROWSER,
  type RotationPlan,
  type SplitKeyCredential,
  type SplitKeyMode,
  type SplitKeys,
} from "@/lib/split-keys";


/** A secondary red button, for an action that removes things: turning split keys off, rotating the root. */
const DANGER_OUTLINE =
  "border-destructive/40 text-destructive hover:bg-destructive/10 hover:text-destructive dark:border-destructive/50 dark:hover:bg-destructive/20";

/** An error's own message: the server's refusals (`409`, `403 session_required`) are written to be shown as they are. */
export const messageOf = (error: unknown, fallback: string) => (error instanceof Error && error.message ? error.message : fallback);

/**
 * Split keys for the account (plan step 8j): while they are off, the way to
 * the "Migrate to split keys" page, which explains them and makes the first
 * passkey; a link back to it while preparing (where they are turned on,
 * `./split-keys-setup.tsx`), and turning them off; more passkeys,
 * and rotating the root (phase 5). Signing in does not change: the passkey
 * only unlocks keys in this console.
 */
export function SplitKeysSection() {
  const split = useSplitKeys();
  // What the last rotation left to do, kept here so it outlives the new state the rotation brings.
  const [rotated, setRotated] = useState<Rotated | null>(null);

  if (split.isPending) return <Skeleton className="h-40 w-full" />;
  if (split.isError) {
    return (
      <Alert variant="destructive">
        <AlertCircle />
        <AlertTitle>Could not load split keys</AlertTitle>
        <AlertDescription>{messageOf(split.error, "Reload to try again.")}</AlertDescription>
      </Alert>
    );
  }
  const data = split.data;

  return (
    <div className="space-y-6">
      <SplitKeysIllustration className="rounded-xl bg-muted/50 px-4 py-6 sm:px-6" />
      <Card>
        <CardContent className="space-y-6 text-sm">
          {data.mode === "off" && data.on_by_default === true ? <NotSetUp /> : null}
          {data.mode === "off" && data.on_by_default !== true ? (
            <>
              <Row>
                {data.turned_off_at !== undefined ? (
                  <Status title="Split keys are disabled" detail="Your provider keys are much safer with split keys. You can enable them at any time." />
                ) : (
                  <Status title="Split keys are off" detail="Your apps keep working as they are. Enable split keys when you're ready to migrate." />
                )}
                <Button size="sm" className="shrink-0" asChild>
                  <Link to={SETUP_PATH}>Enable split keys</Link>
                </Button>
              </Row>
              {data.turned_off_at === undefined ? <DontUse /> : null}
            </>
          ) : null}
          {data.mode === "migrating" ? <PreparingNotice /> : null}
          {data.mode !== "off" ? <Passkeys key={`passkeys:${data.mode}`} split={data} /> : null}
          {rotated !== null ? <RotationDone rotated={rotated} onDismiss={() => setRotated(null)} /> : null}
          {/* Keyed by the mode and the root: a change unmounts a rotation built on the old state at once. */}
          {data.mode === "on" ? <Rotate key={`rotate:${data.root_public_key ?? ""}`} split={data} onRotated={setRotated} /> : null}
          {/* Keyed by the mode: a change unmounts an open confirmation at once, so its button can never act under the new mode. */}
          {data.mode !== "off" ? <TurnOff key={`turn-off:${data.mode}`} split={data} /> : null}
        </CardContent>
      </Card>
    </div>
  );
}

function Section({ title, icon, children }: { title: string; icon?: ReactNode; children: ReactNode }) {
  return (
    <section className="space-y-2">
      <h2 className="flex items-center gap-2 text-sm font-medium">
        {icon}
        {title}
      </h2>
      {children}
    </section>
  );
}

/** Split keys on by default, not set up yet: on, as for every new account, and the rare way out. */
function NotSetUp() {
  return (
    <>
      <Status
        icon={<Check className="size-4 text-primary" />}
        title="Split keys are on"
        detail="Your passkey is made when you create your first key."
      />
      <DontUse />
    </>
  );
}

/** "Disable split keys", for an account that never set them up, behind its warning. */
function DontUse() {
  const [open, setOpen] = useState(false);
  return (
    <Row separated>
      <Status title="Can't use a passkey?" detail="Split keys need one. Without a passkey, disable split keys. You can enable them later." />
      <GuardedButton size="sm" variant="outline" wrapperClassName="shrink-0" onClick={() => setOpen(true)}>
        Disable split keys
      </GuardedButton>
      <DontUseSplitKeysDialog open={open} onOpenChange={setOpen} />
    </Row>
  );
}

/** A status or an action on the left and its button on the right, the shape every split keys setting uses. */
function Row({ separated = false, children }: { separated?: boolean; children: ReactNode }) {
  return (
    <div className={cn("flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between", separated && "border-t pt-4")}>
      {children}
    </div>
  );
}

/** While the account prepares: what that means, and the way to the setup page, where split keys are turned on. */
function PreparingNotice() {
  return (
    <div className="space-y-3">
      <p className="text-muted-foreground">
        You are preparing for split keys. They don't protect your provider keys yet, and every key keeps working. Replace
        your apps' keys on the "Migrate to split keys" page, then turn split keys on there.
      </p>
      <Button size="sm" asChild>
        <Link to={SETUP_PATH}>Continue the migration</Link>
      </Button>
    </div>
  );
}

/** The setup page, where an account preparing for split keys replaces its apps' keys and turns split keys on. */
export const SETUP_PATH = "/split-keys";

// ---------------------------------------------------------------------------
// Preparing: the first passkey, and the account's root

export function TurnOn({
  split,
  unconfirmed,
  setUnconfirmed,
  label = "Prepare split keys",
  defaultOpen = false,
}: {
  split: SplitKeys;
  /** The button's text. */
  label?: string;
  /** Opens the dialog at once: the person already chose to start. */
  defaultOpen?: boolean;
  /** A passkey made here but not yet sent: when the authenticator gives its key only on use, or when turning on failed. */
  unconfirmed: string | null;
  setUnconfirmed: (credentialId: string | null) => void;
}) {
  const { session, account } = useConsoleSession();
  const supported = useSplitKeysSupport(true);
  const turnOn = useTurnOnSplitKeys();
  const navigate = useNavigate();
  const [open, setOpen] = useState(defaultOpen);
  const [working, setWorking] = useState(false);
  const [failure, setFailure] = useState<string | null>(null);

  const finish = async (credentialId: string, prf: Uint8Array) => {
    let publicKey: string;
    try {
      publicKey = await passkeyPublicKey(prf);
    } finally {
      prf.fill(0);
    }
    // One passkey until more come in a later step, so its name is fixed.
    await turnOn.mutateAsync({ passkey: { credential_id: credentialId, name: "Passkey", public_key: publicKey } });
    setOpen(false);
    setUnconfirmed(null);
    toast.success("You are preparing for split keys. Replace your apps' keys, then turn split keys on.");
    navigate(SETUP_PATH);
  };

  const run = async (step: () => Promise<void>) => {
    setWorking(true);
    setFailure(null);
    try {
      await step();
    } catch (error) {
      setFailure(messageOf(error, "Could not start preparing for split keys"));
    } finally {
      setWorking(false);
    }
  };

  const submit = () =>
    run(async () => {
      const person = session.user.email ?? session.user.name;
      const made = await createPasskey(split.prf_salt, { name: `${person} (${account.name})`, displayName: `${account.name}` });
      setUnconfirmed(made.credentialId);
      if (made.prf !== null) await finish(made.credentialId, made.prf);
    });

  const confirm = () =>
    run(async () => {
      const used = await evaluatePasskey(split.prf_salt, [unconfirmed!]);
      await finish(used.credentialId, used.prf);
    });

  return (
    <div className="space-y-4">
      {supported === false ? (
        <Alert variant="destructive">
          <AlertCircle />
          <AlertTitle>A supported browser is needed</AlertTitle>
          <AlertDescription>{UNSUPPORTED_BROWSER}</AlertDescription>
        </Alert>
      ) : null}
      <GuardedButton size="sm" disabled={supported !== true} onClick={() => setOpen(true)}>
        {label}
      </GuardedButton>

      <FormDialog
        // Opened at once only in a browser that can use split keys; elsewhere the warning above says why.
        open={open && supported === true}
        onOpenChange={(next) => {
          setOpen(next);
          setFailure(null);
        }}
        title="Make a passkey"
        error={failure}
        submitLabel={unconfirmed === null ? "Make a passkey" : "Confirm with the passkey"}
        passkey
        pending={working}
        className="sm:max-w-lg"
        onSubmit={() => void (unconfirmed === null ? submit() : confirm())}
      >
        {unconfirmed === null ? (
          // The rest (what changes, what comes next) is in the three steps on the page behind this dialog.
          <p className="text-sm text-muted-foreground">
            Your browser will ask you to make a passkey. It will be used to encrypt your provider keys. It isn't a way to sign in.
          </p>
        ) : (
          <p className="text-sm text-muted-foreground">
            The passkey was made. Confirm with the same passkey to start preparing.
          </p>
        )}
      </FormDialog>
    </div>
  );
}

// ---------------------------------------------------------------------------
// Turning off

/** A row's title and line under it, beside its button: where split keys stand, or what an action does. */
function Status({ icon, title, detail }: { icon?: ReactNode; title: string; detail: string }) {
  return (
    <div>
      <h2 className="flex items-center gap-1.5 font-medium">
        {title}
        {icon ? <span aria-hidden>{icon}</span> : null}
      </h2>
      <p className="text-muted-foreground">{detail}</p>
    </div>
  );
}

function TurnOff({ split }: { split: SplitKeys }) {
  const turnOff = useTurnOffSplitKeys();
  // The confirmation is for the mode it was opened in: if the mode changes meanwhile (another tab
  // finishes the move), it closes, and the person opens the new one themselves.
  const [openedFor, setOpenedFor] = useState<SplitKeyMode | null>(null);
  const open = openedFor !== null && openedFor === split.mode;
  const setOpen = (next: boolean) => setOpenedFor(next ? split.mode : null);
  const finished = split.mode === "on";

  const confirm = async () => {
    try {
      await turnOff.mutateAsync(finished ? { remove_provider_keys: true } : {});
      setOpen(false);
      toast.success(finished ? "Split keys are off. Enter your provider keys again on the Providers page." : "Split keys are off.");
    } catch (error) {
      toast.error(messageOf(error, "Could not turn split keys off"));
    }
  };

  return (
    <div className="flex flex-col gap-3 border-t pt-4 sm:flex-row sm:items-center sm:justify-between">
      {finished ? (
        <Status
          icon={<Check className="size-4 text-primary" />}
          title="Split keys are on"
          detail="Your provider keys open only together with a key you hold."
        />
      ) : (
        <Status
          icon={<Clock className="size-4 text-amber-600 dark:text-amber-400" />}
          title="Split keys are being set up"
          detail="They don't protect your provider keys until you finish the migration."
        />
      )}
      <GuardedButton
        size="sm"
        variant="outline"
        className={DANGER_OUTLINE}
        onClick={() => setOpen(true)}
      >
        Turn off split keys
      </GuardedButton>
      <ConfirmDialog
        open={open}
        onOpenChange={setOpen}
        title="Turn off split keys"
        description={
          finished ? (
            <>
              <p>When you turn split keys off:</p>
              <ul className="list-disc space-y-1 pl-5">
                <li>All your stored provider keys and Cloudflare tokens are deleted.</li>
                <li className="font-medium text-foreground">
                  Your apps stop working until you enter every provider key again on the{" "}
                  <Link className="underline underline-offset-4" to="/providers">
                    Providers
                  </Link>{" "}
                  page.
                </li>
                <li>Your passkeys are deleted.</li>
                <li>Your apps' keys keep working, so you don't need to update your apps.</li>
              </ul>
              <LessSafe />
            </>
          ) : (
            <>
              <WhileStopping />
              <LessSafe />
            </>
          )
        }
        confirmLabel={finished ? "Remove provider keys and turn off" : "Turn off"}
        destructive
        pending={turnOff.isPending}
        onConfirm={() => void confirm()}
      />
    </div>
  );
}

/** What turning off while preparing does: nothing that works stops working. The warning goes after it. */
function WhileStopping() {
  return (
    <>
      <p>
        Your provider keys stay as they are, and nothing needs to be entered again. Server apps' secret keys keep working,
        including new ones you made. Keys you revoked stay revoked.
      </p>
      <p>The passkey and your iOS apps' publishable keys are deleted. iOS app versions that include a publishable key keep working.</p>
    </>
  );
}

/**
 * Stopping the migration from the "Migrate to split keys" page: the same as
 * turning split keys off while preparing in Settings. The gateway remembers it,
 * so the sidebar stops offering the migration; Settings can start it again.
 */
export function StopMigrationDialog({ open, onOpenChange }: { open: boolean; onOpenChange: (open: boolean) => void }) {
  const turnOff = useTurnOffSplitKeys();
  const confirm = async () => {
    try {
      // Without `remove_provider_keys`: if another tab turned split keys on meanwhile, the gateway refuses.
      await turnOff.mutateAsync({});
      onOpenChange(false);
      toast.success("The migration is stopped, and split keys are off. You can start again from Settings at any time.");
    } catch (error) {
      toast.error(messageOf(error, "Could not stop the migration"));
    }
  };
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={onOpenChange}
      title="Stop the migration?"
      description={
        <>
          <WhileStopping />
          <p>You can start again from Settings at any time.</p>
          <LessSafe />
        </>
      }
      confirmLabel="Stop the migration"
      pending={turnOff.isPending}
      onConfirm={() => void confirm()}
    />
  );
}

// ---------------------------------------------------------------------------
// Passkeys (phase 5): more devices, and team members

/** One action at a time: a second click while the first runs does nothing. */
function useOneAtATime(onError: (message: string) => void = (message) => toast.error(message)) {
  const running = useRef(false);
  const [working, setWorking] = useState(false);
  const run = async (step: () => Promise<void>, failed: string) => {
    if (running.current) return;
    running.current = true;
    setWorking(true);
    try {
      await step();
    } catch (error) {
      onError(messageOf(error, failed));
    } finally {
      running.current = false;
      setWorking(false);
    }
  };
  return { working, run };
}

const LAST_PASSKEY = "Your last passkey can't be removed. Add another one first.";

function Passkeys({ split }: { split: SplitKeys }) {
  const remove = useRemovePasskey();
  const [removing, setRemoving] = useState<SplitKeys["passkeys"][number] | null>(null);
  const [adding, setAdding] = useState(false);
  const last = split.passkeys.length <= 1;

  const confirmRemove = async () => {
    if (removing === null || remove.isPending) return;
    try {
      await remove.mutateAsync(removing.id);
      setRemoving(null);
      toast.success(`The passkey "${removing.name}" was removed.`);
    } catch (error) {
      // The server's own words, such as why the last passkey stays.
      toast.error(messageOf(error, "Could not remove the passkey"));
    }
  };

  return (
    <Section title="Passkeys" icon={<PasskeyIcon className="size-4" />}>
      <p className="text-muted-foreground">
        Each passkey here unlocks your keys in this console. Add a second one as a backup, such as a security key or a passkey
        in another password manager. If you lose every passkey, you can recover, but it takes work: you enter all your provider
        keys again, and make new secret keys and publishable keys and update your apps with them.
      </p>
      <Card className="overflow-hidden py-0">
        <Table aria-label="Passkeys">
          <TableHeader>
            <TableRow>
              <TableHead>Name</TableHead>
              <TableHead>Added</TableHead>
              <TableHead className="w-0" />
            </TableRow>
          </TableHeader>
          <TableBody>
            {split.passkeys.map((passkey) => (
              <TableRow key={passkey.id}>
                <TableCell>{passkey.name}</TableCell>
                <TableCell>
                  <RelativeTime value={passkey.created_at} />
                </TableCell>
                <TableCell className="text-right">
                  <GuardedButton
                    size="sm"
                    variant="outline"
                    // Why it is disabled shows on hover and focus, and is read out with the button.
                    reason={last ? LAST_PASSKEY : undefined}
                    aria-label={`Remove ${passkey.name}`}
                    onClick={() => setRemoving(passkey)}
                  >
                    Remove
                  </GuardedButton>
                </TableCell>
              </TableRow>
            ))}
          </TableBody>
        </Table>
      </Card>
      <GuardedButton size="sm" variant="outline" onClick={() => setAdding(true)}>
        Add a passkey
      </GuardedButton>

      {adding ? <AddPasskey split={split} onClose={() => setAdding(false)} /> : null}
      <ConfirmDialog
        open={removing !== null}
        onOpenChange={(open) => (open ? undefined : setRemoving(null))}
        title="Remove a passkey"
        description={
          <p>
            The passkey <span className="font-medium text-foreground">{removing?.name}</span> can no longer unlock your keys.
            Nothing else changes.
          </p>
        }
        confirmLabel="Remove the passkey"
        destructive
        pending={remove.isPending}
        onConfirm={() => void confirmRemove()}
      />
    </Section>
  );
}

/**
 * Adding a passkey takes two prompts, each in its own click, so each stays
 * inside a click as browsers require: first the browser makes the new
 * passkey, and only its public key is kept; then a passkey that already
 * unlocks opens the root, which is sealed to the new one here.
 */
function AddPasskey({ split, onClose }: { split: SplitKeys; onClose: () => void }) {
  const { session, account } = useConsoleSession();
  const supported = useSplitKeysSupport(true);
  const add = useAddPasskey();
  // Shown in the dialog, which stays open: a toast would go before a long reason is read.
  const [failure, setFailure] = useState<string | null>(null);
  const { working, run } = useOneAtATime(setFailure);
  const [name, setName] = useState("");
  // Made, but its PRF output comes only when it is used: one more prompt with it.
  const [unconfirmed, setUnconfirmed] = useState<string | null>(null);
  // Made, with its public key: ready to be added.
  const [made, setMade] = useState<NewPasskey | null>(null);
  const trimmed = name.trim();

  const publicKeyFrom = async (prf: Uint8Array) => {
    try {
      return await passkeyPublicKey(prf);
    } finally {
      prf.fill(0);
    }
  };

  const submit = () =>
    run(async () => {
      setFailure(null);
      if (made !== null) {
        await add.mutateAsync({ split, passkey: made });
        toast.success(`The passkey "${made.name}" was added.`);
        onClose();
      } else if (unconfirmed !== null) {
        const used = await evaluatePasskey(split.prf_salt, [unconfirmed]);
        setMade({ credentialId: used.credentialId, name: trimmed, publicKey: await publicKeyFrom(used.prf) });
      } else {
        const person = session.user.email ?? session.user.name;
        const created = await createPasskey(split.prf_salt, { name: `${person} (${account.name})`, displayName: `${account.name}` });
        if (created.prf === null) setUnconfirmed(created.credentialId);
        else setMade({ credentialId: created.credentialId, name: trimmed, publicKey: await publicKeyFrom(created.prf) });
      }
    }, "Could not add the passkey");

  const label = made !== null ? "Unlock and add the passkey" : unconfirmed !== null ? "Confirm with the new passkey" : "Make the new passkey";

  return (
    <FormDialog
      open
      onOpenChange={(open) => (open ? undefined : onClose())}
      title="Add a passkey"
      error={failure}
      submitLabel={label}
      passkey
      pending={working}
      disabled={supported !== true || trimmed === ""}
      className="sm:max-w-lg"
      onSubmit={() => void submit()}
    >
      {supported === false ? (
        <Alert variant="destructive">
          <AlertCircle />
          <AlertTitle>A supported browser is needed</AlertTitle>
          <AlertDescription>{UNSUPPORTED_BROWSER}</AlertDescription>
        </Alert>
      ) : null}
      <div className="space-y-2">
        <Label htmlFor="passkey-name">Name</Label>
        <Input
          id="passkey-name"
          value={name}
          maxLength={100}
          placeholder="Work laptop"
          disabled={made !== null || unconfirmed !== null}
          onChange={(event) => setName(event.target.value)}
        />
      </div>
      {made !== null ? (
        <p className="text-sm text-muted-foreground">
          The new passkey was made. Now confirm with a passkey that already unlocks your keys, to add it.
        </p>
      ) : unconfirmed !== null ? (
        <p className="text-sm text-muted-foreground">The new passkey was made. Confirm with that same passkey once.</p>
      ) : (
        <ul className="list-disc space-y-1.5 pl-5 text-sm text-muted-foreground">
          <li>First your browser makes the new passkey: on this device, a phone or a security key.</li>
          <li>Then you confirm with a passkey that already unlocks your keys, and the new one is added.</li>
          <li>For a team member, do this with them at your side: they make the passkey on their device, and you confirm.</li>
        </ul>
      )}
    </FormDialog>
  );
}

// ---------------------------------------------------------------------------
// Rotating the root (phase 5)

type Rotated = OperationResponse<"rotateSplitKeyRoot">;

const KIND_LABELS: Record<SplitKeyCredential["kind"], string> = { api_key: "Secret key", ios_share: "Publishable key", passkey: "Passkey" };

/**
 * Rotating the root, once Finish has run:
 *
 * 1. The button opens a destructive confirmation of what the rotation
 *    removes. Nothing is asked for yet.
 * 2. Confirming asks for the passkey, first in that click, as the browser
 *    requires. It unlocks the root, and this browser reads every credential
 *    that holds it, checks each one's tag, makes a new root and seals it to
 *    the ones that pass. Both roots are wiped.
 * 3. If a credential fails its check, which only happens when the stored data
 *    was changed, the dialog lists the ones left out and asks once more.
 *    Otherwise the rotation is sent at once.
 *
 * Before sending, the state is read once more: the request goes only if split
 * keys are still on with the same root. Otherwise it is dropped, and the
 * section shows the new state.
 */
function Rotate({ split, onRotated }: { split: SplitKeys; onRotated: (rotated: Rotated) => void }) {
  const supported = useSplitKeysSupport(true);
  const prepare = usePlanRotation();
  const rotate = useRotateSplitKeyRoot();
  const readSplitKeys = useReadSplitKeys();
  const [failure, setFailure] = useState<string | null>(null);
  const { working, run } = useOneAtATime(setFailure);
  const [open, setOpen] = useState(false);
  // A rotation that leaves credentials out waits for a second yes, with them listed.
  const [held, setHeld] = useState<RotationPlan | null>(null);

  const close = () => {
    setOpen(false);
    setHeld(null);
    setFailure(null);
  };

  const send = async (plan: RotationPlan) => {
    // Reading the state also updates this page, which then shows the current root.
    const current = await readSplitKeys().catch(() => null);
    if (current?.mode !== "on" || current.root_public_key !== plan.body.root_public_key) {
      // The section shows the new state and this dialog closes with it, so the reason goes in a toast.
      close();
      toast.error("Your split keys changed, or could not be read, since your passkey unlocked them. Nothing was changed. Try again.");
      return;
    }
    const rotated = await rotate.mutateAsync(plan.body);
    close();
    onRotated(rotated);
  };

  const confirm = () =>
    run(async () => {
      setFailure(null);
      if (held !== null) {
        // Sent at most once: whatever happens, the next try unlocks again and builds a fresh rotation.
        setHeld(null);
        await send(held);
        return;
      }
      const plan = await prepare.mutateAsync(split);
      if (plan.dropped.length > 0) {
        setHeld(plan);
        return;
      }
      await send(plan);
    }, "Could not rotate the root");

  return (
    <div className="border-t pt-4">
      <div className="flex flex-col gap-3 sm:flex-row sm:items-center sm:justify-between">
        <Status
          title="Rotate your root"
          detail="Rotate if you think your keys or the gateway's data leaked. You then enter every provider key again."
        />
        <GuardedButton
          size="sm"
          variant="outline"
          className={DANGER_OUTLINE}
          wrapperClassName="shrink-0"
          disabled={supported !== true || working}
          onClick={() => {
            setFailure(null);
            setOpen(true);
          }}
        >
          Rotate the root
        </GuardedButton>
      </div>

      <ConfirmDialog
        open={open}
        onOpenChange={(next) => (next ? setOpen(true) : close())}
        title="Rotate your root"
        error={failure}
        description={
          held === null ? (
            <>
              <p className="font-medium text-foreground">You must enter every provider key again.</p>
              <p>
                Your stored provider keys and Cloudflare tokens open only with the old root, so rotating removes them. Requests
                through those connections fail until you enter each key again on the{" "}
                <Link className="underline underline-offset-4" to="/providers">
                  Providers
                </Link>{" "}
                page.
              </p>
              <p>
                Every secret key, publishable key and passkey your keys made keeps working. If one of them may have leaked, revoke or
                remove it first, then rotate.
              </p>
            </>
          ) : (
            <div>
              These credentials have no valid tag from your root, so they are left out. Secret keys and publishable keys are revoked,
              and passkeys removed:
              <ul className="mt-1 list-[circle] pl-5" aria-label="Credentials the rotation leaves out">
                {held.dropped.map((credential) => (
                  <li key={`${credential.kind}:${credential.id}`}>
                    {KIND_LABELS[credential.kind]}{" "}
                    {credential.kind === "passkey" ? (
                      (split.passkeys.find((passkey) => passkey.id === credential.id)?.name ?? <span className="font-mono text-xs">{credential.id}</span>)
                    ) : (
                      <>
                        <span className="font-mono text-xs">{credential.id}</span> (app {credential.app_id})
                      </>
                    )}
                  </li>
                ))}
              </ul>
            </div>
          )
        }
        confirmLabel={held === null ? "Remove provider keys and rotate" : "Rotate without them"}
        // The second yes sends the rotation the passkey already unlocked: it asks for nothing.
        passkey={held === null}
        destructive
        pending={working}
        onConfirm={() => void confirm()}
      />
    </div>
  );
}

function RotationDone({ rotated, onDismiss }: { rotated: Rotated; onDismiss: () => void }) {
  return (
    <Alert role="status">
      <AlertTitle>Your root was rotated</AlertTitle>
      <AlertDescription className="space-y-2">
        {rotated.provider_connections_without_key.length > 0 ? (
          <div>
            Enter the key of each of these connections again on the{" "}
            <Link className="underline underline-offset-4" to="/providers">
              Providers
            </Link>{" "}
            page. Requests through them fail until you do:
            <ul className="mt-1 list-[circle] pl-5" aria-label="Connections whose key must be entered again">
              {rotated.provider_connections_without_key.map((slug) => (
                <li key={slug} className="font-mono text-xs">
                  {slug}
                </li>
              ))}
            </ul>
          </div>
        ) : (
          <p>No provider key was stored, so there is nothing to enter again.</p>
        )}
        <p>
          If you think a provider key leaked, rotate it at the provider too: a copy of the gateway's data from before now can
          still hold it.
        </p>
        <Button size="sm" variant="outline" onClick={onDismiss}>
          Done
        </Button>
      </AlertDescription>
    </Alert>
  );
}
