import { act } from "react";
import { beforeEach, expect, it, vi } from "vitest";
import { button, entries, flat, growsWithText, mount, resetUi, t, tap, tree, ui, visibleButtons } from "./discovery-harness";
import { SavedSearchMenu } from "../../src/library/SavedSearchMenu";
import { SavedSearchRefusal } from "../../src/library/savedSearchCommands";
import type { DeviceSavedSearch } from "../../src/library/savedSearches";
import type { SearchFilters } from "../../src/reuse/search";
import type { SyncEngine } from "../../src/sync";

beforeEach(resetUi);

const search = (id: string, name: string, extra: Partial<DeviceSavedSearch> = {}) =>
  ({ id, name, query: name.toLowerCase(), filters: {}, order: 0, ...extra }) as DeviceSavedSearch;
const saved = [search("a", "Exams"), search("b", "Reading list"), search("c", "Unread PDFs")];

function menu(overrides: Partial<Parameters<typeof SavedSearchMenu>[0]> = {}) {
  const queue = vi.fn(async (_intent: unknown) => {});
  const sync = vi.fn(async () => ({ phase: "idle" }));
  const run = vi.fn();
  const show = vi.fn();
  const setFilters = vi.fn();
  const engine = { savedSearches: { queue }, sync } as unknown as SyncEngine;
  const props = {
    engine,
    query: "",
    filters: {} as SearchFilters,
    setFilters,
    run,
    offline: false,
    shown: true,
    show,
    searches: saved,
    selected: undefined as string | undefined,
    onPosition: vi.fn(),
    ...overrides,
  };
  return { element: <SavedSearchMenu {...props} />, queue, sync, run, show, setFilters, props };
}
const settle = () => act(async () => new Promise<void>((resolve) => setTimeout(resolve, 0)));

it.each(["light", "dark"] as const)("names every saved search and each of its actions, in reading order, in %s mode", async (scheme) => {
  ui.scheme = scheme;
  const view = mount();
  await view.render(menu({ selected: "b" }).element);
  expect(tree()).toEqual([
    "button: Saved searches (selected)",
    "button: Type = All types",
    "button: Edited = Any date",
    "button: Exams",
    "button: Rename saved search · Exams",
    "button: Delete this saved search · Exams",
    "button: Move down · Exams",
    "button: Reading list (selected)",
    "button: Rename saved search · Reading list",
    "button: Delete this saved search · Reading list",
    "button: Move up · Reading list",
    "button: Move down · Reading list",
    "button: Unread PDFs",
    "button: Rename saved search · Unread PDFs",
    "button: Delete this saved search · Unread PDFs",
    "button: Move up · Unread PDFs",
  ]);
  const labels = visibleButtons().map(({ props }) => props.accessibilityLabel);
  expect(new Set(labels).size).toBe(labels.length);
  for (const { props } of visibleButtons()) expect(props.accessibilityRole).toBe("button");
  expect(growsWithText()).toEqual([]);
});

it("offers Save only when there is something to save, and Clear filters only when a filter is set", async () => {
  const view = mount();
  await view.render(menu().element);
  expect(tree().some((line) => line.includes("Save this search"))).toBe(false);
  expect(tree().some((line) => line.includes("Clear filters"))).toBe(false);
  const typed = menu({ query: "algebra" });
  await view.render(typed.element);
  expect(tree().slice(0, 3)).toEqual(["button: Saved searches (selected)", "button: Save this search", "button: Type = All types"]);
  const filtered = menu({ filters: { kind: "file", editedSince: "7d" } as SearchFilters });
  await view.render(filtered.element);
  expect(tree().slice(0, 6)).toEqual([
    "button: Saved searches (selected)",
    "button: Save this search",
    "button: Type = Files",
    "button: Edited = Last 7 days",
    "button: Clear filters",
    "button: Exams",
  ]);
  await tap(view, "Clear filters");
  expect(filtered.setFilters).toHaveBeenCalledExactlyOnceWith({});
});

it("says so when nothing is saved yet, and runs a saved search then closes the list", async () => {
  const view = mount();
  await view.render(menu({ searches: [] }).element);
  expect(tree().slice(-1)).toEqual(["text: Save a search with its filters to find it here."]);
  const open = menu();
  await view.render(open.element);
  await tap(view, "Reading list");
  expect(open.run).toHaveBeenCalledExactlyOnceWith(saved[1]);
  expect(open.show).toHaveBeenCalledExactlyOnceWith(false);
  await tap(view, "Saved searches");
  expect(open.show).toHaveBeenLastCalledWith(false);
});

it("asks before deleting, names the search in the confirmation, and sends nothing until confirmed", async () => {
  const view = mount();
  const current = menu();
  await view.render(current.element);
  await tap(view, "Delete this saved search · Reading list");
  expect(ui.alert).toHaveBeenCalledExactlyOnceWith("Delete this saved search", "Reading list", [
    { text: "Cancel", style: "cancel" },
    { text: "Delete", style: "destructive", onPress: expect.any(Function) },
  ]);
  expect(current.queue).not.toHaveBeenCalled();
  ui.alert.mock.lastCall![2][0].onPress?.();
  expect(current.queue).not.toHaveBeenCalled();
  await act(async () => ui.alert.mock.lastCall![2][1].onPress());
  expect(current.queue).toHaveBeenCalledExactlyOnceWith({ type: "delete", search: saved[1] });
  await settle();
  expect(current.sync).toHaveBeenCalledOnce();
});

