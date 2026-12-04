import { useEffect, useRef, useState } from "react";
import { Link, useLocation } from "react-router-dom";
import { CreditCard, Loader2 } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { AuthLayout } from "@/pages/auth-shell";
import { signedInEmail } from "@/lib/auth";
import { loadPaddleJs, type PaddleJs } from "@/lib/paddle";
import { useCapabilities } from "@/lib/queries";

const BILLING_PATH = "/billing";

/**
 * A return address from the payment link, as the full address that was
 * checked: only one on the console's own origin, so the link can never send
 * the person to another site. Returning the whole address, not its path, keeps
 * a path like `//evil.test/x` on this origin.
 */
export function sameOriginUrl(url: string | null, origin: string): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url, origin);
    return parsed.origin === origin ? parsed.href : null;
  } catch {
    return null;
  }
}

/**
 * Where a Paddle payment link lands: `/pay?_ptxn=<transaction>`, with
 * `success_url` and `cancel_url` when the billing service added them.
 *
 * Outside the console's shell and without a sign-in, as Paddle's own links
 * expect: Paddle also sends people here from its emails, to update a payment
 * method. The page calls no gateway API except the public capabilities, which
 * hold Paddle's public client token. Paddle checks the transaction itself.
 *
 * Paddle.js opens the checkout for `_ptxn` by itself during `Initialize`, as
 * Paddle documents for a default payment link page. A checkout started from
 * Billing (its link carries `success_url`) is opened by the page instead, with
 * the signed-in person's email filled in, when there is one. Paddle lets the
 * person change it, and still asks for the country. A link from one of
 * Paddle's emails is left to Paddle: it already knows that customer.
 *
 * The page leaves with a full page load, which also takes Paddle's overlay away.
 */
export function PayPage({
  loadPaddle = loadPaddleJs,
  readEmail = signedInEmail,
  leave = (url: string) => window.location.replace(url),
}: {
  loadPaddle?: () => Promise<PaddleJs>;
  readEmail?: () => Promise<string | null>;
  leave?: (url: string) => void;
}) {
  const location = useLocation();
  const capabilities = useCapabilities();
  const [failed, setFailed] = useState<"load" | "checkout" | null>(null);
  const started = useRef(false);

  const params = new URLSearchParams(location.search);
  const transactionId = params.get("_ptxn");
  const token = capabilities.data?.paddleClientToken;

  useEffect(() => {
    if (started.current || !transactionId || !token) return;
    started.current = true;
    const origin = window.location.origin;
    const billing = `${origin}${BILLING_PATH}`;
    const success = sameOriginUrl(params.get("success_url"), origin) ?? billing;
    const cancel = sameOriginUrl(params.get("cancel_url"), origin) ?? billing;
    // Set once the page leaves, or once it shows an error and stays.
    let done = false;
    const go = (url: string) => {
      if (done) return;
      done = true;
      leave(url);
    };
    // Only a checkout started from Billing: the billing service always adds its return address.
    const email = params.get("success_url") ? readEmail().catch(() => null) : Promise.resolve(null);
    Promise.all([loadPaddle(), email])
      .then(([paddle, customerEmail]) => {
        if (token.startsWith("test_")) paddle.Environment.set("sandbox");
        paddle.Initialize({
          token,
          eventCallback: (event) => {
            if (event.name === "checkout.completed") go(success);
            else if (event.name === "checkout.closed") go(cancel);
            else if (event.name === "checkout.error" && !done) {
              // An old link, for example to a transaction the billing service has cancelled.
              // Paddle's frame would stay over the message, so it is closed, and the
              // `checkout.closed` that follows leaves nothing.
              done = true;
              paddle.Checkout.close();
              setFailed("checkout");
            }
          },
        });
        // Opening it here takes priority over Paddle's own opening for `_ptxn`.
        if (customerEmail) paddle.Checkout.open({ transactionId, customer: { email: customerEmail } });
      })
      .catch(() => setFailed("load"));
    // Run once: the page opens one checkout, for the link it was loaded with.
  }, [transactionId, token]);

  const problem = !transactionId
    ? "This payment link is missing its transaction. Start the payment again from Billing."
    : capabilities.isError || (capabilities.isSuccess && !token)
      ? "Payments aren't set up on this deployment."
      : failed === "load"
        ? "The payment form could not load. Check your connection, or turn off an ad blocker for this page, then reload."
        : failed === "checkout"
          ? "This payment can't be opened. The link may be out of date: start the payment again from Billing."
          : null;

  return (
    <AuthLayout>
      <Card className="w-full max-w-sm">
        <CardHeader className="grid-rows-[auto] gap-0">
          <CardTitle>Payment</CardTitle>
        </CardHeader>
        <CardContent className="space-y-4">
          {problem ? (
            <>
              <Alert variant="destructive" role="alert">
                <CreditCard />
                <AlertTitle>The payment can't open</AlertTitle>
                <AlertDescription>{problem}</AlertDescription>
              </Alert>
              <Button asChild variant="outline" className="w-full">
                <Link to={BILLING_PATH}>Go to plans</Link>
              </Button>
            </>
          ) : (
            <p className="flex items-center gap-2 text-sm text-muted-foreground">
              <Loader2 className="size-4 animate-spin" aria-hidden />
              Opening the payment form…
            </p>
          )}
        </CardContent>
      </Card>
    </AuthLayout>
  );
}
