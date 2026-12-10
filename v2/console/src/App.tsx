import { Navigate, Route, Routes, useLocation } from "react-router-dom";
import { Toaster } from "@/components/ui/sonner";
import { SecretReveals } from "@/components/secret-reveal-dialog";
import { TooltipProvider } from "@/components/ui/tooltip";
import { AppShell } from "@/components/app-shell";
import { AccessPage } from "@/pages/access";
import { AppDetailPage, DEFAULT_APP_TAB } from "@/pages/app-detail";
import { AppsPage } from "@/pages/apps";
import { BillingPage } from "@/pages/billing";
import { CheckoutPage } from "@/pages/checkout";
import { PayPage } from "@/pages/pay";
import { ProvidersPage } from "@/pages/providers";
import { DEFAULT_PROVIDER_TAB, ProviderPage } from "@/pages/provider-detail";
import { ApprovePage } from "@/pages/approve";
import { DevicePage } from "@/pages/device";
import { RevealPage } from "@/pages/reveal";
import { LoginPage } from "@/pages/login";
import { OAuthConsentPage } from "@/pages/oauth-consent";
import { DEFAULT_SETTINGS_SECTION, SettingsPage } from "@/pages/settings";
import { SplitKeysSetupPage } from "@/pages/split-keys-setup";
import { SignupPage } from "@/pages/signup";
import { VerifyEmailPage } from "@/pages/verify-email";
import { FullPageSpinner, SignedInOnly } from "@/components/signed-in-only";
import { DEFAULT_LANDING, postAuthPath } from "@/lib/auth-redirect";
import { useCapabilities, useSession } from "@/lib/queries";
import { AppKeyPage } from "@/pages/app-key";

/**
 * The authenticated half of the console.
 *
 * Session and capabilities are resolved once (`SignedInOnly`) so every screen
 * below can read role and feature flags synchronously instead of guarding on
 * loading states of its own.
 */
function AuthenticatedConsole() {
  const capabilities = useCapabilities();
  return (
    <SignedInOnly>
      <AppShell>
        <Routes>
          <Route path="/" element={<Navigate to={DEFAULT_LANDING} replace />} />
          <Route path="/apps" element={<AppsPage />} />
          <Route path="/apps/:appId" element={<Navigate to={DEFAULT_APP_TAB} replace />} />
          <Route path="/apps/:appId/:tab" element={<AppDetailPage />} />
          {/* A part of a section with its own address, as in v1: Auth policy's levels. */}
          <Route path="/apps/:appId/:tab/:section" element={<AppDetailPage />} />
          <Route path="/providers" element={<ProvidersPage />} />
          {/* One provider, as one app. An address that names none, such as v1's /providers/gateways, goes back to the list. */}
          <Route path="/providers/:providerId" element={<Navigate to={DEFAULT_PROVIDER_TAB} replace />} />
          <Route path="/providers/:providerId/:tab" element={<ProviderPage />} />
          <Route path="/keys" element={<Navigate to="/access" replace />} />
          <Route path="/access" element={<AccessPage />} />
          {capabilities.data?.billing ? <Route path="/billing" element={<BillingPage />} /> : null}
          {/* Whatever the deployment sells: without billing it sends the person on to the apps. */}
          <Route path="/checkout" element={<CheckoutPage />} />
          <Route
            path="/settings"
            element={<Navigate to={`/settings/${DEFAULT_SETTINGS_SECTION}`} replace />}
          />
          <Route path="/settings/:section" element={<SettingsPage />} />
          <Route path="/split-keys" element={<SplitKeysSetupPage />} />
          <Route path="*" element={<Navigate to={DEFAULT_LANDING} replace />} />
        </Routes>
      </AppShell>
    </SignedInOnly>
  );
}

/** Sends an already-signed-in operator away from the auth screens, to where they were headed. */
function PublicOnly({ children }: { children: React.ReactNode }) {
  const session = useSession();
  const location = useLocation();
  if (session.isPending) return <FullPageSpinner />;
  if (session.isSuccess && session.data) {
    return <Navigate to={postAuthPath(location.search)} replace />;
  }
  return <>{children}</>;
}

/** Every route is at the root of the console's host, as v1's: `/login` here is `/login` in the address bar. */
export default function App() {
  return (
    <TooltipProvider>
      <Routes>
        <Route
          path="/login"
          element={
            <PublicOnly>
              <LoginPage />
            </PublicOnly>
          }
        />
        <Route
          path="/signup"
          element={
            <PublicOnly>
              <SignupPage />
            </PublicOnly>
          }
        />
        {/*
          Where an OAuth client's authorization request sends a person.
          Outside the shell: it starts with nobody signed in as often as not,
          and signing in brings them back.
        */}
        <Route path="/oauth/consent" element={<OAuthConsentPage />} />
        {/* Where a person types the code a CLI without a browser shows. Outside the shell for the same reason. */}
        <Route path="/device" element={<DevicePage />} />
        {/*
          Pages a person is sent to by an agent or the CLI: entering a key it
          asked for (the link is the authority, so no sign-in), and seeing a key
          it created, once (the person's own sign-in is the authority).
        */}
        <Route path="/approve/:id" element={<ApprovePage />} />
        <Route
          path="/reveal/:id"
          element={
            <SignedInOnly>
              <RevealPage />
            </SignedInOnly>
          }
        />
        {/* Making an app key a CLI or agent asked for, with the person's passkey (split keys on). */}
        <Route
          path="/app-key/:id"
          element={
            <SignedInOnly>
              <AppKeyPage />
            </SignedInOnly>
          }
        />
        {/* Where the link in a verification email lands. The link is the proof, so no sign-in. */}
        <Route path="/verify-email" element={<VerifyEmailPage />} />
        {/* Where a Paddle payment link lands. Paddle's own emails link here too, so no sign-in. */}
        <Route path="/pay" element={<PayPage />} />
        <Route path="*" element={<AuthenticatedConsole />} />
      </Routes>
      <Toaster position="top-center" />
      <SecretReveals />
    </TooltipProvider>
  );
}
