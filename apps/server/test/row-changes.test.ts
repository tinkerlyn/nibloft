import { randomBytes, randomUUID } from "node:crypto";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { mobileCommandResultsSchema, type ButtonConfigInput, type DatabaseData, type DatabaseProperty } from "@nibloft/shared";
import { recordedChangeSchema, type RecordedChange } from "@nibloft/shared/row-events";
import { eq } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { setAccessColumn } from "../src/access-columns.js";
import { newOperation } from "../src/change-context.js";
import { writeRowEdit, prepareRowEdit } from "../src/row-creation.js";
import { pages, rowChanges } from "../src/db/schema.js";
import { beginHistoryRetentionReview } from "../src/history-retention.js";
import { patchPolicy, workspaceScope } from "../src/policy.js";
import { changesOfDatabase, changesOfRow, cleanRowChanges, recordedSince } from "../src/row-change-log.js";
import { announceRowsLeftBehind, cellChange, recordChanges } from "../src/row-changes.js";
import { Client, inviteUser, makeApp, setupAdmin, usePartialDatabases } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

const NOW = "2026-11-02T10:00";
const DAY = 86_400_000;

let app: FastifyInstance;
let boris: Client;
let borisId: string;
let space: string;
let items: string;
let projects: string;
let title: string;
let status: string;
let note: string;
let done: string;
let labels: string;
let when: string;
/** The project of an item, and the items of a project. */
let project: DatabaseProperty;
let twin: string;

const ok = <T = any>(res: LightMyRequestResponse, code = 200): T => {
  expect(res.statusCode, res.body).toBe(code);
  return res.json();
};
const url = (rest = "", id = items) => `/api/databases/${id}${rest}`;
const newDatabase = async (name: string) => ok(await boris.post("/api/databases", { workspaceId: space, title: name })).database as DatabaseData;
const column = async (name: string, type: string, config = {}, id = items, twoWay = false) =>
  ok(await boris.post(url("/properties", id), { name, type, config, twoWay })).property as DatabaseProperty;
const add = async (name: string, values: Record<string, unknown> = {}, id = items) =>
  ok(await boris.post(url("/rows", id), { title: name, values })).row.id as string;
const edit = async (row: string, values: Record<string, unknown>, id = items) => ok(await boris.patch(url(`/rows/${row}`, id), { values }));
const raw = () => app.db.$client;
const lastLine = () => raw().prepare("SELECT coalesce(max(id), 0) FROM row_changes").pluck().get() as number;

/** The lines after `since`, each one as the contract has it. */
function lines(since = 0): RecordedChange[] {
  const databases = raw().prepare("SELECT DISTINCT database_id FROM row_changes WHERE id > ?").pluck().all(since) as string[];
  const found = databases.flatMap((id) => changesOfDatabase(app.db, borisId, id, { since })).sort((a, b) => a.id - b.id);
  return found.map((line) => recordedChangeSchema.parse(line));
}
/** A cell of a line, whatever its labels are. */
const from = (before: unknown, after: unknown) => [before, after, expect.objectContaining({ column: expect.any(String) })];
/** What `write` left in the record. */
async function recorded(write: () => unknown) {
  const since = lastLine();
  await write();
  await app.automations.idle();
  return lines(since);
}

beforeEach(async () => {
  app = await makeApp();
  boris = await setupAdmin(app);
  borisId = await boris.id();
  space = await boris.personalWorkspace();
  const made = await newDatabase("Items");
  items = made.id;
  title = made.properties.find((p) => p.type === "title")!.id;
  projects = (await newDatabase("Projects")).id;
  const options = (...names: string[]) => ({ options: names.map((name) => ({ id: name.toLowerCase(), name })) });
  status = (await column("Status", "select", options("Open", "Closed"))).id;
  labels = (await column("Labels", "multi_select", options("Web", "Api", "Docs"))).id;
  note = (await column("Note", "text")).id;
  done = (await column("Done", "checkbox")).id;
  when = (await column("When", "date")).id;
  project = await column("Project", "relation", { databaseId: projects }, items, true);
  twin = project.config.twinPropertyId!;
});
afterEach(async () => {
  await app.close();
});

const uuid = () => {
  const clock = Date.now().toString(16).padStart(12, "0");
  const entropy = randomBytes(9).toString("hex");
  return `${clock.slice(0, 8)}-${clock.slice(8)}-7${entropy.slice(0, 3)}-8${entropy.slice(3, 6)}-${entropy.slice(6)}`;
};
/** Signs an iPad in; each call sends one command and gives its id. */
async function device() {
  const anon = new Client(app);
  const headers = bearer((await signInDevice(anon, boris)).access_token);
  const { incarnation } = ok(await anon.request("GET", "/api/mobile/v1/catalog/snapshot", undefined, headers)).watermark;
  /** `fields`: those of the page `payload.id` that the command changes, or of a column with `selector`. */
  return async (type: string, payload: { id: string } & Record<string, unknown>, fields: string | string[] = [], selector = "") => {
    const base: Record<string, string> = {};
    for (const field of [fields].flat()) {
      base[field] = ok(await anon.request("GET", `/api/mobile/v1/commands/revisions?id=${payload.id}${selector}`, undefined, headers)).fields[field].revision;
    }
    const command = { id: uuid(), type, payload, base, dependsOn: [] };
    const answer = await anon.post("/api/mobile/v1/commands", { incarnation, commands: [command] }, headers);
    expect(mobileCommandResultsSchema.parse(ok(answer)).outcomes, answer.body).toMatchObject([{ outcome: "applied" }]);
    return command.id;
  };
}
const newToken = async () => ok(await boris.post("/api/tokens", { name: "Agent", workspaceIds: [space], readOnly: false, expiresInDays: null }));
async function mcp(token: string) {
  const base = app.server.listening ? app.listeningOrigin : await app.listen({ port: 0, host: "127.0.0.1" });
  const client = new McpClient({ name: "test", version: "1.0.0" });
  await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
  return client;
}
async function pageWithButton(config: ButtonConfigInput) {
  const page = await boris.createPage(space, "Buttons");
  ok(await boris.put(`/api/pages/${page}/content`, { content: { type: "doc", content: [{ type: "buttonBlock", attrs: { id: "btn-1", config } }] } }));
  return page;
}

// Servers of their own, on a busy machine.
vi.setConfig({ testTimeout: 30_000 });

