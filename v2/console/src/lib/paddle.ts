/**
 * Paddle.js, loaded from Paddle's CDN only on the payment page. Paddle asks
 * for its script to be loaded from there, not bundled.
 */

const PADDLE_JS_URL = "https://cdn.paddle.com/paddle/v2/paddle.js";

/** The part of Paddle.js the payment page uses. */
export interface PaddleJs {
  Environment: { set(environment: "sandbox"): void };
  Initialize(options: { token: string; eventCallback: (event: { name?: string }) => void }): void;
  Checkout: {
    open(options: { transactionId: string; customer?: { email: string } }): void;
    close(): void;
  };
}

/** Adds Paddle.js to the page, and answers it when it has loaded. */
export function loadPaddleJs(): Promise<PaddleJs> {
  return new Promise<PaddleJs>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = PADDLE_JS_URL;
    script.onload = () => {
      const paddle = (window as unknown as { Paddle?: PaddleJs }).Paddle;
      if (paddle) resolve(paddle);
      else reject(new Error("Paddle.js loaded without Paddle"));
    };
    script.onerror = () => reject(new Error("Paddle.js did not load"));
    document.head.appendChild(script);
  });
}
