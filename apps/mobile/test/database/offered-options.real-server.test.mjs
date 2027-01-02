// Options offered for some projects only, against the real server: the iPad offers what the web does, also without a
// connection; new items start with the status the server gives; and whoever isn't sent every project edits the options
// without touching what they aren't shown.
import { randomUUID } from "node:crypto";
import { afterEach, describe, expect, it } from "vitest";
import { optionContent } from "../../src/database/cells/popover/content";
import { offerMark, offersIn } from "../../src/database/offers";
import { linkItem, linkNewItem } from "../../src/database/links/actions";
import { making } from "../../src/database/model/rights";
import { movedOption, newOption } from "../../src/database/schema/options";
import { offeredOptions, optionsOfBoard } from "../../src/reuse/database";
import { tIn } from "../../src/reuse/i18n";
import { closingOptions } from "../../src/reuse/links";
import { describeNotSent } from "../../src/sidebar/notSent";
import { pagePermissions } from "../../../server/src/db/schema.ts";
import { inviteUser, usePartialDatabases } from "../../../server/test/helpers.ts";
import { fixture, follow, ok } from "../sync/cell-edit-fixture.mjs";

const cleanup = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});
const t = (key, params) => tIn("en", key, params);
const SECRET = "HIDDEN";

/** A tracker of App, Web and a project that Nina, who edits the items, can't open. */
async function world({ as = "owner" } = {}) {
  const f = await fixture(cleanup);
  const { browser, instance } = f;
  const workspaceId = await browser.personalWorkspace();
  const database = async (title) => ok(await browser.post("/api/databases", { workspaceId, parentId: null, title })).database;
  const projects = (await database("Projects")).id;
  const made = await database("Items");
  const items = made.id;
  const at = `/api/databases/${items}`;
  const add = async (db, title, values = {}) => ok(await browser.post(`/api/databases/${db}/rows`, { title, values })).row.id;
  const [app, web, secret] = [await add(projects, "App"), await add(projects, "Web"), await add(projects, `${SECRET} project`)];
  const column = async (type, name, config) => ok(await browser.post(at + "/properties", { type, name, config })).property.id;
  const project = await column("relation", "Project", { databaseId: projects });
  ok(await browser.put(`${at}/properties/${project}/meaning`, { single: true }));
  const when = (...isAnyOf) => ({ propertyId: project, isAnyOf });
  const option = (id, group, condition, name = id) => ({ id, name, color: "gray", ...(group && { group }), ...(condition && { when: condition }) });
  const status = await column("status", "Status", {
    options: [
      option("idea", "todo", when(web)),
      option("draft", "todo", when(app)),
      option("mole", "todo", when(secret), `${SECRET} status`),
      option("open", "todo"),
      option("both", "in_progress", when(app, secret)),
      option("live", "done", when(web)),
    ],
  });
  const labels = await column("multi_select", "Labels", { options: [option("bug"), option("seo", undefined, when(web)), option("ios", undefined, when(app))] });
  let person = browser;
  if (as === "nina") {
    person = await inviteUser(instance.app, browser, { name: "Nina", email: "nina@example.com", password: "nina-passphrase", locale: "en" });
    const userId = await person.id();
    usePartialDatabases();
    cleanup.push(() => usePartialDatabases(false));
    for (const [pageId, role] of [
      [items, "editor"],
      [app, "viewer"],
      [web, "viewer"],
    ])
      instance.app.db.insert(pagePermissions).values({ pageId, userId, role }).run();
  }
  const selection = { databaseId: items };
  let device;
  const optionsIn = (properties, id) => properties.find((property) => property.id === id).config.options;
  const w = {
    f,
    ...{ browser, person, items, projects, app, web, secret, project, status, labels, when, selection, viewId: made.views[0].id },
    add: (title, values) => add(items, title, values),
    /** The options as the owner has them on the web: all, with their whole conditions. */
    stored: async (id = status) => optionsIn(ok(await browser.get(at)).database.properties, id),
    save: async (id, options) => ok(await browser.patch(`${at}/properties/${id}`, { config: { options }, optionsBefore: await w.stored(id) })),
    async open() {
      device = await f.open(await f.connect(person.cookie));
      expect(await device.engine.sync()).toEqual({ phase: "idle" });
      await follow(device.model, selection);
      return device;
    },
    offline: () => instance.setOffline(true),
    async online() {
      instance.setOffline(false);
      expect(await device.engine.sync()).toEqual({ phase: "idle" });
      expect(await device.model.refresh(selection)).toBe("current");
    },
    read: async (id = status) => (await device.model.readColumns(selection)).properties.find((property) => property.id === id),
    async edit(make, id = status) {
      const expected = await w.read(id);
      return device.model.changeProperty(selection, { kind: "update", expected, config: { ...expected.config, options: make(expected.config.options) } });
    },
    /** What the iPad offers in an item, and what it says of a value that isn't offered. */
    async item(id) {
      const view = device.model.openView(selection);
      const window = await view.readRowWindow(id);
      view.close();
      const { properties } = window.info.schema;
      const { values } = window.rows[0].row;
      const picker = (column) => {
        const prop = properties.find((property) => property.id === column);
        const content = optionContent(prop, [values[column]].flat().filter(Boolean), "light", t, true, offersIn(prop, properties, values, window));
        return content.sections.flatMap((section) => section.items);
      };
      const mark = (column) => {
        const prop = properties.find((property) => property.id === column);
        return offerMark(prop, offersIn(prop, properties, values, window), t);
      };
      return { values, picker, mark };
    },
    /** The same on the web: its own data, and the rule its pickers use. */
    async onTheWeb(id) {
      const { properties, rows } = ok(await person.get(at)).database;
      const { values } = rows.find((row) => row.id === id);
      return {
        values,
        offered: (column) =>
          offeredOptions(
            properties.find((property) => property.id === column),
            { properties, values },
          ).map((entry) => entry.id),
      };
    },
    async notSent() {
      const records = await device.engine.readNotSent();
      const pages = new Map(
        (await device.replica.read("SELECT frame FROM sync_frames WHERE key LIKE 'page:%'")).map(({ frame }) => [JSON.parse(frame).id, JSON.parse(frame)]),
      );
      return records.map((record) => ({ record, shown: describeNotSent(record, { pages, spaces: new Map(), siblings: new Map() }, t) }));
    },
  };
  return w;
}
const ids = (list) => list.map(({ id }) => id);

