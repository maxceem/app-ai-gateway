import { useEffect, useRef, useState } from "react";
import { useLocation, useNavigate, useParams } from "react-router-dom";
import { useMutation, useQuery } from "@tanstack/react-query";
import { Loader2 } from "lucide-react";
import { FormError, HandoffDone, HandoffFailed, HandoffSettled } from "@/components/handoff-message";
import { Button } from "@/components/ui/button";
import { HandoffShell } from "@/components/handoff-shell";
import { KeyShownOnce } from "@/components/key-shown-once";
import { MakeKeyNotes, useMakeAppKey } from "@/components/make-app-key";
import { OrganizationLine } from "@/components/organization-line";
import { PasskeyLabel } from "@/components/passkey-label";
import { SignedInAs } from "@/components/signed-in-as";
import { DontUseSplitKeysDialog } from "@/components/split-keys-choice";
import { ApiError, call } from "@/lib/api";
import { useConsoleSession } from "@/lib/console-session";
import { useApp, useSelectAccount } from "@/lib/queries";
import { clearStoredProof, readStoredProof, writeStoredProof } from "@/lib/stored-proof";
import type { App } from "@/lib/types";

/**
 * Where a person makes an app key a CLI or agent asked for, with split keys
 * on: `agw app add`, `agw app key add`, or the MCP tools. The key is made in
 * this browser with the person's passkey, the same way as on the Keys page
 * (`useMakeAppKey`), and shown once here. Whoever asked learns the key's name
 * and id, never the key.
 *
 * The link names the step (`/app-key/:id`), its app and account, and its
 * proof, in the query rather than the fragment so it survives signing in on
 * the way. The proof alone does nothing: reading, completing or declining the
 * step needs this person's own session as an owner or admin of the account,
 * and the key needs their passkey. It is kept for this tab and taken out of
 * the address on arrival, so a reload still works.
 */

const APP_PARAM = "app";
const ACCOUNT_PARAM = "account_id";
const PROOF_PARAM = "proof";
/** How long a step waits, until its details say exactly. */
const PENDING_WINDOW_MS = 15 * 60_000;

const storageKeyFor = (id: string) => `app-ai-gateway:app-key:${id}`;

interface Link {
  app: string;
  account: string | null;
  proof: string;
}

function arrived(id: string, search: string): Link | null {
  const params = new URLSearchParams(search);
  const app = params.get(APP_PARAM);
  const proof = params.get(PROOF_PARAM);
  if (app && proof) {
    const link = { app, account: params.get(ACCOUNT_PARAM), proof };
    writeStoredProof(storageKeyFor(id), { token: JSON.stringify(link), expiresAt: Date.now() + PENDING_WINDOW_MS });
    return link;
  }
  try {
    const stored = JSON.parse(readStoredProof(storageKeyFor(id))?.token ?? "null") as Link | null;
    return stored && typeof stored.app === "string" && typeof stored.proof === "string" ? stored : null;
  } catch {
    return null;
  }
}

/** What a refusal means to the person, by the gateway's code. A wrong proof is answered as nothing waiting. */
function refusal(error: unknown): string {
  if (!(error instanceof ApiError)) return error instanceof Error ? error.message : "Something went wrong. Try again.";
  if (error.status === 404 && error.code !== "key_not_found") return "Nothing is waiting at this link. Open the whole link you were given, or ask for a new one.";
  if (error.status === 410) return "This link has expired. Ask for a new one.";
  return error.message;
}

export function AppKeyPage() {
  const { id = "" } = useParams();
  const location = useLocation();
  const navigate = useNavigate();
  const { session, account, accounts, canManage } = useConsoleSession();
  const [link] = useState(() => arrived(id, location.search));
  const select = useSelectAccount();

  // The request belongs to one organization; this tab acts in it, switching once if it was in another.
  const elsewhere = link?.account != null && link.account !== account.id;
  const member = elsewhere ? accounts.find((entry) => entry.id === link.account) : undefined;
  const switching = useRef(false);
  useEffect(() => {
    if (!elsewhere || member === undefined || switching.current) return;
    switching.current = true;
    select.mutate(member.id);
  }, [elsewhere, member, select]);

  // The step leaves the address bar once it is kept and the tab is in its organization.
  useEffect(() => {
    if (elsewhere || location.search === "") return;
    void navigate(location.pathname, { replace: true });
  }, [elsewhere, location.pathname, location.search, navigate]);

  const lines = elsewhere ? null : (
    <>
      <SignedInAs user={session.user} />
      <OrganizationLine name={account.name} organizations={accounts.length} />
    </>
  );

  if (link === null) {
    return (
      <HandoffShell title="Make an app key" lines={<SignedInAs user={session.user} />}>
        <HandoffFailed title="This link is missing its proof">Open the full link your CLI or agent gave you.</HandoffFailed>
      </HandoffShell>
    );
  }
  if (elsewhere && member !== undefined && !select.isError) {
    return (
      <HandoffShell title="Make an app key">
        <Spinner />
      </HandoffShell>
    );
  }
  // An edge case: belonging to several organizations, or a member's role, is never offered, so it may name them here.
  if (elsewhere || !canManage) {
    return (
      <HandoffShell title="Make an app key" lines={<SignedInAs user={session.user} />}>
        <HandoffFailed title="No permission">
            {select.isError
              ? `Could not switch to this key's organization. ${refusal(select.error)}`
              : "You don't have permission to make this key. Ask an organization owner or admin to make it."}
          </HandoffFailed>
      </HandoffShell>
    );
  }
  return <AppKeyStep id={id} link={link} lines={lines} />;
}

function Spinner() {
  return (
    <div className="flex justify-center py-6">
      <Loader2 className="size-5 animate-spin text-muted-foreground" />
    </div>
  );
}

