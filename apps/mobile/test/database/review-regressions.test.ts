import { expect, it, vi } from "vitest";
import { cellWriteReason, createReason, parseCellText } from "../../src/database/cells/core/value";
import { createEditSession } from "../../src/database/cells/core/editSession";
import { rowDefaults } from "../../src/database/defaults";
import type { ViewInfo, ViewWindow } from "../../src/database/model";
import { tableColumns } from "../../src/database/table/columns";
import { recycledRowKey, Viewport, viewportRange, type ViewReader } from "../../src/database/table/window";
import { commitDatabaseCell, createDatabaseRow } from "../../src/database/writes";
import type { DatabaseProperty } from "../../src/reuse/database";
import { amount, at, dataset, device, fakeProjection, follow, property, row, selection } from "./fixture";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

const title = property("title", "title", "Name");
const notes = property("text", "text", "Notes");
const date = property("date", "date", "Date");

function infoWith(properties = [title, amount], count = 2): ViewInfo {
  return {
    schema: { type: "schema", ...selection, properties, role: "editor" },
    view: { id: "table", name: "Table", type: "table", position: 0, config: {} },
    views: [],
    ordering: "local",
    evaluatedAt: at,
    serverEvaluatedAt: at,
    canCreate: true,
    canEditCells: true,
    canReorder: false,
    count,
    groups: [],
    subGroups: [],
    summaries: {},
    rollupTargets: {},
    partial: false,
  };
}

it("opens 20 databases in turn, retaining recently reopened, download-pinned and unsent projections", async () => {
  const server = fakeProjection([]);
  const { model, replica, close } = await device(server.transport);
  try {
    const selections = Array.from({ length: 20 }, (_, i) => ({ databaseId: "db-" + i }));
    for (const [i, selected] of selections.entries()) {
      server.snapshot(selected.databaseId, [
        { type: "schema", databaseId: selected.databaseId, properties: [title, amount], role: "full" },
        row("row-" + i, null, { amount: i }),
      ]);
    }
    const selected = async (i: number) => {
      const current = selections[i]!;
      const release = await model.retainForViewing(current);
      try {
        expect(await model.refreshForViewing(current)).toBe("current");
        const view = model.openView(current);
        try {
          expect((await view.readRow("row-" + i))?.row.values.amount).toBe(i);
        } finally {
          view.close();
        }
        if (i === 0) await model.setCells(current, "row-0", { amount: 99 });
      } finally {
        release();
      }
    };
    await replica.write(function* (tx) {
      yield* tx.run({ table: "download_pins" }, "INSERT INTO download_pins(kind,id) VALUES ('page','db-1')");
    });
    for (let i = 0; i < 16; i++) await selected(i);
    const revisit = await model.retainForViewing(selections[2]!);
    revisit();
    for (let i = 16; i < 20; i++) await selected(i);
    const cached = await replica.read<{ database_id: string }>("SELECT database_id FROM database_selections ORDER BY registration");
    expect(cached).toHaveLength(16);
    expect(cached.map(({ database_id }) => database_id)).toEqual(["db-0", "db-1", "db-2", ...Array.from({ length: 13 }, (_, i) => "db-" + (i + 7))]);
    const retained = model.openView(selections[0]!);
    expect((await retained.readRow("row-0"))?.row.values.amount).toBe(99);
    retained.close();
  } finally {
    await close();
  }
});

it("borrows a slot when all 16 cached databases are pinned and trims it on release", async () => {
  const server = fakeProjection([]);
  const { model, replica, close } = await device(server.transport);
  try {
    const seed = async (databaseId: string) => {
      server.snapshot(databaseId, [{ type: "schema", databaseId, role: "full", properties: [title] }]);
      await follow(model, { databaseId });
    };
    for (let i = 0; i < 16; i++) await seed("pinned-" + i);
    await replica.write(function* (tx) {
      yield* tx.run({ table: "download_pins" }, "INSERT INTO download_pins(kind,id) SELECT 'page', database_id FROM database_selections");
    });
    const temporary = { databaseId: "temporary" };
    server.snapshot(temporary.databaseId, [{ type: "schema", ...temporary, role: "full", properties: [title] }]);
    const closeExtra = await model.retainForViewing(temporary);
    expect(await model.refreshForViewing(temporary)).toBe("current");
    expect(await replica.read("SELECT count(*) AS count FROM database_selections")).toEqual([{ count: 17 }]);
    closeExtra();
    const closePinned = await model.retainForViewing({ databaseId: "pinned-0" });
    expect(await replica.read("SELECT database_id FROM database_selections WHERE database_id = 'temporary'")).toEqual([]);
    expect(await replica.read("SELECT count(*) AS count FROM database_selections")).toEqual([{ count: 16 }]);
    closePinned();
  } finally {
    await close();
  }
});

