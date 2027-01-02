import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ComponentRef, type ReactNode } from "react";
import {
  AccessibilityInfo,
  ActionSheetIOS,
  Alert,
  Animated,
  FlatList,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  VirtualizedList,
  type GestureResponderEvent,
  type ListViewToken,
} from "react-native";
import { NativeShellSymbol } from "../../../modules/shell";
import { useAccountPreferences, useAccountPresentation } from "../../account/preferences/AccountProvider";
import { PageMenu } from "../../design/PageAction";
import { colors, hitTarget, radius, space, typography } from "../../design/tokens";
import { groupsByCategory, moveGroup, spokenKey, type DatabaseProperty, type DatabaseRow, type GroupAxis, type RowPlace, type ViewConfig } from "../../reuse/database";
import { cardValues } from "../cards/values";
import { GroupLabel } from "../GroupLabel";
import { cellFormat, cellValue, cellWriteReason, writeReason } from "../cells/core/value";
import { GalleryIcon } from "../gallery/GalleryPreview";
import { galleryProperties } from "../gallery/layout";
import type { ViewInfo } from "../model";
import { boardCellKey, boardGroupProperty, boardLanes, boardSubGroupProperty, cardMoveWrites, takesCards } from "../model/board";
import type { ViewGroup } from "../model/types";
import { canOrder, placeInGap, sortedBy } from "../ordering";
import { OrderNote, useSortedDrop } from "../OrderNote";
import type { RowActions } from "../rowActions";
import { toldApart } from "../offers";
import { optionName } from "../schema/options";
import type { WindowRow } from "../table/window";
import { SelectCover } from "../manyRows/SelectCover";
import type { Selecting } from "../manyRows/selection";
import { BoardCard, CardFace, CardPlaceholder, cardStyles, type CardMove } from "./BoardCard";
import { boardColumnWidth, columnAt, columnGap, columnRange, columnUnder, edgeScroll, gapAt, laneBatch, neighbour } from "./layout";
import { placeAmong, recount, useMoved, withMoved, type Moved } from "../drag/moved";
import { frameOf, Lifted, useDrag } from "../drag/useDrag";
import { failureText } from "../refusals";
import { ALL_ROWS, type KeyedSnapshot, type KeyedWindows } from "../windows/keyed";

export type BoardProps = {
  info: ViewInfo;
  rowActions: RowActions;
  scale: number;
  windows?: KeyedWindows;
  snapshot: KeyedSnapshot;
  /** The next columns, or rows of columns, of a board grouped by a relation. */
  showMore?: (axis: GroupAxis) => Promise<void>;
  /** Without a connection, a board whose empty columns were never read says so. */
  online?: boolean;
  /** Saves view settings (column order, folded rows of columns); absent when this person can't change the view. */
  configure?: (patch: ViewConfig) => Promise<void>;
  /** The page's side gutter: the board scrolls from edge to edge of the pane and starts and ends this far in. */
  inset?: number;
  /** While cards are being selected: nothing on a card can be used then. */
  selecting?: Selecting;
};

type Spot = {
  column: string;
  lane?: string;
  /** Where in the column a card is let go: before the card that is there now. A line on the screen marks it when it counts. */
  index?: number;
  line?: { x: number; y: number };
};
type Drag = { kind: "card"; item: WindowRow; from: Spot; title: string } | { kind: "column"; key: string };

/** A column's cards on the screen, or those of one of its cells in a row of columns. */
type Cell = {
  view: ComponentRef<typeof View> | null;
  cards: Map<number, ComponentRef<typeof View>>;
  /** Scrolls a column by itself; its cell in a row of columns moves with the board. */
  scroll?: { frame(): ReturnType<typeof frameOf>; by(step: number): boolean };
};
type Cells = Map<string, Cell>;
const cellOf = (cells: Cells, key: string) => {
  let cell = cells.get(key);
  if (!cell) cells.set(key, (cell = { view: null, cards: new Map() }));
  return cell;
};

/** What the dragged card or column is over. Only the marks listen: the cards aren't drawn again as a finger passes them. */
class Over {
  private spot?: Spot & { kind: Drag["kind"] };
  private listeners = new Set<() => void>();
  set(spot: Over["spot"]) {
    if (spot?.column === this.spot?.column && spot?.lane === this.spot?.lane && spot?.kind === this.spot?.kind) return;
    this.spot = spot;
    for (const listener of this.listeners) listener();
  }
  get = () => this.spot;
  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => {
      this.listeners.delete(listener);
    };
  };
}

/** The colour of a column that takes what is dragged over it. */
function OverMark({ over, column, lane, from }: { over: Over; column: string; lane?: string; from?: string }) {
  const { scheme } = useAccountPresentation();
  const shown = useSyncExternalStore(over.subscribe, () => {
    const spot = over.get();
    if (spot?.column !== column) return false;
    return spot.kind === "card" ? spot.lane === lane : lane === undefined && from !== column;
  });
  return shown && <View pointerEvents="none" style={[StyleSheet.absoluteFill, { borderRadius: radius.card, backgroundColor: colors.dropInside[scheme] }]} />;
}

/** The card with the board's cells it leaves and goes to, by their window keys. */
type MovedCard = Moved<string> & { spots: { from: Spot; to: Spot } };

/** The board with a card where it was let go, before the copy on this iPad has it there. */
function withCard(snapshot: KeyedSnapshot, moved: MovedCard): KeyedSnapshot {
  const { info } = snapshot;
  const next = info && withMoved(snapshot.rows, moved);
  if (!next) return snapshot;
  if (moved.from === moved.to) return { ...snapshot, rows: next.lists };
  const { from, to } = moved.spots;
  const joined = next.joins ? 1 : 0;
  const cells = info.cells && {
    ...info.cells,
    [moved.from]: Math.max(0, (info.cells[moved.from] ?? 0) - 1),
    [moved.to]: (info.cells[moved.to] ?? 0) + joined,
  };
  const groups = from.column === to.column ? info.groups : recount(info.groups, from.column, joined ? to.column : undefined);
  const subGroups = from.lane === to.lane ? info.subGroups : recount(info.subGroups, from.lane, joined ? to.lane : undefined);
  return { ...snapshot, info: { ...info, groups, subGroups, ...(cells && { cells }) }, rows: next.lists };
}

