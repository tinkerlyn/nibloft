// Links are written one by one: a write changes the entries its writer was sent and names, and no others.
import { randomBytes } from "node:crypto";
import { mobileCommandResultsSchema, type LinkChange } from "@nibloft/shared";
import type { LinkKind } from "@nibloft/shared/link-kinds";
import { LINK_ROLES, type LinkRole } from "@nibloft/shared/property-meanings";
import { eq } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pagePermissions, pages } from "../src/db/schema.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

let app: FastifyInstance;
let boris: Client;
let rita: Client;
let items: string;
let sprints: string;

const ok = <T = any>(res: LightMyRequestResponse, code = 200): T => {
  expect(res.statusCode, res.body).toBe(code);
  return res.json();
};
const url = (rest = "", id = items) => `/api/databases/${id}${rest}`;
const make = async (title: string) => ok(await boris.post("/api/databases", { workspaceId: await boris.personalWorkspace(), title })).database.id as string;
const add = async (title: string, values: Record<string, unknown> = {}, id = items) => ok(await boris.post(url("/rows", id), { title, values })).row.id as string;
const column = async (body: object, id = items) => ok(await boris.post(url("/properties", id), body)).property as { id: string; config: { twinPropertyId: string } };
const write = (row: string, cells: Record<string, string[] | null | LinkChange>, by = boris, id = items) => by.patch(url(`/rows/${row}`, id), { values: cells });
const stored = (row: string, cell: string) =>
  ((app.db.select({ props: pages.props }).from(pages).where(eq(pages.id, row)).get()!.props as Record<string, string[]> | null)?.[cell] ?? []) as string[];
const shown = async (row: string, cell: string, id = items) => (ok(await boris.get(url(`/rows/${row}`, id))).row.values[cell] ?? []) as string[];
const trash = async (row: string) => ok(await boris.delete(`/api/pages/${row}`));
const restore = async (row: string) => ok(await boris.post(`/api/pages/${row}/restore`));
const switchOn = async (...kinds: LinkKind[]) => {
  const { properties } = ok(await boris.put(url("/structure"), Object.fromEntries(kinds.map((kind) => [kind, true]))));
  return (role: LinkRole) => properties.find((p: { config: { role?: string } }) => p.config.role === role).id as string;
};
const lastOperation = () => {
  const lines = app.db.$client.prepare("SELECT hex(operation) AS operation, row_id AS row, cells FROM row_changes ORDER BY rowid").all() as { operation: string; row: string; cells: string }[];
  return lines.filter(({ operation }) => operation === lines.at(-1)?.operation).map(({ row, cells }) => ({ row, cells: JSON.parse(cells) as unknown }));
};

beforeEach(async () => {
  app = await makeApp();
  boris = await setupAdmin(app);
  items = await make("Items");
  sprints = await make("Sprints");
  rita = await inviteUser(app, boris, { name: "Rita", email: "rita@example.test", password: "db-password" });
  for (const pageId of [items, sprints]) app.db.insert(pagePermissions).values({ pageId, userId: await rita.id(), role: "editor" }).run();
});
afterEach(() => app.close());

