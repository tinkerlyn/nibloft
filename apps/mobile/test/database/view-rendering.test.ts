import { describe, expect, it, vi } from "vitest";
import type { NativeMenuItem } from "../../modules/popover";
import type { DatabaseProperty } from "../../src/reuse/database";
import { PAGE_TYPE_FILTER_ID, dateOrderFor, formatDate, formatNumber, formatValue, intlLocale, LOCALES, tIn } from "../../src/reuse/database";
import {
  cellFormat,
  cellWriteReason,
  createReason,
  editDisposition,
  editKind,
  editText,
  formatCell,
  markLabel,
  parseCellText,
  reorderReason,
} from "../../src/database/cells/core/value";
import { newRowChoices, rowMenu } from "../../src/database/rowActions";
import { createDatabaseRow } from "../../src/database/writes";
import { rowDefaults } from "../../src/database/defaults";
import type { ViewInfo } from "../../src/database/model";
import { describeDatabaseFailure } from "../../src/database/notSent";
import { tableColumns } from "../../src/database/table/columns";
import { nextCell } from "../../src/database/table/keyboard";
import { makeLayout, Viewport, viewportRange, type ViewReader } from "../../src/database/table/window";
import { emptyTree, indexCatalog } from "../../src/sidebar/model";
import { describeNotSent } from "../../src/sidebar/notSent";
import type { NotSent } from "../../src/sync";
import { amount, at, dataset, device, fakeProjection, follow, property, row, selection } from "./fixture";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

const title = property("title", "title", "Name");
const notes = property("notes", "text", "Notes");
const status = property("status", "status", "Status", { options: [{ id: "done", name: "Done", color: "green" }] });
const date = property("date", "date", "Date");
const checkbox = property("checkbox", "checkbox");
const group = property("group", "select", "Group", { options: [{ id: "a", name: "A", color: "gray" }] });
const labels = { people: { person: "Ada" }, related: { other: { title: "Other", databaseId: "db", icon: null } }, rollupTargets: { rollup: amount } };
const noGroups = new Map<string, boolean>();

function viewInfo(overrides: Partial<ViewInfo> = {}): ViewInfo {
  return {
    schema: { type: "schema", databaseId: selection.databaseId, properties: [title, notes, amount, group], role: "editor" },
    view: { id: "table", name: "Table", type: "table", position: 0, config: {} },
    views: [],
    ordering: "local",
    canCreate: true,
    canEditCells: true,
    canReorder: false,
    count: 10,
    groups: [],
    subGroups: [],
    summaries: {},
    partial: false,
    evaluatedAt: at,
    serverEvaluatedAt: at,
    rollupTargets: {},
    ...overrides,
  };
}