const NO_KEYS: string[] = [];
/** The width of "Show more columns". */
const moreWidth = 200;

/**
 * Kanban, as on the web (apps/web/src/database/BoardView.tsx): one column per value of a property, cards moved between
 * columns and put in order within them by dragging them (touch and hold) or with their menu, columns put in order by hand,
 * and, grouped, rows of columns that a card can also move between. The rows of a related database are columns too, those
 * without a card included. A view with a sort keeps its own order in the columns.
 */
export function BoardView(props: BoardProps) {
  const [size, setSize] = useState<{ width: number; height: number }>();
  return (
    <View style={styles.pane} onLayout={({ nativeEvent }) => setSize({ width: nativeEvent.layout.width, height: nativeEvent.layout.height })}>
      {size && size.width > 0 && <Board key={JSON.stringify([props.info.schema.databaseId, props.info.view?.id])} {...props} size={size} />}
    </View>
  );
}

function Board({
  info: pageInfo,
  rowActions,
  scale,
  windows,
  snapshot: read,
  showMore,
  online,
  configure,
  inset = 0,
  selecting,
  size,
}: BoardProps & { size: { width: number; height: number } }) {
  const { scheme, t, locale, dateOrder } = useAccountPresentation();
  const { account } = useAccountPreferences();
  const [moves, showMoved] = useMoved<string>();
  const snapshot = (moves as readonly MovedCard[]).reduce(withCard, read);
  const info = snapshot.info ?? pageInfo;
  const config = info.view?.config ?? {};
  const properties = info.schema.properties;
  const group = boardGroupProperty(properties, config);
  const flat = info.ordering === "disabled";
  const sub = !flat && info.subGroups.length ? boardSubGroupProperty(properties, config) : undefined;
  const width = boardColumnWidth(size.width - 2 * inset, scale);
  const columns = useMemo<ViewGroup[]>(
    () => (flat ? [{ key: ALL_ROWS, label: info.view?.name ?? "", count: info.count }] : info.groups),
    [flat, info.groups, info.count, info.view?.name],
  );
  const [localFolds, setLocalFolds] = useState<readonly string[]>();
  const folds = new Set(configure ? (config.collapsedSubGroups ?? NO_KEYS) : (localFolds ?? config.collapsedSubGroups ?? NO_KEYS));
  const lanes = useMemo(() => (sub ? boardLanes(info) : undefined), [sub, info]);
  const cardProperties = useMemo(() => {
    // What the column says needs no saying on the card. A category doesn't say which status it is.
    const said = [groupsByCategory(group, config) ? undefined : group?.id, groupsByCategory(sub, config, "subGroupBy") ? undefined : sub?.id];
    return galleryProperties(properties, config).filter((prop) => prop.type !== "title" && !said.includes(prop.id));
  }, [properties, config, group, sub]);
  const movable = !flat && takesCards(info, "groupBy", group) && !writeReason(info) && !!rowActions.move;
  const laneMovable = movable && takesCards(info, "subGroupBy", sub);
  const sorts = sortedBy(info);
  const ordered = canOrder(info) && !!rowActions.move;
  const creatable = !!rowActions.create && (flat || takesCards(info, "groupBy", group));
  const orderable = !!configure && !flat;

  const columnList = useRef<FlatList<ViewGroup>>(null);
  const laneScroll = useRef<ComponentRef<typeof ScrollView>>(null);
  const scrollX = useRef(0);
  const scrollY = useRef(0);
  const laneList = useRef<FlatList<ViewGroup>>(null);
  const laneHeight = useRef({ shown: 0, all: 0 });
  const cells = useRef<Cells>(new Map()).current;
  const laneViews = useRef(new Map<string, ComponentRef<typeof View>>()).current;
  const [marks] = useState(() => ({ over: new Over(), line: new Animated.ValueXY(), lineShown: new Animated.Value(0) }));
  const more = !flat && !!showMore && !!info.relatedGroups?.groupBy?.more;
  const moreLanes = !!lanes && !!showMore && !!info.relatedGroups?.subGroupBy?.more;
  const contentWidth = columns.length * (width + columnGap) + (more ? moreWidth : 0) + 2 * inset;

  // Two projects can each have a "Done": side by side here, they say whose they are.
  const apart = useMemo(() => toldApart(group?.config.options ?? [], properties, info.offerNames, t), [group, properties, info.offerNames, t]);
  const nameOf = useCallback(
    (prop: DatabaseProperty | undefined, entry: ViewGroup) => {
      const option = prop?.config.options?.find(({ id }) => id === entry.key);
      const whose = prop?.id === group?.id && apart.get(entry.key);
      return option ? optionName(option, t) + (whose ? ` (${whose})` : "") : entry.label || t("common.untitled");
    },
    [t, apart, group?.id],
  );
  /** With the key of a related row, which its title doesn't have. */
  const spokenName = (prop: DatabaseProperty | undefined, entry: ViewGroup) =>
    [entry.related?.key && spokenKey(entry.related.key), nameOf(prop, entry)].filter(Boolean).join(" ");
  /** A row of columns named by its property and value ("Team: iPad"); the empty one already says it ("No team"). */
  const laneName = (entry: ViewGroup) =>
    entry.key === "" || !sub ? nameOf(sub, entry) : t("mobileBoard.laneName", { property: sub.name, value: spokenName(sub, entry) });
  const cellKey = ({ column, lane }: Spot) => (lane === undefined ? column : boardCellKey(lane, column));
  const [sortedDrop, saySorted] = useSortedDrop(sorts);
  const announce = (text: string) => AccessibilityInfo.announceForAccessibility(text);
  const failed = (error: unknown) => Alert.alert(failureText(error, t));

  function save(patch: ViewConfig) {
    if (configure) void configure(patch).catch(failed);
  }
  function moveColumn(key: string, target: string, after: boolean) {
    const keys = columns.map(({ key }) => key);
    const next = moveGroup(keys, key, target, after, config.groupOrder);
    if (next.join("\n") !== (config.groupOrder ?? keys).join("\n")) save({ groupOrder: next });
  }
  function moveLane(key: string, step: -1 | 1) {
    if (!lanes) return;
    const keys = lanes.map(({ key }) => key);
    const to = neighbour(keys, key, step);
    if (!to) return;
    const next = moveGroup(keys, key, to.target, to.after, config.subGroupOrder);
    save({ subGroupOrder: next });
  }
  function foldLane(key: string) {
    const current = [...folds];
    const next = folds.has(key) ? current.filter((k) => k !== key) : [...current, key];
    if (configure) save({ collapsedSubGroups: next });
    else setLocalFolds(next);
  }

  function moveReason(item: WindowRow) {
    if (!movable || !group) return t("mobileDatabase.readOnly");
    const canEdit = rowActions.canEdit(item.row.row);
    const reason =
      group.type === "plugin" ? writeReason(info, canEdit) : cellWriteReason(info, canEdit, group, cellValue(item.row, group), item.row.marks[group.id]);
    return reason && t(reason);
  }
  const writesFor = (item: WindowRow, from: Spot, to: Spot) =>
    group
      ? cardMoveWrites(
          item.row.row,
          { prop: group, from: from.column, to: to.column },
          sub && laneMovable && from.lane !== undefined && to.lane !== undefined ? { prop: sub, from: from.lane, to: to.lane } : undefined,
          info.schema.properties,
        )
      : [];
  /** To another column, another row of columns and another place: one change. `spoken`: its place there, for VoiceOver. */
  function moveCard(item: WindowRow, from: Spot, to: Spot, place?: RowPlace, spoken?: { index: number; count: number }) {
    if (!group) return;
    const writes = writesFor(item, from, to);
    if ((!writes.length && !place) || !rowActions.move) return;
    const column = to.column !== from.column && columns.find(({ key }) => key === to.column);
    const lane = to.lane !== from.lane && lanes?.find(({ key }) => key === to.lane);
    const name = [column && spokenName(group, column), lane && laneName(lane)].filter(Boolean).join(", ");
    const title = item.row.row.title || t("common.untitled");
    const said = [
      name && t("mobileBoard.moved", { name }),
      place && spoken && t("order.now", { name: title, place: spoken.index + 1, count: spoken.count }),
    ].filter(Boolean);
    return rowActions.move({ rowId: item.row.row.id, writes, place }).then(() => announce(said.join(". ")), failed);
  }
  /** Which row is at a place of a column: from those on the screen, or from the device's database. */
  async function placeOnDrop(current: Extract<Drag, { kind: "card" }>, spot: Spot, moves: boolean) {
    const { index } = spot;
    if (index === undefined) return;
    const key = cellKey(spot);
    const id = current.item.row.row.id;
    const known = new Map([...(snapshot.rows.get(key) ?? [])].map(([at, { row }]) => [at, row.row.id]));
    const find = () => {
      const at = [...known].find(([, other]) => other === id)?.[0] ?? (moves ? undefined : current.from.index);
      return placeInGap({ rows: (at) => known.get(at), index }, at, moves);
    };
    const found = find();
    if (found !== "missing") return found;
    const start = Math.max(0, index - 2);
    const near = await windows?.reader.read(start, 4, key);
    near?.rows.forEach((row, at) => known.set(start + at, row.row.id));
    const read = find();
    return read === "missing" ? undefined : read;
  }
  function chooseMove(item: WindowRow, from: Spot) {
    const title = item.row.row.title || t("common.untitled");
    const targets = [
      ...columns
        .filter(({ key }) => key !== from.column)
        .map((entry) => ({
          label: [entry.related?.key, nameOf(group, entry)].filter(Boolean).join(" "),
          run: () => moveCard(item, from, { ...from, column: entry.key }),
        })),
      ...(more ? [{ label: t("board.moreColumns"), run: () => moreGroups("groupBy") }] : []),
      ...(laneMovable && lanes && from.lane !== undefined
        ? lanes
            .filter(({ key }) => key !== from.lane)
            .map((entry) => ({ label: laneName(entry), run: () => moveCard(item, from, { ...from, lane: entry.key }) }))
        : []),
      ...(laneMovable && moreLanes ? [{ label: t("board.moreLanes"), run: () => moreGroups("subGroupBy") }] : []),
    ];
    if (!targets.length) return;
    ActionSheetIOS.showActionSheetWithOptions(
      {
        title: t("mobileBoard.moveCard", { title }),
        options: [...targets.map(({ label }) => label), t("common.cancel")],
        cancelButtonIndex: targets.length,
        userInterfaceStyle: scheme,
      },
      (index) => {
        targets[index]?.run();
      },
    );
  }

  // Dragging: touch and hold a card (or a column's title), then move. The board takes the touch over from the card.
  /** Whether the dragged card can go to this column, and there to another place: as `takes` on the web's board. */
  function takes(current: Extract<Drag, { kind: "card" }>, { column, lane }: Spot) {
    const [sameColumn, sameLane] = [current.from.column === column, current.from.lane === lane];
    const id = current.item.row.row.id;
    // A row can't be under itself.
    if ((!sameColumn && column === id) || (!sameLane && lane === id)) return;
    if (!sameColumn && (!movable || moveReason(current.item))) return;
    if (sameLane || (laneMovable && !moveReason(current.item))) return { moves: !sameColumn || !sameLane, places: ordered };
    return sameColumn ? undefined : { moves: true, places: false };
  }
  function laneUnder(y: number, top: number) {
    return lanes?.find(({ key }) => {
      const frame = frameOf(laneViews.get(key));
      return frame && y >= frame.y - top && y < frame.y - top + frame.height;
    });
  }
  function spotAt(x: number, y: number): Spot | undefined {
    const current = dragged.current;
    if (current?.kind !== "card") {
      const column = columns[columnAt(x - inset, scrollX.current, width, columns.length)];
      return column && { column: column.key };
    }
    // Let go outside the board, or beside its columns, a card stays where it was.
    if (x < 0 || y < 0 || x > size.width || y > size.height) return;
    const column = columns[columnUnder(x - inset, scrollX.current, width, columns.length)];
    const board = frameOf(root.current);
    if (!column || !board) return;
    const lane = lanes && laneUnder(y, board.y);
    if (lanes && !lane) return;
    const spot: Spot = { column: column.key, lane: lane?.key };
    const taken = takes(current, spot);
    if (!taken) return;
    const cell = cells.get(cellKey(spot));
    const frame = frameOf(cell?.view);
    if (!cell || !frame) return spot;
    const shown = [...cell.cards.keys()].sort((a, b) => a - b);
    const gap = gapAt(y + board.y, shown, (index) => {
      const card = frameOf(cell.cards.get(index));
      return card && { top: card.y, bottom: card.y + card.height };
    });
    // In an empty column there is nothing to go beside.
    if (!gap) return { ...spot, index: 0 };
    return { ...spot, index: gap.index, ...(taken.places && { line: { x: frame.x - board.x, y: gap.line - board.y } }) };
  }
  function edge(x: number, y: number) {
    let scrolled = false;
    const step = edgeScroll(x, size.width);
    const max = Math.max(0, contentWidth - size.width);
    const next = Math.max(0, Math.min(max, scrollX.current + step));
    if (step && next !== scrollX.current) {
      scrollX.current = next;
      if (lanes) laneScroll.current?.scrollTo({ x: next, animated: false });
      else columnList.current?.scrollToOffset({ offset: next, animated: false });
      scrolled = true;
    }
    if (dragged.current?.kind !== "card" || x < 0 || y < 0 || x > size.width || y > size.height) return scrolled;
    const board = frameOf(root.current);
    if (!board) return scrolled;
    if (lanes) {
      const { shown, all } = laneHeight.current;
      const top = size.height - shown;
      const down = edgeScroll(y - top, shown);
      const to = Math.max(0, Math.min(all - shown, scrollY.current + down));
      if (down && to !== scrollY.current) {
        scrollY.current = to;
        laneList.current?.scrollToOffset({ offset: to, animated: false });
        scrolled = true;
      }
      return scrolled;
    }
    const column = columns[columnUnder(x - inset, scrollX.current, width, columns.length)];
    const scroll = column && cells.get(column.key)?.scroll;
    const list = scroll?.frame();
    const down = list ? edgeScroll(y + board.y - list.y, list.height) : 0;
    return (!!down && !!scroll?.by(down)) || scrolled;
  }
  async function drop(current: Drag, spot: Spot) {
    if (current.kind === "column") {
      if (current.key === spot.column) return;
      const from = columns.findIndex(({ key }) => key === current.key);
      const to = columns.findIndex(({ key }) => key === spot.column);
      moveColumn(current.key, spot.column, to > from);
      return;
    }
    const taken = takes(current, spot);
    if (!taken) return;
    if (sorts.length) saySorted();
    const count = info.cells?.[cellKey(spot)] ?? columns.find(({ key }) => key === spot.column)?.count ?? 0;
    const landed = showCard(current, spot, taken);
    try {
      const place = taken.places ? await placeOnDrop(current, spot, taken.moves) : undefined;
      await moveCard(current.item, current.from, spot, place?.place, place && { index: place.to, count: count + (taken.moves ? 1 : 0) });
    } finally {
      landed?.();
    }
  }
  /** Draws a card where it was let go, until the board has been read with it there. Where a sort decides, that then says where. */
  function showCard({ item, from }: Extract<Drag, { kind: "card" }>, to: Spot, { moves, places }: { moves: boolean; places: boolean }) {
    if (!moves && !places) return;
    const key = cellKey(to);
    const own = moves ? undefined : { at: from.index, length: 1 };
    const place = placeAmong(snapshot.rows.get(key), to.index ?? 0, item.row.row.id, own);
    if (!place) return;
    const values = Object.fromEntries(writesFor(item, from, to).map(({ prop, value }) => [prop.id, value]));
    const moved: MovedCard = { item, values, from: cellKey(from), to: key, at: from.index, ...place, length: 1, spots: { from, to } };
    return showMoved(moved);
  }
  const dragged = useRef<Drag | undefined>(undefined);
  const { drag, lift, release, ghost, handlers, root } = useDrag<Drag, Spot>({
    spotAt,
    sameSpot: (a, b) => a?.column === b?.column && a?.lane === b?.lane,
    drop: (current, spot) => void drop(current, spot).catch(failed),
    frame: edge,
    onOver(spot) {
      marks.over.set(spot && dragged.current && { ...spot, kind: dragged.current.kind });
      if (spot?.line) marks.line.setValue({ x: spot.line.x, y: spot.line.y - 1 });
      marks.lineShown.setValue(spot?.line ? 1 : 0);
    },
  });
  function start(next: Drag, event: GestureResponderEvent) {
    dragged.current = next;
    lift(next, event, width);
  }
  function moreGroups(axis: GroupAxis) {
    void showMore?.(axis).catch(() => Alert.alert(t("mobileDatabase.loadFailed")));
  }

  function cardMove(item: WindowRow, spot: Spot): CardMove {
    const disabled = moveReason(item);
    const index = columns.findIndex(({ key }) => key === spot.column);
    const quick = [columns[index - 1], columns[index + 1]].flatMap((entry) =>
      entry
        ? [{ label: t("mobileBoard.moveToColumn", { name: spokenName(group, entry) }), run: () => moveCard(item, spot, { ...spot, column: entry.key }) }]
        : [],
    );
    return {
      disabled,
      choose: () => chooseMove(item, spot),
      quick,
      lift:
        disabled && !(ordered && (item.row.position?.count ?? 0) > 1)
          ? undefined
          : (event) =>
              start({ kind: "card", item, from: { ...spot, index: item.row.position?.index }, title: item.row.row.title || t("common.untitled") }, event),
      release,
    };
  }

  // The cards of a closed row of columns aren't there to be selected.
  const closed = selecting && lanes?.flatMap(({ key }) => (folds.has(key) ? columns.map((column) => boardCellKey(key, column.key)) : []));
  const closedCells = JSON.stringify(closed ?? []);
  const hide = selecting?.hide;
  useEffect(() => hide?.(JSON.parse(closedCells) as string[]), [hide, closedCells]);

  if (!group) {
    return <Text style={[styles.note, { paddingHorizontal: inset, color: colors.labelSecondary[scheme] }]}>{t("mobileBoard.noGroup")}</Text>;
  }

  const renderCard = (item: WindowRow, spot: Spot) => {
    const card = boardCard(item, spot);
    if (!selecting) return card;
    const { id, title } = item.row.row;
    return (
      <SelectCover
        selecting={selecting}
        spot={{ id, ...(spot.column !== ALL_ROWS && { group: cellKey(spot) }) }}
        title={title}
        disabled={!!item.row.context || !rowActions.canEdit(item.row.row)}
        mark={styles.check}
        corners={radius.card}
      >
        {card}
      </SelectCover>
    );
  };
  const boardCard = (item: WindowRow, spot: Spot) => (
    <BoardCard
      info={info}
      item={item}
      properties={cardProperties}
      rowActions={rowActions}
      group={spot.column === ALL_ROWS ? undefined : cellKey(spot)}
      move={cardMove(item, spot)}
      lifted={drag?.kind === "card" && drag.item.row.row.id === item.row.row.id && drag.from.column === spot.column && drag.from.lane === spot.lane}
      scale={scale}
    />
  );
  const header = (column: ViewGroup, index: number) => (
    <ColumnHeader
      column={column}
      prop={flat ? undefined : group}
      name={flat ? column.label : nameOf(group, column)}
      spoken={flat ? column.label : spokenName(group, column)}
      create={creatable && rowActions.creates?.(flat ? undefined : column.key) !== false ? () => rowActions.create?.(flat ? undefined : column.key) : undefined}
      move={
        orderable
          ? {
              left: index > 0 ? () => moveColumn(column.key, columns[index - 1]!.key, false) : undefined,
              right: index < columns.length - 1 ? () => moveColumn(column.key, columns[index + 1]!.key, true) : undefined,
              lift: (event) => start({ kind: "column", key: column.key }, event),
              release,
            }
          : undefined
      }
      lifted={drag?.kind === "column" && drag.key === column.key}
    />
  );
  const newCard = (column: ViewGroup, lane?: ViewGroup) =>
    creatable &&
    rowActions.creates?.(flat ? undefined : column.key, laneMovable ? lane?.key : undefined) !== false && (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("mobileBoard.newCardIn", { name: flat ? column.label : spokenName(group, column) })}
        onPress={() => rowActions.create?.(flat ? undefined : column.key, laneMovable ? lane?.key : undefined)}
        style={({ pressed }) => [styles.new, pressed && { backgroundColor: colors.fillPressed[scheme] }]}
      >
        <NativeShellSymbol name="plus" color={colors.labelSecondary[scheme]} style={styles.plus} />
        <Text numberOfLines={1} style={[styles.newLabel, { color: colors.labelSecondary[scheme] }]}>
          {t("board.new")}
        </Text>
      </Pressable>
    );
  const movedColumn = drag?.kind === "column" ? drag.key : undefined;
  const moreButton = (axis: GroupAxis) => (
    <Pressable
      accessibilityRole="button"
      onPress={() => moreGroups(axis)}
      style={({ pressed }) => [styles.more, axis === "groupBy" && { width: moreWidth }, pressed && { backgroundColor: colors.fillPressed[scheme] }]}
    >
      <Text style={[styles.newLabel, { color: colors.tint[scheme] }]}>{t(axis === "groupBy" ? "board.moreColumns" : "board.moreLanes")}</Text>
    </Pressable>
  );
  // The empty columns of a related database are the server's to name. Without any answer the board has those of its cards.
  const unread = (["groupBy", "subGroupBy"] as const).some((axis) => info.relatedGroups?.[axis]?.unanswered && info.relatedGroups[axis].chosen !== "used");
  const note = (text: string) => <Text style={[styles.note, { paddingHorizontal: inset, color: colors.labelSecondary[scheme] }]}>{text}</Text>;
  const estimate = Math.round((56 + 20 * Math.min(cardProperties.length, 3)) * Math.max(1, scale));

  const ghostCard =
    drag &&
    (() => {
      if (drag.kind === "column") {
        const column = columns.find(({ key }) => key === drag.key);
        return column && <ColumnChip prop={group} column={column} name={nameOf(group, column)} />;
      }
      const format = cellFormat(locale, dateOrder, { people: drag.item.people, related: drag.item.related, rollupTargets: info.rollupTargets });
      return (
        <CardFace title={drag.title} item={drag.item} values={cardValues(drag.item, cardProperties.slice(0, 3), format, account, t)} scale={scale} />
      );
    })();

  return (
    <View style={styles.pane}>
      {flat && note(t("mobileBoard.flat"))}
      {!writeReason(info) && <OrderNote sorts={sorts} configure={configure} inset={inset} />}
      {unread && !online && note(t("mobileBoard.emptyOffline"))}
      {!!info.leftOut && note(t("board.leftOut", { count: info.leftOut }))}
      {/* What a drag is measured in: the notes above it are outside. */}
      <View style={styles.pane} {...handlers} collapsable={false}>
        {lanes ? (
          <ScrollView
            ref={laneScroll}
            horizontal
            scrollEnabled={!drag}
            scrollEventThrottle={16}
            onScroll={({ nativeEvent }) => (scrollX.current = nativeEvent.contentOffset.x)}
            contentContainerStyle={{ width: Math.max(size.width, contentWidth), paddingHorizontal: inset }}
          >
            <View style={styles.pane}>
              <View style={styles.headers}>
                {columns.map((column, index) => (
                  <View key={column.key} style={[styles.headerCell, { width }]}>
                    <OverMark over={marks.over} column={column.key} from={movedColumn} />
                    {header(column, index)}
                  </View>
                ))}
                {more && moreButton("groupBy")}
              </View>
              <FlatList
                ref={laneList}
                data={lanes}
                onLayout={({ nativeEvent }) => (laneHeight.current.shown = nativeEvent.layout.height)}
                onContentSizeChange={(_width, height) => (laneHeight.current.all = height)}
                ListFooterComponent={moreLanes ? moreButton("subGroupBy") : undefined}
                keyExtractor={({ key }) => key}
                scrollEnabled={!drag}
                scrollEventThrottle={16}
                onScroll={({ nativeEvent }) => (scrollY.current = nativeEvent.contentOffset.y)}
                windowSize={5}
                extraData={[snapshot, drag, scheme, folds.size, online, selecting]}
                renderItem={({ item: lane, index }) => (
                  <View
                    style={[styles.lane, { borderColor: colors.separator[scheme] }]}
                    collapsable={false}
                    ref={(view) => {
                      if (view) laneViews.set(lane.key, view);
                      return () => {
                        if (laneViews.get(lane.key) === view) laneViews.delete(lane.key);
                      };
                    }}
                  >
                    <LaneHeader
                      lane={lane}
                      prop={sub!}
                      name={nameOf(sub, lane)}
                      label={laneName(lane)}
                      open={!folds.has(lane.key)}
                      toggle={() => foldLane(lane.key)}
                      up={orderable && index > 0 ? () => moveLane(lane.key, -1) : undefined}
                      down={orderable && index < lanes.length - 1 ? () => moveLane(lane.key, 1) : undefined}
                    />
                    {!folds.has(lane.key) && (
                      <View style={styles.cells}>
                        {columns.map((column) => (
                          <LaneCell
                            key={column.key}
                            cellKey={boardCellKey(lane.key, column.key)}
                            count={info.cells?.[boardCellKey(lane.key, column.key)] ?? 0}
                            width={width}
                            windows={windows}
                            cards={snapshot.rows.get(boardCellKey(lane.key, column.key))}
                            cells={cells}
                            mark={<OverMark over={marks.over} column={column.key} lane={lane.key} />}
                            estimate={estimate}
                            render={(item) => renderCard(item, { column: column.key, lane: lane.key })}
                            footer={newCard(column, lane)}
                          />
                        ))}
                      </View>
                    )}
                  </View>
                )}
              />
            </View>
          </ScrollView>
        ) : (
          <FlatList
            ref={columnList}
            horizontal
            data={columns}
            keyExtractor={({ key }) => key}
            scrollEnabled={!drag}
            scrollEventThrottle={16}
            onScroll={({ nativeEvent }) => (scrollX.current = nativeEvent.contentOffset.x)}
            contentContainerStyle={{ paddingHorizontal: inset }}
            getItemLayout={(_, index) => ({ length: width + columnGap, offset: inset + (width + columnGap) * index, index })}
            initialNumToRender={Math.ceil(size.width / (width + columnGap)) + 1}
            windowSize={5}
            extraData={[snapshot, drag, scheme, width, online, selecting]}
            ListFooterComponent={more ? moreButton("groupBy") : undefined}
            renderItem={({ item: column, index }) => (
              <BoardColumn
                column={column}
                width={width}
                windows={windows}
                cards={snapshot.rows.get(column.key)}
                scrollEnabled={!drag}
                cells={cells}
                mark={<OverMark over={marks.over} column={column.key} from={movedColumn} />}
                estimate={estimate}
                header={header(column, index)}
                footer={newCard(column)}
                render={(item) => renderCard(item, { column: column.key })}
              />
            )}
          />
        )}
        {ghostCard && (
          <Animated.View
            pointerEvents="none"
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
            style={[
              styles.ghost,
              cardStyles.ghost,
              { width, borderColor: colors.separatorStrong[scheme], backgroundColor: colors.background[scheme], transform: ghost.getTranslateTransform() },
            ]}
          >
            {ghostCard}
          </Animated.View>
        )}
        {/* Above the lifted card, which would hide where it goes. */}
        <Animated.View
          pointerEvents="none"
          style={[
            styles.line,
            { width: width - 2 * space[1.5], backgroundColor: colors.tint[scheme], opacity: marks.lineShown, transform: marks.line.getTranslateTransform() },
          ]}
        />
      </View>
      {sortedDrop}
    </View>
  );
}

