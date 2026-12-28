// A row's frame holds nothing twice (contract 3): no empty cells, and no computed value of a relation. Against the real
// server, the iPad shows every cell, formula, rollup and filter as the browser does; a cell that becomes empty arrives as
// empty; many small changes leave the same copy as a new one; and a copy in the old form is loaded again, with the edits
// that wait on the iPad kept.
import { afterEach, describe, expect, it, vi } from "vitest";
import { createDatabaseStore } from "../../../server/src/mobile/database/store.ts";
import { twiceOver } from "../../../server/test/mobile-database-fixture.ts";
import { applyView, FILTER_OPERATORS_BY_KIND, filterKind, groupRows, VALUELESS_OPERATORS } from "../../src/reuse/database";
import { cells, fixture, follow, ok } from "../sync/cell-edit-fixture.mjs";

const cleanup = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

const browserData = async (browser, { databaseId }) => ok(await browser.get(`/api/databases/${databaseId}`)).database;
const frames = async (replica, { databaseId }) => {
  const stored = await replica.read("SELECT key, body FROM database_frames WHERE selection = ? ORDER BY key", [JSON.stringify([databaseId, null, null, null])]);
  return new Map(stored.map(({ key, body }) => [key, JSON.parse(body)]));
};
const rowFrame = async (replica, selection, id) => (await frames(replica, selection)).get(JSON.stringify(["row", id]));

/** Every cell of every row, as a view of the iPad shows them. */
async function shown(model, selection, viewId, group) {
  const view = model.openView(selection, { viewId });
  try {
    const { rows, info } = await view.read(0, 250, group);
    return { info, rows: rows.map(({ row }) => row), marks: rows.map(({ marks }) => marks) };
  } finally {
    view.close();
  }
}

/** The iPad's rows and cells are the browser's: also `null` where a cell is empty, and not just "nothing there". */
async function sameAsBrowser(model, browser, selection) {
  const data = await browserData(browser, selection);
  const local = await shown(model, selection);
  expect(local.rows.map(({ id }) => id)).toEqual(data.rows.map(({ id }) => id));
  for (const [at, row] of data.rows.entries()) {
    for (const { id, name, type } of data.properties) {
      const [own, theirs] = [local.rows[at].values, row.values].map((values) => (Object.hasOwn(values, id) ? values[id] : "left out"));
      expect(own, `${name} (${type}) of ${row.title}`).toEqual(theirs);
    }
  }
  expect(local.marks).toEqual(data.rows.map(() => ({})));
  return data;
}

async function everyType() {
  const w = await cells(cleanup, { all: true });
  const { browser } = w.f;
  const add = async (type, name, config) => ok(await browser.post(`${w.db}/properties`, { type, name, config })).property;
  const { number, relation, text, select, checkbox } = Object.fromEntries(Object.entries(w.kinds).map(([kind, [property]]) => [kind, property]));
  const related = "/api/databases/" + w.target.databaseId;
  const height = ok(await browser.post(related + "/properties", { type: "number", name: "Height" })).property;
  ok(await browser.patch(`${related}/rows/${w.places[0]}`, { values: { [height.id]: 12 } }));
  const place = { relationPropertyId: relation.id };
  const computed = {
    doubled: await add("formula", "Doubled", { expression: 'prop("Amount") * 2' }),
    noted: await add("formula", "Noted", { expression: 'if(empty(prop("Notes")), "", prop("Notes"))' }),
    where: await add("formula", "Where", { expression: 'join(prop("Place"), ", ")' }),
    height: await add("rollup", "Heights", { ...place, targetPropertyId: height.id, rollupFunction: "sum" }),
    highest: await add("rollup", "Height list", { ...place, targetPropertyId: height.id, rollupFunction: "show_original" }),
    places: await add("rollup", "Places", { ...place, rollupFunction: "count_all" }),
    empty: await add("formula", "Without a formula", {}),
  };
  await add("button", "Press", {});
  await add("unique_id", "ID", { prefix: "R" });
  for (const type of ["created_time", "last_edited_time", "created_by", "last_edited_by"]) await add(type, type, {});
  // One row with every cell filled, one with half of them, and one with none.
  const written = Object.entries(w.kinds).filter(([kind]) => kind !== "title");
  const [full, half, none] = w.sourceRows;
  ok(await browser.patch(`${w.db}/rows/${full}`, { values: Object.fromEntries(written.map(([, [{ id }, value]]) => [id, value])) }));
  const some = written.filter(([kind], at) => at % 2 && kind !== "file");
  ok(await browser.patch(`${w.db}/rows/${half}`, { values: Object.fromEntries(some.map(([, [{ id }, , value]]) => [id, value])) }));
  await follow(w.model, w.selection, w.target);
  return { ...w, browser, written, computed, full, half, none, columns: { number, relation, text, select, checkbox } };
}

