import { randomBytes } from "node:crypto";
import type { NewItemDatabase, NewItemSettings, SimilarItem } from "@nibloft/shared/new-item";
import type { PageRole } from "@nibloft/shared";
import type { PresentationDocument } from "@nibloft/shared/presentation";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { setAccessColumn } from "../src/access-columns.js";
import { createSession, SESSION_COOKIE } from "../src/auth/sessions.js";
import { writeInitialContent } from "../src/collab.js";
import { pagePermissions } from "../src/db/schema.js";
import { insertUser } from "../src/users.js";
import { Client, makeApp, setupAdmin, usePartialDatabases } from "./helpers.js";

/** The "New item" window's questions: which databases, what of one, whom to offer, what reads alike, and files. */
let app: FastifyInstance;
let owner: Client;
let space: string;
let projects: { id: string; key: string };
let issues: string;
let project: { id: string; twin: string };
let kind: { id: string; bug: string; task: string };
let status: { id: string; web: string; app: string };
let assignee: string;
let note: string;
let key: string;
let web: string;
let mobile: string;
let bugTemplate: string;
let webTemplate: string;

const ok = <T = any>(res: LightMyRequestResponse, code = 200): T => {
  expect(res.statusCode, res.body).toBe(code);
  return res.json();
};
const db = (id: string) => `/api/databases/${id}`;
const newDatabase = async (title: string, parentId: string | null = null) => ok(await owner.post("/api/databases", { workspaceId: space, parentId, title })).database.id as string;
const column = async (databaseId: string, name: string, type: string, config = {}, twoWay = false) =>
  ok(await owner.post(`${db(databaseId)}/properties`, { name, type, config, twoWay })).property;
const meaning = async (databaseId: string, propertyId: string, body: Record<string, unknown>) =>
  ok(await owner.put(`${db(databaseId)}/properties/${propertyId}/meaning`, body)).property;
const add = async (databaseId: string, body: Record<string, unknown> = {}) => ok(await owner.post(`${db(databaseId)}/rows`, body)).row.id as string;
const template = async (title: string, values: Record<string, unknown>, text?: string) => {
  const id = ok(await owner.post(`${db(issues)}/templates`)).template.id as string;
  ok(await owner.patch(`${db(issues)}/rows/${id}`, { title, values }));
  if (text) writeInitialContent(app.db, id, { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] });
  return id;
};

let people = 0;
function person(role: "member" | "guest" = "member", shares: Record<string, PageRole> = {}) {
  const name = `new-item-${++people}`;
  const { id } = app.db.transaction((tx) => insertUser(tx, { name, email: `${name}@example.test`, role, locale: "en", passwordHash: "fixture" }));
  const browser = new Client(app);
  browser.cookie = `${SESSION_COOKIE}=${createSession(app.db, id).token}`;
  for (const [pageId, given] of Object.entries(shares)) app.db.insert(pagePermissions).values({ pageId, userId: id, role: given }).run();
  return { id, name, browser };
}

const databasesOf = async (who: Client) => ok<{ databases: NewItemDatabase[] }>(await who.get("/api/new-item/databases")).databases;
const settingsOf = async (who: Client, databaseId = issues) => ok<{ settings: NewItemSettings }>(await who.get(`/api/new-item/databases/${databaseId}`)).settings;
const similar = async (who: Client, title: string, databaseId = issues) =>
  ok<{ items: SimilarItem[] }>(await who.get(`/api/new-item/databases/${databaseId}/similar?${new URLSearchParams({ title })}`)).items;
const offered = async (who: Client, of?: string) =>
  ok<{ people: { name: string }[] }>(await who.get(`/api/new-item/databases/${issues}/people${of ? `?project=${of}` : ""}`)).people.map(({ name }) => name);
const textOf = async (pageId: string) => ok<{ markdown: string }>(await owner.get(`/api/pages/${pageId}/content`)).markdown;