function ColumnChip({ prop, column, name }: { prop?: DatabaseProperty; column: ViewGroup; name: string }) {
  const { scheme } = useAccountPresentation();
  const row = column.related;
  if (row) {
    return (
      <View style={styles.related}>
        {(!!row.icon || (!!row.pageType && row.pageType !== "document")) && <GalleryIcon row={row as DatabaseRow} size={16} />}
        <Text numberOfLines={1} style={[styles.columnName, { color: colors.labelPrimary[scheme] }]}>
          {!!row.key && <Text style={[styles.count, { color: colors.labelSecondary[scheme] }]}>{row.key} </Text>}
          {name}
        </Text>
      </View>
    );
  }
  return <GroupLabel prop={prop} group={column} name={name} style={styles.columnName} chipStyle={styles.chip} />;
}

function ColumnHeader({
  column,
  prop,
  name,
  spoken,
  create,
  move,
  lifted,
}: {
  column: ViewGroup;
  prop?: DatabaseProperty;
  name: string;
  /** For VoiceOver and the menu: with the key of a related row. */
  spoken: string;
  create?: () => void;
  move?: { left?: () => void; right?: () => void; lift: (event: GestureResponderEvent) => void; release: () => void };
  lifted: boolean;
}) {
  const { scheme, t } = useAccountPresentation();
  const items = [
    create && { id: "new", title: t("mobileBoard.newCardIn", { name: spoken }), symbol: "plus", group: "create", run: create },
    move && { id: "left", title: t("mobileBoard.moveColumnLeft"), symbol: "arrow.left", group: "move", disabled: !move.left, run: move.left },
    move && { id: "right", title: t("mobileBoard.moveColumnRight"), symbol: "arrow.right", group: "move", disabled: !move.right, run: move.right },
  ].filter((item): item is NonNullable<typeof item> => !!item);
  const actions = items.filter((item) => !item.disabled && item.run);
  return (
    <View style={[styles.header, lifted && { opacity: 0.4 }]}>
      {lifted && <Lifted release={move?.release} />}
      <Pressable
        accessible
        accessibilityRole="header"
        accessibilityLabel={t("mobileBoard.column", { name: spoken, count: column.count })}
        accessibilityActions={actions.map(({ title }, index) => ({ name: String(index), label: title }))}
        onAccessibilityAction={({ nativeEvent }) => actions[Number(nativeEvent.actionName)]?.run?.()}
        onLongPress={move?.lift}
        onPressOut={move?.release}
        delayLongPress={350}
        style={styles.headerTitle}
      >
        <ColumnChip prop={prop} column={column} name={name} />
        <Text style={[styles.count, { color: colors.labelSecondary[scheme] }]}>{column.count}</Text>
      </Pressable>
      {!!items.length && (
        <PageMenu
          scheme={scheme}
          label={t("mobileBoard.columnActions") + ", " + spoken}
          symbol="ellipsis"
          menu={JSON.stringify(items.map(({ run: _run, ...item }) => item))}
          onPick={(id) => items.find((item) => item.id === id && !item.disabled)?.run?.()}
        />
      )}
    </View>
  );
}

