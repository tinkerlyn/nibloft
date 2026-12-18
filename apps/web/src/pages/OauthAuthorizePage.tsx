import { useEffect, useState, type FormEvent } from "react";
import { useSearchParams } from "react-router-dom";
import { useQuery } from "@tanstack/react-query";
import { appName, DEFAULT_APP_NAME, DESKTOP_CLIENT_ID, desktopAuthorizationInput, MOBILE_CLIENT_ID, mobileAuthorizationInput, t } from "@nibloft/shared";
import { api, ApiError } from "../lib/api";
import { signOut } from "../lib/session-actions";
import { useSession } from "../lib/session";
import { useWorkspaces } from "../lib/queries";
import { AuthCard, Button, ErrorText } from "../components/ui";

/** Sends the user back to the app with an OAuth error. */
function sendBack(redirectUri: string, error: string, state: string | null) {
  const url = new URL(redirectUri);
  url.searchParams.set("error", error);
  if (state) url.searchParams.set("state", state);
  window.location.assign(url.toString());
}

/**
 * Where an app connecting with OAuth (such as a Claude connector) sends the user: they choose the spaces it may reach
 * and whether it may write, then go back to the app with a code.
 */
export function OauthAuthorizePage() {
  const [params] = useSearchParams();
  if (params.getAll("client_id").includes(MOBILE_CLIENT_ID)) return <MobileApproval params={params} />;
  if (params.getAll("client_id").includes(DESKTOP_CLIENT_ID)) return <DesktopApproval params={params} />;
  return <AppApproval params={params} />;
}

const APP_SIGN_IN_FIELDS = {
  clientId: "client_id",
  redirectUri: "redirect_uri",
  codeChallenge: "code_challenge",
  codeChallengeMethod: "code_challenge_method",
  responseType: "response_type",
  state: "state",
  deviceName: "device_name",
  platform: "platform",
  appVersion: "app_version",
};

/**
 * The desktop app signing in through this browser (docs/DESKTOP.md). Always asks, even when this browser is signed in
 * already: another program on this computer can start a sign-in of its own and send the person this link, and only
 * the person's explicit choice tells the two apart. The app's return address is on this computer
 * (`http://127.0.0.1:<port>/callback`), so it is not shown.
 */
function DesktopApproval({ params }: { params: URLSearchParams }) {
  const { user } = useSession();
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const duplicate = Object.values(APP_SIGN_IN_FIELDS).some((field) => params.getAll(field).length > 1);
  const parsed = desktopAuthorizationInput.safeParse(
    Object.fromEntries(Object.entries(APP_SIGN_IN_FIELDS).map(([field, param]) => [field, params.get(param) ?? undefined])),
  );
  const input = !duplicate && parsed.success ? parsed.data : null;

  async function decide(decision: "allow" | "deny") {
    if (!input || busy) return;
    setBusy(true);
    setError(null);
    try {
      const result = await api<{ redirectUrl: string }>("/auth/desktop/authorize", { method: "POST", body: { ...input, decision } });
      window.location.assign(result.redirectUrl);
    } catch (err) {
      setError(err);
      setBusy(false);
    }
  }

  if (!input)
    return (
      <AuthCard title={appName()}>
        <p data-oauth-invalid>{t("oauth.invalid")}</p>
      </AuthCard>
    );

  return (
    <AuthCard title={t("oauth.desktop.title", { name: DEFAULT_APP_NAME })}>
      <form
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          void decide("allow");
        }}
        data-oauth-desktop-form
      >
        <dl className="min-w-0 space-y-2 break-words text-sm">
          <div>
            <dt className="font-medium">{t("oauth.desktop.account")}</dt>
            <dd>
              <bdi>{user?.email}</bdi>
            </dd>
          </div>
          <div>
            <dt className="font-medium">{t("oauth.desktop.device")}</dt>
            <dd>
              <bdi>{input.deviceName}</bdi>
            </dd>
          </div>
        </dl>
        <p className="rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:bg-amber-950/40 dark:text-amber-200" data-oauth-desktop-warning>
          {t("oauth.desktop.warning")}
        </p>
        <ErrorText error={error} />
        <div className="flex gap-2">
          <Button type="submit" disabled={busy} className="flex-1" data-oauth-desktop-continue>
            {t("oauth.desktop.continue")}
          </Button>
          <Button type="button" disabled={busy} variant="ghost" onClick={() => void decide("deny")} data-oauth-desktop-cancel>
            {t("oauth.desktop.cancel")}
          </Button>
        </div>
        <p className="text-center text-sm">
          <button type="button" className="text-neutral-500 hover:underline" disabled={busy} onClick={() => void signOut()}>
            {t("oauth.desktop.notYou")}
          </button>
        </p>
      </form>
    </AuthCard>
  );
}

