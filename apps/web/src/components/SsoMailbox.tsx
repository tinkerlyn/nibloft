import { useState } from "react";
import { useQuery } from "@tanstack/react-query";
import { useSearchParams } from "react-router-dom";
import { t, type SsoMailboxStatus } from "@nibloft/shared";
import { api } from "../lib/api";
import { copyText } from "../lib/browser";
import { isDesktopApp } from "../lib/desktop";
import { Button, ErrorText } from "./ui";

const PATH = "/auth/sso/mailbox";
const RETURNED = { failed: "sso.mailbox.failed", other_identity: "sso.mailbox.otherIdentity", mail_failed: "sso.mailbox.mailFailed" } as const;

/** For someone who signs in through single sign-on: proves their mailbox with a new sign-in there and a mailed link, without a password. */
export function SsoMailbox({ userId }: { userId: string }) {
  const [params] = useSearchParams();
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  // The link may be followed in another tab: look again on the way back.
  const { data, refetch } = useQuery({
    queryKey: ["sso-mailbox", userId],
    queryFn: () => api<SsoMailboxStatus | null>(PATH),
    refetchOnMount: "always",
    refetchOnWindowFocus: "always",
  });
  if (!data || data.verified) return null;
  const { provider, email, linkSent, mailEnabled } = data;
  if (!mailEnabled) return <p className="mt-4 max-w-2xl text-sm text-neutral-500">{t("sso.mailbox.mailOff")}</p>;
  const returned = params.get("mailbox");
  const failure = returned && Object.hasOwn(RETURNED, returned) ? new Error(t(RETURNED[returned as keyof typeof RETURNED])) : null;
  const names = { provider: provider.label, email };
  const browserUrl = isDesktopApp() ? new URL("/account/profile?confirmMailbox=1", window.location.origin).href : "";

  async function start() {
    if (busy) return;
    setError(null);
    setBusy(true);
    try {
      const { url } = await api<{ url: string }>(`${PATH}/start`, { method: "POST", body: { revision: provider.revision } });
      window.location.assign(url);
    } catch (err) {
      setError(err);
      setBusy(false);
      void refetch();
    }
  }

  return (
    <div className="mt-4 max-w-2xl space-y-3 text-sm">
      {linkSent && !failure && <p role="status">{t("sso.mailbox.sent", names)}</p>}
      <p className="text-neutral-500">{t(browserUrl ? "sso.mailbox.openBrowser" : "sso.mailbox.help", names)}</p>
      <ErrorText error={error ?? failure} />
      {browserUrl ? (
        <>
          <p className="break-all select-all">{browserUrl}</p>
          <Button type="button" variant="ghost" onClick={async () => setCopied(await copyText(browserUrl))}>
            {t("common.copy")}
          </Button>
          {copied && <span role="status">{t("common.copied")}</span>}
        </>
      ) : (
        <Button type="button" variant="ghost" disabled={busy} onClick={() => void start()}>
          {t("sso.mailbox.start", names)}
        </Button>
      )}
    </div>
  );
}
