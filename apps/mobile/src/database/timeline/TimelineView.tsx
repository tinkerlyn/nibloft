import { useEffect, useMemo, useRef, useState, type ComponentProps, type ComponentRef, type ReactNode } from "react";
import { AccessibilityInfo, Alert, Animated, Pressable, StyleSheet, Text, View } from "react-native";
import { NativePopoverAnchor, NativeSegmented } from "../../../modules/popover";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { PageAction, PageMenu } from "../../design/PageAction";
import { colors, hitTarget, radius, space, typography } from "../../design/tokens";
import {
  daysBetween,
  dependencyProps,
  intlLocale,
  isTimelineTick,
  localDay,
  shiftDate,
  subItemProps,
  TIMELINE_SCALES,
  timelineDays,
  timelineDependencies,
  timelineDragRange,
  timelineEditValue,
  timelineRange,
  timelineStart,
  timelineStep,
  timelineToday,
  type CellValue,
  type DatabaseRow,
  type DateValue,
  type TimelineEdit,
  type TimelineScale,
  type ViewConfig,
} from "../../reuse/database";
import { fullDay, mediumDay } from "../calendar/format";
import { CellEditor, type CellEditorHandle } from "../cells";
import { cellFormat, cellValue, cellWriteReason } from "../cells/core/value";
import { Lifted, useDrag } from "../drag/useDrag";
import { GroupLabel } from "../GroupLabel";
import { HoldLive } from "../HoldLive";
import { GalleryIcon } from "../gallery/GalleryPreview";
import { calendarProperty } from "../model/calendar";
import { rowMenu, type RowMenuItem } from "../rowActions";
import { RecyclingRows } from "../table/RecyclingRows";
import type { RendererProps } from "../table/TableView";
import type { Slot, WindowRow } from "../table/window";
import { timelineArrows, type BarSpot, type TimelineArrow } from "./arrows";
import { failureText } from "../refusals";
import { barBox, RESIZABLE_BAR, timelineLayout, WIDE_BAR } from "./layout";

type Props = RendererProps & {
  weekStartsOn: 0 | 1;
  /** Saves view settings (the scale); absent when this person can't change the view, or the database is locked. */
  configure?: (patch: ViewConfig) => Promise<void>;
};

type Drag = { rowId: string; kind: TimelineEdit; startIndex: number; title: string };
type Editing = { rowId: string; propertyId: string };

const dateOf = (day: string) => new Date(`${day}T00:00:00`);
const ids = (value: CellValue | undefined): string[] => (Array.isArray(value) ? (value as string[]) : []);
const EDGE = 14;

/**
 * A database's timeline view, as the web's: each row a line with its bar from its start to its end date, a scale of
 * days, weeks or months, and arrows from each row to the rows waiting on it. Bars are dragged (touch and hold) to move
 * them, and by their ends to change the start or the end; every row's menu also changes its dates, and what it waits
 * on, without dragging.
 */
export function TimelineView(props: Props) {
  const [width, setWidth] = useState(0);
  return (
    <View style={styles.pane} onLayout={({ nativeEvent }) => setWidth(nativeEvent.layout.width)}>
      {width > 0 && <Timeline key={JSON.stringify([props.info.schema.databaseId, props.info.view?.id])} {...props} width={width} />}
    </View>
  );
}

