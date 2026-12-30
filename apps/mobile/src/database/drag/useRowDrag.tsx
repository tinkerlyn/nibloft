import { useRef, useState, useSyncExternalStore, type ComponentRef, type RefObject } from "react";
import { AccessibilityInfo, Alert, Animated, Pressable, StyleSheet, Text, View, type GestureResponderEvent, type ScrollView } from "react-native";
import { NativeShellSymbol } from "../../../modules/shell";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { colors, radius, space, typography } from "../../design/tokens";
import { canMoveBetweenGroups } from "../../reuse/database";
import { edgeScroll } from "../board/layout";
import { cardStyles } from "../board/BoardCard";
import { cellValue, cellWriteReason, writeReason } from "../cells/core/value";
import type { ViewInfo } from "../model";
import { cardMoveWrites } from "../model/board";
import { canOrder, sortedBy } from "../ordering";
import { useSortedDrop } from "../OrderNote";
import { failureKey } from "../refusals";
import type { RowActions } from "../rowActions";
import { gripWidth } from "../table/columns";
import type { makeLayout, WindowRow } from "../table/window";
import { useMoved } from "./moved";
import { groupLines, movedTo, rowDropPlace, rowSpotAt, withRow, type RowSpot } from "./rowDrop";
import { Lifted, useDrag } from "./useDrag";

const ghostWidth = 280;

type Dragged = { item: WindowRow; slot: number; group?: string; title: string };
type Marks = { line?: number; area?: { top: number; height: number } };

class MarkStore {
  private marks: Marks = {};
  private listeners = new Set<() => void>();
  set(marks: Marks) {
    if (marks.line === this.marks.line && marks.area?.top === this.marks.area?.top && marks.area?.height === this.marks.area?.height) return;
    this.marks = marks;
    for (const listener of this.listeners) listener();
  }
  get = () => this.marks;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
}

function DropMarks({ store }: { store: MarkStore }) {
  const { scheme } = useAccountPresentation();
  const { line, area } = useSyncExternalStore(store.subscribe, store.get);
  return (
    <>
      {area && <View pointerEvents="none" style={[styles.area, { top: area.top, height: area.height, borderColor: colors.tint[scheme] }]} />}
      {line !== undefined && <View pointerEvents="none" style={[styles.line, { top: line - 1, backgroundColor: colors.tint[scheme] }]} />}
    </>
  );
}

export type RowDragOptions = {
  info: ViewInfo;
  source: ReturnType<typeof makeLayout>;
  rows: ReadonlyMap<number, WindowRow>;
  rowActions: RowActions;
  rowHeight: number;
  /** What is above the rows in the dragging view: a table's header. */
  top: number;
  size: { width: number; height: number };
  offset: RefObject<number>;
  scroll: RefObject<ComponentRef<typeof ScrollView> | null>;
  /** A table puts a row beside the one under the finger, a list in the gap between two. */
  table: boolean;
};

/**
 * Rows of a table or a list, put in order by hand and moved to other groups with the grip at their start: held for a moment,
 * so that a finger that scrolls past it takes nothing along.
 */
