// What this iPad knows of the rows that texts link to, and the rows "@" and a typed key find in its copies.
import { afterEach, expect, it, vi } from "vitest";
import { itemSearch, stillNamed } from "../../src/document/edit/items";
import { rowsNamed } from "../../src/database/model/linkedItems";
import type { RowFrame } from "../../src/database/model/types";
import type { MobileCatalogEntry } from "../../src/reuse/contracts";
import type { MobileDatabaseFrame } from "../../src/reuse/database";
import { markReset } from "../../src/sync/catalog";
import { nodeSql } from "../storage/node-driver";
import { device, fakeProjection, follow, opened, property, row, selection } from "./fixture";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

const tracker: MobileCatalogEntry = {
  type: "page",
  id: selection.databaseId,
  workspaceId: "space",
  parentId: null,
  title: "Tracker",
  icon: null,
  pageType: null,
  kind: "database",
  role: "full",
  position: 0,
  tree: null,
};
const open = { id: "open", name: "Open", color: "blue" as const, group: "todo" as const };
const done = { id: "done", name: "Done", color: "green" as const, group: "done" as const };
const schema: MobileDatabaseFrame = {
  type: "schema",
  databaseId: selection.databaseId,
  database: opened,
  role: "full",
  properties: [
    property("name", "title", "Name"),
    property("ref", "unique_id", "ID", { prefix: "TASK", numberBy: { relationPropertyId: "project", keyPropertyId: "key" } }),
    property("state", "status", "State", { options: [open, done] }),
  ],
};
function item(id: string, after: string | null, title: string, key: string, former?: string[]): RowFrame {
  const frame = row(id, after, { ref: Number(key.split("-")[1]), state: "open" });
  return { ...frame, row: { ...frame.row, title, keys: { ref: key } }, ...(former && { formerKeys: former }) } as RowFrame;
}
const frames = [
  schema,
  item("login", null, "Fix login", "WEB-12", ["APP-3"]),
  item("log", "login", "Login log is empty", "WEB-1"),
  item("cafe", "log", "Café menu", "WEB-2"),
];

async function setup(catalog: MobileCatalogEntry[] = [tracker]) {
  const server = fakeProjection(frames);
  const local = await device(server.transport, nodeSql, { catalog });
  cleanup.push(local.close);
  await follow(local.model);
  return { ...local, server };
}

it("knows the title, key, status and database of a row kept here, with what was changed on this iPad", async () => {
  const { model } = await setup();
  expect(Object.fromEntries((await model.readLinkedItems(["login", "elsewhere"]))!)).toEqual({
    login: { title: "Fix login", databaseId: "source", database: "Tracker", icon: null, pageType: "document", item: { key: "WEB-12", status: open } },
  });
  await model.setCells(selection, "login", { name: "Fix sign-in", state: "done" });
  expect((await model.readLinkedItems(["login"]))!.get("login")).toMatchObject({ title: "Fix sign-in", item: { key: "WEB-12", status: done } });
});

it("a row made here has a title and no key until the server gives it one", async () => {
  const { model } = await setup();
  const id = "11111111-1111-7111-8111-111111111111";
  await model.createRow(selection, { id, values: { name: "Written on the train" } } as never);
  const made = (await model.readLinkedItems([id]))!.get(id)!;
  expect(made.title).toBe("Written on the train");
  expect(made.item).toBeUndefined();
  expect(rowsNamed(await model.readRowNames(), "train", 6)).toEqual([id]);
});

it("finds rows by their keys, present ones before former and longer ones", async () => {
  const { model } = await setup();
  const found = async (text: string, longer?: number) => (await model.findKeyedItems(text, longer)).map(({ id, item }) => `${id} ${item?.key}`);
  expect(await found("web-12")).toEqual(["login WEB-12"]);
  expect(await found("APP-3")).toEqual(["login WEB-12"]);
  expect(await found("WEB-1")).toEqual(["log WEB-1"]);
  expect(await found("WEB-1", 5)).toEqual(["log WEB-1", "login WEB-12"]);
  expect(await found("WEB-99")).toEqual([]);
  expect(await found("login")).toEqual([]);
});

it("finds rows by words that begin a word of the title: the very title first, then the shorter ones", async () => {
  const { model } = await setup();
  const found = async (text: string, limit = 6) => rowsNamed(await model.readRowNames(), text, limit);
  expect(await found("log")).toEqual(["log", "login"]);
  expect(await found("login fix")).toEqual(["login"]);
  expect(await found("CAFE")).toEqual(["cafe"]);
  expect(await found("ogin")).toEqual([]);
  expect(await found("log", 1)).toEqual(["log"]);
  expect(await found("  ")).toEqual([]);
  expect(rowsNamed([{ id: "long", title: "Menu of the day" }, { id: "exact", title: " menu " }], "Menu", 6)).toEqual(["exact", "long"]);
});

it("knows nothing of a row whose database this account no longer sees, and nothing at all while access is read anew", async () => {
  const hidden = await setup([]);
  expect(await hidden.model.readLinkedItems(["login"])).toEqual(new Map());
  expect(await hidden.model.readRowNames()).toEqual([]);
  expect(await hidden.model.findKeyedItems("WEB-12")).toEqual([]);

  const { model, replica } = await setup();
  await replica.write((tx) => markReset(tx, "grants_changed"));
  expect(await model.readLinkedItems(["login"])).toBeUndefined();
  expect(await model.readRowNames()).toEqual([]);
  expect(await model.findKeyedItems("WEB-12")).toEqual([]);
});

it("searches for an @: what is named by its key first, then titles, read once, none twice", async () => {
  const { model } = await setup();
  const read = vi.spyOn(model, "readRowNames");
  const search = itemSearch(async () => model);
  const found = async (text: string) => (await search.named(text)).map(({ id }) => id);
  expect(await found("")).toEqual([]);
  expect(await found("lo")).toEqual(["log", "login"]);
  expect(await found("web-1")).toEqual(["log", "login"]);
  expect(await found("WEB-12")).toEqual(["login"]);
  expect(await search.named("menu")).toMatchObject([{ id: "cafe", title: "Café menu", database: "Tracker", item: { key: "WEB-2", status: open } }]);
  expect(read).toHaveBeenCalledTimes(1);
  expect((await search.keyed("WEB-1")).map(({ id }) => id)).toEqual(["log"]);
  const items = await search.named("web-1");
  expect(stillNamed(items, "WEB-12").map(({ id }) => id)).toEqual(["login"]);
  expect(stillNamed(items, "log is").map(({ id }) => id)).toEqual(["log"]);
});
