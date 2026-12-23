import fs from "node:fs";
import http from "node:http";
import https from "node:https";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { tIn, type DatabaseData, type DatabaseProperty } from "@nibloft/shared";
import { eq } from "drizzle-orm";
import { attachments, customIcons, databaseProperties, pages, teamMembers, teams, workspaceMembers, workspaceOwnership } from "../src/db/schema.js";
import type { ProseMirrorNode } from "../src/collab.js";
import { NotionClient } from "../src/notion/api.js";
import { patchPolicy, type PolicyScope } from "../src/policy.js";
import { iconsDir } from "../src/routes/icons.js";
import { storageUsage } from "../src/storage-quota.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { fakeNotion, IDS, NOTION_FILE_ORIGIN } from "./notion-fake.js";

let app: FastifyInstance;
let boris: Client;
let notion: ReturnType<typeof fakeNotion>;
let ws = "";

beforeEach(async () => {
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
});
afterEach(async () => {
  vi.restoreAllMocks();
  await app.close();
  await notion.stop();
});

async function runImport(body: Record<string, unknown> = { token: "secret_good_token" }, expected = "done", who = boris) {
  const res = await who.post("/api/import/notion", { workspaceId: ws, ...body });
  expect(res.statusCode, res.body).toBe(200);
  for (let i = 0; i < 200; i++) {
    const status = (await who.get(`/api/import/notion?workspaceId=${ws}`)).json();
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