export function useRowDrag({ info: readInfo, source: readSource, rows: readRows, rowActions, rowHeight, top, size, offset, scroll, table }: RowDragOptions) {
  const { scheme, t } = useAccountPresentation();
  const { move } = rowActions;
  const [moves, showMoved] = useMoved<string | undefined>();
  const { info, source, rows } = moves.reduce(withRow, { info: readInfo, source: readSource, rows: readRows });
  const sorts = sortedBy(info);
  const ordered = canOrder(info) && !!move;
  const group = info.schema.properties.find(({ id }) => id === info.view?.config.groupBy);
  const regroups = info.ordering === "local" && !writeReason(info) && !!move && !!group && canMoveBetweenGroups(group.type) && info.groups.length > 1;
  const tree = info.groups.length === 0 && [...rows.values()].some(({ row }) => row.depth > 0 || row.childCount > 0);
  const [marks] = useState(() => new MarkStore());
  const [toast, saySorted] = useSortedDrop(sorts);
  const dragged = useRef<Dragged | undefined>(undefined);
  const failed = (error: unknown) => Alert.alert(t(failureKey(error)));

  const regroupReason = ({ row }: WindowRow) =>
    !regroups ||
    (group.type === "plugin"
      ? writeReason(info, rowActions.canEdit(row.row.id))
      : cellWriteReason(info, rowActions.canEdit(row.row.id), group, cellValue(row, group), row.marks[group.id]));
  /** Whether the row can go there: to another place, to another group, or both. A sorted view decides the place itself. */
  function takes(current: Dragged, spot: RowSpot) {
    const moves = spot.group !== current.group;
    if (moves && regroupReason(current.item)) return;
    return moves || ordered || sorts.length ? { moves, places: ordered } : undefined;
  }
  function spotAt(x: number, y: number): RowSpot | undefined {
    const current = dragged.current;
    // Let go outside the table or the list, a row stays where it was.
    if (!current || x < 0 || y < 0 || x > size.width || y > top + size.height) return;
    const spot = rowSpotAt(source, y - top + offset.current, rowHeight);
    return spot && takes(current, spot) && spot;
  }
  function mark(spot: RowSpot | undefined) {
    const current = dragged.current;
    const taken = current && spot && takes(current, spot);
    if (!taken) return marks.set({});
    const y = (slot: number) => top + slot * rowHeight - offset.current;
    const lines = taken.moves && spot.group !== undefined ? groupLines(source, spot.group) : undefined;
    const from = lines && Math.max(top, y(lines.start));
    const line = y(spot.slot + (spot.before ? 0 : 1));
    marks.set({
      line: taken.places && line >= top - 1 ? line : undefined,
      area: lines && from !== undefined ? { top: from, height: Math.min(top + size.height, y(lines.end)) - from } : undefined,
    });
  }
  function drop(current: Dragged, spot: RowSpot) {
    const taken = takes(current, spot);
    if (!taken || !move) return;
    if (sorts.length) saySorted();
    const { row } = current.item;
    const writes =
      group && taken.moves && current.group !== undefined && spot.group !== undefined
        ? cardMoveWrites(row.row, { prop: group, from: current.group, to: spot.group }, undefined, info.schema.properties)
        : [];
    const found = taken.places ? rowDropPlace(source, rows, spot, { id: row.row.id, slot: current.slot, group: current.group }, table || tree) : undefined;
    const place = found === "missing" ? undefined : found?.place;
    if (!writes.length && !place) return;
    const to = taken.moves && info.groups.find(({ key }) => key === spot.group);
    const moved = movedTo(source, rows, spot, current, tree);
    const landed = moved && showMoved({ ...moved, values: Object.fromEntries(writes.map(({ prop, value }) => [prop.id, value])) });
    void move({ rowId: row.row.id, writes, place })
      .then(() => to && AccessibilityInfo.announceForAccessibility(t("mobileBoard.moved", { name: to.label })), failed)
      .finally(landed);
  }
  function edge(_x: number, y: number) {
    const step = edgeScroll(y - top, size.height);
    const next = Math.max(0, Math.min(source.count * rowHeight - size.height, offset.current + step));
    if (!step || next === offset.current || y > top + size.height || y < 0) return false;
    offset.current = next;
    scroll.current?.scrollTo({ y: next, animated: false });
    return true;
  }
  const { drag, lift, release, ghost, handlers } = useDrag<Dragged, RowSpot>({ spotAt, sameSpot: () => false, drop, frame: edge, onOver: mark });

  /** The grip of a row that can go somewhere. Beside such rows, one that can't keeps the room for it. */
  function grip(item: WindowRow, slot: number, inGroup?: string) {
    const { position, context } = item.row;
    if (context || !((ordered && (position?.count ?? 0) > 1) || (regroups && !regroupReason(item)))) {
      return ordered || regroups ? <View style={styles.grip} /> : null;
    }
    const title = item.row.row.title || t("common.untitled");
    return (
      <Pressable
        // The row's menu and VoiceOver's actions have the same moves.
        accessible={false}
        accessibilityElementsHidden
        delayLongPress={120}
        onLongPress={(event: GestureResponderEvent) => {
          dragged.current = { item, slot, group: inGroup, title };
          lift(dragged.current, event, ghostWidth);
        }}
        onPressOut={release}
        style={styles.grip}
      >
        {drag?.item.row.row.id === item.row.row.id && <Lifted release={release} />}
        <NativeShellSymbol name="line.3.horizontal" color={colors.labelTertiary[scheme]} style={styles.gripSymbol} />
      </Pressable>
    );
  }
  const overlay = (
    <>
      {drag && (
        <Animated.View
          pointerEvents="none"
          accessibilityElementsHidden
          style={[
            styles.ghost,
            cardStyles.ghost,
            {
              minHeight: rowHeight,
              backgroundColor: colors.background[scheme],
              borderColor: colors.separatorStrong[scheme],
              transform: ghost.getTranslateTransform(),
            },
          ]}
        >
          <Text numberOfLines={1} style={{ fontSize: typography.contentBody.size, color: colors.labelPrimary[scheme] }}>
            {drag.title}
          </Text>
        </Animated.View>
      )}
      {/* Above the lifted row, which would hide where it goes. */}
      <DropMarks store={marks} />
      {toast}
    </>
  );
  return {
    /** The lines to draw: with a row that was let go where it went. */
    source,
    rows,
    handlers,
    grip,
    overlay,
    dragging: !!drag,
    /** The dragged row stays drawn while its list scrolls away from it: the finger that holds it began there. */
    held: drag && { index: drag.slot, item: drag.item },
    /** Whether rows show a grip, so that a table keeps room for it. */
    movable: ordered || regroups,
  };
}

const styles = StyleSheet.create({
  line: { position: "absolute", left: 0, right: 0, height: 2, borderRadius: 1 },
  area: { position: "absolute", left: 0, right: 0, borderWidth: 2, borderRadius: radius.control },
  grip: { width: gripWidth, alignItems: "center", justifyContent: "center" },
  gripSymbol: { width: 14, height: 14 },
  ghost: { position: "absolute", left: 0, top: 0, width: ghostWidth, justifyContent: "center", paddingHorizontal: space[3] },
});
