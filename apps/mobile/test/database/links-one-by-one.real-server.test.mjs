// Links against the real server, online and offline: an edit on the iPad of a cell that also links a row in the trash is
// sent and that link stays; a link somebody else made or took out meanwhile isn't lost without a word.
import { afterEach, describe, expect, it } from "vitest";
import { fixture, follow, ok } from "../sync/cell-edit-fixture.mjs";

const cleanup = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

async function world({ twoWay = true } = {}) {
  const f = await fixture(cleanup);
  const { browser, instance } = f;
  const workspaceId = await browser.personalWorkspace();
  const database = async (title) => ok(await browser.post("/api/databases", { workspaceId, parentId: null, title })).database.id;
  const [sprints, items] = [await database("Sprints"), await database("Items")];
  const column = async (body) => ok(await browser.post(`/api/databases/${items}/properties`, body)).property;
  const relation = await column({ name: "Sprint", type: "relation", config: { databaseId: sprints }, twoWay });
  const [sprint, twin] = [relation.id, relation.config.twinPropertyId];
  const add = async (db, title, values = {}) => ok(await browser.post(`/api/databases/${db}/rows`, { title, values })).row.id;
  const [a, b, c, d] = [await add(sprints, "A"), await add(sprints, "B"), await add(sprints, "C"), await add(sprints, "D")];
  const item = await add(items, "Item", { [sprint]: [a, b] });
  const cell = async (db, row, property) => ok(await browser.get(`/api/databases/${db}/rows/${row}`)).row.values[property] ?? null;
  const write = async (value) => ok(await browser.patch(`/api/databases/${items}/rows/${item}`, { values: { [sprint]: value } }));
  const trash = async (row) => ok(await browser.delete(`/api/pages/${row}`));
  const restore = async (row) => ok(await browser.post(`/api/pages/${row}/restore`));

  const { engine, model } = await f.open(await f.connect());
  const [ofItems, ofSprints] = [{ databaseId: items }, { databaseId: sprints }];
  const sync = async () => {
    expect(await engine.sync()).toEqual({ phase: "idle" });
    for (const selection of [ofItems, ofSprints]) await model.refresh(selection);
  };
  expect(await engine.sync()).toEqual({ phase: "idle" });
  await follow(model, ofItems, ofSprints);
  const choose = (value) => model.setCells(ofItems, item, { [sprint]: value }, { checkAdvancedChoices: true });
  const local = async () => {
    const view = model.openView(ofItems);
    try {
      return (await view.readRowWindow(item)).rows[0].row.values[sprint] ?? null;
    } finally {
      view.close();
    }
  };
  const offline = async (run) => {
    instance.setOffline(true);
    try {
      return await run();
    } finally {
      instance.setOffline(false);
    }
  };
  const notSent = async () => (await engine.readNotSent()).map(({ reason }) => reason);
  const stored = () => cell(items, item, sprint);
  return { f, engine, a, b, c, d, item, sprints, twin, cell, write, trash, restore, sync, choose, local, offline, notSent, stored };
}

for (const twoWay of [true, false]) {
  describe(twoWay ? "a relation with another side" : "a relation with one side", () => {
    it("sends an edit of a cell that links a row in the trash, online and offline, and keeps that link", async () => {
      const w = await world({ twoWay });
      await w.trash(w.b);
      await w.sync();
      expect(await w.local()).toEqual([w.a]);
      await w.choose([w.a, w.c]);
      await w.sync();
      expect(await w.notSent()).toEqual([]);
      expect(await w.stored()).toEqual([w.a, w.c]);
      await w.offline(() => w.choose([w.c, w.d]));
      await w.sync();
      expect(await w.notSent()).toEqual([]);
      expect(await w.stored()).toEqual([w.c, w.d]);
      await w.restore(w.b);
      expect((await w.stored()).toSorted()).toEqual([w.b, w.c, w.d].toSorted());
      if (twoWay) expect(await w.cell(w.sprints, w.b, w.twin)).toEqual([w.item]);
      // What is back is on the iPad again too, and can be edited there.
      await w.sync();
      await w.choose([w.b]);
      await w.sync();
      expect([await w.notSent(), await w.stored()]).toEqual([[], [w.b]]);
    }, 90_000);

    it("sends an edit made offline before the row went to the trash", async () => {
      const w = await world({ twoWay });
      await w.offline(async () => {
        await w.choose([w.a, w.b, w.c]);
        await w.trash(w.b);
      });
      await w.sync();
      expect([await w.notSent(), await w.stored()]).toEqual([[], [w.a, w.c]]);
      // From the iPad's own receipt, whose signature is of the cell with that row.
      await w.restore(w.b);
      await w.sync();
      await w.choose([w.a, w.b]);
      expect(await w.engine.sync()).toEqual({ phase: "idle" });
      await w.offline(async () => {
        await w.choose([w.a, w.b, w.d]);
        await w.trash(w.a);
      });
      await w.sync();
      expect([await w.notSent(), await w.stored()]).toEqual([[], [w.b, w.d]]);
      await w.restore(w.a);
      expect(await w.stored()).toEqual([w.a, w.b, w.d]);
    }, 90_000);

    it("two at the same moment: the iPad's edit is shown as not sent, and no link is lost without a word", async () => {
      const w = await world({ twoWay });
      await w.offline(async () => {
        await w.choose([w.a, w.b, w.c]);
        await w.write({ add: [w.d] });
      });
      await w.sync();
      expect([await w.notSent(), await w.stored()]).toEqual([["conflicted"], [w.a, w.b, w.d]]);
    }, 90_000);

    it("the web's write lands between the iPad's check and its write", async () => {
      const w = await world({ twoWay });
      await w.offline(() => w.choose([w.a, w.b, w.c]));
      w.f.beforeSend(() => w.write({ add: [w.d] }));
      await w.sync();
      expect([await w.notSent(), await w.stored()]).toEqual([["conflicted"], [w.a, w.b, w.d]]);
    }, 90_000);

    it("a row that came back from the trash meanwhile isn't dropped by a list without it", async () => {
      const w = await world({ twoWay });
      await w.trash(w.b);
      await w.sync();
      await w.offline(async () => {
        await w.choose([w.a, w.c]);
        await w.restore(w.b);
      });
      await w.sync();
      expect([await w.notSent(), await w.stored()]).toEqual([["conflicted"], [w.a, w.b]]);
    }, 90_000);
  });
}
