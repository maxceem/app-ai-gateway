import { useRef, useState, type ReactNode } from "react";
import { AlertCircle, Plus, ShieldX } from "lucide-react";
import { toast } from "sonner";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Badge } from "@/components/ui/badge";
import { Card, CardContent, CardHeader } from "@/components/ui/card";
import { Input } from "@/components/ui/input";
import { Skeleton } from "@/components/ui/skeleton";
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@/components/ui/table";
import {
  AppAttestFields,
  IdentityProviderFields,
  SubscriptionFields,
  UserSourceFields,
  shownField,
  signInConfig,
  signInDraftOf,
  signInEdits,
  signInIssues,
  type SignInDraft,
} from "@/components/auth-fields";
import { ConfirmDialog } from "@/components/confirm-dialog";
import { Field, SectionHeader } from "@/components/field";
import { FormDialog } from "@/components/form-dialog";
import { GuardedButton } from "@/components/guarded-button";
import { LeaveGuard } from "@/components/leave-guard";
import { SaveBar } from "@/components/save-bar";
import { SecretRevealDialog } from "@/components/secret-reveal-dialog";
import { StaleDraftNotice } from "@/components/stale-draft-notice";
import { ApiError } from "@/lib/api";
import { useConsoleSession } from "@/lib/console-session";
import { formatRelative } from "@/lib/format";
import {
  useAppKeys,
  useCreateAppKey,
  useCreateAppKeyInBrowser,
  useReadSplitKeys,
  useRevokeAppKey,
  useSplitKeys,
  useSplitKeysSupport,
} from "@/lib/queries";
import { usePatchForm } from "@/lib/save-app";
import { splitKeysActive, UNSUPPORTED_BROWSER } from "@/lib/split-keys";
import type { App } from "@/lib/types";
import type { AuthenticationConfig } from "@contracts/app-config";

const readAuthentication = (app: App) => app.config.authentication as AuthenticationConfig;

/** One question of the policy, as v1's Auth policy asked it: a card headed by the question. */
function Level({ title, description, action, children }: { title: string; description?: string; action?: ReactNode; children: ReactNode }) {
  return (
    <Card>
      <CardHeader>
        <SectionHeader title={title} description={description} action={action} />
      </CardHeader>
      <CardContent className="space-y-4">{children}</CardContent>
    </Card>
  );
}

/**
 * Who may call this app, as v1's Auth policy asked it: how the app proves
 * itself, whether its users must be signed in and where, and whether they
 * must have paid. v1 showed each question on a page of its own; here they
 * are one form, saved as the fields the person changed, nothing else.
 */
export function SignInTab({ app }: { app: App }) {
  const { readOnly } = useConsoleSession();
  const form = usePatchForm<AuthenticationConfig, SignInDraft>(app, "/config/authentication", readAuthentication, {
    toDraft: (stored) => signInDraftOf(stored),
    toStored: signInConfig,
    edits: signInEdits,
  });
  const draft = form.draft;
  const issues = signInIssues(draft);
  // A refusal from the gateway is shown where it applies, until the form changes.
  const refused = form.refused;
  const refusedAt = refused?.path.startsWith("authentication.") ? refused.path.slice("authentication.".length) : null;
  // Only a refusal about a field these cards show is said beside it; any other is said above the save bar.
  const refusedHere = refusedAt !== null && shownField(refusedAt) ? refusedAt : null;
  if (refused && refusedHere !== null && !issues.has(refusedHere)) issues.set(refusedHere, refused.message);
  const disabled = readOnly || form.pending;

  return (
    <div className="space-y-4">
      <LeaveGuard dirty={form.dirty} />
      {form.stale ? <StaleDraftNotice onDiscard={form.discard} /> : null}
      {draft.appAttest !== null ? (
        <Level
          title="Application identity"
          description="An iOS application. Only builds signed with this team and bundle id can call AI providers through this gateway."
        >
          <AppAttestFields value={draft.appAttest} issues={issues} disabled={disabled} onChange={(appAttest) => form.setDraft({ ...draft, appAttest })} />
        </Level>
      ) : (
        <ServerKeys app={app} exchanged={draft.source === "issuer"} />
      )}

      <Level title="User sign-in (optional)">
        <UserSourceFields draft={draft} issues={issues} disabled={disabled} onChange={form.setDraft} />
      </Level>

      {draft.source === "issuer" ? (
        <>
          <Level title="Identity provider" description="Where your users sign in. The gateway verifies their sign-in tokens against it.">
            <IdentityProviderFields form={draft.issuer} issues={issues} disabled={disabled} onChange={(issuer) => form.setDraft({ ...draft, issuer })} />
          </Level>
          <Level
            title="Subscription check"
            description="Check that the user has paid for the app before they can call AI providers through this gateway."
          >
            <SubscriptionFields form={draft.issuer} issues={issues} disabled={disabled} onChange={(issuer) => form.setDraft({ ...draft, issuer })} />
          </Level>
        </>
      ) : null}

      {refused && refusedHere === null ? (
        <Alert variant="destructive">
          <AlertCircle />
          <AlertTitle>Not saved</AlertTitle>
          <AlertDescription>{refused.message}</AlertDescription>
        </Alert>
      ) : null}

      <SaveBar
        dirty={form.dirty}
        pending={form.pending}
        name={app.name}
        reason={
          form.stale
            ? "This app changed since you started editing. Discard your edits to load the latest version."
            : issues.size > 0
              ? "Fix the fields marked above."
              : undefined
        }
        onSave={() => void form.save("Auth policy saved")}
        onDiscard={form.discard}
      />
    </div>
  );
}

