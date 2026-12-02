import anthropic from "@/assets/brands/anthropic.svg?raw";
import auth0 from "@/assets/brands/auth0.svg?raw";
import baseten from "@/assets/brands/baseten.svg?raw";
import bytedance from "@/assets/brands/bytedance.svg?raw";
import cerebras from "@/assets/brands/cerebras.svg?raw";
import cfAig from "@/assets/brands/cf_aig.svg?raw";
import clerk from "@/assets/brands/clerk.svg?raw";
import deepgram from "@/assets/brands/deepgram.svg?raw";
import deepseek from "@/assets/brands/deepseek.svg?raw";
import elevenlabs from "@/assets/brands/elevenlabs.svg?raw";
import fal from "@/assets/brands/fal.svg?raw";
import firebase from "@/assets/brands/firebase.svg?raw";
import fireworks from "@/assets/brands/fireworks.svg?raw";
import gemini from "@/assets/brands/gemini.svg?raw";
import groq from "@/assets/brands/groq.svg?raw";
import huggingface from "@/assets/brands/huggingface.svg?raw";
import mistral from "@/assets/brands/mistral.svg?raw";
import moonshot from "@/assets/brands/moonshot.svg?raw";
import openai from "@/assets/brands/openai.svg?raw";
import openrouter from "@/assets/brands/openrouter.svg?raw";
import perplexity from "@/assets/brands/perplexity.svg?raw";
import supabase from "@/assets/brands/supabase.svg?raw";
import together from "@/assets/brands/together.svg?raw";
import vercel from "@/assets/brands/vercel.svg?raw";
import xai from "@/assets/brands/xai.svg?raw";
import { Braces } from "lucide-react";
import { providerLabel } from "@/lib/providers";
import { cn } from "@/lib/utils";

/**
 * v1's brand marks (`brand-icon.tsx`), for the provider types and identity
 * providers v1 had marks for.
 *
 * Classes on the mark itself, not only on its wrapper. Menu and select items
 * restyle every `svg` they hold (`size-4` unless it has a `size-` class,
 * `text-muted-foreground` unless it has a `text-` one), and a brand mark is
 * neither theirs to resize nor theirs to grey out.
 */
const MARK_CLASS = "size-full text-current";

function classed(svg: string): string {
  // Trimmed: the file's trailing newline would otherwise land in the DOM as a text node.
  return svg.trim().replace("<svg", `<svg class="${MARK_CLASS}"`);
}

function marks(sources: Record<string, string>): Record<string, string> {
  return Object.fromEntries(Object.entries(sources).map(([key, svg]) => [key, classed(svg)]));
}

/**
 * The mark for each provider type, keyed by the type. A custom provider has no
 * vendor, so it gets `{}` (`ProviderIcon`), as v1's custom identity provider does.
 */
const PROVIDER_MARKS = marks({
  openai,
  anthropic,
  xai,
  gemini,
  perplexity,
  deepseek,
  groq,
  elevenlabs,
  deepgram,
  fal,
  mistral,
  together,
  fireworks,
  cerebras,
  moonshot,
  huggingface,
  baseten,
  bytedance,
  openrouter,
  vercel,
});

const CLOUDFLARE_GATEWAY_MARK = classed(cfAig);

/** The identity provider presets with a vendor, keyed by preset id. `custom` names no vendor. */
const AUTH_MARKS = marks({ firebase, supabase, auth0, clerk });

/** Whether a provider type has a mark: a vendor's, or `{}` for a custom provider. */
export function hasProviderMark(type: string): boolean {
  return type === "custom" || Object.hasOwn(PROVIDER_MARKS, type);
}

/** Whether an identity provider preset has a mark. */
export function hasAuthMark(id: string): boolean {
  return Object.hasOwn(AUTH_MARKS, id);
}

/**
 * A bundled SVG, inlined rather than shown through `<img>`: half of these
 * marks are painted with `currentColor`, which lets them read on a light and
 * a dark background alike, and an `<img>` has no colour to inherit.
 *
 * Sized in `em`, so the mark follows the text beside it. Always `aria-hidden`:
 * every caller shows the brand's name next to it.
 */
function Mark({ svg, className }: { svg: string; className?: string | undefined }) {
  return (
    <span
      aria-hidden
      className={cn("inline-flex size-[1.15em] shrink-0", className)}
      // Static, bundled files only: nothing a person types can become one.
      dangerouslySetInnerHTML={{ __html: svg }}
    />
  );
}

/** A provider type's mark, `{}` for a custom provider, or nothing for a type with none. */
export function ProviderIcon({ type, className }: { type: string; className?: string }) {
  if (type === "custom") return <Braces aria-hidden className={cn("size-[1.15em] shrink-0 text-current", className)} strokeWidth={1.8} />;
  return Object.hasOwn(PROVIDER_MARKS, type) ? <Mark svg={PROVIDER_MARKS[type]!} className={className} /> : null;
}

/** Cloudflare AI Gateway's mark. */
export function CloudflareGatewayIcon({ className }: { className?: string }) {
  return <Mark svg={CLOUDFLARE_GATEWAY_MARK} className={className} />;
}

/** An identity provider preset's mark, or nothing for one with none. */
export function AuthBrandIcon({ id, className }: { id: string; className?: string }) {
  return hasAuthMark(id) ? <Mark svg={AUTH_MARKS[id]!} className={className} /> : null;
}

/** The mark and the name together, which is how v1 named a provider type. */
export function ProviderName({ type, className }: { type: string; className?: string }) {
  return (
    <span className={cn("inline-flex items-center gap-1.5", className)}>
      <ProviderIcon type={type} />
      {providerLabel(type)}
    </span>
  );
}
