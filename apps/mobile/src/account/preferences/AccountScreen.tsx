import { CaptureSettings } from "../../capture/CaptureDestination";
import { LOCALES, LOCALE_NAMES, type MessageKey } from "../../reuse/i18n";
import { useIsFocused, useLinkTo, useNavigation } from "@react-navigation/native";
import { DATE_ORDERS, EMAIL_KINDS } from "../../reuse/account";
import Constants from "expo-constants";
import { Fragment, useCallback, useEffect, useState } from "react";
import { AccessibilityInfo, KeyboardAvoidingView, Linking, ScrollView, StyleSheet, View } from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { nibloftAbout } from "../../../modules/nibloft-about";
import { accountKey, connection, ConnectionError, type AccountIdentity } from "../../connection";
import { record } from "../../connection/errors";
import { NotificationSettings } from "../../notifications/NotificationSettings";
import { OfflineSettings } from "../../downloads/OfflineSettings";
import { colors, layout, space } from "../../design/tokens";
import { AccountImport } from "../../import/AccountImport";
import { AccountSecurity } from "../../security/AccountSecurity";
import { supportsSecurity } from "../../security/api";
import { SettingsRow, SettingsSection } from "../../design/SettingsList";
import { AccountDeletionRow } from "../deletion/AccountDeletionRow";
import { ProfileSection } from "../profile/ProfileSection";
import type { Profile } from "../profile/api";
import { useAccountProfile } from "../profile/current";
import { useAccountPreferences, useAccountPresentation } from "./AccountProvider";
import { themes, type Field, type Notice } from "./model";
import { useSidebarBranding } from "./sidebarBranding";
import { SettingsHeader } from "./SettingsHeader";
import { SidebarShortcuts } from "./SidebarShortcuts";
import { SidebarSwitch } from "./SidebarSwitch";
import { ReaderPreferences } from "./ReaderPreferences";
import { Choices, SettingsButton, SettingsGroup, SettingsSwitch, SettingsText, styles as controlStyles } from "./SettingsUI";
import { accountJson } from "./sync";

const themeLabels = { system: "account.themeSystem", light: "account.themeLight", dark: "account.themeDark" } as const;
const orderLabels = { dmy: "account.dateOrderDmy", mdy: "account.dateOrderMdy" } as const;
const sidebarLabels = { favorites: "favorites.title", shared: "sidebar.shared", trash: "trash.title" } as const;
const noticeLabels: Record<Notice, MessageKey> = {
  conflict: "mobileAccount.conflict",
  refused: "mobileAccount.refused",
  clock: "mobileAccount.clock",
  parked: "mobileAccount.parked",
};
const fieldLabels: Record<Field, MessageKey> = {
  locale: "account.language",
  dateOrder: "account.dateOrder",
  sidebarHidden: "account.sidebar",
  "email.mentions": "account.email_mentions",
  "email.reminders": "account.email_reminders",
  "email.replies": "account.email_replies",
};

export function AccountScreen() {
  const navigation = useNavigation();
  const go = useLinkTo();
  const { t, scheme } = useAccountPresentation();
  const { ready, startupError, accounts, account, select } = useAccountPreferences();
  const [deviceSignedOut, setDeviceSignedOut] = useState(false);
  const [offline, setOffline] = useState(false);
  const goBack = () => (navigation.canGoBack() ? navigation.goBack() : go("/"));
  if (account && offline) return <OfflineSettings goBack={() => setOffline(false)} />;

  return (
    <SafeAreaView style={[styles.screen, { backgroundColor: colors.sidebarBackground[scheme] }]}>
      <SettingsHeader title={t("account.title")} goBack={goBack} />
      <KeyboardAvoidingView style={styles.screen} behavior="padding">
        <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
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
          {account ? (
            <>
              <SettingsSection scheme={scheme}>
                <SettingsRow scheme={scheme} symbol="arrow.down.circle" label={t("mobileDownloads.title")} onPress={() => setOffline(true)} />
              </SettingsSection>
              <SignedInSettings
                key={accountKey(account.identity)}
                identity={account.identity}
                online={account.state === "online"}
                onSignedOut={() => setDeviceSignedOut(true)}
              />
            </>
          ) : (
            (ready || startupError) && (
              <>
                <SettingsSection scheme={scheme} footer={deviceSignedOut ? t("mobileSecurity.signedOut") : undefined}>
                  <SettingsRow scheme={scheme} tinted chevron={false} label={t("mobileAuth.signIn")} onPress={() => go("/sign-in")} />
                </SettingsSection>
              </>
            )
          )}
          <Compatibility />
          <AccountDeletionRow />
        </ScrollView>
      </KeyboardAvoidingView>
    </SafeAreaView>
  );
}

