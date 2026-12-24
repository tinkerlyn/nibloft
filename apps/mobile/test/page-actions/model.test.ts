import { apiError } from "../../src/connection/errors";
import { canRetryCoverPreparation, coverFailure } from "../../src/page-actions/covers";
import { projectPageActions } from "../../src/page-actions/projection";
import { describeNotSent } from "../../src/sidebar/notSent";
import type { Entry } from "../../src/sync/outbox";
import { describe, expect, it } from "vitest";
import {
  canDuplicateRow,
  headerMenu,
  lifecycleMenu,
  lifecycleMessages,
  moveFavorite,
  offersPageAction,
  trashUnavailableMessage,
} from "../../src/page-actions/model";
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
  expect(held("expired")).toBe("This change expired before it could be sent.");
  expect(t(lifecycleMessages.refreshTrash)).toBe("Trash changed on the server. Refresh it and try again.");
});

it("asks to connect once when Trash has no offline catalog", () => {
  expect(t(trashUnavailableMessage(false))).toBe("Connect to the server once to load Trash.");
  expect(trashUnavailableMessage(true)).toBe("common.loading");
});

const appearance = { commands: { setIcon: true, setCover: true, duplicateRow: true } } as const;

it("offers icon and cover only with the separately advertised capabilities", () => {
  expect(ids(headerMenu(options, undefined, { commands: { setCover: true } }))).toContain("page.setCover");
  expect(ids(headerMenu(options, undefined, { commands: { setCover: true } }))).not.toContain("page.setIcon");
  expect(ids(headerMenu(options, undefined, { commands: { setIcon: true } }))).toContain("page.setIcon");
  expect(ids(headerMenu(options, undefined, { commands: { setIcon: true } }))).not.toContain("page.setCover");
});

it("uses the browser's lock and role rule for appearance", () => {
  expect(ids(headerMenu({ ...options, page: { ...page, role: "editor" } }, undefined, appearance))).toEqual(
    expect.arrayContaining(["page.setCover", "page.setIcon"]),
  );
  for (const blocked of [
    { ...page, role: "viewer" as const },
    { ...page, locked: true },
  ]) {
    const menu = ids(headerMenu({ ...options, page: blocked }, undefined, appearance));
    expect(menu).not.toContain("page.setIcon");
    expect(menu).not.toContain("page.setCover");
  }
  expect(ids(headerMenu({ ...options, page: { ...page, locked: true } }, undefined, appearance))).toContain("move");
});

it("matches browser appearance options on Home, databases and typed surfaces", () => {
  const home = ids(headerMenu({ ...options, home: true }, undefined, appearance));
  expect(home).not.toContain("page.setIcon");
  expect(home).not.toContain("page.setCover");
  const typed = ids(headerMenu({ ...options, page: { ...page, pageType: "notebook" } }, undefined, appearance));
  expect(typed).toContain("page.setIcon");
  expect(typed).not.toContain("page.setCover");
  const database = ids(headerMenu({ ...options, page: { ...page, kind: "database" } }, undefined, appearance));
  expect(database).toContain("page.setCover");
});

it("uses database editor rights and the browser's enabled row types, including unlocked or locked sources", () => {
  const database = { ...page, kind: "database" as const, role: "editor" as const, locked: true };
  const row = { ...page, kind: "row" as const, role: "viewer" as const, pageType: "file", locked: true };
  expect(canDuplicateRow(true, database, row, ["file"])).toBe(true);
  expect(canDuplicateRow(false, database, row, ["file"])).toBe(false);
  expect(canDuplicateRow(true, { ...database, role: "viewer" }, row, ["file"])).toBe(false);
  expect(canDuplicateRow(true, { ...database, kind: "page" }, row, ["file"])).toBe(false);
  expect(canDuplicateRow(true, database, row, ["document"])).toBe(false);
  expect(ids(headerMenu({ ...options, page: row }, database, appearance))).toContain("row.duplicate");
});

it("requires both the shared Move rule and rights to organise the source space", () => {
  expect(ids(lifecycleMenu({ ...options, editable: false }))).not.toContain("move");
  expect(ids(lifecycleMenu({ ...options, page: { ...page, role: "editor" } }))).not.toContain("move");
  expect(ids(lifecycleMenu({ ...options, page: { ...page, kind: "row" } }))).not.toContain("move");
  expect(ids(lifecycleMenu(options))).toContain("move");
});

it("tells a full space from a picture that is too large, and offers Retry only for the space", () => {
  const refusal = (body: object) => coverFailure(apiError(413, body), "file")!;
  const full = refusal({ error: "storage_limit", reason: "pool_limit" });
  expect([full, refusal({ error: "storage_limit" }), refusal({ error: "storage_limit", reason: "later_limit" })]).toEqual([
    "storage_limit:pool_limit",
    "storage_limit",
    "storage_limit",
  ]);
  expect(canRetryCoverPreparation(full, "file")).toBe(true);
  expect(refusal({ error: "too_large" })).toBe("cover_too_large");
  expect(canRetryCoverPreparation("cover_too_large", "file")).toBe(false);
});
