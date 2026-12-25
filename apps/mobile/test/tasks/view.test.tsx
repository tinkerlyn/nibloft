import { Children, isValidElement, type ReactNode } from "react";
import { expect, it, vi } from "vitest";
import { TaskLine, TasksView, emptyMessage, rowPosition, taskFilterMenu, taskLocator } from "../../src/tasks/TasksView";
import { orderTaskRows, taskLists, type TaskRow } from "../../src/tasks/model";
import { tIn } from "../../src/reuse/i18n";

vi.mock("react-native", () => ({
  AppState: {},
  FlatList: "FlatList",
  Pressable: "Pressable",
  Text: "Text",
  TextInput: "TextInput",
  View: "View",
  StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
}));
vi.mock("@react-navigation/native", () => ({ useIsFocused: () => true }));
vi.mock("../../src/shell/GutterFrame", () => ({ usePageInsetStyle: () => undefined }));
vi.mock("../../modules/shell", () => ({ NativeShellSymbol: "Symbol", NativeTaskKeys: "TaskKeys" }));
vi.mock("../../modules/popover", () => ({ NativePopoverAnchor: "PopoverAnchor" }));
vi.mock("../../modules/controls", () => ({ MenuButton: "MenuButton", SearchField: "SearchField", SegmentedControl: "SegmentedControl" }));
vi.mock("../../src/design/feedback", () => ({ EmptyState: "EmptyState" }));
vi.mock("../../src/account/preferences/AccountProvider", () => ({
  useAccountPresentation: () => ({ scheme: "dark", locale: "en", t: (key: Parameters<typeof tIn>[1]) => tIn("en", key) }),
}));
vi.mock("../../src/account/preferences/runtime", () => ({ subscribeEmpty: () => () => undefined }));
vi.mock("../../src/account/preferences/SettingsUI", () => ({ SettingsText: "SettingsText" }));

function row(index = 1): TaskRow {
  return {
    id: "task-" + index,
    kind: "task",
    pageId: "page-" + Math.floor(index / 100),
    target: null,
    fingerprint: "fixture",
    value: {
      pageId: "page-" + Math.floor(index / 100),
      pageTitle: index === 1 ? "Garden notebook" : "Notebook",
      pageIcon: null,
      workspaceId: "workspace",
      key: "b:" + index,
      text: index === 1 ? "Réviser plants" : "Water plants",
      checked: false,
      date: index === 1 ? "2026-03-08" : null,
      mentionsMe: index === 1,
      repeat: null,
      checkedAt: null,
      canEdit: true,
    },
  };
}

function controls(node: ReactNode): { accessibilityRole: string; accessibilityLabel: string; disabled?: boolean; onPress(): void }[] {
  if (!isValidElement<{ children?: ReactNode; accessibilityRole?: string; accessibilityLabel: string; disabled?: boolean; onPress(): void }>(node)) return [];
  const { children, accessibilityRole, ...rest } = node.props;
  return accessibilityRole ? [{ accessibilityRole, ...rest }] : Children.toArray(children).flatMap(controls);
}

it("announces state, due date and page for each task, and distinguishes opening from completion", () => {
  const toggle = vi.fn();
  const open = vi.fn();
  const task = row();
  const [check, link] = controls(TaskLine({ row: task, date: "Today", overdue: false, showPage: false, selected: true, toggle, open }));
  expect(check).toMatchObject({ accessibilityRole: "button", accessibilityLabel: "Complete to-do. Réviser plants", disabled: false });
  expect(link).toMatchObject({ accessibilityRole: "link", accessibilityLabel: "Réviser plants. Unchecked. Today. Garden notebook" });
  check!.onPress();
  link!.onPress();
  expect(toggle).toHaveBeenCalledOnce();
  expect(open).toHaveBeenCalledOnce();
  expect(taskLocator(task)).toEqual({ pageId: task.pageId, block: "1", find: "Réviser plants" });
  // A to-do without an ID of its own is found by its rank in the page.
  expect(taskLocator({ ...task, value: { ...task.value, key: "i:12" } })).toEqual({ pageId: task.pageId, task: 12 });
  expect(taskLocator({ ...task, value: { ...task.value, key: "i:x" } })).toBeUndefined();
});

it.each(["locked", "access"] as const)("exposes the read-only reason for %s and disables the checkbox", (readOnly) => {
  const toggle = vi.fn();
  const open = vi.fn();
  const [check, link] = controls(TaskLine({ row: { ...row(), readOnly }, overdue: false, showPage: true, selected: false, toggle, open }));
  expect(check).toMatchObject({ disabled: true });
  const expected = readOnly === "locked" ? "error.pageLocked" : "tasks.readOnly";
  expect(link?.accessibilityLabel).toContain(tIn("en", expected));
});

