import { useEffect, useState } from "react";
import { AccessibilityInfo, Linking, View } from "react-native";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import { SettingsButton, SettingsText } from "../account/preferences/SettingsUI";
import { ConnectionError } from "../connection/errors";
import { requestAddress } from "../connection/urls";
import type { MessageKey } from "../reuse/i18n";
import { useSecurityDate } from "../security/SecurityUI";
import type { AdminNotice } from "./resource";
import type { AdminSession, AdminSnapshot } from "./session";

const refusalReasons: Record<string, MessageKey> = {
  last_admin: "error.lastAdmin",
  self_disable: "error.selfDisable",
  forbidden: "error.forbidden",
  not_found: "error.notFound",
  unauthorized: "error.unauthorized",
  invalid_input: "error.invalidInput",
  mobile_route_not_allowed: "mobileAdmin.unavailable",
  step_up_required: "mobileSecurity.timedOut",
  too_many_requests: "error.tooManyRequests",
  rate_limited: "error.tooManyRequests",
};

const notices = {
  saved: "common.saved",
  observed: "mobileAdmin.observed",
  unobserved: "mobileAdmin.unobserved",
  linkLost: "mobileAdmin.linkLost",
  needsCheck: "mobileAdmin.needsCheck",
} satisfies Record<Exclude<AdminNotice["kind"], "error">, MessageKey>;

export function adminError(error: unknown, t: ReturnType<typeof useAccountPresentation>["t"]): string {
  if (!(error instanceof ConnectionError)) return t("mobileSecurity.failed");
  const { status, serverCode } = error.details;
  if (status && (status < 200 || status >= 300)) {
    const known = serverCode && Object.hasOwn(refusalReasons, serverCode) ? refusalReasons[serverCode] : undefined;
    const message = known ?? (status === 429 ? "error.tooManyRequests" : undefined);
    // A sentence, never a bare code: the server's own message when it has one, or the generic failure.
    const reason = message ? t(message) : error.message && !/^[a-z_]+$/.test(error.message) ? error.message : t("mobileSecurity.failed");
    return t("mobileAdmin.refused", { reason });
  }
  switch (error.code) {
    case "cancelled":
      return t("mobileSecurity.cancelled");
    case "offline":
      return t("mobileAdmin.offline");
    case "timeout":
      return t("mobileSecurity.timedOut");
    case "callback_mismatch":
      return t("mobileSecurity.noCallback");
    case "response_too_large":
      return t("mobileAdmin.exportLarge");
    default:
      return t("mobileSecurity.failed");
  }
}

export function AdminFeedback({ message }: { message?: string }) {
  useEffect(() => {
    if (message) AccessibilityInfo.announceForAccessibilityWithOptions(message, { queue: true });
  }, [message]);
  return message ? <SettingsText kind="detail">{message}</SettingsText> : null;
}

export function AdminReadStatus({
  online,
  snapshot,
  loading,
  error,
  refresh,
}: {
  online: boolean;
  snapshot?: AdminSnapshot<unknown>;
  loading: boolean;
  error?: unknown;
  refresh: () => void;
}) {
  const { t } = useAccountPresentation();
  const date = useSecurityDate(true);
  return (
    <>
      {snapshot && (!online || error !== undefined) && (
        <SettingsText kind="detail">{t("mobileSharing.asOf", { date: date(new Date(snapshot.at).toISOString()) })}</SettingsText>
      )}
      {!online && !snapshot && <SettingsText kind="detail">{t("mobileAdmin.noOfflineData")}</SettingsText>}
      {online && loading && <SettingsText kind="detail">{t("common.loading")}</SettingsText>}
      {online && error !== undefined && (
        <>
          <AdminFeedback message={adminError(error, t)} />
          <SettingsButton label={t("mobileAuth.tryAgain")} onPress={refresh} />
        </>
      )}
    </>
  );
}

export function AdminWriteStatus({ notice, refusal }: { notice?: AdminNotice; refusal?: unknown }) {
  const { t } = useAccountPresentation();
  return (
    <>
      <AdminFeedback message={notice && (notice.kind === "error" ? adminError(notice.error, t) : t(notices[notice.kind]))} />
      {refusal !== undefined && <AdminFeedback message={adminError(refusal, t)} />}
    </>
  );
}

export function Handoff({ session, online, path, detail }: { session: AdminSession; online: boolean; path: string; detail: string }) {
  const { t } = useAccountPresentation();
  const [failed, setFailed] = useState(false);
  return (
    <View>
      <SettingsText kind="detail">{detail}</SettingsText>
      <SettingsButton
        label={t("mobileAdmin.browser")}
        accessibilityLabel={`${t("mobileAdmin.browser")} · ${detail}`}
        disabled={!online}
        accessibilityHint={!online ? t("mobileAdmin.offline") : undefined}
        onPress={() => {
          if (!session.isOnline()) return;
          setFailed(false);
          try {
            void Linking.openURL(requestAddress(session.identity.issuer, path, __DEV__).href).catch(() => setFailed(true));
          } catch {
            setFailed(true);
          }
        }}
      />
      {failed && <AdminFeedback message={t("credits.linkError")} />}
    </View>
  );
}
