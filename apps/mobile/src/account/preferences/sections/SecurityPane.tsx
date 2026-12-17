import { Linking, View } from "react-native";
import { useState } from "react";
import { AccountSecurity } from "../../../security/AccountSecurity";
import { supportsSecurity } from "../../../security/api";
import { useAccountPresentation } from "../AccountProvider";
import { useMember, useSignedInSettings } from "../SettingsModel";
import { SettingsButton, SettingsGroup, SettingsText, styles as controlStyles } from "../SettingsUI";

/** Sign-in and security: sessions, passkeys and codes. A server that cannot do this on the iPad points to the web app. */
export function SecurityPane() {
  const { t } = useAccountPresentation();
  const { identity, online, discovered, onSignedOut } = useSignedInSettings();
  const member = useMember();
  const [linkError, setLinkError] = useState(false);
  if (discovered && supportsSecurity(discovered.profile.descriptor.operations)) {
    return (
      <AccountSecurity
        part="security"
        identity={identity}
        profile={discovered.profile}
        online={online}
        member={member}
        appUpdate={discovered.state === "upgrade_required"}
        onSignedOut={onSignedOut}
      />
    );
  }
  return (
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
  );
}
