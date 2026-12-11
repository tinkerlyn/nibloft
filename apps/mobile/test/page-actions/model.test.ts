import { projectPageActions } from "../../src/page-actions/projection";
import { describeNotSent } from "../../src/sidebar/notSent";
import type { Entry } from "../../src/sync/outbox";
import { describe, expect, it } from "vitest";
import { headerMenu, lifecycleMenu, lifecycleMessages, moveFavorite, offersPageAction, trashUnavailableMessage } from "../../src/page-actions/model";
import { tIn } from "../../src/reuse/i18n";
import type { Translate } from "../../src/sidebar/model";
import type { PageFrame } from "../../src/sync/types";

const t: Translate = (key, vars) => tIn("en", key, vars);
const page: PageFrame = {
  type: "page",
  id: "page",
  parentId: null,
  workspaceId: "space",
  title: "Test",
  icon: null,
  role: "full",
  kind: "page",
  pageType: null,
  position: 0,
  tree: null,
};
const options = { t, page, editable: true, sidebarCommands: true, pageCommands: true, starred: false, home: false, creatable: ["file"] };
const ids = (menu: ReturnType<typeof lifecycleMenu>) => menu.map(({ id }) => id);

describe("page lifecycle menu", () => {
  it("uses the discovery flags to hide unsupported actions", () => {
    expect(ids(lifecycleMenu({ ...options, sidebarCommands: false }))).toEqual(["copy", "rename", "move"]);
    expect(ids(lifecycleMenu({ ...options, pageCommands: false }))).toEqual(["favorite.add", "copy", "page.duplicate", "page.trash"]);
  });

  it("hides Rename on a locked page and preserves allowed lifecycle actions", () => {
    const locked = { ...page, locked: true };
    expect(ids(lifecycleMenu({ ...options, page: locked }))).toEqual(["favorite.add", "copy", "page.duplicate", "move", "page.trash"]);
    expect(ids(headerMenu({ ...options, page: locked }, undefined))).not.toContain("rename");
  });

  it("prevents unsupported operations on Home and standalone rows", () => {
    expect(ids(lifecycleMenu({ ...options, home: true }))).toEqual(["copy", "rename"]);
    expect(ids(lifecycleMenu({ ...options, page: { ...page, kind: "row" } }))).toEqual(["favorite.add", "copy", "rename", "page.trash"]);
  });

  it("limits duplication of typed sources to available types", () => {
    expect(ids(lifecycleMenu({ ...options, page: { ...page, pageType: "notebook" } }))).not.toContain("page.duplicate");
    expect(ids(lifecycleMenu({ ...options, page: { ...page, pageType: "file" } }))).toContain("page.duplicate");
  });

  it("requires full page access for Move and Trash when the space is editable", () => {
    expect(ids(lifecycleMenu({ ...options, page: { ...page, role: "editor" } }))).toEqual(["favorite.add", "copy", "page.duplicate", "rename"]);
    expect(ids(lifecycleMenu({ ...options, page: { ...page, role: "viewer" }, editable: false, starred: true }))).toEqual(["favorite.remove", "copy"]);
  });

  it("keeps reorder inside the visible order and the device limit", () => {
    expect(moveFavorite(["a", "b", "c"], "b", 1)).toEqual(["a", "c", "b"]);
    expect(moveFavorite(["a", "b", "c"], "b", -1)).toEqual(["b", "a", "c"]);
    expect(moveFavorite(["a", "b"], "a", -1)).toBeUndefined();
    expect(moveFavorite(["a", "b"], "missing", 1)).toBeUndefined();
    expect(
      moveFavorite(
        Array.from({ length: 1_001 }, (_, i) => String(i)),
        "2",
        1,
      ),
    ).toBeUndefined();
  });
});

it("requires an organisable space to offer header Move even when the parent grants editor access", () => {
  const child = { ...page, parentId: "parent" };
  const menu = headerMenu({ ...options, editable: false, page: child }, { ...page, id: "parent", role: "editor" });
  expect(ids(menu)).toContain("page.duplicate");
  expect(ids(menu)).not.toContain("move");
});

it("accepts only offered and enabled header actions", () => {
  const menu = [
    { id: "copy", title: "Copy" },
    { id: "rename", title: "Rename", reason: "Unavailable" },
  ];
  expect(offersPageAction(menu, "copy")).toBe(true);
  expect(offersPageAction(menu, "rename")).toBe(false);
  expect(offersPageAction(menu, "page.trash")).toBe(false);
});

const favorite: Extract<Entry["command"], { type: "favorite.add" }> = {
  id: "queued",
  type: "favorite.add",
  payload: { id: page.id },
  dependsOn: [],
  base: {},
};
function projectedFavorite(entry: Pick<Entry, "state" | "receipt" | "receipt_visible">) {
  return projectPageActions([], new Map([[page.id, page]]), [{ command: favorite, ...entry }]).favorites;
}

it("projects an applied favourite only while its receipt remains visible", () => {
  expect(projectedFavorite({ state: "applied", receipt: null, receipt_visible: 1 })).toEqual([page]);
  expect(projectedFavorite({ state: "applied", receipt: null, receipt_visible: 0 })).toEqual([]);
});

it("rolls back a clock-skew refusal while its sent entry waits to retry", () => {
  expect(projectedFavorite({ state: "sent", receipt: null, receipt_visible: 0 })).toEqual([page]);
  const receipt = { id: favorite.id, outcome: "refused", reason: "clock_skew", message: "Later" } as const;
  expect(projectedFavorite({ state: "sent", receipt, receipt_visible: 0 })).toEqual([]);
});

it("describes a refused change and its failed prerequisite with the correct messages", () => {
  const catalog = { pages: new Map(), spaces: new Map(), siblings: new Map() };
  const held = (reason: string, outcome: Parameters<typeof describeNotSent>[0]["outcome"] = null) =>
    describeNotSent(
      {
        command: { ...favorite, dependsOn: [] },
        values: {},
        reason,
        outcome,
      },
      catalog,
      t,
    ).message;
  expect(held("dependency_failed")).toBe("An earlier change this depended on was refused.");
  expect(held("validation", { id: favorite.id, outcome: "refused", reason: "validation", message: "Failed" })).toBe("The server refused this change.");
  expect(held("expired")).toBe("This change couldn’t be saved.");
  expect(t(lifecycleMessages.refreshTrash)).toBe("Trash changed on the server. Refresh it and try again.");
});

it("asks to connect once when Trash has no offline catalog", () => {
  expect(t(trashUnavailableMessage(false))).toBe("Connect to the server once to load Trash.");
  expect(trashUnavailableMessage(true)).toBe("common.loading");
});
