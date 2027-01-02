import { useEffect, useMemo, useState, type ReactNode } from "react";
import { Image, Pressable, ScrollView, StyleSheet, Text, View } from "react-native";
import { NativeShellSymbol } from "../../modules/shell";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import type { AccountIdentity } from "../connection/types";
import { ProjectionStatus, useProjection } from "../database/ProjectionAction";
import { colors, hitTarget, optionChip, pageTypeGlyph, radius, shadow, space, typography } from "../design/tokens";
import { dateTimeFormat, intlLocale } from "../reuse/i18n";
import { formatMentionDate } from "../reuse/tasks";
import { resolvePageType } from "../reuse/sidebar";
import { fixedCell, mayChangeRow } from "../database/model/rights";
import type { CalendarSource } from "../reuse/database";
import { useShell } from "../shell/context";
import { pageTitle } from "../sidebar/model";
import type { SyncEngine } from "../sync";
import type { PageFrame } from "../sync/types";
import { TaskLine, rowPosition, taskLocator } from "../tasks/TasksView";
import type { TaskRow } from "../tasks/model";
import { taskToday } from "../tasks/replica";
import { homeTasks, today as localToday, upcomingEvents, type UpcomingSource } from "./model";
import { useDatabaseWindow, useHomeTasks } from "./useHomeData";
import { emojiIcon } from "../icons/display";
import { useCustomIconImage } from "../icons/images";

/** Frame of a widget: a small title with an icon, optional tools at the trailing end (web `Widget`). */
export function Widget({ symbol, title, tools, children }: { symbol: string; title: ReactNode; tools?: ReactNode; children: ReactNode }) {
  const { scheme } = useAccountPresentation();
  const secondary = colors.labelSecondary[scheme];
  return (
    <View style={styles.widget}>
      <View style={styles.widgetHeader}>
        <NativeShellSymbol name={symbol} color={secondary} style={styles.widgetSymbol} />
        <Text
          accessibilityRole="header"
          numberOfLines={1}
          dynamicTypeRamp={typography.inspectorSection.textStyle}
          style={[styles.widgetTitle, { color: secondary }]}
        >
          {title}
        </Text>
        {tools && <View style={styles.tools}>{tools}</View>}
      </View>
      {children}
    </View>
  );
}

/** The dashed box a widget shows when it has nothing to list (web `empty`). */
export function EmptyNote({ children }: { children: ReactNode }) {
  const { scheme } = useAccountPresentation();
  return (
    <View style={[styles.empty, { borderColor: colors.separatorStrong[scheme] }]}>
      <Text dynamicTypeRamp={typography.cardBody.textStyle} style={[styles.emptyText, { color: colors.labelSecondary[scheme] }]}>
        {children}
      </Text>
    </View>
  );
}

function ToolLink({ label, onPress }: { label: string; onPress(): void }) {
  const { scheme } = useAccountPresentation();
  return (
    <Pressable
      accessibilityRole="link"
      onPress={onPress}
      hitSlop={space[3]}
      style={({ pressed }) => [styles.tool, pressed && { backgroundColor: colors.fillPressed[scheme] }]}
    >
      <Text dynamicTypeRamp={typography.cardMeta.textStyle} style={[styles.toolText, { color: colors.labelSecondary[scheme] }]}>
        {label}
      </Text>
    </Pressable>
  );
}

/** A page's own icon (an emoji, or a custom icon's cached image) or its type's symbol. */
export function PageGlyph({ page, size }: { page: Pick<PageFrame, "icon" | "kind" | "pageType">; size: number }) {
  const { scheme } = useAccountPresentation();
  const image = useCustomIconImage(page.icon);
  if (image) return <Image accessible={false} source={{ uri: image }} resizeMode="contain" style={{ width: size, height: size, borderRadius: size / 8 }} />;
  if (emojiIcon(page.icon))
    return (
      <Text style={{ fontSize: size, lineHeight: size * 1.2 }} accessible={false}>
        {page.icon}
      </Text>
    );
  const type = page.kind === "database" ? "database" : resolvePageType(page.kind, page.pageType);
  const glyph = pageTypeGlyph[type as keyof typeof pageTypeGlyph] ?? pageTypeGlyph.unknown;
  return <NativeShellSymbol name={glyph.sfSymbol} color={colors.labelTertiary[scheme]} style={{ width: size, height: size }} />;
}

