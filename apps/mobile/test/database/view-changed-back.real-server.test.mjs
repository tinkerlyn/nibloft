// A setting of a view that somebody changes and changes back: what the iPad holds is again what the server has, so its next
// change of that setting just works. Somebody else's different setting stays a conflict that people can end.
import { afterEach, expect, it } from "vitest";
import { ConnectionError } from "../../src/connection/errors";
import { fixture, follow, ok } from "../sync/cell-edit-fixture.mjs";

const cleanup = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

async function setup() {
  const f = await fixture(cleanup);
  const { browser } = f;
  const { database } = ok(await browser.post("/api/databases", { workspaceId: await browser.personalWorkspace(), parentId: null, title: "Tasks" }));
  const db = "/api/databases/" + database.id;
  const id = database.views[0].id;
  const column = async (name, type, config) => ok(await browser.post(db + "/properties", { name, type, config })).property.id;
  const options = ["a", "b", "c"].map((option) => ({ id: option, name: option.toUpperCase() }));
  const sprints = ok(await browser.post("/api/databases", { workspaceId: await browser.personalWorkspace(), parentId: null, title: "Sprints" })).database.id;
  const ids = {
    stage: await column("Stage", "select", { options }),
    kind: await column("Kind", "select", { options }),
    size: await column("Size", "select", { options }),
    amount: await column("Amount", "number"),
    day: await column("Day", "date"),
    due: await column("Due", "date"),
    done: await column("Done", "date"),
    sprint: await column("Sprint", "relation", { databaseId: sprints }),
  };
  const start = { groupBy: ids.stage, subGroupBy: ids.kind };
  const save = async (patch) => ok(await browser.patch(`${db}/views/${id}`, patch));
  const view = async () => ok(await browser.get(db)).database.views.find((entry) => entry.id === id);
  await save({ type: "board", config: start });
  const selection = { databaseId: database.id };
  const connection = await f.connect();
  const account = await f.open(connection);
  const { engine, model } = account;
  expect(await engine.sync()).toEqual({ phase: "idle" });
  await follow(model, selection);
  /** What a test does with the app, which can be opened anew. */
  const as = ({ engine, model, replica }) => ({
    engine,
    model,
    replica,
    patch: (patch) => model.changeView(selection, { kind: "update", id, patch }),
    change: (config) => model.changeView(selection, { kind: "update", id, patch: { config } }),
    refresh: async () => expect(await model.refresh(selection)).toBe("current"),
    /** The settings as the iPad shows them. */
    shown: async () => {
      const handle = model.openView(selection, { viewId: id });
      try {
        return (await handle.read()).info.view.config;
      } finally {
        handle.close();
      }
    },
    send: async () => {
      // As often as something still waits, as a change on top of another can need a second round.
      for (let i = 0; i < 4; i++) {
        await engine.signedIn();
        await engine.sync();
        if (!(await replica.read("SELECT 1 FROM sync_outbox WHERE state IN ('queued', 'sent')")).length) break;
      }
    },
    held: async () => (await engine.readNotSent()).map(({ reason }) => reason),
  });
  return {
    f,
    ...as(account),
    as,
    connection,
    browser,
    db,
    id,
    ids,
    start,
    selection,
    save,
    view,
    config: async () => (await view()).config,
    offline: () =>
      f.intercept(() => {
        throw new ConnectionError("offline");
      }),
    online: () => f.intercept(undefined),
  };
}

