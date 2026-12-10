import { useEffect, useState, type FormEvent } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { useMutation, useQuery } from "@tanstack/react-query";
import { ArrowRight, Loader2 } from "lucide-react";
import { FormError, HandoffDone, HandoffFailed, HandoffSettled } from "@/components/handoff-message";
import { Button } from "@/components/ui/button";
import { CardTitle } from "@/components/ui/card";
import { AccountLine, chosenAccount } from "@/components/account-line";
import { ChoiceList, type Choice } from "@/components/choice-list";
import { SignedInAs } from "@/components/signed-in-as";
import { UnderCard } from "@/components/under-card";
import { HandoffShell } from "@/components/handoff-shell";
import { GoogleButton } from "@/pages/auth-shell";
import { call } from "@/lib/api";
import { authErrorMessage } from "@/lib/auth-errors";
import { loginUrlFor, signupUrlFor } from "@/lib/auth-redirect";
import { isGatewayCli } from "@/lib/oauth-client";
import { useCapabilities, useSession } from "@/lib/queries";
import type { ConsentDetails } from "@/lib/types";
import { clearStoredProof, readStoredProof, writeStoredProof } from "@/lib/stored-proof";

/**
 * Where an OAuth client's authorization request sends a person (an MCP client,
 * or the CLI on a machine with a browser): the client says who it is and what
 * it wants, and the person allows it into one of their accounts, or denies it.
 *
 * Outside the authenticated shell, because one of its states is that nobody
 * may be signed in yet:
 *
 * - signed in: the client, the grant it asked for, which account it gets and
 *   with how much of the person's role, then Allow or Deny;
 * - nobody signed in: sign in, create an account, or Google where the
 *   deployment has it, each of which brings the browser back here;
 * - refused: a person signed in who belongs to no account the client could use.
 *
 * What it offers is the gateway's verdict (`blockedBy`), so the button shown
 * and the answer pressing it gets agree. Every answer is a redirect back to
 * the client, which the page follows.
 *
 * The client's name is its own claim, and arbitrary text: it is rendered as
 * text, always beside the domain that served it, and never as anything else.
 *
 * The proof arrives in the URL fragment, which never leaves the browser. It
 * is stripped from the address bar on arrival and kept in `sessionStorage`
 * under this authorization's own path, so sign-in and Google bring the page
 * back to life.
 *
 * It must never be framed, or a page could trick a signed-in person into
 * pressing Allow. That is the console-wide `frame-ancestors 'none'` rule in
 * `v2/console/public/_headers`, not a rule of this page's own: it is often
 * reached by client-side navigation after signing in, which loads no document
 * a path-specific rule could match.
 */

/** The path this authorization's page lives at, without its proof: where sign-in returns to. */
function consentPath(id: string): string {
  return `/oauth/consent?id=${encodeURIComponent(id)}`;
}

function storageKeyFor(id: string): string {
  return `app-ai-gateway:oauth-consent:${consentPath(id)}`;
}

type Grant = ConsentDetails["requestedGrant"];

const GRANTS: Choice<Grant>[] = [
  {
    value: "manage",
    label: "Manage",
    description: "Everything your role allows: create, change and delete apps, providers and keys.",
  },
  {
    value: "read",
    label: "Read only",
    description: "Lists and inspects apps, providers and usage, but cannot change them.",
  },
];