describe("two people at the same moment", () => {
  it("both links land, in every round, also on the other side", async () => {
    const sprint = await column({ name: "Sprint", type: "relation", config: { databaseId: sprints }, twoWay: true });
    const item = await add("Item");
    const all: string[] = [];
    for (let round = 0; round < 25; round++) {
      const [a, b] = [await add(`A${round}`, {}, sprints), await add(`B${round}`, {}, sprints)];
      all.push(a, b);
      for (const res of await Promise.all([write(item, { [sprint.id]: { add: [a] } }), write(item, { [sprint.id]: { add: [b] } }, rita)])) ok(res);
      expect([...stored(item, sprint.id)].sort()).toEqual([...all].sort());
      for (const id of [a, b]) expect(stored(id, sprint.config.twinPropertyId)).toEqual([item]);
    }
  });

  it("whole lists: the later one replaces what its writer could see, and says so to nobody", async () => {
    const cell = (await column({ name: "Sprint", type: "relation", config: { databaseId: sprints } })).id;
    const [x, a, b] = [await add("X", {}, sprints), await add("A", {}, sprints), await add("B", {}, sprints)];
    const item = await add("Item", { [cell]: [x] });
    // Why nobody who knows the change writes a list.
    ok(await write(item, { [cell]: [x, a] }));
    ok(await write(item, { [cell]: [x, b] }, rita));
    expect(stored(item, cell)).toEqual([x, b]);
  });

  it("an entry added on one side stays when the other side is changed at the same moment", async () => {
    const sprint = await column({ name: "Sprint", type: "relation", config: { databaseId: sprints }, twoWay: true });
    const twin = sprint.config.twinPropertyId;
    const [a, b] = [await add("A", {}, sprints), await add("B", {}, sprints)];
    const [one, two] = [await add("One", { [sprint.id]: [a] }), await add("Two")];
    for (const res of await Promise.all([write(one, { [sprint.id]: { add: [b], remove: [a] } }), write(a, { [twin]: { add: [two] } }, rita, sprints)])) ok(res);
    expect([stored(one, sprint.id), stored(two, sprint.id), stored(a, twin), stored(b, twin)]).toEqual([[b], [a], [two], [one]]);
  });
});

