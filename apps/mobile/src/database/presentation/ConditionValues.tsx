import { useMemo, useState } from "react";
import { FlatList, StyleSheet, View } from "react-native";
import { useAccountPreferences, useAccountPresentation } from "../../account/preferences/AccountProvider";
import { space } from "../../design/tokens";
import { hasOptions, type DatabaseProperty, type FoundRow, type RelatedRow } from "../../reuse/database";
import type { ShowWhen } from "../../reuse/presentation";
import type { Translate } from "../../sidebar/model";
import { AdvancedCellContext } from "../cells/advanced/context";
import { personChoices, usePersonDirectory } from "../cells/advanced/people";
import type { DatabaseModel } from "../model";
import { normalizeChoice } from "../model/relationChoices";
import { Field, Note } from "../view-config/controls";
import { relatedRowsOf } from "../view-config/relatedRows";
import { RowChoice, RowsPicker } from "../view-config/RowsPicker";
import { valueName, type Names } from "./editor";

/** As the server takes them. */
const maxValues = 500;
/** Show a search field once a list is longer than this, as in components.md. */
const searchThreshold = 7;

type Props = {
  model: DatabaseModel;
  databaseId: string;
  online: boolean;
  property: DatabaseProperty;
  when: ShowWhen;
  names: Pick<Names, "related" | "people">;
  /** What a value is called that has no name here, in place of saying that it is hidden or gone. */
  gone?: string;
  /** A row that this person can't see and the others' arrangement names. */
  fixed: (id: string) => boolean;
  change: (isAnyOf: string[]) => void;
  /** A row was chosen: what it is called is kept until the copy brings it. */
  chose: (row: RelatedRow & { id: string }) => void;
};

/** The values with which something is shown: rows, people, options, or checked and not checked. */
export function ConditionValues(props: Props) {
  const { model, databaseId, online } = props;
  const selection = useMemo(() => ({ databaseId }), [databaseId]);
  const context = useMemo(() => ({ model, selection, weekStartsOn: 0 as const, online }), [model, selection, online]);
  if (props.property.type === "relation") return <Rows {...props} />;
  return (
    <AdvancedCellContext.Provider value={context}>
      <Choices {...props} />
    </AdvancedCellContext.Provider>
  );
}

const toggled = (list: readonly string[], value: string) => (list.includes(value) ? list.filter((entry) => entry !== value) : [...list, value]);

const nameOf = (property: DatabaseProperty, id: string, { names, gone }: Pick<Props, "names" | "gone">, t: Translate) =>
  gone && !names.related[id] && (property.type === "relation" || hasOptions(property.type)) && !property.config.options?.some((option) => option.id === id)
    ? gone
    : valueName(property, id, names, t);

function Rows({ model, databaseId, online, property, when: { isAnyOf }, names, gone, fixed, change, chose }: Props) {
  const { t } = useAccountPresentation();
  const source = useMemo(() => relatedRowsOf(model, { databaseId }, online), [model, databaseId, online]);
  const target = property.config.databaseId;
  if (!target) return <Note>{t("cell.relatedUnavailable")}</Note>;
  return (
    <RowsPicker
      source={source}
      propertyId={property.id}
      databaseId={target}
      ids={isAnyOf}
      name={(id) => ({ label: nameOf(property, id, { names, gone }, t), keyText: Object.values(names.related[id]?.keys ?? {})[0] })}
      thisPage={false}
      full={isAnyOf.length >= maxValues ? t("filter.rowsLimit", { max: maxValues }) : undefined}
      fixed={fixed}
      toggle={(id, row?: FoundRow) => {
        if (row) chose({ id, databaseId: target, title: row.title, icon: row.icon, pageType: row.pageType });
        change(toggled(isAnyOf, id));
      }}
    />
  );
}

function Choices({ property, when: { isAnyOf }, names, gone, change }: Props) {
  const { t } = useAccountPresentation();
  const { account } = useAccountPreferences();
  const [query, setQuery] = useState("");
  const { directory, loading } = usePersonDirectory(property.type === "person");
  const named = (id: string) => ({ id, label: nameOf(property, id, { names, gone }, t) });
  const offered =
    property.type === "checkbox"
      ? ["true", "false"].map(named)
      : property.type === "person"
        ? personChoices(directory, account, names.people, [], "").map(({ id, name }) => ({ id, label: name }))
        : (property.config.options ?? []).map(({ id }) => named(id));
  // Those of people who left and of options deleted since stay until they are taken off.
  const [first] = useState(isAnyOf);
  const others = [...new Set([...first, ...isAnyOf])].filter((id) => !offered.some((entry) => entry.id === id)).map(named);
  const all = [...others, ...offered];
  const needle = normalizeChoice(query.trim());
  const full = isAnyOf.length >= maxValues;
  return (
    <View style={own.fill}>
      {(all.length > searchThreshold || !!query) && (
        <View style={own.search}>
          <Field label={t("search.button")} value={query} onChangeText={setQuery} autoCorrect={false} />
        </View>
      )}
      <FlatList
        accessibilityLabel={t("arrange.isAnyOf")}
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={own.list}
        data={needle ? all.filter(({ label }) => normalizeChoice(label).includes(needle)) : all}
        keyExtractor={({ id }) => id}
        extraData={isAnyOf}
        renderItem={({ item: { id, label } }) => (
          <RowChoice label={label} chosen={isAnyOf.includes(id)} disabled={full && !isAnyOf.includes(id)} press={() => change(toggled(isAnyOf, id))} />
        )}
        ListFooterComponent={
          property.type !== "person" || directory ? undefined : (
            <Note>{t(loading ? "common.loading" : directory === null ? "mobileDatabase.peopleOffline" : "mobileDatabase.peopleLimited")}</Note>
          )
        }
      />
    </View>
  );
}

const own = StyleSheet.create({
  fill: { flex: 1 },
  search: { paddingHorizontal: space[3], paddingBottom: space[2] },
  list: { paddingHorizontal: space[3], paddingBottom: space[3] },
});