describe("a change of a cell is one line, with the person, the way and what it was before", () => {
  const closed = () => ({ [status]: ["open", "closed", { column: "Status", names: { open: "Open", closed: "Closed" } }] });

  it("from the web, also as a card dragged to another column of a board", async () => {
    const row = await add("A", { [status]: "open" });
    const change = { kind: "row.changed", source: "web", actorId: borisId, executor: null, depth: 0, causeId: null, rowId: row, databaseId: items };
    // A board sends the cell, then the new place.
    const drag = await recorded(async () => {
      await edit(row, { [status]: "closed" });
      ok(await boris.post(url(`/rows/${row}/move`), { after: null }));
    });
    expect(drag).toMatchObject([{ ...change, cells: closed() }]);
    expect(await recorded(() => edit(row, { [note]: "Hello", [done]: true }))).toMatchObject([
      { ...change, cells: { [note]: [null, "Hello", { column: "Note" }], [done]: [null, true, { column: "Done" }] } },
    ]);
    expect(changesOfRow(app.db, borisId, row).map((line) => line.kind)).toEqual(["row.changed", "row.changed", "row.created"]);
  });

  it("through the API, and by an agent over MCP", async () => {
    const row = await add("A", { [status]: "open" });
    const { token, ...answer } = await newToken();
    const id = answer.id ?? (raw().prepare("SELECT id FROM api_tokens").pluck().get() as string);
    const executor = { type: "token", id };
    const anon = new Client(app);
    const api = await recorded(async () => ok(await anon.request("PATCH", url(`/rows/${row}`), { values: { [status]: "closed" } }, bearer(token))));
    expect(api).toMatchObject([{ kind: "row.changed", source: "api", actorId: borisId, executor, cells: closed() }]);

    const client = await mcp(token);
    const agent = await recorded(() =>
      client.callTool({ name: "update_database_row", arguments: { rowId: row, databaseId: items, values: { Note: "By an agent" } } }),
    );
    expect(agent).toMatchObject([
      { kind: "row.changed", source: "agent", actorId: borisId, executor, cells: { [note]: [null, "By an agent", { column: "Note" }] } },
    ]);
    const made = await recorded(() => client.callTool({ name: "add_database_row", arguments: { databaseId: items, values: { Note: "New" } } }));
    expect(made).toMatchObject([{ kind: "row.created", source: "agent", actorId: borisId, executor, cells: null }]);
    await client.close();
  });

  it("from a change to a column that rewrites cells: the person's, as the web or as an agent", async () => {
    const row = await add("A", { [status]: "open", [labels]: ["web", "api"], [note]: "12" });
    const { token } = await newToken();
    const client = await mcp(token);
    const executor = { type: "token", id: raw().prepare("SELECT id FROM api_tokens").pluck().get() };
    const by = { kind: "row.changed", actorId: borisId, rowId: row, databaseId: items };
    const agent = { ...by, source: "agent", executor };
    const tool = (name: string, args: object) => recorded(() => client.callTool({ name, arguments: { databaseId: items, ...args } }));

    expect(await tool("update_column", { column: "Note", type: "number" })).toMatchObject([{ ...agent, cells: { [note]: from("12", 12) } }]);
    expect(await tool("update_options", { column: "Labels", delete: ["Web"] })).toMatchObject([{ ...agent, cells: { [labels]: from(["web"], []) } }]);
    const gone = await tool("delete_column", { column: "Status" });
    expect(gone).toMatchObject([agent]);
    expect(gone[0]!.cells![status]!.slice(0, 2)).toEqual(["open", null]);
    await client.close();

    expect(await recorded(async () => ok(await boris.patch(url(`/properties/${note}`), { type: "text" })))).toMatchObject([
      { ...by, source: "web", executor: null, cells: { [note]: from(12, "12") } },
    ]);
  });

  it("from the iPad, where the command is the operation", async () => {
    const row = await add("A", { [status]: "open" });
    const send = await device();
    let command = "";
    const cells = await recorded(async () => {
      command = await send("row.setCells", { id: row, databaseId: items, values: { [status]: "closed" } }, `p:${status}`);
    });
    expect(cells).toMatchObject([{ kind: "row.changed", source: "ipad", actorId: borisId, executor: null, operationId: command, cells: closed() }]);
    const made = await recorded(async () => {
      command = await send("row.create", { id: randomUUID(), databaseId: items, title: "Offline", values: {} });
    });
    expect(made).toMatchObject([{ kind: "row.created", source: "ipad", actorId: borisId, operationId: command, cells: null }]);
  });

  it("from the iPad's changes to a column that change its cells: the person's, one operation each", async () => {
    const people = (await column("Who", "person")).id;
    const other = await (await inviteUser(app, boris, { name: "Ada", email: "ada@example.test", password: "ada-passphrase" })).id();
    const row = await add("A", { [status]: "open", [labels]: ["web", "api"], [note]: "12", [people]: [borisId, other] });
    const send = await device();
    const change = async (type: string, id: string, patch: object) => {
      let operationId = "";
      const made = await recorded(async () => {
        operationId = await send(type, { id, databaseId: items, ...patch }, ["property", "cells"], `&kind=property&databaseId=${items}`);
      });
      expect(made).toHaveLength(1);
      expect(made[0]).toMatchObject({ kind: "row.changed", rowId: row, actorId: borisId, executor: null, operationId });
      return made[0]!;
    };
    expect(await change("property.update", note, { type: "number" })).toMatchObject({ source: "ipad", cells: { [note]: from("12", 12) } });
    const kept = [{ id: "api", name: "Api", color: "gray" }];
    expect(await change("property.update", labels, { config: { options: kept } })).toMatchObject({ source: "ipad", cells: { [labels]: from(["web"], []) } });
    const single = await change("property.setMeaning", people, { single: true, keep: "first" });
    expect(single).toMatchObject({ source: "column", cells: { [people]: from([other], []) } });
    const gone = await change("property.delete", status, {});
    expect(gone.source).toBe("ipad");
    expect(gone.cells![status]!.slice(0, 2)).toEqual(["open", null]);
  });

  it("the title is a cell too: in the table, in the page's header and on the iPad", async () => {
    const row = await add("One");
    const cells = (before: string, after: string) => ({ [title]: from(before, after) });
    expect(await recorded(async () => ok(await boris.patch(url(`/rows/${row}`), { title: "Two" })))).toMatchObject([
      { source: "web", cells: cells("One", "Two") },
    ]);
    expect(await recorded(async () => ok(await boris.patch(`/api/pages/${row}`, { title: "Three" })))).toMatchObject([
      { source: "web", actorId: borisId, rowId: row, databaseId: items, cells: cells("Two", "Three") },
    ]);
    const send = await device();
    const renamed = await recorded(() => send("page.rename", { id: row, title: "Four" }, "title"));
    expect(renamed).toMatchObject([{ source: "ipad", actorId: borisId, cells: cells("Three", "Four") }]);
    // Pages that are no rows have no record.
    const page = await boris.createPage(space, "Page");
    expect(await recorded(async () => ok(await boris.patch(`/api/pages/${page}`, { title: "Other" })))).toEqual([]);
  });

  it("by a button, by an automation because of it, and by an answer to a form", async () => {
    const button = (await column("Close", "button", { button: { label: "Close", steps: [{ type: "update_row", values: { [status]: "closed" } }] } })).id;
    const row = await add("A", { [status]: "open" });
    const { id: automation } = ok(
      await boris.post(url("/automations"), {
        name: "Closed",
        trigger: { type: "property_changed", propertyId: status },
        steps: [
          { type: "update_row", values: { [note]: "Closed" } },
          { type: "add_row", databaseId: items, values: { [title]: "Follow-up" } },
        ],
      }),
    ).automation;
    const pressed = await recorded(async () =>
      ok(await boris.post("/api/buttons/run", { now: NOW, source: { kind: "column", databaseId: items, propertyId: button, rowId: row } })),
    );
    const cause = pressed[0]!.id;
    const by = { source: "automation", actorId: borisId, executor: { type: "automation", id: automation }, depth: 1, causeId: cause };
    expect(pressed).toMatchObject([
      { source: "button", actorId: borisId, executor: { type: "button", id: button }, depth: 0, causeId: null, rowId: row, cells: closed() },
      { ...by, kind: "row.changed", rowId: row, cells: { [note]: [null, "Closed", { column: "Note" }] } },
      { ...by, kind: "row.created", cells: null },
    ]);

    const config: ButtonConfigInput = {
      label: "Send",
      form: { fields: [{ id: "f1", label: "Idea", type: "text", required: true }] },
      steps: [{ type: "add_row", databaseId: items, values: { [title]: "{{form.Idea}}" } }],
    };
    const form = await pageWithButton(config);
    const { link } = ok(await boris.put("/api/buttons/public-link", { pageId: form, blockId: "btn-1", publish: config }));
    const anon = new Client(app);
    const { revision } = ok(await anon.get(`/api/forms/${link.token}`));
    // The steps run as the author of the form, who didn't fill it in.
    expect(await recorded(async () => ok(await anon.post(`/api/forms/${link.token}`, { now: NOW, revision, form: { f1: "Picnic" } })))).toMatchObject([
      { kind: "row.created", source: "form", actorId: null, executor: { type: "button", id: "btn-1" } },
    ]);
  });

  it("by a row added, which sets an automation off, and by a recurring template", async () => {
    ok(await boris.post(url("/automations"), { name: "New", trigger: { type: "row_added" }, steps: [{ type: "update_row", values: { [note]: "Seen" } }] }));
    const [made, seen, ...more] = await recorded(() => add("A"));
    expect(made).toMatchObject({ kind: "row.created", source: "web", depth: 0, cells: null });
    expect(seen).toMatchObject({ kind: "row.changed", source: "automation", depth: 1, causeId: made!.id });
    expect(more).toEqual([]);

    const template = ok(await boris.post(url("/templates"))).template.id;
    // A template is no row: nothing about it is recorded.
    expect(lines().some((line) => line.rowId === template)).toBe(false);
    const daily = {
      frequency: "daily",
      interval: 1,
      weekdays: [],
      monthDay: 1,
      time: "08:00",
      timeZone: "Europe/Paris",
      startDate: "2026-01-01",
      parentId: null,
    };
    const due = new Date(ok(await boris.put(`/api/pages/${template}/recurrence`, daily)).recurrence.nextRunAt);
    const [recurring] = await recorded(() => app.recurrences.tick(new Date(due.getTime() + 60_000)));
    expect(recurring).toMatchObject({ kind: "row.created", source: "recurrence", actorId: borisId, executor: { type: "recurrence", id: template } });
  });
});

