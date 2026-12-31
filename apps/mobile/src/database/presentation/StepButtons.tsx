import { Pressable, StyleSheet, View } from "react-native";
import { NativeShellSymbol } from "../../../modules/shell";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { colors, hitTarget, radius } from "../../design/tokens";

/** Up and down for one line of a short list, and taking it off. Undefined: there is no place that way. */
export function StepButtons({ name, up, down, remove }: { name: string; up?: () => void; down?: () => void; remove?: { label: string; press: () => void } }) {
  const { t, scheme } = useAccountPresentation();
  const button = (label: string, symbol: string, press: (() => void) | undefined) => (
    <Pressable
      key={symbol}
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityState={{ disabled: !press }}
      disabled={!press}
      onPress={press}
      style={({ pressed }) => [own.button, pressed && { backgroundColor: colors.fillPressed[scheme] }, !press && own.disabled]}
    >
      <NativeShellSymbol name={symbol} color={colors.labelSecondary[scheme]} style={own.symbol} />
    </Pressable>
  );
  return (
    <View style={own.row}>
      {button(`${t("arrange.moveUp")}: ${name}`, "chevron.up", up)}
      {button(`${t("arrange.moveDown")}: ${name}`, "chevron.down", down)}
      {remove && button(remove.label, "xmark", remove.press)}
    </View>
  );
}

const own = StyleSheet.create({
  row: { flexDirection: "row" },
  button: { width: hitTarget.min, minHeight: hitTarget.min, alignItems: "center", justifyContent: "center", borderRadius: radius.control },
  disabled: { opacity: 0.3 },
  symbol: { width: 16, height: 16 },
});