it("groups all 5,000 rows and searches task text and page with the web filters", () => {
  const rows = Array.from({ length: 5_000 }, (_, i) => row(i));
  const now = new Date(2026, 2, 8, 12).getTime();
  const today = "2026-03-08";
  const all = taskLists(rows, { groupBy: "page" }, today, now);
  expect(all.count).toBe(5_000);
  expect(all.groups).toHaveLength(50);
  expect(all.groups[0]?.data.map(({ id }) => id)).toEqual(rows.slice(0, 100).map(({ id }) => id));
  const filtered = taskLists(rows, { groupBy: "date", mine: true, dated: true, query: "reviser garden" }, today, now);
  expect(filtered.groups.map(({ id, data }) => [id, data.map(({ id }) => id)])).toEqual([["today", ["task-1"]]]);
});

it("explains that Tasks requires signing in again instead of returning a blank pane", () => {
  function textOf(node: ReactNode): string {
    if (typeof node === "string") return node;
    if (!isValidElement<{ children?: ReactNode }>(node)) return "";
    return Children.toArray(node.props.children).map(textOf).join(" ");
  }
  expect(textOf(TasksView({ available: false, needsSignIn: true, supported: true, offline: true, open: vi.fn(), spaces: [] }))).toContain(
    "Sign in again to see your tasks.",
  );
});

it("uses page update time and task position without disturbing equally recent completed tasks", () => {
  const withOrder = (index: number, updatedAt: number, position: number) => ({ ...row(index), order: { updatedAt, position } });
  const a = withOrder(1, 10, 0);
  const c = withOrder(100, 20, 2);
  const b = withOrder(101, 20, 1);
  const done = [row(3), row(2)].map((item) => ({ ...item, value: { ...item.value, checked: true } }));
  expect(orderTaskRows([a, c, b, ...done])).toEqual([b, c, a, ...done]);
});

const t = (key: Parameters<typeof tIn>[1], vars?: Parameters<typeof tIn>[2]) => tIn("en", key, vars);
const spaces = [
  { id: "personal", name: "Personal", kind: "shared" },
  { id: "bio", name: "Biology BSc", kind: "shared" },
];
const titleOfSpace = (space: (typeof spaces)[number]) => space.name;

it("puts the web's filter chips into one Filter menu: two toggles, a space submenu and Clear filters", () => {
  const idle = taskFilterMenu({ mine: false, dated: false, workspaceId: "", spaces, titleOfSpace, t });
  expect(idle).toMatchObject({ title: "Filter", label: "Filter", active: false });
  expect(idle.items).toEqual([
    {
      type: "menu",
      title: "",
      inline: true,
      children: [
        { id: "mine", title: "Mentioning me", symbol: "at", checked: false },
        { id: "dated", title: "With a date", symbol: "calendar", checked: false },
      ],
    },
    {
      type: "menu",
      title: "Space",
      subtitle: "All spaces",
      symbol: "square.stack",
      single: true,
      children: [
        { id: "space:", title: "All spaces", checked: true },
        { id: "space:personal", title: "Personal", checked: false },
        { id: "space:bio", title: "Biology BSc", checked: false },
      ],
    },
  ]);
  const one = taskFilterMenu({ mine: true, dated: false, workspaceId: "", spaces, titleOfSpace, t });
  expect(one).toMatchObject({ title: "Mentioning me", label: "Filter: Mentioning me", active: true });
  expect(one.items.at(-1)).toEqual({ type: "menu", title: "", inline: true, children: [{ id: "clear", title: "Clear filters", symbol: "xmark.circle" }] });
  const many = taskFilterMenu({ mine: true, dated: true, workspaceId: "bio", spaces, titleOfSpace, t });
  expect(many).toMatchObject({ title: "Filter · 3", label: "Filter: Mentioning me, With a date, Biology BSc" });
  expect(taskFilterMenu({ mine: false, dated: false, workspaceId: "", spaces: [], titleOfSpace, t }).items).toHaveLength(1);
});

it("draws each section as one box: rounded ends, hairlines between rows", () => {
  expect([0].map((i) => rowPosition(i, 1))).toEqual(["only"]);
  expect([0, 1, 2].map((i) => rowPosition(i, 3))).toEqual(["first", "middle", "last"]);
  const styleOf = (position: "only" | "first" | "middle" | "last") => {
    const element = TaskLine({ row: row(), overdue: false, showPage: false, selected: false, position, toggle: vi.fn(), open: vi.fn() });
    const divider = Children.toArray((element.props as { children: ReactNode }).children).filter(
      (child) => isValidElement(child) && child.type === "View",
    );
    return { style: Object.assign({}, ...(element.props as { style: object[] }).style.filter(Boolean)), dividers: divider.length };
  };
  expect(styleOf("only").style).toMatchObject({ borderTopWidth: 1, borderBottomWidth: 1, borderTopLeftRadius: 10, borderBottomLeftRadius: 10 });
  expect(styleOf("only").dividers).toBe(0);
  expect(styleOf("middle").style).not.toHaveProperty("borderTopWidth");
  expect(styleOf("middle").dividers).toBe(1);
  expect(styleOf("last").style).toMatchObject({ borderBottomWidth: 1 });
});

it("keeps the empty state's message from repeating its title", () => {
  expect(emptyMessage(t("tasks.empty"), t("widget.tasksEmpty"))).toBe("The to-dos you write in your pages (type [] or /to-do) all show up here.");
  expect(emptyMessage("Rien à faire.", "Nothing left to do.")).toBe("Rien à faire.");
});