/** Cards of the pages opened lately, from the device's catalog (web `RecentPagesView`). */
export function RecentPagesWidget({ pages, visits }: { pages: readonly PageFrame[]; visits: Readonly<Record<string, string>> }) {
  const { t, scheme, locale, dateOrder } = useAccountPresentation();
  const { open } = useShell();
  const short = useMemo(() => dateTimeFormat({ day: "numeric", month: "short" }, intlLocale(locale, dateOrder)), [locale, dateOrder]);
  const shown = pages.slice(0, 12);
  return (
    <Widget symbol="clock" title={t("widget.recent")}>
      {!shown.length ? (
        <EmptyNote>{t("widget.recentEmpty")}</EmptyNote>
      ) : (
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.cards}>
          {shown.map((page) => {
            const title = pageTitle(page, t);
            const visited = visits[page.id];
            const when = visited ? short.format(new Date(visited)) : undefined;
            return (
              <Pressable
                key={page.id}
                accessibilityRole="link"
                accessibilityLabel={[title, when].filter(Boolean).join(", ")}
                onPress={() => open({ type: "page", id: page.id })}
                style={({ pressed }) => [
                  styles.card,
                  styles.cardShadow,
                  { borderColor: colors.separator[scheme], backgroundColor: (pressed ? colors.fillPressed : colors.background)[scheme] },
                ]}
              >
                <View style={[styles.cardCover, { backgroundColor: colors.fillSecondary[scheme] }]} />
                <View style={styles.cardBody}>
                  <PageGlyph page={page} size={22} />
                  <Text numberOfLines={2} dynamicTypeRamp={typography.cardBody.textStyle} style={[styles.cardTitle, { color: colors.labelPrimary[scheme] }]}>
                    {title}
                  </Text>
                  {when && (
                    <Text dynamicTypeRamp={typography.cardMeta.textStyle} style={[styles.cardMeta, { color: colors.labelTertiary[scheme] }]}>
                      {when}
                    </Text>
                  )}
                </View>
              </Pressable>
            );
          })}
        </ScrollView>
      )}
    </Widget>
  );
}

/** The reader's starred pages, two columns when there is room (web `FavoritesListView`). */
export function FavoritesWidget({ pages }: { pages: readonly PageFrame[] }) {
  const { t, scheme } = useAccountPresentation();
  const { open } = useShell();
  return (
    <Widget symbol="star" title={t("favorites.title")}>
      {!pages.length ? (
        <EmptyNote>{t("widget.favoritesEmpty")}</EmptyNote>
      ) : (
        <View style={styles.grid}>
          {pages.map((page) => (
            <Pressable
              key={page.id}
              accessibilityRole="link"
              onPress={() => open({ type: "page", id: page.id })}
              style={({ pressed }) => [styles.favorite, pressed && { backgroundColor: colors.fillPressed[scheme] }]}
            >
              <View style={styles.favoriteGlyph}>
                <PageGlyph page={page} size={16} />
              </View>
              <Text numberOfLines={1} dynamicTypeRamp={typography.cardBody.textStyle} style={[styles.favoriteTitle, { color: colors.labelPrimary[scheme] }]}>
                {pageTitle(page, t)}
              </Text>
            </Pressable>
          ))}
        </View>
      )}
    </Widget>
  );
}

type TasksProps = { engine?: SyncEngine; available: boolean; supported: boolean; offline: boolean; limit: number };