export function OAuthConsentPage() {
  const location = useLocation();
  const navigate = useNavigate();
  const id = new URLSearchParams(location.search).get("id") ?? "";
  const storageKey = storageKeyFor(id);

  /* Resolved once, before the effect below rewrites the address bar. */
  const [token] = useState(() => location.hash.replace(/^#/, "") || readStoredProof(storageKey)?.token || "");

  useEffect(() => {
    if (!location.hash) return;
    void navigate(`${location.pathname}${location.search}`, { replace: true });
  }, [location.hash, location.pathname, location.search, navigate]);

  const details = useQuery({
    queryKey: ["oauth-consent", id],
    queryFn: () => call("getOauthConsent", { params: { id }, body: { proof: token } }),
    enabled: Boolean(id && token),
    retry: false,
    staleTime: Number.POSITIVE_INFINITY,
  });

  const data = details.data;
  useEffect(() => {
    if (!data) return;
    writeStoredProof(storageKey, { token, expiresAt: Date.parse(data.expiresAt) });
  }, [data, storageKey, token]);

  /* Where the browser is being sent: the client's redirect URI, with its code or the denial. */
  const [leaving, setLeaving] = useState<{ redirect: string; denied: boolean } | null>(null);
  const leave = (redirect: string, denied: boolean) => {
    clearStoredProof(storageKey);
    setLeaving({ redirect, denied });
    window.location.assign(redirect);
  };

  const allow = useMutation({
    mutationFn: (body: { accountId: string; grant: Grant }) =>
      call("allowOauthConsent", { params: { id }, body: { proof: token, ...body } }),
    onSuccess: (result) => leave(result.redirect, false),
  });
  const deny = useMutation({
    mutationFn: () => call("denyOauthConsent", { params: { id }, body: { proof: token } }),
    onSuccess: (result) => leave(result.redirect, true),
  });

  if (!id || !token) {
    return (
      <ConsentShell>
        <HandoffFailed title="This link is missing its proof">
            Open the full link your app sent you to, or start the connection again from your app.
          </HandoffFailed>
      </ConsentShell>
    );
  }

  if (details.isPending) {
    return (
      <ConsentShell>
        <div className="flex justify-center py-6">
          <Loader2 className="size-5 animate-spin text-muted-foreground" />
        </div>
      </ConsentShell>
    );
  }

  if (details.isError || !data) {
    return (
      <ConsentShell>
        <HandoffFailed title="This connection can no longer be approved">
            {authErrorMessage(details.error, "The link has expired or was already used.")} Start the
            connection again from your app.
          </HandoffFailed>
      </ConsentShell>
    );
  }

  if (leaving) {
    return (
      <ConsentShell client={data} viewer={data.viewer} onSignedOut={() => void details.refetch()}>
        <HandoffDone title={leaving.denied ? "Connection declined" : "Connection approved"}>Returning you to {data.redirectHost}…</HandoffDone>
        {/* The navigation normally leaves this page at once; the link is for a browser that held it back. */}
        <Button asChild variant="outline" className="w-full">
          <a href={leaving.redirect}>
            Continue to {data.redirectHost}
            <ArrowRight className="size-4" />
          </a>
        </Button>
      </ConsentShell>
    );
  }

  const error = allow.isError
    ? authErrorMessage(allow.error, "The connection could not be approved")
    : deny.isError
      ? authErrorMessage(deny.error, "Could not decline the connection")
      : null;
  const busy = allow.isPending || deny.isPending;

  return (
    <ConsentShell client={data} viewer={data.viewer} onSignedOut={() => void details.refetch()}>

      {data.state !== "pending" ? (
        <Settled state={data.state} />
      ) : data.blockedBy === "sign_in_required" ? (
        <SignedOut id={id} />
      ) : data.blockedBy === "no_account" ? (
        <NoEligibleAccount />
      ) : (
        <AllowForm
          details={data}
          busy={busy}
          allowing={allow.isPending}
          onAllow={(body) => allow.mutate(body)}
        />
      )}

      {error ? (
        <FormError>
          {error}
        </FormError>
      ) : null}

      {/* Only while the page asks for something (sign in, or decide): an error or a settled request has nothing to decline. */}
      {data.state === "pending" && data.blockedBy !== "no_account" ? (
        <div className="flex items-center justify-between gap-3 border-t pt-4">
          <p className="text-sm text-muted-foreground">Did not start this?</p>
          <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => deny.mutate()}>
            {deny.isPending ? <Loader2 className="size-4 animate-spin" /> : null}
            Deny
          </Button>
        </div>
      ) : null}
    </ConsentShell>
  );
}

/** The card, and under it who is signed in (in every state while someone is). */
function ConsentShell({
  client,
  viewer,
  onSignedOut,
  children,
}: {
  /** Who asks, once the details are in: it titles the card (`ConsentTitle`). */
  client?: Pick<ConsentDetails, "client">;
  viewer?: ConsentDetails["viewer"];
  onSignedOut?: () => void;
  children: React.ReactNode;
}) {
  return (
    <HandoffShell
      title={client ? <ConsentTitle details={client} /> : "Connect an app"}
      lines={viewer ? <SignedInAs user={viewer} onSignedOut={onSignedOut} /> : null}
    >
      {children}
    </HandoffShell>
  );
}

/**
 * Who is asking, as the card's title: only what the gateway can vouch for.
 * A client that identifies itself by a metadata document is named by the
 * domain that served it, never by the name inside it, which is its own claim:
 * any page may call itself "Claude". A client the deployment registers
 * (`OAUTH_CLIENTS`) has no domain, and its name is the deployment's own
 * configuration. The gateway's own CLI (`isGatewayCli`) is titled as the code
 * sign-in page is.
 */
function ConsentTitle({ details }: { details: Pick<ConsentDetails, "client"> }) {
  if (isGatewayCli(details.client)) return <CardTitle>Connect a CLI</CardTitle>;
  return <CardTitle className="break-words">Connect {details.client.domain ?? details.client.name}</CardTitle>;
}

/** An authorization already decided, or past its ten minutes: nothing to offer but the way back. */
function Settled({ state }: { state: ConsentDetails["state"] }) {
  return (
    <HandoffSettled
      state={state}
      completed={["Already approved", "This connection was approved already. You can close this tab."]}
      denied={["Declined", "This connection was declined. Start it again from your app if that was a mistake."]}
      expired={["This request has expired", "Start the connection again from your app."]}
    />
  );
}

/**
 * Nobody is signed in. Signing in, creating an account and Google each leave
 * this page and come back to it.
 */
function SignedOut({ id }: { id: string }) {
  const capabilities = useCapabilities();
  const back = consentPath(id);
  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">Sign in to connect this app to your account.</p>
      {capabilities.data?.googleAuth ? <GoogleButton returnPath={back} /> : null}
      <div className="grid gap-2">
        <Button asChild className="w-full">
          <Link to={loginUrlFor(back)}>Sign in</Link>
        </Button>
        {capabilities.data?.registrationOpen ? (
          <Button asChild variant="outline" className="w-full">
            <Link to={signupUrlFor(back)}>Create an account</Link>
          </Button>
        ) : null}
      </div>
    </div>
  );
}

