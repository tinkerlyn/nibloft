import { useCallback, useEffect, useMemo, useRef, useState, type ComponentRef, type ReactNode } from "react";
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
import { colors, hitTarget, optionChip, radius, space, typography } from "../../design/tokens";
import { moveGroup, type DatabaseProperty, type ViewConfig } from "../../reuse/database";
import { cardValues } from "../cards/values";
import { cellFormat, cellValue, cellWriteReason, writeReason } from "../cells/core/value";
import { galleryProperties } from "../gallery/layout";
import type { ViewInfo } from "../model";
import { boardCellKey, boardGroupProperty, boardSubGroupProperty, canMoveCards, cardMoveWrites } from "../model/board";
import type { ViewGroup } from "../model/types";
import type { RowActions } from "../rowActions";
import type { WindowRow } from "../table/window";
import { BoardCard, CardFace, CardPlaceholder, cardStyles, type CardMove } from "./BoardCard";
import { boardColumnWidth, columnAt, columnGap, columnRange, edgeScroll, laneAt, laneBatch, neighbour } from "./layout";
import { ALL_CARDS, type BoardSnapshot, type BoardWindows } from "./windows";

export type CardWrite = ReturnType<typeof cardMoveWrites>[number];

export type BoardProps = {
  info: ViewInfo;
  rowActions: RowActions;
  scale: number;
  windows?: BoardWindows;
  snapshot: BoardSnapshot;
  /** Writes a card's move through the database's write path (the account's offline queue). */
  move: (rowId: string, writes: readonly CardWrite[]) => Promise<void>;
  /** Saves view settings (column order, folded rows of columns); absent when this person can't change the view. */
  configure?: (patch: ViewConfig) => Promise<void>;
};

type Spot = { column: string; lane?: string };
type Drag = { kind: "card"; item: WindowRow; from: Spot; title: string } | { kind: "column"; key: string };

const NO_KEYS: string[] = [];

/**
 * Kanban, as on the web (apps/web/src/database/BoardView.tsx): one column per value of a property, cards moved between
 * columns by dragging them (touch and hold) or with "Move to…", columns put in order by hand, and, grouped, rows of
 * columns that a card can also move between. The cards keep the view's order: the web has no order within a column.
 */
export function BoardView(props: BoardProps) {
  const [size, setSize] = useState<{ width: number; height: number }>();
  return (
    <View style={styles.pane} onLayout={({ nativeEvent }) => setSize({ width: nativeEvent.layout.width, height: nativeEvent.layout.height })}>
      {size && size.width > 0 && <Board key={JSON.stringify([props.info.schema.databaseId, props.info.view?.id])} {...props} size={size} />}
    </View>
  );
}

