import { lazy, Suspense, useEffect, useState } from "react";
import { AccessibilityInfo, StyleSheet, Text, View } from "react-native";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { PageAction, PageMenu } from "../../design/PageAction";
import { colors, hitTarget, space, typography } from "../../design/tokens";
import type { CellValue, DatabaseProperty, DatabaseRow } from "../../reuse/database";
import { BULK_ROWS_MAX, bulkColumns } from "../../reuse/manyRows";
import type { DatabaseModel, DatabaseSelection, ViewInfo } from "../model";
import { editsSomeRows, rightsBeside } from "../model/rights";

const ValueSheet = lazy(async () => ({ default: (await import("./ValueSheet")).ValueSheet }));

/** So many rows that were refused are named here; "Changes not sent" names more, and says why. */
const NAMED = 3;

/** The columns whose value this person can give to many rows. */
export const columnsForMany = (schema: ViewInfo["schema"]) =>
  editsSomeRows(schema) ? bulkColumns({ properties: schema.properties, limits: rightsBeside(schema)?.limits }) : { own: [], others: [] };

type Props = {
  model: DatabaseModel;
  selection: DatabaseSelection;
  info: ViewInfo;
  rows: readonly DatabaseRow[];
  /** How many can be selected. */
  count: number;
  selectAll: () => void;
  end: () => void;
  send: () => void;
  inset: number;
};

/** What can be done with the selected rows, below the view: a value for all of them. */
export function SelectionBar({ model, selection, info, rows, count, selectAll, end, send, inset }: Props) {
  const { scheme, t } = useAccountPresentation();
  const [chosen, setChosen] = useState<DatabaseProperty>();
  const [done, setDone] = useState<{ id: string; rows: readonly DatabaseRow[]; text: string; answered?: boolean }>();
  const { own, others } = columnsForMany(info.schema);
  const none = !rows.length;
  const secondary = { color: colors.labelSecondary[scheme] };
  const ids = rows.map(({ id }) => id).join();
  // Said until other rows are selected.
  const said = done && done.rows.map(({ id }) => id).join() === ids ? done.text : undefined;
  const note = none ? t("mobileDatabase.selectHint") : (said ?? (rows.length >= BULK_ROWS_MAX ? t("mobileDatabase.selectMost", { count: BULK_ROWS_MAX }) : undefined));
  // The server may refuse some of them, now or once it can be reached.
  useEffect(() => {
    if (!done || done.answered) return;
    let over = false;
    const look = async () => {
      const left = await model.readLeftRows(done.id).catch(() => undefined);
      const count = left ? left.refused.length + left.missing : 0;
      if (!left || !count || over) return;
      over = true;
      const names = done.rows.filter(({ id }) => left.refused.includes(id)).slice(0, NAMED);
      const others = count - names.length;
      const text = [
        t("bulk.refused", { count }),
        names.map(({ title }) => title.trim() || t("common.untitled")).join(", "),
        others > 0 && (names.length ? t("bulk.more", { count: others }) : t("bulk.notFound")),
      ]
        .filter(Boolean)
        .join(" ");
      setDone((now) => (now === done ? { ...done, text, answered: true } : now));
      AccessibilityInfo.announceForAccessibility(text);
    };
    const stop = model.subscribeColumns(() => void look());
    void look();
    return () => {
      over = true;
      stop();
    };
  }, [model, done, t]);
  async function apply(prop: DatabaseProperty, value: CellValue) {
    const changed = await model.setManyCells(
      selection,
      rows.map(({ id }) => id),
      { [prop.id]: value },
    );
    send();
    const text = t("bulk.changed", { count: changed.rows });
    setDone({ id: changed.id, rows, text });
    setChosen(undefined);
    AccessibilityInfo.announceForAccessibility(text);
  }
  return (
    <View
      accessibilityLabel={t("bulk.label")}
      style={[styles.bar, { paddingHorizontal: inset, borderColor: colors.separator[scheme], backgroundColor: colors.background[scheme] }]}
    >
      <View style={styles.line}>
        <Text style={[styles.count, { color: colors.labelPrimary[scheme] }]}>{t("table.selected", { count: rows.length })}</Text>
        {count > rows.length && (
          <PageAction scheme={scheme} label={t("bulk.all", { count })} title={t("bulk.all", { count })} onPress={selectAll} />
        )}
        {own.map((prop) => (
          <PageAction key={prop.id} scheme={scheme} label={prop.name} title={prop.name} disabled={none} onPress={() => setChosen(prop)} />
        ))}
        {others.length > 0 && !none && (
          <PageMenu
            scheme={scheme}
            label={t("bulk.other")}
            title={t("bulk.other")}
            symbol="chevron.down"
            menu={JSON.stringify(others.map(({ id, name }) => ({ id, title: name })))}
            onPick={(id) => setChosen(others.find((prop) => prop.id === id))}
          />
        )}
        <View style={styles.end}>
          <PageAction scheme={scheme} label={t("links.done")} title={t("links.done")} selected onPress={end} />
        </View>
      </View>
      {note && <Text style={[styles.note, secondary]}>{note}</Text>}
      {chosen && !none && (
        <Suspense fallback={null}>
          <ValueSheet key={chosen.id} {...{ model, selection, info, rows }} prop={chosen} apply={(value) => apply(chosen, value)} close={() => setChosen(undefined)} />
        </Suspense>
      )}
    </View>
  );
}

const styles = StyleSheet.create({
  bar: { borderTopWidth: StyleSheet.hairlineWidth, paddingVertical: space[1] },
  line: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space[1], minHeight: hitTarget.min },
  count: { fontSize: typography.contentBody.size, fontVariant: ["tabular-nums"], paddingRight: space[2] },
  end: { marginLeft: "auto" },
  note: { fontSize: typography.cardMeta.size, paddingBottom: space[1] },
});
