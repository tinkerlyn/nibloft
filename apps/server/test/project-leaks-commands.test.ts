import { createHmac } from "node:crypto";
import { and, eq } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { timeOrderedId } from "../src/audit.js";
import { pages } from "../src/db/schema.js";
import { mobileGeneration } from "../src/mobile/commands/generation.js";
import { definitionTokens, readDefinition } from "../src/mobile/parity/actions/definitions.js";
import { canonicalPayloadHash } from "../src/page-creation.js";
import { makeApp, usePartialDatabases } from "./helpers.js";
import { edit, fingerprint, prefix, uuidAt } from "./mobile-personal-test-helpers.js";
import { makeLeakTracker, SECRET, withoutTrace, type LeakTracker } from "./project-leaks-data.js";
import { matrix, type Account } from "./project-leaks-matrix.js";

/**
 * What the iPad of somebody with one project, or with one item, is told when it asks what its changes are based on, when a
 * change is refused or comes too late, and when it sends one again. That the changes themselves follow the rules of the browser
 * is tested with them, in `project-leaks-writes.test.ts`.
 */

type Json = Record<string, any>;
const PATH = "/api/mobile/v1/commands";
const editors = ["E", "H", "S"] as const;
let app: FastifyInstance;
let tracker: LeakTracker;
/** An item of project A, which S has alone too, that hidden items are linked to in every way. */
let own: string;
let talks: string;

const ok = (answer: LightMyRequestResponse): Json => {
  expect(answer.statusCode, answer.body).toBe(200);
  return answer.json();
};
const told = (answer: LightMyRequestResponse) => [answer.statusCode, answer.body];
const url = (id: string) => `/api/databases/${tracker.page.items}/rows/${id}`;
/** By the owner, in the browser. */
const write = async (id: string, values: Json) => void ok(await tracker.client.O.patch(url(id), { values }));
const add = async (title: string, project: string, values: Json = {}) =>
  ok(await tracker.client.O.post(`/api/databases/${tracker.page.items}/rows`, { title, values: { [tracker.column.project]: [project], ...values } })).row
    .id as string;
const cell = (id: string, column: string) => (app.db.select({ props: pages.props }).from(pages).where(eq(pages.id, id)).get()!.props ?? {})[column] ?? null;
const everything = () => JSON.stringify(app.db.$client.prepare("SELECT id, parent_id, title, props, position, deleted_at FROM pages ORDER BY id").all());

/** From the account's iPad. Every answer to somebody without the whole database is looked through. */
async function ask(account: Account, method: "GET" | "POST", path: string, payload?: Json) {
  const answer = await app.inject({ method, url: path, headers: await tracker.device(account), ...(payload && { payload }) });
  if (account !== "O" && account !== "T") withoutTrace(tracker, `${JSON.stringify(answer.headers)}\n${answer.body}`, `${account}: ${path}`);
  return answer;
}
const revisions = (account: Account, id: string, more: Record<string, string> = {}) =>
  ask(account, "GET", `${PATH}/revisions?${new URLSearchParams({ id, ...more })}`);
const envelope = (type: string, payload: object, base: object = {}) => ({ id: timeOrderedId(), type, dependsOn: [], base, payload });
const send = async (account: Account, command: object) =>
  ok(await ask(account, "POST", PATH, { incarnation: mobileGeneration(app.db), commands: [command] })).outcomes[0] as Json;
const setCells = (id: string, values: Json, fields: Json = {}) =>
  envelope(
    "row.setCells",
    { id, databaseId: tracker.page.items, values },
    Object.fromEntries(Object.keys(values).flatMap((column) => (fields[`p:${column}`] ? [[`p:${column}`, fields[`p:${column}`].revision]] : []))),
  );
const said = ({ id: _id, ...outcome }: Json) => outcome;

