// What the views offer for each row, and where a new one goes, for somebody with some projects of a database. Against a server:
// shared-project.real-server.test.mjs.
import { afterEach, describe, expect, it, vi } from "vitest";
import type { NativeMenuItem } from "../../modules/popover";
import { cellWriteReason, createReason } from "../../src/database/cells/core/value";
import { projectBeside } from "../../src/database/links/actions";
import { editsSomeRows, keptCell, making, mayChangeRow, mayWriteRow, ordersRows } from "../../src/database/model/rights";
import { DatabaseModel, type ViewInfo } from "../../src/database/model";
import type { DatabaseSchema } from "../../src/database/model/types";
import { placeNewRow, withProject } from "../../src/database/newRow";
import { rowMenu } from "../../src/database/rowActions";
import type { DatabaseRow } from "../../src/reuse/database";
import { mayAddTo } from "../../src/reuse/rowRights";
import { amount, device, fakeProjection, follow, property, row, selection } from "./fixture";

const title = property("title", "title", "Name");
const project = property("project", "relation", "Project", { databaseId: "projects" });
const parent = property("parent", "relation", "Parent", { databaseId: selection.databaseId, role: "parent", twinPropertyId: "children" });
const children = property("children", "relation", "Sub-items", { databaseId: selection.databaseId, role: "children", twinPropertyId: "parent" });
const schema = (more: Partial<DatabaseSchema> = {}): DatabaseSchema => ({
  type: "schema", databaseId: selection.databaseId, properties: [title, amount, project, parent, children], role: "viewer",
  part: { accessPropertyId: "project", createIn: ["a", "b"], limits: { fixed: ["amount"], kept: ["project"] } }, ...more,
});
const info = (more: Partial<DatabaseSchema> = {}): ViewInfo => {
  const made = schema(more);
  return {
    schema: made, canCreate: ordersRows(made), canEditCells: editsSomeRows(made), canReorder: false, groups: [], subGroups: [], rollupTargets: {}, summaries: {}, ordering: "local",
    projects: [{ id: "a", title: "Project A" }, { id: "b", title: "Project B" }],
  } as unknown as ViewInfo;
};
const item = (id: string, projects: string[] | null, role?: DatabaseRow["role"]): DatabaseRow => ({ ...row(id, null, { project: projects } as never).row, ...(role && { role }) });
const mine = item("mine", ["a"], "editor");
const read = item("read", ["c"]);
/** Shared with them by itself, in a project that isn't theirs. */
const alone = item("alone", ["c"], "editor");

describe("with some projects of a database", () => {
  it("lets each row decide", () => {
    const part = schema();
    expect([mine, read].map((one) => mayChangeRow(part, one))).toEqual([true, false]);
    expect(cellWriteReason(info(), true, title, "x")).toBeUndefined();
    expect(cellWriteReason(info(), false, title, "x")).toBe("mobileDatabase.readOnly");
    // A column that decides who reads the item, or one of a project they don't have: fixed for them.
    expect(cellWriteReason(info(), true, amount, 1)).toBe("mobileDatabase.propertyReadOnly");
    expect([keptCell(part, "project"), keptCell(part, "amount")]).toEqual([true, false]);
    // One made here is its maker's until the server says more.
    expect([mayWriteRow(part, undefined, true), mayWriteRow(part, undefined, false)]).toEqual([true, false]);
    // An editor of the whole database needs no more.
    expect(mayChangeRow(schema({ role: "editor", part: undefined }), read)).toBe(true);
  });

  it("says why nothing can be made, by what they have", () => {
    expect(createReason(info())).toBeUndefined();
    expect(createReason(info({ part: { accessPropertyId: "project", createIn: [], limits: {} } }))).toBe("mobileDatabase.noNewRows");
    expect(createReason(info({ part: { accessPropertyId: "project", createIn: [] } }))).toBe("mobileDatabase.readOnly");
  });

  it("offers in the menu of a row what can be done with that row", () => {
    const actions = {
      open: vi.fn(), inspect: vi.fn(), createBelow: vi.fn(), commit: vi.fn(), addSubItem: vi.fn(),
      canEdit: (one: DatabaseRow) => mayChangeRow(schema(), one),
      createsBelow: (one: DatabaseRow) => mayAddTo(making(schema()), one),
      duplicate: () => vi.fn(),
    };
    const menu = (one: DatabaseRow) =>
      (JSON.parse(rowMenu((key) => key, info(), { row: one, marks: {}, depth: 0, childCount: 0, context: false }, actions).menu) as NativeMenuItem[])
        .filter(({ disabled }) => !disabled).map(({ id }) => id);
    expect(menu(mine)).toEqual(expect.arrayContaining(["open", "duplicate", "below", "subItem"]));
    for (const one of [read, alone]) for (const id of ["duplicate", "below", "subItem"]) expect(menu(one), one.id).not.toContain(id);
  });

  it("puts a new one in the project that the place names, and asks where none does", async () => {
    expect(placeNewRow(info(), { values: { project: ["b"] } })).toMatchObject({ values: { project: ["b"] } });
    expect(placeNewRow(info(), { values: {} })).toBe("ask");
    expect(placeNewRow(info(), { values: { project: ["c"] } })).toBeNull();
    expect(placeNewRow(info(), { values: {} }, mine)).toMatchObject({ values: { project: ["a"] } });
    expect(placeNewRow(info(), { values: {} }, read)).toBeNull();
    const one = info({ part: { accessPropertyId: "project", createIn: ["a"], limits: {} } });
    expect(placeNewRow({ ...one, projects: one.projects!.slice(0, 1) }, { values: {} })).toMatchObject({ values: { project: ["a"] } });
    const ask = vi.fn(async () => "b");
    expect(await withProject(info(), { values: { amount: 1 } }, ask)).toMatchObject({ values: { amount: 1, project: ["b"] } });
    expect(ask).toHaveBeenCalledExactlyOnceWith("Project", info().projects);
    expect(await withProject(info(), { values: {} }, async () => undefined)).toBeUndefined();
    expect(await withProject(info(), { values: {} })).toBeUndefined();
    // Somebody who edits the whole database is asked nothing.
    const whole = { ...info({ role: "editor", part: undefined }), projects: undefined };
    expect(await withProject(whole, { values: {} }, ask)).toMatchObject({ values: {} });
    expect(ask).toHaveBeenCalledOnce();
  });

  it("makes a linked item where the other one is", () => {
    expect(projectBeside({ making: making(schema()), row: mine })).toEqual({ project: ["a"] });
    expect(projectBeside({ making: making(schema()), row: read })).toBeUndefined();
    expect(projectBeside({ making: making(schema({ role: "full", part: undefined })), row: read })).toEqual({});
  });
});