it("renames and creates through a named prompt, ignores a blank name, and does not sync while offline", async () => {
  const view = mount();
  const current = menu({ query: "algebra", filters: { kind: "page" } as SearchFilters, offline: true });
  await view.render(current.element);
  await tap(view, "Rename saved search · Exams");
  const [title, message, actions, type, value] = ui.prompt.mock.lastCall!;
  expect([title, message, type, value]).toEqual(["Rename saved search", "Name of the search", "plain-text", "Exams"]);
  expect(actions.map(({ text }: { text: string }) => text)).toEqual(["Cancel", "Save"]);
  await act(async () => actions[1].onPress("   "));
  await act(async () => actions[1].onPress(undefined));
  expect(current.queue).not.toHaveBeenCalled();
  await act(async () => actions[1].onPress("Finals"));
  expect(current.queue).toHaveBeenLastCalledWith({ type: "rename", search: saved[0], name: "Finals" });
  await tap(view, "Save this search");
  expect(ui.prompt.mock.lastCall![0]).toBe("Save this search");
  expect(ui.prompt.mock.lastCall![4]).toBeUndefined();
  await act(async () => ui.prompt.mock.lastCall![2][1].onPress("Algebra notes"));
  expect(current.queue).toHaveBeenLastCalledWith({ type: "create", query: "algebra", filters: { kind: "page" }, name: "Algebra notes" });
  await settle();
  expect(current.sync).not.toHaveBeenCalled();
});

it("moves a search by swapping neighbours, and disables moving while offline so the order cannot diverge", async () => {
  const view = mount();
  const current = menu();
  await view.render(current.element);
  await tap(view, "Move down · Exams");
  expect(current.queue).toHaveBeenLastCalledWith({ type: "reorder", ids: ["b", "a", "c"] });
  await tap(view, "Move up · Unread PDFs");
  expect(current.queue).toHaveBeenLastCalledWith({ type: "reorder", ids: ["a", "c", "b"] });
  const offline = menu({ offline: true });
  await view.render(offline.element);
  expect(tree().filter((line) => line.includes("Move"))).toEqual([
    "button: Move down · Exams (disabled)",
    "button: Move up · Reading list (disabled)",
    "button: Move down · Reading list (disabled)",
    "button: Move up · Unread PDFs (disabled)",
  ]);
  expect(button("Move down · Exams").onPress).toBeUndefined();
});

it("reports a refused change in words and to VoiceOver", async () => {
  const view = mount();
  const refused = menu();
  refused.queue.mockRejectedValueOnce(new SavedSearchRefusal("duplicate"));
  await view.render(refused.element);
  await tap(view, "Rename saved search · Exams");
  await act(async () => ui.prompt.mock.lastCall![2][1].onPress("Reading list"));
  await settle();
  await view.refresh();
  const message = t("mobileDiscovery.duplicateSearch");
  expect(tree()).toContain("text: " + message);
  expect(ui.announce).toHaveBeenCalledExactlyOnceWith(message);
});

it("says in words that the list of saved searches could not be read", async () => {
  const view = mount();
  await view.render(menu({ loadError: true, searches: [] }).element);
  expect(tree()).toContain("text: " + t("mobileDiscovery.loadFailed"));
});

const languages = ["en", "fr", "de"] as const;
const sizes = [1, 3.571] as const;
it.each(languages.flatMap((locale) => sizes.map((scale) => ({ locale, scale }))))(
  "saved searches at text scale $scale, $locale: each action names its search, is at least 44 points and grows with the text",
  async ({ locale, scale }) => {
    ui.locale = locale;
    ui.scale = scale;
    const view = mount();
    await view.render(menu({ query: "x", filters: { kind: "page" } as SearchFilters }).element);
    expect(growsWithText()).toEqual([]);
    const labels = visibleButtons().map(({ props }) => props.accessibilityLabel!);
    expect(new Set(labels).size).toBe(labels.length);
    for (const name of saved.map((entry) => entry.name)) {
      const own = labels.filter((label) => label.includes(" · " + name));
      expect(own).toHaveLength(name === "Reading list" ? 4 : 3);
      expect(own).toContain(t("mobileDiscovery.searchAction", { action: t("mobileDiscovery.renameSearch"), name }));
      expect(own).toContain(t("mobileDiscovery.searchAction", { action: t("search.deleteSaved"), name }));
    }
    for (const label of labels) expect(label).not.toMatch(/^[a-z]+\.[a-zA-Z.]+$/);
    for (const { props } of visibleButtons()) expect(flat(props.style).maxWidth ?? "100%").toBe("100%");
    expect(entries("view").some(({ props }) => flat(props.style).flexWrap === "wrap")).toBe(true);
  },
);
