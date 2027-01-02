// The links between the items of a database, over a replica: the section by kind as the web has it, what linking, removing
// and "New item" queue, what is refused here already, and which rows are marked as blocked. The section itself is in
// links-section.test.tsx, and all of it against the real server in item-links.real-server.test.mjs.
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { linkItem, linkNewItem, unlinkItem, type LinkedItem } from "../../src/database/links/actions";
import { linkChange } from "../../src/database/cells/advanced/registry";
import type { LinkRefused } from "../../src/database/model";
import { making } from "../../src/database/model/rights";
import { offeredRows } from "../../src/database/model/filterRows";
import { Viewport } from "../../src/database/table/window";
import { BLOCKED_FILTER_ID, searchableRow, type CellValue, type DatabaseProperty, type DatabaseViewInfo, type MobileDatabaseFrame } from "../../src/reuse/database";
import { LINK_ROLES, linkedRowOf, linkGroups, type LinkRole } from "../../src/reuse/links";
import { readOutbox } from "../../src/sync/outbox";
import { device, fakeProjection, follow, property, row, selection, target } from "./fixture";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanups.splice(0).reverse()) await close();
});

// The order of the section, as the web has it.
const section: LinkRole[] = ["blockedBy", "blocks", "duplicates", "duplicatedBy", "related", "parent", "children"];
const status = property("status", "status", "Status", {
  options: [
    { id: "open", name: "Open", color: "gray", group: "todo" },
    { id: "done", name: "Done", color: "green", group: "done" },
    { id: "dropped", name: "Dropped", color: "red", group: "done" },
  ],
});
const link = (role: LinkRole) => property(role, "relation", `The ${role}`, { databaseId: selection.databaseId, role, twinPropertyId: LINK_ROLES[role].twin });
const project = property("project", "relation", "Project", { databaseId: target.databaseId });
const key = property("key", "unique_id", "ID", { prefix: "X", numberBy: { relationPropertyId: project.id, keyPropertyId: "k" } });
const plain = [property("title", "title", "Name"), project, key, status];
const properties = [...plain, ...section.map(link)];

type Rows = Record<string, Record<string, CellValue>>;
/** Both sides of each link, as the server keeps them. */
function both(rows: Rows): Rows {
  const all: Rows = Object.fromEntries(Object.entries(rows).map(([id, values]) => [id, { ...values }]));
  for (const [id, values] of Object.entries(rows))
    for (const role of section)
      for (const other of (values[role] as string[] | undefined) ?? []) {
        const { twin } = LINK_ROLES[role];
        const there = (all[other]?.[twin] as string[] | undefined) ?? [];
        if (all[other] && !there.includes(id)) all[other][twin] = [...there, id];
      }
  return all;
}
const frames = (rows: Rows, columns: DatabaseProperty[] = properties, config: DatabaseViewInfo["config"] = {}, type: DatabaseViewInfo["type"] = "table"): MobileDatabaseFrame[] => [
  { type: "schema", databaseId: selection.databaseId, properties: columns, role: "full" },
  { type: "view", view: { id: "view", type, name: "View", position: 0, config } },
  { type: "relatedRow", databaseId: target.databaseId, raw: { id: "web", title: "Website", values: {} }, label: { title: "Website", databaseId: target.databaseId, icon: null } },
  ...Object.entries(rows).map(([id, values], index, all) => {
    const frame = row(id, index ? all[index - 1]![0] : null, values as never);
    return values.key ? { ...frame, row: { ...frame.row, keys: { key: `WEB-${String(values.key)}` } } } : frame;
  }),
];

