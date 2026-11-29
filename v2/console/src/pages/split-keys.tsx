import { useEffect, useState, type ReactNode } from "react";
import { Link } from "react-router-dom";
import { AlertCircle, AlertTriangle, Loader2, RefreshCw } from "lucide-react";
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
import { Field } from "@/components/field";
import { FormDialog } from "@/components/form-dialog";
import { GuardedButton } from "@/components/guarded-button";
import { RelativeTime } from "@/components/relative-time";
import { useConsoleSession } from "@/lib/console-session";
import { useFinishSplitKeys, useSplitKeys, useTurnOffSplitKeys, useTurnOnSplitKeys } from "@/lib/queries";
import {
  browserSupportsSplitKeys,
  createPasskey,
  evaluatePasskey,
  passkeyPublicKey,
  UNSUPPORTED_BROWSER,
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
 * passkey, the move's progress, Finish, and turning them off. Signing in does
 * not change: the passkey only unlocks keys in this console.
 */
export function SplitKeysSection() {
  const split = useSplitKeys();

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
        {data.mode === "off" ? <TurnOn split={data} /> : null}
        {data.mode === "migrating" && data.migration ? <MoveProgress migration={data.migration} /> : null}
        {data.mode === "on" ? (
          <p className="text-muted-foreground">
            Split keys are on. New app keys and iOS shares are made in this browser after your passkey unlocks your keys.
            The gateway never sees them.
          </p>
        ) : null}
        {data.mode !== "off" ? <Passkeys split={data} /> : null}
        {data.mode !== "off" ? <TurnOff split={data} /> : null}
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

/** Whether this browser can use split keys: undefined while it is being checked. */
function useBrowserSupport(): boolean | undefined {
  const [supported, setSupported] = useState<boolean | undefined>(undefined);
  useEffect(() => {
    let current = true;
    void browserSupportsSplitKeys().then((answer) => {
      if (current) setSupported(answer);
    });
    return () => {
      current = false;
    };
  }, []);
  return supported;
}

function TurnOn({ split }: { split: SplitKeys }) {
  const { session, account } = useConsoleSession();
  const supported = useBrowserSupport();
  const turnOn = useTurnOnSplitKeys();
  const [open, setOpen] = useState(false);
  const [name, setName] = useState("Passkey");
  // A passkey that was made, but gives its key only when it is used: one more prompt finishes.
  const [unconfirmed, setUnconfirmed] = useState<string | null>(null);
  const [working, setWorking] = useState(false);

  const finish = async (credentialId: string, prf: Uint8Array) => {
    let publicKey: string;
    try {
      publicKey = await passkeyPublicKey(prf);
    } finally {
      prf.fill(0);
    }
    await turnOn.mutateAsync({ passkey: { credential_id: credentialId, name: name.trim(), public_key: publicKey } });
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
      if (made.prf === null) setUnconfirmed(made.credentialId);
      else await finish(made.credentialId, made.prf);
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
        onOpenChange={(next) => {
          if (!next) setUnconfirmed(null);
          setOpen(next);
        }}
        title="Turn on split keys"
        submitLabel={unconfirmed === null ? "Make a passkey and turn on" : "Confirm with the passkey"}
        pending={working}
        disabled={!name.trim()}
        className="sm:max-w-lg"
        onSubmit={() => void (unconfirmed === null ? submit() : confirm())}
      >
        {unconfirmed === null ? (
          <>
            <Field label="Passkey name" htmlFor="passkey-name" hint="So you can tell it apart later.">
              <Input id="passkey-name" value={name} maxLength={100} autoComplete="off" onChange={(event) => setName(event.target.value)} />
            </Field>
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
          </>
        ) : (
          <p className="text-sm text-muted-foreground">
            The passkey was made. Confirm once more with the same passkey, so this browser can read the key it gives.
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
  const [understood, setUnderstood] = useState(false);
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
// Passkeys and turning off

function Passkeys({ split }: { split: SplitKeys }) {
  return (
    <Section title="Passkeys">
      {split.passkeys.length === 0 ? (
        <p className="text-muted-foreground">No passkey.</p>
      ) : (
        <ul className="space-y-1">
          {split.passkeys.map((passkey) => (
            <li key={passkey.id}>
              {passkey.name} <span className="text-muted-foreground">· made <RelativeTime value={passkey.created_at} /></span>
            </li>
          ))}
        </ul>
      )}
    </Section>
  );
}

function TurnOff({ split }: { split: SplitKeys }) {
  const turnOff = useTurnOffSplitKeys();
  const [open, setOpen] = useState(false);
  const [understood, setUnderstood] = useState(false);
  const finished = split.mode === "on";

  const close = (next: boolean) => {
    if (!next) setUnderstood(false);
    setOpen(next);
  };

  const confirm = async () => {
    try {
      await turnOff.mutateAsync(finished ? { remove_provider_keys: true } : {});
      close(false);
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

      {finished ? (
        <Dialog open={open} onOpenChange={close}>
          <DialogContent className="sm:max-w-md">
            <DialogHeader>
              <DialogTitle>Turn off split keys</DialogTitle>
            </DialogHeader>
            <DialogBody className="space-y-4 text-sm">
              <Alert variant="destructive">
                <AlertTriangle />
                <AlertTitle>Every provider key is removed</AlertTitle>
                <AlertDescription>
                  Your stored provider keys and Cloudflare tokens open only with your root, so turning off removes them.
                  Requests through those connections fail until you enter each key again on the{" "}
                  <Link className="underline underline-offset-4" to="/providers">
                    Providers
                  </Link>{" "}
                  page.
                </AlertDescription>
              </Alert>
              <p className="text-muted-foreground">
                The passkey and the iOS shares are deleted too. App keys keep working. Use this if you lost your passkey.
              </p>
              <div className="flex items-start gap-2">
                <Checkbox id="turn-off-understood" checked={understood} onCheckedChange={(value) => setUnderstood(value === true)} />
                <Label htmlFor="turn-off-understood" className="text-sm leading-snug font-normal">
                  I understand that I must enter every provider key again.
                </Label>
              </div>
            </DialogBody>
            <DialogFooter>
              <Button variant="outline" onClick={() => close(false)}>
                Cancel
              </Button>
              <Button variant="destructive" disabled={!understood || turnOff.isPending} onClick={() => void confirm()}>
                Remove provider keys and turn off
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      ) : (
        <ConfirmDialog
          open={open}
          onOpenChange={close}
          title="Turn off split keys"
          description={
            <>
              <p>Your account goes back to how it was before. Every key keeps working, and nothing needs to be entered again.</p>
              <p>The passkey and the iOS shares are deleted. iOS app versions that send a share keep working.</p>
            </>
          }
          confirmLabel="Turn off"
          pending={turnOff.isPending}
          onConfirm={() => void confirm()}
        />
      )}
    </div>
  );
}
