import { useIsFocused } from "@react-navigation/native";
import { useEffect, useState } from "react";
import { Image, Pressable, StyleSheet, Text, View } from "react-native";
import { accountKey, connection, type AccountConnection } from "../../connection";
import { colors, hitTarget, radius, space, typography } from "../../design/tokens";
import { useAccountPreferences, useAccountPresentation } from "../preferences/AccountProvider";
import { profileApi } from "./api";

export function AccountEntry({ open }: { open: () => void }) {
  const { account } = useAccountPreferences();
  return <Entry key={account && accountKey(account.identity)} account={account} open={open} />;
}

function Entry({ account, open }: { account?: AccountConnection; open: () => void }) {
  const { t, scheme } = useAccountPresentation();
  const focused = useIsFocused();
  const [name, setName] = useState<string>();
  const [avatar, setAvatar] = useState<string>();
  const identity = account?.identity;
  const online = account?.state === "online";
  useEffect(() => {
    if (!identity || !online || !focused) return;
    const controller = new AbortController();
    const api = profileApi(connection.forAccount(identity), identity);
    void api
      .read(controller.signal)
      .then(async (profile) => {
        if (controller.signal.aborted) return;
        setName(profile.name);
        if (!profile.avatarUrl) return setAvatar(undefined);
        const image = await api.avatar(profile.avatarUrl, controller.signal);
        if (!controller.signal.aborted) setAvatar(image);
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [identity, online, focused]);

  const label = name ?? account?.displayName ?? account?.identity.userId;
  return (
    <Pressable
      onPress={open}
      accessibilityRole="button"
      accessibilityLabel={label ? t("mobileAccount.openAccount", { name: label }) : t("account.title")}
      style={({ pressed }) => [styles.entry, pressed && { backgroundColor: colors.fillPressed[scheme] }]}
    >
      {label && (
        <View accessibilityElementsHidden style={[styles.avatar, { backgroundColor: colors.fillSecondary[scheme] }]}>
          {avatar ? (
            <Image source={{ uri: avatar }} style={styles.image} />
          ) : (
            <Text style={{ color: colors.labelPrimary[scheme] }}>{label.trim().slice(0, 1).toLocaleUpperCase()}</Text>
          )}
        </View>
      )}
      <Text dynamicTypeRamp={typography.button.textStyle} style={[styles.text, { color: colors.tint[scheme] }]}>
        {label ?? t("account.title")}
      </Text>
    </Pressable>
  );
}

const styles = StyleSheet.create({
  entry: { flexDirection: "row", alignItems: "center", gap: space[2], minHeight: hitTarget.min, padding: space[3], borderRadius: radius.control },
  avatar: { width: space[8], height: space[8], borderRadius: radius.capsule, overflow: "hidden", alignItems: "center", justifyContent: "center" },
  image: { width: "100%", height: "100%" },
  text: { flexShrink: 1, fontSize: typography.button.size },
});