async function open(rows: Rows, columns = properties, config: DatabaseViewInfo["config"] = {}, linkChanges = true) {
  const projection = fakeProjection(frames(both(rows), columns, config));
  const local = await device({ ...projection.transport, supportsLinkChanges: () => linkChanges, supportsItemKeys: () => true });
  cleanups.push(local.close);
  const { model, replica } = local;
  expect(await follow(model)).toBe("current");
  const view = model.openView(selection);
  cleanups.push(async () => view.close());
  // As the page of an item reads it.
  const page = async (id: string) => {
    const own = model.openView(selection, { rowPageId: id });
    try {
      return (await own.readRowWindow(id))!;
    } finally {
      own.close();
    }
  };
  const item = async (id: string): Promise<LinkedItem> => {
    const { info, rows, links } = await page(id);
    return { model, selection, properties: info.schema.properties, row: rows[0]!.row, groups: links!, making: making(info.schema) };
  };
  /** The kinds that have a row, each with its rows. */
  const groups = async (id: string) =>
    Object.fromEntries(((await page(id)).links ?? []).filter(({ rows }) => rows.length).map(({ role, rows }) => [role, rows.map(({ id }) => id)]));
  const queue = async () => (await replica.readSnapshot((tx) => readOutbox(tx))).map(({ id, command, effect }) => ({ id, command, links: effect.links }));
  const link = async (from: string, role: LinkRole, to: string, status?: string) => linkItem(await item(from), role, to, status);
  const unlink = async (from: string, role: LinkRole, to: string) => unlinkItem(await item(from), role, to);
  const marks = async () => Object.fromEntries((await view.read(0, 100))!.rows.flatMap(({ row, blockers }) => (blockers ? [[row.id, blockers.named.map(({ title }) => title)]] : [])));
  return { ...local, projection, view, page, item, groups, queue, link, unlink, marks };
}
const refusal = (run: Promise<unknown>) =>
  run.then(
    () => undefined,
    (error: LinkRefused) => [error.label, error.column],
  );

describe("the section", () => {
  it("has the groups that the web makes of the same rows, in its order, and leaves out rows that weren't sent", async () => {
    const rows: Rows = {
      a: { key: 1, status: "done" },
      b: { key: 2, status: "open", project: ["web"] },
      c: {},
      me: { status: "open", blockedBy: ["c", "hidden", "a"], children: ["c", "a"], blocks: ["b"], duplicates: ["b"], related: ["a"], parent: ["b"] },
    };
    const s = await open(rows);
    const stored = frames(both(rows)).flatMap((frame) => (frame.type === "row" ? [frame.row] : []));
    for (const { id, values } of stored) {
      const linked = stored.map((one) => linkedRowOf(properties, one as never));
      expect((await s.page(id)).links, id).toEqual(linkGroups(properties, values, linked));
    }
    expect((await s.page("me")).links!.map(({ role }) => role)).toEqual(section);
    // As they were linked, but sub-items in the order of the rows.
    expect(await s.groups("me")).toEqual({ blockedBy: ["c", "a"], blocks: ["b"], duplicates: ["b"], related: ["a"], parent: ["b"], children: ["a", "c"] });
    expect((await s.page("me")).links![0]!.rows[1]).toMatchObject({ key: "WEB-1", title: "a", status: { name: "Done" }, done: true });
    expect(JSON.stringify((await s.page("me")).links)).not.toContain("hidden");
  });

  it("isn't there without a kind of link", async () => {
    const s = await open({ a: {} }, plain);
    expect((await s.page("a")).links).toBeUndefined();
  });

  it("follows the copy when it changes", async () => {
    const s = await open({ a: { related: ["b"] }, b: { status: "open" }, c: {} });
    expect((await s.page("a")).links!.find(({ role }) => role === "related")!.rows).toMatchObject([{ id: "b", done: false }]);
    s.projection.nextFrames([row("b", "a", { status: "done", related: ["a"] })]);
    await s.model.refresh(selection);
    expect((await s.page("a")).links!.find(({ role }) => role === "related")!.rows).toMatchObject([{ id: "b", done: true }]);
  });

  it("of somebody with one row shows what the server sent beside it, and says nothing of what it wasn't", async () => {
    const single = { databaseId: selection.databaseId, rowId: "me" };
    const own = row("me", null, { related: ["a", "b", "c", "hidden"] });
    const beside = (id: string, values: Rows[string], cellAccess?: Record<string, "redacted">) =>
      ({ type: "relatedRow", databaseId: selection.databaseId, raw: { id, title: id.toUpperCase(), values, ...(cellAccess && { cellAccess }) }, label: { title: id.toUpperCase(), databaseId: selection.databaseId, icon: null } }) as MobileDatabaseFrame;
    const projection = fakeProjection([
      { type: "schema", databaseId: selection.databaseId, properties: [plain[0]!, ...section.map(link)], role: "editor" },
      { type: "relatedSchema", databaseId: selection.databaseId, properties: [status] },
      beside("a", {}),
      beside("b", { status: "done" }),
      // What a cell holds that was only sent in part says nothing of the item.
      beside("c", { status: "done" }, { status: "redacted" }),
      own,
    ]);
    const local = await device({ ...projection.transport, supportsLinkChanges: () => true });
    cleanups.push(local.close);
    await follow(local.model, single);
    const view = local.model.openView(single);
    cleanups.push(async () => view.close());
    const { links } = (await view.readRowWindow("me"))!;
    expect(links!.filter(({ rows }) => rows.length)).toMatchObject([
      { role: "related", rows: [{ id: "a", title: "A", done: null }, { id: "b", done: true, status: { name: "Done" } }, { id: "c", title: "C", done: null }] },
    ]);
    expect(links!.find(({ role }) => role === "related")!.rows[2]!.status).toBeUndefined();
    expect(JSON.stringify(links)).not.toContain("hidden");
  });
});