beforeAll(async () => {
  app = await makeApp(undefined, { RATE_LIMIT: "false" });
  tracker = await makeLeakTracker(app);
  await tracker.followProjects();
  const { client, page, column, share } = tracker;
  await write(page.moved, { [column.area]: null });
  const { property } = ok(
    await client.O.post(`/api/databases/${page.items}/properties`, { name: "Discussed in", type: "relation", config: { databaseId: page.notes } }),
  );
  talks = property.id;
  own = await add("Own", page.a, { [column.blockedBy]: [page.plain], [talks]: [page.elsewhere], [column.estimate]: 1 });
  share("S", own, "editor");
  share("S", page.plain, "viewer");
}, 60_000);
beforeEach(() => usePartialDatabases());
afterAll(async () => {
  usePartialDatabases(false);
  await app.close();
});

const tested = new Set<string>();
const line = (place: string) => {
  tested.add(place);
  return place;
};

/** Everything that somebody hidden can do to the cells of `own`, and how it is undone. */
const hiddenChanges = () => {
  const { page, column } = tracker;
  const both = (id: string, name: string, linked: string): [string, () => Promise<void>, () => Promise<void>] => [
    name,
    () => write(own, { [id]: { add: [linked] } }),
    () => write(own, { [id]: { remove: [linked] } }),
  ];
  return [
    both(column.blockedBy, "a hidden item beside one they see", page.inB),
    both(column.blocks, "a hidden item in an empty cell", page.none),
    both(column.children, "a hidden child", page.two),
    both(column.parent, "a hidden parent", page.none),
    both(column.sprint, "a row of a hidden database", page.sprint),
    both(talks, "a hidden row of a database they have one row of", page.notShared),
    [
      "a link from the side of the hidden item",
      () => write(page.inB, { [column.blocks]: { add: [own] } }),
      () => write(page.inB, { [column.blocks]: { remove: [own] } }),
    ],
  ] as [string, () => Promise<void>, () => Promise<void>][];
};

