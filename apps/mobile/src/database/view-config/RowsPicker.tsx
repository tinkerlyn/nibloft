import { useState } from "react";
import { FlatList, Pressable, StyleSheet, Text, View } from "react-native";
import { NativeShellSymbol } from "../../../modules/shell";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { colors, hitTarget, space } from "../../design/tokens";
import { onlyTitled, spokenKey, THIS_PAGE, type FoundRow, type ViewFilter } from "../../reuse/database";
import { Action, Field, Note, styles } from "./controls";
import { useRelatedRows, type RelatedRows } from "./relatedRows";

type Listed = { id: string; label: string; keyText?: string; row?: FoundRow };

/** Several rows of a related database, found by their title or key. "This page" and the rows chosen before come first. */
export function RowsPicker({
  source,
  propertyId,
  databaseId,
  ids,
  name,
  thisPage,
  full,
  fixed,
  toggle,
}: {
  source: RelatedRows;
  propertyId: string;
  databaseId: string;
  ids: readonly string[];
  /** What a chosen row is called: never its id. */
  name: (id: string) => { label: string; keyText?: string };
  thisPage: boolean;
  /** Why no other row can be added. */
  full?: string;
  /** A chosen row that can't be taken off here: whoever can't see it isn't to lose it for the others. */
  fixed?: (id: string) => boolean;
  toggle: (id: string, row?: FoundRow) => void;
}) {
  const { t } = useAccountPresentation();
  const [query, setQuery] = useState("");
  // Listed first as they were when the picker was opened: what is chosen now stays where it is.
  const [listed] = useState(ids);
  const [taken, setTaken] = useState<FoundRow[]>([]);
  const { rows, more, loading, short } = useRelatedRows(source, propertyId, databaseId, query);
  // A row taken by a search has its place there too, unless it is among the rows below.
  const added = taken.filter(({ id }) => !listed.includes(id) && !rows.some((row) => row.id === id));
  const first = query.trim()
    ? []
    : [...(thisPage || listed.includes(THIS_PAGE) ? [THIS_PAGE] : []), ...listed.filter((id) => id !== THIS_PAGE), ...added.map(({ id }) => id)];
  const found = rows.filter(({ id }) => !first.includes(id));
  const titleOf = ({ title }: FoundRow) => title.trim() || t("common.untitled");
  const items: Listed[] = [
    ...first.map((id) => {
      const row = added.find((row) => row.id === id);
      const { label, keyText = (row ?? rows.find((row) => row.id === id))?.key } = row ? { label: titleOf(row) } : name(id);
      return { id, label, keyText, row };
    }),
    ...found.map((row) => ({ id: row.id, label: titleOf(row), keyText: row.key, row })),
  ];
  const chosen = new Set(ids);
  const press = (id: string, row?: FoundRow) => {
    if (row && !taken.some(({ id }) => id === row.id)) setTaken([...taken, row]);
    toggle(id, row);
  };
  /** Return takes the row that fits best, and leaves the field ready for the next one. */
  const takeFirst = () => {
    const [best] = found;
    if (!query.trim() || !best) return;
    if (!chosen.has(best.id)) {
      if (full) return;
      press(best.id, best);
    }
    setQuery("");
  };
  return (
    <View style={styles.sheet}>
      <View style={own.search}>
        <Field
          label={t("filter.searchRows")}
          value={query}
          onChangeText={setQuery}
          autoFocus
          autoCorrect={false}
          autoCapitalize="none"
          clearButtonMode="while-editing"
          returnKeyType="done"
          submitBehavior="submit"
          onSubmitEditing={takeFirst}
          maxLength={500}
        />
        {!!full && <Note>{full}</Note>}
      </View>
      <FlatList
        accessibilityLabel={t("filter.value")}
        automaticallyAdjustKeyboardInsets
        keyboardShouldPersistTaps="handled"
        contentContainerStyle={own.list}
        data={items}
        keyExtractor={({ id }) => id}
        extraData={ids}
        renderItem={({ item }) => (
          <RowChoice
            label={item.label}
            keyText={item.keyText}
            chosen={chosen.has(item.id)}
            disabled={chosen.has(item.id) ? !!fixed?.(item.id) : !!full}
            press={() => press(item.id, item.row)}
          />
        )}
        ListFooterComponent={
          <View style={own.notes}>
            {loading ? (
              <Note>{t("common.loading")}</Note>
            ) : (
              <>
                {!found.length && !first.length && !short && <Note>{t("cell.noRows")}</Note>}
                {more && <Note>{t("filter.moreRows")}</Note>}
                {short === "unavailable" && <Note>{t("cell.relatedUnavailable")}</Note>}
                {short === "offline" && <Note>{t(found.length ? "mobileView.rowsOffline" : "mobileView.noRowsOffline")}</Note>}
              </>
            )}
          </View>
        }
      />
    </View>
  );
}

export function RowChoice({ label, keyText, chosen, disabled, press }: { label: string; keyText?: string; chosen: boolean; disabled: boolean; press: () => void }) {
  const { scheme } = useAccountPresentation();
  return (
    <Pressable
      accessibilityRole="checkbox"
      accessibilityLabel={keyText ? spokenKey(keyText) + ", " + label : label}
      accessibilityState={{ checked: chosen, disabled }}
      disabled={disabled}
      onPress={press}
      style={({ pressed }) => [own.row, { borderColor: colors.separator[scheme] }, pressed && { backgroundColor: colors.fillPressed[scheme] }]}
    >
      <Text style={[own.label, { color: disabled ? colors.labelSecondary[scheme] : colors.labelPrimary[scheme] }]}>
        {!!keyText && <Text style={{ color: colors.labelSecondary[scheme] }}>{keyText + "  "}</Text>}
        {label}
      </Text>
      {chosen && <NativeShellSymbol name="checkmark" color={colors.tint[scheme]} style={own.mark} />}
    </Pressable>
  );
}

/** Under a filter on a title: names the row, when there is a single one it can mean. The view keeps its rows. */
export function MakeExact({
  source,
  filter,
  databaseId,
  change,
}: {
  source: RelatedRows;
  filter: ViewFilter;
  databaseId: string;
  change: (row: FoundRow) => void;
}) {
  const { t } = useAccountPresentation();
  const text = String(filter.value ?? "").trim();
  const { rows, more, sure } = useRelatedRows(source, filter.propertyId, databaseId, text);
  const row = sure && !more ? onlyTitled(rows, text) : undefined;
  if (!row) return null;
  return <Action label={t("filter.makeExact", { title: row.title })} press={() => change(row)} />;
}

const own = StyleSheet.create({
  search: { paddingHorizontal: space[3], paddingBottom: space[2], gap: space[2] },
  list: { paddingHorizontal: space[3], paddingBottom: space[3] },
  notes: { paddingVertical: space[2], gap: space[2] },
  row: {
    minHeight: hitTarget.min,
    flexDirection: "row",
    alignItems: "center",
    gap: space[2],
    paddingVertical: space[2],
    borderBottomWidth: StyleSheet.hairlineWidth,
  },
  label: { flexShrink: 1, flexGrow: 1 },
  mark: { width: 18, height: 18 },
});
