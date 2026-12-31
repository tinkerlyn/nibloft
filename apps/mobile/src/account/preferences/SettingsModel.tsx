import { useIsFocused } from "@react-navigation/native";
import { createContext, useCallback, useContext, useEffect, useMemo, useState, type ReactNode } from "react";
import { AccessibilityInfo, StyleSheet, View } from "react-native";
import { connection, ConnectionError, type AccountIdentity } from "../../connection";
import { record } from "../../connection/errors";
import type { AnnotationColor } from "../../reuse/account";
import type { MessageKey } from "../../reuse/i18n";
import { space } from "../../design/tokens";
import { profileApi, type Profile } from "../profile/api";
import { useAccountProfile } from "../profile/current";
import { useAccountPreferences, useAccountPresentation } from "./AccountProvider";
import { type Field, type Notice } from "./model";
import { SettingsButton, SettingsText, styles as controlStyles } from "./SettingsUI";
import { accountJson } from "./sync";

export const noticeLabels: Record<Notice, MessageKey> = {
  conflict: "mobileAccount.conflict",
  refused: "mobileAccount.refused",
  clock: "mobileAccount.clock",
  parked: "mobileAccount.parked",
};
const fieldLabels: Record<Exclude<Field, `reader.colorLabels.${string}`>, MessageKey> = {
  locale: "account.language",
  dateOrder: "account.dateOrder",
  sidebarHidden: "account.sidebar",
  "email.assigned": "account.email_assigned",
  "email.mentions": "account.email_mentions",
  "email.reminders": "account.email_reminders",
  "email.replies": "account.email_replies",
  "email.watched": "account.email_watched",
  "watch.assigned": "watch.auto.assigned",
  "watch.commented": "watch.auto.commented",
  "watch.created": "watch.auto.created",
  "watch.mentioned": "watch.auto.mentioned",
  "reader.defaultZoom": "reading.defaultZoom",
  "reader.quoteTarget": "reading.quoteTarget",
  "reader.dimPagesInDarkMode": "reading.dim",
  "reader.showOthersAnnotations": "reading.showOthers",
  "reader.defaultColor": "reading.defaultColor",
};

/** The name of a setting in a notice ("Language", "What Purple means"). */
export function fieldLabel(t: (key: MessageKey, params?: Record<string, string>) => string, field: Field) {
  const color = field.startsWith("reader.colorLabels.") ? (field.slice("reader.colorLabels.".length) as AnnotationColor) : undefined;
  return color ? t("reading.colorLabel", { color: t(`reader.color.${color}`) }) : t(fieldLabels[field as keyof typeof fieldLabels]);
}

type Preferences = ReturnType<typeof useAccountPreferences>["view"];

/**
 * What the panes of a signed-in account share: the synced preferences and the way to save them, the signed profile of
 * this authorization and the account's role. The panes mount one at a time, so this lives above them.
 */
export type SettingsModel = {
  identity: AccountIdentity;
  online: boolean;
  focused: boolean;
  /** Settings that sync with the server can be changed (the session is open and the replica ready). */
  canEdit: boolean;
  guest: boolean;
  /** Whether the server sends e-mails at all (undefined until it answered). */
  emailEnabled: boolean | undefined;
  preferences: Preferences["preferences"];
  store: Preferences["store"];
  session: ReturnType<typeof useAccountPreferences>["session"];
  discovered: ReturnType<typeof useAccountPreferences>["profile"];
  /** The profile the account screen has confirmed for this authorization. */
  profile: Profile | undefined;
  authorization: number;
  setProfile: (profile: Profile) => void;
  /** Runs a save and shows "Could not complete the change." if it fails. */
  save: (work: Promise<unknown> | undefined) => void;
  onSignedOut: () => void;
};

const SettingsContext = createContext<SettingsModel | undefined>(undefined);

export function useSignedInSettings(): SettingsModel {
  const model = useContext(SettingsContext);
  if (!model) throw new Error("A settings pane needs a signed-in account.");
  return model;
}

/** The model of the signed-in account, or undefined while signed out. */
export function useOptionalSettings(): SettingsModel | undefined {
  return useContext(SettingsContext);
}

type Status = { saveError: boolean };
const StatusContext = createContext<Status>({ saveError: false });