describe("rows that change along", () => {
  it("the other side of a relation, in the same operation and without anybody's title", async () => {
    const [web, api] = [await add("Web", {}, projects), await add("Api", {}, projects)];
    const row = await add("A");
    const linked = await recorded(() => edit(row, { [project.id]: [web] }));
    expect(linked).toMatchObject([
      { source: "web", rowId: row, cells: { [project.id]: [[], [web], { column: "Project", databaseId: projects }] } },
      {
        source: "other_side",
        actorId: borisId,
        rowId: web,
        databaseId: projects,
        cells: { [twin]: [[], [row], expect.objectContaining({ databaseId: items })] },
      },
    ]);
    expect(new Set(linked.map((line) => line.operationId)).size).toBe(1);
    const moved = await recorded(() => edit(row, { [project.id]: [api] }));
    expect(moved).toHaveLength(3);
    expect(moved).toMatchObject([{ cells: { [project.id]: from([web], [api]) } }, { source: "other_side" }, { source: "other_side" }]);
    // From the project, the item is the other side.
    const back = await recorded(() => edit(api, { [twin]: [] }, projects));
    expect(back).toMatchObject([
      { source: "web", rowId: api, cells: { [twin]: from([row], []) } },
      { source: "other_side", rowId: row, cells: { [project.id]: from([api], []) } },
    ]);
    // Its own title is a cell of a row. Those of the rows it is linked to are nowhere.
    expect(JSON.stringify(raw().prepare("SELECT cells FROM row_changes").pluck().all())).not.toMatch(/"(Web|Api|A)"/);
  });

  it("rows from a CSV file: a line each without cells, and one for what they are linked to", async () => {
    const big = await add("Big", {}, projects);
    const name = raw().prepare("SELECT name FROM database_properties WHERE id = ?").pluck().get(title);
    const csv = [`${name},Project`, ...Array.from({ length: 25 }, (_, i) => `Item ${i},Big`)].join("\n");
    const imported = await recorded(async () => ok(await boris.post(url("/import"), { csv, createColumns: false })));
    const made = imported.filter((line) => line.kind === "row.created");
    expect(made).toHaveLength(25);
    for (const line of made) expect(line).toMatchObject({ source: "import", actorId: borisId, executor: { type: "import", id: null }, cells: null });
    const [other, ...more] = imported.filter((line) => line.kind !== "row.created");
    expect(more).toEqual([]);
    expect(other).toMatchObject({ source: "other_side", rowId: big, operationId: made[0]!.operationId });
    expect(new Set(other!.cells![twin]![1] as string[])).toEqual(new Set(made.map((line) => line.rowId)));
  });

  // With a second level SQLite copies each page before it changes it, and every import into a database is slower than the last.
  it("an import is one transaction, without a second level inside", async () => {
    const client = raw();
    const inner: string[] = [];
    const [transaction, prepare] = [client.transaction.bind(client), client.prepare.bind(client)];
    client.transaction = ((run: (...args: never[]) => unknown) => {
      const wrapped = transaction(run as never) as unknown as ((...args: unknown[]) => unknown) & Record<string, (...args: unknown[]) => unknown>;
      const noted =
        (how: (...args: unknown[]) => unknown) =>
        (...args: unknown[]) => {
          if (client.inTransaction) inner.push("transaction");
          return how(...args);
        };
      return Object.assign(noted(wrapped), Object.fromEntries(["deferred", "immediate", "exclusive"].map((name) => [name, noted(wrapped[name]!)])));
    }) as never;
    client.prepare = ((source: string) => {
      if (/^\s*savepoint/i.test(source)) inner.push(source);
      return prepare(source);
    }) as never;
    try {
      const name = prepare("SELECT name FROM database_properties WHERE id = ?").pluck().get(title);
      ok(await boris.post(url("/import"), { csv: `${name},Note\nA,1\nB,2`, createColumns: false }));
      expect(inner).toEqual([]);
      // The check sees one where there is one.
      recordChanges(app.db, newOperation("web", borisId), () => app.db.transaction(() => undefined));
      expect(inner).toHaveLength(1);
    } finally {
      Object.assign(client, { transaction, prepare });
    }
  });

  it("forty items put into a project with five hundred: 41 lines, the project's with the forty ids", async () => {
    const big = await add("Big", {}, projects);
    const ids = Array.from({ length: 540 }, () => randomUUID());
    const [there, more] = [ids.slice(0, 500), ids.slice(500)];
    app.db.transaction((tx) => {
      const values = ids.map((id, i) => ({
        id,
        workspaceId: space,
        parentId: items,
        kind: "row" as const,
        title: `Item ${i}`,
        props: i < 500 ? { [project.id]: [big] } : {},
      }));
      tx.insert(pages).values(values).run();
      tx.update(pages)
        .set({ props: { [twin]: there } })
        .where(eq(pages.id, big))
        .run();
    });
    const put = await recorded(() =>
      app.db.transaction((tx) =>
        recordChanges(tx, newOperation("web", borisId), () => {
          for (const id of more) writeRowEdit(tx, borisId, items, id, prepareRowEdit(tx, borisId, items, id, { values: { [project.id]: [big] } }));
        }),
      ),
    );
    expect(put).toHaveLength(41);
    const list = put.find((line) => line.rowId === big)!.cells![twin]!;
    expect(list[0]).toEqual([]);
    expect(new Set(list[1] as string[])).toEqual(new Set(more));
    expect(list[1]).toHaveLength(40);
  });

  it("the former parent and project of a sub-item, and the dates of what waits", async () => {
    const { properties } = ok(await boris.put(url("/structure"), { subItems: true, dependencies: true }));
    const role = (name: string) => (properties as DatabaseProperty[]).find((p) => p.config.role === name)!;
    const [parent, children, blocks, blockedBy] = ["parent", "children", "blocks", "blockedBy"].map(role) as [
      DatabaseProperty,
      DatabaseProperty,
      DatabaseProperty,
      DatabaseProperty,
    ];
    const [first, second, child] = [await add("First"), await add("Second"), await add("Child")];
    await edit(child, { [parent.id]: [first] });
    // Taken from the other side: the child has one parent, so the first lets go of it.
    const taken = await recorded(() => edit(second, { [children.id]: [child] }));
    expect(taken.map(({ rowId, source }) => [rowId, source]).sort()).toEqual(
      [
        [first, "other_side"],
        [second, "web"],
        [child, "other_side"],
      ].sort(),
    );
    expect(taken.find((line) => line.rowId === child)!.cells).toMatchObject({ [parent.id]: from([first], [second]) });

    ok(await boris.patch(url(`/properties/${blocks.id}`), { config: { ...blocks.config, shiftDependents: true } }));
    const before = await add("Before", { [when]: { start: "2026-12-01", end: "2026-12-04" } });
    const after = await add("After", { [when]: { start: "2026-12-07", end: null }, [blockedBy.id]: [before] });
    const shifted = await recorded(() => edit(before, { [when]: { start: "2026-12-02", end: "2026-12-07" } }));
    expect(shifted).toMatchObject([
      { rowId: before, source: "web" },
      { rowId: after, source: "date_shift", cells: { [when]: from({ start: "2026-12-07", end: null }, { start: "2026-12-10", end: null }) } },
    ]);
    expect(shifted).toHaveLength(2);
  });
});

