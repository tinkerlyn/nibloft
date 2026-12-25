import { useDeferredValue, useEffect, useMemo, useRef, useState, useSyncExternalStore, type ReactNode } from "react";
import { usePageInsetStyle } from "../shell/GutterFrame";
import { useIsFocused } from "@react-navigation/native";
import { AccessibilityInfo, AppState, FlatList, Pressable, StyleSheet, Text, View, type StyleProp, type ViewStyle } from "react-native";
import { MenuButton, SearchField, type MenuItem } from "../../modules/controls";
import { NativeShellSymbol, NativeTaskKeys } from "../../modules/shell";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import { subscribeEmpty } from "../account/preferences/runtime";
import { Choices, SettingsText } from "../account/preferences/SettingsUI";
import { EmptyState } from "../design/feedback";
import { colors, hitTarget, layout, radius, space, typography } from "../design/tokens";
import { dateTimeFormat, intlLocale } from "../reuse/i18n";
import { formatMentionDate, taskRepeatLabel, parseTaskRepeat } from "../reuse/tasks";
import type { SearchLocator } from "../search/query";
import type { SyncEngine } from "../sync";
import { displayedTask, taskLists, taskOpenLimit, type TaskFilters, type TaskRow, type TasksSnapshot } from "./model";
import { taskToday } from "./replica";
import { TaskAssigneeControl, TaskDateControl, taskEditable, type TaskPicker } from "./TaskControls";

type Props = {
  engine?: SyncEngine;
  available: boolean;
  supported: boolean;
  needsSignIn: boolean;
  offline: boolean;
  open(pageId: string, locator?: SearchLocator): void;
  spaces: readonly { id: string; name: string; kind: string }[];
  contentStyle?: StyleProp<ViewStyle>;
  /** The server's first day of the week, for the due date calendar. */
  mondayFirst?: boolean;
};

type Line =
  | { kind: "task"; id: string; row: TaskRow; showPage: boolean; position: RowPosition }
  | { kind: "group"; id: string; title: string; icon?: string | null; count: number; pageId?: string }
  | { kind: "done"; id: string; count: number };

const noRows: TaskRow[] = [];
const noSyncState = () => undefined;

export function taskLocator({ pageId, value }: TaskRow): SearchLocator | undefined {
  if (value.key.startsWith("b:")) return { pageId, block: value.key.slice(2), find: value.text };
  // Most to-dos have no ID of their own: their rank finds them, as on the web (`findTaskByRank`).
  const rank = /^i:(\d+)$/.exec(value.key)?.[1];
  if (rank) return { pageId, task: Number(rank) };
}

export function TasksView(props: Props) {
  const focused = useIsFocused();
  const { t } = useAccountPresentation();
  const inset = usePageInsetStyle();
  if (!focused) return null;
  if (props.available) return <TaskList {...props} />;
  return (
    <View style={[props.contentStyle, inset, styles.header]}>
      <SettingsText kind="title">{t("tasks.title")}</SettingsText>
      <SettingsText kind="detail">{t(props.needsSignIn ? "mobileTasks.signIn" : "mobileTasks.accessPaused")}</SettingsText>
    </View>
  );
}

