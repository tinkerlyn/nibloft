// The inbox as people use it: what it says of each item, and what every control asks for. What is kept and sent: inbox.test.ts.
import { act } from "react";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { emptyInbox, itemOf, type Inbox as InboxState } from "../../src/notices/model";
import { nativeRoot } from "../database/native-tree";
import { notice, reminder } from "./fixtures";
import { spoken } from "./screens";

const now = Date.parse("2026-12-30T10:00:00Z");
const MINUTE = 60_000;
const ui = vi.hoisted(() => ({
  inbox: undefined as unknown,
  listeners: new Set<() => void>(),
  available: true,
  online: true,
  engine: { readInbox: vi.fn(), queueNotices: vi.fn(), sync: vi.fn(async () => {}), subscribeDiscussion: vi.fn() },
  dismiss: vi.fn(async () => {}),
}));
vi.mock("react", async () => (await import("./screens")).web());
vi.mock("react-native", async () => (await import("./screens")).reactNative());
vi.mock("@react-navigation/native", () => ({ useIsFocused: () => true }));
vi.mock("../../modules/controls", async () => ({ SegmentedControl: (await import("../database/native-tree")).native("Segments") }));
vi.mock("../../modules/shell", async () => ({ NativeShellSymbol: (await import("../database/native-tree")).native("Symbol") }));
vi.mock("../../src/account/preferences/AccountProvider", async () => (await import("./screens")).presentation());
vi.mock("../../src/account/preferences/SettingsUI", async () => ({ SettingsText: (await import("../database/native-tree")).native("Text") }));
vi.mock("../../src/design/feedback", async () => ({ EmptyState: (await import("../database/native-tree")).native("Empty") }));
vi.mock("../../src/design/PageAction", async () => {
  const { native } = await import("../database/native-tree");
  return { PageAction: native("Action"), PageMenu: native("Menu") };
});
vi.mock("../../src/connection/runtime", () => ({
  connection: { getSnapshot: () => ({ accounts: [{ identity: { issuer: "https://one.example", instanceId: "a".repeat(32), userId: "me" }, state: ui.online ? "online" : "offline" }] }) },
}));
vi.mock("../../src/notifications/reminder-source", () => ({ reminderAccountAvailable: () => ui.available }));
vi.mock("../../src/shell/GutterFrame", () => ({ usePageInsetStyle: () => ({}) }));
vi.mock("../../src/sync/native", () => ({ openAccountSync: async () => ui.engine }));
vi.mock("../../src/tabs/useScrollPosition", () => ({ useScrollPosition: () => ({ onLayout() {} }) }));
vi.mock("../../src/reminders/replica", () => ({ dismissReminder: ui.dismiss }));

const { Inbox, seenAfter } = await import("../../src/notices/Inbox");

const account = { issuer: "https://one.example", instanceId: "a".repeat(32), userId: "me" };
const open = vi.fn();
let root: ReturnType<typeof nativeRoot>;
const all = (kind: string) => root.container.all().filter((element) => element.kind === kind);
const spokenLines = () => all("Pressable").map(({ props }) => props.accessibilityLabel as string);
const buttons = () => [...all("Action"), ...all("Menu")].map(({ props }) => props.label as string);
const press = (label: string) => act(async () => [...all("Action"), ...all("Pressable")].find(({ props }) => (props.label ?? props.accessibilityLabel) === label)!.props.onPress());
const pass = (ms: number) => act(async () => void (await vi.advanceTimersByTimeAsync(ms)));
const list = (value: string) => act(async () => all("Segments")[0]!.props.onChange(value));
async function show(frames: Parameters<typeof itemOf>[0][], more: Partial<InboxState> = {}) {
  ui.inbox = { ...emptyInbox, items: frames.map(itemOf), ...more };
  await act(async () => ui.listeners.forEach((listener) => listener()));
  await pass(0);
}
async function render(frames: Parameters<typeof itemOf>[0][], more: Partial<InboxState> = {}) {
  ui.inbox = { ...emptyInbox, items: frames.map(itemOf), ...more };
  await root.render(<Inbox account={account} open={open} />);
  await pass(0);
}

const item = { page: { title: "Fix the door", key: "WEB-12", kind: "row" as const, databaseId: "db", source: "db" } };
const comment = notice("c", "row", now - MINUTE, { ...item, kind: "comment", comment: { threadId: "thread", excerpt: "Looks good", count: 1 } });
const status = notice("s", "row", now - 2 * MINUTE, {
  ...item,
  kind: "status",
  comment: undefined,
  status: { before: { name: "To do", color: "gray" }, after: { name: "Done", color: "green" } },
  read: true,
});
const mention = notice("m", "download", now - 3 * MINUTE, { page: { title: "Notes" } });