describe("kinds of links", () => {
  const by = (source: string, cut: RecordedChange[]) => ({ kind: "row.changed", source, actorId: borisId, executor: null, depth: 0, operationId: cut[0]!.operationId });
  const cellsOf = (list: RecordedChange[], row: string) => list.find((line) => line.rowId === row)?.cells;

  it("related: the row it was set on, and the same column of the other row as tidied up", async () => {
    const { properties } = ok(await boris.put(url("/structure"), { related: true }));
    const related = (properties as DatabaseProperty[]).find((p) => p.config.role === "related")!.id;
    const [a, b] = [await add("A"), await add("B")];
    const linked = await recorded(() => edit(a, { [related]: [b] }));
    expect(linked).toHaveLength(2);
    expect(linked.find((line) => line.rowId === a)).toMatchObject({ ...by("web", linked), cells: { [related]: from([], [b]) } });
    expect(linked.find((line) => line.rowId === b)).toMatchObject({ ...by("other_side", linked), cells: { [related]: from([], [a]) } });
  });

  it("a duplicate that moves to another original: three rows, one operation", async () => {
    const { properties } = ok(await boris.put(url("/structure"), { duplicates: true }));
    const [duplicates, duplicatedBy] = ["duplicates", "duplicatedBy"].map((role) => (properties as DatabaseProperty[]).find((p) => p.config.role === role)!.id);
    const [first, second, copy] = [await add("First"), await add("Second"), await add("Copy")];
    await edit(copy, { [duplicates!]: [first] });
    const moved = await recorded(() => edit(second, { [duplicatedBy!]: [copy] }));
    expect(moved).toHaveLength(3);
    expect(cellsOf(moved, copy)).toMatchObject({ [duplicates!]: from([first], [second]) });
    expect(moved.find((line) => line.rowId === first)).toMatchObject({ ...by("other_side", moved), cells: { [duplicatedBy!]: from([copy], []) } });
  });

  it("a column that becomes a kind, and a kind that is deleted: one operation of the person, only the links that changed", async () => {
    const waits = await column("Waits for", "relation", { databaseId: items });
    const [a, b, c] = [await add("A"), await add("B"), await add("C")];
    await edit(a, { [waits.id]: [b, c] });
    // Refused: nothing in the record.
    await edit(c, { [waits.id]: [c] });
    expect(await recorded(async () => ok(await boris.put(url("/structure"), { adopt: { propertyId: waits.id, role: "blockedBy" } }), 409))).toEqual([]);
    await edit(c, { [waits.id]: null });
    const adopted = await recorded(async () => ok(await boris.put(url("/structure"), { adopt: { propertyId: waits.id, role: "blockedBy" } })));
    expect(adopted).toHaveLength(2);
    for (const line of adopted) expect(line).toMatchObject(by("column", adopted));
    const blocks = (ok(await boris.get(url("/properties"))).properties as DatabaseProperty[]).find((p) => p.config.role === "blocks")!.id;
    for (const row of [b, c]) expect(cellsOf(adopted, row)).toEqual({ [blocks]: from([], [a]) });
    const gone = await recorded(async () => ok(await boris.put(url("/structure"), { dependencies: false })));
    expect(gone).toHaveLength(3);
    for (const line of gone) expect(line).toMatchObject(by("column", gone));
    expect(cellsOf(gone, a)).toMatchObject({ [waits.id]: [[b, c], [], { column: "Waits for", databaseId: items }] });
    const { properties } = ok(await boris.put(url("/structure"), { related: true }));
    const related = (properties as DatabaseProperty[]).find((p) => p.config.role === "related")!.id;
    await edit(a, { [related]: [b] });
    const byColumn = await recorded(async () => ok(await boris.delete(url(`/properties/${related}`))));
    expect(byColumn).toHaveLength(2);
    for (const line of byColumn) expect(line).toMatchObject(by("web", byColumn));
  });
});

