import { expect, it, vi } from "vitest";
import { DatabaseModel } from "../../src/database/model";
import type { PageFrame } from "../../src/sync/types";
import { purgeReplicaDerivedData } from "../../src/storage";
import { testIdentity } from "../storage/storage.corpus";
import { amount, dataset, device, fakeProjection, follow, row, selection, target } from "./fixture";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

const database: PageFrame = {
  type: "page",
  id: selection.databaseId,
  workspaceId: "space",
  parentId: null,
  title: "Source",
  icon: null,
  pageType: null,
  kind: "database",
  role: "editor",
  position: 0,
  tree: null,
};
const first: PageFrame = { ...database, id: "row-0", parentId: database.id, kind: "row", pageType: "document", locked: true };

it("shares visibility across open row panes and offline reopens without touching grids, other databases or the outbox", async () => {
  const projection = fakeProjection(dataset(2, 5));
  projection.snapshot(target.databaseId, [{ type: "schema", ...target, role: "full", properties: [amount] }, row("other", null, { amount: 0 })]);
  const { model, replica, manager, sync, close } = await device(projection.transport, undefined, {
    catalog: [database, first, { ...database, id: target.databaseId }],
  });
  try {
    await follow(model);
    await follow(model, target);
    const main = model.openView(selection, { rowPageId: first.id });
    const side = model.openView(selection, { rowPageId: "row-1" });
    const other = model.openView(target, { rowPageId: "other" });
    const grid = model.openView(selection);
    await grid.read();
    expect((await main.readRowWindow(first.id))?.rowProperties).toEqual({ workspaceId: "space", view: "all", canChange: true });
    expect((await side.readRowWindow("row-1"))?.rowProperties?.view).toBe("all");
    const notify = vi.fn();
    const unrelated = vi.fn();
    side.subscribe(notify);
    other.subscribe(unrelated);
    grid.subscribe(unrelated);
    // Locks protect cells, but the web allows changing presentation on a locked row.
    await model.setRowPropertiesView(selection, first.id, "space", "filled");
    expect(notify).toHaveBeenCalledWith({ rows: ["row-1"], layout: false });
    expect((await side.readRowWindow("row-1"))?.rowProperties?.view).toBe("filled");
    await model.setRowPropertiesView(selection, "row-1", "space", "hidden");
    expect((await main.readRowWindow(first.id))?.rowProperties?.view).toBe("hidden");
    expect((await other.readRowWindow("other"))?.rowProperties?.view).toBe("all");
    expect(unrelated).not.toHaveBeenCalled();
    expect(await replica.read("SELECT * FROM sync_outbox")).toEqual([]);
    for (const view of [main, side, grid, other]) view.close();

    await replica.close();
    const reopened = await manager.open(testIdentity);
    try {
      const offline = new DatabaseModel(reopened, { accountId: testIdentity.accountId, sync, transport: projection.transport });
      projection.fault(() => {
        throw new Error("Offline");
      });
      const page = offline.openView(selection, { rowPageId: "row-1" });
      expect((await page.readRowWindow("row-1"))?.rowProperties?.view).toBe("hidden");
      await offline.setRowPropertiesView(selection, "row-1", "space", "all");
      expect((await page.readRowWindow("row-1"))?.rowProperties?.view).toBe("all");
      page.close();
      await reopened.write(purgeReplicaDerivedData);
      expect(await reopened.read("SELECT * FROM database_row_properties")).toEqual([]);
    } finally {
      await reopened.close();
    }
  } finally {
    await close();
  }
});

it("isolates accounts and spaces, and rechecks the row grant at write time", async () => {
  const scoped = { ...selection, rowId: first.id };
  const projection = fakeProjection([{ type: "schema", ...selection, properties: [amount], role: "editor" }, row(first.id, null, {})]);
  const { model, replica, manager, close } = await device(projection.transport, undefined, { catalog: [first] });
  try {
    await follow(model, scoped);
    const page = model.openView(scoped, { rowPageId: first.id });
    await model.setRowPropertiesView(scoped, first.id, "space", "hidden");
    const other = await manager.open({ ...testIdentity, accountId: "account-b" });
    try {
      expect(await other.read("SELECT * FROM database_row_properties")).toEqual([]);
    } finally {
      await other.close();
    }
    const change = (frame: PageFrame) =>
      replica.write(function* (tx) {
        const key = "page:" + first.id;
        yield* tx.run({ table: "sync_frames", key }, "UPDATE sync_frames SET frame = ? WHERE key = ?", [JSON.stringify(frame), key]);
      });
    const notify = vi.fn();
    page.subscribe(notify);
    await change({ ...first, workspaceId: "new" });
    expect(notify).toHaveBeenCalledWith({ rows: [first.id], layout: false });
    expect((await page.readRowWindow(first.id))?.rowProperties?.view).toBe("all");
    await expect(model.setRowPropertiesView(scoped, first.id, "space", "filled")).rejects.toThrow();
    await change({ ...first, role: "viewer" });
    expect((await page.readRowWindow(first.id))?.rowProperties).toMatchObject({ view: "hidden", canChange: false });
    await expect(model.setRowPropertiesView(scoped, first.id, "space", "all")).rejects.toThrow();
    await expect(model.setRowPropertiesView(scoped, "different", "space", "all")).rejects.toThrow();
    page.close();
  } finally {
    await close();
  }
});

it("uses the database scope for a new offline row and keeps the queued creation intact", async () => {
  const projection = fakeProjection(dataset(1, 5));
  const { model, replica, close } = await device(projection.transport, undefined, { catalog: [database] });
  const rowPageId = "32fbbdab-46d3-4fdb-b234-d077de446732";
  try {
    await follow(model);
    await model.createRow(selection, { id: rowPageId, title: "Pending" });
    const creation = await replica.read("SELECT command FROM sync_outbox");
    expect(creation).toHaveLength(1);
    const page = model.openView(selection, { rowPageId });
    await model.setRowPropertiesView(selection, rowPageId, "space", "filled");
    expect((await page.readRowWindow(rowPageId))?.rowProperties?.view).toBe("filled");
    expect(await replica.read("SELECT command FROM sync_outbox")).toEqual(creation);
    await expect(model.setRowPropertiesView(selection, "missing", "space", "hidden")).rejects.toThrow();
    page.close();
  } finally {
    await close();
  }
});