function LaneHeader({
  lane,
  prop,
  name,
  label,
  open,
  toggle,
  up,
  down,
}: {
  lane: ViewGroup;
  prop: DatabaseProperty;
  name: string;
  /** The property and value, for VoiceOver and the actions menu. */
  label: string;
  open: boolean;
  toggle: () => void;
  up?: () => void;
  down?: () => void;
}) {
  const { scheme, t } = useAccountPresentation();
  const items = [
    (up || down) && { id: "up", title: t("mobileBoard.moveGroupUp"), symbol: "arrow.up", disabled: !up, run: up },
    (up || down) && { id: "down", title: t("mobileBoard.moveGroupDown"), symbol: "arrow.down", disabled: !down, run: down },
  ].filter((item): item is NonNullable<typeof item> => !!item);
  const actions = items.filter((item) => !item.disabled && item.run);
  return (
    <View style={styles.laneHeader}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        accessibilityLabel={t("mobileBoard.lane", { name: label, count: lane.count })}
        accessibilityHint={t(open ? "table.collapseGroup" : "table.expandGroup")}
        accessibilityActions={actions.map(({ title }, index) => ({ name: String(index), label: title }))}
        onAccessibilityAction={({ nativeEvent }) => actions[Number(nativeEvent.actionName)]?.run?.()}
        onPress={toggle}
        style={styles.headerTitle}
      >
        <NativeShellSymbol name={open ? "chevron.down" : "chevron.right"} color={colors.labelSecondary[scheme]} style={styles.chevron} />
        {lane.key !== "" && (
          <Text numberOfLines={1} style={[styles.laneProperty, { color: colors.labelSecondary[scheme] }]}>
            {prop.name}
          </Text>
        )}
        <ColumnChip prop={prop} column={lane} name={name} />
        <Text style={[styles.count, { color: colors.labelSecondary[scheme] }]}>{lane.count}</Text>
      </Pressable>
      {!!items.length && (
        <PageMenu
          scheme={scheme}
          label={t("mobileBoard.groupActions") + ", " + label}
          symbol="ellipsis"
          menu={JSON.stringify(items.map(({ run: _run, ...item }) => item))}
          onPick={(id) => items.find((item) => item.id === id && !item.disabled)?.run?.()}
        />
      )}
    </View>
  );
}

