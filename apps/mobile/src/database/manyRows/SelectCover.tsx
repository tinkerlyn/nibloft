import type { ReactNode } from "react";
import { Animated, Pressable, StyleSheet, View, type StyleProp, type ViewStyle } from "react-native";
import { NativeShellSymbol } from "../../../modules/shell";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { colors, hitTarget, radius, withAlpha } from "../../design/tokens";
import type { Spot } from "../../reuse/manyRows";
import type { Selecting } from "./selection";

/**
 * A row or a card while rows are being selected: a tap selects it or lets go of it, and nothing in it can be used. With two
 * fingers, all between them, or from the one picked last.
 */
export function SelectCover({
  selecting,
  spot,
  title,
  disabled,
  style,
  mark,
  corners,
  children,
}: {
  selecting: Selecting;
  spot: Spot;
  title: string;
  /** One that can't be changed. */
  disabled: boolean;
  style?: StyleProp<ViewStyle>;
  /** Where the check mark stands. */
  mark?: Animated.WithAnimatedValue<StyleProp<ViewStyle>>;
  /** How round the corners of a card are. */
  corners?: number;
  children: ReactNode;
}) {
  const { scheme, t } = useAccountPresentation();
  const { ids, toggle, fingers } = selecting;
  const checked = ids.has(spot.id) && !disabled;
  return (
    <View
      style={style}
      onTouchStart={({ nativeEvent }) => {
        if (nativeEvent.touches.length < 2) fingers.current = [];
        if (!disabled) fingers.current.push(spot);
      }}
    >
      <View pointerEvents="none" accessibilityElementsHidden importantForAccessibility="no-hide-descendants" style={style}>
        {children}
      </View>
      <Pressable
        accessibilityRole="checkbox"
        accessibilityLabel={t("table.selectRow", { title: title || t("common.untitled") })}
        accessibilityState={{ checked, disabled }}
        accessibilityActions={disabled ? undefined : [{ name: "range", label: t("mobileDatabase.selectUpTo") }]}
        onAccessibilityAction={() => toggle(spot, "last")}
        disabled={disabled}
        onPress={() => {
          const [first, second] = fingers.current;
          fingers.current = [];
          if (!first || !second) return toggle(spot);
          if (first.id === second.id && first.group === second.group) toggle(spot, "last");
          else toggle(second, first);
        }}
        style={({ pressed }) => [
          StyleSheet.absoluteFill,
          (checked || pressed) && { backgroundColor: withAlpha(colors.tint[scheme], 0.12), borderRadius: corners },
        ]}
      />
      <Animated.View pointerEvents="none" style={[styles.mark, mark]}>
        {!disabled && (
          <View style={[styles.disc, { backgroundColor: colors.background[scheme] }]}>
            <NativeShellSymbol
              name={checked ? "checkmark.circle.fill" : "circle"}
              color={(checked ? colors.tint : colors.labelTertiary)[scheme]}
              style={styles.symbol}
            />
          </View>
        )}
      </Animated.View>
    </View>
  );
}

const styles = StyleSheet.create({
  mark: { position: "absolute", top: 0, bottom: 0, left: 0, width: hitTarget.min, alignItems: "center", justifyContent: "center" },
  disc: { borderRadius: radius.card, padding: 2 },
  symbol: { width: 22, height: 22 },
});
