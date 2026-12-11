import { useState } from "react";
import { workspaceNameSchema } from "../reuse/spaces";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import { SettingsButton, SettingsInput, SettingsText } from "../account/preferences/SettingsUI";

export function SpaceIdentityForm({
  mode,
  name,
  icon,
  disabled,
  save,
  cancel,
}: {
  mode: "create" | "rename" | "icon";
  name?: string;
  icon?: string | null;
  disabled: boolean;
  save: (name: string, icon: string | null) => Promise<boolean>;
  cancel?: () => void;
}) {
  const { t } = useAccountPresentation();
  const [draftName, setName] = useState(name ?? "");
  const [draftIcon, setIcon] = useState(icon && !icon.startsWith("custom:") ? icon : "");
  const parsed = workspaceNameSchema.safeParse(draftName);
  const nextIcon = draftIcon.trim() || null;
  const validIcon = !nextIcon || (nextIcon.length <= 64 && /\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20e3/u.test(nextIcon));
  const canSave =
    !disabled && (mode === "icon" ? validIcon && nextIcon !== (icon ?? null) : parsed.success && (mode === "create" ? validIcon : parsed.data !== name));
  const submit = () => {
    if (!canSave) return;
    void save(parsed.data ?? "", nextIcon).then((saved) => {
      if (saved && mode === "create") {
        setName("");
        setIcon("");
      }
    });
  };
  return (
    <>
      {mode !== "icon" && (
        <SettingsInput
          label={t("workspace.name")}
          placeholder={t("workspace.namePlaceholder")}
          value={draftName}
          editable={!disabled}
          maxLength={100}
          onChangeText={setName}
          onSubmitEditing={submit}
          returnKeyType="done"
        />
      )}
      {mode === "create" && <SettingsText kind="detail">{t("workspace.newHelp")}</SettingsText>}
      {mode !== "rename" && (
        <>
          <SettingsInput
            label={t("icon.emoji")}
            value={draftIcon}
            editable={!disabled}
            maxLength={64}
            autoCorrect={false}
            onChangeText={setIcon}
            onSubmitEditing={submit}
            returnKeyType="done"
          />
          {!validIcon && <SettingsText kind="detail">{t("mobileSpaces.emojiInput")}</SettingsText>}
          {mode === "icon" && icon && <SettingsButton label={t("icon.remove")} disabled={disabled} onPress={() => void save("", null)} />}
        </>
      )}
      <SettingsButton
        label={t(mode === "create" ? "common.create" : mode === "rename" ? "common.rename" : "common.save")}
        disabled={!canSave}
        onPress={submit}
      />
      {cancel && <SettingsButton label={t("common.cancel")} onPress={cancel} />}
    </>
  );
}
