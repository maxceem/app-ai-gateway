import type { ReactNode } from "react";
import { Navigate, useLocation } from "react-router-dom";
import { Loader2 } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { ConsoleSessionProvider } from "@/lib/console-session";
import { loginUrlFor } from "@/lib/auth-redirect";
import { useCapabilities, useSession } from "@/lib/queries";

export function FullPageSpinner() {
  return (
    <div className="flex h-dvh items-center justify-center">
      <Loader2 className="size-5 animate-spin text-muted-foreground" />
    </div>
  );
}

/**
 * Renders its children only for a signed-in person, with the console's
 * session and capabilities read once (`ConsoleSessionProvider`). Anyone else
 * goes to sign in and comes back to this address, query included. Used by the
 * console itself and by the handoff pages that act as the person.
 */
export function SignedInOnly({ children }: { children: ReactNode }) {
  const capabilities = useCapabilities();
  const session = useSession();
  const location = useLocation();

  if (session.isPending || capabilities.isPending) return <FullPageSpinner />;

  if (session.isError || !session.data) {
    // Same query-string contract the global 401 handler uses, so both paths
    // return the person to where they were headed.
    return <Navigate to={loginUrlFor(`${location.pathname}${location.search}`)} replace />;
  }

  if (!capabilities.data) {
    return (
      <div className="mx-auto max-w-lg px-4 py-16">
        <Alert variant="destructive">
          <AlertTitle>Could not reach the gateway</AlertTitle>
          <AlertDescription>The console could not load deployment capabilities. Reload to try again.</AlertDescription>
        </Alert>
      </div>
    );
  }

  return (
    <ConsoleSessionProvider session={session.data} capabilities={capabilities.data}>
      {children}
    </ConsoleSessionProvider>
  );
}
