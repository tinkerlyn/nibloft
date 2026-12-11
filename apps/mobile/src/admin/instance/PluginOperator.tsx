import { useState } from "react";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { Choices, SettingsButton, SettingsGroup, SettingsInput, SettingsSwitch, SettingsText } from "../../account/preferences/SettingsUI";
import { updatePluginInput } from "../../reuse/operator";
import type { AdminSectionProps } from "../sections";
import type { PluginList, PluginView } from "./api";
import type { InstanceSection } from "./controls";
import { operatorRequest } from "./operator";
import { ApprovalButton, keptSecret, operatorError, secretChange, SecretField, useOperatorPanel, usePrivateValue } from "./OperatorUI";

type Value = string | number | boolean | null;
type PublicEdit = string | boolean | null;
const emptySecrets: Record<string, typeof keptSecret> = {};

export function PluginOperator({ props, section, plugin }: { props: AdminSectionProps; section: InstanceSection<PluginList>; plugin: PluginView }) {
  const { t } = useAccountPresentation();
  const panel = useOperatorPanel(props);
  const [edits, setEdits] = useState<Record<string, PublicEdit>>();
  const [secrets, setSecrets] = usePrivateValue(props.session, emptySecrets);
  const [invalid, setInvalid] = useState(false);
  const disabled = section.disabled;
  if (panel.review) return panel.review;
  if (plugin.settings.length === 0) return null;
  if (!edits)
    return (
      <SettingsButton
        label={t("mobileInstance.pluginSettings")}
        disabled={disabled}
        accessibilityLabel={`${t("mobileInstance.pluginSettings")} · ${plugin.name}`}
        onPress={() => setEdits({})}
      />
    );

  function set(key: string, value: PublicEdit) {
    setInvalid(false);
    setEdits((previous) => ({ ...previous, [key]: value }));
  }
  function discard() {
    setEdits(undefined);
    setSecrets(emptySecrets);
    setInvalid(false);
  }

  function save() {
    const visible: Record<string, Value> = {};
    const expected: Record<string, Value> = {};
    const secretEdits: Record<string, string | null> = {};
    for (const setting of plugin.settings) {
      if ("masked" in setting) {
        const value = secretChange(secrets[setting.key] ?? keptSecret);
        if (value === "") {
          setInvalid(true);
          return;
        }
        if (value !== undefined) secretEdits[setting.key] = value;
        continue;
      }
      const edited = edits?.[setting.key];
      if (edited === undefined) continue;
      if (setting.type === "number" && edited !== null && (String(edited).trim() === "" || !Number.isFinite(Number(edited)))) {
        setInvalid(true);
        return;
      }
      const value = setting.type === "number" && edited !== null ? Number(edited) : edited;
      visible[setting.key] = value;
      expected[setting.key] = value ?? setting.fallback ?? (setting.type === "boolean" ? false : null);
    }
    const input = updatePluginInput.safeParse({ values: { ...visible, ...secretEdits } });
    if (!input.success || !input.data.values || !Object.keys(input.data.values).length) {
      setInvalid(true);
      return;
    }
    const operations = Object.fromEntries(Object.entries(secretEdits).map(([key, value]) => [key, value === null ? "removed" : "replaced"]));
    section.write({
      operate: (signal) => panel.execute(operatorRequest("PATCH /api/admin/plugins/:id", input.data, plugin.id), signal),
      observe: observePlugin(plugin.id, expected, operations),
      done: () => {
        discard();
        return { key: "common.saved" };
      },
      onObserved: discard,
      onError: operatorError,
    });
  }

  return (
    <SettingsGroup title={t("mobileInstance.pluginSettings")}>
      {plugin.settings.map((setting) => {
        if ("masked" in setting)
          return (
            <SecretField
              key={setting.key}
              label={setting.label}
              value={secrets[setting.key] ?? keptSecret}
              configured={setting.set === true}
              change={(choice) => {
                setSecrets((previous) => ({ ...previous, [setting.key]: choice }));
                setInvalid(false);
              }}
              maxLength={5000}
              disabled={disabled}
            />
          );
        const edited = edits[setting.key];
        const fallback = setting.fallback ?? (setting.type === "boolean" ? false : "");
        const value = edited === null ? fallback : (edited ?? setting.value ?? fallback);
        return (
          <SettingsGroup key={setting.key} title={setting.label}>
            {setting.type === "boolean" ? (
              <SettingsSwitch label={setting.label} value={value === true} disabled={disabled} onChange={(on) => set(setting.key, on)} />
            ) : setting.type === "select" && setting.options?.length ? (
              <Choices
                label={setting.label}
                hideLabel
                value={String(value)}
                disabled={disabled}
                choices={setting.options}
                onChange={(option) => set(setting.key, option)}
              />
            ) : (
              <SettingsInput
                label={setting.label}
                value={String(value)}
                onChangeText={(text) => set(setting.key, text)}
                editable={!disabled}
                keyboardType={setting.type === "number" ? "numbers-and-punctuation" : "default"}
                autoCorrect={false}
                autoComplete="off"
                maxLength={5000}
              />
            )}
            <SettingsButton label={t("mobileOperator.resetDefault")} disabled={disabled} onPress={() => set(setting.key, null)} />
            {edited === null && <SettingsText kind="detail">{t("mobileOperator.willReset")}</SettingsText>}
          </SettingsGroup>
        );
      })}
      {invalid && <SettingsText>{t("error.invalidInput")}</SettingsText>}
      <ApprovalButton
        label="plugins.saveSettings"
        disabled={disabled || (!Object.keys(edits).length && !Object.values(secrets).some(({ mode }) => mode !== "kept"))}
        onPress={save}
      />
      <SettingsButton label={t("common.cancel")} disabled={disabled} onPress={discard} />
    </SettingsGroup>
  );
}

function observePlugin(id: string, expected: Record<string, Value>, operations: Record<string, string>) {
  return ({ plugins }: PluginList) => {
    const settings = plugins.find((plugin) => plugin.id === id)?.settings;
    if (!settings) return false;
    for (const [key, value] of Object.entries(expected)) {
      const current = settings.find((setting) => setting.key === key);
      if (!current || "masked" in current || (current.value ?? current.fallback ?? null) !== value) return false;
    }
    for (const [key, operation] of Object.entries(operations)) {
      const current = settings.find((setting) => setting.key === key);
      if (!current || !("masked" in current) || current.set !== (operation === "replaced")) return false;
    }
    return Object.values(operations).includes("replaced") ? undefined : true;
  };
}
