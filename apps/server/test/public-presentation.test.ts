import type { DatabaseData, DatabaseProperty, PublicLayout, PublicSection } from "@nibloft/shared";
import type { PresentationDocument, PresentationSection, PropertyShow, ShowWhen } from "@nibloft/shared/presentation";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, expect, it } from "vitest";
import { writeContent } from "../src/collab.js";
import { Client, makeApp, setupAdmin } from "./helpers.js";

let app: FastifyInstance;
let boris: Client;
let space: string;
beforeEach(async () => {
  app = await makeApp();
  boris = await setupAdmin(app);
  space = (await boris.post("/api/workspaces", { name: "Team" })).json().workspace.id;
});
afterEach(() => app.close());

const ok = (res: LightMyRequestResponse) => {
  expect(res.statusCode, res.body).toBe(200);
  return res.json();
};
const createDb = async (title: string): Promise<DatabaseData> => ok(await boris.post("/api/databases", { workspaceId: space, title })).database;
const addProp = async (db: string, name: string, type: string, config = {}): Promise<DatabaseProperty> =>
  ok(await boris.post(`/api/databases/${db}/properties`, { name, type, config })).property;
const addRow = async (db: DatabaseData, title: string, values: Record<string, unknown> = {}): Promise<string> =>
  ok(await boris.post(`/api/databases/${db.id}/rows`, { values: { [db.properties[0]!.id]: title, ...values } })).row.id;
const save = async (db: string, document: PresentationDocument | null) => {
  const url = `/api/databases/${db}/presentation`;
  return ok(await boris.put(url, { baseVersion: ok(await boris.get(url)).version, document }));
};
const publish = async (page: string, body = {}) => ok(await boris.put(`/api/pages/${page}/public-link`, body)).link.token as string;
const read = async (token: string, page: string) => {
  const { body } = await new Client(app).get(`/api/public/${token}/pages/${page}`);
  return { body, page: JSON.parse(body).page as { layout: PublicLayout; cover: string | null; coverCredit: unknown; row: DatabaseData | null } };
};
const write = (page: string, text: string) =>
  writeContent(app.collab, app.db, page, { type: "doc", content: [{ type: "paragraph", ...(text && { content: [{ type: "text", text }] }) }] });

const on = (property: { id: string }, ...isAnyOf: string[]): ShowWhen => ({ propertyId: property.id, isAnyOf });
const list = (id: string, title: string, items: [{ id: string }, PropertyShow?][], when?: ShowWhen): PresentationSection => ({
  id,
  kind: "properties",
  title,
  folded: false,
  ...(when && { when }),
  items: items.map(([{ id }, show = "always"]) => ({ propertyId: id, show })),
});
const plain = (kind: "text" | "links" | "comments" | "files" | "backlinks" | "activity", title = ""): PresentationSection => ({
  id: `sec-${kind}`,
  kind,
  title,
  folded: false,
});
/** The tabs as somebody sees them: names, and in each column the text or the titles and properties of its sections. */
const outline = ({ tabs }: PublicLayout) => {
  const column = (sections: PublicSection[]) => sections.map((one) => (one.kind === "text" ? "(text)" : [one.title, ...one.propertyIds]));
  return tabs.map(({ name, main, side }) => [name, column(main), column(side)]);
};

