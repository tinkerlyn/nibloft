import { useRef, useState, type FormEvent, type ReactNode } from "react";
import {
  Link,
  useLocation,
  useSearchParams,
} from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { t, type SsoInfo } from "@nibloft/shared";
import { api, ApiError } from "../lib/api";
import { useSession } from "../lib/session";
import { AuthCard, Button, ErrorText, Field } from "../components/ui";
import { Fingerprint } from "lucide-react";
import { startAuthentication } from "@simplewebauthn/browser";
import { passkeyError, passkeysBlocked } from "../components/Passkeys";
import { hasExpiredOfflineSession } from "../lib/offline";
import { browserSignInAvailable, browserSignInMessage, cancelBrowserSignIn, signInWithBrowser } from "../lib/desktop";

export function LoginPage({ afterSignIn, ssoReturn, approvalContext, approvalCancel }: {
  afterSignIn?: () => Promise<void>;
  ssoReturn?: string;
  approvalContext?: ReactNode;
  approvalCancel?: ReactNode;
} = {}) {
  const { refresh } = useSession();
  // After signing in, go back to the page that was asked for (e.g. a shared page link).
  const from = (useLocation().state as { from?: string } | null)?.from;
  const [form, setForm] = useState({ email: "", password: "" });
  // Password accepted, the authenticator code comes next.
  const [codeStep, setCodeStep] = useState(false);
  const [code, setCode] = useState("");
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  // "Forgot password" only when the server can send its e-mail.
  const setup = useQuery({
    queryKey: ["setup-status"],
    queryFn: () => api<{ mail?: boolean; sso?: SsoInfo | null; passkeys?: string | null }>("/setup"),
  });
  const [params] = useSearchParams();
  const sso = setup.data?.sso;
  const ssoError = params.get("sso_error");
  // With passwords off, the form stays for administrators, behind a link.
  const [showPassword, setShowPassword] = useState(params.has("password"));
  const passwordForm = !sso || sso.passwordLogin || showPassword;
  const next = ssoReturn ?? (from && from !== "/login" ? from : "/");
  // In the desktop app, single sign-on goes through the system browser: identity providers such as Google refuse
  // sign-in inside an app's window. Password sign-in stays here. Not while approving something else (`afterSignIn`).
  const viaBrowser = !afterSignIn && browserSignInAvailable();
  const [waiting, setWaiting] = useState(false);
  const [browserMessage, setBrowserMessage] = useState<string | null>(null);
  // Starting again replaces the sign-in under way, which then ends as "cancelled": only the latest one counts.
  const attempt = useRef(0);

  async function browserSignIn() {
    const mine = ++attempt.current;
    setWaiting(true);
    setBrowserMessage(null);
    const result = await signInWithBrowser(next);
    if (mine !== attempt.current) return;
    // Signed in: the app is already loading the next page in this window.
    if (result.ok) return;
    setWaiting(false);
    setBrowserMessage(browserSignInMessage(result));
  }

  function stopBrowserSignIn() {
    attempt.current++;
    cancelBrowserSignIn();
    setWaiting(false);
  }

  async function signedIn() {
    if (afterSignIn) return afterSignIn();
    // Then the app is drawn and goes where the visitor was headed (App.tsx). A second redirect from here could cross that one.
    await refresh();
  }

  async function submit(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      const res = await api<{ twoFactorRequired?: boolean }>("/auth/login", { method: "POST", body: form });
      if (res.twoFactorRequired) {
        setCode("");
        setCodeStep(true);
      } else await signedIn();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  // A passkey is both steps at once: no e-mail, no password, no authenticator code.
  async function passkeySignIn() {
    setBusy(true);
    setError(null);
    try {
      const { options } = await api<{ options: Parameters<typeof startAuthentication>[0]["optionsJSON"] }>("/auth/login/passkey/options", { method: "POST" });
      const response = await startAuthentication({ optionsJSON: options });
      await api("/auth/login/passkey", { method: "POST", body: { response } });
      await signedIn();
    } catch (err) {
      setError(passkeyError(err));
    } finally {
      setBusy(false);
    }
  }
  // Only where it can work: over HTTPS, at the address passkeys are tied to, in a browser that has them.
  const passkeys = setup.data && !passkeysBlocked(setup.data.passkeys);

  async function submitCode(e: FormEvent) {
    e.preventDefault();
    setBusy(true);
    setError(null);
    try {
      await api("/auth/login/2fa", { method: "POST", body: { code } });
      await signedIn();
    } catch (err) {
      // Too slow or too many wrong codes: back to the password.
      if (err instanceof ApiError && err.code === "challenge_expired") {
        setCodeStep(false);
        setForm({ ...form, password: "" });
      }
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  if (waiting) {
    return (
      <AuthCard title={t("login.browser.waiting")}>
        <div className="space-y-4" data-browser-sign-in-waiting role="status">
          <p className="text-sm text-neutral-600 dark:text-neutral-400">{t("login.browser.waitingHelp")}</p>
          <div className="flex gap-2">
            <Button type="button" className="flex-1" onClick={() => void browserSignIn()}>
              {t("login.browser.reopen")}
            </Button>
            <Button type="button" variant="ghost" onClick={stopBrowserSignIn}>
              {t("login.browser.cancel")}
            </Button>
          </div>
        </div>
      </AuthCard>
    );
  }

  if (codeStep) {
    return (
      <AuthCard title={t("twoFactor.title")}>
        {approvalContext}
        <form onSubmit={submitCode} className="space-y-4" data-two-factor-login>
          <p className="text-sm text-neutral-600 dark:text-neutral-400">{t("twoFactor.loginHelp")}</p>
          <Field
            label={t("twoFactor.code")}
            value={code}
            onChange={(e) => setCode(e.target.value)}
            required
            autoFocus
            autoComplete="one-time-code"
            inputMode="text"
            maxLength={32}
            spellCheck={false}
          />
          <ErrorText error={error} />
          <Button type="submit" disabled={busy || !code.trim()} className="w-full">
            {t("login.submit")}
          </Button>
        </form>
        <p className="mt-4 text-center text-sm">
          <button
            type="button"
            className="text-neutral-500 hover:underline"
            onClick={() => {
              setCodeStep(false);
              setError(null);
              setForm({ email: "", password: "" });
            }}
          >
            {t("twoFactor.loginOther")}
          </button>
        </p>
        {approvalCancel}
      </AuthCard>
    );
  }

  return (
    <AuthCard title={t("login.title")} showSignInBranding>
      {approvalContext}
      {hasExpiredOfflineSession() && (
        <p className="text-sm text-neutral-500" role="status">
          {t("offline.sessionExpired")}
        </p>
      )}
      {sso && (
        <div className="mb-4 space-y-3" data-sso-login>
          {viaBrowser ? (
            <button type="button" onClick={() => void browserSignIn()} className={SSO_BUTTON} data-sso-browser>
              {t("sso.signIn", { label: sso.label })}
            </button>
          ) : (
            <a href={`/api/auth/sso/start?next=${encodeURIComponent(next)}`} className={SSO_BUTTON}>
              {t("sso.signIn", { label: sso.label })}
            </a>
          )}
          {ssoError && (
            <p className="text-sm text-red-600 dark:text-red-400">
              {ssoErrorText(ssoError)}
            </p>
          )}
          {passwordForm && (
            <p className="text-center text-xs text-neutral-500">
              {t("sso.or")}
            </p>
          )}
        </div>
      )}
      {passwordForm && (
        <form onSubmit={submit} className="space-y-4">
          <Field
            label={t("auth.email")}
            type="email"
            value={form.email}
            onChange={(e) => setForm({ ...form, email: e.target.value })}
            required
            autoFocus
            autoComplete="username"
          />
          <Field
            label={t("auth.password")}
            type="password"
            value={form.password}
            onChange={(e) => setForm({ ...form, password: e.target.value })}
            required
            autoComplete="current-password"
          />
          <ErrorText error={error} />
          <Button type="submit" disabled={busy} className="w-full">
            {t("login.submit")}
          </Button>
        </form>
      )}
      {passkeys && (
        <div className="mt-4 space-y-3" data-passkey-login>
          {passwordForm && <p className="text-center text-xs text-neutral-500">{t("passkeys.or")}</p>}
          <Button type="button" variant="ghost" disabled={busy} onClick={() => void passkeySignIn()} className="w-full border border-neutral-200 dark:border-neutral-700">
            <Fingerprint size={16} /> {t("passkeys.signIn")}
          </Button>
          {!passwordForm && <ErrorText error={error} />}
        </div>
      )}
      {!passwordForm && (
        <p className="text-center text-sm">
          <button
            type="button"
            className="text-neutral-500 hover:underline"
            onClick={() => setShowPassword(true)}
          >
            {t("sso.adminPassword")}
          </button>
        </p>
      )}
      {viaBrowser && (
        <div className="mt-4 space-y-2 text-center text-sm" data-browser-sign-in>
          {browserMessage && <p className="text-red-600 dark:text-red-400">{browserMessage}</p>}
          <button type="button" className="text-neutral-500 hover:underline" onClick={() => void browserSignIn()}>
            {t("login.browser.link")}
          </button>
        </div>
      )}
      {!afterSignIn && setup.data?.mail && passwordForm && (
        <p className="mt-4 text-center text-sm">
          <Link to="/forgot" className="text-neutral-500 hover:underline">
            {t("forgot.link")}
          </Link>
        </p>
      )}
      {approvalCancel}
    </AuthCard>
  );
}

const SSO_BUTTON =
  "flex w-full items-center justify-center rounded-md bg-neutral-900 px-4 py-2 text-sm font-medium text-white hover:bg-neutral-700 dark:bg-white dark:text-neutral-900 dark:hover:bg-neutral-200";

function ssoErrorText(code: string): string {
  switch (code) {
    case "no_account":
      return t("sso.errorNoAccount");
    case "disabled":
      return t("error.accountDisabled");
    case "no_email":
      return t("sso.errorNoEmail");
    case "unverified_email":
      return t("sso.errorUnverifiedEmail");
    case "not_linked":
      return t("sso.errorNotLinked");
    case "denied":
      return t("sso.errorDenied");
    case "expired":
      return t("sso.errorExpired");
    default:
      return t("sso.errorFailed");
  }
}