describe("an item", () => {
  it("offers what the web offers for its project, and after a change of project without a connection those of the new one", async () => {
    const w = await world();
    const item = await w.add("Item", { [w.project]: [w.web], [w.status]: "live", [w.labels]: ["bug", "seo"] });
    const { model } = await w.open();
    const same = async () => {
      const [ipad, web] = [await w.item(item), await w.onTheWeb(item)];
      expect(ipad.values[w.status]).toBe(web.values[w.status]);
      for (const column of [w.status, w.labels]) {
        const offered = ipad.picker(column).filter(({ hint }) => !hint);
        expect(ids(offered)).toEqual(web.offered(column));
      }
      return ipad;
    };
    expect((await same()).mark(w.status)).toBeUndefined();

    w.offline();
    await model.setCells(w.selection, item, { [w.project]: [w.app] });
    const moved = await w.item(item);
    expect(moved.picker(w.status).map(({ id, hint, selected }) => [id, !!selected, hint])).toEqual([
      ["draft", false, undefined],
      ["open", false, undefined],
      ["both", false, undefined],
      ["live", true, "not offered for App"],
    ]);
    expect(moved.mark(w.labels)).toBe("not offered for App");
    expect(moved.values[w.labels]).toEqual(["bug", "seo"]);
    await w.online();
    const synced = await same();
    expect(synced.values[w.status]).toBe("live");
    expect(synced.mark(w.status)).toBe("not offered for App");
  }, 60_000);

  it("starts with the status that the server gives it, shown without a connection, and keeps one chosen meanwhile", async () => {
    const w = await world();
    const { model } = await w.open();
    w.offline();
    const create = async (values) => {
      const id = randomUUID();
      await model.createRow(w.selection, { id, title: "New", values });
      return id;
    };
    const [plain, inApp, inWeb, chosen, moved] = [
      await create({}),
      await create({ [w.project]: [w.app] }),
      await create({ [w.project]: [w.web] }),
      await create({ [w.project]: [w.app] }),
      await create({ [w.project]: [w.app] }),
    ];
    await model.setCells(w.selection, chosen, { [w.status]: "both" });
    await model.setCells(w.selection, moved, { [w.project]: [w.web] });
    const all = [plain, inApp, inWeb, chosen, moved];
    const statuses = async () => Promise.all(all.map(async (id) => (await w.item(id)).values[w.status]));
    const expected = ["open", "draft", "idea", "both", "idea"];
    expect(await statuses()).toEqual(expected);
    await w.online();
    expect(await w.notSent()).toEqual([]);
    expect(await statuses()).toEqual(expected);
    expect(await Promise.all(all.map(async (id) => (await w.onTheWeb(id)).values[w.status]))).toEqual(expected);
  }, 60_000);

  it("goes to its new project though somebody deleted the status that followed it, which nobody chose", async () => {
    const w = await world();
    const { model } = await w.open();
    w.offline();
    const create = async () => {
      const id = randomUUID();
      await model.createRow(w.selection, { id, title: "New", values: { [w.project]: [w.app] } });
      await model.setCells(w.selection, id, { [w.project]: [w.web], [w.labels]: ["bug"] });
      expect((await w.item(id)).values[w.status]).toBe("idea");
      return id;
    };
    // Left as it is; a status chosen over the one that followed; moved on to App again, where the first one is back.
    const [left, chosen, back] = [await create(), await create(), await create()];
    await model.setCells(w.selection, chosen, { [w.status]: "both" });
    await model.setCells(w.selection, back, { [w.project]: [w.app] });
    await w.save(
      w.status,
      (await w.stored()).filter(({ id }) => id !== "idea"),
    );
    await w.online();
    expect(await w.notSent()).toEqual([]);
    for (const [id, project, status] of [
      [left, w.web, "draft"],
      [chosen, w.web, "both"],
      [back, w.app, "draft"],
    ]) {
      const expected = { [w.project]: [project], [w.status]: status, [w.labels]: ["bug"] };
      expect((await w.onTheWeb(id)).values).toMatchObject(expected);
      expect((await w.item(id)).values).toMatchObject(expected);
    }
    // One that a person chose is still asked about.
    w.offline();
    await model.setCells(w.selection, left, { [w.status]: "live", [w.labels]: null });
    await w.save(
      w.status,
      (await w.stored()).filter(({ id }) => id !== "live"),
    );
    await w.online();
    expect((await w.notSent()).map(({ record }) => record.reason)).toEqual(["validation"]);
  }, 60_000);

  it("keeps a status that is set while the server is making the row", async () => {
    const w = await world();
    const { model, engine } = await w.open();
    const id = randomUUID();
    await model.createRow(w.selection, { id, title: "New", values: { [w.project]: [w.app] } });
    w.f.onReply(async () => void (await model.setCells(w.selection, id, { [w.status]: "both" })));
    expect(await engine.sync()).toEqual({ phase: "idle" });
    await w.online();
    expect(await w.notSent()).toEqual([]);
    expect((await w.item(id)).values[w.status]).toBe("both");
    expect((await w.onTheWeb(id)).values[w.status]).toBe("both");
  }, 60_000);

  it("gets an option typed in it for its project, which the web has too", async () => {
    const w = await world();
    const item = await w.add("Item", { [w.project]: [w.app] });
    const { model } = await w.open();
    w.offline();
    const id = await model.addOption(w.selection, await w.read(w.labels), "crash", randomUUID, { kind: "create", when: w.when(w.app) });
    await model.setCells(w.selection, item, { [w.labels]: [id] });
    await model.addOption(w.selection, await w.read(w.labels), "seo", randomUUID, { kind: "offer", id: "seo", when: w.when(w.app) });
    await w.online();
    expect(await w.notSent()).toEqual([]);
    const stored = await w.stored(w.labels);
    expect(stored.map(({ id, name, when }) => [id, name, when])).toEqual([
      ["bug", "bug", undefined],
      ["seo", "seo", w.when(w.web, w.app)],
      ["ios", "ios", w.when(w.app)],
      [id, "crash", w.when(w.app)],
    ]);
    expect((await w.onTheWeb(item)).values[w.labels]).toEqual([id]);
  }, 60_000);
});