function TaskList({ engine, available, supported, offline, open, spaces, contentStyle: base, mondayFirst = false }: Props) {
  const inset = usePageInsetStyle();
  const contentStyle = [base, inset];
  const { t, scheme, locale, dateOrder } = useAccountPresentation();
  const sync = useSyncExternalStore(engine?.subscribeStatus ?? subscribeEmpty, engine?.getSnapshot ?? noSyncState);
  const syncUnavailable = sync?.phase === "retry" || sync?.phase === "paused";
  const [snapshot, setSnapshot] = useState<{ engine: SyncEngine; value: TasksSnapshot }>();
  const [failed, setFailed] = useState(false);
  const [readFailed, setReadFailed] = useState(false);
  const [now, setNow] = useState(Date.now);
  const [groupBy, setGroupBy] = useState<TaskFilters["groupBy"]>("page");
  const [query, setQuery] = useState("");
  const deferredQuery = useDeferredValue(query);
  const [mine, setMine] = useState(false);
  const [dated, setDated] = useState(false);
  const [workspaceId, setWorkspaceId] = useState("");
  const [doneOpen, setDoneOpen] = useState(false);
  const [activeId, setActiveId] = useState<string>();
  const [picking, setPicking] = useState<{ id: string; kind: TaskPicker }>();
  const list = useRef<FlatList<Line>>(null);
  const keys = useRef<{ focus(): Promise<void> }>(null);
  const lifetime = useRef<{ engine?: SyncEngine; active: boolean }>(undefined);
  const visible = snapshot?.engine === engine ? snapshot?.value : undefined;
  const rows = visible?.rows ?? noRows;
  const today = taskToday(new Date(now));

  useEffect(() => {
    const visit = { engine, active: available };
    lifetime.current = visit;
    let version = 0;
    function refresh() {
      const current = ++version;
      if (!engine?.personalDataAvailable()) setSnapshot(undefined);
      void engine?.readTasks().then(
        (value) => {
          if (!visit.active || current !== version) return;
          setSnapshot({ engine, value });
          setReadFailed(false);
          setNow(Date.now());
        },
        () => {
          if (visit.active && current === version) {
            setSnapshot(undefined);
            setReadFailed(true);
          }
        },
      );
    }
    const unsubscribe = engine?.subscribeTasks(refresh);
    if (available) refresh();
    return () => {
      visit.active = false;
      unsubscribe?.();
    };
  }, [available, engine]);

  useEffect(() => {
    // Update relative date groups at midnight, including after a zone change or resume.
    const clock = setInterval(() => setNow(Date.now()), 30_000);
    const resume = AppState.addEventListener("change", (state) => {
      if (state === "active") setNow(Date.now());
    });
    return () => {
      clearInterval(clock);
      resume.remove();
    };
  }, []);

  const result = useMemo(
    () => taskLists(rows, { groupBy, workspaceId, mine, dated, query: deferredQuery }, today, now),
    [rows, groupBy, workspaceId, mine, dated, deferredQuery, today, now],
  );
  const lines = useMemo(() => {
    const list: Line[] = [];
    for (const group of result.groups) {
      list.push(
        group.kind === "page"
          ? {
              kind: "group",
              id: "page:" + group.id,
              title: group.page.pageTitle || t("common.untitled"),
              icon: group.page.pageIcon,
              count: group.data.length,
              pageId: group.id,
            }
          : { kind: "group", id: "date:" + group.id, title: t(`tasks.group.${group.id}`), count: group.data.length },
      );
      group.data.forEach((row, index) =>
        list.push({ kind: "task", id: row.id, row, showPage: group.kind === "date", position: rowPosition(index, group.data.length) }),
      );
    }
    if (result.done.length) {
      list.push({ kind: "done", id: "done", count: result.done.length });
      if (doneOpen)
        result.done.forEach((row, index) =>
          list.push({ kind: "task", id: row.id, row, showPage: true, position: rowPosition(index, result.done.length) }),
        );
    }
    return list;
  }, [result, doneOpen, t]);
  const taskIndices = useMemo(() => lines.flatMap((line, index) => (line.kind === "task" ? [index] : [])), [lines]);

  function submit(row: TaskRow) {
    const visit = lifetime.current;
    if (!visit?.active || !engine || !supported || row.readOnly) return;
    const at = new Date();
    setDoneOpen(true);
    setFailed(false);
    void engine
      .queueTask(row, undefined, at, () => visit.active)
      .then(async () => {
        if (!offline && visit.active) await engine.syncTaskChanges();
      })
      .catch(() => {
        if (visit.active) {
          setFailed(true);
          AccessibilityInfo.announceForAccessibility(t("tasks.changed"));
        }
      });
  }

  function sendEdits() {
    if (!offline && lifetime.current?.active) void engine?.syncTaskChanges();
  }

  function keyboard(key: "previous" | "next" | "toggle" | "open" | "date" | "assignees") {
    const active = taskIndices.findIndex((index) => lines[index]?.id === activeId);
    if (key === "previous" || key === "next") {
      const next = active < 0 ? 0 : Math.max(0, Math.min(taskIndices.length - 1, active + (key === "next" ? 1 : -1)));
      const index = taskIndices[next];
      if (index === undefined) return;
      setActiveId(lines[index]?.id);
      list.current?.scrollToIndex({ index, viewPosition: 0.5 });
    } else {
      const line = lines[taskIndices[active] ?? -1];
      if (line?.kind !== "task") return;
      if (key === "toggle") submit(line.row);
      else if (key === "date" || key === "assignees") {
        const editable = taskEditable(engine, line.row);
        if (key === "date" ? editable.dueDate : editable.assignees) setPicking({ id: line.row.id, kind: key });
      } else open(line.row.pageId, taskLocator(line.row));
    }
  }

  const filtered = !!(mine || dated || workspaceId || query.trim());
  const titleOfSpace = (item: Props["spaces"][number]) => item.name;
  const selectedSpace = spaces.find(({ id }) => id === workspaceId);
  const freshAt = visible?.fetchedAt;
  const stale = freshAt !== undefined && (offline || syncUnavailable || now - freshAt >= 5 * 60_000);
  const filter = taskFilterMenu({ mine, dated, workspaceId, spaces: spaces.length > 1 ? spaces : [], titleOfSpace, t });
  function pickFilter(id: string) {
    if (id === "mine") setMine(!mine);
    else if (id === "dated") setDated(!dated);
    else if (id === "clear") {
      setMine(false);
      setDated(false);
      setWorkspaceId("");
    } else if (id.startsWith("space:")) setWorkspaceId(id.slice("space:".length));
  }
  const notes = [
    failed && t("tasks.changed"),
    visible?.truncated && t("tasks.truncated", { count: taskOpenLimit }),
    visible?.limited && t("mobileTasks.limited"),
  ].filter((note): note is string => !!note);
  const header = (
    <View style={styles.header}>
      <SettingsText kind="title">{t("tasks.title")}</SettingsText>
      {!supported ? (
        <SettingsText kind="detail">{t("mobileTasks.unavailable")}</SettingsText>
      ) : (
        <>
          <Text dynamicTypeRamp={typography.cardMeta.textStyle} style={[styles.count, { color: colors.labelSecondary[scheme] }]}>
            {visible?.context
              ? t("tasks.count", { count: result.count })
              : t(readFailed ? "mobileTasks.readFailed" : offline ? "mobileTasks.connect" : syncUnavailable ? "mobileTasks.readFailed" : "common.loading")}
            {stale &&
              " · " +
                t("mobileTasks.lastUpdated", {
                  when: dateTimeFormat({ dateStyle: "medium", timeStyle: "short" }, intlLocale(locale, dateOrder)).format(new Date(freshAt)),
                })}
          </Text>
          <View style={styles.controls}>
            <Choices
              hideLabel
              segmented
              label={t("tasks.title")}
              choices={[
                { label: t("tasks.byPage"), value: "page" as const },
                { label: t("tasks.byDate"), value: "date" as const },
              ]}
              value={groupBy}
              onChange={setGroupBy}
            />
            <MenuButton
              style={styles.filter}
              title={filter.title}
              symbol="line.3.horizontal.decrease"
              accessibilityLabel={filter.label}
              variant={filter.active ? "tinted" : "gray"}
              items={filter.items}
              onPick={pickFilter}
            />
            <SearchField
              style={styles.search}
              placeholder={t("mobileTasks.search")}
              value={query}
              onChangeText={setQuery}
              onSubmit={() => {
                void keys.current?.focus();
                keyboard("next");
              }}
              onKeyCommand={(command) => {
                if (command === "close") setQuery("");
                else {
                  void keys.current?.focus();
                  keyboard(command);
                }
              }}
            />
          </View>
          {selectedSpace && (
            <Text dynamicTypeRamp={typography.cardMeta.textStyle} style={[styles.count, { color: colors.labelSecondary[scheme] }]}>
              {t("library.space")}: {titleOfSpace(selectedSpace)}
            </Text>
          )}
          {notes.map((note) => (
            <Text key={note} dynamicTypeRamp={typography.cardMeta.textStyle} style={[styles.note, { color: colors.labelSecondary[scheme] }]}>
              {note}
            </Text>
          ))}
          {visible?.context && !result.count && (
            <EmptyState
              scheme={scheme}
              glyph={<NativeShellSymbol name={filtered ? "line.3.horizontal.decrease" : "checklist"} color={colors.labelTertiary[scheme]} style={styles.emptyGlyph} />}
              title={t(filtered ? "tasks.emptyFiltered" : "widget.tasksEmpty")}
              message={filtered ? undefined : emptyMessage(t("tasks.empty"), t("widget.tasksEmpty"))}
            />
          )}
        </>
      )}
    </View>
  );

  return (
    <View style={styles.flex}>
      <NativeTaskKeys
        ref={keys}
        style={styles.keys}
        accessible={false}
        pointerEvents="none"
        onLayout={() => void keys.current?.focus()}
        onTaskKey={({ nativeEvent }) => keyboard(nativeEvent.key)}
      />
      <FlatList
        ref={list}
        data={supported ? lines : []}
        keyExtractor={({ id }) => id}
        contentContainerStyle={[contentStyle, styles.content]}
        ListHeaderComponent={header}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        initialNumToRender={20}
        windowSize={9}
        onScrollToIndexFailed={({ index, averageItemLength }) => {
          list.current?.scrollToOffset({ offset: Math.max(0, index * averageItemLength), animated: false });
        }}
        renderItem={({ item }) => {
          if (item.kind === "done")
            return (
              <View style={styles.doneSection}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityState={{ expanded: doneOpen }}
                  onPress={() => setDoneOpen(!doneOpen)}
                  style={styles.groupHeader}
                >
                  <NativeShellSymbol name={doneOpen ? "chevron.down" : "chevron.right"} color={colors.labelSecondary[scheme]} style={styles.indicator} />
                  <Text dynamicTypeRamp={typography.sidebarSection.textStyle} style={[styles.dateHeading, { color: colors.labelSecondary[scheme] }]}>
                    {t("tasks.done")}
                  </Text>
                  <Text dynamicTypeRamp={typography.cardMeta.textStyle} style={[styles.groupCount, { color: colors.labelTertiary[scheme] }]}>
                    {item.count}
                  </Text>
                </Pressable>
                {doneOpen && (
                  <Text dynamicTypeRamp={typography.cardMeta.textStyle} style={[styles.note, styles.doneHelp, { color: colors.labelSecondary[scheme] }]}>
                    {t("tasks.doneHelp")}
                  </Text>
                )}
              </View>
            );
          if (item.kind === "group") return <TaskGroupHeader {...item} open={open} />;
          const { row } = item;
          const timestamp = displayedTask(row).date;
          const editable = engine && supported ? taskEditable(engine, row) : { dueDate: false, assignees: false };
          const control = (kind: TaskPicker) => ({
            engine: engine!,
            row,
            open: picking?.id === row.id && picking.kind === kind,
            setOpen: (value: boolean) => {
              setActiveId(row.id);
              setPicking(value ? { id: row.id, kind } : undefined);
              if (!value) void keys.current?.focus();
            },
            send: sendEdits,
            mondayFirst,
          });
          const date = timestamp && formatMentionDate(timestamp, new Date(now), locale, dateOrder);
          return (
            <TaskLine
              row={row}
              date={date || undefined}
              overdue={!row.value.checked && !!timestamp && timestamp.slice(0, 10) < today}
              showPage={item.showPage}
              position={item.position}
              selected={activeId === row.id}
              open={() => open(row.pageId, taskLocator(row))}
              toggle={() => {
                void keys.current?.focus();
                setActiveId(row.id);
                submit(row);
              }}
              controls={
                (editable.dueDate || editable.assignees) && (
                  <>
                    {editable.dueDate && <TaskDateControl {...control("date")} />}
                    {editable.assignees && <TaskAssigneeControl {...control("assignees")} />}
                  </>
                )
              }
            />
          );
        }}
      />
    </View>
  );
}

