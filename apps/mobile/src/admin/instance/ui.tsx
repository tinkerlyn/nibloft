import { useEffect, useState, type ComponentType, type ReactNode } from "react";
import { AccessibilityInfo, Linking, View } from "react-native";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { SettingsButton, SettingsText, styles } from "../../account/preferences/SettingsUI";
import { requestAddress } from "../../connection/urls";
import { space } from "../../design/tokens";
import { dateTimeFormat, intlLocale, type MessageKey } from "../../reuse/i18n";
import { adminError } from "../AdminUI";
import { useAdminBusy } from "../resource";
import { useSessionScope, type Notice } from "./controls";
import type { AdminSectionProps } from "../sections";

export function scopedSection(Content: ComponentType<AdminSectionProps>) {
  return function ScopedSection(props: AdminSectionProps) {
    const { active, key } = useSessionScope(props);
    return active ? <Content key={key} {...props} /> : null;
  };
}

export function SectionStatus({
  online,
  at,
  notice,
  busy,
  pending,
  failed,
  refresh,
}: {
  online: boolean;
  at?: number;
  notice?: Notice;
  busy: boolean;
  pending: boolean;
  failed: boolean;
  refresh: () => void;
}) {
  const { t, locale } = useAccountPresentation();
  const message = notice && ("error" in notice ? adminError(notice.error, t) : t(notice.key, notice.values));
  useEffect(() => {
    if (message) AccessibilityInfo.announceForAccessibility(message);
  }, [message]);
  return (
    <View style={{ gap: space[2] }} accessibilityLiveRegion="polite">
      {!online && at !== undefined && (
        <SettingsText kind="detail">
          {t("mobileSharing.asOf", { date: dateTimeFormat({ dateStyle: "medium", timeStyle: "short" }, intlLocale(locale)).format(at) })}
        </SettingsText>
      )}
      {busy && <SettingsText kind="detail">{t("common.loading")}</SettingsText>}
      {message && <SettingsText>{message}</SettingsText>}
      {online && (pending || failed) && (
        <SettingsButton label={t(pending ? "mobileInstance.checkState" : "mobileAuth.tryAgain")} disabled={busy} onPress={refresh} />
      )}
    </View>
  );
}

export function Detail({ label, children }: { label: string; children: ReactNode }) {
  return (
    <View style={{ gap: space[1] }}>
      <SettingsText>{label}</SettingsText>
      <SettingsText kind="detail">{children}</SettingsText>
    </View>
  );
}

export function Actions({ children }: { children: ReactNode }) {
  return <View style={styles.actions}>{children}</View>;
}

export type AdminBrowserPath =
  "/admin/security" | "/admin/mail" | "/admin/backups" | "/admin/sso" | "/admin/plugins" | "/admin/branding" | "/admin/covers" | "/admin/users";

export function BrowserHandoff({ props, title, reason, path }: { props: AdminSectionProps; title: MessageKey; reason: MessageKey; path: AdminBrowserPath }) {
  const { t } = useAccountPresentation();
  const [failed, setFailed] = useState(false);
  const titleText = t(title);
  const busy = useAdminBusy(props.session);
  const open = async () => {
    const { identity, isOnline, signal } = props.session;
    if (signal.aborted || !props.online || !isOnline() || props.session.isBusy()) return;
    setFailed(false);
    try {
      await Linking.openURL(requestAddress(identity.issuer, path, __DEV__).href);
    } catch {
      if (!signal.aborted) setFailed(true);
    }
  };
  return (
    <View style={{ gap: space[2] }}>
      <Detail label={titleText}>{t(reason)}</Detail>
      <SettingsButton
        label={t("mobileAdmin.browser")}
        accessibilityLabel={`${t("mobileAdmin.browser")} · ${titleText}`}
        accessibilityHint={t(reason)}
        disabled={!props.online || busy}
        onPress={() => void open()}
      />
      {failed && <SettingsText kind="detail">{t("credits.linkError")}</SettingsText>}
    </View>
  );
}
