import { useEffect, useMemo, useRef, useState } from "react";
import { Image, StyleSheet, Text, View } from "react-native";
import { nameSchema } from "../../reuse/account";
import { connection, ConnectionError, type AccountIdentity } from "../../connection";
import { colors, radius, space, typography } from "../../design/tokens";
import { useAccountPresentation } from "../preferences/AccountProvider";
import { SettingsButton, SettingsGroup, SettingsInput, SettingsText, styles as controlStyles } from "../preferences/SettingsUI";
import { pickAvatar, profileApi, type Profile } from "./api";

export function ProfileSection({ identity, online, onProfile }: { identity: AccountIdentity; online: boolean; onProfile: (profile: Profile) => void }) {
  const { t, scheme } = useAccountPresentation();
  const api = useMemo(() => profileApi(connection.forAccount(identity), identity), [identity]);
  const [profile, setProfile] = useState<Profile>();
  const [name, setName] = useState("");
  const [avatar, setAvatar] = useState<string>();
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<unknown>();
  const [saved, setSaved] = useState(false);
  const inFlight = useRef<AbortController | null>(null);

  useEffect(() => () => inFlight.current?.abort(), []);
  useEffect(() => {
    if (!online) return;
    const controller = new AbortController();
    void api.read(controller.signal).then(
      (user) => {
        if (controller.signal.aborted) return;
        setProfile(user);
        setName((draft) => draft || user.name);
        onProfile(user);
      },
      (failure: unknown) => {
        if (!controller.signal.aborted) setError(failure);
      },
    );
    return () => controller.abort();
  }, [api, online, onProfile]);

  useEffect(() => {
    if (!online || !profile?.avatarUrl) return;
    const controller = new AbortController();
    void api.avatar(profile.avatarUrl, controller.signal).then(
      (image) => {
        if (!controller.signal.aborted) setAvatar(image);
      },
      (failure: unknown) => {
        if (!controller.signal.aborted) setError(failure);
      },
    );
    return () => controller.abort();
  }, [api, online, profile?.avatarUrl]);

  async function mutate(action: (signal: AbortSignal) => Promise<Profile | undefined>) {
    if (!online || inFlight.current) return;
    const controller = new AbortController();
    inFlight.current = controller;
    setError(undefined);
    setSaved(false);
    setBusy(true);
    try {
      const updated = await action(controller.signal);
      if (!updated || controller.signal.aborted) return;
      if (updated.avatarUrl !== profile?.avatarUrl) setAvatar(undefined);
      setProfile(updated);
      setName(updated.name);
      onProfile(updated);
      setSaved(true);
    } catch (failure) {
      if (!controller.signal.aborted) setError(failure);
    } finally {
      if (inFlight.current === controller) inFlight.current = null;
      if (!controller.signal.aborted) setBusy(false);
    }
  }

  const parsedName = nameSchema.safeParse(name);
  const canEdit = online && !!profile && !busy;
  let errorText = t("mobileAccount.requestFailed");
  if (error instanceof ConnectionError) {
    if (error.code === "request_too_large" || error.code === "response_too_large" || error.details.status === 413) errorText = t("error.imageTooLarge");
    if (error.details.serverCode === "bad_image") errorText = t("error.imageFormat");
    if (error.code === "offline" || error.code === "timeout") errorText = t("mobileAuth.offline");
  }

  return (
    <SettingsGroup title={t("account.profile")} footer={t("mobileAccount.securitySettings")}>
      {online && !profile && error === undefined && <SettingsText kind="detail">{t("common.loading")}</SettingsText>}
      {!online && <SettingsText kind="detail">{t("mobileAccount.profileOnline")}</SettingsText>}
      {profile && (
        <>
          <View style={styles.profileRow}>
            <View style={[styles.avatar, { backgroundColor: colors.fillSecondary[scheme] }]}>
              {avatar && profile.avatarUrl ? (
                <Image source={{ uri: avatar }} style={styles.image} accessibilityLabel={t("mobileAccount.avatar", { name: profile.name })} />
              ) : (
                <View accessibilityElementsHidden>
                  <SettingsText>{profile.name.trim().slice(0, 1).toLocaleUpperCase()}</SettingsText>
                </View>
              )}
            </View>
            <View style={styles.identity}>
              <Text dynamicTypeRamp={typography.heading3.textStyle} style={[styles.name, { color: colors.labelPrimary[scheme] }]}>
                {profile.name}
              </Text>
              <Text dynamicTypeRamp={typography.cardBody.textStyle} style={[styles.email, { color: colors.labelSecondary[scheme] }]}>
                {profile.email}
              </Text>
            </View>
          </View>
          <View style={controlStyles.actions}>
            <SettingsButton
              label={profile.avatarUrl ? t("account.changePhoto") : t("account.addPhoto")}
              disabled={!canEdit}
              onPress={() =>
                void mutate(async (signal) => {
                  const file = await pickAvatar();
                  return file && !signal.aborted ? api.uploadAvatar(file, signal) : undefined;
                })
              }
            />
            {profile.avatarUrl && <SettingsButton label={t("common.remove")} disabled={!canEdit} onPress={() => void mutate(api.removeAvatar)} />}
          </View>
          <SettingsInput
            label={t("account.displayName")}
            value={name}
            onChangeText={(text) => {
              setName(text);
              setSaved(false);
            }}
            editable={canEdit}
            multiline
            scrollEnabled={false}
            submitBehavior="blurAndSubmit"
            autoComplete="name"
            maxLength={100}
          />
          <View style={controlStyles.actions}>
            <SettingsButton
              label={t("common.save")}
              disabled={!canEdit || !parsedName.success || parsedName.data === profile.name}
              onPress={() => void mutate((signal) => api.saveName(name, signal))}
            />
          </View>
        </>
      )}
      {error !== undefined && (
        <View accessibilityLiveRegion="polite">
          <SettingsText kind="detail">{errorText}</SettingsText>
        </View>
      )}
      {saved && (
        <View accessibilityLiveRegion="polite">
          <SettingsText kind="detail">{t("common.saved")}</SettingsText>
        </View>
      )}
    </SettingsGroup>
  );
}

const styles = StyleSheet.create({
  profileRow: { flexDirection: "row", flexWrap: "wrap", gap: space[3], alignItems: "center" },
  avatar: { width: space[16], height: space[16], borderRadius: radius.capsule, overflow: "hidden", alignItems: "center", justifyContent: "center" },
  image: { width: "100%", height: "100%" },
  identity: { flex: 1, minWidth: 160, gap: space[0.5] },
  name: { fontSize: typography.heading3.size, fontWeight: typography.heading3.weight },
  email: { fontSize: typography.cardBody.size },
});