describe("a column limited to one entry", () => {
  const single = (keep = {}) => boris.put(url(`/properties/${project.id}/meaning`), { single: true, ...keep });

  it("cuts the rows with several in one operation of the person", async () => {
    const [web, api] = [await add("Web", {}, projects), await add("Api", {}, projects)];
    const rows = [await add("A"), await add("B"), await add("C")];
    for (const row of rows) await edit(row, { [project.id]: [web, api] });
    // Refused as long as nobody said which entry stays.
    expect(await recorded(async () => ok(await single(), 409))).toEqual([]);
    const cut = await recorded(async () => ok(await single({ keep: "first" })));
    const by = { kind: "row.changed", source: "column", actorId: borisId, executor: null, depth: 0, causeId: null, operationId: cut[0]!.operationId };
    // One line per row, and one for the project they all left, with the rows that left it and not its whole list.
    expect(cut).toHaveLength(4);
    for (const line of cut) expect(line).toMatchObject(by);
    for (const row of rows) expect(cut.find((line) => line.rowId === row)!.cells).toMatchObject({ [project.id]: from([api], []) });
    const left = cut.find((line) => line.rowId === api)!.cells![twin]!;
    expect([new Set(left[0] as string[]), left[1]]).toEqual([new Set(rows), []]);
  });

  it("moves an item that is added to a second project: three lines, the person's and two of the server", async () => {
    ok(await single());
    const row = await add("A");
    const [web, api] = [await add("Web", {}, projects), await add("Api", {}, projects)];
    await edit(web, { [twin]: [row] }, projects);
    const moved = await recorded(() => edit(api, { [twin]: [row] }, projects));
    expect(moved).toHaveLength(3);
    const lineOf = (id: string) => moved.find((line) => line.rowId === id);
    const by = { actorId: borisId, operationId: moved[0]!.operationId };
    expect(lineOf(api)).toMatchObject({ ...by, source: "web", cells: { [twin]: from([], [row]) } });
    expect(lineOf(row)).toMatchObject({ ...by, source: "other_side", cells: { [project.id]: from([web], [api]) } });
    expect(lineOf(web)).toMatchObject({ ...by, source: "other_side", cells: { [twin]: from([row], []) } });
  });
});

describe("the keys of an ID column", () => {
  it("are given in the person's operation, as the server's own work in the rows nobody wrote", async () => {
    ok(await boris.put(url(`/properties/${project.id}/meaning`), { single: true }));
    const key = (await column("Key", "text", {}, projects)).id;
    const [web, late] = [await add("Web", { [key]: "WEB" }, projects), await add("Late", {}, projects)];
    const [first, second] = [await add("A", { [project.id]: [web] }), await add("B", { [project.id]: [late] })];
    const ref = (await column("ID", "unique_id")).id;
    const switched = await recorded(async () =>
      ok(await boris.put(url(`/properties/${ref}/meaning`), { numberBy: { relationPropertyId: project.id, keyPropertyId: key }, next: { [web]: 7 } })),
    );
    // The record holds the number: B had 2 and keeps it, as its project has no key.
    expect(switched).toMatchObject([{ rowId: first, source: "column", actorId: borisId, cells: { [ref]: from(1, 7) } }]);

    // The person's own row: what came with their change is part of it.
    let row = "";
    expect(await recorded(async () => (row = await add("C", { [project.id]: [web] })))).toHaveLength(2);
    const moved = await recorded(() => edit(row, { [project.id]: [late] }));
    expect(new Set(moved.map((line) => line.operationId)).size).toBe(1);
    expect(moved.find((line) => line.rowId === row)).toMatchObject({ source: "web", cells: { [project.id]: from([web], [late]) } });

    // The project gets its key: its rows change along.
    const given = await recorded(() => edit(late, { [key]: "late" }, projects));
    expect(new Set(given.map((line) => line.operationId)).size).toBe(1);
    expect(given.find((line) => line.rowId === late)).toMatchObject({ source: "web", cells: { [key]: from(null, "LATE") } });
    expect(given.find((line) => line.rowId === second)).toMatchObject({ source: "column", actorId: borisId, cells: { [ref]: from(2, 1) } });
    expect(given.find((line) => line.rowId === row)).toMatchObject({ source: "column", actorId: borisId, cells: { [ref]: from(8, 2) } });
  });
});