describe.each(LOCALES)("shared display and parsing in %s", (locale) => {
  const order = dateOrderFor(locale, "dmy");
  const format = cellFormat(locale, order, labels);
  const parse = (prop: DatabaseProperty, input: string) => parseCellText(prop, input, intlLocale(locale, null), order, new Date(at));

  it("uses the same number, date, and label formatters as the web", () => {
    expect(formatCell(amount, 1234.5, format)).toBe(formatNumber(1234.5, amount, format.numberLocale));
    const currency = property("currency", "currency", "Currency", { currency: "USD", decimals: 2 });
    expect(formatCell(currency, 1234.5, format)).toBe(formatNumber(1234.5, currency, format.numberLocale));
    expect(formatCell(date, { start: "2026-03-28", end: "2026-03-30" }, format)).toBe(
      formatDate({ start: "2026-03-28", end: "2026-03-30" }, format.dateLocale),
    );
    const created = property("created", "created_time");
    expect(formatCell(created, "2026-03-28T13:00:00Z", format)).toBe(formatValue(created, "2026-03-28T13:00:00Z", labels.people, format));
    expect(formatCell(status, "done", format)).toBe("Done");
    expect(formatCell(property("multi", "multi_select", "Choices", status.config), ["done"], format)).toBe("Done");
    for (const type of ["person", "created_by", "last_edited_by"] as const) {
      expect(formatCell(property(type, type), ["person"], format)).toBe("Ada");
    }
    expect(formatCell(property("relation", "relation"), ["other"], format)).toBe("Other");
    expect(formatCell(property("file", "file"), [{ id: "file", name: "Book.pdf" }], format)).toBe("Book.pdf");
    expect(formatCell(property("formula", "formula"), { kind: "number", value: 1234.5 }, format)).toBe(formatNumber(1234.5, amount, format.numberLocale));
    expect(formatCell(property("rollup", "rollup"), { kind: "list", values: [1234.5] }, format)).toBe(formatNumber(1234.5, amount, format.numberLocale));
    expect(formatCell(property("rollup", "rollup"), { kind: "count", value: 1234 }, format)).toBe(formatNumber(1234, amount, format.numberLocale));
    expect(formatCell(checkbox, true, format)).toBe("☑");
    expect(formatCell(checkbox, false, format)).toBe("☐");
    expect(formatCell(notes, null, format)).toBe("");
  });

  it("parses localized numbers losslessly and dates in the account's order", () => {
    expect(parse(amount, formatNumber(1234.5, amount, format.numberLocale))).toBe(1234.5);
    expect(parse(amount, editText(amount, 0.0000000000001234, format))).toBe(0.0000000000001234);
    expect(parse(amount, "Infinity")).toBeUndefined();
    expect(parse(amount, "")).toBeNull();
    expect(parse(date, "03/04/2027")).toEqual({ start: "2027-04-03", end: null });
    expect(parse(date, "2026-03-28T13:00:00Z")).toBeUndefined();
    expect(parse(date, "2026-03-28T13:00")).toEqual({ start: "2026-03-28T13:00", end: null });
    expect(parse(date, "definitely not a date")).toBeUndefined();
    expect(parse(date, "")).toBeNull();
  });

  it("validates text and contact inputs without exposing advanced editors", () => {
    expect(parse(title, "")).toBe("");
    expect(parse(notes, "")).toBeNull();
    expect(parse(notes, " first line\nsecond line ")).toBe("first line\nsecond line");
    expect(parse(notes, "x".repeat(20_001))).toBeUndefined();
    expect(parse(property("url", "url"), "https://example.org")).toBe("https://example.org");
    expect(parse(property("url", "url"), "javascript:alert(1)")).toBeUndefined();
    expect(parse(property("mail", "email"), " ada@example.org ")).toBe("ada@example.org");
    expect(parse(property("phone", "phone"), " +31 20 123 4567 ")).toBe("+31 20 123 4567");
    expect(parse(checkbox, "true")).toBeUndefined();
    expect(editKind(checkbox, false)).toBe("checkbox");
    expect(editKind(property("currency", "currency"), 1.5)).toBe("text");
    expect(editKind(property("percent", "percent"), 1.5)).toBe("text");
    expect(editKind(status, "done")).toBe("options");
    expect(editKind(group, "a")).toBe("options");
    expect(editKind(property("multi", "multi_select"), ["done"])).toBe("options");
    expect(editKind(date, { start: "2026-03-28", end: "2026-04-02" })).toBeUndefined();
  });
});

it("permits rows of locked databases and gates read-only roles, row scope, advanced types and marked values", () => {
  const info = viewInfo();
  expect(cellWriteReason(info, true, amount, null)).toBeUndefined();
  expect(cellWriteReason(viewInfo({ canEditCells: false }), true, amount, 2)).toBe("mobileDatabase.readOnly");
  expect(cellWriteReason(info, false, amount, 2)).toBe("mobileDatabase.readOnly");
  expect(cellWriteReason(info, true, property("formula", "formula"), null)).toBe("mobileDatabase.propertyReadOnly");
  const mark = { source: "server", stale: true, partial: "unavailable" } as const;
  expect(cellWriteReason(info, true, amount, 2, mark)).toBe("mobileDatabase.propertyReadOnly");
  expect([markLabel(mark), markLabel({ ...mark, source: "missing" }), markLabel({ ...mark, stale: false })]).toEqual([
    "mobileDatabase.stale",
    "mobileDatabase.missing",
    "mobileDatabase.partial",
  ]);
  expect(createReason(viewInfo({ schema: { ...info.schema, database: { locked: true, title: "", icon: null } } }))).toBeUndefined();
  expect(createReason(viewInfo({ canCreate: false }))).toBe("mobileDatabase.sharedRow");
  expect(reorderReason(info)).toBe("mobileDatabase.reorderUnavailable");
  expect(reorderReason(viewInfo({ ordering: "disabled" }))).toBe("mobileDatabase.orderingUncertain");
  expect(reorderReason(viewInfo({ view: { ...info.view!, config: { sorts: [{ propertyId: amount.id, direction: "desc" }] } } }))).toBe("table.rowHandleSorted");
});

