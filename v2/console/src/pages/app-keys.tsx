import { useEffect, useRef, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { AlertCircle, Plus, ShieldX } from "lucide-react";
import { toast } from "sonner";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Field } from "@/components/field";
import { FormDialog } from "@/components/form-dialog";
import { GuardedButton } from "@/components/guarded-button";
import { PageAction } from "@/components/page-action";
import { RelativeTime } from "@/components/relative-time";
import { SecretRevealDialog } from "@/components/secret-reveal-dialog";
import { DontUseSplitKeysDialog, FirstPasskeyNote, UnsupportedWayOut, useFirstPasskey } from "@/components/split-keys-choice";
import { ApiError } from "@/lib/api";
import { formatRelative } from "@/lib/format";
import { useAppKeys, useCreateAppKey, useCreateAppKeyInBrowser, useReadSplitKeys, useRevokeAppKey, useSplitKeys, useSplitKeysSupport } from "@/lib/queries";
import { keysInBrowser, UNSUPPORTED_BROWSER } from "@/lib/split-keys";
import type { App } from "@/lib/types";

const messageOf = (error: unknown, fallback: string) => (error instanceof Error && error.message ? error.message : fallback);

/**
 * What an app's keys are called. A server app's must stay secret; an iOS
 * app's are safe to ship inside the app, so they are publishable.
 */
export function appKeyName(app: App): { one: string; title: string } {
  return app.config.authentication.type === "apple_app_attest"
    ? { one: "publishable key", title: "Publishable keys" }
    : { one: "secret key", title: "Secret keys" };
}

/** The line under the keys section's title, for each kind of app. */
export function appKeysDescription(app: App): string {
  return app.config.authentication.type === "apple_app_attest"
    ? "Your iOS app must include one of these publishable keys to use your providers through the gateway."
    : "Your backend must send one of these secret keys with each request to call your providers through the gateway.";
}

/**
 * An app's keys, for both kinds of app.
 *
 * - A server app's backend sends its key with each request, or to the token
 *   exchange when the app has an identity provider.
 * - An iOS app sends its key when it gets a token, and App Attest still
 *   checks each install. It has keys only with split keys, so the page shows
 *   this section only then.
 *
 * With split keys on, preparing, or on by default, a key is made in this
 * browser after the passkey unlocks the account's keys, and the gateway never
 * sees it. The first key of an account with split keys on by default makes
 * its first passkey too, in the same dialog.
 */