/** The empty list's message without the sentence its title already says. */
export function emptyMessage(message: string, title: string) {
  return message.startsWith(title) ? message.slice(title.length).trim() || message : message;
}

type TFunction = ReturnType<typeof useAccountPresentation>["t"];

/** The one Filter pull-down: two toggles, the space (a submenu) and Clear filters, as the web's filter chips. */
export function taskFilterMenu({
  mine,
  dated,
  workspaceId,
  spaces,
  titleOfSpace,
  t,
}: {
  mine: boolean;
  dated: boolean;
  workspaceId: string;
  spaces: Props["spaces"];
  titleOfSpace(space: Props["spaces"][number]): string;
  t: TFunction;
}): { title: string; label: string; active: boolean; items: MenuItem[] } {
  const space = spaces.find(({ id }) => id === workspaceId);
  const active = [mine && t("tasks.mine"), dated && t("tasks.dated"), space && titleOfSpace(space)].filter((value): value is string => !!value);
  const items: MenuItem[] = [
    {
      type: "menu",
      title: "",
      inline: true,
      children: [
        { id: "mine", title: t("tasks.mine"), symbol: "at", checked: mine },
        { id: "dated", title: t("tasks.dated"), symbol: "calendar", checked: dated },
      ],
    },
  ];
  if (spaces.length)
    items.push({
      type: "menu",
      title: t("library.space"),
      subtitle: space ? titleOfSpace(space) : t("tasks.allSpaces"),
      symbol: "square.stack",
      single: true,
      children: [
        { id: "space:", title: t("tasks.allSpaces"), checked: !space },
        ...spaces.map((item) => ({ id: "space:" + item.id, title: titleOfSpace(item), checked: item.id === workspaceId })),
      ],
    });
  if (active.length) items.push({ type: "menu", title: "", inline: true, children: [{ id: "clear", title: t("search.clearFilters"), symbol: "xmark.circle" }] });
  const name = t("filter.addFilter");
  return {
    title: active.length === 1 ? active[0]! : active.length ? `${name} · ${active.length}` : name,
    label: active.length ? `${name}: ${active.join(", ")}` : name,
    active: active.length > 0,
    items,
  };
}

