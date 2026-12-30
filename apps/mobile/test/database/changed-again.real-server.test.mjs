// Somebody else is faster, twice: a column changed once more while the iPad's own change waits for a decision, and a view's
// setting saved in the browser while the sheet for it is open on the iPad. Both can always be settled either way.
import { afterEach, expect, it } from "vitest";
import { describeNotSent } from "../../src/sidebar/notSent";
import { viewField } from "../../src/database/view-config/command";
import { tIn } from "../../src/reuse/i18n";
import { inviteUser } from "../../../server/test/helpers.ts";
import { fixture, follow, ok } from "../sync/cell-edit-fixture.mjs";

const cleanup = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});
const t = (key, params) => tIn("en", key, params);

async function world() {
  const f = await fixture(cleanup);
  const { browser } = f;
  const { database } = ok(await browser.post("/api/databases", { workspaceId: await browser.personalWorkspace(), parentId: null, title: "Tasks" }));
  const db = "/api/databases/" + database.id;
  const column = async (type, name, config) => ok(await browser.post(db + "/properties", { type, name, config })).property;
  const options = ["a", "b"].map((id) => ({ id, name: id.toUpperCase(), color: "gray" }));
  const stage = await column("select", "Stage", { options });
  const amount = await column("number", "Amount");
  const selection = { databaseId: database.id };
  const { engine, model, replica } = await f.open(await f.connect());
  const sync = async () => expect(await engine.sync()).toEqual({ phase: "idle" });
  await sync();
  await follow(model, selection);
  const viewId = database.views[0].id;
  return {
    f,
    browser,
    db,
    stage,
    amount,
    options,
    selection,
    engine,
    model,
    sync,
    viewId,
    offline: () => f.instance.setOffline(true),
    online: async () => {
      f.instance.setOffline(false);
      await sync();
    },
    refresh: async () => expect(await model.refresh(selection)).toBe("current"),
    read: async (id) => (await model.readColumns(selection)).properties.find((property) => property.id === id),
    stored: async (id) => ok(await browser.get(db)).database.properties.find((property) => property.id === id),
    inBrowser: async (id, patch) => ok(await browser.patch(`${db}/properties/${id}`, patch)),
    /** "Changes not sent" as the page shows it. */
    page: async () => {
      const pages = new Map(
        (await replica.read("SELECT frame FROM sync_frames WHERE key LIKE 'page:%'")).map(({ frame }) => [JSON.parse(frame).id, JSON.parse(frame)]),
      );
      return (await engine.readNotSent()).map((record) => ({ record, shown: describeNotSent(record, { pages, spaces: new Map(), siblings: new Map() }, t) }));
    },
    view: async () => {
      const handle = model.openView(selection, { viewId });
      try {
        return (await handle.read()).info.view;
      } finally {
        handle.close();
      }
    },
    saved: async () => ok(await browser.get(db)).database.views.find(({ id }) => id === viewId),
    saveInBrowser: async (patch) => ok(await browser.patch(`${db}/views/${viewId}`, patch)),
    waiting: async () => replica.read("SELECT id FROM sync_outbox WHERE state IN ('queued', 'sent')"),
  };
}

/** Mine renames A offline, the browser adds C meanwhile: a conflict. Then the browser is there once more. */
async function changedTwice(again) {
  const w = await world();
  w.offline();
  await w.model.changeProperty(w.selection, {
    kind: "update",
    expected: await w.read(w.stage.id),
    config: { options: [{ ...w.options[0], name: "Mine" }, w.options[1]] },
  });
  w.f.instance.setOffline(false);
  const c = { id: "c", name: "C", color: "blue" };
  await w.inBrowser(w.stage.id, { config: { options: [...w.options, c] } });
  await w.sync();
  const [held] = await w.page();
  expect(held.shown).toMatchObject({ canRetry: true, message: t("mobileProperty.conflict") });
  expect(held.shown.current).toContain("A, B, C");
  await again(w, [...w.options, c]);
  return { w, held };
}

it("replaces a column that changed once more, after showing how it is now", async () => {
  const { w, held } = await changedTwice((w, options) => w.inBrowser(w.stage.id, { config: { options: [...options, { id: "d", name: "D", color: "red" }] } }));
  // The person saw A, B, C: nothing is replaced yet, and the page shows the newer version from now on.
  await expect(w.model.replacePropertyFailure(held.record)).rejects.toMatchObject({ label: "mobileProperty.changedAgain" });
  const [now] = await w.page();
  expect(now.shown).toMatchObject({ canRetry: true });
  expect(now.shown.current).toContain("A, B, C, D");
  // Another time: it can be asked as often as somebody is faster.
  await w.inBrowser(w.stage.id, { name: "Phase" });
  const error = await w.model.replacePropertyFailure(now.record).catch((error) => error);
  expect(error.record.values.property.current).toMatchObject({ name: "Phase" });
  await w.model.replacePropertyFailure(error.record);
  await w.sync();
  expect(await w.page()).toEqual([]);
  expect(await w.stored(w.stage.id)).toMatchObject({ name: "Phase", config: { options: [{ name: "Mine" }, { name: "B" }, { name: "C" }, { name: "D" }] } });
}, 60_000);

