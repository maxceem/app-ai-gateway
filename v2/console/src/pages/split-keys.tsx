import { useRef, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { AlertCircle, Loader2, RefreshCw } from "lucide-react";
import { toast } from "sonner";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardDescription, CardHeader, CardTitle } from "@/components/ui/card";
import { Checkbox } from "@/components/ui/checkbox";
import { Dialog, DialogBody, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { FormDialog } from "@/components/form-dialog";
import { GuardedButton } from "@/components/guarded-button";
import { RelativeTime } from "@/components/relative-time";
import { useConsoleSession } from "@/lib/console-session";
import type { OperationResponse } from "@contracts/catalog";
import {
  useAddPasskey,
  useFinishSplitKeys,
  usePlanRotation,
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

/** How long the temporary copy of the root fills keyslots after turn-on, as the vault seals it (`vault/src/move.js`). */
const ROOT_COPY_DAYS = 30;

const MODE_LABELS: Record<SplitKeyMode, string> = { off: "Off", migrating: "Moving", on: "On" };

/** An error's own message: the server's refusals (`409`, `403 session_required`) are written to be shown as they are. */
const messageOf = (error: unknown, fallback: string) => (error instanceof Error && error.message ? error.message : fallback);

/**
 * Split keys for the account (plan step 8j): turning them on with the first
 * passkey, the move's progress, Finish, and turning them off; more passkeys,
 * and rotating the root (phase 5). Signing in does not change: the passkey
 * only unlocks keys in this console.
 */
export function SplitKeysSection() {
  const split = useSplitKeys();
  // A passkey made but not yet sent, kept here so it survives a failed read of the state (the error view):
  // a retry confirms with it, so a second passkey is never made.
  const [unconfirmed, setUnconfirmed] = useState<string | null>(null);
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
    <Card>
      <CardHeader>
        <CardTitle className="flex items-center gap-2 text-sm">
          Split keys
          <Badge variant={data.mode === "off" ? "outline" : "secondary"}>{MODE_LABELS[data.mode]}</Badge>
        </CardTitle>
        <CardDescription>
          With split keys on, a stolen copy of the gateway's data can't open your provider keys. They open only with a
          credential you hold: an app key, an iOS share in your app, or your passkey in this console.
        </CardDescription>
      </CardHeader>
      <CardContent className="space-y-6 text-sm">
        {data.mode === "off" ? <TurnOn split={data} unconfirmed={unconfirmed} setUnconfirmed={setUnconfirmed} /> : null}
        {data.mode === "migrating" && data.migration ? <MoveProgress migration={data.migration} /> : null}
        {data.mode === "on" ? (
          <p className="text-muted-foreground">
            Split keys are on. New app keys and iOS shares are made in this browser after your passkey unlocks your keys.
            The gateway never sees them.
          </p>
        ) : null}
        {data.mode !== "off" ? <Passkeys key={data.mode} split={data} /> : null}
        {rotated !== null ? <RotationDone rotated={rotated} onDismiss={() => setRotated(null)} /> : null}
        {/* Keyed by the mode and the root: a change unmounts a rotation built on the old state at once. */}
        {data.mode === "on" ? <Rotate key={data.root_public_key ?? ""} split={data} onRotated={setRotated} /> : null}
        {/* Keyed by the mode: a change unmounts an open confirmation at once, so its button can never act under the new mode. */}
        {data.mode !== "off" ? <TurnOff key={data.mode} split={data} /> : null}
      </CardContent>
    </Card>
  );
}

function Section({ title, children }: { title: string; children: ReactNode }) {
  return (
    <section className="space-y-2">
      <h2 className="text-sm font-medium">{title}</h2>
      {children}
    </section>
  );
}

// ---------------------------------------------------------------------------
// Turning on

function TurnOn({
  split,
  unconfirmed,
  setUnconfirmed,
}: {
  split: SplitKeys;
  /** A passkey made here but not yet sent: when the authenticator gives its key only on use, or when turning on failed. */
  unconfirmed: string | null;
  setUnconfirmed: (credentialId: string | null) => void;
}) {
  const { session, account } = useConsoleSession();
  const supported = useSplitKeysSupport(true);
  const turnOn = useTurnOnSplitKeys();
  const [open, setOpen] = useState(false);
  const [working, setWorking] = useState(false);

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
    toast.success("Split keys are turning on. Your account is now moving to them.");
  };

  const run = async (step: () => Promise<void>) => {
    setWorking(true);
    try {
      await step();
    } catch (error) {
      toast.error(messageOf(error, "Could not turn split keys on"));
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
        Turn on split keys
      </GuardedButton>

      <FormDialog
        open={open}
        onOpenChange={setOpen}
        title="Turn on split keys"
        submitLabel={unconfirmed === null ? "Make a passkey and turn on" : "Confirm with the passkey"}
        pending={working}
        className="sm:max-w-lg"
        onSubmit={() => void (unconfirmed === null ? submit() : confirm())}
      >
        {unconfirmed === null ? (
          <ul className="list-disc space-y-1.5 pl-5 text-sm text-muted-foreground">
            <li>Your browser asks you to make a passkey. It unlocks your keys in this console. It isn't a way to sign in.</li>
            <li>
              Nothing stops working while your account moves. Each app key moves the first time it is used, within{" "}
              {ROOT_COPY_DAYS} days. iOS apps need a version that sends an iOS share.
            </li>
            <li>
              The passkey belongs to this console's address, <span className="font-mono">{window.location.host}</span>. If
              the console moves to another domain, the passkey can no longer unlock your keys.
            </li>
            <li>
              Split keys don't protect against code running inside the gateway, or against a compromised browser or
              passkey. Keep spend limits on your provider keys.
            </li>
          </ul>
        ) : (
          <p className="text-sm text-muted-foreground">
            The passkey was made. Confirm with the same passkey to finish turning split keys on.
          </p>
        )}
      </FormDialog>
    </div>
  );
}

// ---------------------------------------------------------------------------
// The move

type Move = NonNullable<SplitKeys["migration"]>;

function MoveProgress({ migration }: { migration: Move }) {
  const splitKeys = useSplitKeys();
  const [finishing, setFinishing] = useState(false);
  const copyEnds = new Date(Date.parse(migration.started_at) + ROOT_COPY_DAYS * 24 * 60 * 60_000).toLocaleDateString(undefined, { dateStyle: "medium" });
  const noShare = migration.ios_apps.filter((app) => app.active_shares === 0);

  return (
    <div className="space-y-6">
      <p className="text-muted-foreground">
        Your account is moving to split keys, started <RelativeTime value={migration.started_at} />. Every key keeps working
        until you finish. App keys used before {copyEnds} move by themselves. New app keys and iOS
        shares are made in this browser.
      </p>

      <Section title="App keys">
        <p>
          <span className="font-medium tabular-nums">
            {migration.api_keys.enrolled} of {migration.api_keys.active}
          </span>{" "}
          active app keys have moved.
        </p>
        {migration.unenrolled_api_keys.length > 0 ? (
          <Card className="overflow-hidden py-0">
            <Table aria-label="App keys not moved yet">
              <TableHeader>
                <TableRow>
                  <TableHead>Key</TableHead>
                  <TableHead>App</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {migration.unenrolled_api_keys.map((key) => (
                  <TableRow key={key.id}>
                    <TableCell>
                      {key.name} <span className="font-mono text-xs text-muted-foreground">{key.key_prefix}…</span>
                    </TableCell>
                    <TableCell>
                      <Link className="underline-offset-4 hover:underline" to={`/apps/${encodeURIComponent(key.app_id)}/keys`}>
                        {key.app_name}
                      </Link>
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </Card>
        ) : (
          <p className="text-muted-foreground">Every active app key has moved.</p>
        )}
      </Section>

      {migration.ios_apps.length > 0 ? (
        <Section title="iOS apps">
          <Card className="overflow-hidden py-0">
            <Table aria-label="iOS apps and their shares">
              <TableHeader>
                <TableRow>
                  <TableHead>App</TableHead>
                  <TableHead>Active iOS shares</TableHead>
                </TableRow>
              </TableHeader>
              <TableBody>
                {migration.ios_apps.map((app) => (
                  <TableRow key={app.app_id}>
                    <TableCell>
                      <Link className="underline-offset-4 hover:underline" to={`/apps/${encodeURIComponent(app.app_id)}/ios-shares`}>
                        {app.name}
                      </Link>
                    </TableCell>
                    <TableCell className="tabular-nums">
                      {app.active_shares}
                      {app.active_shares === 0 ? <span className="text-muted-foreground"> · needs a share before you finish</span> : null}
                    </TableCell>
                  </TableRow>
                ))}
              </TableBody>
            </Table>
          </Card>
          <p className="text-xs text-muted-foreground">
            After you finish, an iOS app can get a token only from a version that sends one of its shares.
          </p>
        </Section>
      ) : null}

      <div className="flex flex-wrap gap-2">
        <GuardedButton size="sm" onClick={() => setFinishing(true)}>
          Finish
        </GuardedButton>
        <Button size="sm" variant="outline" disabled={splitKeys.isFetching} onClick={() => void splitKeys.refetch()}>
          <RefreshCw className="size-4" />
          Refresh
        </Button>
      </div>

      <FinishDialog open={finishing} onOpenChange={setFinishing} migration={migration} noShare={noShare} />
    </div>
  );
}

function FinishDialog({
  open,
  onOpenChange,
  migration,
  noShare,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  migration: Move;
  noShare: Move["ios_apps"];
}) {
  const finish = useFinishSplitKeys();
  // The tick holds for the list it was given against: a list read again with any change needs a new tick.
  const shown = JSON.stringify([migration.unenrolled_api_keys.map((key) => key.id), noShare.map((app) => app.app_id)]);
  const [understoodFor, setUnderstoodFor] = useState<string | null>(null);
  const understood = understoodFor === shown;
  const setUnderstood = (value: boolean) => setUnderstoodFor(value ? shown : null);
  const close = (next: boolean) => {
    if (!next) setUnderstood(false);
    onOpenChange(next);
  };

  const confirm = async () => {
    try {
      const result = await finish.mutateAsync({ unenrolled_api_keys: migration.unenrolled_api_keys.map((key) => key.id) });
      close(false);
      const revoked = result.revoked_api_keys.length;
      toast.success(revoked === 0 ? "Split keys are on." : `Split keys are on. ${revoked} app ${revoked === 1 ? "key was" : "keys were"} revoked.`);
    } catch (error) {
      // The state is read again either way, so the list here is current for the next try.
      toast.error(messageOf(error, "Could not finish"));
    }
  };

  return (
    <Dialog open={open} onOpenChange={close}>
      <DialogContent className="sm:max-w-lg">
        <DialogHeader>
          <DialogTitle>Finish turning on split keys</DialogTitle>
        </DialogHeader>
        <DialogBody className="space-y-4 text-sm">
          <p className="text-muted-foreground">
            Your provider keys are sealed so that only your credentials open them. This is the one step that stops things
            that worked before. Read what stops working:
          </p>
          <ul className="list-disc space-y-2 pl-5">
            {migration.unenrolled_api_keys.length > 0 ? (
              <li>
                These app keys never moved, so they are revoked:
                <ul className="mt-1 list-[circle] pl-5" aria-label="App keys Finish revokes">
                  {migration.unenrolled_api_keys.map((key) => (
                    <li key={key.id}>
                      {key.name} <span className="font-mono text-xs">{key.key_prefix}…</span> ({key.app_name})
                    </li>
                  ))}
                </ul>
              </li>
            ) : null}
            {noShare.length > 0 ? (
              <li>
                These iOS apps have no iOS share, so none of their installs can get a new token:
                <ul className="mt-1 list-[circle] pl-5" aria-label="iOS apps without a share">
                  {noShare.map((app) => (
                    <li key={app.app_id}>{app.name}</li>
                  ))}
                </ul>
              </li>
            ) : null}
            {migration.ios_apps.length > 0 ? <li>Installs of an iOS app version that sends no share can't get a new token.</li> : null}
            <li>A token given without its app's credential stops working until the app gets a new one, within an hour.</li>
            <li>A job still running, such as a fal job, is no longer checked, and keeps its estimated charge.</li>
            <li>A copy of the gateway's data or a restore point made before now still holds a temporary copy of your root.</li>
          </ul>
          <div className="flex items-start gap-2">
            <Checkbox id="finish-understood" checked={understood} onCheckedChange={(value) => setUnderstood(value === true)} />
            <Label htmlFor="finish-understood" className="text-sm leading-snug font-normal">
              I understand that what is listed here stops working.
            </Label>
          </div>
        </DialogBody>
        <DialogFooter>
          <Button variant="outline" onClick={() => close(false)}>
            Cancel
          </Button>
          <Button disabled={!understood || finish.isPending} onClick={() => void confirm()}>
            {finish.isPending ? <Loader2 className="size-4 animate-spin" /> : null}
            Finish
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}

// ---------------------------------------------------------------------------
// Turning off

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
    <div className="border-t pt-4">
      <GuardedButton size="sm" variant="outline" onClick={() => setOpen(true)}>
        Turn off split keys
      </GuardedButton>
      <ConfirmDialog
        open={open}
        onOpenChange={setOpen}
        title="Turn off split keys"
        description={
          finished ? (
            <>
              <p className="font-medium text-foreground">You must enter every provider key again.</p>
              <p>
                Your stored provider keys and Cloudflare tokens open only with your root, so turning off removes them.
                Requests through those connections fail until you enter each key again on the{" "}
                <Link className="underline underline-offset-4" to="/providers">
                  Providers
                </Link>{" "}
                page.
              </p>
              <p>The passkey and the iOS shares are deleted too. App keys keep working. Use this if you lost your passkey.</p>
            </>
          ) : (
            <>
              <p>Your account goes back to how it was before. Every key keeps working, and nothing needs to be entered again.</p>
              <p>The passkey and the iOS shares are deleted. iOS app versions that send a share keep working.</p>
            </>
          )
        }
        confirmLabel={finished ? "Remove provider keys and turn off" : "Turn off"}
        destructive={finished}
        pending={turnOff.isPending}
        onConfirm={() => void confirm()}
      />
    </div>
  );
}

// ---------------------------------------------------------------------------
// Passkeys (phase 5): more devices, and team members

/** One action at a time: a second click while the first runs does nothing. */
function useOneAtATime() {
  const running = useRef(false);
  const [working, setWorking] = useState(false);
  const run = async (step: () => Promise<void>, failed: string) => {
    if (running.current) return;
    running.current = true;
    setWorking(true);
    try {
      await step();
    } catch (error) {
      toast.error(messageOf(error, failed));
    } finally {
      running.current = false;
      setWorking(false);
    }
  };
  return { working, run };
}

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
    <Section title="Passkeys">
      <p className="text-muted-foreground">
        Each passkey here unlocks your keys in this console. Add one for another device, or for a team member at your side.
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
                    disabled={last}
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
      {last ? <p className="text-xs text-muted-foreground">Your last passkey can't be removed. Add another one first.</p> : null}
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
  const { working, run } = useOneAtATime();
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
      submitLabel={label}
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

type Rotated = OperationResponse<"rotateSplitKeyRoot"> & { droppedSeen: SplitKeyCredential[] };

const KIND_LABELS: Record<SplitKeyCredential["kind"], string> = { api_key: "App key", ios_share: "iOS share", passkey: "Passkey" };

function CredentialList({ credentials, split, label }: { credentials: readonly SplitKeyCredential[]; split: SplitKeys; label: string }) {
  return (
    <ul className="mt-1 list-[circle] pl-5" aria-label={label}>
      {credentials.map((credential) => (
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
  );
}

/**
 * Rotating the root, once Finish has run, in two steps:
 *
 * 1. The passkey unlocks the root, and this browser reads every credential
 *    that holds it, checks each one's tag, makes a new root and seals it to
 *    the ones that pass. Nothing is sent yet, and both roots are wiped.
 * 2. A destructive confirmation lists what the rotation removes and the
 *    credentials it leaves out. Only then is the request sent.
 *
 * The request is built on the state read in step 1. If anything changed
 * since, the server refuses it, and step 1 starts again.
 */
function Rotate({ split, onRotated }: { split: SplitKeys; onRotated: (rotated: Rotated) => void }) {
  const supported = useSplitKeysSupport(true);
  const prepare = usePlanRotation();
  const rotate = useRotateSplitKeyRoot();
  const { working, run } = useOneAtATime();
  const [explaining, setExplaining] = useState(false);
  const [built, setBuilt] = useState<RotationPlan | null>(null);
  // A request built for another root (the state was read again meanwhile) is never sent.
  const plan = built !== null && built.body.root_public_key === split.root_public_key ? built : null;

  const unlock = () =>
    run(async () => {
      const prepared = await prepare.mutateAsync(split);
      // Built on a newer state than this page shows: the page reads it again, and the person starts again.
      if (prepared.body.root_public_key !== split.root_public_key) throw new Error("Your split keys changed meanwhile, so nothing was changed. Try again.");
      setBuilt(prepared);
      setExplaining(false);
    }, "Could not prepare the rotation");

  const confirm = () =>
    run(async () => {
      if (plan === null) return;
      try {
        const result = await rotate.mutateAsync(plan.body);
        onRotated({ ...result, droppedSeen: plan.dropped });
      } finally {
        // Sent once: a refused request is built again from a fresh read, never sent twice.
        setBuilt(null);
      }
    }, "Could not rotate the root");

  return (
    <Section title="Rotate your root">
      <p className="text-muted-foreground">
        Rotate if you think your keys or the gateway's data leaked. You then enter every provider key again.
      </p>
      <GuardedButton size="sm" variant="outline" disabled={supported !== true} onClick={() => setExplaining(true)}>
        Rotate the root
      </GuardedButton>

      <FormDialog
        open={explaining}
        onOpenChange={setExplaining}
        title="Rotate your root"
        submitLabel="Unlock with your passkey"
        pending={working}
        className="sm:max-w-lg"
        onSubmit={() => void unlock()}
      >
        <ul className="list-disc space-y-1.5 pl-5 text-sm text-muted-foreground">
          <li>Your passkey unlocks your keys. This browser makes a new root and checks every credential that holds the old one.</li>
          <li>Nothing changes yet. You see what the rotation removes, and confirm.</li>
        </ul>
      </FormDialog>

      <ConfirmDialog
        open={plan !== null}
        onOpenChange={(open) => (open ? undefined : setBuilt(null))}
        title="Rotate your root"
        description={
          plan === null ? null : (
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
              {plan.dropped.length > 0 ? (
                <div>
                  These credentials have no valid tag from your root, so they are left out. App keys and iOS shares are revoked,
                  and passkeys removed:
                  <CredentialList credentials={plan.dropped} split={split} label="Credentials the rotation leaves out" />
                </div>
              ) : (
                <p>Every app key, iOS share and passkey keeps working.</p>
              )}
            </>
          )
        }
        confirmLabel="Remove provider keys and rotate"
        destructive
        pending={working}
        onConfirm={() => void confirm()}
      />
    </Section>
  );
}

function RotationDone({ rotated, onDismiss }: { rotated: Rotated; onDismiss: () => void }) {
  const droppedIds = new Set(rotated.dropped_credentials.map((credential) => `${credential.kind}:${credential.id}`));
  const dropped = rotated.droppedSeen.filter((credential) => droppedIds.has(`${credential.kind}:${credential.id}`));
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
        {dropped.length > 0 ? (
          <div>
            These credentials were left out, and no longer work:
            <ul className="mt-1 list-[circle] pl-5" aria-label="Credentials left out">
              {dropped.map((credential) => (
                <li key={`${credential.kind}:${credential.id}`}>
                  {KIND_LABELS[credential.kind]} <span className="font-mono text-xs">{credential.id}</span>
                </li>
              ))}
            </ul>
          </div>
        ) : null}
        <p>
          If you think a provider key leaked, rotate it at the provider too: copies of the gateway's data from before now can
          still hold it.
        </p>
        <Button size="sm" variant="outline" onClick={onDismiss}>
          Done
        </Button>
      </AlertDescription>
    </Alert>
  );
}