/** Bugs and features, a database whose view hides a column, and a layout for each kind that has everything a layout can have. */
async function tracker() {
  const other = await createDb("HIDDEN database");
  const view = other.views[0]!.id;
  const db = await createDb("Items");
  const options = [
    ["opt-bug", "Bug"],
    ["opt-feature", "Feature"],
    ["opt-unused", "HIDDEN option"],
  ].map(([id, name]) => ({ id, name, color: "red" }));
  const kind = await addProp(db.id, "Kind", "select", { options });
  const [steps, browser, estimate, rest, never, empty, hidden, later] = await Promise.all(
    [
      ["Steps", "text"],
      ["Browser", "text"],
      ["Estimate", "number"],
      ["Rest", "text"],
      ["HIDDEN never", "text"],
      ["HIDDEN empty", "text"],
      ["HIDDEN by the view", "text"],
      ["HIDDEN by a condition", "text"],
    ].map(([name, type]) => addProp(db.id, name!, type!)),
  );
  ok(await boris.put(`/api/databases/${db.id}/structure`, { subItems: true, dependencies: true }));
  const links = (ok(await boris.get(`/api/databases/${db.id}`)).database as DatabaseData).properties.filter(({ config }) => config.role);
  ok(await boris.patch(`/api/databases/${db.id}/views/${db.views[0]!.id}`, { config: { columns: [{ propertyId: hidden!.id, hidden: true }] } }));
  const values = {
    [steps!.id]: "value-steps",
    [browser!.id]: "value-browser",
    [estimate!.id]: 5,
    [rest!.id]: "value-rest",
    [never!.id]: "HIDDEN value never",
    [hidden!.id]: "HIDDEN value view",
    [later!.id]: "HIDDEN value condition",
  };
  const blocker = await addRow(db, "A blocker", { [kind.id]: "opt-feature" });
  const blockedBy = links.find(({ config }) => config.role === "blockedBy")!;
  const bug = await addRow(db, "A bug", { ...values, [kind.id]: "opt-bug", [blockedBy.id]: [blocker] });
  const feature = await addRow(db, "A feature", { ...values, [kind.id]: "opt-feature" });
  const document: PresentationDocument = {
    format: 1,
    layouts: [
      {
        id: "layout-bug",
        name: "HIDDEN layout for bugs",
        when: on(kind, "opt-bug"),
        header: { icon: "beside", cover: false, pinned: [kind.id, hidden!.id, never!.id, empty!.id, later!.id, browser!.id] },
        tabs: [
          { id: "tab-1", name: "HIDDEN first", main: [plain("comments", "HIDDEN comments"), plain("activity", "HIDDEN activity")], side: [] },
          {
            id: "tab-2",
            name: "Report",
            main: [
              list("sec-main", "Steps to see it", [[steps!], [never!, "never"], [empty!, "filled"], [hidden!]]),
              list("sec-condition", "HIDDEN section", [], on(kind, "opt-feature")),
              list("sec-hollow", "HIDDEN hollow section", [[hidden!]].slice(1) as []),
              plain("text", "HIDDEN text"),
              plain("backlinks", "HIDDEN backlinks"),
            ],
            side: [list("sec-side", "", [[browser!], [later!]]), plain("links", "HIDDEN links")],
          },
          {
            id: "tab-3",
            name: "HIDDEN third",
            main: [
              { id: "sec-view", kind: "view", title: "HIDDEN view", folded: false, databaseId: other.id, viewId: view },
              {
                id: "sec-plugin",
                kind: "plugin",
                title: "HIDDEN plugin",
                folded: false,
                pluginId: "hidden_plugin",
                name: "hidden_part",
                fallback: "HIDDEN hint",
              },
              { id: "sec-unknown", kind: "hidden_kind", title: "HIDDEN unknown" } as PresentationSection,
            ],
            side: [plain("files", "HIDDEN files")],
          },
          { id: "tab-4", name: "", main: [list("sec-last", "Numbers", [[estimate!]])], side: [] },
        ],
      },
      {
        id: "layout-rest",
        name: "HIDDEN layout for the rest",
        tabs: [
          {
            id: "tab-one",
            name: "HIDDEN only tab",
            main: [plain("text"), list("sec-rest", "", [[estimate!], [never!, "never"], [empty!, "filled"]])],
            side: [plain("comments")],
          },
          { id: "tab-two", name: "HIDDEN second tab", main: [plain("activity")], side: [] },
        ],
      },
    ],
    properties: { [later!.id]: on(kind, "opt-unused") },
  };
  const left = {
    other: other.id,
    view,
    never: never!.id,
    empty: empty!.id,
    hidden: hidden!.id,
    later: later!.id,
    ...Object.fromEntries(links.map(({ id }, i) => [`link ${i}`, id])),
  };
  return {
    db,
    own: db.properties.slice(1).map(({ id }) => id),
    bug,
    feature,
    blocker,
    kind,
    steps: steps!,
    browser: browser!,
    estimate: estimate!,
    rest: rest!,
    left,
    document,
  };
}