describe("an item whose access follows its project", () => {
  beforeEach(() => usePartialDatabases());
  afterEach(() => usePartialDatabases(false));
  const pointer = (row: string) => raw().prepare("SELECT scope_row_id FROM row_scopes WHERE row_id = ?").pluck().get(row);
  const past = (row: string) => raw().prepare("SELECT scope_row_id FROM row_scope_past WHERE row_id = ? ORDER BY until").pluck().all(row);

  it("moved to another one: one operation, and the triggers of both see each write once", async () => {
    ok(await boris.put(url(`/properties/${project.id}/meaning`), { single: true }));
    const [web, api] = [await add("Web", {}, projects), await add("Api", {}, projects)];
    app.db.transaction((tx) => setAccessColumn(tx, borisId, items, project.id), { behavior: "immediate" });
    let row = "";
    expect(await recorded(async () => (row = await add("A", { [project.id]: [web] })))).toHaveLength(2);
    expect([pointer(row), past(row)]).toEqual([web, []]);

    const moved = await recorded(() => edit(row, { [project.id]: [api] }));
    expect(moved).toHaveLength(3);
    expect(new Set(moved.map((line) => line.operationId)).size).toBe(1);
    expect(moved.find((line) => line.rowId === row)).toMatchObject({ source: "web", cells: { [project.id]: from([web], [api]) } });
    expect([pointer(row), past(row)]).toEqual([api, [web]]);

    // Added from the project, where the item is the row that changes along.
    expect(await recorded(() => edit(web, { [twin]: [row] }, projects))).toHaveLength(3);
    expect([pointer(row), past(row)]).toEqual([web, [web, api]]);

    // Written by nobody the record knows: the net writes one line, and the pointer still follows.
    const unannounced = await recorded(() =>
      raw()
        .prepare(`UPDATE pages SET props = json_set(props, '$."' || ? || '"', json(?)) WHERE id = ?`)
        .run(project.id, JSON.stringify([api]), row),
    );
    expect(unannounced).toMatchObject([{ rowId: row, source: "unknown", actorId: null, cells: { [project.id]: [[web], [api]] } }]);
    expect([pointer(row), past(row)]).toEqual([api, [web, api, web]]);

    // The setting itself changes no row.
    expect(await recorded(() => app.db.transaction((tx) => setAccessColumn(tx, borisId, items, null), { behavior: "immediate" }))).toEqual([]);
  });
});

describe("what leaves no line", () => {
  it("a refused change, one that is undone, and the undone part of one", async () => {
    const row = await add("A", { [status]: "open" });
    const context = () => newOperation("web", borisId);
    const write = (tx: Parameters<Parameters<typeof app.db.transaction>[0]>[0], id: string, values: Record<string, unknown>) =>
      writeRowEdit(tx, borisId, items, id, prepareRowEdit(tx, borisId, items, id, { values }));
    expect(await recorded(async () => ok(await boris.patch(url(`/rows/${row}`), { values: { [status]: "nothing" } }), 400))).toEqual([]);
    expect(await recorded(() => edit(row, { [status]: "open" }))).toEqual([]);
    expect(
      await recorded(() =>
        expect(() =>
          app.db.transaction((tx) => {
            recordChanges(tx, context(), () => write(tx, row, { [status]: "closed" }));
            throw new Error("undone");
          }),
        ).toThrow("undone"),
      ),
    ).toEqual([]);
    const other = await add("B");
    const partly = await recorded(() =>
      app.db.transaction((tx) =>
        recordChanges(tx, context(), () => {
          write(tx, row, { [note]: "Kept" });
          expect(() =>
            tx.transaction((part) => {
              write(part, row, { [status]: "closed" });
              write(part, other, { [note]: "Gone" });
              throw new Error("undone");
            }),
          ).toThrow("undone");
        }),
      ),
    );
    expect(partly).toMatchObject([{ rowId: row, cells: { [note]: from(null, "Kept") } }]);
    expect(Object.keys(partly[0]!.cells!)).toEqual([note]);
    // There and back within one operation is no change.
    expect(
      await recorded(() =>
        recordChanges(app.db, context(), () => {
          write(app.db as never, row, { [status]: "closed" });
          write(app.db as never, row, { [status]: "open" });
        }),
      ),
    ).toEqual([]);
    // An operation that failed doesn't hold on to the next write.
    expect(() =>
      recordChanges(app.db, context(), () => {
        throw new Error("failed");
      }),
    ).toThrow("failed");
    expect(await recorded(() => edit(row, { [note]: "Next" }))).toHaveLength(1);
  });
});