describe("the web against an iPad", () => {
  const PATH = "/api/mobile/v1/commands";
  let cell: string, twin: string, item: string, incarnation: string;
  let device: Record<string, string>;
  let clock = Date.now();
  const sprint = (title: string) => add(title, {}, sprints);
  const bases = async (query = "") => ok(await app.inject({ method: "GET", url: `${PATH}/revisions?id=${item}${query}`, headers: device })).fields[`p:${cell}`];
  const send = async (value: unknown, base?: string, more: object = {}) => {
    const time = (clock++).toString(16).padStart(12, "0");
    const id = `${time.slice(0, 8)}-${time.slice(8)}-7${randomBytes(9).toString("hex").replace(/^(...)(...)/, "$1-8$2-")}`;
    const command = { id, type: "row.setCells", dependsOn: [], base: base ? { [`p:${cell}`]: base } : {}, payload: { id: item, databaseId: items, values: { [cell]: value }, ...more } };
    const { outcomes } = mobileCommandResultsSchema.parse(ok(await app.inject({ method: "POST", url: PATH, headers: device, payload: { incarnation, commands: [command] } })));
    return outcomes[0]!;
  };
  beforeEach(async () => {
    const made = await column({ name: "Sprint", type: "relation", config: { databaseId: sprints }, twoWay: true });
    [cell, twin] = [made.id, made.config.twinPropertyId];
    item = await add("Item");
    device = bearer((await signInDevice(new Client(app), rita)).access_token);
    incarnation = ok(await app.inject({ method: "GET", url: "/api/mobile/v1/catalog/snapshot", headers: device })).watermark.incarnation;
  });

  it("both links land in every round when both name the change, also on the other side", async () => {
    const all: string[] = [];
    for (let round = 0; round < 15; round++) {
      const [a, b] = [await sprint(`A${round}`), await sprint(`B${round}`)];
      all.push(a, b);
      const [web, ipad] = await Promise.all([write(item, { [cell]: { add: [a] } }), send({ add: [b] })]);
      ok(web);
      expect(ipad.outcome).toBe("applied");
      expect([...stored(item, cell)].sort()).toEqual([...all].sort());
      for (const id of [a, b]) expect(stored(id, twin)).toEqual([item]);
    }
    expect(lastOperation()).toHaveLength(2);
  });

  it("a list of the iPad is refused when the web linked something since, and nothing is lost", async () => {
    const all: string[] = [];
    for (let round = 0; round < 15; round++) {
      const [a, b] = [await sprint(`A${round}`), await sprint(`B${round}`)];
      const { value, revision } = await bases();
      const [web, ipad] = await Promise.all([write(item, { [cell]: { add: [a] } }), send([...((value as string[] | null) ?? []), b], revision)]);
      ok(web);
      all.push(a, ...(ipad.outcome === "applied" ? [b] : []));
      expect(["applied", "conflicted"]).toContain(ipad.outcome);
      expect([...stored(item, cell)].sort()).toEqual([...all].sort());
    }
  });

  it("the iPad's base is the cell as its copy has it, and is still good once a linked row is in the trash", async () => {
    const [a, b, c, d] = [await sprint("A"), await sprint("B"), await sprint("C"), await sprint("D")];
    ok(await write(item, { [cell]: { add: [a, b, c] } }));
    const before = await bases();
    await trash(b);
    await trash(a);
    const now = await bases();
    expect([before.value, now.value]).toEqual([[a, b, c], [c]]);
    expect(now).not.toHaveProperty("trashed");
    expect((await bases("&trashedLinks=1")).trashed).toEqual([a, b]);
    expect(JSON.stringify(now)).not.toContain(a);
    // Written from before both went, with the list of then.
    expect((await send([a, b, c, d], before.revision)).outcome).toBe("applied");
    expect(stored(item, cell)).toEqual([a, b, c, d]);
    // From before one of them came back: its list doesn't have it, and must not take it out.
    const without = await bases();
    await restore(b);
    expect((await send([c], without.revision)).outcome).toBe("conflicted");
    expect(stored(item, cell)).toEqual([a, b, c, d]);
  });

  it("a change needs no base, takes none, and is refused like a list where it breaks a rule", async () => {
    const a = await sprint("A");
    const { revision } = await bases();
    expect(await send({ add: [a] }, revision)).toMatchObject({ outcome: "refused", reason: "validation" });
    expect(await send([a])).toMatchObject({ outcome: "refused", reason: "validation" });
    for (const wrong of [{ add: ["no-such-row"] }, { add: [1] }, {}]) expect(await send(wrong)).toMatchObject({ outcome: "refused", reason: "validation" });
    expect(await send({ add: [a] })).toMatchObject({ outcome: "applied", target: { fields: { [`p:${cell}`]: { value: [a] } } } });
  });

  it("goes with a place in the manual order: both, or neither", async () => {
    const [a, b, other] = [await sprint("A"), await sprint("B"), await add("Other")];
    ok(await write(item, { [cell]: { add: [a] } }));
    const order = async () => ok(await boris.get(url())).database.rows.map((row: { id: string }) => row.id);
    const swap = { add: [b], remove: [a] };
    const move = (values: object, after: string) => boris.patch(url(`/rows/${item}`), { values, after });
    expect((await move({ [cell]: swap }, a)).statusCode).toBe(400);
    expect((await send(swap, undefined, { after: a })).outcome).toBe("refused");
    expect([stored(item, cell), await order()]).toEqual([[a], [item, other]]);
    ok(await move({ [cell]: swap }, other));
    expect([stored(item, cell), await order()]).toEqual([[b], [other, item]]);
    expect((await send({ add: [a], remove: [b] }, undefined, { before: other })).outcome).toBe("applied");
    expect([stored(item, cell), await order()]).toEqual([[a], [item, other]]);
    expect([stored(a, twin), stored(b, twin)]).toEqual([[item], []]);
  });

  it("a row whose parent is in the trash can be moved, and its place names no parent", async () => {
    const parents = await switchOn("subItems");
    const parent = await add("Parent");
    ok(await write(item, { [parents("parent")]: [parent] }));
    await trash(parent);
    const place = ok(await app.inject({ method: "GET", url: `${PATH}/revisions?kind=rowPosition&databaseId=${items}&id=${item}`, headers: device }));
    expect(place.fields.position.value).toMatchObject({ parentId: null });
    expect(JSON.stringify(place)).not.toContain(parent);
  });
});

