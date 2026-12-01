/**
 * Paddle.js, loaded from Paddle's CDN only on the payment page. Paddle asks
 * for its script to be loaded from there, not bundled.
 */

export const PADDLE_JS_URL = "https://cdn.paddle.com/paddle/v2/paddle.js";

/** The part of a Paddle.js event the payment page reads. */
export interface PaddleEvent {
  name?: string;
}

/** The part of Paddle.js the payment page uses. */
export interface PaddleJs {
  Environment: { set(environment: "sandbox"): void };
  Initialize(options: { token: string; eventCallback: (event: PaddleEvent) => void }): void;
  Checkout: { open(options: { transactionId: string }): void };
}

let loading: Promise<PaddleJs> | null = null;

/** Adds Paddle.js to the page once, and answers it when it has loaded. A failed load can be tried again. */
export function loadPaddleJs(): Promise<PaddleJs> {
  loading ??= new Promise<PaddleJs>((resolve, reject) => {
    const script = document.createElement("script");
    script.src = PADDLE_JS_URL;
    script.async = true;
    script.onload = () => {
      const paddle = (window as unknown as { Paddle?: PaddleJs }).Paddle;
      if (paddle) resolve(paddle);
      else reject(new Error("Paddle.js loaded without Paddle"));
    };
    script.onerror = () => reject(new Error("Paddle.js did not load"));
    document.head.appendChild(script);
  }).catch((error: unknown) => {
    loading = null;
    throw error;
  });
  return loading;
}
