// Many rows changed on the iPad by somebody who has one project of a tracker: what they may change, what waits for a share that
// ended meanwhile, and what is said of a row that went to another project.
import { expect, it, vi } from "vitest";
import { collectDatabaseFailures } from "../../src/database/notSent";
import { tIn } from "../../src/reuse/i18n";
import { indexCatalog } from "../../src/sidebar/model";
import { describeNotSent } from "../../src/sidebar/notSent";
import { readSidebarSnapshot } from "../../src/sync/view";
import { locked, places, sharedProject } from "./shared-project-server.mjs";

vi.mock("expo-crypto", () => ({ getRandomValues: (bytes) => globalThis.crypto.getRandomValues(bytes) }));

async function setup(as = "E", prepare = () => undefined) {
  const f = await sharedProject();
  const { page, column, app } = f;
  prepare(f);
  const items = { databaseId: page.items };
  const e = await f.ipad(as);
  await e.open(items);
  await e.connected([items]);
  const estimate = (id) => JSON.parse(app.db.$client.prepare("SELECT props FROM pages WHERE id = ?").get(id).props)[column.estimate] ?? null;
  return {
    ...f, e, items, estimate,
    give: (ids, value) => e.model.setManyCells(items, ids, { [column.estimate]: value }),
    shown: async (id) => (await e.window(items))?.rows.find(({ row }) => row.id === id)?.row.values[column.estimate] ?? null,
    async said() {
      const held = await e.engine.readNotSent();
      const details = await collectDatabaseFailures(e.model, held);
      const catalog = indexCatalog((await readSidebarSnapshot(e.replica)).tree);
      return held.map((record) => describeNotSent(details.get(record.command.id) ?? record, catalog, (key, values) => tIn("en", key, values), { locale: "en", dateOrder: "dmy" }));
    },
  };
}

it("waits as a whole for the project whose share ended, and goes out once it is back", async () => {
  const f = await setup();
  const { page, e } = f;
  const before = [page.inA, page.plain].map(f.estimate);
  e.setOffline(true);
  expect(await f.give([page.inA, page.plain], 21)).toMatchObject({ rows: 2 });
  f.unshare("E", page.a);
  e.setOffline(false);
  e.requests.length = 0;
  await e.connected([f.items]);
  expect([page.inA, page.plain].map(f.estimate)).toEqual(before);
  expect(e.requests.filter((url) => url.includes("/commands"))).toEqual([]);
  expect(await e.unsent()).toEqual(locked);
  // Of the rows, their ids are all that is left here, in the change that waits.
  expect(Object.keys(await places(e, ["Item of A", "Plain item"]))).toEqual([]);

  f.share("E", page.a, "editor");
  await e.connected([f.items]);
  expect([page.inA, page.plain].map(f.estimate)).toEqual([21, 21]);
  expect(await e.unsent()).toEqual({ ...locked, locked: false });
});

it("goes out for the rows that are left, and says nothing of the one that went to another project but that it is gone", async () => {
  const f = await setup();
  const { page, e } = f;
  const before = f.estimate(page.inA);
  e.setOffline(true);
  await f.give([page.inA, page.plain], 21);
  await f.move(page.inA, page.b);
  e.setOffline(false);
  await e.connected([f.items]);
  expect([f.estimate(page.inA), f.estimate(page.plain)]).toEqual([before, 21]);
  expect(await f.shown(page.plain)).toBe(21);
  const [said, ...others] = await f.said();
  expect(others).toEqual([]);
  expect(said.message).toBe(["1 row was left as it was:", "", "No longer here, or no longer open to you", "1 row"].join("\n"));
  expect(JSON.stringify(said)).not.toContain("Item of A");
  expect(await places(e, ["Item of A"])).toEqual({});
});