describe("a change of entries", () => {
  let cell: string;
  let ids: string[];
  let item: string;
  beforeEach(async () => {
    cell = (await column({ name: "Sprint", type: "relation", config: { databaseId: sprints } })).id;
    ids = [];
    for (const title of ["A", "B", "C", "D"]) ids.push(await add(title, {}, sprints));
    item = await add("Item", { [cell]: ids.slice(0, 3) });
  });

  it("keeps the order, puts new ones last, and takes one that is there or gone already without an error", async () => {
    const [a, b, c, d] = ids as [string, string, string, string];
    ok(await write(item, { [cell]: { add: [d, a], remove: [b] } }));
    expect(stored(item, cell)).toEqual([a, c, d]);
    ok(await write(item, { [cell]: { add: [d] } }));
    ok(await write(item, { [cell]: { remove: [b, "no-such-row"] } }));
    ok(await write(item, { [cell]: {} }), 400);
    expect(stored(item, cell)).toEqual([a, c, d]);
    ok(await write(item, { [cell]: { remove: [a, c, d] } }));
    expect(stored(item, cell)).toEqual([]);
    // By the column's name too, and with other cells, all or nothing.
    ok(await write(item, { Sprint: { add: [b] } }));
    ok(await boris.patch(url(`/rows/${item}`), { values: { Sprint: { add: [c, "no-such-row"] } }, title: "Changed" }), 400);
    expect(stored(item, cell)).toEqual([b]);
    expect(ok(await boris.get(url(`/rows/${item}`))).row.title).toBe("Item");
  });

  it("is one operation, with what was added and removed", async () => {
    const [a, b, , d] = ids as [string, string, string, string];
    ok(await write(item, { [cell]: { add: [d], remove: [a, b] } }));
    expect(lastOperation()).toEqual([{ row: item, cells: { [cell]: expect.anything() } }]);
    const [change] = lastOperation();
    expect(JSON.stringify(change)).toContain(JSON.stringify([[a, b], [d]]).slice(1, -1));
  });

  it("is refused for another type of column, a new row, and what isn't a change", async () => {
    const text = (await column({ name: "Note", type: "text" })).id;
    const people = (await column({ name: "Who", type: "person" })).id;
    for (const id of [text, people]) expect(ok(await write(item, { [id]: { add: [ids[0]!] } }), 400).error).toBe("invalid_value");
    for (const wrong of [{ add: "x" }, { add: [1] }, { add: [], extra: true }, { add: Array.from({ length: 501 }, (_, i) => `x${i}`) }])
      expect(ok(await boris.patch(url(`/rows/${item}`), { values: { [cell]: wrong } }), 400).error).toBe("invalid_value");
    ok(await boris.post(url("/rows"), { values: { [cell]: { add: [ids[0]] } } }), 400);
    expect(stored(item, cell)).toEqual(ids.slice(0, 3));
  });

  it("holds to 500 entries, and still takes some out of a cell with more", async () => {
    const twoWay = await column({ name: "Parts", type: "relation", config: { databaseId: sprints }, twoWay: true });
    const twin = twoWay.config.twinPropertyId;
    const many: string[] = [];
    for (let i = 0; i < 500; i++) many.push(await add(`P${i}`, {}, sprints));
    ok(await write(item, { [twoWay.id]: many }));
    expect(ok(await write(item, { [twoWay.id]: { add: [ids[0]!] } }), 400).error).toBe("invalid_value");
    // From the other side it can get more, as before.
    ok(await write(ids[0]!, { [twin]: { add: [item] } }, boris, sprints));
    expect(stored(item, twoWay.id)).toHaveLength(501);
    ok(await write(item, { [twoWay.id]: { add: [many[0]!] } }));
    ok(await write(item, { [twoWay.id]: { remove: [many[1]!] } }));
    ok(await write(item, { [twoWay.id]: { remove: many } }));
    expect(stored(item, twoWay.id)).toEqual([ids[0]]);
  }, 60_000);
});

