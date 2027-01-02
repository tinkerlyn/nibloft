import {
  applyView,
  mobileDatabaseMembershipSchema,
  mobileDatabaseRows,
  mobileDatabaseSectionSchema,
  type DatabaseData,
  type DatabaseRow,
} from "@nibloft/shared";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { setAccessColumn } from "../src/access-columns.js";
import { deviceCopies, key, nothing, of, ok, sameAsBrowser, type Frames } from "./device-copies.js";
import { makeApp, usePartialDatabases } from "./helpers.js";
import { makeLeakTracker, SECRET, type LeakTracker } from "./project-leaks-data.js";
import { matrix, type Account } from "./project-leaks-matrix.js";

/**
 * The copy of a database on the iPad of somebody with one project of it. It has to be what the browser is sent: each copy is
 * brought up to date by the changes the server tells of, and compared with a new one and with the browser's answer.
 */

vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

type Json = Record<string, any>;
const readers = ["G", "E", "V", "H"] as const;
let app: FastifyInstance;
let tracker: LeakTracker;
/** Whoever reads more than a part: their answers aren't searched. */
const whole = new Set<Account>(["T", "O"]);
let copies: ReturnType<typeof deviceCopies>;
let later = 0;
const now = Date.now;

beforeAll(async () => {
  vi.spyOn(Date, "now").mockImplementation(() => now() + later);
  app = await makeApp(undefined, { RATE_LIMIT: "false" });
  tracker = await makeLeakTracker(app);
  copies = deviceCopies(app, tracker, { wait: () => void (later += 1_500), whole: (account) => whole.has(account) });
  await tracker.followProjects();
  // The item that came from B still had an option of it, which its readers would then know.
  await write(tracker.page.moved, { [tracker.column.area]: null });
}, 60_000);
beforeEach(() => usePartialDatabases());
afterAll(async () => {
  usePartialDatabases(false);
  vi.restoreAllMocks();
  await app.close();
});

const tested = new Set<string>();
const line = (place: string) => {
  tested.add(place);
  return place;
};

type Copies = ReturnType<typeof deviceCopies>;
const device: Copies["device"] = (...given) => copies.device(...given);
const copy: Copies["copy"] = (...given) => copies.copy(...given);
const browser: Copies["browser"] = (...given) => copies.browser(...given);

const move = async (id: string, project: string | null) =>
  void ok(await tracker.client.O.patch(`/api/databases/${tracker.page.items}/rows/${id}`, { values: { [tracker.column.project]: project ? [project] : [] } }));
const write = async (id: string, values: Json) => void ok(await tracker.client.O.patch(`/api/databases/${tracker.page.items}/rows/${id}`, { values }));
const add = async (title: string, project: string | null, values: Json = {}) =>
  ok(
    await tracker.client.O.post(`/api/databases/${tracker.page.items}/rows`, {
      title,
      values: { ...(project && { [tracker.column.project]: [project] }), ...values },
    }),
  ).row.id as string;