beforeEach(() => {
  vi.stubEnv("TZ", "UTC");
  vi.useFakeTimers({ now });
  vi.clearAllMocks();
  Object.assign(ui, { available: true, online: true });
  ui.listeners.clear();
  ui.engine.readInbox.mockImplementation(async () => ui.inbox);
  ui.engine.queueNotices.mockResolvedValue(undefined);
  ui.engine.subscribeDiscussion.mockImplementation((listener: () => void) => {
    ui.listeners.add(listener);
    return () => ui.listeners.delete(listener);
  });
  root = nativeRoot();
});
afterEach(async () => {
  await root.unmount();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
});

it("says by item what happened, in the browser's words, and opens the item or the comment", async () => {
  await render([comment, status, mention]);
  expect(all("Segments")[0]!.props.choices.map(({ label }: { label: string }) => label)).toEqual(["Open", "Later", "Done"]);
  const [head, first, second, other, last] = spokenLines();
  expect(head).toMatch(/12 Fix the door$/);
  expect(first).toMatch(/^New\. .*Looks good.*you watch/i);
  expect(second).toContain("To do, Done");
  expect(second).not.toContain("New.");
  expect(other).toBe("Notes");
  expect(last).toContain("Ada");
  expect(buttons()).toEqual(["Mark all as read", "Move read ones to Done", `Done: ${head}`, "Done: Notes", `Remind me later: ${head}`, "Remind me later: Notes"]);
  await press(first!);
  expect(open).toHaveBeenLastCalledWith({ pageId: "row", databaseId: "db", threadId: "thread" });
  await press(second!);
  expect(open).toHaveBeenLastCalledWith({ pageId: "row", databaseId: "db" });
  await press(head!);
  expect(open).toHaveBeenLastCalledWith({ pageId: "row", databaseId: "db" });
  await press(last!);
  expect(open).toHaveBeenLastCalledWith({ pageId: "download", threadId: "thread" });
  ui.available = false;
  open.mockClear();
  await press("Notes");
  expect(open).not.toHaveBeenCalled();
});

it("says who gave a comment which sign", async () => {
  const reaction = (id: string, people: number, signs: NonNullable<typeof comment.value.reactions>["signs"]) =>
    notice(id, "row", now - MINUTE, { ...item, kind: "reaction", comment: { threadId: "thread", excerpt: "Shall we?", count: 1 }, reactions: { people, signs } });
  await render([reaction("one", 1, [{ sign: "heart", names: ["Ada"] }]), reaction("two", 2, [{ sign: "heart", names: ["Ada", "Ben"] }, { sign: "rocket", names: ["Ben"] }])]);
  const lines = spokenLines();
  expect(lines.find((line) => line.includes("Ada reacted to your comment. Heart: Ada. Shall we?"))).toBeDefined();
  expect(lines.find((line) => line.includes("2 people reacted to your comment. Heart: Ada, Ben. Rocket: Ben. Shall we?"))).toBeDefined();
  expect(root.container.text).toContain("❤️ Ada, Ben");
  await press(lines[1]!);
  expect(open).toHaveBeenLastCalledWith({ pageId: "row", databaseId: "db", threadId: "thread" });
});

it("says what a feature for spaces tells in the words it came with, and opens its item", async () => {
  await render([notice("one", "row", now - MINUTE, { ...item, kind: "feature", comment: undefined, text: "All checks passed" })]);
  const line = spokenLines().find((spoken) => spoken.includes("All checks passed"));
  expect(line).toBeDefined();
  await press(line!);
  expect(open).toHaveBeenLastCalledWith({ pageId: "row", databaseId: "db" });
});

it("marks as read what was on the screen for a moment, once, and keeps it marked during the visit", async () => {
  await render([comment, status, mention, reminder("due", "row", now - MINUTE)]);
  await pass(seenAfter - 10);
  expect(ui.engine.queueNotices).not.toHaveBeenCalled();
  await pass(20);
  // A reminder stays unread until it is done.
  expect(ui.engine.queueNotices.mock.calls).toEqual([[{ type: "notices.read", payload: { ids: ["c", "m"] } }]]);
  const read = { ...comment, value: { ...comment.value, read: true } };
  await show([read, status, mention]);
  expect(spokenLines().filter((line) => line.startsWith("New"))).toHaveLength(2);
  // The server refused the other: it isn't sent every few seconds.
  await pass(10 * seenAfter);
  expect(ui.engine.queueNotices).toHaveBeenCalledOnce();
});

