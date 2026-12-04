import { useState } from "react";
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
import { PageAction } from "@/components/page-action";
import { FormDialog } from "@/components/form-dialog";
import { GuardedButton } from "@/components/guarded-button";
import { RelativeTime } from "@/components/relative-time";
import { SecretRevealDialog } from "@/components/secret-reveal-dialog";
import { useCreateKeyShare, useKeyShares, useRevokeKeyShare, useSplitKeysSupport } from "@/lib/queries";
import { UNSUPPORTED_BROWSER, type SplitKeys } from "@/lib/split-keys";
import type { App } from "@/lib/types";

const messageOf = (error: unknown, fallback: string) => (error instanceof Error && error.message ? error.message : fallback);

/**
 * An App Attest app's iOS shares, for an account with split keys on or
 * moving to them (plan step 8j). A share is made in this browser after the
 * passkey unlocks the account's keys, and shown once: the gateway never sees
 * it.
 */
export function IosSharesTab({ app, split }: { app: App; split: SplitKeys }) {
  const shares = useKeyShares(app.id);
  const create = useCreateKeyShare(app.id);
  const revoke = useRevokeKeyShare(app.id);
  const supported = useSplitKeysSupport(true);
  const unsupported = supported === false;
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState("");
  const [created, setCreated] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<string | null>(null);
  const list = shares.data?.shares ?? [];

  const submit = async () => {
    try {
      setCreated(await create.mutateAsync({ split, name: name.trim() }));
      setNaming(false);
      setName("");
    } catch (error) {
      toast.error(messageOf(error, "Could not make the iOS share"));
    }
  };

  const confirmRevoke = async () => {
    if (!revoking) return;
    try {
      await revoke.mutateAsync(revoking);
      toast.success("iOS share revoked");
      setRevoking(null);
    } catch (error) {
      toast.error(messageOf(error, "Could not revoke the iOS share"));
    }
  };

  return (
    <div className="space-y-4">
      <PageAction>
        <GuardedButton size="sm" reason={unsupported ? "This browser can't use split keys." : undefined} onClick={() => setNaming(true)}>
          <Plus className="size-4" />
          New share
        </GuardedButton>
      </PageAction>
      <Card>
        <CardContent className="space-y-4">
          {unsupported ? (
            <Alert variant="destructive">
              <AlertCircle />
              <AlertTitle>A supported browser is needed</AlertTitle>
              <AlertDescription>{UNSUPPORTED_BROWSER}</AlertDescription>
            </Alert>
          ) : null}
          <div className="overflow-hidden rounded-md border">
            <Table>
              <TableHeader>
                <TableRow>
                  <TableHead>Name</TableHead>
                  <TableHead>Created</TableHead>
                  <TableHead>Last used</TableHead>
                  <TableHead>Status</TableHead>
                  <TableHead className="w-24" />
                </TableRow>
              </TableHeader>
              <TableBody>
                {shares.isPending ? (
                  <TableRow>
                    <TableCell colSpan={5}>
                      <Skeleton className="h-5 w-full" />
                    </TableCell>
                  </TableRow>
                ) : shares.isError ? (
                  <TableRow>
                    <TableCell colSpan={5} className="py-8 text-center text-sm text-destructive">
                      Could not load the iOS shares. {messageOf(shares.error, "")}
                    </TableCell>
                  </TableRow>
                ) : list.length === 0 ? (
                  <TableRow>
                    <TableCell colSpan={5} className="py-8 text-center text-sm text-muted-foreground">
                      No iOS shares yet.
                    </TableCell>
                  </TableRow>
                ) : (
                  list.map((share) => (
                    <TableRow key={share.id}>
                      <TableCell>{share.name}</TableCell>
                      <TableCell className="text-xs text-muted-foreground">
                        <RelativeTime value={share.created_at} />
                      </TableCell>
                      <TableCell className="text-xs text-muted-foreground">{share.last_used_at ? <RelativeTime value={share.last_used_at} /> : "Never"}</TableCell>
                      <TableCell>
                        <Badge variant={share.status === "active" ? "secondary" : "outline"}>{share.status}</Badge>
                      </TableCell>
                      <TableCell className="text-right">
                        <GuardedButton
                          variant="ghost"
                          size="sm"
                          className="text-destructive"
                          aria-label={`Revoke ${share.name}`}
                          disabled={share.status !== "active" || revoke.isPending}
                          onClick={() => setRevoking(share.id)}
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
        title="Make an iOS share"
        description="Your passkey unlocks your keys, and the share is made in this browser."
        submitLabel="Make share"
        pending={create.isPending || supported === undefined}
        disabled={!name.trim() || unsupported}
        onSubmit={() => void submit()}
      >
        <Field label="Share name" htmlFor="share-name" hint="For example, the app version that ships it.">
          <Input id="share-name" value={name} maxLength={100} autoFocus autoComplete="off" onChange={(event) => setName(event.target.value)} />
        </Field>
      </FormDialog>

      <SecretRevealDialog
        open={created !== null}
        title="Copy your iOS share now"
        description={
          <>
            Put it in your app's configuration and pass it to the SDK as <span className="font-mono">keyShare</span>. This is
            the only time it is shown: it was made in this browser, and the gateway never saw it.
          </>
        }
        label="iOS share"
        acknowledgeLabel="I’ve saved this share"
        secret={created ?? ""}
        onAcknowledge={() => {
          setCreated(null);
          create.reset();
        }}
      />

      <ConfirmDialog
        open={revoking !== null}
        onOpenChange={(open) => {
          if (!open) setRevoking(null);
        }}
        title="Revoke iOS share"
        description={
          <p>
            Installs that send it can't get a new token from now on. Tokens it already gave keep working for up to a minute,
            and jobs and live sessions that already started keep their keys until they end. This cannot be undone.
          </p>
        }
        confirmLabel="Revoke share"
        destructive
        pending={revoke.isPending}
        onConfirm={() => void confirmRevoke()}
      />
    </div>
  );
}