it("keeps database row context actions and VoiceOver in sync with edit permissions", () => {
  const record = { row: row("record", null, {}).row, marks: {}, depth: 0, childCount: 0, context: false };
  const duplicate = vi.fn();
  const rename = vi.fn();
  const actions = { open: vi.fn(), inspect: vi.fn(), createBelow: vi.fn(), commit: vi.fn(), canEdit: () => true };
  const menu = rowMenu((key) => key, viewInfo(), record, { ...actions, duplicate: () => duplicate }, "group", { label: "Rename", run: rename });
  const items: NativeMenuItem[] = JSON.parse(menu.menu);
  expect(items.map(({ id }) => id)).toEqual(["open", "inspect", "rename", "duplicate", "below", "reorder"]);
  expect(items.at(-1)).toMatchObject({ disabled: true, subtitle: "mobileDatabase.reorderUnavailable" });
  expect(menu.actions.map(({ label }) => label)).toEqual(items.filter((item) => !item.disabled).map(({ title }) => title));
  menu.run("rename");
  menu.run("duplicate");
  menu.run("below");
  expect(rename).toHaveBeenCalledOnce();
  expect(duplicate).toHaveBeenCalledOnce();
  expect(actions.createBelow).toHaveBeenCalledWith("record", "group");

  const viewer = rowMenu((key) => key, viewInfo({ canEditCells: false, canCreate: false }), record, { ...actions, canEdit: () => false });
  expect(viewer.actions.map(({ label }) => label)).toEqual(["database.openFull", "mobileDatabase.openInspector"]);
  viewer.run("open");
  viewer.run("inspect");
  viewer.run("below");
  expect(actions.open).toHaveBeenCalledWith("record");
  expect(actions.inspect).toHaveBeenCalledWith("record");
  expect(actions.createBelow).toHaveBeenCalledOnce();
});

it("keeps the title pinned and visible even when the saved settings hide it", () => {
  const columns = tableColumns(
    [title, amount, notes],
    [
      { propertyId: "unknown" },
      { propertyId: title.id, hidden: true, width: 900 },
      { propertyId: amount.id, hidden: true },
      { propertyId: notes.id, width: 180 },
    ],
    375,
    3,
  );
  expect(columns.map(({ prop, pinned, x }) => [prop.id, pinned, x])).toEqual([
    ["title", true, 0],
    ["notes", false, 198],
  ]);
  expect(columns[1]?.width).toBe(270);
});

it("maps group folds and summaries to bounded requests and skips them in keyboard movement", () => {
  const info = viewInfo({
    groups: [
      { key: "a", label: "A", count: 3 },
      { key: "b", label: "B", count: 1000 },
      { key: "c", label: "C", count: 2 },
    ],
    view: { ...viewInfo().view!, config: { collapsedGroups: ["b"] } },
    summaries: { amount: { value: { kind: "count", value: 5 }, partial: false } },
  });
  const layout = makeLayout(info, noGroups);
  expect(layout.count).toBe(9);
  expect(layout.reads({ start: 2, end: 9 })).toEqual([
    { index: 2, offset: 1, limit: 2, group: "a" },
    { index: 6, offset: 0, limit: 2, group: "c" },
  ]);
  expect(layout.slotAt(4)).toMatchObject({ kind: "group", folded: true });
  expect(layout.slotAt(8)).toEqual({ kind: "summary" });
  expect(layout.slotAt(9)).toBeUndefined();
  const expanded = makeLayout(info, new Map([["b", false]]));
  expect(expanded.reads({ start: 5, end: 1005 }).map((part) => part.limit)).toEqual([250, 250, 250, 250]);
  const from = (slot: number, column: number, key: Parameters<typeof nextCell>[1]) => nextCell({ slot, column }, key, layout.count, 3, layout.slotAt);
  expect(from(3, 1, "down")).toEqual({ slot: 6, column: 1 });
  expect(from(6, 1, "up")).toEqual({ slot: 3, column: 1 });
  expect(from(3, 2, "tab")).toEqual({ slot: 6, column: 0 });
  expect(from(6, 0, "backtab")).toEqual({ slot: 3, column: 2 });
  expect(from(7, 0, "return")).toEqual({ slot: 7, column: 0 });
  expect(from(1, 0, "left")).toEqual({ slot: 1, column: 0 });
  expect(from(1, 1, "right")).toEqual({ slot: 1, column: 2 });
  expect(from(1, 1, "escape")).toEqual({ slot: 1, column: 1 });
});