it("does and puts off a whole item, and brings it back", async () => {
  await render([comment, status, mention]);
  const name = spokenLines()[0]!;
  await press(`Done: ${name}`);
  expect(ui.engine.queueNotices).toHaveBeenLastCalledWith({ type: "notices.done", payload: { ids: ["c", "s"] } });
  expect(ui.engine.sync).toHaveBeenCalled();
  // VoiceOver goes on where the item was.
  await show([mention]);
  expect(spoken.event).toHaveBeenCalledWith(expect.objectContaining({ props: expect.objectContaining({ accessibilityLabel: "Notes" }) }), "focus");

  const menu = all("Menu")[0]!;
  const choices = JSON.parse(menu.props.menu) as { id: string; title: string }[];
  expect(choices.map(({ id }) => id)).toEqual(["inAnHour", "thisEvening", "tomorrow", "nextWeek"]);
  expect(choices[0]).toMatchObject({ title: "In an hour", subtitle: expect.stringContaining("11:00") });
  await act(async () => menu.props.onPick("inAnHour"));
  expect(ui.engine.queueNotices).toHaveBeenLastCalledWith({ type: "notices.later", payload: { ids: ["m"], until: "2026-12-30T11:00:00.000Z" } });

  await show([{ ...mention, value: { ...mention.value, read: true, laterUntil: "2026-12-30T11:00:00.000Z" } }]);
  expect(all("Empty")[0]!.props.title).toBe("Nothing new");
  await list("later");
  expect(spokenLines()[1]).toContain("11:00");
  await press("Bring back now: Notes");
  expect(ui.engine.queueNotices).toHaveBeenLastCalledWith({ type: "notices.later", payload: { ids: ["m"], until: null } });
  // It comes back by itself, also without a connection.
  await list("open");
  expect(spokenLines()).toEqual([]);
  await pass(60 * MINUTE);
  expect(spokenLines()[0]).toBe("Notes");
});

it("marks everything as read, and moves away what is", async () => {
  await render([comment, status, mention]);
  await press("Move read ones to Done");
  expect(ui.engine.queueNotices).toHaveBeenLastCalledWith({ type: "notices.done", payload: { ids: ["s"] } });
  await press("Mark all as read");
  expect(ui.engine.queueNotices).toHaveBeenLastCalledWith({ type: "notices.read", payload: { ids: ["c", "m"] } });
  await list("done");
  expect(all("Empty")[0]!.props.title).toBeTruthy();
  expect(buttons()).toEqual([]);
});

it("lists the reminders to come apart, and takes one away by its own command", async () => {
  const coming = { ...reminder("coming", "row", now + MINUTE), databaseId: "db", source: "db" };
  await render([coming]);
  expect(root.container.text).toContain("Nothing new");
  expect(buttons()).toEqual(["Done: coming"]);
  await press("Done: coming");
  expect(ui.dismiss).toHaveBeenCalledWith(ui.engine, expect.objectContaining({ id: "coming" }), expect.any(Function), undefined);
  await press(spokenLines()[0]!);
  expect(open).toHaveBeenLastCalledWith({ pageId: "row", databaseId: "db" });
  // It comes due while one looks.
  await pass(MINUTE + 1000);
  expect(buttons()).toEqual(["Done: row", "Remind me later: row"]);
});

it("offers an older server only what it knows", async () => {
  await render([reminder("due", "row", now - MINUTE)], { complete: false });
  expect(root.container.text).toContain("This server doesn't have the whole inbox yet");
  expect(all("Segments")).toEqual([]);
  expect(buttons()).toEqual(["Done: row"]);
  await press("Done: row");
  await pass(5 * seenAfter);
  expect(ui.dismiss).toHaveBeenCalledOnce();
  expect(ui.engine.queueNotices).not.toHaveBeenCalled();
});

it("shows thirty items at first, and says what fails", async () => {
  await render(Array.from({ length: 35 }, (_, i) => notice("n" + i, "p" + i, now - i * MINUTE, { read: true })));
  expect(buttons().filter((label) => label.startsWith("Done:"))).toHaveLength(30);
  await press("Show more");
  expect(buttons().filter((label) => label.startsWith("Done:"))).toHaveLength(35);
  ui.engine.queueNotices.mockRejectedValue(new Error("full"));
  await press("Done: p0");
  expect(spoken.announce).toHaveBeenLastCalledWith("The inbox could not be updated.");
  expect(root.container.text).toContain("The inbox could not be updated.");
});
