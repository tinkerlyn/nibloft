import { accountKey } from "../../../connection";
import { useAccountPresentation } from "../AccountProvider";
import { themes } from "../model";
import { useFieldStatus, useSignedInSettings } from "../SettingsModel";
import { SidebarShortcuts } from "../SidebarShortcuts";
import { SidebarSwitch } from "../SidebarSwitch";
import { useSidebarBranding } from "../sidebarBranding";
import { Choices, SettingsGroup, SettingsSwitch, SettingsText } from "../SettingsUI";

const themeLabels = { system: "account.themeSystem", light: "account.themeLight", dark: "account.themeDark" } as const;
const sidebarLabels = { favorites: "favorites.title", shared: "sidebar.shared", trash: "trash.title" } as const;

/** Appearance: the theme, the name in the sidebar and, as on the web, the sidebar's shortcuts and sections. */
export function AppearancePane() {
  const { t } = useAccountPresentation();
  const { identity, preferences, store, session, discovered, canEdit, guest, save } = useSignedInSettings();
  const fieldStatus = useFieldStatus();
  const [showBrand, setShowBrand] = useSidebarBranding(accountKey(identity));
  const { values, unknown } = preferences;
  const catalog = discovered?.profile.descriptor.operations.catalog;
  const sidebar = ["favorites", "shared", ...(!guest && catalog?.trash && catalog.sidebarExtras ? ["trash" as const] : [])] as const;
  return (
    <>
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
    </>
  );
}
