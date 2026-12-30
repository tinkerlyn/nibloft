import { memo, useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from "react";
import {
  AccessibilityInfo,
  Alert,
  Animated,
  FlatList,
  Modal,
  Pressable,
  ScrollView,
  StyleSheet,
  Text,
  View,
  VirtualizedList,
  type GestureResponderEvent,
  type ListViewToken,
} from "react-native";
import { SafeAreaView } from "react-native-safe-area-context";
import { NativeMenuButton, NativePopoverAnchor, NativeSegmented, type PopoverConfiguration, type PopoverEvent } from "../../../modules/popover";
import { NativeShellSymbol } from "../../../modules/shell";
import { useAccountPresentation } from "../../account/preferences/AccountProvider";
import { PageAction } from "../../design/PageAction";
import { colors, hitTarget, radius, space, typography } from "../../design/tokens";
import { daysBetween, intlLocale, localDay, type CellValue, type DateValue, type ViewConfig } from "../../reuse/database";
import { dateDraft } from "../cells/advanced/date";
import { cellValue, cellWriteReason, writeReason } from "../cells/core/value";
import { dateContent } from "../cells/popover/content";
import { Lifted, useDrag } from "../drag/useDrag";
import { HoldLive } from "../HoldLive";
import { GalleryIcon } from "../gallery/GalleryPreview";
import type { ViewInfo } from "../model";
import {
  calendarDayKey,
  calendarPlacement,
  calendarProperty,
  calendarRange,
  canReschedule,
  dateOf,
  moveDate,
  stepAnchor,
  type CalendarMode,
} from "../model/calendar";
import { rowMenu, type RowActions, type RowMenuItem } from "../rowActions";
import type { WindowRow } from "../table/window";
import type { KeyedSnapshot, KeyedWindows } from "../windows/keyed";
import { calendarTitle, fullDay, shortDay, timeText, weekdayNames } from "./format";
import { failureKey } from "../refusals";
import { calendarLayout, cellCapacity, shownInCell, type CalendarMetrics } from "./layout";

export type CalendarWrite = { prop: NonNullable<ReturnType<typeof calendarProperty>>; value: CellValue; previous: CellValue };

export type CalendarProps = {
  info: ViewInfo;
  rowActions: RowActions;
  scale: number;
  weekStartsOn: 0 | 1;
  windows?: KeyedWindows;
  snapshot: KeyedSnapshot;
  /** Writes a new date through the database's write path (the account's offline queue), as a cell edit does. */
  move: (rowId: string, writes: readonly CalendarWrite[]) => Promise<void>;
  /** Saves view settings (month or week); absent when this person can't change the view. */
  configure?: (patch: ViewConfig) => Promise<void>;
  /** Adds a row with these values (its date on a day); absent when rows can't be added. */
  createWith?: (values: Record<string, CellValue>) => void;
};

/**
 * Rows placed on the days of a date property, a month or a week at a time, as on the web
 * (apps/web/src/database/Calendar.tsx): today and previous or next, a row added on a day, rows moved to another day
 * by dragging them (touch and hold) or with "Move to another day…". Only the days on screen read their rows. A full
 * day shows what fits and "+N more", which lists the whole day; at the largest text sizes the days become a list.
 */
export function CalendarView(props: CalendarProps) {
  const [size, setSize] = useState<{ width: number; height: number }>();
  return (
    <View style={styles.pane} onLayout={({ nativeEvent }) => setSize({ width: nativeEvent.layout.width, height: nativeEvent.layout.height })}>
      {size && size.width > 0 && <Calendar key={JSON.stringify([props.info.schema.databaseId, props.info.view?.id])} {...props} size={size} />}
    </View>
  );
}

const ignore = () => undefined;

type Drag = { item: WindowRow; day: string; title: string };
type Picking = { rowId: string; day: string; sheet: boolean };

/** What every entry needs from the calendar: its words, its actions and how it moves. */
type EntryTools = {
  info: ViewInfo;
  label: (item: WindowRow, day: string) => string;
  text: (item: WindowRow, day: string) => { time?: string; continued: boolean; end?: string; first: boolean; last: boolean };
  menu: (item: WindowRow, day: string, sheet: boolean) => ReturnType<typeof rowMenu> & { quick: { label: string; run: () => void }[] };
  disabled: (item: WindowRow) => string | undefined;
  lift: (item: WindowRow, day: string, event: GestureResponderEvent) => void;
  release: () => void;
  open: (rowId: string) => void;
  picking?: Picking;
  pick: (item: WindowRow, day: string, to: string) => void;
  stopPicking: () => void;
  lifted?: { rowId: string; day: string };
  metrics: CalendarMetrics;
  mondayFirst: boolean;
};

function Calendar({
  info: pageInfo,
  rowActions,
  scale,
  weekStartsOn,
  windows,
  snapshot,
  move,
  configure,
  createWith,
  size,
}: CalendarProps & { size: { width: number; height: number } }) {
  const { scheme, t, locale } = useAccountPresentation();
  const language = intlLocale(locale, null);
  const info = snapshot.info ?? pageInfo;
  const config = info.view?.config ?? {};
  const prop = calendarProperty(info.schema.properties, config);
  const [localMode, setLocalMode] = useState<CalendarMode>();
  const mode: CalendarMode = configure ? (config.calendarMode ?? "month") : (localMode ?? config.calendarMode ?? "month");
  const today = localDay(new Date());
  const [anchor, setAnchor] = useState(today);
  const days = useMemo(() => calendarRange(anchor, mode, weekStartsOn), [anchor, mode, weekStartsOn]);
  const title = calendarTitle(language, mode, anchor, days);
  const [gridTop, setGridTop] = useState(0);
  const metrics = calendarLayout(size, gridTop, days.length / 7, scale, mode);
  const movable = canReschedule(prop) && !writeReason(info) && info.ordering !== "disabled";
  const creatable = !!createWith && movable;
  const [picking, setPicking] = useState<Picking>();
  const [sheet, setSheet] = useState<string>();
  const scrollY = useRef(0);
  const weekdayHeight = useRef(0);
  const month = dateOf(anchor).getMonth();

  const announce = (text: string) => AccessibilityInfo.announceForAccessibility(text);
  const failed = (error: unknown) => Alert.alert(t(failureKey(error)));
  const count = (day: string) => info.cells?.[calendarDayKey(day)] ?? 0;
  const rowsOf = (day: string) => snapshot.rows.get(calendarDayKey(day));

  function setMode(next: CalendarMode) {
    if (next === mode) return;
    if (configure) void configure({ calendarMode: next }).catch(failed);
    else setLocalMode(next);
  }
  function reason(item: WindowRow) {
    if (!movable || !prop) return t("mobileDatabase.readOnly");
    const why = cellWriteReason(info, rowActions.canEdit(item.row.row.id), prop, cellValue(item.row, prop), item.row.marks[prop.id]);
    return why && t(why);
  }
  /** Moves a row by as many days as from one of its days to another, keeping its times: the web's drop. */
  function reschedule(item: WindowRow, from: string, to: string) {
    if (!prop || !canReschedule(prop) || from === to || reason(item)) return;
    const value = item.row.row.values[prop.id] as DateValue | null | undefined;
    if (!value?.start) return;
    const next = moveDate(value, daysBetween(from, to));
    const placed = calendarPlacement(prop, { ...item.row.row, values: { ...item.row.row.values, [prop.id]: next } });
    void move(item.row.row.id, [{ prop, value: next, previous: value }]).then(
      () => announce(t("mobileCalendar.moved", { day: shortDay(language, placed.first ?? to) })),
      failed,
    );
  }

  const { drag, over, lift, release, ghost, handlers } = useDrag<Drag, string>({
    spotAt(x, y) {
      const top = gridTop + weekdayHeight.current;
      if (metrics.agenda || y < top) return;
      const column = Math.max(0, Math.min(6, Math.floor(x / metrics.cellWidth)));
      const row = mode === "week" ? 0 : Math.max(0, Math.min(days.length / 7 - 1, Math.floor((y - top + scrollY.current) / metrics.rowHeight)));
      return days[row * 7 + column];
    },
    sameSpot: (a, b) => a === b,
    drop: (current, day) => reschedule(current.item, current.day, day),
  });

  const tools: EntryTools = {
    info,
    metrics,
    mondayFirst: weekStartsOn === 1,
    picking,
    lifted: drag && { rowId: drag.item.row.row.id, day: drag.day },
    open: rowActions.open,
    release,
    disabled: reason,
    stopPicking: () => setPicking(undefined),
    pick: (item, day, to) => {
      setPicking(undefined);
      reschedule(item, day, to);
    },
    lift: (item, day, event) => lift({ item, day, title: item.row.row.title || t("common.untitled") }, event, metrics.cellWidth),
    text(item, day) {
      const placed = prop ? calendarPlacement(prop, item.row.row) : undefined;
      const goesOn = !!placed && placed.first !== placed.last;
      const first = !goesOn || day === placed?.first;
      const last = !goesOn || day === placed?.last;
      const start = timeText(language, placed?.start);
      const end = timeText(language, placed?.end);
      return {
        time: first && start ? (!goesOn && end ? `${start}–${end}` : start) : undefined,
        continued: !first,
        end: goesOn && last && end ? end : undefined,
        first,
        last,
      };
    },
    label(item, day) {
      const name = item.row.row.title || t("common.untitled");
      const placed = prop ? calendarPlacement(prop, item.row.row) : undefined;
      const at = (when: string | undefined, iso: string | null | undefined) => {
        const time = timeText(language, iso);
        return [fullDay(language, when ?? day), time].filter(Boolean).join(", ");
      };
      const when =
        placed?.first && placed.last && placed.first !== placed.last
          ? t("mobileCalendar.range", { start: at(placed.first, placed.start), end: at(placed.last, placed.end) })
          : [fullDay(language, day), [timeText(language, placed?.start), timeText(language, placed?.end)].filter(Boolean).join("–")].filter(Boolean).join(", ");
      return `${name}, ${when}`;
    },
    menu(item, day, inSheet) {
      const disabled = reason(item);
      const extra: RowMenuItem[] = [
        {
          id: "move",
          title: t("mobileCalendar.moveToDay"),
          symbol: "calendar",
          group: "edit",
          disabled: !!disabled,
          subtitle: disabled,
          run: () => setPicking({ rowId: item.row.row.id, day, sheet: inSheet }),
        },
      ];
      const shift = (days: number) => () =>
        reschedule(item, day, localDay(new Date(dateOf(day).getFullYear(), dateOf(day).getMonth(), dateOf(day).getDate() + days)));
      return {
        ...rowMenu(t, info, item.row, rowActions, undefined, undefined, { omit: ["below", "reorder"], extra }),
        quick: disabled
          ? []
          : [
              { label: t("mobileCalendar.previousDay"), run: shift(-1) },
              { label: t("mobileCalendar.nextDay"), run: shift(1) },
            ],
      };
    },
  };

  if (!prop) return <Text style={[styles.note, { color: colors.labelSecondary[scheme] }]}>{t("calendar.noDate")}</Text>;

  const create = creatable ? (day: string) => createWith?.({ [prop.id]: { start: day, end: null } }) : undefined;
  const dayLabel = (day: string) =>
    t("mobileCalendar.dayRows", {
      day: day === today ? t("mobileCalendar.today", { day: fullDay(language, day) }) : fullDay(language, day),
      count: count(day),
    });
  const header = (day: string, outside: boolean) => (
    <DayHeader
      day={day}
      today={day === today}
      outside={outside}
      label={dayLabel(day)}
      show={() => setSheet(day)}
      add={create && (() => create(day))}
      addLabel={t("calendar.addOn", { day: shortDay(language, day) })}
      metrics={metrics}
    />
  );
  const weekdays = weekdayNames(language, days);
  const toolbar = (
    // With large text or a narrow pane the title gets a line of its own above the controls.
    <View style={metrics.agenda || scale >= 1.3 ? styles.toolbarStacked : styles.toolbar}>
      <Text accessibilityRole="header" accessibilityLiveRegion="polite" numberOfLines={2} style={[styles.title, { color: colors.labelPrimary[scheme] }]}>
        {title}
      </Text>
      <View style={styles.tools}>
        <NativeSegmented
          accessibilityLabel={t("view.layout")}
          items={JSON.stringify([
            { id: "month", title: t("calendar.month") },
            { id: "week", title: t("calendar.week") },
          ])}
          selected={mode}
          onSelect={({ nativeEvent }) => setMode(nativeEvent.id as CalendarMode)}
          onContentWidth={ignore}
          style={{ height: hitTarget.min, width: Math.round(170 * Math.min(Math.max(scale, 1), 2)) }}
        />
        <PageAction scheme={scheme} label={t("calendar.previous")} symbol="chevron.left" onPress={() => setAnchor(stepAnchor(anchor, mode, -1))} />
        <PageAction scheme={scheme} label={t("calendar.today")} title={t("calendar.today")} onPress={() => setAnchor(today)} />
        <PageAction scheme={scheme} label={t("calendar.next")} symbol="chevron.right" onPress={() => setAnchor(stepAnchor(anchor, mode, 1))} />
      </View>
    </View>
  );

  const ghostEntry = drag && (
    <Animated.View
      pointerEvents="none"
      accessibilityElementsHidden
      importantForAccessibility="no-hide-descendants"
      style={[
        styles.ghost,
        {
          width: metrics.cellWidth - 2 * space[1],
          borderColor: colors.separatorStrong[scheme],
          backgroundColor: colors.background[scheme],
          transform: ghost.getTranslateTransform(),
        },
      ]}
    >
      <Text allowFontScaling={false} numberOfLines={1} style={[styles.entryText, { fontSize: metrics.entryFont, color: colors.labelPrimary[scheme] }]}>
        {drag.title}
      </Text>
    </Animated.View>
  );

  const shown = metrics.agenda ? (mode === "month" ? days.filter((day) => dateOf(day).getMonth() === month) : days) : days;
  return (
    <View style={styles.pane} {...handlers}>
      {toolbar}
      {info.ordering === "disabled" && <Text style={[styles.note, { color: colors.labelSecondary[scheme] }]}>{t("mobileCalendar.partial")}</Text>}
      {metrics.agenda ? (
        <FlatList
          data={shown}
          keyExtractor={(day) => day}
          windowSize={5}
          extraData={[snapshot, picking, scheme]}
          renderItem={({ item: day }) => (
            <AgendaDay
              day={day}
              count={count(day)}
              windows={windows}
              rows={rowsOf(day)}
              tools={tools}
              label={dayLabel(day)}
              today={day === today}
              add={create && (() => create(day))}
              addLabel={t("calendar.addOn", { day: shortDay(language, day) })}
            />
          )}
        />
      ) : (
        <View style={styles.pane} onLayout={({ nativeEvent }) => setGridTop(nativeEvent.layout.y)}>
          <View
            style={[styles.weekdays, { borderColor: colors.separator[scheme] }]}
            onLayout={({ nativeEvent }) => (weekdayHeight.current = nativeEvent.layout.height)}
            accessibilityElementsHidden
            importantForAccessibility="no-hide-descendants"
          >
            {weekdays.map((name, index) => (
              <Text key={index} numberOfLines={1} style={[styles.weekday, { width: metrics.cellWidth, color: colors.labelSecondary[scheme] }]}>
                {name}
              </Text>
            ))}
          </View>
          {mode === "week" ? (
            <View style={[styles.week, { borderColor: colors.separator[scheme] }]}>
              {days.map((day) => (
                <WeekColumn
                  key={day}
                  day={day}
                  count={count(day)}
                  windows={windows}
                  rows={rowsOf(day)}
                  tools={tools}
                  over={over === day}
                  scrollEnabled={!drag}
                  header={header(day, false)}
                />
              ))}
            </View>
          ) : (
            <ScrollView
              scrollEnabled={!drag && metrics.scrolls}
              scrollEventThrottle={16}
              onScroll={({ nativeEvent }) => (scrollY.current = nativeEvent.contentOffset.y)}
            >
              {Array.from({ length: days.length / 7 }, (_, week) => (
                <View key={days[week * 7]} style={[styles.weekRow, { height: metrics.rowHeight, borderColor: colors.separator[scheme] }]}>
                  {days.slice(week * 7, week * 7 + 7).map((day) => (
                    <MonthCell
                      key={day}
                      day={day}
                      count={count(day)}
                      windows={windows}
                      rows={rowsOf(day)}
                      tools={tools}
                      over={over === day}
                      outside={dateOf(day).getMonth() !== month}
                      header={header(day, dateOf(day).getMonth() !== month)}
                      dayName={shortDay(language, day)}
                      more={() => setSheet(day)}
                    />
                  ))}
                </View>
              ))}
            </ScrollView>
          )}
        </View>
      )}
      {ghostEntry}
      {sheet && (
        <DaySheet
          day={sheet}
          title={fullDay(language, sheet)}
          count={count(sheet)}
          windows={windows}
          rows={rowsOf(sheet)}
          tools={tools}
          add={create && (() => create(sheet))}
          addLabel={t("calendar.addOn", { day: shortDay(language, sheet) })}
          close={() => setSheet(undefined)}
        />
      )}
    </View>
  );
}

function DayHeader({
  day,
  today,
  outside,
  label,
  show,
  add,
  addLabel,
  metrics,
}: {
  day: string;
  today: boolean;
  outside: boolean;
  label: string;
  show: () => void;
  add?: () => void;
  addLabel: string;
  metrics: CalendarMetrics;
}) {
  const { scheme, t } = useAccountPresentation();
  const color = today ? colors.onBadge[scheme] : outside ? colors.labelQuaternary[scheme] : colors.labelSecondary[scheme];
  return (
    <View style={[styles.dayHeader, { height: metrics.headerHeight }]}>
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={label}
        accessibilityHint={t("mobileCalendar.showDay")}
        onPress={show}
        hitSlop={{ top: 6, bottom: 6, left: 6, right: 6 }}
        style={styles.dayButton}
      >
        <Text
          allowFontScaling={false}
          style={[
            styles.dayNumber,
            {
              fontSize: metrics.entryFont,
              minWidth: metrics.headerHeight - 4,
              height: metrics.headerHeight - 4,
              lineHeight: metrics.headerHeight - 4,
              borderRadius: (metrics.headerHeight - 4) / 2,
              color,
            },
            today && { backgroundColor: colors.badge[scheme], fontWeight: "600" },
          ]}
        >
          {dateOf(day).getDate()}
        </Text>
      </Pressable>
      {add && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={addLabel}
          onPress={add}
          hitSlop={{ top: 8, bottom: 8, left: 8, right: 8 }}
          style={({ pressed }) => [
            styles.add,
            { height: metrics.headerHeight, width: metrics.headerHeight },
            pressed && { backgroundColor: colors.fillPressed[scheme] },
          ]}
        >
          <NativeShellSymbol name="plus" color={colors.labelTertiary[scheme]} style={{ width: metrics.entryFont, height: metrics.entryFont }} />
        </Pressable>
      )}
    </View>
  );
}

