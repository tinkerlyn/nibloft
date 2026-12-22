import { useState, type FormEvent } from "react";
import { useQuery } from "@tanstack/react-query";
import { useSearchParams } from "react-router-dom";
import { t, type SsoLinkStatus } from "@nibloft/shared";
import { api } from "../lib/api";
import { copyText } from "../lib/browser";
import { isDesktopApp } from "../lib/desktop";
import { Button, ErrorText, Field } from "./ui";

const PATH = "/auth/sso/link";

export function SsoLink({ userId }: { userId: string }) {
  const [params, setParams] = useSearchParams();
  const [error, setError] = useState<unknown>(null);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);
  const status = useQuery({
    queryKey: ["sso-link", userId],
    queryFn: () => api<SsoLinkStatus | null>(PATH),
    refetchOnMount: "always",
  });
  const desktop = isDesktopApp();
  const browserUrl = desktop ? new URL("/account/security", window.location.origin).href : "";
  const back = params.get("ssoLink");
  const data = status.data;
  const review = data?.review;
  const returnFailed = !data?.linked && (back === "failed" || (back === "review" && status.isSuccess && !review));
  if (!data && !returnFailed) return null;

  async function start(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!data || busy) return;
    const form = event.currentTarget;
    const fields = new FormData(form);
    setError(null);
    setBusy(true);
    try {
      const { url } = await api<{ url: string }>(`${PATH}/start`, {
        method: "POST",
        body: { revision: data.provider.revision, password: fields.get("password"), code: fields.get("code") || undefined },
      });
      form.reset();
      window.location.assign(url);
    } catch (err) {
      setError(err);
      setBusy(false);
      void status.refetch();
    }
  }

  async function finish(accept: boolean) {
    if (!review || busy) return;
    setError(null);
    setBusy(true);
    try {
      await api(`${PATH}/confirm`, { method: "POST", body: { confirmation: review.confirmation, accept } });
    } catch (err) {
      setError(err);
    } finally {
      setParams((current) => {
        const next = new URLSearchParams(current);
        next.delete("ssoLink");
        return next;
      }, { replace: true });
      await status.refetch();
      setBusy(false);
    }
  }

  return (
    <section>
      <h2 className="mb-3 text-lg font-semibold">{t("sso.link.title")}</h2>
      <div className="max-w-2xl space-y-3">
        <ErrorText error={error ?? (returnFailed ? new Error(t("sso.link.expired")) : null)} />
        {data?.linked ? (
          <p role="status">{t("sso.link.linked")}</p>
        ) : data && desktop ? (
          <>
            <p>{t("sso.link.openBrowser")}</p>
            <p className="select-all break-all text-sm">{browserUrl}</p>
            <Button type="button" variant="ghost" onClick={async () => setCopied(await copyText(browserUrl))}>
              {t("common.copy")}
            </Button>
            {copied && <span className="text-sm" role="status">{t("common.copied")}</span>}
          </>
        ) : data && !data.localSession ? (
          <p>{t("sso.link.localSession")}</p>
        ) : data && review ? (
          <>
            <p>{t("sso.link.review", { provider: data.provider.label })}</p>
            <p className="break-all text-sm">
              {review.email && <><bdi>{review.email}</bdi><br /></>}
              <bdi>{review.issuer}</bdi><br />
              <bdi>{review.subject}</bdi>
            </p>
            <div className="flex flex-wrap gap-2">
              <Button type="button" onClick={() => void finish(true)} disabled={busy}>{t("sso.link.confirm")}</Button>
              <Button type="button" variant="ghost" onClick={() => void finish(false)} disabled={busy}>{t("common.cancel")}</Button>
            </div>
          </>
        ) : data ? (
          <form onSubmit={start} className="space-y-3">
            <p>{t("sso.link.help")}</p>
            <p className="break-all text-sm"><bdi>{data.provider.issuer}</bdi></p>
            <Field label={t("account.currentPassword")} type="password" name="password" autoComplete="current-password" maxLength={256} required />
            {data.twoFactor && <Field label={t("sso.link.code")} name="code" autoComplete="one-time-code" maxLength={32} required />}
            <Button type="submit" disabled={busy}>{t("sso.link.continue", { provider: data.provider.label })}</Button>
          </form>
        ) : null}
      </div>
    </section>
  );
}
