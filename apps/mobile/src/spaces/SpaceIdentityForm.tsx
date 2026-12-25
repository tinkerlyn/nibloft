import { useState } from "react";
import { View } from "react-native";
import { workspaceNameSchema } from "../reuse/spaces";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import { SettingsButton, SettingsInput, styles } from "../account/preferences/SettingsUI";
import { IconPickerAnchor } from "../icons/IconPicker";

export type IdentityDraft = {
  kind: "create" | "rename";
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
  const valid = parsed.success && (draft.kind === "create" || parsed.data !== draft.originalName);
  return { name: parsed.data ?? "", icon, valid };
}

export function SpaceIdentityForm({
  account,
  draft,
  update,
  disabled,
  submit,
  cancel,
  nameOnly,
}: {
  /** The account key, for its recently used icons. */
  account: string;
  draft: IdentityDraft;
  update: (draft: IdentityDraft) => void;
  disabled: boolean;
  submit: () => void;
  cancel?: () => void;
  nameOnly?: boolean;
}) {
  const { t } = useAccountPresentation();
  const [choosing, setChoosing] = useState(false);
  const { kind, icon } = draft;
  const { valid } = identityInput(draft);
  return (
    <>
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
      {kind === "create" && !nameOnly && (
        <View style={styles.actions}>
          <IconPickerAnchor
            open={choosing}
            account={account}
            icon={icon}
            onPick={(value) => {
              setChoosing(false);
              update({ ...draft, icon: value });
            }}
            onClose={() => setChoosing(false)}
          >
            <SettingsButton
              label={icon ? icon + "  " + t("icon.change") : t("icon.add")}
              accessibilityLabel={t(icon ? "icon.change" : "icon.add")}
              accessibilityValue={icon ?? undefined}
              disabled={disabled}
              onPress={() => setChoosing(true)}
            />
          </IconPickerAnchor>
        </View>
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
