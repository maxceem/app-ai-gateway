import { useEffect, useState, type FormEvent } from "react";
import { useLocation, useNavigate, useParams } from "react-router-dom";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Loader2, TriangleAlert } from "lucide-react";
import { FormError, HandoffDone, HandoffFailed, HandoffSettled } from "@/components/handoff-message";
import { Button } from "@/components/ui/button";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { ApiError, call } from "@/lib/api";
import { clearStoredProof, readStoredProof, writeStoredProof } from "@/lib/stored-proof";
import { SECRET_FIELD } from "@/lib/secret-field";
import { useSession } from "@/lib/queries";
import { HandoffShell } from "@/components/handoff-shell";
import { OrganizationLine } from "@/components/organization-line";

/**
 * Where a person enters a provider key an agent or the CLI asked for (v1's
 * approval page, cut to the two steps v2 has: adding a provider connection
 * and replacing its key).
 *
 * The link is the whole authority: whoever holds it may approve or decline,
 * signed in or not, and the write runs as the credential that asked for it.
 * The key goes from this page to the gateway and nowhere else: the agent that
 * sent the person here never sees it.
 *
 * The proof arrives in the URL fragment, which never leaves the browser. It
 * is stripped from the address bar on arrival and kept in `sessionStorage`
 * under this step's own path, so a reload still works.
 *
 * Outside the console's shell, like the consent page, and never framed (the
 * console-wide rule in `v2/console/public/_headers`).
 */

/** How long a step waits for its person, until its details say exactly. */
const PENDING_WINDOW_MS = 15 * 60_000;

function storageKeyFor(id: string): string {
  return `app-ai-gateway:approve:${id}`;
}

/** The card's title, the button, and what it says once done, for each kind of step. */
const HEADINGS = {
  "provider.add": "Add a provider",
  "provider.rotate-key": "Replace a provider key",
} as const;
const ACTION = {
  "provider.add": "Add provider",
  "provider.rotate-key": "Replace key",
} as const;
const DONE = {
  "provider.add": "Provider added",
  "provider.rotate-key": "Key replaced",
} as const;

/** What a refusal means to the person, by the gateway's code. */
function refusal(error: unknown): string {
  if (!(error instanceof ApiError)) return error instanceof Error ? error.message : "Something went wrong. Try again.";
  if (error.status === 404) return "Nothing is waiting at this link. Check that you opened the whole link, or ask for a new one.";
  if (error.status === 403) return "This link is not valid. Open the whole link you were given, or ask for a new one.";
  if (error.status === 410) return "This link has expired. Ask for a new one.";
  return error.message;
}