const viewability = { itemVisiblePercentThreshold: 1, minimumViewTime: 0 };
const getItem = (cards: ReadonlyMap<number, WindowRow> | undefined, index: number) => cards?.get(index) ?? index;

/** A column of cards that only reads and renders the cards near the screen, as the table recycles its rows. */
function BoardColumn({
  column,
  width,
  windows,
  cards,
  scrollEnabled,
  cells,
  mark,
  estimate,
  header,
  footer,
  render,
}: {
  column: ViewGroup;
  width: number;
  windows?: KeyedWindows;
  cards?: ReadonlyMap<number, WindowRow>;
  scrollEnabled: boolean;
  cells: Cells;
  mark: ReactNode;
  estimate: number;
  header: ReactNode;
  footer: ReactNode;
  render: (item: WindowRow) => ReactNode;
}) {
  const { scheme } = useAccountPresentation();
  const { key, count } = column;
  const shown = useRef({ first: 0, last: 12 });
  // Not cut off at the count, which is one less already where a card was just taken away: the windows know how many there are.
  const request = useCallback(() => windows?.setRange(key, columnRange(shown.current.first, shown.current.last, Infinity)), [windows, key]);
  useEffect(() => {
    request();
  }, [request]);
  useEffect(() => () => windows?.setRange(key, { start: 0, end: 0 }), [windows, key]);
  const onViewable = useRef(({ viewableItems }: { viewableItems: ListViewToken[] }) => {
    const indexes = viewableItems.flatMap(({ index }) => (index == null ? [] : [index]));
    if (!indexes.length) return;
    shown.current = { first: Math.min(...indexes), last: Math.max(...indexes) };
    latest.current();
  });
  const latest = useRef(request);
  latest.current = request;
  const list = useRef<InstanceType<typeof VirtualizedList>>(null);
  const scrolled = useRef({ at: 0, shown: 0, all: 0 });
  const frame = useRef<ComponentRef<typeof View>>(null);
  const cell = useCell(cells, key);
  useEffect(() => {
    cell.scroll = {
      frame: () => frameOf(frame.current),
      by(step) {
        const { at, shown, all } = scrolled.current;
        const to = Math.max(0, Math.min(all - shown, at + step));
        if (to === at) return false;
        scrolled.current.at = to;
        list.current?.scrollToOffset({ offset: to, animated: false });
        return true;
      },
    };
  }, [cell]);
  return (
    <View style={[styles.column, { width, backgroundColor: colors.fillSecondary[scheme] }]}>
      {mark}
      {header}
      <View ref={frame} collapsable={false} style={styles.pane}>
        <View ref={(view) => void (cell.view = view)} collapsable={false} style={styles.probe} />
        <VirtualizedList
          ref={list}
          onLayout={({ nativeEvent }) => (scrolled.current.shown = nativeEvent.layout.height)}
          onContentSizeChange={(_width: number, height: number) => (scrolled.current.all = height)}
          onScroll={({ nativeEvent }: { nativeEvent: { contentOffset: { y: number } } }) => (scrolled.current.at = nativeEvent.contentOffset.y)}
          scrollEventThrottle={16}
          style={styles.pane}
          contentContainerStyle={styles.cards}
          data={cards}
          getItem={getItem}
          getItemCount={() => count}
          keyExtractor={(item, index) => (typeof item === "number" ? "slot:" + index : item.row.row.id)}
          renderItem={({ item, index }) => (
            <CardSlot cell={cell} index={index}>
              {typeof item === "number" ? <CardPlaceholder height={estimate} /> : render(item)}
            </CardSlot>
          )}
          extraData={render}
          initialNumToRender={10}
          windowSize={7}
          scrollEnabled={scrollEnabled}
          onViewableItemsChanged={onViewable.current}
          viewabilityConfig={viewability}
          ListFooterComponent={footer ? <View>{footer}</View> : undefined}
        />
      </View>
    </View>
  );
}