describe("an item linked to another", () => {
  /** With links between items, and an ID that counts by project: an item made from another one is of the same project. */
  async function linked() {
    const w = await world();
    const { browser } = w.f;
    const at = `/api/databases/${w.items}`;
    const column = async (database, body) => ok(await browser.post(`/api/databases/${database}/properties`, body)).property.id;
    const [short, key] = [await column(w.projects, { type: "text", name: "Key" }), await column(w.items, { type: "unique_id", name: "ID" })];
    ok(await browser.put(`${at}/properties/${key}/meaning`, { numberBy: { relationPropertyId: w.project, keyPropertyId: short, prefix: "X" } }));
    ok(await browser.put(`${at}/structure`, { subItems: true, dependencies: true, duplicates: true, related: true }));
    const from = await w.add("From", { [w.project]: [w.app], [w.status]: "draft" });
    const { model, replica } = await w.open();
    const item = async (id) => {
      const view = model.openView(w.selection, { rowPageId: id });
      const { info, rows, links } = await view.readRowWindow(id);
      view.close();
      return { model, selection: w.selection, properties: info.schema.properties, row: rows[0].row, groups: links, making: making(info.schema) };
    };
    const commands = async () => (await replica.read("SELECT command FROM sync_outbox ORDER BY sequence")).map(({ command }) => JSON.parse(command));
    return { ...w, model, from, item, commands };
  }

  it("made with “New item” starts like any other: the status at once, nothing sent that nobody chose, and it follows the project", async () => {
    const w = await linked();
    w.offline();
    const [made, moved] = [randomUUID(), randomUUID()];
    await linkNewItem(await w.item(w.from), "related", made, "Made");
    await linkNewItem(await w.item(w.from), "children", moved, "Moved");
    for (const id of [made, moved]) expect((await w.item(id)).row.values).toMatchObject({ [w.project]: [w.app], [w.status]: "draft" });
    const related = (await w.item(w.from)).groups.find(({ role }) => role === "related");
    expect(related.rows).toMatchObject([{ title: "Made", status: { name: "draft" }, done: false }]);
    for (const { type, payload } of await w.commands()) {
      expect(type).toBe("row.create");
      expect(payload.values).not.toHaveProperty(w.status);
    }
    // The status that followed is deleted on the way: the project changes all the same.
    await w.model.setCells(w.selection, moved, { [w.project]: [w.web] });
    expect((await w.item(moved)).row.values[w.status]).toBe("idea");
    await w.save(
      w.status,
      (await w.stored()).filter(({ id }) => id !== "idea"),
    );
    await w.online();
    expect(await w.notSent()).toEqual([]);
    for (const [id, project] of [
      [made, w.app],
      [moved, w.web],
    ]) {
      const expected = { [w.project]: [project], [w.status]: "draft" };
      expect((await w.onTheWeb(id)).values).toMatchObject(expected);
      expect((await w.item(id)).row.values).toMatchObject(expected);
    }
  }, 60_000);

  it("is closed as a duplicate with a status offered for its project, also one that isn't sent yet", async () => {
    const w = await linked();
    // In Web, "live" says done; in App nothing does.
    const site = await w.add("Site", { [w.project]: [w.web], [w.status]: "idea" });
    await w.online();
    w.offline();
    const id = randomUUID();
    await w.model.createRow(w.selection, { id, title: "Again", values: { [w.project]: [w.web] } });
    const offered = async (row) => {
      const { properties, row: own } = await w.item(row);
      return ids(closingOptions(properties, own.values));
    };
    expect([await offered(w.from), await offered(site), await offered(id)]).toEqual([[], ["live"], ["live"]]);
    for (const row of [site, id]) {
      await linkItem(await w.item(row), "duplicates", w.from, "live");
      expect((await w.commands()).at(-1).payload.values).toMatchObject({ [w.status]: "live" });
    }
    // A person chose it: another project doesn't change it any more.
    await w.model.setCells(w.selection, id, { [w.project]: [w.app] });
    await w.online();
    expect(await w.notSent()).toEqual([]);
    for (const row of [site, id]) {
      expect((await w.onTheWeb(row)).values[w.status]).toBe("live");
      expect((await w.item(row)).groups.find(({ role }) => role === "duplicates").rows).toMatchObject([{ title: "From" }]);
    }
  }, 60_000);
});

