import { expect, it, vi } from "vitest";
import { initials, nativeColor, optionContent, searchThreshold } from "../../src/database/cells/popover/content";
import { optionCreator, waitForOption } from "../../src/database/writes";
import type { DatabaseProperty } from "../../src/reuse/database";
import { property, selection } from "./fixture";

const t = (key: string, values?: Record<string, string | number>) => (values ? key + ":" + JSON.stringify(values) : key);
const options = (count: number) => Array.from({ length: count }, (_, i) => ({ id: "o" + i, name: "Option " + i, color: "blue" as const }));

it("converts token colours to the hex the native popover reads", () => {
  expect(nativeColor("#1a2b3c")).toBe("#1a2b3c");
  expect(nativeColor("rgb(255, 0, 16)")).toBe("#ff0010");
  expect(nativeColor("rgba(0, 0, 0, 0.5)")).toBe("#00000080");
  expect(nativeColor("tomato")).toBe("tomato");
});

it("builds avatar initials from the first and last word", () => {
  expect(initials("Robin Tester")).toBe("RT");
  expect(initials("  ada  ")).toBe("A");
  expect(initials("Mary Jane Watson")).toBe("MW");
  expect(initials("")).toBe("?");
});

it("lists select options as chips and searches once the list is long", () => {
  const short = optionContent(property("course", "select", "Course", { options: options(3) }), ["o1"], "light", t, false);
  expect(short.multiple).toBe(false);
  expect(short.searchable).toBe(false);
  expect(short.create).toBeUndefined();
  expect(short.sections).toHaveLength(1);
  expect(short.sections[0]!.items.map(({ id, selected }) => [id, selected])).toEqual([
    ["o0", false],
    ["o1", true],
    ["o2", false],
  ]);
  expect(short.sections[0]!.items[0]!.fill).toMatch(/^#[0-9a-f]{6,8}$/);

  const long = optionContent(property("course", "select", "Course", { options: options(searchThreshold + 1) }), [], "dark", t, false);
  expect(long.searchable).toBe(true);
});

it("offers Create with a native placeholder and asks for a name when there are no options", () => {
  const tags = optionContent(property("tags", "multi_select", "Tags", { options: [] }), [], "light", t, true);
  expect(tags.multiple).toBe(true);
  expect(tags.searchable).toBe(true);
  expect(tags.searchPrompt).toBe("option.searchMany");
  expect(tags.create).toBe('option.create:{"name":"%@"}');
  expect(tags.message).toBe("option.none");
});

it("groups status options by category, as on the web", () => {
  const status = property("status", "status", "Status", {
    options: [
      { id: "a", name: "Not started", color: "gray", group: "todo" },
      { id: "b", name: "Done", color: "green", group: "done" },
      { id: "c", name: "In progress", color: "blue", group: "in_progress" },
    ],
  });
  const content = optionContent(status, ["b"], "light", t, false);
  expect(content.sections.map(({ title, items }) => [title, items.map(({ id }) => id)])).toEqual([
    ["status.group.todo", ["a"]],
    ["status.group.in_progress", ["c"]],
    ["status.group.done", ["b"]],
  ]);
});

it("waits for a created option to arrive from the server", async () => {
  let current: DatabaseProperty = property("course", "select", "Course", { options: [] });
  setTimeout(() => (current = { ...current, config: { options: [{ id: "new", name: "New", color: "blue" }] } }), 5);
  await expect(waitForOption(() => current, "new", 1000, 2)).resolves.toBeUndefined();
  await expect(waitForOption(() => current, "missing", 6, 2)).rejects.toThrow();
});

it("creates options only for option properties a placement may configure", async () => {
  const addOption = vi.fn(async () => "new");
  const send = vi.fn();
  const course = property("course", "select", "Course", { options: [{ id: "new", name: "New", color: "blue" }] });
  const info = { schema: { properties: [course], role: "full", database: { locked: false } } } as never;
  const model = { addOption, supportsPropertyCommands: () => true };
  const make = optionCreator(model as never, selection, info, () => info, () => "id", send);

  expect(make(property("notes", "text"))).toBeUndefined();
  const create = make(course);
  expect(create).toBeDefined();
  await expect(create!("New")).resolves.toBe("new");
  expect(addOption).toHaveBeenCalledOnce();
  expect(send).toHaveBeenCalledOnce();
  expect(optionCreator({ addOption, supportsPropertyCommands: () => false } as never, selection, info, () => info, () => "id", send)(course)).toBeUndefined();
});
