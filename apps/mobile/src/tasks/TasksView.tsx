import { useDeferredValue, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useIsFocused } from "@react-navigation/native";
import { AccessibilityInfo, AppState, FlatList, Pressable, StyleSheet, Text, TextInput, View, type StyleProp, type ViewStyle } from "react-native";
import { NativeShellSymbol, NativeTaskKeys } from "../../modules/shell";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import { subscribeEmpty } from "../account/preferences/runtime";
import { Choices, SettingsButton, SettingsText } from "../account/preferences/SettingsUI";
import { colors, hitTarget, radius, space, typography } from "../design/tokens";
import { dateTimeFormat, intlLocale } from "../reuse/i18n";
import { formatMentionDate, taskRepeatLabel, parseTaskRepeat } from "../reuse/tasks";
import type { SearchLocator } from "../search/query";
import type { SyncEngine } from "../sync";
import { taskLists, taskOpenLimit, type TaskFilters, type TaskRow, type TasksSnapshot } from "./model";
import { taskToday } from "./replica";

type Props = {
  engine?: SyncEngine;
  available: boolean;
  supported: boolean;
  needsSignIn: boolean;
  offline: boolean;
  open(pageId: string, locator?: SearchLocator): void;
  spaces: readonly { id: string; name: string; kind: string }[];
  contentStyle?: StyleProp<ViewStyle>;
};

type Line =
  | { kind: "task"; id: string; row: TaskRow; showPage: boolean }
  | { kind: "group"; id: string; title: string; count: number; pageId?: string }
  | { kind: "done"; id: string; count: number };

const noRows: TaskRow[] = [];
const noSyncState = () => undefined;

export function taskLocator({ pageId, value }: TaskRow): SearchLocator | undefined {
  if (value.key.startsWith("b:")) return { pageId, block: value.key.slice(2), find: value.text };
}

export function TasksView(props: Props) {
  const focused = useIsFocused();
  const { t } = useAccountPresentation();
  if (!focused) return null;
  if (props.available) return <TaskList {...props} />;
  return (
    <View style={[props.contentStyle, styles.header]}>
      <SettingsText kind="title">{t("tasks.title")}</SettingsText>
      <SettingsText kind="detail">{t(props.needsSignIn ? "mobileTasks.signIn" : "mobileTasks.accessPaused")}</SettingsText>
    </View>
  );
}