describe("the rules hold for the result", () => {
  it("one entry only, whichever form is written", async () => {
    const cell = (await column({ name: "Sprint", type: "relation", config: { databaseId: sprints } })).id;
    ok(await boris.put(url(`/properties/${cell}/meaning`), { single: true }));
    const [a, b] = [await add("A", {}, sprints), await add("B", {}, sprints)];
    const item = await add("Item", { [cell]: [a] });
    expect(ok(await write(item, { [cell]: { add: [b] } }), 400).error).toBe("one_entry");
    ok(await write(item, { [cell]: { add: [b], remove: [a] } }));
    expect(stored(item, cell)).toEqual([b]);
  });

  it("circles and links to itself", async () => {
    const on = await switchOn("subItems", "dependencies", "duplicates", "related");
    const [a, b, c] = [await add("A"), await add("B"), await add("C")];
    for (const role of Object.keys(LINK_ROLES) as LinkRole[]) expect(ok(await write(a, { [on(role)]: { add: [a] } }), 400).error).toBe("self_link");
    for (const [one, other] of [
      ["parent", "children"],
      ["blockedBy", "blocks"],
      ["duplicates", "duplicatedBy"],
    ] as const) {
      ok(await write(a, { [on(one)]: { add: [b] } }));
      ok(await write(b, { [on(one)]: { add: [c] } }));
      expect(ok(await write(c, { [on(one)]: { add: [a] } }), 400).error).toBe("link_loop");
      expect(ok(await write(a, { [on(other)]: { add: [c] } }), 400).error).toBe("link_loop");
      expect(stored(c, on(one))).toEqual([]);
    }
    // A circle of related rows is one, and each side is the other's.
    for (const [from, to] of [[a, b], [b, c], [c, a]] as const) ok(await write(from, { [on("related")]: { add: [to] } }));
    expect(stored(a, on("related"))).toEqual([b, c]);
    ok(await write(b, { [on("related")]: { remove: [a] } }));
    expect([stored(a, on("related")), stored(b, on("related"))]).toEqual([[c], [c]]);
  });

  it("rights: somebody who can't write links in that database is refused as before", async () => {
    const hidden = await make("Hidden");
    const cell = (await column({ name: "Secret", type: "relation", config: { databaseId: hidden } })).id;
    const target = await add("Target", {}, hidden);
    const item = await add("Item", { [cell]: [target] });
    const answers = [];
    for (const input of [[target], [], null, { add: [target] }, { add: ["no-such-row"] }, { remove: [target] }, { remove: ["no-such-row"] }]) {
      const res = await write(item, { [cell]: input }, rita);
      answers.push([res.statusCode, res.body]);
    }
    expect(new Set(answers.map((answer) => JSON.stringify(answer))).size).toBe(1);
    expect(answers[0]![0]).toBe(404);
    expect(stored(item, cell)).toEqual([target]);
  });
});

