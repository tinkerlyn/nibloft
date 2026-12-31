import { StyleSheet, Text, View } from "react-native";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { SettingsText } from "../../account/preferences/SettingsUI";
import { colors, hitTarget, radius, space } from "../../design/tokens";

/** A line of a list of people. What VoiceOver reads is said by what it stands in. */
export function Person({ name }: { name: string }) {
  const { scheme } = useAccountPresentation();
  return (
    <View style={styles.person}>
      <View style={[styles.avatar, { backgroundColor: colors.fillSecondary[scheme] }]}>
        <Text allowFontScaling={false} style={{ color: colors.labelPrimary[scheme] }}>
          {Array.from(name.trim())[0]?.toLocaleUpperCase() ?? ""}
        </Text>
      </View>
      <View style={styles.name}>
        <SettingsText>{name}</SettingsText>
      </View>
    </View>
  );
}

const styles = StyleSheet.create({
  person: { flexDirection: "row", alignItems: "center", gap: space[3], minHeight: hitTarget.min },
  avatar: { width: 28, height: 28, borderRadius: radius.capsule, alignItems: "center", justifyContent: "center" },
  name: { flex: 1, minWidth: 0 },
});
