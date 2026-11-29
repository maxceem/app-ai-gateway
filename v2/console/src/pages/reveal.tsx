import { useRef, useState } from "react";
import { Link, useParams } from "react-router-dom";
import { useMutation, useQuery } from "@tanstack/react-query";
import { CheckCircle2, KeyRound, Loader2 } from "lucide-react";
import type { OperationResponse } from "@contracts/catalog";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { SecretRevealDialog } from "@/components/secret-reveal-dialog";
import { AuthLayout } from "@/pages/auth-shell";
import { ApiError, call } from "@/lib/api";
import { DEFAULT_LANDING } from "@/lib/auth-redirect";
import { useSplitKeys, useSplitKeysSupport } from "@/lib/queries";
import { newAppKey, splitKeysActive, UNSUPPORTED_BROWSER, withUnlockedRoot } from "@/lib/split-keys";

/**
 * Where a person sees, once, a key an agent created for them.
 *
 * An MCP tool that creates an app-key app or an app key never answers the key:
 * it answers this page's URL, and the person who asked the agent opens it,
 * signed in as an owner or admin of the account. The page first shows what
 * would be revealed — read from the operation's status, which hands nothing
 * over — and reveals only when the person presses the button: a link that is
 * prefetched, previewed or opened by something other than them must not spend
 * the one delivery there is.
 *
 * Outside the console's shell, like the CLI's approval page, because it is a
 * page a person is sent to rather than one they navigate to. Without a session
 * the console's global handling of `401` sends them to sign in, and back here.
 * It is never framed by the console-wide rule in `v2/console/public/_headers`,
 * which covers it however it is reached, client-side navigation included.
 *
 * With split keys on, the agent's create made no key (plan step 8j): the
 * operation names only the key to make. The person makes it here, in this
 * browser, after their passkey unlocks the account's root, exactly as on an
 * app's Keys tab, and sees it once. The operation is spent before the key is
 * sent, so one request from the agent makes one key.
 */

/** What a refused reveal means to the person, by the gateway's code. */
const REFUSALS: Record<string, string> = {
  already_revealed: "This key was already revealed. It is shown only once; create a new key if it was not saved.",
  operation_expired:
    "This key can no longer be revealed: the 15 minutes to reveal it have passed, or it was revoked. Create a new key instead.",
  operation_not_found: "No operation of this account has this id. Check that you are signed in to the account the key was created in.",
  session_required: "Revealing a key needs you signed in to the console in this browser.",
  forbidden: "Only an owner or admin of the account can reveal a key.",
};

function refusal(error: unknown): string {
  if (error instanceof ApiError) return REFUSALS[error.code] ?? error.message;
  return error instanceof Error ? error.message : "The key could not be revealed.";
}

/** What the operation created, in a person's words. */
function described(status: OperationResponse<"getOperation">): { what: string; name: string | null } {
  const app = status.result?.app;
  const key = status.result?.api_key;
  if (status.kind.startsWith("app.key.add")) {
    return { what: "A new API key", name: key?.name ?? null };
  }
  return { what: app ? `The key of the new app "${app.name}"` : "The key of a new app", name: app?.id ?? null };
}

