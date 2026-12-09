import { useNavigation, type NavigationProp } from "@react-navigation/native";
import Constants from "expo-constants";
import { useEffect, useState, type ReactNode } from "react";
import { Linking, Pressable, ScrollView, SectionList, StyleSheet, Text, View, useColorScheme } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { nibloftAbout } from "../../modules/nibloft-about";
import { colors, hitTarget, layout, radius, space, typography } from "../design/tokens";
import { t } from "../reuse/i18n";
import fixture from "./fixture.json";
import { noticeKey, noticeSections, parseNotices, sourceLinks, type ComponentNotice, type ConnectedInstance } from "./model";

type Theme = "light" | "dark";
type Page =
  | { kind: "about" }
  | { kind: "text"; title: string; text: string }
  | { kind: "list"; components: ComponentNotice[] }
  | { kind: "component"; component: ComponentNotice; components: ComponentNotice[] };

const config = Constants.expoConfig;
const name = config?.name ?? "Nibloft";
const licence = "AGPL-3.0-only";
const isFixture = nibloftAbout.fixtureRequested();

function readLicence() {
  return nibloftAbout.readBundleResource("LICENSE");
}

async function readNotices() {
  return parseNotices(await nibloftAbout.readBundleResource("notices"));
}

function Row({ label, detail, onPress, theme, link = false }: { label: string; detail?: string; onPress: () => void; theme: Theme; link?: boolean }) {
  return (
    <Pressable
      accessibilityRole={link ? "link" : "button"}
      accessibilityLabel={detail ? `${label}, ${detail}` : label}
      accessibilityHint={link ? t("credits.openBrowser") : undefined}
      onPress={onPress}
      style={({ pressed }) => [styles.row, { backgroundColor: pressed ? colors.fillPressed[theme] : colors.background[theme] }]}
    >
      <View style={styles.rowLabel}>
        <Text
          dynamicTypeRamp={typography.sidebarRowSelected.textStyle}
          style={[styles.rowTitle, { color: link ? colors.tint[theme] : colors.labelPrimary[theme] }]}
        >
          {label}
        </Text>
        {detail && (
          <Text dynamicTypeRamp={typography.propertyValue.textStyle} style={[styles.detail, { color: colors.labelSecondary[theme] }]}>
            {detail}
          </Text>
        )}
      </View>
      <Text accessible={false} importantForAccessibility="no" style={[styles.rowTitle, { color: colors.labelSecondary[theme] }]}>
        {link ? "↗" : "›"}
      </Text>
    </Pressable>
  );
}

function Group({ theme, children }: { theme: Theme; children: ReactNode }) {
  return <View style={[styles.group, { borderColor: colors.separator[theme], backgroundColor: colors.separator[theme] }]}>{children}</View>;
}

function groupTitle(kind: string) {
  switch (kind) {
    case "npm":
      return t("credits.jsPackages");
    case "pod":
      return t("credits.nativePods");
    case "workspace":
      return t("credits.workspacePackages");
    default:
      return t("credits.otherComponents");
  }
}