it("evaluates one row and no layout to open an inspector in a dense database", async () => {
  const { model, close } = await device(fakeProjection(dataset(10_000, 40), 500).transport);
  try {
    await follow(model);
    const view = model.openView(selection);
    const found = await view.readRowWindow("row-9999");
    expect(found?.rows[0]?.row.id).toBe("row-9999");
    expect(found?.related["target-a"]?.title).toBe("Target A");
    expect(view.lastWork).toEqual({ evaluatedRows: 1, filterRows: 0, windowRows: 1 });
    view.close();
  } finally {
    await close();
  }
}, 120_000);

it("preserves the mounted date-filtered grid through a model clock tick", async () => {
  const fixture = fakeProjection([
    { type: "schema", ...selection, role: "full", properties: [title, date] },
    {
      type: "view",
      view: {
        id: "table",
        name: "Today",
        type: "table",
        position: 0,
        config: { filters: [{ propertyId: date.id, operator: "on_or_before", value: "today" }] },
      },
    },
    row("today", null, { date: { start: "2026-03-28", end: null } }),
  ]);
  const { model, close } = await device(fixture.transport);
  try {
    await follow(model);
    const view = model.openView(selection);
    const viewport = new Viewport(view);
    await viewport.settled();
    expect(viewport.getSnapshot().rows.get(0)?.row.row.id).toBe("today");
    const seen: boolean[] = [];
    viewport.subscribe(() => seen.push(!!viewport.getSnapshot().info));
    model.setClock(at + 61_000);
    expect(viewport.getSnapshot().info?.view?.name).toBe("Today");
    await viewport.settled();
    expect(seen).toEqual([true]);
    viewport.close();
    view.close();
  } finally {
    await close();
  }
});

it("folds a sub-item above the viewport without displacing the anchor row", async () => {
  const parent = property("parent", "relation", "Parent", { databaseId: selection.databaseId, twinPropertyId: "children", role: "parent" });
  const children = property("children", "relation", "Children", { databaseId: selection.databaseId, twinPropertyId: "parent", role: "children" });
  const { model, close } = await device(
    fakeProjection([
      { type: "schema", ...selection, role: "full", properties: [title, parent, children] },
      row("root", null, { children: ["child"] }),
      row("child", "root", { parent: ["root"] }),
      row("anchor", "child", {}),
      row("after", "anchor", {}),
    ]).transport,
  );
  try {
    await follow(model);
    const view = model.openView(selection);
    const viewport = new Viewport(view);
    viewport.setRange({ start: 2, end: 4 }, 2);
    await viewport.settled();
    const before = viewport.getSnapshot();
    expect(before.rows.get(2)?.row.row.id).toBe("anchor");
    view.setFolded(new Set(["root"]));
    expect(viewport.getSnapshot()).toBe(before);
    await viewport.settled();
    expect(viewport.getSnapshot()).toMatchObject({ anchor: { from: 2, to: 1 }, range: { start: 1, end: 3 } });
    expect(viewport.getSnapshot().rows.get(1)?.row.row.id).toBe("anchor");
    viewport.close();
    view.close();
  } finally {
    await close();
  }
});

const visibleRow = (id: string) => ({ row: row(id, null, { amount: 1 }).row, marks: {}, depth: 0, childCount: 0, context: false });
const visible = (ids: string[]): ViewWindow => ({ info: infoWith(undefined, ids.length), rows: ids.map(visibleRow), people: {}, related: {} });
const deferred = <T>() => {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((settle) => {
    resolve = settle;
  });
  return { promise, resolve };
};