function TaskGroupHeader({ id, title, icon, count, pageId, open }: Extract<Line, { kind: "group" }> & { open(pageId: string): void }) {
  const { scheme } = useAccountPresentation();
  const byDate = !pageId;
  return (
    <Pressable
      accessibilityRole={pageId ? "link" : "header"}
      accessibilityLabel={`${title}, ${count}`}
      disabled={!pageId}
      onPress={() => pageId && open(pageId)}
      style={({ pressed }) => [styles.groupHeader, styles.groupGap, pressed && { opacity: 0.6 }]}
    >
      {pageId && (
        <View style={styles.groupIcon}>
          {icon ? (
            <Text style={styles.groupEmoji}>{icon}</Text>
          ) : (
            <NativeShellSymbol name="doc.text" color={colors.labelTertiary[scheme]} style={styles.groupSymbol} />
          )}
        </View>
      )}
      <Text
        numberOfLines={1}
        dynamicTypeRamp={byDate ? typography.sidebarSection.textStyle : typography.inspectorSection.textStyle}
        style={[
          byDate ? styles.dateHeading : styles.pageHeading,
          { color: id === "date:overdue" ? colors.danger[scheme] : byDate ? colors.labelSecondary[scheme] : colors.labelPrimary[scheme] },
        ]}
      >
        {title}
      </Text>
      <Text dynamicTypeRamp={typography.cardMeta.textStyle} style={[styles.groupCount, { color: colors.labelTertiary[scheme] }]}>
        {count}
      </Text>
    </Pressable>
  );
}