it("is for the rows somebody may change, and refused on the iPad for somebody who only reads", async () => {
  const f = await setup();
  const { page, column } = f;
  const t = await f.ipad("T");
  await t.open(f.items);
  await t.connected([f.items]);
  // They read all items and edit those of project A.
  t.setOffline(true);
  expect(await t.model.setManyCells(f.items, [page.inA, page.inB, page.plain], { [column.estimate]: 34 })).toMatchObject({ rows: 2 });
  const v = await f.ipad("V");
  await v.open(f.items);
  await v.connected([f.items]);
  await expect(v.model.setManyCells(f.items, [page.inA], { [column.estimate]: 34 })).rejects.toMatchObject({ label: "mobileDatabase.readOnly" });
  t.setOffline(false);
  await t.connected([f.items]);
  expect([page.inA, page.inB, page.plain].map(f.estimate)).toEqual([34, expect.anything(), 34]);
  expect(f.estimate(page.inB)).not.toBe(34);
});

/** Who loses the right to edit project A and goes on reading it, and what they have beside it. */
const readers = [
  ["somebody with this project", "E", () => undefined],
  ["somebody who reads the whole tracker", "T", () => undefined],
  ["a member of the space who may only read there", "H", (f) => {
    f.app.db.$client.prepare("INSERT INTO workspace_members (workspace_id, user_id, role) VALUES (?, ?, 'viewer')").run(f.workspaceId, f.ids.H);
    f.app.db.$client.prepare("DELETE FROM page_group_permissions WHERE page_id = ?").run(f.page.a);
    f.share("H", f.page.a, "editor");
  }],
];
it.each(readers)("waits as a whole for %s who may only read the project from now on, and goes out by itself once they may edit it again", async (_who, as, prepare) => {
  const f = await setup(as, prepare);
  const { page, e } = f;
  const before = [page.inA, page.plain].map(f.estimate);
  const role = (name) => {
    f.unshare(as, page.a);
    f.share(as, page.a, name);
  };
  e.setOffline(true);
  await f.give([page.inA, page.plain], 21);
  role("viewer");
  e.setOffline(false);
  e.requests.length = 0;
  // Nobody opens the tracker, neither now nor later.
  await e.connected();
  expect(await e.unsent()).toEqual(locked);
  expect(e.requests.filter((url) => url.includes("/commands"))).toEqual([]);
  expect([page.inA, page.plain].map(f.estimate)).toEqual(before);
  await expect(f.give([page.inA, page.plain], 34)).rejects.toThrow();

  role("editor");
  await e.connected();
  await e.connected();
  expect([page.inA, page.plain].map(f.estimate)).toEqual([21, 21]);
  expect(await e.unsent()).toEqual({ ...locked, locked: false });
});

it("goes out for the project that is left when another one ends, and only counts the rows of that one", async () => {
  const f = await setup("E", ({ share, page }) => share("E", page.b, "editor"));
  const { page, e } = f;
  const before = f.estimate(page.inB);
  e.setOffline(true);
  expect(await f.give([page.inA, page.inB], 21)).toMatchObject({ rows: 2 });
  f.unshare("E", page.b);
  e.setOffline(false);
  await e.connected();
  await e.connected();
  expect([page.inA, page.inB].map(f.estimate)).toEqual([21, before]);
  const [said, ...others] = await f.said();
  expect(others).toEqual([]);
  expect(said.message).toBe(["1 row was left as it was:", "", "No longer here, or no longer open to you", "1 row"].join("\n"));
  expect(JSON.stringify(said)).not.toContain("HIDDEN");
});

it("follows the role of an item that is shared on its own", async () => {
  const f = await setup("T", ({ share, page }) => share("T", page.inB, "editor"));
  const { page, e } = f;
  const before = f.estimate(page.inB);
  e.setOffline(true);
  expect(await f.give([page.inB], 21)).toMatchObject({ rows: 1 });
  const role = (name) => {
    f.unshare("T", page.inB);
    f.share("T", page.inB, name);
  };
  role("viewer");
  e.setOffline(false);
  // The list of pages says it first, while the copy of the tracker is still the one from before.
  await e.engine.sync();
  await expect(f.give([page.inB], 34)).rejects.toMatchObject({ label: "mobileDatabase.readOnly" });
  await e.connected();
  expect(await e.unsent()).toEqual(locked);
  expect(f.estimate(page.inB)).toBe(before);
  role("editor");
  await e.connected();
  await e.connected();
  expect(f.estimate(page.inB)).toBe(21);
  expect(await e.unsent()).toEqual({ ...locked, locked: false });
});