describe("the net", () => {
  const net = { source: "unknown", actorId: null, executor: null, depth: 0, causeId: null };

  it("catches what no operation announced, with what changed and nothing else", async () => {
    const row = await add("A", { [status]: "open", [labels]: ["web", "api"], [note]: "Same" });
    const long = "é😀".repeat(600);
    const caught = await recorded(() =>
      app.db
        .update(pages)
        .set({ title: 'Say "hi"', props: { [status]: "closed", [labels]: ["api", "docs"], [note]: "Same", [done]: true, x: long, n: 1.5 } })
        .where(eq(pages.id, row))
        .run(),
    );
    expect(caught).toMatchObject([{ ...net, kind: "row.changed", rowId: row, databaseId: items }]);
    expect(caught[0]!.cells).toEqual({
      [title]: ["A", 'Say "hi"'],
      [status]: ["open", "closed"],
      [labels]: [["web"], ["docs"]],
      [done]: [null, true],
      x: [null, { length: 1200 }],
      n: [null, 1.5],
    });
    // Cells that go, and a row whose cells are written anew with nothing in them changed.
    expect((await recorded(() => raw().prepare("UPDATE pages SET props = json_object(?, 'closed') WHERE id = ?").run(status, row)))[0]!.cells).toMatchObject({
      [done]: [true, null],
      [labels]: [["api", "docs"], []],
      x: [{ length: 1200 }, null],
    });
    expect(await recorded(() => raw().prepare("UPDATE pages SET props = json_set(props, '$.a', json('null')) WHERE id = ?").run(row))).toEqual([]);
    expect(await recorded(() => raw().prepare("UPDATE pages SET props = NULL WHERE id = ?").run(row))).toHaveLength(1);
    // Other fields of a row are none of the record's business.
    expect(await recorded(() => raw().prepare("UPDATE pages SET icon = '🙂', position = 5, updated_at = 1 WHERE id = ?").run(row))).toEqual([]);
  });

  it("a row made, put in the trash, restored and moved", async () => {
    const row = await add("A");
    expect(await recorded(async () => ok(await boris.delete(`/api/pages/${row}`)))).toEqual([]);
    const kinds = () => raw().prepare("SELECT kind, cells FROM row_changes WHERE row_id = ? ORDER BY id").all(row);
    ok(await boris.post(`/api/pages/${row}/restore`));
    expect(kinds()).toEqual([0, 3, 4].map((kind) => ({ kind, cells: null })));
    raw().prepare("UPDATE pages SET parent_id = ? WHERE id = ?").run(projects, row);
    expect(lines().at(-1)).toMatchObject({ ...net, kind: "row.moved", databaseId: projects, rowId: row, cells: null });
  });

  it("writes nothing of its own when the change was announced", async () => {
    const row = await add("A");
    const context = newOperation("web", borisId);
    const announced = await recorded(() =>
      recordChanges(app.db, context, () => {
        // Even written by hand, inside an operation it is a part of it.
        raw().prepare("UPDATE pages SET props = json_object(?, 'By hand') WHERE id = ?").run(note, row);
      }),
    );
    expect(announced).toMatchObject([{ source: "web", operationId: context.operationId, cells: { [note]: from(null, "By hand") } }]);
    expect(raw().prepare("SELECT count(*) FROM row_changes WHERE source = 0 AND row_id = ?").pluck().get(row)).toBe(0);
  });
});

describe("the size of a line", () => {
  it("a text of 20 KB changed ten times is ten changes and less than 10 KB", async () => {
    const row = await add("A");
    // More than a cell of the web takes: as an import or a plugin may leave it.
    const bytes = () => raw().prepare("SELECT coalesce(sum(length(cells)), 0) FROM row_changes").pluck().get() as number;
    const before = bytes();
    const changed = await recorded(() => {
      for (let i = 0; i < 10; i++)
        recordChanges(app.db, newOperation("web", borisId), () => {
          raw()
            .prepare("UPDATE pages SET props = json_object(?, ?) WHERE id = ?")
            .run(note, `${i}${"x".repeat(20_000 + i)}`, row);
        });
    });
    expect(changed).toHaveLength(10);
    expect(changed[1]!.cells).toMatchObject({ [note]: from({ length: 20_001 }, { length: 20_002 }) });
    expect(bytes() - before).toBeLessThan(10_000);
  });

  it("100,000 lines of the everyday mix take at most 45 MB, indexes included", async () => {
    const [count, estimate, person] = [6000, (await column("Estimate", "number")).id, (await column("Assignee", "person")).id];
    const rows = Array.from({ length: 300 }, () => randomUUID());
    app.db.transaction((tx) => {
      tx.insert(pages)
        .values(rows.map((id) => ({ id, workspaceId: space, parentId: items, kind: "row" as const, title: "" })))
        .run();
    });
    raw().exec("DELETE FROM row_changes");
    const set = raw().prepare("UPDATE pages SET props = json_set(coalesce(props, '{}'), ?, json(?)) WHERE id = ?");
    // The everyday mix, one cell each: two kinds of option, a number, a date and a person. The limit counts lines: an item
    // moved to another project writes three, so 100,000 such moves take about 133 MB.
    const kinds: [string, (i: number) => unknown][] = [
      [status, (i) => ["open", "closed"][i % 2]],
      [labels, (i) => [["web", "api", "docs"][i % 3]]],
      [estimate, (i) => i % 13],
      [when, (i) => ({ start: `2026-0${(i % 9) + 1}-1${i % 9}`, end: null })],
      [person, () => [randomUUID()]],
    ];
    raw().transaction(() => {
      for (let i = 0; i < count; i++) {
        const [id, value] = kinds[i % kinds.length]!;
        const round = Math.floor(i / rows.length);
        recordChanges(app.db, newOperation("web", borisId), () => set.run(`$."${id}"`, JSON.stringify(value(round)), rows[i % rows.length]));
      }
    })();
    const [written, bytes] = [
      raw().prepare("SELECT count(*) FROM row_changes").pluck().get() as number,
      raw().prepare("SELECT sum(pgsize) FROM dbstat WHERE name LIKE 'row_changes%'").pluck().get() as number,
    ];
    expect(written).toBeGreaterThan(count * 0.9);
    expect((bytes / written) * 100_000).toBeLessThan(45e6);
  });

  it("lists as what was removed and added, a changed type of cell whole", () => {
    expect(cellChange(["a", "b"], ["b", "c"])).toEqual([["a"], ["c"]]);
    expect(cellChange(null, [{ id: "f", name: "x.pdf" }])).toEqual([[], ["f"]]);
    expect(cellChange(["a", "b"], ["b", "a"])).toBeNull();
    expect(cellChange(undefined, [])).toBeNull();
    expect(cellChange(["a"], "a")).toEqual([["a"], "a"]);
    expect(cellChange({ start: "2026-12-01", end: null }, { start: "2026-12-01", end: null })).toBeNull();
    expect(cellChange("x".repeat(1000), "x".repeat(1001))).toEqual(["x".repeat(1000), { length: 1001 }]);
    // Characters as SQLite counts them.
    expect(cellChange(null, "😀".repeat(1000))).toEqual([null, "😀".repeat(1000)]);
  });
});

