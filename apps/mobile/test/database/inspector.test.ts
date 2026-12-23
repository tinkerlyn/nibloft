import { expect, it, vi } from "vitest";
import { createEditSession } from "../../src/database/cells/core/editSession";
import { canEditCatalogRow } from "../../src/database/writes";
import { amount, at, clock, dataset, device, fakeProjection, follow, price, row, selection, target } from "./fixture";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

it("reports viewer permissions in a single-row inspector", async () => {
  const { model, close } = await device(fakeProjection([
    { type: "schema", ...selection, properties: [amount], role: "viewer" },
    row("row-0", null, { amount: 1 }),
  ]).transport);
  try {
    await follow(model);
    const view = model.openView(selection);
    expect(await view.readRowWindow("row-0")).toMatchObject({
      info: { canEditCells: false, canCreate: false },
      rows: [{ row: { id: "row-0" } }],
    });
    view.close();
  } finally {
    await close();
  }
});

it("cannot read an adjacent row through a row-scoped inspector", async () => {
  const scoped = { ...selection, rowId: "row-0" };
  const { model, close } = await device(fakeProjection([
    { type: "schema", ...selection, properties: [amount], role: "editor" },
    row("row-0", null, { amount: 1 }),
  ]).transport);
  try {
    await follow(model, scoped);
    const view = model.openView(scoped);
    expect(await view.readRowWindow("row-0")).toMatchObject({ info: { canCreate: false }, rows: [{ row: { id: "row-0" } }] });
    expect(await view.readRowWindow("row-1")).toBeUndefined();
    view.close();
  } finally {
    await close();
  }
});

it("refreshes the single-row inspector when a related label changes", async () => {
  const frames = dataset(1, 5);
  const related = frames.find((frame) => frame.type === "relatedRow")!;
  const fixture = fakeProjection(frames);
  const { model, close } = await device(fixture.transport);
  try {
    await follow(model);
    const view = model.openView(selection);
    expect((await view.readRowWindow("row-0"))?.related["target-a"]?.title).toBe("Target A");
    const notify = vi.fn();
    view.subscribe(notify);
    fixture.nextFrames([{ ...related, label: { ...related.label, title: "Renamed" } }]);
    expect(await model.refresh(selection)).toBe("current");
    expect(notify).toHaveBeenCalledWith({ rows: ["row-0"], layout: false });
    expect((await view.readRowWindow("row-0"))?.related["target-a"]?.title).toBe("Renamed");
    view.close();
  } finally {
    await close();
  }
});

it("refreshes a cold inspector's rollup when a related row is edited locally", async () => {
  const fixture = fakeProjection(dataset(1, 5));
  fixture.snapshot(target.databaseId, [
    { type: "schema", ...target, properties: [price], role: "full" },
    row("target-a", null, { price: 4 }),
  ]);
  const { model, close } = await device(fixture.transport);
  try {
    await follow(model);
    await follow(model, target);
    const view = model.openView(selection);
    expect((await view.readRowWindow("row-0"))?.rows[0]?.row.values.rollup).toEqual({ kind: "number", value: 4 });
    const notify = vi.fn();
    view.subscribe(notify);
    await model.setCells(target, "target-a", { price: 12 });
    expect(notify).toHaveBeenCalledWith({ rows: ["row-0"], layout: false });
    expect((await view.readRowWindow("row-0"))?.rows[0]?.row.values.rollup).toEqual({ kind: "number", value: 12 });
    view.close();
  } finally {
    await close();
  }
});

it("refreshes the single-row inspector at the clock boundary", async () => {
  const { model, close } = await device(fakeProjection([
    { type: "schema", ...selection, properties: [clock], role: "full" },
    row("row-0", null, {}, { day: { value: null, clock: true } }),
  ]).transport);
  try {
    await follow(model);
    const view = model.openView(selection);
    expect((await view.readRowWindow("row-0"))?.rows[0]?.row.values.day).toEqual({ kind: "date", value: "2026-03-28" });
    const notify = vi.fn();
    view.subscribe(notify);
    model.setClock(at + 3_600_000);
    expect(notify).toHaveBeenCalledWith({ rows: ["row-0"], layout: false });
    expect((await view.readRowWindow("row-0"))?.rows[0]?.row.values.day).toEqual({ kind: "date", value: "2026-03-29" });
    view.close();
  } finally {
    await close();
  }
});

it("carries a row lock through catalog permissions and rejects a raced edit before enqueue", async () => {
  expect(canEditCatalogRow({ role: "editor", locked: true })).toBe(false);
  expect(canEditCatalogRow({ role: "editor", locked: false })).toBe(true);
  const { model, replica, close } = await device(fakeProjection([
    { type: "schema", ...selection, properties: [amount], role: "full" },
    row("row-0", null, { amount: 1 }),
  ]).transport);
  try {
    await follow(model);
    await replica.write(function* (tx) {
      yield* tx.run({ table: "sync_frames" }, "INSERT INTO sync_frames VALUES ('page:row-0', ?)", [JSON.stringify({ locked: true })]);
    });
    await expect(model.setCells(selection, "row-0", { amount: 2 })).rejects.toThrow("This row is locked.");
    expect(await replica.read("SELECT state FROM sync_outbox")).toEqual([]);
  } finally {
    await close();
  }
});

it("queues no write if a concurrent edit already saved the draft value", async () => {
  const write = vi.fn();
  expect(await createEditSession(1).submit(2, 2, write)).toBe("unchanged");
  expect(write).not.toHaveBeenCalled();
});