/**
 * A signed-in person with no active organization membership. Every sign-up
 * makes one, and nothing in the product removes it, so this is an edge case
 * (a membership removed by hand) and may name organizations. Signing in as
 * somebody else is "Sign out" under the card, as on every state of this page.
 */
function NoEligibleAccount() {
  return (
    <HandoffFailed title="No permission">
        You don't have permission to connect this app. Ask an organization owner to give you access, then reload
        this page.
      </HandoffFailed>
  );
}

/**
 * How much of the person's role the app gets, and Allow. Under the card, the
 * account it gets (`UnderCard`), after who is signed in. The account starts as the one the console works
 * in (`chosenAccount`) and is named in plain text under the card; "Switch" picks
 * another. The gateway's own CLI is offered no grant (`isGatewayCli`): it
 * gets what it asked for. Any other app's grant starts at what it asked for.
 */
function AllowForm({
  details,
  busy,
  allowing,
  onAllow,
}: {
  details: ConsentDetails;
  busy: boolean;
  allowing: boolean;
  onAllow: (body: { accountId: string; grant: Grant }) => void;
}) {
  const session = useSession();
  const [chosen, setChosen] = useState<string | null>(null);
  const [grant, setGrant] = useState<Grant>(details.requestedGrant);
  const accounts = details.accounts;
  const selected = chosenAccount(accounts, chosen, session.data?.account.id);
  const ownCli = isGatewayCli(details.client);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (selected) onAllow({ accountId: selected, grant: ownCli ? details.requestedGrant : grant });
  };

  return (
    <form onSubmit={submit} className="space-y-4">
      <UnderCard>
        <AccountLine accounts={accounts} value={selected} onChange={setChosen} />
      </UnderCard>


      {ownCli ? null : (
        <div className="space-y-1">
          <p className="text-sm font-medium">What may it do?</p>
          <ChoiceList label="Grant for this app" choices={GRANTS} value={grant} onChange={setGrant} />
        </div>
      )}

      <Button type="submit" className="w-full" disabled={busy || !selected}>
        {allowing ? <Loader2 className="size-4 animate-spin" /> : null}
        Allow
      </Button>
    </form>
  );
}
