import { createHash, randomBytes, randomUUID } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import type { ServerResponse } from "node:http";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { MessageType } from "@hocuspocus/server";
import { mobileCommandResultsSchema, type PageRole } from "@nibloft/shared";
import Database from "better-sqlite3";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import * as encoding from "lib0/encoding";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { makeTestTempDir, removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import { createSession, SESSION_COOKIE } from "../src/auth/sessions.js";
import { setAccessColumn } from "../src/access-columns.js";
import { openDb, type Db } from "../src/db/index.js";
import { checkRowScopes, rowScopeTriggers } from "../src/db/row-scopes.js";
import { groupMembers, groups, pageGroupPermissions, pagePermissions } from "../src/db/schema.js";
import { createFilePage } from "../src/file-pages.js";
import { fileStore } from "../src/files.js";
import { catalogRevisionReader } from "../src/mobile/catalog/revisions.js";
import { catalogRelevance } from "../src/mobile/changes/relevance.js";
import { createMobileCollabAccess } from "../src/mobile/collab-access.js";
import { personalReminderBadge } from "../src/mobile/personal/sidebar.js";
import { deviceCredential } from "../src/mobile/sessions/store.js";
import { getPageRole, pageRolesForReaders } from "../src/permissions.js";
import { stageSurfaceArchive } from "../src/surface-export.js";
import { insertUser } from "../src/users.js";
import { Client, makeApp, setupAdmin, usePartialDatabases } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

/**
 * Access to the rows of a database through one of its relations: here, to the items of a project for whoever has a share
 * of the project. One space for the whole file; each test makes its own projects, items and people.
 */
let app: FastifyInstance;
let owner: Client;
let ownerId: string;
let space: string;
/** The page above the list of projects, and another one above the items. */
let planning: string;
let work: string;
let projects: string;
let items: string;
/** The access column of the items, and its other side on the projects. */
let link: string;
let itemsOf: string;
let status: string;

const ok = <T = any>(res: LightMyRequestResponse, code = 200): T => {
  expect(res.statusCode, res.body).toBe(code);
  return res.json();
};
const sql = () => app.db.$client;
const run = (text: string, ...values: unknown[]) =>
  sql()
    .prepare(text)
    .run(...values);
const value = <T = any>(text: string, ...values: unknown[]) =>
  sql()
    .prepare(text)
    .pluck()
    .get(...values) as T;
const newDatabase = async (title: string, parentId: string | null, workspaceId = space) =>
  ok(await owner.post("/api/databases", { workspaceId, parentId, title })).database.id as string;
const column = async (databaseId: string, name: string, type: string, config = {}, twoWay = false) =>
  ok(await owner.post(`/api/databases/${databaseId}/properties`, { name, type, config, twoWay })).property;
/** A relation that can become the access column: "one entry only". */
const relation = async (databaseId: string, name: string, to: string, twoWay = false) => {
  const property = await column(databaseId, name, "relation", { databaseId: to }, twoWay);
  return ok(await owner.put(`/api/databases/${databaseId}/properties/${property.id}/meaning`, { single: true })).property;
};
const add = async (databaseId: string, body: Record<string, unknown> = {}) => ok(await owner.post(`/api/databases/${databaseId}/rows`, body)).row.id as string;
const project = (title = "Project", values = {}) => add(projects, { title, values });
const item = (...of: string[]) => add(items, { title: "Item", values: of.length ? { [link]: of } : {} });
const setCell = async (row: string, values: Record<string, unknown>, databaseId = items) =>
  ok(await owner.patch(`/api/databases/${databaseId}/rows/${row}`, { values }));
const move = (row: string, ...to: string[]) => setCell(row, { [link]: to });
const trash = async (id: string) => ok(await owner.delete(`/api/pages/${id}`));
const restore = async (id: string) => ok(await owner.post(`/api/pages/${id}/restore`));
/** As a statement of its own: what no way of writing does today, or what an older version left. */
const rawCell = (row: string, cell: unknown, col = link) =>
  run(`UPDATE pages SET props = json_set(props, '$."' || ? || '"', json(?)) WHERE id = ?`, col, JSON.stringify(cell), row);

let people = 0;
function person(role: "member" | "guest" = "member") {
  const name = `person${++people}`;
  const { id } = app.db.transaction((tx) => insertUser(tx, { name, email: `${name}@example.test`, role, locale: "en", passwordHash: "fixture" }));
  const browser = new Client(app);
  browser.cookie = `${SESSION_COOKIE}=${createSession(app.db, id).token}`;
  return { id, browser };
}
const share = (pageId: string, userId: string, role: PageRole) => app.db.insert(pagePermissions).values({ pageId, userId, role }).run();
const unshare = (pageId: string, userId: string) => run("DELETE FROM page_permissions WHERE page_id = ? AND user_id = ?", pageId, userId);
/** Somebody outside the space, with a share of each of these pages. */
function reader(shares: Record<string, PageRole>, kind: "member" | "guest" = "member") {
  const { id } = person(kind);
  for (const [pageId, role] of Object.entries(shares)) share(pageId, id, role);
  return id;
}
/** One at a time and in a batch, which are two queries. */
function role(userId: string, pageId: string) {
  const single = getPageRole(app.db, userId, pageId);
  expect(pageRolesForReaders(app.db, [userId], [pageId])(userId, pageId)).toBe(single);
  return single;
}

const setting = (propertyId: string | null, options = {}, databaseId = items) =>
  app.db.transaction((tx) => setAccessColumn(tx, ownerId, databaseId, propertyId, options), { behavior: "immediate" });

type Stay = { of: string; since: number; until?: number };
const pointer = (row: string) => sql().prepare("SELECT scope_row_id AS of, since FROM row_scopes WHERE row_id = ?").get(row) as Stay | undefined;
const past = (row: string) =>
  sql().prepare("SELECT scope_row_id AS of, since, until FROM row_scope_past WHERE row_id = ? ORDER BY until").all(row) as Required<Stay>[];

/** From when on somebody may see the past of a row: the query of the design. The server asks it from C28.2 on. */
function historyStart(userId: string, pageId: string): number | null {
  const above = `WITH RECURSIVE above(id, parent_id) AS (
    SELECT id, parent_id FROM pages WHERE id = @page UNION ALL SELECT p.id, p.parent_id FROM above JOIN pages p ON p.id = above.parent_id)`;
  const own = sql()
    .prepare(
      `${above} SELECT 1 FROM above WHERE id IN (SELECT page_id FROM effective_page_permissions WHERE user_id = @user)
       UNION SELECT 1 FROM effective_workspace_members m JOIN pages p ON p.workspace_id = m.workspace_id WHERE p.id = @page AND m.user_id = @user`,
    )
    .get({ page: pageId, user: userId });
  if (own) return 0;
  return sql()
    .prepare(
      `${above},
      mine(id) AS MATERIALIZED (SELECT page_id FROM effective_page_permissions WHERE user_id = @user),
      run(row_id, since) AS (
        SELECT row_id, since FROM row_scopes WHERE row_id IN (SELECT id FROM above) AND scope_row_id IN (SELECT id FROM mine)
        UNION ALL
        SELECT p.row_id, p.since FROM run JOIN row_scope_past p ON p.row_id = run.row_id AND p.until = run.since
        WHERE p.scope_row_id IN (SELECT id FROM mine))
      SELECT min(since) FROM run`,
    )
    .pluck()
    .get({ page: pageId, user: userId }) as number | null;
}

const POINTER = "row_id, database_id, scope_row_id, scope_database_id";
/** What is stored is what the cells say, and no two stays of a row overlap (0 stands for all that came before). */
function expectSettled(client = sql()) {
  for (const [a, b] of [
    ["row_scope_source", "row_scopes"],
    ["row_scopes", "row_scope_source"],
  ])
    expect(client.prepare(`SELECT ${POINTER} FROM ${a} EXCEPT SELECT ${POINTER} FROM ${b}`).all()).toEqual([]);
  expect(client.prepare("SELECT * FROM row_scope_past WHERE until <= since").all()).toEqual([]);
  expect(
    client
      .prepare(
        `SELECT * FROM (SELECT row_id, since, lag(until, 1, 0) OVER (PARTITION BY row_id ORDER BY until) AS before
           FROM (SELECT row_id, since, until FROM row_scope_past UNION ALL SELECT row_id, since, 9e15 FROM row_scopes)) WHERE since <> 0 AND since < before`,
      )
      .all(),
  ).toEqual([]);
}

beforeAll(async () => {
  usePartialDatabases();
  app = await makeApp(undefined, { MAX_UPLOAD_MB: "1" });
  owner = await setupAdmin(app);
  ownerId = await owner.id();
  ok(await owner.put("/api/admin/settings", { pageTypes: { notebook: true, whiteboard: true, file: true } }));
  space = ok(await owner.post("/api/workspaces", { name: "Development" })).workspace.id;
  planning = await owner.createPage(space, "Planning");
  work = await owner.createPage(space, "Work");
  projects = await newDatabase("Projects", planning);
  items = await newDatabase("Items", work);
  ({
    id: link,
    config: { twinPropertyId: itemsOf },
  } = await relation(items, "Project", projects, true));
  status = (await column(items, "Note", "text")).id;
  setting(link);
});
afterEach(() => expectSettled());
afterAll(() => app.close());

describe("who gets what", () => {
  it("the role on the project, and editor for full", async () => {
    const a = await project();
    const inside = await item(a);
    const other = await item(await project());
    for (const [given, got] of [
      ["viewer", "viewer"],
      ["commenter", "commenter"],
      ["editor", "editor"],
      ["full", "editor"],
    ] as const) {
      const who = reader({ [a]: given });
      expect([role(who, a), role(who, inside), role(who, other)]).toEqual([given, got, null]);
      expect([role(who, items), role(who, projects), role(who, work)]).toEqual([null, null, null]);
    }
    expect(role(ownerId, inside)).toBe("full");
  });

  it("the same through a group, as long as somebody is in it", async () => {
    const a = await project();
    const inside = await item(a);
    const { id } = person();
    app.db.insert(groups).values({ id: "outside", name: "Outside" }).run();
    app.db.insert(pageGroupPermissions).values({ pageId: a, groupId: "outside", role: "commenter" }).run();
    expect(role(id, inside)).toBeNull();
    app.db.insert(groupMembers).values({ groupId: "outside", userId: id }).run();
    expect(role(id, inside)).toBe("commenter");
    // The best of both.
    share(a, id, "editor");
    expect(role(id, inside)).toBe("editor");
    unshare(a, id);
    run("DELETE FROM group_members WHERE user_id = ?", id);
    expect(role(id, inside)).toBeNull();
  });

  it("the same for a guest, until the owner turns guests off", async () => {
    const a = await project();
    const [inside, other] = [await item(a), await item(await project())];
    const guest = reader({ [a]: "editor" }, "guest");
    expect([role(guest, inside), role(guest, other)]).toEqual(["editor", null]);
    ok(await owner.put("/api/admin/settings", { allowGuests: false }));
    expect(role(guest, inside)).toBeNull();
    ok(await owner.put("/api/admin/settings", { allowGuests: true }));
    expect(role(guest, inside)).toBe("editor");
  });

  it("pages below an item go with it, and a share of the item itself stays: the better role counts", async () => {
    const [a, b] = [await project(), await project()];
    const inside = await item(a);
    const below = await owner.createPage(space, "Below", inside);
    const deeper = await owner.createPage(space, "Deeper", below);
    const who = reader({ [a]: "commenter" });
    expect([role(who, below), role(who, deeper)]).toEqual(["commenter", "commenter"]);
    const both = reader({ [a]: "commenter", [inside]: "full" });
    const lower = reader({ [a]: "editor", [inside]: "viewer" });
    expect([role(both, inside), role(lower, inside)]).toEqual(["full", "editor"]);
    await move(inside, b);
    expect([role(who, deeper), role(both, inside), role(lower, inside)]).toEqual([null, "full", "viewer"]);
  });

  it("only a share of the project itself counts, not one above it, nor a role in another space", async () => {
    const a = await project();
    const inside = await item(a);
    for (const above of [projects, planning]) {
      const who = reader({ [above]: "full" });
      expect([role(who, a), role(who, inside)]).toEqual(["full", null]);
    }
    const everything = reader({ [work]: "viewer", [a]: "editor" });
    expect([role(everything, items), role(everything, inside)]).toEqual(["viewer", "editor"]);
  });

  it("one step only: not from the row above a project to the items of the project, nor to a sub-item elsewhere", async () => {
    const initiatives = await newDatabase("Initiatives", planning);
    const upper = (await relation(projects, "Initiative", initiatives)).id;
    setting(upper, {}, projects);
    try {
      const initiative = await add(initiatives);
      const a = await project("Below", { [upper]: [initiative] });
      const inside = await item(a);
      const who = reader({ [initiative]: "editor" });
      expect([role(who, a), role(who, inside)]).toEqual(["editor", null]);
    } finally {
      setting(null, {}, projects);
    }
    ok(await owner.put(`/api/databases/${items}/structure`, { subItems: true }));
    const { properties } = ok(await owner.get(`/api/databases/${items}/properties`));
    const parent = properties.find((p: any) => p.config.role === "parent").id;
    const [a, b] = [await project(), await project()];
    const above = await item(a);
    const child = await add(items, { values: { [parent]: [above], [link]: [b] } });
    const who = reader({ [a]: "editor" });
    expect([role(who, above), role(who, child)]).toEqual(["editor", null]);
  });

  it("templates of items can be read, not changed", async () => {
    const a = await project();
    const template = ok(await owner.post(`/api/databases/${items}/templates`)).template.id;
    await setCell(template, { [link]: [a] });
    expect(role(reader({ [a]: "editor" }), template)).toBe("viewer");
    expect(role(reader({ [a]: "full" }), template)).toBe("viewer");
  });
});

describe("no access", () => {
  let a: string;
  let inside: string;
  let who: string;
  const setUp = async () => {
    a = await project();
    inside = await item(a);
    who = reader({ [a]: "editor" });
    expect(role(who, inside)).toBe("editor");
  };

  it("to an item with no project, or with two, or with something else in the cell", async () => {
    await setUp();
    const b = await project();
    const both = reader({ [a]: "editor", [b]: "editor" });
    await move(inside);
    expect(role(who, inside)).toBeNull();
    for (const cell of [[a, b], [b, a], [a, a], [], [[a]], [{ id: a }], [null], a, { 0: a }, null, true]) {
      rawCell(inside, cell);
      expect([role(who, inside), role(both, inside)], JSON.stringify(cell)).toEqual([null, null]);
      expectSettled();
    }
    run("UPDATE pages SET props = NULL WHERE id = ?", inside);
    expect(role(who, inside)).toBeNull();
    await move(inside, a);
    expect(role(who, inside)).toBe("editor");
  });

  it("while the project, its database or a page above that is in the trash", async () => {
    await setUp();
    for (const id of [a, projects, planning]) {
      await trash(id);
      expect(role(who, inside)).toBeNull();
      await restore(id);
      expect(role(who, inside)).toBe("editor");
    }
    // Where it was before is not forgotten: nothing moved.
    expect([pointer(inside)?.since, past(inside)]).toEqual([0, []]);
    await trash(inside);
    expect(role(who, inside)).toBeNull();
    await restore(inside);
    expect(role(who, inside)).toBe("editor");
    // For good: the cell may still name the project.
    await trash(a);
    ok(await owner.delete(`/api/pages/${a}/permanent`));
    expect(role(who, inside)).toBeNull();
  });

  it("when the project is in another space", async () => {
    await setUp();
    const elsewhere = ok(await owner.post("/api/workspaces", { name: "Elsewhere" })).workspace.id;
    ok(await owner.post(`/api/pages/${projects}/move`, { workspaceId: elsewhere, parentId: null, index: 0 }));
    try {
      expect(role(who, a)).toBe("editor");
      expect(role(who, inside)).toBeNull();
    } finally {
      ok(await owner.post(`/api/pages/${projects}/move`, { workspaceId: space, parentId: planning, index: 0 }));
    }
    expect(role(who, inside)).toBe("editor");
  });

  it("through a template of projects, a row of another database, or a page", async () => {
    await setUp();
    const template = ok(await owner.post(`/api/databases/${projects}/templates`)).template.id;
    const stranger = await add(await newDatabase("Notes", work));
    const page = await owner.createPage(space, "Page");
    for (const target of [template, stranger, page, projects, inside, "missing"]) {
      const holder = target === "missing" ? who : reader({ [target]: "editor" });
      rawCell(inside, [target]);
      if (target !== inside) expect(role(holder, inside), target).toBeNull();
      expectSettled();
    }
    // A project made a template afterwards, and a list of projects that is no database any more.
    await move(inside, a);
    run("UPDATE pages SET template = 1 WHERE id = ?", a);
    expect(role(who, inside)).toBeNull();
    run("UPDATE pages SET template = 0 WHERE id = ?", a);
    expect(role(who, inside)).toBe("editor");
    run("UPDATE pages SET parent_id = ? WHERE id = ?", items, a);
    expect(role(who, inside)).toBeNull();
    run("UPDATE pages SET parent_id = ? WHERE id = ?", projects, a);
  });

  it("to a row that left the database, and to one that came with the same cell from elsewhere only as from then on", async () => {
    await setUp();
    const other = await newDatabase("Archive", work);
    run("UPDATE pages SET parent_id = ? WHERE id = ?", other, inside);
    expect(role(who, inside)).toBeNull();
    const before = Date.now();
    run("UPDATE pages SET parent_id = ? WHERE id = ?", items, inside);
    expect(role(who, inside)).toBe("editor");
    expect(historyStart(who, inside)).toBeGreaterThanOrEqual(before);
    run("UPDATE pages SET kind = 'page' WHERE id = ?", inside);
    expect(role(who, inside)).toBeNull();
    run("UPDATE pages SET kind = 'row' WHERE id = ?", inside);
  });

  it("once the setting is removed, or its column or one of the databases deleted", async () => {
    await setUp();
    setting(null);
    expect(role(who, inside)).toBeNull();
    setting(link);
    expect(role(who, inside)).toBe("editor");

    const tasks = await newDatabase("Tasks", work);
    const lists = await newDatabase("Lists", planning);
    const make = async () => {
      const { id } = await relation(tasks, "List", lists);
      setting(id, {}, tasks);
      const list = await add(lists);
      const task = await add(tasks, { values: { [id]: [list] } });
      const reads = reader({ [list]: "viewer" });
      expect(role(reads, task)).toBe("viewer");
      return { id, task, reads };
    };
    const one = await make();
    ok(await owner.delete(`/api/databases/${tasks}/properties/${one.id}`));
    expect(role(one.reads, one.task)).toBeNull();
    const two = await make();
    await trash(lists);
    ok(await owner.delete(`/api/pages/${lists}/permanent`));
    expect(role(two.reads, two.task)).toBeNull();
    expect(value("SELECT count(*) FROM access_columns WHERE database_id = ?", tasks)).toBe(0);
    await trash(tasks);
    ok(await owner.delete(`/api/pages/${tasks}/permanent`));
    for (const table of ["row_scopes", "row_scope_past"]) expect(value(`SELECT count(*) FROM ${table} WHERE row_id IN (?, ?)`, one.task, two.task)).toBe(0);
  });
});

describe("every way of making a row", () => {
  let a: string;
  let b: string;
  let who: string;
  beforeAll(async () => {
    [a, b] = [await project("Alpha"), await project("Beta")];
    who = reader({ [a]: "viewer" });
  });

  const device = async () => {
    const anon = new Client(app);
    const headers = bearer((await signInDevice(anon, owner)).access_token);
    const { incarnation } = ok(await anon.request("GET", "/api/mobile/v1/catalog/snapshot", undefined, headers)).watermark;
    return async (type: string, payload: Record<string, unknown>, ...cells: string[]) => {
      const clock = Date.now().toString(16).padStart(12, "0");
      const noise = randomBytes(9).toString("hex");
      const id = `${clock.slice(0, 8)}-${clock.slice(8)}-7${noise.slice(0, 3)}-8${noise.slice(3, 6)}-${noise.slice(6)}`;
      const base: Record<string, string> = {};
      if (cells.length) {
        const { fields } = ok(await anon.request("GET", `/api/mobile/v1/commands/revisions?id=${payload.id}`, undefined, headers));
        for (const cell of cells) base[`p:${cell}`] = fields[`p:${cell}`].revision;
      }
      const command = { id, type, payload, base, dependsOn: [] };
      const answer = await anon.post("/api/mobile/v1/commands", { incarnation, commands: [command] }, headers);
      expect(mobileCommandResultsSchema.parse(ok(answer)).outcomes).toMatchObject([{ outcome: "applied" }]);
    };
  };
  const agent = async () => {
    const { token } = ok(await owner.post("/api/tokens", { name: "Agent", workspaceIds: [space], readOnly: false, expiresInDays: null }));
    const base = app.server.listening ? app.listeningOrigin : await app.listen({ port: 0, host: "127.0.0.1" });
    const client = new McpClient({ name: "test", version: "1.0.0" });
    await client.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    return async (name: string, args: Record<string, unknown>) => {
      const answer = await client.callTool({ name, arguments: args });
      expect(answer.isError, JSON.stringify(answer)).toBeFalsy();
    };
  };
  const button = async (step: Record<string, unknown>) => {
    const pageId = await owner.createPage(space, "Buttons");
    const config = { label: "Go", steps: [step] };
    ok(await owner.put(`/api/pages/${pageId}/content`, { content: { type: "doc", content: [{ type: "buttonBlock", attrs: { id: "btn", config } }] } }));
    return async () => ok(await owner.post("/api/buttons/run", { now: "2026-11-02T10:00", source: { kind: "block", pageId, blockId: "btn" } }));
  };
  const template = async (...of: string[]) => {
    const { id } = ok(await owner.post(`/api/databases/${items}/templates`)).template;
    if (of.length) await setCell(id, { [link]: of });
    return id as string;
  };
  const upload = async (bytes: Buffer, name: string, parentId: string) => {
    const edge = "nibloft-project-access";
    const fields = Object.entries({ workspaceId: space, parentId }).map(
      ([key, text]) => `--${edge}\r\nContent-Disposition: form-data; name="${key}"\r\n\r\n${text}\r\n`,
    );
    const file = `--${edge}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n`;
    const body = Buffer.concat([Buffer.from(fields.join("") + file), bytes, Buffer.from(`\r\n--${edge}--\r\n`)]);
    ok(await owner.post("/api/import/files", body, { "content-type": `multipart/form-data; boundary=${edge}` }));
    let job: any;
    await expect.poll(async () => (job = ok(await owner.get(`/api/import/files?workspaceId=${space}`)).job).status, { timeout: 10_000 }).not.toBe("running");
    expect(job.status, JSON.stringify(job)).toBe("done");
  };
  const exported = async (pageId: string) => {
    const answer = await owner.get(`/api/pages/${pageId}/export`);
    expect(answer.statusCode).toBe(200);
    return answer.rawPayload;
  };
  const notebook = async () =>
    ok(await owner.post("/api/pages", { workspaceId: space, parentId: null, pageType: "notebook", title: "Notebook", linkInParent: false })).page.id as string;
  const pdf = fs.readFileSync(new URL("fixtures/rent.pdf", import.meta.url));
  const filePage = async (parentId: string | null, kind: "page" | "row") => {
    const sha256 = createHash("sha256").update(pdf).digest("hex");
    const attachment = { id: randomUUID(), filename: "Receipt.pdf", mimeType: "application/pdf" as const, size: pdf.length, sha256 };
    await fileStore(app.config.dataDir).putBuffer(attachment.id, pdf, attachment.mimeType);
    return createFilePage(app.db, app.config.dataDir, { id: randomUUID(), workspaceId: space, parentId, kind, title: "Receipt", userId: ownerId, attachment });
  };

  // The list of item-keys.test.ts. A row that says its project was made there: its whole past may be seen. The others
  // come without one.
  const made: [name: string, scoped: boolean, prepare: () => Promise<() => Promise<unknown>>][] = [
    ["a new row", true, async () => () => item(a)],
    [
      "a row from a template without a project",
      true,
      async () => {
        const templateId = await template();
        return () => add(items, { templateId, values: { [link]: [a] } });
      },
    ],
    [
      "a row from a template of the project",
      true,
      async () => {
        const templateId = await template(a);
        return () => add(items, { templateId });
      },
    ],
    [
      "a row from a template of another project",
      true,
      async () => {
        const templateId = await template(b);
        return () => add(items, { templateId, values: { [link]: [a] } });
      },
    ],
    [
      "a row from the default template",
      true,
      async () => {
        const templateId = await template();
        ok(await owner.put(`/api/databases/${items}/default-template`, { templateId }));
        return async () => {
          await item(a);
          ok(await owner.put(`/api/databases/${items}/default-template`, { templateId: null }));
        };
      },
    ],
    ["a notebook row", true, async () => () => add(items, { title: "Ink", pageType: "notebook", values: { [link]: [a] } })],
    ["a File row", false, async () => () => filePage(items, "row")],
    [
      "a duplicated row",
      true,
      async () => {
        const id = await item(a);
        return async () => ok(await owner.post(`/api/databases/${items}/rows/${id}/duplicate`));
      },
    ],
    [
      "a duplicated row that had been moved in",
      true,
      async () => {
        const id = await item(b);
        await move(id, a);
        return async () => ok(await owner.post(`/api/databases/${items}/rows/${id}/duplicate`));
      },
    ],
    [
      "a CSV import",
      true,
      async () => async () => ok(await owner.post(`/api/databases/${items}/import`, { csv: "Name,Project\nOne,Alpha\nTwo,Alpha", createColumns: false })),
    ],
    ["a button", true, async () => button({ type: "add_row", databaseId: items, values: { [link]: a } })],
    [
      "a recurring template",
      true,
      async () => {
        const id = await template(a);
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
        const { recurrence } = ok(await owner.put(`/api/pages/${id}/recurrence`, schedule));
        return async () => {
          await app.recurrences.tick(new Date(new Date(recurrence.nextRunAt).getTime() + 60_000));
          await trash(id);
        };
      },
    ],
    [
      "an agent over MCP",
      true,
      async () => {
        const call = await agent();
        return () => call("add_database_row", { databaseId: items, values: { [link]: [a] } });
      },
    ],
    [
      "the iPad",
      true,
      async () => {
        const send = await device();
        return () => send("row.create", { id: randomUUID(), databaseId: items, title: "Offline", values: { [link]: [a] } });
      },
    ],
    [
      "a row duplicated on the iPad",
      true,
      async () => {
        const id = await item(a);
        const send = await device();
        return () => send("row.duplicate", { id, databaseId: items, copyId: randomUUID() });
      },
    ],
    [
      "a notebook file",
      false,
      async () => {
        const dir = makeTestTempDir("nibloft-surface-");
        const file = path.join(dir, "notebook.json");
        stageSurfaceArchive(app.db, ownerId, await notebook(), file);
        const archive = JSON.parse(fs.readFileSync(file, "utf8"));
        removeTestTempDirSync(dir);
        return async () => ok(await owner.post("/api/import/surface", { workspaceId: space, parentId: items, archive }), 201);
      },
    ],
    [
      "an archive of notebooks and pages",
      false,
      async () => {
        const zip = await exported(await notebook());
        return () => upload(zip, "notebook.zip", items);
      },
    ],
    [
      "an archive of PDFs",
      false,
      async () => {
        const zip = await exported((await filePage(null, "page")).id);
        return () => upload(zip, "files.zip", items);
      },
    ],
  ];

  it.each(made)("%s", async (_name, scoped, prepare) => {
    const write = await prepare();
    const last = value<number>("SELECT max(rowid) FROM pages");
    await write();
    const rows = sql().prepare("SELECT id FROM pages WHERE parent_id = ? AND kind = 'row' AND template = 0 AND rowid > ?").pluck().all(items, last) as string[];
    expect(rows.length).toBeGreaterThan(0);
    for (const id of rows) {
      expect([pointer(id), past(id)]).toEqual([scoped ? { of: a, since: 0 } : undefined, []]);
      expect([role(who, id), historyStart(who, id)]).toEqual(scoped ? ["viewer", 0] : [null, null]);
    }
  });

  it("a page template with a database in it, a copied database and an archive of one: no access column", async () => {
    const columns = () => sql().prepare("SELECT database_id FROM access_columns").pluck().all();
    const before = columns();
    const databases = () => sql().prepare("SELECT id FROM pages WHERE kind = 'database'").pluck().all() as string[];
    const inside = await item(a);
    const known = new Set(databases());

    const copy = ok(await owner.post(`/api/pages/${items}/duplicate`)).page.id;
    // With the page around it, and with both databases in one copy.
    ok(await owner.post(`/api/pages/${work}/duplicate`));
    const both = await owner.createPage(space, "Both");
    const [lists, tasks] = [await newDatabase("Lists", both), await newDatabase("Tasks", both)];
    const { id } = await relation(tasks, "List", lists);
    setting(id, {}, tasks);
    const list = await add(lists);
    await add(tasks, { values: { [id]: [list] } });
    ok(await owner.post(`/api/pages/${both}/duplicate`));
    ok(await owner.patch(`/api/pages/${both}`, { template: true }));
    ok(await owner.post("/api/pages", { workspaceId: space, title: "From the template", templateId: both }));
    const holder = await owner.createPage(space, "Imported");
    await upload(await exported(tasks), "tasks.zip", holder);
    await upload(await exported(both), "both.zip", holder);

    const copies = databases().filter((one) => !known.has(one) && one !== lists && one !== tasks);
    // Items twice; Lists and Tasks copied, from the template and from the archive; Tasks from its own archive.
    expect(copies.length).toBeGreaterThanOrEqual(2 + 3 * 2 + 1);
    expect(columns().sort()).toEqual([...before, tasks].sort());
    const cells = sql().prepare("SELECT id FROM pages WHERE parent_id = ? AND kind = 'row' AND instr(props, ?)").pluck().all(copy, a) as string[];
    expect(cells.length).toBeGreaterThan(0);
    for (const row of cells) expect(role(who, row)).toBeNull();
    expect(role(who, inside)).toBe("viewer");
    // A copy is a database like any other: its owner may set it there too.
    setting(null, {}, tasks);
  });

  // The ways a cell of an existing row is written. Each takes the item from one project to the other.
  const moved: [name: string, prepare: (row: string) => Promise<() => Promise<unknown>>][] = [
    ["its cell", async (row) => () => move(row, b)],
    [
      "an agent over MCP",
      async (row) => {
        const call = await agent();
        return () => call("update_database_row", { databaseId: items, rowId: row, values: { [link]: [b] } });
      },
    ],
    [
      "a button of its row",
      async (row) => {
        const steps = [{ type: "update_row", values: { [link]: b } }];
        const { id } = await column(items, "Move", "button", { button: { label: "Move", steps } });
        return async () =>
          ok(await owner.post("/api/buttons/run", { now: "2026-11-02T10:00", source: { kind: "column", databaseId: items, rowId: row, propertyId: id } }));
      },
    ],
    [
      "the iPad",
      async (row) => {
        const send = await device();
        return () => send("row.setCells", { id: row, databaseId: items, values: { [link]: [b] } }, link);
      },
    ],
  ];

  it.each(moved)("moved by %s: other readers in the same transaction", async (_name, prepare) => {
    const row = await item(a);
    const theirs = reader({ [b]: "editor" });
    const write = await prepare(row);
    // What the transaction can't keep, it doesn't write either.
    sql().exec("CREATE TEMP TRIGGER no_pointer BEFORE INSERT ON main.row_scopes BEGIN SELECT RAISE(ABORT, 'no pointer'); END");
    await Promise.resolve(write()).catch(() => undefined);
    sql().exec("DROP TRIGGER no_pointer");
    expect([role(who, row), role(theirs, row)]).toEqual(["viewer", null]);
    expect([pointer(row), past(row)]).toEqual([{ of: a, since: 0 }, []]);

    const before = Date.now();
    await (
      await prepare(row)
    )();
    expect([role(who, row), role(theirs, row)]).toEqual([null, "editor"]);
    const { since } = pointer(row)!;
    expect(since).toBeGreaterThanOrEqual(before);
    expect(since).toBeLessThanOrEqual(Date.now());
    expect(past(row)).toEqual([{ of: a, since: 0, until: since }]);
    expect([historyStart(who, row), historyStart(theirs, row)]).toEqual([null, since]);
  });

  it("the other side of the relation, also when a project is made with its items", async () => {
    const row = await item();
    const before = Date.now();
    await setCell(a, { [itemsOf]: [row] }, projects);
    expect(role(who, row)).toBe("viewer");
    expect(historyStart(who, row)).toBeGreaterThanOrEqual(before);
    await setCell(a, { [itemsOf]: [] }, projects);
    expect(role(who, row)).toBeNull();
    const c = await project("Gamma", { [itemsOf]: [row] });
    const theirs = reader({ [c]: "editor" });
    expect(role(theirs, row)).toBe("editor");
    expect(historyStart(theirs, row)).toBeGreaterThan(before);
    // Given to another project while it has one, it goes straight from there to here.
    await setCell(a, { [itemsOf]: [row] }, projects);
    expect([role(who, row), role(theirs, row)]).toEqual(["viewer", null]);
    expect(past(row).at(-1)).toMatchObject({ of: c, until: pointer(row)!.since });
    expect(historyStart(reader({ [a]: "viewer", [c]: "viewer" }), row)).toBe(past(row).at(-1)!.since);
    // Also out of a project that is in the trash, which no longer has it when it comes back.
    await trash(a);
    await setCell(c, { [itemsOf]: [row] }, projects);
    await restore(a);
    expect([role(who, row), role(theirs, row)]).toEqual([null, "editor"]);
    // In two projects at once, as an older version may have left it: nobody's, until it is taken out of one of them.
    rawCell(row, [c, a]);
    expect([role(who, row), role(theirs, row)]).toEqual([null, null]);
    await move(row, a);
    expect([role(who, row), role(theirs, row)]).toEqual(["viewer", null]);
  });

  it("and nothing else: other cells, the text and the trash leave the project and its beginning alone", async () => {
    const row = await item(a);
    const before = pointer(row);
    await setCell(row, { [status]: "Changed" });
    ok(await owner.patch(`/api/databases/${items}/rows/${row}`, { values: { [link]: [a] }, title: "Same project" }));
    ok(await owner.put(`/api/pages/${row}/content`, { markdown: "Text" }));
    await trash(row);
    await restore(row);
    expect([pointer(row), past(row)]).toEqual([before, []]);
  });
});

describe("from when on the past of an item may be seen", () => {
  const between = async () => {
    await vi.waitUntil(
      (
        (from) => () =>
          Date.now() > from
      )(Date.now()),
      { interval: 1 },
    );
    return Date.now();
  };

  it("everything: with a role in the space, a share of the item or of a page above it, or when it was made in the project", async () => {
    const [a, b] = [await project(), await project()];
    const row = await item(b);
    await move(row, a);
    expect(historyStart(ownerId, row)).toBe(0);
    expect(historyStart(reader({ [a]: "viewer", [row]: "viewer" }), row)).toBe(0);
    expect(historyStart(reader({ [a]: "viewer", [items]: "viewer" }), row)).toBe(0);
    expect(historyStart(reader({ [a]: "viewer" }), await item(a))).toBe(0);
  });

  it("from the moment it was moved in, also of the pages below it", async () => {
    const [a, b] = [await project(), await project()];
    const row = await item(b);
    const below = await owner.createPage(space, "Below", row);
    const before = await between();
    await move(row, a);
    const after = Date.now();
    const start = historyStart(reader({ [a]: "viewer" }), row)!;
    expect(start).toBeGreaterThanOrEqual(before);
    expect(start).toBeLessThanOrEqual(after);
    expect(historyStart(reader({ [a]: "viewer" }), below)).toBe(start);
    // It had none before.
    const loose = await item();
    await move(loose, a);
    expect(historyStart(reader({ [a]: "viewer" }), loose)).toBeGreaterThanOrEqual(after);
  });

  it("between projects somebody may all read: from the first of them, unless there was a gap", async () => {
    const [a, b, c, hidden] = [await project(), await project(), await project(), await project()];
    const all = reader({ [a]: "viewer", [b]: "commenter", [c]: "editor" });
    const last = reader({ [c]: "viewer" });
    const row = await item(hidden);
    const times: number[] = [];
    for (const to of [a, b, c]) {
      await between();
      await move(row, to);
      times.push(pointer(row)!.since);
    }
    expect([historyStart(all, row), historyStart(last, row)]).toEqual([times[0], times[2]]);
    expect(times).toEqual([...times].sort((x, y) => x - y));
    // The start follows the shares of now.
    unshare(a, all);
    expect(historyStart(all, row)).toBe(times[1]);
    unshare(b, all);
    expect(historyStart(all, row)).toBe(times[2]);
    share(a, all, "viewer");
    expect(historyStart(all, row)).toBe(times[2]);
    share(b, all, "viewer");
    expect(historyStart(all, row)).toBe(times[0]);

    // A gap: in a project they may not read, or in none, or in two.
    for (const away of [[hidden], [], [a, b]]) {
      rawCell(row, away);
      const before = await between();
      await move(row, c);
      expect(historyStart(all, row)).toBeGreaterThanOrEqual(before);
    }
    // Made in one of them.
    const other = await item(a);
    await move(other, b);
    expect(historyStart(all, other)).toBe(0);
  });

  it("for items that were there: from when the setting was made, or all of it if so chosen", async () => {
    const a = await project();
    const who = reader({ [a]: "viewer" });
    const row = await item(a);
    expect(historyStart(who, row)).toBe(0);
    setting(null);
    expect(historyStart(who, row)).toBeNull();
    const before = await between();
    setting(link);
    expect(historyStart(who, row)).toBeGreaterThanOrEqual(before);
    // Nothing changes when the same column is set again.
    const since = pointer(row);
    setting(link, { earlierHistory: true });
    expect(pointer(row)).toEqual(since);
    setting(null);
    setting(link, { earlierHistory: true });
    expect(historyStart(who, row)).toBe(0);
    // An item made since then is no older for it.
    expect(historyStart(who, await item(a))).toBe(0);
  });

  it("all of it for one item: for the project it is in, not for the next", async () => {
    const [a, b, c] = [await project(), await project(), await project()];
    const row = await item(a);
    await move(row, b);
    run("UPDATE row_scopes SET since = 0 WHERE row_id = ?", row);
    expect([a, b].map((of) => historyStart(reader({ [of]: "viewer" }), row))).toEqual([null, 0]);
    expect(historyStart(reader({ [a]: "viewer", [b]: "viewer" }), row)).toBe(0);
    await move(row, c);
    expect(historyStart(reader({ [c]: "viewer" }), row)).toBeGreaterThan(0);
    expect(historyStart(reader({ [b]: "viewer", [c]: "viewer" }), row)).toBe(0);
  });

  it("and the moments stay in order when several fall in one millisecond, or the clock is set back", async () => {
    const [a, b, hidden] = [await project(), await project(), await project()];
    const both = reader({ [a]: "viewer", [b]: "viewer" });
    const row = await item(hidden);
    app.db.transaction(() => {
      for (let i = 0; i < 40; i++) rawCell(row, [i % 2 ? b : a]);
    });
    expect(past(row)).toHaveLength(40);
    const first = past(row)[1]!.since;
    expect(historyStart(both, row)).toBe(first);
    // Straight away and back: there was a gap, even without a millisecond between.
    app.db.transaction(() => {
      rawCell(row, []);
      rawCell(row, [a]);
    });
    expect(historyStart(both, row)).toBe(pointer(row)!.since);
    app.db.transaction(() => {
      rawCell(row, [hidden]);
      rawCell(row, [a]);
    });
    expect(historyStart(both, row)).toBe(pointer(row)!.since);
    app.db.transaction(() => {
      setting(null);
      setting(link);
    });
    expect(historyStart(both, row)).toBe(pointer(row)!.since);
    // As if it had entered an hour from now.
    const later = Date.now() + 3_600_000;
    run("UPDATE row_scopes SET since = ? WHERE row_id = ?", later, row);
    await move(row, b);
    expect(pointer(row)!.since).toBe(later + 1);
    expect(historyStart(both, row)).toBe(later);
    await move(row);
    await move(row, b);
    expect(historyStart(both, row)).toBe(pointer(row)!.since);
    expect(pointer(row)!.since).toBeGreaterThan(later + 1);
  });
});

describe("setting the access column", () => {
  it("is switched off", async () => {
    const columns = () => sql().prepare("SELECT * FROM access_columns").all();
    const before = columns();
    usePartialDatabases(false);
    try {
      for (const propertyId of [null, link]) expect(() => setting(propertyId)).toThrow(expect.objectContaining({ statusCode: 404 }));
    } finally {
      usePartialDatabases();
    }
    expect(columns()).toEqual(before);
  });

  it("asks for full access to both databases, and an unlocked one", async () => {
    const attempt = (userId: string, propertyId: string | null) => () => app.db.transaction((tx) => setAccessColumn(tx, userId, items, propertyId));
    const refused = expect.objectContaining({ statusCode: 404 });
    setting(null);
    for (const shares of [
      { [items]: "full" },
      { [projects]: "full" },
      { [items]: "full", [projects]: "editor" },
      { [items]: "editor", [projects]: "full" },
    ] as const)
      expect(attempt(reader(shares as Record<string, PageRole>), link)).toThrow(refused);
    const who = reader({ [items]: "full", [projects]: "full" });
    ok(await owner.patch(`/api/pages/${items}`, { locked: true }));
    expect(attempt(who, link)).toThrow(expect.objectContaining({ statusCode: 423 }));
    ok(await owner.patch(`/api/pages/${items}`, { locked: false }));
    attempt(who, link)();
    expect(value("SELECT property_id FROM access_columns WHERE database_id = ?", items)).toBe(link);
    expect(attempt(reader({ [items]: "editor" }), null)).toThrow(refused);
    // Access can be taken away by whoever has the items alone, also while the projects are in the trash.
    await trash(projects);
    attempt(reader({ [items]: "full" }), null)();
    await restore(projects);
    setting(link);
  });

  it("takes a relation with one entry only, of this database to another one of the same space, and one of them", async () => {
    const notes = await newDatabase("Notes", work);
    const [self, text] = [(await relation(items, "Related", items)).id, (await column(items, "Text", "text")).id];
    const several = (await column(items, "Several", "relation", { databaseId: projects })).id;
    const foreign = (await relation(notes, "Project", projects)).id;
    const elsewhere = ok(await owner.post("/api/workspaces", { name: "Another" })).workspace.id;
    const away = (await relation(items, "Away", await newDatabase("Away", null, elsewhere))).id;
    for (const wrong of [self, text, several, foreign, away, "missing"])
      expect(() => setting(wrong), wrong).toThrow(expect.objectContaining({ statusCode: 404 }));
    expect(value("SELECT property_id FROM access_columns WHERE database_id = ?", items)).toBe(link);

    const [a, n] = [await project(), await add(notes)];
    const second = (await relation(items, "Notes", notes)).id;
    const row = await add(items, { values: { [link]: [a], [second]: [n] } });
    const [ofProject, ofNote] = [reader({ [a]: "viewer" }), reader({ [n]: "viewer" })];
    expect([role(ofProject, row), role(ofNote, row)]).toEqual(["viewer", null]);
    setting(second);
    expect([role(ofProject, row), role(ofNote, row)]).toEqual([null, "viewer"]);
    setting(link);
    expect([role(ofProject, row), role(ofNote, row)]).toEqual(["viewer", null]);
    // Never by a change in place, whoever writes it.
    expect(() => run("UPDATE access_columns SET property_id = ?", second)).toThrow(/remove the access column/);
    // Nothing follows a change of the column itself, so there must be none: a relation keeps its type and its database.
    const change = (body: object) => owner.patch(`/api/databases/${items}/properties/${link}`, body);
    ok(await change({ type: "text" }), 400);
    ok(await change({ config: { databaseId: notes } }));
    const { properties } = ok(await owner.get(`/api/databases/${items}/properties`));
    expect(properties.find((p: any) => p.id === link)).toMatchObject({ type: "relation", config: { databaseId: projects } });
    expect([role(ofProject, row), role(ofNote, row)]).toEqual(["viewer", null]);
  });
});

describe("every place that asks who can read", () => {
  let a: string;
  let inside: string;
  let hidden: string;
  let below: string;
  let who: ReturnType<typeof person>;
  beforeAll(async () => {
    a = await project("Shared");
    inside = await add(items, { title: "Heliotrope inside", values: { [link]: [a] } });
    hidden = await add(items, { title: "Heliotrope hidden", values: { [link]: [await project("Hidden")] } });
    below = await owner.createPage(space, "Heliotrope below", inside);
    for (const id of [inside, hidden, below]) ok(await owner.put(`/api/pages/${id}/content`, { markdown: "Verbena" }));
    who = person();
    share(a, who.id, "commenter");
  });

  it("a page with the path above it, which begins at the item", async () => {
    const { page } = ok(await who.browser.get(`/api/pages/${below}`));
    expect(page).toMatchObject({ role: "commenter", parentId: inside, breadcrumb: [{ id: inside }] });
    const { page: top } = ok(await who.browser.get(`/api/pages/${inside}`));
    expect(top.breadcrumb).toEqual([]);
    const missing = ok(await who.browser.get("/api/pages/missing"), 404);
    for (const id of [hidden, items, projects, work]) expect(ok(await who.browser.get(`/api/pages/${id}`), 404)).toEqual(missing);
  });

  it("search", async () => {
    for (const q of ["Heliotrope", "Verbena"]) {
      const { results } = ok(await who.browser.get(`/api/search?q=${q}`));
      expect(results.map((hit: { id: string }) => hit.id).sort(), q).toEqual([inside, below].sort());
    }
  });

  it("live updates", async () => {
    const got: string[] = [];
    const response = { write: (chunk: string) => got.push(chunk) > 0, end() {}, destroy() {} } as unknown as ServerResponse;
    app.liveEvents.connect(who.id, response);
    const told = async (id: string) => {
      app.liveEvents.flush();
      got.length = 0;
      ok(await owner.post(`/api/pages/${id}/comments`, { body: "Hello" }));
      app.liveEvents.flush();
      return got.filter((chunk) => chunk.includes('"comments"') && chunk.includes(id)).length;
    };
    expect([await told(inside), await told(below), await told(hidden)]).toEqual([1, 1, 0]);
    // A new order of the pages in an item. Items of one database have different readers: each is checked, also in one batch.
    const elsewhere = await owner.createPage(space, "Elsewhere", hidden);
    const reordered = (...ids: string[]) => {
      app.liveEvents.flush();
      got.length = 0;
      for (const id of ids) run("UPDATE pages SET position = position || '0' WHERE id = ?", id);
      app.liveEvents.flush();
      return got.filter((chunk) => chunk.includes('"pages"')).length;
    };
    expect([reordered(elsewhere), reordered(below), reordered(elsewhere, below)]).toEqual([0, 1, 1]);
  });

  it("the iPad's documents, editing sessions, revisions, badge and stream", async () => {
    const anon = new Client(app);
    const { access_token } = await signInDevice(anon, who.browser);
    const { principal } = deviceCredential(app.db, access_token);
    const { watermark } = ok(await anon.request("GET", "/api/mobile/v1/catalog/snapshot", undefined, bearer(access_token)));
    const documents: number[] = [];
    for (const id of [inside, below, hidden, "missing"])
      documents.push((await anon.request("GET", `/api/mobile/v1/documents/snapshot?id=${id}`, undefined, bearer(access_token))).statusCode);
    expect(documents).toEqual([200, 200, 404, 404]);

    const access = createMobileCollabAccess(app.db);
    const joins = (id: string) => {
      const connection = access.open({ close() {}, send() {}, once() {}, terminate() {}, readyState: 1 } as never, "192.0.2.1")!;
      const bytes = encoding.createEncoder();
      encoding.writeVarString(bytes, id);
      encoding.writeVarUint(bytes, MessageType.Auth);
      encoding.writeVarUint(bytes, 0);
      encoding.writeVarString(bytes, `${access_token}.${watermark.incarnation}.${randomBytes(16).toString("hex")}`);
      const joined = connection.receives(encoding.toUint8Array(bytes));
      connection.release();
      return joined;
    };
    expect([joins(inside), joins(below), joins(hidden), joins("missing")]).toEqual([true, true, false, false]);

    const revisions = catalogRevisionReader(app.db, "secret");
    expect(revisions.bulk(principal!, watermark.incarnation, [inside, hidden], false)).toEqual([]);
    run("UPDATE page_permissions SET role = 'editor' WHERE page_id = ? AND user_id = ?", a, who.id);
    expect(revisions.bulk(principal!, watermark.incarnation, [inside, below, hidden], false).map(({ id }) => id)).toEqual([inside, below]);

    const now = Date.now();
    for (const [at, id] of [inside, below, hidden].entries())
      run(
        "INSERT INTO reminders (id, page_id, mention_id, user_id, date, remind_at, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)",
        randomUUID(),
        id,
        "date",
        who.id,
        "2026-11-15",
        now - 1000 - at,
        now,
      );
    expect(personalReminderBadge(app.db)(principal!, now, "stamp")).toBe(2);

    const relevance = catalogRelevance(sql());
    const clock = () => String(value("SELECT coalesce(max(seq), 0) FROM mobile_catalog_changes"));
    const concerns = async (id: string) => {
      const since = clock();
      ok(await owner.patch(`/api/pages/${id}`, { title: `Renamed ${randomUUID()}` }));
      return !!relevance(principal!, since, clock(), 0);
    };
    expect([await concerns(below), await concerns(hidden)]).toEqual([true, false]);
  });
});

/** A small generator of numbers (mulberry32), so that a failure can be repeated. */
function random(seed: number) {
  let state = seed;
  return (below: number) => {
    state = (state + 0x6d2b79f5) | 0;
    let mixed = Math.imul(state ^ (state >>> 15), state | 1);
    mixed ^= mixed + Math.imul(mixed ^ (mixed >>> 7), mixed | 61);
    return Math.floor((((mixed ^ (mixed >>> 14)) >>> 0) / 2 ** 32) * below);
  };
}

describe("the rules, against a second account of them", () => {
  // Any statement in any order, and after each one the rules of the design worked out here from the plain tables.
  it.each([1, 2, 3, 4])(
    "holds whatever is written, corpus %i",
    (seed) => {
      const db = openDb(":memory:");
      const client = db.$client;
      const below = random(seed);
      const pick = <T>(list: readonly T[]) => list[below(list.length)]!;
      const kept = new Map<string, Database.Statement>();
      const prepare = (text: string) => kept.get(text) ?? kept.set(text, client.prepare(text)).get(text)!;
      const exec = (text: string, ...values: unknown[]) => prepare(text).run(...values);
      const users = ["u0", "u1", "u2", "u3"];
      const targets = ["p0", "p1", "p2", "q0", "gone"];
      const rows = Array.from({ length: 6 }, (_, i) => `i${i}`);
      let made = rows.length;
      let moves = 0;
      let through = 0;
      const roles = ["viewer", "commenter", "editor", "full"] as const;
      for (const id of users) exec("INSERT INTO users (id, name, email, password_hash) VALUES (?, ?, ?, 'x')", id, id, `${id}@example.test`);
      exec("INSERT INTO groups (id, name) VALUES ('g', 'G')");
      for (const id of ["w", "x"]) exec("INSERT INTO workspaces (id, name, kind) VALUES (?, ?, 'shared')", id, id);
      const page = (id: string, parentId: string | null, kind: string, props = "{}") =>
        exec("INSERT INTO pages (id, workspace_id, parent_id, kind, title, props) VALUES (?, 'w', ?, ?, ?, ?)", id, parentId, kind, id, props);
      page("above", null, "page");
      for (const [id, parentId] of [
        ["P", "above"],
        ["Q", "above"],
        ["I", null],
        ["J", null],
      ] as const)
        page(id, parentId, "database");
      for (const id of targets.slice(0, 4)) page(id, id[0]!.toUpperCase(), "row");
      for (const [id, target] of [
        ["c", "P"],
        ["d", "Q"],
      ] as const)
        exec(
          "INSERT INTO database_properties (id, database_id, name, type, config) VALUES (?, 'I', ?, 'relation', ?)",
          id,
          id,
          JSON.stringify({ databaseId: target }),
        );
      const cell = () =>
        pick([...["p0", "p1", "p2", "p0", "p1", "p2", "p0"].map((id) => [id]), [pick(targets)], [], [pick(targets), pick(targets)], null, pick(targets)]);
      const cells = () => JSON.stringify({ c: cell(), d: cell(), other: below(9) });
      for (const id of rows) page(id, "I", "row", cells());

      // The stays of each row: [project, whether it came straight from the one before]. Since the beginning: `made`.
      type Stays = { of: string; straight: boolean; made: boolean }[];
      const stays = new Map<string, Stays>();
      const now = new Map<string, string | null>();
      const setting = () =>
        prepare("SELECT property_id AS id, scope_database_id AS target FROM access_columns WHERE database_id = 'I'").get() as
          { id: string; target: string } | undefined;
      const pages = () =>
        new Map(
          (prepare("SELECT id, workspace_id AS space, parent_id AS parent, kind, template, deleted_at AS deleted, props FROM pages").all() as any[]).map(
            (row) => [row.id as string, row],
          ),
        );
      const projectOf = (row: any, column = setting()) => {
        if (!row || !column || row.kind !== "row" || row.parent !== "I") return null;
        const value = JSON.parse(row.props ?? "{}")?.[column.id];
        return Array.isArray(value) && value.length === 1 && typeof value[0] === "string" ? (value[0] as string) : null;
      };
      const record = (fresh: string | null = null, restarted = false) => {
        const all = pages();
        for (const id of rows) {
          const [before, project] = [now.get(id) ?? null, projectOf(all.get(id))];
          if (project === before && !(restarted && project)) continue;
          moves++;
          if (project) stays.set(id, [...(stays.get(id) ?? []), { of: project, straight: before !== null && !restarted, made: fresh === id }]);
          now.set(id, project);
        }
      };

      const actions: (() => void)[] = [
        ...Array.from({ length: 5 }, () => () => {
          exec("UPDATE pages SET props = ? WHERE id = ?", cells(), pick(rows));
          record();
        }),
        () => {
          // One goes for good, another is made: an id is never used twice.
          const id = `i${++made}`;
          const at = below(rows.length);
          exec("DELETE FROM pages WHERE id = ?", rows[at]);
          rows[at] = id;
          page(id, pick(["I", "I", "I", "J"]), "row", cells());
          record(id);
        },
        () => {
          exec("UPDATE pages SET parent_id = ? WHERE id = ?", pick(["I", "I", "J"]), pick(rows));
          record();
        },
        () => {
          exec("UPDATE pages SET parent_id = ?, props = ?, kind = ? WHERE id = ?", pick(["I", "I", "J"]), cells(), pick(["row", "row", "page"]), pick(rows));
          record();
        },
        () => void exec("UPDATE pages SET template = 1 - template WHERE id = ?", pick([...rows, "p0", "q0"])),
        () =>
          void exec("UPDATE pages SET deleted_at = CASE WHEN deleted_at IS NULL THEN 1 END WHERE id = ?", pick([...rows, "p0", "p1", "P", "Q", "above", "I"])),
        () => void exec("UPDATE pages SET parent_id = ? WHERE id = ?", pick(["P", "Q"]), pick(["p2", "q0"])),
        () => void exec("UPDATE pages SET workspace_id = ? WHERE id = ?", pick(["w", "w", "x"]), pick(["p0", "p1", ...rows])),
        () => {
          const id = pick([null, "c", "c", "d"]);
          const before = setting()?.id ?? null;
          exec("DELETE FROM access_columns");
          if (id) exec("INSERT INTO access_columns VALUES ('I', ?, ?)", id, id === "c" ? "P" : "Q");
          if (before) for (const row of rows) now.set(row, null);
          record(null, true);
        },
        () => {
          const [pageId, userId] = [pick([...targets.slice(0, 4), pick(rows), "P", "above"]), pick(users)];
          exec("DELETE FROM page_permissions WHERE page_id = ? AND user_id = ?", pageId, userId);
          if (below(3)) exec("INSERT INTO page_permissions (page_id, user_id, role) VALUES (?, ?, ?)", pageId, userId, pick(roles));
        },
        () => {
          exec("DELETE FROM group_members");
          exec("DELETE FROM page_group_permissions");
          exec("INSERT INTO group_members (group_id, user_id) VALUES ('g', ?)", pick(users));
          exec("INSERT INTO page_group_permissions (page_id, group_id, role) VALUES (?, 'g', ?)", pick(targets.slice(0, 4)), pick(roles));
        },
      ];

      /** All in place, with an access column and shares of every project: from there, one thing or another goes wrong. */
      const mend = () => {
        exec("UPDATE pages SET deleted_at = NULL, workspace_id = 'w'");
        for (const id of rows) exec("UPDATE pages SET kind = 'row' WHERE id = ?", id);
        record();
        for (const id of targets.slice(0, 4)) {
          exec("UPDATE pages SET template = 0, parent_id = ? WHERE id = ?", id[0]!.toUpperCase(), id);
          exec("DELETE FROM page_permissions WHERE page_id = ?", id);
          for (const userId of users) if (below(3)) exec("INSERT INTO page_permissions (page_id, user_id, role) VALUES (?, ?, ?)", id, userId, pick(roles));
        }
        if (!setting()) {
          exec("INSERT INTO access_columns VALUES ('I', 'c', 'P')");
          record(null, true);
        }
      };
      actions.push(mend, mend);

      const rank = (one: PageRole | null) => (one ? roles.indexOf(one) : -1);
      const best = (list: (PageRole | null)[]) => list.reduce((a, b) => (rank(b) > rank(a) ? b : a), null);
      const check = () => {
        const all = pages();
        const given = prepare(
          "SELECT user_id AS userId, page_id AS pageId, role FROM page_permissions UNION ALL SELECT m.user_id, p.page_id, p.role FROM page_group_permissions p JOIN group_members m ON m.group_id = p.group_id",
        ).all() as { userId: string; pageId: string; role: PageRole }[];
        const shared = (userId: string, pageId: string) => best(given.filter((one) => one.userId === userId && one.pageId === pageId).map((one) => one.role));
        const trashed = (id: string | null): boolean => id !== null && all.has(id) && (all.get(id).deleted !== null || trashed(all.get(id).parent));
        const batch = pageRolesForReaders(db, users, rows);
        const column = setting();
        for (const id of rows) {
          const row = all.get(id);
          const project = projectOf(row, column);
          const target = project ? all.get(project) : undefined;
          const counts =
            target && target.kind === "row" && !target.template && target.parent === column!.target && target.space === row.space && !trashed(project);
          for (const userId of users) {
            const own = row ? best([id, row.parent].map((one) => shared(userId, one))) : null;
            const ofProject = counts ? shared(userId, project!) : null;
            const byColumn = ofProject && row.template ? "viewer" : ofProject === "full" ? "editor" : ofProject;
            const expected = !row || trashed(id) ? null : best([own, byColumn]);
            if (expected && !own) through++;
            expect(getPageRole(db, userId, id), `${userId} on ${id}`).toBe(expected);
            expect(batch(userId, id), `${userId} on ${id}, in a batch`).toBe(expected);
          }
          // The stored stays are the recorded ones, and touch exactly where the row went straight from one to the other.
          const stored = prepare(
            "SELECT scope_row_id AS of, since, until FROM row_scope_past WHERE row_id = @id UNION ALL SELECT scope_row_id, since, 9e15 FROM row_scopes WHERE row_id = @id ORDER BY until",
          ).all({ id }) as Required<Stay>[];
          expect(stored.map(({ of, since }, i) => ({ of, straight: i > 0 && since === stored[i - 1]!.until, made: since === 0 }))).toEqual(stays.get(id) ?? []);
        }
        expectSettled(client);
      };

      mend();
      for (let step = 0; step < 120; step++) {
        pick(actions)();
        check();
      }
      // It did come to pass: moves, and access through the column alone.
      expect(moves).toBeGreaterThan(20);
      expect(through).toBeGreaterThan(100);
      client.close();
    },
    30_000,
  );
});

describe("the triggers that keep the pointers", () => {
  let dir: string;
  let file: string;
  let db: Db | undefined;
  const warnings = vi.spyOn(console, "warn");
  const open = () => {
    warnings.mockReset();
    return (db = openDb(file));
  };
  const close = () => {
    db?.$client.close();
    db = undefined;
  };
  /** One change to the stored file by something that knows nothing of them. */
  const tamper = (text: string) => {
    close();
    const raw = new Database(file);
    raw.exec(text);
    raw.close();
  };
  const accessOf = (id: string) => ["ea", "eb"].map((userId) => getPageRole(db!, userId, id));
  const sinceOf = (id: string) => db!.$client.prepare("SELECT since FROM row_scopes WHERE row_id = ?").pluck().get(id) as number | undefined;
  const pastOf = (id: string) => db!.$client.prepare("SELECT count(*) FROM row_scope_past WHERE row_id = ?").pluck().get(id);

  beforeAll(() => {
    dir = makeTestTempDir("nibloft-row-scopes-");
    file = path.join(dir, "nibloft.db");
    open().$client.exec(`
      INSERT INTO users (id, name, email, password_hash) VALUES ('ea', 'Ea', 'ea@example.test', 'x'), ('eb', 'Eb', 'eb@example.test', 'x');
      INSERT INTO workspaces (id, name, kind) VALUES ('space', 'Space', 'shared');
      INSERT INTO pages (id, workspace_id, parent_id, kind, title) VALUES
        ('projects', 'space', NULL, 'database', 'Projects'), ('items', 'space', NULL, 'database', 'Items'),
        ('a', 'space', 'projects', 'row', 'A'), ('b', 'space', 'projects', 'row', 'B');
      INSERT INTO database_properties (id, database_id, name, type, config) VALUES ('link', 'items', 'Project', 'relation', '{"databaseId":"projects"}');
      INSERT INTO page_permissions (page_id, user_id, role) VALUES ('a', 'ea', 'editor'), ('b', 'eb', 'editor');
      INSERT INTO access_columns VALUES ('items', 'link', 'projects');
      INSERT INTO pages (id, workspace_id, parent_id, kind, title, props) VALUES
        ('moved', 'space', 'items', 'row', 'Moved', '{"link":["b"]}'), ('kept', 'space', 'items', 'row', 'Kept', '{"link":["a"]}'), ('loose', 'space', 'items', 'row', 'Loose', '{}');
      UPDATE pages SET props = '{"link":["a"]}' WHERE id = 'moved';
    `);
  });
  afterAll(() => {
    close();
    removeTestTempDirSync(dir);
    warnings.mockRestore();
  });

  it("are after all migrations the ones the server compares with", () => {
    const stored = sql().prepare("SELECT name, sql FROM sqlite_schema WHERE type = 'trigger' AND name LIKE 'row_scope_%' ORDER BY name").all();
    expect(stored).toEqual(
      Object.entries(rowScopeTriggers)
        .map(([name, text]) => ({ name, sql: text }))
        .sort((x, y) => (x.name < y.name ? -1 : 1)),
    );
    expect(stored).toHaveLength(6);
  });

  it("are not touched, nor anything else, by a start at which all is well", () => {
    close();
    const { $client } = open();
    expect(accessOf("moved")).toEqual(["editor", null]);
    const changes = $client.prepare("SELECT total_changes()").pluck().get();
    checkRowScopes($client);
    expect($client.prepare("SELECT total_changes()").pluck().get()).toBe(changes);
    expect(warnings).not.toHaveBeenCalled();
  });

  it.each(Object.keys(rowScopeTriggers))("%s: put back when it is gone or altered", (name) => {
    for (const change of [`DROP TRIGGER ${name}`, `DROP TRIGGER ${name}; CREATE TRIGGER ${name} AFTER INSERT ON access_columns BEGIN SELECT 1; END`]) {
      tamper(change);
      open();
      expect(warnings.mock.calls.flat()).toEqual([expect.stringMatching(new RegExp(`Triggers put back: ${name}\\. Rows corrected: 0\\.`))]);
      expect(db!.$client.prepare("SELECT sql FROM sqlite_schema WHERE name = ?").pluck().get(name)).toBe(rowScopeTriggers[name]);
      expect([accessOf("moved"), pastOf("moved")]).toEqual([["editor", null], 1]);
      close();
      open();
      expect(warnings).not.toHaveBeenCalled();
    }
  });

  it("and what changed without them is put right, with a past that begins now", () => {
    const kept = sinceOf("kept");
    tamper(`
      DROP TRIGGER row_scope_pages_insert; DROP TRIGGER row_scope_pages_update;
      UPDATE pages SET props = '{"link":["b"]}' WHERE id = 'moved';
      UPDATE pages SET props = '{"link":["a"]}' WHERE id = 'loose';
      INSERT INTO pages (id, workspace_id, parent_id, kind, title, props) VALUES ('made', 'space', 'items', 'row', 'Made', '{"link":["a"]}');
      INSERT INTO pages (id, workspace_id, parent_id, kind, title, props) VALUES ('out', 'space', 'items', 'row', 'Out', '{"link":["a"]}');
      INSERT INTO row_scopes VALUES ('out', 'items', 'b', 'projects', 0);
    `);
    const before = Date.now();
    open();
    expect(warnings.mock.calls.flat()).toEqual([expect.stringContaining("row_scope_pages_insert, row_scope_pages_update. Rows corrected: 4.")]);
    expect(["moved", "loose", "made", "out", "kept"].map(accessOf)).toEqual([
      [null, "editor"],
      ["editor", null],
      ["editor", null],
      ["editor", null],
      ["editor", null],
    ]);
    for (const id of ["moved", "loose", "made", "out"]) {
      expect(sinceOf(id)).toBeGreaterThanOrEqual(before);
      expect(pastOf(id)).toBe(0);
    }
    expect(sinceOf("kept")).toBe(kept);
    expectSettled(db!.$client);

    // A pointer left standing after the setting was removed.
    tamper("DROP TRIGGER row_scope_column_delete; DELETE FROM access_columns;");
    open();
    expect(["moved", "kept"].map(accessOf)).toEqual([
      [null, null],
      [null, null],
    ]);
    expect(db!.$client.prepare("SELECT count(*) FROM row_scopes").pluck().get()).toBe(0);
  });
});
