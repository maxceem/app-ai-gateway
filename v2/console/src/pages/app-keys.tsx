import { useEffect, useState } from "react";
import { useLocation, useNavigate } from "react-router-dom";
import { Ban, Plus } from "lucide-react";
import { toast } from "sonner";
import { Card } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Field } from "@/components/field";
import { FormDialog } from "@/components/form-dialog";
import { GuardedButton } from "@/components/guarded-button";
import { MakeKeyNotes, UnsupportedBrowser, useMakeAppKey } from "@/components/make-app-key";
import { PageAction } from "@/components/page-action";
import { RelativeTime } from "@/components/relative-time";
import { RowAction, RowActions } from "@/components/row-actions";
import { revealSecret } from "@/components/secret-reveal-dialog";
import { DontUseSplitKeysDialog } from "@/components/split-keys-choice";
import { useAppKeys, useRevokeAppKey } from "@/lib/queries";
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
 * its first passkey too, in the same dialog. The making itself is shared
 * with the page a CLI or agent sends a person to (`useMakeAppKey`).
 */
export function AppKeysTab({ app }: { app: App }) {
  const ios = app.config.authentication.type === "apple_app_attest";
  const kind = appKeyName(app).one;
  const keysList = useAppKeys(app.id);
  const maker = useMakeAppKey(app.id, ios);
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
  const [revoking, setRevoking] = useState<string | null>(null);
  const list = keysList.data?.keys ?? [];

  /** Opens the dialog for a new key with this name. */
  const openDialog = (initial: string) => {
    setFirstKey(false);
    setName(initial);
    maker.clearFailure();
    setNaming(true);
  };

  /** The rare way out of split keys, from inside the dialog: the dialog gives way to its confirmation. */
  const dontUse = () => {
    setNaming(false);
    maker.setDontUse(true);
  };

  const submit = async () => {
    const made = await maker.make(name.trim());
    if (made === null) return;
    // Shown once, in the console's reveal dialog.
    revealSecret({
      title: `Copy your new ${kind} now`,
      description: maker.words.note,
      label: maker.words.label,
      secret: made.key,
      onAcknowledge: maker.forget,
    });
    setNaming(false);
    setFirstKey(false);
    setName("");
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
          reason={maker.unsupported ? "This browser can't use split keys." : undefined}
          onClick={() => openDialog("")}
        >
          <Plus className="size-4" />
          New key
        </GuardedButton>
      </PageAction>
      {maker.unsupported ? <UnsupportedBrowser maker={maker} onDontUse={() => maker.setDontUse(true)} /> : null}
      <Card className="overflow-hidden py-0">
        <Table>
          <TableHeader>
            <TableRow>
              <TableHead>Name</TableHead>
              <TableHead>Prefix</TableHead>
              <TableHead>Created</TableHead>
              <TableHead>Last used</TableHead>
              <TableHead>Status</TableHead>
              <TableHead className="text-right">Actions</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {keysList.isPending ? (
              [0, 1, 2].map((row) => (
                <TableRow key={row}>
                  <TableCell colSpan={6}>
                    <Skeleton className="h-5 w-full" />
                  </TableCell>
                </TableRow>
              ))
            ) : keysList.isError ? (
              <TableRow>
                <TableCell colSpan={6} className="py-10 text-center text-sm text-destructive">
                  Could not load the keys. {messageOf(keysList.error, "")}
                </TableCell>
              </TableRow>
            ) : list.length === 0 ? (
              <TableRow>
                <TableCell colSpan={6} className="py-10 text-center text-sm text-muted-foreground">
                  No {kind}s yet.
                </TableCell>
              </TableRow>
            ) : (
              list.map((key) => (
                <TableRow key={key.id}>
                  <TableCell className="max-w-64 font-medium">{key.name}</TableCell>
                  <TableCell className="font-mono text-xs">{key.key_prefix}…</TableCell>
                  <TableCell className="tabular text-muted-foreground">
                    <RelativeTime value={key.created_at} />
                  </TableCell>
                  <TableCell className="tabular text-muted-foreground">
                    {key.last_used_at ? <RelativeTime value={key.last_used_at} /> : "Never"}
                  </TableCell>
                  <TableCell>
                    {key.status === "active" ? (
                      <span className="text-foreground">Active</span>
                    ) : (
                      <span className="text-muted-foreground">Revoked</span>
                    )}
                  </TableCell>
                  <TableCell className="text-right">
                    {/* A revoked key has nothing left to act on, so it gets no menu, only a space as tall as one to keep rows even. */}
                    {key.status !== "active" ? <span aria-hidden className="inline-block size-8 align-middle" /> : (
                      <RowActions label={key.name}>
                        <RowAction destructive onSelect={() => setRevoking(key.id)}>
                          <Ban />
                          Revoke key
                        </RowAction>
                      </RowActions>
                    )}
                  </TableCell>
                </TableRow>
              ))
            )}
          </TableBody>
        </Table>
      </Card>

      <FormDialog
        open={naming}
        onOpenChange={setNaming}
        title={firstKey ? `Create the app's first ${kind}` : `Create a ${kind}`}
        error={maker.failure}
        submitLabel={maker.actionLabel}
        // Made in this browser, a key needs your passkey; with split keys off, the gateway makes it.
        passkey={maker.browserMade}
        pending={maker.pending}
        disabled={!name.trim() || maker.unsupported}
        onSubmit={() => void submit()}
      >
        {/* The dialog may open by itself for a new app, over the page's own notice. */}
        <MakeKeyNotes maker={maker} onDontUse={dontUse} />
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


      <DontUseSplitKeysDialog open={maker.dontUse} onOpenChange={maker.setDontUse} />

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
