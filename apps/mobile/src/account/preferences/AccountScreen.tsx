import { useLinkTo, useNavigation, useRoute } from "@react-navigation/native";
import { useCallback, useEffect, useState, type ReactNode } from "react";
import { KeyboardAvoidingView, ScrollView, StyleSheet, View, useWindowDimensions } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { accountKey } from "../../connection";
import { SettingsNav } from "../../design/SettingsNav";
import { SettingsRow, SettingsSection } from "../../design/SettingsList";
import { colors, layout, layoutClass, settingsNavWidth, space, typeScale } from "../../design/tokens";
import { useAccountPreferences, useAccountPresentation } from "./AccountProvider";
import { SettingsHeader } from "./SettingsHeader";
import { SettingsPending, SettingsStatus, SignedInSettings, useOptionalSettings } from "./SettingsModel";
import { Choices, SettingsGroup, SettingsText } from "./SettingsUI";
import { moveSelection, parseSection, shownSection, visibleSections, type AccountSectionId } from "./accountSections";
import { panes } from "./sections/index";
import { useSectionAccess } from "./useSectionAccess";

/**
 * My account, laid out like the web's account page: a list of sections on the leading side and the chosen section
 * beside it. In a compact window the list comes first and a section replaces it, with a back button. `section` opens a
 * given section (the `/account/<section>` link sets it as well).
 */
export function AccountScreen({ section }: { section?: AccountSectionId } = {}) {
  const navigation = useNavigation();
  const route = useRoute();
  const { account } = useAccountPreferences();
  const [deviceSignedOut, setDeviceSignedOut] = useState(false);
  const requested = section ?? parseSection((route.params as { section?: string } | undefined)?.section);
  // What the person chose; undefined until they choose, so that a wide window shows the first section and a compact one the list.
  const [selected, setSelected] = useState<AccountSectionId | undefined>(requested);
  useEffect(() => {
    // A link to another section while this screen is open.
    if (requested) setSelected(requested);
  }, [requested]);
  const choose = useCallback(
    (id: AccountSectionId | undefined) => {
      setSelected(id);
      navigation.setParams({ section: id } as never);
    },
    [navigation],
  );
  const signedOut = useCallback(() => setDeviceSignedOut(true), []);

  const layoutFor = <AccountLayout selected={selected} choose={choose} deviceSignedOut={deviceSignedOut} />;
  return account ? (
    <SignedInSettings key={accountKey(account.identity)} identity={account.identity} online={account.state === "online"} onSignedOut={signedOut}>
      {layoutFor}
    </SignedInSettings>
  ) : (
    layoutFor
  );
}

function AccountLayout({
  selected,
  choose,
  deviceSignedOut,
}: {
  selected: AccountSectionId | undefined;
  choose: (id: AccountSectionId | undefined) => void;
  deviceSignedOut: boolean;
}) {
  const navigation = useNavigation();
  const go = useLinkTo();
  const { t, scheme } = useAccountPresentation();
  const { width, fontScale } = useWindowDimensions();
  const sections = visibleSections(useSectionAccess());
  // At the accessibility text sizes the list would need most of the window: show it as a stack, like a compact window.
  const compact = layoutClass(width) === "compact" || fontScale >= typeScale.accessibility;
  const goBack = () => (navigation.canGoBack() ? navigation.goBack() : go("/"));
  // A chosen section that went away (the account was signed out or demoted) shows the list again in a compact window.
  const showing = shownSection(sections, selected, compact);
  // A section stays mounted once opened (hidden, not removed), so what was typed in it and a save in progress survive a
  // switch to another section. They end with the account, the authorization or this screen.
  const [opened, setOpened] = useState<readonly AccountSectionId[]>([]);
  if (showing && !opened.includes(showing)) setOpened([...opened, showing]);
  const titles = (id: AccountSectionId) => t(sections.find((section) => section.id === id)?.label ?? "account.title");
  const details = opened
    .filter((id) => sections.some((section) => section.id === id))
    .map((id) => (
      <View key={id} style={id === showing ? styles.detail : styles.hidden}>
        <Detail id={id} title={compact ? undefined : titles(id)} visible={id === showing} />
      </View>
    ));
  const list = (
    <SettingsNav
      scheme={scheme}
      label={t("account.nav.label")}
      items={sections.map(({ id, label, symbol }) => ({ id, label: t(label), symbol }))}
      selected={showing}
      grouped={compact}
      onSelect={(id) => choose(parseSection(id))}
      onKey={(key) => {
        const next = moveSelection(sections, showing, key);
        if (next) choose(next);
      }}
    />
  );

  if (compact) {
    const label = sections.find(({ id }) => id === showing)?.label;
    return (
      <Screen scheme={scheme}>
        <SettingsHeader title={t(label ?? "account.title")} goBack={showing ? () => choose(undefined) : goBack} />
        <View style={showing ? styles.hidden : styles.detail}>
          <ListPane list={list} deviceSignedOut={deviceSignedOut} compact />
        </View>
        {details}
      </Screen>
    );
  }
  return (
    <Screen scheme={scheme}>
      <SettingsHeader title={t("account.title")} goBack={goBack} />
      <View style={styles.split}>
        <View style={[styles.nav, { width: settingsNavWidth(width), borderRightColor: colors.separator[scheme] }]}>
          <ListPane list={list} deviceSignedOut={deviceSignedOut} />
        </View>
        <View style={styles.detail}>{details}</View>
      </View>
    </Screen>
  );
}