function MobileApproval({ params }: { params: URLSearchParams }) {
  const { user } = useSession();
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const fields = APP_SIGN_IN_FIELDS;
  const duplicate = Object.values(fields).some((field) => params.getAll(field).length > 1);
  const parsed = mobileAuthorizationInput.safeParse(
    Object.fromEntries(Object.entries(fields).map(([field, param]) => [field, params.get(param) ?? undefined])),
  );
  const input = !duplicate && parsed.success ? parsed.data : null;
  const redirect = input?.redirectUri;
  const client = useQuery({
    queryKey: ["oauth-mobile-client", redirect],
    queryFn: () => api<{ name: string; unverifiedRedirectUri?: string }>(`/oauth/clients/${MOBILE_CLIENT_ID}?redirect_uri=${encodeURIComponent(redirect!)}`),
    enabled: !!redirect,
    retry: false,
  });

  async function decide(decision: "allow" | "deny") {
    if (!input || busy) return;
    setBusy(true);
    setError(null);
    try {
      const result = await api<{ redirectUrl: string }>("/mobile/v1/sessions/authorize", { method: "POST", body: { ...input, decision } });
      window.location.assign(result.redirectUrl);
    } catch (err) {
      setError(err);
      setBusy(false);
    }
  }

  if (client.isLoading) return <AuthCard title={appName()}>{t("common.loading")}</AuthCard>;
  if (!input || !client.data)
    return (
      <AuthCard title={appName()}>
        <p data-oauth-invalid>{t("oauth.invalid")}</p>
      </AuthCard>
    );

  return (
    <AuthCard title={t("oauth.title", { name: client.data.name })} subtitle={t("oauth.mobile.approval")}>
      <form
        className="space-y-4"
        onSubmit={(event) => {
          event.preventDefault();
          void decide("allow");
        }}
        data-oauth-mobile-form
      >
        <dl className="min-w-0 space-y-2 break-words text-sm">
          <div>
            <dt className="font-medium">{t("oauth.mobile.device")}</dt>
            <dd>
              <bdi>{input.deviceName}</bdi>
            </dd>
          </div>
          <div>
            <dt className="font-medium">{t("oauth.mobile.account")}</dt>
            <dd>
              <bdi>{user?.email}</bdi>
            </dd>
          </div>
        </dl>
        {client.data.unverifiedRedirectUri && (
          <div className="space-y-1 rounded-md bg-amber-50 px-3 py-2 text-sm text-amber-900 dark:bg-amber-950/40 dark:text-amber-200">
            <p>{t("oauth.mobile.unverifiedRedirect", { name: DEFAULT_APP_NAME })}</p>
            <code className="block break-all" dir="ltr">
              {client.data.unverifiedRedirectUri}
            </code>
          </div>
        )}
        <ErrorText error={error} />
        <div className="flex gap-2">
          <Button type="submit" disabled={busy} className="flex-1">
            {t("oauth.allow")}
          </Button>
          <Button type="button" disabled={busy} variant="ghost" onClick={() => void decide("deny")}>
            {t("oauth.deny")}
          </Button>
        </div>
        {error instanceof ApiError && error.code === "browser_sign_in_required" && (
          <Button type="button" variant="ghost" onClick={() => void signOut()}>
            {t("auth.logout")}
          </Button>
        )}
      </form>
    </AuthCard>
  );
}