/** The entry of a column in the board's map of what is on the screen, for as long as the column is. */
function useCell(cells: Cells, key: string) {
  const cell = cellOf(cells, key);
  useEffect(() => {
    cells.set(key, cell);
    return () => {
      if (cells.get(key) === cell) cells.delete(key);
    };
  }, [cells, cell, key]);
  return cell;
}

/** A card's place on the screen, for the line that shows where a dragged one goes. */
function CardSlot({ cell, index, children }: { cell: Cell; index: number; children: ReactNode }) {
  const ref = useCallback(
    (view: ComponentRef<typeof View> | null) => {
      if (view) cell.cards.set(index, view);
      return () => {
        if (cell.cards.get(index) === view) cell.cards.delete(index);
      };
    },
    [cell, index],
  );
  return (
    <View ref={ref} collapsable={false}>
      {children}
    </View>
  );
}

/** The cards one column holds in one row of columns: the first ones, then more on request, as on the web. */
function LaneCell({
  cellKey,
  count,
  width,
  windows,
  cards,
  cells,
  mark,
  estimate,
  render,
  footer,
}: {
  cellKey: string;
  count: number;
  width: number;
  windows?: KeyedWindows;
  cards?: ReadonlyMap<number, WindowRow>;
  cells: Cells;
  mark: ReactNode;
  estimate: number;
  render: (item: WindowRow) => ReactNode;
  footer: ReactNode;
}) {
  const { scheme, t } = useAccountPresentation();
  const [limit, setLimit] = useState<number>(laneBatch.first);
  const end = Math.min(limit, count);
  useEffect(() => {
    // As a column's: not cut off at the count.
    windows?.setRange(cellKey, { start: 0, end: limit });
  }, [windows, cellKey, limit]);
  useEffect(() => () => windows?.setRange(cellKey, { start: 0, end: 0 }), [windows, cellKey]);
  const more = Math.min(laneBatch.more, count - end);
  const cell = useCell(cells, cellKey);
  return (
    <View style={[styles.column, styles.cell, { width, backgroundColor: colors.fillSecondary[scheme] }]}>
      {mark}
      <View ref={(view) => void (cell.view = view)} collapsable={false} style={styles.probe} />
      {Array.from({ length: end }, (_, index) => {
        const item = cards?.get(index);
        return (
          <CardSlot key={item?.row.row.id ?? "slot:" + index} cell={cell} index={index}>
            {item ? render(item) : <CardPlaceholder height={estimate} />}
          </CardSlot>
        );
      })}
      {more > 0 && (
        <Pressable
          accessibilityRole="button"
          onPress={() => setLimit(limit + laneBatch.more)}
          style={({ pressed }) => [styles.new, pressed && { backgroundColor: colors.fillPressed[scheme] }]}
        >
          <Text style={[styles.newLabel, { color: colors.tint[scheme] }]}>{t("mobileBoard.showMore", { count: more })}</Text>
        </Pressable>
      )}
      {footer}
    </View>
  );
}