describe("linking without a connection", () => {
  it.each(section)("“%s” shows on both items at once, is sent as one link, and goes from either side", async (role) => {
    const { twin } = LINK_ROLES[role];
    for (const from of ["a", "b"] as const) {
      const s = await open({ a: {}, b: {}, c: {} });
      await s.link("a", role, "b");
      expect([await s.groups("a"), await s.groups("b"), await s.groups("c")]).toEqual([{ [role]: ["b"] }, { [twin]: ["a"] }, {}]);
      const [made] = await s.queue();
      // Where one entry has its place, that is the whole cell. Any other link goes with whatever the cell holds by then.
      expect(made!.links).toEqual(LINK_ROLES[role].single ? undefined : { ["p:" + role]: { add: ["b"] } });
      await (from === "a" ? s.unlink("a", role, "b") : s.unlink("b", twin, "a"));
      expect([await s.groups("a"), await s.groups("b")]).toEqual([{}, {}]);
      expect((await s.queue()).at(-1)!.links).toEqual({ ["p:" + (from === "a" ? role : twin)]: { remove: [from === "a" ? "b" : "a"] } });
      // And back again.
      await s.link("b", twin, "a");
      expect([await s.groups("a"), await s.groups("b")]).toEqual([{ [role]: ["b"] }, { [twin]: ["a"] }]);
    }
  });

  it("keeps the other links of the cell, more than a list may hold too", async () => {
    const many = Array.from({ length: 520 }, (_, i) => `r${i}`);
    const s = await open({ a: { related: many }, b: {}, ...Object.fromEntries(many.map((id) => [id, {}])) });
    await s.unlink("a", "related", "r3");
    expect((await s.groups("a")).related).toHaveLength(519);
    expect(await s.groups("r3")).toEqual({});
    await s.unlink("r4", "related", "a");
    expect((await s.groups("a")).related).toHaveLength(518);
    expect((await s.queue()).map(({ links }) => links)).toEqual([{ "p:related": { remove: ["r3"] } }, { "p:related": { remove: ["a"] } }]);
  });

  it.each(section)("“%s” taken away on one item and made again on the other shows on both", async (role) => {
    const { twin } = LINK_ROLES[role];
    for (const [first, then] of [["a", "b"], ["b", "a"]] as const) {
      const s = await open({ a: { [role]: ["b"] }, b: {}, c: {} });
      const kind = { a: role, b: twin };
      await s.unlink(first, kind[first], then);
      expect([await s.groups("a"), await s.groups("b")]).toEqual([{}, {}]);
      await s.link(then, kind[then], first);
      expect([await s.groups("a"), await s.groups("b")], `${first} first`).toEqual([{ [role]: ["b"] }, { [twin]: ["a"] }]);
      // And away again, on the item where it was made last.
      await s.unlink(then, kind[then], first);
      expect([await s.groups("a"), await s.groups("b")]).toEqual([{}, {}]);
    }
  });

  it("shows a sub-item that was moved away and back at one parent only", async () => {
    const s = await open({ a: { children: ["x"] }, b: {}, x: {} });
    await s.link("x", "parent", "b");
    await s.link("a", "children", "x");
    expect([await s.groups("a"), await s.groups("b"), await s.groups("x")]).toEqual([{ children: ["x"] }, {}, { parent: ["a"] }]);
  });

  it("keeps the copy on this iPad until the edit is queued", async () => {
    const s = await open({ a: { related: ["b"] }, b: {}, c: {} });
    const item = await s.item("a");
    const protect = s.model.protectViewing.bind(s.model);
    let held = 0;
    vi.spyOn(s.model, "protectViewing").mockImplementation((selection) => {
      const release = protect(selection);
      held++;
      return () => {
        held--;
        release();
      };
    });
    const during: number[] = [];
    for (const write of ["setCells", "createRow"] as const) {
      const run = s.model[write].bind(s.model) as (...args: unknown[]) => Promise<string>;
      vi.spyOn(s.model, write).mockImplementation(async (...args: unknown[]) => {
        during.push(held);
        const id = await run(...args);
        during.push(held);
        return id;
      });
    }
    await linkItem(item, "related", "c");
    await unlinkItem(item, "related", "b");
    await linkNewItem(item, "related", randomUUID(), "New");
    expect([during, held]).toEqual([[1, 1, 1, 1, 1, 1], 0]);
  });

  it("moves a sub-item or a duplicate that belongs to another item", async () => {
    const s = await open({ a: { children: ["x"], duplicatedBy: ["y"] }, b: {}, x: {}, y: {} });
    await s.link("b", "children", "x");
    await s.link("y", "duplicates", "b");
    expect([await s.groups("a"), await s.groups("b"), await s.groups("x"), await s.groups("y")]).toEqual([
      {},
      { duplicatedBy: ["y"], children: ["x"] },
      { parent: ["b"] },
      { duplicates: ["b"] },
    ]);
  });

  it("refuses what the server would refuse, and queues nothing", async () => {
    const s = await open({ a: { children: ["b"], blocks: ["b"], duplicatedBy: ["b"] }, b: { children: ["c"], blocks: ["c"], duplicatedBy: ["c"] }, c: {} });
    for (const role of section) expect(await refusal(s.link("a", role, "a")), role).toEqual(["error.selfLink", `The ${role}`]);
    expect(await refusal(s.link("c", "children", "a"))).toEqual(["error.subItemLoop", "The children"]);
    expect(await refusal(s.link("a", "parent", "c"))).toEqual(["error.subItemLoop", "The parent"]);
    expect(await refusal(s.link("c", "blocks", "a"))).toEqual(["error.dependencyLoop", "The blocks"]);
    expect(await refusal(s.link("a", "blockedBy", "c"))).toEqual(["error.dependencyLoop", "The blockedBy"]);
    expect(await refusal(s.link("a", "duplicates", "c"))).toEqual(["error.duplicateLoop", "The duplicates"]);
    expect(await s.queue()).toEqual([]);
    // What was changed here counts: without the link in the middle there is no circle.
    await s.unlink("b", "blocks", "c");
    expect(await refusal(s.link("c", "blocks", "a"))).toBeUndefined();
  });

  it("sends lists to a server that doesn't take single links", async () => {
    const s = await open({ a: { related: ["b"] }, b: {}, c: {} }, properties, {}, false);
    await s.link("a", "related", "c");
    expect((await s.queue()).map(({ command, links }) => [command.payload, links])).toMatchObject([[{ values: { related: ["b", "c"] } }, undefined]]);
  });
});