describe(line("Version text of a relation cell"), () => {
  it("is of the entries they are sent, and so is that of the whole item", async () => {
    for (const account of editors) {
      const before = ok(await revisions(account, own));
      const batch = async () => ok(await ask(account, "POST", `${PATH}/revisions/batch`, { items: [{ id: own }] }));
      const inBatch = await batch();
      for (const [name, change, undo] of hiddenChanges()) {
        await change();
        expect(ok(await revisions(account, own)), `${account}: ${name}`).toEqual(before);
        expect(await batch(), `${account}: ${name}`).toEqual(inBatch);
        await undo();
        expect(ok(await revisions(account, own)), `${account}: ${name}, taken back`).toEqual(before);
      }
    }
    // A column they aren't sent, filled and emptied again.
    for (const account of editors) {
      const before = ok(await revisions(account, own));
      expect(before.fields, account).not.toHaveProperty([`p:${tracker.column.ofB}`]);
      await write(own, { [tracker.column.ofB]: SECRET });
      await write(own, { [tracker.column.ofB]: null });
      expect(ok(await revisions(account, own)), account).toEqual(before);
    }
    // Whoever reads all of it is told of each change.
    const before = ok(await revisions("O", own));
    await write(own, { [tracker.column.blockedBy]: { add: [tracker.page.inB] } });
    expect(ok(await revisions("O", own)).fields[`p:${tracker.column.blockedBy}`]).not.toEqual(before.fields[`p:${tracker.column.blockedBy}`]);
    await write(own, { [tracker.column.blockedBy]: { remove: [tracker.page.inB] } });
  });

  it("changes with what they can read", async () => {
    const { page, column } = tracker;
    const field = `p:${column.blockedBy}`;
    for (const account of ["E", "H"] as const) {
      const before = ok(await revisions(account, own)).fields[field];
      await write(own, { [column.blockedBy]: { add: [page.moved] } });
      const after = ok(await revisions(account, own)).fields[field];
      expect(after.value.sort()).toEqual([page.plain, page.moved].sort());
      expect(after.revision).not.toBe(before.revision);
      await write(own, { [column.blockedBy]: { remove: [page.moved] } });
      expect(ok(await revisions(account, own)).fields[field]).toEqual(before);
    }
  });

  it("depends on nothing but the entries they are sent", async () => {
    const { page, column } = tracker;
    const ids = [page.plain, page.inB, page.none, page.elsewhere, page.notShared, page.sprint];
    const plain = [null, [], ...ids.map((id) => [id]), ...ids.flatMap((one) => ids.map((other) => [one, other]))].map((value) => canonicalPayloadHash(value));
    await write(own, { [column.blockedBy]: { add: [page.inB] } });
    for (const account of editors) {
      const { fields } = ok(await revisions(account, own));
      for (const id of [column.blockedBy, column.blocks, column.children, column.parent, column.sprint, talks]) {
        if (!fields[`p:${id}`]) continue;
        const [clock, , hash] = fields[`p:${id}`].revision.split(".");
        expect(clock, account).toBe("0");
        // The first characters can be the number of the column's type.
        for (const one of plain) expect(hash.slice(13), account).not.toBe(one.slice(13));
      }
    }
    await write(own, { [column.blockedBy]: { remove: [page.inB] } });
  });

  it("causes no conflict after a hidden change, and what is hidden stays", async () => {
    const { page, column } = tracker;
    for (const account of ["E", "H"] as const) {
      for (const entries of [[page.plain, page.moved], [page.plain]]) {
        const { fields } = ok(await revisions(account, own));
        await write(own, { [column.blockedBy]: { add: [page.inB] } });
        const outcome = await send(account, setCells(own, { [column.blockedBy]: entries }, fields));
        expect(outcome.outcome, JSON.stringify(outcome)).toBe("applied");
        expect(outcome.target.fields[`p:${column.blockedBy}`].value.sort()).toEqual([...entries].sort());
        expect((cell(own, column.blockedBy) as string[]).sort()).toEqual([...entries, page.inB].sort());
        await write(own, { [column.blockedBy]: { remove: [page.inB] } });
      }
      // A change that they can see is one.
      const { fields } = ok(await revisions(account, own));
      await write(own, { [column.blockedBy]: { add: [page.moved, page.inB] } });
      const late = await send(account, setCells(own, { [column.blockedBy]: [page.plain] }, fields));
      expect(late.outcome).toBe("conflicted");
      expect(Object.keys(late.current.fields)).toEqual([`p:${column.blockedBy}`]);
      expect(late.current.fields[`p:${column.blockedBy}`].value.sort()).toEqual([page.plain, page.moved].sort());
      await write(own, { [column.blockedBy]: { remove: [page.moved, page.inB] } });
    }
  });

  it("is taken in its earlier form too, for a change that waits on a device", async () => {
    const { ids, page, column } = tracker;
    const row = app.db.select().from(pages).where(eq(pages.id, own)).get()!;
    await tracker.device("E");
    const session = app.db.$client.prepare("SELECT id FROM mobile_device_sessions WHERE user_id = ?").pluck().get(ids.E);
    const field = `p:${column.blockedBy}`;
    const type = app.db.$client.prepare("SELECT type_epoch FROM mobile_database_property_versions WHERE property_id = ?").pluck().get(column.blockedBy);
    const epoch = (type as number).toString(16).padStart(13, "0");
    const earlier = (entries: string[]) => {
      const text = `${row.fieldClock![field]}.${row.createdAt.getTime()}.${epoch}${canonicalPayloadHash(entries).slice(epoch.length)}`;
      const scope = ["mobile-command-revision-v2", ids.E, session, mobileGeneration(app.db), own, field, text];
      return `${text}.${createHmac("sha256", app.config.appSecret).update(JSON.stringify(scope)).digest("hex")}`;
    };
    const values = { [column.blockedBy]: [page.plain, page.moved] };
    const wrong = await send("E", setCells(own, values, { [field]: { revision: earlier([page.moved]) } }));
    expect(wrong.outcome).toBe("conflicted");
    expect((await send("E", setCells(own, values, { [field]: { revision: earlier([page.plain]) } }))).outcome).toBe("applied");
    await write(own, { [column.blockedBy]: { remove: [page.moved] } });
  });
});

