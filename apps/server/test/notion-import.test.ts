import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { tIn, type DatabaseData, type DatabaseProperty } from "@nibloft/shared";
import { CHANGE_SOURCES, ROW_CHANGE_KINDS } from "@nibloft/shared/row-events";
import { and, eq, isNull, ne } from "drizzle-orm";
import {
  attachments,
  customIcons,
  databaseProperties,
  databaseViews,
  externalLinks,
  notionLinks,
  notionPropertyLinks,
  pages,
  storageAllocations,
  storageCounters,
  storageMemberCounters,
  teamMembers,
  teams,
  workspaceMembers,
  workspaceOwnership,
} from "../src/db/schema.js";
import { storageReservations } from "../src/db/storage-schema.js";
import { LINK_DEFAULTS, writeContent, type ProseMirrorNode } from "../src/collab.js";
import { buildApp } from "../src/app.js";
import { openDb } from "../src/db/index.js";
import { fileStore, uploadsDir } from "../src/files.js";
import { NotionClient } from "../src/notion/api.js";
import { prepareBackupDatabase } from "../src/backup-database.js";
import { patchPolicy, type PolicyScope } from "../src/policy.js";
import { iconsDir } from "../src/routes/icons.js";
import { readMemberStorage } from "../src/storage-allocations.js";
import { recountStorage, storageUsage } from "../src/storage-quota.js";
import { makeTestTempDir, removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { fakeNotion, IDS, NOTION_FILE_ORIGIN } from "./notion-fake.js";

// Longer limits: this file is known to stop at the usual ones when several test suites run on the machine at once.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

let app: FastifyInstance;
let boris: Client;
let notion: ReturnType<typeof fakeNotion>;
let ws = "";

async function start() {
  notion = fakeNotion();
  const base = await notion.start();
  // Keep the real download and redirect policy while serving the allowlisted host locally.
  const request = (url: URL, options: https.RequestOptions, callback: (response: http.IncomingMessage) => void) => {
    if (url.origin !== NOTION_FILE_ORIGIN) throw new Error(`Unexpected file request to ${url.origin}`);
    return http.request(new URL(url.pathname + url.search, base), { method: options.method, headers: options.headers }, callback);
  };
  vi.spyOn(https, "request").mockImplementation(request as typeof https.request);
  app = await makeApp(undefined, { NOTION_API_URL: base, NOTION_REQUEST_INTERVAL: "0" });
  boris = await setupAdmin(app);
  ws = await boris.personalWorkspace();
  // The app looks for files to read once it knows its tools, which takes a while on a busy machine. The files these tests
  // add have no bytes, so finding them then would mark them as failed in the middle of a test.
  await app.extractor.drain();
}
async function stop() {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  await app.close();
  await notion.stop();
}
beforeEach(start);
afterEach(stop);

it("leaves files without bytes alone, however long the app takes to know its tools", async () => {
  await stop();
  const tools = makeTestTempDir("slow-document-tools-");
  try {
    for (const tool of ["pdftotext", "pdfinfo", "pdftoppm", "tesseract"]) fs.writeFileSync(path.join(tools, tool), "#!/bin/sh\nsleep 0.2\nexit 1\n", { mode: 0o755 });
    vi.stubEnv("PATH", `${tools}${path.delimiter}${process.env.PATH}`);
    await start();
    const pageId = await boris.createPage(ws, "Page");
    app.db.insert(attachments).values({ id: "no-bytes", pageId, filename: "f.txt", mimeType: "text/plain", size: 1, createdBy: await boris.id() }).run();
    await new Promise((resolve) => setTimeout(resolve, 1500));
    expect(app.db.select().from(attachments).where(eq(attachments.id, "no-bytes")).get()?.textStatus).toBe("pending");
  } finally {
    removeTestTempDirSync(tools);
  }
});

async function runImport(body: Record<string, unknown> = { token: "secret_good_token" }, expected = "done", who = boris, watcher = who) {
  const res = await who.post("/api/import/notion", { workspaceId: ws, ...body });
  expect(res.statusCode, res.body).toBe(200);
  for (let i = 0; i < 200; i++) {
    const status = (await watcher.get(`/api/import/notion?workspaceId=${ws}`)).json();
    if (status.job.status !== "running") {
      if (expected === "done") expect(status.job.error).toBeNull();
      expect(status.job.status).toBe(expected);
      return status;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("import never finished");
}

type TreePage = { id: string; title: string; parentId: string | null; kind: string };
const tree = async (): Promise<TreePage[]> => (await boris.get(`/api/workspaces/${ws}/pages`)).json().pages;
const content = (id: string) => app.db.select({ c: pages.contentJson }).from(pages).where(eq(pages.id, id)).get()!.c as ProseMirrorNode;
const types = (n: ProseMirrorNode): string[] => [n.type, ...(n.content ?? []).flatMap(types)];
const getDb = async (id: string): Promise<DatabaseData> => (await boris.get(`/api/databases/${id}`)).json().database;
const prop = (d: DatabaseData, name: string) => d.properties.find((p) => p.name === name) as DatabaseProperty;
const instance = { kind: "instance" } as const;
const fixtureImageBytes = 12;
const storageError = { errorCode: "storage_limit", error: tIn("fr", "policy.storageLimit") };
const expectUsed = (scope: PolicyScope, usedBytes: number) => expect(storageUsage(app.db, scope)).toEqual({ usedBytes, reservedBytes: 0 });
const getPage = (title: string) => app.db.select().from(pages).where(eq(pages.title, title)).get()!;

describe("Notion import", () => {
  it("charges imported icons to their uploader and the instance, and reuses published assets after rejection", async () => {
    ws = (await boris.post("/api/workspaces", { name: "Shared import" })).json().workspace.id;
    const alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.test", password: "fixture-password" });
    const uploader = { kind: "account", id: await alice.id() } as const;
    const owner = { kind: "account", id: await boris.id() } as const;
    expect((await boris.put(`/api/workspaces/${ws}/members`, { userId: uploader.id, role: "editor" })).statusCode).toBe(200);
    const boundary = "import-icon-fixture";
    const upload = await alice.post(
      "/api/icons",
      Buffer.concat([
        Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="existing.gif"\r\nContent-Type: image/gif\r\n\r\n`),
        Buffer.from("GIF89a000000"),
        Buffer.from(`\r\n--${boundary}--\r\n`),
      ]),
      { "content-type": `multipart/form-data; boundary=${boundary}` },
    );
    expect(upload.statusCode, upload.body).toBe(200);
    const existing = app.db.select().from(customIcons).get()!;
    const bytes = fixtureImageBytes;
    patchPolicy(app.db, uploader, 0, { limits: { storageBytes: bytes } });
    patchPolicy(app.db, owner, 0, { limits: { storageBytes: bytes * 2 } });
    patchPolicy(app.db, instance, 0, { limits: { storageBytes: bytes * 3 } });
    notion.setNotesIcon(`${NOTION_FILE_ORIGIN}/files/pic.png?notes=1`);

    const rejected = await runImport(undefined, "failed", alice);
    expect(rejected).toMatchObject({ lastImportAt: null, job: storageError });
    expect(getPage("Notes").icon).toBeNull();
    expect(getPage("Projects").icon).toBeNull();
    expect(app.db.select().from(customIcons).all()).toEqual([existing]);
    expect(fs.readdirSync(iconsDir(app.config.dataDir))).toEqual([existing.file]);
    const cover = getPage("Home").cover!;
    expect((await alice.get(cover)).rawPayload).toHaveLength(bytes);
    expectUsed(uploader, bytes);
    expectUsed(owner, bytes);
    expectUsed(instance, bytes * 2);

    patchPolicy(app.db, uploader, 1, { limits: { storageBytes: bytes * 2 } });
    const ceiling = await runImport({}, "failed", alice);
    expect(ceiling.job).toMatchObject(storageError);
    expect(ceiling.job.report.files).toBe(0);
    const icon = app.db.select().from(customIcons).where(eq(customIcons.name, "Notes")).get()!;
    expect(icon).toMatchObject({ createdBy: uploader.id, bytes });
    expect(getPage("Notes").icon).toBe(`icon:${icon.id}`);
    expect(getPage("Projects").icon).toBe(`icon:${icon.id}`);
    expect((await alice.get(`/api/icons/${icon.id}/image`)).rawPayload).toHaveLength(bytes);
    expect(app.db.select().from(attachments).all()).toHaveLength(1);
    expectUsed(uploader, bytes * 2);
    expectUsed(owner, bytes);
    expectUsed(instance, bytes * 3);

    patchPolicy(app.db, instance, 1, { limits: { storageBytes: bytes * 4 } });
    expect((await runImport({}, "done", alice)).job.report.files).toBe(1);
    expect(getPage("Home").cover).toBe(cover);
    expect((await runImport({ refresh: true }, "done", alice)).job.report.files).toBe(0);
    expect(getPage("Home").cover).toBe(cover);
    expect(getPage("Projects").icon).toBe(`icon:${icon.id}`);
    expect(app.db.select().from(attachments).all()).toHaveLength(2);
    expect(app.db.select().from(customIcons).all()).toHaveLength(2);
    expectUsed(uploader, bytes * 2);
    expectUsed(owner, bytes * 2);
    expectUsed(instance, bytes * 4);
  });

  it("reserves files against an imported page's current space when the page moved after a rejection", async () => {
    const personal = ws;
    ws = (await boris.post("/api/workspaces", { name: "Team import" })).json().workspace.id;
    const team = { kind: "team", id: "import-team" } as const;
    const account = { kind: "account", id: await boris.id() } as const;
    app.db.insert(teams).values({ id: team.id, name: "Import team" }).run();
    app.db
      .insert(workspaceOwnership)
      .values({ workspaceId: ws, teamId: team.id })
      .onConflictDoUpdate({ target: workspaceOwnership.workspaceId, set: { teamId: team.id, accountId: null } })
      .run();
    patchPolicy(app.db, team, 0, { limits: { storageBytes: 0 } });
    expect((await runImport(undefined, "failed")).job).toMatchObject(storageError);
    const home = getPage("Home");
    const moved = await boris.post(`/api/pages/${home.id}/move`, { workspaceId: personal, parentId: null });
    expect(moved.statusCode, moved.body).toBe(200);
    const repaired = await runImport({});
    expect(repaired.job.report.files).toBe(2);
    expect(getPage("Home")).toMatchObject({ id: home.id, workspaceId: personal, cover: expect.stringMatching(/^\/api\/attachments\//) });
    expectUsed(team, 0);
    expectUsed(account, fixtureImageBytes * 3);
    expectUsed(instance, fixtureImageBytes * 3);
  });

  it("keeps a published icon if a refresh exceeds quota and resumes the refresh on an ordinary retry", async () => {
    notion.setNotesIcon(`${NOTION_FILE_ORIGIN}/files/pic.png`);
    const initial = await runImport();
    const oldIcon = getPage("Notes").icon;
    expect(oldIcon).toMatch(/^icon:/);
    patchPolicy(app.db, instance, 0, { limits: { storageBytes: fixtureImageBytes * 3 } });
    notion.setNotesIcon(`${NOTION_FILE_ORIGIN}/files/pic.png?replacement=1`);

    expect(await runImport({ refresh: true }, "failed")).toMatchObject({ lastImportAt: initial.lastImportAt, job: storageError });
    expect(getPage("Notes").icon).toBe(oldIcon);
    expect(fs.readdirSync(iconsDir(app.config.dataDir))).toHaveLength(1);
    expectUsed(instance, fixtureImageBytes * 3);

    patchPolicy(app.db, instance, 1, { limits: { storageBytes: fixtureImageBytes * 4 } });
    await runImport({});
    expect(getPage("Notes").icon).toMatch(/^icon:/);
    expect(getPage("Notes").icon).not.toBe(oldIcon);
    expect(getPage("Projects").icon).toBe(oldIcon);
    expectUsed(instance, fixtureImageBytes * 4);
  });

  it("skips an icon when the file host redirects to a local address", async () => {
    notion.setNotesIcon(`${NOTION_FILE_ORIGIN}/files/redirect.png`);
    const { job } = await runImport();
    expect(notion.fileRequests).toContain("/files/redirect.png");
    expect(notion.fileRequests).not.toContain("/files/local.png");
    expect(job.report.details.icon).toEqual([expect.objectContaining({ where: "Notes", info: "redirect.png" })]);
  });

  it.each(["https://example.amazonaws.com/i.png", "https://s3.us-west-2.amazonaws.com/example/i.png"])(
    "skips an icon from an unrecognized S3 destination (%s)",
    async (url) => {
      notion.setNotesIcon(url);
      const { job } = await runImport();
      expect(vi.mocked(https.request).mock.calls.map(([url]) => url)).not.toContainEqual(new URL(url));
      expect(job.report.details.icon).toEqual([expect.objectContaining({ where: "Notes", info: "i.png" })]);
    },
  );

  it("imports pages, databases, rows and content", async () => {
    const status = await runImport();
    expect(status.connected).toBe(true);
    const report = status.job.report;
    expect(report).toMatchObject({ pages: 2, databases: 3, rows: 3, files: 2 });
    expect(Object.keys(report.notes)).toEqual(expect.arrayContaining(["table_of_contents"]));
    expect(Object.keys(report.notes)).not.toEqual(expect.arrayContaining(["toggle"]));
    expect(report.formulas).toEqual([expect.objectContaining({ database: "Tasks", name: "Weird" })]);
    // Each note says where it is, with a link to Notion (to the block for page contents).
    // Status columns are kept as status columns: nothing to report.
    expect(report.details.status).toBeUndefined();
    expect(report.details.propertyType).toEqual([expect.objectContaining({ where: "Tasks", item: "Button", info: "button" })]);
    expect(report.details.icon).toEqual([expect.objectContaining({ where: "Notes", info: "i.png" })]);
    expect(report.details.table_of_contents).toEqual([{ where: "Home", url: "https://www.notion.so/11111111111111111111111111111111#b14" }]);
    expect(report.formulas[0].url).toBe("https://www.notion.so/33333333333333333333333333333333");

    const all = await tree();
    const byTitle = (t: string) => all.find((p) => p.title === t)!;
    const home = byTitle("Home");
    expect(home.parentId).toBeNull();
    expect(byTitle("Notes").parentId).toBe(home.id);
    expect(byTitle("Tasks")).toMatchObject({ parentId: home.id, kind: "database" });
    expect(byTitle("Projects")).toMatchObject({ parentId: null, kind: "database" });
    // A database inside a database goes next to it.
    expect(byTitle("Glossary")).toMatchObject({ parentId: home.id, kind: "database" });

    // Covers: Notion's files are copied, links are kept.
    const detail = async (id: string) => (await boris.get(`/api/pages/${id}`)).json().page;
    expect((await detail(home.id)).cover).toMatch(/^\/api\/attachments\/[0-9a-f-]{36}$/);
    expect((await detail(byTitle("Notes").id)).cover).toBe("https://www.notion.so/images/page-cover/gradients_8.png");
    expect((await detail(byTitle("Tasks").id)).cover).toBeNull();
    // A database's description is kept, shown under its title.
    expect((await detail(byTitle("Projects").id)).description).toBe("Every project, by client.");
    expect((await detail(byTitle("Tasks").id)).description).toBe("");
    // Icons: emojis as they are, Notion's images as icons of the server; images elsewhere are left out.
    expect((await detail(home.id)).icon).toBe("🏠");
    expect((await detail(byTitle("Projects").id)).icon).toMatch(/^icon:[0-9a-f-]{36}$/);
    expect((await detail(byTitle("Notes").id)).icon).toBeNull();
    expect(report.notes.icon).toBe(1);

    // Home's content, with its links pointing to the imported pages.
    const doc = content(home.id);
    const kinds = types(doc);
    for (const k of [
      "heading",
      "pageLink",
      "bulletList",
      "taskList",
      "callout",
      "codeBlock",
      "blockquote",
      "horizontalRule",
      "image",
      "table",
      "databaseBlock",
      "details",
      "detailsSummary",
      "columns",
      "column",
    ])
      expect(kinds).toContain(k);
    const json = JSON.stringify(doc);
    expect(json).toContain(`"pageId":"${byTitle("Notes").id}"`);
    expect(json).toContain(`"pageId":"${byTitle("Tasks").id}"`);
    expect(json).toMatch(/"src":"\/api\/attachments\//);
    expect(json).toContain('"checked":true');
    // Toggles, with a heading toggle keeping its level, and columns side by side.
    const toggles = doc.content!.filter((n) => n.type === "details");
    expect(toggles.map((n) => [n.attrs?.level ?? null, n.content![0]!.content![0]!.text])).toEqual([
      [null, "More"],
      [2, "Folded"],
    ]);
    expect(JSON.stringify(toggles[1])).toContain("Under the heading");
    const columns = doc.content!.find((n) => n.type === "columns")!;
    expect(columns.content!.map((c) => c.content![0]!.content![0]!.text)).toEqual(["Left", "Right"]);
    // Their widths, as resized in Notion.
    expect(columns.content!.map((c) => c.attrs?.width)).toEqual([0.3, 0.7]);
    expect(json).toContain("https://example.org/doc.pdf");
    // A link has everything the editor writes with one.
    expect(json).toContain(JSON.stringify({ type: "link", attrs: { href: "https://example.org", ...LINK_DEFAULTS } }));
    // Callouts keep every block inside; one without an icon stays without one.
    const callouts = doc.content!.filter((n) => n.type === "callout");
    expect(callouts.map((c) => c.attrs?.emoji)).toEqual(["⚠️", ""]);
    expect(callouts[1]!.content!.map((n) => n.type)).toEqual(["heading", "bulletList"]);
    // The nested list item stays nested.
    const list = doc.content!.find((n) => n.type === "bulletList")!;
    expect(list.content).toHaveLength(2);
    expect(types(list.content![0]!).filter((t) => t === "bulletList")).toHaveLength(1);

    // Columns and their types.
    const tasks = await getDb(byTitle("Tasks").id);
    // Status columns keep their options' categories.
    expect(prop(tasks, "Status").type).toBe("status");
    expect(prop(tasks, "Status").config.options).toEqual([
      { id: "s1", name: "To do", color: "gray", group: "todo" },
      { id: "s2", name: "Doing", color: "blue", group: "in_progress" },
      { id: "s3", name: "Shipped", color: "green", group: "done" },
    ]);
    expect(prop(tasks, "Price")).toMatchObject({ type: "currency", config: { currency: "EUR" } });
    expect(prop(tasks, "Done").type).toBe("checkbox");
    expect(prop(tasks, "Assignee").type).toBe("person");
    expect(prop(tasks, "Project").type).toBe("relation");
    expect(prop(tasks, "Double")).toMatchObject({ type: "formula", config: { expression: 'prop("Price") * 2' } });
    expect(prop(tasks, "Label")).toMatchObject({ type: "formula", config: { expression: 'upper(prop("Name"))' } });
    expect(prop(tasks, "Weird").type).toBe("text");
    expect(tasks.properties.find((p) => p.name === "Button")).toBeUndefined();
    expect(prop(tasks, "Phone").type).toBe("phone");
    expect(prop(tasks, "Ref")).toMatchObject({ type: "unique_id", config: { prefix: "TASK" } });
    expect(prop(tasks, "Editor").type).toBe("last_edited_by");

    // Rows and their values.
    expect(tasks.rows.map((r) => r.title).sort()).toEqual(["Buy paint", "Call plumber"]);
    const paint = tasks.rows.find((r) => r.title === "Buy paint")!;
    const v = (name: string) => paint.values[prop(tasks, name).id];
    expect(v("Price")).toBe(120);
    expect(v("Progress")).toBe(50);
    const optionName = (name: string, id: string) => prop(tasks, name).config.options!.find((o) => o.id === id)?.name;
    expect(optionName("Status", v("Status") as string)).toBe("Doing");
    expect((v("Tags") as string[]).map((id) => optionName("Tags", id))).toEqual(["paint", "urgent"]);
    expect(v("Due")).toMatchObject({ start: "2024-02-01" });
    expect(v("Assignee")).toEqual([await boris.id()]);
    expect(v("Weird")).toBe("Buy paint");
    expect(v("Phone")).toBe("+33 6 12 34 56 78");
    // Notion's numbers are kept; a row without one gets the next.
    expect(v("Ref")).toBe(7);
    expect(tasks.rows.find((r) => r.title === "Call plumber")!.values[prop(tasks, "Ref").id]).toBe(8);
    // Last edited by Ada in Notion, who is Boris here.
    expect(v("Editor")).toEqual([await boris.id()]);
    expect(prop(tasks, "TagList")).toMatchObject({ type: "formula", config: { expression: 'join(map(prop("Tags"), name(current)), ",")' } });
    expect(v("TagList")).toEqual({ kind: "text", value: "paint,urgent" });
    expect(v("Double")).toMatchObject({ value: 240 });
    expect(v("Label")).toMatchObject({ value: "BUY PAINT" });

    const projects = await getDb(byTitle("Projects").id);
    const house = projects.rows[0]!;
    expect(house.title).toBe("House");
    expect(v("Project")).toEqual([house.id]);
    // The relation's other side is the twin column, not a second relation.
    expect(prop(projects, "Tasks").type).toBe("relation");
    expect((house.values[prop(projects, "Tasks").id] as string[]).length).toBe(2);
    expect(house.values[prop(projects, "Total").id]).toMatchObject({ value: 200 });
    // Only "Call plumber" is done.
    expect(prop(projects, "Spent")).toMatchObject({
      type: "formula",
      config: { expression: 'sum(map(filter(prop("Tasks"), current.prop("Done")), current.prop("Price")))' },
    });
    expect(house.values[prop(projects, "Spent").id]).toEqual({ kind: "number", value: 80 });
    // "Call plumber" had too many relations to come with the row.
    const plumber = tasks.rows.find((r) => r.title === "Call plumber")!;
    expect(plumber.values[prop(tasks, "Project").id]).toEqual([house.id]);

    // A row's own content.
    expect(JSON.stringify(content(paint.id))).toContain("Two coats.");
  });

  it("imports again without duplicates, updating what changed", async () => {
    await runImport();
    const before = await tree();
    notion.editNotes("Second notes.");
    // The saved token is used.
    const status = await runImport({});
    expect(status.job.report).toMatchObject({ updated: 1 });
    const after = await tree();
    expect(after.map((p) => p.id).sort()).toEqual(before.map((p) => p.id).sort());
    const notes = after.find((p) => p.title === "Notes")!;
    expect(JSON.stringify(content(notes.id))).toContain("Second notes.");
    const tasks = await getDb(after.find((p) => p.title === "Tasks")!.id);
    expect(tasks.rows).toHaveLength(2);
    expect(tasks.properties.filter((p) => p.name === "Price")).toHaveLength(1);
  });

  it("is one operation of the change record: a line for each new row, later one for each row that changed", async () => {
    const raw = app.db.$client;
    const me = await boris.id();
    const recorded = async (write: () => unknown) => {
      const since = raw.prepare("SELECT coalesce(max(id), 0) FROM row_changes").pluck().get();
      await write();
      return (raw.prepare("SELECT *, hex(operation) AS op FROM row_changes WHERE id > ? ORDER BY id").all(since) as Record<string, any>[]).map((line) => ({
        ...line,
        kind: ROW_CHANGE_KINDS[line.kind],
        source: CHANGE_SOURCES[line.source],
        cells: JSON.parse(line.cells) as Record<string, unknown[]> | null,
      })) as unknown as { id: number; op: string; kind: string; source: string; actor_id: string; executor: string; row_id: string; cells: Record<string, unknown[]> | null }[];
    };
    const offers: { kind: string; changeId: number; rowId: string; source: string; cells: number }[] = [];
    app.eventDelivery.register({
      name: "watcher",
      label: () => "Watcher",
      reach: "inside",
      rows: () => (change) => {
        offers.push({ kind: change.kind, changeId: change.changeId, rowId: change.rowId, source: change.source, cells: Object.keys(change.after).length });
        return { decision: null };
      },
      deliver: () => undefined,
    });

    const first = await recorded(() => runImport());
    const rows = raw.prepare("SELECT id FROM pages WHERE kind = 'row' AND template = 0").pluck().all() as string[];
    expect(first.map((line) => line.row_id).sort()).toEqual([...rows].sort());
    expect(new Set(first.map((line) => [line.kind, line.source, line.actor_id, line.executor, line.cells].join()))).toEqual(
      new Set([["row.created", "import", me, "import", null].join()]),
    );
    expect(new Set(first.map((line) => line.op)).size).toBe(1);
    // A handler is asked once about each, when it has its cells.
    const paint = getPage("Buy paint").id;
    expect(offers).toEqual(first.map((line) => ({ kind: "row.created", changeId: line.id, rowId: line.row_id, source: "import", cells: expect.any(Number) })));
    expect(offers.find((offer) => offer.rowId === paint)!.cells).toBeGreaterThan(3);

    // Changed here: a second import that is asked to refresh puts back what Notion has, the title too, in one line.
    const tasks = await getDb((await tree()).find((p) => p.title === "Tasks")!.id);
    const price = prop(tasks, "Price").id;
    const title = tasks.properties.find((p) => p.type === "title")!.id;
    const edited = await boris.patch(`/api/databases/${tasks.id}/rows/${paint}`, { values: { [price]: 1, [title]: "Buy varnish" } });
    expect(edited.statusCode, edited.body).toBe(200);
    offers.length = 0;
    const again = await recorded(() => runImport({ refresh: true }));
    expect(again).toMatchObject([{ kind: "row.changed", source: "import", actor_id: me, executor: "import", row_id: paint }]);
    expect(again[0]!.cells).toEqual({ [price]: [1, 120, { column: "Price" }], [title]: ["Buy varnish", "Buy paint", { column: expect.any(String) }] });
    expect(offers).toMatchObject([{ kind: "row.changed", changeId: again[0]!.id }]);
  });

  describe("events of its new rows", () => {
    /** Registers a handler that wants everything, and keeps the kinds it is given by row. */
    function watch(on = app, reach: "inside" | "outside" = "inside") {
      const kinds = new Map<string, string[]>();
      on.eventDelivery.register({
        name: `watcher-${reach}`,
        label: () => "Watcher",
        reach,
        rows: () => () => ({ decision: null }),
        deliver: ({ event: { pageId, kind } }) => void kinds.set(pageId!, [...(kinds.get(pageId!) ?? []), kind]),
      });
      return kinds;
    }
    const eachCreated = (rows: string[]) => new Map(rows.map((id) => [id, ["row.created"]]));
    const waiting = (client = app.db.$client) => client.prepare("SELECT count(*) FROM unannounced_rows").pluck().get();
    /** Runs something while the rows are being filled: all of them are there, and "Call plumber" waits for its links. */
    function whileFilling(run: () => unknown) {
      const { propertyItems } = NotionClient.prototype;
      vi.spyOn(NotionClient.prototype, "propertyItems").mockImplementationOnce(async function (this: NotionClient, ...args) {
        await run();
        return propertyItems.apply(this, args);
      });
    }
    const rowIds = (client = app.db.$client) => client.prepare("SELECT id FROM pages WHERE kind = 'row' AND template = 0 ORDER BY id").pluck().all() as string[];
    const recordOf = (id: string) =>
      (app.db.$client.prepare("SELECT kind FROM row_changes WHERE row_id = ? ORDER BY id").pluck().all(id) as number[]).map((kind) => ROW_CHANGE_KINDS[kind]);

    it("are also written when it stops with an error, for all rows that are there", async () => {
      const kinds = watch();
      whileFilling(() => {
        throw new Error("Stopped on purpose");
      });
      expect((await runImport(undefined, "failed")).job.error).toBe("Stopped on purpose");
      await app.eventDelivery.idle();
      expect(rowIds()).toHaveLength(3);
      expect(kinds).toEqual(eachCreated(rowIds()));
      expect(waiting()).toBe(0);
    });

    it("aren't written when nobody wants them, and nothing stays noted", async () => {
      let noted: unknown;
      whileFilling(() => void (noted = waiting()));
      await runImport();
      expect([noted, waiting()]).toEqual([3, 0]);
      expect(app.db.$client.prepare("SELECT (SELECT count(*) FROM events) + (SELECT count(*) FROM event_deliveries)").pluck().get()).toBe(0);
    });

    it("are written once each over two imports, the second for the row that it adds", async () => {
      const kinds = watch();
      notion.paintComesLater(true);
      await runImport();
      await app.eventDelivery.idle();
      const first = rowIds();
      expect(first).toHaveLength(2);
      expect(kinds).toEqual(eachCreated(first));
      kinds.clear();
      notion.paintComesLater(false);
      await runImport({});
      await app.eventDelivery.idle();
      const paint = getPage("Buy paint").id;
      expect(kinds.get(paint)).toEqual(["row.created"]);
      expect(first.flatMap((id) => kinds.get(id) ?? [])).not.toContain("row.created");
    });


    it("come before what somebody else does to a new row while the import fills it: a new name, the trash", async () => {
      const kinds = watch();
      const cells: Record<string, unknown> = {};
      app.eventDelivery.register({
        name: "asked",
        label: () => "Asked",
        reach: "inside",
        rows: () => (change) => ((cells[`${change.rowId} ${change.kind}`] ??= Object.values(change.after)), null),
        deliver: () => undefined,
      });
      let [house, paint] = ["", ""];
      whileFilling(async () => {
        [house, paint] = [getPage("House").id, getPage("Buy paint").id];
        expect((await boris.patch(`/api/pages/${house}`, { title: "Edited by hand" })).statusCode).toBe(200);
        expect((await boris.delete(`/api/pages/${paint}`)).statusCode).toBe(200);
      });
      await runImport();
      await app.eventDelivery.idle();
      for (const [id, second] of [
        [house, "row.changed"],
        [paint, "row.trashed"],
      ] as const) {
        expect(kinds.get(id)!.slice(0, 2)).toEqual(["row.created", second]);
        expect(kinds.get(id)!.filter((kind) => kind === "row.created")).toHaveLength(1);
        // The same as its record.
        expect(kinds.get(id)).toEqual(recordOf(id));
      }
      // Each question has the row as it was at that moment.
      expect(cells[`${house} row.created`]).toContain("House");
      expect(cells[`${house} row.changed`]).toContain("Edited by hand");
      expect(kinds.size).toBe(3);
      expect(waiting()).toBe(0);
    });

    /** Starts a server on what another one left, with handlers from the beginning, and gives what they were told. */
    async function nextStart<T>(dataDir: string, run: (told: { server: FastifyInstance } & Record<"inside" | "outside", Map<string, string[]>>) => Promise<T>) {
      const server = await buildApp({ db: openDb(path.join(dataDir, "nibloft.db")), config: { ...app.config, dataDir } });
      try {
        const [inside, outside] = [watch(server), watch(server, "outside")];
        await server.ready();
        await server.eventDelivery.idle();
        return await run({ server, inside, outside });
      } finally {
        await server.close();
        server.db.$client.close();
      }
    }

    it.each(["SIGTERM", "SIGKILL"] as const)(
      "are written at the next start when the server was stopped in the middle (%s), once, and the next import sends the rest",
      async (signal) => {
        const dataDir = makeTestTempDir("stopped-import-");
        fs.writeFileSync(path.join(dataDir, "nibloft.db"), app.db.$client.serialize());
        // The server as it runs everywhere, in a process of its own. It reaches this computer only.
        const offline = `import https from "node:https"; import { syncBuiltinESMExports } from "node:module";
          https.request = () => { throw new Error("Offline"); }; syncBuiltinESMExports();`;
        const { PATH = "", HOME = "", TMPDIR = "" } = process.env;
        const child = spawn(process.execPath, ["--import", "tsx", "--import", `data:text/javascript,${encodeURIComponent(offline)}`, "src/index.ts"], {
          cwd: fileURLToPath(new URL("..", import.meta.url)),
          env: {
            ...{ PATH, HOME, TMPDIR, HOST: "127.0.0.1", PORT: "0", DATA_DIR: dataDir, DEMO_PAGE: "false", UPDATE_CHECK: "false" },
            ...{ APP_SECRET: app.config.appSecret, APP_URL: app.config.appUrl, NOTION_API_URL: app.config.notionApiUrl, NOTION_REQUEST_INTERVAL: "0" },
          },
          stdio: ["ignore", "pipe", "pipe"],
        });
        const exited = once(child, "exit");
        try {
          let output = "";
          for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => (output += String(chunk)));
          const address = await vi.waitFor(
            () => {
              const found = /Server listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(output)?.[1];
              if (!found) throw new Error(`Not listening yet: ${output}`);
              return found;
            },
            { timeout: 50_000, interval: 50 },
          );
          const filling = notion.holdLinks();
          const begun = await fetch(`${address}/api/import/notion`, {
            method: "POST",
            headers: { cookie: boris.cookie, "content-type": "application/json" },
            body: JSON.stringify({ workspaceId: ws, token: "secret_good_token" }),
          });
          expect(begun.status, output).toBe(200);
          await filling;
          child.kill(signal);
          expect(await exited).toEqual(signal === "SIGTERM" ? [0, null] : [null, "SIGKILL"]);
          notion.sendLinks();

          const rows = await nextStart(dataDir, async ({ server, inside, outside }) => {
            const { $client } = server.db;
            const rows = rowIds($client);
            expect(rows).toHaveLength(3);
            // An ordinary restart is no restored backup: what goes outside is told, too.
            expect([inside, outside]).toEqual([eachCreated(rows), eachCreated(rows)]);
            expect(waiting($client)).toBe(0);
            return rows;
          });
          await nextStart(dataDir, async ({ server, inside, outside }) => {
            expect([inside.size, outside.size]).toEqual([0, 0]);
            const again = new Client(server);
            again.cookie = boris.cookie;
            await runImport({}, "done", again);
            await server.eventDelivery.idle();
            const { $client } = server.db;
            expect(rowIds($client)).toEqual(rows);
            const plumber = $client.prepare("SELECT id FROM pages WHERE title = 'Call plumber'").pluck().get() as string;
            expect(inside.get(plumber)).toEqual(["row.changed"]);
            expect(outside).toEqual(inside);
            expect($client.prepare("SELECT count(*), count(DISTINCT page_id) FROM events WHERE kind = 'row.created'").raw().get()).toEqual([3, 3]);
            // Each event was given to both handlers, once.
            const deliveries = $client.prepare("SELECT count(*), min(state), max(state), max(attempts) FROM event_deliveries").raw().get();
            expect(deliveries).toEqual([2 * ($client.prepare("SELECT count(*) FROM events").pluck().get() as number), "done", "done", 1]);
          });
        } finally {
          if (child.exitCode === null && child.signalCode === null) child.kill("SIGKILL");
          await exited;
          removeTestTempDirSync(dataDir);
        }
      },
    );

    it("from a backup made in the middle are for what happens inside Nibloft; what goes outside is given up and listed", async () => {
      let copy: Buffer | undefined;
      whileFilling(() => void (copy = app.db.$client.serialize()));
      await runImport();
      const dataDir = makeTestTempDir("restored-import-");
      try {
        const file = path.join(dataDir, "nibloft.db");
        fs.writeFileSync(file, copy!);
        const db = openDb(file);
        prepareBackupDatabase(db.$client);
        db.$client.close();
        await nextStart(dataDir, async ({ server, inside, outside }) => {
          expect(inside).toEqual(eachCreated(rowIds(server.db.$client)));
          expect(inside.size).toBe(3);
          expect(outside.size).toBe(0);
          const mail = server.db.$client.prepare("SELECT state, error, count(*) FROM event_deliveries WHERE outside = 1 GROUP BY 1, 2").raw().all();
          expect(mail).toEqual([["given_up", "restored", 3]]);
        });
      } finally {
        removeTestTempDirSync(dataDir);
      }
    });
  });

  it("leaves a row the name that somebody gives it while it runs", async () => {
    await runImport();
    const paint = getPage("Buy paint").id;
    // Between the pages and the cells of rows, columns are written: that is the moment.
    app.db.$client.exec(
      `CREATE TEMP TRIGGER during_import AFTER UPDATE ON main.database_properties BEGIN UPDATE pages SET title = 'Named by hand' WHERE id = '${paint}'; END`,
    );
    await runImport({ refresh: true });
    expect(getPage("Named by hand").id).toBe(paint);
  });

  it("keeps one entry, and says so, in a column that takes one only", async () => {
    await runImport();
    const id = async (title: string) => (await tree()).find((p) => p.title === title)!.id;
    const [tasksId, projectsId] = [await id("Tasks"), await id("Projects")];
    const project = prop(await getDb(tasksId), "Project");
    const meaning = { single: true, meaning: ["tracker.project"] };
    expect((await boris.put(`/api/databases/${tasksId}/properties/${project.id}/meaning`, meaning)).statusCode).toBe(200);
    notion.addSecondProject();
    const status = await runImport({});
    expect(JSON.stringify(status.job.report)).toContain("oneEntry");
    const tasks = await getDb(tasksId);
    const projects = await getDb(projectsId);
    // The import changes the column as an ordinary change does: its meaning stays.
    expect(prop(tasks, "Project")).toMatchObject({ id: project.id, config: meaning });
    const paint = tasks.rows.find((r) => r.title === "Buy paint")!;
    const listed = (title: string) => projects.rows.find((r) => r.title === title)!.values[prop(projects, "Tasks").id] ?? [];
    expect(paint.values[project.id]).toEqual([projects.rows.find((r) => r.title === "House")!.id]);
    expect(listed("House")).toContain(paint.id);
    expect(listed("Garden")).toEqual([]);
  });

  it("keeps links to rows in the trash when it imports again", async () => {
    await runImport();
    const id = async (title: string) => (await tree()).find((p) => p.title === title)!.id;
    const [tasksId, projectsId] = [await id("Tasks"), await id("Projects")];
    const read = async () => {
      const [tasks, projects] = [await getDb(tasksId), await getDb(projectsId)];
      const paint = tasks.rows.find((r) => r.title === "Buy paint")!;
      const local = projects.rows.find((r) => r.title === "Local");
      return { paint, project: prop(tasks, "Project").id, local, listed: local?.values[prop(projects, "Tasks").id] };
    };
    const { paint, project } = await read();
    const local = (await boris.post(`/api/databases/${projectsId}/rows`, { title: "Local" })).json().row.id as string;
    expect((await boris.patch(`/api/databases/${tasksId}/rows/${paint.id}`, { values: { [project]: { add: [local] } } })).statusCode).toBe(200);
    expect((await boris.delete(`/api/pages/${local}`)).statusCode).toBe(200);
    await runImport({ refresh: true });
    expect((await boris.post(`/api/pages/${local}/restore`)).statusCode).toBe(200);
    const after = await read();
    expect(after.paint.values[project]).toEqual([...(paint.values[project] as string[]), local]);
    expect(after.listed).toEqual([paint.id]);
  });

  it("imports again into columns that became kinds of links: both sides stay complete", async () => {
    await runImport();
    const id = (await tree()).find((p) => p.title === "Tasks")!.id;
    const url = `/api/databases/${id}`;
    const { properties } = (await boris.put(`${url}/structure`, { subItems: true, related: true })).json();
    const role = (name: string) => properties.find((p: { config: { role?: string } }) => p.config.role === name).id as string;
    const rows = (await getDb(id)).rows;
    const [first, second] = [rows.find((r) => r.title === "Buy paint")!, rows.find((r) => r.title !== "Buy paint")!];
    expect((await boris.patch(`${url}/rows/${first.id}`, { values: { [role("related")]: [second.id], [role("parent")]: [second.id] } })).statusCode).toBe(200);
    await runImport({ refresh: true });
    const again = new Map((await getDb(id)).rows.map((r) => [r.id, r.values]));
    expect(again.get(first.id)).toMatchObject({ [role("related")]: [second.id], [role("parent")]: [second.id] });
    expect(again.get(second.id)).toMatchObject({ [role("related")]: [first.id], [role("children")]: [first.id] });
  });

  describe("links between tasks that became a kind of link", () => {
    /** Imports the links, makes columns of kinds, and gives both tasks' links by column name. */
    const adopted = async (links: Parameters<typeof notion.linkTasks>[0], kinds: Record<string, string>) => {
      notion.linkTasks(links);
      await runImport();
      const id = (await tree()).find((p) => p.title === "Tasks")!.id;
      for (const [name, role] of Object.entries(kinds)) {
        const res = await boris.put(`/api/databases/${id}/structure`, { adopt: { propertyId: prop(await getDb(id), name).id, role } });
        expect(res.statusCode, res.body).toBe(200);
      }
      const read = async () => {
        const db = await getDb(id);
        const titles = new Map(db.rows.map((r) => [r.id, r.title]));
        const own = db.properties.filter((p) => p.type === "relation" && p.config.databaseId === id);
        const of = (title: string) => {
          const { values } = db.rows.find((r) => r.title === title)!;
          return Object.fromEntries(own.flatMap((p) => ((values[p.id] as string[] | undefined)?.length ? [[p.name, (values[p.id] as string[]).map((x) => titles.get(x))]] : [])));
        };
        return { paint: of("Buy paint"), plumber: of("Call plumber") };
      };
      return { id, read };
    };
    const [paint, plumber] = ["Buy paint", "Call plumber"];

    it("keeps every link when Notion is imported again unchanged, with a related link on one side only", async () => {
      const { read } = await adopted(
        { "Goes with": { links: { [IDS.task1]: [IDS.task2] } }, Waits: { links: { [IDS.task2]: [IDS.task1] } } },
        { "Goes with": "related", Waits: "blockedBy" },
      );
      const before = await read();
      expect(before.paint["Goes with"]).toEqual([plumber]);
      expect(before.plumber).toMatchObject({ "Goes with": [paint], Waits: [paint] });
      expect(Object.keys(before.paint)).toHaveLength(2);
      for (let i = 0; i < 2; i++) {
        const { job } = await runImport({ refresh: true });
        expect(await read()).toEqual(before);
        expect(job.report.notes.linkRefused).toBeUndefined();
      }
    });

    it("leaves the former other side of a related column an ordinary column", async () => {
      const { id, read } = await adopted(
        { With: { twin: "Of", links: { [IDS.task1]: [IDS.task2] } }, Of: { twin: "With", links: { [IDS.task2]: [IDS.task1] } } },
        { With: "related" },
      );
      const before = await read();
      expect(before).toEqual({ paint: { With: [plumber] }, plumber: { With: [paint], Of: [paint] } });
      await runImport({ refresh: true });
      expect(await read()).toEqual(before);
      const db = await getDb(id);
      expect(prop(db, "Of").config.twinPropertyId ?? null).toBeNull();
      expect(prop(db, "With").config.twinPropertyId).toBe(prop(db, "With").id);
    });

    it("leaves out links that a kind doesn't allow, says so, and keeps the others", async () => {
      const { read } = await adopted({ "Goes with": { links: {} }, Waits: { links: { [IDS.task1]: [IDS.task2] } } }, { "Goes with": "related", Waits: "blockedBy" });
      const before = await read();
      notion.linkTasks({
        "Goes with": { links: { [IDS.task1]: [IDS.task1, IDS.task2] } },
        Waits: { links: { [IDS.task1]: [IDS.task2], [IDS.task2]: [IDS.task1, IDS.task2] } },
      });
      const { job } = await runImport({ refresh: true });
      expect(await read()).toEqual({ paint: { ...before.paint, "Goes with": [plumber] }, plumber: { ...before.plumber, "Goes with": [paint] } });
      // Once for each cell.
      expect(job.report.notes.linkRefused).toBe(2);
      expect(job.report.details.linkRefused.map(({ item }: { item: string }) => item).sort()).toEqual(["Goes with", "Waits"]);
    });

    it("takes over a link that was turned round in Notion, whichever row comes first", async () => {
      for (const [from, to] of [
        [IDS.task1, IDS.task2],
        [IDS.task2, IDS.task1],
      ] as const) {
        const { read } = await adopted({ Waits: { links: { [from]: [to] } } }, { Waits: "blockedBy" });
        notion.linkTasks({ Waits: { links: { [to]: [from] } } });
        const { job } = await runImport({ refresh: true });
        const { paint: first, plumber: second } = await read();
        expect(from === IDS.task1 ? [first.Waits, second.Waits] : [second.Waits, first.Waits]).toEqual([undefined, [from === IDS.task1 ? paint : plumber]]);
        expect(job.report.notes.linkRefused).toBeUndefined();
        await stop();
        await start();
      }
    });
  });

  it("keeps synced blocks synced: the original and its copies show the same block", async () => {
    await runImport();
    const pagesNow = await tree();
    const home = pagesNow.find((p) => p.title === "Home")!;
    const notes = pagesNow.find((p) => p.title === "Notes")!;
    const syncedIn = (id: string) => (content(id).content ?? []).filter((n) => n.type === "syncedBlock").map((n) => n.attrs!.sourceId as string);
    const [original] = syncedIn(home.id);
    const [copy, orphan] = syncedIn(notes.id);
    expect(original).toBeTruthy();
    expect(copy).toBe(original);
    // Its content lives in a hidden page under Home, not in the tree.
    const hidden = app.db.select().from(pages).where(eq(pages.id, original!)).get()!;
    expect(hidden).toMatchObject({ kind: "block", parentId: home.id });
    expect(JSON.stringify(hidden.contentJson)).toContain("Shared notice");
    expect(pagesNow.map((p) => p.id)).not.toContain(original);
    // A copy whose original wasn't imported becomes the original, under the page it was in.
    const elsewhere = app.db.select().from(pages).where(eq(pages.id, orphan!)).get()!;
    expect(elsewhere).toMatchObject({ kind: "block", parentId: notes.id });
    expect(JSON.stringify(elsewhere.contentJson)).toContain("From elsewhere");

    // Imported again: the same synced blocks, no new hidden pages.
    notion.editNotes("Second notes.");
    await runImport({});
    expect(syncedIn(notes.id)).toEqual([original, orphan]);
    expect(app.db.select().from(pages).where(eq(pages.kind, "block")).all()).toHaveLength(2);
  });

  it.each(["block", "host"])("continues an import when the synced %s is permanently deleted after discovery", async (deleted) => {
    await runImport();
    const all = await tree();
    const home = all.find((page) => page.title === "Home")!.id;
    const notes = all.find((page) => page.title === "Notes")!.id;
    const blockId = content(home).content!.find((node) => node.type === "syncedBlock")!.attrs!.sourceId as string;
    let removed = false;
    const blockChildren = NotionClient.prototype.blockChildren;
    vi.spyOn(NotionClient.prototype, "blockChildren").mockImplementation(async function (this: NotionClient, id) {
      if (id === IDS.home && !removed) {
        removed = true;
        if (deleted === "host") {
          expect((await boris.post(`/api/pages/${notes}/move`, { parentId: null })).statusCode).toBe(200);
          expect((await boris.delete(`/api/pages/${home}`)).statusCode).toBe(200);
          expect((await boris.delete(`/api/pages/${home}/permanent`)).statusCode).toBe(200);
        } else {
          // A hidden synced block has no public deletion endpoint.
          app.db.delete(pages).where(eq(pages.id, blockId)).run();
        }
      }
      return blockChildren.call(this, id);
    });

    notion.editNotes("Still imported.");
    const { job } = await runImport({ refresh: true });
    expect(removed).toBe(true);
    expect(app.db.$client.prepare("SELECT id FROM surface_retired_pages WHERE id = ?").pluck().get(blockId)).toBe(blockId);
    expect(job.report.details.syncedBlock).toContainEqual({ where: "Notes", url: "https://www.notion.so/22222222222222222222222222222222#s1" });
    const doc = JSON.stringify(content(notes));
    expect(doc).toContain("Still imported.");
    expect(doc).toContain("Shared notice");
    expect(doc).not.toContain(blockId);
    expect(app.db.$client.prepare("SELECT 1 FROM notion_links WHERE page_id = ?").get(blockId)).toBeUndefined();
    if (deleted === "host") expect((await boris.get(`/api/pages/${home}`)).statusCode).toBe(404);
  });

  it("turns status columns imported as selects by older versions into status columns", async () => {
    await runImport();
    let tasks = await getDb((await tree()).find((p) => p.title === "Tasks")!.id);
    const status = prop(tasks, "Status");
    const doing = tasks.rows.find((r) => r.values[status.id] === "s2")!;
    // As an older version left it: a select, without categories; phones and IDs as texts.
    app.db
      .update(databaseProperties)
      .set({ type: "select", config: { options: status.config.options!.map(({ group: _g, ...o }) => o) } })
      .where(eq(databaseProperties.id, status.id))
      .run();
    const ref = prop(tasks, "Ref");
    for (const name of ["Phone", "Ref"])
      app.db
        .update(databaseProperties)
        .set({ type: "text", config: {} })
        .where(eq(databaseProperties.id, prop(tasks, name).id))
        .run();
    for (const r of tasks.rows) {
      const props = { ...(app.db.select({ props: pages.props }).from(pages).where(eq(pages.id, r.id)).get()!.props ?? {}) };
      props[ref.id] = `TASK-${r.values[ref.id]}`;
      app.db.update(pages).set({ props }).where(eq(pages.id, r.id)).run();
    }
    await runImport({});
    tasks = await getDb(tasks.id);
    expect(prop(tasks, "Status")).toMatchObject({ id: status.id, type: "status" });
    expect(prop(tasks, "Status").config.options!.map((o) => o.group)).toEqual(["todo", "in_progress", "done"]);
    expect(tasks.rows.find((r) => r.id === doing.id)!.values[status.id]).toBe("s2");
    expect(prop(tasks, "Phone").type).toBe("phone");
    expect(prop(tasks, "Ref")).toMatchObject({ type: "unique_id", config: { prefix: "TASK" } });
    expect(tasks.rows.map((r) => r.values[ref.id]).sort()).toEqual([7, 8]);
  });

  it("never gives a number twice, whichever side it comes from", async () => {
    await runImport();
    const find = async () => getDb((await tree()).find((p) => p.title === "Tasks")!.id);
    let tasks = await find();
    const ref = prop(tasks, "Ref").id;
    const numberOf = (data: DatabaseData, title: string, column = ref) => data.rows.find((r) => r.title === title)?.values[column];
    expect([numberOf(tasks, "Buy paint"), numberOf(tasks, "Call plumber")]).toEqual([7, 8]);
    // A column of numbers added here, and a row deleted for good: Notion sends that row again, with its number.
    const own = (await boris.post(`/api/databases/${tasks.id}/properties`, { name: "No.", type: "unique_id" })).json().property.id;
    const plumber = numberOf(await find(), "Call plumber", own);
    const paint = tasks.rows.find((r) => r.title === "Buy paint")!.id;
    await boris.delete(`/api/pages/${paint}`);
    expect((await boris.delete(`/api/pages/${paint}/permanent`)).statusCode).toBe(200);

    for (let i = 0; i < 2; i++) {
      const { job } = await runImport({ refresh: true });
      expect(job.report.notes.numberTaken).toBe(1);
      expect(job.report.details.numberTaken).toMatchObject([{ item: "Ref", info: "TASK-7" }]);
      tasks = await find();
      // Read again, both rows keep the numbers they have here.
      expect([numberOf(tasks, "Buy paint"), numberOf(tasks, "Call plumber")]).toEqual([9, 8]);
      expect([numberOf(tasks, "Buy paint", own), numberOf(tasks, "Call plumber", own)]).toEqual([3, plumber]);
    }
    expect((await boris.post(`/api/databases/${tasks.id}/rows`, {})).json().row.values).toMatchObject({ [ref]: 10, [own]: 4 });
  });

  it("keeps Notion's ID as a wished key where the project has its prefix", async () => {
    notion.paintComesLater(true);
    await runImport();
    const find = async (title: string) => getDb((await tree()).find((p) => p.title === title)!.id);
    const projects = await find("Projects");
    const key = (await boris.post(`/api/databases/${projects.id}/properties`, { name: "Key", type: "text" })).json().property.id as string;
    const house = projects.rows.find((r) => r.title === "House")!.id;
    expect((await boris.patch(`/api/databases/${projects.id}/rows/${house}`, { values: { [key]: "TASK" } })).statusCode).toBe(200);
    let tasks = await find("Tasks");
    const ref = prop(tasks, "Ref").id;
    // It has no number in Notion, and shows TASK-1 here until each project counts for itself.
    expect(tasks.rows.map((r) => [r.title, r.values[ref]])).toEqual([["Call plumber", 1]]);
    const numberBy = { relationPropertyId: prop(tasks, "Project").id, keyPropertyId: key };
    const meaning = await boris.put(`/api/databases/${tasks.id}/properties/${ref}/meaning`, { numberBy });
    expect(meaning.statusCode, meaning.body).toBe(200);
    const keyOf = (title: string) => tasks.rows.find((r) => r.title === title)?.keys?.[ref];

    // A row that is new to this database brings TASK-7, which nobody has had here.
    notion.paintComesLater(false);
    let { job } = await runImport({ refresh: true });
    expect(job.report.notes.numberTaken).toBeUndefined();
    tasks = await find("Tasks");
    expect([keyOf("Buy paint"), keyOf("Call plumber")]).toEqual(["TASK-7", "TASK-1"]);

    // Deleted for good, the row has had TASK-7: the next one gets another number, and the report says so.
    const paint = tasks.rows.find((r) => r.title === "Buy paint")!.id;
    await boris.delete(`/api/pages/${paint}`);
    expect((await boris.delete(`/api/pages/${paint}/permanent`)).statusCode).toBe(200);
    ({ job } = await runImport({ refresh: true }));
    expect(job.report.details.numberTaken).toMatchObject([{ item: "Ref", info: "TASK-7" }]);
    tasks = await find("Tasks");
    expect([keyOf("Buy paint"), keyOf("Call plumber")]).toEqual(["TASK-8", "TASK-1"]);
  });

  // The column counted the other way when a row had the number.
  it.each(["then by project", "then together again"])("gives no row a number that another one had: %s", async (now) => {
    await runImport();
    const find = async (title: string) => getDb((await tree()).find((p) => p.title === title)!.id);
    const projects = await find("Projects");
    const key = (await boris.post(`/api/databases/${projects.id}/properties`, { name: "Key", type: "text" })).json().property.id as string;
    const house = projects.rows.find((r) => r.title === "House")!.id;
    expect((await boris.patch(`/api/databases/${projects.id}/rows/${house}`, { values: { [key]: "TASK" } })).statusCode).toBe(200);
    let tasks = await find("Tasks");
    const ref = prop(tasks, "Ref").id;
    const set = async (body: object) => {
      const res = await boris.put(`/api/databases/${tasks.id}/properties/${ref}/meaning`, body);
      expect(res.statusCode, res.body).toBe(200);
    };
    await set({ numberBy: { relationPropertyId: prop(tasks, "Project").id, keyPropertyId: key } });
    const sqlite = app.db.$client;
    if (now === "then together again") {
      await set({ numberBy: null });
      // Only the key of a former count is left of the number that Notion brings.
      sqlite.prepare("DELETE FROM item_keys WHERE property_id = ? AND key = '7'").run(ref);
      sqlite.prepare("INSERT INTO item_keys (property_id, key, number, current) VALUES (?, 'TASK-7', 7, 0)").run(ref);
    }
    const paint = tasks.rows.find((r) => r.title === "Buy paint")!.id;
    await boris.delete(`/api/pages/${paint}`);
    expect((await boris.delete(`/api/pages/${paint}/permanent`)).statusCode).toBe(200);
    const { job } = await runImport({ refresh: true });
    expect(job.report.details.numberTaken).toMatchObject([{ item: "Ref", info: "TASK-7" }]);
    tasks = await find("Tasks");
    expect(tasks.rows.find((r) => r.title === "Buy paint")!.values[ref]).not.toBe(7);
  });

  it("leaves a project its key, which rows here count with", async () => {
    await runImport();
    const projects = (await tree()).find((p) => p.title === "Projects")!.id;
    const column = async (id: string, body: object) => (await boris.post(`/api/databases/${id}/properties`, body)).json().property.id as string;
    const key = await column(projects, { name: "Key", type: "text" });
    const house = (await getDb(projects)).rows.find((r) => r.title === "House")!.id;
    expect((await boris.patch(`/api/databases/${projects}/rows/${house}`, { values: { [key]: "HOUSE" } })).statusCode).toBe(200);
    const items = (await boris.post("/api/databases", { workspaceId: ws, title: "Items" })).json().database.id as string;
    const project = await column(items, { name: "Project", type: "relation", config: { databaseId: projects } });
    const ref = await column(items, { name: "Ref", type: "unique_id" });
    const numberBy = { relationPropertyId: project, keyPropertyId: key };
    expect((await boris.put(`/api/databases/${items}/properties/${ref}/meaning`, { numberBy })).statusCode).toBe(200);
    const add = async () => (await boris.post(`/api/databases/${items}/rows`, { values: { [project]: [house] } })).json().row.keys[ref];
    // Without rows that show it, and with one.
    for (const text of ["HOUSE-1", "HOUSE-2"]) {
      await runImport({ refresh: true });
      expect((await getDb(projects)).rows.find((r) => r.id === house)!.values[key]).toBe("HOUSE");
      expect(await add()).toBe(text);
    }
  });

  it("imports unchanged pages again when asked, reusing their icons", async () => {
    await runImport();
    const home = (await tree()).find((p) => p.title === "Home")!;
    // Content flattened by an older version of the import.
    app.db
      .update(pages)
      .set({ contentJson: { type: "doc", content: [{ type: "paragraph" }] } })
      .where(eq(pages.id, home.id))
      .run();
    const again = await runImport({});
    expect(again.job.report).toMatchObject({ updated: 0 });
    const refreshed = await runImport({ refresh: true });
    expect(refreshed.job.report.unchanged).toBe(0);
    expect(refreshed.job.report.updated).toBeGreaterThan(0);
    expect(types(content(home.id))).toContain("columns");
    // The same image isn't stored twice.
    const icons = (await boris.get("/api/icons")).json().icons;
    expect(icons).toHaveLength(1);
  });

  it("finishes an import that stopped halfway, without duplicates", async () => {
    notion.breakContent(true);
    const failed = await runImport(undefined, "failed");
    expect(failed.job.error).toContain("Broken on purpose");
    const before = await tree();
    notion.breakContent(false);
    await runImport({});
    const after = await tree();
    expect(after.map((p) => p.id).sort()).toEqual(before.map((p) => p.id).sort());
    const tasks = await getDb(after.find((p) => p.title === "Tasks")!.id);
    expect(tasks.rows).toHaveLength(2);
    expect(prop(tasks, "Price").type).toBe("currency");
    const paint = tasks.rows.find((r) => r.title === "Buy paint")!;
    expect(paint.values[prop(tasks, "Price").id]).toBe(120);
    expect(JSON.stringify(content(after.find((p) => p.title === "Home")!.id))).toContain("Welcome");
  });

  it("keeps updating pages moved to another space, unless whoever imports can't edit them there", async () => {
    ws = (await boris.post("/api/workspaces", { name: "Startup" })).json().workspace.id;
    const alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "alice-password" });
    await boris.put(`/api/workspaces/${ws}/members`, { userId: await alice.id(), role: "editor" });
    await runImport();
    const personal = await boris.personalWorkspace();
    const notes = (await tree()).find((p) => p.title === "Notes")!;
    const count = (await tree()).length;

    // Moved to Boris's private space: the next import updates it there, without a copy in the shared space.
    expect((await boris.post(`/api/pages/${notes.id}/move`, { workspaceId: personal, parentId: null })).statusCode).toBe(200);
    notion.editNotes("Second notes.");
    expect((await runImport({})).job.report).toMatchObject({ updated: 1 });
    expect(JSON.stringify(content(notes.id))).toContain("Second notes.");
    expect((await tree()).length).toBe(count - 1);
    expect((await tree()).some((p) => p.title === "Notes")).toBe(false);

    // Alice imports too, but can't see Boris's private space: the page is left alone, and not imported again.
    notion.editNotes("Third notes.");
    const status = await runImport({ refresh: true }, "done", alice);
    expect(status.job.report.updated).toBeGreaterThan(0);
    expect(JSON.stringify(content(notes.id))).toContain("Second notes.");
    expect((await tree()).length).toBe(count - 1);
    expect((await boris.get(`/api/pages/${notes.id}`)).json().page.workspaceId).toBe(personal);
  });

  it("moves a synced block's files into another space only when they fit there", async () => {
    await runImport();
    const personal = ws;
    const home = getPage("Home");
    const blockId = content(home.id).content!.find((node) => node.type === "syncedBlock")!.attrs!.sourceId as string;
    const userId = await boris.id();
    app.db.insert(attachments).values({ id: "synced-file", pageId: blockId, filename: "f", mimeType: "text/plain", size: 500, createdBy: userId }).run();
    const block = () => app.db.select().from(pages).where(eq(pages.id, blockId)).get()!;

    // The page now lives in a team's space, while its synced block is still where it was.
    const teamSpace = (await boris.post("/api/workspaces", { name: "Team space" })).json().workspace.id as string;
    const team = { kind: "team", id: "synced-team" } as const;
    app.db.insert(teams).values({ id: team.id, name: "Synced team" }).run();
    app.db.insert(teamMembers).values({ teamId: team.id, userId, role: "owner" }).run();
    app.db.insert(workspaceOwnership).values({ workspaceId: teamSpace, teamId: team.id }).run();
    expect((await boris.post(`/api/pages/${home.id}/move`, { workspaceId: teamSpace, parentId: null })).statusCode).toBe(200);
    app.db.update(pages).set({ workspaceId: personal }).where(eq(pages.id, blockId)).run();
    const { usedBytes } = storageUsage(app.db, team);
    patchPolicy(app.db, team, 0, { limits: { storageBytes: usedBytes + 499 } });
    const url = "https://forge.example/o/r/pull/41";
    app.db
      .insert(externalLinks)
      .values({ id: "link", pageId: blockId, url, address: url, byMember: true, provider: "forge", reference: "o/r#41", kind: "pull", state: "open", title: "Secret" })
      .run();

    const { job } = await runImport({ refresh: true }, "failed");
    expect(job).toMatchObject({ ...storageError, errorReason: "pool_limit" });
    expect(block().workspaceId).toBe(personal);
    expectUsed(team, usedBytes);
    // Others who can import into the space see that it failed, not which limit the importer reached.
    const alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "alice-password" });
    app.db
      .insert(workspaceMembers)
      .values({ workspaceId: personal, userId: await alice.id(), role: "editor" })
      .run();
    const theirs = (await alice.get(`/api/import/notion?workspaceId=${personal}`)).json();
    expect(theirs.job).toMatchObject(storageError);
    expect(theirs.job).not.toHaveProperty("errorReason");

    patchPolicy(app.db, team, 1, { limits: { storageBytes: usedBytes + 500 } });
    await runImport({ refresh: true });
    expect(block()).toMatchObject({ workspaceId: teamSpace, parentId: home.id });
    expectUsed(team, usedBytes + 500);
    // What a connection of the old space said of its links stays behind, as with any page that moves.
    expect(app.db.select().from(externalLinks).get()).toMatchObject({ byMember: false, provider: null, title: null, state: null });
  });

  describe("a synced block that lives in another space by now", () => {
    let alice: Client;
    let elsewhere = "";
    let home = "";
    let notes = "";
    let blockId = "";
    const syncedNote = { where: "Notes", url: "https://www.notion.so/22222222222222222222222222222222#s1" };

    /** Everything a refused move has to leave as it was: the block, its files, its link, and the storage of every space. */
    const kept = () => ({
      block: app.db.select().from(pages).where(eq(pages.id, blockId)).get(),
      files: app.db.select().from(attachments).where(eq(attachments.pageId, blockId)).all(),
      link: app.db.select().from(notionLinks).where(eq(notionLinks.pageId, blockId)).all(),
      counters: app.db.select().from(storageCounters).orderBy(storageCounters.kind, storageCounters.ownerId).all(),
      members: app.db.select().from(storageMemberCounters).orderBy(storageMemberCounters.accountId).all(),
    });
    const expectCounted = () => expect(recountStorage(app.db)).toEqual({ rows: 0, bytes: 0, netBytes: 0 });
    const addFile = (id: string, size: number, createdBy: string) =>
      app.db.insert(attachments).values({ id, pageId: blockId, filename: "secret-plan.txt", mimeType: "text/plain", size, createdBy }).run();
    const setRole = async (workspaceId: string, role: string) =>
      expect((await boris.put(`/api/workspaces/${workspaceId}/members`, { userId: await alice.id(), role })).statusCode).toBe(200);
    const share = async (pageId: string, role: string) =>
      expect((await boris.put(`/api/pages/${pageId}/shares`, { userId: await alice.id(), role })).statusCode).toBe(200);
    const move = async (pageId: string, workspaceId: string) =>
      expect((await boris.post(`/api/pages/${pageId}/move`, { workspaceId, parentId: null })).statusCode).toBe(200);

    beforeEach(async () => {
      ws = (await boris.post("/api/workspaces", { name: "Startup" })).json().workspace.id;
      elsewhere = (await boris.post("/api/workspaces", { name: "Board matters" })).json().workspace.id;
      alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "alice-password" });
      await setRole(ws, "editor");
      await runImport();
      home = getPage("Home").id;
      notes = getPage("Notes").id;
      blockId = content(home).content!.find((node) => node.type === "syncedBlock")!.attrs!.sourceId as string;
      // Home goes to the other space with its synced block. Notes, which shows a copy, and the tasks stay.
      for (const id of [notes, getPage("Tasks").id]) await move(id, ws);
      await move(home, elsewhere);
      expect((await boris.patch(`/api/pages/${home}`, { title: "Salary review" })).statusCode).toBe(200);
      const text = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Added privately" }] }] };
      await writeContent(app.collab, app.db, blockId, text);
      addFile("private-file", 500, await boris.id());
      notion.editNotes("Third notes.");
    });

    /** Notes shows what Notion says, as ordinary content, and neither it nor the report tells what is kept elsewhere. */
    const expectKeptAsContent = (job: { report: { notes: Record<string, number>; details: Record<string, unknown[]> } }) => {
      expect(job.report.notes.syncedBlock).toBe(1);
      expect(job.report.details.syncedBlock).toEqual([syncedNote]);
      const doc = JSON.stringify(content(notes));
      expect(doc).toContain("Third notes.");
      expect(doc).toContain("Shared notice");
      for (const shown of [doc, JSON.stringify(job)])
        for (const secret of [blockId, home, elsewhere, "Salary review", "Board matters", "Added privately", "secret-plan", "private-file"])
          expect(shown).not.toContain(secret);
    };

    it.each<[string, () => Promise<unknown>]>([
      ["can't open", async () => {}],
      ["can only read", () => setRole(elsewhere, "viewer")],
      ["can only comment in", () => setRole(elsewhere, "commenter")],
      ["was only given a page of", () => share(home, "full")],
      [
        "may edit but whose team keeps its pages",
        async () => {
          await setRole(elsewhere, "editor");
          app.db.insert(teams).values({ id: "closed-team", name: "Closed team" }).run();
          for (const client of [boris, alice])
            app.db
              .insert(teamMembers)
              .values({ teamId: "closed-team", userId: await client.id(), role: "member" })
              .run();
          app.db.insert(workspaceOwnership).values({ workspaceId: elsewhere, teamId: "closed-team", teamGrantsOnly: true }).run();
        },
      ],
    ])("stays there with its content and files when it is a space the person importing %s", async (_space, prepare) => {
      await prepare();
      const close = vi.spyOn(app.collab, "closePages");
      const before = kept();
      const { job } = await runImport({}, "done", alice);
      expect(job.report).toMatchObject({ updated: 1, files: 0 });
      expect(kept()).toEqual(before);
      expect(close).not.toHaveBeenCalled();
      expectKeptAsContent(job);
      expectCounted();
      // Nor does asking for every page again get it.
      const refreshed = await runImport({ refresh: true }, "done", alice);
      expect(refreshed.job.status).toBe("done");
      expect(app.db.select().from(pages).where(eq(pages.id, blockId)).get()).toMatchObject({ workspaceId: elsewhere, parentId: home });
      expect(kept().files).toEqual(before.files);
      expectCounted();
    });

    it("stays there out of the trash too, and is synced again by someone who can edit both spaces", async () => {
      expect((await boris.delete(`/api/pages/${home}`)).statusCode).toBe(200);
      const before = kept();
      const { job } = await runImport({}, "done", alice);
      // The page in the trash is imported again as a new one, whose synced block can't be the old one either.
      expect(job.report.notes.syncedBlock).toBe(2);
      expect(kept()).toEqual({ ...before, counters: expect.anything() });
      expect(JSON.stringify(content(notes))).not.toContain(blockId);
      expectCounted();

      expect((await boris.post(`/api/pages/${home}/restore`)).statusCode).toBe(200);
      const again = await runImport({ refresh: true });
      expect(again.job.report.notes.syncedBlock).toBeUndefined();
      expect(content(notes).content!.map((node) => node.attrs?.sourceId)).toContain(blockId);
    });

    it.each(["source", "destination"])("stays there when the %s closes to the person importing before it is written", async (closed) => {
      await setRole(elsewhere, "editor");
      // A task read after Notes: by then its copy was going to take the block along.
      const task = getPage("Buy paint").id;
      app.db.update(notionLinks).set({ notionEditedAt: null }).where(eq(notionLinks.pageId, task)).run();
      const before = kept();
      const shown = content(notes);
      const aliceId = await alice.id();
      const read: string[] = [];
      const blockChildren = NotionClient.prototype.blockChildren;
      vi.spyOn(NotionClient.prototype, "blockChildren").mockImplementation(async function (this: NotionClient, id) {
        if (id === IDS.task1) {
          expect(read).toContain(IDS.notes);
          // Notes waits for its synced blocks, rather than showing one that may never come.
          expect(content(notes)).toEqual(shown);
          expect((await boris.delete(`/api/workspaces/${closed === "source" ? elsewhere : ws}/members/${aliceId}`)).statusCode).toBe(200);
        }
        read.push(id);
        return blockChildren.call(this, id);
      });
      const { job } = await runImport({}, closed === "source" ? "done" : "failed", alice, boris);
      expect(read).toContain(IDS.task1);
      expect(kept()).toEqual(before);
      if (closed === "source") expectKeptAsContent(job);
      else {
        // Without the destination, nothing more is written at all.
        expect(job.error).toBe(tIn("fr", "error.notFound"));
        expect(content(notes)).toEqual(shown);
      }
      expect(JSON.stringify(job)).not.toContain("Salary review");
      expectCounted();
    });

    it("isn't written over when access ends as soon as it has moved", async () => {
      await setRole(elsewhere, "editor");
      const { files } = kept();
      const shown = content(notes);
      const member = and(eq(workspaceMembers.workspaceId, ws), eq(workspaceMembers.userId, await alice.id()));
      const close = vi.spyOn(app.collab, "closePages").mockImplementation(() => void app.db.delete(workspaceMembers).where(member).run());
      const { job } = await runImport({}, "failed", alice, boris);
      expect(close).toHaveBeenCalledOnce();
      expect(job.error).toBe(tIn("fr", "error.notFound"));
      expect(JSON.stringify(content(blockId))).toContain("Added privately");
      expect(content(notes)).toEqual(shown);
      expect(kept().files).toEqual(files);
      expectCounted();
    });

    it("gives way to ordinary content when it is deleted as soon as it has moved", async () => {
      await setRole(elsewhere, "editor");
      vi.spyOn(app.collab, "closePages").mockImplementation(() => void app.db.delete(pages).where(eq(pages.id, blockId)).run());
      const { job } = await runImport({}, "done", alice);
      expectKeptAsContent(job);
      expect(app.db.select().from(notionLinks).where(eq(notionLinks.pageId, blockId)).all()).toEqual([]);
      expectCounted();
    });

    it("isn't taken into a space that only shared a page with the person importing", async () => {
      // Boris imports: the copy in Notes brings the block back to the shared space.
      await runImport({});
      expect(kept().block).toMatchObject({ workspaceId: ws, parentId: notes });
      await share(home, "editor");
      const before = kept();
      const { job } = await runImport({ refresh: true }, "done", alice);
      expect(job.report.details.syncedBlock).toEqual([{ where: "Home", url: "https://www.notion.so/11111111111111111111111111111111#s1" }]);
      expect(kept().block).toMatchObject({ workspaceId: ws, parentId: notes });
      expect(kept().files).toEqual(before.files);
      expect(JSON.stringify(content(home))).toContain("Shared notice");
      expect(JSON.stringify(content(home))).not.toContain(blockId);
      expect(JSON.stringify(content(notes))).toContain(blockId);
      expectCounted();
    });

    it("moves with its files for someone who may move pages between both, who gets them counted once", async () => {
      await setRole(elsewhere, "editor");
      const [aliceId, borisId] = [await alice.id(), await boris.id()];
      const team = { kind: "team", id: "synced-team" } as const;
      app.db.insert(teams).values({ id: team.id, name: "Synced team" }).run();
      for (const userId of [aliceId, borisId]) app.db.insert(teamMembers).values({ teamId: team.id, userId, role: "member" }).run();
      app.db.insert(workspaceOwnership).values({ workspaceId: ws, teamId: team.id }).run();
      addFile("from-alice", 60, aliceId);
      addFile("from-boris", 40, borisId);
      const used = (accountId: string) => readMemberStorage(app.db, team.id).find((member) => member.accountId === accountId)!.usedBytes;
      app.db.insert(storageAllocations).values({ teamId: team.id, accountId: borisId, bytes: 39 }).run();
      const total = storageUsage(app.db, team).usedBytes;
      const instanceTotal = storageUsage(app.db, instance).usedBytes;
      const start = { alice: used(aliceId), boris: used(borisId) };

      // Boris's part is too small for his file, whoever moves it: nothing changes, and Alice isn't told why.
      app.db
        .update(storageAllocations)
        .set({ bytes: start.boris + 39 })
        .run();
      const before = kept();
      const refused = await runImport({}, "failed", alice);
      expect(refused.job).toMatchObject(storageError);
      expect(refused.job).not.toHaveProperty("errorReason");
      expect(kept()).toEqual(before);
      expectCounted();

      app.db
        .update(storageAllocations)
        .set({ bytes: start.boris + 40 })
        .run();
      const close = vi.spyOn(app.collab, "closePages");
      // Someone has the block open meanwhile.
      const open = await app.collab.openDirectConnection(blockId);
      const { job } = await runImport({}, "done", alice);
      await open.disconnect();
      expect(JSON.stringify(content(blockId))).toContain("Shared notice");
      expect(JSON.stringify(content(blockId))).not.toContain("Added privately");
      expect(job.report.notes.syncedBlock).toBeUndefined();
      expect(kept().block).toMatchObject({ workspaceId: ws, parentId: notes });
      expect(kept().files).toEqual(before.files);
      expect(content(notes).content!.map((node) => node.attrs?.sourceId)).toContain(blockId);
      // People of the space it left can't go on editing it.
      expect(close.mock.calls).toEqual([[[blockId]]]);
      // The first file is older than the team's membership: it counts for the team alone.
      expect({ alice: used(aliceId), boris: used(borisId) }).toEqual({ alice: start.alice + 60, boris: start.boris + 40 });
      expectUsed(team, total + 600);
      expectUsed(instance, instanceTotal);
      expectCounted();

      // Notes imported again on its own: the block is where it belongs, and nothing counts twice.
      close.mockClear();
      app.db.update(notionLinks).set({ notionEditedAt: null }).where(eq(notionLinks.pageId, notes)).run();
      await runImport({}, "done", alice);
      expect(kept().block).toMatchObject({ workspaceId: ws, parentId: notes });
      expect(close).not.toHaveBeenCalled();
      expectUsed(team, total + 600);
      // With its original's page, it goes back there and out of the team's storage.
      await runImport({ refresh: true }, "done", alice);
      expect(kept().block).toMatchObject({ workspaceId: elsewhere, parentId: home });
      expect(kept().files).toEqual(before.files);
      expect({ alice: used(aliceId), boris: used(borisId) }).toEqual(start);
      expectUsed(team, total);
      expectUsed(instance, instanceTotal);
      expectCounted();
    });

    it("links to a page out of reach without its name", async () => {
      await move(notes, elsewhere);
      expect((await boris.patch(`/api/pages/${notes}`, { title: "Layoff list" })).statusCode).toBe(200);
      await move(home, ws);
      await runImport({ refresh: true }, "done", alice);
      const doc = JSON.stringify(content(home));
      expect(doc).toContain(notes);
      expect(doc).toContain(JSON.stringify({ type: "pageLink", attrs: { pageId: notes } }));
      expect(doc).not.toContain("Layoff list");
      expect(getPage("Layoff list")).toMatchObject({ id: notes, workspaceId: elsewhere });
    });
  });

  describe("when access changes while it runs", () => {
    let alice: Client;
    let aliceId = "";
    let personal = "";

    /** Everything an import writes. */
    const written = () => ({
      pages: app.db.select().from(pages).orderBy(pages.id).all(),
      columns: app.db.select().from(databaseProperties).orderBy(databaseProperties.id).all(),
      views: app.db.select().from(databaseViews).orderBy(databaseViews.id).all(),
      links: app.db.select().from(notionLinks).orderBy(notionLinks.notionId).all(),
      columnLinks: app.db.select().from(notionPropertyLinks).orderBy(notionPropertyLinks.propertyId).all(),
      files: app.db.select().from(attachments).orderBy(attachments.id).all(),
      icons: app.db.select().from(customIcons).orderBy(customIcons.id).all(),
      counters: app.db.select().from(storageCounters).orderBy(storageCounters.kind, storageCounters.ownerId).all(),
      reservations: app.db.select().from(storageReservations).all(),
    });
    /** No file without its row, nor the other way round; and the counters say what the rows do. */
    const expectNothingLeftBehind = () => {
      const { files, icons } = written();
      const onDisk = (dir: string) => (fs.existsSync(dir) ? fs.readdirSync(dir).sort() : []);
      expect(onDisk(uploadsDir(app.config.dataDir))).toEqual(files.map(({ id }) => id));
      expect(onDisk(iconsDir(app.config.dataDir))).toEqual(icons.map(({ file }) => file).sort());
      expect(written().reservations).toEqual([]);
      expect(recountStorage(app.db)).toEqual({ rows: 0, bytes: 0, netBytes: 0 });
    };
    const sources = (node: ProseMirrorNode): string[] => [
      ...(node.type === "syncedBlock" ? [node.attrs!.sourceId as string] : []),
      ...(node.content ?? []).flatMap(sources),
    ];
    /** Synced blocks shown by a page and that aren't there. */
    const missingBlocks = () => {
      const all = app.db.select({ id: pages.id, kind: pages.kind, c: pages.contentJson }).from(pages).all();
      const blocks = new Set(all.filter(({ kind }) => kind === "block").map(({ id }) => id));
      return all.flatMap(({ c }) => (c ? sources(c as ProseMirrorNode) : [])).filter((id) => !blocks.has(id));
    };

    type Once = (run: () => Promise<void>) => () => boolean;
    type Read = "me" | "users" | "propertyItems" | "blockChildren" | "download";
    /** Runs something once, as an answer of Notion comes in. Tells whether it did. */
    const onAnswer =
      (method: Read, which: (arg: string) => boolean = () => true): Once =>
      (run) => {
        let done = false;
        const answer = NotionClient.prototype[method] as (...args: unknown[]) => Promise<unknown>;
        vi.spyOn(NotionClient.prototype, method as "users").mockImplementation(async function (this: NotionClient, ...args: unknown[]) {
          const result = await answer.apply(this, args);
          if (!done && which(String(args[0]))) {
            done = true;
            await run();
          }
          return result as never;
        });
        return () => done;
      };
    /** The same, once a file is stored and before it is published. */
    const onStoredFile: Once = (run) => {
      let done = false;
      const store = fileStore(app.config.dataDir);
      const put = store.putBuffer.bind(store);
      vi.spyOn(store, "putBuffer").mockImplementationOnce(async (...args) => {
        await put(...args);
        done = true;
        await run();
      });
      return () => done;
    };

    const setRole = async (role: string) => expect((await boris.put(`/api/workspaces/${ws}/members`, { userId: aliceId, role })).statusCode).toBe(200);
    const leave = async () => expect((await boris.delete(`/api/workspaces/${ws}/members/${aliceId}`)).statusCode).toBe(200);
    const takeAway = async (title: string) =>
      expect((await boris.post(`/api/pages/${getPage(title).id}/move`, { workspaceId: personal, parentId: null })).statusCode).toBe(200);
    const unfinished = () =>
      app.db
        .select({ title: pages.title })
        .from(notionLinks)
        .innerJoin(pages, eq(pages.id, notionLinks.pageId))
        .where(and(isNull(notionLinks.notionEditedAt), ne(pages.kind, "block")))
        .all()
        .map(({ title }) => title)
        .sort();
    const outOfReach = { status: "failed", error: tIn("fr", "error.notFound") };

    beforeEach(async () => {
      personal = ws;
      ws = (await boris.post("/api/workspaces", { name: "Shared import" })).json().workspace.id;
      alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.test", password: "fixture-password" });
      aliceId = await alice.id();
      await setRole("editor");
      notion.setNotesIcon(`${NOTION_FILE_ORIGIN}/files/pic.png?notes=1&replacement=1`);
      // The second task also has an option its column doesn't list, met after its relation was asked from Notion.
      const queryDatabase = NotionClient.prototype.queryDatabase;
      vi.spyOn(NotionClient.prototype, "queryDatabase").mockImplementation(async function (this: NotionClient, id) {
        const rows = await queryDatabase.call(this, id);
        const plumber = rows.find((row) => row.id === IDS.task2);
        if (plumber) plumber.properties.Tags = { id: "tg", type: "multi_select", multi_select: [{ id: "t9", name: "late", color: "red" }] };
        return rows;
      });
    });

    it.each<[string, Once]>([
      ["any page is made", onAnswer("users")],
      ["a row gets its values and a new option", onAnswer("propertyItems")],
      ["an icon is saved", onAnswer("download", (url) => url.includes("notes=1"))],
      ["a cover is stored", onAnswer("download", (url) => url.includes("cover.png"))],
      ["a stored file is published", onStoredFile],
      ["a page gets its content", onAnswer("blockChildren", (id) => id === IDS.home)],
      ["waiting pages get their synced blocks", onAnswer("blockChildren", (id) => id === IDS.house)],
    ])("writes nothing more once the importer has left the space before %s, and finishes later", async (_moment, once) => {
      let before: ReturnType<typeof written> | undefined;
      const reached = once(async () => {
        await leave();
        before = written();
      });
      const { lastImportAt, job } = await runImport(undefined, "failed", alice, boris);
      expect(reached()).toBe(true);
      expect(job).toMatchObject(outOfReach);
      expect(job).not.toHaveProperty("errorCode");
      expect(lastImportAt).toBeNull();
      // Reserved while the file was on its way.
      expect({ ...written(), counters: null, reservations: null }).toEqual({ ...before!, counters: null, reservations: null });
      expectNothingLeftBehind();
      expect(missingBlocks()).toEqual([]);
      expect((await alice.get(`/api/import/notion?workspaceId=${ws}`)).statusCode).toBe(404);

      // Back in the space, the import goes on from there without duplicates.
      await setRole("editor");
      await runImport({}, "done", alice);
      const titles = (await tree()).map(({ title }) => title).sort();
      expect(titles).toEqual(["Glossary", "Home", "Notes", "Projects", "Tasks"]);
      const tasks = await getDb(getPage("Tasks").id);
      expect(tasks.rows.map(({ title }) => title).sort()).toEqual(["Buy paint", "Call plumber"]);
      const late = prop(tasks, "Tags").config.options!.filter(({ name }) => name === "late");
      expect(late).toHaveLength(1);
      expect(tasks.rows.find(({ title }) => title === "Call plumber")!.values[prop(tasks, "Tags").id]).toEqual([late[0]!.id]);
      expect(JSON.stringify(content(getPage("Home").id))).toContain("Welcome");
      expect(sources(content(getPage("Notes").id))).toHaveLength(2);
      expect(getPage("Notes").icon).toMatch(/^icon:/);
      expect(unfinished()).toEqual([]);
      expect(missingBlocks()).toEqual([]);
      expectNothingLeftBehind();
    });

    it("doesn't mark pages as finished when the importer leaves after the last of them is written", async () => {
      const stored = app.collab.storeHooks.onStored;
      let left = false;
      app.collab.storeHooks.onStored = (pageId, json) => {
        stored?.(pageId, json);
        // Notes waits for its synced blocks: it comes last.
        if (left || pageId !== getPage("Notes").id) return;
        left = true;
        app.db
          .delete(workspaceMembers)
          .where(and(eq(workspaceMembers.workspaceId, ws), eq(workspaceMembers.userId, aliceId)))
          .run();
      };
      const { lastImportAt, job } = await runImport(undefined, "failed", alice, boris);
      expect(left).toBe(true);
      expect(job).toMatchObject(outOfReach);
      expect(lastImportAt).toBeNull();
      expect(JSON.stringify(content(getPage("Notes").id))).toContain("First notes.");
      expect(unfinished()).toHaveLength(8);
    });

    it.each<[string, () => Promise<unknown>]>([
      ["may only read the space", () => setRole("viewer")],
      ["may only comment in the space", () => setRole("commenter")],
      ["has a disabled account", async () => expect((await boris.patch(`/api/admin/users/${aliceId}`, { disabled: true })).statusCode).toBe(200)],
      ["finds the page it goes under in the trash", async () => expect((await boris.delete(`/api/pages/${getPage("Imports").id}`)).statusCode).toBe(200)],
      ["finds the page it goes under in another space", () => takeAway("Imports")],
    ])("stops when the importer now %s", async (_change, change) => {
      const parentId = await alice.createPage(ws, "Imports");
      let before: ReturnType<typeof written> | undefined;
      const reached = onAnswer(
        "blockChildren",
        (id) => id === IDS.notes,
      )(async () => {
        await change();
        before = written();
      });
      const { job } = await runImport({ token: "secret_good_token", parentId }, "failed", alice, boris);
      expect(reached()).toBe(true);
      expect(job).toMatchObject(outOfReach);
      expect(written()).toEqual(before);
      expect(JSON.stringify(content(getPage("Home").id))).toContain("Welcome");
      expect(getPage("Notes").contentJson).toBeNull();
      expect(missingBlocks()).toEqual([]);
      expectNothingLeftBehind();
    });

    it.each<[title: string, left: string[], when: string, once: Once]>([
      ["Notes", ["Notes"], "its content is read", onAnswer("blockChildren", (id) => id === IDS.notes)],
      ["Notes", ["Notes"], "its icon is copied", onAnswer("download", (url) => url.includes("notes=1"))],
      // Everything in it goes along.
      ["Home", ["Buy paint", "Call plumber", "Home", "Notes"], "its cover is stored", onStoredFile],
      ["Tasks", ["Call plumber", "Tasks"], "its rows get their values", onAnswer("propertyItems")],
    ])("leaves %s alone, with %j to finish, when it goes to a private space as %s", async (title, left, _when, once) => {
      let before: ReturnType<typeof written> | undefined;
      const moved = () => new Set(before!.pages.filter(({ workspaceId }) => workspaceId === personal).map(({ id }) => id));
      const reached = once(async () => {
        await takeAway(title);
        before = written();
      });
      const { job } = await runImport(undefined, "done", alice);
      expect(reached()).toBe(true);
      const there = ({ pages, files }: ReturnType<typeof written>) => ({
        pages: pages.filter(({ workspaceId }) => workspaceId === personal),
        files: files.filter(({ pageId }) => moved().has(pageId)),
      });
      expect(there(written())).toEqual(there(before!));
      expect(unfinished()).toEqual(expect.arrayContaining(left));
      // The rest of the import went on.
      expect(getPage("Projects").icon).toMatch(/^icon:/);
      expect(unfinished()).not.toContain("Projects");
      expect(JSON.stringify(job)).not.toContain(personal);
      expect(missingBlocks()).toEqual([]);
      expectNothingLeftBehind();

      // Someone who can edit it there finishes it.
      await runImport({});
      expect(unfinished()).toEqual([]);
      expect(getPage(title).workspaceId).toBe(personal);
      expect(JSON.stringify(content(getPage("Notes").id))).toContain("First notes.");
      expect((await getDb(getPage("Tasks").id)).rows).toHaveLength(2);
      expect(missingBlocks()).toEqual([]);
      expectNothingLeftBehind();
    });

    it("counts a page it had to leave alone as unchanged", async () => {
      await runImport(undefined, "done", alice);
      notion.editNotes("Second notes.");
      onAnswer("blockChildren", (id) => id === IDS.notes)(() => takeAway("Notes"));
      const { job } = await runImport({}, "done", alice);
      expect(job.report).toMatchObject({ updated: 0, unchanged: 8 });
      expect(JSON.stringify(content(getPage("Notes").id))).toContain("First notes.");
      expect(unfinished()).toEqual(["Notes"]);
    });

    it("still fills in a page put in the trash meanwhile, files included, so it can be restored", async () => {
      onStoredFile(async () => expect((await boris.delete(`/api/pages/${getPage("Home").id}`)).statusCode).toBe(200));
      const { job } = await runImport(undefined, "done", alice);
      expect(job.report.files).toBe(2);
      const home = getPage("Home");
      expect(home.deletedAt).not.toBeNull();
      expect((await boris.post(`/api/pages/${home.id}/restore`)).statusCode).toBe(200);
      expect((await boris.get(home.cover!)).rawPayload).toHaveLength(fixtureImageBytes);
      expect(JSON.stringify(content(home.id))).toContain("Welcome");
      expectNothingLeftBehind();
    });

    it("shows no missing synced block in the pages of an import that stops halfway", async () => {
      onAnswer(
        "blockChildren",
        (id) => id === IDS.task1,
      )(async () => {
        throw new Error("Stopped on purpose");
      });
      const { job } = await runImport(undefined, "failed", alice);
      expect(job.error).toBe("Stopped on purpose");
      expect(sources(content(getPage("Home").id))).toHaveLength(1);
      expect(missingBlocks()).toEqual([]);
      await runImport({}, "done", alice);
      expect(sources(content(getPage("Notes").id))).toHaveLength(2);
      expect(missingBlocks()).toEqual([]);
    });

    it("keeps a synced block inside another one", async () => {
      const blockChildren = NotionClient.prototype.blockChildren;
      vi.spyOn(NotionClient.prototype, "blockChildren").mockImplementation(async function (this: NotionClient, id) {
        const blocks = await blockChildren.call(this, id);
        const inner = { object: "block", id: "s3", type: "synced_block", has_children: true, synced_block: { synced_from: { block_id: "s9" } } } as const;
        return id === "s1" ? [...blocks, inner] : blocks;
      });
      const { job } = await runImport(undefined, "done", alice);
      expect(job.report.notes.syncedBlock).toBeUndefined();
      const [outer] = sources(content(getPage("Home").id));
      const [inner] = sources(content(outer!));
      expect(JSON.stringify(content(outer!))).toContain("Shared notice");
      expect(JSON.stringify(content(inner!))).toContain("From elsewhere");
      expect(sources(content(getPage("Notes").id))).toEqual([outer, inner]);
      expect(missingBlocks()).toEqual([]);
    });

    it.each<[string, number, () => Promise<unknown>]>([
      ["left the space", 404, () => leave()],
      ["signed out", 401, () => alice.post("/api/auth/logout")],
    ])("isn't started, nor its token saved, for someone who %s while Notion checked it", async (_change, status, change) => {
      const reached = onAnswer("me")(async () => void (await change()));
      const res = await alice.post("/api/import/notion", { workspaceId: ws, token: "secret_good_token" });
      expect(reached()).toBe(true);
      expect(res.statusCode, res.body).toBe(status);
      expect((await boris.get(`/api/import/notion?workspaceId=${ws}`)).json()).toEqual({ connected: false, lastImportAt: null, job: null });
      expect(await tree()).toEqual([]);
    });
  });

  it("stops where it is once administrators switch the import off, and carries on when it is on again", async () => {
    const turn = async (enabled: boolean) => void (await boris.patch("/api/admin/plugins/core_notion_import", { enabled }));
    const blockChildren = NotionClient.prototype.blockChildren;
    const reading = vi.spyOn(NotionClient.prototype, "blockChildren").mockImplementation(async function (this: NotionClient, id) {
      const blocks = await blockChildren.call(this, id);
      if (reading.mock.calls.length === 1) await turn(false);
      return blocks;
    });
    expect((await boris.post("/api/import/notion", { workspaceId: ws, token: "secret_good_token" })).statusCode).toBe(200);
    await vi.waitFor(() => expect(app.plugins.moduleOn("core_notion_import")).toBe(false));
    expect((await boris.get(`/api/import/notion?workspaceId=${ws}`)).statusCode).toBe(404);
    await new Promise((resolve) => setTimeout(resolve, 100));
    const written = () => app.db.select({ id: pages.id }).from(pages).where(isNull(pages.contentJson)).all().length;
    const waiting = written();
    expect(waiting).toBeGreaterThan(0);

    await turn(true);
    const stopped = (await boris.get(`/api/import/notion?workspaceId=${ws}`)).json();
    expect(stopped).toMatchObject({ connected: true, lastImportAt: null, job: { status: "failed" } });
    // The saved secret and what was imported are still there.
    const made = (await tree()).map((page) => page.id);
    await runImport({});
    expect((await tree()).map((page) => page.id)).toEqual(expect.arrayContaining(made));
    expect(written()).toBeLessThan(waiting);
  });

  it("refuses bad tokens and people outside the space", async () => {
    const bad = await boris.post("/api/import/notion", { workspaceId: ws, token: "secret_wrong" });
    expect(bad.statusCode).toBe(400);
    expect(bad.json().code ?? bad.json().error).toBeDefined();
    expect((await boris.post("/api/import/notion", { workspaceId: ws })).statusCode).toBe(400);
    const alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "alice-password" });
    expect((await alice.post("/api/import/notion", { workspaceId: ws, token: "secret_good_token" })).statusCode).toBe(404);
    expect((await alice.get(`/api/import/notion?workspaceId=${ws}`)).statusCode).toBe(404);
  });
});