it.each(["metadata", "range", "cell"] as const)("never republishes an outdated %s read after revocation", async (phase) => {
  const blocked = deferred<ViewWindow>();
  const started = deferred<void>();
  let notify: Parameters<ViewReader["subscribe"]>[0] = () => undefined;
  let revoke = false;
  let pause = false;
  let rangeReads = 0;
  const original = visible(["a", "b"]);
  const viewport = new Viewport({
    subscribe(listener) {
      notify = listener;
      return () => undefined;
    },
    async read(offset = 0, limit = 100) {
      if (limit) rangeReads++;
      if (pause && ((phase === "metadata" && !limit) || (phase === "range" && !!limit))) {
        pause = false;
        started.resolve();
        return blocked.promise;
      }
      if (revoke) return;
      return { ...original, rows: original.rows.slice(offset, offset + limit) };
    },
    async readRowWindow() {
      started.resolve();
      return blocked.promise;
    },
  });
  await viewport.settled();
  expect(viewport.getSnapshot().rows.size).toBe(2);
  const seen: number[] = [];
  viewport.subscribe(() => {
    seen.push(viewport.getSnapshot().rows.size);
  });
  pause = true;
  if (phase === "cell") notify({ rows: ["a"], layout: false });
  else if (phase === "metadata") viewport.reload();
  else {
    viewport.setRange({ start: 1, end: 2 });
    await viewport.settled();
    viewport.setRange({ start: 0, end: 2 });
  }
  await started.promise;
  const before = rangeReads;
  const snapshotEvents = seen.length;
  revoke = true;
  notify({ rows: null, layout: true, unavailable: true });
  expect(viewport.getSnapshot().rows.size).toBe(0);
  blocked.resolve(original);
  await viewport.settled();
  expect(seen.slice(snapshotEvents)).not.toContain(1);
  expect(seen.slice(snapshotEvents)).not.toContain(2);
  expect(rangeReads).toBe(before);
  viewport.close();
});

it("clears when the projection disappears during the range read", async () => {
  let available = true;
  let notify: Parameters<ViewReader["subscribe"]>[0] = () => undefined;
  const original = visible(["a"]);
  const viewport = new Viewport({
    subscribe(listener) {
      notify = listener;
      return () => undefined;
    },
    read: async (_offset, limit) => (limit && !available ? undefined : original),
    readRowWindow: async () => original,
  });
  await viewport.settled();
  expect(viewport.getSnapshot().rows.size).toBe(1);
  available = false;
  notify({ rows: null, layout: true });
  await viewport.settled();
  expect(viewport.getSnapshot().info).toBeUndefined();
  expect(viewport.getSnapshot().ready).toBe(true);
  expect(viewport.getSnapshot().rows.size).toBe(0);
  viewport.close();
});

it("reloads membership when a cell read reports its row has disappeared", async () => {
  let ids = ["a", "b"];
  let notify: Parameters<ViewReader["subscribe"]>[0] = () => undefined;
  const viewport = new Viewport({
    subscribe(listener) {
      notify = listener;
      return () => undefined;
    },
    read: async (offset = 0, limit = 100) => ({ ...visible(ids), rows: ids.slice(offset, offset + limit).map(visibleRow) }),
    readRowWindow: async (id) => (ids.includes(id) ? visible([id]) : undefined),
  });
  await viewport.settled();
  ids = ["b"];
  notify({ rows: ["a"], layout: false });
  await viewport.settled();
  expect([...viewport.getSnapshot().rows.values()].map(({ row }) => row.row.id)).toEqual(["b"]);
  viewport.close();
});

it("keeps the previous grid while another view opens", async () => {
  const original = visible(["a"]);
  const makeReader = (read: ViewReader["read"]): ViewReader => ({
    read,
    readRowWindow: async () => original,
    subscribe: () => () => undefined,
  });
  const viewport = new Viewport(makeReader(async () => original));
  await viewport.settled();
  const prior = viewport.getSnapshot();
  const opening = deferred<ViewWindow>();
  viewport.replace(makeReader(() => opening.promise));
  expect(viewport.getSnapshot()).toBe(prior);
  opening.resolve(visible(["new"]));
  await viewport.settled();
  expect(viewport.getSnapshot().rows.get(0)?.row.row.id).toBe("new");
  viewport.close();
});