/** One row on one day: a short line in the grid; the day's list (`row`) gives each a full line and a menu. */
const Entry = memo(function Entry({
  item,
  day,
  tools,
  row,
  sheet = false,
}: {
  item: WindowRow;
  day: string;
  tools: EntryTools;
  row?: boolean;
  sheet?: boolean;
}) {
  const { scheme, t, locale } = useAccountPresentation();
  const { metrics } = tools;
  const { row: record } = item.row;
  const title = record.title || t("common.untitled");
  const text = tools.text(item, day);
  const menu = tools.menu(item, day, sheet);
  const disabled = tools.disabled(item);
  const actions = [...menu.actions, ...menu.quick];
  const lifted = tools.lifted?.rowId === record.id && tools.lifted.day === day;
  const picking = tools.picking?.rowId === record.id && tools.picking.day === day && tools.picking.sheet === sheet;
  const face = (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={tools.label(item, day)}
      accessibilityHint={disabled ? undefined : t("mobileCalendar.moveHint")}
      accessibilityActions={actions.map(({ label }, index) => ({ name: String(index), label }))}
      onAccessibilityAction={({ nativeEvent }) => actions[Number(nativeEvent.actionName)]?.run()}
      onPress={() => tools.open(record.id)}
      onLongPress={disabled || row ? undefined : (event) => tools.lift(item, day, event)}
      onPressOut={row ? undefined : tools.release}
      delayLongPress={350}
      style={({ pressed }) => [
        row ? styles.rowFace : styles.entry,
        !row && { height: metrics.entryHeight, borderColor: colors.separator[scheme] },
        !row && !text.first && styles.continued,
        !row && !text.last && styles.continues,
        { backgroundColor: (pressed ? colors.fillPressed : colors.background)[scheme], opacity: lifted ? 0.4 : 1 },
      ]}
    >
      {lifted && <Lifted release={tools.release} />}
      {text.continued && (
        <Text
          allowFontScaling={!!row}
          style={[styles.time, { fontSize: row ? typography.cardBody.size : metrics.entryFont, color: colors.labelTertiary[scheme] }]}
        >
          ↳
        </Text>
      )}
      {(!!record.icon || (!!record.pageType && record.pageType !== "document")) && <GalleryIcon row={record} size={Math.round(metrics.entryFont)} />}
      {/* One line that truncates at its end, as the web's chip does: a long time range doesn't hide the title. */}
      {/* In the grid the size already follows the text size setting (calendarLayout), up to what a chip can hold. */}
      <Text
        allowFontScaling={!!row}
        numberOfLines={row ? 3 : 1}
        style={[styles.entryText, { fontSize: row ? typography.cardBody.size : metrics.entryFont, color: colors.labelPrimary[scheme] }]}
      >
        {!!text.time && (
          <Text allowFontScaling={!!row} style={[styles.time, { color: colors.labelSecondary[scheme] }]}>
            {text.time}{" "}
          </Text>
        )}
        {title}
        {!!text.end && (
          <Text allowFontScaling={!!row} style={[styles.time, { color: colors.labelSecondary[scheme] }]}>
            {" "}
            → {text.end}
          </Text>
        )}
      </Text>
    </Pressable>
  );
  const content = row ? (
    <View style={[styles.row, { borderColor: colors.separator[scheme] }]}>
      {face}
      <NativeMenuButton
        menu={menu.menu}
        symbol="ellipsis"
        label={t("mobileDatabase.rowActions") + ", " + title}
        color={colors.labelSecondary[scheme]}
        onMenuAction={({ nativeEvent }) => menu.run(nativeEvent.id)}
        style={styles.rowMenu}
      />
    </View>
  ) : (
    face
  );
  if (!picking) return content;
  const configuration: PopoverConfiguration = {
    kind: "date",
    scheme,
    title: t("mobileCalendar.moveEntry", { title }),
    done: t("common.close"),
    date: { ...dateContent(dateDraft({ start: day, end: null }), intlLocale(locale, null), tools.mondayFirst, t), dayOnly: true },
  };
  const onEvent = (event: PopoverEvent) => {
    if (event.type === "date" && /^\d{4}-\d{2}-\d{2}$/.test(event.start) && event.start !== day) tools.pick(item, day, event.start);
  };
  return (
    <NativePopoverAnchor
      open
      configuration={JSON.stringify(configuration)}
      onPopoverEvent={({ nativeEvent }) => onEvent(nativeEvent)}
      onDismiss={tools.stopPicking}
    >
      <HoldLive />
      {content}
    </NativePopoverAnchor>
  );
});

