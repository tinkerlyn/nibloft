import { randomUUID } from "node:crypto";
import { mobileDatabaseSectionSchema, type DatabaseData, type DatabaseProperty } from "@nibloft/shared";
import type { PresentationDocument, PresentationSection, PresentationState, ViewSection } from "@nibloft/shared/presentation";
import { eq } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { purgeOrphanViews } from "../src/databases.js";
import { databasePresentations, databaseProperties, databaseViews } from "../src/db/schema.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

/** A view of a database as a section of the pages of another one's rows: the items of a project on the project's page. */

let app: FastifyInstance;
let boris: Client;
/** May change the projects, and not open the items. */
let alice: Client;
/** Has one project alone. */
let eve: Client;
let space: string;
let projects: DatabaseData;
let items: DatabaseData;
let project: DatabaseProperty;
let web: string;
let shop: string;

const ok = (res: LightMyRequestResponse) => {
  expect(res.statusCode, res.body).toBe(200);
  return res.json();
};
const person = (name: string) => inviteUser(app, boris, { name, email: `${name.toLowerCase()}@example.com`, password: `${name}-password`, locale: "en" });
const createDb = async (title: string, parentId: string | null = null): Promise<DatabaseData> =>
  ok(await boris.post("/api/databases", { workspaceId: space, parentId, title })).database;
const addRow = async (db: DatabaseData, title: string, values: Record<string, unknown> = {}): Promise<string> =>
  ok(await boris.post(`/api/databases/${db.id}/rows`, { values: { [db.properties[0]!.id]: title, ...values } })).row.id;
const share = async (page: string, who: Client, role: string) => ok(await boris.put(`/api/pages/${page}/shares`, { userId: await who.id(), role }));

beforeEach(async () => {
  app = await makeApp();
  boris = await setupAdmin(app);
  [alice, eve] = [await person("Alice"), await person("Eve")];
  space = ok(await boris.post("/api/workspaces", { name: "Team" })).workspace.id;
  [projects, items] = [await createDb("Projects"), await createDb("Hidden items")];
  project = ok(await boris.post(`/api/databases/${items.id}/properties`, { name: "Project", type: "relation", config: { databaseId: projects.id } })).property;
  [web, shop] = [await addRow(projects, "Website"), await addRow(projects, "Shop")];
  await addRow(items, "Fix the menu", { [project.id]: [web] });
  await addRow(items, "Count the stock", { [project.id]: [shop] });
  await addRow(items, "Nobody's");
  await share(projects.id, alice, "editor");
  await share(web, eve, "editor");
});
afterEach(() => app.close());

const view = (given: Partial<ViewSection> = {}): ViewSection => ({
  id: "v",
  kind: "view",
  title: "Secret work",
  folded: false,
  databaseId: items.id,
  viewId: items.views[0]!.id,
  within: project.id,
  ...given,
});
const single = (kind: "text" | "backlinks" | "comments"): PresentationSection => ({ id: kind, kind, title: "", folded: false });
type Tab = [id: string, main: PresentationSection[], side?: PresentationSection[]];
const doc = (...tabs: Tab[]): PresentationDocument => ({
  format: 1,
  layouts: [{ id: "l", name: "", tabs: tabs.map(([id, main, side = []]) => ({ id, name: id, main, side })) }],
  properties: {},
});
const url = (row?: string) => `/api/databases/${projects.id}/presentation${row ? `?row=${row}` : ""}`;
const read = async (who: Client, row?: string): Promise<PresentationState> => ok(await who.get(url(row)));
const put = async (who: Client, document: PresentationDocument | null, baseVersion?: number) =>
  who.put(url(), { baseVersion: baseVersion ?? (await read(who)).version, document });
const shown = (who: Client, page: string, section = "v", database = items.id) =>
  who.get(`/api/databases/${database}?${new URLSearchParams({ page, section })}`);
const tabs = ({ document }: PresentationState) => document!.layouts[0]!.tabs.map(({ id, main, side }) => [id, main.map((s) => s.id), side.map((s) => s.id)]);
const owned = (section: string, name = "Its own") =>
  boris.post(`/api/databases/${items.id}/views`, { name, type: "board", owner: { pageId: projects.id, blockId: section } });
