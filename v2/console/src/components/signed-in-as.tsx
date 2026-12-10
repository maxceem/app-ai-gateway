import { Button } from "@/components/ui/button";
import { useSignOut } from "@/lib/queries";

/**
 * One line naming who is signed in, so the person knows which of their
 * sign-ins an approval connects, with a way to switch: it signs out, and the
 * page then offers sign-in and comes back here. The email is shown when there
 * is one, because it tells sign-ins apart better than a name.
 *
 * It sits under an approval page's card, in every state while someone is
 * signed in: the card holds only what to do, this says who is doing it.
 */
export function SignedInAs({
  user,
  onSignedOut,
}: {
  user: { name: string | null; email: string | null } | null | undefined;
  onSignedOut?: () => void;
}) {
  const signOut = useSignOut();
  return (
    <p className="text-sm text-muted-foreground">
      Signed in as{" "}
      <span className="font-medium break-all text-foreground">{user?.email ?? user?.name ?? "you"}</span>
      {" · "}
      <Button
        type="button"
        variant="link"
        className="h-auto p-0 font-normal underline underline-offset-4"
        disabled={signOut.isPending}
        onClick={() => signOut.mutate(undefined, { onSettled: onSignedOut })}
      >
        Sign out
      </Button>
    </p>
  );
}