const styles = StyleSheet.create({
  pane: { flex: 1, minWidth: 0 },
  note: { paddingVertical: space[2], fontSize: typography.cardBody.size },
  column: { marginRight: columnGap, borderRadius: radius.card, padding: space[1.5], marginVertical: space[2] },
  cards: { gap: space[1.5], paddingBottom: space[2] },
  cell: { gap: space[1.5], marginVertical: space[1] },
  header: { flexDirection: "row", alignItems: "center", minHeight: hitTarget.min },
  headerTitle: { flex: 1, flexDirection: "row", alignItems: "center", gap: space[2], minHeight: hitTarget.min, paddingHorizontal: space[1] },
  headers: { flexDirection: "row" },
  headerCell: { marginRight: columnGap, paddingHorizontal: space[1.5], borderRadius: radius.card },
  columnName: { fontSize: typography.cardBody.size, fontWeight: "600", flexShrink: 1 },
  chip: { paddingHorizontal: space[1.5], borderRadius: radius.chip, overflow: "hidden", fontSize: typography.chip.size, fontWeight: typography.chip.weight },
  count: { fontSize: typography.cardMeta.size },
  laneProperty: { fontSize: typography.cardMeta.size, flexShrink: 1 },
  chevron: { width: 12, height: 14 },
  // In the corner of a card's menu.
  check: { left: undefined, right: 0, bottom: undefined, height: hitTarget.min },
  new: { flexDirection: "row", alignItems: "center", gap: space[1], minHeight: hitTarget.min, paddingHorizontal: space[2], borderRadius: radius.control },
  newLabel: { fontSize: typography.cardBody.size, flexShrink: 1 },
  plus: { width: 15, height: 15 },
  lane: { borderTopWidth: StyleSheet.hairlineWidth, paddingTop: space[1] },
  laneHeader: { flexDirection: "row", alignItems: "center", alignSelf: "flex-start", maxWidth: 480, minHeight: hitTarget.min },
  cells: { flexDirection: "row", alignItems: "flex-start" },
  ghost: { position: "absolute", left: 0, top: 0, overflow: "hidden" },
  line: { position: "absolute", left: 0, top: 0, height: 2, borderRadius: 1 },
  // As wide as the cards, and nothing to see: where a column is, also when it has no card.
  probe: { height: 1, marginBottom: -1 },
  related: { flexShrink: 1, flexDirection: "row", alignItems: "center", gap: space[1] },
  more: {
    minHeight: hitTarget.min,
    justifyContent: "center",
    paddingHorizontal: space[3],
    marginVertical: space[2],
    alignSelf: "flex-start",
    borderRadius: radius.control,
  },
});