beforeAll(async () => {
  usePartialDatabases();
  app = await makeApp();
  owner = await setupAdmin(app);
  space = ok(await owner.post("/api/workspaces", { name: "Development" })).workspace.id;
  const projectList = await newDatabase("Projects");
  projects = { id: projectList, key: (await column(projectList, "Key", "text")).id };
  issues = await newDatabase("Issues");
  const relation = await column(issues, "Project", "relation", { databaseId: projects.id }, true);
  await meaning(issues, relation.id, { single: true });
  project = { id: relation.id, twin: relation.config.twinPropertyId };
  web = await add(projects.id, { title: "Website", values: { [projects.key]: "WEB" } });
  mobile = await add(projects.id, { title: "Mobile app", values: { [projects.key]: "APP" } });

  const kinds = await column(issues, "Type", "select", {
    options: [
      { id: "task", name: "Task" },
      { id: "bug", name: "Bug" },
    ],
  });
  kind = { id: kinds.id, task: "task", bug: "bug" };
  await meaning(issues, kind.id, { meaning: ["tracker.type"] });
  const states = await column(issues, "Status", "status", {
    options: [
      { id: "web_open", name: "Open on the web", group: "todo", when: { propertyId: project.id, isAnyOf: [web] } },
      { id: "app_open", name: "Open in the app", group: "todo", when: { propertyId: project.id, isAnyOf: [mobile] } },
    ],
  });
  status = { id: states.id, web: "web_open", app: "app_open" };
  assignee = (await column(issues, "Assignee", "person")).id;
  note = (await column(issues, "Note", "text")).id;
  key = (await column(issues, "Key", "unique_id")).id;
  await meaning(issues, key, { numberBy: { relationPropertyId: project.id, keyPropertyId: projects.key, prefix: "GEN" } });

  await template("Task", { [kind.id]: kind.task });
  bugTemplate = await template("Bug report", { [kind.id]: kind.bug, [note]: "Steps first" }, "Steps to reproduce");
  webTemplate = await template("Website item", { [project.id]: [web] });
  const ownerId = await owner.id();
  app.db.transaction((tx) => setAccessColumn(tx, ownerId, issues, project.id, {}), { behavior: "immediate" });
});
afterAll(() => app.close());

describe("which databases", () => {
  it("lists those somebody may make rows in, and no other", async () => {
    const page = await owner.createPage(space, "Templates");
    const gone = await newDatabase("Thrown away");
    ok(await owner.delete(`/api/pages/${gone}`));
    const inTemplate = await newDatabase("Inside a template", page);
    app.db.$client.prepare("UPDATE pages SET template = 1 WHERE id = ?").run(page);

    const titles = (await databasesOf(owner)).map(({ title }) => title);
    expect(titles).toContain("Issues");
    expect(titles).not.toContain("Thrown away");
    expect((await databasesOf(owner)).map(({ id }) => id)).not.toContain(inTemplate);

    const viewer = person("member", { [issues]: "viewer" });
    expect(await databasesOf(viewer.browser)).toEqual([]);
    expect((await databasesOf(person("member", { [issues]: "editor" }).browser)).map(({ id }) => id)).toEqual([issues]);
  });

  it("lists a database with the projects somebody may make items in", async () => {
    const editor = person("member", { [web]: "editor", [mobile]: "viewer" });
    expect(await databasesOf(editor.browser)).toMatchObject([{ id: issues, partial: true, createIn: [web] }]);
    expect(await databasesOf(person("member", { [web]: "viewer" }).browser)).toEqual([]);
  });

  it("answers whoever may make no row like a database that doesn't exist", async () => {
    for (const who of [person("member"), person("member", { [issues]: "viewer" }), person("member", { [web]: "viewer" })])
      for (const path of ["", "/people", "/similar?title=Login"]) expect((await who.browser.get(`/api/new-item/databases/${issues}${path}`)).statusCode, path).toBe(404);
    expect((await owner.get("/api/new-item/databases/nothing")).statusCode).toBe(404);
  });
});

