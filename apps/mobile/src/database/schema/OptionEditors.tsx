import { Alert, Pressable, StyleSheet, Text, View } from "react-native";
import { NativeShellSymbol } from "../../../modules/shell";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { colors, hitTarget, optionChip, radius, space } from "../../design/tokens";
import {
  OPTION_COLORS,
  STATUS_GROUPS,
  statusGroupOf,
  type DatabaseProperty,
  type OptionColor,
  type OptionInput,
  type RelatedRow,
  type SelectOption,
  type StatusGroup,
} from "../../reuse/database";
import { nativePageId } from "../../sync/native";
import { ChoiceField, Note, SavedField, SettingsGroup, SettingsRow, styles, type OpenPicker } from "../view-config/controls";
import { optionMark } from "../statusMark";
import { PropertyEditError } from "./definition";
import { movedOption, newOption, optionGroups, optionName } from "./options";
import type { ChangeColumn } from "./useColumns";

/** Changes the list as it is now. Nothing is left of an option somebody else deleted meanwhile. */
export const editOptions = (
  change: ChangeColumn,
  edit: (options: SelectOption[]) => (Omit<SelectOption, "when"> & Pick<OptionInput, "when">)[] | undefined,
  named?: Record<string, RelatedRow>,
) =>
  change((current) => {
    const options = edit(current.config.options ?? []) as SelectOption[] | undefined;
    return options && { kind: "update", expected: current, config: { ...current.config, options }, named };
  });

export function OptionChip({ option, name, prop }: { option: Pick<SelectOption, "color" | "group">; name: string; prop: Pick<DatabaseProperty, "type"> }) {
  const { scheme } = useAccountPresentation();
  const { fill, label } = optionChip[option.color ?? "gray"];
  return (
    <Text numberOfLines={1} accessibilityLabel={name} style={[own.chip, { backgroundColor: fill[scheme], color: label[scheme] }]}>
      {optionMark(prop, option) + name}
    </Text>
  );
}

/** The options of a select, multi-select or status column in their order; a status's by category. */
export function OptionList({
  property,
  change,
  openOption,
  offeredFor,
}: {
  property: DatabaseProperty;
  change: ChangeColumn;
  openOption: (id: string) => void;
  /** What an option is offered for, in a column where that can be said. */
  offeredFor?: (option: SelectOption) => string;
}) {
  const { t, scheme } = useAccountPresentation();
  const status = property.type === "status";
  const add = async (group?: StatusGroup) => {
    const id = nativePageId();
    let added = "";
    const saved = await editOptions(change, (options) => {
      const option = newOption(t("status.newOption"), options, id, group);
      added = option.id;
      return [...options, option];
    });
    if (saved) openOption(added);
  };
  return optionGroups(status, property.config.options ?? []).map(({ group, options }) => (
    <SettingsGroup key={group ?? "options"} title={group ? `${t("property.options")}: ${t(`status.group.${group}`)}` : t("property.options")}>
      {options.map((option) => (
        <Pressable
          key={option.id}
          accessibilityRole="button"
          accessibilityLabel={offeredFor && option.name ? `${option.name}: ${offeredFor(option)}` : optionName(option, t)}
          onPress={() => openOption(option.id)}
          style={({ pressed }) => [
            styles.settingsRow,
            own.row,
            { borderColor: colors.separator[scheme] },
            pressed && { backgroundColor: colors.fillPressed[scheme] },
          ]}
        >
          {offeredFor && option.name ? (
            <View style={own.offered}>
              <OptionChip option={option} name={option.name} prop={property} />
              <Text style={[own.offeredFor, { color: colors.labelSecondary[scheme] }]}>{offeredFor(option)}</Text>
            </View>
          ) : (
            <OptionChip option={option} name={optionName(option, t)} prop={property} />
          )}
          <NativeShellSymbol name="chevron.right" color={colors.labelTertiary[scheme]} style={styles.chevron} />
        </Pressable>
      ))}
      <SettingsRow label={t("status.addOption")} chevron={false} press={() => void add(group)} last />
    </SettingsGroup>
  ));
}

export function OptionEditor({
  property,
  option,
  change,
  open,
  close,
  offeredFor,
  openOffers,
}: {
  property: DatabaseProperty;
  option: SelectOption;
  change: ChangeColumn;
  open: OpenPicker;
  close: () => void;
  offeredFor?: (option: SelectOption) => string;
  openOffers: () => void;
}) {
  const { t } = useAccountPresentation();
  const status = property.type === "status";
  const name = optionName(option, t);
  const options = property.config.options ?? [];
  const patch = (next: Partial<SelectOption>, before?: string) =>
    editOptions(change, (list) => {
      const live = list.find(({ id }) => id === option.id);
      if (!live || (before !== undefined && live.name !== before)) throw new PropertyEditError("changed", "The option changed.");
      return list.map((entry) => (entry.id === option.id ? { ...entry, ...next } : entry));
    });
  const move = (step: 1 | -1) => void editOptions(change, (list) => movedOption(status, list, option.id, step));
  const remove = () =>
    Alert.alert(t("option.delete"), t("option.confirmDelete", { name }), [
      { text: t("common.cancel"), style: "cancel" },
      {
        text: t("common.delete"),
        style: "destructive",
        onPress: () => {
          close();
          void editOptions(change, (list) => list.filter(({ id }) => id !== option.id));
        },
      },
    ]);
  return (
    <>
      <View style={styles.row}>
        <OptionChip option={option} name={name} prop={property} />
      </View>
      {option.name ? (
        <>
          <SavedField
            label={t("option.name")}
            value={option.name}
            maxLength={100}
            clean={(text) => text.trim() || option.name}
            save={(text, before) => patch({ name: text }, before)}
          />
          <ChoiceField
            label={t("option.colorOf", { name })}
            value={option.color}
            open={open}
            options={OPTION_COLORS.map((id) => ({ id, label: t(`color.${id}`) }))}
            change={(color) => void patch({ color: color as OptionColor })}
          />
        </>
      ) : (
        <Note>{t("mobileProperty.hiddenOption")}</Note>
      )}
      {status && (
        <ChoiceField
          label={t("status.groupOf", { name })}
          value={statusGroupOf(option)}
          open={open}
          options={STATUS_GROUPS.map((id) => ({ id, label: t(`status.group.${id}`) }))}
          change={(group) => void patch({ group: group as StatusGroup })}
        />
      )}
      {offeredFor && !!option.name && (
        <SettingsGroup>
          <SettingsRow label={offeredFor(option)} press={openOffers} last />
        </SettingsGroup>
      )}
      <SettingsGroup>
        <SettingsRow label={t("button.moveUp")} chevron={false} disabled={!movedOption(status, options, option.id, -1)} press={() => move(-1)} />
        <SettingsRow label={t("button.moveDown")} chevron={false} disabled={!movedOption(status, options, option.id, 1)} press={() => move(1)} last />
      </SettingsGroup>
      {/* Whoever can't see its name can't know what would go with it. */}
      {!!option.name && (
        <SettingsGroup>
          <SettingsRow label={t("option.delete")} chevron={false} destructive press={remove} last />
        </SettingsGroup>
      )}
    </>
  );
}

const own = StyleSheet.create({
  row: { justifyContent: "space-between", minHeight: hitTarget.min, borderBottomWidth: StyleSheet.hairlineWidth },
  offered: { flexShrink: 1, alignItems: "flex-start", gap: space[1] },
  offeredFor: { fontSize: 13 },
  chip: { borderRadius: radius.control, overflow: "hidden", paddingHorizontal: space[2], paddingVertical: space[1], flexShrink: 1 },
});