export function RevealPage() {
  const { id = "" } = useParams();
  const status = useQuery({
    queryKey: ["operation", id],
    queryFn: () => call("getOperation", { params: { id } }),
    retry: false,
    staleTime: Number.POSITIVE_INFINITY,
  });
  const [revealed, setRevealed] = useState<OperationResponse<"revealOperation"> | null>(null);
  const [saved, setSaved] = useState(false);
  const reveal = useMutation({
    mutationFn: () => call("revealOperation", { params: { id } }),
    // The answer holds the only copy of a live key.
    gcTime: 0,
    onSuccess: (result) => setRevealed(result),
  });

  if (status.isPending) {
    return (
      <RevealShell id={id}>
        <div className="flex justify-center py-6">
          <Loader2 className="size-5 animate-spin text-muted-foreground" />
        </div>
      </RevealShell>
    );
  }

  // The status is read in the account the console has selected, so an
  // operation of another of the person's accounts is not found there. The
  // reveal itself is judged in the operation's own account: let it decide.
  const elsewhere = status.isError && status.error instanceof ApiError && status.error.status === 404;

  if (!elsewhere && (status.isError || !status.data)) {
    return (
      <RevealShell id={id}>
        <Alert variant="destructive" role="alert">
          <AlertTitle>This key cannot be revealed</AlertTitle>
          <AlertDescription>{refusal(status.error)}</AlertDescription>
        </Alert>
      </RevealShell>
    );
  }

  const data = status.data;
  const { what, name } = data === undefined ? { what: "A key created for one of your accounts", name: null } : described(data);

  if (data !== undefined && data.result?.key_to_make !== undefined && data.reveal_url !== undefined) {
    return (
      <RevealShell id={id} title="Make a key">
        <MakeKeyHere id={id} status={data} />
      </RevealShell>
    );
  }

  if (saved) {
    return (
      <RevealShell id={id}>
        <Alert role="status">
          <CheckCircle2 className="size-4" />
          <AlertTitle>Key revealed</AlertTitle>
          <AlertDescription>
            It was shown once and will not be shown again. You can close this tab.
          </AlertDescription>
        </Alert>
        <Button asChild variant="outline" className="w-full">
          <Link to={DEFAULT_LANDING}>Go to your console</Link>
        </Button>
      </RevealShell>
    );
  }

  return (
    <RevealShell id={id}>
      <div className="space-y-1 text-sm">
        <p className="font-medium">{what}</p>
        {name ? <p className="font-mono text-xs text-muted-foreground break-all">{name}</p> : null}
      </div>

      {data !== undefined && data.reveal_url === undefined ? (
        <Alert role="status">
          <AlertTitle>{data.state === "completed" ? "No longer available" : "Nothing to reveal"}</AlertTitle>
          <AlertDescription>
            {/*
              Neutral on purpose: the status says only that nothing is held,
              which is as true of a key revealed already as of one whose
              window passed with nobody revealing it.
            */}
            {data.state === "completed"
              ? "This key can no longer be revealed here. A key is shown once, within 15 minutes of its creation; if it was not saved, create a new key."
              : "This operation has not created a key that can be revealed."}
          </AlertDescription>
        </Alert>
      ) : (
        <>
          <p className="text-sm text-muted-foreground">
            The key is shown once, here, and never to the agent that created it. Reveal it when you
            are ready to copy it somewhere safe.
          </p>
          {reveal.isError ? (
            <Alert variant="destructive" role="alert">
              <AlertTitle>The key was not revealed</AlertTitle>
              <AlertDescription>{refusal(reveal.error)}</AlertDescription>
            </Alert>
          ) : null}
          <Button
            className="w-full"
            disabled={reveal.isPending || reveal.isError}
            onClick={() => reveal.mutate()}
          >
            {reveal.isPending ? <Loader2 className="size-4 animate-spin" /> : <KeyRound className="size-4" />}
            Reveal the key
          </Button>
        </>
      )}

      {revealed !== null && !revealed.result.api_key ? (
        // The operation was in another of the person's accounts, and it named a key to make with split keys on.
        <Alert role="status">
          <AlertTitle>This key is made with your passkey</AlertTitle>
          <AlertDescription>
            The account it was asked in has split keys on, so the gateway made no key. Switch the console to that account and
            make the key on the app's Keys tab.
          </AlertDescription>
        </Alert>
      ) : null}
      <SecretRevealDialog
        open={revealed !== null && Boolean(revealed.result.api_key)}
        title="Copy your new key now"
        description={
          <>
            This is the only time the plaintext of{" "}
            <span className="font-medium text-foreground">{revealed?.result.api_key?.name ?? "this key"}</span>{" "}
            is available — you will not see it again. The gateway stores only a hash.
          </>
        }
        label="API key"
        secret={revealed?.result.api_key?.key ?? ""}
        onAcknowledge={() => {
          setRevealed(null);
          setSaved(true);
          // The plaintext also sits in the mutation's cached result; drop it
          // so the only copy of a live credential is the person's.
          reveal.reset();
        }}
      />
    </RevealShell>
  );
}

/**
 * Makes the key an agent asked for, with split keys on: the passkey prompt
 * first, inside the click; then the root is unlocked and the key made and
 * sealed here, and the root wiped; then the operation is spent, so a second
 * try or another tab makes no second key; and only then is the key sent:
 * its hash, public key, keyslot and tag. The key is shown once.
 */
