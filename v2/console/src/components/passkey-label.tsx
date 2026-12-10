import { Loader2 } from "lucide-react";

/**
 * The passkey figure: a person with a key. Drawn for the console, so it can
 * follow the text colour like any other icon. It marks a button whose click
 * asks for your passkey.
 */
export function PasskeyIcon({ className }: { className?: string }) {
  return (
    <svg
      viewBox="0 0 24 24"
      fill="none"
      stroke="currentColor"
      strokeWidth="2"
      strokeLinecap="round"
      strokeLinejoin="round"
      aria-hidden
      className={className}
    >
      <circle cx="9" cy="7" r="4" />
      <path d="M2 21v-1a6 6 0 0 1 10-4.5" />
      <circle cx="18" cy="13" r="2.6" />
      <path d="M18 15.6V21M18 18.5h2" />
    </svg>
  );
}

/**
 * The label of a button whose click asks for your passkey: the passkey icon
 * before the action, in the text's colour. While the button works, a spinner
 * takes the icon's place. The icon is hidden from screen readers, so the
 * button's name stays the action, and the browser's own prompt says the rest.
 */
export function PasskeyLabel({ children, pending = false }: { children: string; pending?: boolean }) {
  return (
    <>
      {pending ? <Loader2 aria-hidden className="size-4 animate-spin" /> : <PasskeyIcon className="size-4" />}
      {children}
    </>
  );
}