it("sends a page as its layout arranges it, and no name or id of anything that is left out", async () => {
  const it = await tracker();
  await write(it.bug, "What happened.");
  await write(it.feature, "What is wanted.");
  const cover = { cover: "gradient:ocean", coverPosition: 31 };
  for (const id of [it.bug, it.feature]) ok(await boris.patch(`/api/pages/${id}`, cover));
  ok(await boris.post(`/api/pages/${it.bug}/comments`, { body: "HIDDEN comment" }));
  await save(it.db.id, it.document);
  const token = await publish(it.db.id);
  const [bug, feature] = [await read(token, it.bug), await read(token, it.feature)];

  expect(bug.page.layout.header).toEqual({ icon: "beside", pinned: [it.kind.id, it.browser.id] });
  expect(outline(bug.page.layout)).toEqual([
    ["Report", [["Steps to see it", it.steps.id], "(text)"], [["", it.browser.id]]],
    // It has no name in the layout either: visitors count the tabs they see. What no section lists stands with the last one, but
    // not what is under the title already.
    [
      "",
      [
        ["Numbers", it.estimate.id],
        ["", ...it.own, it.rest.id],
      ],
      [],
    ],
  ]);
  expect(bug.page).toMatchObject({ cover: null, coverPosition: 50, coverCredit: null });
  // The other kind: the standard header, and one tab, whose name would say that there are others.
  expect(feature.page.layout.header).toEqual({ icon: "above", pinned: [] });
  expect(outline(feature.page.layout)).toEqual([
    ["", ["(text)", ["", it.estimate.id], ["", ...it.own, it.kind.id, it.steps.id, it.browser.id, it.rest.id]], []],
  ]);
  expect(feature.page).toMatchObject(cover);

  for (const { body } of [bug, feature]) {
    expect(body).not.toMatch(
      /HIDDEN|hidden_|layout-|tab-|isAnyOf|"(when|show|layouts|databaseId|viewId|kind":"(links|comments|files|backlinks|activity|view|plugin))"/,
    );
    for (const [what, id] of Object.entries(it.left)) expect(body, what).not.toContain(id);
    // Nor the blocker, though the link publishes it too.
    expect(body).not.toMatch(new RegExp(`${it.blocker}|A blocker`));
  }
  for (const kind of ["comments", "activity", "links", "backlinks", "files", "view", "plugin", "condition", "hollow", "rest"])
    expect(bug.body).not.toContain(`sec-${kind}`);
  for (const text of ["sec-main", "sec-side", "sec-last", "Report", "Steps to see it", "Numbers"]) expect(feature.body, text).not.toContain(text);
  // Every field there is.
  expect(Object.keys(bug.page.layout).sort()).toEqual(["header", "tabs"]);
  for (const tab of bug.page.layout.tabs) {
    expect(Object.keys(tab).sort()).toEqual(["main", "name", "side"]);
    for (const { kind, ...rest } of [...tab.main, ...tab.side])
      expect(Object.keys(rest).sort()).toEqual(kind === "text" ? [] : ["folded", "headed", "id", "propertyIds", "title"]);
  }
});

it("shows no more properties than without a layout, and leaves out a tab without anything to see", async () => {
  const it = await tracker();
  const token = await publish(it.db.id);
  const ids = ({ page }: Awaited<ReturnType<typeof read>>) => page.row!.properties.map(({ id }) => id).sort();
  const before = await read(token, it.bug);
  expect(outline(before.page.layout)).toEqual([["", [["", ...before.page.row!.properties.slice(1).map(({ id }) => id)], "(text)"], []]]);
  expect(before.body).not.toContain(it.left.hidden);
  for (const [what, id] of Object.entries(it.left)) if (what.startsWith("link")) expect(before.body, what).not.toContain(id);
  await save(it.db.id, it.document);
  const after = await read(token, it.bug);
  expect(ids(before)).toEqual(expect.arrayContaining(ids(after)));
  // Without a text, its place says nothing: here the tab still has its properties.
  expect(outline(after.page.layout).map(([name, main]) => [name, JSON.stringify(main).includes("(text)")])).toEqual([
    ["Report", false],
    ["", false],
  ]);

  // The text alone on a tab, among others with properties.
  const tabs = [
    { id: "a", name: "Words", main: [plain("text")], side: [] },
    { id: "b", name: "Facts", main: [list("s", "", [[it.steps]])], side: [] },
  ];
  await save(it.db.id, { format: 1, layouts: [{ id: "l", name: "", tabs }], properties: {} });
  const names = async () => (await read(token, it.bug)).page.layout.tabs.map(({ name }) => name);
  expect(await names()).toEqual([""]);
  await write(it.bug, "Something");
  expect(await names()).toEqual(["Words", "Facts"]);
  // A side column stands beside something, or it is the page.
  const beside = [tabs[0]!, { ...tabs[1]!, main: [plain("comments")], side: tabs[1]!.main }];
  await save(it.db.id, { format: 1, layouts: [{ id: "l", name: "", tabs: beside }], properties: {} });
  const [, alone] = outline((await read(token, it.bug)).page.layout);
  expect([alone![0], alone![1]![0], alone![2]]).toEqual(["Facts", ["", it.steps.id], []]);

  // The row's own choice in its page menu.
  const own = await publish(it.bug);
  ok(await boris.patch(`/api/pages/${it.bug}`, { propertiesView: "hidden" }));
  const hidden = await read(own, it.bug);
  expect([hidden.page.row, outline(hidden.page.layout)]).toEqual([null, [["", ["(text)"], []]]]);
  expect(hidden.body).not.toMatch(/Facts|Words|value-/);
  await write(it.bug, "");
  expect(outline((await read(own, it.bug)).page.layout)).toEqual([["", ["(text)"], []]]);
});