export function AboutScreen({ instance }: { instance?: ConnectedInstance } = {}) {
  const navigation = useNavigation<NavigationProp<{ Home: undefined }>>();
  const theme = useColorScheme() === "dark" ? "dark" : "light";
  const [page, setPage] = useState<Page>({ kind: "about" });
  const [status, setStatus] = useState<"loading" | "resource-error" | "link-error">();
  const buildNumber = nibloftAbout.buildNumber();
  const appSource = config?.extra?.appSource;
  const { app, server } = sourceLinks(appSource?.url, isFixture ? fixture.instance : instance);
  const serverAddress = server?.address;
  const serverUrl = server?.url;
  const title =
    page.kind === "text"
      ? page.title
      : page.kind === "component"
        ? page.component.name
        : page.kind === "list"
          ? t("credits.thirdPartyNotices")
          : t("credits.about");

  useEffect(() => {
    if (!isFixture) return;
    void Promise.all([readLicence(), readNotices(), nibloftAbout.readBundleResource("NOTICE"), nibloftAbout.readBundleResource("THIRD-PARTY-NOTICES")])
      .then(([licenceText, notices, projectNotice, plainNotices]) =>
        nibloftAbout.writeCheckResult(
          JSON.stringify({
            app,
            appCommit: config?.extra?.appSource?.commit,
            server: { address: serverAddress, url: serverUrl },
            bundledSource: notices.app.source,
            components: noticeSections(notices.components).reduce((total, section) => total + section.data.length, 0),
            licence: licenceText,
            projectNotice,
            plainNoticesPresent: plainNotices.includes("Nibloft for iPad"),
            developmentBundle: __DEV__,
          }),
        ),
      )
      .catch((error: unknown) => nibloftAbout.writeCheckResult(JSON.stringify({ error: String(error) })));
  }, [app, serverAddress, serverUrl]);

  function load(getPage: () => Promise<Page>) {
    if (status === "loading") return;
    setStatus("loading");
    void getPage()
      .then((next) => {
        setStatus(undefined);
        setPage(next);
      })
      .catch(() => setStatus("resource-error"));
  }

  function goBack() {
    setStatus(undefined);
    if (page.kind === "component") setPage({ kind: "list", components: page.components });
    else if (page.kind !== "about") setPage({ kind: "about" });
    else if (navigation.canGoBack()) navigation.goBack();
    else navigation.navigate("Home");
  }

  function openLink(url: string) {
    setStatus(undefined);
    void Linking.openURL(url).catch(() => setStatus("link-error"));
  }

  return (
    <SafeAreaView style={[styles.screen, { backgroundColor: colors.sidebarBackground[theme] }]}>
      <View style={[styles.toolbar, { borderBottomColor: colors.separator[theme] }]}>
        <Pressable onPress={goBack} accessibilityRole="button" style={styles.back} accessibilityLabel={t("common.back")}>
          <Text style={[styles.rowTitle, { color: colors.tint[theme] }]}>{`‹  ${t("common.back")}`}</Text>
        </Pressable>
        <Text
          accessibilityRole="header"
          dynamicTypeRamp={typography.toolbarTitle.textStyle}
          style={[styles.toolbarTitle, { color: colors.labelPrimary[theme] }]}
        >
          {title}
        </Text>
      </View>
      {status && (
        <Text accessibilityLiveRegion="polite" style={[styles.status, styles.detail, { color: colors.labelPrimary[theme] }]}>
          {status === "loading" ? t("common.loading") : status === "link-error" ? t("credits.linkError") : t("credits.offlineResourceError")}
        </Text>
      )}

      {page.kind === "about" && (
        <ScrollView contentContainerStyle={styles.column}>
          <View style={styles.identity}>
            <Text accessibilityRole="header" dynamicTypeRamp={typography.pageTitle.textStyle} style={[styles.name, { color: colors.labelPrimary[theme] }]}>
              {name}
            </Text>
            {config?.version && buildNumber && (
              <Text style={[styles.body, { color: colors.labelSecondary[theme] }]}>
                {t("credits.appVersionBuild", { version: config.version, build: buildNumber })}
              </Text>
            )}
          </View>
          <View style={styles.copy}>
            <Text style={[styles.rowTitle, { color: colors.labelPrimary[theme] }]}>{t("credits.basedOn")}</Text>
            <Text style={[styles.body, { color: colors.labelSecondary[theme] }]}>{t("credits.modifiedApp", { name })}</Text>
            <Text style={[styles.body, { color: colors.labelSecondary[theme] }]}>{t("credits.appWarranty", { name })}</Text>
          </View>
          <Group theme={theme}>
            <Row
              theme={theme}
              label={t("credits.license")}
              detail={licence}
              onPress={() => load(async () => ({ kind: "text", title: t("credits.license"), text: await readLicence() }))}
            />
            <Row
              theme={theme}
              label={t("credits.projectNotice")}
              onPress={() => load(async () => ({ kind: "text", title: t("credits.projectNotice"), text: await nibloftAbout.readBundleResource("NOTICE") }))}
            />
            <Row
              theme={theme}
              label={t("credits.thirdPartyNotices")}
              onPress={() => load(async () => ({ kind: "list", components: (await readNotices()).components }))}
            />
          </Group>
          {app && (
            <Group theme={theme}>
              <Row
                theme={theme}
                label={t("credits.appSource")}
                detail={typeof appSource?.commit === "string" ? undefined : t("credits.developmentSource", { url: app })}
                onPress={() => openLink(app)}
                link
              />
            </Group>
          )}
          {server && (
            <Group theme={theme}>
              <Row theme={theme} label={t("credits.serverSource")} detail={server.address} onPress={() => openLink(server.url)} link />
            </Group>
          )}
        </ScrollView>
      )}

      {page.kind === "list" && (
        <SectionList
          key="third-party-notices"
          style={styles.list}
          sections={noticeSections(page.components)}
          keyExtractor={noticeKey}
          contentContainerStyle={styles.listContent}
          ItemSeparatorComponent={() => <View style={{ height: StyleSheet.hairlineWidth, backgroundColor: colors.separator[theme] }} />}
          stickySectionHeadersEnabled
          renderSectionHeader={({ section }) => (
            <Text
              accessibilityRole="header"
              dynamicTypeRamp={typography.sidebarSection.textStyle}
              style={[styles.section, { color: colors.labelSecondary[theme], backgroundColor: colors.sidebarBackground[theme] }]}
            >
              {groupTitle(section.key)}
            </Text>
          )}
          renderItem={({ item }) => (
            <Row
              theme={theme}
              label={item.name}
              detail={`${item.version} · ${item.licence}`}
              onPress={() => setPage({ kind: "component", component: item, components: page.components })}
            />
          )}
        />
      )}

      {(page.kind === "text" || page.kind === "component") && (
        <ScrollView key={title} contentContainerStyle={styles.column}>
          {page.kind === "text" ? (
            <Text selectable style={[styles.body, { color: colors.labelPrimary[theme] }]}>
              {page.text}
            </Text>
          ) : (
            <>
              <Text style={[styles.rowTitle, { color: colors.labelPrimary[theme] }]}>{`${page.component.version} · ${page.component.declaredLicence}`}</Text>
              {page.component.copyright && (
                <Text selectable style={[styles.body, { color: colors.labelSecondary[theme] }]}>
                  {page.component.copyright}
                </Text>
              )}
              <Group theme={theme}>
                <Row theme={theme} label={t("credits.sourceCode")} onPress={() => openLink(page.component.source)} link />
              </Group>
              {page.component.origin && (
                <Text selectable style={[styles.body, { color: colors.labelSecondary[theme] }]}>
                  {page.component.origin}
                </Text>
              )}
              {page.component.notices.map(({ file, text }) => (
                <View key={file} style={styles.copy}>
                  <Text accessibilityRole="header" style={[styles.rowTitle, { color: colors.labelPrimary[theme] }]}>
                    {file}
                  </Text>
                  <Text selectable style={[styles.body, { color: colors.labelPrimary[theme] }]}>
                    {text}
                  </Text>
                </View>
              ))}
            </>
          )}
        </ScrollView>
      )}
    </SafeAreaView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  toolbar: {
    alignItems: "center",
    flexDirection: "row",
    flexWrap: "wrap",
    gap: space[4],
    minHeight: hitTarget.min,
    paddingHorizontal: space[5],
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  toolbarTitle: { flexShrink: 1, fontSize: typography.toolbarTitle.size, fontWeight: typography.toolbarTitle.weight },
  back: { justifyContent: "center", minHeight: hitTarget.min, minWidth: hitTarget.min },
  column: { alignSelf: "center", width: "100%", maxWidth: layout.sheet.formWidth, gap: space[5], paddingHorizontal: space[5], paddingVertical: space[8] },
  identity: { gap: space[1] },
  name: { fontSize: typography.pageTitle.size, fontWeight: typography.pageTitle.weight },
  body: { fontSize: typography.contentBody.size },
  copy: { gap: space[2] },
  group: { borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.card, overflow: "hidden", gap: StyleSheet.hairlineWidth },
  row: { flexDirection: "row", alignItems: "center", minHeight: hitTarget.min, gap: space[3], paddingHorizontal: space[4], paddingVertical: space[3] },
  rowLabel: { flex: 1, gap: space[1] },
  rowTitle: { fontSize: typography.sidebarRowSelected.size, fontWeight: typography.sidebarRowSelected.weight },
  detail: { fontSize: typography.propertyValue.size },
  list: { alignSelf: "center", width: "100%", maxWidth: layout.sheet.formWidth },
  listContent: { paddingHorizontal: space[5], paddingBottom: space[8] },
  section: { paddingVertical: space[3], fontSize: typography.sidebarSection.size, fontWeight: typography.sidebarSection.weight },
  status: { alignSelf: "center", paddingHorizontal: space[5], paddingTop: space[3] },
});
