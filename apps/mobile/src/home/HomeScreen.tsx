import { useEffect } from "react";
import { Image, Pressable, StyleSheet, Text, View } from "react-native";
import { useLinkTo, useNavigation } from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import { SafeAreaView } from "react-native-safe-area-context";
import { documentInputCheckRequested, documentInputPrototypeEnabled } from "../document/input/DocumentInputPrototypeScreen";
import { useUndecided } from "../account/recovery/undecided";
import { AccountEntry } from "../account/profile/AccountEntry";
import { useAccountPreferences, useAccountPresentation } from "../account/preferences/AccountProvider";
import { accountKey } from "../connection";
import { AppShell } from "../shell/AppShell";
import { nibloftLogo } from "../auth/logo";
import { colors, hitTarget, radius, space, typography } from "../design/tokens";

export function HomeScreen() {
  const navigation = useNavigation<NativeStackNavigationProp<{ InkPrototype: undefined; About: undefined }>>();
  const linkTo = useLinkTo();
  const { scheme, t } = useAccountPresentation();
  const { account, profile, view } = useAccountPreferences();
  const undecided = useUndecided(account?.identity);
  const link = [styles.link, { color: colors.tint[scheme] }];
  useEffect(() => {
    if (!documentInputCheckRequested()) return;
    const frame = requestAnimationFrame(() => linkTo("/debug/document-input"));
    return () => cancelAnimationFrame(frame);
  }, [linkTo]);

  // Signed out: a welcome view like the web's sign-in card. The app icon, one prominent Sign in and quiet links below.
  const welcome = (
    <SafeAreaView style={[styles.content, { backgroundColor: colors.sidebarBackground[scheme] }]}>
      <View style={styles.hero}>
        <Image accessibilityIgnoresInvertColors source={nibloftLogo} style={styles.logo} />
        <Text accessibilityRole="header" dynamicTypeRamp={typography.stateTitle.textStyle} style={[styles.title, { color: colors.labelPrimary[scheme] }]}>
          Nibloft
        </Text>
        <Text dynamicTypeRamp={typography.stateMessage.textStyle} style={[styles.message, { color: colors.labelSecondary[scheme] }]}>
          {t("mobileAuth.welcome")}
        </Text>
        <Pressable
          accessibilityRole="button"
          onPress={() => linkTo("/sign-in")}
          style={({ pressed }) => [styles.primary, { backgroundColor: colors.tint[scheme], opacity: pressed ? 0.8 : 1 }]}
        >
          <Text style={[styles.primaryLabel, { color: colors.onTint[scheme] }]}>{t("mobileAuth.signIn")}</Text>
        </Pressable>
      </View>
      <View style={styles.links}>
        <Pressable accessibilityRole="button" onPress={() => linkTo("/owner-sample")}>
          <Text style={link}>{t("mobileSample.title")}</Text>
        </Pressable>
        <AccountEntry open={() => linkTo("/account")} />
        <Pressable accessibilityRole="button" onPress={() => navigation.navigate("About")}>
          <Text style={link}>{t("credits.about")}</Text>
        </Pressable>
      </View>
      {(__DEV__ || documentInputPrototypeEnabled()) && (
        <View style={styles.links}>
          {__DEV__ && (
            <Pressable accessibilityRole="button" onPress={() => navigation.navigate("InkPrototype")}>
              <Text style={link}>Ink prototype</Text>
            </Pressable>
          )}
          <Pressable accessibilityRole="button" onPress={() => linkTo("/debug/document-input")}>
            <Text style={link}>Open Document input prototype</Text>
          </Pressable>
          {__DEV__ && (
            <>
              <Pressable accessibilityRole="button" onPress={() => linkTo("/debug/document-projection")}>
                <Text style={link}>Open Document projection prototype</Text>
              </Pressable>
              <Pressable accessibilityRole="button" onPress={() => linkTo("/debug/connection")}>
                <Text style={link}>Connections</Text>
              </Pressable>
            </>
          )}
        </View>
      )}
    </SafeAreaView>
  );
  if (!account) return welcome;
  return (
    <AppShell
      // Nothing of the account can be opened before the decision. All of it is opened anew after.
      key={accountKey(account.identity) + (undecided ? " undecided" : "")}
      account={account}
      undecided={undecided}
      server={profile?.profile}
      hidden={view.preferences.ready ? view.preferences.values.sidebarHidden : undefined}
      openAccount={() => linkTo("/account")}
      openOffline={() => linkTo("/account/offline")}
    />
  );
}

const styles = StyleSheet.create({
  content: { flex: 1, alignItems: "center", justifyContent: "center", gap: space[6], paddingHorizontal: space[4] },
  hero: { width: "100%", maxWidth: 400, alignItems: "center", gap: space[2] },
  logo: { width: 72, height: 72, borderRadius: radius.card + 4, marginBottom: space[2] },
  title: { fontSize: typography.stateTitle.size, fontWeight: typography.stateTitle.weight, textAlign: "center" },
  message: { fontSize: typography.stateMessage.size, textAlign: "center", marginBottom: space[4] },
  primary: { alignSelf: "stretch", minHeight: 50, justifyContent: "center", alignItems: "center", paddingHorizontal: space[5], borderRadius: radius.capsule },
  primaryLabel: { fontSize: 17, fontWeight: "600" },
  links: { flexDirection: "row", flexWrap: "wrap", justifyContent: "center", alignItems: "center" },
  link: { fontSize: typography.toolbarSubtitle.size, padding: space[3], minHeight: hitTarget.min },
});