it("uses group, account week and filter defaults only when the model can evaluate the view", () => {
  const info = viewInfo({
    schema: { ...viewInfo().schema, properties: [title, notes, group, date, status, amount] },
    view: {
      ...viewInfo().view!,
      config: {
        groupBy: group.id,
        filters: [
          { propertyId: date.id, operator: "within", value: "this:week" },
          { propertyId: amount.id, operator: "gte", value: 2 },
          { propertyId: status.id, operator: "is", value: "gone" },
        ],
      },
    },
    evaluatedAt: Date.parse("2026-03-29T04:30:00Z"),
    timeZone: "Europe/Amsterdam",
  });
  expect(rowDefaults(info, "me", 0, "a").values).toMatchObject({ amount: 2, group: "a", date: { start: "2026-03-29", end: null } });
  expect(rowDefaults(info, "me", 1).values?.date).toEqual({ start: "2026-03-23", end: null });
  expect(rowDefaults(info, "me", 0, "a").values).not.toHaveProperty("status");
  expect(rowDefaults({ ...info, ordering: "disabled" }, "me", 0)).toEqual({});
});

it("offers supported row types independently of PDF creation", () => {
  const t = (key: Parameters<typeof tIn>[1]) => tIn("en", key);
  const types = ["document", "whiteboard", "notebook", "file"];
  expect(newRowChoices(t, types, true).map(({ id }) => id)).toEqual(["document", "notebook", "whiteboard", "file"]);
  expect(newRowChoices(t, types).map(({ id }) => id)).toEqual(["document", "notebook", "whiteboard"]);
  expect(newRowChoices(t, ["whiteboard"])[1]).toMatchObject({ title: "Whiteboard", id: "whiteboard" });
  expect(newRowChoices(t, [], true).map(({ id }) => id)).toEqual(["document", "file"]);
  expect(newRowChoices(t, [])).toHaveLength(1);
});

it("keeps the group and position while an explicit row type overrides the view default", async () => {
  const info = viewInfo({
    view: {
      ...viewInfo().view!,
      config: { groupBy: group.id, filters: [{ propertyId: PAGE_TYPE_FILTER_ID, operator: "is", value: "notebook" }] },
    },
  });
  const model = { createRow: vi.fn(async () => "queued") };
  await createDatabaseRow(model, selection, info, "me", 1, () => "first");
  expect(model.createRow).toHaveBeenCalledWith(selection, expect.objectContaining({ id: "first", pageType: "notebook" }));
  await createDatabaseRow(model, selection, info, "me", 1, () => "second", { group: "a", after: "first", pageType: "whiteboard" });
  expect(model.createRow).toHaveBeenLastCalledWith(selection, { id: "second", pageType: "whiteboard", after: "first", values: { group: "a" } });
});

it("reads overlapping viewport gaps and one edited row without materializing the database", async () => {
  const server = fakeProjection(dataset(500, 40));
  const { model, close } = await device(server.transport);
  try {
    await follow(model);
    const view = model.openView(selection);
    const reader: ViewReader = { subscribe: view.subscribe, read: vi.fn(view.read), readRowWindow: vi.fn(view.readRowWindow) };
    const viewport = new Viewport(reader);
    viewport.setRange({ start: 10, end: 20 });
    await viewport.settled();
    expect(reader.read).toHaveBeenNthCalledWith(1, 0, 0);
    expect(reader.read).toHaveBeenNthCalledWith(2, 10, 10, undefined);
    const before = viewport.getSnapshot().rows.get(19);
    expect(before?.related["target-a"]?.title).toBe("Target A");
    expect(viewport.getSnapshot().info?.rollupTargets.rollup?.name).toBe("Price");
    viewport.setRange({ start: 15, end: 24 });
    await viewport.settled();
    expect(reader.read).toHaveBeenNthCalledWith(3, 20, 4, undefined);
    expect(viewport.getSnapshot().rows.size).toBe(9);
    expect(viewport.getSnapshot().rows.get(19)).toBe(before);
    const edited = viewport.getSnapshot().rows.get(20)!.row.row.id;
    await model.setCells(selection, edited, { p0: 1234 });
    await viewport.settled();
    expect(reader.readRowWindow).toHaveBeenCalledExactlyOnceWith(edited);
    expect(reader.read).toHaveBeenCalledTimes(3);
    expect(view.lastWork).toEqual({ evaluatedRows: 1, filterRows: 0, windowRows: 1 });
    expect(viewport.getSnapshot().rows.get(20)?.row.row.values.p0).toBe(1234);
    expect(viewport.getSnapshot().rows.get(19)).toBe(before);
    await model.setCells(selection, "row-0", { p0: 4321 });
    await viewport.settled();
    expect(reader.readRowWindow).toHaveBeenCalledTimes(1);
    viewport.close();
    view.close();
  } finally {
    await close();
  }
});