function Timeline({
  info,
  source,
  rows,
  range,
  anchor,
  onRange,
  groupFold,
  rowActions,
  scale: fontScale,
  weekStartsOn,
  configure,
  width,
}: Props & { width: number }) {
  const { scheme, t, locale, dateOrder } = useAccountPresentation();
  const language = intlLocale(locale, null);
  const config = info.view?.config ?? {};
  const properties = info.schema.properties;
  const prop = calendarProperty(properties, config);
  const groupBy = properties.find(({ id }) => id === config.groupBy);
  const deps = dependencyProps(properties);
  const sub = subItemProps(properties);
  // The scale is saved in the view when its settings can be changed, else it only lasts on this screen.
  const [localScale, setLocalScale] = useState<TimelineScale>(config.timelineScale ?? "week");
  const scale: TimelineScale = configure ? (config.timelineScale ?? "week") : localScale;
  const setScale = (next: TimelineScale) => {
    if (next === scale) return;
    if (configure) void configure({ timelineScale: next }).catch((error: unknown) => Alert.alert(failureText(error, t)));
    else setLocalScale(next);
  };
  const metrics = timelineLayout(width, scale, fontScale);
  const { px, span, titleWidth, rowHeight } = metrics;
  const today = localDay(new Date());
  const [from, setFrom] = useState(() => timelineStart(today));
  const days = useMemo(() => timelineDays(from, scale), [from, scale]);
  const last = days[days.length - 1]!;
  const contentWidth = titleWidth + span * px;
  const [editing, setEditing] = useState<Editing>();
  const [bodyHeight, setBodyHeight] = useState(0);
  const scrollX = useRef(new Animated.Value(0)).current;
  const scrollXRef = useRef(0);
  const scroller = useRef<ComponentRef<typeof Animated.ScrollView>>(null);

  // Today a quarter of the way in, when it is shown.
  useEffect(() => {
    const offset = daysBetween(from, today);
    if (offset < 0 || offset >= span) return;
    const x = Math.max(0, Math.min(offset * px - (width - titleWidth) / 4, contentWidth - width));
    scroller.current?.scrollTo({ x, animated: false });
  }, [from, px, span, today, width, titleWidth, contentWidth]);

  const editableDates = (rowId: string, row: WindowRow["row"]) =>
    !!prop && prop.type === "date" && !cellWriteReason(info, rowActions.canEdit(row.row), prop, cellValue(row, prop), row.marks[prop.id]);
  const commitDate = (rowId: string, title: string, next: DateValue) => {
    if (!prop) return;
    void rowActions
      .commit(rowId, prop, next)
      .then(() => AccessibilityInfo.announceForAccessibility(t("mobileTimeline.moved", { title, dates: datesText(next) })))
      .catch((error: unknown) => Alert.alert(failureText(error, t)));
  };
  /** Dates in full for VoiceOver ("Monday, December 14, 2026"), shorter on screen ("Dec 14, 2026"). */
  const datesText = (value: DateValue | null | undefined, spoken = true) => {
    if (!value?.start) return t("mobileTimeline.noDate");
    const name = spoken ? (day: string) => fullDay(language, day) : (day: string) => mediumDay(language, day);
    const first = value.start.slice(0, 10);
    const end = value.end?.slice(0, 10);
    return end && end !== first ? t("mobileCalendar.range", { start: name(first), end: name(end) }) : name(first);
  };

  const rowById = useMemo(() => {
    const map = new Map<string, { index: number; item: WindowRow }>();
    for (const [index, item] of rows) if (source.slotAt(index)?.kind === "row") map.set(item.row.row.id, { index, item });
    return map;
  }, [rows, source]);
  const valueOf = (rowId: string) => {
    const found = rowById.get(rowId);
    return found && prop ? (cellValue(found.item.row, prop) as DateValue | null) : null;
  };

  const { drag, over, lift, release, handlers } = useDrag<Drag, number>({
    spotAt: (x) => Math.floor((x + scrollXRef.current - titleWidth) / px),
    sameSpot: (a, b) => a === b,
    drop: (d, spot) => {
      const next = timelineEditValue(valueOf(d.rowId), d.kind, spot - d.startIndex);
      if (next) commitDate(d.rowId, d.title, next);
    },
  });
  const delta = drag && over !== undefined ? over - drag.startIndex : 0;

  /** The days a row's bar covers on screen, moved while it is dragged. */
  const shownRange = (row: DatabaseRow): [string, string] | null => {
    const covered = prop ? timelineRange(prop, row) : null;
    if (!covered) return null;
    return drag?.rowId === row.id ? timelineDragRange(covered, drag.kind, delta) : covered;
  };
  const bars = new Map<string, BarSpot>();
  for (const [id, { index, item }] of rowById) {
    const covered = shownRange(item.row.row);
    if (!covered || covered[1] < from || covered[0] > last) continue;
    const box = barBox(from, covered, px);
    bars.set(id, { index, left: titleWidth + box.left, right: titleWidth + box.left + box.width });
  }
  const arrows = deps
    ? timelineArrows(
        timelineDependencies(
          [...rowById.values()].map(({ item }) => item.row.row),
          deps.blocks.id,
        ),
        bars,
        rowHeight,
      )
    : new Map<string, TimelineArrow[]>();

  /** A row's dates, its parent and the rows it waits on. */
  const rowDetails = (item: WindowRow, spoken = true) => {
    const row = item.row.row;
    const parts = [prop ? datesText(cellValue(item.row, prop) as DateValue | null, spoken) : undefined];
    const titleOf = (id: string) => item.related[id]?.title || t("common.untitled");
    const parent = sub && ids(row.values[sub.parent.id])[0];
    if (parent) parts.push(t("mobileTimeline.parent", { title: titleOf(parent) }));
    const waits = deps ? ids(row.values[deps.blockedBy.id]) : [];
    if (waits.length) parts.push(t("mobileTimeline.waitsOn", { titles: waits.map(titleOf).join(", ") }));
    return parts.filter(Boolean).join(", ");
  };
  /** What VoiceOver says of a row: its title, then its details. */
  const rowLabel = (item: WindowRow) => [item.row.row.title || t("common.untitled"), rowDetails(item)].filter(Boolean).join(", ");

  const menuOf = (item: WindowRow, group: string | undefined) => {
    const row = item.row;
    const id = row.row.id;
    const title = row.row.title || t("common.untitled");
    const extra: RowMenuItem[] = [];
    const value = prop ? (cellValue(row, prop) as DateValue | null) : null;
    if (prop && editableDates(id, row)) {
      extra.push({
        id: "dates",
        title: t("mobileTimeline.changeDates"),
        symbol: "calendar",
        group: "timeline",
        run: () => setEditing({ rowId: id, propertyId: prop.id }),
      });
      if (value?.start) {
        const step = (days: -1 | 1) => () => {
          const next = timelineEditValue(value, "move", days);
          if (next) commitDate(id, title, next);
        };
        extra.push({ id: "earlier", title: t("mobileTimeline.earlier"), symbol: "chevron.left", group: "timeline", run: step(-1) });
        extra.push({ id: "later", title: t("mobileTimeline.later"), symbol: "chevron.right", group: "timeline", run: step(1) });
      }
    }
    if (deps) {
      const waits = ids(row.row.values[deps.blockedBy.id]);
      const reason = cellWriteReason(info, rowActions.canEdit(row.row), deps.blockedBy, waits, row.marks[deps.blockedBy.id]);
      if (!reason) {
        extra.push({
          id: "waits",
          title: t("mobileTimeline.waitsOnEdit"),
          symbol: "arrow.triangle.branch",
          group: "dependencies",
          run: () => setEditing({ rowId: id, propertyId: deps.blockedBy.id }),
        });
        for (const other of waits)
          extra.push({
            id: "stop:" + other,
            title: t("mobileTimeline.stopWaiting", { title: item.related[other]?.title || t("common.untitled") }),
            symbol: "xmark",
            group: "dependencies",
            run: () =>
              void rowActions
                .commit(
                  id,
                  deps.blockedBy,
                  waits.filter((w) => w !== other),
                )
                .catch((error: unknown) => Alert.alert(failureText(error, t))),
          });
      }
    }
    return rowMenu(t, info, row, rowActions, group, undefined, { omit: ["reorder"], extra });
  };

  const scaleControl = (
    <NativeSegmented
      accessibilityLabel={t("view.layout")}
      items={JSON.stringify(TIMELINE_SCALES.map((id) => ({ id, title: t(`timeline.${id}`) })))}
      selected={scale}
      onSelect={({ nativeEvent }) => setScale(nativeEvent.id as TimelineScale)}
      onContentWidth={ignore}
      style={{ height: hitTarget.min, width: Math.round(220 * Math.min(Math.max(fontScale, 1), 2)) }}
    />
  );
  const rangeTitle = t("mobileCalendar.range", { start: mediumDay(language, from), end: mediumDay(language, last) });
  const rangeLabel = t("mobileCalendar.range", { start: fullDay(language, from), end: fullDay(language, last) });
  const toolbar = (
    <View style={metrics.agenda || fontScale >= 1.3 ? styles.toolbarStacked : styles.toolbar}>
      <Text
        accessibilityRole="header"
        accessibilityLabel={rangeLabel}
        accessibilityLiveRegion="polite"
        numberOfLines={2}
        style={[styles.title, { color: colors.labelSecondary[scheme] }]}
      >
        {rangeTitle}
      </Text>
      <View style={styles.tools}>
        {scaleControl}
        <PageAction scheme={scheme} label={t("calendar.previous")} symbol="chevron.left" onPress={() => setFrom(timelineStep(from, scale, -1))} />
        <PageAction scheme={scheme} label={t("calendar.today")} title={t("calendar.today")} onPress={() => setFrom(timelineToday(today, scale))} />
        <PageAction scheme={scheme} label={t("calendar.next")} symbol="chevron.right" onPress={() => setFrom(timelineStep(from, scale, 1))} />
      </View>
    </View>
  );

  if (!prop) return <Text style={[styles.note, { color: colors.labelSecondary[scheme] }]}>{t("calendar.noDate")}</Text>;

  const editor = (item: WindowRow, display: ReactNode) => {
    const id = item.row.row.id;
    const property = editing?.rowId === id ? properties.find((p) => p.id === editing.propertyId) : undefined;
    if (!property) return null;
    const format = cellFormat(locale, dateOrder, { people: item.people, related: item.related, rollupTargets: info.rollupTargets });
    return (
      <TimelineEditor
        key={id + ":" + property.id}
        prop={property}
        value={cellValue(item.row, property)}
        format={format}
        rowId={id}
        rowTitle={item.row.row.title}
        commit={(next, ...rest) => rowActions.commit(id, property, next, undefined, ...rest)}
        retainDraft={rowActions.retainDraft}
        draftSlot={rowActions.draft?.(id, property.id)}
        display={display}
        done={() => setEditing((current) => (current === editing ? undefined : current))}
      />
    );
  };

  const groupHeader = (slot: Extract<Slot, { kind: "group" }>, sticky: boolean) => (
    <Animated.View
      style={[
        styles.groupLine,
        { width: Math.min(width, contentWidth), height: rowHeight, backgroundColor: colors.fillSecondary[scheme], borderColor: colors.separator[scheme] },
        sticky && { transform: [{ translateX: scrollX }] },
      ]}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: !slot.folded }}
        accessibilityLabel={t("table.group", { name: slot.group.label })}
        onPress={() => groupFold(slot.group.key, !slot.folded)}
        style={styles.groupButton}
      >
        <Text style={[styles.groupText, { color: colors.labelPrimary[scheme] }]}>{slot.folded ? "▸" : "▾"}</Text>
        <GroupLabel prop={groupBy} group={slot.group} style={styles.groupText} />
        <Text style={[styles.groupText, { color: colors.labelPrimary[scheme] }]}>· {slot.group.count}</Text>
      </Pressable>
    </Animated.View>
  );

  if (metrics.agenda) {
    // The largest text sizes: each row a full line with its dates, parent and what it waits on; no bars.
    // A title line and up to three lines of details.
    const agendaHeight = Math.ceil(fontScale * 1.3 * (typography.contentBody.size + typography.cardBody.size * 3) + space[2] * 2);
    return (
      <View style={styles.pane}>
        {toolbar}
        <RecyclingRows
          source={source}
          rows={rows}
          range={range}
          anchor={anchor}
          editingRowId={editing?.rowId}
          rowHeight={agendaHeight}
          width={width}
          onRange={onRange}
          render={(_index, slot, item) => {
            if (slot.kind === "group") return groupHeader(slot, false);
            if (slot.kind !== "row" || !item) return null;
            const row = item.row.row;
            const menu = menuOf(item, slot.group);
            const titleText = (
              <Text numberOfLines={1} style={[styles.agendaTitle, { color: colors.labelPrimary[scheme] }]}>
                {row.title || t("common.untitled")}
              </Text>
            );
            const details = (
              <Text numberOfLines={3} style={[styles.agendaDetails, { color: colors.labelSecondary[scheme] }]}>
                {rowDetails(item, false)}
              </Text>
            );
            return (
              <View style={[styles.agendaRow, { borderColor: colors.separator[scheme] }]}>
                <NativePopoverAnchor style={styles.flex} open={false} menu={menu.menu} onMenuAction={({ nativeEvent }) => menu.run(nativeEvent.id)}>
                  {editor(
                    item,
                    <View style={styles.agendaFace}>
                      {titleText}
                      {details}
                    </View>,
                  ) ?? (
                    <Pressable
                      accessibilityRole="button"
                      accessibilityLabel={rowLabel(item)}
                      accessibilityActions={menu.actions.map(({ label }, index) => ({ name: String(index), label }))}
                      onAccessibilityAction={({ nativeEvent }) => menu.actions[Number(nativeEvent.actionName)]?.run()}
                      onPress={() => rowActions.open(row.id)}
                      style={styles.agendaFace}
                    >
                      {titleText}
                      {details}
                    </Pressable>
                  )}
                </NativePopoverAnchor>
                <PageMenu
                  scheme={scheme}
                  label={t("mobileDatabase.rowActions") + ", " + (row.title || t("common.untitled"))}
                  symbol="ellipsis"
                  menu={menu.menu}
                  onPick={menu.run}
                />
              </View>
            );
          }}
        />
      </View>
    );
  }

  const todayLeft = today >= from && today <= last ? titleWidth + daysBetween(from, today) * px + px / 2 : undefined;
  const ink = { color: colors.labelPrimary[scheme] };
  const months = scale === "month" ? [] : days.filter((d, i) => i === 0 || dateOf(d).getDate() === 1);
  const tickLabel = (day: string) =>
    scale === "day"
      ? String(dateOf(day).getDate())
      : dateOf(day).toLocaleDateString(language, scale === "week" ? { day: "numeric", month: "short" } : { month: "short", year: "2-digit" });

  const header = (
    <View
      style={[styles.header, { height: metrics.headerHeight, width: contentWidth, borderColor: colors.separator[scheme] }]}
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
    >
      {months.map((m) => (
        <Text
          key={"m" + m}
          allowFontScaling={false}
          numberOfLines={1}
          style={[styles.month, { left: titleWidth + daysBetween(from, m) * px, fontSize: metrics.font, color: colors.labelSecondary[scheme] }]}
        >
          {capitalize(dateOf(m).toLocaleDateString(language, { month: "long", year: "numeric" }))}
        </Text>
      ))}
      {days
        .filter((day) => isTimelineTick(day, scale, weekStartsOn))
        .map((day) => (
          <Text
            key={day}
            allowFontScaling={false}
            numberOfLines={1}
            style={[
              styles.tick,
              {
                left: titleWidth + daysBetween(from, day) * px,
                fontSize: metrics.font,
                borderColor: colors.separator[scheme],
                color: colors.labelSecondary[scheme],
              },
              day === today && { color: colors.danger[scheme], fontWeight: "600" },
            ]}
          >
            {tickLabel(day)}
          </Text>
        ))}
      <Animated.View
        style={[
          styles.corner,
          { width: titleWidth, backgroundColor: colors.background[scheme], borderColor: colors.separator[scheme], transform: [{ translateX: scrollX }] },
        ]}
      />
    </View>
  );

  const renderRow = (index: number, slot: Slot, item?: WindowRow) => {
    if (slot.kind === "group") return groupHeader(slot, true);
    if (slot.kind !== "row") return null;
    const line = { height: rowHeight, width: contentWidth, borderColor: colors.separator[scheme] };
    const titleColumn = {
      width: titleWidth,
      backgroundColor: colors.background[scheme],
      borderColor: colors.separator[scheme],
      transform: [{ translateX: scrollX }],
    };
    if (!item)
      return (
        <View style={[styles.line, line]}>
          <Animated.View style={[styles.titleColumn, titleColumn]} />
        </View>
      );
    const row = item.row.row;
    const id = row.id;
    const title = row.title || t("common.untitled");
    const covered = shownRange(row);
    const visible = covered && covered[1] >= from && covered[0] <= last;
    const box = covered ? barBox(from, covered, px) : undefined;
    const editable = editableDates(id, item.row);
    const wide = !!box && box.width >= WIDE_BAR;
    const resizable = editable && !!box && box.width >= RESIZABLE_BAR;
    const dragging = drag?.rowId === id;
    const menu = menuOf(item, slot.group);
    const glyph = (!!row.icon || (!!row.pageType && row.pageType !== "document")) && <GalleryIcon row={row} size={metrics.font} />;
    const liftAt = (kind: TimelineEdit, offset: number) => (event: Parameters<NonNullable<ComponentProps<typeof Pressable>["onLongPress"]>>[0]) => {
      if (!box) return;
      lift({ rowId: id, kind, startIndex: Math.floor((box.left + offset + event.nativeEvent.locationX) / px), title }, event, box.width);
    };
    const titleFace = (
      <Text numberOfLines={1} allowFontScaling={false} style={[styles.rowTitle, { fontSize: metrics.font + 1 }, ink]}>
        {title}
      </Text>
    );
    return (
      <View style={[styles.line, line]}>
        {todayLeft !== undefined && <View pointerEvents="none" style={[styles.today, { left: todayLeft, backgroundColor: colors.danger[scheme] }]} />}
        {!covered && editable && (
          // A row without a date gets the day touched, as a click does on the web; VoiceOver uses "Change dates…".
          <Pressable
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
            onPress={({ nativeEvent }) => commitDate(id, title, { start: shiftDate(from, Math.floor(nativeEvent.locationX / px)), end: null })}
            style={[styles.emptyLane, { left: titleWidth, width: span * px }]}
          />
        )}
        {(arrows.get(id) ?? []).map((arrow) => (
          <Arrow key={arrow.key} arrow={arrow} color={(arrow.late ? colors.danger : colors.labelTertiary)[scheme]} />
        ))}
        {visible && box && !wide && (
          <View pointerEvents="none" style={[styles.after, { left: titleWidth + box.left + box.width + 6 }]}>
            <Text allowFontScaling={false} numberOfLines={1} style={{ fontSize: metrics.font, color: colors.labelSecondary[scheme] }}>
              {title}
            </Text>
          </View>
        )}
        {visible && box && (
          <Pressable
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
            onPress={() => rowActions.open(id)}
            onLongPress={editable ? liftAt("move", 0) : undefined}
            onPressOut={release}
            delayLongPress={350}
            style={({ pressed }) => [
              styles.bar,
              {
                left: titleWidth + box.left,
                width: box.width,
                top: (rowHeight - metrics.barHeight) / 2,
                height: metrics.barHeight,
                borderColor: colors.tint[scheme],
                backgroundColor: (pressed || dragging ? colors.fillPressed : colors.fillSelected)[scheme],
              },
              dragging && { borderWidth: 2 },
            ]}
          >
            {dragging && <Lifted release={release} />}
            {resizable && (
              <Pressable
                onLongPress={liftAt("start", 0)}
                onPressOut={release}
                delayLongPress={250}
                hitSlop={{ left: 8, top: 6, bottom: 6 }}
                style={[styles.edge, { left: 0 }]}
              />
            )}
            {wide && (
              // Touches land on the bar itself, so their location counts from its left end.
              <View pointerEvents="none" style={styles.barFace}>
                {glyph}
                <Text allowFontScaling={false} numberOfLines={1} style={[styles.barText, { fontSize: metrics.font }, ink]}>
                  {title}
                </Text>
              </View>
            )}
            {resizable && (
              <Pressable
                onLongPress={liftAt("end", box.width - EDGE)}
                onPressOut={release}
                delayLongPress={250}
                hitSlop={{ right: 8, top: 6, bottom: 6 }}
                style={[styles.edge, { right: 0 }]}
              />
            )}
          </Pressable>
        )}
        <Animated.View style={[styles.titleColumn, titleColumn]}>
          <NativePopoverAnchor style={styles.flex} open={false} menu={menu.menu} onMenuAction={({ nativeEvent }) => menu.run(nativeEvent.id)}>
            {editor(
              item,
              <View style={styles.titleButton}>
                {glyph}
                {titleFace}
              </View>,
            ) ?? (
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={rowLabel(item)}
                accessibilityHint={t("mobileTimeline.rowHint")}
                accessibilityActions={menu.actions.map(({ label }, i) => ({ name: String(i), label }))}
                onAccessibilityAction={({ nativeEvent }) => menu.actions[Number(nativeEvent.actionName)]?.run()}
                onPress={() => rowActions.open(id)}
                style={styles.titleButton}
              >
                {glyph}
                {titleFace}
              </Pressable>
            )}
          </NativePopoverAnchor>
          <PageMenu scheme={scheme} label={t("mobileDatabase.rowActions") + ", " + title} symbol="ellipsis" menu={menu.menu} onPick={menu.run} />
        </Animated.View>
      </View>
    );
  };

  return (
    <View style={styles.pane} {...handlers}>
      {toolbar}
      <Animated.ScrollView
        ref={scroller}
        horizontal
        style={styles.flex}
        scrollEnabled={!drag}
        showsHorizontalScrollIndicator={false}
        scrollEventThrottle={16}
        onLayout={({ nativeEvent }) => setBodyHeight(nativeEvent.layout.height)}
        onScroll={Animated.event([{ nativeEvent: { contentOffset: { x: scrollX } } }], {
          useNativeDriver: true,
          listener: (event: { nativeEvent: { contentOffset: { x: number } } }) => (scrollXRef.current = event.nativeEvent.contentOffset.x),
        })}
      >
        <View style={{ width: contentWidth, height: bodyHeight }}>
          {header}
          <View style={styles.flex}>
            <RecyclingRows
              source={source}
              rows={rows}
              range={range}
              anchor={anchor}
              editingRowId={editing?.rowId}
              rowHeight={rowHeight}
              width={contentWidth}
              onRange={onRange}
              render={renderRow}
            />
          </View>
        </View>
      </Animated.ScrollView>
      {drag && (
        <Text accessibilityLiveRegion="polite" style={[styles.dragNote, { color: colors.labelSecondary[scheme], backgroundColor: colors.background[scheme] }]}>
          {dragText(drag, delta, t)}
        </Text>
      )}
    </View>
  );
}