describe("entries in the trash", () => {
  let cell: string;
  let twin: string;
  let item: string;
  let a: string, b: string, c: string;
  beforeEach(async () => {
    const made = await column({ name: "Sprint", type: "relation", config: { databaseId: sprints }, twoWay: true });
    [cell, twin] = [made.id, made.config.twinPropertyId];
    [a, b, c] = [await add("A", {}, sprints), await add("B", {}, sprints), await add("C", {}, sprints)];
    item = await add("Item", { [cell]: [a, b] });
    await trash(b);
    expect(await shown(item, cell)).toEqual([a]);
  });

  // What a board sends when the card goes from A to C, what a picker, a script or an assistant sends, and what a stale one does.
  it.each<[string, () => string[] | null | LinkChange, () => string[]]>([
    ["a change", () => ({ add: [c], remove: [a] }), () => [b, c]],
    ["a list", () => [c], () => [b, c]],
    ["a list in another order", () => [c, a], () => [c, a, b]],
    ["a list from before the row went to the trash", () => [b, c], () => [b, c]],
    ["an empty list", () => [], () => [b]],
    ["null", () => null, () => [b]],
  ])("stay when the cell is written with %s, and are there on both sides after restoring", async (_name, input, expected) => {
    const answer = ok(await write(item, { [cell]: input() }));
    expect(JSON.stringify(answer)).not.toContain(b);
    expect(stored(item, cell)).toEqual(expected());
    await restore(b);
    expect(await shown(item, cell)).toEqual(expected());
    expect(await shown(b, twin, sprints)).toEqual([item]);
  });

  it("go on both sides when somebody who still saw one takes it out", async () => {
    ok(await write(item, { [cell]: { remove: [b] } }));
    await restore(b);
    expect([stored(item, cell), stored(b, twin)]).toEqual([[a], []]);
  });

  it("can't be added, with the same answer as for a row that doesn't exist", async () => {
    const other = await add("Other");
    const refusals = [];
    for (const [row, target] of [[other, b], [item, b], [other, "no-such-row"]] as const) refusals.push(ok(await write(row, { [cell]: { add: [target] } }), 400));
    refusals.push(ok(await write(other, { [cell]: [b] }), 400));
    for (const refusal of refusals) expect(refusal).toEqual(refusals[0]);
  });

  it("a row deleted for good leaves the cell at the next change", async () => {
    ok(await boris.delete(`/api/pages/${b}/permanent`));
    ok(await write(item, { [cell]: { add: [c] } }));
    expect(stored(item, cell)).toEqual([a, c]);
  });

  it("the row itself in the trash: it has its links again, less those taken out meanwhile", async () => {
    await trash(item);
    ok(await write(a, { [twin]: [] }, boris, sprints));
    ok(await write(a, { [twin]: { add: [await add("New")] } }, boris, sprints));
    await restore(b);
    await restore(item);
    expect([stored(item, cell), stored(a, twin).includes(item), stored(b, twin)]).toEqual([[a, b], true, [item]]);
  });

  it("where a cell takes one entry, the new one takes the place of one in the trash", async () => {
    const parents = await switchOn("subItems");
    const [task, old, now] = [await add("Task"), await add("Old"), await add("Now")];
    ok(await write(task, { [parents("parent")]: [old] }));
    await trash(old);
    // Emptying a cell that looks empty changes nothing.
    ok(await write(task, { [parents("parent")]: [] }));
    expect(stored(task, parents("parent"))).toEqual([old]);
    ok(await write(task, { [parents("parent")]: { add: [now] } }));
    await restore(old);
    expect([stored(task, parents("parent")), stored(old, parents("children")), stored(now, parents("children"))]).toEqual([[now], [], [task]]);
  });

  it("don't count towards the 500, nor do they show in a refusal", async () => {
    const many: string[] = [];
    for (let i = 0; i < 499; i++) many.push(await add(`P${i}`, {}, sprints));
    ok(await write(item, { [cell]: [a, ...many] }));
    expect(stored(item, cell)).toHaveLength(501);
    expect(ok(await write(item, { [cell]: { add: [c] } }), 400).error).toBe("invalid_value");
  }, 60_000);

  it("stay when an assistant writes the cell", async () => {
    const { token } = ok(await boris.post("/api/tokens", { name: "Assistant", workspaceIds: [await boris.personalWorkspace()], readOnly: false, expiresInDays: null }));
    const call = await new Client(app).post(
      "/mcp",
      { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name: "update_database_row", arguments: { databaseId: items, rowId: item, values: { Sprint: { add: [c], remove: [a] } } } } },
      { authorization: `Bearer ${token}`, accept: "application/json, text/event-stream" },
    );
    expect(call.statusCode, call.body).toBe(200);
    expect(stored(item, cell)).toEqual([b, c]);
  });
});