it("a board filtered to App has the columns the web gives it, without a connection too", async () => {
  const w = await world();
  await w.add("One", { [w.project]: [w.app], [w.status]: "draft" });
  await w.add("Two", { [w.project]: [w.web], [w.status]: "live" });
  const config = { groupBy: w.status, filters: [{ propertyId: w.project, operator: "contains", rowIds: [w.app] }] };
  ok(await w.browser.patch(`/api/databases/${w.items}/views/${w.viewId}`, { type: "board", config }));
  const { model } = await w.open();
  const columns = async () => {
    const view = model.openView(w.selection, { viewId: w.viewId });
    const { info } = await view.read(0, 0);
    view.close();
    return info.groups.map(({ key }) => key).filter(Boolean);
  };
  const { properties, rows, views } = ok(await w.browser.get(`/api/databases/${w.items}`)).database;
  const offered = optionsOfBoard(
    { properties, rows, people: {}, related: {} },
    views.find(({ id }) => id === w.viewId),
    properties.find(({ id }) => id === w.status),
  );
  expect(new Set(await columns())).toEqual(new Set(offered));
  expect(await columns()).toEqual(["draft", "open", "both"]);
  w.offline();
  expect(await columns()).toEqual(["draft", "open", "both"]);
}, 60_000);

it("names projects that options are offered for though no item has them, and never one that the person can't open", async () => {
  const w = await world({ as: "nina" });
  const { model, replica } = await w.open();
  const { names, properties } = await model.readColumns(w.selection);
  expect(
    Object.values(names.related)
      .map(({ title }) => title)
      .sort(),
  ).toEqual(["App", "Web"]);
  const options = properties.find(({ id }) => id === w.status).config.options;
  expect(options.map(({ id, when }) => [id, when])).toEqual([
    ["idea", w.when(w.web)],
    ["draft", w.when(w.app)],
    ["open", undefined],
    ["both", w.when(w.app)],
    ["live", w.when(w.web)],
  ]);
  const everything = JSON.stringify([await replica.read("SELECT * FROM database_frames"), await replica.read("SELECT * FROM sync_frames")]);
  for (const hidden of [SECRET, w.secret, '"mole"']) expect(everything).not.toContain(hidden);
}, 60_000);