describe("the settings of one database", () => {
  it("says which columns are the project and the type, and what the templates fill in", async () => {
    const settings = await settingsOf(owner);
    expect(settings.leading).toEqual({ project: project.id, type: kind.id });
    expect(settings.templates.map(({ title }) => title)).toEqual(["Task", "Bug report", "Website item"]);
    expect(settings.templates.find(({ id }) => id === bugTemplate)!.values).toEqual({ [kind.id]: kind.bug, [note]: "Steps first" });
    expect(settings.templates.find(({ id }) => id === webTemplate)!.values).toEqual({ [project.id]: [web] });
    expect(settings.related[web]).toMatchObject({ title: "Website" });
    expect(settings.createIn).toBeUndefined();
    expect(JSON.stringify(settings)).not.toContain("rows");
  });

  it("names no template, project or option of a project that isn't theirs", async () => {
    const editor = person("member", { [mobile]: "editor" });
    const settings = await settingsOf(editor.browser);
    expect(settings.createIn).toEqual([mobile]);
    expect(settings.accessPropertyId).toBe(project.id);
    expect(settings.templates).toEqual([]);
    const options = settings.properties.find(({ id }) => id === status.id)!.config.options!.map(({ id }) => id);
    expect(options).toEqual([status.app]);
    expect(JSON.stringify(settings)).not.toContain(web);
    expect(JSON.stringify(settings)).not.toContain("Website");
  });

  it("presets no option that the reader isn't told of", async () => {
    const mixed = await template("Mixed up", { [project.id]: [mobile], [status.id]: status.web });
    const editor = person("member", { [mobile]: "editor" });
    const settings = await settingsOf(editor.browser);
    expect(settings.templates.find((one) => one.id === mixed)!.values).toEqual({ [project.id]: [mobile] });
    expect(JSON.stringify(settings)).not.toContain(status.web);
    ok(await owner.delete(`/api/pages/${mixed}`));
  });

  it("names no person or row in a template that the reader doesn't know of", async () => {
    const hidden = await newDatabase("Hidden");
    const secret = await add(hidden, { title: "Secret customer" });
    const customer = (await column(issues, "Customer", "relation", { databaseId: hidden })).id;
    const other = person();
    const id = await template("With a customer", { [customer]: [secret], [assignee]: [other.id] });
    const guest = person("guest", { [issues]: "editor" });
    const settings = await settingsOf(guest.browser);
    expect(settings.templates.find((one) => one.id === id)!.values).toEqual({});
    expect(JSON.stringify(settings)).not.toContain(secret);
    expect(JSON.stringify(settings)).not.toContain(other.name);
    expect((await settingsOf(owner)).people[other.id]).toBe(other.name);
    ok(await owner.delete(`/api/pages/${id}`));
    ok(await owner.delete(`${db(issues)}/properties/${customer}`));
  });

  it("tells an editor of the items alone no more than the database does", async () => {
    const hidden = await newDatabase("Hidden orders");
    const view = ok(await owner.get(db(hidden))).database.views[0].id as string;
    const before = ok(await owner.get(`${db(issues)}/presentation`));
    const document = withFiles();
    document.layouts[0]!.tabs[0]!.main.push({ id: "orders", kind: "view", title: "Hidden section", folded: false, databaseId: hidden, viewId: view });
    ok(await owner.put(`${db(issues)}/presentation`, { baseVersion: before.version ?? 0, document }));
    // Options offered for projects, and a section of a database: they can open neither.
    const editor = person("member", { [issues]: "editor" });
    const settings = await settingsOf(editor.browser);
    const opened = ok(await editor.browser.get(db(issues)));
    expect(settings.properties).toEqual(opened.database.properties);
    expect(settings.presentation).toEqual(opened.presentation.document);
    for (const told of [web, mobile, "Hidden section", hidden]) expect(JSON.stringify(settings)).not.toContain(told);
    const { version } = ok(await owner.get(`${db(issues)}/presentation`));
    ok(await owner.put(`${db(issues)}/presentation`, { baseVersion: version, document: before.document ?? { format: 1, layouts: [], properties: {} } }));
  });

  it("doesn't name a default template of another project", async () => {
    ok(await owner.put(`${db(issues)}/default-template`, { templateId: webTemplate }));
    expect((await settingsOf(owner)).defaultTemplateId).toBe(webTemplate);
    expect((await settingsOf(person("member", { [mobile]: "editor" }).browser)).defaultTemplateId).toBeNull();
    ok(await owner.put(`${db(issues)}/default-template`, { templateId: null }));
  });
});

const withFiles = (): PresentationDocument => ({
  format: 1,
  layouts: [
    {
      id: "layout",
      name: "",
      tabs: [
        {
          id: "tab",
          name: "",
          main: [
            { id: "text", kind: "text", title: "", folded: false },
            { id: "files", kind: "files", title: "", folded: false },
          ],
          side: [],
        },
      ],
    },
  ],
  properties: {},
});