it.each([
  ["en-US", "1,234", 1.234],
  ["en-US", "1,234.5", 1234.5],
  ["en-US", "12,34.5", undefined],
  ["de-DE", "1.234", 1.234],
  ["de-DE", "1.234,5", 1234.5],
  ["de-DE", "12.34,5", undefined],
  ["de-DE", "1.234.567", undefined],
  ["fr-FR", "1 234,5", 1234.5],
  ["it-IT", "12,5", 12.5],
  ["es-ES", "1.234,5", 1234.5],
  ["en-US", "1,234.5.6", undefined],
] as const)("parses %s %s with web precedence or well-formed locale grouping", (locale, typed, value) => {
  for (const type of ["number", "currency", "percent"] as const) {
    expect(parseCellText(property("amount", type), typed, locale, "dmy")).toBe(value);
  }
});

it("normalizes whitespace by property and rejects zoned or second-precision dates", () => {
  expect(parseCellText(title, " a ", "en-US", "mdy")).toBe(" a ");
  expect(parseCellText(notes, " a ", "en-US", "mdy")).toBe("a");
  for (const type of ["text", "url", "email", "phone"] as const) {
    expect(parseCellText(property("p", type), " \t ", "en-US", "mdy")).toBeNull();
  }
  expect(parseCellText(date, "2026-03-29T01:30:00Z", "en-US", "mdy")).toBeUndefined();
  expect(parseCellText(date, "2026-03-29T01:30+02:00", "en-US", "mdy")).toBeUndefined();
  expect(parseCellText(date, "2026-03-29T25:30", "en-US", "mdy")).toBeUndefined();
  expect(parseCellText(date, "2026-02-31T12:30", "en-US", "mdy")).toBeUndefined();
  expect(parseCellText(date, "2026-03-29T01:30", "en-US", "mdy")).toEqual({ start: "2026-03-29T01:30", end: null });
});

it("saves on blur before leaving a cell and skips the cleanup duplicate", async () => {
  const session = createEditSession("before");
  const save = vi.fn(async () => undefined);
  expect(await session.submit("before", "draft", save)).toBe("saved");
  expect(await session.submit("draft", "draft", save)).toBe("finished");
  expect(save).toHaveBeenCalledExactlyOnceWith("draft");
});

it("commits an unfocused draft on scroll-away cleanup", async () => {
  const session = createEditSession(2);
  const save = vi.fn(async () => undefined);
  expect(await session.submit(2, 42, save)).toBe("saved");
  expect(save).toHaveBeenCalledExactlyOnceWith(42);
});

it("preserves editing identity when a sorted row changes position", () => {
  expect(recycledRowKey(5, 24, "row-1", "row-1")).toBe(recycledRowKey(26, 24, "row-1", "row-1"));
  expect(recycledRowKey(5, 24, "row-2", "row-1")).toBe(5);
  expect(recycledRowKey(29, 24, "row-2", "row-1")).toBe(5);
});

it("flushes the preceding property when another property opens", async () => {
  const earlier = createEditSession("one");
  const next = createEditSession("two");
  const saveEarlier = vi.fn(async () => undefined);
  const saveNext = vi.fn(async () => undefined);
  expect(await earlier.submit("one", "first draft", saveEarlier)).toBe("saved");
  expect(await next.submit("two", "second draft", saveNext)).toBe("saved");
  expect(saveEarlier).toHaveBeenCalledExactlyOnceWith("first draft");
  expect(saveNext).toHaveBeenCalledExactlyOnceWith("second draft");
});

it("deduplicates double Return and refuses to replace a newer value during blur", async () => {
  const session = createEditSession("old");
  const blocked = deferred<void>();
  const save = vi.fn(() => blocked.promise);
  const first = session.submit("old", "new", save);
  expect(await session.submit("old", "new", save)).toBe("finished");
  blocked.resolve();
  expect(await first).toBe("saved");
  expect(save).toHaveBeenCalledTimes(1);

  const conflict = createEditSession("old");
  expect(await conflict.submit("server", "new", save)).toBe("conflict");
  conflict.cancel();
  expect(await conflict.submit("old", "new", save)).toBe("finished");
  expect(save).toHaveBeenCalledTimes(1);
});