describe("a copy without empty cells and without second values", () => {
  it("shows every cell of every type, formulas and rollups as the browser does", { timeout: 60_000 }, async () => {
    const w = await everyType();
    const data = await sameAsBrowser(w.model, w.browser, w.selection);
    await sameAsBrowser(w.model, w.browser, w.target);
    // Every type there is, with a value and without one where it can be empty.
    const filled = new Set(data.properties.filter(({ id }) => data.rows.some((row) => row.values[id] !== null)).map(({ type }) => type));
    const types = new Set(data.properties.map(({ type }) => type));
    expect([...types].filter((type) => !filled.has(type))).toEqual(["button"]);
    expect(types.size).toBe(25);
    for (const row of data.rows) {
      const frame = await rowFrame(w.replica, w.selection, row.id);
      const present = data.properties.filter(({ id }) => row.values[id] !== null);
      const derived = ({ type }) => type === "formula" || type === "rollup";
      expect(Object.keys(frame.row.values).sort()).toEqual(
        present
          .filter((property) => !derived(property))
          .map(({ id }) => id)
          .sort(),
      );
      expect(Object.keys(frame.computed).sort()).toEqual(
        present
          .filter(derived)
          .map(({ id }) => id)
          .sort(),
      );
    }
    // The page of a row, and a copy of that row alone.
    for (const selection of [w.selection, { ...w.selection, rowId: w.none }]) {
      if (selection.rowId) await follow(w.model, selection);
      const view = w.model.openView(selection, { rowPageId: w.none });
      const [opened] = (await view.readRowWindow(w.none)).rows;
      view.close();
      expect(opened.row.values).toEqual(data.rows.find(({ id }) => id === w.none).values);
      expect(opened.marks).toEqual({});
    }
  });

  it("filters, sorts and groups them as the browser does", { timeout: 60_000 }, async () => {
    const w = await everyType();
    const { relation, number, select, checkbox } = w.columns;
    const before = await browserData(w.browser, w.selection);
    const configs = before.properties.flatMap((property) =>
      FILTER_OPERATORS_BY_KIND[filterKind(property, before)]
        .filter((operator) => VALUELESS_OPERATORS.includes(operator))
        .map((operator) => ({ filters: [{ propertyId: property.id, operator }] })),
    );
    for (const operator of ["contains", "not_contains"]) configs.push({ filters: [{ propertyId: relation.id, operator, value: "dune" }] });
    for (const { id } of [number, relation, w.computed.height, w.computed.noted]) configs.push({ sorts: [{ propertyId: id, direction: "asc" }] });
    for (const { id } of [select, checkbox, relation, number]) configs.push({ groupBy: id });
    // A copy holds 64 views at most, so they are tried 40 at a time.
    const views = [];
    for (let at = 0; at < 40; at++) views.push(ok(await w.browser.post(`${w.db}/views`, { name: `Tried ${at}`, type: "table" })).view.id);
    const kept = new Set();
    for (let start = 0; start < configs.length; start += views.length) {
      const batch = configs.slice(start, start + views.length);
      for (const [at, config] of batch.entries()) ok(await w.browser.patch(`${w.db}/views/${views[at]}`, { config }));
      await w.model.refresh(w.selection);
      const data = await browserData(w.browser, w.selection);
      const context = { ...data, me: w.credentials.identity.userId, locale: "en" };
      for (const at of batch.keys()) {
        const { id, config } = data.views.find((view) => view.id === views[at]);
        const local = await shown(w.model, w.selection, id);
        const by = data.properties.find((property) => property.id === (config.groupBy ?? (config.filters?.[0] ?? config.sorts[0]).propertyId));
        const said = `${by.name}: ${JSON.stringify(config)}`;
        expect(local.info.ordering, said).toBe("local");
        if (config.groupBy) {
          const groups = groupRows(by, data.rows, context).filter(({ rows }) => rows.length);
          expect(
            local.info.groups.map(({ key, count }) => [key, count]),
            said,
          ).toEqual(groups.map(({ key, rows }) => [key, rows.length]));
          for (const { key, rows } of groups)
            expect(
              (await shown(w.model, w.selection, id, key)).rows.map((row) => row.id),
              `${said}, group ${key}`,
            ).toEqual(rows.map((row) => row.id));
          continue;
        }
        const wanted = applyView(context, config).map((row) => row.id);
        expect(
          local.rows.map((row) => row.id),
          said,
        ).toEqual(wanted);
        if (config.filters) kept.add(wanted.length);
      }
    }
    // The filters told the three rows apart: they kept none, a part, and all of them.
    expect([...kept].sort()).toEqual([0, 1, 2, 3]);
  });

  it("empties a cell of every type on the iPad when it was emptied elsewhere, by a small change", { timeout: 90_000 }, async () => {
    const w = await everyType();
    const paths = () => w.f.requests.filter(({ path }) => /database\/(projection|changes)$/.test(path)).map(({ path }) => path.split("/").at(-1));
    const before = paths().length;
    const { full, written, columns, computed } = w;
    const value = async (id) => (await shown(w.model, w.selection)).rows.find((row) => row.id === full).values[id];
    // Two at a time: a device may ask for 24 new parts a minute.
    for (let at = 0; at < written.length; at += 2) {
      const pair = written.slice(at, at + 2).map(([kind, [{ id }]]) => ({ kind, id }));
      for (const { id, kind } of pair) expect(await value(id), kind).not.toBeNull();
      ok(await w.browser.patch(`${w.db}/rows/${full}`, { values: Object.fromEntries(pair.map(({ id }) => [id, null])) }));
      await w.model.refresh(w.selection);
      const frame = await rowFrame(w.replica, w.selection, full);
      for (const { id, kind } of pair) {
        expect(frame.row.values, kind).not.toHaveProperty(id);
        expect(await value(id), kind).toBeNull();
      }
    }
    expect(new Set(paths().slice(before))).toEqual(new Set(["changes"]));
    // What was calculated from them is empty too, and the place no longer has the row.
    for (const name of ["height", "highest"]) expect(await value(computed[name].id)).toEqual(name === "height" ? { kind: "number", value: 0 } : null);
    await w.model.refresh(w.target);
    const place = (await shown(w.model, w.target)).rows.find(({ id }) => id === w.places[0]);
    expect(place.values[w.twin] ?? []).not.toContain(full);
    expect(await value(columns.checkbox.id)).toBeNull();
    await sameAsBrowser(w.model, w.browser, w.selection);
    await sameAsBrowser(w.model, w.browser, w.target);
  });

  it("queues and sends an edit of an empty cell, and one that empties a cell", { timeout: 60_000 }, async () => {
    const w = await everyType();
    const { number, text, relation } = w.columns;
    w.f.instance.setOffline(true);
    // Checked against the empty cell, as the cell editors do.
    await w.model.setCells(w.selection, w.none, { [number.id]: 8, [relation.id]: [w.places[1]] }, { live: { [number.id]: null }, checkAdvancedChoices: true });
    await w.model.setCells(w.selection, w.full, { [text.id]: null, [relation.id]: null });
    const cellsOf = async () => {
      const { rows } = await shown(w.model, w.selection);
      return [w.none, w.full].map((id) =>
        [number, text, relation, w.computed.doubled].map((property) => rows.find((row) => row.id === id).values[property.id]),
      );
    };
    const wanted = [
      [8, null, [w.places[1]], { kind: "number", value: 16 }],
      [2, null, null, { kind: "number", value: 4 }],
    ];
    expect(await cellsOf()).toEqual(wanted);
    w.f.instance.setOffline(false);
    expect(await w.engine.sync()).toEqual({ phase: "idle" });
    expect(await w.engine.readNotSent()).toEqual([]);
    await w.model.refresh(w.selection);
    await w.model.refresh(w.target);
    expect(await cellsOf()).toEqual(wanted);
    await sameAsBrowser(w.model, w.browser, w.selection);
    await sameAsBrowser(w.model, w.browser, w.target);
  });

  it("loads a copy in the old form again, and keeps the edits that wait", { timeout: 60_000 }, async () => {
    const w = await everyType();
    const { number, text } = w.columns;
    // The copies as the version before wrote them, on the iPad and in the server's record of what it has.
    const old = new Map();
    for (const { databaseId } of [w.selection, w.target]) {
      const kept = await frames(w.replica, { databaseId });
      const { properties } = kept.get("schema");
      for (const [key, frame] of kept) if (frame.type === "row") old.set(key, JSON.stringify(twiceOver(frame, properties)));
    }
    await w.replica.write(function* (tx) {
      for (const [key, body] of old)
        yield* tx.run({ table: "database_frames" }, "UPDATE database_frames SET body = ?, bytes = ? WHERE key = ?", [body, Buffer.byteLength(body), key]);
    });
    const sqlite = w.f.instance.app.db.$client;
    // The server was started anew with this version: it knows the copies from its records alone.
    const later = Date.now() + 16 * 60_000;
    sqlite.prepare("UPDATE mobile_database_checkpoints SET payload = json_set(payload, '$.format', 4)").run();
    expect(sqlite.prepare("SELECT count(*) FROM mobile_database_checkpoints").pluck().get()).toBeGreaterThan(0);

    w.f.instance.setOffline(true);
    const wanted = await browserData(w.browser, w.selection);
    const local = await shown(w.model, w.selection);
    expect(local.rows.map(({ values }) => values)).toEqual(wanted.rows.map(({ values }) => values));
    await w.model.setCells(w.selection, w.none, { [number.id]: 8 });
    await w.model.setCells(w.selection, w.full, { [text.id]: null });
    // Somebody else changes other cells meanwhile.
    ok(await w.browser.patch(`${w.db}/rows/${w.half}`, { values: { [number.id]: 21 } }));
    w.f.instance.setOffline(false);

    await restarted(later, async () => {
      expect(await w.model.refresh(w.selection)).toBe("current");
      const paths = w.f.requests.map(({ path, status }) => [path.split("/").at(-1), status]);
      expect(paths.slice(paths.findLastIndex(([path]) => path === "changes"))).toEqual([
        ["changes", 409],
        ["projection", 200],
      ]);
      expect(await rowFrame(w.replica, w.selection, w.none)).not.toEqual(JSON.parse(old.get(JSON.stringify(["row", w.none]))));
      expect(await w.replica.read("SELECT stopped FROM database_copy_state WHERE stopped IS NOT NULL")).toEqual([]);
      // Not sent yet, and still there.
      const { rows } = await shown(w.model, w.selection);
      expect([w.none, w.half].map((id) => rows.find((row) => row.id === id).values[number.id])).toEqual([8, 21]);
      expect(await w.engine.sync()).toEqual({ phase: "idle" });
      expect(await w.engine.readNotSent()).toEqual([]);
      for (const selection of [w.selection, w.target]) expect(await w.model.refresh(selection)).toBe("current");
    });
    const cell = async (row, { id }) => ok(await w.browser.get(`${w.db}/rows/${row}`)).row.values[id];
    expect([await cell(w.none, number), await cell(w.full, text), await cell(w.half, number)]).toEqual([8, null, 21]);
    await sameAsBrowser(w.model, w.browser, w.selection);
    await sameAsBrowser(w.model, w.browser, w.target);
    for (const [key, body] of old)
      expect((await frames(w.replica, w.selection)).get(key) ?? (await frames(w.replica, w.target)).get(key)).not.toEqual(JSON.parse(body));
  });
});

