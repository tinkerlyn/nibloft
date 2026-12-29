import { useState } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { NativeShellSymbol } from "../../modules/shell";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import { colors, hitTarget, layout, radius, space, typography } from "../design/tokens";

type LineProps = { inspector: boolean; onPress(): void };

/**
 * The title of a section of a row's properties, which folds it: a heading for VoiceOver that says whether it is folded, and
 * reached with Tab on a hardware keyboard.
 */
export function SectionHeading({ title, folded, inspector, onPress }: LineProps & { title: string; folded: boolean }) {
  const { t, scheme } = useAccountPresentation();
  const [focused, setFocused] = useState(false);
  return (
    <Pressable
      accessibilityRole="header"
      accessibilityLabel={title}
      accessibilityState={{ expanded: !folded }}
      // UIKit has no word for what is folded, and React Native says only "expanded".
      accessibilityValue={folded ? { text: t("mobileSidebar.collapsed") } : undefined}
      accessibilityHint={t(folded ? "toggle.expand" : "toggle.collapse")}
      focusable
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      onPress={onPress}
      style={[styles.line, inspector && styles.inspector, { borderColor: focused ? colors.focusRing[scheme] : "transparent" }]}
    >
      <NativeShellSymbol name={folded ? "chevron.right" : "chevron.down"} color={colors.labelSecondary[scheme]} style={styles.symbol} />
      <Text dynamicTypeRamp={typography.inspectorSection.textStyle} style={[styles.title, { color: colors.labelSecondary[scheme] }]}>
        {title}
      </Text>
    </Pressable>
  );
}

/** "2 hidden properties · show", so that nobody has to guess why a field is missing. */
export function HiddenPropertiesLine({ count, open, inspector, onPress }: LineProps & { count: number; open: boolean }) {
  const { t, scheme } = useAccountPresentation();
  const [focused, setFocused] = useState(false);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ expanded: open }}
      focusable
      onFocus={() => setFocused(true)}
      onBlur={() => setFocused(false)}
      onPress={onPress}
      style={[styles.line, inspector && styles.inspector, { borderColor: focused ? colors.focusRing[scheme] : "transparent" }]}
    >
      <View style={styles.symbol} />
      <Text dynamicTypeRamp={typography.propertyName.textStyle} style={[styles.hidden, { color: colors.labelSecondary[scheme] }]}>
        {t("arrange.hiddenCount", { count })} · <Text style={{ color: colors.tint[scheme] }}>{t(open ? "arrange.hide" : "arrange.show")}</Text>
      </Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  line: { minHeight: hitTarget.min, flexDirection: "row", alignItems: "center", gap: space[1], borderWidth: 2, borderRadius: radius.row },
  inspector: { paddingHorizontal: layout.sidebarRow.horizontalPadding },
  symbol: { width: 16, height: 16 },
  title: { flex: 1, fontSize: typography.inspectorSection.size, fontWeight: typography.inspectorSection.weight },
  hidden: { flex: 1, fontSize: typography.propertyName.size },
});