describe("similar items", () => {
  let inWeb: string;
  let inApp: string;
  beforeAll(async () => {
    inWeb = await add(issues, { title: "Login button does nothing", values: { [project.id]: [web] } });
    inApp = await add(issues, { title: "Login fails on the phone", values: { [project.id]: [mobile] } });
    await add(issues, { title: "Export as a spreadsheet", values: { [project.id]: [web] } });
  });

  it("finds rows whose titles read alike, with their keys, three at most", async () => {
    const found = await similar(owner, "login button broken");
    expect(found.map(({ id }) => id)).toEqual([inWeb]);
    expect(found[0]!.key).toMatch(/^WEB-\d+$/);
    expect((await similar(owner, "Login")).map(({ id }) => id).sort()).toEqual([inWeb, inApp].sort());
    expect(await similar(owner, "Lo")).toEqual([]);
    expect(await similar(owner, "Something else entirely")).toEqual([]);
    for (let i = 0; i < 4; i++) await add(issues, { title: `Printing is slow ${i}` });
    expect(await similar(owner, "Printing is slow")).toHaveLength(3);
  });

  it("leaves out templates and rows in the trash", async () => {
    expect(await similar(owner, "Bug report")).toEqual([]);
    const thrown = await add(issues, { title: "Vanishing invoice" });
    expect((await similar(owner, "Vanishing invoice")).map(({ id }) => id)).toEqual([thrown]);
    ok(await owner.post(`${db(issues)}/rows/delete`, { ids: [thrown] }));
    expect(await similar(owner, "Vanishing invoice")).toEqual([]);
  });

  it("never shows a row that the person can't read", async () => {
    const editor = person("member", { [mobile]: "editor" });
    const found = await similar(editor.browser, "Login");
    expect(found.map(({ id }) => id)).toEqual([inApp]);
    expect(JSON.stringify(await similar(editor.browser, "Login button does nothing"))).not.toContain(inWeb);
  });
});

describe("people for a person column", () => {
  it("offers those who could read the item: of the database, or of its project", async () => {
    const inDatabase = person("member", { [issues]: "viewer" });
    const inWeb = person("member", { [web]: "viewer" });
    const nobody = person();
    const forWeb = await offered(owner, web);
    expect(forWeb).toEqual(expect.arrayContaining([inDatabase.name, inWeb.name]));
    expect(forWeb).not.toContain(nobody.name);
    expect(await offered(owner, mobile)).not.toContain(inWeb.name);
    expect(await offered(owner)).not.toContain(inWeb.name);
  });

  it("doesn't say who has a project to somebody who can't make items there", async () => {
    // Known to the editor from the app project, so only the question about the other one could tell of the web.
    const inBoth = person("member", { [web]: "viewer", [mobile]: "viewer" });
    const editor = person("member", { [mobile]: "editor" });
    expect(await offered(editor.browser, mobile)).toEqual(expect.arrayContaining([editor.name, inBoth.name]));
    expect(await offered(editor.browser, web)).not.toContain(inBoth.name);
  });
});

describe("making the item", () => {
  it("puts the description before the template's text, and gives the key and the values", async () => {
    const res = await owner.post(`${db(issues)}/rows`, {
      templateId: bugTemplate,
      title: "Broken search",
      values: { [project.id]: [web], [assignee]: [await owner.id()] },
      markdown: "It finds **nothing**.",
      addText: true,
    });
    const { row } = ok<{ row: { id: string; values: Record<string, unknown>; keys?: Record<string, string> } }>(res);
    expect(row.values).toMatchObject({ [kind.id]: kind.bug, [note]: "Steps first", [status.id]: status.web });
    expect(row.keys![key]).toMatch(/^WEB-\d+$/);
    const text = await textOf(row.id);
    expect(text.indexOf("It finds **nothing**.")).toBeGreaterThanOrEqual(0);
    expect(text.indexOf("Steps to reproduce")).toBeGreaterThan(text.indexOf("It finds **nothing**."));
  });

  it("still replaces the template's text without being asked, as before", async () => {
    const { row } = ok<{ row: { id: string } }>(await owner.post(`${db(issues)}/rows`, { templateId: bugTemplate, title: "Mine alone", markdown: "Only this." }));
    expect(await textOf(row.id)).not.toContain("Steps to reproduce");
  });
});