/** The first to-dos still to do, from every page: the dated ones first, soonest first (web `TasksListView`). */
export function TasksWidget({ engine, available, supported, offline, limit }: TasksProps) {
  const { t, locale, dateOrder } = useAccountPresentation();
  const { open } = useShell();
  const { snapshot, failed } = useHomeTasks(engine, available && supported);
  const [changeFailed, setChangeFailed] = useState(false);
  const { shown, more } = useMemo(() => homeTasks(snapshot?.rows ?? [], limit), [snapshot, limit]);
  const now = new Date();
  const today = taskToday(now);
  const seeAll = () => open({ type: "destination", id: "tasks" });

  function toggle(row: TaskRow) {
    if (!engine || row.readOnly) return;
    setChangeFailed(false);
    void engine
      .queueTask(row, undefined, new Date())
      .then(async () => {
        if (!offline) await engine.syncTaskChanges();
      })
      .catch(() => setChangeFailed(true));
  }

  let state: string | undefined;
  if (!supported) state = t("mobileTasks.unavailable");
  else if (!available) state = t("mobileTasks.accessPaused");
  else if (!snapshot?.context) state = t(failed ? "mobileTasks.readFailed" : offline ? "mobileTasks.connect" : "common.loading");
  return (
    <Widget symbol="checklist" title={t("tasks.title")} tools={<ToolLink label={t("tasks.seeAll")} onPress={seeAll} />}>
      {state ? (
        <EmptyNote>{state}</EmptyNote>
      ) : !shown.length ? (
        <EmptyNote>{t("widget.tasksEmpty")}</EmptyNote>
      ) : (
        <View>
          {shown.map((row, index) => (
            <TaskLine
              key={row.id}
              row={row}
              position={rowPosition(index, shown.length)}
              date={row.value.date ? formatMentionDate(row.value.date, now, locale, dateOrder) || undefined : undefined}
              overdue={!!row.value.date && row.value.date.slice(0, 10) < today}
              showPage
              selected={false}
              open={() => open({ type: "page", id: row.pageId, locator: taskLocator(row) })}
              toggle={() => toggle(row)}
            />
          ))}
        </View>
      )}
      {changeFailed && <EmptyNote>{t("tasks.changed")}</EmptyNote>}
      {more > 0 && <ToolLink label={t("tasks.more", { count: more })} onPress={seeAll} />}
    </Widget>
  );
}

type DatabaseWidgetProps = { identity: AccountIdentity; online: boolean; offline: boolean };

/** Loads one source database of the Upcoming widget and reports its rows. */
function UpcomingSourceLoader({
  identity,
  online,
  source,
  report,
}: {
  identity: AccountIdentity;
  online: boolean;
  source: CalendarSource;
  report(databaseId: string, value: UpcomingSource | "loading" | "missing"): void;
}) {
  const { model, selection, window, failed } = useDatabaseWindow(identity, source.databaseId, null, 250);
  const status = useProjection({ model, selection, online });
  const value = useMemo<UpcomingSource | "loading" | "missing">(
    () =>
      window
        ? {
            source,
            databaseId: source.databaseId,
            title: window.info.schema.database?.title ?? "",
            properties: window.info.schema.properties,
            rows: window.rows.map(({ row }) => row),
          }
        : !failed && status.message === "common.loading"
          ? "loading"
          : "missing",
    [window, failed, status.message, source],
  );
  useEffect(() => report(source.databaseId, value), [report, source.databaseId, value]);
  return !window && status.retry ? <ProjectionStatus {...status} /> : null;
}