it("reads sub-items in model order and omits the descendants of a folded parent", async () => {
  const parent = property("parent", "relation", "Parent", { databaseId: selection.databaseId, role: "parent", twinPropertyId: "child" });
  const child = property("child", "relation", "Children", { databaseId: selection.databaseId, role: "children", twinPropertyId: "parent" });
  const server = fakeProjection([
    { type: "schema", databaseId: selection.databaseId, properties: [title, parent, child], role: "full" },
    row("root", null, { child: ["nested"] }),
    row("nested", "root", { parent: ["root"] }),
  ]);
  const { model, close } = await device(server.transport);
  try {
    await follow(model);
    const open = model.openView(selection);
    expect(await open.readRow("nested")).toMatchObject({ depth: 1 });
    expect((await open.read(0, 2))?.rows.map(({ row, depth }) => [row.id, depth])).toEqual([
      ["root", 0],
      ["nested", 1],
    ]);
    open.close();
    const folded = model.openView(selection, { folded: new Set(["root"]) });
    expect((await folded.read(0, 2))?.rows.map(({ row, childCount }) => [row.id, childCount])).toEqual([["root", 1]]);
    expect((await folded.readRowWindow("nested"))?.rows[0]?.row.id).toBe("nested");
    folded.close();
  } finally {
    await close();
  }
});

it("labels not-sent edits with the row, intended property, and refusal or conflict", () => {
  const t = (key: Parameters<typeof tIn>[1], params?: Parameters<typeof tIn>[2]) => tIn("en", key, params);
  const record = {
    command: { id: "op", type: "row.setCells", payload: { id: "row", databaseId: "db", values: { amount: 2 } } },
    reason: "conflicted",
    outcome: null,
    values: { "p:amount": { intent: 1234.5, current: 6700.3 } },
    properties: { "p:amount": amount },
    propertyNames: { "p:amount": "Budget" },
    rowTitle: "Trip",
  } as unknown as NotSent & { propertyNames: Record<string, string>; rowTitle: string };
  expect(describeNotSent(record, indexCatalog(emptyTree), t, { locale: "de", dateOrder: "dmy" })).toMatchObject({
    title: "Trip",
    label: "Budget",
    message: t("mobileSidebar.syncConflicted"),
    intent: "Your edit for Budget: 1.234,5",
    current: "Server value for Budget: 6.700,3",
    canRetry: true,
  });
  expect(describeDatabaseFailure({ ...record, reason: "locked", propertyNames: {} }, "Fallback", t)?.label).toBe(t("mobileDatabase.deletedProperty"));
  expect(describeDatabaseFailure({ ...record, reason: "locked" }, "Fallback", t)?.message).toBe(t("error.pageLocked"));
});

it("keeps the viewport window bounded at the end of a 10,000-row list", () => {
  const layout = makeLayout(viewInfo({ count: 10_000 }), noGroups);
  const range = viewportRange(9995 * 44, 880, 44);
  expect(layout.reads(range)).toEqual([{ index: 9980, offset: 9980, limit: 20, group: undefined }]);
});

