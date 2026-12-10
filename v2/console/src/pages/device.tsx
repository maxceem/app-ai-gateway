import { useEffect, useRef, useState, type FormEvent } from "react";
import { Link, useLocation } from "react-router-dom";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { FormError, HandoffDone, HandoffFailed, HandoffSettled } from "@/components/handoff-message";
import { Button } from "@/components/ui/button";
import { Checkbox } from "@/components/ui/checkbox";
import { Input } from "@/components/ui/input";
import { Label } from "@/components/ui/label";
import { AccountLine, chosenAccount } from "@/components/account-line";
import { SignedInAs } from "@/components/signed-in-as";
import { UnderCard } from "@/components/under-card";
import { HandoffShell } from "@/components/handoff-shell";
import { GoogleButton } from "@/pages/auth-shell";
import { ApiError, call } from "@/lib/api";
import { authErrorMessage } from "@/lib/auth-errors";
import { loginUrlFor, signupUrlFor } from "@/lib/auth-redirect";
import { useCapabilities, useSession } from "@/lib/queries";
import type { DeviceDetails, Session } from "@/lib/types";

/**
 * Where a person approves a CLI sign-in that started on a machine without a
 * browser (the OAuth device flow). The CLI prints this page's address and a
 * short code; the person types the code here, checks it matches the one on
 * their terminal, picks an account, and allows or denies.
 *
 * The CLI may also print the address with the code already filled in
 * (`?user_code=`). The page then looks it up at once and goes straight to the
 * approval; the box is shown only for a link without a code, or a code that
 * matches nothing. Looking a code up approves nothing: a link someone else
 * sent still needs the person to tick that the code matches their terminal
 * and press Allow.
 *
 * Outside the authenticated shell, so a person who is not signed in yet is
 * offered sign-in here and brought back to this page. Never framed, by the
 * console-wide rule in `v2/console/public/_headers`.
 */
export function DevicePage() {
  const location = useLocation();
  const session = useSession();
  const prefilled = new URLSearchParams(location.search).get("user_code") ?? "";

  if (session.isPending) {
    return (
      <DeviceShell>
        <div className="flex justify-center py-6">
          <Loader2 className="size-5 animate-spin text-muted-foreground" />
        </div>
      </DeviceShell>
    );
  }

  return (
    <DeviceShell user={session.data?.user}>
      {session.data ? <DeviceFlow prefilled={prefilled} /> : <SignedOut back={`${location.pathname}${location.search}`} />}
    </DeviceShell>
  );
}

/** The card, and under it who is signed in, in every state while someone is, and the account the approval step applies to. */
function DeviceShell({ user, children }: { user?: Session["user"] | undefined; children: React.ReactNode }) {
  return (
    <HandoffShell title="Connect a CLI" lines={user ? <SignedInAs user={user} /> : null}>
      {children}
    </HandoffShell>
  );
}