function Board({ info: pageInfo, rowActions, scale, windows, snapshot, move, configure, size }: BoardProps & { size: { width: number; height: number } }) {
  const { scheme, t, locale, dateOrder } = useAccountPresentation();
  const { account } = useAccountPreferences();
  const info = snapshot.info ?? pageInfo;
  const config = info.view?.config ?? {};
  const properties = info.schema.properties;
  const group = boardGroupProperty(properties, config);
  const flat = info.ordering === "disabled";
  const sub = !flat && info.subGroups.length ? boardSubGroupProperty(properties, config) : undefined;
  const width = boardColumnWidth(size.width, scale);
  const columns = useMemo<ViewGroup[]>(
    () => (flat ? [{ key: ALL_CARDS, label: info.view?.name ?? "", count: info.count }] : info.groups),
    [flat, info.groups, info.count, info.view?.name],
  );
  const [localFolds, setLocalFolds] = useState<readonly string[]>();
  const folds = new Set(configure ? (config.collapsedSubGroups ?? NO_KEYS) : (localFolds ?? config.collapsedSubGroups ?? NO_KEYS));
  const lanes = useMemo(() => (sub ? info.subGroups.filter(({ count }) => count > 0) : undefined), [sub, info.subGroups]);
  const cardProperties = useMemo(
    () => galleryProperties(properties, config).filter((prop) => prop.type !== "title" && prop.id !== group?.id && prop.id !== sub?.id),
    [properties, config, group?.id, sub?.id],
  );
  const movable = !flat && canMoveCards(group) && !writeReason(info);
  const laneMovable = movable && canMoveCards(sub);
  const creatable = !!rowActions.create && (flat || canMoveCards(group));
  const orderable = !!configure && !flat;

  const [drag, setDrag] = useState<Drag>();
  const [over, setOver] = useState<Spot>();
  const dragRef = useRef<Drag | undefined>(undefined);
  const overRef = useRef<Spot | undefined>(undefined);
  const responder = useRef(false);
  const origin = useRef({ x: 0, y: 0 });
  const grab = useRef({ x: 0, y: 0 });
  const point = useRef({ x: 0, y: 0 });
  const ghost = useRef(new Animated.ValueXY()).current;
  const root = useRef<ComponentRef<typeof View>>(null);
  const columnList = useRef<FlatList<ViewGroup>>(null);
  const laneScroll = useRef<ComponentRef<typeof ScrollView>>(null);
  const scrollX = useRef(0);
  const scrollY = useRef(0);
  const headerHeight = useRef(0);
  const laneTops = useRef(new Map<number, number>());
  const frame = useRef<number | undefined>(undefined);
  const contentWidth = columns.length * (width + columnGap);

  const nameOf = useCallback(
    (prop: DatabaseProperty | undefined, entry: ViewGroup) =>
      prop?.config.options?.find(({ id }) => id === entry.key)?.name ?? (entry.label || t("common.untitled")),
    [t],
  );
  const announce = (text: string) => AccessibilityInfo.announceForAccessibility(text);
  const failed = () => Alert.alert(t("mobileSidebar.editFailed"));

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
    const canEdit = rowActions.canEdit(item.row.row.id);
    const reason =
      group.type === "plugin" ? writeReason(info, canEdit) : cellWriteReason(info, canEdit, group, cellValue(item.row, group), item.row.marks[group.id]);
    return reason && t(reason);
  }
  function moveCard(item: WindowRow, from: Spot, to: Spot) {
    if (!group) return;
    const writes = cardMoveWrites(
      item.row.row,
      { prop: group, from: from.column, to: to.column },
      sub && laneMovable && from.lane !== undefined && to.lane !== undefined ? { prop: sub, from: from.lane, to: to.lane } : undefined,
    );
    if (!writes.length) return;
    const column = columns.find(({ key }) => key === to.column);
    const lane = lanes?.find(({ key }) => key === to.lane);
    const name = [column && nameOf(group, column), to.lane !== from.lane && lane && nameOf(sub, lane)].filter(Boolean).join(", ");
    void move(item.row.row.id, writes).then(() => announce(t("mobileBoard.moved", { name })), failed);
  }
  function chooseMove(item: WindowRow, from: Spot) {
    const title = item.row.row.title || t("common.untitled");
    const targets = [
      ...columns.filter(({ key }) => key !== from.column).map((entry) => ({ label: nameOf(group, entry), to: { ...from, column: entry.key } })),
      ...(laneMovable && lanes && from.lane !== undefined
        ? lanes
            .filter(({ key }) => key !== from.lane)
            .map((entry) => ({ label: t("table.group", { name: nameOf(sub, entry) }), to: { ...from, lane: entry.key } }))
        : []),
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
        const target = targets[index];
        if (target) moveCard(item, from, target.to);
      },
    );
  }

  // Dragging: touch and hold a card (or a column's title), then move. The board takes the touch over from the card.
  const measure = () => root.current?.measureInWindow((x, y) => (origin.current = { x, y }));
  function spotAt(x: number, y: number): Spot | undefined {
    const index = columnAt(x, scrollX.current, width, columns.length);
    const column = columns[index];
    if (!column) return;
    if (!lanes) return { column: column.key };
    const tops = lanes.map((_, i) => laneTops.current.get(i) ?? Infinity);
    const lane = lanes[laneAt(y - headerHeight.current + scrollY.current, tops)];
    return { column: column.key, lane: lane?.key };
  }
  function track(x: number, y: number) {
    point.current = { x, y };
    ghost.setValue({ x: x - grab.current.x, y: y - grab.current.y });
    const spot = spotAt(x, y);
    const current = overRef.current;
    if (spot?.column !== current?.column || spot?.lane !== current?.lane) {
      overRef.current = spot;
      setOver(spot);
    }
  }
  function scrollStep() {
    frame.current = undefined;
    if (!dragRef.current) return;
    const step = edgeScroll(point.current.x, size.width);
    const max = Math.max(0, contentWidth - size.width);
    const next = Math.max(0, Math.min(max, scrollX.current + step));
    if (step && next !== scrollX.current) {
      scrollX.current = next;
      if (lanes) laneScroll.current?.scrollTo({ x: next, animated: false });
      else columnList.current?.scrollToOffset({ offset: next, animated: false });
      track(point.current.x, point.current.y);
    }
    frame.current = requestAnimationFrame(scrollStep);
  }
  function lift(next: Drag, event: GestureResponderEvent, cardWidth: number) {
    const { pageX, pageY, locationX, locationY } = event.nativeEvent;
    measure();
    grab.current = { x: Math.min(locationX, cardWidth), y: locationY };
    dragRef.current = next;
    responder.current = false;
    setDrag(next);
    track(pageX - origin.current.x, pageY - origin.current.y);
    frame.current ??= requestAnimationFrame(scrollStep);
  }
  function finish(drop: boolean) {
    const current = dragRef.current;
    const spot = overRef.current;
    dragRef.current = undefined;
    overRef.current = undefined;
    responder.current = false;
    if (frame.current !== undefined) cancelAnimationFrame(frame.current);
    frame.current = undefined;
    setDrag(undefined);
    setOver(undefined);
    if (!drop || !current || !spot) return;
    if (current.kind === "card") moveCard(current.item, current.from, { column: spot.column, lane: current.from.lane === undefined ? undefined : spot.lane });
    else if (current.key !== spot.column) {
      const from = columns.findIndex(({ key }) => key === current.key);
      const to = columns.findIndex(({ key }) => key === spot.column);
      moveColumn(current.key, spot.column, to > from);
    }
  }
  // A touch and hold that ends without moving leaves the card as the responder: end the drag there.
  const release = () => requestAnimationFrame(() => dragRef.current && !responder.current && finish(false));
  useEffect(
    () => () => {
      if (frame.current !== undefined) cancelAnimationFrame(frame.current);
    },
    [],
  );

  function cardMove(item: WindowRow, spot: Spot): CardMove {
    const disabled = moveReason(item);
    const index = columns.findIndex(({ key }) => key === spot.column);
    const quick = [columns[index - 1], columns[index + 1]].flatMap((entry) =>
      entry ? [{ label: t("mobileBoard.moveToColumn", { name: nameOf(group, entry) }), run: () => moveCard(item, spot, { ...spot, column: entry.key }) }] : [],
    );
    return {
      disabled,
      choose: () => chooseMove(item, spot),
      quick,
      lift: disabled ? undefined : (event) => lift({ kind: "card", item, from: spot, title: item.row.row.title || t("common.untitled") }, event, width),
      release,
    };
  }

  if (!group) {
    return <Text style={[styles.note, { color: colors.labelSecondary[scheme] }]}>{t("mobileBoard.noGroup")}</Text>;
  }

  const renderCard = (item: WindowRow, spot: Spot) => (
    <BoardCard
      info={info}
      item={item}
      properties={cardProperties}
      rowActions={rowActions}
      group={spot.column === ALL_CARDS ? undefined : spot.column}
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
      create={creatable ? () => rowActions.create?.(flat ? undefined : column.key) : undefined}
      move={
        orderable
          ? {
              left: index > 0 ? () => moveColumn(column.key, columns[index - 1]!.key, false) : undefined,
              right: index < columns.length - 1 ? () => moveColumn(column.key, columns[index + 1]!.key, true) : undefined,
              lift: (event) => lift({ kind: "column", key: column.key }, event, width),
              release,
            }
          : undefined
      }
      lifted={drag?.kind === "column" && drag.key === column.key}
    />
  );
  const newCard = (column: ViewGroup, lane?: ViewGroup) =>
    creatable && (
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={t("mobileBoard.newCardIn", { name: flat ? column.label : nameOf(group, column) })}
        onPress={() => rowActions.create?.(flat ? undefined : column.key, laneMovable ? lane?.key : undefined)}
        style={({ pressed }) => [styles.new, pressed && { backgroundColor: colors.fillPressed[scheme] }]}
      >
        <NativeShellSymbol name="plus" color={colors.labelSecondary[scheme]} style={styles.plus} />
        <Text numberOfLines={1} style={[styles.newLabel, { color: colors.labelSecondary[scheme] }]}>
          {t("board.new")}
        </Text>
      </Pressable>
    );
  const highlight = (spot: Spot) => !!drag && over?.column === spot.column && (spot.lane === undefined || over.lane === spot.lane) && drag.kind === "card";
  const columnDrop = (key: string) => drag?.kind === "column" && over?.column === key && drag.key !== key;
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
        <CardFace title={drag.title} row={drag.item.row.row} values={cardValues(drag.item, cardProperties.slice(0, 3), format, account, t)} scale={scale} />
      );
    })();

  return (
    <View
      ref={root}
      style={styles.pane}
      onLayout={measure}
      onStartShouldSetResponderCapture={() => !!dragRef.current}
      onMoveShouldSetResponderCapture={() => !!dragRef.current}
      onResponderGrant={() => (responder.current = true)}
      onResponderMove={({ nativeEvent }) => track(nativeEvent.pageX - origin.current.x, nativeEvent.pageY - origin.current.y)}
      onResponderRelease={() => finish(true)}
      onResponderTerminate={() => finish(false)}
      onResponderTerminationRequest={() => false}
    >
      {flat && <Text style={[styles.note, { color: colors.labelSecondary[scheme] }]}>{t("mobileBoard.flat")}</Text>}
      {lanes ? (
        <ScrollView
          ref={laneScroll}
          horizontal
          scrollEnabled={!drag}
          scrollEventThrottle={16}
          onScroll={({ nativeEvent }) => (scrollX.current = nativeEvent.contentOffset.x)}
          contentContainerStyle={{ width: Math.max(size.width, contentWidth) }}
        >
          <View style={styles.pane}>
            <View style={styles.headers} onLayout={({ nativeEvent }) => (headerHeight.current = nativeEvent.layout.height)}>
              {columns.map((column, index) => (
                <View key={column.key} style={[styles.headerCell, { width }, columnDrop(column.key) && { backgroundColor: colors.dropInside[scheme] }]}>
                  {header(column, index)}
                </View>
              ))}
            </View>
            <FlatList
              data={lanes}
              keyExtractor={({ key }) => key}
              scrollEnabled={!drag}
              scrollEventThrottle={16}
              onScroll={({ nativeEvent }) => (scrollY.current = nativeEvent.contentOffset.y)}
              windowSize={5}
              extraData={[snapshot, drag, over, scheme, folds.size]}
              renderItem={({ item: lane, index }) => (
                <View
                  style={[styles.lane, { borderColor: colors.separator[scheme] }]}
                  onLayout={({ nativeEvent }) => laneTops.current.set(index, nativeEvent.layout.y)}
                >
                  <LaneHeader
                    lane={lane}
                    prop={sub!}
                    name={nameOf(sub, lane)}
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
                          cards={snapshot.cards.get(boardCellKey(lane.key, column.key))}
                          highlighted={highlight({ column: column.key, lane: lane.key })}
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
          getItemLayout={(_, index) => ({ length: width + columnGap, offset: (width + columnGap) * index, index })}
          initialNumToRender={Math.ceil(size.width / (width + columnGap)) + 1}
          windowSize={5}
          extraData={[snapshot, drag, over, scheme, width]}
          renderItem={({ item: column, index }) => (
            <BoardColumn
              column={column}
              width={width}
              windows={windows}
              cards={snapshot.cards.get(column.key)}
              scrollEnabled={!drag}
              highlighted={highlight({ column: column.key }) || columnDrop(column.key)}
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
    </View>
  );
}

function ColumnChip({ prop, column, name }: { prop?: DatabaseProperty; column: ViewGroup; name: string }) {
  const { scheme } = useAccountPresentation();
  const option = prop?.config.options?.find(({ id }) => id === column.key);
  const chip = option && optionChip[option.color ?? "gray"];
  return (
    <Text
      numberOfLines={1}
      style={[
        styles.columnName,
        { color: colors.labelPrimary[scheme] },
        chip && styles.chip,
        chip && { color: chip.label[scheme], backgroundColor: chip.fill[scheme] },
      ]}
    >
      {name}
    </Text>
  );
}

function ColumnHeader({
  column,
  prop,
  name,
  create,
  move,
  lifted,
}: {
  column: ViewGroup;
  prop?: DatabaseProperty;
  name: string;
  create?: () => void;
  move?: { left?: () => void; right?: () => void; lift: (event: GestureResponderEvent) => void; release: () => void };
  lifted: boolean;
}) {
  const { scheme, t } = useAccountPresentation();
  const items = [
    create && { id: "new", title: t("mobileBoard.newCardIn", { name }), symbol: "plus", group: "create", run: create },
    move && { id: "left", title: t("mobileBoard.moveColumnLeft"), symbol: "arrow.left", group: "move", disabled: !move.left, run: move.left },
    move && { id: "right", title: t("mobileBoard.moveColumnRight"), symbol: "arrow.right", group: "move", disabled: !move.right, run: move.right },
  ].filter((item): item is NonNullable<typeof item> => !!item);
  const actions = items.filter((item) => !item.disabled && item.run);
  return (
    <View style={[styles.header, lifted && { opacity: 0.4 }]}>
      <Pressable
        accessible
        accessibilityRole="header"
        accessibilityLabel={t("mobileBoard.column", { name, count: column.count })}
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
          label={t("mobileBoard.columnActions") + ", " + name}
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
  open,
  toggle,
  up,
  down,
}: {
  lane: ViewGroup;
  prop: DatabaseProperty;
  name: string;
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
        accessibilityLabel={t("mobileBoard.lane", { name, count: lane.count })}
        accessibilityHint={t(open ? "table.collapseGroup" : "table.expandGroup")}
        accessibilityActions={actions.map(({ title }, index) => ({ name: String(index), label: title }))}
        onAccessibilityAction={({ nativeEvent }) => actions[Number(nativeEvent.actionName)]?.run?.()}
        onPress={toggle}
        style={styles.headerTitle}
      >
        <NativeShellSymbol name={open ? "chevron.down" : "chevron.right"} color={colors.labelSecondary[scheme]} style={styles.chevron} />
        <ColumnChip prop={prop} column={lane} name={name} />
        <Text style={[styles.count, { color: colors.labelSecondary[scheme] }]}>{lane.count}</Text>
      </Pressable>
      {!!items.length && (
        <PageMenu
          scheme={scheme}
          label={t("mobileBoard.groupActions") + ", " + name}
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
  highlighted,
  estimate,
  header,
  footer,
  render,
}: {
  column: ViewGroup;
  width: number;
  windows?: BoardWindows;
  cards?: ReadonlyMap<number, WindowRow>;
  scrollEnabled: boolean;
  highlighted: boolean;
  estimate: number;
  header: ReactNode;
  footer: ReactNode;
  render: (item: WindowRow) => ReactNode;
}) {
  const { scheme } = useAccountPresentation();
  const { key, count } = column;
  const shown = useRef({ first: 0, last: 12 });
  const request = useCallback(() => windows?.setRange(key, columnRange(shown.current.first, shown.current.last, count)), [windows, key, count]);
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
  return (
    <View style={[styles.column, { width, backgroundColor: (highlighted ? colors.dropInside : colors.fillSecondary)[scheme] }]}>
      {header}
      <VirtualizedList
        style={styles.pane}
        contentContainerStyle={styles.cards}
        data={cards}
        getItem={getItem}
        getItemCount={() => count}
        keyExtractor={(item, index) => (typeof item === "number" ? "slot:" + index : item.row.row.id)}
        renderItem={({ item }) => (typeof item === "number" ? <CardPlaceholder height={estimate} /> : render(item))}
        extraData={render}
        initialNumToRender={10}
        windowSize={7}
        scrollEnabled={scrollEnabled}
        onViewableItemsChanged={onViewable.current}
        viewabilityConfig={viewability}
        ListFooterComponent={footer ? <View>{footer}</View> : undefined}
      />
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
  highlighted,
  estimate,
  render,
  footer,
}: {
  cellKey: string;
  count: number;
  width: number;
  windows?: BoardWindows;
  cards?: ReadonlyMap<number, WindowRow>;
  highlighted: boolean;
  estimate: number;
  render: (item: WindowRow) => ReactNode;
  footer: ReactNode;
}) {
  const { scheme, t } = useAccountPresentation();
  const [limit, setLimit] = useState<number>(laneBatch.first);
  const end = Math.min(limit, count);
  useEffect(() => {
    windows?.setRange(cellKey, { start: 0, end });
  }, [windows, cellKey, end]);
  useEffect(() => () => windows?.setRange(cellKey, { start: 0, end: 0 }), [windows, cellKey]);
  const more = Math.min(laneBatch.more, count - end);
  return (
    <View style={[styles.column, styles.cell, { width, backgroundColor: (highlighted ? colors.dropInside : colors.fillSecondary)[scheme] }]}>
      {Array.from({ length: end }, (_, index) => {
        const item = cards?.get(index);
        return <View key={item?.row.row.id ?? "slot:" + index}>{item ? render(item) : <CardPlaceholder height={estimate} />}</View>;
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
  chevron: { width: 12, height: 14 },
  new: { flexDirection: "row", alignItems: "center", gap: space[1], minHeight: hitTarget.min, paddingHorizontal: space[2], borderRadius: radius.control },
  newLabel: { fontSize: typography.cardBody.size, flexShrink: 1 },
  plus: { width: 15, height: 15 },
  lane: { borderTopWidth: StyleSheet.hairlineWidth, paddingTop: space[1] },
  laneHeader: { flexDirection: "row", alignItems: "center", alignSelf: "flex-start", maxWidth: 480, minHeight: hitTarget.min },
  cells: { flexDirection: "row", alignItems: "flex-start" },
  ghost: { position: "absolute", left: 0, top: 0, overflow: "hidden" },
});
