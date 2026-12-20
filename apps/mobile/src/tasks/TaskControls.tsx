import { useEffect, useRef, useState } from "react";
import { AccessibilityInfo, Alert, Pressable, StyleSheet } from "react-native";
import { NativePopoverAnchor, type PopoverConfiguration, type PopoverEvent, type PopoverListItem } from "../../modules/popover";
import { NativeShellSymbol } from "../../modules/shell";
import { useAccountPresentation } from "../account/preferences/AccountProvider";
import { dateDraft, dateValue } from "../database/cells/advanced/date";
import { dateContent, initials, searchThreshold } from "../database/cells/popover/content";
import { colors, hitTarget } from "../design/tokens";
import { intlLocale } from "../reuse/i18n";
import { formatMentionDate } from "../reuse/tasks";
import type { SyncEngine } from "../sync";
import { assigneeChoices, deviceTimeZone, toggleAssignee, type AssigneeChoice, type AssigneeDirectory } from "./assignees";
import { displayedTask, sameAssignees, type TaskAssignees, type TaskRow } from "./model";
import type { TaskEditIntent } from "./replica";

export type TaskPicker = "date" | "assignees";
const none: TaskAssignees = { userIds: [], groupIds: [] };

type ControlProps = {
  engine: SyncEngine;
  row: TaskRow;
  open: boolean;
  setOpen(open: boolean): void;
  /** Send the change at once when the server is reachable. */
  send(): void;
  mondayFirst: boolean;
};

/** Whether this row can take a due date or assignee edit: the server takes it and the task carries a signed base for it. */
export function taskEditable(engine: SyncEngine | undefined, row: TaskRow) {
  const support = engine?.supportsTaskEdits();
  const fields = row.target?.fields;
  return {
    dueDate: !!support?.dueDate && !row.readOnly && !!fields?.dueDate,
    assignees: !!support?.assignees && !row.readOnly && !!fields?.assignees,
  };
}

function useEditQueue(engine: SyncEngine, send: () => void) {
  const { t } = useAccountPresentation();
  const queue = useRef<Promise<unknown>>(Promise.resolve());
  return (row: TaskRow, edit: TaskEditIntent) => {
    // Keep quick changes in order: each one is queued after the previous one is in the journal.
    queue.current = queue.current
      .then(() => engine.queueTaskEdit(row, edit))
      .then(
        () => {
          AccessibilityInfo.announceForAccessibility(t("common.saved"));
          send();
        },
        () => Alert.alert(t("tasks.changed")),
      );
    return queue.current;
  };
}

/** The due date button. Its date popover is anchored to it, as in the database's date cells. */
export function TaskDateControl({ engine, row, open, setOpen, send, mondayFirst }: ControlProps) {
  const { scheme, t, locale, dateOrder } = useAccountPresentation();
  const queue = useEditQueue(engine, send);
  const shown = displayedTask(row).date;
  const [draft, setDraft] = useState(() => dateDraft(shown ? { start: shown, end: null } : null));
  const written = useRef<string | null | undefined>(undefined);
  useEffect(() => {
    if (!open) {
      written.current = undefined;
      setDraft(dateDraft(shown ? { start: shown, end: null } : null));
    }
  }, [open, shown]);
  const label = t("mobileTasks.dueDate");
  const value = shown ? formatMentionDate(shown, new Date(), locale, dateOrder) : t("tasks.group.none");
  const configuration: PopoverConfiguration = {
    kind: "date",
    scheme,
    title: label,
    done: t("common.close"),
    date: { ...dateContent(draft, intlLocale(locale, null), mondayFirst, t), noEnd: true },
  };
  function onEvent(event: PopoverEvent) {
    if (event.type !== "date") return;
    const next = dateValue({ ...draft, ...event, hasEnd: false, end: "", endTime: "" })?.start ?? null;
    setDraft({ ...draft, ...event, hasEnd: false });
    if (next === (written.current === undefined ? shown : written.current)) return;
    written.current = next;
    void queue(row, { type: "task.setDueDate", date: next, timeZone: deviceTimeZone() });
  }
  const button = (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityValue={{ text: value }}
      accessibilityState={{ expanded: open }}
      onPress={() => setOpen(true)}
      style={({ pressed }) => [styles.control, pressed && { backgroundColor: colors.fillPressed[scheme] }]}
    >
      <NativeShellSymbol name={shown ? "calendar.badge.clock" : "calendar"} color={colors.tint[scheme]} style={styles.symbol} />
    </Pressable>
  );
  if (!open) return button;
  return (
    <NativePopoverAnchor
      open
      configuration={JSON.stringify(configuration)}
      onPopoverEvent={({ nativeEvent }) => onEvent(nativeEvent)}
      onDismiss={() => setOpen(false)}
    >
      {button}
    </NativePopoverAnchor>
  );
}