describe("offered for, set on the iPad", () => {
  it("reaches the web, and is taken away again", async () => {
    const w = await world();
    await w.open();
    w.offline();
    await w.edit((list) => list.map((option) => (option.id === "open" ? { ...option, when: w.when(w.web) } : option)));
    await w.edit((list) => list.map((option) => (option.id === "draft" ? { ...option, when: null } : option)));
    // Two more before anything is sent: what was taken away stays away.
    await w.edit((list) => list.map((option) => (option.id === "live" ? { ...option, name: "Online" } : option)));
    await w.online();
    expect(await w.notSent()).toEqual([]);
    const stored = Object.fromEntries((await w.stored()).map(({ id, when }) => [id, when]));
    expect(stored).toEqual({
      idea: w.when(w.web),
      mole: w.when(w.secret),
      open: w.when(w.web),
      both: w.when(w.app, w.secret),
      live: w.when(w.web),
      draft: undefined,
    });
    expect(ids(await w.stored())).toEqual(["idea", "draft", "mole", "open", "both", "live"]);
  }, 60_000);

  for (const connected of [true, false])
    it(`by somebody who isn't sent every project, ${connected ? "online" : "from the queue"}: the hidden options and conditions stay as they were`, async () => {
      const w = await world({ as: "nina" });
      await w.open();
      if (!connected) w.offline();
      const done = async () => {
        if (connected) await w.online();
      };
      await w.edit((list) => list.map((option) => (option.id === "both" ? { ...option, name: "Doing" } : option)));
      await done();
      await w.edit((list) => movedOption("status", list, "draft", -1));
      await done();
      await w.edit((list) => [...list, newOption("Later", list, "aaaaaaaa-0000", "todo")]);
      await done();
      await w.edit((list) => list.map((option) => (option.id === "both" ? { ...option, when: w.when(w.app, w.web) } : option)));
      await w.online();
      expect(await w.notSent()).toEqual([]);
      const stored = await w.stored();
      expect(stored.find(({ id }) => id === "mole")).toEqual({ id: "mole", name: `${SECRET} status`, color: "gray", group: "todo", when: w.when(w.secret) });
      const both = stored.find(({ id }) => id === "both");
      expect(both.name).toBe("Doing");
      expect([...both.when.isAnyOf].sort()).toEqual([w.app, w.web, w.secret].sort());
      expect(ids(stored).filter((id) => id !== "mole")).toEqual(ids((await w.read()).config.options));
      // In place: still after the one it stood behind.
      expect(ids(stored).indexOf("mole")).toBeGreaterThan(ids(stored).indexOf("draft"));
      expect(ids(stored).indexOf("mole")).toBeLessThan(ids(stored).indexOf("open"));
    }, 60_000);

  it("shows a conflict with somebody else's change of the same options, and adds only what the person changed on request", async () => {
    const w = await world({ as: "nina" });
    const { model, engine } = await w.open();
    w.offline();
    await w.edit((list) => list.map((option) => (option.id === "open" ? { ...option, when: w.when(w.web) } : option)));
    w.f.instance.setOffline(false);
    const theirs = (await w.stored()).map((option) =>
      option.id === "live" ? { ...option, name: "Released" } : option.id === "both" ? { ...option, when: w.when(w.web, w.secret) } : option,
    );
    await w.save(w.status, [...theirs, { id: "extra", name: `${SECRET} extra`, color: "gray", group: "done", when: w.when(w.secret) }]);
    const before = await w.stored();
    await w.online();
    expect(await w.stored()).toEqual(before);
    const [{ record, shown }] = await w.notSent();
    expect(shown).toMatchObject({ message: t("mobileProperty.conflict"), canRetry: true });
    expect(shown.intent).toContain("open (Web)");
    expect(shown.current).toContain("Released (Web)");
    expect(shown.current).not.toContain("open (");
    expect(JSON.stringify(record)).not.toContain(SECRET);
    expect(JSON.stringify(record)).not.toContain(w.secret);
    await model.replacePropertyFailure(record);
    expect(await engine.sync()).toEqual({ phase: "idle" });
    expect(await w.notSent()).toEqual([]);
    expect(await w.stored()).toEqual(before.map((option) => (option.id === "open" ? { ...option, when: w.when(w.web) } : option)));
  }, 60_000);
});