function dragText(drag: Drag, delta: number, t: ReturnType<typeof useAccountPresentation>["t"]) {
  const key = drag.kind === "move" ? "mobileTimeline.dragMove" : drag.kind === "start" ? "mobileTimeline.dragStart" : "mobileTimeline.dragEnd";
  return t(key, { title: drag.title, count: delta });
}

function Arrow({ arrow, color }: { arrow: TimelineArrow; color: string }) {
  return (
    <>
      {arrow.segments.map((s, i) => (
        <View key={i} pointerEvents="none" style={[styles.segment, { left: s.left, top: s.top, width: s.width, height: s.height, backgroundColor: color }]} />
      ))}
      <View pointerEvents="none" style={[styles.tip, { left: arrow.tip.x - 7, top: arrow.tip.y - 4, borderLeftColor: color }]} />
    </>
  );
}

function TimelineEditor({ done, ...props }: Omit<ComponentProps<typeof CellEditor>, "cancel" | "editorRef" | "returnKey"> & { done: () => void }) {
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

const ignore = () => undefined;
const capitalize = (text: string) => text.charAt(0).toLocaleUpperCase() + text.slice(1);

const styles = StyleSheet.create({
  pane: { flex: 1, minWidth: 0 },
  flex: { flex: 1 },
  note: { paddingVertical: space[2], fontSize: typography.cardBody.size },
  toolbar: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: space[2], paddingVertical: space[1] },
  toolbarStacked: { alignItems: "flex-start", rowGap: space[1], paddingVertical: space[1] },
  title: { flexGrow: 1, flexShrink: 1, fontSize: typography.cardBody.size },
  tools: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space[1] },
  header: { borderBottomWidth: StyleSheet.hairlineWidth },
  month: { position: "absolute", top: 4, paddingLeft: 4, fontWeight: "500" },
  tick: { position: "absolute", bottom: 4, paddingLeft: 4, borderLeftWidth: StyleSheet.hairlineWidth },
  corner: { position: "absolute", left: 0, top: 0, bottom: 0, borderRightWidth: StyleSheet.hairlineWidth },
  line: { borderBottomWidth: StyleSheet.hairlineWidth },
  titleColumn: { position: "absolute", left: 0, top: 0, bottom: 0, flexDirection: "row", alignItems: "center", borderRightWidth: StyleSheet.hairlineWidth },
  titleButton: { flex: 1, flexDirection: "row", alignItems: "center", gap: 4, paddingLeft: space[2], minHeight: hitTarget.min },
  rowTitle: { flexShrink: 1 },
  today: { position: "absolute", top: 0, bottom: 0, width: 1, opacity: 0.7 },
  emptyLane: { position: "absolute", top: 0, bottom: 0 },
  bar: { position: "absolute", justifyContent: "center", borderRadius: radius.control, borderWidth: StyleSheet.hairlineWidth, overflow: "hidden" },
  barFace: { flexDirection: "row", alignItems: "center", gap: 4, paddingHorizontal: 6 },
  barText: { flexShrink: 1 },
  edge: { position: "absolute", top: 0, bottom: 0, width: EDGE },
  after: { position: "absolute", top: 0, bottom: 0, maxWidth: 220, justifyContent: "center" },
  segment: { position: "absolute" },
  tip: {
    position: "absolute",
    width: 0,
    height: 0,
    borderTopWidth: 4,
    borderBottomWidth: 4,
    borderLeftWidth: 7,
    borderTopColor: "transparent",
    borderBottomColor: "transparent",
  },
  groupLine: { flexDirection: "row", alignItems: "center", borderBottomWidth: StyleSheet.hairlineWidth },
  groupButton: { flex: 1, flexDirection: "row", alignItems: "center", gap: space[1], minHeight: hitTarget.min, paddingHorizontal: space[3] },
  groupText: { fontSize: typography.cardBody.size, fontWeight: "500" },
  agendaRow: { flex: 1, flexDirection: "row", alignItems: "center", borderBottomWidth: StyleSheet.hairlineWidth },
  agendaFace: { flex: 1, justifyContent: "center", paddingHorizontal: space[3], paddingVertical: space[2] },
  agendaTitle: { fontSize: typography.contentBody.size, fontWeight: "600" },
  agendaDetails: { fontSize: typography.cardBody.size },
  dragNote: { position: "absolute", left: 0, right: 0, bottom: 0, padding: space[2], fontSize: typography.cardMeta.size, textAlign: "center" },
});