function Screen({ scheme, children }: { scheme: "light" | "dark"; children: ReactNode }) {
  return <SafeAreaView style={[styles.screen, { backgroundColor: colors.sidebarBackground[scheme] }]}>{children}</SafeAreaView>;
}

/** The leading column: which account, the sign-in entry when signed out, and the sections. */
function ListPane({ list, deviceSignedOut, compact }: { list: ReactNode; deviceSignedOut: boolean; compact?: boolean }) {
  const go = useLinkTo();
  const { t, scheme } = useAccountPresentation();
  const { ready, startupError, accounts, account, select } = useAccountPreferences();
  return (
    <ScrollView keyboardShouldPersistTaps="handled">
      <View style={compact ? styles.listBox : undefined}>
        <View style={styles.accounts}>
          {startupError ? (
            <SettingsText kind="detail">{t("mobileAuth.connectionUnavailable")}</SettingsText>
          ) : (
            !ready && <SettingsText kind="detail">{t("common.loading")}</SettingsText>
          )}
          {accounts.length > (account ? 1 : 0) && (
            <SettingsGroup title={t("mobileAccount.activeAccount")}>
              <Choices
                label={t("mobileAccount.activeAccount")}
                hideLabel
                value={account && accountKey(account.identity)}
                choices={accounts.map((entry) => ({
                  value: accountKey(entry.identity),
                  label: `${entry.displayName ?? entry.identity.userId} · ${entry.identity.issuer}`,
                }))}
                onChange={(key) => {
                  const entry = accounts.find(({ identity }) => accountKey(identity) === key);
                  if (entry) select(entry.identity);
                }}
              />
            </SettingsGroup>
          )}
          {!account && (ready || startupError) && (
            <SettingsSection scheme={scheme} footer={deviceSignedOut ? t("mobileSecurity.signedOut") : undefined}>
              <SettingsRow scheme={scheme} tinted chevron={false} label={t("mobileAuth.signIn")} onPress={() => go("/sign-in")} />
            </SettingsSection>
          )}
        </View>
        <View style={compact ? styles.listContent : undefined}>{list}</View>
      </View>
    </ScrollView>
  );
}

/** The sections that save synced preferences show the sync status above their settings. */
const syncedSections: ReadonlySet<AccountSectionId> = new Set(["language", "appearance", "reading", "emails", "notifications"]);

/** A section's pane in the detail column, under the section's title in a wide window. */
function Detail({ id, title, visible }: { id: AccountSectionId; title?: string; visible: boolean }) {
  const { scheme } = useAccountPresentation();
  const { Pane, scrolls } = panes[id];
  const signedIn = useOptionalSettings() !== undefined;
  const body = (
    <>
      {title !== undefined && <SettingsText kind="title">{title}</SettingsText>}
      {signedIn && syncedSections.has(id) && <SettingsStatus />}
      <Pane visible={visible} />
      {signedIn && syncedSections.has(id) && <SettingsPending />}
    </>
  );
  if (scrolls) {
    return (
      <View style={[styles.detailBody, { backgroundColor: colors.sidebarBackground[scheme] }]}>
        {title !== undefined && (
          <View style={styles.titleBox}>
            <SettingsText kind="title">{title}</SettingsText>
          </View>
        )}
        <Pane visible={visible} />
      </View>
    );
  }
  return (
    <KeyboardAvoidingView style={styles.detailBody} behavior="padding">
      <ScrollView key={id} contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
        {body}
      </ScrollView>
    </KeyboardAvoidingView>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  split: { flex: 1, flexDirection: "row" },
  nav: { borderRightWidth: StyleSheet.hairlineWidth },
  detail: { flex: 1 },
  hidden: { display: "none" },
  detailBody: { flex: 1 },
  accounts: { gap: space[4], paddingHorizontal: space[3], paddingTop: space[3] },
  listBox: { alignSelf: "center", width: "100%", maxWidth: layout.settings.detailMaxWidth },
  listContent: { padding: space[2] },
  titleBox: { alignSelf: "center", width: "100%", maxWidth: layout.settings.detailMaxWidth, paddingHorizontal: space[5], paddingTop: space[5] },
  content: { alignSelf: "center", width: "100%", maxWidth: layout.settings.detailMaxWidth, gap: space[6], padding: space[5], paddingBottom: space[16] },
});
