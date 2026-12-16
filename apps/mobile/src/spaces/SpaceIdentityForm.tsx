import { View } from "react-native";
import { workspaceNameSchema } from "../reuse/spaces";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import { SettingsButton, SettingsInput, SettingsText, styles } from "../account/preferences/SettingsUI";

export type IdentityDraft = {
  kind: "create" | "rename" | "icon";
  name: string;
  icon: string | null;
  originalName: string;
  originalIcon: string | null;
};

export function identityDraft(kind: IdentityDraft["kind"], name = "", icon: string | null = null): IdentityDraft {
  return { kind, name, icon, originalName: name, originalIcon: icon };
}

export function identityInput(draft: IdentityDraft) {
  const parsed = workspaceNameSchema.safeParse(draft.name);
  const icon = draft.icon?.trim() || null;
  const validIcon = !icon || (icon.length <= 64 && !icon.startsWith("custom:") && /\p{Extended_Pictographic}|\p{Regional_Indicator}|\u20e3/u.test(icon));
  const valid =
    draft.kind === "icon"
      ? validIcon && icon !== draft.originalIcon
      : parsed.success && (draft.kind === "create" ? validIcon : parsed.data !== draft.originalName);
  return { name: parsed.data ?? "", icon, valid, validIcon };
}

export function SpaceIdentityForm({
  draft,
  update,
  disabled,
  submit,
  cancel,
}: {
  draft: IdentityDraft;
  update: (draft: IdentityDraft) => void;
  disabled: boolean;
  submit: () => void;
  cancel?: () => void;
}) {
  const { t } = useAccountPresentation();
  const { kind, icon, originalIcon } = draft;
  const { valid, validIcon } = identityInput(draft);
  const custom = icon?.startsWith("custom:");
  return (
    <>
      {kind !== "icon" && (
        <SettingsInput
          label={t("workspace.name")}
          placeholder={t("workspace.namePlaceholder")}
          value={draft.name}
          editable={!disabled}
          autoFocus
          maxLength={100}
          onChangeText={(name) => update({ ...draft, name })}
          onSubmitEditing={submit}
          returnKeyType="done"
        />
      )}
      {kind !== "rename" && (
        <>
          <SettingsInput
            label={t("icon.emoji")}
            value={custom ? "" : (icon ?? "")}
            placeholder={custom ? t("mobileSpaces.customIcon") : undefined}
            editable={!disabled}
            autoFocus={kind === "icon"}
            maxLength={64}
            autoCorrect={false}
            onChangeText={(value) => update({ ...draft, icon: value || null })}
            onSubmitEditing={submit}
            returnKeyType="done"
          />
          {!custom && !validIcon && <SettingsText kind="detail">{t("mobileSpaces.emojiInput")}</SettingsText>}
          {kind === "icon" && originalIcon && icon && (
            <SettingsButton label={t("icon.remove")} disabled={disabled} onPress={() => update({ ...draft, icon: null })} />
          )}
        </>
      )}
      {kind !== "create" && (
        <View style={styles.actions}>
          {cancel && <SettingsButton label={t("common.cancel")} onPress={cancel} />}
          <SettingsButton label={t("common.save")} disabled={disabled || !valid} onPress={submit} />
        </View>
      )}
    </>
  );
}