describe(line("The iPad's copy of a database"), () => {
  it("is what the browser is sent, row by row and value by value", async () => {
    const { page } = tracker;
    for (const account of readers) {
      const { frames } = await copy(account);
      sameAsBrowser(frames(), await browser(account), account);
      const rows = of(frames(), "row").map(({ row }) => row.id);
      expect(rows.sort(), account).toEqual([page.inA, page.alone, page.plain, page.moved].sort());
      const [presentation] = of(frames(), "presentation");
      expect(presentation).toMatchObject({ databaseId: page.items, version: null, document: { layouts: [{ id: "general" }] } });
      // No formula's text, and no cell marked for a hidden link.
      expect(JSON.stringify([...frames().values()])).not.toMatch(/"expression"|"cellAccess":\{"|"unavailable"/);
    }
    expect((await device("S", "projection", { databaseId: page.items })).statusCode).toBe(404);
  });

  it("holds a cell whose links are all hidden as an empty one", async () => {
    const { page, column } = tracker;
    const { frames } = await copy("E");
    const values = (id: string) => of(frames(), "row").find(({ row }) => row.id === id)!;
    expect(values(page.inA).row.values[column.blockedBy]).toEqual([page.plain]);
    for (const empty of [column.parent, column.sprint]) expect(values(page.inA).row.values).not.toHaveProperty(empty);
    expect(values(page.alone).computed[column.blockers]?.value).toEqual({ kind: "count", value: 1 });
  });

  it("tells nothing of a change to what is hidden", async () => {
    const { page, column, client } = tracker;
    const copies = new Map<Account, Awaited<ReturnType<typeof copy>>>();
    for (const account of readers) copies.set(account, await copy(account));
    const before = new Map([...copies].map(([account, one]) => [account, one.last()]));
    const another = await add(`${SECRET} another`, page.b);
    const changes = [
      () => write(page.inB, { [column.estimate]: 7 }),
      () => client.O.patch(`/api/pages/${page.b}`, { title: `${SECRET} project B, renamed` }),
      () => client.O.patch(`/api/pages/${page.sprint}`, { title: `${SECRET} sprint, renamed` }),
      () => move(another, page.unshared),
      () => client.O.post(`/api/databases/${page.items}/rows/${another}/move`, { before: page.inA }),
      () => client.O.post(`/api/databases/${page.items}/rows/${page.inB}/move`, { before: page.inA }),
      () => client.O.patch(`/api/databases/${page.items}/properties/${column.ofB}`, { name: `${SECRET} column, renamed` }),
      () => client.O.post(`/api/databases/${page.items}/views`, { name: `${SECRET} view`, type: "board" }),
      () => client.O.delete(`/api/pages/${another}`),
    ];
    for (const change of changes) {
      await change();
      for (const [account, one] of copies) {
        const answer = ok(await one.ask());
        const { watermark, cursor } = before.get(account)!;
        expect(answer, `${account}: ${change}`).toMatchObject({ changes: [], more: false, staleDependencies: [], watermark, cursor });
      }
    }
  });

  it("gets an item that enters the project, and loses one that leaves it", async () => {
    const { page, column, client } = tracker;
    const id = await add(`${SECRET} at first`, page.b, { [column.estimate]: 4 });
    const copies = new Map<Account, Awaited<ReturnType<typeof copy>>>();
    for (const account of readers) copies.set(account, await copy(account));
    ok(await client.O.patch(`/api/pages/${id}`, { title: "Comes and goes" }));
    for (const [, one] of copies) expect(await one.sync()).toEqual(nothing);
    await move(id, page.a);
    for (const [account, one] of copies) {
      const { came, gone } = await one.sync();
      expect([came.includes(key(id)), gone], account).toEqual([true, []]);
      sameAsBrowser(one.frames(), await browser(account), account);
    }
    await write(page.plain, { [column.blockedBy]: [id] });
    for (const [account, one] of copies) {
      await one.sync();
      sameAsBrowser(one.frames(), await browser(account), account);
    }
    await move(id, page.b);
    ok(await client.O.patch(`/api/pages/${id}`, { title: `${SECRET} again` }));
    for (const [account, one] of copies) {
      const { gone } = await one.sync();
      expect(gone, account).toContain(key(id));
      expect(JSON.stringify([...one.frames().values()]), account).not.toContain(id);
      sameAsBrowser(one.frames(), await browser(account), account);
    }
    ok(await client.O.delete(`/api/pages/${id}`));
    for (const [, one] of copies) expect(await one.sync()).toEqual(nothing);
    await write(page.plain, { [column.blockedBy]: [] });
  });

  it("starts over when a share of a project comes, changes or ends", async () => {
    const { page, share, unshare } = tracker;
    const more = ok(await tracker.client.O.post(`/api/databases/${page.projects}/rows`, { title: "Project C" })).row.id as string;
    const inC = await add("Item of C", more);
    let one = await copy("V");
    const startsOver = async () => {
      const answer = await one.ask();
      expect([answer.statusCode, answer.json().reason]).toEqual([409, "grants_changed"]);
      one = await copy("V");
      sameAsBrowser(one.frames(), await browser("V"), "V");
      return of(one.frames(), "row").map(({ row }) => [row.id, row.role]);
    };
    share("V", more, "viewer");
    expect(await startsOver()).toContainEqual([inC, undefined]);
    unshare("V", more);
    share("V", more, "editor");
    expect(await startsOver()).toContainEqual([inC, "editor"]);
    unshare("V", more);
    expect((await startsOver()).map(([id]) => id)).not.toContain(inC);
    // The last ones: the database is there for them no longer.
    for (const id of [page.a, page.empty]) unshare("V", id);
    expect((await one.ask()).json()).toMatchObject({ reason: "grants_changed" });
    expect((await device("V", "projection", { databaseId: page.items })).statusCode).toBe(404);
    for (const id of [page.a, page.empty]) share("V", id, "viewer");
  });

  it("sends no row again that was hidden between two parts of an answer", async () => {
    const { page, column } = tracker;
    const id = await add("Hidden halfway", page.a);
    const ask = (given: Json) => device("E", "projection", { databaseId: page.items, limit: "1", ...given });
    const first = ok(await ask({}));
    await move(id, page.b);
    const next = await ask({ generation: first.cursor.generation, position: first.cursor.position });
    expect([next.statusCode, next.json().reason]).toEqual([409, "grants_changed"]);
    // And the last part of a change once more, when the first answer got lost.
    await move(id, page.a);
    const one = await copy("E", {}, page.items, "500");
    await write(id, { [column.estimate]: 9 });
    expect(ok(await one.ask()).changes.map((change: Json) => change.key)).toContain(key(id));
    await move(id, page.b);
    expect((await one.ask()).json()).toMatchObject({ reason: "grants_changed" });
    ok(await tracker.client.O.delete(`/api/pages/${id}`));
  });

  it("is that of the whole for whoever reads it all, with or without a project of their own", async () => {
    for (const account of ["T", "O"] as const) {
      const { frames } = await copy(account);
      const data = await browser(account);
      expect(of(frames(), "schema")[0]).not.toHaveProperty("part");
      expect(mobileDatabaseRows(frames().values()).map(({ row }) => row.id)).toEqual(data.rows.map(({ id }) => id));
      const whole = await copy(account);
      usePartialDatabases(false);
      const off = await copy(account);
      // But for what T may write, which counts only while the switch is on.
      const [plain] = of(off.frames(), "schema");
      expect(plain).not.toHaveProperty("rights");
      expect(of(off.frames(), "row").filter(({ row }) => row.role)).toEqual([]);
      const without = (frames: Frames) =>
        [...frames.values()]
          .filter(({ type }) => type !== "presentation")
          .map((frame): object =>
            frame.type === "schema" ? { ...frame, rights: undefined } : frame.type === "row" ? { ...frame, row: { ...frame.row, role: undefined } } : frame,
          );
      expect(without(off.frames())).toEqual(without(whole.frames()));
      usePartialDatabases();
    }
  });

  it("says which items somebody may change who reads them all, and follows their shares", async () => {
    const { page, column } = tracker;
    const one = await copy("T");
    const rows = () => Object.fromEntries(of(one.frames(), "row").map(({ row }) => [row.id, row.role]));
    const beside = () => of(one.frames(), "schema")[0]!.rights;
    sameAsBrowser(one.frames(), await browser("T"), "T");
    expect(beside()).toMatchObject({ createIn: [page.a], accessPropertyId: column.project, limits: { kept: [column.project], readers: true } });
    expect(rows()).toMatchObject({ [page.inA]: "editor", [page.plain]: "editor", [page.inB]: undefined, [page.none]: undefined });
    expect((await copy("O")).frames().get("schema")).not.toHaveProperty("rights");

    // An item that enters and leaves the project: of the rows, it alone comes again.
    await move(page.none, page.a);
    expect((await one.sync()).came.filter((key) => key.startsWith('["row"'))).toEqual([key(page.none)]);
    expect(rows()[page.none]).toBe("editor");
    await move(page.none, null);
    expect((await one.sync()).came.filter((key) => key.startsWith('["row"'))).toEqual([key(page.none)]);
    expect(rows()[page.none]).toBeUndefined();

    // A share of theirs, without a change to any item: those of that project, and the columns.
    tracker.unshare("T", page.a);
    const told = await one.sync();
    expect(told.gone).toEqual([]);
    expect(told.came.sort()).toEqual([key(page.inA), key(page.alone), key(page.plain), key(page.moved), "schema"].sort());
    expect([beside(), ...Object.values(rows())].filter(Boolean)).toEqual([]);
    sameAsBrowser(one.frames(), await browser("T"), "T without a project");
    tracker.share("T", page.a, "editor");
    await one.sync();
    sameAsBrowser(one.frames(), await browser("T"), "T again");

    // The same together with a change to one item: the others come all the same.
    tracker.unshare("T", page.a);
    await move(page.none, page.b);
    expect((await one.sync()).came).toEqual(expect.arrayContaining([key(page.inA), key(page.plain), key(page.none), "schema"]));
    sameAsBrowser(one.frames(), await browser("T"), "T after both");
    tracker.share("T", page.a, "editor");
  });

  it("says in the copy of one item what its editor can't do with its cells", async () => {
    const { page, column } = tracker;
    const beside = async (account: Account, rowId: string, databaseId = page.items) => of((await copy(account, { rowId }, databaseId)).frames(), "schema")[0]!;
    for (const account of ["E", "T"] as const) expect((await beside(account, page.inA)).rights).toMatchObject({ createIn: expect.arrayContaining([page.a]), accessPropertyId: column.project, limits: { kept: [column.project] } });
    expect((await beside("S", page.alone)).rights).toMatchObject({ createIn: [], limits: { readers: true } });
    expect((await beside("E", page.a, page.projects)).rights).toMatchObject({ createIn: [], limits: { kept: [expect.any(String)] } });
    for (const account of ["G", "V", "O"] as const) expect(await beside(account, page.inA)).not.toHaveProperty("rights");
  });

  it("says what somebody may change after a share of theirs changed together with an item", async () => {
    const { client, ids } = tracker;
    const make = async (url: string, body: unknown, method = "POST") => ok(await client.O.request(method, url, body));
    const made = async (title: string) => (await make("/api/databases", { workspaceId: tracker.workspaceId, title })).database.id as string;
    const row = async (databaseId: string, title: string, values = {}) => (await make(`/api/databases/${databaseId}/rows`, { title, values })).row.id as string;
    const [projects, items, places] = [await made("Small projects"), await made("Small items"), await made("Places")];
    const project = (await make(`/api/databases/${items}/properties`, { name: "Project", type: "relation", config: { databaseId: projects } })).property.id as string;
    const place = (await make(`/api/databases/${items}/properties`, { name: "Place", type: "relation", config: { databaseId: places } })).property.id as string;
    await make(`/api/databases/${items}/properties/${project}/meaning`, { single: true }, "PUT");
    const mine = await row(projects, "Mine");
    const rows = [await row(items, "One", { [project]: [mine] }), await row(items, "Two", { [project]: [mine] }), await row(items, "Three")];
    app.db.transaction((tx) => setAccessColumn(tx, ids.O, items, project));
    for (const id of [projects, items, places]) tracker.share("T", id, "viewer");
    const roles = (one: Awaited<ReturnType<typeof copy>>) => of(one.frames(), "row").map((frame) => frame.row.role);
    const rename = (id: string, title: string) => make(`/api/pages/${id}`, { title }, "PATCH");

    const one = await copy("T", {}, items);
    expect(roles(one)).toEqual([undefined, undefined, undefined]);
    for (const role of ["commenter", "editor"] as const) {
      tracker.unshare("T", mine);
      tracker.share("T", mine, role);
      await rename(rows[2]!, "Three, renamed for a " + role);
      await one.sync();
      expect(roles(one)).toEqual([role, role, undefined]);
    }

    // Of the places they have one only, and another changes, which they can't see.
    const [here, there] = [await row(places, "Here"), await row(places, `${SECRET} place`)];
    await make(`/api/databases/${items}/rows/${rows[0]}`, { values: { [place]: [here] } }, "PATCH");
    tracker.unshare("T", places);
    tracker.share("T", here, "viewer");
    const other = await copy("T", {}, items);
    expect(roles(other)).toEqual(["editor", "editor", undefined]);
    tracker.unshare("T", mine);
    await rename(there, `${SECRET} place, renamed`);
    await other.sync();
    expect(roles(other)).toEqual([undefined, undefined, undefined]);
  });

  it("opens although the database has more rows than a device can hold", async () => {
    const { page, column } = tracker;
    const sql = app.db.$client;
    sql
      .prepare(
        `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 5001)
         INSERT INTO pages(id, parent_id, workspace_id, kind, title, position, props, created_at, updated_at)
         SELECT 'many-' || i, ?, ?, 'row', ? || i, 1000 + i, json_object(?, json_array(?)), 0, 0 FROM n`,
      )
      .run(page.items, tracker.workspaceId, `${SECRET} `, column.project, page.b);
    expect((await device("T", "projection", { databaseId: page.items })).json()).toMatchObject({ error: "database_projection_too_large" });
    const one = await copy("E");
    sameAsBrowser(one.frames(), await browser("E"), "E");
    expect(await one.sync()).toEqual(nothing);
    const exported = await app.inject({ method: "GET", url: `/api/databases/${page.items}/export`, headers: await tracker.device("E") });
    expect(exported.statusCode).toBe(200);
    sql.prepare("DELETE FROM pages WHERE id LIKE 'many-%'").run();
  });

  it("opens although an item has more links, and the database more columns, than a device can hold", async () => {
    const { client, page, column } = tracker;
    const sql = app.db.$client;
    const id = await add("Much hidden", page.a);
    // More than are sent at most, in number and in length.
    const many = `WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 230000) SELECT json_group_array('hidden-row-with-the-length-' || (100000000 + i)) FROM n`;
    sql.prepare(`UPDATE pages SET props = json_set(props, '$."' || ? || '"', json((${many}))) WHERE id = ?`).run(column.sprint, id);
    const before = ok(await client.O.get(`/api/databases/${page.items}/presentation`));
    const columns = Array.from({ length: 130 }, (_, i) => `hidden-column-${i}`);
    for (const one of columns)
      sql
        .prepare("INSERT INTO database_properties(id, database_id, name, type, config, position, created_at) VALUES (?, ?, ?, 'text', '{}', 900, 0)")
        .run(one, page.items, `${SECRET} ${one}`);
    const ofB = { propertyId: column.project, isAnyOf: [page.b] };
    const properties = { ...before.document.properties, ...Object.fromEntries(columns.map((one) => [one, ofB])) };
    const limited = ok(
      await client.O.put(`/api/databases/${page.items}/presentation`, { baseVersion: before.version, document: { ...before.document, properties } }),
    );
    const one = await copy("E");
    const data = await browser("E");
    sameAsBrowser(one.frames(), data, "E");
    expect(data.rows.map((row) => row.id)).toContain(id);
    expect(JSON.stringify([...one.frames().values()])).not.toMatch(/hidden-(row|column)/);
    ok(await client.O.put(`/api/databases/${page.items}/presentation`, { baseVersion: limited.version, document: before.document }));
    sql.prepare("DELETE FROM database_properties WHERE id LIKE 'hidden-column-%'").run();
    sql.prepare("DELETE FROM pages WHERE id = ?").run(id);
  });

  it("counts the columns they are sent, and the databases these lead to", async () => {
    const { client, page, column, workspaceId } = tracker;
    const address = `/api/databases/${page.items}`;
    const columnOf = app.db.$client.prepare(
      "INSERT INTO database_properties(id, database_id, name, type, config, position, created_at) VALUES (?, ?, ?, ?, ?, 900, 0)",
    );
    const without = (name: string) => app.db.$client.prepare("DELETE FROM database_properties WHERE id LIKE ?").run(`${name}-%`);
    const before = ok(await client.O.get(`${address}/presentation`));
    const hidden = Array.from({ length: 33 }, (_, i) => `leading-${i}`);
    for (const id of hidden) {
      const databaseId = ok(await client.O.post("/api/databases", { workspaceId, title: `${SECRET} ${id}` })).database.id;
      columnOf.run(id, page.items, `${SECRET} ${id}`, "relation", JSON.stringify({ databaseId }));
    }
    const ofB = { propertyId: column.project, isAnyOf: [page.b] };
    const properties = { ...before.document.properties, ...Object.fromEntries(hidden.map((id) => [id, ofB])) };
    const limited = ok(await client.O.put(`${address}/presentation`, { baseVersion: before.version, document: { ...before.document, properties } }));
    sameAsBrowser((await copy("E")).frames(), await browser("E"), "E");
    ok(await client.O.put(`${address}/presentation`, { baseVersion: limited.version, document: before.document }));
    without("leading");

    for (let i = 0; i < 130; i++) columnOf.run(`sent-${i}`, page.items, `Column ${i}`, "text", "{}");
    expect((await browser("E")).properties.map(({ id }) => id)).toContain("sent-129");
    expect((await device("E", "projection", { databaseId: page.items })).statusCode).toBe(413);
    without("sent");
  });

  it("has a section of the items' own layout that shows items", async () => {
    const { client, page, column } = tracker;
    const address = `/api/databases/${page.items}/presentation`;
    const before = ok(await client.O.get(address));
    const viewId = (await browser("O")).views[0]!.id;
    const document = structuredClone(before.document);
    document.layouts[1].tabs[0].main.push({ id: "others", kind: "view", title: "Others", folded: false, databaseId: page.items, viewId, within: column.blockedBy });
    const changed = ok(await client.O.put(address, { baseVersion: before.version, document }));
    for (const account of readers) {
      expect(ok(await client[account].get(`${address}?row=${page.inA}`)).document.layouts, account).toHaveLength(1);
      const { frames } = await copy(account);
      expect(JSON.stringify(of(frames(), "presentation")[0]!.document), account).toContain('"Others"');
    }
    ok(await client.O.put(address, { baseVersion: changed.version, document: before.document }));
  });

  it("keeps the browser's tag of a database that links to items when something hidden links to one of these", async () => {
    const { client, page, column } = tracker;
    const tag = async () => (await client.E.get(`/api/databases/${page.reports}`)).headers.etag;
    const before = await tag();
    expect(before).toBeTruthy();
    for (const how of ["add", "remove"]) {
      later += 2_000;
      await write(page.inB, { [column.blocks]: { [how]: [page.plain] } });
      expect(await tag(), how).toBe(before);
    }
  });

  it("marks no cell of a linked item that has hidden links", async () => {
    const { client, page, column } = tracker;
    // Worked out from what the linked items are blocked by themselves.
    const rollup = async (databaseId: string, relationPropertyId: string) =>
      ok(
        await client.O.post(`/api/databases/${databaseId}/properties`, {
          name: "Texts",
          type: "rollup",
          config: { relationPropertyId, targetPropertyId: column.text, rollupFunction: "show_original" },
        }),
      ).property.id as string;
    await write(page.plain, { [column.blockedBy]: { add: [page.inB] } });
    const itemsOf = ok(await client.O.get(`/api/databases/${page.reports}/properties`)).properties.find(({ type }: Json) => type === "relation").id as string;
    const made: [databaseId: string, propertyId: string][] = [
      [page.items, await rollup(page.items, column.blockedBy)],
      [page.reports, await rollup(page.reports, itemsOf)],
    ];
    // And from what a report, which they read, says of its items.
    const property = async (databaseId: string, body: Json) => {
      const { id } = ok(await client.O.post(`/api/databases/${databaseId}/properties`, body)).property as { id: string };
      made.unshift([databaseId, id]);
      return id;
    };
    const length = await property(page.reports, { name: "Length", type: "formula", config: { expression: 'length(prop("Items"))' } });
    const reported = await property(page.items, { name: "Reported in", type: "relation", config: { databaseId: page.reports } });
    await property(page.items, {
      name: "Lengths",
      type: "rollup",
      config: { relationPropertyId: reported, targetPropertyId: length, rollupFunction: "show_original" },
    });
    await write(page.plain, { [reported]: [page.noReport] });
    const marksNothing = (frames: Frames) => {
      expect(JSON.stringify([...frames.values()])).not.toContain("unavailable");
      const columns = [...of(frames, "schema"), ...of(frames, "relatedSchema")].filter(({ databaseId }) => databaseId === page.items);
      expect(JSON.stringify(columns)).not.toContain('"expression"');
    };
    const one = await copy("E");
    sameAsBrowser(one.frames(), await browser("E"), "E");
    marksNothing(one.frames());
    for (const [databaseId, rowId] of [
      [page.items, page.inA],
      [page.projects, page.a],
    ] as const)
      marksNothing((await copy("E", { rowId }, databaseId)).frames());
    // In a database that they read as a whole, neither.
    const reports = (await copy("E", {}, page.reports)).frames();
    const related = of(reports, "relatedRow");
    expect(related.map(({ raw }) => raw.id)).toContain(page.plain);
    expect(JSON.stringify(related)).not.toContain("unavailable");
    expect(JSON.stringify(of(reports, "relatedSchema"))).not.toContain('"expression"');
    for (const [databaseId, id] of made) ok(await client.O.delete(`/api/databases/${databaseId}/properties/${id}`));
    await write(page.plain, { [column.blockedBy]: { remove: [page.inB] } });
  });

  it("follows the shares of projects in a database whose items don't link to each other, for who reads all projects, too", async () => {
    const { client, ids, workspaceId, page, share, unshare } = tracker;
    const tasks = ok(await client.O.post("/api/databases", { workspaceId, title: "Tasks" })).database.id as string;
    const { property } = ok(
      await client.O.post(`/api/databases/${tasks}/properties`, { name: "Project", type: "relation", config: { databaseId: page.projects }, twoWay: false }),
    );
    ok(await client.O.put(`/api/databases/${tasks}/properties/${property.id}/meaning`, { single: true }));
    app.db.transaction((tx) => setAccessColumn(tx, ids.O, tasks, property.id));
    const task = async (title: string, project: string | null) =>
      ok(await client.O.post(`/api/databases/${tasks}/rows`, { title, values: project ? { [property.id]: [project] } : {} })).row.id as string;
    const put = async (id: string, project: string | null) =>
      void ok(await client.O.patch(`/api/databases/${tasks}/rows/${id}`, { values: { [property.id]: project ? [project] : [] } }));
    const inA = await task("Task of A", page.a);
    const hidden = await task(`${SECRET} task`, null);
    // V reads all projects as a whole, so that only their part of the tasks tells what they have.
    whole.add("V");
    share("V", page.projects, "viewer");
    let one = await copy("V", {}, tasks);
    const rows = () => of(one.frames(), "row").map(({ row }) => [row.id, row.role]);
    expect(rows()).toEqual([[inA, undefined]]);
    for (let i = 0; i < 3; i++) {
      ok(await client.O.patch(`/api/pages/${hidden}`, { title: `${SECRET} task ${i}` }));
      expect(await one.sync()).toEqual(nothing);
    }
    // A section for a database that they are given at the same moment as something changes that they can't read.
    const other = ok(await client.O.post("/api/databases", { workspaceId, title: "Meetings" })).database.id as string;
    const section = { id: "s", kind: "view", title: "Meetings", folded: false, databaseId: other, viewId: (await browser("O", {}, other)).views[0]!.id };
    const document = { format: 1, layouts: [{ id: "l", name: "", tabs: [{ id: "t", name: "", main: [section], side: [] }] }], properties: {} };
    ok(await client.O.put(`/api/databases/${tasks}/presentation`, { baseVersion: 0, document }));
    await one.sync();
    expect(JSON.stringify(of(one.frames(), "presentation"))).not.toContain(other);
    share("V", other, "viewer");
    ok(await client.O.patch(`/api/pages/${hidden}`, { title: `${SECRET} task then` }));
    await one.sync();
    expect(JSON.stringify(of(one.frames(), "presentation"))).toContain(other);
    // Changes of what they can't read never make the server work the copy out again, which it does so many times a minute.
    const time = later;
    for (let i = 0; i < 45; i++) {
      app.db.$client.prepare("UPDATE pages SET title = ? WHERE id = ?").run(`${SECRET} task again ${i}`, hidden);
      expect(ok(await one.ask()).changes).toEqual([]);
      later = time;
    }
    unshare("V", page.a);
    share("V", page.a, "editor");
    const answer = await one.ask();
    expect([answer.statusCode, answer.json().reason]).toEqual([409, "grants_changed"]);
    one = await copy("V", {}, tasks);
    expect(rows()).toEqual([[inA, "editor"]]);
    // The last part of an answer once more, with a row that they can't read since.
    await put(hidden, page.a);
    const wide = await copy("V", {}, tasks, "500");
    ok(await client.O.patch(`/api/pages/${hidden}`, { title: "Shown" }));
    expect(ok(await wide.ask()).changes.map((change: Json) => change.key)).toContain(key(hidden));
    await put(hidden, null);
    expect((await wide.ask()).json()).toMatchObject({ reason: "grants_changed" });
    unshare("V", page.a);
    unshare("V", page.projects);
    share("V", page.a, "viewer");
    whole.delete("V");
    ok(await client.O.delete(`/api/pages/${tasks}`));
  });

  it("has another tag in the browser when a template they are sent is renamed", async () => {
    const { client, page } = tracker;
    const url = `/api/databases/${page.items}`;
    const { etag } = (await client.E.get(url)).headers;
    ok(await client.O.patch(`/api/pages/${page.template}`, { title: "Bug" }));
    const answer = await client.E.request("GET", url, undefined, { "if-none-match": etag as string });
    expect(ok(answer).database.templates).toMatchObject([{ id: page.template, title: "Bug" }]);
    ok(await client.O.patch(`/api/pages/${page.template}`, { title: "" }));
  });

  it("has no proofs of the columns, which name all of them", async () => {
    for (const account of readers) {
      const answer = ok(await device(account, "projection", { databaseId: tracker.page.items, propertyRevisions: "1" }));
      expect(answer, account).not.toHaveProperty("propertyRevisions");
    }
    expect(ok(await device("O", "projection", { databaseId: tracker.page.items, propertyRevisions: "1" }))).toHaveProperty("propertyRevisions");
  });

  it("names the rows of its views as the browser does", async () => {
    const { client, page, column, workspaceId, share, unshare } = tracker;
    const host = await client.O.createPage(workspaceId, "Work");
    const owner = { pageId: host, blockId: "work" };
    const make = async (name: string, config: Json) => {
      const { id } = ok(await client.O.post(`/api/databases/${page.items}/views`, { name, type: "table", owner })).view;
      ok(await client.O.patch(`/api/databases/${page.items}/views/${id}`, { config }));
      return id as string;
    };
    const told = await make("By number", {
      sorts: [
        { propertyId: column.progress, direction: "desc" },
        { propertyId: column.ofB, direction: "asc" },
      ],
      filters: [{ propertyId: column.blockers, operator: "gte", value: 0 }],
    });
    const secret = await make(`${SECRET} view`, { filters: [{ propertyId: column.project, operator: "contains", rowIds: [page.b] }] });
    for (const account of readers) {
      share(account, host, account === "E" ? "editor" : "viewer");
      const one = await copy(account, owner);
      const data = await browser(account, owner);
      sameAsBrowser(one.frames(), data, account);
      expect(of(one.frames(), "schema")[0]!.linked).toEqual({ ...owner, canEditViews: account === "E", inherited: false });
      expect(data.views.map(({ id }) => id)).toEqual([told]);
      for (const view of [told, secret]) {
        const answer = mobileDatabaseMembershipSchema.parse(ok(await device(account, "membership", { databaseId: page.items, ...owner, views: view })));
        const expected = applyView({ ...data, me: tracker.ids[account], page: host }, data.views[0]!.config, new Date()).map(({ id }) => id);
        expect(answer.views[0]).toMatchObject(view === told ? { state: "listed", rows: expected } : { state: "unknown" });
      }
      unshare(account, host);
      expect((await one.ask()).json(), account).not.toHaveProperty("changes");
    }
    ok(await client.O.delete(`/api/pages/${host}`));
  });

  it("names the page of a view only where a column they are sent can name it", async () => {
    const { client, page, column } = tracker;
    const note = ok(
      await client.O.post(`/api/databases/${page.items}/properties`, { name: `${SECRET} notes`, type: "relation", config: { databaseId: page.notes } }),
    ).property.id as string;
    const { version, document } = ok(await client.O.get(`/api/databases/${page.items}/presentation`));
    const properties = { ...document.properties, [note]: { propertyId: column.project, isAnyOf: [page.b] } };
    const limited = ok(await client.O.put(`/api/databases/${page.items}/presentation`, { baseVersion: version, document: { ...document, properties } }));
    const owner = { pageId: page.elsewhere, blockId: "items" };
    ok(await client.O.post(`/api/databases/${page.items}/views`, { name: "Here", type: "table", owner }));
    const one = await copy("E", owner);
    sameAsBrowser(one.frames(), await browser("E", owner), "E");
    expect(of(one.frames(), "relatedRow").map(({ raw }) => raw.id)).not.toContain(page.elsewhere);
    ok(await client.O.put(`/api/databases/${page.items}/presentation`, { baseVersion: limited.version, document }));
    ok(await client.O.delete(`/api/databases/${page.items}/properties/${note}`));
  });

  it("is the same after any changes as one that is read anew", async () => {
    const { page, column, client } = tracker;
    let state = 7;
    const random = (below: number) => (state = (state * 48_271) % 2_147_483_647) % below;
    const any = <T>(list: readonly T[]) => list[random(list.length)]!;
    const made: string[] = [];
    for (const project of [page.a, page.a, page.b, page.unshared, null]) made.push(await add(`${SECRET} item`, project));
    const projects = new Map<string, string | null>();
    const readable = (id: string) => [page.a, page.empty].includes(projects.get(id) ?? "");
    const named = async (id: string) => void ok(await client.O.patch(`/api/pages/${id}`, { title: `${readable(id) ? "" : `${SECRET} `}item ${random(100)}` }));
    const held = new Map<Account, Awaited<ReturnType<typeof copy>>>();
    for (const id of made) {
      projects.set(id, ok(await client.O.get(`/api/databases/${page.items}/rows/${id}`)).row.values[column.project]?.[0] ?? null);
      await named(id);
    }
    for (const account of ["G", "E"] as const) held.set(account, await copy(account, {}, page.items, "500"));
    const steps = [
      async (id: string) => {
        const to = any([page.a, page.a, page.empty, page.b, page.unshared, null]);
        // Its name is hidden for as long as the item is.
        const shown = to === page.a || to === page.empty;
        if (!shown) await move(id, to);
        projects.set(id, to);
        await named(id);
        if (shown) await move(id, to);
      },
      (id: string) => named(id),
      (id: string) => write(id, { [column.estimate]: random(50) }),
      (id: string) => write(id, { [column.area]: "everywhere" }),
      (id: string) => write(id, { [column.blockedBy]: [any(made)].filter((other) => other > id) }),
      async (id: string) => void ok(await client.O.post(`/api/databases/${page.items}/rows/${id}/move`, { before: any(made.filter((other) => other !== id)) })),
      async (id: string) => {
        ok(await client.O.delete(`/api/pages/${id}`));
        if (random(2)) for (const [, one] of held) await one.sync();
        ok(await client.O.post(`/api/pages/${id}/restore`));
      },
    ];
    for (let i = 0; i < 40; i++) {
      await any(steps)(any(made));
      if (random(3) === 0) continue;
      for (const [account, one] of held) {
        await one.sync();
        sameAsBrowser(one.frames(), await browser(account), `${account} after ${i}`);
      }
    }
    for (const id of made) ok(await client.O.delete(`/api/pages/${id}`));
  });

  it("is narrowed the same way for one item alone", async () => {
    const { page } = tracker;
    for (const account of [...readers, "S"] as const)
      for (const [databaseId, rowId] of account === "S"
        ? [[page.items, page.alone]]
        : [
            [page.items, page.inA],
            [page.projects, page.a],
          ]) {
        const { frames, sync } = await copy(account, { rowId }, databaseId);
        const [row] = of(frames(), "row");
        expect([row!.row.id, row!.after]).toEqual([rowId, null]);
        expect(JSON.stringify([...frames().values()])).not.toContain('"expression"');
        // The columns are counted among those they get.
        const columns = of(frames(), "schema")[0]!.properties;
        expect(columns.map(({ position }) => position)).toEqual([...columns.keys()]);
        expect(await sync()).toEqual(nothing);
      }
  });

  it("has the key of an item shared alone, whose project they can't read", async () => {
    const { page } = tracker;
    // With a project of their own they get a copy of their part, and this item in it.
    tracker.share("S", page.empty, "viewer");
    try {
      const { frames } = await copy("S");
      const data = await browser("S");
      expect(data.rows.map(({ id, keys }) => [id, Object.values(keys ?? {})])).toEqual([[page.alone, ["A-3"]]]);
      sameAsBrowser(frames(), data, "S");
    } finally {
      tracker.unshare("S", page.empty);
    }
  });

  it("has no key that an item got before its project, when that project has none", async () => {
    const { client, page } = tracker;
    const withoutKey = ok(await client.O.post(`/api/databases/${page.projects}/rows`, { title: `${SECRET} without a key` })).row.id as string;
    const id = await add("Earlier", null);
    await move(id, withoutKey);
    tracker.share("S", id, "viewer");
    tracker.share("S", page.empty, "viewer");
    try {
      const { frames } = await copy("S");
      const data = await browser("S");
      expect(data.rows.find((row) => row.id === id)?.keys).toBeUndefined();
      sameAsBrowser(frames(), data, "S");
    } finally {
      tracker.unshare("S", page.empty);
      tracker.unshare("S", id);
    }
  });

  it("is exported like the page in the browser", async () => {
    const { page, client } = tracker;
    for (const account of ["G", "S"] as const) {
      const url = `/api/databases/${page.items}/export`;
      const headers = await tracker.device(account);
      const [here, there] = [await app.inject({ method: "GET", url, headers }), await client[account].get(url)];
      expect([here.statusCode, here.body], account).toEqual([there.statusCode, there.body]);
      expect(here.statusCode).toBe(account === "G" ? 200 : 404);
    }
    usePartialDatabases(false);
    expect((await app.inject({ method: "GET", url: `/api/databases/${page.items}/export`, headers: await tracker.device("G") })).statusCode).toBe(404);
  });

  it("offers people to those who may change an item, and to nobody else", async () => {
    const statuses = async (account: Account) => (await device(account, "people", { databaseId: tracker.page.items })).statusCode;
    expect(await Promise.all((["G", "V", "S", "E", "H", "T", "O"] as const).map(statuses))).toEqual([404, 404, 404, 200, 200, 404, 200]);
    const { page, share, unshare } = tracker;
    // The editor of a project that has no items yet.
    unshare("V", page.empty);
    share("V", page.empty, "editor");
    expect(await statuses("V")).toBe(200);
    unshare("V", page.empty);
    share("V", page.empty, "viewer");
    // The editor of one item, with a project to read.
    share("S", page.empty, "viewer");
    expect(await statuses("S")).toBe(200);
    unshare("S", page.empty);
    usePartialDatabases(false);
    expect(await Promise.all((["E", "T", "O"] as const).map(statuses))).toEqual([404, 404, 200]);
  });
});

describe(line("A section with items on a page, and a copy of a part, on the iPad"), () => {
  let own: string;
  beforeAll(async () => {
    usePartialDatabases();
    const { client, page, column } = tracker;
    own = (await browser("O")).views[0]!.id;
    const section = { id: "items", kind: "view", title: "Items", folded: false, databaseId: page.items, viewId: own, within: column.project };
    const text = { id: "text", kind: "text", title: "", folded: false };
    const { version } = ok(await client.O.get(`/api/databases/${page.projects}/presentation`));
    const document = { format: 1, layouts: [{ id: "l", name: "", tabs: [{ id: "t", name: "", main: [section, text], side: [] }] }], properties: {} };
    ok(await client.O.put(`/api/databases/${page.projects}/presentation`, { baseVersion: version, document }));
  });

  it("is on the page of their project, and not for whoever has the project without its items", async () => {
    const { page } = tracker;
    for (const account of readers) {
      const project = await copy(account, { rowId: page.a }, page.projects);
      const sections = ({ frames }: typeof project) => JSON.stringify(of(frames(), "presentation")[0]!.document);
      expect(sections(project), account).toContain(page.items);
      const answer = mobileDatabaseSectionSchema.parse(ok(await device(account, "section", { databaseId: page.items, page: page.a, section: "items" })));
      const shown = ok(await tracker.client[account].get(`/api/databases/${page.items}?page=${page.a}&section=items`)).database as DatabaseData;
      expect(answer.view, account).toEqual(shown.views[0]);
      const { frames } = await copy(account);
      const ids = (rows: DatabaseRow[]) =>
        applyView({ ...shown, rows, me: tracker.ids[account], page: page.a, within: tracker.column.project }, shown.views[0]!.config, new Date()).map(
          ({ id }) => id,
        );
      expect(ids(mobileDatabaseRows(frames().values()).map(({ row }) => row)), account).toEqual(ids(shown.rows));
      // Without the tracker, the page is as it was before there was the section.
      usePartialDatabases(false);
      expect(sections(await copy(account, { rowId: page.a }, page.projects)), account).not.toContain(page.items);
      usePartialDatabases();
    }
  });

  it("comes to the copy of all projects with the first share of one", async () => {
    const { page, share, unshare } = tracker;
    // S reads the names of all projects then.
    whole.add("S");
    share("S", page.projects, "viewer");
    const one = await copy("S", {}, page.projects, "500");
    const sections = () => JSON.stringify(of(one.frames(), "presentation")[0]!.document);
    expect(sections()).not.toContain(page.items);
    share("S", page.a, "viewer");
    expect((await one.ask()).json()).toMatchObject({ reason: "grants_changed" });
    const next = await copy("S", {}, page.projects, "500");
    expect(JSON.stringify(of(next.frames(), "presentation")[0]!.document)).toContain(page.items);
    unshare("S", page.a);
    unshare("S", page.projects);
    whole.delete("S");
  });

  it("comes to the copy of a database that has no column for it", async () => {
    const { client, page, share, unshare } = tracker;
    const section = { id: "items", kind: "view", title: "Items", folded: false, databaseId: page.items, viewId: own };
    const document = { format: 1, layouts: [{ id: "l", name: "", tabs: [{ id: "t", name: "", main: [section], side: [] }] }], properties: {} };
    const lone = ok(await client.O.post("/api/databases", { workspaceId: tracker.workspaceId, title: "Meetings" })).database.id as string;
    ok(await client.O.put(`/api/databases/${lone}/presentation`, { baseVersion: 0, document }));
    whole.add("S");
    share("S", lone, "viewer");
    const one = await copy("S", {}, lone, "500");
    const sections = () => JSON.stringify(of(one.frames(), "presentation")[0]!.document);
    expect(sections()).not.toContain(page.items);
    share("S", page.a, "viewer");
    await one.sync();
    expect(sections()).toContain(page.items);
    unshare("S", page.a);
    await one.sync();
    expect(sections()).not.toContain(page.items);
    whole.delete("S");
    ok(await client.O.delete(`/api/pages/${lone}`));
  });
});

it("stands for all lines of the matrix that name this file", () => {
  expect([...tested].sort()).toEqual(
    matrix
      .filter(({ suite }) => suite === "copy")
      .map(({ place }) => place)
      .sort(),
  );
});
