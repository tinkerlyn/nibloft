import { useEffect } from "react";
import { Pressable, StyleSheet, Text } from "react-native";
import { useLinkTo, useNavigation } from "@react-navigation/native";
import type { NativeStackNavigationProp } from "@react-navigation/native-stack";
import { SafeAreaView } from "react-native-safe-area-context";
import { documentInputCheckRequested } from "../document/input/DocumentInputPrototypeScreen";
import { t } from "../reuse/i18n";

export function HomeScreen() {
  const navigation = useNavigation<NativeStackNavigationProp<{ InkPrototype: undefined; About: undefined }>>();
  const linkTo = useLinkTo();
  useEffect(() => {
    if (!documentInputCheckRequested()) return;
    const frame = requestAnimationFrame(() => linkTo("/debug/document-input"));
    return () => cancelAnimationFrame(frame);
  }, [linkTo]);

  return (
    <SafeAreaView style={styles.content}>
      <Text style={styles.title} accessibilityRole="header">
        Nibloft
      </Text>
      <Pressable accessibilityRole="button" onPress={() => linkTo("/owner-sample")}>
        <Text style={styles.link}>{t("mobileSample.title")}</Text>
      </Pressable>
      {__DEV__ && (
        <>
          <Pressable accessibilityRole="button" onPress={() => navigation.navigate("InkPrototype")}>
            <Text style={styles.link}>Ink prototype</Text>
          </Pressable>
          <Pressable accessibilityRole="button" onPress={() => linkTo("/debug/document-input")}>
            <Text style={styles.link}>Open Document input prototype</Text>
          </Pressable>
          <Pressable accessibilityRole="button" onPress={() => linkTo("/debug/document-projection")}>
            <Text style={styles.link}>Open Document projection prototype</Text>
          </Pressable>
          <Pressable accessibilityRole="button" onPress={() => linkTo("/debug/connection")}>
            <Text style={styles.link}>Connections</Text>
          </Pressable>
        </>
      )}
      <Pressable accessibilityRole="button" onPress={() => navigation.navigate("About")}>
        <Text style={styles.link}>{t("credits.about")}</Text>
      </Pressable>
      <Pressable accessibilityRole="button" onPress={() => linkTo("/sign-in")}>
        <Text style={styles.link}>{t("mobileAuth.signIn")}</Text>
      </Pressable>
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  content: {
    flex: 1,
    alignItems: "center",
    justifyContent: "center",
    backgroundColor: "#f6f5f0",
  },
  link: { color: "#175cd3", fontSize: 17, padding: 14 },
  title: {
    color: "#22211e",
    fontSize: 28,
    fontWeight: "600",
  },
});
