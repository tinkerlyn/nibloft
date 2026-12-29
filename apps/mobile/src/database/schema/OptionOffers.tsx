import { useRef, useState } from "react";
import { Alert, View } from "react-native";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { columnsForOptions, controllingColumn, hasConditions, type DatabaseProperty, type RelatedRow, type SelectOption } from "../../reuse/database";
import { canControl, type ShowWhen } from "../../reuse/presentation";
import type { DatabaseModel } from "../model";
import { offerNames } from "../offers";
import { ConditionValues } from "../presentation/ConditionValues";
import { Action, ChoiceField, Note, styles, type OpenPicker } from "../view-config/controls";
import { editOptions } from "./OptionEditors";
import type { ChangeColumn, Columns } from "./useColumns";

/**
 * In the editor of a column: in which rows each of its options is offered, as in apps/web/src/database/OptionConditions.tsx.
 * One column decides for all of them. Each option is stored with its own (docs/TRACKER_CONTRACTS.md, "Options for some rows only").
 */

/**
 * The column that the options of `property` depend on, and what to say of each option. `by` is empty where all are offered
 * in every row. A column that is chosen before any option is limited, or whose last limit was taken away, is remembered here.
 */
export function useOffers(property: DatabaseProperty | undefined, columns: Columns | null | undefined) {
  const { t } = useAccountPresentation();
  const [chosen, setChosen] = useState<Record<string, string | undefined>>({});
  const own = property && columns ? controllingColumn(property, columns.properties) : null;
  if (property && own && chosen[property.id] !== own) setChosen({ ...chosen, [property.id]: own });
  const by = own ?? (property && chosen[property.id]);
  const offeredFor =
    by && columns
      ? ({ when }: SelectOption) =>
          when ? t("option.offeredFor", { names: offerNames(when, columns.properties, columns.names, t) }) : t("option.offeredForAll")
      : undefined;
  return { by, offeredFor, choose: (id: string | undefined) => property && setChosen((now) => ({ ...now, [property.id]: id })) };
}
export type Offers = ReturnType<typeof useOffers>;

/** The column that decides. Another one, or none, takes away what was said. */
export function OfferBy({
  property,
  properties,
  offers: { by, choose },
  open,
  change,
}: {
  property: DatabaseProperty;
  properties: readonly DatabaseProperty[];
  offers: Offers;
  open: OpenPicker;
  change: ChangeColumn;
}) {
  const { t } = useAccountPresentation();
  const columns = columnsForOptions(properties, property.id);
  if (!property.config.options?.length || (!columns.length && !by)) return null;
  const known = columns.some(({ id }) => id === by);
  const take = async (id: string | undefined) => {
    if (hasConditions(property) && !(await editOptions(change, (options) => options.map((option) => ({ ...option, when: null }))))) return;
    choose(id);
  };
  return (
    <View style={styles.field}>
      <ChoiceField
        label={t("option.offerBy")}
        value={by ?? ""}
        open={open}
        options={[
          { id: "", label: t("option.offerByNone") },
          ...(by && !known ? [{ id: by, label: properties.find(({ id }) => id === by)?.name ?? t("arrange.goneColumn") }] : []),
          ...columns.map(({ id, name }) => ({ id, label: name })),
        ]}
        change={(id) => {
          if (id === (by ?? "")) return;
          if (!hasConditions(property)) return choose(id || undefined);
          Alert.alert(t("option.offerBy"), t("option.confirmOfferBy", { name: property.name }), [
            { text: t("common.cancel"), style: "cancel" },
            { text: t("mobileImport.continue"), style: "destructive", onPress: () => void take(id || undefined) },
          ]);
        }}
      />
      {!!by && <Note>{t("option.offerHelp")}</Note>}
    </View>
  );
}

/** The values with which one option is offered. Each tap is kept at once, like all settings of a column. */
export function OptionOffers({
  model,
  databaseId,
  online,
  option,
  by,
  columns: { properties, names },
  change,
}: {
  model: DatabaseModel;
  databaseId: string;
  online: boolean;
  option: SelectOption;
  by: string;
  columns: Columns;
  change: ChangeColumn;
}) {
  const { t } = useAccountPresentation();
  // As tapped, ahead of what is stored: people tap faster than that.
  const now = option.when ?? { propertyId: by, isAnyOf: [] };
  const stored = useRef<ShowWhen>(now);
  stored.current = now;
  const [when, setWhen] = useState(now);
  // The rows chosen here, by their titles: the copy names them only once the server has this.
  const titles = useRef<Record<string, RelatedRow>>({});
  // One set by a tool may depend on another column than the rest.
  const column = properties.find(({ id }) => id === when.propertyId);

  const save = async (edit: (now: readonly string[]) => string[]) => {
    const saved = await editOptions(
      change,
      (options) =>
        options.map((entry) => {
          if (entry.id !== option.id) return entry;
          const isAnyOf = edit(entry.when?.propertyId === when.propertyId ? entry.when.isAnyOf : []);
          return { ...entry, when: isAnyOf.length ? { propertyId: when.propertyId, isAnyOf } : null };
        }),
      titles.current,
    );
    // What stands here is what is stored, not what was tapped.
    if (!saved) setWhen(stored.current);
  };
  const choose = (isAnyOf: string[]) => {
    const added = isAnyOf.filter((id) => !when.isAnyOf.includes(id));
    const removed = when.isAnyOf.filter((id) => !isAnyOf.includes(id));
    setWhen({ ...when, isAnyOf });
    // On top of what is stored by then: only what was tapped is changed.
    void save((now) => [...now.filter((id) => !removed.includes(id)), ...added.filter((id) => !now.includes(id))]);
  };
  return (
    <>
      {!!when.isAnyOf.length && (
        <View style={styles.content}>
          <Action label={t("option.offerForAll")} press={() => choose([])} />
        </View>
      )}
      {column && canControl(column.type) && (
        <ConditionValues
          key={column.id}
          model={model}
          databaseId={databaseId}
          online={online}
          property={column}
          when={when}
          names={{ ...names, related: { ...titles.current, ...names.related } }}
          gone={t("group.none", { name: column.name.toLowerCase() })}
          fixed={() => false}
          change={choose}
          chose={({ id, ...row }) => {
            titles.current = { ...titles.current, [id]: row };
          }}
        />
      )}
    </>
  );
}
