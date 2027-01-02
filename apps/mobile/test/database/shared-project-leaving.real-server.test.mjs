// What is left on the iPad of somebody who had a project of a tracker and doesn't any more, or from whose project an item went.
import { readFileSync } from "node:fs";
import { expect, it, vi } from "vitest";
import { queueDiscussion } from "../../src/discussion/model";
import { searchReplica } from "../../src/search/query";
import { upload } from "../sync/cell-edit-fixture.mjs";
import { runtime } from "./page-files-fixture.mjs";
import { ok } from "./presentation-server.mjs";
import { places, sharedProject } from "./shared-project-server.mjs";

vi.mock("expo-crypto", () => ({ getRandomValues: (bytes) => globalThis.crypto.getRandomValues(bytes) }));
const surfaces = JSON.parse(readFileSync(new URL("../fixtures/page-types/surfaces.json", import.meta.url), "utf8"));
const stroke = surfaces.notebook.fullLastPage.items.find(({ type }) => type === "stroke").payload.data;
/** These say which page was kept or looked at, by its id, and nothing of it. */
const idsOnly = ["download_pins", "personal_comment_pages", "database_selections", "ink_sources", "document_row_sources", "download_visits"];

/** Two pages of their own, one that links to this item and one that the item links to if they may edit it, with what the iPad keeps of both. */
async function linkOwnPages({ client }, device, as, item, edits = true) {
  const own = client[as];
  const space = await own.personalWorkspace();
  const [links, linked] = [await own.createPage(space, "Links to it"), await own.createPage(space, "Linked from it")];
  ok(await own.post(`/api/pages/${links}/page-links`, { pageId: item }));
  if (edits) ok(await own.post(`/api/pages/${item}/page-links`, { pageId: linked }));
  ok(await client.O.post(`/api/pages/${item}/web-links`, { url: "https://address.invalid/" }));
  await device.connected();
  for (const id of [links, linked, item]) await device.askLinks(id);
  const kept = async () => (await device.replica.read("SELECT page_id FROM page_link_lists")).map(({ page_id: id }) => id).sort();
  expect(await kept()).toEqual([links, linked, item].sort());
  return kept;
}

async function setup() {
  const f = await sharedProject();
  const { page, client } = f;
  await f.write(page.inA, "Words in the item");
  await f.write(page.plain, "Words in the other item");
  await f.write(page.below, "Words below the item");
  ok(await client.O.post(`/api/pages/${page.inA}/comments`, { body: "Said about the item" }));
  await upload(client.O, page.inA, "sketch.txt");
  const book = await f.notebook("Drawn in A", stroke);
  const e = await f.ipad("E");
  const items = { databaseId: page.items };
  const reports = { databaseId: page.reports };
  const project = { databaseId: page.projects, rowId: page.a };
  for (const selection of [items, project, reports]) await e.open(selection);
  for (const id of [page.inA, page.plain, page.below, book.id]) await e.keep(id);
  for (const id of [page.inA, page.plain]) await e.engine.refreshDiscussion(id);
  const files = runtime({ ...e, credentials: { client: e.connection, identity: e.identity } }, { online: true, later: 0 });
  await files.page.refresh({ selection: items, rowId: page.inA, rowTitle: "Item of A" });
  const keptLinks = await linkOwnPages(f, e, "E", page.inA);
  return { ...f, e, items, reports, project, book, keptLinks };
}

it("leaves nothing of a project on the iPad once its share is gone", async () => {
  const f = await setup();
  const { page, e, book } = f;
  const texts = ["Item of A", "Plain item", "Item shared alone", "Project A", "Below", "Words in the", "Words below", "Said about", "Drawn in A", "sketch.txt", "address.invalid"];
  const ids = [page.a, page.inA, page.plain, page.below, page.moved, page.alone, book.id, book.stroke];
  const before = await places(e, [...texts, ...ids]);
  expect([...new Set(Object.values(before).flat())].sort()).toEqual([...texts, ...ids].sort());
  for (const place of ["sync_frames", "database_frames", "download_pages", "personal_comment_threads", "surface_ink_items", "replica_search_entries", "database_row_keys", "page_link_lists"]) expect(Object.keys(before)).toContain(place);
  expect((await searchReplica(e.replica, "words")).length).toBeGreaterThan(0);

  f.unshare("E", page.a);
  // No view of the tracker is open: nobody asks for its copy again.
  await e.connected();
  const closed = await places(e, [...texts, ...ids]);
  expect(Object.keys(closed).filter((place) => !idsOnly.includes(place))).toEqual([]);
  expect(Object.values(closed).flat().filter((text) => texts.includes(text))).toEqual([]);
  expect(await searchReplica(e.replica, "words")).toEqual([]);
  expect(await searchReplica(e.replica, "item")).toEqual([]);

  await e.connected([f.items, f.project, f.reports]);
  expect(Object.keys(await places(e, [...texts, ...ids])).filter((place) => !idsOnly.includes(place))).toEqual([]);
  // The other project is there, and the database that was shared as a whole.
  expect((await e.window(f.items)).info.projects).toMatchObject([{ id: page.empty, title: "Empty project" }]);
  expect((await e.window(f.items)).rows).toEqual([]);
  expect((await e.window(f.reports)).rows.map(({ row }) => row.title)).toEqual(["Report", "Report about nothing"]);
});