function MakeKeyHere({ id, status }: { id: string; status: OperationResponse<"getOperation"> }) {
  const split = useSplitKeys();
  const supported = useSplitKeysSupport(true);
  const toMake = status.result!.key_to_make!;
  const appId = status.result?.app_id ?? status.result?.app?.id ?? "";
  const running = useRef(false);
  const [working, setWorking] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  const [key, setKey] = useState<string | null>(null);
  const [saved, setSaved] = useState(false);

  const make = async () => {
    if (running.current || split.data === undefined) return;
    running.current = true;
    setWorking(true);
    setProblem(null);
    try {
      const state = split.data;
      const made = await withUnlockedRoot(state, (root, rootPublicKey) => newAppKey(root, state.account_id, rootPublicKey, appId, toMake.name));
      try {
        const spent = await call("revealOperation", { params: { id } });
        if (spent.result.key_to_make === undefined) throw new Error("This link does not name a key to make.");
      } catch (error) {
        if (error instanceof ApiError && error.code === "already_revealed") throw new Error("A key was already made from this link. Ask for a new one if it was not saved.");
        throw error;
      }
      try {
        await call("addSealedAppKey", { params: { app: appId }, body: made.body });
      } catch (error) {
        const said = error instanceof Error && error.message ? error.message : "The key could not be added.";
        throw new Error(`${said} This link is used up now: make the key on the app's Keys tab instead.`);
      }
      setKey(made.key);
    } catch (error) {
      setProblem(error instanceof ApiError ? (REFUSALS[error.code] ?? error.message) : error instanceof Error ? error.message : "The key could not be made.");
    } finally {
      running.current = false;
      setWorking(false);
    }
  };

  if (saved) {
    return (
      <Alert role="status">
        <CheckCircle2 className="size-4" />
        <AlertTitle>Key made</AlertTitle>
        <AlertDescription>It was shown once and will not be shown again. You can close this tab.</AlertDescription>
      </Alert>
    );
  }

  const off = split.data !== undefined && !splitKeysActive(split.data);
  return (
    <>
      <div className="space-y-1 text-sm">
        <p className="font-medium">{status.kind.startsWith("app.key.add") ? "A new API key" : "The first key of a new app"}</p>
        <p className="font-mono text-xs text-muted-foreground break-all">
          {toMake.name} · {appId}
        </p>
      </div>
      <p className="text-sm text-muted-foreground">
        Your account has split keys on, so the gateway made no key. Make it here: your passkey unlocks your keys, this browser
        makes the key, and the gateway never sees it. It is shown once.
      </p>
      {supported === false ? (
        <Alert variant="destructive" role="alert">
          <AlertTitle>A supported browser is needed</AlertTitle>
          <AlertDescription>{UNSUPPORTED_BROWSER}</AlertDescription>
        </Alert>
      ) : null}
      {off ? (
        <Alert variant="destructive" role="alert">
          <AlertTitle>Split keys are off now</AlertTitle>
          <AlertDescription>They were turned off since this key was asked for. Make the key on the app's Keys tab instead.</AlertDescription>
        </Alert>
      ) : null}
      {split.isError ? (
        <Alert variant="destructive" role="alert">
          <AlertTitle>Could not read your split keys</AlertTitle>
          <AlertDescription>Reload the page to try again.</AlertDescription>
        </Alert>
      ) : null}
      {problem !== null ? (
        <Alert variant="destructive" role="alert">
          <AlertTitle>The key was not made</AlertTitle>
          <AlertDescription>{problem}</AlertDescription>
        </Alert>
      ) : null}
      <Button className="w-full" disabled={working || supported !== true || split.data === undefined || off} onClick={() => void make()}>
        {working ? <Loader2 className="size-4 animate-spin" /> : <KeyRound className="size-4" />}
        Make the key with your passkey
      </Button>
      <SecretRevealDialog
        open={key !== null}
        title="Copy your new key now"
        description={
          <>
            This is the only time the plaintext of <span className="font-medium text-foreground">{toMake.name}</span> is
            available — you will not see it again. The gateway stores only a hash.
          </>
        }
        label="API key"
        secret={key ?? ""}
        onAcknowledge={() => {
          setKey(null);
          setSaved(true);
        }}
      />
    </>
  );
}

function RevealShell({ id, title = "Reveal a key", children }: { id: string; title?: string; children: React.ReactNode }) {
  return (
    <AuthLayout>
      <div className="w-full max-w-sm space-y-3">
        <Card className="w-full">
          <CardHeader className="grid-rows-[auto] gap-0">
            <CardTitle>{title}</CardTitle>
          </CardHeader>
          <CardContent className="space-y-4">{children}</CardContent>
        </Card>
        <p className="px-1 font-mono text-xs break-all text-muted-foreground">{id}</p>
      </div>
    </AuthLayout>
  );
}