function AppApproval({ params }: { params: URLSearchParams }) {
  const clientId = params.get("client_id") ?? "";
  const redirectUri = params.get("redirect_uri") ?? "";
  const challenge = params.get("code_challenge") ?? "";
  const state = params.get("state");
  const valid = params.get("response_type") === "code" && params.get("code_challenge_method") === "S256" && challenge.length >= 43;
  const client = useQuery({
    queryKey: ["oauth-client", clientId, redirectUri],
    queryFn: () =>
      api<{ name: string; redirectHost: string }>(`/oauth/clients/${encodeURIComponent(clientId)}?redirect_uri=${encodeURIComponent(redirectUri)}`),
    enabled: !!clientId && !!redirectUri,
    retry: false,
  });
  const workspaces = useWorkspaces();
  const [spaces, setSpaces] = useState<string[] | null>(null);
  const [readOnly, setReadOnly] = useState(!(params.get("scope") ?? "").split(" ").includes("write"));
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);

  // Every space is offered at first.
  useEffect(() => {
    if (workspaces.data && spaces === null) setSpaces(workspaces.data.map((w) => w.id));
  }, [workspaces.data, spaces]);
  // A known app with a bad request is told so: its address being registered, it may be sent back.
  const known = !!client.data;
  useEffect(() => {
    if (known && !valid) sendBack(redirectUri, "invalid_request", state);
  }, [known, valid, redirectUri, state]);

  if (client.isLoading) return <AuthCard title={appName()}>{t("common.loading")}</AuthCard>;
  if (!client.data) {
    return (
      <AuthCard title={appName()}>
        <p className="text-sm text-neutral-600 dark:text-neutral-400" data-oauth-invalid>
          {t("oauth.invalid")}
        </p>
      </AuthCard>
    );
  }
  if (!valid) return null;

  async function allow(e: FormEvent) {
    e.preventDefault();
    if (!spaces?.length) return setError(new Error(t("tokens.pickSpace")));
    setBusy(true);
    setError(null);
    try {
      const res = await api<{ redirectUrl: string }>("/oauth/authorize", {
        method: "POST",
        body: { clientId, redirectUri, codeChallenge: challenge, ...(state ? { state } : {}), workspaceIds: spaces, readOnly },
      });
      window.location.assign(res.redirectUrl);
    } catch (err) {
      setError(err);
      setBusy(false);
    }
  }

  const name = client.data.name;
  return (
    <AuthCard title={t("oauth.thirdPartyApp")}>
      <form onSubmit={allow} className="space-y-4" data-oauth-form>
        <p className="break-words text-sm">
          <bdi>{t("oauth.subtitle", { name: name.replace(/[\p{Cc}\p{Bidi_Control}]/gu, "") })}</bdi>
        </p>
        <p className="break-words text-xs text-neutral-500">{t("oauth.redirect", { host: client.data.redirectHost })}</p>
        <fieldset>
          <legend className="mb-1 text-sm font-medium">{t("tokens.spaces")}</legend>
          {(workspaces.data ?? []).map((w) => (
            <label key={w.id} className="flex items-center gap-2 py-0.5 text-sm">
              <input
                type="checkbox"
                className="h-4 w-4 accent-blue-600"
                checked={spaces?.includes(w.id) ?? false}
                onChange={(e) => setSpaces((s) => (e.target.checked ? [...(s ?? []), w.id] : (s ?? []).filter((x) => x !== w.id)))}
              />
              {w.name}
            </label>
          ))}
        </fieldset>
        <fieldset>
          <legend className="mb-1 text-sm font-medium">{t("tokens.access")}</legend>
          {[true, false].map((ro) => (
            <label key={String(ro)} className="flex items-center gap-2 py-0.5 text-sm">
              <input type="radio" name="access" className="h-4 w-4 accent-blue-600" checked={readOnly === ro} onChange={() => setReadOnly(ro)} />
              {ro ? t("tokens.readOnly") : t("tokens.readWrite")}
            </label>
          ))}
        </fieldset>
        <ErrorText error={error} />
        <div className="flex gap-2">
          <Button type="submit" disabled={busy} className="flex-1">
            {t("oauth.allow")}
          </Button>
          <Button type="button" variant="ghost" onClick={() => sendBack(redirectUri, "access_denied", state)}>
            {t("oauth.deny")}
          </Button>
        </div>
      </form>
    </AuthCard>
  );
}
