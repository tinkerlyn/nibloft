import { afterEach, expect, it, vi } from "vitest";
import { inviteUser } from "../../../server/test/helpers.ts";
import { fixture, ok } from "../sync/cell-edit-fixture.mjs";

const cleanup = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

/** What the database page is told about the kept copy, as it changes. */
function watch(model, selection) {
  const seen = { copy: undefined };
  cleanup.push(model.observeCopy(selection, (copy) => (seen.copy = copy)));
  return seen;
}

const tooLarge = { details: { status: 413, serverCode: "database_projection_too_large" } };

it("says that a copy stands still once its database outgrew the download limit, still takes edits, and recovers", async () => {
  const { browser, connect, open, requests } = await fixture(cleanup);
  const workspaceId = await browser.personalWorkspace();
  const { database } = ok(await browser.post("/api/databases", { workspaceId, parentId: null, title: "Tracker" }));
  const path = "/api/databases/" + database.id;
  const column = async (name) => ok(await browser.post(path + "/properties", { type: "text", name })).property.id;
  const note = await column("Note");
  const mine = await column("Mine");
  const long = [];
  for (let i = 0; i < 10; i++) long.push(await column("Long " + i));
  const { row } = ok(await browser.post(path + "/rows", { title: "Kept", values: { [note]: "first" } }));
  const parent = { databaseId: database.id };
  const single = { ...parent, rowId: row.id };
  const signed = await connect();
  const first = await open(signed);
  const load = (model, selection) => model.loadForViewing(selection, new AbortController(), () => true);
  expect(await first.engine.sync()).toEqual({ phase: "idle" });
  const copy = watch(first.model, parent);
  const before = Date.now();
  expect(await load(first.model, parent)).toBe("current");
  await vi.waitFor(() => expect(copy.copy?.asOf).toBeGreaterThanOrEqual(before));
  const asOf = copy.copy.asOf;
  expect(copy.copy.stopped).toBeUndefined();

  // Ten texts of 20,000 characters on each of 45 rows are more than the 8 MB a copy may have.
  const values = Object.fromEntries(long.map((id) => [id, "x".repeat(20_000)]));
  const big = [];
  for (let i = 0; i < 45; i++) big.push(ok(await browser.post(path + "/rows", { title: "Big " + i, values })).row.id);
  ok(await browser.patch(path + "/rows/" + row.id, { values: { [note]: "changed on the server" } }));
  expect(await first.engine.sync()).toEqual({ phase: "idle" });
  await expect(load(first.model, parent)).rejects.toMatchObject(tooLarge);
  await vi.waitFor(() => expect(copy.copy).toEqual({ asOf, stopped: "too_large" }));

  // The old copy stays as it was. The row's own copy still loads, and is the current one.
  const grid = first.model.openView(parent);
  const page = first.model.openView(parent, { rowPageId: row.id });
  cleanup.push(() => grid.close(), () => page.close());
  expect((await grid.read()).rows.map(({ row }) => row.title)).toEqual(["Kept"]);
  expect((await grid.read()).rows[0].row.values[note]).toBe("first");
  expect(await load(first.model, single)).toBe("current");
  expect((await page.readRowWindow(row.id)).rows[0].row.values[note]).toBe("changed on the server");
  const own = watch(first.model, single);
  await vi.waitFor(() => expect(own.copy?.asOf).toBeGreaterThan(asOf));
  expect(own.copy.stopped).toBeUndefined();
  expect(copy.copy.stopped).toBe("too_large");

  // An edit made while the copy stands still arrives, and stays on screen.
  await first.model.setCells(parent, row.id, { [mine]: "from the iPad" });
  expect(await first.engine.sync()).toEqual({ phase: "idle" });
  expect(await first.engine.readNotSent()).toEqual([]);
  expect(ok(await browser.get(path + "/rows/" + row.id)).row.values[mine]).toBe("from the iPad");
  const asked = requests.filter(({ status }) => status === 413).length;
  await first.model.refreshFollowed();
  // The account's own loop asks again for the database with the settled edit, and is refused the same way.
  expect(requests.filter(({ status }) => status === 413).length).toBeGreaterThan(asked);
  expect((await grid.read()).rows[0].row.values[mine]).toBe("from the iPad");
  expect(copy.copy).toEqual({ asOf, stopped: "too_large" });
  // A change over a value that someone else changed since the copy's day is a conflict, as always.
  await first.model.setCells(parent, row.id, { [note]: "over an old value" });
  expect(await first.engine.sync()).toEqual({ phase: "idle" });
  expect((await first.engine.readNotSent()).map(({ reason }) => reason)).toEqual(["conflicted"]);
  expect(ok(await browser.get(path + "/rows/" + row.id)).row.values[note]).toBe("changed on the server");

  // It is still said after a restart, before anything is asked.
  await first.replica.close();
  const next = await open(signed);
  const again = watch(next.model, parent);
  await vi.waitFor(() => expect(again.copy).toEqual({ asOf, stopped: "too_large" }));
  expect(await next.engine.sync()).toEqual({ phase: "idle" });
  await expect(load(next.model, parent)).rejects.toMatchObject(tooLarge);
  expect(again.copy).toEqual({ asOf, stopped: "too_large" });

  // Once the database fits again, the next request brings it up to date.
  ok(await browser.post(path + "/rows/delete", { ids: big }));
  expect(await next.engine.sync()).toEqual({ phase: "idle" });
  expect(await load(next.model, parent)).toBe("current");
  await vi.waitFor(() => expect(again.copy?.stopped).toBeUndefined());
  expect(again.copy.asOf).toBeGreaterThan(asOf);
}, 120_000);

it.each(["withdrawn", "trashed"])("removes the copy, and says nothing about its date, when the database is %s", async (how) => {
  const { browser, connect, open, instance } = await fixture(cleanup);
  const member = await inviteUser(instance.app, browser, { name: "Reader", email: "reader@example.test", password: "reader-password" });
  const workspaceId = await browser.personalWorkspace();
  const { database } = ok(await browser.post("/api/databases", { workspaceId, parentId: null, title: "Accounts" }));
  ok(await browser.put("/api/pages/" + database.id + "/shares", { userId: await member.id(), role: "editor" }));
  ok(await browser.post("/api/databases/" + database.id + "/rows", { title: "October invoice" }));
  const parent = { databaseId: database.id };
  const { engine, model, replica } = await open(await connect(member.cookie));
  expect(await engine.sync()).toEqual({ phase: "idle" });
  const copy = watch(model, parent);
  expect(await model.loadForViewing(parent, new AbortController(), () => true)).toBe("current");
  await vi.waitFor(() => expect(copy.copy?.asOf).toBeDefined());
  if (how === "withdrawn") ok(await browser.delete("/api/pages/" + database.id + "/shares/" + (await member.id())));
  else ok(await browser.delete("/api/pages/" + database.id));
  // Asked before the catalog has said anything: the server refuses, and the copy goes.
  await expect(model.refresh(parent)).resolves.toBe("unavailable");
  await vi.waitFor(() => expect(copy.copy).toBeUndefined());
  expect(await replica.read("SELECT * FROM database_copy_state")).toEqual([]);
}, 60_000);
