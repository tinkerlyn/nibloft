import { Pressable, StyleSheet, Text, View } from "react-native";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { colors, space, typography } from "../../design/tokens";
import { plainPluginValue } from "../registry";
import { BrowserHandoff } from "./BrowserHandoff";

type Props = {
  plugin?: string;
  property: string;
  pageId: string;
  row: string;
  value: unknown;
  selected?: boolean;
  onFocus?: () => void;
  onMenu?: () => void;
};

export function PluginCell({ plugin, property, pageId, row, value, selected, onFocus, onMenu }: Props) {
  const { scheme, t } = useAccountPresentation();
  const name = plugin || property;
  const preview = plainPluginValue(value);
  return (
    <View style={[styles.layout, selected && { backgroundColor: colors.fillSelected[scheme], borderColor: colors.tint[scheme], borderWidth: 1 }]}>
      <Pressable
        style={styles.cell}
        onPress={onFocus}
        onLongPress={onMenu}
        accessibilityRole="text"
        accessibilityLabel={[property, row, name, preview].filter(Boolean).join(", ")}
        accessibilityHint={t("mobilePlugins.propertyReadOnly")}
        accessibilityState={{ selected }}
      >
        <Text numberOfLines={1} style={{ color: colors.labelSecondary[scheme], fontSize: typography.contentBody.size }}>
          {name}
        </Text>
        {preview && (
          <Text numberOfLines={1} style={{ color: colors.labelPrimary[scheme], fontSize: typography.contentBody.size }}>
            {preview}
          </Text>
        )}
      </Pressable>
      <BrowserHandoff pageId={pageId} compact />
    </View>
  );
}

const styles = StyleSheet.create({
  layout: { flex: 1, flexDirection: "row" },
  cell: { flex: 1, justifyContent: "center", overflow: "hidden", paddingHorizontal: space[2] },
});