/** Runs with the clock set ahead, past the time the server keeps an answer in memory. */
async function restarted(time, run) {
  vi.useFakeTimers({ now: time, toFake: ["Date"], shouldAdvanceTime: true });
  try {
    await run();
  } finally {
    vi.useRealTimers();
  }
}

/** Numbers from 0 to 1 that depend on the seed only. */
function random(seed) {
  let state = seed;
  return () => (state = (Math.imul(state, 1_664_525) + 1_013_904_223) >>> 0) / 2 ** 32;
}

// Set, clear, link and unlink, from both sides, where an item has one project only.
it.each([11, 402])("many small changes leave the same copy as loading it anew (seed %i)", { timeout: 120_000 }, async (seed) => {
  const next = random(seed);
  const below = (count) => Math.floor(next() * count);
  const pick = (list) => list[below(list.length)];
  const f = await fixture(cleanup);
  const { browser } = f;
  const workspaceId = await browser.personalWorkspace();
  const database = async (title) => ok(await browser.post("/api/databases", { workspaceId, parentId: null, title })).database.id;
  const [projects, tasks] = [await database("Projects"), await database("Tasks")];
  const add = async (db, name, type, config, twoWay) => ok(await browser.post(`/api/databases/${db}/properties`, { name, type, config, twoWay })).property;
  const project = await add(tasks, "Project", "relation", { databaseId: projects }, true);
  const related = await add(tasks, "Related", "relation", { databaseId: projects }, true);
  ok(await browser.put(`/api/databases/${tasks}/properties/${project.id}/meaning`, { single: true }));
  const options = ["a", "b"].map((id) => ({ id, name: id, color: "gray" }));
  const columns = {
    amount: (await add(tasks, "Amount", "number")).id,
    note: (await add(tasks, "Note", "text")).id,
    done: (await add(tasks, "Done", "checkbox")).id,
    stage: (await add(tasks, "Stage", "select", { options })).id,
    tags: (await add(tasks, "Tags", "multi_select", { options })).id,
    day: (await add(tasks, "Day", "date")).id,
  };
  const size = (await add(projects, "Size", "number")).id;
  await add(projects, "Total", "rollup", { relationPropertyId: project.config.twinPropertyId, targetPropertyId: columns.amount, rollupFunction: "sum" });
  await add(projects, "Notes", "rollup", {
    relationPropertyId: project.config.twinPropertyId,
    targetPropertyId: columns.note,
    rollupFunction: "show_original",
  });
  await add(tasks, "Doubled", "formula", { expression: 'prop("Amount") * 2' });
  await add(tasks, "Sizes", "rollup", { relationPropertyId: related.id, targetPropertyId: size, rollupFunction: "show_original" });
  const rows = async (db, names) => Promise.all(names.map(async (title) => ok(await browser.post(`/api/databases/${db}/rows`, { title })).row.id));
  const projectRows = await rows(projects, ["P1", "P2", "P3", "P4"]);
  const taskRows = await rows(
    tasks,
    Array.from({ length: 12 }, (_, i) => `T${i}`),
  );

  const account = await f.open(await f.connect());
  expect(await account.engine.sync()).toEqual({ phase: "idle" });
  const both = [{ databaseId: tasks }, { databaseId: projects }];
  await follow(account.model, ...both);

  const some = (ids, most) => [...new Set(Array.from({ length: 1 + below(most) }, () => pick(ids)))];
  const orEmpty = (value) => (next() < 0.4 ? null : value);
  const edits = [
    () => [tasks, pick(taskRows), columns.amount, orEmpty(below(50))],
    () => [tasks, pick(taskRows), columns.note, orEmpty(`note ${below(9)}`)],
    () => [tasks, pick(taskRows), columns.done, orEmpty(next() < 0.5)],
    () => [tasks, pick(taskRows), columns.stage, orEmpty(pick(["a", "b"]))],
    () => [tasks, pick(taskRows), columns.tags, orEmpty(some(["a", "b"], 2))],
    () => [tasks, pick(taskRows), columns.day, orEmpty({ start: `2030-01-0${1 + below(9)}`, end: null })],
    () => [tasks, pick(taskRows), project.id, orEmpty([pick(projectRows)])],
    () => [tasks, pick(taskRows), related.id, orEmpty(some(projectRows, 3))],
    () => [projects, pick(projectRows), project.config.twinPropertyId, orEmpty(some(taskRows, 4))],
    () => [projects, pick(projectRows), related.config.twinPropertyId, orEmpty(some(taskRows, 4))],
    () => [projects, pick(projectRows), size, orEmpty(below(9))],
  ];
  const { user } = ok(await browser.get("/api/auth/me"));
  // A device that loads everything anew each time, from a store that has nothing kept.
  const session = f.instance.app.db.$client.prepare("SELECT id FROM mobile_device_sessions").pluck().get();
  const anew = ({ databaseId }) => {
    const store = createDatabaseStore(f.instance.app.db, "another-secret");
    const read = store.read(() => ({ kind: "mobile", user, sessionId: session }), { databaseId }, "projection", 500);
    expect(read.more).toBe(false);
    return new Map(read.changes.map(({ key, frame }) => [key, frame]));
  };
  let emptied = 0;
  const asked = f.requests.length;
  for (let batch = 0; batch < 9; batch++) {
    for (let edit = 0; edit < 8; edit++) {
      const [db, row, column, value] = pick(edits)();
      if (value === null) emptied++;
      ok(await browser.patch(`/api/databases/${db}/rows/${row}`, { values: { [column]: value } }));
    }
    for (const selection of both) {
      expect(await account.model.refresh(selection)).toBe("current");
      const kept = await frames(account.replica, selection);
      expect(Object.fromEntries(kept), `after batch ${batch}`).toEqual(Object.fromEntries(copyOf(anew, selection, f.instance.app.db.$client)));
    }
    for (const selection of both) await sameAsBrowser(account.model, browser, selection);
  }
  expect(emptied).toBeGreaterThan(15);
  expect(f.requests.slice(asked).filter(({ path }) => path.endsWith("/projection"))).toEqual([]);
});

/** A new copy, without a trace of it on the server: the device's own cursor stays the last one. */
function copyOf(anew, selection, sqlite) {
  let copy;
  sqlite.exec("SAVEPOINT trial");
  try {
    copy = anew(selection);
  } finally {
    sqlite.exec("ROLLBACK TO trial; RELEASE trial");
  }
  return copy;
}
