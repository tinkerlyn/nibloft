import { useMemo, useRef, useState, type ComponentProps, type ComponentRef } from "react";
import { Alert, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { formatCalc } from "../../reuse/database";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { PageMenu } from "../../design/PageAction";
import { NativePopoverAnchor } from "../../../modules/popover";
import { colors, hitTarget, space, typography } from "../../design/tokens";
import { Cell, CellEditor, type CellEditorHandle } from "../cells";
import { cellFormat, cellKey, cellValue, cellWriteReason, writeReason } from "../cells/core/value";
import { useRowDrag } from "../drag/useRowDrag";
import { GroupLabel } from "../GroupLabel";
import { groupMenu } from "../groupMenu";
import { HoldLive } from "../HoldLive";
import { sortedBy } from "../ordering";
import { OrderNote } from "../OrderNote";
import { BlockedMark } from "../links/BlockedMark";
import { blockedNote } from "../links/kinds";
import { rowMenu } from "../rowActions";
import { databaseRowHeight, tableColumns } from "../table/columns";
import { RecyclingRows } from "../table/RecyclingRows";
import type { RendererProps } from "../table/TableView";
import { failureText } from "../refusals";
import { SelectCover } from "../manyRows/SelectCover";
import { advancedCells } from "../cells/advanced/registry";

export function ListView({ info, source, rows, range, anchor, onRange, groupFold, subItemFold, subItemFolded, rowActions, scale, configure, selecting }: RendererProps) {
  const { scheme, t, locale, dateOrder } = useAccountPresentation();
  const [{ width, height }, setSize] = useState({ width: 375, height: 0 });
  const offset = useRef(0);
  const scroll = useRef<ComponentRef<typeof ScrollView>>(null);
  const [edited, setEditing] = useState<{ rowId: string; propertyId: string }>();
  /** What is being typed waits while rows are selected. */
  const editing = selecting ? undefined : edited;
  const rowHeight = databaseRowHeight(scale);
  const properties = useMemo(
    () => tableColumns(info.schema.properties, info.view?.config.columns, width, scale).map(({ prop }) => prop),
    [info.schema.properties, info.view?.config.columns, width, scale],
  );
  const ink = { color: colors.labelPrimary[scheme] };
  const secondary = { color: colors.labelSecondary[scheme] };
  const borderColor = colors.separator[scheme];
  const drag = useRowDrag({ info, source, rows, rowActions, rowHeight, top: 0, size: { width, height }, offset, scroll, table: false });
  const groupBy = info.groups.length > 0 && info.schema.properties.find(({ id }) => id === info.view?.config.groupBy);

  return (
    <View style={styles.flex}>
      {!writeReason(info) && <OrderNote sorts={sortedBy(info)} configure={configure} />}
      <View style={styles.flex} {...drag.handlers} collapsable={false}>
      <View style={styles.flex} onLayout={({ nativeEvent }) => setSize({ width: nativeEvent.layout.width, height: nativeEvent.layout.height })}>
      <RecyclingRows
        scrollRef={scroll}
        onOffset={(y) => {
          offset.current = y;
        }}
        scrollEnabled={!drag.dragging}
        held={drag.held}
        source={drag.source}
        rows={drag.rows}
        range={range}
        anchor={anchor}
        editingRowId={editing?.rowId}
        rowHeight={rowHeight}
        width={width}
        onRange={onRange}
        render={(index, slot, item) => {
          if (slot.kind === "group")
            return (
              <Pressable
                accessibilityRole="button"
                accessibilityState={{ expanded: !slot.folded }}
                accessibilityLabel={t("table.group", { name: slot.group.label })}
                onPress={() => groupFold(slot.group.key, !slot.folded)}
                style={[styles.row, styles.group, { borderColor, backgroundColor: colors.fillSecondary[scheme] }]}
              >
                <Text style={[styles.caption, ink]}>{slot.folded ? "▸" : "▾"}</Text>
                <GroupLabel prop={groupBy || undefined} group={slot.group} style={styles.caption} />
                <Text style={[styles.caption, ink]}>· {slot.group.count}</Text>
              </Pressable>
            );
          if (slot.kind === "summary") {
            const format = cellFormat(locale, dateOrder, { people: {}, related: {}, rollupTargets: info.rollupTargets });
            return (
              <ScrollView horizontal contentContainerStyle={[styles.summary, { backgroundColor: colors.fillSecondary[scheme] }]}>
                {properties.map((prop) => {
                  const summary = info.summaries[prop.id];
                  const fn = info.view?.config.calculations?.[prop.id];
                  if (!summary || !fn) return null;
                  const value = summary.value ? formatCalc(summary.value, info.rollupTargets[prop.id] ?? prop, format) : "—";
                  return (
                    <Text key={prop.id} style={secondary} accessibilityHint={summary.partial ? t("mobileDatabase.partial") : undefined}>
                      {prop.name} {summary.partial ? "≈ " : ""}
                      {t(`calc.short.${fn}`)} {value}
                    </Text>
                  );
                })}
              </ScrollView>
            );
          }
          if (!item) return null;
          const row = item.row;
          const id = row.row.id;
          const title = row.row.title || t("common.untitled");
          const format = cellFormat(locale, dateOrder, { people: item.people, related: item.related, rollupTargets: info.rollupTargets });
          const titleProperty = properties.find((prop) => prop.type === "title");
          const titleEditing = editing?.rowId === id && editing.propertyId === titleProperty?.id;
          const canEdit = rowActions.canEdit(row.row);
          const titleReason = titleProperty && cellWriteReason(info, canEdit, titleProperty, row.row.title);
          const moveTo = groupBy && slot.group !== undefined ? groupMenu({ t, scheme, info, prop: groupBy, item, group: slot.group, rowActions }) : undefined;
          const menu = rowMenu(
            t,
            info,
            row,
            rowActions,
            slot.group,
            titleProperty && !titleReason
              ? {
                  label: t("common.rename"),
                  run: () => setEditing({ rowId: id, propertyId: titleProperty.id }),
                }
              : undefined,
            moveTo && { extra: [moveTo] },
          );
          const line = (
            <View style={[styles.row, { borderColor, paddingLeft: space[2] + Math.min(row.depth, 3) * space[2] }]}>
              {selecting ? <View style={styles.action} /> : drag.grip(item, index, slot.group)}
              {row.childCount > 0 && (
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ expanded: !subItemFolded.has(id) }}
                  accessibilityLabel={t(subItemFolded.has(id) ? "mobileDatabase.expandSubItems" : "mobileDatabase.collapseSubItems")}
                  style={styles.action}
                  onPress={() => subItemFold(id)}
                >
                  <Text allowFontScaling={false} style={secondary}>
                    {subItemFolded.has(id) ? "▸" : "▾"}
                  </Text>
                </Pressable>
              )}
              {titleEditing && titleProperty && !titleReason ? (
                <ListEditor
                  key={id + ":" + titleProperty.id}
                  prop={titleProperty}
                  value={row.row.title}
                  format={format}
                  rowTitle={row.row.title}
                  commit={(value) => rowActions.commit(id, titleProperty, value)}
                  retainDraft={rowActions.retainDraft}
                  draftSlot={rowActions.draft?.(id, titleProperty.id)}
                  done={() => setEditing((current) => (current === editing ? undefined : current))}
                />
              ) : (
                <NativePopoverAnchor style={styles.title} open={false} menu={menu.menu} onMenuAction={({ nativeEvent }) => menu.run(nativeEvent.id)}>
                  <Pressable
                    accessibilityRole="button"
                    accessibilityLabel={[t("table.openRow", { title }), blockedNote(row, t)].filter(Boolean).join(", ")}
                    accessibilityActions={menu.actions.map(({ label }, index) => ({ name: String(index), label }))}
                    onAccessibilityAction={({ nativeEvent }) => menu.actions[Number(nativeEvent.actionName)]?.run()}
                    onPress={() => rowActions.open(id)}
                    style={styles.titleButton}
                  >
                    <BlockedMark row={row} />
                    <Text numberOfLines={scale >= 1.6 ? 2 : 1} style={[styles.caption, styles.name, ink]}>
                      {title}
                    </Text>
                  </Pressable>
                </NativePopoverAnchor>
              )}
              <ScrollView horizontal keyboardShouldPersistTaps="handled" style={styles.properties} showsHorizontalScrollIndicator={false}>
                {properties
                  .filter((prop) => {
                    if (prop.type === "title") return false;
                    if (advancedCells.has(prop.type) || cellValue(row, prop) != null) return true;
                    if (prop.type === "plugin") return false;
                    return row.marks[prop.id] || (editing?.propertyId === prop.id && editing.rowId === id);
                  })
                  .map((prop) => {
                    const value = cellValue(row, prop);
                    const mark = row.marks[prop.id];
                    const reason = cellWriteReason(info, canEdit, prop, value, mark);
                    const cell = (
                      <Cell
                        rowId={id}
                        lines={scale >= 1.6 ? 2 : 1}
                        prop={prop}
                        value={value}
                        shownKey={cellKey(row, prop)}
                        format={format}
                        mark={mark}
                        reason={reason}
                        writeReason={writeReason(info, canEdit)}
                        commit={(next, expected) => rowActions.commit(id, prop, next, expected)}
                        rowTitle={row.row.title}
                        onEdit={
                          reason
                            ? undefined
                            : () => {
                                if (prop.type === "checkbox")
                                  void rowActions.commit(id, prop, value !== true).catch((error: unknown) => Alert.alert(failureText(error, t)));
                                else setEditing({ rowId: id, propertyId: prop.id });
                              }
                        }
                      />
                    );
                    return (
                      <View key={prop.id} style={[styles.property, { minWidth: Math.min(width * 0.38, 108 * scale), maxWidth: width * 0.55 }]}>
                        {editing?.rowId === id && editing.propertyId === prop.id && !reason ? (
                          <ListEditor
                            key={id + ":" + prop.id}
                            prop={prop}
                            value={value}
                            format={format}
                            rowId={id}
                            rowTitle={row.row.title}
                            commit={(next, ...rest) => rowActions.commit(id, prop, next, undefined, ...rest)}
                            retainDraft={rowActions.retainDraft}
                            draftSlot={rowActions.draft?.(id, prop.id)}
                            createOption={rowActions.createOption?.(prop)}
                            offers={{ properties: info.schema.properties, values: row.row.values }}
                            display={cell}
                            done={() => setEditing((current) => (current === editing ? undefined : current))}
                          />
                        ) : (
                          cell
                        )}
                      </View>
                    );
                  })}
              </ScrollView>
              {/* DB-8: the long-press menu on the title also works. Pointer hover events are off in React Native on iOS, so the button always shows. */}
              {!selecting && (
                <PageMenu
                  scheme={scheme}
                  label={t("mobileDatabase.rowActions") + ", " + title}
                  symbol="ellipsis"
                  menu={menu.menu}
                  onPick={menu.run}
                />
              )}
            </View>
          );
          if (!selecting) return line;
          return (
            <SelectCover selecting={selecting} spot={{ id, group: slot.group }} title={row.row.title} disabled={row.context || !canEdit} style={styles.flex}>
              {line}
            </SelectCover>
          );
        }}
      />
      </View>
      {drag.overlay}
      </View>
    </View>
  );
}

function ListEditor({ done, ...props }: Omit<ComponentProps<typeof CellEditor>, "cancel" | "editorRef" | "returnKey"> & { done: () => void }) {
  const editor = useRef<CellEditorHandle>(null);
  return (
    <>
      <HoldLive />
      <CellEditor
        {...props}
        editorRef={editor}
        cancel={done}
        returnKey={() => {
          void editor.current?.submit().then((ok) => {
            if (ok) done();
          });
        }}
      />
    </>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  row: { flex: 1, flexDirection: "row", alignItems: "stretch", borderBottomWidth: StyleSheet.hairlineWidth },
  group: { alignItems: "center", gap: space[1], paddingHorizontal: space[3] },
  title: { flex: 1, minWidth: 80 },
  titleButton: { flex: 1, flexDirection: "row", alignItems: "center", gap: space[1] },
  name: { flexShrink: 1 },
  caption: { fontSize: typography.contentBody.size },
  properties: { flex: 1 },
  property: { minHeight: "100%" },
  action: { width: hitTarget.min, alignItems: "center", justifyContent: "center" },
  summary: { paddingHorizontal: space[3], gap: space[3], alignItems: "center", flexGrow: 1 },
});