export function AppKeysTab({ app }: { app: App }) {
  const ios = app.config.authentication.type === "apple_app_attest";
  const kind = appKeyName(app).one;
  const keysList = useAppKeys(app.id);
  const create = useCreateAppKey(app.id);
  const split = useSplitKeys();
  const inBrowser = useCreateAppKeyInBrowser(app.id, ios ? "ios" : "server");
  const revoke = useRevokeAppKey(app.id);
  // A new app arrives here with the dialog for its first key already open, once:
  // the flag leaves the history entry, so a reload or a step back doesn't open it again.
  const location = useLocation();
  const navigate = useNavigate();
  const arrivedForFirst = (location.state as { newKey?: boolean } | null)?.newKey === true;
  const [firstKey, setFirstKey] = useState(arrivedForFirst);
  useEffect(() => {
    if (arrivedForFirst) void navigate({ pathname: location.pathname, search: location.search }, { replace: true, state: null });
  }, [arrivedForFirst, location.pathname, location.search, navigate]);
  const [naming, setNaming] = useState(arrivedForFirst);
  const [name, setName] = useState(arrivedForFirst ? (ios ? "First version" : "Initial key") : "");
  const [created, setCreated] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<string | null>(null);
  const [dontUse, setDontUse] = useState(false);
  const list = keysList.data?.keys ?? [];
  // An iOS app's keys are always made here; the page shows them only with split keys.
  const browserMade = ios || keysInBrowser(split.data);
  const firstPasskey = useFirstPasskey(split.data);
  const supported = useSplitKeysSupport(browserMade);
  const readSplitKeys = useReadSplitKeys();
  const unsupported = browserMade && supported === false;
  const switched = "Split keys are on for this account now, so the key is made in this browser with your passkey. Try again.";
  const unknown = "Could not read whether split keys are on for this account, so no key was made. Try again.";

  // One attempt at a time, locked before the state is read, so a second click can't start another.
  const submitting = useRef(false);
  const [busy, setBusy] = useState(false);

  const submit = async () => {
    if (submitting.current) return;
    submitting.current = true;
    setBusy(true);
    try {
      const state = split.data;
      // Not knowing is never taken as off: the server would make a key it sees.
      if (state === undefined) {
        void split.refetch();
        toast.error(unknown);
        return;
      }
      if (keysInBrowser(state)) {
        setCreated(await inBrowser.mutateAsync({ split: state, name: name.trim(), first: firstPasskey.first }));
        firstPasskey.done();
      } else if (ios) {
        // Split keys were turned off since the page read them: an iOS app has no keys then.
        void split.refetch();
        toast.error("Split keys are off for this account, so this iOS app has no publishable keys.");
        return;
      } else {
        // Read again first: another tab may have turned split keys on, and the server would then make a key it sees.
        // Only an answer that says off in so many words lets the server make the key.
        const fresh = await readSplitKeys().catch(() => undefined);
        if (fresh?.mode !== "off" || keysInBrowser(fresh)) {
          toast.error(keysInBrowser(fresh) ? switched : unknown);
          return;
        }
        setCreated((await create.mutateAsync(name.trim())).key);
      }
      setNaming(false);
      setFirstKey(false);
      setName("");
    } catch (error) {
      if (firstPasskey.caught(error)) return;
      if (!ios && error instanceof ApiError && error.code === "split_keys_unsupported") {
        // Split keys were turned on since the page read them: the next try makes the key here.
        void split.refetch();
        toast.error(switched);
        return;
      }
      toast.error(messageOf(error, `Could not create the ${kind}`));
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  };

  const confirmRevoke = async () => {
    if (!revoking) return;
    try {
      await revoke.mutateAsync(revoking);
      toast.success(ios ? "Publishable key revoked" : "Secret key revoked");
      setRevoking(null);
    } catch (error) {
      toast.error(messageOf(error, `Could not revoke the ${kind}`));
    }
  };

  return (
    <div className="space-y-4">
      <PageAction>
        <GuardedButton
          size="sm"
          reason={unsupported ? "This browser can't use split keys." : undefined}
          onClick={() => {
            setFirstKey(false);
            setName("");
            setNaming(true);
          }}
        >
          <Plus className="size-4" />
          New key
        </GuardedButton>
      </PageAction>
      <Card>
        <CardContent className="space-y-4">
          {unsupported ? (
            <Alert variant="destructive">
              <AlertCircle />
              <AlertTitle>A supported browser is needed</AlertTitle>
              <AlertDescription>
                {UNSUPPORTED_BROWSER}
                {firstPasskey.needed ? <UnsupportedWayOut onDontUse={() => setDontUse(true)} /> : null}
              </AlertDescription>
            </Alert>
          ) : null}
          <div className="overflow-hidden rounded-md border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Name</TableHead>
                  <TableHead>Prefix</TableHead>
                  <TableHead>Created</TableHead>
                  <TableHead>Last used</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead className="w-24" />
                </TableRow>
              </TableHeader>
              <TableBody>
                {keysList.isPending ? (
                  <TableRow>
                    <TableCell colSpan={6}>
                      <Skeleton className="h-5 w-full" />
                    </TableCell>
                  </TableRow>
                ) : keysList.isError ? (
                  <TableRow>
                    <TableCell colSpan={6} className="py-8 text-center text-sm text-destructive">
                      Could not load the keys. {messageOf(keysList.error, "")}
                    </TableCell>
                  </TableRow>
                ) : list.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={6} className="py-8 text-center text-sm text-muted-foreground">
                      No {kind}s yet.
                    </TableCell>
                  </TableRow>
                ) : (
                  list.map((key) => (
                    <TableRow key={key.id}>
                      <TableCell>{key.name}</TableCell>
                      <TableCell className="font-mono text-xs">{key.key_prefix}…</TableCell>
                      <TableCell className="text-xs text-muted-foreground">
                        <RelativeTime value={key.created_at} />
                      </TableCell>
                      <TableCell className="text-xs text-muted-foreground">{formatRelative(key.last_used_at)}</TableCell>
                      <TableCell>
                        <Badge variant={key.status === "active" ? "secondary" : "outline"}>{key.status}</Badge>
                      </TableCell>
                      <TableCell className="text-right">
                        <GuardedButton
                          variant="ghost"
                          size="sm"
                          className="text-destructive"
                          aria-label={`Revoke ${key.name}`}
                          disabled={key.status !== "active" || revoke.isPending}
                          onClick={() => setRevoking(key.id)}
                        >
                          <ShieldX className="size-3.5" />
                          Revoke
                        </GuardedButton>
                      </TableCell>
                    </TableRow>
                  ))
                )}
              </TableBody>
            </Table>
          </div>
        </CardContent>
      </Card>

      <FormDialog
        open={naming}
        onOpenChange={setNaming}
        title={firstKey ? `Create the app's first ${kind}` : `Create a ${kind}`}
        description={
          firstPasskey.needed
            ? ios
              ? "Your app sends this key when it gets a token. Without it, the app's requests are refused."
              : undefined
            : browserMade
              ? "Your passkey unlocks your keys, and the key is made in this browser."
              : undefined
        }
        submitLabel={firstPasskey.confirming ? "Confirm with the passkey" : firstPasskey.needed ? "Make a passkey and create key" : "Create key"}
        pending={busy || create.isPending || inBrowser.isPending || split.isPending || (browserMade && supported === undefined)}
        disabled={!name.trim() || unsupported}
        onSubmit={() => void submit()}
      >
        {/* The dialog may open by itself for a new app, over the page's own notice. */}
        {unsupported ? (
          <Alert variant="destructive">
            <AlertCircle />
            <AlertTitle>A supported browser is needed</AlertTitle>
            <AlertDescription>
              {UNSUPPORTED_BROWSER}
              {firstPasskey.needed ? (
                <UnsupportedWayOut
                  onDontUse={() => {
                    setNaming(false);
                    setDontUse(true);
                  }}
                />
              ) : null}
            </AlertDescription>
          </Alert>
        ) : null}
        {firstPasskey.needed && !unsupported ? (
          <FirstPasskeyNote
            confirming={firstPasskey.confirming}
            onDontUse={() => {
              setNaming(false);
              setDontUse(true);
            }}
          />
        ) : null}
        <Field
          label="Key name"
          htmlFor="app-key-name"
          hint={ios ? "For example, the app version that includes it." : "Name it so you can tell keys apart in the list."}
        >
          <Input
            id="app-key-name"
            value={name}
            placeholder={ios ? "Version 1.0" : "Production Worker"}
            maxLength={100}
            autoFocus
            autoComplete="off"
            onChange={(event) => setName(event.target.value)}
          />
        </Field>
      </FormDialog>

      <SecretRevealDialog
        open={created !== null}
        title={`Copy your new ${kind} now`}
        description={
          <div className="space-y-2">
            {ios ? (
              <p>
                This key is safe to include in your app. The gateway still checks each install with App Attest. Pass it to the SDK
                as <span className="font-mono">publishableKey</span>.
              </p>
            ) : (
              <p className="font-medium">Keep this key secret. Never put it in an iOS app.</p>
            )}
            <p>
              This is the only time the key is shown.{" "}
              {browserMade ? "It was made in this browser, and the gateway never saw it." : "The gateway stores only a hash."}
            </p>
          </div>
        }
        label={ios ? "Publishable key" : "Secret key"}
        secret={created ?? ""}
        onAcknowledge={() => {
          setCreated(null);
          // The plaintext also sits in the mutations' cached results; drop it.
          create.reset();
          inBrowser.reset();
        }}
      />

      <DontUseSplitKeysDialog open={dontUse} onOpenChange={setDontUse} />

      <ConfirmDialog
        open={revoking !== null}
        onOpenChange={(open) => {
          if (!open) setRevoking(null);
        }}
        title={`Revoke ${kind}`}
        description={
          ios ? (
            <p>
              New tokens no longer carry it. While you prepare for split keys, installs that send it still get tokens, without
              the key. Once split keys are on, installs that send only this key can't get a new token.
              Tokens it already gave keep working for up to a minute, and jobs and live sessions that already started keep their
              keys until they end. This cannot be undone.
            </p>
          ) : (
            <p>Requests with this key are refused, usually within a minute. This cannot be undone.</p>
          )
        }
        confirmLabel="Revoke key"
        destructive
        pending={revoke.isPending}
        onConfirm={() => void confirmRevoke()}
      />
    </div>
  );
}