describe("a new item", () => {
  it.each(section)("is made and linked as “%s” by one command, with the project that the ID counts by, and shows at once", async (role) => {
    const s = await open({ me: { project: ["web"], status: "open" }, other: {} });
    const id = randomUUID();
    await linkNewItem(await s.item("me"), role, id, "Made here");
    const { twin } = LINK_ROLES[role];
    const queue = await s.queue();
    expect(queue.map(({ command }) => command.type)).toEqual(["row.create"]);
    expect(queue[0]!.command.payload).toMatchObject({ id, title: "Made here", values: { project: ["web"], [twin]: ["me"] } });
    expect(await s.groups("me")).toEqual({ [role]: [id] });
    expect((await s.page("me")).links!.find((group) => group.role === role)!.rows).toMatchObject([{ title: "Made here" }]);
    expect(await s.groups(id)).toEqual({ [twin]: ["me"] });
    // Linked on, before the first was sent: it goes after it.
    await s.link("other", "related", id);
    const [made, linked] = await s.queue();
    expect(linked!.command.dependsOn).toContain(made!.id);
  });

  it("goes after the last sub-item", async () => {
    const s = await open({ me: { children: ["x", "y"] }, x: {}, y: {}, z: {} });
    const id = randomUUID();
    await linkNewItem(await s.item("me"), "children", id, "Third");
    expect((await s.queue())[0]!.command.payload).toMatchObject({ after: "y" });
    expect((await s.groups("me")).children).toEqual(["x", "y", id]);
  });
});

