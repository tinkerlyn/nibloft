import { useState } from "react";
import { useLinkTo, useNavigation } from "@react-navigation/native";
import { Alert, ScrollView, StyleSheet, Text, useColorScheme, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { AuthButton } from "../../auth/SignInScreen";
import { colors, layout, space, typography } from "../../design/tokens";
import { t } from "../../reuse/i18n";
import { Connections } from "./Connections";
import { openSampleStore } from "./local";
import { SampleDocument } from "./SampleDocument";
import { SamplePDF } from "./SamplePDF";
import type { SampleStore } from "./store";

type Content = {
  kind: "note" | "pdf";
  store: SampleStore;
  saved: ReturnType<SampleStore["read"]>;
};

export function OwnerSampleScreen() {
  const linkTo = useLinkTo();
  const navigation = useNavigation();
  const scheme = useColorScheme() === "dark" ? "dark" : "light";
  const [content, setContent] = useState<Content>();
  const [failed, setFailed] = useState(false);

  function open(kind: Content["kind"]) {
    setFailed(false);
    try {
      const store = openSampleStore();
      setContent({ kind, store, saved: store.read() });
    } catch {
      setFailed(true);
    }
  }

  function reset() {
    Alert.alert(t("mobileSample.reset"), t("mobileSample.confirmReset"), [
      { text: t("common.cancel"), style: "cancel" },
      {
        text: t("mobileSample.resetAction"),
        style: "destructive",
        onPress() {
          try {
            openSampleStore().reset();
            setFailed(false);
          } catch {
            setFailed(true);
          }
        },
      },
    ]);
  }

  const title = content?.kind === "note" ? "mobileSample.note" : content?.kind === "pdf" ? "mobileSample.pdf" : "mobileSample.title";
  const heading = (
    <Text accessibilityRole="header" dynamicTypeRamp={typography.stateTitle.textStyle} style={[styles.title, { color: colors.labelPrimary[scheme] }]}>
      {t(title)}
    </Text>
  );
  const error = failed && (
    <Text accessibilityRole="alert" dynamicTypeRamp={typography.stateMessage.textStyle} style={{ color: colors.danger[scheme] }}>
      {t("mobileSample.storageError")}
    </Text>
  );

  return (
    <SafeAreaView style={[styles.page, { backgroundColor: colors.background[scheme] }]}>
      {content ? (
        <>
          <View style={styles.toolbar}>
            <AuthButton
              title={t("mobileSample.title")}
              scheme={scheme}
              onPress={() => {
                setFailed(false);
                setContent(undefined);
              }}
            />
            {heading}
            {error}
          </View>
          {content.kind === "note" ? (
            <SampleDocument blocks={content.saved.note} store={content.store} onError={() => setFailed(true)} />
          ) : (
            <SamplePDF items={content.saved.ink} store={content.store} onError={() => setFailed(true)} />
          )}
        </>
      ) : (
        <ScrollView contentContainerStyle={styles.scroll}>
          <View style={styles.menu}>
            <View style={styles.back}>
              <AuthButton title={t("common.back")} scheme={scheme} onPress={() => (navigation.canGoBack() ? navigation.goBack() : linkTo("/"))} />
            </View>
            {heading}
            <Text dynamicTypeRamp={typography.stateMessage.textStyle} style={[styles.body, { color: colors.labelSecondary[scheme] }]}>
              {t("mobileSample.intro")}
            </Text>
            <AuthButton title={t("mobileSample.note")} scheme={scheme} onPress={() => open("note")} />
            <AuthButton title={t("mobileSample.pdf")} scheme={scheme} onPress={() => open("pdf")} />
            <AuthButton title={t("mobileSample.reset")} scheme={scheme} onPress={reset} />
            {error}
            <Text accessibilityRole="header" dynamicTypeRamp={typography.stateTitle.textStyle} style={[styles.title, { color: colors.labelPrimary[scheme] }]}>
              {t("mobileSample.connections")}
            </Text>
            <Connections scheme={scheme} />
          </View>
        </ScrollView>
      )}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  page: { flex: 1 },
  toolbar: { padding: layout.document.marginCompact, flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space[3] },
  scroll: { padding: layout.document.marginCompact },
  menu: { width: "100%", maxWidth: layout.contentMin, alignSelf: "center", gap: space[3] },
  back: { alignSelf: "flex-start" },
  title: { flexShrink: 1, fontSize: typography.stateTitle.size, fontWeight: typography.stateTitle.weight },
  body: { fontSize: typography.stateMessage.size },
});