function TaskList({ engine, available, supported, offline, open, spaces, contentStyle }: Props) {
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
  const [chooseSpace, setChooseSpace] = useState(false);
  const [doneOpen, setDoneOpen] = useState(false);
  const [activeId, setActiveId] = useState<string>();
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
          ? { kind: "group", id: "page:" + group.id, title: group.page.pageTitle || t("common.untitled"), count: group.data.length, pageId: group.id }
          : { kind: "group", id: "date:" + group.id, title: t(`tasks.group.${group.id}`), count: group.data.length },
      );
      for (const row of group.data) list.push({ kind: "task", id: row.id, row, showPage: group.kind === "date" });
    }
    if (result.done.length) {
      list.push({ kind: "done", id: "done", count: result.done.length });
      if (doneOpen) for (const row of result.done) list.push({ kind: "task", id: row.id, row, showPage: true });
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

  function keyboard(key: "previous" | "next" | "toggle" | "open") {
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
      else open(line.row.pageId, taskLocator(line.row));
    }
  }

  const filtered = !!(mine || dated || workspaceId || query.trim());
  const titleOfSpace = (item: Props["spaces"][number]) => (item.kind === "personal" ? t("workspace.personal") : item.name);
  const selectedSpace = spaces.find(({ id }) => id === workspaceId);
  const freshAt = visible?.fetchedAt;
  const stale = freshAt !== undefined && (offline || syncUnavailable || now - freshAt >= 5 * 60_000);
  const header = (
    <View style={styles.header}>
      <SettingsText kind="title">{t("tasks.title")}</SettingsText>
      {!supported ? (
        <SettingsText kind="detail">{t("mobileTasks.unavailable")}</SettingsText>
      ) : (
        <>
          <SettingsText kind="detail">
            {visible?.context
              ? t("tasks.count", { count: result.count })
              : t(readFailed ? "mobileTasks.readFailed" : offline ? "mobileTasks.connect" : syncUnavailable ? "mobileTasks.readFailed" : "common.loading")}
          </SettingsText>
          {stale && (
            <SettingsText kind="detail">
              {t("mobileTasks.lastUpdated", {
                when: dateTimeFormat({ dateStyle: "medium", timeStyle: "short" }, intlLocale(locale, dateOrder)).format(new Date(freshAt)),
              })}
            </SettingsText>
          )}
          <TextInput
            accessibilityLabel={t("mobileTasks.search")}
            placeholder={t("mobileTasks.search")}
            placeholderTextColor={colors.labelSecondary[scheme]}
            value={query}
            onChangeText={setQuery}
            returnKeyType="search"
            onSubmitEditing={() => {
              void keys.current?.focus();
              keyboard("next");
            }}
            clearButtonMode="while-editing"
            style={[styles.search, { color: colors.labelPrimary[scheme], borderColor: colors.separator[scheme] }]}
          />
          <View style={styles.filters}>
            <Choices
              label={t("tasks.title")}
              hideLabel
              choices={[
                { label: t("tasks.byPage"), value: "page" },
                { label: t("tasks.byDate"), value: "date" },
              ]}
              value={groupBy}
              onChange={setGroupBy}
            />
            <Filter label={t("tasks.mine")} selected={mine} onPress={() => setMine(!mine)} />
            <Filter label={t("tasks.dated")} selected={dated} onPress={() => setDated(!dated)} />
            {spaces.length > 1 && (
              <SettingsButton label={selectedSpace ? titleOfSpace(selectedSpace) : t("tasks.allSpaces")} onPress={() => setChooseSpace(!chooseSpace)} />
            )}
          </View>
          {chooseSpace && spaces.length > 1 && (
            <Choices
              label={t("library.space")}
              choices={[{ value: "", label: t("tasks.allSpaces") }, ...spaces.map((item) => ({ value: item.id, label: titleOfSpace(item) }))]}
              value={workspaceId}
              onChange={(id) => {
                setWorkspaceId(id);
                setChooseSpace(false);
              }}
            />
          )}
          {failed && <SettingsText kind="detail">{t("tasks.changed")}</SettingsText>}
          {visible?.truncated && <SettingsText kind="detail">{t("tasks.truncated", { count: taskOpenLimit })}</SettingsText>}
          {visible?.limited && <SettingsText kind="detail">{t("mobileTasks.limited")}</SettingsText>}
          {visible?.context && !result.count && <SettingsText kind="detail">{t(filtered ? "tasks.emptyFiltered" : "tasks.empty")}</SettingsText>}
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
        initialNumToRender={12}
        windowSize={7}
        onScrollToIndexFailed={({ index, averageItemLength }) => {
          list.current?.scrollToOffset({ offset: Math.max(0, index * averageItemLength), animated: false });
        }}
        renderItem={({ item }) => {
          if (item.kind === "done")
            return (
              <View style={styles.section}>
                <Pressable accessibilityRole="button" accessibilityState={{ expanded: doneOpen }} onPress={() => setDoneOpen(!doneOpen)} style={styles.group}>
                  <NativeShellSymbol name={doneOpen ? "chevron.down" : "chevron.right"} color={colors.labelSecondary[scheme]} style={styles.indicator} />
                  <SettingsText kind="header">{t("tasks.done")}</SettingsText>
                  <SettingsText kind="detail">{item.count}</SettingsText>
                </Pressable>
                {doneOpen && <SettingsText kind="detail">{t("tasks.doneHelp")}</SettingsText>}
              </View>
            );
          if (item.kind === "group")
            return (
              <View style={styles.section}>
                <Pressable
                  accessibilityRole={item.pageId ? "link" : "header"}
                  disabled={!item.pageId}
                  onPress={() => item.pageId && open(item.pageId)}
                  style={styles.group}
                >
                  <Text
                    dynamicTypeRamp="subheadline"
                    style={{ flexShrink: 1, fontWeight: "600", color: item.id === "date:overdue" ? colors.danger[scheme] : colors.labelPrimary[scheme] }}
                  >
                    {item.title}
                  </Text>
                  <SettingsText kind="detail">{item.count}</SettingsText>
                </Pressable>
              </View>
            );
          const { row } = item;
          const timestamp = row.value.date;
          const date = timestamp && formatMentionDate(timestamp, new Date(now), locale, dateOrder);
          return (
            <TaskLine
              row={row}
              date={date || undefined}
              overdue={!row.value.checked && !!timestamp && timestamp.slice(0, 10) < today}
              showPage={item.showPage}
              selected={activeId === row.id}
              open={() => open(row.pageId, taskLocator(row))}
              toggle={() => {
                void keys.current?.focus();
                setActiveId(row.id);
                submit(row);
              }}
            />
          );
        }}
      />
    </View>
  );
}

function Filter({ label, selected, onPress }: { label: string; selected: boolean; onPress(): void }) {
  const { scheme } = useAccountPresentation();
  return (
    <Pressable
      accessibilityRole="togglebutton"
      accessibilityState={{ checked: selected }}
      onPress={onPress}
      style={[styles.filter, { borderColor: colors.separator[scheme], backgroundColor: (selected ? colors.fillSelected : colors.background)[scheme] }]}
    >
      <SettingsText>{label}</SettingsText>
    </Pressable>
  );
}

export function TaskLine({
  row,
  date,
  overdue,
  showPage,
  selected,
  open,
  toggle,
}: {
  row: TaskRow;
  date?: string;
  overdue: boolean;
  showPage: boolean;
  selected: boolean;
  open(): void;
  toggle(): void;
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
  return (
    <View
      style={[
        styles.row,
        {
          borderColor: (selected ? colors.focusRing : colors.separator)[scheme],
          backgroundColor: (selected ? colors.fillSelected : colors.background)[scheme],
        },
      ]}
    >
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
          color={(readOnly ? colors.labelSecondary : colors.tint)[scheme]}
          style={styles.symbol}
        />
      </Pressable>
      <Pressable
        accessibilityRole="link"
        accessibilityLabel={[title, state, date ?? t("tasks.group.none"), page, readOnly].filter(Boolean).join(". ")}
        accessibilityHint={t("tasks.open")}
        onPress={open}
        style={styles.link}
      >
        <Text
          dynamicTypeRamp={typography.sidebarRow.textStyle}
          style={{
            color: (checked ? colors.labelSecondary : colors.labelPrimary)[scheme],
            fontSize: typography.sidebarRow.size,
            textDecorationLine: checked ? "line-through" : "none",
          }}
        >
          {title}
        </Text>
        <View style={styles.metadata}>
          {date && (
            <Text dynamicTypeRamp="footnote" style={{ color: (overdue ? colors.danger : colors.labelSecondary)[scheme] }}>
              {date}
            </Text>
          )}
          {repetition && <SettingsText kind="detail">{repetition}</SettingsText>}
          {mentionsMe && <SettingsText kind="detail">{t("tasks.mine")}</SettingsText>}
          {showPage && (
            <SettingsText kind="detail">
              {pageIcon ? pageIcon + " " : ""}
              {page}
            </SettingsText>
          )}
          {readOnly && <SettingsText kind="detail">{readOnly}</SettingsText>}
        </View>
      </Pressable>
    </View>
  );
}

const styles = StyleSheet.create({
  flex: { flex: 1 },
  keys: { height: 1, width: 1, position: "absolute" },
  content: { width: "100%", maxWidth: 768, alignSelf: "center" },
  header: { gap: space[2], marginBottom: space[2] },
  filters: { flexDirection: "row", flexWrap: "wrap", alignItems: "center", gap: space[2] },
  filter: {
    minHeight: hitTarget.min,
    paddingHorizontal: space[3],
    paddingVertical: space[2],
    justifyContent: "center",
    borderWidth: 1,
    borderRadius: radius.control,
  },
  search: {
    fontSize: typography.sidebarRow.size,
    minHeight: hitTarget.min,
    borderRadius: radius.control,
    borderWidth: 1,
    paddingHorizontal: space[3],
    paddingVertical: space[2],
  },
  section: { paddingTop: space[4], paddingBottom: space[2] },
  group: { minHeight: hitTarget.min, flexDirection: "row", alignItems: "center", gap: space[2] },
  row: { flexDirection: "row", borderWidth: StyleSheet.hairlineWidth, borderRadius: radius.control, marginBottom: space[1] },
  check: { width: hitTarget.min, height: hitTarget.min, alignItems: "center", justifyContent: "center" },
  symbol: { width: 23, height: 23 },
  indicator: { width: 16, height: 16 },
  link: { flex: 1, minHeight: hitTarget.min, justifyContent: "center", paddingVertical: space[2], paddingRight: space[3], gap: space[1] },
  metadata: { flexDirection: "row", flexWrap: "wrap", gap: space[2] },
});