it("says that the column is gone when it was deleted before the choice", async () => {
  const { w, held } = await changedTwice(async (w) => ok(await w.browser.delete(`${w.db}/properties/${w.stage.id}`)));
  await expect(w.model.replacePropertyFailure(held.record)).rejects.toMatchObject({ label: "mobileProperty.deleted" });
  const [now] = await w.page();
  expect(now.shown).toMatchObject({ canRetry: false, message: t("mobileProperty.deleted") });
  expect(await w.engine.discardNotSent(now.record.command.id)).toBe(true);
}, 60_000);

// The iPad forgets what it knew of a space it lost, also the column as it was before my change: what somebody else added
// can't be told from what I took away.
it("keeps an option somebody else added, and the items that have it, when access was lost and given back before the choice", async () => {
  const f = await fixture(cleanup);
  const { browser } = f;
  const member = await inviteUser(f.instance.app, browser, { name: "Member", email: "member@example.test", password: "member-password" });
  const workspaceId = ok(await browser.post("/api/workspaces", { name: "Team" })).workspace.id;
  const members = `/api/workspaces/${workspaceId}/members`;
  const userId = await member.id();
  ok(await browser.put(members, { userId, role: "editor" }));
  const { database } = ok(await browser.post("/api/databases", { workspaceId, parentId: null, title: "Tasks" }));
  const db = "/api/databases/" + database.id;
  const [a, b, c] = ["a", "b", "c"].map((id) => ({ id, name: id.toUpperCase(), color: "gray" }));
  const { property: stage } = ok(await browser.post(db + "/properties", { type: "select", name: "Stage", config: { options: [a, b] } }));
  const { engine, model } = await f.open(await f.connect(member.cookie));
  const selection = { databaseId: database.id };
  await engine.sync();
  await follow(model, selection);

  f.instance.setOffline(true);
  const expected = (await model.readColumns(selection)).properties.find(({ id }) => id === stage.id);
  await model.changeProperty(selection, { kind: "update", expected, config: { options: [{ ...a, name: "Mine" }, b] } });
  f.instance.setOffline(false);
  ok(await browser.patch(`${db}/properties/${stage.id}`, { config: { options: [a, b, c] } }));
  const { row } = ok(await browser.post(db + "/rows", { title: "Has C", values: { [stage.id]: "c" } }));
  await engine.sync();
  expect((await engine.readNotSent())[0].values.property.base).toBeDefined();

  ok(await browser.delete(`${members}/${userId}`));
  await engine.sync();
  ok(await browser.put(members, { userId, role: "editor" }));
  await engine.sync();
  const [held] = await engine.readNotSent();
  expect(held.values.property?.base).toBeUndefined();
  const error = await model.replacePropertyFailure(held).catch((error) => error);
  expect(error).toMatchObject({ label: "mobileProperty.changedAgain" });
  await model.replacePropertyFailure(error.record);
  await engine.sync();

  expect(await engine.readNotSent()).toEqual([]);
  const { properties } = ok(await browser.get(db)).database;
  expect(properties.find(({ id }) => id === stage.id).config.options.map(({ name }) => name)).toEqual(["Mine", "B", "C"]);
  expect(ok(await browser.post(db + "/query", {})).rows.find(({ id }) => id === row.id).values[stage.id]).toBe("c");
}, 60_000);

/** The sheet for the sorting is open since before the browser saved: it saves against what it showed when it was opened. */
async function sheet(w, sorts) {
  const opened = await w.view();
  const expected = { "config:sorts": viewField(opened, "config:sorts") };
  return (seen = expected) => w.model.changeView(w.selection, { kind: "update", id: w.viewId, patch: { config: { sorts } }, expected: seen });
}

it("saves a sorting that the browser saved meanwhile without sending anything", async () => {
  const w = await world();
  const sorts = [{ propertyId: w.amount.id, direction: "desc" }];
  const save = await sheet(w, sorts);
  await w.saveInBrowser({ config: { sorts } });
  await w.refresh();
  expect(await save()).toBe(w.viewId);
  expect(await w.waiting()).toEqual([]);
}, 60_000);

it("lets the person use their sorting when the browser saved another one meanwhile, as often as that happens", async () => {
  const w = await world();
  const mine = [{ propertyId: w.amount.id, direction: "desc" }];
  const save = await sheet(w, mine);
  let seen;
  for (const direction of ["asc", undefined]) {
    const sorts = direction ? [{ propertyId: w.amount.id, direction }] : [{ propertyId: w.stage.id, direction: "asc" }];
    await w.saveInBrowser({ config: { sorts } });
    await w.refresh();
    const error = await save(seen).catch((error) => error);
    expect(error).toMatchObject({ label: "mobileView.changedMeanwhile", current: { "config:sorts": { value: sorts } } });
    expect(await w.waiting()).toEqual([]);
    seen = error.current;
  }
  await save(seen);
  await w.sync();
  expect(await w.page()).toEqual([]);
  expect((await w.saved()).config.sorts).toEqual(mine);
}, 60_000);

it("says that a view is gone when it was deleted while its sheet was open", async () => {
  const w = await world();
  const save = await sheet(w, [{ propertyId: w.amount.id, direction: "desc" }]);
  ok(await w.browser.post(w.db + "/views", { type: "list", name: "Other" }));
  ok(await w.browser.delete(`${w.db}/views/${w.viewId}`));
  await w.refresh();
  await expect(save()).rejects.toMatchObject({ label: "mobileView.deleted" });
}, 60_000);