describe(line("The iPad's commands, conflicts and what it could not send"), () => {
  it("bases its changes on the columns and values that the browser is sent", async () => {
    const { client, page, column } = tracker;
    for (const account of ["E", "H"] as const) {
      const { fields } = ok(await revisions(account, page.inA));
      const { properties, rows } = ok(await client[account].get(`/api/databases/${page.items}`)).database as Json;
      const { values } = rows.find(({ id }: Json) => id === page.inA);
      const kept = properties.filter(({ type }: Json) => !["formula", "rollup", "button", "created_time", "last_edited_time", "created_by"].includes(type));
      const sent = Object.keys(fields).filter((field) => field.startsWith("p:"));
      expect(sent, account).not.toContain(`p:${column.ofB}`);
      for (const field of sent)
        expect(
          properties.map(({ id }: Json) => `p:${id}`),
          account,
        ).toContain(field);
      for (const { id, type } of kept) {
        if (!fields[`p:${id}`] || type === "title") continue;
        const empty = (value: unknown) => (Array.isArray(value) && !value.length ? null : (value ?? null));
        expect(empty(fields[`p:${id}`].value), `${account}: ${id}`).toEqual(empty(values[id]));
      }
    }
    // Who reads only is given none to base a change on, and for all a hidden item is like an invented one.
    const invented = timeOrderedId();
    for (const account of ["G", "V"] as const) expect((await revisions(account, page.inA)).statusCode, account).toBe(404);
    for (const account of ["G", "E", "V", "H", "S"] as const)
      for (const id of [page.inB, page.none, page.two]) {
        for (const more of [{}, { field: "lifecycle" }, { kind: "rowPosition", databaseId: page.items }] as Record<string, string>[])
          expect(told(await revisions(account, id, more)), account).toEqual(told(await revisions(account, invented, more)));
        const inBatch = async (one: string) => ok(await ask(account, "POST", `${PATH}/revisions/batch`, { items: [{ id: one }] }));
        expect(JSON.stringify(await inBatch(id)).replaceAll(id, "…"), account).toBe(JSON.stringify(await inBatch(invented)).replaceAll(invented, "…"));
      }
  });

  it("names the item above a page, and of the project nothing that comes from hidden ones", async () => {
    const { client, page } = tracker;
    const catalog = "/api/mobile/v1/catalog";
    const asked = async (account: Account) =>
      ok(await ask(account, "POST", `${catalog}/revisions`, { ids: [page.a, page.below, page.belowB, page.b], extendedRevisions: true })).pages as Json[];
    const listed = async (account: Account) => {
      const { entries } = ok(await ask(account, "GET", `${catalog}/snapshot?limit=200&sidebarVersion=2&libraryMetadata=1&extendedRevisions=1`)) as {
        entries: Json[];
      };
      return entries.find(({ type, id }) => type === "page" && id === page.a);
    };
    const projects = `/api/databases/${page.projects}/rows`;
    const other = ok(await client.O.post(projects, { title: `${SECRET} project C` })).row.id as string;
    for (const account of ["G", "E", "V", "H"] as const) {
      const [before, entry] = [await asked(account), await listed(account)];
      expect(before.map(({ id }) => id).sort(), account).toEqual([page.a, page.below].sort());
      const { location } = before.find(({ id }) => id === page.below)!.fields;
      if (location) expect(location.value.parentId, account).toBe(page.inA);
      expect(entry, account).toMatchObject({ position: 0 });
      // Another project gets another place and a new item, and an item comes and goes.
      ok(await client.O.post(`${projects}/${other}/move`, { after: null }));
      await add(`${SECRET} item`, other);
      expect(await asked(account), account).toEqual(before);
      expect(await listed(account), account).toEqual(entry);
      const id = await add("Comes and goes", page.a);
      await write(id, { [tracker.column.project]: [page.b] });
      expect(await listed(account), account).toEqual(entry);
    }
  });

  it("is refused for an item that left like for one that never was, and told no value of it when it asks again", async () => {
    const { page, column } = tracker;
    const values = { [column.estimate]: 2 };
    for (const account of ["E", "H"] as const) {
      const id = await add("Leaves", page.a, { [column.estimate]: 1 });
      const { fields } = ok(await revisions(account, id));
      const applied = setCells(id, values, fields);
      expect(await send(account, applied)).toMatchObject({ outcome: "applied", target: { fields: { [`p:${column.estimate}`]: { value: 2 } } } });
      const late = setCells(id, { [column.blockedBy]: [] }, ok(await revisions(account, id)).fields);
      await write(id, { [column.blockedBy]: [page.plain] });
      expect(await send(account, late)).toMatchObject({ outcome: "conflicted" });
      await write(id, { [column.project]: [page.b] });

      const invented = timeOrderedId();
      const before = everything();
      const refused = said(await send(account, setCells(id, { [column.estimate]: 3 })));
      expect(refused, account).toMatchObject({ outcome: "refused", reason: "no_permission" });
      expect(said(await send(account, setCells(invented, { [column.estimate]: 3 }))), account).toEqual(refused);
      // The same commands again: one that was applied stays so, without a value of the item.
      const again = await send(account, applied);
      expect(again, account).toMatchObject({ outcome: "applied", target: { id } });
      expect(again.target.fields, account).toEqual({});
      expect(await send(account, late), account).toMatchObject({ outcome: "refused" });
      expect(JSON.stringify(await send(account, late)), account).not.toContain("current");
      expect(everything()).toBe(before);
    }
  });

  it("is told nothing about an applied change once nothing of the database is shared with them", async () => {
    const { page, column, share, unshare } = tracker;
    const id = await add("Of before", page.a, { [column.estimate]: 1 });
    const applied = setCells(id, { [column.estimate]: 2 }, ok(await revisions("E", id)).fields);
    expect(await send("E", applied)).toMatchObject({ outcome: "applied" });
    for (const project of [page.a, page.empty]) unshare("E", project);
    const refused = said(await send("E", applied));
    for (const project of [page.a, page.empty]) share("E", project, "editor");
    expect(refused).toMatchObject({ outcome: "refused", reason: "no_permission" });
    expect(refused).not.toHaveProperty("target");
  });

  it("orders items by hand, with no place told and none asked that is hidden", async () => {
    const { client, page } = tracker;
    const id = await add("Placed", page.a);
    const [hidden, after] = [await add(`${SECRET} between`, page.b), await add("After", page.a)];
    const at = { kind: "rowPosition", databaseId: page.items };
    for (const account of ["E", "H"] as const) {
      const before = ok(await revisions(account, id, at));
      expect(before.fields.position.value).toMatchObject({ position: 0, parentId: null });
      ok(await client.O.post(`${url(hidden)}/move`, { after: null }));
      ok(await client.O.post(`${url(hidden)}/move`, { after: id }));
      await write(id, { [tracker.column.parent]: [page.none] });
      expect(ok(await revisions(account, id, at)), account).toEqual(before);
      await write(id, { [tracker.column.parent]: [] });
      expect(ok(await revisions(account, id, at)), account).toEqual(before);
      const move = (anchor: string | null, base: object = {}) =>
        envelope("row.move", { id, databaseId: page.items, after: anchor }, { position: before.fields.position.revision, ...base });
      const there = ok(await revisions(account, after, at)).fields.position.revision;
      const moved = await send(account, move(after, { anchor: there }));
      expect(moved.outcome, JSON.stringify(moved)).toBe("applied");
      expect(moved.target.fields.position.value.position).toBe(0);
      const order = (ok(await client[account].get(`/api/databases/${page.items}`)).database.rows as Json[]).map((row) => row.id);
      expect(order.indexOf(id)).toBe(order.indexOf(after) + 1);
      const unchanged = everything();
      const refused = said(await send(account, move(hidden)));
      expect(refused.outcome).toBe("refused");
      expect(said(await send(account, move(timeOrderedId()))), account).toEqual(refused);
      expect(said(await send(account, move(hidden, { anchor: there }))), account).toEqual(refused);
      expect(said(await send(account, move(timeOrderedId(), { anchor: there }))), account).toEqual(refused);
      expect(everything()).toBe(unchanged);
      // First is before the others they have. What is hidden above those stays there.
      ok(await client.O.post(`${url(hidden)}/move`, { after: null }));
      const first = await send(account, { ...move(null), base: { position: ok(await revisions(account, id, at)).fields.position.revision } });
      expect(first.outcome, JSON.stringify(first)).toBe("applied");
      const places = app.db.$client.prepare("SELECT id FROM pages WHERE parent_id = ? AND deleted_at IS NULL AND template = 0 ORDER BY position, created_at");
      const all = places.pluck().all(page.items);
      expect(all[0]).toBe(hidden);
      expect((ok(await client[account].get(`/api/databases/${page.items}`)).database.rows as Json[])[0]!.id, account).toBe(id);
    }
  });

  it("changes views on a page of theirs, and is told of none that names something hidden", async () => {
    const { client, page, column, workspaceId, share, unshare } = tracker;
    const pageId = await client.O.createPage(workspaceId, "Work");
    const owner = { pageId, blockId: "work" };
    share("E", pageId, "editor");
    const views = `/api/databases/${page.items}/views`;
    const secret = ok(await client.O.post(views, { name: `${SECRET} view`, type: "table", owner })).view.id as string;
    ok(await client.O.patch(`${views}/${secret}`, { config: { filters: [{ propertyId: column.project, operator: "contains", rowIds: [page.b] }] } }));
    const shown = ok(await client.O.post(views, { name: "Shown", type: "table", owner })).view.id as string;
    const sorts = [
      { propertyId: column.estimate, direction: "asc" },
      { propertyId: column.ofB, direction: "asc" },
    ];
    ok(await client.O.patch(`${views}/${shown}`, { config: { sorts } }));
    const of = (id: string) => revisions("E", id, { kind: "view", databaseId: page.items, ...owner });
    const invented = timeOrderedId();
    expect(told(await of(secret))).toEqual(told(await of(invented)));
    expect((await of(secret)).statusCode).toBe(404);

    const { fields } = ok(await of(shown));
    expect(fields["config:sorts"].value).toEqual({ value: [sorts[0]] });
    // What they aren't told of changes: no conflict, and it stays.
    ok(await client.O.patch(`${views}/${shown}`, { config: { sorts: [sorts[0], { ...sorts[1], direction: "desc" }] } }));
    expect(ok(await of(shown)).fields).toEqual(fields);
    const target = { databaseId: page.items, owner };
    const wrap = envelope(
      "view.update",
      { ...target, id: shown, name: "Renamed", config: { groupBy: column.area } },
      {
        name: fields.name.revision,
        "config:groupBy": fields["config:groupBy"].revision,
      },
    );
    const done = await send("E", wrap);
    expect(done.outcome, JSON.stringify(done)).toBe("applied");
    const stored = app.db.$client.prepare("SELECT config FROM database_views WHERE id = ?").pluck().get(shown) as string;
    expect(JSON.parse(stored)).toMatchObject({ groupBy: column.area, sorts: [sorts[0], { ...sorts[1], direction: "desc" }] });
    const late = await send("E", { ...wrap, id: timeOrderedId() });
    expect(late.outcome).toBe("conflicted");
    for (const [type, more] of [
      ["view.update", { name: "New" }],
      ["view.delete", {}],
    ] as const) {
      const base = { [type === "view.update" ? "name" : "view"]: fields.name.revision };
      const answers = [];
      for (const id of [secret, invented]) answers.push(said(await send("E", envelope(type, { ...target, id, ...more }, base))));
      expect(answers[0], type).toEqual(answers[1]);
      expect(answers[0]!.outcome, type).toBe("refused");
    }
    const id = timeOrderedId();
    expect((await send("E", envelope("view.create", { ...target, id, name: "Mine", type: "table" }))).outcome).toBe("applied");
    const { view } = ok(await of(id)).fields;
    expect((await send("E", envelope("view.delete", { ...target, id }, { view: view.revision }))).outcome).toBe("applied");
    // The views of the database itself belong to who has the whole of it.
    const general = envelope("view.create", { id: timeOrderedId(), databaseId: page.items, name: "Mine", type: "table" });
    expect(await send("E", general)).toMatchObject({ outcome: "refused", reason: "no_permission" });
    unshare("E", pageId);
  });

  it("moves an item of theirs to the trash", async () => {
    const { client, page } = tracker;
    const id = await add("Thrown away", page.a);
    const { lifecycle } = ok(await revisions("E", id)).fields;
    expect((await send("E", envelope("page.trash", { id }, { lifecycle: lifecycle.revision }))).outcome).toBe("applied");
    expect(app.db.select().from(pages).where(eq(pages.id, id)).get()!.deletedAt).not.toBeNull();
    // To bring it back takes full access, and so does the proof for it.
    expect(told(await revisions("E", id, { field: "lifecycle" }))).toEqual(told(await revisions("E", timeOrderedId(), { field: "lifecycle" })));
    ok(await client.O.post(`/api/pages/${id}/restore`));
    for (const account of ["G", "V"] as const) {
      const unknown = timeOrderedId();
      expect(told(await revisions(account, id, { field: "lifecycle" })), account).toEqual(told(await revisions(account, unknown, { field: "lifecycle" })));
      const asked = said(await send(account, envelope("page.trash", { id }, { lifecycle: lifecycle.revision })));
      expect(asked, account).toMatchObject({ outcome: "refused" });
    }
  });

  it("presses a button, without being told its steps", async () => {
    const { client, page, column } = tracker;
    const { property } = ok(
      await client.O.post(`/api/databases/${page.items}/properties`, {
        name: "Go",
        type: "button",
        config: { button: { label: "Go", color: "blue", form: null, steps: [] } },
      }),
    );
    const steps = [{ type: "add_row", databaseId: page.items, values: { [column.project]: page.a, [column.estimate]: "8" } }];
    const button = { label: "Go", color: "blue", form: null, steps };
    ok(await client.O.patch(`/api/databases/${page.items}/properties/${property.id}`, { config: { button } }));
    const source = { kind: "column", databaseId: page.items, propertyId: property.id, rowId: own };
    const definition = async (account: Account) => ok(await ask(account, "GET", `/api/mobile/v1/actions/revisions?${new URLSearchParams(source)}`));
    const [whole, theirs] = [await definition("O"), await definition("E")];
    expect(whole.definition.steps).toMatchObject(steps);
    expect(theirs.definition.steps).toEqual([]);
    expect(theirs.revision.split(".")[2]).not.toBe(whole.revision.split(".")[2]);
    const count = () =>
      (
        app.db
          .select()
          .from(pages)
          .where(and(eq(pages.parentId, page.items), eq(pages.title, "")))
          .all() ?? []
      ).length;
    const before = count();
    const press = (definitionRevision: string) => envelope("button.press", { source, now: new Date().toISOString(), definitionRevision });
    const pressed = await send("E", press(theirs.revision));
    expect(pressed.outcome, JSON.stringify(pressed)).toBe("applied");
    expect(count()).toBe(before + 1);
    // In the form from before, for a button that was pressed without a connection.
    const session = app.db.$client.prepare("SELECT id FROM mobile_device_sessions WHERE user_id = ?").pluck().get(tracker.ids.E) as string;
    const actor = { userId: tracker.ids.E, sessionId: session, incarnation: mobileGeneration(app.db) };
    const earlier = definitionTokens(app.db, actor, source as never, app.config.appSecret).issue(readDefinition(app.db, tracker.ids.E, source as never), true);
    expect(earlier).not.toBe(theirs.revision);
    expect((await send("E", press(earlier))).outcome).toBe("applied");
    expect(count()).toBe(before + 2);
    // A template that new items get by default, for another project: nothing of it is used or told.
    const template = ok(await client.O.post(`/api/databases/${page.items}/templates`, {})).template.id as string;
    ok(await client.O.patch(`/api/databases/${page.items}/rows/${template}`, { title: `${SECRET} template`, values: { [column.project]: [page.b] } }));
    app.db.update(pages).set({ defaultTemplateId: template }).where(eq(pages.id, page.items)).run();
    expect((await definition("E")).availability).toBe(theirs.availability);
    expect((await definition("O")).availability).not.toBe(whole.availability);
    expect((await send("E", press((await definition("E")).revision))).outcome).toBe("applied");
    expect(count()).toBe(before + 3);
    app.db.update(pages).set({ defaultTemplateId: null }).where(eq(pages.id, page.items)).run();
    ok(await client.O.delete(`/api/pages/${template}`));
    ok(await client.O.patch(`/api/databases/${page.items}/properties/${property.id}`, { config: { button: { ...button, steps: [...steps, ...steps] } } }));
    expect((await send("E", press(theirs.revision))).outcome).not.toBe("applied");
    expect(count()).toBe(before + 3);
  });

  it("comments on an item of theirs, and on a hidden one as on one that never was", async () => {
    const { page } = tracker;
    const comment = (pageId: string) => edit("comment.create", { id: uuidAt(), commentId: uuidAt(), pageId, body: "Seen" });
    const personal = async (account: Account, command: object) =>
      ok(await ask(account, "POST", `${prefix}/commands`, { incarnation: mobileGeneration(app.db), commands: [command] })).outcomes[0] as Json;
    for (const account of ["G", "E", "H"] as const) {
      expect((await personal(account, comment(page.inA))).outcome, account).toBe("applied");
      const refused = said(await personal(account, comment(page.inB)));
      expect(refused.outcome, account).toBe("refused");
      expect(said(await personal(account, comment(timeOrderedId()))), account).toEqual(refused);
    }
    expect((await personal("V", comment(page.inA))).outcome).toBe("refused");
    for (const account of ["G", "E", "V", "H", "S"] as const) {
      const snapshot = ok(await ask(account, "POST", `${prefix}/snapshot`, { limit: 200 }));
      const baseline = fingerprint(snapshot.changes.map(({ frame }: Json) => frame));
      ok(await ask(account, "POST", `${prefix}/changes`, { cursor: snapshot.cursor, baseline, limit: 200 }));
    }
  });

  it("is told of changes to the comments it is sent, and of no others", async () => {
    const { client, page } = tracker;
    const id = await add("Came over", page.b);
    const say = async (body: string) => ok(await client.O.post(`/api/pages/${id}/comments`, { body })).thread as Json;
    const old = await say(`${SECRET} question`);
    await new Promise((done) => setTimeout(done, 5));
    await write(id, { [tracker.column.project]: [page.a] });
    await new Promise((done) => setTimeout(done, 5));
    const since = await say("Since then");
    const head = async (account: Account) => {
      const { sequence, threads } = ok(await ask(account, "GET", `${prefix}/comments/page?id=${id}&incarnation=${mobileGeneration(app.db)}`));
      return { sequence, bodies: threads.map(({ comments }: Json) => comments.map(({ body }: Json) => body)) };
    };
    for (const account of ["G", "E", "V", "H"] as const) {
      const before = await head(account);
      expect(before.bodies, account).toEqual([["Since then"]]);
      ok(await client.O.patch(`/api/comments/${old.comments[0].id}`, { body: `${SECRET} question of ${account}` }));
      expect(await head(account), account).toEqual(before);
      ok(await client.O.patch(`/api/comments/${since.comments[0].id}`, { body: `For ${account}` }));
      const after = await head(account);
      expect(after.bodies, account).toEqual([[`For ${account}`]]);
      expect(after.sequence, account).not.toBe(before.sequence);
      ok(await client.O.patch(`/api/comments/${since.comments[0].id}`, { body: "Since then" }));
    }
  });
});

it("has a test for every line of the matrix that is its own", () => {
  expect([...tested].sort()).toEqual(matrix.flatMap(({ place, suite }) => (suite === "commands" ? [place] : [])).sort());
});
