import { lazy, Suspense, useEffect, useState, useSyncExternalStore, type ReactNode } from "react";
import { Navigate, Route, Routes, useLocation } from "react-router-dom";
import { signOut } from "./lib/session-actions";
import { useSession } from "./lib/session";
import { SetupPage } from "./pages/SetupPage";
import { ForgotPasswordPage, ResetPasswordPage } from "./pages/PasswordPages";
import { MobileStepUpPage } from "./pages/MobileStepUpPage";
import { LoginPage } from "./pages/LoginPage";
import { InvitePage } from "./pages/InvitePage";
import { OauthAuthorizePage } from "./pages/OauthAuthorizePage";
import { PublicFormPage } from "./pages/PublicFormPage";
import { ConfirmEmailPage } from "./pages/ConfirmEmailPage";
import { ChunkErrorBoundary } from "./components/ChunkErrorBoundary";
import { t } from "@nibloft/shared";
import { AppShell, placeLoaded, preloadApp, preloadPlace, preloadRest, PublicPage, SetupAssistantPage } from "./lib/screens";
import { placeRoutes } from "./routes";
import { accountAuthorization, authorizationGeneration, authorizationVersion, subscribeAuthorization } from "./lib/offline-authorization";
import { isWaitingForServer, subscribeServerWait } from "./lib/server-identity";
import { offlineAccessMessage } from "./lib/offline-access-message";
import { returnAfterLogin } from "./lib/login-return";
import { Opening, WaitContext, type Wait } from "./page-types/Opening";

// The Notebook surface alone on a memory store, for development (src/surface/dev). The constant condition lets the
// production build drop it entirely.
const NotebookHarness = import.meta.env.DEV ? lazy(() => import("./surface/dev/NotebookHarness")) : null;
const WhiteboardHarness = import.meta.env.DEV ? lazy(() => import("./surface/dev/WhiteboardHarness")) : null;

export function App() {
  const location = useLocation();
  if (NotebookHarness && location.pathname === "/__dev/notebook") {
    return (
      <Suspense fallback={null}>
        <NotebookHarness />
      </Suspense>
    );
  }
  if (WhiteboardHarness && location.pathname === "/__dev/whiteboard") {
    return (
      <Suspense fallback={null}>
        <WhiteboardHarness />
      </Suspense>
    );
  }
  if (location.pathname === "/confirm-email") return <ConfirmEmailPage />;
  // Public links work for everyone, signed in or not.
  // So are forms opened from their public link.
  if (location.pathname.startsWith("/f/")) {
    return (
      <Routes>
        <Route path="/f/:token" element={<PublicFormPage />} />
      </Routes>
    );
  }
  if (location.pathname.startsWith("/p/")) {
    return (
      <ChunkErrorBoundary resetOn={location.key}>
        <Suspense fallback={null}>
          <Routes>
            <Route path="/p/:token" element={<PublicPage />} />
            <Route path="/p/:token/:pageId" element={<PublicPage />} />
          </Routes>
        </Suspense>
      </ChunkErrorBoundary>
    );
  }
  return <PrivateApp />;
}

/** Until there is something to show: nothing at first, and words once it takes long, which then stay for a moment. */
function PrivateApp() {
  const [wait] = useState<Wait>({});
  const screen = useScreen();
  return (
    <WaitContext.Provider value={wait}>
      <Opening type={null} ready={!!screen}>
        {screen}
      </Opening>
    </WaitContext.Provider>
  );
}

/** What to show at this address to whom the session names, or nothing while that isn't known or its code isn't there. */
function useScreen(): ReactNode {
  const { user, needsSetup, loading, signingOut, refresh } = useSession();
  useSyncExternalStore(subscribeAuthorization, authorizationVersion);
  const paused = useSyncExternalStore(subscribeServerWait, isWaitingForServer);
  const authorization = accountAuthorization();
  const location = useLocation();
  const account = user?.id;
  /** For whom the code of the app was waited for, whether it came or not. */
  const [started, setStarted] = useState<string>();
  useEffect(() => {
    if (loading) return;
    if (!user) return preloadApp();
    // At once, the app's frame and the place asked for; the rest once that is there.
    let left = false;
    void preloadPlace(window.location.pathname).then(() => left || setStarted(user.id));
    const stopRest = preloadRest(user);
    return () => {
      left = true;
      stopRest();
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- once for each account, not at each reading of the session
  }, [loading, account]);
  if (signingOut)
    return (
      <div className="flex h-full items-center justify-center p-4 text-center text-sm text-neutral-500" role="status">
        {t("offline.signOutPending")}
      </div>
    );
  if (loading) return undefined;

  if (needsSetup) {
    return (
      <Routes>
        <Route path="/setup" element={<SetupPage />} />
        <Route path="*" element={<Navigate to="/setup" replace />} />
      </Routes>
    );
  }

  if (location.pathname === "/oauth/mobile-step-up") return <MobileStepUpPage />;

  if (!user) {
    return (
      <Routes>
        <Route path="/login" element={<LoginPage />} />
        <Route path="/invite/:token" element={<InvitePage />} />
        <Route path="/forgot" element={<ForgotPasswordPage />} />
        <Route path="/reset/:token" element={<ResetPasswordPage />} />
        <Route path="*" element={<Navigate to="/login" replace state={{ from: location.pathname + location.search }} />} />
      </Routes>
    );
  }

  if (authorization === "unknown" || authorization === "locked") {
    return (
      <div className="flex h-full flex-col items-center justify-center gap-3 p-4 text-center text-sm text-neutral-500">
        <p role="status">{paused ? t("common.loading") : offlineAccessMessage()}</p>
        <div className="flex gap-2">
          <button type="button" className="rounded border px-3 py-1.5" onClick={() => void refresh()}>
            {t("surfaceSync.retry")}
          </button>
          <button type="button" className="rounded border px-3 py-1.5" onClick={() => void signOut()}>
            {t("mobileAuth.signOut")}
          </button>
        </div>
      </div>
    );
  }

  // Waited for here and not by Suspense, which keeps its loading state for 300 ms even when the code comes the next moment.
  // Only at the start: later, a place stays until the code of the next one is there (routes.tsx). The consent page needs none of it.
  if (started !== user.id && location.pathname !== "/oauth/authorize" && !placeLoaded(location.pathname)) return undefined;

  return (
    <ChunkErrorBoundary resetOn={location.key}>
      {/* For what failed to load above, and is asked for once more: words already there go on. */}
      <Suspense fallback={<Opening type={null} />}>
        <Routes key={authorizationGeneration()}>
          {/* Signed in while the login page was open: go where the visitor was headed (a consent page, a shared link). */}
          <Route path="/login" element={<Navigate to={returnAfterLogin(location.state)} replace />} />
          {/* The same after an invitation was used: to the page it was for. */}
          <Route path="/invite/:token" element={<Navigate to={returnAfterLogin(location.state)} replace />} />
          <Route path="/oauth/authorize" element={<OauthAuthorizePage />} />
          {/* The setup assistant takes the whole screen, without the sidebar. */}
          {user.role === "admin" && <Route path="/admin/setup" element={<SetupAssistantPage />} />}
          {/* The places of the app, also shown in the side pane of the split view (routes.tsx). */}
          <Route element={<AppShell />}>{placeRoutes(user)}</Route>
          <Route path="*" element={<Navigate to="/" replace />} />
        </Routes>
      </Suspense>
    </ChunkErrorBoundary>
  );
}
