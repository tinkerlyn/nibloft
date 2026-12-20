import { createContext, useContext, useState, type ReactNode } from "react";
import { AccessibilityInfo, Alert, KeyboardAvoidingView, Modal, ScrollView, StyleSheet, Text, useWindowDimensions, View } from "react-native";
import { nibloftCore } from "../../modules/nibloft-core";
import type { NativeMenuItem } from "../../modules/popover";
import { PageMenu } from "../design/PageAction";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import { SettingsButton, SettingsText, styles as controlStyles } from "../account/preferences/SettingsUI";
import { colors, layout, radius, space, typeScale, typography } from "../design/tokens";
import { dateTimeFormat, intlLocale, type MessageKey } from "../reuse/i18n";
import type { useSecurityAction } from "./controls";

const errorText = {
  cancelled: "mobileSecurity.cancelled",
  timeout: "mobileSecurity.timedOut",
  wrongAccount: "mobileSecurity.wrongCallback",
  failed: "mobileSecurity.failed",
  badCode: "twoFactor.badCode",
  noSetup: "twoFactor.noSetup",
} as const;

export function ActionStatus({ action }: { action: ReturnType<typeof useSecurityAction> }) {
  const { t } = useAccountPresentation();
  if (!action.error && !action.busy && !action.done) return null;
  return (
    <View accessibilityLiveRegion="polite">
      <SettingsText kind="detail">{action.error ? t(errorText[action.error]) : action.busy ? t("common.loading") : action.done}</SettingsText>
    </View>
  );
}

export function useDestructiveConfirmation() {
  const { t } = useAccountPresentation();
  return (title: string, message: string, confirm: () => void, actionLabel = title) =>
    Alert.alert(title, message, [
      { text: t("common.cancel"), style: "cancel" },
      { text: actionLabel, style: "destructive", onPress: confirm },
    ]);
}

export function SectionStatus({ online, loading, failed, refresh }: { online: boolean; loading?: boolean; failed?: boolean; refresh: () => void }) {
  const { t } = useAccountPresentation();
  if (!online) return null;
  if (failed) {
    return (
      <View style={styles.row}>
        <SettingsText kind="detail">{t("mobileSecurity.failed")}</SettingsText>
        <View style={controlStyles.actions}>
          <SettingsButton label={t("mobileAuth.tryAgain")} onPress={refresh} />
        </View>
      </View>
    );
  }
  return loading ? <SettingsText kind="detail">{t("common.loading")}</SettingsText> : null;
}

/** A group of sections ("Sign-in", "Devices & sessions"), read as a heading. */
export function SecurityGroup({ title, children }: { title: string; children: ReactNode }) {
  const { scheme } = useAccountPresentation();
  return (
    <View style={styles.group}>
      <Text accessibilityRole="header" dynamicTypeRamp={typography.heading3.textStyle} style={[styles.groupTitle, { color: colors.labelPrimary[scheme] }]}>
        {title}
      </Text>
      {children}
    </View>
  );
}

/** The trailing actions of a list row: a native menu behind an ellipsis, named for VoiceOver after the row. */
export function RowMenu({ label, items, onPick }: { label: string; items: NativeMenuItem[]; onPick: (id: string) => void }) {
  const { scheme } = useAccountPresentation();
  return <PageMenu scheme={scheme} label={label} symbol="ellipsis" menu={JSON.stringify(items)} onPick={onPick} />;
}

/** A short status shown after a row's title, such as "This iPad". */
export function RowBadge({ label }: { label: string }) {
  const { scheme } = useAccountPresentation();
  return (
    <View style={[styles.badge, { backgroundColor: colors.fillSecondary[scheme] }]}>
      <Text dynamicTypeRamp={typography.chip.textStyle} style={[styles.badgeText, { color: colors.labelSecondary[scheme] }]}>
        {label}
      </Text>
    </View>
  );
}

