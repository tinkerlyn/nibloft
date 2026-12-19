import { expect, it, vi } from "vitest";
import { tIn } from "../../src/reuse/i18n";
import { describeNotSent } from "../../src/sidebar/notSent";
import { compareEdit } from "../../src/sync/editValues";
import { assigneeChoices, assigneeDirectories, rebaseAssignees, toggleAssignee } from "../../src/tasks/assignees";
import { displayedTask, isTaskCommand, isTaskEdit, taskEditSatisfied, type TaskRow } from "../../src/tasks/model";
import { taskEditable } from "../../src/tasks/TaskControls";

vi.mock("react-native", () => ({ AccessibilityInfo: {}, Alert: {}, Pressable: "Pressable", StyleSheet: { create: (styles: unknown) => styles } }));
vi.mock("../../modules/popover", () => ({ NativePopoverAnchor: "PopoverAnchor" }));
vi.mock("../../modules/shell", () => ({ NativeShellSymbol: "Symbol" }));
vi.mock("../../src/account/preferences/AccountProvider", () => ({ useAccountPresentation: () => ({}) }));

const t = (key: Parameters<typeof tIn>[1], params?: Record<string, string | number>) => tIn("en", key, params);
const field = (value: unknown) => ({ value, revision: "r" });

function taskRow(overrides: Partial<TaskRow> = {}): TaskRow {
  return {
    id: "task:1",
    pageId: "page",
    value: { key: "b:one", text: "One", checked: false, date: null, repeat: null },
    assignees: { userIds: ["hidden"], groupIds: [] },
    target: { id: "task:1", fields: { checked: field(false), dueDate: field(null), assignees: field({ userIds: ["hidden"], groupIds: [] }) } },
    ...overrides,
  } as unknown as TaskRow;
}

it("names the two edits as task commands without changing what counts as a check", () => {
  expect(isTaskEdit({ type: "task.setDueDate" })).toBe(true);
  expect(isTaskEdit({ type: "task.setAssignees" })).toBe(true);
  expect(isTaskEdit({ type: "task.check" })).toBe(false);
  expect(isTaskCommand({ type: "task.check" })).toBe(true);
  expect(isTaskCommand({ type: "comment.reply" })).toBe(false);
});

it("shows queued values over the replica's and knows when the task already holds them", () => {
  const row = taskRow({ edits: { date: "2031-02-22", assignees: { userIds: ["b", "a"], groupIds: [] } } });
  expect(displayedTask(row)).toEqual({ date: "2031-02-22", assignees: { userIds: ["b", "a"], groupIds: [] } });
  expect(displayedTask(taskRow({ edits: { date: null } })).date).toBeNull();
  expect(displayedTask(taskRow()).date).toBeNull();
  const assign = { type: "task.setAssignees", payload: { userIds: ["hidden", "hidden"], groupIds: [] } } as never;
  expect(taskEditSatisfied(assign, taskRow())).toBe(true);
});

it("shows the controls only when the server takes the edit and the task carries a signed base", () => {
  const engine = (dueDate: boolean, assignees: boolean) => ({ supportsTaskEdits: () => ({ dueDate, assignees }) }) as never;
  expect(taskEditable(engine(true, true), taskRow())).toEqual({ dueDate: true, assignees: true });
  expect(taskEditable(engine(false, false), taskRow())).toEqual({ dueDate: false, assignees: false });
  expect(taskEditable(undefined, taskRow())).toEqual({ dueDate: false, assignees: false });
  expect(taskEditable(engine(true, true), taskRow({ readOnly: "locked" }))).toEqual({ dueDate: false, assignees: false });
  const noBase = taskRow({ target: { id: "task:1", fields: { checked: field(false) } } } as never);
  expect(taskEditable(engine(true, true), noBase)).toEqual({ dueDate: false, assignees: false });
});

it("lists named assignees first, counts the unnamed ones and keeps them through a change", () => {
  const directory = {
    revision: "1",
    users: [
      { id: "u2", name: "Zoë" },
      { id: "u1", name: "Ana" },
    ],
    groups: [{ id: "g1", name: "Design" }],
  };
  const assigned = { userIds: ["hidden", "u2"], groupIds: [] };
  const choices = assigneeChoices(directory, assigned);
  expect(choices.selected.map(({ id }) => id)).toEqual(["u2"]);
  expect(choices.others.map(({ id }) => id)).toEqual(["u1", "g1"]);
  expect(choices.unnamed).toBe(1);
  expect(assigneeChoices(directory, assigned, "zoe").selected.map(({ id }) => id)).toEqual(["u2"]);
  expect(toggleAssignee(assigned, { kind: "user", id: "u2" }, false)).toEqual({ userIds: ["hidden"], groupIds: [] });
  expect(toggleAssignee(assigned, { kind: "group", id: "g1" }, true)).toEqual({ userIds: ["hidden", "u2"], groupIds: ["g1"] });
});