it("leaves nothing of the tracker once the last of its projects is gone", async () => {
  const f = await setup();
  const { page, e } = f;
  for (const id of [page.a, page.empty]) f.unshare("E", id);
  await e.connected();
  const left = await places(e, [page.items, page.inA, page.plain, page.below, "Items", "Words", "Said about", "Plain item"]);
  // The reports have a column with items.
  expect(Object.keys(left).filter((place) => !idsOnly.includes(place) && !["database_frames", "search_pages", "replica_search"].includes(place))).toEqual([]);
  await e.connected([f.items, f.reports]);
  expect(await places(e, ["Plain item", "Item of A", "Words", "Said about"])).toEqual({});
  expect(await e.window(f.items)).toBeUndefined();
});

it("takes one item that went to another project, with its subpage, and nothing else", async () => {
  const f = await setup();
  const { page, e } = f;
  const gone = ["Item of A", "Below", "Words in the item", "Words below", "Said about", "sketch.txt", "address.invalid", page.below];
  expect([...new Set(Object.values(await places(e, gone)).flat())].sort()).toEqual([...gone].sort());
  const copies = () => e.replica.read("SELECT key, registration, fence, session FROM database_selections WHERE row_scope IS NULL ORDER BY key");
  const before = await copies();
  const kept = async () => (await e.replica.read("SELECT page_id, version FROM download_pages WHERE page_id = ?", [page.plain]))[0];
  const text = await kept();
  e.requests.length = 0;
  await f.move(page.inA, page.b);
  await e.connected([f.items, f.reports]);
  const left = await places(e, gone);
  expect(Object.keys(left).filter((place) => !idsOnly.includes(place))).toEqual([]);
  expect((await e.window(f.items)).rows.map(({ row }) => row.title).sort()).toEqual(["Drawn in A", "Item moved to A", "Item shared alone", "Plain item"]);
  // The copies go on from where they were, and the other item's text wasn't asked for again.
  expect(await copies()).toEqual(before);
  expect(await kept()).toEqual(text);
  expect(e.requests.filter((url) => url.includes("/databases/") && !url.includes("/changes"))).toEqual([]);
});

it("leaves no comments and links of an item that left the project while the tracker wasn't on the iPad", async () => {
  const f = await sharedProject();
  const { page, client, ids } = f;
  const items = { databaseId: page.items };
  ok(await client.O.post(`/api/pages/${page.inA}/comments`, { body: "Said about the item" }));
  const e = await f.ipad("E");
  await e.open(items);
  await e.engine.refreshDiscussion(page.inA);
  await queueDiscussion(e.engine, page.inA, "", "Account E", { type: "comment.create", body: "Answered from here" }, ids.E);
  await linkOwnPages(f, e, "E", page.inA);
  const said = ["Said about the item", "Answered from here", "Item of A", "address.invalid"];
  expect([...new Set(Object.values(await places(e, said)).flat())].sort()).toEqual([...said].sort());
  // Closed, and its copy given up. What was read stays readable until a new copy says more.
  await e.model.unfollow(items);
  await f.move(page.inA, page.b);
  await e.open(items);
  expect(await places(e, said)).toEqual({});
  await e.connected();
  expect(await places(e, said)).toEqual({});
});

/** How somebody had the whole tracker, and has project A alone now. */
const wholes = [
  ["the tracker is no longer shared as a whole", "T", () => undefined, async (f) => {
    for (const id of [f.page.items, f.page.projects]) f.unshare("T", id);
  }],
  ["they are taken out of the space", "E", (f) => {
    f.unshare("E", f.page.empty);
    f.app.db.$client.prepare("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'editor')").run(f.workspaceId, f.ids.E);
  }, async (f) => ok(await f.client.O.request("DELETE", `/api/workspaces/${f.workspaceId}/members/${f.ids.E}`))],
];
it.each(wholes)("leaves nothing of the other projects once %s", async (_how, as, prepare, end) => {
  const f = await sharedProject();
  const { page, client } = f;
  await prepare(f);
  await f.write(page.inB, "Words in the other project");
  ok(await client.O.post(`/api/pages/${page.inB}/comments`, { body: "Said in the other project" }));
  const t = await f.ipad(as);
  await t.open({ databaseId: page.projects });
  await t.open({ databaseId: page.items });
  await t.keep(page.inB);
  await t.engine.refreshDiscussion(page.inB);
  const keptLinks = await linkOwnPages(f, t, as, page.inB, as === "E");
  const texts = ["HIDDEN item of B", "Words in the other", "Said in the other", "address.invalid"];
  expect([...new Set(Object.values(await places(t, texts)).flat())].sort()).toEqual([...texts].sort());
  await end(f);
  // Nobody opens the tracker.
  await t.connected();
  expect(await keptLinks()).toEqual([]);
  expect(await places(t, texts)).toEqual({});
  await t.connected([{ databaseId: page.items }]);
  expect(await places(t, texts)).toEqual({});
  expect((await t.window({ databaseId: page.items })).rows).toHaveLength(4);
});

