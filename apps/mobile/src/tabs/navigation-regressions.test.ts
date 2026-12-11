import { expect, it } from "vitest";
import { encodeScene, restoreScene, type SceneState } from "../scenes/state";
import type { Target } from "../sidebar/model";
import { canFollow, follow, makeWindow, maxTabs, openBeside, openTab, pruneWindow, shownEntry, shownTab, stepHistory, togglePin, updatePane } from "./model";

const database = { type: "page", id: "db-1" } as const;
const row = { type: "page", id: "row-1", databaseId: database.id } as const;
const other = { type: "page", id: "other" } as const;
const readable = (id: string) => id === database.id || id === other.id;

it("keeps an ordinary database row opened full page, in a tab or beside without a row catalog frame", () => {
  expect(readable(row.id)).toBe(false);
  const opened = updatePane(makeWindow(), "main", (pane) => follow(pane, row));
  expect(shownEntry(pruneWindow(opened, readable).main).target).toEqual(row);

  const tabbed = updatePane(makeWindow(), "main", (pane) => openTab(pane, row));
  expect(shownEntry(pruneWindow(tabbed, readable).main).target).toEqual(row);
  expect(pruneWindow(tabbed, readable).main.tabs).toHaveLength(2);

  const beside = openBeside(makeWindow(), row);
  expect(shownEntry(pruneWindow(beside, readable).side!).target).toEqual(row);
});

it("walks back and forward through an ordinary row and restores a window with the row active", () => {
  const navigation = updatePane(makeWindow(), "main", (pane) => follow(follow(follow(pane, database), row), other));
  const pane = pruneWindow(navigation, readable).main;
  const back = stepHistory(pane, -1);
  expect(shownEntry(back).target).toEqual(row);
  expect(shownEntry(stepHistory(back, -1)).target).toEqual(database);
  expect(shownEntry(stepHistory(back, 1)).target).toEqual(other);

  const state: SceneState = {
    navigation: { ...navigation, main: back },
    docked: true,
    inspector: false,
    inspectorTabs: {},
    expanded: [],
    collapsed: [],
    compactPage: false,
    focus: false,
  };
  const snapshot = encodeScene("account", state);
  const restored = restoreScene(snapshot, "account", readable)!;
  expect(restored.removed).toBe(false);
  expect(shownEntry(restored.state.navigation.main).target).toEqual(row);
  const revoked = restoreScene(snapshot, "account", (id) => id === other.id || id === row.id)!;
  expect(revoked.removed).toBe(true);
  expect(shownTab(revoked.state.navigation.main).entries.map(({ target }) => target.id)).toEqual(["home", "other"]);
  expect(encodeScene("account", revoked.state)).not.toContain(row.id);
});

it("drops row tabs and history from both panes when their database loses access", () => {
  const onlyRow = updatePane(makeWindow(), "main", (pane) => openTab(pane, row));
  const beside = openBeside(openBeside(onlyRow, row), other);
  const pruned = pruneWindow(beside, (id) => id === row.id || id === other.id);
  expect(pruned.main.tabs).toHaveLength(1);
  expect(shownTab(pruned.side!).entries.map(({ target }) => target.id)).toEqual([other.id]);
});

function fullPane(allPinned = false) {
  let pane = makeWindow().main;
  pane = togglePin(pane, pane.active);
  for (let i = 1; i < maxTabs; i++) {
    pane = openTab(pane, { type: "page", id: `page-${i}` });
    if (allPinned) pane = togglePin(pane, pane.active);
  }
  return { ...pane, active: pane.tabs[0]!.id };
}

it("follows a link from a pinned tab at the cap in the nearest unpinned tab", () => {
  const pane = fullPane();
  expect(pane.tabs).toHaveLength(maxTabs);
  expect(canFollow(pane, row)).toBe(true);
  const next = follow(pane, row);
  expect(next.tabs).toHaveLength(maxTabs);
  expect(next.tabs[0]).toBe(pane.tabs[0]);
  expect(next.active).toBe(pane.tabs[1]!.id);
  expect(shownEntry(next).target).toEqual(row);
  expect(shownEntry(stepHistory(next, -1)).target).toEqual(pane.tabs[1]!.entries[0]!.target);
});

it("reports a full set of pinned tabs to callers and still switches to a matching tab", () => {
  const pane = fullPane(true);
  const existing: Target = { type: "page", id: "page-2" };
  expect(canFollow(pane, row)).toBe(false);
  expect(follow(pane, row)).toBe(pane);
  expect(openTab(pane, row)).toBe(pane);
  expect(canFollow(pane, existing)).toBe(true);
  expect(shownEntry(follow(pane, existing)).target).toEqual(existing);

  const window = { ...makeWindow(), side: pane };
  expect(openBeside(window, row)).toBe(window);
  expect(shownEntry(openBeside(window, existing).side!).target).toEqual(existing);
});
