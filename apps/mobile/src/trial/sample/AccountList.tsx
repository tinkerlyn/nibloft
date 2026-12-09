import { StyleSheet, Text, View } from "react-native";
import { AuthButton } from "../../auth/SignInScreen";
import { accountKey, type AccountConnection, type AccountIdentity, type ConnectionState } from "../../connection/types";
import { colors, space, typography, type Scheme } from "../../design/tokens";
import { t } from "../../reuse/i18n";

const stateLabels = {
  signed_out: "mobileAuth.signIn",
  online: "mobileSample.signedIn",
  offline: "offline.label",
  connecting: "offline.label",
  needs_sign_in: "mobileSample.needsSignIn",
  upgrade_required: "mobileAuth.appUpdate",
  server_identity_changed: "mobileAuth.serverChanged",
} as const satisfies Record<ConnectionState, string>;

type Props = {
  accounts: readonly AccountConnection[];
  available?: boolean;
  onSignOut: (identity: AccountIdentity) => void;
  scheme: Scheme;
};

export function AccountList({ accounts, available, onSignOut, scheme }: Props) {
  const visible = accounts.filter(({ state }) => state !== "signed_out");
  if (!visible.length) return <Text style={[styles.body, { color: colors.labelSecondary[scheme] }]}>{t("mobileSample.noAccounts")}</Text>;

  return (
    <View style={styles.list}>
      {visible.map(({ identity, displayName, state }) => {
        const name = displayName ?? identity.userId;
        const label = available === false && state === "online" ? stateLabels.offline : stateLabels[state];
        return (
          <View key={accountKey(identity)} style={styles.row}>
            <Text dynamicTypeRamp={typography.button.textStyle} style={[styles.name, { color: colors.labelPrimary[scheme] }]}>
              {name}
            </Text>
            <Text dynamicTypeRamp={typography.stateMessage.textStyle} style={[styles.body, { color: colors.labelSecondary[scheme] }]}>
              {identity.issuer}
            </Text>
            <Text dynamicTypeRamp={typography.stateMessage.textStyle} style={[styles.body, { color: colors.labelSecondary[scheme] }]}>
              {t(label)}
            </Text>
            <AuthButton
              title={t("mobileAuth.signOut")}
              accessibilityLabel={t("mobileSample.signOutAccount", { name, server: identity.issuer })}
              scheme={scheme}
              onPress={() => onSignOut(identity)}
            />
          </View>
        );
      })}
    </View>
  );
}

const styles = StyleSheet.create({
  list: { gap: space[5] },
  row: { gap: space[1], alignItems: "flex-start" },
  name: { fontSize: typography.button.size, fontWeight: typography.button.weight },
  body: { fontSize: typography.stateMessage.size },
});
