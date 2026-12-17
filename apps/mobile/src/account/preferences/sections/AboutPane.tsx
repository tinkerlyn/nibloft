import { useLinkTo } from "@react-navigation/native";
import Constants from "expo-constants";
import { nibloftAbout } from "../../../../modules/nibloft-about";
import { ConnectionError } from "../../../connection";
import { SettingsRow, SettingsSection } from "../../../design/SettingsList";
import { useAccountPreferences, useAccountPresentation } from "../AccountProvider";
import { SettingsGroup, SettingsText } from "../SettingsUI";

/** About: versions and compatibility of this app and the server, and the licence and source notices. */
export function AboutPane() {
  const { t, scheme } = useAccountPresentation();
  const go = useLinkTo();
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
    <>
      <SettingsGroup title={t("mobileAccount.compatibility")}>
        {version && build && <SettingsText>{t("credits.appVersionBuild", { version, build })}</SettingsText>}
        {descriptor && <SettingsText>{t("mobileAccount.serverVersion", { version: descriptor.version })}</SettingsText>}
        {needsAppUpdate && <SettingsText>{t("mobileAuth.appUpdate")}</SettingsText>}
        {needsServerUpdate && <SettingsText>{t("mobileAuth.serverTooOld")}</SettingsText>}
      </SettingsGroup>
      <SettingsSection scheme={scheme}>
        <SettingsRow scheme={scheme} symbol="doc.text" label={t("credits.about")} onPress={() => go("/about")} />
      </SettingsSection>
    </>
  );
}