const filter = (propertyId, value) => [{ propertyId, operator: "gte", value }];
const group = (value) => ({ filters: [{ propertyId: "title", operator: "contains", value }] });
/** Every setting of a view that the iPad writes: where it starts (nothing: the view doesn't have it), and three other values. */
const settings = ({ stage, kind, size, amount, day, due, done, sprint }) => ({
  columns: [[{ propertyId: amount }, { propertyId: day }], [{ propertyId: day }, { propertyId: amount }], [{ propertyId: amount, hidden: true }, { propertyId: day }], [{ propertyId: amount, width: 200 }, { propertyId: day }]],
  calculations: [undefined, { [amount]: "sum" }, { [amount]: "average" }, { [amount]: "max" }],
  filters: [undefined, filter(amount, 1), filter(amount, 2), filter(amount, 3)],
  filterMode: ["and", "or", undefined, "or"],
  simpleFilters: [undefined, filter(amount, 1), filter(amount, 2), filter(amount, 3)],
  sorts: [undefined, [{ propertyId: amount, direction: "asc" }], [{ propertyId: amount, direction: "desc" }], [{ propertyId: day, direction: "asc" }]],
  groupBy: [stage, size, sprint, amount],
  groupOrder: [["a", "b", "c"], ["c", "a", "b"], ["b", "a", "c"], ["c", "b", "a"]],
  collapsedGroups: [undefined, ["a"], ["b"], ["a", "c"]],
  relatedGroups: ["all", "used", group("x"), group("y")],
  subGroupBy: [kind, size, amount, null],
  subGroupOrder: [undefined, ["c", "a", "b"], ["b", "a", "c"], ["c", "b", "a"]],
  collapsedSubGroups: [["a"], ["b"], ["c"], ["a", "c"]],
  relatedSubGroups: [undefined, "used", group("x"), group("y")],
  dateProperty: [undefined, day, due, done],
  calendarMode: ["month", "week", undefined, "week"],
  timelineScale: [undefined, "day", "week", "month"],
  showPreview: [undefined, false, true, false],
  cardSize: [undefined, "small", "large", "medium"],
});
/** What isn't a setting of the view, but the view itself. */
const own = { name: ["Board", "Planning", "Cards", "Work"], type: ["board", "gallery", "table", "list"], position: [0, 3, 5, 7] };
const names = [...Object.keys(own), ...Object.keys(settings({}))];
const valuesOf = (s, name) => own[name] ?? settings(s.ids)[name];
/** One of them as the iPad writes it. */
const patchOf = (name, value) => (own[name] ? { [name]: value } : value === undefined ? { unsetConfig: [name] } : { config: { [name]: value } });
/** The same in the browser, which saves all settings of a view at once. */
const browserSaves = (s, name) => (value) => {
  const { [name]: _start, ...rest } = s.start;
  return s.save(own[name] ? { [name]: value } : { config: { ...rest, ...(value !== undefined && { [name]: value }) } });
};
const storedOf = (s, name) => async () => {
  const view = await s.view();
  return own[name] ? view[name] : view.config[name];
};

it.each(names)("changes what was changed and changed back in the browser: %s", async (name) => {
  const s = await setup();
  const [first, second, third] = valuesOf(s, name);
  const save = browserSaves(s, name);
  await save(first);
  await s.refresh();
  await save(second);
  await save(first);
  await s.refresh();
  await s.patch(patchOf(name, third));
  await s.send();
  expect([await s.held(), await storedOf(s, name)()]).toEqual([[], third]);
});

it.each(names)("ends a real conflict with either choice, and takes the next change: %s", async (name) => {
  const s = await setup();
  const [first, second, third, fourth] = valuesOf(s, name);
  const save = browserSaves(s, name);
  const stored = storedOf(s, name);
  const clash = async (mine, theirs) => {
    await s.refresh();
    s.offline();
    await s.patch(patchOf(name, mine));
    await save(theirs);
    s.online();
    await s.send();
    expect([await s.held(), await stored()]).toEqual([["conflicted"], theirs]);
    return (await s.engine.readNotSent())[0].command.id;
  };
  await save(first);
  await s.model.reapplyView(await clash(third, second));
  await s.send();
  expect([await s.held(), await stored()]).toEqual([[], third]);
  await s.patch(patchOf(name, first));
  await s.send();
  expect([await s.held(), await stored()]).toEqual([[], first]);

  expect(await s.engine.discardNotSent(await clash(third, second))).toBe(true);
  await s.refresh();
  const next = JSON.stringify(fourth) === JSON.stringify(second) ? first : fourth;
  await s.patch(patchOf(name, next));
  await s.send();
  expect([await s.held(), await stored()]).toEqual([[], next]);
});

const by = (propertyId, direction) => [{ propertyId, direction }];

