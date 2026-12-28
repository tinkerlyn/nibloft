// What the iPad's copy offers for a filter on exact rows, what an edit of such a filter sends, and what it keeps.
import { randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import type { DatabaseModel } from "../../src/database/model";
import { offeredRows, RowSearch, type FilterRows } from "../../src/database/model/filterRows";
import { purgeDatabasePage } from "../../src/database/model/purge";
import type { DatabaseTransport } from "../../src/database/model/types";
import { knownFilter } from "../../src/database/view-config/command";
import {
  madeExact,
  onlyTitled,
  searchableRow,
  searchRows,
  THIS_PAGE,
  withRelationOperator,
  withRowToggled,
  type DatabaseViewInfo,
  type MobileDatabaseFrame,
  type RelatedRow,
  type ViewFilter,
} from "../../src/reuse/database";
import type { MobileCatalogEntry } from "../../src/reuse/contracts";
import { markReset } from "../../src/sync/catalog";
import { readOutbox } from "../../src/sync/outbox";
import { device, fakeProjection, follow, opened, property, relation, row, selection, session, target } from "./fixture";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

const page = (id: string): MobileCatalogEntry => ({
  type: "page",
  id,
  workspaceId: "space",
  parentId: null,
  title: id,
  icon: null,
  pageType: null,
  kind: "database",
  role: "full",
  position: 0,
  tree: null,
});
const title = property("title", "title", "Name");
const numbered = property("ref", "unique_id", "ID", { prefix: "SPR" });
const schema = (databaseId: string, properties = [title]): MobileDatabaseFrame => ({ type: "schema", databaseId, database: opened, properties, role: "full" });
const view = (config: DatabaseViewInfo["config"] = {}, id = "view"): MobileDatabaseFrame => ({
  type: "view",
  view: { id, type: "table", name: "Table", position: 0, config },
});
const related = (id: string, label: string, extra: Partial<Extract<MobileDatabaseFrame, { type: "relatedRow" }>["raw"]> = {}): MobileDatabaseFrame => ({
  type: "relatedRow",
  databaseId: target.databaseId,
  raw: { id, title: label, values: {}, ...extra },
  label: { title: label, databaseId: target.databaseId, icon: null },
});
/** The sprints, in an order that is neither that of their titles nor of their ids. */
const sprints = [
  ["s2", "Sprint 12"],
  ["s3", "Autumn"],
  ["s1", "Sprint 1"],
].map(([id, label], i, all): MobileDatabaseFrame => {
  const frame = row(id!, i ? all[i - 1]![0]! : null, { ref: i + 7 });
  return { ...frame, row: { ...frame.row, title: label! } };
});
const exact: ViewFilter = { propertyId: relation.id, operator: "contains", value: null };
const base = [schema(selection.databaseId, [title, relation]), view(), related("s1", "Sprint 1")];

async function setup(frames: MobileDatabaseFrame[] = base, whole?: MobileDatabaseFrame[], transport: Partial<DatabaseTransport> = {}) {
  const projection = fakeProjection(frames);
  const local = await device({ ...projection.transport, ...transport }, undefined, { catalog: [page("source"), page("target")], viewCommands: true });
  cleanup.push(local.close);
  await follow(local.model);
  if (whole) {
    projection.snapshot(target.databaseId, whole);
    await follow(local.model, target);
  }
  const { model, replica } = local;
  const read = async () => {
    const shown = model.openView(selection);
    try {
      const { info, rows } = (await shown.read())!;
      return { info, rows: rows.map(({ row }) => row.id), config: info.view!.config, options: (await shown.editorOptions())! };
    } finally {
      shown.close();
    }
  };
  const set = (config: DatabaseViewInfo["config"], named?: Record<string, RelatedRow>, expected?: object) =>
    model.changeView(selection, { kind: "update", id: "view", patch: { config }, ...(named && { named }), ...(expected && { expected: expected as never }) });
  const outbox = () => replica.readSnapshot((tx) => readOutbox(tx));
  const offered = () => model.readFilterRows(selection, relation.id);
  return { ...local, projection, read, set, outbox, offered };
}
const titles = (rows: FilterRows | undefined) => rows?.rows.map(({ title, key }) => (key ? `${key} ${title}` : title));
const label = (title: string): RelatedRow => ({ title, icon: null, databaseId: target.databaseId });

it("offers all rows of a related database that is kept here, in its order and with their keys", async () => {
  const s = await setup(base, [schema(target.databaseId, [title, numbered]), ...sprints]);
  const rows = await s.offered();
  expect(rows).toMatchObject({ databaseId: target.databaseId, complete: true });
  expect(titles(rows)).toEqual(["SPR-7 Sprint 12", "SPR-8 Autumn", "SPR-9 Sprint 1"]);
  expect(searchRows(rows!.rows, "spr-8").rows.map(({ id }) => id)).toEqual(["s3"]);
  expect(searchRows(rows!.rows, "sprint 1").rows.map(({ id }) => id)).toEqual(["s1", "s2"]);
});

it("offers rows made and renamed here before they are sent", async () => {
  const s = await setup(base, [schema(target.databaseId, [title]), ...sprints]);
  const created = randomUUID();
  await s.model.createRow(target, { id: created, title: "Winter" });
  await s.model.setCells(target, "s3", { title: "Late autumn" });
  const rows = (await s.offered())!;
  expect(titles(rows)).toEqual(["Sprint 12", "Late autumn", "Sprint 1", "Winter"]);
  expect([...rows.edited].sort()).toEqual(["s3", created].sort());
  // The server knows neither: its answer doesn't take them away, nor bring the old title back.
  const answer = { text: "autumn", rows: [{ id: "s3", title: "Autumn", icon: null, pageType: "document" }], more: false };
  expect(offeredRows(rows, "autumn", [], answer).rows).toEqual([expect.objectContaining({ id: "s3", title: "Late autumn" })]);
  expect(offeredRows(rows, "winter", [], { text: "winter", rows: [], more: false }).rows.map(({ id }) => id)).toEqual([created]);
});

it("offers the rows that cells and filters name when the related database isn't kept, and says that there are more", async () => {
  const s = await setup([
    ...base,
    { type: "relatedSchema", databaseId: target.databaseId, properties: [numbered] },
    related("s4", "Empty sprint", { keys: { ref: "WEB-4" } }),
    related("s5", "Backlog", { values: { ref: 3 } }),
  ]);
  const rows = await s.offered();
  expect(rows).toMatchObject({ complete: false });
  expect(titles(rows)).toEqual(["SPR-3 Backlog", "WEB-4 Empty sprint", "Sprint 1"]);
  // Nothing of a related database that was withdrawn, although cells still have names of it.
  await s.model.follow(target);
  await s.replica.write((tx) =>
    tx.run({ table: "database_selections" }, "UPDATE database_selections SET state = NULL, fence = 1 WHERE database_id = 'target'"),
  );
  expect(await s.offered()).toMatchObject({ rows: [], complete: false });
  expect(await s.model.readFilterRows(selection, "title")).toBeUndefined();
});

it("doesn't call a copy complete that is no longer brought up to date", async () => {
  const s = await setup(base, [schema(target.databaseId), ...sprints]);
  await s.replica.write((tx) =>
    tx.run({ table: "database_copy_state" }, "UPDATE database_copy_state SET stopped = 'too_large' WHERE selection LIKE '%target%'"),
  );
  expect(await s.offered()).toMatchObject({ complete: false, rows: { length: 3 } });
});

it("shows what is here until the server answers for the text, and is sure of one row only then", () => {
  const row = (id: string, title: string) => ({ id, title, icon: null, pageType: "document" });
  const here: FilterRows = { databaseId: "target", rows: [searchableRow(row("a", "Sprint 1"))], former: new Map(), edited: new Set(), complete: false };
  expect(offeredRows(here, "sprint")).toEqual({ rows: [row("a", "Sprint 1")], more: false, sure: false });
  const seen = [searchableRow(row("b", "Sprint 12"))];
  expect(offeredRows(here, "sprint", seen).rows.map(({ id }) => id)).toEqual(["a", "b"]);
  const answer = { text: "sprint", rows: [row("b", "Sprint 12"), row("c", "Sprint 13")], more: true };
  // A row of the copy that the server doesn't find is gone, or can't be read any more.
  expect(offeredRows(here, "sprint", seen, answer)).toEqual({ rows: answer.rows, more: true, sure: true });
  expect(offeredRows(here, "sprint 13", seen, answer)).toEqual({ rows: [], more: false, sure: false });
  expect(offeredRows({ ...here, complete: true }, "sprint 1").sure).toBe(true);
  expect(offeredRows(undefined, "")).toEqual({ rows: [], more: false, sure: false });
});

it("asks the server with one check of the sign-in, and again after a failure", async () => {
  const calls: string[] = [];
  let refuse = false;
  const transport = {
    supportsRowSearch: () => true,
    session: async () => {
      calls.push("session");
      return session;
    },
    rows: async (databaseId: string, text: string) => {
      calls.push(`${databaseId}:${text}`);
      if (refuse) throw new Error("No connection");
      return { rows: [], more: false };
    },
  } as unknown as DatabaseTransport;
  let readable = true;
  const search = new RowSearch(transport, () => readable);
  expect(await search.find("target", "a")).toEqual({ rows: [], more: false, text: "a" });
  await search.find("target", "ab");
  refuse = true;
  await expect(search.find("target", "abc")).rejects.toThrow("No connection");
  refuse = false;
  await search.find("target", "abc");
  expect(calls).toEqual(["session", "target:a", "target:ab", "target:abc", "session", "target:abc"]);
  readable = false;
  await expect(search.find("target", "x")).rejects.toThrow();
  expect(new RowSearch({} as DatabaseTransport, () => true).supported()).toBe(false);
});

it("sends the filter the browser writes, byte for byte, one edit after the other", async () => {
  const s = await setup([
    ...base,
    ...["one", "two", "none"].map((id, i, all) => row(id, i ? all[i - 1]! : null, { relation: [["s1"], ["s2"], null][i]! })),
    related("s2", "Sprint 12"),
  ]);
  const steps = [withRowToggled(exact, "s1"), withRowToggled(withRowToggled(exact, "s1"), "s2"), withRelationOperator(withRowToggled(exact, "s1"), "is_not")];
  const shown = [];
  for (const filter of steps) {
    await s.set({ simpleFilters: [filter] });
    shown.push((await s.read()).rows);
  }
  expect(shown).toEqual([["one"], ["one", "two"], ["two", "none"]]);
  const sent = (await s.outbox()).map(({ command }) => JSON.stringify((command.payload as { config: object }).config));
  expect(sent).toEqual([
    '{"simpleFilters":[{"propertyId":"relation","operator":"contains","rowIds":["s1"]}]}',
    '{"simpleFilters":[{"propertyId":"relation","operator":"contains","rowIds":["s1","s2"]}]}',
    '{"simpleFilters":[{"propertyId":"relation","operator":"not_contains","rowIds":["s1"]}]}',
  ]);
  // Each waits for the one before it.
  const [first, second, third] = await s.outbox();
  expect([second!.command.dependsOn, third!.command.dependsOn]).toEqual([[first!.command.id], expect.arrayContaining([second!.command.id])]);
  await s.set({ simpleFilters: [] });
  expect((await s.read()).rows).toEqual(["one", "two", "none"]);
});

it("keeps the title of a row that only the server knew, until the copy has it, and never an id for one it lacks", async () => {
  const hidden = randomUUID();
  const s = await setup([base[0]!, view({ filters: [{ ...exact, value: undefined, rowIds: [hidden] }].map(({ value: _, ...f }) => f) }), base[2]!]);
  const chosen = withRowToggled(withRowToggled(exact, "far"), "s1");
  await s.set({ simpleFilters: [chosen] }, { far: label("Empty sprint"), unrelated: label("Not named") });
  const [entry] = await s.outbox();
  expect(entry!.effect.view).toEqual({ named: { far: label("Empty sprint") } });
  const { options } = await s.read();
  expect(options.related).toMatchObject({ far: { title: "Empty sprint" }, s1: { title: "Sprint 1" } });
  // The server sent that id without a title.
  expect(options.hiddenRows).toEqual([hidden]);
  await s.set({ simpleFilters: [withRowToggled(chosen, "nameless")] });
  const later = (await s.read()).options;
  expect([later.related.far?.title, later.related.nameless, later.hiddenRows]).toEqual(["Empty sprint", undefined, [hidden]]);
});

it("names rows as they are called in a copy of their own, also when renamed or made here", async () => {
  const created = randomUUID();
  const s = await setup(base, [schema(target.databaseId), ...sprints]);
  await s.model.createRow(target, { id: created, title: "Winter" });
  await s.model.setCells(target, "s1", { title: "First sprint" });
  await s.set({ filters: [["s1", "s2", created].reduce(withRowToggled, exact)] });
  const { related } = (await s.read()).options;
  expect([related.s1?.title, related.s2?.title, related[created]?.title]).toEqual(["First sprint", "Sprint 12", "Winter"]);
});

it("forgets a kept title with the access to its row, its database or everything", async () => {
  const s = await setup();
  const named = { far: label("Empty sprint") };
  const kept = async () => (await s.outbox()).map(({ effect }) => effect.view?.named);
  const names = { simpleFilters: [withRowToggled(exact, "far")] };
  await s.set(names, named);
  await s.replica.write((tx) => purgeDatabasePage(tx, "another"));
  expect(await kept()).toEqual([named]);
  await s.replica.write((tx) => purgeDatabasePage(tx, "far"));
  expect(await kept()).toEqual([undefined]);
  await s.replica.write((tx) => tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET effect = ?", [JSON.stringify({ view: { named } })]));
  await s.replica.write((tx) => purgeDatabasePage(tx, target.databaseId));
  expect(await kept()).toEqual([undefined]);
  await s.replica.write((tx) => tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET effect = ?", [JSON.stringify({ view: { named } })]));
  await s.replica.write((tx) => markReset(tx, "grants_changed"));
  // The edit itself is still sent.
  expect(await kept()).toEqual([undefined]);
  expect((await s.outbox())[0]?.command).toMatchObject({ payload: { config: names } });
});

it("keeps conditions of a newer server as they are, in their place", async () => {
  const future = { propertyId: "relation", operator: "linked_within", depth: 2, rowIds: ["s1"], nested: { all: [1, null] } };
  const extended = { propertyId: "relation", operator: "contains", rowIds: ["s1"], through: "parent" };
  const known = { propertyId: "title", operator: "is_not_empty", value: null } as const;
  const filters = [future, known, extended] as unknown as ViewFilter[];
  expect(filters.map(knownFilter)).toEqual([false, true, false]);
  const s = await setup([base[0]!, view({ filters }), base[2]!, row("one", null, { relation: null })]);
  // What such a view shows isn't guessed.
  expect((await s.read()).info.ordering).toBe("disabled");
  const next = [...filters, withRowToggled(exact, "s1")];
  await s.set({ filters: next });
  const [entry] = await s.outbox();
  expect(JSON.stringify((entry!.command.payload as { config: object }).config)).toBe(JSON.stringify({ filters: next }));
  expect((await s.read()).config.filters).toEqual(next);
  // An edit of something else doesn't touch them, and a wrong condition of a kind it knows is still refused.
  await s.set({ sorts: [{ propertyId: "title", direction: "asc" }] });
  expect((await s.outbox())[1]!.command).toMatchObject({ payload: { config: { sorts: [{ propertyId: "title", direction: "asc" }] } } });
  await expect(s.set({ filters: next, sorts: [{ propertyId: "title", direction: "sideways" as never }] })).rejects.toThrow();
});

it("evaluates 'this page' where the view lies, and nowhere else", async () => {
  const owner = { pageId: "s1", blockId: "block" };
  const placed = { databaseId: "source", owner };
  const rows = [row("one", null, { relation: ["s1"] }), row("two", "one", { relation: ["s2"] })];
  const frames: MobileDatabaseFrame[] = [
    { ...(base[0] as Extract<MobileDatabaseFrame, { type: "schema" }>), linked: { ...owner, canEditViews: true, inherited: false } },
    view(),
    related("s1", "Sprint 1"),
    related("s2", "Sprint 12"),
    ...rows,
  ];
  const projection = fakeProjection(frames);
  const local = await device(projection.transport, undefined, {
    catalog: [page("source"), { ...page("s1"), kind: "page" } as MobileCatalogEntry],
    viewCommands: true,
  });
  cleanup.push(local.close);
  await follow(local.model, placed);
  const shown = async (model: DatabaseModel) => {
    const open = model.openView(placed);
    try {
      return (await open.read())!.rows.map(({ row }) => row.id);
    } finally {
      open.close();
    }
  };
  const change = (filter: ViewFilter) => local.model.changeView(placed, { kind: "update", id: "view", patch: { config: { filters: [filter] } } });
  await change(withRowToggled(exact, THIS_PAGE));
  expect(await shown(local.model)).toEqual(["one"]);
  await change(withRelationOperator(withRowToggled(exact, THIS_PAGE), "is_not"));
  expect(await shown(local.model)).toEqual(["two"]);
  const [entry] = await local.replica.readSnapshot((tx) => readOutbox(tx));
  expect(entry!.command.payload).toMatchObject({ owner, config: { filters: [{ propertyId: "relation", operator: "contains", rowIds: ["@page"] }] } });
});

it("answers while typing with 5,000 related rows", async () => {
  const count = 5_000;
  const many = Array.from({ length: count }, (_, i) => {
    const frame = row("r" + i, i ? "r" + (i - 1) : null, { ref: i + 1 });
    return { ...frame, row: { ...frame.row, title: `Sprint ${i} of the développement plan` } };
  });
  const s = await setup(base, [schema(target.databaseId, [title, numbered]), ...many]);
  const opening = performance.now();
  const rows = (await s.offered())!;
  const opened_ = performance.now() - opening;
  expect(rows.rows).toHaveLength(count);
  const texts = ["s", "sp", "spr", "spr-", "spr-4", "spr-49", "spr-499", "spr-4999", "developpement", "4321", "nothing at all"];
  const times = texts.flatMap((text) =>
    Array.from({ length: 5 }, () => {
      const start = performance.now();
      onlyTitled(offeredRows(rows, text).rows, text);
      return performance.now() - start;
    }),
  );
  times.sort((a, b) => a - b);
  process.stdout.write(
    `5,000 related rows: read once in ${opened_.toFixed(0)} ms, then per key ${times[times.length >> 1]!.toFixed(2)} ms (slowest ${times.at(-1)!.toFixed(2)} ms)\n`,
  );
  // Far above what it takes: a busy machine isn't a slow search.
  expect(times[times.length >> 1]).toBeLessThan(50);
  expect(madeExact({ propertyId: "relation", operator: "contains", value: "sprint 4321" }, "r4321").rowIds).toEqual(["r4321"]);
});

it("opens 5,000 rows with an exact filter as fast as with a text", async () => {
  const names = Array.from({ length: 20 }, (_, i) => related("s" + i, `Sprint ${i}`));
  const rows = Array.from({ length: 5_000 }, (_, i) => row("r" + i, i ? "r" + (i - 1) : null, { relation: ["s" + (i % 20)] }));
  const filters = { text: { propertyId: relation.id, operator: "contains", value: "sprint 7" }, exact: withRowToggled(exact, "s7") } satisfies Record<
    string,
    ViewFilter
  >;
  const s = await setup([base[0]!, view({ filters: [filters.text] }, "text"), view({ filters: [filters.exact] }, "exact"), ...names, ...rows]);
  const times: Record<string, number[]> = { text: [], exact: [] };
  for (let round = 0; round < 7; round++) {
    for (const viewId of ["text", "exact"]) {
      const open = s.model.openView(selection, { viewId });
      const start = performance.now();
      const window = await open.read(0, 50);
      times[viewId]!.push(performance.now() - start);
      open.close();
      expect(window!.info.count).toBe(250);
    }
  }
  const middle = (list: number[]) => list.sort((a, b) => a - b)[list.length >> 1]!;
  const [text, exactly] = [middle(times.text!), middle(times.exact!)];
  process.stdout.write(`5,000 rows opened: ${text.toFixed(0)} ms filtered on a text, ${exactly.toFixed(0)} ms on an exact row\n`);
  expect(exactly).toBeLessThan(text * 1.5 + 100);
});