describe("a duplicate", () => {
  it("is linked and given its status by one command, so that it is never closed without the link", async () => {
    const s = await open({ me: { status: "open" }, original: {} });
    await s.link("me", "duplicates", "original", "dropped");
    const queue = await s.queue();
    expect(queue.map(({ command }) => command.payload)).toMatchObject([{ id: "me", values: { duplicates: ["original"], status: "dropped" } }]);
    expect((await s.page("me")).rows[0]!.row.values).toMatchObject({ duplicates: ["original"], status: "dropped" });
  });

  it("of a new item gets its status only if that came into being", async () => {
    const s = await open({ me: { status: "open" } });
    await linkNewItem(await s.item("me"), "duplicates", randomUUID(), "Original", "done");
    const [made, closed] = await s.queue();
    expect([made!.command.type, closed!.command.payload]).toMatchObject(["row.create", { id: "me", values: { status: "done" } }]);
    expect(closed!.command.dependsOn).toContain(made!.id);
  });
});

describe("blocked items", () => {
  const rows: Rows = { a: { status: "open" }, b: { status: "open" }, waits: { status: "open", blockedBy: ["a", "hidden"] }, both: { blockedBy: ["a", "b"] }, closed: { status: "done", blockedBy: ["a"] }, last: { blockedBy: ["hidden"] } };

  it("carry the names of what they wait for, until that is done or no longer linked", async () => {
    const s = await open(rows);
    const before = await s.marks();
    expect(before).toMatchObject({ waits: ["a"], both: ["a", "b"] });
    // A blocker that wasn't sent holds nothing up and isn't told of.
    expect(before.last).toBeUndefined();
    await s.model.setCells(selection, "a", { status: "done" });
    expect(await s.marks()).toEqual({ both: ["b"] });
    await s.unlink("b", "blocks", "both");
    expect(await s.marks()).toEqual({});
  });

  it("are found from all rows, also when the view shows one of them", async () => {
    const s = await open(rows, properties, { filters: [{ propertyId: "title", operator: "contains", value: "waits" }] });
    expect((await s.view.read(0, 100))!.rows.map(({ row }) => row.id)).toEqual(["waits"]);
    expect(await s.marks()).toEqual({ waits: ["a"] });
  });

  it("can be filtered, and leave the view when the blocker is done, without a connection", async () => {
    const s = await open(rows, properties, { filters: [{ propertyId: BLOCKED_FILTER_ID, operator: "checked" }] });
    const shown = async () => (await s.view.read(0, 100))!.rows.map(({ row }) => row.id);
    const first = await shown();
    expect(first).toEqual(expect.arrayContaining(["waits", "both"]));
    expect(first).not.toContain("last");
    await s.model.setCells(selection, "a", { status: "done" });
    expect(await shown()).toEqual(["both"]);
  });
});

