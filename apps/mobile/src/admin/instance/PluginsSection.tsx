import { useMemo, useState } from "react";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { SettingsGroup, SettingsInput, SettingsSwitch, SettingsText } from "../../account/preferences/SettingsUI";
import { SecurityRow } from "../../security/SecurityUI";
import { instanceAdminApi } from "./api";
import { useAdminSection } from "./controls";
import { PluginOperator } from "./PluginOperator";
import { supportsOperator } from "./OperatorUI";
import type { AdminSectionProps } from "../sections";
import { BrowserHandoff, Detail, scopedSection, SectionStatus } from "./ui";

function PluginsContent(props: AdminSectionProps) {
  const { t, locale } = useAccountPresentation();
  const [query, setQuery] = useState("");
  const api = useMemo(() => instanceAdminApi(props.session.request), [props.session.request]);
  const section = useAdminSection(props, "plugins", api.plugins);
  const pluginList = section.snapshot?.value;
  const folded = query.trim().toLocaleLowerCase(locale);
  const shown = pluginList?.plugins.filter((plugin) =>
    [plugin.name, plugin.id, plugin.description].some((value) => value.toLocaleLowerCase(locale).includes(folded)),
  );
  return (
    <SettingsGroup title={t("admin.plugins")}>
      <SectionStatus {...section} online={props.online} at={section.snapshot?.at} />
      {pluginList && (
        <>
          {pluginList.plugins.length ? (
            <>
              <SettingsInput label={t("plugins.search")} value={query} onChangeText={setQuery} autoCorrect={false} autoComplete="off" />
              <SettingsText kind="detail">
                {t("plugins.count", { enabled: pluginList.plugins.filter((plugin) => plugin.enabled).length, count: pluginList.plugins.length })}
              </SettingsText>
              {shown?.length === 0 && <SettingsText>{t("plugins.noMatch", { query: query.trim() })}</SettingsText>}
            </>
          ) : (
            <SettingsText>{t("plugins.none")}</SettingsText>
          )}
          {pluginList.broken.map((dir) => (
            <SettingsText key={dir}>{t("mobileInstance.pluginBroken", { name: dir })}</SettingsText>
          ))}
          {shown?.map((plugin) => (
            <SecurityRow key={plugin.id}>
              <SettingsSwitch
                label={plugin.name}
                value={plugin.enabled}
                disabled={section.disabled}
                onChange={(enabled) =>
                  section.write({
                    run: (request, signal, send) => send(() => instanceAdminApi(request).togglePlugin(plugin.id, enabled, signal)),
                    observe: (latest) => latest.plugins.find(({ id }) => id === plugin.id)?.enabled === enabled,
                  })
                }
              />
              <SettingsText kind="detail">
                {plugin.version}
                {plugin.builtin ? ` · ${t("plugins.builtin")}` : ""}
              </SettingsText>
              {!!plugin.description && <SettingsText kind="detail">{plugin.description}</SettingsText>}
              {plugin.failed && <SettingsText>{t("mobileInstance.pluginFailed")}</SettingsText>}
              {plugin.settings.map((setting) => {
                if ("masked" in setting) {
                  return (
                    <Detail key={setting.key} label={setting.label}>
                      {t(setting.set ? "mobileInstance.secretSet" : "mobileInstance.secretUnset")}
                    </Detail>
                  );
                }
                if (setting.value === undefined || setting.value === "") return null;
                return (
                  <Detail key={setting.key} label={setting.label}>
                    {typeof setting.value === "boolean" ? t(setting.value ? "common.yes" : "common.no") : setting.value}
                  </Detail>
                );
              })}
              {supportsOperator(props, "pluginSettings") && <PluginOperator props={props} section={section} plugin={plugin} />}
            </SecurityRow>
          ))}
        </>
      )}
      {!supportsOperator(props, "pluginSettings") && (
        <BrowserHandoff props={props} title="mobileInstance.pluginSettings" reason="mobileInstance.pluginsBrowser" path="/admin/plugins" />
      )}
    </SettingsGroup>
  );
}

export const PluginsSection = scopedSection(PluginsContent);