/** Signing in, creating an account and Google each bring the browser back here. */
function SignedOut({ back }: { back: string }) {
  const capabilities = useCapabilities();
  return (
    <div className="space-y-4">
      <p className="text-sm text-muted-foreground">Sign in to connect this CLI to your account.</p>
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

/** The code as typed: case and separators ignored. Null when it cannot be a code. */
export function normalizeUserCode(input: string): string | null {
  const code = input.toUpperCase().replace(/[\s-]/gu, "");
  if (!/^[A-Z0-9]{8}$/u.test(code)) return null;
  return `${code.slice(0, 4)}-${code.slice(4)}`;
}

/** The request the code found, with the code that now stands as its proof. */
interface Found {
  id: string;
  userCode: string;
}

function DeviceFlow({ prefilled }: { prefilled: string }) {
  const [found, setFound] = useState<Found | null>(null);
  if (found === null) return <CodeEntry prefilled={prefilled} onFound={setFound} />;
  return <Decision found={found} onRestart={() => setFound(null)} />;
}

/**
 * Typing the code. It only finds the request, counted per network address on
 * the gateway so codes cannot be guessed in bulk.
 */
function CodeEntry({ prefilled, onFound }: { prefilled: string; onFound: (found: Found) => void }) {
  const [input, setInput] = useState(prefilled);
  const [invalid, setInvalid] = useState(false);
  // A code from the link is looked up once, on arrival; the box waits meanwhile.
  const [fromLink, setFromLink] = useState(() => normalizeUserCode(prefilled) !== null);
  const started = useRef(false);
  // Kept here rather than read from the mutation: the lookup a code from the
  // link starts may finish after a development remount has replaced it.
  const [failure, setFailure] = useState<unknown>(null);

  const lookup = useMutation({
    mutationFn: (userCode: string) => call("lookupDeviceCode", { body: { userCode } }),
  });

  const find = async (userCode: string) => {
    setFailure(null);
    try {
      const result = await lookup.mutateAsync(userCode);
      onFound({ id: result.id, userCode });
    } catch (error) {
      setFailure(error);
    }
  };

  useEffect(() => {
    if (started.current) return;
    started.current = true;
    const userCode = normalizeUserCode(prefilled);
    if (userCode !== null) void find(userCode).finally(() => setFromLink(false));
    // Only the code the page arrived with, once: typing never starts a lookup.
  }, []);

  const submit = async (event: FormEvent) => {
    event.preventDefault();
    const userCode = normalizeUserCode(input);
    setInvalid(userCode === null);
    if (userCode === null) return;
    await find(userCode);
  };

  if (fromLink) {
    return (
      <div className="flex justify-center py-6">
        <Loader2 className="size-5 animate-spin text-muted-foreground" />
      </div>
    );
  }

  return (
    <>
      <p className="text-sm text-muted-foreground">Enter the pairing code your terminal shows.</p>
      <form onSubmit={(event) => void submit(event)} className="space-y-4">
        <div className="space-y-2">
          <Label htmlFor="device-code">Pairing code</Label>
          <Input
            id="device-code"
            value={input}
            required
            autoFocus
            autoComplete="off"
            autoCapitalize="characters"
            spellCheck={false}
            maxLength={16}
            placeholder="ABCD-EFGH"
            className="font-mono tracking-widest uppercase"
            // Locked while a lookup runs, so its answer is always for the code shown.
            disabled={lookup.isPending}
            aria-invalid={invalid || undefined}
            onChange={(event) => {
              setInput(event.target.value);
              setInvalid(false);
              setFailure(null);
            }}
          />
        </div>
        {invalid ? (
          <FormError>
            A pairing code is eight letters and digits, like ABCD-EFGH.
          </FormError>
        ) : failure instanceof ApiError && failure.status === 404 ? (
          <FormError>
            No request matches that code. Check it against your terminal. If the command has finished or timed out, run
            it again for a new code.
          </FormError>
        ) : failure !== null ? (
          <FormError>
            {authErrorMessage(failure, "Could not look up the code")}
          </FormError>
        ) : null}
        <Button type="submit" className="w-full" disabled={lookup.isPending || !input.trim()}>
          {lookup.isPending ? <Loader2 className="size-4 animate-spin" /> : null}
          Continue
        </Button>
      </form>
      {/* No request is known before a code finds one, so there is nothing to decline: leaving is enough. */}
      <p className="border-t pt-4 text-sm text-muted-foreground">Did not start this? Close this tab.</p>
    </>
  );
}

type Grant = DeviceDetails["requestedGrant"];

/**
 * The request the code found: the code to compare with the terminal, the
 * client, which account it gets and with how much of the person's role, then
 * Allow or Deny.
 */
function Decision({ found, onRestart }: { found: Found; onRestart: () => void }) {
  const details = useQuery({
    queryKey: ["device", found.id],
    queryFn: () => call("getDeviceRequest", { params: { id: found.id }, body: { userCode: found.userCode } }),
    retry: false,
    staleTime: Number.POSITIVE_INFINITY,
  });
  const [answer, setAnswer] = useState<"completed" | "denied" | null>(null);

  const approve = useMutation({
    mutationFn: (body: { accountId: string; grant: Grant }) =>
      call("approveDeviceRequest", { params: { id: found.id }, body: { userCode: found.userCode, ...body } }),
    onSuccess: (result) => setAnswer(result.state),
  });
  const deny = useMutation({
    mutationFn: () => call("denyDeviceRequest", { params: { id: found.id }, body: { userCode: found.userCode } }),
    onSuccess: (result) => setAnswer(result.state),
  });

  if (details.isPending) {
    return (
      <div className="flex justify-center py-6">
        <Loader2 className="size-5 animate-spin text-muted-foreground" />
      </div>
    );
  }

  if (details.isError || !details.data) {
    return (
      <>
        <HandoffFailed title="This request can no longer be approved">
            {authErrorMessage(details.error, "It has expired or was already answered.")} Run the command
            again for a new code.
          </HandoffFailed>
        <Button type="button" variant="outline" className="w-full" onClick={onRestart}>
          Enter another code
        </Button>
      </>
    );
  }

  if (answer !== null) {
    return (
      <HandoffDone title={answer === "denied" ? "Request declined" : "Return to your terminal"}>
          {answer === "denied"
            ? "The CLI was told no. You can close this tab."
            : "Go back to your terminal: it continues by itself. You can close this tab."}
        </HandoffDone>
    );
  }

  const data = details.data;
  const error = approve.isError
    ? authErrorMessage(approve.error, "The sign-in could not be approved")
    : deny.isError
      ? authErrorMessage(deny.error, "Could not decline the sign-in")
      : null;
  const busy = approve.isPending || deny.isPending;

  return (
    <>
      {data.state !== "pending" ? (
        <Settled state={data.state} />
      ) : data.accounts.length === 0 ? (
        <HandoffFailed title="No permission">
            You don't have permission to connect the CLI. Ask an organization owner to give you access, then try
            again.
          </HandoffFailed>
      ) : (
        <AllowForm
          details={data}
          busy={busy}
          approving={approve.isPending}
          onAllow={(body) => approve.mutate(body)}
        />
      )}

      {error ? (
        <FormError>
          {error}
        </FormError>
      ) : null}

      {/* Only while the page asks for a decision: an error or a settled request has nothing to decline. */}
      {data.state === "pending" && data.accounts.length > 0 ? (
        <div className="flex items-center justify-between gap-3 border-t pt-4">
          <p className="text-sm text-muted-foreground">Did not start this?</p>
          <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => deny.mutate()}>
            {deny.isPending ? <Loader2 className="size-4 animate-spin" /> : null}
            Deny
          </Button>
        </div>
      ) : null}
    </>
  );
}

/** A request already answered, or past its ten minutes: nothing to offer. */
function Settled({ state }: { state: DeviceDetails["state"] }) {
  return (
    <HandoffSettled
      state={state}
      completed={["Already approved", "This sign-in was approved already. You can close this tab."]}
      denied={["Declined", "This sign-in was declined. Run the command again if that was a mistake."]}
      expired={["This code has expired", "Run the command again for a new code."]}
    />
  );
}

/** The code the terminal prints, large enough to compare at a glance (v1's). */
function PairingCode({ code }: { code: string }) {
  return (
    <div className="space-y-1 rounded-md border bg-muted/40 px-3 py-3 text-center">
      <p className="text-[11px] tracking-wide text-muted-foreground uppercase">Pairing code</p>
      <p className="font-mono text-3xl font-semibold tracking-[0.15em]">{code}</p>
      <p className="text-xs text-muted-foreground">
        Check that it matches the code in your terminal.
      </p>
    </div>
  );
}

/**
 * The code to compare, and under the card, the account the CLI gets
 * (`UnderCard`), after who is signed in. The account starts as the one the console works in (`chosenAccount`); with
 * several, it is named under the card and "Switch" picks another.
 *
 * Only the gateway's own CLI signs in with a code: the device flow is on for
 * it alone, never for a client `OAUTH_CLIENTS` registers. So the page names
 * no client and offers no grant: the CLI gets what it asked for.
 */
function AllowForm({
  details,
  busy,
  approving,
  onAllow,
}: {
  details: DeviceDetails;
  busy: boolean;
  approving: boolean;
  onAllow: (body: { accountId: string; grant: Grant }) => void;
}) {
  const session = useSession();
  const [matches, setMatches] = useState(false);
  const accounts = details.accounts;
  const [chosen, setChosen] = useState<string | null>(null);
  const selected = chosenAccount(accounts, chosen, session.data?.account.id);

  const submit = (event: FormEvent) => {
    event.preventDefault();
    if (selected && matches) onAllow({ accountId: selected, grant: details.requestedGrant });
  };

  return (
    <form onSubmit={submit} className="space-y-4">
      <UnderCard>
        <AccountLine accounts={accounts} value={selected} onChange={setChosen} />
      </UnderCard>
      {details.userCode ? <PairingCode code={details.userCode} /> : null}
      <div className="flex items-center gap-2">
        <Checkbox id="device-code-matches" checked={matches} onCheckedChange={(value) => setMatches(value === true)} />
        <Label htmlFor="device-code-matches" className="font-normal">
          This is the code on my terminal.
        </Label>
      </div>

      <Button type="submit" className="w-full" disabled={busy || !selected || !matches}>
        {approving ? <Loader2 className="size-4 animate-spin" /> : null}
        Allow
      </Button>
    </form>
  );
}