describe("files of a new item", () => {
  const upload = async (who: Client, pageId: string, name: string, mimeType: string) => {
    const boundary = "x" + randomBytes(8).toString("hex");
    const body = Buffer.concat([
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: ${mimeType}\r\n\r\n`),
      Buffer.from("hello"),
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    const res = await who.request("POST", `/api/pages/${pageId}/attachments`, body, { "content-type": `multipart/form-data; boundary=${boundary}` });
    return ok<{ attachment: { id: string } }>(res).attachment.id;
  };
  const addFiles = (who: Client, pageId: string, ids: string[]) => who.post(`/api/new-item/pages/${pageId}/files`, { ids });

  it("shows them in the text where the page has no list of files", async () => {
    const row = await add(issues, { title: "With files", values: { [project.id]: [web] } });
    const id = await upload(owner, row, "report.txt", "text/plain");
    ok(await addFiles(owner, row, [id]));
    expect(await textOf(row)).toContain(`/api/attachments/${id})`);
  });

  it("says who changed the text, and when", async () => {
    const row = await add(issues, { title: "Whose files" });
    const editor = person("member", { [issues]: "editor" });
    const id = await upload(editor.browser, row, "report.txt", "text/plain");
    app.db.$client.prepare("UPDATE pages SET updated_at = 1000 WHERE id = ?").run(row);
    ok(await addFiles(editor.browser, row, [id]));
    const page = app.db.$client.prepare("SELECT updated_at AS at, updated_by AS by FROM pages WHERE id = ?").get(row) as { at: number; by: string };
    expect(page.by).toBe(editor.id);
    expect(page.at).toBeGreaterThan(1000);
  });

  it("puts a file into the text once, however often it is named", async () => {
    const row = await add(issues, { title: "Named twice" });
    const first = await upload(owner, row, "first.txt", "text/plain");
    const second = await upload(owner, row, "second.txt", "text/plain");
    const shown = async (id: string) => (await textOf(row)).split(`/api/attachments/${id})`).length - 1;
    ok(await addFiles(owner, row, [first, first]));
    expect(await shown(first)).toBe(1);
    // Asked again, with one more: only that one is added.
    ok(await addFiles(owner, row, [first, second]));
    expect([await shown(first), await shown(second)]).toEqual([1, 1]);
  });

  it("adds nothing to the text where the page lists its files", async () => {
    const plain = await newDatabase("Expenses");
    ok(await owner.put(`${db(plain)}/presentation`, { baseVersion: 0, document: withFiles() }));
    const row = await add(plain, { title: "Receipt" });
    ok(await addFiles(owner, row, [await upload(owner, row, "receipt.txt", "text/plain")]));
    expect(await textOf(row)).not.toContain("receipt.txt");
  });

  it("goes by the layout that the item has, not by those of other items", async () => {
    const mixed = await newDatabase("Claims");
    const sort = await column(mixed, "Sort", "select", { options: [{ id: "paid", name: "Paid" }, { id: "open", name: "Open" }] });
    // Only the layout of paid items lists files.
    const [listed] = withFiles().layouts;
    const other = { id: "other", name: "", tabs: [{ id: "tab", name: "", main: [{ id: "text", kind: "text" as const, title: "", folded: false }], side: [] }] };
    const document = { format: 1 as const, layouts: [{ ...listed!, when: { propertyId: sort.id, isAnyOf: ["paid"] } }, other], properties: {} };
    ok(await owner.put(`${db(mixed)}/presentation`, { baseVersion: 0, document }));
    const textWith = async (value: string) => {
      const row = await add(mixed, { title: value, values: { [sort.id]: value } });
      ok(await addFiles(owner, row, [await upload(owner, row, "receipt.txt", "text/plain")]));
      return textOf(row);
    };
    expect(await textWith("paid")).not.toContain("receipt.txt");
    expect(await textWith("open")).toContain("receipt.txt");
  });

  it("takes only files of that page, from somebody who may write it", async () => {
    const row = await add(issues, { title: "Mine" });
    const other = await add(issues, { title: "Other" });
    const foreign = await upload(owner, other, "other.txt", "text/plain");
    expect((await addFiles(owner, row, [foreign])).statusCode).toBe(400);
    const own = await upload(owner, row, "own.txt", "text/plain");
    expect((await addFiles(person("member", { [issues]: "viewer" }).browser, row, [own])).statusCode).toBe(404);
    app.db.$client.prepare("UPDATE pages SET locked = 1 WHERE id = ?").run(row);
    expect((await addFiles(owner, row, [own])).statusCode).toBe(423);
    const page = await owner.createPage(space, "A page");
    expect((await addFiles(owner, page, [await upload(owner, page, "a.txt", "text/plain")])).statusCode).toBe(404);
  });
});
