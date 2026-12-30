import { createHash, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { mobileCommandResultsSchema, type DatabaseData } from "@nibloft/shared";
import type Database from "better-sqlite3";
import { eq } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import yauzl from "yauzl";
import { makeTestTempDir, removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import { newOperation } from "../src/change-context.js";
import { openDb, type Db, type DbLike } from "../src/db/index.js";
import { idCounters, pages } from "../src/db/schema.js";
import { createFilePage } from "../src/file-pages.js";
import { fileStore } from "../src/files.js";
import { settleKeys } from "../src/item-keys.js";
import { recordChanges } from "../src/row-changes.js";
import { insertRow } from "../src/row-creation.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

let app: FastifyInstance;
let boris: Client;
let space: string;
let db: string;
/** The ID column. */
let ref: string;

const ok = <T = any>(res: LightMyRequestResponse, status = 200): T => {
  expect(res.statusCode, res.body).toBe(status);
  return res.json();
};
const url = (rest = "", id = db) => `/api/databases/${id}${rest}`;
const newDatabase = async (title: string, parentId: string | null = null) =>
  ok(await boris.post("/api/databases", { workspaceId: space, parentId, title })).database.id as string;
const column = async (type: string, config = {}, id = db, twoWay = false) =>
  ok(await boris.post(url("/properties", id), { name: `${type} ${randomUUID().slice(0, 4)}`, type, config, twoWay })).property;
const add = async (body: Record<string, unknown> = {}, id = db) =>
  ok(await boris.post(url("/rows", id), body)).row as { id: string; values: Record<string, unknown> };
const makeRow = (tx: DbLike, databaseId: string, userId: string) =>
  recordChanges(tx, newOperation("web", userId), () => insertRow(tx, { id: randomUUID(), databaseId, userId, values: {} }));
const trash = async (id: string) => ok(await boris.delete(`/api/pages/${id}`));
const deleteForGood = async (id: string) => {
  await trash(id);
  ok(await boris.delete(`/api/pages/${id}/permanent`));
};
const load = async (id = db) => ok(await boris.get(url("", id))).database as DatabaseData;
const numbers = async (id = db, col = ref) => (await load(id)).rows.map((r) => r.values[col]).sort((a, b) => Number(a) - Number(b));
const raw = () => app.db.$client;
const counterOf = (col = ref) => raw().prepare("SELECT next FROM id_counters WHERE property_id = ?").pluck().get(col);

/** Every row has a number of its own that no other row has or had, and the counter is past all of them. */
function expectSettled(client: Database.Database = raw()) {
  const columns = client.prepare("SELECT id, database_id FROM database_properties WHERE type = 'unique_id'").all() as { id: string; database_id: string }[];
  expect(columns.length).toBeGreaterThan(0);
  for (const { id, database_id } of columns) {
    const rows = client
      .prepare(
        "SELECT id, json_extract(props, ?) AS number FROM pages WHERE parent_id = ? AND kind = 'row' AND template = 0 AND deleted_at IS NULL ORDER BY id",
      )
      .all(`$."${id}"`, database_id) as { id: string; number: number }[];
    const given = rows.map((r) => r.number);
    expect(given.every((n) => Number.isInteger(n) && n > 0)).toBe(true);
    expect(new Set(given).size).toBe(given.length);
    const keys = client
      .prepare(
        "SELECT page_id AS id, number FROM item_keys k JOIN pages p ON p.id = k.page_id WHERE property_id = ? AND current = 1 AND p.deleted_at IS NULL ORDER BY page_id",
      )
      .all(id);
    expect(keys).toEqual(rows);
    const highest = client.prepare("SELECT max(number) FROM item_keys WHERE property_id = ?").pluck().get(id) as number | null;
    expect(client.prepare("SELECT next FROM id_counters WHERE property_id = ?").pluck().get(id)).toBeGreaterThan(highest ?? 0);
  }
}

beforeEach(async () => {
  app = await makeApp(undefined, { MAX_UPLOAD_MB: "1" });
  boris = await setupAdmin(app);
  space = await boris.personalWorkspace();
  ok(await boris.put("/api/admin/settings", { pageTypes: { notebook: true, whiteboard: true, file: true } }));
  db = await newDatabase("Items");
  ref = (await column("unique_id", { prefix: "TASK" })).id;
});
afterEach(async () => {
  await app.close();
});

describe("a number is given out once", () => {
  it("also after the newest row was deleted for good", async () => {
    const [first, second] = [await add(), await add()];
    expect([first.values[ref], second.values[ref]]).toEqual([1, 2]);
    await deleteForGood(second.id);
    expect(raw().prepare("SELECT key, page_id FROM item_keys WHERE property_id = ? ORDER BY number").all(ref)).toEqual([
      { key: "1", page_id: first.id },
      { key: "2", page_id: null },
    ]);
    const third = await add();
    expect(third.values[ref]).toBe(3);
    // Nothing is left to count from but the counter.
    for (const { id } of [first, third]) await deleteForGood(id);
    expect((await add()).values[ref]).toBe(4);
    expectSettled();
  });

  it("and a row restored from the trash keeps its own", async () => {
    const [kept, trashed] = [await add(), await add()];
    await trash(trashed.id);
    expect((await add()).values[ref]).toBe(3);
    const later = await column("unique_id");
    expect(await numbers(db, later.id)).toEqual([1, 2]);
    ok(await boris.post(`/api/pages/${trashed.id}/restore`));
    const row = (await load()).rows.find((r) => r.id === trashed.id)!;
    expect(row.values[ref]).toBe(2);
    // The column added while it was in the trash numbers it now.
    expect(row.values[later.id]).toBe(3);
    expect((await load()).rows.find((r) => r.id === kept.id)!.values[ref]).toBe(1);
    expectSettled();
  });

  it("when many are added at once", async () => {
    const made = await Promise.all(Array.from({ length: 12 }, () => add()));
    expect(new Set(made.map((r) => r.values[ref])).size).toBe(12);
    expect(await numbers()).toEqual(Array.from({ length: 12 }, (_, i) => i + 1));
    expectSettled();
  });

  it("and comes back when the write that took it is undone", async () => {
    await add();
    const userId = await boris.id();
    expect(() =>
      app.db.transaction((tx) => {
        const { id } = makeRow(tx, db, userId);
        expect(tx.select({ props: pages.props }).from(pages).where(eq(pages.id, id)).get()).toEqual({ props: { [ref]: 2 } });
        throw new Error("undone");
      }),
    ).toThrow("undone");
    // Nobody ever saw that 2: there is no gap either.
    expect((await add()).values[ref]).toBe(2);
    expectSettled();
  });

  it("whatever becomes of the column in between", async () => {
    const [first, second] = [await add({ title: "A" }), await add({ title: "B" })];
    await deleteForGood((await add()).id);
    ok(await boris.patch(url(`/properties/${ref}`), { config: { prefix: "BUG" } }));
    expect((await add()).values[ref]).toBe(4);
    ok(await boris.patch(url(`/properties/${ref}`), { type: "text" }));
    const between = await add({ title: "C", values: { [ref]: "free text" } });
    expect((await load()).rows.find((r) => r.id === first.id)!.values[ref]).toBe("BUG-1");
    ok(await boris.patch(url(`/properties/${ref}`), { type: "unique_id" }));
    const rows = (await load()).rows;
    const of = (id: string) => rows.find((r) => r.id === id)!.values[ref];
    expect([of(first.id), of(second.id), of(between.id)]).toEqual([1, 2, 5]);
    expectSettled();
  });

  it("and what a column held before it was an ID column is not a number it gave", async () => {
    const amount = (await column("number")).id;
    const template = ok(await boris.post(url("/templates"))).template.id;
    ok(await boris.patch(url(`/rows/${template}`), { values: { [amount]: 7 } }));
    const trashed = await add({ values: { [amount]: 900 } });
    const live = await add({ values: { [amount]: 900 } });
    await trash(trashed.id);
    ok(await boris.patch(url(`/properties/${amount}`), { type: "unique_id" }));
    expect((await load()).rows.find((r) => r.id === live.id)!.values[amount]).toBe(1);
    expect((await add({ templateId: template })).values[amount]).toBe(2);
    ok(await boris.post(`/api/pages/${trashed.id}/restore`));
    expect((await load()).rows.find((r) => r.id === trashed.id)!.values[amount]).toBe(3);
    expectSettled();
  });

  it("while two rows that already shared one keep it", async () => {
    const [first, second] = [await add(), await add()];
    raw().prepare("UPDATE pages SET props = json_set(props, ?, 1) WHERE id = ?").run(`$."${ref}"`, second.id);
    raw().prepare("DELETE FROM item_keys WHERE page_id = ?").run(second.id);
    ok(await boris.patch(url(`/rows/${second.id}`), { title: "Edited" }));
    app.db.transaction((tx) => settleKeys(tx, db));
    expect(await numbers()).toEqual([1, 1]);
    expect(raw().prepare("SELECT page_id FROM item_keys WHERE property_id = ? AND key = '1'").pluck().get(ref)).toBe(first.id);
    expect((await add()).values[ref]).toBe(3);
  });
});

/* ---------- Every way of making rows ---------- */

const command = (type: string, payload: Record<string, unknown>) => {
  const clock = Date.now().toString(16).padStart(12, "0");
  const entropy = randomBytes(9).toString("hex");
  return {
    id: `${clock.slice(0, 8)}-${clock.slice(8)}-7${entropy.slice(0, 3)}-8${entropy.slice(3, 6)}-${entropy.slice(6)}`,
    type,
    payload,
    base: {},
    dependsOn: [],
  };
};
async function device() {
  const anon = new Client(app);
  const headers = bearer((await signInDevice(anon, boris)).access_token);
  const { incarnation } = ok(await anon.request("GET", "/api/mobile/v1/catalog/snapshot", undefined, headers)).watermark;
  return async (type: string, payload: Record<string, unknown>) => {
    const answer = await anon.post("/api/mobile/v1/commands", { incarnation, commands: [command(type, payload)] }, headers);
    expect(answer.statusCode, answer.body).toBe(200);
    expect(mobileCommandResultsSchema.parse(answer.json()).outcomes).toMatchObject([{ outcome: "applied" }]);
  };
}

const pdf = fs.readFileSync(new URL("fixtures/rent.pdf", import.meta.url));
async function filePage(parentId: string | null, kind: "page" | "row", title: string) {
  const attachment = {
    id: randomUUID(),
    filename: `${title}.pdf`,
    mimeType: "application/pdf" as const,
    size: pdf.length,
    sha256: createHash("sha256").update(pdf).digest("hex"),
  };
  await fileStore(app.config.dataDir).putBuffer(attachment.id, pdf, attachment.mimeType);
  return createFilePage(app.db, app.config.dataDir, { id: randomUUID(), workspaceId: space, parentId, kind, title, userId: await boris.id(), attachment });
}

function multipart(fields: Record<string, string>, bytes: Buffer, name: string) {
  const boundary = "nibloft-item-keys";
  const head = Object.entries(fields).map(([key, value]) => `--${boundary}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${value}\r\n`);
  const file = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n`;
  return [
    Buffer.concat([Buffer.from(head.join("") + file), bytes, Buffer.from(`\r\n--${boundary}--\r\n`)]),
    { "content-type": `multipart/form-data; boundary=${boundary}` },
  ] as const;
}
async function importFiles(bytes: Buffer, name: string, parentId = db) {
  ok(await boris.post("/api/import/files", ...multipart({ workspaceId: space, parentId }, bytes, name)));
  let job: any;
  await expect.poll(async () => (job = ok(await boris.get(`/api/import/files?workspaceId=${space}`)).job).status, { timeout: 10_000 }).not.toBe("running");
  return job;
}
const exported = async (pageId: string) => {
  const answer = await boris.get(`/api/pages/${pageId}/export`);
  expect(answer.statusCode).toBe(200);
  return answer.rawPayload;
};
const notebook = async () =>
  ok(await boris.post("/api/pages", { workspaceId: space, parentId: null, pageType: "notebook", title: "Notebook", linkInParent: false })).page.id;
/** The first member of an archive whose name ends that way. */
const member = (zip: Buffer, suffix: string) =>
  new Promise<Buffer>((resolve, reject) =>
    yauzl.fromBuffer(zip, { lazyEntries: true }, (error, file) => {
      if (error) return reject(error);
      file.on("entry", (entry: yauzl.Entry) => {
        if (!entry.fileName.endsWith(suffix)) return file.readEntry();
        file.openReadStream(entry, (err, stream) => {
          if (err) return reject(err);
          const chunks: Buffer[] = [];
          stream.on("data", (chunk: Buffer) => chunks.push(chunk)).on("end", () => resolve(Buffer.concat(chunks)));
        });
      });
      file.on("end", () => reject(new Error(`No ${suffix}`)));
      file.readEntry();
    }),
  );

const schedule = {
  frequency: "daily",
  interval: 1,
  weekdays: [],
  monthDay: 1,
  time: "08:00",
  timeZone: "Europe/Paris",
  startDate: "2026-01-01",
  parentId: null,
  dateProperty: null,
  enabled: true,
};

/** What comes before the write is made first, so that `write` is the write alone. Rows it adds to the ID column's database. */
const ways: [name: string, adds: number, prepare: () => Promise<() => Promise<unknown>>][] = [
  ["a new row", 1, async () => () => boris.post(url("/rows"), { title: "New" })],
  [
    "a row from a template",
    1,
    async () => {
      const templateId = ok(await boris.post(url("/templates"))).template.id;
      return () => boris.post(url("/rows"), { templateId });
    },
  ],
  ["a notebook row", 1, async () => () => boris.post(url("/rows"), { title: "Ink", pageType: "notebook" })],
  ["a File row", 1, async () => () => filePage(db, "row", "Receipt").catch(() => undefined)],
  [
    "a duplicated row",
    1,
    async () => {
      const { id } = (await load()).rows[0]!;
      return () => boris.post(url(`/rows/${id}/duplicate`));
    },
  ],
  ["a CSV import", 3, async () => () => boris.post(url("/import"), { csv: "Nom,Note\nA,1\nB,2\nC,3" })],
  [
    "a button",
    1,
    async () => {
      const pageId = await boris.createPage(space, "Buttons");
      const config = { label: "Add", steps: [{ type: "add_row", databaseId: db, values: {} }] };
      ok(await boris.put(`/api/pages/${pageId}/content`, { content: { type: "doc", content: [{ type: "buttonBlock", attrs: { id: "btn-1", config } }] } }));
      return () => boris.post("/api/buttons/run", { now: "2026-11-02T10:00", source: { kind: "block", pageId, blockId: "btn-1" } });
    },
  ],
  [
    "a recurring template",
    1,
    async () => {
      const template = ok(await boris.post(url("/templates"))).template.id;
      const due = new Date(ok(await boris.put(`/api/pages/${template}/recurrence`, schedule)).recurrence.nextRunAt);
      return () => app.recurrences.tick(new Date(due.getTime() + 60_000));
    },
  ],
  [
    "an agent over MCP",
    1,
    async () => {
      const token = ok(await boris.post("/api/tokens", { name: "Agent", workspaceIds: [space], readOnly: false, expiresInDays: null })).token;
      const base = app.server.listening ? app.listeningOrigin : await app.listen({ port: 0, host: "127.0.0.1" });
      const client = new McpClient({ name: "test", version: "1.0.0" });
      await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
      return () => client.callTool({ name: "add_database_row", arguments: { databaseId: db, values: {} } });
    },
  ],
  [
    "the iPad",
    1,
    async () => {
      const send = await device();
      return () => send("row.create", { id: randomUUID(), databaseId: db, title: "Offline", values: {} });
    },
  ],
  [
    "a row duplicated on the iPad",
    1,
    async () => {
      const { id } = (await load()).rows[0]!;
      const send = await device();
      return () => send("row.duplicate", { id, databaseId: db, copyId: randomUUID() });
    },
  ],
  [
    "a notebook file",
    1,
    async () => {
      const archive = JSON.parse((await member(await exported(await notebook()), ".nibloft-surface.json")).toString());
      return () => boris.post("/api/import/surface", { workspaceId: space, parentId: db, archive });
    },
  ],
  [
    "an archive of notebooks and pages",
    1,
    async () => {
      const zip = await exported(await notebook());
      return () => importFiles(zip, "notebook.zip");
    },
  ],
  [
    "an archive of PDFs",
    1,
    async () => {
      const zip = await exported((await filePage(null, "page", "Invoice")).id);
      return () => importFiles(zip, "files.zip");
    },
  ],
];

describe("every way of making rows", () => {
  beforeEach(async () => {
    await add({ title: "One" });
    await deleteForGood((await add({ title: "Two" })).id);
  });

  it.each(ways)("%s", async (_name, adds, prepare) => {
    const write = await prepare();
    const count = raw().prepare("SELECT count(*) FROM pages WHERE parent_id = ? AND kind = 'row' AND template = 0").pluck();
    // The number is part of the write: when it can't be given, there is no row either.
    raw().exec("CREATE TEMP TRIGGER no_numbers BEFORE INSERT ON main.item_keys BEGIN SELECT RAISE(ABORT, 'no number'); END");
    await Promise.resolve(write()).catch(() => undefined);
    expect(count.get(db)).toBe(1);
    raw().exec("DROP TRIGGER no_numbers");

    await (
      await prepare()
    )();
    expect(await numbers()).toEqual([1, ...Array.from({ length: adds }, (_, i) => 3 + i)]);
    expectSettled();
  });

  it("the other side of a two-way relation", async () => {
    const projects = await newDatabase("Projects");
    const code = (await column("unique_id", {}, projects)).id;
    const link = await column("relation", { databaseId: projects }, db, true);
    const project = (await add({ title: "Web" }, projects)).id;
    // Two databases written at once, each from its own counter; and a row an older version left without a number gets it.
    raw().prepare("UPDATE pages SET props = '{}' WHERE id = ?").run(project);
    raw().prepare("DELETE FROM item_keys WHERE page_id = ?").run(project);
    const item = await add({ title: "Item", values: { [link.id]: [project] } });
    expect(item.values[ref]).toBe(3);
    const [web] = (await load(projects)).rows;
    expect(web!.values).toMatchObject({ [link.config.twinPropertyId]: [item.id], [code]: 2 });
    ok(await boris.patch(url(`/rows/${project}`, projects), { values: { [link.config.twinPropertyId]: [] } }));
    expect(await numbers()).toEqual([1, 3]);
    expectSettled();
  });

  it("a copied database, which keeps its numbers and counts on its own", async () => {
    await add({ title: "Three" });
    const copy = ok(await boris.post(`/api/pages/${db}/duplicate`)).page.id;
    const theirs = (await load(copy)).properties.find((p) => p.type === "unique_id")!;
    expect(theirs).toMatchObject({ config: { prefix: "TASK" } });
    expect(await numbers(copy, theirs.id)).toEqual([1, 3]);
    expect(counterOf(theirs.id)).toBe(4);
    expect((await add({}, copy)).values[theirs.id]).toBe(4);
    await deleteForGood((await add({}, copy)).id);
    expect((await add({}, copy)).values[theirs.id]).toBe(6);
    expect((await add()).values[ref]).toBe(4);
    expectSettled();
  });

  it("an archive of a whole database, whose ID column comes back as plain texts", async () => {
    await add({ title: "Three" });
    const holder = await boris.createPage(space, "Copies");
    // The archive of a space, as space backups hold it, has the same files.
    expect(await importFiles(await exported(db), "items.zip", holder)).toMatchObject({ status: "done" });
    const made = raw().prepare("SELECT id FROM pages WHERE kind = 'database' AND id != ?").pluck().get(db) as string;
    const back = await load(made);
    const name = (await load()).properties.find((p) => p.id === ref)!.name;
    const texts = back.properties.find((p) => p.name === name)!;
    expect(texts.type).toBe("text");
    expect(back.rows.map((r) => r.values[texts.id]).sort()).toEqual(["TASK-1", "TASK-3"]);
    // Made an ID column again, it is a new one, with numbers of its own.
    ok(await boris.patch(url(`/properties/${texts.id}`, made), { type: "unique_id" }));
    expect(await numbers(made, texts.id)).toEqual([1, 2]);
    expectSettled();
  });

  it("a page template with a database in it", async () => {
    const template = await boris.createPage(space, "Project");
    const inside = await newDatabase("Tasks", template);
    const code = (await column("unique_id", {}, inside)).id;
    for (let i = 0; i < 2; i++) await add({}, inside);
    ok(await boris.patch(`/api/pages/${template}`, { template: true }));
    const page = ok(await boris.post("/api/pages", { workspaceId: space, title: "Garden", templateId: template })).page.id;
    const made = raw().prepare("SELECT id FROM pages WHERE parent_id = ? AND kind = 'database'").pluck().get(page) as string;
    const theirs = (await load(made)).properties.find((p) => p.type === "unique_id")!.id;
    expect(theirs).not.toBe(code);
    expect(await numbers(made, theirs)).toEqual([1, 2]);
    expect((await add({}, made)).values[theirs]).toBe(3);
    expectSettled();
  });
});

describe("two connections to one database", () => {
  let dir: string;
  let one: Db;
  let two: Db;
  let userId: string;
  beforeEach(async () => {
    await add();
    userId = await boris.id();
    dir = makeTestTempDir("nibloft-item-keys-");
    const file = path.join(dir, "nibloft.db");
    // As an instance backup takes it.
    await raw().backup(file);
    one = openDb(file);
    two = openDb(file);
    two.$client.pragma("busy_timeout = 0");
  });
  afterEach(() => {
    one.$client.close();
    two.$client.close();
    removeTestTempDirSync(dir);
  });
  const insert = (on: Pick<Db, "transaction">, during?: () => void) =>
    on.transaction(
      (tx) => {
        const { id } = makeRow(tx, db, userId);
        during?.();
        return id;
      },
      { behavior: "immediate" },
    );

  it("never read the same counter", () => {
    insert(one, () => expect(() => insert(two)).toThrow(/locked/));
    insert(two);
    // A transaction that read the counter before the other one moved it can't write any more.
    expect(() =>
      two.transaction((tx) => {
        tx.select().from(idCounters).all();
        insert(one);
        makeRow(tx, db, userId);
      }),
    ).toThrow(/locked/);
    insert(two);
    expect(counterOf(ref)).toBe(2);
    expect(two.$client.prepare("SELECT next FROM id_counters").pluck().get()).toBe(6);
    expectSettled(two.$client);
  });

  it("and a restored instance goes on from the counter of its backup", async () => {
    // Deleted for good before the backup: the restored instance still knows.
    await deleteForGood((await add()).id);
    const file = path.join(dir, "later.db");
    await raw().backup(file);
    const restored = openDb(file);
    try {
      insert(restored);
      expect(restored.$client.prepare("SELECT number FROM item_keys ORDER BY number").pluck().all()).toEqual([1, 2, 3]);
      expectSettled(restored.$client);
    } finally {
      restored.$client.close();
    }
  });
});

it("leaves nothing behind when its column, its database or its space goes, and shows nobody a key", async () => {
  const other = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "password-alice" });
  const row = await add();
  expect((await other.get(url())).statusCode).toBe(404);
  expect((await other.get(url(`/rows/${row.id}`))).statusCode).toBe(404);
  const second = (await column("unique_id")).id;
  ok(await boris.delete(url(`/properties/${second}`)));
  const left = (table: string) => raw().prepare(`SELECT count(*) FROM ${table}`).pluck().get();
  expect([left("id_counters"), left("item_keys")]).toEqual([1, 1]);
  await deleteForGood(db);
  expect([left("id_counters"), left("item_keys")]).toEqual([0, 0]);
  expect(raw().pragma("foreign_key_check")).toEqual([]);
});
