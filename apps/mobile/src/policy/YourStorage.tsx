import { useEffect, type ReactNode } from "react";
import { AccessibilityInfo, StyleSheet, Text, View } from "react-native";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import { SettingsGroup } from "../account/preferences/SettingsUI";
import type { AccountIdentity } from "../connection/types";
import { colors, radius, space, typography } from "../design/tokens";
import type { MemberStorage } from "../reuse/storage";
import type { MemberStorageView } from "./member-storage";
import { describeStorage } from "./storage-figures";
import { useMemberStorage } from "./useMemberStorage";

type Presentation = {
  /** Bytes the person is about to send, to warn when they seem not to fit. */
  adding?: number;
  /** For a sheet that applies the text size itself: a box in place of a settings section. */
  textScale?: number;
};

/**
 * The signed-in person's own part of a team's storage. Shows nothing where it doesn't apply or isn't known: other
 * spaces, older servers, offline. It is advice only, so it never disables an upload: the server checks each one.
 */
export function YourStorage({ identity, workspaceId, ...presentation }: Presentation & { identity: AccountIdentity; workspaceId: string | undefined }) {
  const storage = useMemberStorage(identity, workspaceId);
  return storage ? <StorageFigures storage={storage} {...presentation} /> : null;
}

export function StorageFigures({ storage, adding, textScale }: Presentation & { storage: MemberStorageView }) {
  const { t, scheme } = useAccountPresentation();
  const title = t("policy.storage.title");
  const body =
    storage === "checking" ? (
      <Copy textScale={textScale}>{t("policy.storage.checking")}</Copy>
    ) : (
      <Figures storage={storage} adding={adding} textScale={textScale} />
    );
  if (textScale === undefined) return <SettingsGroup title={title}>{body}</SettingsGroup>;
  return (
    <View style={[styles.box, { borderColor: colors.separator[scheme] }]}>
      <Copy textScale={textScale} kind="header">
        {title}
      </Copy>
      {body}
    </View>
  );
}

function Figures({ storage, adding, textScale }: Presentation & { storage: MemberStorage }) {
  const { t, locale, scheme } = useAccountPresentation();
  const { figures, warning, notes } = describeStorage(storage, t, locale, adding);
  const { allocationBytes, usedBytes, reservedBytes } = storage;
  const part = (bytes: number) => `${Math.min(100, (bytes / (allocationBytes || 1)) * 100)}%` as const;
  useEffect(() => {
    if (warning) AccessibilityInfo.announceForAccessibility(warning);
  }, [warning]);
  return (
    <View style={styles.figures}>
      {figures.map(({ label, value }) => (
        <View key={label} accessible accessibilityLabel={`${label}, ${value}`} style={styles.figure}>
          <Copy textScale={textScale}>{label}</Copy>
          <Copy textScale={textScale} kind="value">
            {value}
          </Copy>
        </View>
      ))}
      {/* The figures above say the same in words. */}
      {!!allocationBytes && (
        <View
          accessibilityElementsHidden
          importantForAccessibility="no-hide-descendants"
          style={[styles.track, { backgroundColor: colors.fillSecondary[scheme] }]}
        >
          <View style={[styles.part, { width: part(usedBytes), backgroundColor: colors.tint[scheme] }]} />
          <View style={[styles.part, styles.uploading, { width: part(reservedBytes), backgroundColor: colors.tint[scheme] }]} />
        </View>
      )}
      {warning && (
        <Copy textScale={textScale} kind="value">
          {warning}
        </Copy>
      )}
      {notes.map((note) => (
        <Copy key={note} textScale={textScale} kind="note">
          {note}
        </Copy>
      ))}
    </View>
  );
}

function Copy({ children, kind, textScale }: { children: ReactNode; kind?: "header" | "value" | "note"; textScale?: number }) {
  const { scheme } = useAccountPresentation();
  const type = kind === "note" ? typography.propertyValue : typography.sidebarRow;
  return (
    <Text
      accessibilityRole={kind === "header" ? "header" : undefined}
      allowFontScaling={textScale === undefined}
      dynamicTypeRamp={type.textStyle}
      style={[
        styles.copy,
        {
          color: (kind === "note" ? colors.labelSecondary : colors.labelPrimary)[scheme],
          fontSize: type.size * (textScale ?? 1),
          fontWeight: kind === "header" || kind === "value" ? "600" : type.weight,
        },
      ]}
    >
      {children}
    </Text>
  );
}

const styles = StyleSheet.create({
  box: { borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.control, padding: space[3], gap: space[2] },
  figures: { gap: space[2] },
  // The value moves under its label where a translation or a large text size needs the width.
  figure: { flexDirection: "row", flexWrap: "wrap", justifyContent: "space-between", columnGap: space[3] },
  copy: { flexShrink: 1 },
  track: { flexDirection: "row", height: space[2], borderRadius: radius.capsule, overflow: "hidden" },
  part: { flexShrink: 0 },
  uploading: { opacity: 0.5 },
});