it("keeps the look of a whiteboard, whose content fills the page, and of a page that is no item", async () => {
  const it = await tracker();
  ok(await boris.put("/api/admin/settings", { pageTypes: { whiteboard: true } }));
  const values = { [it.db.properties[0]!.id]: "Board", [it.kind.id]: "opt-bug", [it.steps.id]: "value-steps", [it.estimate.id]: 3 };
  const board = ok(await boris.post(`/api/databases/${it.db.id}/rows`, { pageType: "whiteboard", values })).row.id as string;
  ok(await boris.patch(`/api/pages/${board}`, { cover: "gradient:ocean" }));
  await save(it.db.id, it.document);
  const shown = await read(await publish(it.db.id), board);
  // Its sections one after the other, above the drawing, without names of tabs.
  expect(shown.page.layout.header).toEqual({ icon: "above", pinned: [] });
  const lists = [
    ["Steps to see it", it.steps.id],
    ["", it.browser.id],
    ["Numbers", it.estimate.id],
    ["", ...it.own, it.kind.id, it.rest.id],
  ];
  expect(outline(shown.page.layout)).toEqual([["", [...lists, "(text)"], []]]);
  expect(shown.body).not.toMatch(/HIDDEN|Report/);
  expect(shown.page.cover).toBe("gradient:ocean");

  const page = await boris.createPage(space, "Plain");
  expect((await read(await publish(page), page)).page).not.toHaveProperty("layout");
});

it("doesn't send the key of an item whose ID column the view hides", async () => {
  const projects = await createDb("Projects");
  const short = await addProp(projects.id, "Short", "text");
  const web = await addRow(projects, "Web", { [short.id]: "WEBKEY" });
  const items = await createDb("Items");
  const project = await addProp(items.id, "Project", "relation", { databaseId: projects.id });
  const id = await addProp(items.id, "ID", "unique_id");
  ok(await boris.put(`/api/databases/${items.id}/properties/${id.id}/meaning`, { numberBy: { relationPropertyId: project.id, keyPropertyId: short.id } }));
  const item = await addRow(items, "An item", { [project.id]: [web] });
  const token = await publish(items.id);
  expect((await read(token, item)).body).toContain("WEBKEY-1");
  ok(await boris.patch(`/api/databases/${items.id}/views/${items.views[0]!.id}`, { config: { columns: [{ propertyId: id.id, hidden: true }] } }));
  expect((await read(token, item)).body).not.toContain("WEBKEY");
});

it("doesn't offer the tab of a text that has nothing left for visitors", async () => {
  const items = await createDb("Items");
  const notes = await addProp(items.id, "Notes", "text");
  const item = await addRow(items, "An item", { [notes.id]: "value" });
  // A file on a page the link doesn't publish: its block is left out for visitors.
  const other = await boris.createPage(space, "Private");
  const form = ["--b", 'content-disposition: form-data; name="file"; filename="secret.txt"', "content-type: text/plain", "", "secret", "--b--", ""];
  const file = ok(await boris.request("POST", `/api/pages/${other}/attachments`, form.join("\r\n"), { "content-type": "multipart/form-data; boundary=b" }));
  const url = `/api/attachments/${(file.attachment ?? file).id}`;
  await writeContent(app.collab, app.db, item, { type: "doc", content: [{ type: "fileAttachment", attrs: { url, name: "secret.txt", size: 6 } }] });
  const tabs = [
    { id: "a", name: "Internal words", main: [plain("text")], side: [] },
    { id: "b", name: "Facts", main: [list("p", "", [[notes]])], side: [] },
  ];
  await save(items.id, { format: 1, layouts: [{ id: "l", name: "", tabs }], properties: {} });
  const { page, body } = await read(await publish(items.id), item);
  expect(page.layout.tabs).toHaveLength(1);
  expect(body).not.toMatch(/Internal words|secret\.txt/);
});