it.runIf(process.env.NIBLOFT_DATABASE_BENCHMARK === "1")(
  "measures an end-to-end 10,000 × 40 viewport traversal and one visible edit",
  async () => {
    const { model, close } = await device(fakeProjection(dataset(10_000, 40), 500).transport);
    try {
      await follow(model);
      const view = model.openView(selection);
      let readRows = 0;
      let peak = 0;
      const viewport = new Viewport({
        subscribe: view.subscribe,
        read: async (...args) => {
          const window = await view.read(...args);
          readRows += window?.rows.length ?? 0;
          return window;
        },
        readRowWindow: view.readRowWindow,
      });
      const opening = performance.now();
      viewport.setRange(viewportRange(0, 880, 44));
      await viewport.settled();
      const openMs = performance.now() - opening;
      const scrolling = performance.now();
      const samples = [];
      for (let first = 10; first < 10_000; first += 10) {
        const reading = performance.now();
        viewport.setRange(viewportRange(first * 44, 880, 44));
        await viewport.settled();
        samples.push(performance.now() - reading);
        peak = Math.max(peak, viewport.getSnapshot().rows.size);
      }
      const traversalMs = performance.now() - scrolling;
      expect(viewport.getSnapshot().rows.get(9999)?.row.row.id).toBe("row-0");
      expect(readRows).toBe(10_000);
      expect(peak).toBe(50);
      const editing = performance.now();
      await model.setCells(selection, "row-0", { p0: 123 });
      await viewport.settled();
      const editMs = performance.now() - editing;
      expect(viewport.getSnapshot().rows.get(9999)?.row.row.values.p0).toBe(123);
      expect(view.lastWork).toEqual({ evaluatedRows: 1, filterRows: 0, windowRows: 1 });
      samples.sort((a, b) => a - b);
      process.stdout.write(
        JSON.stringify({
          readRows,
          peak,
          openMs,
          traversalMs,
          windows: samples.length,
          p95WindowMs: samples[Math.floor(samples.length * 0.95)],
          editMs,
        }) + "\n",
      );
      viewport.close();
      view.close();
    } finally {
      await close();
    }
  },
  120_000,
);

it("immediately drops mounted values when the model invalidates the authorized projection", async () => {
  const mockRow = { row: row("row", null, { amount: 99 }).row, marks: {}, depth: 0, childCount: 0, context: false };
  const window = { info: viewInfo({ count: 1 }), people: {}, related: {}, rows: [mockRow] };
  let notify: Parameters<ViewReader["subscribe"]>[0] = () => undefined;
  let revoked = false;
  const viewport = new Viewport({
    subscribe(listener) {
      notify = listener;
      return () => undefined;
    },
    read: async () => (revoked ? undefined : window),
    readRowWindow: async () => window,
  });
  await viewport.settled();
  expect(viewport.getSnapshot().rows.get(0)?.row.row.values).toEqual({ amount: 99 });
  revoked = true;
  notify({ rows: null, layout: true, unavailable: true });
  expect(viewport.getSnapshot().rows.size).toBe(0);
  expect(viewport.getSnapshot().info).toBeUndefined();
  await viewport.settled();
  expect(viewport.getSnapshot().ready).toBe(true);
  viewport.close();
});

it("keeps an unchanged draft local and rejects a competing value observed during editing", () => {
  expect(editDisposition(["a"], ["b"], ["a"])).toBe("unchanged");
  expect(editDisposition("start", "browser", "iPad")).toBe("conflict");
  expect(editDisposition("start", "start", undefined)).toBe("invalid");
  expect(editDisposition("start", "start", null)).toBe("commit");
});

it.each([
  ["dependency_failed", "mobileView.dependencyFailed"],
  ["edit_base_requires_review", "mobileSidebar.reviewEditBase"],
] as const)("explains a queued %s draft in Changes not sent", (reason, message) => {
  const catalog = indexCatalog(emptyTree);
  const base = { id: "edit", base: {}, dependsOn: [] };
  const draft: NotSent = {
    command: { ...base, type: "row.setCells", payload: { id: "row", databaseId: "db", values: { amount: 2 } } },
    reason,
    outcome: null,
    values: { "p:amount": { intent: 2, current: 3 } },
  };
  expect(describeNotSent(draft, catalog, (key) => key)).toMatchObject({
    message: reason === "dependency_failed" ? "mobileDatabase.cellDependencyFailed" : message,
    canRetry: true,
    canReplaceCell: true,
  });
  const title: NotSent = { ...draft, command: { ...base, type: "page.rename", payload: { id: "page", title: "Edit" } } };
  expect(describeNotSent(title, catalog, (key) => key).message).toBe(message);
});