/** Dated rows of some databases in the next days, soonest first (web `UpcomingEventsView`). */
export function UpcomingWidget({ identity, online, offline, sources, days }: DatabaseWidgetProps & { sources: readonly CalendarSource[]; days: number }) {
  const { t, scheme, locale, dateOrder } = useAccountPresentation();
  const { open } = useShell();
  type Sources = Readonly<Record<string, UpcomingSource | "loading" | "missing">>;
  const [state, setLoaded] = useState<{ identity: AccountIdentity; loaded: Sources }>();
  const loaded = state?.identity === identity ? state.loaded : {};
  const report = useMemo(
    () => (databaseId: string, value: UpcomingSource | "loading" | "missing") =>
      setLoaded((current) => {
        const previous = current?.identity === identity ? current.loaded : {};
        return previous[databaseId] === value ? current : { identity, loaded: { ...previous, [databaseId]: value } };
      }),
    [identity],
  );
  const format = useMemo(() => intlLocale(locale, dateOrder), [locale, dateOrder]);
  const today = localToday();
  const ready = sources.flatMap((source) => {
    const value = loaded[source.databaseId];
    return value && typeof value === "object" ? [value] : [];
  });
  const missing = sources.filter((source) => loaded[source.databaseId] === "missing").length;
  const pending = sources.some((source) => !loaded[source.databaseId] || loaded[source.databaseId] === "loading");
  const time = dateTimeFormat({ hour: "2-digit", minute: "2-digit" }, format);
  const events = upcomingEvents(ready, today, days, (iso) => time.format(new Date(iso)));
  const byDay = [...new Set(events.map((event) => event.day))];
  const tomorrow = shiftDay(today, 1);
  const dayFormat = dateTimeFormat({ weekday: "long", day: "numeric", month: "long" }, format);
  const label = (day: string) =>
    day === today ? t("calendar.today") : day === tomorrow ? t("widget.tomorrow") : capitalise(dayFormat.format(new Date(`${day}T00:00:00`)));
  return (
    <Widget symbol="calendar.badge.clock" title={t("widget.upcoming")}>
      {sources.map((source) => (
        <UpcomingSourceLoader key={source.databaseId} identity={identity} online={online} source={source} report={report} />
      ))}
      {!sources.length ? (
        <EmptyNote>{t("calendarBlock.emptyReadOnly")}</EmptyNote>
      ) : !events.length ? (
        <EmptyNote>
          {pending && !offline
            ? t("common.loading")
            : missing > 0 || (pending && offline)
              ? t(offline ? "mobileDownloads.unavailableOffline" : "mobileDatabase.loadFailed")
              : t("widget.upcomingEmpty", { count: days })}
        </EmptyNote>
      ) : (
        <View style={[styles.box, { borderColor: colors.separator[scheme] }]}>
          {byDay.map((day, index) => (
            <View key={day} style={[styles.day, index > 0 && { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.separator[scheme] }]}>
              <Text
                dynamicTypeRamp={typography.cardMeta.textStyle}
                style={[styles.dayLabel, { color: (day === today ? colors.danger : colors.labelSecondary)[scheme] }, day === today && styles.bold]}
              >
                {label(day)}
              </Text>
              <View style={styles.dayEvents}>
                {events
                  .filter((event) => event.day === day)
                  .map((event) => (
                    <Pressable
                      key={event.key}
                      accessibilityRole="link"
                      onPress={() => open({ type: "page", id: event.row.id, databaseId: event.key.split(":")[0] })}
                      style={({ pressed }) => [styles.event, pressed && { backgroundColor: colors.fillPressed[scheme] }]}
                    >
                      <View style={[styles.eventBar, { backgroundColor: optionChip[event.color].fill[scheme] }]} />
                      <Text
                        numberOfLines={1}
                        dynamicTypeRamp={typography.cardBody.textStyle}
                        style={[styles.eventTitle, { color: colors.labelPrimary[scheme] }]}
                      >
                        {emojiIcon(event.row.icon)?.concat(" ")}
                        {event.row.title.trim() || t("common.untitled")}
                      </Text>
                      <Text dynamicTypeRamp={typography.cardMeta.textStyle} style={[styles.eventMeta, { color: colors.labelTertiary[scheme] }]}>
                        {[event.time, event.database.trim() || t("common.untitled")].filter(Boolean).join(" · ")}
                      </Text>
                    </Pressable>
                  ))}
              </View>
            </View>
          ))}
        </View>
      )}
      {missing > 0 && !!events.length && <Text style={[styles.meta, { color: colors.labelSecondary[scheme] }]}>{t("mobileHome.partial")}</Text>}
    </Widget>
  );
}

const shiftDay = (day: string, days: number) => {
  const date = new Date(`${day}T00:00:00`);
  date.setDate(date.getDate() + days);
  return localToday(date);
};
const capitalise = (text: string) => text.charAt(0).toLocaleUpperCase() + text.slice(1);

