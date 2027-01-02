import { memo, useCallback, useLayoutEffect, useMemo, useRef, useState, type ComponentRef, type ReactNode } from "react";
import { AccessibilityInfo, Alert, Animated, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { formatCalc, type ViewConfig } from "../../reuse/database";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { PageMenu } from "../../design/PageAction";
import { NativePopoverAnchor } from "../../../modules/popover";
import { NativeShellSymbol } from "../../../modules/shell";
import { colors, hitTarget, space, typography, withAlpha } from "../../design/tokens";
import { Cell, CellEditor, type CellEditorHandle } from "../cells";
import { cellFormat, cellKey, cellValue, cellWriteReason, writeReason, type CellFormat } from "../cells/core/value";
import { propertyPlugin } from "../../plugins/registry";
import { ratingGridAction } from "../../plugins/rating/keyboard";
import { ratingEdits } from "../../plugins/rating/save";
import { usePluginCatalog } from "../../plugins/usePluginCatalog";
import { GroupLabel } from "../GroupLabel";
import { HoldLive } from "../HoldLive";
import type { ViewInfo } from "../model";
import { useRowDrag } from "../drag/useRowDrag";
import { sortedBy, stepsFor } from "../ordering";
import { OrderNote } from "../OrderNote";
import { BlockedMark } from "../links/BlockedMark";
import { blockedNote } from "../links/kinds";
import { rowMenu, type RowActions } from "../rowActions";
import { databaseRowHeight, minimumTitleWidth, tableColumns } from "./columns";
import { DatabaseKeys, type GridKeysHandle } from "./DatabaseKeys";
import { nextCell, type GridKey, type GridPosition } from "./keyboard";
import { RecyclingRows } from "./RecyclingRows";
import { failureText } from "../refusals";
import { SelectCover } from "../manyRows/SelectCover";
import type { Selecting } from "../manyRows/selection";
import type { Anchor, makeLayout, Range, WindowRow } from "./window";

export type RendererProps = {
  info: ViewInfo;
  source: ReturnType<typeof makeLayout>;
  rows: ReadonlyMap<number, WindowRow>;
  range: Range;
  onRange: (range: Range, anchorIndex?: number) => void;
  anchor?: Anchor;
  groupFold: (key: string, folded: boolean) => void;
  subItemFold: (id: string) => void;
  subItemFolded: ReadonlySet<string>;
  rowActions: RowActions;
  scale: number;
  /** Opens the editor for a column. Only a table has headers to open it from. */
  editColumn?: (propertyId: string) => void;
  /** Saves view settings ("Order by hand"); absent when this person can't change the view. */
  configure?: (patch: ViewConfig) => Promise<void>;
  /** While rows are being selected: nothing in a row can be used then. */
  selecting?: Selecting;
};
type Focus = GridPosition & { rowId?: string };
type Editing = { rowId: string; propertyId: string };
type Columns = ReturnType<typeof tableColumns>;
type Column = Columns[number];

export function TableView({
  info,
  source,
  rows,
  range,
  anchor,
  onRange,
  groupFold,
  subItemFold,
  subItemFolded,
  rowActions,
  scale,
  editColumn,
  configure,
  selecting,
}: RendererProps) {
  const { scheme, t, locale, dateOrder } = useAccountPresentation();
  const plugins = usePluginCatalog();
  const [width, setWidth] = useState(375);
  const [height, setHeight] = useState(0);
  const [horizontalBand, setHorizontalBand] = useState(0);
  const [focus, setFocus] = useState<Focus>();
  // Touch acts on the first tap. The selected-cell highlight belongs to hardware keyboard navigation only.
  const [keyboardFocus, setKeyboardFocus] = useState(false);
  const [edited, setEditing] = useState<Editing>();
  /** What is being typed waits while rows are selected. */
  const editing = selecting ? undefined : edited;
  const [adjusting, setAdjusting] = useState<Editing & { edit: ReturnType<typeof ratingEdits> }>();
  const [horizontal] = useState(() => new Animated.Value(0));
  const [scrolledX, setScrolledX] = useState(false);
  const [atEnd, setAtEnd] = useState(false);
  const offsetX = useRef(0);
  const offsetY = useRef(0);
  const horizontalScroll = useRef<ComponentRef<typeof ScrollView>>(null);
  const verticalScroll = useRef<ComponentRef<typeof ScrollView>>(null);
  const keys = useRef<GridKeysHandle>(null);
  const editor = useRef<CellEditorHandle>(null);
  const rowHeight = databaseRowHeight(scale);
  const columns = useMemo(
    () => tableColumns(info.schema.properties, info.view?.config.columns, width, scale),
    [info.schema.properties, info.view?.config.columns, width, scale],
  );
  const groupBy = info.schema.properties.find((prop) => prop.id === info.view?.config.groupBy);
  const last = columns.at(-1);
  const tableWidth = Math.max(width, last ? last.x + last.width : 0);
  const drag = useRowDrag({
    info,
    source,
    rows,
    rowActions,
    rowHeight,
    top: rowHeight,
    size: { width, height },
    offset: offsetY,
    scroll: verticalScroll,
    table: true,
  });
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
      setScrolledX(offsetX.current > 0);
      setAtEnd(offsetX.current + width >= tableWidth - 1);
    },
  });

  function begin(position: GridPosition, item: WindowRow, column: Column) {
    setFocus({ ...position, rowId: item.row.row.id });
    const row = item.row;
    const { prop } = column;
    const value = cellValue(row, prop);
    const mark = row.marks[prop.id];
    const rating = propertyPlugin(prop, plugins);
    const canEdit = rowActions.canEdit(row.row);
    const reason =
      rating?.cell?.kind === "rating" && rating.enabled === true && !mark ? writeReason(info, canEdit) : cellWriteReason(info, canEdit, prop, value, mark);
    if (reason) {
      AccessibilityInfo.announceForAccessibility(t(reason));
      return;
    }
    if (rating?.cell?.kind === "rating") return;
    if (prop.type === "checkbox") {
      void rowActions.commit(row.row.id, prop, value !== true).catch((error: unknown) => Alert.alert(failureText(error, t)));
      return;
    }
    setEditing({ rowId: row.row.id, propertyId: column.prop.id });
  }

  /** Moves the focus to a cell and scrolls it into view. Returns whether the table scrolled sideways. */
  function select(position: GridPosition) {
    let scrolled = false;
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
      if (x !== currentX) {
        horizontalScroll.current?.scrollTo({ x, animated: false });
        scrolled = true;
      }
    }
    const currentY = offsetY.current;
    const top = position.slot * rowHeight;
    if (top < currentY || top + rowHeight > currentY + height) {
      verticalScroll.current?.scrollTo({ y: Math.max(0, top < currentY ? top : top + rowHeight - height), animated: false });
    }
    return scrolled;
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
    setKeyboardFocus(true);
    if (key === "escape") {
      if (adjusting) {
        setAdjusting(undefined);
      } else if (selecting) {
        selecting.end();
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
    if (key === "moveUp" || key === "moveDown") {
      const item = rows.get(current.slot);
      const slot = source.slotAt(current.slot);
      const step = key === "moveUp" ? "up" : "down";
      if (!focus) select(current);
      else if (!editing && item && slot?.kind === "row" && stepsFor(info, item.row).includes(step)) rowActions.step?.(item.row, step, slot.group);
      return;
    }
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
      if (selecting && key === "return") {
        const slot = source.slotAt(current.slot);
        if (item && slot?.kind === "row" && selects(item)) selecting.toggle({ id: item.row.row.id, group: slot.group });
        return;
      }
      if (item && column) {
        const { prop } = column;
        const row = item.row;
        const rowId = row.row.id;
        const active = adjusting?.rowId === rowId && adjusting.propertyId === prop.id ? adjusting : undefined;
        const action = ratingGridAction(key, !!active, prop, plugins, !writeReason(info, rowActions.canEdit(row.row)), !!row.marks[prop.id]);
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

  const selects = ({ row }: WindowRow) => !row.context && rowActions.canEdit(row.row);

  const handleCell = useRef<(index: number, item: WindowRow, column: Column, editable: boolean) => void>(() => undefined);
  const activateCell = useCallback((index: number, item: WindowRow, column: Column, editable: boolean) => {
    handleCell.current(index, item, column, editable);
  }, []);
  useLayoutEffect(() => {
    handleCell.current = (index, item, column, _editable) => {
      const position = { slot: index, column: column.index };
      setKeyboardFocus(false);
      const scrolled = select(position);
      // A tap acts, as in iPadOS lists and on the web: the title opens the row, any other cell edits.
      if (column.prop.type === "title") {
        rowActions.open(item.row.row.id);
        return;
      }
      // The editing row mounts afresh; let the sticky title column take the new scroll offset first.
      if (scrolled) requestAnimationFrame(() => begin(position, item, column));
      else begin(position, item, column);
    };
  });

  const formats = useMemo(() => new WeakMap<WindowRow, CellFormat>(), [locale, dateOrder, info.rollupTargets]);

  function renderRow(index: number, item: WindowRow, group?: string) {
    const row = item.row;
    const id = row.row.id;
    const titleProp = info.schema.properties.find((prop) => prop.type === "title");
    const titleEditable = !!titleProp && !cellWriteReason(info, rowActions.canEdit(row.row), titleProp, row.row.title, row.marks[titleProp.id]);
    const menu = rowMenu(
      t,
      info,
      row,
      rowActions,
      group,
      titleEditable && titleProp ? { label: t("common.rename"), run: () => setEditing({ rowId: id, propertyId: titleProp.id }) } : undefined,
    );
    let format = formats.get(item);
    if (!format) {
      format = cellFormat(locale, dateOrder, { people: item.people, related: item.related, rollupTargets: info.rollupTargets });
      formats.set(item, format);
    }
    return renderColumns((column) => {
      const { prop } = column;
      const mark = row.marks[prop.id];
      const value = cellValue(row, prop);
      const reason = cellWriteReason(info, rowActions.canEdit(row.row), prop, value, mark);
      const selected = keyboardFocus && focus?.column === column.index && (focus.rowId === undefined ? focus.slot === index : focus.rowId === id);
      const isEditing = !reason && editing?.rowId === id && editing.propertyId === prop.id;
      const cell = (
        <TableCell
          index={index}
          item={item}
          column={column}
          selected={selected && !isEditing}
          reason={reason}
          format={format!}
          lines={scale >= 1.6 ? 2 : 1}
          info={info}
          rowActions={rowActions}
          group={group}
          activate={activateCell}
        />
      );
      return (
        <View style={[styles.rowContent, column.pinned && { paddingLeft: Math.min(row.depth * space[2], space[6], column.width - minimumTitleWidth) }]}>
          {selecting ? column.index === 0 && <View style={styles.check} /> : column.pinned && drag.grip(item, index, group)}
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
          {isEditing && <HoldLive />}
          {prop.type === "title" && row.blockers && (
            <View accessibilityElementsHidden style={styles.mark}>
              <BlockedMark row={row} />
            </View>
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
              commit={(next, ...rest) => rowActions.commit(id, prop, next, undefined, ...rest)}
              cancel={() => setEditing((current) => (current === editing ? undefined : current))}
              returnKey={() => onKey("return")}
              tabKey={onKey}
              createOption={rowActions.createOption?.(prop)}
              offers={{ properties: info.schema.properties, values: row.row.values }}
              display={cell}
            />
          ) : column.pinned ? (
            <NativePopoverAnchor style={styles.anchor} open={false} menu={menu.menu} onMenuAction={({ nativeEvent }) => menu.run(nativeEvent.id)}>
              {cell}
            </NativePopoverAnchor>
          ) : (
            cell
          )}
          {/* DB-8: the long-press menu also works. Pointer hover events are off in React Native on iOS, so the button always shows. */}
          {column.pinned && !isEditing && !selecting && (
            <PageMenu
              scheme={scheme}
              label={t("mobileDatabase.rowActions") + ", " + (row.row.title || t("common.untitled"))}
              symbol="ellipsis"
              menu={menu.menu}
              onPick={menu.run}
            />
          )}
        </View>
      );
    });
  }

  return (
    <View style={styles.flex}>
      {!writeReason(info) && <OrderNote sorts={sortedBy(info)} configure={configure} />}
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
        <View style={styles.flex} {...drag.handlers} collapsable={false}>
          <Animated.ScrollView
            ref={horizontalScroll}
            horizontal
            scrollEnabled={!drag.dragging}
            bounces={false}
            onScroll={onHorizontal}
            scrollEventThrottle={16}
            keyboardShouldPersistTaps="handled"
            style={styles.flex}
          >
            <View style={[styles.flex, { width: tableWidth }]}>
              <View style={{ height: rowHeight }}>
                {renderColumns(({ prop }) => {
                  const name = (
                    <Text accessibilityRole="header" numberOfLines={1} style={[styles.header, { color: colors.labelSecondary[scheme] }]}>
                      {prop.name}
                    </Text>
                  );
                  if (!editColumn) return name;
                  return (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={prop.name}
                      onPress={() => {
                        stopEditing();
                        editColumn(prop.id);
                      }}
                      style={({ pressed }) => [styles.headerButton, pressed && { backgroundColor: colors.fillPressed[scheme] }]}
                    >
                      {name}
                    </Pressable>
                  );
                }, colors.fillSecondary[scheme])}
              </View>
              <RecyclingRows
                source={drag.source}
                rows={drag.rows}
                range={range}
                anchor={anchor}
                editingRowId={editing?.rowId}
                rowHeight={rowHeight}
                width={tableWidth}
                scrollRef={verticalScroll}
                scrollEnabled={!drag.dragging}
                held={drag.held}
                onRange={onRange}
                onOffset={(y) => {
                  offsetY.current = y;
                }}
                render={(index, slot, item) => {
                  if (slot.kind === "group") {
                    // The header must have its own height. As a flex: 1 child of this auto-height row it measured 0 pt,
                    // which left a blank row with no accessibility element.
                    return (
                      <Animated.View
                        style={[
                          styles.group,
                          { width, height: rowHeight, transform: [{ translateX: horizontal }], backgroundColor: colors.background[scheme], borderColor },
                        ]}
                      >
                        <Pressable
                          accessibilityRole="button"
                          accessibilityState={{ expanded: !slot.folded }}
                          accessibilityLabel={t("table.group", { name: slot.group.label }) + ", " + slot.group.count}
                          onPress={() => groupFold(slot.group.key, !slot.folded)}
                          style={styles.groupButton}
                        >
                          <NativeShellSymbol
                            name={slot.folded ? "chevron.right" : "chevron.down"}
                            color={colors.labelSecondary[scheme]}
                            style={styles.chevron}
                          />
                          <GroupLabel prop={groupBy} group={slot.group} style={styles.groupLabel} />
                          <Text style={[styles.groupCount, { color: colors.labelSecondary[scheme] }]}>{slot.group.count}</Text>
                        </Pressable>
                      </Animated.View>
                    );
                  }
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
                  if (!item) return null;
                  if (!selecting) return renderRow(index, item, slot.group);
                  const { id, title } = item.row.row;
                  return (
                    <SelectCover
                      selecting={selecting}
                      spot={{ id, group: slot.group }}
                      title={title}
                      disabled={!selects(item)}
                      style={styles.flex}
                      mark={columns[0]?.pinned && { transform: [{ translateX: horizontal }] }}
                    >
                      {renderRow(index, item, slot.group)}
                    </SelectCover>
                  );
                }}
              />
            </View>
          </Animated.ScrollView>
          {drag.overlay}
        </View>
        {/* DB-9: a shadow beside the sticky titles once the table scrolls, and a fade where more columns wait. */}
        {pinnedWidth > 0 && scrolledX && (
          <View
            pointerEvents="none"
            style={[styles.edge, { left: pinnedWidth, experimental_backgroundImage: `linear-gradient(to right, ${colors.scrim[scheme]}, transparent)` }]}
          />
        )}
        {tableWidth > width + 1 && !atEnd && (
          <View
            pointerEvents="none"
            style={[
              styles.edge,
              styles.fade,
              { right: 0, experimental_backgroundImage: `linear-gradient(to right, ${withAlpha(background, 0)}, ${background})` },
            ]}
          />
        )}
      </DatabaseKeys>
    </View>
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
  const opens = prop.type === "title";
  return (
    <Cell
      rowId={row.row.id}
      prop={prop}
      value={cellValue(row, prop)}
      shownKey={cellKey(row, prop)}
      rowTitle={row.row.title}
      format={format}
      mark={row.marks[prop.id]}
      selected={selected}
      reason={reason}
      writeReason={writeReason(info, rowActions.canEdit(row.row))}
      commit={(next, expected) => rowActions.commit(row.row.id, prop, next, expected)}
      lines={lines}
      onFocus={press}
      onEdit={reason && !opens ? undefined : press}
      opens={opens}
      note={opens ? blockedNote(row, t) : undefined}
      rowActions={menu.actions}
    />
  );
});

const styles = StyleSheet.create({
  edge: { position: "absolute", top: 0, bottom: 0, width: 6 },
  fade: { width: 28 },
  flex: { flex: 1 },
  column: {
    position: "absolute",
    top: 0,
    bottom: 0,
    borderRightWidth: StyleSheet.hairlineWidth,
    borderBottomWidth: StyleSheet.hairlineWidth,
    justifyContent: "center",
  },
  headerButton: { flex: 1, justifyContent: "center" },
  header: { paddingHorizontal: space[2], fontSize: typography.contentBody.size, fontWeight: "600" },
  rowContent: { flex: 1, flexDirection: "row", alignItems: "stretch" },
  check: { width: hitTarget.min },
  disclosure: { width: hitTarget.min, alignItems: "center", justifyContent: "center" },
  mark: { justifyContent: "center", paddingLeft: space[2] },
  anchor: { flex: 1, flexDirection: "row", alignItems: "stretch", minWidth: 0 },
  group: { flexDirection: "row", alignItems: "stretch", borderBottomWidth: StyleSheet.hairlineWidth },
  groupButton: { flex: 1, flexDirection: "row", alignItems: "center", gap: space[2], paddingHorizontal: space[2] },
  chevron: { width: 14, height: 14 },
  groupLabel: { flexShrink: 1, fontSize: typography.contentBody.size, fontWeight: "600" },
  groupCount: { fontSize: typography.contentBody.size, fontVariant: ["tabular-nums"] },
});