it("counts the rows that lose links when a kind goes, with what was changed here", async () => {
  const s = await open({ a: { related: ["b"] }, b: {}, c: {}, d: {} });
  const count = (...columns: string[]) => s.model.countLinkedRows(selection, columns);
  expect([await count("related"), await count("parent", "children")]).toEqual([2, 0]);
  await s.link("c", "related", "d");
  await s.unlink("a", "related", "b");
  await s.link("c", "parent", "a");
  expect([await count("related"), await count("parent", "children")]).toEqual([2, 2]);
});

it("tells what an edit of a relation cell adds and removes", () => {
  const several = property("r", "relation", "R", { databaseId: "x" });
  const one = property("r", "relation", "R", { databaseId: "x", single: true });
  expect(linkChange(several, ["a", "b"], ["b", "c"])).toEqual({ add: ["c"], remove: ["a"] });
  expect(linkChange(several, null, ["a"])).toEqual({ add: ["a"] });
  expect(linkChange(several, ["a"], null)).toEqual({ remove: ["a"] });
  expect(linkChange(several, ["a"], ["a"])).toBeUndefined();
  // Another entry in place of the one there is a new cell; taking it out isn't.
  expect(linkChange(one, ["a"], ["b"])).toBeUndefined();
  expect(linkChange(one, ["a"], null)).toEqual({ remove: ["a"] });
  expect(linkChange(property("p", "person"), ["a"], null)).toBeUndefined();
});

it("offers other rows in place of those linked already, which the server doesn't know of", () => {
  const found = (id: string) => ({ id, title: "Row " + id, icon: null, pageType: "document" as const });
  const here = Array.from({ length: 60 }, (_, i) => found(`${i}`));
  const source = { rows: here.map(searchableRow), former: new Map(), edited: new Set<string>(), complete: true } as never;
  const without = new Set(here.slice(0, 30).map(({ id }) => id));
  const answer = { rows: here.slice(0, 20), more: true, text: "row" } as never;
  const offered = [offeredRows(source, "row", [], undefined, without), offeredRows(source, "row", [], answer, without)];
  for (const { rows, more } of offered) expect([rows.map(({ id }) => id), more]).toEqual([here.slice(30, 50).map(({ id }) => id), true]);
});

it("an open table shows the mark and takes it away when only the blocker was edited", async () => {
  // Linked twice with the same item, as a parent is that waits for its sub-item.
  const { model } = await open({ a: { status: "open", blockedBy: ["c", "b"], children: ["c"] }, b: { status: "open" }, c: { status: "open" } });
  const view = model.openView(selection);
  const table = new Viewport(view);
  cleanups.push(async () => {
    table.close();
    view.close();
  });
  const marked = async () => {
    await table.settled();
    return [...table.getSnapshot().rows.values()].flatMap(({ row }) => (row.blockers ? [row.row.id] : []));
  };
  await vi.waitFor(async () => expect(await marked()).toEqual(["a"]));
  await model.setCells(selection, "c", { status: "done" });
  await vi.waitFor(async () => expect((await view.read(0, 10))!.rows.find(({ row }) => row.id === "a")!.blockers!.named).toHaveLength(1));
  for (const [status, expected] of [["done", []], ["open", ["a"]], ["dropped", []], ["open", ["a"]]] as const) {
    await model.setCells(selection, "b", { status });
    await vi.waitFor(async () => expect(await marked(), status).toEqual(expected));
  }
});