/** Where a row sits in its section: the section is one bordered box, its rows divided by hairlines. */
export type RowPosition = "only" | "first" | "middle" | "last";

export function rowPosition(index: number, count: number): RowPosition {
  if (count <= 1) return "only";
  if (index === 0) return "first";
  return index === count - 1 ? "last" : "middle";
}

export function TaskLine({
  row,
  date,
  overdue,
  showPage,
  selected,
  position = "only",
  open,
  toggle,
  controls,
}: {
  row: TaskRow;
  date?: string;
  overdue: boolean;
  showPage: boolean;
  selected: boolean;
  position?: RowPosition;
  open(): void;
  toggle(): void;
  /** The due date and assignee buttons, when this task takes those edits. */
  controls?: ReactNode;
}) {
  const { scheme, t, locale } = useAccountPresentation();
  const { checked, text, pageTitle, pageIcon, mentionsMe } = row.value;
  const title = text || t("common.untitled");
  const page = pageTitle || t("common.untitled");
  const action = t(checked ? "mobileTasks.reopen" : "mobileTasks.complete");
  const state = t(checked ? "group.checked" : "group.unchecked");
  const readOnly = row.readOnly && t(row.readOnly === "locked" ? "error.pageLocked" : "tasks.readOnly");
  const repeat = parseTaskRepeat(row.value.repeat);
  const repetition = repeat && taskRepeatLabel(repeat, locale);
  const assigneeCount = (displayedTask(row).assignees?.userIds.length ?? 0) + (displayedTask(row).assignees?.groupIds.length ?? 0);
  const top = position === "only" || position === "first";
  const bottom = position === "only" || position === "last";
  const secondary: string = colors.labelSecondary[scheme];
  type Meta = { key: string; text: string; color: string };
  const meta = ([
    date && { key: "date", text: date, color: overdue ? colors.danger[scheme] : secondary },
    repetition && { key: "repeat", text: "↻ " + repetition, color: secondary },
    mentionsMe && { key: "mine", text: "@ " + t("tasks.mine"), color: colors.tint[scheme] },
    assigneeCount > 0 && { key: "assignees", text: t("mobileTasks.assigneeSummary", { count: assigneeCount }), color: secondary },
    showPage && { key: "page", text: (pageIcon ? pageIcon + " " : "") + page, color: secondary },
    readOnly && { key: "readOnly", text: readOnly, color: secondary },
  ] as (Meta | false | "" | null | undefined)[]).filter((item): item is Meta => !!item);
  return (
    <View
      style={[
        styles.row,
        top && styles.rowTop,
        bottom && styles.rowBottom,
        { borderColor: colors.separatorStrong[scheme], backgroundColor: (selected ? colors.fillSelected : colors.background)[scheme] },
      ]}
    >
      {!top && <View style={[styles.divider, { backgroundColor: colors.separator[scheme] }]} />}
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={`${action}. ${title}`}
        accessibilityValue={{ text: state }}
        accessibilityHint={readOnly || undefined}
        accessibilityState={{ disabled: !!readOnly, checked, busy: row.pending }}
        disabled={!!readOnly}
        onPress={toggle}
        style={styles.check}
      >
        <NativeShellSymbol
          name={checked ? "checkmark.square.fill" : "square"}
          color={(readOnly ? colors.labelTertiary : colors.tint)[scheme]}
          style={styles.symbol}
        />
      </Pressable>
      <Pressable
        accessibilityRole="link"
        accessibilityLabel={[
          title,
          state,
          date ?? t("tasks.group.none"),
          assigneeCount > 0 && t("mobileTasks.assigneeSummary", { count: assigneeCount }),
          page,
          readOnly,
        ]
          .filter(Boolean)
          .join(". ")}
        accessibilityHint={t("tasks.open")}
        onPress={open}
        style={({ pressed }) => [styles.link, pressed && { backgroundColor: colors.fillPressed[scheme] }]}
      >
        <Text
          numberOfLines={2}
          dynamicTypeRamp={typography.cardBody.textStyle}
          style={[
            styles.title,
            { color: (checked ? colors.labelDone : colors.labelPrimary)[scheme], textDecorationLine: checked ? "line-through" : "none" },
          ]}
        >
          {title}
        </Text>
        {meta.length > 0 && (
          <View style={styles.metadata}>
            {meta.map((item) => (
              <Text key={item.key} numberOfLines={1} dynamicTypeRamp={typography.cardMeta.textStyle} style={[styles.meta, { color: item.color }]}>
                {item.text}
              </Text>
            ))}
          </View>
        )}
      </Pressable>
      {controls}
    </View>
  );
}