function AppKeyStep({ id, link, lines }: { id: string; link: Link; lines: React.ReactNode }) {
  const app = useApp(link.app);
  const details = useQuery({
    queryKey: ["app-key-step", link.app, id],
    queryFn: () => call("getAppKeyHandoff", { params: { app: link.app, id }, body: { proof: link.proof } }),
    retry: false,
    staleTime: Number.POSITIVE_INFINITY,
  });
  const data = details.data;
  useEffect(() => {
    if (details.isError || (data !== undefined && data.state !== "pending")) clearStoredProof(storageKeyFor(id));
    else if (data !== undefined) writeStoredProof(storageKeyFor(id), { token: JSON.stringify(link), expiresAt: Date.parse(data.expiresAt) });
  }, [data, details.isError, id, link]);

  if (details.isPending || app.isPending) {
    return (
      <HandoffShell title="Make an app key" lines={lines}>
        <Spinner />
      </HandoffShell>
    );
  }
  if (details.isError || !data || app.isError || !app.data) {
    return (
      <HandoffShell title="Make an app key" lines={lines}>
        <HandoffFailed title="This request can no longer be answered">{refusal(details.error ?? app.error)}</HandoffFailed>
      </HandoffShell>
    );
  }
  return <MakeKeyCard id={id} link={link} app={app.data.app} name={data.name} state={data.state} lines={lines} />;
}

/** The step, once its app is known: the kind of key, and so the words, follow the app. */
function MakeKeyCard({
  id,
  link,
  app,
  name,
  state,
  lines,
}: {
  id: string;
  link: Link;
  app: App;
  name: string;
  state: string;
  lines: React.ReactNode;
}) {
  const ios = app.config.authentication.type === "apple_app_attest";
  const maker = useMakeAppKey(app.id, ios);
  const [made, setMade] = useState<{ key: string } | null>(null);
  const [told, setTold] = useState<boolean | null>(null);
  const [answer, setAnswer] = useState<"saved" | "denied" | null>(null);
  const title = `Make a ${maker.words.one}`;

  const complete = useMutation({
    mutationFn: (keyId: string) => call("completeAppKeyHandoff", { params: { app: app.id, id }, body: { proof: link.proof, key_id: keyId } }),
    onSuccess: () => {
      clearStoredProof(storageKeyFor(id));
      setTold(true);
    },
    // The key is already made and shown: a failure here only means the asker was not told.
    onError: () => setTold(false),
  });
  const deny = useMutation({
    mutationFn: () => call("denyAppKeyHandoff", { params: { app: app.id, id }, body: { proof: link.proof } }),
    onSuccess: () => {
      clearStoredProof(storageKeyFor(id));
      setAnswer("denied");
    },
  });

  const create = async () => {
    const key = await maker.make(name);
    if (key === null) return;
    setMade({ key: key.key });
    complete.mutate(key.id);
  };

  if (answer === "saved") {
    return (
      <HandoffShell title={title} lines={lines}>
        <HandoffDone title="Key created">
            {told === false
              ? "The CLI or agent that asked was not told. Run the command again to have it read the new key's name and id."
              : "The CLI or agent that asked gets its name and id, never the key. You can close this tab."}
          </HandoffDone>
      </HandoffShell>
    );
  }
  if (made !== null) {
    return (
      <HandoffShell title={title} lines={lines}>
        <KeyShownOnce
          note={maker.words.note}
          label={maker.words.label}
          secret={made.key}
          onSaved={() => {
            maker.forget();
            setMade(null);
            setAnswer("saved");
          }}
        />
      </HandoffShell>
    );
  }
  const settled = answer ?? (state === "pending" ? null : state);
  if (settled !== null) {
    return (
      <HandoffShell title={title} lines={lines}>
        <HandoffSettled
          state={settled}
          completed={["Already made", "This key was made already. You can close this tab."]}
          denied={["Declined", "No key was made. Start it again from your CLI or agent if that was a mistake."]}
          expired={["This request has expired", "No key was made. Start it again from your CLI or agent."]}
        />
      </HandoffShell>
    );
  }

  const busy = maker.making || deny.isPending;
  return (
    <HandoffShell title={title} lines={lines}>
      <dl className="grid grid-cols-[auto_1fr] gap-x-4 gap-y-1 text-sm">
        <dt className="text-muted-foreground">App</dt>
        <dd className="break-all">{app.name}</dd>
        <dt className="text-muted-foreground">Name</dt>
        <dd className="break-all">{name}</dd>
      </dl>
      <MakeKeyNotes maker={maker} onDontUse={() => maker.setDontUse(true)} />
      {maker.failure !== null || deny.isError ? (
        <FormError>
          {maker.failure ?? refusal(deny.error)}
        </FormError>
      ) : null}
      <Button className="w-full" disabled={busy || maker.pending || maker.unsupported} onClick={() => void create()}>
        {/* Made in this browser, the key asks for the passkey: the passkey button, as in the Keys page's dialog. */}
        {maker.browserMade ? (
          <PasskeyLabel pending={maker.making}>{maker.actionLabel}</PasskeyLabel>
        ) : (
          <>
            {maker.making ? <Loader2 className="size-4 animate-spin" /> : null}
            {maker.actionLabel}
          </>
        )}
      </Button>
      <div className="flex items-center justify-between gap-3 border-t pt-4">
        <p className="text-sm text-muted-foreground">Did not start this?</p>
        <Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => deny.mutate()}>
          {deny.isPending ? <Loader2 className="size-4 animate-spin" /> : null}
          Deny
        </Button>
      </div>
      <DontUseSplitKeysDialog open={maker.dontUse} onOpenChange={maker.setDontUse} />
    </HandoffShell>
  );
}