function EntryPlaceholder({ height }: { height: number }) {
  const { scheme } = useAccountPresentation();
  return <View style={[styles.entry, styles.placeholder, { height, borderColor: colors.separator[scheme], backgroundColor: colors.fillSecondary[scheme] }]} />;
}

/** Asks for a day's rows from `start` to `end` while shown, and lets them go after. */
function useDayRange(windows: KeyedWindows | undefined, day: string, start: number, end: number) {
  const key = calendarDayKey(day);
  useEffect(() => {
    windows?.setRange(key, { start, end });
  }, [windows, key, start, end]);
  useEffect(() => () => windows?.setRange(key, { start: 0, end: 0 }), [windows, key]);
}

/** A day of the month: its number, the rows that fit, and "+N more" for the rest. */
function MonthCell({
  day,
  count,
  windows,
  rows,
  tools,
  over,
  outside,
  header,
  dayName,
  more,
}: {
  day: string;
  count: number;
  windows?: KeyedWindows;
  rows?: ReadonlyMap<number, WindowRow>;
  tools: EntryTools;
  over: boolean;
  outside: boolean;
  header: ReactNode;
  dayName: string;
  more: () => void;
}) {
  const { scheme, t } = useAccountPresentation();
  const { metrics } = tools;
  const capacity = cellCapacity(metrics);
  const shown = shownInCell(count, capacity);
  useDayRange(windows, day, 0, shown);
  const hidden = count - shown;
  return (
    <View
      style={[
        styles.cell,
        { width: metrics.cellWidth, borderColor: colors.separator[scheme] },
        outside && { backgroundColor: colors.sidebarBackground[scheme] },
        over && { backgroundColor: colors.dropInside[scheme] },
      ]}
    >
      {header}
      {Array.from({ length: shown }, (_, index) => {
        const item = rows?.get(index);
        return item ? (
          <Entry key={item.row.row.id} item={item} day={day} tools={tools} />
        ) : (
          <EntryPlaceholder key={"slot:" + index} height={metrics.entryHeight} />
        );
      })}
      {hidden > 0 && (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t("mobileCalendar.more", { count: hidden }) + ", " + dayName}
          onPress={more}
          style={({ pressed }) => [styles.more, { height: metrics.entryHeight }, pressed && { backgroundColor: colors.fillPressed[scheme] }]}
        >
          <Text allowFontScaling={false} numberOfLines={1} style={[styles.moreText, { fontSize: metrics.entryFont, color: colors.labelSecondary[scheme] }]}>
            {t("mobileCalendar.more", { count: hidden })}
          </Text>
        </Pressable>
      )}
    </View>
  );
}