export function SecuritySheet({
  title,
  children,
  close,
  dismiss,
  swipe,
  done = "mobileSecurity.done",
}: {
  title: string;
  children: ReactNode;
  close: () => void;
  dismiss: () => void;
  swipe: boolean;
  done?: MessageKey;
}) {
  const { t, scheme } = useAccountPresentation();
  const { fontScale } = useWindowDimensions();
  return (
    <Modal animationType="slide" presentationStyle="formSheet" allowSwipeDismissal={swipe} onRequestClose={dismiss}>
      <KeyboardAvoidingView accessibilityViewIsModal behavior="padding" style={[styles.sheet, { backgroundColor: colors.background[scheme] }]}>
        <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.sheetBody}>
          <View style={[styles.sheetHeader, fontScale >= typeScale.accessibility && styles.stackedSheetHeader]}>
            <View style={styles.sheetTitle}>
              <SettingsText kind="title">{title}</SettingsText>
            </View>
            <SettingsButton label={t(done)} onPress={close} />
          </View>
          {children}
        </ScrollView>
      </KeyboardAvoidingView>
    </Modal>
  );
}

// The signed-in simulator harness can capture the real layout without recording credentials.
export const MaskSecurityEvidence = createContext(false);

export function SecretText({ children, testID }: { children: string; testID?: string }) {
  const { scheme } = useAccountPresentation();
  const masked = useContext(MaskSecurityEvidence);
  return (
    <View style={[styles.secretBlock, { backgroundColor: colors.fillSecondary[scheme] }]}>
      <Text testID={testID} dynamicTypeRamp={typography.propertyValue.textStyle} style={[styles.secret, { color: colors.labelPrimary[scheme] }]}>
        {masked ? children.replace(/[a-z0-9]/gi, "•") : children}
      </Text>
    </View>
  );
}

export function CopySecret({ value, label }: { value: string; label: MessageKey }) {
  const { t } = useAccountPresentation();
  const [copied, setCopied] = useState(false);
  return (
    <SettingsButton
      label={copied ? `✓ ${t("tokens.copied")}` : t(label)}
      accessibilityLabel={t(copied ? "tokens.copied" : label)}
      fullWidth
      onPress={() =>
        void nibloftCore.copyAccountSecret(value).then(
          () => {
            setCopied(true);
            AccessibilityInfo.announceForAccessibility(t("tokens.copied"));
          },
          () => AccessibilityInfo.announceForAccessibility(t("mobileSecurity.copyFailed")),
        )
      }
    />
  );
}

export function useSecurityDate(includeTime = false) {
  const { locale } = useAccountPresentation();
  const format = dateTimeFormat({ dateStyle: "medium", ...(includeTime && { timeStyle: "short" }) }, intlLocale(locale));
  return (iso: string) => {
    const timestamp = Date.parse(iso);
    return Number.isFinite(timestamp) ? format.format(timestamp) : iso;
  };
}

const styles = StyleSheet.create({
  group: { gap: space[4] },
  groupTitle: { fontSize: typography.heading3.size, fontWeight: typography.heading3.weight, paddingHorizontal: space[1] },
  badge: { borderRadius: radius.capsule, paddingHorizontal: space[2], paddingVertical: space[0.5], flexShrink: 1 },
  badgeText: { fontSize: typography.chip.size, fontWeight: typography.chip.weight },
  row: { gap: space[2] },
  sheet: { flex: 1 },
  sheetHeader: { flexDirection: "row", flexWrap: "wrap", alignItems: "flex-start", gap: space[2] },
  stackedSheetHeader: { flexDirection: "column", flexWrap: "nowrap", alignItems: "stretch" },
  sheetTitle: { flexGrow: 1, flexShrink: 1 },
  secretBlock: { padding: space[3], borderRadius: radius.control },
  secret: { fontSize: typography.propertyValue.size, fontFamily: "Menlo", flexShrink: 1 },
  sheetBody: { alignSelf: "center", width: "100%", maxWidth: layout.sheet.formWidth, gap: space[4], padding: space[5] },
});
