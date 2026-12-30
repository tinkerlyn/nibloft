import { randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { GALLERY_BLUEPRINT_VERSION, type CellValue, type DatabaseProperty } from "@nibloft/shared";
import { CHANGE_SOURCES, ROW_CHANGE_KINDS, type CellChange, type RowEvent } from "@nibloft/shared/row-events";
import { and, eq } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import yazl from "yazl";
import { buildApp } from "../src/app.js";
import { newOperation, withChangeOrigin } from "../src/change-context.js";
import { listProperties, syncTwin, syncTwinsOfNewRows } from "../src/databases.js";
import { openDb } from "../src/db/index.js";
import { pages } from "../src/db/schema.js";
import type { Delivery } from "../src/event-delivery.js";
import type { RowOffer } from "../src/event-handlers.js";
import { mobileGeneration } from "../src/mobile/commands/generation.js";
import { announceRowsLeftBehind, finishRows, recordChanges } from "../src/row-changes.js";
import { Client, makeApp, setupAdmin } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

/**
 * The ways of writing rows besides the everyday ones (row-changes.test.ts): trash, history, files, copies and imports, each
 * with who did it and by which way. That none is missing is watched by test/setup.ts and row-change-places.test.ts.
 */

let app: FastifyInstance;
let boris: Client;
let borisId: string;
let space: string;
let items: string;
let title: string;
let status: string;

const ok = <T = any>(res: LightMyRequestResponse, code = 200): T => {
  expect(res.statusCode, res.body).toBe(code);
  return res.json();
};
const url = (rest = "", id = items) => `/api/databases/${id}${rest}`;
const newDatabase = async (name: string, parentId?: string) => ok(await boris.post("/api/databases", { workspaceId: space, title: name, parentId })).database;
const column = async (name: string, type: string, config = {}, id = items, twoWay = false): Promise<DatabaseProperty> =>
  ok(await boris.post(url("/properties", id), { name, type, config, twoWay })).property;
const add = async (name: string, values: Record<string, unknown> = {}, id = items): Promise<string> =>
  ok(await boris.post(url("/rows", id), { title: name, values })).row.id;
const raw = () => app.db.$client;
const cellsOf = (id: string) => (app.db.select({ props: pages.props }).from(pages).where(eq(pages.id, id)).get()?.props ?? {}) as Record<string, CellValue>;
const rowsIn = (id: string) =>
  app.db
    .select()
    .from(pages)
    .where(and(eq(pages.parentId, id), eq(pages.kind, "row"), eq(pages.template, false)))
    .orderBy(pages.position)
    .all();

interface Line {
  id: number;
  operation: string;
  kind: string;
  source: string;
  actor: string | null;
  executor: string | null;
  row: string;
  database: string;
  cells: Record<string, CellChange> | null;
}
const lastLine = () => raw().prepare("SELECT coalesce(max(id), 0) FROM row_changes").pluck().get() as number;
const linesSince = (since: number) =>
  (raw().prepare("SELECT *, hex(operation) AS op FROM row_changes WHERE id > ? ORDER BY id").all(since) as Record<string, any>[]).map((line): Line => ({
    id: line.id,
    operation: line.op,
    kind: ROW_CHANGE_KINDS[line.kind]!,
    source: CHANGE_SOURCES[line.source]!,
    actor: line.actor_id,
    executor: line.executor,
    row: line.row_id,
    database: line.database_id,
    cells: line.cells && JSON.parse(line.cells),
  }));
async function recorded(write: () => unknown) {
  const since = lastLine();
  await write();
  return linesSince(since);
}
/** Every line says the same of who and how, and all belong to one operation. */
function sameWay(lines: Line[], kind: string, source: string, executor: string | null = null) {
  expect(lines.length).toBeGreaterThan(0);
  expect([...new Set(lines.map((line) => JSON.stringify([line.kind, line.source, line.executor, line.actor])))]).toEqual([
    JSON.stringify([kind, source, executor, borisId]),
  ]);
  expect(new Set(lines.map((line) => line.operation)).size).toBe(1);
}

/** An entry of a line, whatever its labels are. */
const from = (before: unknown, after: unknown) => [before, after, expect.objectContaining({ column: expect.any(String) })];

const uuid = () => {
  const clock = Date.now().toString(16).padStart(12, "0");
  const rest = randomBytes(9).toString("hex");
  return `${clock.slice(0, 8)}-${clock.slice(8)}-7${rest.slice(0, 3)}-8${rest.slice(3, 6)}-${rest.slice(6)}`;
};
/** Signs an iPad in; each call sends one command and gives its id. */
async function device() {
  const anon = new Client(app);
  const headers = bearer((await signInDevice(anon, boris)).access_token);
  const { incarnation } = ok(await anon.request("GET", "/api/mobile/v1/catalog/snapshot", undefined, headers)).watermark;
  /** `base`: the fields the command changes, which are asked for, or what is known of them. */
  const send = async (type: string, payload: { id: string } & Record<string, unknown>, fields: string[] | Record<string, string> = []) => {
    const base: Record<string, string> = Array.isArray(fields) ? {} : fields;
    for (const field of Array.isArray(fields) ? fields : [])
      base[field] = ok(await anon.request("GET", `/api/mobile/v1/commands/revisions?id=${payload.id}`, undefined, headers)).fields[field].revision;
    const command = { id: uuid(), type, payload, base, dependsOn: [] };
    const answer = ok(await anon.post("/api/mobile/v1/commands", { incarnation, commands: [command] }, headers));
    expect(answer.outcomes, JSON.stringify(answer)).toMatchObject([{ outcome: "applied" }]);
    return { id: command.id, lifecycle: answer.outcomes[0].target?.fields?.lifecycle?.revision as string };
  };
  return { anon, headers, send };
}

const BOUNDARY = "----nibloft-ways";
function form(fields: Record<string, string>, files: { name: string; data: Buffer | string }[], field = "files") {
  const parts = Object.entries(fields).map(([k, v]) => Buffer.from(`--${BOUNDARY}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  for (const { name, data } of files)
    parts.push(
      Buffer.from(`--${BOUNDARY}\r\nContent-Disposition: form-data; name="${field}"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n`),
      Buffer.from(data),
      Buffer.from("\r\n"),
    );
  return Buffer.concat([...parts, Buffer.from(`--${BOUNDARY}--\r\n`)]);
}
const multipart = { "content-type": `multipart/form-data; boundary=${BOUNDARY}` };
async function importFiles(
  files: { name: string; data: Buffer | string }[],
  fields: Record<string, string> = {},
  who = boris,
  headers: Record<string, string> = {},
) {
  ok(await who.request("POST", "/api/import/files", form({ workspaceId: space, ...fields }, files), { ...multipart, ...headers }));
  return vi.waitFor(async () => {
    const { job } = (await who.request("GET", `/api/import/files?workspaceId=${space}`, undefined, headers)).json();
    expect(job).toMatchObject({ status: "done", error: null });
    return job as { id: string };
  }, 20_000);
}
function zip(entries: Record<string, string | Buffer>): Promise<Buffer> {
  const file = new yazl.ZipFile();
  for (const [name, data] of Object.entries(entries)) file.addBuffer(Buffer.from(data), name);
  file.end();
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    file.outputStream.on("data", (chunk: Buffer) => chunks.push(chunk)).on("end", () => resolve(Buffer.concat(chunks)));
  });
}

beforeEach(async () => {
  app = await makeApp();
  boris = await setupAdmin(app);
  borisId = await boris.id();
  space = await boris.personalWorkspace();
  ok(await boris.put("/api/admin/settings", { pageTypes: { file: true, notebook: true, whiteboard: true } }));
  const made = await newDatabase("Items");
  items = made.id;
  title = made.properties.find((p: DatabaseProperty) => p.type === "title").id;
  const options = [
    { id: "open", name: "Open" },
    { id: "closed", name: "Closed" },
  ];
  status = (await column("Status", "select", { options })).id;
});
afterEach(async () => {
  await app.close();
});
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

describe("the trash", () => {
  it("from the web, one row and several, a script and a plugin", async () => {
    const [a, b, c] = [await add("A"), await add("B"), await add("C")];
    const trashed = await recorded(async () => ok(await boris.delete(`/api/pages/${a}`)));
    sameWay(trashed, "row.trashed", "web");
    expect(trashed).toMatchObject([{ row: a, database: items, cells: null }]);
    const back = await recorded(async () => ok(await boris.post(`/api/pages/${a}/restore`)));
    sameWay(back, "row.restored", "web");
    const several = await recorded(async () => ok(await boris.post(url("/rows/delete"), { ids: [a, b, c] })));
    sameWay(several, "row.trashed", "web");
    expect(several.map((line) => line.row).sort()).toEqual([a, b, c].sort());

    const token = ok(await boris.post("/api/tokens", { name: "Script", workspaceIds: [space], readOnly: false, expiresInDays: null }));
    const script = new Client(app);
    const byScript = await recorded(async () => ok(await script.post(`/api/pages/${b}/restore`, {}, bearer(token.token))));
    sameWay(byScript, "row.restored", "api", `token:${token.id ?? raw().prepare("SELECT id FROM api_tokens").pluck().get()}`);
    const byPlugin = await recorded(() =>
      withChangeOrigin({ source: "plugin", executor: { type: "plugin", id: "tidy" } }, async () => ok(await boris.delete(`/api/pages/${b}`))),
    );
    sameWay(byPlugin, "row.trashed", "plugin", "plugin:tidy");
  });

  it("from the iPad, under the id of the command", async () => {
    const row = await add("A");
    const { send } = await device();
    let command = { id: "", lifecycle: "" };
    const trashed = await recorded(async () => (command = await send("page.trash", { id: row }, ["lifecycle"])));
    sameWay(trashed, "row.trashed", "ipad");
    expect(trashed[0]!.operation.toLowerCase()).toBe(command.id.replaceAll("-", ""));
    sameWay(await recorded(() => send("page.restore", { id: row }, { lifecycle: command.lifecycle })), "row.restored", "ipad");
  });

  it("a page or a database with rows in it: the rows are as they were", async () => {
    const page = await boris.createPage(space, "Holds a database");
    const inner = await newDatabase("Inner", page);
    await add("A", {}, inner.id);
    expect(
      await recorded(async () => {
        ok(await boris.delete(`/api/pages/${page}`));
        ok(await boris.post(`/api/pages/${page}/restore`));
        ok(await boris.delete(`/api/pages/${inner.id}`));
        ok(await boris.post(`/api/pages/${inner.id}/restore`));
      }),
    ).toEqual([]);
  });

  it("a number given on the way back is part of it", async () => {
    const row = await add("A");
    ok(await boris.delete(`/api/pages/${row}`));
    const number = await column("Ref", "unique_id");
    await add("B");
    const back = await recorded(async () => ok(await boris.post(`/api/pages/${row}/restore`)));
    sameWay(back, "row.restored", "web");
    expect(cellsOf(row)[number.id]).toEqual(expect.any(Number));
  });
});

describe("an old version", () => {
  const paragraph = (text: string) => ({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] });
  it("brings its title back: from the web and from the iPad", async () => {
    const row = await add("First");
    ok(await boris.put(`/api/pages/${row}/content`, { content: paragraph("one") }));
    const { versions } = ok(await boris.get(`/api/pages/${row}/history`));
    const version =
      versions.at(-1) ??
      (ok(await boris.put(`/api/pages/${row}/content`, { content: paragraph("two") })), ok(await boris.get(`/api/pages/${row}/history`)).versions.at(-1));
    ok(await boris.patch(`/api/pages/${row}`, { title: "Second" }));
    const web = await recorded(async () => ok(await boris.post(`/api/pages/${row}/history/${version.id}/restore`)));
    sameWay(web, "row.changed", "web");
    expect(web[0]!.cells).toMatchObject({ [title]: from("Second", version.title) });
    // Nothing recorded changes: no line.
    expect(await recorded(async () => ok(await boris.post(`/api/pages/${row}/history/${version.id}/restore`)))).toEqual([]);

    ok(await boris.patch(`/api/pages/${row}`, { title: "Third" }));
    const { anon, headers } = await device();
    const path = "/api/mobile/v1/content/history";
    const more = { ...headers, "x-nibloft-generation": mobileGeneration(app.db) };
    const { revision } = ok(await anon.request("GET", `${path}?id=${row}`, undefined, more));
    const ipad = await recorded(async () =>
      ok(await anon.post(`${path}/restore`, { id: row, versionId: version.id, revision }, { ...more, "idempotency-key": uuid() })),
    );
    sameWay(ipad, "row.changed", "ipad");
    expect(ipad[0]!.cells).toMatchObject({ [title]: from("Third", version.title) });
  });
});

describe("a row that begins as a file", () => {
  it("is a new row of whoever sends it", async () => {
    const pdf = await fs.readFile(new URL("fixtures/rent.pdf", import.meta.url));
    const send = async () => {
      const res = await boris.request("POST", "/api/file-pages", form({ databaseId: items, title: "Rent" }, [{ name: "rent.pdf", data: pdf }], "file"), {
        ...multipart,
        "idempotency-key": randomUUID(),
      });
      ok(res, 201);
    };
    sameWay(await recorded(send), "row.created", "web");
  });
});

describe("copies", () => {
  it("of a row: the copy, and the server's own work on the other side of its links", async () => {
    const projects = (await newDatabase("Projects")).id;
    const project = await column("Project", "relation", { databaseId: projects }, items, true);
    const web = await add("Web", {}, projects);
    const row = await add("A", { [project.id]: [web] });
    const { send } = await device();
    for (const [way, actor] of [
      [async () => ok(await boris.post(url(`/rows/${row}/duplicate`))), null],
      [() => send("row.duplicate", { id: row, databaseId: items, copyId: randomUUID() }), null],
      [
        () => withChangeOrigin({ source: "plugin", executor: { type: "plugin", id: "tidy" } }, async () => ok(await boris.post(url(`/rows/${row}/duplicate`)))),
        "plugin:tidy",
      ],
    ] as const) {
      const lines = await recorded(way);
      sameWay(lines.slice(0, 1), "row.created", "copy", actor);
      expect(lines).toMatchObject([
        { database: items, cells: null },
        {
          row: web,
          kind: "row.changed",
          source: "other_side",
          operation: lines[0]!.operation,
          cells: { [project.config.twinPropertyId!]: from([], [lines[0]!.row]) },
        },
      ]);
    }
  });

  it("of a page with a database: one operation, a line for each row and none for its row templates", async () => {
    const page = await boris.createPage(space, "Course");
    const inner = await newDatabase("Lessons", page);
    for (const name of ["A", "B", "C"]) await add(name, {}, inner.id);
    ok(await boris.post(url("/templates", inner.id), { title: "Lesson" }));
    const { send } = await device();
    const web = await recorded(async () => ok(await boris.post(`/api/pages/${page}/duplicate`)));
    sameWay(web, "row.created", "copy");
    expect(web).toHaveLength(3);
    const ipad = await recorded(() => send("page.duplicate", { id: page, copyId: randomUUID() }));
    sameWay(ipad, "row.created", "copy");
    expect(ipad).toHaveLength(3);
  });

  it("from templates of pages, the gallery and the example content", async () => {
    const template = await boris.createPage(space, "Template");
    const inner = await newDatabase("Lessons", template);
    await add("A", {}, inner.id);
    ok(await boris.patch(`/api/pages/${template}`, { template: true }));
    const made = await recorded(async () => ok(await boris.post("/api/pages", { workspaceId: space, templateId: template })));
    sameWay(made, "row.created", "copy");
    const empty = await boris.createPage(space, "Empty");
    sameWay(await recorded(async () => ok(await boris.post(`/api/pages/${empty}/apply-template`, { templateId: template }))), "row.created", "copy");

    const builtin = { id: "builtin:projects", workspaceId: space };
    const { templates } = ok(await boris.get("/api/gallery"));
    builtin.id = templates.find((t: { id: string; contents: { rows?: number }[] }) => t.contents.some((c) => c.rows)).id;
    sameWay(await recorded(async () => ok(await boris.post("/api/gallery/use", builtin, { "idempotency-key": randomUUID() }))), "row.created", "copy");
    const { send } = await device();
    const gallery = { templateId: builtin.id, locale: "en", anchorDate: "2026-11-02", blueprintVersion: GALLERY_BLUEPRINT_VERSION };
    const ipad = await recorded(() => send("gallery.create", { id: randomUUID(), workspaceId: space, ...gallery }));
    sameWay(ipad, "row.created", "copy");

    sameWay(await recorded(async () => ok(await boris.post("/api/demo"))), "row.created", "copy");
  });

  it("a new row made from a row template is a new row, not a copy", async () => {
    const template = ok(await boris.post(url("/templates"), { title: "Bug" }));
    const templateId = template.template?.id ?? template.id ?? raw().prepare("SELECT id FROM pages WHERE template = 1 AND parent_id = ?").pluck().get(items);
    const lines = await recorded(async () => ok(await boris.post(url("/rows"), { title: "A", templateId })));
    sameWay(lines, "row.created", "web");
    expect(lines).toHaveLength(1);
  });
});

describe("imports", () => {
  it("of files: databases in a ZIP, all in one operation, and undone by the person", async () => {
    const data = await zip({ "Notes/Books.csv": "Name,Pages\nA,1\nB,2", "Notes/Books/A.md": "# A\n\nText", "Notes/Films.csv": "Name\nC", "Page.md": "Text" });
    const lines = await recorded(() => importFiles([{ name: "notes.zip", data }]));
    sameWay(lines, "row.created", "import", "import");
    expect(lines).toHaveLength(3);
    // The pages it made go to the trash; the rows in them stay as they are.
    const job = await importFiles([{ name: "Films.csv", data: "Name\nC" }]);
    expect(await recorded(async () => ok(await boris.post(`/api/import/files/${job.id}/undo`)))).toEqual([]);
  });

  it("of a whiteboard and a notebook into a database", async () => {
    const pageId = randomUUID();
    const archive = {
      format: "nibloft-surface",
      version: 1,
      pageId,
      pageType: "whiteboard",
      title: "Board",
      exportedAt: "2026-01-05T12:00:00.000Z",
      scopes: [{ id: pageId, kind: "board", order: "a0", height: null, paper: null }],
      items: [],
    };
    const alone = await recorded(async () => ok(await boris.post("/api/import/surface", { workspaceId: space, parentId: items, archive }), 201));
    sameWay(alone, "row.created", "import", "import");
    let job = { id: "" };
    const asFile = await recorded(async () => {
      job = await importFiles([{ name: "Board.nibloft-surface.json", data: JSON.stringify(archive) }], { parentId: items });
    });
    sameWay(asFile, "row.created", "import", "import");
    // A row this time: the person puts it in the trash.
    sameWay(await recorded(async () => ok(await boris.post(`/api/import/files/${job.id}/undo`))), "row.trashed", "web");
    const packed = await recorded(async () =>
      importFiles(
        [{ name: "boards.zip", data: await zip({ "Board.md": "---\npageType: whiteboard\n---\n", "Board.nibloft-surface.json": JSON.stringify(archive) }) }],
        { parentId: items },
      ),
    );
    sameWay(packed, "row.created", "import", "import");
  });

  it("of a CSV file started by a script: an import, with the person", async () => {
    const { token } = ok(await boris.post("/api/tokens", { name: "Script", workspaceIds: [space], readOnly: false, expiresInDays: null }));
    const lines = await recorded(async () => ok(await new Client(app).post(url("/import"), { csv: "Name,Status\nA,Open\nB,Closed" }, bearer(token))));
    sameWay(lines, "row.created", "import", "import");
  });

  it("two columns of one pair in a CSV file: a loop with an earlier line is still refused", async () => {
    ok(await boris.put(url("/structure"), { dependencies: true }));
    const { properties } = ok(await boris.get(url())).database;
    const [waits, blocks] = ["blockedBy", "blocks"].map((role) => properties.find((p: DatabaseProperty) => p.config.role === role) as DatabaseProperty);
    const [x, y] = [await add("X"), await add("Y")];
    const name = properties.find((p: DatabaseProperty) => p.type === "title").name;
    const head = `${name},${waits!.name},${blocks!.name}\n`;
    // Y before A before X; then X before B before Y.
    const refused = await boris.post(url("/import"), { csv: `${head}A,Y,X\nB,X,Y` });
    expect(refused.json(), refused.body).toMatchObject({ error: "link_loop" });
    expect(rowsIn(items)).toHaveLength(2);
    ok(await boris.post(url("/import"), { csv: `${head}A,Y,X\nB,Y,X` }));
    const [a, b] = rowsIn(items).slice(2);
    expect(new Set(cellsOf(x)[waits!.id] as string[])).toEqual(new Set([a!.id, b!.id]));
    expect(new Set(cellsOf(y)[blocks!.id] as string[])).toEqual(new Set([a!.id, b!.id]));
  });
});

describe("the other sides of many new rows", () => {
  /** A small generator, so that a failure can be repeated. */
  const random = (seed: number) => () => {
    seed = (seed * 1_103_515_245 + 12_345) % 2_147_483_648;
    return seed / 2_147_483_648;
  };

  it("are what they are when each row is linked by itself", async () => {
    const projects = (await newDatabase("Projects")).id;
    const kinds: [string, boolean, boolean][] = [
      ["Many", false, false],
      ["One", true, false],
      ["Owned", false, true],
      ["Pair", true, true],
    ];
    for (const [name, single, otherSingle] of kinds) {
      const prop = await column(name, "relation", { databaseId: projects }, items, true);
      if (single) ok(await boris.put(url(`/properties/${prop.id}/meaning`), { single: true }));
      if (otherSingle) ok(await boris.put(url(`/properties/${prop.config.twinPropertyId}/meaning`, projects), { single: true }));
    }
    await column("One way", "relation", { databaseId: projects });
    const columns = listProperties(app.db, items).filter((p) => p.type === "relation");
    expect(columns.map((p) => [p.name, !!p.config.single])).toEqual([
      ["Many", false],
      ["One", true],
      ["Owned", false],
      ["Pair", true],
      ["One way", false],
    ]);
    const targets: string[] = [];
    for (let i = 0; i < 6; i++) targets.push(await add(`P${i}`, {}, projects));
    const chance = random(94);
    const pick = (single: boolean) => targets.filter(() => chance() < 0.4).slice(0, single ? 1 : 6);
    // Rows that are linked already, one of them in the trash, and a project in the trash.
    for (let i = 0; i < 5; i++) await add(`Old ${i}`, Object.fromEntries(columns.map((p) => [p.id, pick(!!p.config.single)])));
    ok(await boris.delete(`/api/pages/${rowsIn(items)[1]!.id}`));
    ok(await boris.delete(`/api/pages/${targets[5]}`));

    for (let round = 0; round < 12; round++) {
      const rows = Array.from({ length: 8 }, (_, i) => ({
        id: randomUUID(),
        position: 100 + i,
        title: `New ${round}.${i}`,
        props: Object.fromEntries(columns.flatMap((p) => ((cell) => (cell.length ? [[p.id, cell]] : []))(pick(!!p.config.single)))) as Record<
          string,
          CellValue
        >,
      }));
      const outcome = (link: () => void) => {
        const undo = new Error("undo");
        let state: unknown;
        let written: unknown;
        try {
          app.db.transaction((tx) => {
            const since = lastLine();
            recordChanges(tx, newOperation("import", borisId), () => {
              for (const row of rows)
                tx.insert(pages)
                  .values({ ...row, workspaceId: space, parentId: items, kind: "row", createdBy: borisId })
                  .run();
              link();
            });
            const sorted = (cells: unknown) =>
              Object.fromEntries(
                Object.entries((cells ?? {}) as object)
                  .map(([id, cell]) => [id, Array.isArray(cell) ? [...cell].sort() : cell])
                  .sort(),
              );
            state = [...rowsIn(items), ...rowsIn(projects)].map((row) => [row.id, sorted(row.props)]);
            written = linesSince(since)
              .map(({ row, kind, source, cells }) => [
                row,
                kind,
                source,
                Object.fromEntries(
                  Object.entries(cells ?? {})
                    .map(([id, [a, b]]) => [id, [a, b].map((list) => [...(list as string[])].sort())])
                    .sort(),
                ),
              ])
              .sort((a, b) => String(a[0]).localeCompare(String(b[0])));
            throw undo;
          });
        } catch (error) {
          if (error !== undo) throw error;
        }
        return { state, written };
      };
      const together = outcome(() => syncTwinsOfNewRows(app.db, items, columns, rows));
      const alone = outcome(() => {
        for (const row of rows) for (const p of columns) if (row.props[p.id]) syncTwin(app.db, p, row.id, [], row.props[p.id] as string[]);
      });
      expect(together.state).toEqual(alone.state);
      expect(together.written).toEqual(alone.written);
    }
  });

  it("an item that two lines of a file name goes straight to the last, and takes no number in the first", async () => {
    const projects = (await newDatabase("Projects")).id;
    const key = await column("Key", "text", {}, projects);
    const project = await column("Project", "relation", { databaseId: projects }, items, true);
    ok(await boris.put(url(`/properties/${project.id}/meaning`), { single: true }));
    ok(await boris.patch(url(`/properties/${project.config.twinPropertyId}`, projects), { name: "Items" }));
    const number = await column("ID", "unique_id", { prefix: "GEN" });
    ok(await boris.put(url(`/properties/${number.id}/meaning`), { numberBy: { relationPropertyId: project.id, keyPropertyId: key.id, prefix: "GEN" } }));
    const [a, b] = [await add("A"), await add("B")];
    const name = listProperties(app.db, projects).find((p) => p.type === "title")!.name;
    ok(await boris.post(url("/import", projects), { csv: `${name},Key,Items\nOne,ONE,"A,B"\nTwo,TWO,A` }));
    const [one, two] = rowsIn(projects).map((row) => row.id);
    expect([cellsOf(a), cellsOf(b)]).toMatchObject([
      { [project.id]: [two], [number.id]: 1 },
      { [project.id]: [one], [number.id]: 1 },
    ]);
    // ONE-1 is B's: A never had it, so it isn't a former key of A.
    const keys = raw().prepare("SELECT key, page_id AS item, current FROM item_keys WHERE project_id IS NOT NULL ORDER BY key").all();
    expect(keys).toEqual([
      { key: "ONE-1", item: b, current: 1 },
      { key: "TWO-1", item: a, current: 1 },
    ]);
  });

  it("nothing is written in a database that is in the trash", async () => {
    const projects = (await newDatabase("Projects")).id;
    const project = await column("Project", "relation", { databaseId: projects }, items, true);
    const web = await add("Web", {}, projects);
    ok(await boris.delete(`/api/pages/${projects}`));
    const columns = listProperties(app.db, items);
    const row = { id: await add("New"), props: { [project.id]: [web] } };
    const link = (run: () => void) => recorded(() => recordChanges(app.db, newOperation("import", borisId), run));
    expect(await link(() => syncTwinsOfNewRows(app.db, items, columns, [row]))).toEqual([]);
    expect(await link(() => syncTwin(app.db, project, row.id, [], [web]))).toEqual([]);
    expect(cellsOf(web)).toEqual({});
  });
});

describe("events of an import", () => {
  /** Registers a handler and keeps what it was asked and given. */
  function handler(name: string, wants: (change: RowOffer) => boolean, seen: (change: RowOffer) => void = () => undefined) {
    const got: Delivery<unknown>[] = [];
    app.eventDelivery.register({
      name,
      label: () => name,
      reach: "inside",
      parallel: 50,
      rows: () => (change) => (seen(change), wants(change) ? { decision: null } : null),
      deliver: (delivery) => void got.push(delivery),
    });
    return got;
  }
  const count = (table: string) => raw().prepare(`SELECT count(*) FROM ${table}`).pluck().get();
  const csv = (rows: number, project = "") =>
    `Name,Status${project && ",Project"}\n${Array.from({ length: rows }, (_, i) => `Row ${i},Open${project && `,${project}`}`).join("\n")}`;

  it("5,000 rows nobody wants write none; those somebody wants give ids only, with kind, source and depth", async () => {
    const projects = (await newDatabase("Projects")).id;
    const project = await column("Project", "relation", { databaseId: projects }, items, true);
    const web = await add("Secret project", {}, projects);
    let asked = 0;
    handler(
      "no",
      () => false,
      () => void asked++,
    );
    const lines = await recorded(async () => ok(await boris.post(url("/import"), { csv: csv(5000, "Secret project") })));
    expect(lines).toHaveLength(5001);
    expect(asked).toBe(5001);
    expect([count("events"), count("event_deliveries")]).toEqual([0, 0]);

    const got = handler("yes", (change) => change.source === "import" || change.source === "other_side");
    const again = await recorded(async () => ok(await boris.post(url("/import"), { csv: csv(300, "Secret project") })));
    await app.eventDelivery.idle();
    expect(got).toHaveLength(301);
    const events = raw().prepare("SELECT * FROM events ORDER BY id").all() as Record<string, any>[];
    expect(events.map((event) => [event.change_id, event.kind, event.page_id, event.depth, event.actor_id])).toEqual(
      again.map((line) => [line.id, line.kind, line.row, 0, borisId]),
    );
    for (const event of events) {
      const content = JSON.parse(event.content);
      if (event.page_id === web) {
        expect(content).toMatchObject({ source: "other_side", snapshot: null });
        expect(content.cells[project.config.twinPropertyId!][1]).toHaveLength(300);
      } else
        expect(content).toEqual({
          operationId: expect.any(String),
          source: "import",
          causeId: null,
          executor: { type: "import", id: null },
          databaseId: items,
          cells: null,
          snapshot: null,
        });
      expect(event.content).not.toMatch(/Secret|Row \d/);
    }
  });

  it("rows that wait to be complete: each once and in their order, whoever ends the operation, also two at once", async () => {
    const change = newOperation("import", borisId, { executor: { type: "import", id: null } });
    const got = handler("all", () => true);
    const names = Array.from({ length: 1200 }, (_, i) => `waits-${i}`);
    const insert = raw().prepare(
      "INSERT INTO pages (id, workspace_id, parent_id, kind, title, position, created_at, updated_at) VALUES (?, ?, ?, 'row', '', 0, 0, 0)",
    );
    recordChanges(app.db, change, () => names.forEach((id) => insert.run(id, space, items)), { immediate: true, unfinished: true });
    expect([count("unannounced_rows"), count("events")]).toEqual([1200, 0]);
    // Another operation has nothing to do with them. The server's start and the import that ends are two that want them all.
    await finishRows(app.db, newOperation("import", borisId));
    expect(count("events")).toBe(0);
    await Promise.all([finishRows(app.db, change), announceRowsLeftBehind(app.db)]);
    expect(count("unannounced_rows")).toBe(0);
    expect(raw().prepare("SELECT page_id FROM events ORDER BY id").pluck().all()).toEqual(names);
    await app.eventDelivery.idle();
    expect(new Set(got.map(({ event }) => event.pageId)).size).toBe(1200);
    expect(got).toHaveLength(1200);
    expect(got[0]!.unfiltered()).toMatchObject({
      operationId: change.operationId,
      source: "import",
      depth: 0,
      actorId: borisId,
      executor: { type: "import", id: null },
    });
  });

  it("a row that waits for one import and is filled by another: first the new row, then the change", async () => {
    const got = handler("all", () => true);
    const [first, second] = [newOperation("import", borisId), newOperation("import", borisId)];
    const o = { immediate: true, unfinished: true };
    const add = (id: string) => app.db.insert(pages).values({ id, workspaceId: space, parentId: items, kind: "row", title: id }).run();
    const fill = (id: string) =>
      app.db
        .update(pages)
        .set({ title: `${id}, filled` })
        .where(eq(pages.id, id))
        .run();
    recordChanges(app.db, first, () => (add("a"), add("b")), o);
    recordChanges(app.db, first, () => fill("a"), o);
    expect(count("events")).toBe(0);
    recordChanges(app.db, second, () => fill("b"), o);
    const { operationId: one } = first;
    const events = () => raw().prepare("SELECT page_id, kind, json_extract(content, '$.operationId') FROM events ORDER BY id").raw().all();
    expect(events()).toEqual([
      ["b", "row.created", one],
      ["b", "row.changed", second.operationId],
    ]);
    await finishRows(app.db, first);
    expect(events().slice(2)).toEqual([["a", "row.created", one]]);
    await app.eventDelivery.idle();
    expect(got).toHaveLength(3);
  });

  describe("very many rows that the last run left", () => {
    const ROWS = 5000;
    const id = (i: number) => `left-${String(i).padStart(5, "0")}`;
    let dir: string;
    let open: FastifyInstance[];
    beforeEach(async () => {
      open = [];
      const insert = raw().prepare(
        "INSERT INTO pages (id, workspace_id, parent_id, kind, title, position, created_at, updated_at) VALUES (?, ?, ?, 'row', '', 0, 0, 0)",
      );
      const add = () => Array.from({ length: ROWS }, (_, i) => insert.run(id(i), space, items));
      recordChanges(app.db, newOperation("import", borisId), add, { immediate: true, unfinished: true });
      dir = await fs.mkdtemp(path.join(os.tmpdir(), "nibloft-left-"));
      await fs.writeFile(path.join(dir, "nibloft.db"), raw().serialize());
    });
    afterEach(async () => {
      for (const server of open) await end(server);
      await fs.rm(dir, { recursive: true, force: true });
    });
    /** A server on the folder, with a handler from the beginning. */
    async function begin() {
      const server = await buildApp({ db: openDb(path.join(dir, "nibloft.db")), config: { ...app.config, dataDir: dir } });
      open.push(server);
      server.eventDelivery.register({
        name: "all",
        label: () => "All",
        reach: "inside",
        parallel: 50,
        rows: () => () => ({ decision: null }),
        deliver: () => undefined,
      });
      const { $client } = server.db;
      const number = (sql: string, ...values: string[]) =>
        $client
          .prepare(sql)
          .pluck()
          .get(...values) as number;
      return {
        server,
        error: vi.spyOn(server.log, "error"),
        left: () => number("SELECT count(*) FROM unannounced_rows"),
        waits: (row: string) => number("SELECT count(*) FROM unannounced_rows WHERE row_id = ?", row),
        kinds: (row: string) => $client.prepare("SELECT kind FROM events WHERE page_id = ? ORDER BY id").pluck().all(row),
        created: () => $client.prepare("SELECT page_id FROM events WHERE kind = ? ORDER BY id").pluck().all("row.created") as string[],
      };
    }
    async function end(server: FastifyInstance) {
      open = open.filter((other) => other !== server);
      await server.close();
      server.db.$client.close();
    }

    it("don't hold up the start; a change, a new import and a stop in the meantime keep the order and lose nothing", async () => {
      const { server, error, left, waits, kinds } = await begin();
      await server.ready();
      expect(left()).toBeGreaterThan(1000);
      // Somebody changes one that hasn't had its turn.
      const last = id(ROWS - 1);
      expect(waits(last)).toBe(1);
      const rename = () => server.db.update(pages).set({ title: "Changed" }).where(eq(pages.id, last)).run();
      recordChanges(server.db, newOperation("web", borisId), rename);
      expect(kinds(last)).toEqual(["row.created", "row.changed"]);
      // The server ends before all had theirs. Nothing goes on with the closed database.
      await end(server);
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect(error).not.toHaveBeenCalled();

      const next = await begin();
      const [before, already] = [next.left(), next.created()];
      expect(before).toBeGreaterThan(0);
      expect(before + already.length).toBe(ROWS);
      await next.server.ready();
      // An import that starts now: its rows aren't left behind.
      const change = newOperation("import", borisId);
      const add = () => next.server.db.insert(pages).values({ id: "new", workspaceId: space, parentId: items, kind: "row", title: "" }).run();
      recordChanges(next.server.db, change, add, { immediate: true, unfinished: true });
      await vi.waitFor(() => expect(next.left()).toBe(1), { timeout: 20_000, interval: 20 });
      await new Promise((resolve) => setTimeout(resolve, 50));
      expect([next.waits("new"), next.kinds("new")]).toEqual([1, []]);
      await finishRows(next.server.db, change);
      const created = next.created();
      expect(created).toHaveLength(ROWS + 1);
      expect(new Set(created).size).toBe(ROWS + 1);
      expect(next.kinds(last)).toEqual(["row.created", "row.changed"]);
      expect(next.error).not.toHaveBeenCalled();
    });

    it("an error is logged, and the server runs", async () => {
      const { server, error, left, created } = await begin();
      server.db.$client.exec("CREATE TEMP TRIGGER fails BEFORE DELETE ON main.unannounced_rows BEGIN SELECT raise(ABORT, 'On purpose'); END");
      await server.ready();
      await vi.waitFor(() => expect(error).toHaveBeenCalled());
      expect(error.mock.calls).toMatchObject([[{ err: { message: "On purpose" } }, "Couldn't announce the rows that an import left"]]);
      expect([left(), created()]).toEqual([ROWS, []]);
      expect((await server.inject("/api/setup")).statusCode).toBe(200);
    });
  });

  it("of one row arrive in their order, and what a handler does is one step further away", async () => {
    const kinds: [string, string, number][] = [];
    app.eventDelivery.register({
      name: "follows",
      label: () => "Follows",
      reach: "inside",
      rows: () => () => ({ decision: null }),
      deliver: ({ unfiltered, context, once }) => {
        const { kind, source, depth, rowId } = unfiltered() as RowEvent;
        kinds.push([kind, source, depth]);
        // The handler says "depth 0" of a trash of its own: the server knows better.
        if (kind === "row.restored")
          once("trash", (tx) =>
            recordChanges(tx, { ...context("automation", borisId), depth: 0 }, () =>
              tx.update(pages).set({ deletedAt: new Date() }).where(eq(pages.id, rowId)).run(),
            ),
          );
      },
    });
    ok(await boris.post(url("/import"), { csv: "Name,Status\nA,Open" }));
    const [row] = rowsIn(items);
    ok(await boris.delete(`/api/pages/${row!.id}`));
    ok(await boris.post(`/api/pages/${row!.id}/restore`));
    await app.eventDelivery.idle();
    expect(kinds).toEqual([
      ["row.created", "import", 0],
      ["row.trashed", "web", 0],
      ["row.restored", "web", 0],
      ["row.trashed", "automation", 1],
    ]);
  });
});

describe("a changed column", () => {
  it("another type, a deleted option and a deleted column: one operation of the person, a line for each row that changed", async () => {
    const labels = await column("Labels", "multi_select", { options: ["Web", "Api"].map((name) => ({ id: name.toLowerCase(), name })) });
    const [a, b] = [await add("A", { [status]: "open", [labels.id]: ["web", "api"] }), await add("B", { [status]: "closed" })];
    await add("C");
    const rows = (lines: Line[]) => lines.map((line) => line.row).sort();

    const options = [{ id: "closed", name: "Closed" }];
    const option = await recorded(async () => ok(await boris.patch(url(`/properties/${status}`), { config: { options } })));
    sameWay(option, "row.changed", "web");
    expect(option).toMatchObject([{ row: a, cells: { [status]: ["open", null, { column: "Status", names: { open: "Open" } }] } }]);

    const type = await recorded(async () => ok(await boris.patch(url(`/properties/${labels.id}`), { type: "text" })));
    sameWay(type, "row.changed", "web");
    expect(type).toMatchObject([{ row: a, cells: { [labels.id]: [["web", "api"], "Web, Api", { column: "Labels", names: { web: "Web", api: "Api" } }] } }]);

    const gone = await recorded(async () => ok(await boris.delete(url(`/properties/${status}`))));
    sameWay(gone, "row.changed", "web");
    expect(rows(gone)).toEqual([b]);
    expect(gone[0]!.cells).toMatchObject({ [status]: ["closed", null, { column: "Status", names: { closed: "Closed" } }] });
  });

  it("sub-items and dependencies switched off: the links go, as the server's own work", async () => {
    ok(await boris.put(url("/structure"), { subItems: true, dependencies: true }));
    const { properties } = ok(await boris.get(url())).database;
    const role = (name: string) => properties.find((p: DatabaseProperty) => p.config.role === name).id as string;
    const [parent, waits] = [role("parent"), role("blockedBy")];
    const a = await add("A");
    const b = await add("B", { [parent]: [a], [waits]: [a] });
    const off = await recorded(async () => ok(await boris.put(url("/structure"), { subItems: false, dependencies: false })));
    sameWay(off, "row.changed", "column");
    expect(off.map((line) => line.row).sort()).toEqual([a, b].sort());
    expect(off.find((line) => line.row === b)!.cells).toMatchObject({ [parent]: [[a], [], { databaseId: items }], [waits]: [[a], [], { databaseId: items }] });
  });
});