it("applies both action gates before invoking the writing model", async () => {
  const model = { createRow: vi.fn(async () => ""), setCells: vi.fn(async () => "") };
  const db = infoWith();
  const locked = { ...db, schema: { ...db.schema, database: { title: "Locked", icon: null, locked: true } } };
  expect(createReason(locked)).toBeUndefined();
  expect(cellWriteReason(locked, true, amount, 2)).toBeUndefined();
  await commitDatabaseCell(model, selection, locked, true, "r", amount, 2);
  await expect(commitDatabaseCell(model, selection, db, false, "r", amount, 2)).rejects.toThrow("cannot be edited");
  await expect(
    commitDatabaseCell(model, { ...selection, rowId: "r" }, db, true, "r", date, {
      start: "2026-03-28",
      end: "2026-03-30",
    }),
  ).rejects.toThrow("cannot be edited");
  const id = vi.fn(() => "r");
  expect(await createDatabaseRow(model, selection, { ...db, canCreate: false }, "me", 1, id)).toBeUndefined();
  expect(id).not.toHaveBeenCalled();
  await createDatabaseRow(model, selection, locked, "me", 1, id);
  expect(model.setCells).toHaveBeenCalledExactlyOnceWith(selection, "r", { amount: 2 });
  expect(model.createRow).toHaveBeenCalledTimes(1);
});

it("starts at zero during bounce and still pins a title saved after an ordinary property", () => {
  expect(viewportRange(-55, 88, 44).start).toBe(0);
  expect(viewportRange(44, 88, 44).start).toBe(0);
  expect(tableColumns([amount, title], [{ propertyId: amount.id }, { propertyId: title.id }], 375, 1).map(({ prop, pinned }) => [prop.id, pinned])).toEqual([
    ["title", true],
    ["amount", false],
  ]);
});

it("skips a malformed filter default and resolves today across the evaluation-zone day boundary", () => {
  const url = property("url", "url");
  const db = infoWith([title, date, url]);
  const configured: ViewInfo = {
    ...db,
    evaluatedAt: Date.parse("2026-03-28T12:30:00Z"),
    timeZone: "Pacific/Kiritimati",
    view: {
      ...db.view!,
      config: {
        filters: [
          { propertyId: "date", operator: "is", value: "today" },
          { propertyId: "url", operator: "contains", value: "javascript:alert(1)" },
        ],
      },
    },
  };
  expect(rowDefaults(configured, "me", 1).values).toEqual({ date: { start: "2026-03-29", end: null } });
});

it("links a new row to at most the related rows a creation may name, and drops a relation default beyond that", () => {
  const project = property("project", "relation", "Project", { databaseId: "projects" });
  const filtered = (count: number): ViewInfo => {
    const db = infoWith([title, project]);
    const filters = Array.from({ length: count }, (_, i) => ({ propertyId: "project", operator: "contains" as const, value: `Project ${i}` }));
    return { ...db, view: { ...db.view!, config: { filters } } };
  };
  expect(rowDefaults(filtered(20), "me", 1).links?.project).toHaveLength(20);
  expect(rowDefaults(filtered(21), "me", 1).links).toBeUndefined();
});

it("leaves a column whose new type waits to be sent out of a new row's values, and fills in the others", () => {
  const options = [{ id: "now", name: "Now", color: "gray" as const }];
  const when = property("when", "select", "When", { options });
  const values = (waits: boolean, type: "board" | "table", group?: string) => {
    const db = infoWith([title, waits ? { ...when, pending: true } : when, notes] as DatabaseProperty[]);
    const filters = [
      { propertyId: "text", operator: "is" as const, value: "Kept" },
      ...(type === "table" ? [{ propertyId: "when", operator: "is" as const, value: "now" }] : []),
    ];
    return rowDefaults({ ...db, view: { ...db.view!, type, config: { filters, ...(type === "board" && { groupBy: "when" }) } } }, "me", 1, group).values;
  };
  for (const [type, group] of [
    ["board", "now"],
    ["table", undefined],
  ] as const) {
    expect(values(false, type, group)).toEqual({ when: "now", text: "Kept" });
    expect(values(true, type, group)).toEqual({ text: "Kept" });
  }
});