const orphaned = (id: string) => app.db.select({ at: databaseViews.orphanedAt }).from(databaseViews).where(eq(databaseViews.id, id)).get()?.at;

describe("a view on the page of a row", () => {
  it("comes with the one view it shows and what its rows are to name, on each page of the database", async () => {
    ok(await put(boris, doc(["t", [single("text"), view()]])));
    for (const page of [web, shop]) {
      const { database } = ok(await shown(boris, page)) as { database: DatabaseData };
      expect(database.linked).toEqual({ pageId: page, blockId: "v", canEditViews: true, section: { shared: true, within: project.id } });
      expect(database.views.map(({ id }) => id)).toEqual([items.views[0]!.id]);
      // Named, so that "this page" can be offered.
      expect(database.related[page]?.title).toBe(page === web ? "Website" : "Shop");
    }
  });

  it("gives only the rows of that page to a file, also with a view of its own", async () => {
    const own = ok(await owned("v")).view.id;
    for (const viewId of [items.views[0]!.id, own]) {
      ok(await put(boris, doc(["t", [single("text"), view({ viewId })]])));
      const file = await boris.get(`/api/databases/${items.id}/export?${new URLSearchParams({ viewId, page: web, section: "v" })}`);
      expect(file.statusCode).toBe(200);
      expect(file.body).toContain("Fix the menu");
      expect(file.body).not.toContain("Count the stock");
      expect(file.body).not.toContain("Nobody's");
    }
  });

  it("is not there for a section, a page or a database it isn't for", async () => {
    ok(await put(boris, doc(["t", [single("text"), view()]])));
    const loose = await boris.createPage(space, "Loose");
    for (const refused of [
      await shown(boris, web, "text"),
      await shown(boris, web, "nothing"),
      await shown(boris, loose),
      await shown(boris, randomUUID()),
      await shown(boris, projects.id),
      await shown(boris, web, "v", projects.id),
    ])
      expect(refused.statusCode).toBe(404);
  });

  it("answers again when it shows another view, another column or none any more", async () => {
    ok(await put(boris, doc(["t", [single("text"), view()]])));
    const first = await shown(boris, web);
    const again = (etag: unknown) => boris.request("GET", `/api/databases/${items.id}?page=${web}&section=v`, undefined, { "if-none-match": String(etag) });
    expect((await again(first.headers.etag)).statusCode).toBe(304);
    const own = ok(await owned("v")).view.id;
    ok(await put(boris, doc(["t", [single("text"), view({ viewId: own, within: undefined })]])));
    const second = await again(first.headers.etag);
    expect(ok(second).database).toMatchObject({ views: [{ id: own }], linked: { section: { shared: false } } });
    app.db.delete(databaseViews).where(eq(databaseViews.id, own)).run();
    expect(ok(await again(second.headers.etag)).database.views).toEqual([]);
  });

  it("asks the relation to be one between the two databases", async () => {
    const other = ok(
      await boris.post(`/api/databases/${items.id}/properties`, { name: "Part of", type: "relation", config: { databaseId: items.id } }),
    ).property;
    for (const within of [other.id, items.properties[0]!.id, randomUUID()]) {
      const refused = await put(boris, doc(["t", [single("text"), view({ within })]]));
      expect([refused.statusCode, refused.json().error]).toEqual([400, "bad_presentation"]);
    }
    // One deleted since doesn't keep anybody from saving.
    ok(await put(boris, doc(["t", [single("text"), view()]])));
    app.db.delete(databaseProperties).where(eq(databaseProperties.id, project.id)).run();
    ok(await put(boris, doc(["t", [view(), single("text")]])));
  });
});