const viewability = { itemVisiblePercentThreshold: 1, minimumViewTime: 0 };
const getItem = (rows: ReadonlyMap<number, WindowRow> | undefined, index: number) => rows?.get(index) ?? index;

/** The rows of one day in a list that only reads and renders those near the screen, as the table recycles rows. */
function DayList({
  day,
  count,
  windows,
  rows,
  tools,
  row,
  sheet = false,
  scrollEnabled = true,
  footer,
}: {
  day: string;
  count: number;
  windows?: KeyedWindows;
  rows?: ReadonlyMap<number, WindowRow>;
  tools: EntryTools;
  row?: boolean;
  sheet?: boolean;
  scrollEnabled?: boolean;
  footer?: ReactNode;
}) {
  const [shown, setShown] = useState({ first: 0, last: 12 });
  const size = Math.max(8, shown.last - shown.first + 1);
  useDayRange(windows, day, Math.max(0, shown.first - size), Math.min(count, shown.last + 1 + size));
  const onViewable = useRef(({ viewableItems }: { viewableItems: ListViewToken[] }) => {
    const indexes = viewableItems.flatMap(({ index }) => (index == null ? [] : [index]));
    if (indexes.length) setShown({ first: Math.min(...indexes), last: Math.max(...indexes) });
  });
  const height = row ? hitTarget.min : tools.metrics.entryHeight;
  const render = useCallback(
    ({ item }: { item: WindowRow | number }) =>
      typeof item === "number" ? <EntryPlaceholder height={height} /> : <Entry item={item} day={day} tools={tools} row={row} sheet={sheet} />,
    [day, tools, row, sheet, height],
  );
  return (
    <VirtualizedList
      style={styles.pane}
      contentContainerStyle={row ? undefined : styles.dayEntries}
      data={rows}
      getItem={getItem}
      getItemCount={() => count}
      keyExtractor={(item, index) => (typeof item === "number" ? "slot:" + index : item.row.row.id)}
      renderItem={render}
      extraData={tools}
      initialNumToRender={12}
      windowSize={7}
      scrollEnabled={scrollEnabled}
      onViewableItemsChanged={onViewable.current}
      viewabilityConfig={viewability}
      ListFooterComponent={footer ? <View>{footer}</View> : undefined}
    />
  );
}

