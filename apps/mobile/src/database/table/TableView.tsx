import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState, type ComponentRef, type ReactNode } from "react";
import { AccessibilityInfo, Alert, Animated, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { formatCalc } from "../../reuse/database";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { colors, hitTarget, space, typography } from "../../design/tokens";
import { Cell, CellEditor, type CellEditorHandle } from "../cells";
import { cellFormat, cellValue, cellWriteReason, writeReason, type CellFormat } from "../cells/core/value";
import { propertyPlugin } from "../../plugins/registry";
import { ratingGridAction } from "../../plugins/rating/keyboard";
import { ratingEdits } from "../../plugins/rating/save";
import { usePluginCatalog } from "../../plugins/usePluginCatalog";
import type { ViewInfo } from "../model";
import { rowMenu, type RowActions } from "../rowActions";
import { tableColumns } from "./columns";
import { DatabaseKeys, type GridKeysHandle } from "./DatabaseKeys";
import { nextCell, type GridKey, type GridPosition } from "./keyboard";
import { RecyclingRows } from "./RecyclingRows";
import type { makeLayout, Range, WindowRow } from "./window";

export type RendererProps = {
  info: ViewInfo;
  source: ReturnType<typeof makeLayout>;
  rows: ReadonlyMap<number, WindowRow>;
  range: Range;
  onRange: (range: Range, anchorIndex?: number) => void;
  anchor?: { from: number; to: number };
  groupFold: (key: string, folded: boolean) => void;
  subItemFold: (id: string) => void;
  subItemFolded: ReadonlySet<string>;
  rowActions: RowActions;
  scale: number;
};
type Focus = GridPosition & { rowId?: string };
type Editing = { rowId: string; propertyId: string };
type Columns = ReturnType<typeof tableColumns>;
type Column = Columns[number];

export function TableView({ info, source, rows, range, anchor, onRange, groupFold, subItemFold, subItemFolded, rowActions, scale }: RendererProps) {
  const { scheme, t, locale, dateOrder } = useAccountPresentation();
  const plugins = usePluginCatalog();
  const [width, setWidth] = useState(375);
  const [height, setHeight] = useState(0);
  const [horizontalBand, setHorizontalBand] = useState(0);
  const [focus, setFocus] = useState<Focus>();
  const [editing, setEditing] = useState<Editing>();
  const [adjusting, setAdjusting] = useState<Editing & { edit: ReturnType<typeof ratingEdits> }>();
  const [horizontal] = useState(() => new Animated.Value(0));
  const offsetX = useRef(0);
  const offsetY = useRef(0);
  const horizontalScroll = useRef<ComponentRef<typeof ScrollView>>(null);
  const verticalScroll = useRef<ComponentRef<typeof ScrollView>>(null);
  const keys = useRef<GridKeysHandle>(null);
  const editor = useRef<CellEditorHandle>(null);
  const rowHeight = Math.max(hitTarget.min, Math.ceil(typography.contentBody.size * scale * (scale >= 1.6 ? 2.35 : 1.45) + space[3]));
  const columns = useMemo(
    () => tableColumns(info.schema.properties, info.view?.config.columns, width, scale),
    [info.schema.properties, info.view?.config.columns, width, scale],
  );
  const last = columns.at(-1);
  const tableWidth = Math.max(width, last ? last.x + last.width : 0);
  const pinnedWidth = columns[0]?.pinned ? columns[0].width : 0;
  const visible = useMemo(
    () => columns.filter((column) => column.pinned || (column.x < horizontalBand * 96 + width + 192 && column.x + column.width > horizontalBand * 96 - 96)),
    [columns, horizontalBand, width],
  );
  const borderColor = colors.separator[scheme];
  const background = colors.background[scheme];
  const renderColumns = (render: (column: Column) => ReactNode, fill: string = background) =>
    visible.map((column) => (
      <Animated.View
        key={column.prop.id}
        style={[
          styles.column,
          {
            left: column.x,
            width: column.width,
            borderColor,
            backgroundColor: fill,
            ...(column.pinned ? { zIndex: 2, transform: [{ translateX: horizontal }] } : {}),
          },
        ]}
      >
        {render(column)}
      </Animated.View>
    ));
  const onHorizontal = Animated.event([{ nativeEvent: { contentOffset: { x: horizontal } } }], {
    useNativeDriver: true,
    listener: (event: { nativeEvent: { contentOffset: { x: number } } }) => {
      offsetX.current = Math.max(0, event.nativeEvent.contentOffset.x);
      setHorizontalBand(Math.floor(offsetX.current / 96));
    },
  });

  function begin(position: GridPosition, item: WindowRow, column: Column) {
    setFocus({ ...position, rowId: item.row.row.id });
    const row = item.row;
    const { prop } = column;
    const value = cellValue(row, prop);
    const mark = row.marks[prop.id];
    const rating = propertyPlugin(prop, plugins);
    const canEdit = rowActions.canEdit(row.row.id);
    const reason =
      rating?.cell?.kind === "rating" && rating.enabled === true && !mark ? writeReason(info, canEdit) : cellWriteReason(info, canEdit, prop, value, mark);
    if (reason) {
      AccessibilityInfo.announceForAccessibility(t(reason));
      return;
    }
    if (rating?.cell?.kind === "rating") return;
    if (prop.type === "checkbox") {
      void rowActions.commit(row.row.id, prop, value !== true).catch(() => Alert.alert(t("mobileSidebar.editFailed")));
      return;
    }
    setEditing({ rowId: row.row.id, propertyId: column.prop.id });
  }

  function select(position: GridPosition) {
    setAdjusting(undefined);
    const rowId = rows.get(position.slot)?.row.row.id;
    setFocus({ ...position, rowId });
    const column = columns[position.column];
    if (column && !column.pinned) {
      const currentX = offsetX.current;
      const x =
        column.x < currentX + pinnedWidth
          ? column.x - pinnedWidth
          : column.x + column.width > currentX + width
            ? Math.min(column.x - pinnedWidth, column.x + column.width - width)
            : currentX;
      if (x !== currentX) horizontalScroll.current?.scrollTo({ x, animated: false });
    }
    const currentY = offsetY.current;
    const top = position.slot * rowHeight;
    if (top < currentY || top + rowHeight > currentY + height) {
      verticalScroll.current?.scrollTo({ y: Math.max(0, top < currentY ? top : top + rowHeight - height), animated: false });
    }
  }

  function stopEditing() {
    setEditing((current) => (current === editing ? undefined : current));
  }

  const wasEditing = useRef(false);
  useLayoutEffect(() => {
    const finished = wasEditing.current && !editing;
    wasEditing.current = !!editing;
    if (!finished) return;
    const frame = requestAnimationFrame(() => {
      void keys.current?.activateGrid().catch(() => undefined);
    });
    return () => cancelAnimationFrame(frame);
  }, [editing]);

  function onKey(key: GridKey) {
    if (key === "escape") {
      if (adjusting) {
        setAdjusting(undefined);
      } else if (editing) {
        if (editor.current) editor.current.cancel();
        stopEditing();
      } else setFocus(undefined);
      return;
    }
    const first = [...rows.keys()].sort((a, b) => a - b)[0];
    const currentSlot = focus?.rowId === undefined ? focus?.slot : [...rows].find(([, item]) => item.row.row.id === focus.rowId)?.[0];
    const current =
      currentSlot === undefined ? (first === undefined ? undefined : { slot: first, column: 0 }) : { slot: currentSlot, column: focus?.column ?? 0 };
    if (!current) return;
    if (!focus) {
      select(current);
      if (key !== "return") return;
    }
    if (editing) {
      if (key !== "return" && key !== "tab" && key !== "backtab") return;
      void editor.current?.submit().then((saved) => {
        if (!saved) return;
        stopEditing();
        select(nextCell(current, key, source.count, columns.length, source.slotAt));
      });
    } else {
      const item = rows.get(current.slot);
      const column = columns[current.column];
      if (item && column) {
        const { prop } = column;
        const row = item.row;
        const rowId = row.row.id;
        const active = adjusting?.rowId === rowId && adjusting.propertyId === prop.id ? adjusting : undefined;
        const action = ratingGridAction(key, !!active, prop, plugins, !writeReason(info, rowActions.canEdit(rowId)), !!row.marks[prop.id]);
        if (action === "enter") {
          setAdjusting({ rowId, propertyId: prop.id, edit: ratingEdits() });
          AccessibilityInfo.announceForAccessibility(t("mobilePlugins.ratingAdjust"));
          return;
        }
        if (action === "exit") {
          setAdjusting(undefined);
          return;
        }
        if (active && typeof action === "number") {
          void active.edit(cellValue(row, prop), { step: action }, (value, expected) => rowActions.commit(rowId, prop, value, expected), t);
          return;
        }
        if (key === "return") {
          setAdjusting(undefined);
          begin(current, item, column);
          return;
        }
      }
      select(nextCell(current, key, source.count, columns.length, source.slotAt));
    }
  }

  const handleCell = useRef<(index: number, item: WindowRow, column: Column, editable: boolean) => void>(() => undefined);
  const activateCell = useCallback((index: number, item: WindowRow, column: Column, editable: boolean) => {
    handleCell.current(index, item, column, editable);
  }, []);
  useLayoutEffect(() => {
    handleCell.current = (index, item, column, editable) => {
      const position = { slot: index, column: column.index };
      const selected = focus?.column === column.index && (focus.rowId === undefined ? focus.slot === index : focus.rowId === item.row.row.id);
      if (editable && selected && column.prop.type !== "checkbox") {
        begin(position, item, column);
        return;
      }
      select(position);
      void keys.current?.activateGrid().catch(() => undefined);
      if (editable && column.prop.type === "checkbox") begin(position, item, column);
    };
  });

  const formats = useMemo(() => new WeakMap<WindowRow, CellFormat>(), [locale, dateOrder, info.rollupTargets]);

  function renderRow(index: number, item: WindowRow, group?: string) {
    const row = item.row;
    const id = row.row.id;
    const menu = rowMenu(t, info, row, rowActions, group);
    let format = formats.get(item);
    if (!format) {
      format = cellFormat(locale, dateOrder, { people: item.people, related: item.related, rollupTargets: info.rollupTargets });
      formats.set(item, format);
    }
    return renderColumns((column) => {
      const { prop } = column;
      const mark = row.marks[prop.id];
      const value = cellValue(row, prop);
      const reason = cellWriteReason(info, rowActions.canEdit(id), prop, value, mark);
      const selected = focus?.column === column.index && (focus.rowId === undefined ? focus.slot === index : focus.rowId === id);
      const isEditing = !reason && editing?.rowId === id && editing.propertyId === prop.id;
      return (
        <View style={[styles.rowContent, column.pinned && { paddingLeft: Math.min(row.depth, 3) * space[2] }]}>
          {column.pinned && row.childCount > 0 && (
            <Pressable
              accessibilityRole="button"
              accessibilityLabel={t(subItemFolded.has(id) ? "mobileDatabase.expandSubItems" : "mobileDatabase.collapseSubItems")}
              accessibilityState={{ expanded: !subItemFolded.has(id) }}
              onPress={() => subItemFold(id)}
              style={styles.disclosure}
            >
              <Text allowFontScaling={false} style={{ color: colors.labelSecondary[scheme] }}>
                {subItemFolded.has(id) ? "▸" : "▾"}
              </Text>
            </Pressable>
          )}
          {isEditing ? (
            <CellEditor
              key={id + ":" + prop.id}
              prop={prop}
              value={value}
              format={format}
              rowId={id}
              rowTitle={row.row.title}
              editorRef={editor}
              retainDraft={rowActions.retainDraft}
              draftSlot={rowActions.draft?.(id, prop.id)}
              commit={(next, relatedRows) => rowActions.commit(id, prop, next, undefined, relatedRows)}
              cancel={() => setEditing((current) => (current === editing ? undefined : current))}
              returnKey={() => onKey("return")}
              tabKey={onKey}
            />
          ) : (
            <TableCell
              index={index}
              item={item}
              column={column}
              selected={selected}
              reason={reason}
              format={format!}
              lines={scale >= 1.6 ? 2 : 1}
              info={info}
              rowActions={rowActions}
              group={group}
              activate={activateCell}
            />
          )}
          {column.pinned && !isEditing && (
            <Pressable accessibilityRole="button" accessibilityLabel={t("mobileDatabase.rowActions")} onPress={menu.show} style={styles.disclosure}>
              <Text allowFontScaling={false} style={{ color: colors.labelSecondary[scheme] }}>
                ⋯
              </Text>
            </Pressable>
          )}
        </View>
      );
    });
  }

  return (
    <DatabaseKeys
      style={styles.flex}
      ref={keys}
      editing={!!editing}
      onGridKey={({ nativeEvent }) => onKey(nativeEvent.key)}
      onLayout={({ nativeEvent }) => {
        setWidth(nativeEvent.layout.width);
        setHeight(Math.max(0, nativeEvent.layout.height - rowHeight));
      }}
    >
      <Animated.ScrollView
        ref={horizontalScroll}
        horizontal
        bounces={false}
        onScroll={onHorizontal}
        scrollEventThrottle={16}
        keyboardShouldPersistTaps="handled"
        style={styles.flex}
      >
        <View style={[styles.flex, { width: tableWidth }]}>
          <View style={{ height: rowHeight }}>
            {renderColumns(
              ({ prop }) => (
                <Text accessibilityRole="header" numberOfLines={1} style={[styles.header, { color: colors.labelSecondary[scheme] }]}>
                  {prop.name}
                </Text>
              ),
              colors.fillSecondary[scheme],
            )}
          </View>
          <RecyclingRows
            source={source}
            rows={rows}
            range={range}
            anchor={anchor}
            editingRowId={editing?.rowId}
            rowHeight={rowHeight}
            width={tableWidth}
            scrollRef={verticalScroll}
            onRange={onRange}
            onOffset={(y) => {
              offsetY.current = y;
            }}
            render={(index, slot, item) => {
              if (slot.kind === "group")
                return (
                  <Animated.View style={{ width, transform: [{ translateX: horizontal }], backgroundColor: colors.fillSecondary[scheme] }}>
                    <Pressable
                      accessibilityRole="button"
                      accessibilityState={{ expanded: !slot.folded }}
                      accessibilityLabel={t("table.group", { name: slot.group.label })}
                      onPress={() => groupFold(slot.group.key, !slot.folded)}
                      style={[styles.rowContent, { height: rowHeight, paddingHorizontal: space[2] }]}
                    >
                      <Text numberOfLines={1} style={{ color: colors.labelPrimary[scheme] }}>
                        {slot.folded ? "▸" : "▾"} {slot.group.label} · {slot.group.count}
                      </Text>
                    </Pressable>
                  </Animated.View>
                );
              if (slot.kind === "summary") {
                const format = cellFormat(locale, dateOrder, { people: {}, related: {}, rollupTargets: info.rollupTargets });
                return renderColumns(({ prop, pinned }) => {
                  const summary = (slot.group === undefined ? info.summaries : info.groupSummaries?.[slot.group])?.[prop.id];
                  const fn = info.view?.config.calculations?.[prop.id];
                  const value = summary?.value ? formatCalc(summary.value, info.rollupTargets[prop.id] ?? prop, format) : "—";
                  const text = fn && summary ? t(`calc.short.${fn}`) + " " + value : pinned ? t("table.calculations") : "";
                  return (
                    <Text
                      numberOfLines={1}
                      style={[styles.header, { color: colors.labelSecondary[scheme] }]}
                      accessibilityLabel={summary?.partial ? t("mobileDatabase.partial") + ", " + text : undefined}
                    >
                      {summary?.partial ? "≈ " : ""}
                      {text}
                    </Text>
                  );
                }, colors.fillSecondary[scheme]);
              }
              return item ? renderRow(index, item, slot.group) : null;
            }}
          />
        </View>
      </Animated.ScrollView>
    </DatabaseKeys>
  );
}

const TableCell = memo(function TableCell({
  index,
  item,
  column,
  format,
  selected,
  reason,
  info,
  rowActions,
  group,
  lines,
  activate,
}: {
  index: number;
  item: WindowRow;
  column: Column;
  format: CellFormat;
  selected: boolean;
  reason: ReturnType<typeof cellWriteReason>;
  info: ViewInfo;
  rowActions: RowActions;
  group?: string;
  lines: 1 | 2;
  activate: (index: number, item: WindowRow, column: Column, editable: boolean) => void;
}) {
  const { t } = useAccountPresentation();
  const prop = column.prop;
  const { row } = item;
  const menu = rowMenu(t, info, row, rowActions, group);
  const press = () => activate(index, item, column, !reason);
  return (
    <Cell
      rowId={row.row.id}
      prop={prop}
      value={cellValue(row, prop)}
      rowTitle={row.row.title}
      format={format}
      mark={row.marks[prop.id]}
      selected={selected}
      reason={reason}
      writeReason={writeReason(info, rowActions.canEdit(row.row.id))}
      commit={(next, expected) => rowActions.commit(row.row.id, prop, next, expected)}
      lines={lines}
      onFocus={press}
      onEdit={reason ? undefined : press}
      rowActions={menu.actions}
      onMenu={menu.show}
    />
  );
});

const styles = StyleSheet.create({
  flex: { flex: 1 },
  column: {
    position: "absolute",
    top: 0,
    bottom: 0,
    borderRightWidth: StyleSheet.hairlineWidth,
    borderBottomWidth: StyleSheet.hairlineWidth,
    justifyContent: "center",
  },
  header: { paddingHorizontal: space[2], fontSize: typography.contentBody.size, fontWeight: "600" },
  rowContent: { flex: 1, flexDirection: "row", alignItems: "stretch" },
  disclosure: { width: 28, alignItems: "center", justifyContent: "center" },
});