/** The assignee button. Its list popover reads the page's @ directory, like the database person picker. */
export function TaskAssigneeControl({ engine, row, open, setOpen, send }: ControlProps) {
  const { scheme, t } = useAccountPresentation();
  const queue = useEditQueue(engine, send);
  const shown = displayedTask(row).assignees ?? none;
  // The last replacement written, until the replica shows it, so quick taps build on each other.
  const [written, setWritten] = useState<TaskAssignees>();
  const assigned = written ?? shown;
  const [directory, setDirectory] = useState<AssigneeDirectory | null | undefined>(() => engine.taskAssignees.cached(row.pageId));
  const [query, setQuery] = useState("");
  useEffect(() => {
    if (written && sameAssignees(written, shown)) setWritten(undefined);
  }, [written, shown]);
  useEffect(() => {
    if (!open) {
      setQuery("");
      setWritten(undefined);
      return;
    }
    const abort = new AbortController();
    engine.taskAssignees.load(row.pageId, abort.signal).then(
      (value) => !abort.signal.aborted && setDirectory(value),
      () => !abort.signal.aborted && setDirectory((current) => current ?? null),
    );
    return () => abort.abort();
  }, [open, engine, row.pageId]);

  const count = shown.userIds.length + shown.groupIds.length;
  const label = t("mobileTasks.assignees");
  const value = count ? t("mobileTasks.assigneeSummary", { count }) : t("mobileTasks.noAssignees");
  const choices = directory ? assigneeChoices(directory, assigned, query) : undefined;
  const item = (choice: AssigneeChoice): PopoverListItem => ({
    id: choice.kind + ":" + choice.id,
    title: choice.name,
    selected: choice.selected,
    ...(choice.kind === "user" ? { initials: initials(choice.name) } : { symbol: "person.2" }),
  });
  const size = directory ? directory.users.length + directory.groups.length : 0;
  const configuration: PopoverConfiguration = {
    kind: "list",
    scheme,
    title: label,
    done: t("common.close"),
    list: {
      multiple: true,
      searchable: size > searchThreshold,
      searchPrompt: t("mobileTasks.searchAssignees"),
      filtersLocally: false,
      sections: choices ? [{ items: choices.selected.map(item) }, { items: choices.others.map(item) }] : [],
      message: directory === undefined ? t("common.loading") : directory === null ? t("mobileTasks.assigneesOffline") : undefined,
      ...(choices?.unnamed && { footer: t("mobileTasks.unnamedAssignees", { count: choices.unnamed }) }),
    },
  };
  function onEvent(event: PopoverEvent) {
    if (event.type === "query") setQuery(event.text);
    if (event.type !== "select" || !directory) return;
    const [kind, ...rest] = event.id.split(":");
    if (kind !== "user" && kind !== "group") return;
    const next = toggleAssignee(assigned, { kind, id: rest.join(":") }, event.selected);
    if (sameAssignees(next, assigned)) return;
    setWritten(next);
    void queue(row, { type: "task.setAssignees", ...next });
  }
  const button = (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={label}
      accessibilityValue={{ text: value }}
      accessibilityState={{ expanded: open }}
      onPress={() => setOpen(true)}
      style={({ pressed }) => [styles.control, pressed && { backgroundColor: colors.fillPressed[scheme] }]}
    >
      <NativeShellSymbol
        name={count ? "person.crop.circle.fill.badge.checkmark" : "person.crop.circle.badge.plus"}
        color={colors.tint[scheme]}
        style={styles.symbol}
      />
    </Pressable>
  );
  if (!open) return button;
  return (
    <NativePopoverAnchor
      open
      configuration={JSON.stringify(configuration)}
      onPopoverEvent={({ nativeEvent }) => onEvent(nativeEvent)}
      onDismiss={() => setOpen(false)}
    >
      {button}
    </NativePopoverAnchor>
  );
}

const styles = StyleSheet.create({
  control: { width: hitTarget.min, minHeight: hitTarget.min, alignItems: "center", justifyContent: "center", alignSelf: "flex-start" },
  symbol: { width: 20, height: 20 },
});