/** A day of the week: a full-height column of its rows. */
function WeekColumn({
  day,
  count,
  windows,
  rows,
  tools,
  over,
  scrollEnabled,
  header,
}: {
  day: string;
  count: number;
  windows?: KeyedWindows;
  rows?: ReadonlyMap<number, WindowRow>;
  tools: EntryTools;
  over: boolean;
  scrollEnabled: boolean;
  header: ReactNode;
}) {
  const { scheme } = useAccountPresentation();
  return (
    <View
      style={[
        styles.cell,
        styles.weekCell,
        { width: tools.metrics.cellWidth, borderColor: colors.separator[scheme] },
        over && { backgroundColor: colors.dropInside[scheme] },
      ]}
    >
      {header}
      <DayList day={day} count={count} windows={windows} rows={rows} tools={tools} scrollEnabled={scrollEnabled} />
    </View>
  );
}

const agendaBatch = { first: 20, more: 50 } as const;

/** At the largest text sizes: a day as a heading and its rows as full lines, the first ones, then more on request. */
function AgendaDay({
  day,
  count,
  windows,
  rows,
  tools,
  label,
  today,
  add,
  addLabel,
}: {
  day: string;
  count: number;
  windows?: KeyedWindows;
  rows?: ReadonlyMap<number, WindowRow>;
  tools: EntryTools;
  label: string;
  today: boolean;
  add?: () => void;
  addLabel: string;
}) {
  const { scheme, t, locale } = useAccountPresentation();
  const [limit, setLimit] = useState<number>(agendaBatch.first);
  const end = Math.min(limit, count);
  useDayRange(windows, day, 0, end);
  const more = Math.min(agendaBatch.more, count - end);
  return (
    <View style={[styles.agendaDay, { borderColor: colors.separator[scheme] }]}>
      <View style={styles.agendaHeader}>
        <Text
          accessibilityRole="header"
          accessibilityLabel={label}
          style={[styles.agendaTitle, { color: (today ? colors.badge : colors.labelPrimary)[scheme] }]}
        >
          {fullDay(intlLocale(locale, null), day)}
        </Text>
        {add && <PageAction scheme={scheme} label={addLabel} symbol="plus" onPress={add} />}
      </View>
      {Array.from({ length: end }, (_, index) => {
        const item = rows?.get(index);
        return item ? (
          <Entry key={item.row.row.id} item={item} day={day} tools={tools} row />
        ) : (
          <EntryPlaceholder key={"slot:" + index} height={hitTarget.min} />
        );
      })}
      {more > 0 && (
        <Pressable
          accessibilityRole="button"
          onPress={() => setLimit(limit + agendaBatch.more)}
          style={({ pressed }) => [styles.more, { minHeight: hitTarget.min }, pressed && { backgroundColor: colors.fillPressed[scheme] }]}
        >
          <Text style={[styles.moreText, { color: colors.tint[scheme] }]}>{t("mobileCalendar.showMore", { count: more })}</Text>
        </Pressable>
      )}
    </View>
  );
}

