import { useRef, useState } from "react";
import { AlertCircle } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { FirstPasskeyConfirm, PasskeyWayOut, UnsupportedWayOut, useFirstPasskey } from "@/components/split-keys-choice";
import { PUBLISHABLE_KEY_NOTE, SECRET_KEY_NOTE } from "@/components/secret-reveal-dialog";
import { ApiError } from "@/lib/api";
import { useCreateAppKey, useCreateAppKeyInBrowser, useReadSplitKeys, useSplitKeys, useSplitKeysSupport } from "@/lib/queries";
import { keysInBrowser, UNSUPPORTED_BROWSER } from "@/lib/split-keys";

const messageOf = (error: unknown, fallback: string) => (error instanceof Error && error.message ? error.message : fallback);

/** What an app's keys are called, by kind: a server app's stay secret, an iOS app's are safe to ship. */
export function appKeyWords(ios: boolean) {
  return ios
    ? { one: "publishable key", label: "Publishable key", note: PUBLISHABLE_KEY_NOTE }
    : { one: "secret key", label: "Secret key", note: SECRET_KEY_NOTE };
}

/**
 * Making one app key, wherever a person makes it: the Keys page's dialog, a
 * new app's first key, and the page a CLI or agent sends the person to.
 *
 * With split keys on, preparing, or on by default, the key is made in this
 * browser after the passkey unlocks the account's keys, and the gateway never
 * sees it. The first key of an account with split keys on by default makes
 * its first passkey too, in the same click. With split keys off, the gateway
 * makes a server app's key, and an iOS app has none.
 *
 * `make` answers the new key, or null when the try did not make one: `failure`
 * then says why, and the caller keeps its form open for another try.
 */
export function useMakeAppKey(appId: string, ios: boolean) {
  const words = appKeyWords(ios);
  const split = useSplitKeys();
  const create = useCreateAppKey(appId);
  const inBrowser = useCreateAppKeyInBrowser(appId, ios ? "ios" : "server");
  const readSplitKeys = useReadSplitKeys();
  // An iOS app's keys are always made in the browser; a server app's only with split keys.
  const browserMade = ios || keysInBrowser(split.data);
  const firstPasskey = useFirstPasskey(split.data);
  const supported = useSplitKeysSupport(browserMade);
  const unsupported = browserMade && supported === false;
  const [failure, setFailure] = useState<string | null>(null);
  const [dontUse, setDontUse] = useState(false);
  // One attempt at a time, locked before the state is read, so a second click can't start another.
  const submitting = useRef(false);
  const [busy, setBusy] = useState(false);

  const switched = "Split keys are on for this account now, so the key is made in this browser with your passkey. Try again.";
  const unknown = "Could not read whether split keys are on for this account, so no key was made. Try again.";

  const make = async (name: string): Promise<{ id: string; key: string } | null> => {
    if (submitting.current) return null;
    submitting.current = true;
    setBusy(true);
    setFailure(null);
    try {
      const state = split.data;
      // Not knowing is never taken as off: the server would make a key it sees.
      if (state === undefined) {
        void split.refetch();
        setFailure(unknown);
        return null;
      }
      if (keysInBrowser(state)) {
        const made = await inBrowser.mutateAsync({ split: state, name, first: firstPasskey.first });
        firstPasskey.done();
        return made;
      }
      if (ios) {
        // Split keys were turned off since the page read them: an iOS app has no keys then.
        void split.refetch();
        setFailure("Split keys are off for this account, so this iOS app has no publishable keys.");
        return null;
      }
      // Read again first: another tab may have turned split keys on, and the server would then make a key it sees.
      // Only an answer that says off in so many words lets the server make the key.
      const fresh = await readSplitKeys().catch(() => undefined);
      if (fresh?.mode !== "off" || keysInBrowser(fresh)) {
        setFailure(keysInBrowser(fresh) ? switched : unknown);
        return null;
      }
      const created = await create.mutateAsync(name);
      return { id: created.id, key: created.key };
    } catch (error) {
      if (firstPasskey.caught(error)) return null;
      if (!ios && error instanceof ApiError && error.code === "split_keys_unsupported") {
        // Split keys were turned on since the page read them: the next try makes the key here.
        void split.refetch();
        setFailure(switched);
        return null;
      }
      setFailure(messageOf(error, `Could not create the ${words.one}`));
      return null;
    } finally {
      submitting.current = false;
      setBusy(false);
    }
  };

  return {
    words,
    /** Made in this browser, so the passkey is asked for. */
    browserMade,
    unsupported,
    firstPasskey,
    /** The button's words: the passkey asks once more after a first passkey that gives its key only on use. */
    actionLabel: firstPasskey.confirming ? "Confirm with the passkey" : "Create key",
    /** A try runs now. */
    making: busy,
    /** A try runs, or what it needs is still being read. */
    pending: busy || create.isPending || inBrowser.isPending || split.isPending || (browserMade && supported === undefined),
    failure,
    clearFailure: () => setFailure(null),
    make,
    /** Drops the new key from the mutations' cached results, once the person has it. */
    forget: () => {
      create.reset();
      inBrowser.reset();
    },
    /** The "Disable split keys?" confirmation, for the rare way out. */
    dontUse,
    setDontUse,
  };
}

export type AppKeyMaker = ReturnType<typeof useMakeAppKey>;

/**
 * What a key's form says beside its fields: a browser that can't use
 * passkeys, the way out after a first passkey failed, and the extra click a
 * new passkey may need. Nothing extra on the usual path.
 */
export function MakeKeyNotes({ maker, onDontUse }: { maker: AppKeyMaker; onDontUse: () => void }) {
  const { unsupported, firstPasskey, failure } = maker;
  return (
    <>
      {unsupported ? <UnsupportedBrowser maker={maker} onDontUse={onDontUse} /> : null}
      {/* Making the first passkey is part of creating the key: nothing is said before a try, and the way out only after one fails. */}
      {firstPasskey.needed && !unsupported && failure !== null && !firstPasskey.confirming ? <PasskeyWayOut onDontUse={onDontUse} /> : null}
      {firstPasskey.confirming && !unsupported ? <FirstPasskeyConfirm /> : null}
    </>
  );
}

/** A browser that can't use passkeys for split keys, with the way out while they aren't set up yet. */
export function UnsupportedBrowser({ maker, onDontUse }: { maker: AppKeyMaker; onDontUse: () => void }) {
  return (
    <Alert variant="destructive">
      <AlertCircle />
      <AlertTitle>A supported browser is needed</AlertTitle>
      <AlertDescription>
        {UNSUPPORTED_BROWSER}
        {maker.firstPasskey.needed ? <UnsupportedWayOut onDontUse={onDontUse} /> : null}
      </AlertDescription>
    </Alert>
  );
}
