import { describe, expect, it } from "vitest";
import { follow, makeWindow, maxTabs, openBeside, saveOffset, shownEntry, shownTab, togglePanePinned, updatePane } from "../tabs/model";
import { encodeScene, restoreScene, sceneActivity, type SceneState } from "./state";

const identity = JSON.stringify(["https://example.test", "server-A", "user-A"]);

function scene(): SceneState {
  const page = { type: "page", id: "page-a", locator: { pageId: "page-a", block: "block-a", find: "Private page title" } } as const;
  const navigation = openBeside(
    updatePane(makeWindow(), "main", (pane) => {
      const next = follow(pane, page);
      return saveOffset(next, next.active, shownTab(next).current, page, 123);
    }),
    { type: "page", id: "page-b" },
  );
  return { navigation, docked: false, inspector: true, inspectorTabs: { document: "comments" }, expanded: [], collapsed: [], compactPage: true, focus: false };
}

describe("scene restoration", () => {
  it("round trips both panes with their own history, scroll and selection, without page text", () => {
    const state = scene();
    const snapshot = encodeScene(identity, state);
    expect(snapshot).not.toContain("Private page title");
    const restored = restoreScene(snapshot, identity, () => true);
    expect(restored).toMatchObject({ removed: false, state: { docked: false, inspector: true, compactPage: true, navigation: { focused: "side" } } });
    expect(shownTab(restored!.state.navigation.main).entries).toHaveLength(2);
    expect(shownEntry(restored!.state.navigation.main)).toEqual({
      target: { type: "page", id: "page-a", locator: { pageId: "page-a", block: "block-a" } },
      offset: 123,
    });
    expect(shownEntry(restored!.state.navigation.side!).target.id).toBe("page-b");
  });

  it("keeps the rank of a to-do a page was opened at, and nothing else in its place", () => {
    const at = (task: unknown) => ({ type: "page" as const, id: "page-a", locator: { pageId: "page-a", task: task as number } });
    const restored = (task: unknown) => {
      const navigation = updatePane(makeWindow(), "main", (pane) => follow(pane, at(task)));
      return shownEntry(restoreScene(encodeScene(identity, { ...scene(), navigation }), identity, () => true)!.state.navigation.main).target;
    };
    expect(restored(3)).toEqual(at(3));
    for (const task of ["Private to-do", -1, 1.5]) expect(restored(task)).toEqual({ type: "page", id: "page-a", locator: { pageId: "page-a" } });
  });

  it("remembers which pane is pinned, and drops a pin that has no side pane or a made-up one", () => {
    const state = scene();
    const pinned = { ...state, navigation: togglePanePinned(state.navigation, "side") };
    expect(restoreScene(encodeScene(identity, pinned), identity, () => true)!.state.navigation.pin).toBe("side");
    expect(restoreScene(encodeScene(identity, state), identity, () => true)!.state.navigation.pin).toBeUndefined();
    const forged = encodeScene(identity, pinned).replace('"pin":"side"', '"pin":"left"');
    expect(restoreScene(forged, identity, () => true)!.state.navigation.pin).toBeUndefined();
    const single = { ...state, navigation: { ...makeWindow(), pin: "main" as const } };
    expect(restoreScene(encodeScene(identity, single), identity, () => true)!.state.navigation.pin).toBeUndefined();
  });

  it("rejects state for another server or account and malformed or obsolete activity", () => {
    const snapshot = encodeScene(identity, scene());
    expect(restoreScene(snapshot, identity.replace("server-A", "server-B"), () => true)).toBeUndefined();
    expect(restoreScene(snapshot, identity.replace("user-A", "user-B"), () => true)).toBeUndefined();
    expect(restoreScene("bad json", identity, () => true)).toBeUndefined();
    expect(restoreScene(snapshot.replace('"version":1', '"version":0'), identity, () => true)).toBeUndefined();
  });

  it("drops a removed page before showing or re-saving a restored window", () => {
    const restored = restoreScene(encodeScene(identity, scene()), identity, (id) => id !== "page-a");
    expect(restored?.removed).toBe(true);
    expect(shownEntry(restored!.state.navigation.main).target.id).toBe("home");
    expect(encodeScene(identity, restored!.state)).not.toContain("page-a");
  });

  it("keeps 160 character IDs and drops longer IDs from encoded and restored activities", () => {
    const state = scene();
    const allowed = "a".repeat(160);
    const oversized = "b".repeat(161);
    state.expanded = [allowed, oversized];
    state.inspectorTabs = { [allowed]: allowed, [oversized]: "comments", document: oversized };
    state.navigation = updatePane(state.navigation, "main", (pane) => follow(pane, { type: "page", id: oversized }));
    const encoded = encodeScene(identity, state);
    expect(encoded).not.toContain(oversized);
    const saved = JSON.parse(encoded);
    saved.expanded.push(oversized);
    saved.navigation.main.tabs[0].entries.push({ target: { type: "page", id: oversized }, offset: 0 });
    const restored = restoreScene(JSON.stringify(saved), identity, () => true)!.state;
    expect(restored.expanded).toEqual([allowed]);
    expect(restored.inspectorTabs).toEqual({ [allowed]: allowed });
    expect(shownTab(restored.navigation.main).entries.map(({ target }) => target.id)).toEqual(["home", "page-a"]);
  });

  it("writes an activity only after restoration and the catalog are ready", () => {
    const ready = { catalogReady: true, restored: true, pendingRestore: false };
    const state = scene();
    expect(sceneActivity(identity, state, ready)).toBe(encodeScene(identity, state));
    expect(sceneActivity(identity, state, { ...ready, catalogReady: false })).toBeNull();
    expect(sceneActivity(identity, state, { ...ready, restored: false })).toBeNull();
    expect(sceneActivity(identity, state, { ...ready, pendingRestore: true })).toBeNull();
  });

  it("limits older activities to 24 tabs per pane and preserves the active tab", () => {
    const state = scene();
    const saved = JSON.parse(encodeScene(identity, state));
    const main = saved.navigation.main;
    main.tabs = Array.from({ length: 40 }, (_, index) => ({ ...main.tabs[0], id: String(index) }));
    main.active = "15";
    const limited = restoreScene(JSON.stringify(saved), identity, () => true);
    expect(limited?.state.navigation.main.tabs.at(-1)?.id).toBe("23");

    main.active = "39";
    const restored = restoreScene(JSON.stringify(saved), identity, () => true);
    expect(restored?.state.navigation.main.tabs).toHaveLength(24);
    expect(restored?.state.navigation.main.active).toBe("39");
    expect(restored?.state.navigation.main.tabs.some(({ id }) => id === "39")).toBe(true);
    expect(maxTabs).toBe(24);
  });
});