/**
 * How a server app proves itself: the API keys its backend sends, as v1's
 * Application identity showed them. With split keys on or moving, a key is
 * made in this browser after the passkey unlocks the account's keys.
 * `exchanged` is whether the app has an identity provider: the key is then
 * sent to the token exchange, not with every request.
 */
export function ServerKeys({ app, exchanged }: { app: App; exchanged: boolean }) {
  const keysList = useAppKeys(app.id);
  const create = useCreateAppKey(app.id);
  const split = useSplitKeys();
  const inBrowser = useCreateAppKeyInBrowser(app.id);
  const revoke = useRevokeAppKey(app.id);
  const [naming, setNaming] = useState(false);
  const [name, setName] = useState("");
  const [created, setCreated] = useState<string | null>(null);
  const [revoking, setRevoking] = useState<string | null>(null);
  const list = keysList.data?.keys ?? [];
  const browserMade = splitKeysActive(split.data);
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
      if (splitKeysActive(state)) {
        setCreated(await inBrowser.mutateAsync({ split: state, name: name.trim() }));
      } else {
        // Read again first: another tab may have turned split keys on, and the server would then make a key it sees.
        // Only an answer that says off in so many words lets the server make the key.
        const fresh = await readSplitKeys().catch(() => undefined);
        if (fresh?.mode !== "off") {
          toast.error(splitKeysActive(fresh) ? switched : unknown);
          return;
        }
        setCreated((await create.mutateAsync(name.trim())).key);
      }
      setNaming(false);
      setName("");
    } catch (error) {
      if (error instanceof ApiError && error.code === "split_keys_unsupported") {
        // Split keys were turned on since the page read them: the next try makes the key here.
        void split.refetch();
        toast.error(switched);
        return;
      }
      toast.error(error instanceof Error ? error.message : "Could not create the API key");
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  };

  const confirmRevoke = async () => {
    if (!revoking) return;
    try {
      await revoke.mutateAsync(revoking);
      toast.success("API key revoked");
      setRevoking(null);
    } catch (error) {
      toast.error(error instanceof Error ? error.message : "Could not revoke the API key");
    }
  };

  return (
    <>
      <Level
        title="Application identity"
        description="A server application. Your backend proves itself with one of these API keys."
        action={
          <GuardedButton
            size="sm"
            reason={unsupported ? "This browser can't use split keys." : undefined}
            onClick={() => {
              setName("");
              setNaming(true);
            }}
          >
            <Plus className="size-4" />
            New key
          </GuardedButton>
        }
      >
        {exchanged ? null : (
          <p className="text-xs text-muted-foreground">
            Your backend sends one of these keys as an Authorization bearer credential. Revoking takes effect within a minute.
          </p>
        )}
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
                <TableHead>Prefix</TableHead>
                <TableHead>Last used</TableHead>
                <TableHead>Status</TableHead>
                <TableHead className="w-24" />
              </TableRow>
            </TableHeader>
            <TableBody>
              {keysList.isPending ? (
                <TableRow>
                  <TableCell colSpan={5}>
                    <Skeleton className="h-5 w-full" />
                  </TableCell>
                </TableRow>
              ) : keysList.isError ? (
                <TableRow>
                  <TableCell colSpan={5} className="py-8 text-center text-sm text-destructive">
                    Could not load the keys. {keysList.error instanceof Error ? keysList.error.message : ""}
                  </TableCell>
                </TableRow>
              ) : list.length === 0 ? (
                <TableRow>
                  <TableCell colSpan={5} className="py-8 text-center text-sm text-muted-foreground">
                    No API keys yet.
                  </TableCell>
                </TableRow>
              ) : (
                list.map((key) => (
                  <TableRow key={key.id}>
                    <TableCell>{key.name}</TableCell>
                    <TableCell className="font-mono text-xs">{key.key_prefix}…</TableCell>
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
                        disabled={key.status === "revoked" || revoke.isPending}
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
      </Level>

      <FormDialog
        open={naming}
        onOpenChange={setNaming}
        title="Create an API key"
        description={browserMade ? "Your passkey unlocks your keys, and the key is made in this browser." : undefined}
        submitLabel="Create key"
        pending={busy || create.isPending || inBrowser.isPending || split.isPending || (browserMade && supported === undefined)}
        disabled={!name.trim() || unsupported}
        onSubmit={() => void submit()}
      >
        <Field label="Key name" htmlFor="api-key-name" hint="Name it so you can tell keys apart in the list.">
          <Input
            id="api-key-name"
            value={name}
            placeholder="Production Worker"
            maxLength={100}
            autoFocus
            autoComplete="off"
            onChange={(event) => setName(event.target.value)}
          />
        </Field>
      </FormDialog>

      <SecretRevealDialog
        open={created !== null}
        title="Copy your new key now"
        description={
          browserMade ? (
            <>This is the only time the key is available — you will not see it again. It was made in this browser, and the gateway never saw it.</>
          ) : (
            <>This is the only time the key is available — you will not see it again. The gateway stores only a hash.</>
          )
        }
        label="API key"
        secret={created ?? ""}
        onAcknowledge={() => {
          setCreated(null);
          // The plaintext also sits in the mutations' cached results; drop it.
          create.reset();
          inBrowser.reset();
        }}
      />

      <ConfirmDialog
        open={revoking !== null}
        onOpenChange={(open) => {
          if (!open) setRevoking(null);
        }}
        title="Revoke API key"
        description={<p>Requests with this key are refused, usually within a minute. This cannot be undone.</p>}
        confirmLabel="Revoke key"
        destructive
        pending={revoke.isPending}
        onConfirm={() => void confirmRevoke()}
      />
    </>
  );
}