it.each([false, true])("sends three changes that waited while the browser changed the setting and changed it back, with a refresh between them: %s", async (refreshed) => {
  const s = await setup();
  const { amount, day, due } = s.ids;
  const start = { ...s.start, sorts: by(amount, "asc") };
  await s.save({ config: start });
  await s.refresh();
  // With a refresh, the copy gets the browser's change while the iPad's own still waits, as in a copy that is asked about often.
  if (!refreshed) s.offline();
  await s.change({ sorts: by(day, "asc") });
  await s.save({ config: { ...start, sorts: by(amount, "desc") } });
  if (refreshed) await s.refresh();
  await s.change({ sorts: by(day, "desc") });
  expect((await s.shown()).sorts).toEqual(by(day, "desc"));
  await s.save({ config: start });
  if (refreshed) await s.refresh();
  await s.change({ sorts: by(due, "asc") });
  s.online();
  await s.send();
  expect([await s.held(), await s.config()]).toEqual([[], { ...start, sorts: by(due, "asc") }]);
  await s.refresh();
  expect((await s.shown()).sorts).toEqual(by(due, "asc"));
});

it("ends what an earlier version left behind: a change that waits, and one that was answered as a conflict", async () => {
  const s = await setup();
  const { amount, day } = s.ids;
  const start = { ...s.start, sorts: by(amount, "asc"), collapsedGroups: ["a"] };
  await s.save({ config: start });
  await s.refresh();
  s.offline();
  await s.change({ sorts: by(day, "asc") });
  await s.change({ collapsedGroups: ["b"] });
  await s.save({ config: { ...start, sorts: by(amount, "desc"), collapsedGroups: ["c"] } });
  await s.save({ config: start });
  // The earlier server's answer to the first of them.
  await s.replica.write(function* (tx) {
    yield* tx.run(
      { table: "sync_outbox" },
      `UPDATE sync_outbox SET state = 'not_sent', reason = 'conflicted', receipt_visible = 1, wire_command = command, receipt = json_object('id', id, 'outcome', 'conflicted',
         'current', json_object('id', ?, 'revision', 'r', 'fields', json_object('config:sorts', json_object('revision', 'r', 'value', json(?)))))
       WHERE command->'$.payload.config.sorts' IS NOT NULL`,
      [s.id, JSON.stringify({ value: start.sorts })],
    );
  });
  await s.replica.close();
  s.online();
  const updated = s.as(await s.f.open(s.connection));
  await updated.send();
  expect([await updated.held(), await s.config()]).toEqual([["conflicted"], { ...start, collapsedGroups: ["b"] }]);
  await updated.model.reapplyView((await updated.engine.readNotSent())[0].command.id);
  await updated.send();
  expect([await updated.held(), await s.config()]).toEqual([[], { ...start, sorts: by(day, "asc"), collapsedGroups: ["b"] }]);
});

it.each([false, true])("doesn't send a change again that arrived without an answer and was taken back in the browser, after signing in again: %s", async (again) => {
  const s = await setup();
  const { amount, day } = s.ids;
  const start = { ...s.start, sorts: by(amount, "asc") };
  await s.save({ config: start });
  await s.refresh();
  await s.change({ sorts: by(day, "asc") });
  s.f.dropReply();
  await s.engine.sync();
  expect((await s.config()).sorts).toEqual(by(day, "asc"));
  await s.save({ config: start });
  if (again) await s.connection.signIn();
  await s.send();
  expect([await s.held(), await s.config()]).toEqual([again ? ["delivery_unconfirmed_after_reset"] : [], start]);
});

it("deletes a view that somebody changed and changed back, and asks when it is different", async () => {
  const s = await setup();
  const remove = async (id) => {
    s.offline();
    await s.model.changeView(s.selection, { kind: "delete", id });
    s.online();
  };
  const made = async (name) => ok(await s.browser.post(s.db + "/views", { name, type: "table" })).view.id;
  const rename = async (id, name) => ok(await s.browser.patch(`${s.db}/views/${id}`, { name }));
  const [back, other] = [await made("Back"), await made("Other")];
  await s.refresh();
  await remove(back);
  await rename(back, "Something else");
  await rename(back, "Back");
  await s.send();
  expect(await s.held()).toEqual([]);
  await remove(other);
  await rename(other, "Kept");
  await s.send();
  expect(await s.held()).toEqual(["conflicted"]);
  expect(ok(await s.browser.get(s.db)).database.views.map(({ name }) => name)).toEqual([expect.any(String), "Kept"]);
});