describe("a long random run", () => {
  it("3,000 changes, trashes and restores by three writers agree with a simple model, on both sides", async () => {
    const on = await switchOn("related");
    const related = on("related");
    const sprint = await column({ name: "Sprint", type: "relation", config: { databaseId: sprints }, twoWay: true });
    const third = await inviteUser(app, boris, { name: "Tom", email: "tom@example.test", password: "db-password" });
    for (const pageId of [items, sprints]) app.db.insert(pagePermissions).values({ pageId, userId: await third.id(), role: "editor" }).run();
    const writers = [boris, rita, third];
    let seed = 20261229;
    const random = (n: number) => ((seed = (seed * 1103515245 + 12345) & 0x7fffffff) >>> 8) % n;
    const some = <T,>(list: readonly T[], n: number) => list.filter(() => random(list.length) < n);
    const rows: string[] = [];
    const targets: string[] = [];
    for (let i = 0; i < 10; i++) rows.push(await add(`I${i}`));
    for (let i = 0; i < 8; i++) targets.push(await add(`S${i}`, {}, sprints));
    const gone = new Set<string>();
    // The model: a set of pairs. What isn't in the trash can be linked and unlinked; nothing else changes.
    const pairs = new Set<string>();
    const key = (from: string, to: string, self: boolean) => (self && from > to ? `${to} ${from}` : `${from} ${to}`);
    let refused = 0;
    for (let step = 0; step < 3000; step++) {
      const kind = random(20);
      if (kind === 0) {
        const id = [...rows, ...targets][random(18)]!;
        if (gone.has(id)) await restore(id);
        else await trash(id);
        if (!gone.delete(id)) gone.add(id);
        continue;
      }
      const self = kind % 2 === 0;
      const reversed = !self && random(2) === 0;
      const [from, to] = self ? [rows, rows] : reversed ? [targets, rows] : [rows, targets];
      const row = from.filter((id) => !gone.has(id))[random(from.filter((id) => !gone.has(id)).length)];
      if (!row) continue;
      const others = to.filter((id) => id !== row);
      const [cell, database] = self ? [related, items] : reversed ? [sprint.config.twinPropertyId, sprints] : [sprint.id, items];
      const pair = (id: string) => (reversed ? key(id, row, false) : key(row, id, self));
      const live = others.filter((id) => !gone.has(id));
      const by = writers[random(3)]!;
      if (random(3) === 0) {
        const list = some(live, 3);
        ok(await write(row, { [cell]: list }, by, database));
        for (const id of live) if (list.includes(id)) pairs.add(`${cell === related ? "r" : "s"} ${pair(id)}`);
          else pairs.delete(`${cell === related ? "r" : "s"} ${pair(id)}`);
      } else {
        const [adds, removes] = [some(others, 2), some(others, 2)];
        const res = await write(row, { [cell]: { add: adds, remove: removes } }, by, database);
        if (adds.some((id) => gone.has(id))) {
          expect(res.statusCode).toBe(400);
          refused++;
          continue;
        }
        ok(res);
        for (const id of removes) pairs.delete(`${cell === related ? "r" : "s"} ${pair(id)}`);
        for (const id of adds) pairs.add(`${cell === related ? "r" : "s"} ${pair(id)}`);
      }
    }
    for (const id of gone) await restore(id);
    expect(refused).toBeGreaterThan(50);
    for (const row of rows) {
      expect([...(await shown(row, related))].sort()).toEqual(rows.filter((id) => id !== row && pairs.has(`r ${key(row, id, true)}`)).sort());
      expect([...(await shown(row, sprint.id))].sort()).toEqual(targets.filter((id) => pairs.has(`s ${row} ${id}`)).sort());
      expect(new Set(stored(row, related)).size).toBe(stored(row, related).length);
    }
    for (const target of targets) expect([...(await shown(target, sprint.config.twinPropertyId, sprints))].sort()).toEqual(rows.filter((id) => pairs.has(`s ${id} ${target}`)).sort());
  }, 240_000);
});
