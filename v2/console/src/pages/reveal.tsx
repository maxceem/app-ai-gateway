import { useState } from "react";
import { useParams } from "react-router-dom";
import { useMutation, useQuery } from "@tanstack/react-query";
import { KeyRound, Loader2 } from "lucide-react";
import type { OperationResponse } from "@contracts/catalog";
import { FormError, HandoffDone, HandoffFailed } from "@/components/handoff-message";
import { Button } from "@/components/ui/button";
import { HandoffShell } from "@/components/handoff-shell";
import { KeyShownOnce } from "@/components/key-shown-once";
import { OrganizationLine } from "@/components/organization-line";
import { SECRET_KEY_NOTE } from "@/components/secret-reveal-dialog";
import { SignedInAs } from "@/components/signed-in-as";
import { ApiError, call } from "@/lib/api";
import { useConsoleSession } from "@/lib/console-session";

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
 * Outside the console's shell, like the other handoff pages, because it is a
 * page a person is sent to rather than one they navigate to. It needs the
 * person signed in (`SignedInOnly`), who is sent to sign in and back here.
 * It is never framed by the console-wide rule in `v2/console/public/_headers`,
 * which covers it however it is reached, client-side navigation included.
 */

/** What a refused reveal means to the person, by the gateway's code. */
const REFUSALS: Record<string, string> = {
  already_revealed: "This key was already revealed. It is shown only once; create a new key if it was not saved.",
  operation_expired:
    "This key can no longer be revealed: the 15 minutes to reveal it have passed, or it was revoked. Create a new key instead.",
  operation_not_found: "This link matches no request of this account. Check that you are signed in to the account the key was created in.",
  session_required: "Revealing a key needs you signed in to the console in this browser.",
  forbidden: "Only an owner or admin of the account can reveal a key.",
};

function refusal(error: unknown): string {
  if (error instanceof ApiError) return REFUSALS[error.code] ?? error.message;
  return error instanceof Error ? error.message : "The key could not be revealed.";
}

/** What the operation created: its app and key, by name, where the status says. */
function described(status: OperationResponse<"getOperation">): { app: string | null; key: string | null } {
  return { app: status.result?.app?.name ?? null, key: status.result?.api_key?.name ?? null };
}

const TITLE = "Reveal a secret key";

export function RevealPage() {
  const { id = "" } = useParams();
  const { session, account, accounts } = useConsoleSession();
  const status = useQuery({
    queryKey: ["operation", id],
    queryFn: () => call("getOperation", { params: { id } }),
    retry: false,
    staleTime: Number.POSITIVE_INFINITY,
  });
  const [saved, setSaved] = useState(false);
  const reveal = useMutation({
    mutationFn: () => call("revealOperation", { params: { id } }),
    // The answer holds the only copy of a live key.
    gcTime: 0,
  });
  // The status is read in the account the console has selected, so an
  // operation of another of the person's accounts is not found there. The
  // reveal itself is judged in the operation's own account: let it decide,
  // and name no organization then.
  const elsewhere = status.isError && status.error instanceof ApiError && status.error.status === 404;
  const lines = (
    <>
      <SignedInAs user={session.user} />
      {elsewhere ? null : <OrganizationLine name={account.name} organizations={accounts.length} />}
    </>
  );

  if (status.isPending) {
    return (
      <HandoffShell title={TITLE} lines={lines}>
        <div className="flex justify-center py-6">
          <Loader2 className="size-5 animate-spin text-muted-foreground" />
        </div>
      </HandoffShell>
    );
  }

  if (!elsewhere && (status.isError || !status.data)) {
    return (
      <HandoffShell title={TITLE} lines={lines}>
        <HandoffFailed title="This key cannot be revealed">{refusal(status.error)}</HandoffFailed>
      </HandoffShell>
    );
  }

  if (saved) {
    return (
      <HandoffShell title={TITLE} lines={lines}>
        <HandoffDone title="Key saved">It won't be shown again. You can close this tab.</HandoffDone>
      </HandoffShell>
    );
  }

  const shown = reveal.data?.result.api_key?.key;
  if (shown !== undefined) {
    return (
      <HandoffShell title={TITLE} lines={lines}>
        <KeyShownOnce
          note={SECRET_KEY_NOTE}
          label="Secret key"
          secret={shown}
          onSaved={() => {
            setSaved(true);
            // The plaintext also sits in the mutation's cached result; drop it
            // so the only copy of a live credential is the person's.
            reveal.reset();
          }}
        />
      </HandoffShell>
    );
  }

  const data = status.data;
  const { app, key } = data === undefined ? { app: null, key: null } : described(data);

  return (
    <HandoffShell title={TITLE} lines={lines}>
      {app !== null || key !== null ? (
        <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
          {app !== null ? (
            <>
              <dt className="text-muted-foreground">App</dt>
              <dd className="break-all">{app}</dd>
            </>
          ) : null}
          {key !== null ? (
            <>
              <dt className="text-muted-foreground">Name</dt>
              <dd className="break-all">{key}</dd>
            </>
          ) : null}
        </dl>
      ) : null}

      {data !== undefined && data.reveal_url === undefined ? (
        // The status says only that nothing is held, which is as true of a key revealed already
        // as of one whose window passed with nobody revealing it: the words stay neutral.
        <HandoffFailed title={data.state === "completed" ? "No longer available" : "Nothing to reveal"}>
          {data.state === "completed"
            ? "This key can no longer be revealed here. A key is shown once, within 15 minutes of its creation; if it was not saved, create a new key."
            : "This request has not created a key that can be revealed."}
        </HandoffFailed>
      ) : (
        <>
          <p className="text-sm text-muted-foreground">It's shown once, here, and never to the agent that asked for it.</p>
          {reveal.isError ? (
            <FormError>
              {refusal(reveal.error)}
            </FormError>
          ) : null}
          <Button className="w-full" disabled={reveal.isPending || reveal.isError} onClick={() => reveal.mutate()}>
            {reveal.isPending ? <Loader2 className="size-4 animate-spin" /> : <KeyRound className="size-4" />}
            Reveal key
          </Button>
        </>
      )}
    </HandoffShell>
  );
}