export function ApprovePage() {
  const { id = "" } = useParams();
  const location = useLocation();
  const navigate = useNavigate();
  const storageKey = storageKeyFor(id);

  /*
    Resolved once, before the effect below rewrites the address bar, and kept
    in storage at once, so a reload while the details load still has it.
  */
  const [proof] = useState(() => {
    const fromLink = location.hash.replace(/^#/, "");
    if (fromLink) writeStoredProof(storageKey, { token: fromLink, expiresAt: Date.now() + PENDING_WINDOW_MS });
    return fromLink || readStoredProof(storageKey)?.token || "";
  });

  useEffect(() => {
    if (!location.hash) return;
    void navigate(`${location.pathname}${location.search}`, { replace: true });
  }, [location.hash, location.pathname, location.search, navigate]);

  const details = useQuery({
    queryKey: ["handoff", id],
    queryFn: () => call("getHandoff", { params: { id }, body: { proof } }),
    enabled: Boolean(id && proof),
    retry: false,
    staleTime: Number.POSITIVE_INFINITY,
  });

  const data = details.data;
  useEffect(() => {
    if (!data) return;
    writeStoredProof(storageKey, { token: proof, expiresAt: Date.parse(data.expiresAt) });
  }, [data, storageKey, proof]);

  const [secret, setSecret] = useState("");
  const [cloudflareToken, setCloudflareToken] = useState("");
  const [answer, setAnswer] = useState<"completed" | "denied" | null>(null);

  const submit = useMutation({
    // Read from the fields when sent, so no key is ever kept as the
    // mutation's variables; the fields are cleared once the answer comes.
    // An empty provider key is left out: through Cloudflare it is optional.
    mutationFn: () =>
      call("submitHandoff", {
        params: { id },
        body: { proof, ...(secret.trim() === "" ? {} : { secret }), ...(cloudflareToken.trim() === "" ? {} : { cloudflareToken }) },
      }),
    gcTime: 0,
    onSuccess: () => {
      clearStoredProof(storageKey);
      setAnswer("completed");
    },
    onSettled: () => {
      setSecret("");
      setCloudflareToken("");
    },
  });
  const deny = useMutation({
    mutationFn: () => call("denyHandoff", { params: { id }, body: { proof } }),
    onSuccess: () => {
      clearStoredProof(storageKey);
      setAnswer("denied");
    },
  });

  if (!id || !proof) {
    return (
      <ApproveShell>
        <HandoffFailed title="This link is missing its proof">Open the full link your CLI or agent gave you.</HandoffFailed>
      </ApproveShell>
    );
  }

  if (details.isPending) {
    return (
      <ApproveShell>
        <div className="flex justify-center py-6">
          <Loader2 className="size-5 animate-spin text-muted-foreground" />
        </div>
      </ApproveShell>
    );
  }

  if (details.isError || !data) {
    return (
      <ApproveShell>
        <HandoffFailed title="This request can no longer be approved">{refusal(details.error)}</HandoffFailed>
      </ApproveShell>
    );
  }

  const kind = data.kind;
  const title = HEADINGS[kind];
  const lines = <ProviderOrganization name={data.account.name} />;

  if (answer === "completed") {
    return (
      <ApproveShell title={title} lines={lines}>
        <HandoffDone title={DONE[kind]}>You can close this tab.</HandoffDone>
      </ApproveShell>
    );
  }
  if (answer === "denied" || data.state !== "pending") {
    return (
      <ApproveShell title={title} lines={lines}>
        <Settled state={answer ?? data.state} />
      </ApproveShell>
    );
  }

  const { review } = data;
  const custom = review.baseUrl !== null;
  // Adding through Cloudflare AI Gateway: its token is needed, and the provider key is optional.
  const cloudflare = kind === "provider.add" ? review.cloudflareGateway : undefined;
  const busy = submit.isPending || deny.isPending;
  const ready = cloudflare ? cloudflareToken.trim() !== "" : secret.trim() !== "";
  const onSubmit = (event: FormEvent) => {
    event.preventDefault();
    if (!ready || busy) return;
    submit.mutate();
  };

  return (
    <ApproveShell title={title} lines={lines}>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
        <dt className="text-muted-foreground">Name</dt>
        <dd className="break-all">{review.name}</dd>
        <dt className="text-muted-foreground">Provider</dt>
        <dd className="break-all">{review.type}</dd>
        {cloudflare ? (
          <>
            <dt className="text-muted-foreground">Cloudflare account</dt>
            <dd className="font-mono break-all">{cloudflare.accountId}</dd>
            <dt className="text-muted-foreground">Cloudflare gateway</dt>
            <dd className="font-mono break-all">{cloudflare.gatewayId}</dd>
          </>
        ) : null}
        <dt className="text-muted-foreground">{review.destinations.length > 1 ? "URLs" : "URL"}</dt>
        <dd className="font-mono break-all">
          {review.destinations.map((destination) => (
            <div key={destination}>{destination}</div>
          ))}
        </dd>
        {custom ? (
          <dd role="note" className="col-span-2 flex gap-2 text-amber-700 dark:text-amber-400">
            <TriangleAlert className="mt-0.5 size-4 shrink-0" />
            <span>Make sure this URL is right. Every request through this provider sends your key to it.</span>
          </dd>
        ) : null}
        {review.secretHint ? (
          <>
            <dt className="text-muted-foreground">Current key</dt>
            <dd className="font-mono">…{review.secretHint}</dd>
          </>
        ) : null}
      </dl>
      <form className="space-y-4" onSubmit={onSubmit}>
        <fieldset disabled={busy} className="space-y-2">
          {cloudflare ? (
            <>
              <Label htmlFor="handoff-cloudflare-token">Cloudflare token</Label>
              <Input
                id="handoff-cloudflare-token"
                {...SECRET_FIELD}
                value={cloudflareToken}
                onChange={(event) => setCloudflareToken(event.target.value)}
              />
            </>
          ) : null}
          <Label htmlFor="handoff-secret">{cloudflare ? "Provider key (optional)" : "Provider key"}</Label>
          <Input
            id="handoff-secret"
            {...SECRET_FIELD}
            value={secret}
            onChange={(event) => setSecret(event.target.value)}
          />
          {cloudflare ? (
            <p className="text-sm text-muted-foreground">Leave it empty to use the keys stored in your Cloudflare AI Gateway.</p>
          ) : null}
          <p className="text-sm text-muted-foreground">
            {data.splitKeys
              ? "Locked with split keys: the gateway can open it only together with a key you hold, such as an app key or your passkey."
              : "Stored encrypted."}
          </p>
        </fieldset>
        <Button type="submit" className="w-full" disabled={busy || !ready}>
          {submit.isPending ? <Loader2 className="size-4 animate-spin" /> : null}
          {ACTION[kind]}
        </Button>
      </form>
      {submit.isError || deny.isError ? (
        <FormError>
          {refusal(submit.error ?? deny.error)}
        </FormError>
      ) : null}
      {/* As on the sign-in and connect pages: declining is offered only while the page asks for something. */}
      <div className="flex items-center justify-between gap-3 border-t pt-4">
        <p className="text-sm text-muted-foreground">Did not start this?</p>
        <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => deny.mutate()}>
          {deny.isPending ? <Loader2 className="size-4 animate-spin" /> : null}
          Deny
        </Button>
      </div>
    </ApproveShell>
  );
}

/** A request already answered, or past its time: nothing to offer but closing the tab. Worded as the sign-in and connect pages are. */
function Settled({ state }: { state: string }) {
  return (
    <HandoffSettled
      state={state}
      completed={["Already approved", "This request was approved already. You can close this tab."]}
      denied={["Declined", "Nothing was changed. Start it again from your CLI or agent if that was a mistake."]}
      expired={["This request has expired", "Nothing was changed. Start it again from your CLI or agent."]}
    />
  );
}

/** The organization the key goes into: the request decides it. The page needs nobody signed in, so it is named only to a signed-in person in several. */
function ProviderOrganization({ name }: { name: string }) {
  const session = useSession();
  return <OrganizationLine name={name} organizations={session.data?.accounts.length ?? 0} />;
}

/** The card, and under it the organization when that needs saying. Until the details load, a title for either kind of step. */
function ApproveShell({ title = "Enter a provider key", lines = null, children }: { title?: string; lines?: React.ReactNode; children: React.ReactNode }) {
  return (
    <HandoffShell title={title} lines={lines}>
      {children}
    </HandoffShell>
  );
}