/** Every row of one day, from "+N more" or the day's number: full lines with their menus and a way to add one. */
function DaySheet({
  day,
  title,
  count,
  windows,
  rows,
  tools,
  add,
  addLabel,
  close,
}: {
  day: string;
  title: string;
  count: number;
  windows?: KeyedWindows;
  rows?: ReadonlyMap<number, WindowRow>;
  tools: EntryTools;
  add?: () => void;
  addLabel: string;
  close: () => void;
}) {
  const { scheme, t } = useAccountPresentation();
  return (
    <Modal visible animationType="slide" presentationStyle="formSheet" onRequestClose={close}>
      <SafeAreaView style={[styles.pane, { backgroundColor: colors.background[scheme] }]} onAccessibilityEscape={close}>
        <View style={[styles.sheetHeader, { borderColor: colors.separator[scheme] }]}>
          <Text accessibilityRole="header" numberOfLines={2} style={[styles.title, { color: colors.labelPrimary[scheme] }]}>
            {title}
          </Text>
          {add && (
            <PageAction
              scheme={scheme}
              label={addLabel}
              symbol="plus"
              onPress={() => {
                close();
                add();
              }}
            />
          )}
          <PageAction scheme={scheme} label={t("common.close")} title={t("common.close")} onPress={close} />
        </View>
        {count ? (
          <DayList day={day} count={count} windows={windows} rows={rows} tools={tools} row sheet />
        ) : (
          <Text style={[styles.note, styles.sheetNote, { color: colors.labelSecondary[scheme] }]}>{t("mobileCalendar.noRows")}</Text>
        )}
      </SafeAreaView>
    </Modal>
  );
}

