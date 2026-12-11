import { useEffect, useMemo, useRef, useState } from "react";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { SettingsButton, SettingsGroup, SettingsText } from "../../account/preferences/SettingsUI";
import { ConnectionError } from "../../connection/errors";
import { useDestructiveConfirmation } from "../../security/SecurityUI";
import { instanceAdminApi } from "./api";
import { useAdminSection } from "./controls";
import { MailOperator } from "./MailOperator";
import { supportsOperator } from "./OperatorUI";
import type { AdminSectionProps } from "../sections";
import { Actions, BrowserHandoff, Detail, scopedSection, SectionStatus } from "./ui";

const minute = 60_000;

export class MailTestLimit {
  private sent: number[] = [];
  private retryAt = 0;

  until(now: number) {
    this.sent = this.sent.filter((time) => now - time < minute);
    return Math.max(this.retryAt, this.sent.length === 10 ? this.sent[0] + minute : 0);
  }

  attempt(now: number) {
    const until = this.until(now);
    if (until > now) throw new ConnectionError("throttled", { retryAfterMs: until - now, delivery: "unsent" });
    this.sent.push(now);
  }

  defer(now: number, retryAfterMs = minute) {
    this.retryAt = Math.max(this.retryAt, now + retryAfterMs);
  }
}

function MailContent(props: AdminSectionProps) {
  const { t } = useAccountPresentation();
  const confirm = useDestructiveConfirmation();
  const api = useMemo(() => instanceAdminApi(props.session.request), [props.session.request]);
  const section = useAdminSection(props, "mail", api.mail);
  const mail = section.snapshot?.value;
  const [blockedUntil, setBlockedUntil] = useState(0);
  const limit = useRef(new MailTestLimit());
  useEffect(() => {
    if (!blockedUntil) return;
    const timer = setTimeout(() => setBlockedUntil(0), Math.max(0, blockedUntil - Date.now()));
    return () => clearTimeout(timer);
  }, [blockedUntil]);

  function test() {
    if (!mail) return;
    section.write({
      run: (request, signal, send) =>
        send(async () => {
          const now = Date.now();
          limit.current.attempt(now);
          setBlockedUntil(limit.current.until(now));
          return instanceAdminApi(request).testMail(undefined, signal);
        }),
      observe: () => undefined,
      done: (to) => ({ key: "mail.testSent", values: { to } }),
      keepsSnapshot: true,
      onError: (error) => {
        if (!(error instanceof ConnectionError)) return;
        if (error.code === "throttled") {
          const now = Date.now();
          limit.current.defer(now, error.details.retryAfterMs);
          setBlockedUntil(limit.current.until(now));
          return { key: "mobileInstance.mailLimit" };
        }
        if (error.details.serverCode === "mail_secret") return { key: "mail.secretUnreadable" };
        if (error.details.serverCode === "mail_off") return { key: "mail.notConfigured" };
        if (error.details.serverCode === "mail_failed") return { key: "mobileInstance.mailFailed" };
      },
    });
  }

  return (
    <SettingsGroup title={t("mail.title")}>
      <SectionStatus {...section} online={props.online} at={section.snapshot?.at} />
      {section.snapshot && (
        <>
          <SettingsText kind="detail">{t("mail.help")}</SettingsText>
          <SettingsText>{mail ? t("mail.on", { provider: mail.provider === "smtp" ? "SMTP" : "Resend" }) : t("mail.off")}</SettingsText>
          {mail && (
            <>
              <Detail label={t("mail.from")}>{mail.from}</Detail>
              {mail.smtp && (
                <>
                  <Detail label={t("mail.host")}>{mail.smtp.host}</Detail>
                  <Detail label={t("mail.port")}>{mail.smtp.port}</Detail>
                  <Detail label={t("mail.security")}>
                    {mail.smtp.security === "none" ? t("mail.securityNone") : mail.smtp.security === "tls" ? "SSL/TLS" : "STARTTLS"}
                  </Detail>
                  {mail.smtp.user !== "" && <Detail label={t("mail.user")}>{mail.smtp.user}</Detail>}
                </>
              )}
              <Detail label={t(mail.provider === "smtp" ? "mail.password" : "mail.resendKey")}>
                {t(mail.hasSecret ? "mobileInstance.secretSet" : "mobileInstance.secretUnset")}
              </Detail>
              {!!blockedUntil && <SettingsText kind="detail">{t("mobileInstance.mailLimit")}</SettingsText>}
              <Actions>
                <SettingsButton label={t("mail.test")} disabled={section.disabled || !!blockedUntil} onPress={test} />
                <SettingsButton
                  label={t("mail.stop")}
                  destructive
                  disabled={section.disabled}
                  onPress={() => {
                    confirm(t("mail.stop"), t("mobileInstance.confirmMail"), () =>
                      section.write({
                        run: (request, signal, send) => send(() => instanceAdminApi(request).stopMail(signal)),
                        observe: (latest) => latest === null,
                      }),
                    );
                  }}
                />
              </Actions>
            </>
          )}
        </>
      )}
      {supportsOperator(props, "mail") && section.snapshot ? (
        <MailOperator props={props} section={section} saved={section.snapshot.value} />
      ) : (
        <BrowserHandoff props={props} title="mobileInstance.mailRelay" reason="mobileInstance.mailBrowser" path="/admin/mail" />
      )}
    </SettingsGroup>
  );
}

export const MailSection = scopedSection(MailContent);