function SignedInSettings({ identity, online, onSignedOut }: { identity: AccountIdentity; online: boolean; onSignedOut: () => void }) {
  const { t } = useAccountPresentation();
  const {
    view: { preferences, store, error, updateNeeded },
    session,
    profile: discovered,
  } = useAccountPreferences();
  const [showBrand, setShowBrand] = useSidebarBranding(accountKey(identity));
  const { values, notices, unknown, reset } = preferences;
  const focused = useIsFocused();
  const { profile: current, authorization, requiresProfile } = useAccountProfile(identity, connection);
  // Security still requires the settings screen's own profile for this authorization.
  const [confirmed, setConfirmed] = useState<{ profile: Profile; authorization: number }>();
  const setProfile = useCallback((profile: Profile) => setConfirmed({ profile, authorization }), [authorization]);
  const profile = confirmed?.authorization === authorization ? confirmed.profile : undefined;
  const [emailEnabled, setEmailEnabled] = useState<boolean>();
  const [saveError, setSaveError] = useState(false);
  const [linkError, setLinkError] = useState(false);

  useEffect(() => {
    if (!online) return;
    const controller = new AbortController();
    const { request } = connection.forAccount(identity);
    void accountJson(request, "/api/account/email", { signal: controller.signal }).then(
      (data) => {
        const { enabled } = record(data);
        if (!controller.signal.aborted && typeof enabled === "boolean") setEmailEnabled(enabled);
      },
      () => {},
    );
    return () => controller.abort();
  }, [identity, online]);

  const announcement = Object.entries(notices)
    .map(([field, notice]) => t(noticeLabels[notice], { setting: t(fieldLabels[field as Field]) }))
    .join(" ");
  useEffect(() => {
    if (announcement) AccessibilityInfo.announceForAccessibility(announcement);
  }, [announcement]);

  const save = (work: Promise<unknown> | undefined) => {
    setSaveError(false);
    void work?.catch(() => setSaveError(true));
  };
  const role = current?.role ?? profile?.role;
  const guest = !!requiresProfile || (role ? role === "guest" : (preferences.catalogGuest ?? true));
  const catalog = discovered?.profile.descriptor.operations.catalog;
  const sidebar = ["favorites", "shared", ...(!guest && catalog?.trash && catalog.sidebarExtras ? ["trash" as const] : [])] as const;
  const canEdit = preferences.ready && !!session;
  const fieldStatus = (field: Field) => {
    const notice = notices[field];
    if (!notice && !unknown.includes(field)) return null;
    return (
      <View style={styles.status}>
        {notice && <SettingsText kind="detail">{t(noticeLabels[notice], { setting: t(fieldLabels[field]) })}</SettingsText>}
        {unknown.includes(field) && <SettingsText kind="detail">{t("mobileAccount.unknownValue")}</SettingsText>}
        {notice === "parked" && (
          <View style={controlStyles.actions}>
            <SettingsButton label={t("mobileAccount.retryField", { setting: t(fieldLabels[field]) })} onPress={() => save(session?.retryField(field))} />
          </View>
        )}
      </View>
    );
  };
  const offline = error instanceof ConnectionError && ["offline", "timeout", "tls"].includes(error.code);

  return (
    <>
      {reset && <SettingsText kind="detail">{t("mobileAccount.reset")}</SettingsText>}
      {updateNeeded && <SettingsText kind="detail">{t("mobileAccount.updateNeeded")}</SettingsText>}
      {(saveError || error !== undefined) && (
        <View style={styles.status}>
          <SettingsText kind="detail">
            {t(
              saveError
                ? "mobileAccount.requestFailed"
                : offline
                  ? "mobileAuth.offline"
                  : Object.values(notices).includes("clock")
                    ? "mobileAccount.checkClock"
                    : "mobileAccount.syncUnavailable",
            )}
          </SettingsText>
          <View style={controlStyles.actions}>
            <SettingsButton label={t("mobileAuth.tryAgain")} onPress={() => session?.retry()} />
          </View>
        </View>
      )}
      <ProfileSection key={authorization} identity={identity} online={online && focused} onProfile={setProfile} />
      <NotificationSettings identity={identity} />
      <SettingsGroup title={t("account.appearance")}>
        <Choices
          label={t("account.theme")}
          segmented
          choices={themes.map((value) => ({ value, label: t(themeLabels[value]) }))}
          value={unknown.includes("theme") ? undefined : preferences.theme}
          onChange={(value) => save(store?.setTheme(value))}
          disabled={!store}
        />
        {unknown.includes("theme") && <SettingsText kind="detail">{t("mobileAccount.unknownValue")}</SettingsText>}
        <SettingsSwitch label={t("account.sidebarBranding")} value={showBrand} onChange={setShowBrand} />
      </SettingsGroup>
      <SettingsGroup footer={t("account.dateOrderHelp")}>
        <Choices
          label={t("account.language")}
          choices={LOCALES.map((value) => ({ value, label: LOCALE_NAMES[value] }))}
          value={unknown.includes("locale") ? undefined : values.locale}
          onChange={(value) => save(session?.edit({ field: "locale", value }))}
          disabled={!canEdit}
        />
        {fieldStatus("locale")}
        <Choices
          label={t("account.dateOrder")}
          choices={[{ value: null, label: t("account.dateOrderAuto") }, ...DATE_ORDERS.map((value) => ({ value, label: t(orderLabels[value]) }))]}
          value={unknown.includes("dateOrder") ? undefined : values.dateOrder}
          onChange={(value) => save(session?.edit({ field: "dateOrder", value }))}
          disabled={!canEdit}
        />
        {fieldStatus("dateOrder")}
      </SettingsGroup>
      <SettingsGroup title={t("account.sidebar")} switchRow={SidebarSwitch}>
        <SidebarShortcuts guest={guest} save={save} />
        {fieldStatus("sidebarHidden")}
        {sidebar.map((item) => (
          <SidebarSwitch
            key={item}
            item={item}
            label={t(sidebarLabels[item])}
            value={!values.sidebarHidden.includes(item)}
            session={canEdit ? session : undefined}
            save={save}
          />
        ))}
      </SettingsGroup>
      {!guest && <CaptureSettings />}
      {store && <ReaderPreferences input={preferences.reader} save={(input) => save(store.setReader(input))} />}
      <SettingsGroup title={t("account.emails")}>
        <SettingsText kind="detail">{t(emailEnabled === false ? "account.emailsOff" : "account.emailsHelp")}</SettingsText>
        {EMAIL_KINDS.map((kind) => (
          <Fragment key={kind}>
            {emailEnabled !== false && (
              <SettingsSwitch
                label={t(`account.email_${kind}`)}
                value={values[`email.${kind}`]}
                disabled={!canEdit}
                onChange={(value) => save(session?.edit({ field: `email.${kind}`, value }))}
              />
            )}
            {fieldStatus(`email.${kind}`)}
          </Fragment>
        ))}
      </SettingsGroup>
      {/* Keep transient sync counts below the switches so a save cannot move them under the finger. */}
      {preferences.pending > 0 && <SettingsText kind="detail">{t("mobileAccount.pending", { count: preferences.pending })}</SettingsText>}
      <AccountImport />
      {discovered && supportsSecurity(discovered.profile.descriptor.operations) ? (
        <AccountSecurity
          identity={identity}
          profile={discovered.profile}
          online={online}
          member={!!profile && profile.role !== "guest" && !guest}
          appUpdate={discovered.state === "upgrade_required"}
          onSignedOut={onSignedOut}
        />
      ) : (
        <SettingsGroup title={t("account.nav.security")}>
          <SettingsText kind="detail">{t("mobileAccount.securityWeb")}</SettingsText>
          <View style={controlStyles.actions}>
            <SettingsButton
              label={t("mobileAccount.openSecurity")}
              onPress={() => {
                setLinkError(false);
                void Linking.openURL(`${identity.issuer}/account/security`).catch(() => setLinkError(true));
              }}
            />
          </View>
          {linkError && <SettingsText kind="detail">{t("credits.linkError")}</SettingsText>}
        </SettingsGroup>
      )}
    </>
  );
}