const styles = StyleSheet.create({
  pane: { flex: 1, minWidth: 0 },
  note: { paddingVertical: space[2], fontSize: typography.cardBody.size },
  toolbar: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", columnGap: space[2], paddingVertical: space[1] },
  title: { flexGrow: 1, flexShrink: 1, fontSize: typography.toolbarTitle.size, fontWeight: typography.toolbarTitle.weight },
  toolbarStacked: { alignItems: "flex-start", rowGap: space[1], paddingVertical: space[1] },
  tools: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space[1] },
  weekdays: { flexDirection: "row", borderBottomWidth: StyleSheet.hairlineWidth },
  weekday: { textAlign: "center", paddingVertical: space[1], fontSize: typography.cardMeta.size },
  weekRow: { flexDirection: "row", borderBottomWidth: StyleSheet.hairlineWidth },
  week: { flex: 1, flexDirection: "row", borderBottomWidth: StyleSheet.hairlineWidth },
  cell: { padding: space[1], gap: 2, borderRightWidth: StyleSheet.hairlineWidth, overflow: "hidden" },
  weekCell: { flex: 1 },
  dayHeader: { flexDirection: "row", alignItems: "center", justifyContent: "space-between" },
  dayButton: { flexShrink: 1 },
  dayNumber: { textAlign: "center", paddingHorizontal: 4, overflow: "hidden" },
  add: { alignItems: "center", justifyContent: "center", borderRadius: radius.control },
  entry: {
    flexDirection: "row",
    alignItems: "center",
    gap: 3,
    paddingHorizontal: space[1],
    borderRadius: radius.chip,
    borderWidth: StyleSheet.hairlineWidth,
    overflow: "hidden",
  },
  // Over several days, an entry runs to the edges of the days it continues into.
  continued: { marginLeft: -space[1], borderLeftWidth: 0, borderTopLeftRadius: 0, borderBottomLeftRadius: 0 },
  continues: { marginRight: -space[1], borderRightWidth: 0, borderTopRightRadius: 0, borderBottomRightRadius: 0 },
  placeholder: { borderStyle: "dashed" },
  entryText: { flexShrink: 1 },
  time: { fontVariant: ["tabular-nums"] },
  more: { justifyContent: "center", paddingHorizontal: space[1], borderRadius: radius.control },
  moreText: { fontSize: typography.cardMeta.size, fontWeight: "500" },
  dayEntries: { gap: 2, paddingBottom: space[2] },
  row: { flexDirection: "row", alignItems: "center", borderBottomWidth: StyleSheet.hairlineWidth },
  rowFace: {
    flex: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: space[2],
    minHeight: hitTarget.min,
    paddingHorizontal: space[3],
    paddingVertical: space[1],
  },
  rowMenu: { width: hitTarget.min, height: hitTarget.min },
  agendaDay: { borderTopWidth: StyleSheet.hairlineWidth, paddingVertical: space[1] },
  agendaHeader: { flexDirection: "row", alignItems: "center", gap: space[2] },
  agendaTitle: { flex: 1, fontSize: typography.cardBody.size, fontWeight: "600" },
  sheetHeader: { flexDirection: "row", alignItems: "center", gap: space[2], padding: space[3], borderBottomWidth: StyleSheet.hairlineWidth },
  sheetNote: { paddingHorizontal: space[3] },
  ghost: {
    position: "absolute",
    left: 0,
    top: 0,
    height: 30,
    justifyContent: "center",
    paddingHorizontal: space[1],
    borderRadius: radius.chip,
    borderWidth: StyleSheet.hairlineWidth,
    shadowColor: "#000",
    shadowOpacity: 0.2,
    shadowRadius: 12,
    shadowOffset: { width: 0, height: 6 },
  },
});