const rowRadius = radius.row;

const styles = StyleSheet.create({
  flex: { flex: 1 },
  keys: { height: 1, width: 1, position: "absolute" },
  content: { ...layout.page, paddingBottom: space[16] },
  header: { gap: space[2], marginBottom: space[1] },
  count: { fontSize: typography.cardMeta.size, lineHeight: typography.cardMeta.lineHeight },
  note: { fontSize: typography.cardMeta.size, lineHeight: typography.cardMeta.lineHeight },
  controls: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space[2], marginTop: space[2] },
  filter: { maxWidth: "100%", minHeight: hitTarget.min },
  search: { flexGrow: 1, flexBasis: 240, maxWidth: "100%", alignSelf: "center" },
  emptyGlyph: { width: 44, height: 44 },
  groupHeader: { minHeight: 36, flexDirection: "row", alignItems: "center", gap: space[2], paddingBottom: space[1] },
  groupGap: { marginTop: space[5] },
  groupIcon: { width: 20, alignItems: "center" },
  groupEmoji: { fontSize: typography.inspectorSection.size },
  groupSymbol: { width: 16, height: 16 },
  pageHeading: { flexShrink: 1, fontSize: typography.inspectorSection.size, lineHeight: typography.inspectorSection.lineHeight, fontWeight: "600" },
  dateHeading: {
    flexShrink: 1,
    fontSize: typography.sidebarSection.size,
    lineHeight: typography.sidebarSection.lineHeight,
    fontWeight: typography.sidebarSection.weight,
    textTransform: "uppercase",
    letterSpacing: 0.4,
  },
  groupCount: { fontSize: typography.cardMeta.size },
  doneSection: { marginTop: space[8] },
  doneHelp: { paddingBottom: space[2] },
  indicator: { width: 14, height: 14 },
  row: { flexDirection: "row", borderLeftWidth: StyleSheet.hairlineWidth, borderRightWidth: StyleSheet.hairlineWidth, overflow: "hidden" },
  rowTop: { borderTopWidth: StyleSheet.hairlineWidth, borderTopLeftRadius: rowRadius, borderTopRightRadius: rowRadius },
  rowBottom: { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomLeftRadius: rowRadius, borderBottomRightRadius: rowRadius },
  divider: { position: "absolute", top: 0, left: hitTarget.min, right: 0, height: StyleSheet.hairlineWidth },
  check: { width: hitTarget.min, minHeight: hitTarget.min, alignItems: "center", justifyContent: "center", alignSelf: "flex-start" },
  symbol: { width: 20, height: 20 },
  link: { flex: 1, minHeight: hitTarget.min, justifyContent: "center", paddingVertical: space[2] + 2, paddingRight: space[3], gap: space[0.5] },
  title: { fontSize: typography.cardBody.size, lineHeight: typography.cardBody.lineHeight },
  metadata: { flexDirection: "row", flexWrap: "wrap", columnGap: space[3], rowGap: space[0.5] },
  meta: { fontSize: typography.cardMeta.size, lineHeight: typography.cardMeta.lineHeight, flexShrink: 1 },
});
