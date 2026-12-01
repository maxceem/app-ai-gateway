import { useEffect, useRef, useState } from "react";
import { Link, useLocation, useNavigate } from "react-router-dom";
import { CreditCard, Loader2 } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { Button } from "@/components/ui/button";
import { Card, CardContent, CardHeader, CardTitle } from "@/components/ui/card";
import { AuthLayout } from "@/pages/auth-shell";
import { loadPaddleJs, type PaddleJs } from "@/lib/paddle";
import { useCapabilities } from "@/lib/queries";

const BILLING_PATH = "/billing";

/**
 * A return address from the payment link, as a console path: only one on the
 * console's own origin, so the link can never send the person to another site.
 */
export function sameOriginPath(url: string | null, origin: string): string | null {
  if (!url) return null;
  try {
    const parsed = new URL(url, origin);
    return parsed.origin === origin ? `${parsed.pathname}${parsed.search}${parsed.hash}` : null;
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
 */
export function PayPage({ loadPaddle = loadPaddleJs }: { loadPaddle?: () => Promise<PaddleJs> }) {
  const location = useLocation();
  const navigate = useNavigate();
  const capabilities = useCapabilities();
  const [failed, setFailed] = useState(false);
  const started = useRef(false);

  const params = new URLSearchParams(location.search);
  const transactionId = params.get("_ptxn");
  const token = capabilities.data?.paddleClientToken;

  useEffect(() => {
    if (started.current || !transactionId || !token) return;
    started.current = true;
    const origin = window.location.origin;
    const success = sameOriginPath(params.get("success_url"), origin) ?? BILLING_PATH;
    const cancel = sameOriginPath(params.get("cancel_url"), origin) ?? BILLING_PATH;
    let completed = false;
    loadPaddle()
      .then((paddle) => {
        if (token.startsWith("test_")) paddle.Environment.set("sandbox");
        paddle.Initialize({
          token,
          eventCallback: (event) => {
            if (event.name === "checkout.completed") {
              completed = true;
              void navigate(success, { replace: true });
            } else if (event.name === "checkout.closed" && !completed) {
              void navigate(cancel, { replace: true });
            }
          },
        });
        paddle.Checkout.open({ transactionId });
      })
      .catch(() => setFailed(true));
    // Run once: the page opens one checkout, for the link it was loaded with.
  }, [transactionId, token]);

  const problem = !transactionId
    ? "This payment link is missing its transaction. Start the payment again from Billing."
    : capabilities.isError || (capabilities.isSuccess && !token)
      ? "Payments aren't set up on this deployment."
      : failed
        ? "The payment form could not load. Check your connection, or turn off an ad blocker for this page, then reload."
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
                <Link to={BILLING_PATH}>Go to Billing</Link>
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