function Compatibility() {
  const { t } = useAccountPresentation();
  const {
    profile,
    view: { error },
  } = useAccountPreferences();
  const build = nibloftAbout.buildNumber();
  const version = Constants.expoConfig?.version;
  const descriptor = profile?.profile.descriptor;
  const needsAppUpdate = profile?.state === "upgrade_required" || (error instanceof ConnectionError && error.code === "upgrade_required");
  const needsServerUpdate = error instanceof ConnectionError && error.code === "update_server";
  return (
    <SettingsGroup title={t("mobileAccount.compatibility")}>
      {version && build && <SettingsText>{t("credits.appVersionBuild", { version, build })}</SettingsText>}
      {descriptor && <SettingsText>{t("mobileAccount.serverVersion", { version: descriptor.version })}</SettingsText>}
      {needsAppUpdate && <SettingsText>{t("mobileAuth.appUpdate")}</SettingsText>}
      {needsServerUpdate && <SettingsText>{t("mobileAuth.serverTooOld")}</SettingsText>}
    </SettingsGroup>
  );
}

const styles = StyleSheet.create({
  screen: { flex: 1 },
  content: { alignSelf: "center", width: "100%", maxWidth: layout.sheet.formWidth, gap: space[6], padding: space[5], paddingBottom: space[16] },
  status: { gap: space[2] },
});