/** The first rows of a database view; a checkbox column can be ticked from here (web `DatabaseRowsView`). */
export function DatabaseRowsWidget({
  identity,
  online,
  offline,
  databaseId,
  viewId,
  limit,
  send,
}: DatabaseWidgetProps & { databaseId: string | null; viewId: string | null; limit: number; send(): void }) {
  const { t } = useAccountPresentation();
  if (!databaseId)
    return (
      <Widget symbol="checklist" title={t("widget.rows")}>
        <EmptyNote>{t("calendarBlock.emptyReadOnly")}</EmptyNote>
      </Widget>
    );
  return <DatabaseRows identity={identity} online={online} offline={offline} databaseId={databaseId} viewId={viewId} limit={limit} send={send} />;
}

function DatabaseRows({
  identity,
  online,
  databaseId,
  viewId,
  limit,
  send,
}: DatabaseWidgetProps & { databaseId: string; viewId: string | null; limit: number; send(): void }) {
  const { t, scheme } = useAccountPresentation();
  const { open } = useShell();
  const { model, selection, title: name, window, failed } = useDatabaseWindow(identity, databaseId, viewId, limit);
  const status = useProjection({ model, selection, online });
  const info = window?.info;
  const database = info?.schema.database;
  const check = info?.schema.properties.find((property) => property.type === "checkbox");
  const title = info ? (
    <>
      {emojiIcon(database?.icon)?.concat(" ")}
      {database?.title.trim() || t("common.untitled")}
      {info.view && info.views.length > 1 ? ` · ${info.view.name}` : ""}
    </>
  ) : (
    name || t("widget.rows")
  );
  const rows = window?.rows ?? [];
  return (
    <Widget symbol="tablecells" title={title} tools={info && !info.schema.part && <ToolLink label={t("common.open")} onPress={() => open({ type: "page", id: databaseId })} />}>
      {!window ? (
        <ProjectionStatus {...status} message={failed ? "mobileDatabase.loadFailed" : status.message} />
      ) : !rows.length ? (
        <EmptyNote>{t("widget.rowsEmpty")}</EmptyNote>
      ) : (
        <View style={[styles.box, { borderColor: colors.separator[scheme] }]}>
          {rows.slice(0, limit).map(({ row }, index) => {
            const done = !!check && row.values[check.id] === true;
            const canTick = !!check && !!info && mayChangeRow(info.schema, row) && !fixedCell(info.schema, check.id);
            return (
              <View key={row.id} style={[styles.dbRow, index > 0 && { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: colors.separator[scheme] }]}>
                {check && (
                  <Pressable
                    accessibilityRole="checkbox"
                    accessibilityLabel={check.name}
                    accessibilityState={{ checked: done, disabled: !canTick }}
                    disabled={!canTick}
                    onPress={() => {
                      if (!model) return;
                      void model
                        .setCells(selection, row.id, { [check.id]: !done })
                        .then(send)
                        .catch(() => undefined);
                    }}
                    style={styles.check}
                  >
                    <NativeShellSymbol
                      name={done ? "checkmark.square.fill" : "square"}
                      color={(canTick ? colors.tint : colors.labelTertiary)[scheme]}
                      style={styles.checkSymbol}
                    />
                  </Pressable>
                )}
                <Pressable
                  accessibilityRole="link"
                  onPress={() => open({ type: "page", id: row.id, databaseId })}
                  style={({ pressed }) => [styles.dbLink, pressed && { backgroundColor: colors.fillPressed[scheme] }]}
                >
                  <Text
                    numberOfLines={1}
                    dynamicTypeRamp={typography.cardBody.textStyle}
                    style={[styles.eventTitle, { color: (done ? colors.labelTertiary : colors.labelPrimary)[scheme] }, done && styles.struck]}
                  >
                    {emojiIcon(row.icon)?.concat(" ")}
                    {row.title.trim() || t("common.untitled")}
                  </Text>
                </Pressable>
              </View>
            );
          })}
          {(info?.count ?? 0) > limit && !info?.schema.part && (
            <Pressable
              accessibilityRole="link"
              onPress={() => open({ type: "page", id: databaseId })}
              style={[styles.dbMore, { borderTopColor: colors.separator[scheme] }]}
            >
              <Text dynamicTypeRamp={typography.cardMeta.textStyle} style={[styles.meta, { color: colors.labelSecondary[scheme] }]}>
                {t("widget.more", { count: (info?.count ?? 0) - limit })}
              </Text>
            </Pressable>
          )}
        </View>
      )}
    </Widget>
  );
}