/** Holds the model of one signed-in account for the settings screen; `key` it by account. */
export function SignedInSettings({
  identity,
  online,
  onSignedOut,
  children,
}: {
  identity: AccountIdentity;
  online: boolean;
  onSignedOut: () => void;
  children: ReactNode;
}) {
  const { t } = useAccountPresentation();
  const {
    view: { preferences, store },
    session,
    profile: discovered,
  } = useAccountPreferences();
  const { notices } = preferences;
  const focused = useIsFocused();
  const { profile: current, authorization, requiresProfile } = useAccountProfile(identity, connection);
  // Security still requires the settings screen's own profile for this authorization.
  const [confirmed, setConfirmed] = useState<{ profile: Profile; authorization: number }>();
  const setProfile = useCallback((profile: Profile) => setConfirmed({ profile, authorization }), [authorization]);
  const profile = confirmed?.authorization === authorization ? confirmed.profile : undefined;
  const [emailEnabled, setEmailEnabled] = useState<boolean>();
  const [saveError, setSaveError] = useState(false);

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
    .map(([field, notice]) => t(noticeLabels[notice], { setting: fieldLabel(t, field as Field) }))
    .join(" ");
  useEffect(() => {
    if (announcement) AccessibilityInfo.announceForAccessibility(announcement);
  }, [announcement]);

  const save = useCallback((work: Promise<unknown> | undefined) => {
    setSaveError(false);
    void work?.catch(() => setSaveError(true));
  }, []);
  const role = current?.role ?? profile?.role;
  const guest = !!requiresProfile || (role ? role === "guest" : (preferences.catalogGuest ?? true));
  const canEdit = preferences.ready && !!session;
  const status = useMemo(() => ({ saveError }), [saveError]);
  const model = useMemo<SettingsModel>(
    () => ({
      identity,
      online,
      focused,
      canEdit,
      guest,
      emailEnabled,
      preferences,
      store,
      session,
      discovered,
      profile,
      authorization,
      setProfile,
      save,
      onSignedOut,
    }),
    [identity, online, focused, canEdit, guest, emailEnabled, preferences, store, session, discovered, profile, authorization, setProfile, save, onSignedOut],
  );
  return (
    <SettingsContext.Provider value={model}>
      <StatusContext.Provider value={status}>{children}</StatusContext.Provider>
    </SettingsContext.Provider>
  );
}

/**
 * Reads this authorization's own profile when the pane needs the role (Security and agents show member-only settings
 * only for a signed profile) and the Profile pane has not been open. Returns whether the account is a member.
 */
export function useMember(): boolean {
  const { identity, online, focused, profile, guest, setProfile } = useSignedInSettings();
  useEffect(() => {
    if (!online || !focused || profile) return;
    const controller = new AbortController();
    void profileApi(connection.forAccount(identity), identity)
      .read(controller.signal)
      .then(
        (read) => {
          if (!controller.signal.aborted) setProfile(read);
        },
        () => {},
      );
    return () => controller.abort();
  }, [identity, online, focused, profile, setProfile]);
  return !!profile && profile.role !== "guest" && !guest;
}

/** The notice, "waiting to sync" and sync errors the panes that save settings show at their top. */
export function SettingsStatus() {
  const { t } = useAccountPresentation();
  const {
    view: { preferences, error, updateNeeded },
    session,
  } = useAccountPreferences();
  const { saveError } = useContext(StatusContext);
  const { reset, notices } = preferences;
  const offline = error instanceof ConnectionError && ["offline", "timeout", "tls"].includes(error.code);
  return (
    <>
      {reset && <SettingsText kind="detail">{t("mobileAccount.reset")}</SettingsText>}
      {updateNeeded && <SettingsText kind="detail">{t("mobileAccount.updateNeeded")}</SettingsText>}
      {(saveError || error !== undefined) && (
        <View style={styles.stack}>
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
    </>
  );
}

/**
 * How many changes wait to sync. It sits below a pane's controls, so a save cannot move them under the finger, and
 * every pane that saves synced preferences shows it (the screen mounts it after the pane).
 */
export function SettingsPending() {
  const { t } = useAccountPresentation();
  const {
    view: { preferences },
  } = useAccountPreferences();
  return preferences.pending > 0 ? <SettingsText kind="detail">{t("mobileAccount.pending", { count: preferences.pending })}</SettingsText> : null;
}

/** A synced field's notices: it changed on the server, was refused, or is parked with a Retry. */
function FieldStatus({ field }: { field: Field }) {
  const { t } = useAccountPresentation();
  const { preferences, session, save } = useSignedInSettings();
  const { notices, unknown } = preferences;
  const notice = notices[field];
  return (
    <View style={styles.stack}>
      {notice && <SettingsText kind="detail">{t(noticeLabels[notice], { setting: fieldLabel(t, field) })}</SettingsText>}
      {unknown.includes(field) && <SettingsText kind="detail">{t("mobileAccount.unknownValue")}</SettingsText>}
      {notice === "parked" && (
        <View style={controlStyles.actions}>
          <SettingsButton label={t("mobileAccount.retryField", { setting: fieldLabel(t, field) })} onPress={() => save(session?.retryField(field))} />
        </View>
      )}
    </View>
  );
}

/** The status row of a setting, for one with something to say only: a group draws a cell for each child it gets. */
export function useFieldStatus() {
  const { notices, unknown } = useSignedInSettings().preferences;
  return (field: Field) => (notices[field] || unknown.includes(field) ? <FieldStatus field={field} /> : null);
}

const styles = StyleSheet.create({ stack: { gap: space[2] } });