describe("reading the record", () => {
  it("only of rows the reader can open", async () => {
    const alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "alice-password" });
    const aliceId = await alice.id();
    const [open, closed] = [await add("Open"), await add("Closed")];
    const web = await add("Web", {}, projects);
    await edit(open, { [project.id]: [web] });
    const notFound = expect.objectContaining({ statusCode: 404 });
    expect(() => changesOfRow(app.db, aliceId, open)).toThrow(notFound);
    expect(changesOfDatabase(app.db, aliceId, items)).toEqual([]);
    ok(await boris.put(`/api/pages/${open}/shares`, { userId: aliceId, role: "viewer" }));
    // A row shared on its own: its changes, though the database is closed to her.
    expect(changesOfRow(app.db, aliceId, open)).toHaveLength(2);
    expect(() => changesOfRow(app.db, aliceId, closed)).toThrow(notFound);
    expect(new Set(changesOfDatabase(app.db, aliceId, items).map((line) => line.rowId))).toEqual(new Set([open]));
    expect(changesOfDatabase(app.db, aliceId, projects)).toEqual([]);
    expect(changesOfDatabase(app.db, aliceId, "nothing")).toEqual([]);
    // A page and a database aren't rows.
    expect(() => changesOfRow(app.db, borisId, items)).toThrow(notFound);
    ok(await boris.delete(`/api/pages/${open}/shares/${aliceId}`));
    expect(() => changesOfRow(app.db, aliceId, open)).toThrow(notFound);
    expect(changesOfDatabase(app.db, aliceId, items)).toEqual([]);
  });

  it("in pages, by the number of a line", async () => {
    const row = await add("A");
    for (let i = 0; i < 12; i++) await edit(row, { [note]: `${i}` });
    const newest = changesOfRow(app.db, borisId, row, { limit: 5 });
    const older = changesOfRow(app.db, borisId, row, { limit: 50, before: newest.at(-1)!.id });
    expect([...newest, ...older].map((line) => line.id)).toEqual(changesOfRow(app.db, borisId, row).map((line) => line.id));
    expect([newest.length, older.length]).toEqual([5, 8]);
    const first = changesOfDatabase(app.db, borisId, items, { limit: 4 });
    const rest = changesOfDatabase(app.db, borisId, items, { since: first.at(-1)!.id });
    expect([...first, ...rest]).toEqual(changesOfDatabase(app.db, borisId, items));
  });

  it("nothing is left of a row that is deleted for good", async () => {
    const row = await add("A");
    ok(await boris.delete(`/api/pages/${row}`));
    ok(await boris.delete(`/api/pages/${row}/permanent`));
    expect(raw().prepare("SELECT count(*) FROM row_changes WHERE row_id = ?").pluck().get(row)).toBe(0);
    expect(() => changesOfRow(app.db, borisId, row)).toThrow();
    expect(changesOfDatabase(app.db, borisId, items)).toEqual([]);
  });
});

describe("old lines", () => {
  const limit = (historyDays: number) => patchPolicy(app.db, workspaceScope(app.db, space), 0, { limits: { historyDays } });
  const age = (days: number) =>
    raw()
      .prepare("UPDATE row_changes SET at = at - ?")
      .run(days * DAY);

  it("go when the space has a limit, an owner began a review and its grace period is over", async () => {
    const row = await add("A");
    for (let i = 0; i < 2400; i++)
      app.db
        .insert(rowChanges)
        .values({ at: Date.now(), operation: randomBytes(16), kind: 1, source: 1, depth: 0, databaseId: items, rowId: row, cells: "{}" })
        .run();
    const old = raw().prepare("SELECT count(*) FROM row_changes").pluck().get() as number;
    age(40);
    await edit(row, { [note]: "New" });
    const since = recordedSince(app.db, items)!;
    const left = () => raw().prepare("SELECT count(*) FROM row_changes").pluck().get();
    expect(await cleanRowChanges(app.db, 7)).toBe(0);
    limit(30);
    expect(await cleanRowChanges(app.db, 7)).toBe(0);
    const review = beginHistoryRetentionReview(app.db, space, borisId, { graceDays: 7 });
    if (review.status !== "configured") throw new Error("Expected a review");
    expect(await cleanRowChanges(app.db, 7, review.eligibleAt - 1)).toBe(0);
    expect(left()).toBe(old + 1);
    const now = review.eligibleAt;
    expect(await cleanRowChanges(app.db, 7, now)).toBe(old);
    expect(changesOfRow(app.db, borisId, row)).toMatchObject([{ cells: { [note]: from(null, "New") } }]);
    // The record says from when on it is complete.
    expect(recordedSince(app.db, items)).toBe(now - 30 * DAY < since ? since : now - 30 * DAY);
    // Another limit needs another review.
    age(40);
    patchPolicy(app.db, workspaceScope(app.db, space), 1, { limits: { historyDays: 20 } });
    expect(await cleanRowChanges(app.db, 7, now)).toBe(0);
  });

  it("stay as long as handlers still have to hear of the row they stand for", async () => {
    limit(30);
    const [heard, waits] = [await add("A"), await add("B")];
    raw().prepare("INSERT INTO unannounced_rows (change_id, row_id) SELECT id, row_id FROM row_changes WHERE row_id = ?").run(waits);
    age(40);
    const review = beginHistoryRetentionReview(app.db, space, borisId, { graceDays: 7 });
    if (review.status !== "configured") throw new Error("Expected a review");
    const kinds = (row: string) => changesOfRow(app.db, borisId, row).map(({ kind }) => kind);
    expect(await cleanRowChanges(app.db, 7, review.eligibleAt)).toBe(1);
    expect([kinds(heard), kinds(waits)]).toEqual([[], ["row.created"]]);
    await announceRowsLeftBehind(app.db);
    expect(await cleanRowChanges(app.db, 7, review.eligibleAt)).toBe(1);
    expect(kinds(waits)).toEqual([]);
  });

  it("a database is recorded since it was added here, whatever its own date says", async () => {
    const before = Date.now();
    // As the Notion import makes them.
    app.db
      .insert(pages)
      .values({ id: "old", workspaceId: space, kind: "database", title: "Old", createdAt: new Date("2021-01-01"), updatedAt: new Date("2021-01-01") })
      .run();
    // SQLite's clock may be a millisecond off.
    expect(recordedSince(app.db, "old")).toBeGreaterThanOrEqual(before - 5);
    expect(recordedSince(app.db, items)).toBeLessThanOrEqual(before + 5);
    expect(recordedSince(app.db, "nothing")).toBeNull();
  });

  it("stay in spaces without a limit, and a number is never used again", async () => {
    const row = await add("A");
    age(4000);
    expect(await cleanRowChanges(app.db)).toBe(0);
    const last = lastLine();
    raw().exec("DELETE FROM row_changes");
    await edit(row, { [note]: "New" });
    expect(lastLine()).toBe(last + 1);
  });
});
