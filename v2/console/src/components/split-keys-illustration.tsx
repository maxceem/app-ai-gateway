import type { ReactNode } from "react";
import { cn } from "@/lib/utils";

/**
 * What split keys give, drawn: a key split in two, one half in the gateway
 * and the other with you and your apps, and only both together open your
 * provider keys.
 */
export function SplitKeysIllustration({ className }: { className?: string }) {
  return (
    <div
      role="img"
      aria-label="Half of the key stays in the gateway. Half of the key stays with you, inside your apps. Only together they open your provider keys."
      className={cn("mx-auto grid w-full max-w-2xl grid-cols-[1fr_auto_1fr_auto_1fr] items-center gap-x-1.5 gap-y-2 text-[11px] sm:gap-x-2.5 sm:text-sm", className)}
    >
      <Art>
        <HalfKeyGateway />
      </Art>
      <Operator>+</Operator>
      <Art>
        <HalfKeyYours />
      </Art>
      <Operator>=</Operator>
      <Art>
        <OpenLock />
      </Art>
      <Caption>Half of the key stays in the gateway</Caption>
      <span />
      <Caption>Half of the key stays with you, inside your apps</Caption>
      <span />
      <Caption strong>Only together they open your provider keys</Caption>
    </div>
  );
}

function Art({ children }: { children: ReactNode }) {
  return (
    <svg viewBox="0 12 120 72" className="mx-auto w-full max-w-36" aria-hidden>
      {children}
    </svg>
  );
}

function Caption({ children, strong = false }: { children: ReactNode; strong?: boolean }) {
  return (
    <p className={cn("self-start text-center leading-snug text-balance", strong ? "font-medium text-foreground" : "text-muted-foreground")}>
      {children}
    </p>
  );
}

function Operator({ children }: { children: ReactNode }) {
  return (
    <span aria-hidden className="text-lg font-light text-muted-foreground sm:text-xl">
      {children}
    </span>
  );
}

// The key, split in two along a zigzag, so the halves visibly fit only each
// other. Drawn in a 90 × 36 box, each half scaled up and centred in its picture.

/** The gateway's half: the key's bow and the start of its shaft. */
function HalfKeyGateway() {
  return (
    <g transform="translate(21 25) scale(1.4)" className="fill-sky-600 dark:fill-sky-400">
      <path fillRule="evenodd" d="M3 18a15 15 0 1 0 30 0a15 15 0 1 0-30 0ZM12 18a6 6 0 1 0 12 0a6 6 0 1 0-12 0Z" />
      <path d="M31 14H52L48 18L53 22H31Z" />
    </g>
  );
}

/** Your half: the rest of the shaft and the teeth. */
function HalfKeyYours() {
  return (
    <g transform="translate(-38 18) scale(1.4)" className="fill-amber-500 dark:fill-amber-400">
      <path d="M56 14H88V22H86V32H80V22H76V30H70V22H57L52 18Z" />
    </g>
  );
}

/** An open padlock: your provider keys, open. */
function OpenLock() {
  return (
    <>
      <path
        d="M48 48V30a12 12 0 0 1 24 0v-2"
        fill="none"
        strokeWidth="6"
        strokeLinecap="round"
        className="stroke-emerald-500 dark:stroke-emerald-400"
      />
      <rect x="38" y="46" width="44" height="34" rx="7" className="fill-emerald-500 dark:fill-emerald-400" />
      <circle cx="60" cy="59" r="4.5" className="fill-emerald-50 dark:fill-emerald-950" />
      <rect x="58" y="61" width="4" height="9" rx="2" className="fill-emerald-50 dark:fill-emerald-950" />
    </>
  );
}