describe("writing with some projects of a database", () => {
  const cleanups: (() => Promise<void>)[] = [];
  afterEach(async () => {
    for (const close of cleanups.splice(0)) await close();
  });
  const order = ["mine", "read", "alone"];
  const frame = (one: DatabaseRow) => ({ ...row(one.id, order[order.indexOf(one.id) - 1] ?? null, {}), row: one });
  /** `during` runs when the edit has been made up, and before it is queued. */
  async function open(made: DatabaseSchema, during: (change: (one: DatabaseRow) => Promise<unknown>) => Promise<unknown> = async () => undefined) {
    const fake = fakeProjection([made, frame(mine), frame(read), frame(alone)]);
    const { replica, sync, close } = await device(fake.transport);
    cleanups.push(close);
    const model: DatabaseModel = new DatabaseModel(replica, {
      accountId: "account", transport: { ...fake.transport, supportsRowPlace: () => true },
      sync: {
        readNotSent: sync.readNotSent,
        async enqueue(...given) {
          await during((one) => (fake.nextFrames([frame(one)]), model.refresh(selection)));
          return sync.enqueue(...given);
        },
      },
    });
    await follow(model);
    return { model, queued: async () => (await replica.read("SELECT id FROM sync_outbox")).length };
  }

  it("refuses a cell that is fixed for them, and to take an item out of every project", async () => {
    const { model, queued } = await open(schema());
    const readOnly = { label: "mobileDatabase.propertyReadOnly" };
    await expect(model.setCells(selection, "mine", { amount: 7 })).rejects.toMatchObject(readOnly);
    await expect(model.setCells(selection, "mine", { project: [] })).rejects.toMatchObject({ label: expect.any(String) });
    await expect(model.setCells(selection, "read", { title: "x" })).rejects.toMatchObject({ label: "mobileDatabase.readOnly" });
    expect(await queued()).toBe(0);
  });

  it("puts rows in order only for who can add some", async () => {
    const reorder = { label: "mobileDatabase.reorderUnavailable" };
    const none = await open(schema({ part: { accessPropertyId: "project", createIn: [], limits: {} } }));
    await expect(none.model.setCells(selection, "mine", {}, { place: { after: "alone" } })).rejects.toMatchObject(reorder);
    expect(await none.queued()).toBe(0);
    const some = await open(schema());
    expect(await some.model.setCells(selection, "mine", {}, { place: { after: "alone" } }).catch((error: unknown) => error)).not.toMatchObject(reorder);
  });

  it("queues nothing for an item that they may only read by then", async () => {
    const { role: _role, ...now } = mine;
    const changed = await open(schema(), (change) => change(now));
    await expect(changed.model.setCells(selection, "mine", { project: ["b"] })).rejects.toMatchObject({ label: "mobileDatabase.changedMeanwhile" });
    expect(await changed.queued()).toBe(0);
    const other = await open(schema(), (change) => change({ ...read, title: "New title" }));
    await other.model.setCells(selection, "mine", { project: ["b"] });
    expect(await other.queued()).toBe(1);
  });
});
