import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { auditActionLabel, intlLocale, t, type MobileDeviceSession, type MobileSessionActivity } from "@nibloft/shared";
import { api } from "../lib/api";
import { signOut } from "../lib/session-actions";
import { Button, ErrorText } from "./ui";

const PATH = "/mobile/v1/sessions";

interface SessionList {
  sessions: MobileDeviceSession[];
  activity: MobileSessionActivity[];
  browserSessions: { current: boolean; createdAt: string; expiresAt: string }[];
}

export function DeviceSessions() {
  const list = useQuery({ queryKey: ["account-sessions"], queryFn: () => api<SessionList>(PATH) });
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>(null);
  const format = new Intl.DateTimeFormat(intlLocale(), { dateStyle: "medium", timeStyle: "short" });

  async function revoke(id: string) {
    setBusy(true);
    setError(null);
    try {
      await api(`${PATH}/${encodeURIComponent(id)}`, { method: "DELETE" });
      await list.refetch();
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  async function signOutEverywhere() {
    if (!window.confirm(`${t("account.sessions.signOutEverywhere")}?\n\n${t("surfaceSync.confirmSignOut")}`)) return;
    setBusy(true);
    setError(null);
    try {
      await api("/auth/logout-everywhere", { method: "POST" });
      await signOut(() => true);
    } catch (err) {
      setError(err);
    } finally {
      setBusy(false);
    }
  }

  return (
    <div className="space-y-4 text-sm">
      {list.isLoading && <p>{t("common.loading")}</p>}
      <ErrorText error={error ?? list.error} />
      {list.data && (
        <>
          <div>
            <h4 className="font-medium">{t("account.sessions.browsers")}</h4>
            <ul className="divide-y divide-neutral-200 dark:divide-neutral-800">
              {list.data.browserSessions.map((session, index) => (
                <li className="py-2" key={index}>
                  {session.current ? t("account.sessions.currentBrowser") : t("account.sessions.browser")} · {format.format(new Date(session.createdAt))}
                </li>
              ))}
            </ul>
          </div>
          <div>
            <h4 className="font-medium">{t("account.sessions.devices")}</h4>
            {list.data.sessions.length === 0 && <p className="py-2 text-neutral-500">{t("account.sessions.noDevices")}</p>}
            <ul className="divide-y divide-neutral-200 dark:divide-neutral-800">
              {list.data.sessions.map((session) => (
                <li className="flex items-center justify-between gap-2 py-2" key={session.id}>
                  <div className="min-w-0 break-words">
                    <div className="font-medium">
                      <bdi>{session.deviceName}</bdi>
                    </div>
                    <div className="text-neutral-500">{t("account.sessions.lastUsed", { date: format.format(new Date(session.lastUsedAt)) })}</div>
                  </div>
                  <Button variant="ghost" disabled={busy} onClick={() => void revoke(session.id)}>
                    {t("account.sessions.revoke")}
                  </Button>
                </li>
              ))}
            </ul>
          </div>
          {!!list.data.activity?.length && (
            <div>
              <h4 className="font-medium">{t("account.sessions.activity")}</h4>
              <ul className="divide-y divide-neutral-200 dark:divide-neutral-800">
                {list.data.activity.map((event) => (
                  <li className="min-w-0 break-words py-2" key={event.id}>
                    <div>
                      {auditActionLabel(event.action)}
                      {event.deviceName && (
                        <>
                          {" "}
                          · <bdi>{event.deviceName}</bdi>
                        </>
                      )}
                    </div>
                    <time className="text-neutral-500" dateTime={event.createdAt}>
                      {format.format(new Date(event.createdAt))}
                    </time>
                  </li>
                ))}
              </ul>
            </div>
          )}
          <Button variant="ghost" disabled={busy} onClick={() => void signOutEverywhere()}>
            {t("account.sessions.signOutEverywhere")}
          </Button>
        </>
      )}
    </div>
  );
}