const styles = StyleSheet.create({
  widget: { marginVertical: space[4] },
  widgetHeader: { flexDirection: "row", alignItems: "center", gap: space[2], marginBottom: space[2], minHeight: hitTarget.pointerOnlyMin },
  widgetSymbol: { width: 15, height: 15 },
  widgetTitle: { flexShrink: 1, fontSize: typography.inspectorSection.size, fontWeight: "500" },
  tools: { marginLeft: "auto", flexDirection: "row", alignItems: "center", gap: space[1] },
  tool: { minHeight: hitTarget.pointerOnlyMin, justifyContent: "center", paddingHorizontal: space[2], borderRadius: radius.control, alignSelf: "flex-start" },
  toolText: { fontSize: typography.cardMeta.size },
  empty: { borderWidth: 1, borderStyle: "dashed", borderRadius: radius.popover, paddingHorizontal: space[3], paddingVertical: space[4] },
  emptyText: { fontSize: typography.cardBody.size },
  cards: { gap: space[3], paddingBottom: space[2], paddingHorizontal: space[1] },
  card: { width: 144, minHeight: 132, borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.card, overflow: "hidden" },
  cardShadow: {
    shadowColor: shadow.card.color,
    shadowOpacity: shadow.card.opacity,
    shadowRadius: shadow.card.radius,
    shadowOffset: { width: 0, height: shadow.card.offsetY },
  },
  cardCover: { height: 48 },
  cardBody: { flex: 1, marginTop: -space[4], paddingHorizontal: space[3], paddingBottom: space[3], gap: space[1] },
  cardTitle: { fontSize: typography.cardBody.size, fontWeight: "500" },
  meta: { fontSize: typography.cardMeta.size },
  cardMeta: { fontSize: typography.cardMeta.size, marginTop: "auto" },
  eventMeta: { fontSize: typography.cardMeta.size, marginLeft: "auto", flexShrink: 0, paddingLeft: space[2] },
  grid: { flexDirection: "row", flexWrap: "wrap" },
  favorite: {
    flexBasis: "50%",
    minWidth: 240,
    flexGrow: 1,
    flexDirection: "row",
    alignItems: "center",
    gap: space[2],
    minHeight: hitTarget.min,
    paddingHorizontal: space[2],
    borderRadius: radius.control,
  },
  favoriteGlyph: { width: 20, alignItems: "center" },
  favoriteTitle: { flexShrink: 1, fontSize: typography.cardBody.size },
  box: { borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.card, overflow: "hidden" },
  day: { flexDirection: "row", gap: space[4], paddingHorizontal: space[3], paddingVertical: space[2] },
  dayLabel: { width: 160, paddingTop: space[3], fontSize: typography.cardMeta.size },
  bold: { fontWeight: "600" },
  dayEvents: { flex: 1, minWidth: 0 },
  event: { flexDirection: "row", alignItems: "center", gap: space[2], minHeight: hitTarget.min, paddingHorizontal: space[1], borderRadius: radius.control },
  eventBar: { width: 4, height: 12, borderRadius: radius.capsule },
  eventTitle: { flexShrink: 1, fontSize: typography.cardBody.size },
  dbRow: { flexDirection: "row", alignItems: "center", paddingHorizontal: space[1] },
  dbLink: { flex: 1, minHeight: hitTarget.min, justifyContent: "center", paddingHorizontal: space[2], borderRadius: radius.control },
  dbMore: { minHeight: hitTarget.min, justifyContent: "center", paddingHorizontal: space[3], borderTopWidth: StyleSheet.hairlineWidth },
  check: { width: hitTarget.min, height: hitTarget.min, alignItems: "center", justifyContent: "center" },
  checkSymbol: { width: 20, height: 20 },
  struck: { textDecorationLine: "line-through" },
});