it("replays a held assignee change on the current assignees", () => {
  const base = { userIds: ["a", "b"], groupIds: [] };
  const intended = { userIds: ["a", "c"], groupIds: ["g"] };
  expect(rebaseAssignees(intended, base, { userIds: ["a", "b", "d"], groupIds: [] })).toEqual({ userIds: ["a", "d", "c"], groupIds: ["g"] });
  expect(rebaseAssignees(intended, undefined, { userIds: [], groupIds: [] })).toEqual(intended);
});

it("keeps each page's directory for offline use and drops the oldest past the limit", async () => {
  let fail = false;
  const read = vi.fn(async (pageId: string) => {
    if (fail) throw new Error("offline");
    return { revision: pageId, users: [], groups: [] };
  });
  const directories = assigneeDirectories(read, 2);
  await directories.load("a");
  await directories.load("b");
  await directories.load("c");
  fail = true;
  await expect(directories.load("c")).resolves.toMatchObject({ revision: "c" });
  await expect(directories.load("a")).rejects.toThrow("offline");
  directories.clear();
  expect(directories.cached("c")).toBeUndefined();
});

it("compares a held edit's intended value with the current one", () => {
  const date = { type: "task.setDueDate", payload: { date: "2031-02-22" } } as never;
  expect(compareEdit(date, { dueDate: null }, { dueDate: "2031-02-23" })).toEqual({ dueDate: { intent: "2031-02-22", base: null, current: "2031-02-23" } });
  const assign = { type: "task.setAssignees", payload: { userIds: ["b", "a"], groupIds: [] } } as never;
  expect(compareEdit(assign, {}, {})).toEqual({ assignees: { intent: { userIds: ["a", "b"], groupIds: [] } } });
});

it.each([
  ["locked", "error.pageLocked", false],
  ["access_changed", "tasks.readOnly", true],
  ["no_permission", "tasks.readOnly", true],
  ["tasks_unavailable", "mobileTasks.editsUnavailable", false],
  ["task_not_listed", "mobileTasks.notListed", false],
  ["target_deleted", "mobileTasks.notListed", false],
  ["target_trashed", "error.pageTrashed", false],
  ["clock_skew", "mobileAccount.checkClock", true],
  ["conflicted", "mobileTasks.editChanged", true],
] as const)("explains a held due date edit refused as %s", (reason, message, canRetry) => {
  const record = {
    command: {
      id: "c",
      type: "task.setDueDate",
      payload: { id: "task:1", pageId: "page", key: "b:one", date: "2031-02-22", timeZone: "UTC" },
      base: {},
      dependsOn: [],
    },
    reason,
    outcome: null,
    values: { dueDate: { intent: "2031-02-22", current: null } },
    currentTaskText: "One",
  } as never;
  const catalog = { pages: new Map([["page", { id: "page", title: "Notes", role: "editor", locked: reason === "locked" }]]) } as never;
  expect(describeNotSent(record, catalog, t)).toMatchObject({
    label: t("mobileTasks.setDueDate"),
    message: t(message),
    canRetry,
    intent: expect.stringContaining("One"),
  });
});

it("explains an assignee who is no longer available, and a cleared date", () => {
  const catalog = { pages: new Map([["page", { id: "page", title: "Notes", role: "editor" }]]) } as never;
  const assign = {
    command: {
      id: "c",
      type: "task.setAssignees",
      payload: { id: "task:1", pageId: "page", key: "b:one", userIds: ["a", "b"], groupIds: [] },
      base: {},
      dependsOn: [],
    },
    reason: "validation",
    outcome: { outcome: "refused", reason: "validation", message: "A person or group cannot be mentioned here." },
    values: { assignees: { intent: { userIds: ["a", "b"], groupIds: [] }, current: { userIds: ["a"], groupIds: [] } } },
  } as never;
  expect(describeNotSent(assign, catalog, t)).toMatchObject({
    label: t("mobileTasks.setAssignees"),
    message: t("mobileTasks.assigneeUnavailable"),
    intent: t("mobileTasks.assigneeSummary", { count: 2 }),
    current: t("mobileTasks.assigneeSummary", { count: 1 }),
    canRetry: false,
  });
  const clear = {
    command: { id: "c", type: "task.setDueDate", payload: { id: "task:1", pageId: "page", key: "b:one", date: null }, base: {}, dependsOn: [] },
    reason: "conflicted",
    outcome: null,
    values: { dueDate: { intent: null, current: "2031-02-22" } },
  } as never;
  expect(describeNotSent(clear, catalog, t)).toMatchObject({ label: t("mobileTasks.clearDueDate"), intent: t("tasks.group.none") });
});
