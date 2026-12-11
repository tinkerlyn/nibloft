import { useEffect } from "react";
import { Pressable, StyleSheet, Text, View } from "react-native";
import { useLinkTo, useNavigation } from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import { SafeAreaView } from "react-native-safe-area-context";
import { documentInputCheckRequested } from "../document/input/DocumentInputPrototypeScreen";
import { AccountEntry } from "../account/profile/AccountEntry";
import { useAccountPreferences, useAccountPresentation } from "../account/preferences/AccountProvider";
import { accountKey } from "../connection";
import { AppShell } from "../shell/AppShell";
import { colors, hitTarget, space, typography } from "../design/tokens";

export function HomeScreen() {
  const navigation = useNavigation<NativeStackNavigationProp<{ InkPrototype: undefined; About: undefined }>>();
  const linkTo = useLinkTo();
  const { scheme, t } = useAccountPresentation();
  const { account, profile, view } = useAccountPreferences();
  const link = [styles.link, { color: colors.tint[scheme] }];
  useEffect(() => {
    if (!documentInputCheckRequested()) return;
    const frame = requestAnimationFrame(() => linkTo("/debug/document-input"));
    return () => cancelAnimationFrame(frame);
  }, [linkTo]);

  const welcome = (
    <SafeAreaView style={[styles.content, { backgroundColor: colors.background[scheme] }]}>
      <Text style={[styles.title, { color: colors.labelPrimary[scheme] }]} accessibilityRole="header">
        Nibloft
      </Text>
      <Pressable accessibilityRole="button" onPress={() => linkTo("/owner-sample")}>
        <Text style={link}>{t("mobileSample.title")}</Text>
      </Pressable>
      {__DEV__ && (
        <>
          <Pressable accessibilityRole="button" onPress={() => navigation.navigate("InkPrototype")}>
            <Text style={link}>Ink prototype</Text>
          </Pressable>
          <Pressable accessibilityRole="button" onPress={() => linkTo("/debug/document-input")}>
            <Text style={link}>Open Document input prototype</Text>
          </Pressable>
          <Pressable accessibilityRole="button" onPress={() => linkTo("/debug/document-projection")}>
            <Text style={link}>Open Document projection prototype</Text>
          </Pressable>
          <Pressable accessibilityRole="button" onPress={() => linkTo("/debug/connection")}>
            <Text style={link}>Connections</Text>
          </Pressable>
        </>
      )}
      <View style={styles.accountLinks}>
        <AccountEntry open={() => linkTo("/account")} />
        <Pressable accessibilityRole="button" onPress={() => navigation.navigate("About")}>
          <Text style={link}>{t("credits.about")}</Text>
        </Pressable>
      </View>
      <Pressable accessibilityRole="button" onPress={() => linkTo("/sign-in")}>
        <Text style={link}>{t("mobileAuth.signIn")}</Text>
      </Pressable>
    </SafeAreaView>
  );
  if (!account) return welcome;
  return (
    <AppShell
      key={accountKey(account.identity)}
      account={account}
      server={profile?.profile}
      hidden={view.preferences.ready ? view.preferences.values.sidebarHidden : undefined}
      openAccount={() => linkTo("/account")}
      openOffline={() => linkTo("/offline")}
    />
  );
}

const styles = StyleSheet.create({
  content: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    paddingHorizontal: space[4],
  },
  accountLinks: { flexDirection: "row", flexWrap: "wrap", justifyContent: "center", alignItems: "center" },
  link: { fontSize: typography.button.size, padding: space[3], minHeight: hitTarget.min },
  title: {
    fontSize: typography.heading2.size,
    fontWeight: typography.heading2.weight,
  },
});
