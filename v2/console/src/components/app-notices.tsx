import { Link } from "react-router-dom";
import { AlertCircle, KeyRound, TriangleAlert } from "lucide-react";
import { Alert, AlertDescription, AlertTitle } from "@/components/ui/alert";
import { retiringModels, type RetiringModel } from "@/lib/app-notices";
import { providerLabel } from "@/lib/providers";
import { useAppKeys, usePrices, useProviders } from "@/lib/queries";
import type { App } from "@/lib/types";

/**
 * What the app page says above whichever section is open, as v1 did: the
 * gateway's own warnings about the app, providers it allows that you have
 * not added, models it names that are leaving our price list, and a server
 * app with no active key. Each is silent when there is nothing to say, or
 * while what it needs has not loaded. `keysInView` leaves out the keys
 * notice where the keys themselves are shown.
 */
export function AppNotices({ app, keysInView = false }: { app: App; keysInView?: boolean }) {
  return (
    <>
      <AppWarningsAlert app={app} />
      <MissingProvidersAlert app={app} />
      <RetiringModelsNotice app={app} />
      {app.config.authentication.type === "api_key" && !keysInView ? <NoKeysNotice app={app} /> : null}
    </>
  );
}

/**
 * Providers the app allows that no longer exist among yours, so those
 * requests fail with `provider_not_configured` until one is added with the
 * same slug. Non-blocking: the app itself is configured correctly.
 */
function MissingProvidersAlert({ app }: { app: App }) {
  const providers = useProviders();
  const list = providers.data?.providers;
  // Say nothing until the list is known, rather than flashing a false warning.
  if (!Array.isArray(list)) return null;
  const known = new Set(list.map((connection) => connection.slug));
  const missing = Object.keys(app.config.routing.providers).filter((slug) => !known.has(slug));
  if (missing.length === 0) return null;
  return (
    <Alert>
      <AlertCircle />
      <AlertTitle>
        No credential for <span className="font-mono">{missing.join(", ")}</span>
      </AlertTitle>
      <AlertDescription>
        <p>
          This app allows {missing.length === 1 ? "a provider" : "providers"} you have not configured, so those requests fail with{" "}
          <code className="font-mono text-xs">provider_not_configured</code>.{" "}
          <Link to="/providers" className="underline underline-offset-4">
            Add a provider key
          </Link>
          .
        </p>
      </AlertDescription>
    </Alert>
  );
}

/** The gateway's warnings about the app: behaviour that stops on a stated date. */
function AppWarningsAlert({ app }: { app: App }) {
  const warnings = app.warnings ?? [];
  if (warnings.length === 0) return null;
  return (
    <Alert role="status" className="border-amber-500/60">
      <TriangleAlert />
      <AlertTitle>{warnings.length === 1 ? "This app has a warning" : "This app has warnings"}</AlertTitle>
      <AlertDescription>
        <ul className="space-y-1">
          {warnings.map((warning) => (
            <li key={warning.code}>
              {warning.message}
              {warning.until ? <span className="text-muted-foreground"> Until {warning.until}.</span> : null}
              {warning.docs_url ? (
                <>
                  {" "}
                  <a href={warning.docs_url} target="_blank" rel="noreferrer" className="underline underline-offset-4">
                    What to change
                  </a>
                </>
              ) : null}
            </li>
          ))}
        </ul>
      </AlertDescription>
    </Alert>
  );
}

/** Models the app names that our price list says are retiring or no longer listed. */
function RetiringModelsNotice({ app }: { app: App }) {
  const providers = useProviders();
  const prices = usePrices();
  // Only once both are read; a notice never stands in the way of the page.
  const list = providers.data?.providers;
  const table = prices.data?.prices;
  if (!Array.isArray(list) || typeof table !== "object" || table === null) return null;
  const found = retiringModels(app, list, table);
  if (found.length === 0) return null;
  const retiring = found.filter((entry) => entry.retirementDate !== null);
  const unlisted = found.filter((entry) => entry.retirementDate === null);
  const where = (entry: RetiringModel) => <span className="text-muted-foreground"> Used in {entry.where.join(", ")}.</span>;
  return (
    <Alert role="status" className="border-amber-500/60">
      <TriangleAlert />
      <AlertTitle>{found.length === 1 ? "A model this app uses is leaving our price list" : "Models this app uses are leaving our price list"}</AlertTitle>
      <AlertDescription>
        {retiring.length > 0 ? (
          <>
            <p>Retiring: the provider stops serving it on the date shown. Move the app to another model before then.</p>
            <ul className="space-y-1">
              {retiring.map((entry) => (
                <li key={`${entry.type}:${entry.model}`}>
                  <span className="font-mono">{entry.model}</span> on {providerLabel(entry.type)} retires on {entry.retirementDate}.{where(entry)}
                </li>
              ))}
            </ul>
          </>
        ) : null}
        {unlisted.length > 0 ? (
          <>
            <p>Unlisted: still priced and served, but no longer offered for new apps.</p>
            <ul className="space-y-1">
              {unlisted.map((entry) => (
                <li key={`${entry.type}:${entry.model}`}>
                  <span className="font-mono">{entry.model}</span> on {providerLabel(entry.type)} is unlisted since {entry.unlistedSince}, and still priced.{where(entry)}
                </li>
              ))}
            </ul>
          </>
        ) : null}
      </AlertDescription>
    </Alert>
  );
}

/**
 * The one state that stops a key-protected app's traffic with no other sign
 * of it: no key was ever created, or every key was revoked.
 */
function NoKeysNotice({ app }: { app: App }) {
  const keys = useAppKeys(app.id);
  const list = keys.data?.keys;
  if (!Array.isArray(list) || list.some((key) => key.status === "active")) return null;
  return (
    <Alert role="status">
      <KeyRound />
      <AlertTitle>This app has no active API key</AlertTitle>
      <AlertDescription>
        Nothing can call it until one is created.{" "}
        <Link to={`/apps/${encodeURIComponent(app.id)}/sign-in`} className="underline underline-offset-4">
          Create an API key
        </Link>
      </AlertDescription>
    </Alert>
  );
}