describe("for somebody who can't open the shown database", () => {
  const stored = () =>
    doc(["one", [single("text"), view(), single("backlinks")], [view({ id: "side" })]], ["two", [view({ id: "alone" })]], ["three", [single("comments")]]);

  it("nothing says that there is a section, wherever the arrangement is read", async () => {
    ok(await put(boris, stored()));
    expect(tabs(await read(boris))).toEqual(tabs({ version: 1, document: stored() }));
    const told = [
      ["one", ["text", "backlinks"], []],
      ["three", ["comments"], []],
    ];
    expect(tabs(await read(alice))).toEqual(told);
    expect(tabs(await read(eve, web))).toEqual(told);
    const names = ["Secret work", "Hidden items", "Fix the menu", items.id, items.views[0]!.id, project.id];
    for (const [who, path] of [
      [alice, url()],
      [alice, `/api/databases/${projects.id}`],
      [alice, `/api/pages/${web}`],
      [eve, url(web)],
      [eve, `/api/pages/${web}`],
      [eve, `/api/databases/${projects.id}/rows/${web}`],
    ] as const) {
      const { body, statusCode } = await who.get(path);
      expect(statusCode).toBe(200);
      for (const name of names) expect(body, path).not.toContain(name);
    }
    // Asked for by its id, it is refused like one that was never there.
    for (const who of [alice, eve]) {
      const [real, made] = [await shown(who, web), await shown(who, web, "v", randomUUID())];
      expect([real.statusCode, real.body]).toEqual([made.statusCode, made.body]);
      expect(real.statusCode).toBe(404);
      const file = `/export?${new URLSearchParams({ viewId: items.views[0]!.id, page: web, section: "v" })}`;
      expect((await who.get(`/api/databases/${items.id}${file}`)).statusCode).toBe(404);
      expect(
        (
          await who.get(
            `/api/databases/${items.id}/groups?${new URLSearchParams({ property: project.id, viewId: items.views[0]!.id, page: web, section: "v" })}`,
          )
        ).statusCode,
      ).toBe(404);
    }
  });

  it("what they save keeps the sections they weren't told of, where they were", async () => {
    ok(await put(boris, stored()));
    const theirs = (await read(alice)).document!;
    const saved = ok(await put(alice, theirs)) as PresentationState;
    expect(saved.document).toEqual(theirs);
    expect((await read(boris)).document).toEqual(stored());

    // Reordered, one tab deleted, one new: each comes after what stood before it.
    const [one] = theirs.layouts[0]!.tabs;
    const next = {
      ...theirs,
      layouts: [
        {
          ...theirs.layouts[0]!,
          tabs: [
            { ...one!, main: [single("backlinks"), single("text"), single("comments")] },
            { id: "new", name: "", main: [], side: [] },
          ],
        },
      ],
    };
    ok(await put(alice, next));
    expect(tabs(await read(boris))).toEqual([
      ["one", ["backlinks", "text", "v", "comments"], ["side"]],
      ["two", ["alone"], []],
      ["new", [], []],
    ]);
    expect(tabs(await read(alice))).toEqual(tabs({ version: 1, document: next }));

    // Whoever is told of them takes them out for good. The standard page has none.
    ok(await put(boris, doc(["one", [single("text")]])));
    ok(await put(alice, (await read(alice)).document));
    expect(tabs(await read(boris))).toEqual([["one", ["text"], []]]);
    ok(await put(boris, stored()));
    ok(await put(alice, null));
    expect((await read(boris)).document).toBeNull();
  });

  it("a request made up with its ids is answered like one with ids that don't exist, and changes nothing of it", async () => {
    ok(await put(boris, stored()));
    const own = ok(await owned("v")).view.id;
    const theirs = (await read(alice)).document!;
    const withSection = (section: PresentationSection): PresentationDocument => {
      const [one, ...others] = theirs.layouts[0]!.tabs;
      return { ...theirs, layouts: [{ ...theirs.layouts[0]!, tabs: [{ ...one!, main: [section, ...one!.main] }, ...others] }] };
    };
    const made = randomUUID();
    const answers = [
      view({ title: "Renamed" }),
      view({ id: "new" }),
      view({ id: "new", viewId: own }),
      view({ id: "new", within: undefined }),
      view({ id: "new", viewId: made }),
      view({ id: "new", databaseId: made, viewId: made, within: made }),
    ].flatMap((section) => [() => put(alice, withSection(section), 1), () => alice.post(`${url()}/preview`, { document: withSection(section) })]);
    const bodies = new Set<string>();
    for (const answer of answers) {
      const { statusCode, body } = await answer();
      expect(statusCode).toBe(400);
      bodies.add(body);
    }
    expect(bodies.size).toBe(1);
    expect(await read(boris)).toEqual({ version: 1, document: stored() });

    // A section and a tab of theirs with those ids: both are saved, and the hidden ones stay beside them.
    const taken = withSection({ ...single("comments"), id: "v" });
    taken.layouts[0]!.tabs[1] = { id: "two", name: "Mine", main: [single("comments")], side: [] };
    ok(await put(alice, taken));
    expect((await read(alice)).document).toEqual(taken);
    const all = (await read(boris)).document!.layouts[0]!.tabs;
    expect(all.map(({ name, main, side }) => [name, main.map(({ kind }) => kind), side.map(({ kind }) => kind)])).toEqual([
      ["one", ["comments", "text", "view", "backlinks"], ["view"]],
      ["two", ["view"], []],
      ["Mine", ["comments"], []],
    ]);
    const kept = all[0]!.main[2] as ViewSection;
    expect(kept).toEqual(view({ id: kept.id }));
    const ids = all.flatMap((tab) => [tab.id, ...tab.main.map(({ id }) => id), ...tab.side.map(({ id }) => id)]);
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("a layout of which they are told nothing keeps the name of its tab", async () => {
    const hidden = doc(["one", [view()]]);
    ok(await put(boris, hidden));
    ok(await put(alice, (await read(alice)).document));
    expect((await read(boris)).document).toEqual(hidden);
  });

  it("a section goes to the tab before when they delete the one it was in", async () => {
    ok(await put(boris, doc(["one", [single("text")]], ["two", [single("backlinks"), view()]])));
    ok(await put(alice, doc(["one", [single("text"), single("backlinks")]])));
    expect(tabs(await read(boris))).toEqual([["one", ["text", "backlinks", "v"], []]]);
  });

  it("a condition doesn't stay on a section when its column was given one meanwhile", async () => {
    const [kind, done] = await Promise.all(
      ["Kind", "Done"].map(
        async (name) => ok(await boris.post(`/api/databases/${projects.id}/properties`, { name, type: "checkbox" })).property as DatabaseProperty,
      ),
    );
    ok(await put(boris, doc(["one", [single("text"), view({ when: { propertyId: kind!.id, isAnyOf: ["true"] } })]])));
    const theirs = (await read(alice)).document!;
    ok(await put(alice, { ...theirs, properties: { [kind!.id]: { propertyId: done!.id, isAnyOf: ["true"] } } }));
    // Everybody can go on saving.
    const { document } = await read(boris);
    expect(document!.layouts[0]!.tabs[0]!.main[1]).toEqual(view());
    ok(await put(boris, document));
  });

  it("a copy they make of the projects has neither the section nor its view", async () => {
    const area = await boris.createPage(space, "Area");
    await share(area, alice, "editor");
    const inArea = await createDb("Projects of the area", area);
    const link = ok(await boris.post(`/api/databases/${items.id}/properties`, { name: "Area", type: "relation", config: { databaseId: inArea.id } })).property;
    const own = ok(await boris.post(`/api/databases/${items.id}/views`, { name: "Its own", owner: { pageId: inArea.id, blockId: "v" } })).view.id;
    const document = doc(
      ["one", [single("text"), view({ viewId: own, within: link.id }), view({ id: "all", within: undefined })]],
      ["two", [single("comments")]],
    );
    ok(await boris.put(`/api/databases/${inArea.id}/presentation`, { baseVersion: 0, document }));
    const views = app.db.select().from(databaseViews).all().length;
    const copy = ok(await alice.post(`/api/pages/${inArea.id}/duplicate`)).page.id;
    expect(tabs(ok(await boris.get(`/api/databases/${copy}/presentation`)))).toEqual([
      ["one", ["text"], []],
      ["two", ["comments"], []],
    ]);
    // That of the copied database itself.
    expect(app.db.select().from(databaseViews).all()).toHaveLength(views + 1);
  });

  it("the section is there as soon as they can open it, and gone when they can't any more", async () => {
    ok(await put(boris, stored()));
    const before = await alice.get(`/api/databases/${projects.id}`);
    await share(items.id, alice, "viewer");
    const after = await alice.request("GET", `/api/databases/${projects.id}`, undefined, { "if-none-match": String(before.headers.etag) });
    expect(tabs(ok(after).presentation)).toEqual(tabs({ version: 1, document: stored() }));
    // They may read the items and change the projects: a view of the items' own isn't theirs to change.
    expect(ok(await shown(alice, web)).database.linked.canEditViews).toBe(false);
    ok(await boris.delete(`/api/pages/${items.id}/shares/${await alice.id()}`));
    const gone = await alice.request("GET", `/api/databases/${projects.id}`, undefined, { "if-none-match": String(after.headers.etag) });
    expect(tabs(ok(gone).presentation)).toHaveLength(2);
    expect((await shown(alice, web)).statusCode).toBe(404);
  });
});

it("answers for the layout as the reader of the page gets it", async () => {
  const areas = await createDb("Areas");
  const area = await addRow(areas, "Hidden area");
  const link = ok(await boris.post(`/api/databases/${projects.id}/properties`, { name: "Area", type: "relation", config: { databaseId: areas.id } })).property;
  ok(await put(boris, doc(["t", [single("text"), view(), view({ id: "limited", when: { propertyId: link.id, isAnyOf: [area] } })]])));
  // The items, one project, and nothing of the area.
  await share(items.id, eve, "viewer");
  expect(tabs(await read(eve, web))).toEqual([["t", ["text", "v"], []]]);
  expect([(await shown(eve, web)).statusCode, (await shown(eve, web, "limited")).statusCode]).toEqual([200, 404]);
  expect((await shown(boris, web, "limited")).statusCode).toBe(200);
});

it("groups by its own view, and by no other", async () => {
  const own = ok(await owned("v")).view.id;
  ok(await put(boris, doc(["t", [single("text"), view({ viewId: own })]])));
  const groups = (viewId: string) =>
    boris.get(`/api/databases/${items.id}/groups?${new URLSearchParams({ property: project.id, viewId, page: web, section: "v" })}`);
  expect(ok(await groups(own)).rows.map(({ title }: { title: string }) => title)).toEqual(["Website", "Shop"]);
  expect((await groups(items.views[0]!.id)).statusCode).toBe(404);
});

it("shows no view that lies on some other page: its name and filters are for the readers of that", async () => {
  const mine = await boris.createPage(space, "Private");
  const secret = ok(await boris.post(`/api/databases/${items.id}/views`, { name: "Plan for Bob", owner: { pageId: mine, blockId: "b" } })).view.id;
  const refused = await put(boris, doc(["t", [single("text"), view({ viewId: secret })]]));
  expect([refused.statusCode, refused.json().error]).toEqual([400, "bad_presentation"]);
  // Nor one from a layout that was stored before.
  ok(await put(boris, doc(["t", [single("text"), view()]])));
  app.db
    .update(databasePresentations)
    .set({ document: doc(["t", [single("text"), view({ viewId: secret })]]) })
    .run();
  const answer = await shown(boris, web);
  expect(ok(answer).database.views).toEqual([]);
  expect(answer.body).not.toContain("Plan for Bob");
  const file = await boris.get(`/api/databases/${items.id}/export?${new URLSearchParams({ viewId: secret, page: web, section: "v" })}`);
  expect(file.statusCode).toBe(404);
});

describe("a view made for a section", () => {
  it("is changed by the editors of the page's database who can read the items, and stays out of the items", async () => {
    const own = ok(await owned("v")).view.id;
    ok(await put(boris, doc(["t", [single("text"), view({ viewId: own })]])));
    await share(items.id, alice, "viewer");
    expect(ok(await shown(alice, web)).database.linked.canEditViews).toBe(true);
    ok(await alice.patch(`/api/databases/${items.id}/views/${own}`, { name: "Open work" }));
    expect(ok(await shown(boris, shop)).database.views).toMatchObject([{ id: own, name: "Open work" }]);
    expect(ok(await boris.get(`/api/databases/${items.id}`)).database.views.map(({ id }: { id: string }) => id)).toEqual([items.views[0]!.id]);
  });

  it("is purged only a while after no section shows it", async () => {
    const own = ok(await owned("v")).view.id;
    const later = Date.now() + 31 * 86_400_000;
    // Chosen, and never saved.
    expect(orphaned(own)).toEqual(expect.any(Number));
    ok(await put(boris, doc(["t", [single("text"), view({ viewId: own })]])));
    expect(orphaned(own)).toBeNull();
    expect(purgeOrphanViews(app.db, later)).toBe(0);
    // Saved by somebody who isn't told of it.
    ok(await put(alice, (await read(alice)).document));
    expect(orphaned(own)).toBeNull();
    ok(await put(boris, null));
    const at = orphaned(own);
    expect(at).toEqual(expect.any(Number));
    ok(await put(boris, doc(["t", [single("text")]])));
    expect(orphaned(own)).toBe(at);
    expect(purgeOrphanViews(app.db)).toBe(0);
    expect(purgeOrphanViews(app.db, later)).toBe(1);
  });

  it("is copied with both databases, and left behind with the section when the items stay", async () => {
    const parent = await boris.createPage(space, "Everything");
    for (const { id } of [projects, items]) ok(await boris.post(`/api/pages/${id}/move`, { parentId: parent, index: 0 }));
    const own = ok(await owned("v")).view.id;
    ok(await put(boris, doc(["t", [single("text"), view({ viewId: own }), view({ id: "all", within: undefined })]])));

    const copyOf = async (page: string) => ok(await boris.post(`/api/pages/${page}/duplicate`)).page.id as string;
    const both = await copyOf(parent);
    const pages = ok(await boris.get(`/api/workspaces/${space}/pages`)).pages as { id: string; parentId: string | null; title: string }[];
    const [copied, copiedItems] = ["Projects", "Hidden items"].map((title) => pages.find((page) => page.parentId === both && page.title === title)!.id);
    const { document } = ok(await boris.get(`/api/databases/${copied}/presentation`)) as PresentationState;
    const [, section, all] = document!.layouts[0]!.tabs[0]!.main as ViewSection[];
    expect(section).toMatchObject({ id: "v", databaseId: copiedItems });
    expect(all).toMatchObject({ id: "all", databaseId: copiedItems });
    expect(section!.viewId).not.toBe(own);
    expect(orphaned(section!.viewId)).toBeNull();
    const row = (ok(await boris.get(`/api/databases/${copied}`)).database as DatabaseData).rows.find(({ title }) => title === "Website")!.id;
    const file = await boris.get(`/api/databases/${copiedItems}/export?${new URLSearchParams({ viewId: section!.viewId, page: row, section: "v" })}`);
    expect(file.body).toContain("Fix the menu");
    expect(file.body).not.toContain("Count the stock");

    const alone = await copyOf(projects.id);
    const kept = ok(await boris.get(`/api/databases/${alone}/presentation`)) as PresentationState;
    // No item names a project of the copy. What shows all items goes on doing so.
    expect(tabs(kept)).toEqual([["t", ["text", "all"], []]]);
  });
});

it("is never on a public page", async () => {
  ok(await put(boris, doc(["t", [single("text"), view()]])));
  const token = ok(await boris.put(`/api/pages/${projects.id}/public-link`, { wholeDatabases: true })).link.token as string;
  const anon = new Client(app);
  for (const path of [`databases/${projects.id}`, `pages/${web}`]) {
    const { body, statusCode } = await anon.get(`/api/public/${token}/${path}`);
    expect(statusCode).toBe(200);
    for (const name of ["Secret work", "Hidden items", "Fix the menu", items.id]) expect(body).not.toContain(name);
  }
});

describe("an iPad", () => {
  /** What a device of the same person gets. */
  const device = async (who: Client) => {
    const anon = new Client(app);
    const headers = bearer((await signInDevice(anon, who)).access_token);
    return (path: string) => anon.request("GET", path, undefined, headers);
  };
  const asked = (page: string, section = "v", databaseId = items.id) =>
    `/api/mobile/v1/database/section?${new URLSearchParams({ databaseId, page, section })}`;

  it("gets the view the browser of the same person gets, and is refused in the same words", async () => {
    const own = ok(await owned("own")).view.id;
    const gone = ok(await owned("gone")).view.id;
    ok(
      await put(
        boris,
        doc(["one", [single("text"), view()], [view({ id: "own", viewId: own }), view({ id: "gone", viewId: gone }), view({ id: "all", within: undefined })]]),
      ),
    );
    app.db.delete(databaseViews).where(eq(databaseViews.id, gone)).run();
    const vera = await person("Vera");
    await share(items.id, vera, "viewer");
    // One project and all items.
    const gil = await person("Gil");
    await share(items.id, gil, "viewer");
    await share(web, gil, "viewer");
    const stranger = await person("Sam");
    const loose = await boris.createPage(space, "Loose");
    const answers: string[] = [];
    for (const [who, pages] of [
      [boris, [web, shop]],
      [alice, []],
      [eve, []],
      [vera, []],
      [gil, [web]],
      [stranger, []],
    ] as const) {
      const on = await device(who);
      for (const page of [web, shop, loose, randomUUID()])
        for (const section of ["v", "own", "gone", "all", "text", "nothing"]) {
          const [here, there] = [await on(asked(page, section)), await shown(who, page, section)];
          expect(here.statusCode, `${page} ${section}`).toBe(there.statusCode);
          expect(here.statusCode === 200).toBe(pages.some((one) => one === page) && !["text", "nothing"].includes(section));
          if (here.statusCode !== 200) {
            expect(here.body).toBe(there.body);
            continue;
          }
          const { database } = there.json() as { database: DatabaseData };
          const answer = mobileDatabaseSectionSchema.parse(here.json());
          expect(answer).toEqual(here.json());
          expect(answer).toEqual({ view: database.views[0] ?? null });
          answers.push(section);
        }
      expect((await on(asked(web, "v", projects.id))).statusCode).toBe(404);
      expect((await on(asked(web, "v", randomUUID()))).statusCode).toBe(404);
    }
    expect(answers).toHaveLength(12);
    expect(ok(await new Client(app).get("/api/mobile/discovery")).operations.database.sections).toBe(true);
  });

  it("is given the groups of a view made for the section, on that page alone", async () => {
    const own = ok(await owned("v")).view.id;
    ok(await boris.patch(`/api/databases/${items.id}/views/${own}`, { config: { groupBy: project.id } }));
    ok(await put(boris, doc(["t", [single("text"), view({ viewId: own })]])));
    const gil = await person("Gil");
    await share(items.id, gil, "viewer");
    await share(web, gil, "viewer");
    const ask = { property: project.id, viewId: own };
    for (const [who, page, status] of [
      [boris, web, 200],
      [gil, web, 200],
      [gil, shop, 404],
      [alice, web, 404],
    ] as const) {
      const query = { ...ask, page, section: "v" };
      const here = await (await device(who))(`/api/mobile/v1/database/groups?${new URLSearchParams({ databaseId: items.id, ...query })}`);
      const there = await who.get(`/api/databases/${items.id}/groups?${new URLSearchParams(query)}`);
      expect([here.statusCode, here.body]).toEqual([status, there.body]);
    }
    const half = await (await device(boris))(`/api/mobile/v1/database/groups?${new URLSearchParams({ databaseId: items.id, ...ask, page: web })}`);
    expect(half.statusCode).toBe(400);
  });

  it("asks at most 120 times a minute", async () => {
    ok(await put(boris, doc(["t", [single("text"), view()]])));
    const on = await device(boris);
    vi.useFakeTimers({ toFake: ["Date"], now: Math.ceil(Date.now() / 60_000) * 60_000 });
    try {
      const statuses: number[] = [];
      for (let i = 0; i < 121; i++) statuses.push((await on(asked(web))).statusCode);
      expect([new Set(statuses.slice(0, 120)), statuses[120]]).toEqual([new Set([200]), 429]);
    } finally {
      vi.useRealTimers();
    }
  });
});
