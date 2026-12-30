import { randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";
import type { DatabaseData, DatabaseProperty } from "@nibloft/shared";
import type { PresentationDocument, PresentationSection, PresentationState, ShowWhen } from "@nibloft/shared/presentation";
import { eq } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { attachments, databasePresentations, databaseProperties } from "../src/db/schema.js";
import { fileStore } from "../src/files.js";
import { patchPolicy, workspaceScope } from "../src/policy.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";

let app: FastifyInstance;
let boris: Client;
let alice: Client;
let eve: Client;
let space: string;

const person = (name: string) => inviteUser(app, boris, { name, email: `${name.toLowerCase()}@example.com`, password: `${name}-password`, locale: "en" });

beforeEach(async () => {
  app = await makeApp();
  boris = await setupAdmin(app);
  [alice, eve] = [await person("Alice"), await person("Eve")];
  space = (await boris.post("/api/workspaces", { name: "Team" })).json().workspace.id;
  await boris.put(`/api/workspaces/${space}/members`, { userId: await alice.id(), role: "editor" });
});
afterEach(async () => {
  vi.useRealTimers();
  await app.close();
});

const ok = (res: LightMyRequestResponse) => {
  expect(res.statusCode, res.body).toBe(200);
  return res.json();
};
const createDb = async (title: string, parentId: string | null = null): Promise<DatabaseData> =>
  ok(await boris.post("/api/databases", { workspaceId: space, parentId, title })).database;
const addProp = async (db: string, name: string, type: string, config = {}): Promise<DatabaseProperty> =>
  ok(await boris.post(`/api/databases/${db}/properties`, { name, type, config })).property;
const addRow = async (db: DatabaseData, title: string, values: Record<string, unknown> = {}): Promise<string> =>
  ok(await boris.post(`/api/databases/${db.id}/rows`, { values: { [db.properties[0]!.id]: title, ...values } })).row.id;
const share = async (page: string, who: Client, role = "viewer") => ok(await boris.put(`/api/pages/${page}/shares`, { userId: await who.id(), role }));

const url = (db: string, row?: string) => `/api/databases/${db}/presentation${row ? `?row=${row}` : ""}`;
const read = async (who: Client, db: string, row?: string): Promise<PresentationState> => ok(await who.get(url(db, row)));
const put = (who: Client, db: string, baseVersion: number, document: PresentationDocument | null) => who.put(url(db), { baseVersion, document });

const on = (property: { id: string }, ...isAnyOf: string[]): ShowWhen => ({ propertyId: property.id, isAnyOf });
const text = (id = "text"): PresentationSection => ({ id, kind: "text", title: "", folded: false });
const fields = (id: string, ...ids: string[]): PresentationSection => ({
  id,
  kind: "properties",
  title: id,
  folded: false,
  items: ids.map((propertyId) => ({ propertyId, show: "always" })),
});
const layout = (id: string, main: PresentationSection[], when?: ShowWhen) => ({
  id,
  name: id,
  ...(when && { when }),
  tabs: [{ id: "tab", name: "", main, side: [] }],
});
const doc = (layouts: PresentationDocument["layouts"], properties: PresentationDocument["properties"] = {}): PresentationDocument => ({
  format: 1,
  layouts,
  properties,
});

/** Items of projects: a kind of item, a budget shown for one kind only, and a field of one project. */
async function items() {
  const projects = await createDb("Projects");
  const open = await addRow(projects, "Open project");
  const secret = await addRow(projects, "Secret project");
  const db = await createDb("Items");
  const kind = await addProp(db.id, "Kind", "select", {
    options: [
      { id: "bug", name: "Bug", color: "red" },
      { id: "idea", name: "Idea", color: "blue" },
    ],
  });
  const budget = await addProp(db.id, "Budget", "number");
  const project = await addProp(db.id, "Project", "relation", { databaseId: projects.id });
  const own = await addProp(db.id, "Field of the secret project", "text");
  const row = await addRow(db, "Crash", { [kind.id]: "bug", [budget.id]: 771706, [project.id]: [open] });
  return { projects, open, secret, db, kind, budget, project, own, row };
}

describe("the presentation document of a database", () => {
  it("is standard until somebody saves one, and back to standard keeps counting", async () => {
    const { db, kind, budget } = await items();
    expect(await read(boris, db.id)).toEqual({ version: 0, document: null });
    const document = doc([layout("all", [fields("top", kind.id), text()])], { [budget.id]: on(kind, "idea") });
    expect(ok(await put(boris, db.id, 0, document))).toEqual({ version: 1, document });
    expect(await read(alice, db.id)).toEqual({ version: 1, document });
    expect(ok(await put(alice, db.id, 1, null))).toEqual({ version: 2, document: null });
    expect(await read(boris, db.id)).toEqual({ version: 2, document: null });
    expect(ok(await put(boris, db.id, 2, document)).version).toBe(3);
    expect(app.db.select().from(databasePresentations).all()).toMatchObject([{ databaseId: db.id, version: 3, changedBy: await boris.id() }]);
  });

  it("comes with the database too, whose copy is out of date once somebody saves", async () => {
    const { db, kind } = await items();
    const get = (etag = "") => boris.request("GET", `/api/databases/${db.id}`, undefined, etag ? { "if-none-match": etag } : {});
    const before = await get();
    expect(ok(before).presentation).toEqual({ version: 0, document: null });
    expect((await get(before.headers.etag)).statusCode).toBe(304);
    for (const [version, document] of [doc([layout("l", [text()], on(kind, "bug"))]), null].entries()) {
      const { etag } = (await get()).headers;
      const saved = await put(boris, db.id, version, document);
      const after = await get(etag);
      expect(ok(after).presentation).toEqual(ok(saved));
      expect((await get(after.headers.etag)).statusCode).toBe(304);
    }
  });

  it("has several layouts with rules, one without at most, and no rule on a column that has a condition", async () => {
    const { db, kind, budget } = await items();
    const options = kind.config.options!.map(({ id }) => id);
    const both = doc([
      layout("rest", [text()]),
      layout("bugs", [fields("f", budget.id), text()], on(kind, options[0]!)),
      layout("more", [text()], on(kind, options[1]!)),
    ]);
    ok(await put(boris, db.id, 0, both));
    expect((await read(boris, db.id)).document).toEqual(both);
    const refused = async (document: PresentationDocument) => expect((await put(boris, db.id, 1, document)).statusCode).toBe(400);
    await refused(doc([layout("rest", [text()]), layout("another", [text()])]));
    await refused(doc([layout("bugs", [text()], on(kind, options[0]!))], { [kind.id]: on(kind, options[0]!) }));
    expect((await read(boris, db.id)).version).toBe(1);
  });

  it("comes with the page of each row, so that it is drawn right at once, and with no other page", async () => {
    const { db, row, kind } = await items();
    const pageOf = async (who: Client, id: string) => ok(await who.get(`/api/pages/${id}`));
    expect((await pageOf(alice, row)).presentation).toEqual({ version: 0, document: null });
    const document = doc([layout("l", [text()], on(kind, "bug"))]);
    ok(await put(boris, db.id, 0, document));
    expect((await pageOf(alice, row)).presentation).toEqual({ version: 1, document });
    expect(await pageOf(alice, db.id)).not.toHaveProperty("presentation");
    expect((await eve.get(`/api/pages/${row}`)).statusCode).toBe(404);
  });

  it("refuses the second of two people who save at once, tells them so, and keeps the first", async () => {
    const { db, kind } = await items();
    const [first, second] = [doc([layout("first", [text()])]), doc([layout("second", [fields("a", kind.id)])])];
    ok(await put(boris, db.id, 0, first));
    const refused = await put(alice, db.id, 0, second);
    expect(refused.statusCode).toBe(409);
    expect(refused.json()).toMatchObject({ error: "presentation_changed", version: 1 });
    expect(refused.json().message.length).toBeGreaterThan(20);
    expect(await read(alice, db.id)).toEqual({ version: 1, document: first });
    ok(await put(alice, db.id, 1, second));
    expect((await put(boris, db.id, 5, first)).statusCode).toBe(409);
    expect((await put(boris, db.id, 0, null)).statusCode).toBe(409);
  });

  it("is changed by people who may change the structure, and by nobody while the database is locked", async () => {
    const { db } = await items();
    const [viewer, editor] = [await person("Viewer"), await person("Editor")];
    await share(db.id, viewer, "viewer");
    await share(db.id, editor, "commenter");
    for (const who of [viewer, editor]) {
      const readable = await who.get(url(db.id));
      expect(readable.statusCode).toBe(200);
      const structure = await who.patch(`/api/databases/${db.id}/properties/${db.properties[0]!.id}`, { name: "Other" });
      const saved = await put(who, db.id, 0, null);
      expect([saved.statusCode, saved.json().error]).toEqual([structure.statusCode, structure.json().error]);
      expect(saved.statusCode).toBeGreaterThanOrEqual(403);
    }
    ok(await boris.patch(`/api/pages/${db.id}`, { locked: true }));
    const locked = await put(boris, db.id, 0, null);
    expect([locked.statusCode, locked.json().error]).toEqual([423, "locked"]);
    expect(await read(boris, db.id)).toEqual({ version: 0, document: null });
  });

  it("answers people without access like a database that doesn't exist", async () => {
    const { db, row, projects, open } = await items();
    ok(await put(boris, db.id, 0, doc([layout("all", [text()])])));
    const nobody = new Client(app);
    for (const [path, invented] of [
      [url(db.id), url(randomUUID())],
      [url(db.id, row), url(db.id, randomUUID())],
      [url(projects.id, row), url(randomUUID(), row)],
    ] as const) {
      const [real, none] = [await eve.get(path), await eve.get(invented)];
      expect(real.statusCode).toBe(404);
      expect(real.body).toBe(none.body);
      expect((await nobody.get(path)).statusCode).toBe(401);
    }
    const [real, none] = [await put(eve, db.id, 0, null), await put(eve, randomUUID(), 0, null)];
    expect([real.statusCode, real.body]).toEqual([404, none.body]);
    // A row opens the document of its own database only.
    await share(open, eve);
    expect((await eve.get(url(db.id, open))).statusCode).toBe(404);
    expect((await eve.get(url(projects.id))).statusCode).toBe(404);
    expect(await read(eve, projects.id, open)).toEqual({ version: null, document: null });
  });

  it("refuses what the schema doesn't allow", async () => {
    const { db, kind, budget, project } = await items();
    const fine = doc([layout("all", [text()])]);
    const wrong: unknown[] = [
      { ...fine, extra: true },
      { ...fine, format: 2 },
      doc([layout("a", [text()]), layout("b", [text()])]),
      doc([layout("a", [text("1"), text("2")])]),
      doc([layout("a", [fields("1", kind.id), fields("2", kind.id)])]),
      doc([], { [budget.id]: on(project, "x"), [project.id]: on(kind, "bug") }),
      doc([layout("a", [{ ...text(), color: "red" } as PresentationSection])]),
      doc([], { [budget.id]: on(kind) }),
      doc([layout("a", [{ id: "x", kind: "later", padding: "x".repeat(200_000) } as PresentationSection])]),
    ];
    for (const document of wrong)
      expect((await boris.put(url(db.id), { baseVersion: 0, document })).statusCode, JSON.stringify(document).slice(0, 200)).toBe(400);
    expect((await boris.put(url(db.id), { document: fine })).statusCode).toBe(400);
    expect((await boris.put(url(db.id), { baseVersion: 0, document: fine, force: true })).statusCode).toBe(400);
    expect(await read(boris, db.id)).toEqual({ version: 0, document: null });
    // A kind of section from a later version is kept as it is.
    const later = doc([layout("a", [{ id: "x", kind: "later", anything: [1, { a: null }] } as PresentationSection])]);
    expect(ok(await put(boris, db.id, 0, later)).document).toEqual(later);
  });

  it("refuses a section without what its kind needs, by the route and the preview", async () => {
    const { db, kind } = await items();
    const { items: _items, ...bare } = fields("bare", kind.id) as Extract<PresentationSection, { kind: "properties" }>;
    for (const section of [bare, { ...bare, items: null }, { ...bare, items: [null] }, { id: "v", kind: "view", title: "", folded: false }]) {
      const document = doc([layout("l", [section as PresentationSection])]);
      expect((await put(boris, db.id, 0, document)).statusCode, JSON.stringify(section)).toBe(400);
      expect((await boris.post(`${url(db.id)}/preview`, { document })).statusCode).toBe(400);
    }
    expect(await read(boris, db.id)).toEqual({ version: 0, document: null });
  });

  it("refuses columns, options, rows, people and views that aren't there or can't be read, in the same words", async () => {
    const { db, kind, budget, project, projects, open, secret } = await items();
    const other = await createDb("Other");
    const foreign = await addProp(other.id, "Foreign", "select", { options: [{ id: "bug", name: "Bug", color: "red" }] });
    const [title] = db.properties;
    const done = await addProp(db.id, "Done", "checkbox");
    const view = (databaseId: string, viewId: string): PresentationSection => ({ id: "v", kind: "view", title: "", folded: false, databaseId, viewId });
    const refused = async (who: Client, document: PresentationDocument) => {
      const res = await put(who, db.id, 0, document);
      expect(res.statusCode, res.body).toBe(400);
      return res.json();
    };
    const answers = [];
    for (const document of [
      doc([layout("a", [fields("s", foreign.id)])]),
      doc([layout("a", [text()], on(foreign, "bug"))]),
      doc([], { [foreign.id]: on(kind, "bug") }),
      doc([], { [title!.id]: on(kind, "bug") }),
      doc([], { [kind.id]: on(budget, "1") }),
      doc([], { [budget.id]: on(kind, "gone") }),
      doc([], { [budget.id]: on(done, "yes") }),
      doc([], { [budget.id]: on(project, randomUUID()) }),
      doc([], { [budget.id]: on(project, await addRow(other, "Not a project")) }),
      doc([layout("a", [view(other.id, db.views[0]!.id)])]),
      doc([layout("a", [view(randomUUID(), randomUUID())])]),
      doc([{ ...layout("a", [text()]), header: { icon: "above", cover: true, pinned: [foreign.id] } }]),
    ])
      answers.push(await refused(boris, document));
    expect(new Set(answers.map((answer) => JSON.stringify(answer))).size).toBe(1);
    expect(answers[0]).toMatchObject({ error: "bad_presentation" });

    // Alice may change the items, but not read the projects: a hidden one is answered like one that isn't there.
    const outside = ok(await boris.post("/api/databases", { workspaceId: await boris.personalWorkspace(), parentId: null, title: "Private" }))
      .database as DatabaseData;
    const hidden = await addRow(outside, "Hidden");
    const link = await addProp(db.id, "Private link", "relation", { databaseId: outside.id });
    const [real, none] = [
      await refused(alice, doc([], { [budget.id]: on(link, hidden) })),
      await refused(alice, doc([], { [budget.id]: on(link, randomUUID()) })),
    ];
    expect(real).toEqual(none);
    expect(await refused(alice, doc([layout("a", [view(outside.id, outside.views[0]!.id)])]))).toEqual(
      await refused(alice, doc([layout("a", [view(outside.id, randomUUID())])])),
    );

    const everything = doc(
      [
        {
          ...layout("a", [fields("s", kind.id, budget.id), view(projects.id, projects.views[0]!.id)], on(done, "true")),
          header: { icon: "beside", cover: false, pinned: [kind.id] },
        },
        layout("b", [text()], on(project, open, secret)),
      ],
      { [budget.id]: on(kind, "bug", "idea") },
    );
    ok(await put(alice, db.id, 0, everything));
  });

  it("stays as it is when a column, an option or a project it names is deleted, and can still be saved", async () => {
    const { db, kind, budget, project, own, open, secret } = await items();
    const document = doc([layout("a", [fields("s", own.id, budget.id), text()], on(project, secret))], {
      [budget.id]: on(kind, "bug"),
      [own.id]: on(project, secret),
    });
    ok(await put(boris, db.id, 0, document));
    ok(await boris.delete(`/api/databases/${db.id}/properties/${own.id}`));
    ok(await boris.patch(`/api/databases/${db.id}/properties/${kind.id}`, { config: { options: [{ id: "idea", name: "Idea", color: "blue" }] } }));
    ok(await boris.delete(`/api/pages/${secret}`));
    expect(await read(boris, db.id)).toEqual({ version: 1, document });
    const next = { ...document, layouts: [...document.layouts, layout("b", [text()], on(project, open))] };
    expect(ok(await put(boris, db.id, 1, next))).toEqual({ version: 2, document: next });
  });

  it("is written by nobody with a read-only token, and read by its own", async () => {
    const { db } = await items();
    const token = async (readOnly: boolean) =>
      ok(await boris.post("/api/tokens", { name: "Script", workspaceIds: [space], readOnly, expiresInDays: null })) as { token: string };
    const anon = new Client(app);
    const [reading, writing] = [await token(true), await token(false)].map(({ token }) => ({ authorization: `Bearer ${token}` }));
    expect((await anon.request("GET", url(db.id), undefined, reading)).statusCode).toBe(200);
    expect((await anon.request("PUT", url(db.id), { baseVersion: 0, document: null }, reading)).statusCode).toBe(403);
    expect((await anon.request("PUT", url(db.id), { baseVersion: 0, document: null }, writing)).statusCode).toBe(200);
  });

  it("goes with the database when it is deleted for good, and comes back with it from the trash", async () => {
    const { db } = await items();
    const document = doc([layout("a", [text()])]);
    ok(await put(boris, db.id, 0, document));
    ok(await boris.delete(`/api/pages/${db.id}`));
    expect((await boris.get(url(db.id))).statusCode).toBe(404);
    ok(await boris.post(`/api/pages/${db.id}/restore`));
    expect(await read(boris, db.id)).toEqual({ version: 1, document });
    ok(await boris.delete(`/api/pages/${db.id}`));
    ok(await boris.delete(`/api/pages/${db.id}/permanent`));
    expect(app.db.select().from(databasePresentations).all()).toEqual([]);
  });
});

describe("somebody with access to single rows", () => {
  /** Conditions and layouts for the open and the secret project, a view of the projects, and a section of a later version. */
  async function arranged() {
    const made = await items();
    const { db, kind, budget, project, own, open, secret, projects, row } = made;
    const document = doc(
      [
        layout("secret", [fields("hidden", own.id), text()], on(project, secret)),
        layout(
          "open",
          [fields("top", kind.id, own.id), fields("only-secret", own.id), text()].filter(({ id }) => id !== "only-secret"),
          on(project, open, secret),
        ),
        layout("rest", [
          fields("top", kind.id, budget.id),
          { id: "projects", kind: "view", title: "All projects", folded: false, databaseId: projects.id, viewId: projects.views[0]!.id },
          { id: "later", kind: "later", secret } as PresentationSection,
          { id: "links", kind: "links", title: "", folded: false, when: on(project, secret) } as PresentationSection,
        ]),
      ],
      { [own.id]: on(project, secret), [budget.id]: on(kind, "idea") },
    );
    ok(await put(boris, db.id, 0, document));
    await share(row, eve, "editor");
    await share(open, eve);
    return { ...made, document };
  }

  it("gets no ids of rows they can't read, nor what then depends on nothing readable, and no version", async () => {
    const { db, row, kind, budget, project, own, open, secret, projects, document } = await arranged();
    const state = await read(eve, db.id, row);
    expect(state).toEqual({
      version: null,
      document: doc([layout("open", [fields("top", kind.id), text()], on(project, open)), layout("rest", [fields("top", kind.id, budget.id)])], {
        [budget.id]: on(kind, "idea"),
      }),
    });
    for (const id of [secret, own.id, projects.id]) expect(JSON.stringify(state)).not.toContain(id);
    expect((await eve.get(url(db.id))).statusCode).toBe(404);
    expect((await put(eve, db.id, 1, null)).statusCode).toBe(404);
    // The same with the page of the row, and nothing of it once they aren't told where the row lives.
    const page = async () => ok(await eve.get(`/api/pages/${row}`));
    expect(await page()).toMatchObject({ page: { parentId: db.id }, presentation: state });
    const scope = workspaceScope(app.db, space);
    patchPolicy(app.db, scope, 0, { features: { guests: true } });
    const placeless = await page();
    expect(placeless.page.parentId).toBeNull();
    expect(placeless).not.toHaveProperty("presentation");
    // Somebody with the whole database gets it as it is, whatever row they name: but not a view of a database they can't open.
    expect(await read(alice, db.id, row)).toEqual({ version: 1, document });
    await share(db.id, eve);
    const opened = (section: PresentationSection) => section.kind !== "view";
    const layouts = document.layouts.map((one) => ({
      ...one,
      tabs: one.tabs.map((tab) => ({ ...tab, main: tab.main.filter(opened), side: tab.side.filter(opened) })),
    }));
    expect(await read(eve, db.id, row)).toEqual({ version: 1, document: { ...document, layouts } });
  });

  it("gets nothing when nothing is left, like a database without a document", async () => {
    const { db, row, project, own, secret } = await arranged();
    ok(await put(boris, db.id, 1, doc([layout("secret", [text()], on(project, secret))], { [own.id]: on(project, secret) })));
    expect(await read(eve, db.id, row)).toEqual({ version: null, document: null });
  });

  it("gets the header and the side column with what they can read of them, also as a viewer and when no section is left", async () => {
    const { db, row, kind, budget, project, own, open, secret } = await arranged();
    const header = { icon: "beside" as const, cover: false, pinned: [own.id, budget.id, kind.id] };
    const arrange = (main: PresentationSection[], side: PresentationSection[]) => ({
      ...doc([{ id: "l", name: "", header, tabs: [{ id: "t", name: "", main, side }] }], { [own.id]: on(project, secret), [budget.id]: on(kind, "idea") }),
    });
    const links: PresentationSection = { id: "links", kind: "links", title: "", folded: false };
    const whole = arrange(
      [fields("main", kind.id)],
      [{ ...fields("secret", own.id), when: on(project, secret) } as PresentationSection, fields("side", budget.id), links],
    );
    ok(await put(boris, db.id, 1, whole));
    const told = {
      version: null,
      document: {
        ...doc(
          [
            {
              id: "l",
              name: "",
              header: { ...header, pinned: [budget.id, kind.id] },
              tabs: [{ id: "t", name: "", main: [fields("main", kind.id)], side: [fields("side", budget.id), links] }],
            },
          ],
          {
            [budget.id]: on(kind, "idea"),
          },
        ),
      },
    };
    expect(await read(eve, db.id, row)).toEqual(told);
    await share(row, eve, "viewer");
    expect(await read(eve, db.id, row)).toEqual(told);
    // Neither may arrange, and a row of theirs that isn't there says no more than one they can't read.
    expect((await put(eve, db.id, 2, null)).statusCode).toBe(404);
    expect((await eve.get(url(db.id, open))).statusCode).toBe(404);

    ok(await put(boris, db.id, 2, arrange([], [{ ...fields("secret", kind.id), when: on(project, secret) } as PresentationSection])));
    const left = await read(eve, db.id, row);
    expect(left.document?.layouts).toEqual([
      { id: "l", name: "", header: { ...header, pinned: [budget.id, kind.id] }, tabs: [{ id: "t", name: "", main: [], side: [] }] },
    ]);
    expect(JSON.stringify(left)).not.toContain(secret);
  });

  it("gets the tabs with something for them, and no name of the others", async () => {
    const { db, row, kind, budget, project, own, open, secret } = await arranged();
    const single = (kind: "text" | "comments" | "links"): PresentationSection => ({ id: kind, kind, title: "", folded: false });
    const work = {
      id: "work",
      name: "Work",
      main: [fields("work", kind.id), { ...single("links"), when: on(project, open) } as PresentationSection],
      side: [fields("cost", budget.id)],
    };
    const talk = { id: "talk", name: "Talk", main: [single("comments"), single("text")], side: [] };
    const hush = { id: "hush", name: "Hush project", main: [{ ...fields("hush", own.id), when: on(project, secret) } as PresentationSection], side: [] };
    const arrange = (...tabs: (typeof work)[]) => doc([{ id: "l", name: "", tabs }], { [own.id]: on(project, secret) });
    ok(await put(boris, db.id, 1, arrange(work, hush, talk)));
    const told = await read(eve, db.id, row);
    expect(told).toEqual({ version: null, document: { ...arrange(work, talk), properties: {} } });
    // The page of the row brings the same: nothing else has to be asked for.
    expect(ok(await eve.get(`/api/pages/${row}`)).presentation).toEqual(told);
    await share(row, eve, "viewer");
    expect(await read(eve, db.id, row)).toEqual(told);
    expect((await put(eve, db.id, 2, null)).statusCode).toBe(404);
  });

  it("gets the layout of the row alone as a viewer, and no name of one for a type they aren't told of", async () => {
    const { db, row, kind } = await items();
    const named = (name: string, when?: ShowWhen) => ({
      id: randomUUID(),
      name,
      ...(when && { when }),
      tabs: [{ id: "t", name: `${name} tab`, main: [{ ...text(), title: `${name} section` }], side: [] }],
    });
    const [bugs, ideas, rest] = [named("Bugs", on(kind, "bug")), named("Ideas", on(kind, "idea")), named("Rest")];
    ok(await put(boris, db.id, 0, doc([ideas, bugs, rest])));
    await share(row, eve);
    const told = async () => {
      const [alone, page, cells] = [await eve.get(url(db.id, row)), await eve.get(`/api/pages/${row}`), await eve.get(`/api/databases/${db.id}/rows/${row}`)];
      expect([alone.statusCode, page.statusCode, cells.statusCode]).toEqual([200, 200, 200]);
      expect(page.json().presentation).toEqual(alone.json());
      return { state: alone.json() as PresentationState, raw: alone.body + page.body + cells.body };
    };
    const { when: _bug, ...bug } = bugs;
    const first = await told();
    expect(first.state).toEqual({ version: null, document: doc([{ ...bug, name: "" }]) });
    expect(first.raw).not.toMatch(/Idea|Rest/);
    // Another type brings the other one, by the next request.
    ok(await boris.patch(`/api/databases/${db.id}/rows/${row}`, { values: { [kind.id]: "idea" } }));
    const second = await told();
    expect(second.state.document?.layouts.map(({ id, when }) => [id, when])).toEqual([[ideas.id, undefined]]);
    expect(second.raw).not.toMatch(/Bug|Rest/);
    // Whoever may choose the type gets each layout, and the page can follow at once.
    await share(row, eve, "editor");
    expect((await told()).state.document).toEqual(doc([ideas, bugs, rest]));
  });

  it("gets no ids of people they don't know", async () => {
    const { db, row, budget } = await arranged();
    const people = await addProp(db.id, "People", "person");
    const [known, unknown] = [await boris.id(), await alice.id()];
    ok(await put(boris, db.id, 1, doc([], { [budget.id]: on(people, known, unknown) })));
    const seen = JSON.stringify(await read(eve, db.id, row));
    const directory = ok(await eve.get("/api/users")).users.map(({ id }: { id: string }) => id) as string[];
    for (const id of [known, unknown]) expect(seen.includes(id), id).toBe(directory.includes(id));
  });
});

describe("live events", () => {
  function tab(userId: string) {
    const got: { type: string }[] = [];
    const res = { write: (chunk: string) => void got.push(JSON.parse(chunk.replace(/^data: /, ""))), end() {} } as unknown as ServerResponse;
    app.liveEvents.connect(userId, res);
    return got;
  }

  it("tell readers of the database and of one row, and nobody else", async () => {
    const { db, row, kind, budget, project, secret } = await items();
    const guest = await person("Guest");
    await share(row, eve);
    const tabs = await Promise.all([alice, eve, guest].map(async (who) => tab(await who.id())));
    app.liveEvents.flush();
    const heard = () => {
      app.liveEvents.flush();
      return tabs.map((got) => got.splice(0));
    };
    heard();
    ok(await put(boris, db.id, 0, doc([], { [budget.id]: on(kind, "bug") })));
    // The views too: the column with a condition is put into them as hidden.
    const views = { type: "database", pageId: db.id };
    expect(heard()).toEqual([
      [views, { type: "presentation", pageId: db.id, databaseId: db.id }],
      [{ type: "presentation", pageId: row, databaseId: db.id }],
      [],
    ]);
    // What changed is about a project Eve can't read: a message would tell her that something is hidden.
    ok(await put(boris, db.id, 1, doc([layout("x", [text()], on(project, secret))], { [budget.id]: on(kind, "bug") })));
    expect(heard()).toEqual([[{ type: "presentation", pageId: db.id, databaseId: db.id }], [], []]);
    ok(await put(boris, db.id, 2, null));
    expect(heard()).toEqual([
      [views, { type: "presentation", pageId: db.id, databaseId: db.id }],
      [{ type: "presentation", pageId: row, databaseId: db.id }],
      [],
    ]);
    // A refused one changes nothing.
    expect((await put(boris, db.id, 2, null)).statusCode).toBe(409);
    expect(heard()).toEqual([[], [], []]);
  });
});

describe("a copied database", () => {
  it("has the document with its own columns, and starts at version 1", async () => {
    const parent = await boris.createPage(space, "Everything");
    const made = await createDb("Items", parent);
    const kind = await addProp(made.id, "Kind", "select", { options: [{ id: "bug", name: "Bug", color: "red" }] });
    const budget = await addProp(made.id, "Budget", "number");
    const project = await addProp(made.id, "Parent item", "relation", { databaseId: made.id });
    const outside = await createDb("Projects");
    const link = await addProp(made.id, "Project", "relation", { databaseId: outside.id });
    const [inside, kept] = [await addRow(made, "Inside"), await addRow(outside, "Outside")];
    const document = doc(
      [
        { ...layout("a", [fields("s", kind.id, budget.id), text()], on(project, inside)), header: { icon: "none", cover: true, pinned: [kind.id] } },
        layout("b", [{ id: "v", kind: "view", title: "", folded: true, databaseId: made.id, viewId: made.views[0]!.id }], on(link, kept)),
      ],
      { [budget.id]: on(kind, "bug") },
    );
    ok(await put(boris, made.id, 0, null));
    ok(await put(boris, made.id, 1, document));

    const page = ok(await boris.post(`/api/pages/${parent}/duplicate`)).page.id as string;
    const copyId = (ok(await boris.get(`/api/workspaces/${space}/pages`)).pages as { id: string; parentId: string | null }[]).find(
      ({ parentId }) => parentId === page,
    )!.id;
    const copy = ok(await boris.get(`/api/databases/${copyId}`)).database as DatabaseData;
    const ids = new Map<string, string>([
      [made.id, copy.id],
      [made.views[0]!.id, copy.views[0]!.id],
      [inside, copy.rows.find(({ title }) => title === "Inside")!.id],
      ...[kind, budget, project, link].map(({ id, name }) => [id, copy.properties.find((property) => property.name === name)!.id] as [string, string]),
    ]);
    expect([...ids].every(([from, to]) => from !== to)).toBe(true);
    let expected = JSON.stringify(document);
    for (const [from, to] of ids) expected = expected.replaceAll(from, to);
    expect(expected).toContain(kept);
    expect(await read(boris, copy.id)).toEqual({ version: 1, document: JSON.parse(expected) });
    expect(await read(boris, made.id)).toEqual({ version: 2, document });

    // Each has its own from here on.
    ok(await put(boris, copy.id, 1, null));
    expect((await read(boris, made.id)).document).toEqual(document);
    const plain = await createDb("Plain");
    ok(await put(boris, plain.id, 0, null));
    ok(await boris.post(`/api/pages/${plain.id}/duplicate`));
    expect(app.db.select({ version: databasePresentations.version }).from(databasePresentations).all()).toHaveLength(3);
  });
});

describe("a public page", () => {
  it("never contains a value that a condition hides, nor the document", async () => {
    const { db, kind, budget, own, project, secret, row } = await items();
    const link = async (page: string, body = {}) => ok(await boris.put(`/api/pages/${page}/public-link`, body)).link.token as string;
    const anon = new Client(app);
    const idea = await addRow(db, "Plane", { [kind.id]: "idea", [budget.id]: 424242, [own.id]: "for nobody" });
    const whole = await link(db.id, { wholeDatabases: true });
    const single = await link(row);
    const pagesOf = async () => ({
      database: (await anon.get(`/api/public/${whole}/databases/${db.id}`)).body,
      bug: (await anon.get(`/api/public/${whole}/pages/${row}`)).body,
      idea: (await anon.get(`/api/public/${whole}/pages/${idea}`)).body,
      single: (await anon.get(`/api/public/${single}/pages/${row}`)).body,
    });
    const before = await pagesOf();
    for (const body of [before.database, before.bug, before.single]) expect(body).toContain("771706");

    ok(await put(boris, db.id, 0, doc([layout("Internal layout", [text()])], { [budget.id]: on(kind, "idea"), [own.id]: on(project, secret) })));
    const after = await pagesOf();
    for (const body of Object.values(after)) {
      expect(body).not.toContain("771706");
      expect(body).not.toContain("for nobody");
      expect(body).not.toContain("Internal layout");
      expect(body).not.toContain(secret);
    }
    expect(after.database).toContain("424242");
    expect(after.idea).toContain("424242");
    // A controlling column that is gone counts as not met here: in doubt nothing is shown.
    app.db.delete(databaseProperties).where(eq(databaseProperties.id, kind.id)).run();
    for (const body of Object.values(await pagesOf())) for (const value of ["771706", "424242"]) expect(body).not.toContain(value);
  });

  it("contains no row of a view over a relation its author can't read, whatever the document says", async () => {
    const { projects, db, kind, budget, project, open } = await items();
    const none = await addRow(db, "Without a project", { [kind.id]: "idea" });
    await share(projects.id, alice);
    await share(db.id, alice, "full");
    ok(
      await boris.patch(`/api/databases/${db.id}/views/${db.views[0]!.id}`, {
        config: { filters: [{ propertyId: project.id, operator: "not_contains", value: "open" }] },
      }),
    );
    const token = ok(await alice.put(`/api/pages/${db.id}/public-link`, {})).link.token as string;
    ok(await put(boris, db.id, 0, doc([], { [budget.id]: on(kind, "idea") })));
    const rows = async () => ok(await new Client(app).get(`/api/public/${token}/databases/${db.id}`)).database.rows.map((row: { id: string }) => row.id);
    expect(await rows()).toEqual([none]);
    // Out of the space too: the database stays hers to publish, the projects are nobody's she knows.
    ok(await boris.delete(`/api/pages/${projects.id}/shares/${await alice.id()}`));
    ok(await boris.delete(`/api/workspaces/${space}/members/${await alice.id()}`));
    expect(await rows()).toEqual([]);
    ok(await put(boris, db.id, 1, doc([], { [budget.id]: on(project, open) })));
    expect(await rows()).toEqual([]);
  });

  it("gives out no file of a cell its page doesn't show, once the author of its link has no role on the database", async () => {
    const { db, kind, budget, row } = await items();
    const files = await addProp(db.id, "Files", "file");
    const file = randomUUID();
    await fileStore(app.config.dataDir).putBuffer(file, Buffer.from("abc"), "text/plain");
    app.db.insert(attachments).values({ id: file, pageId: row, filename: "plan.txt", mimeType: "text/plain", size: 3 }).run();
    ok(await boris.patch(`/api/databases/${db.id}/rows/${row}`, { values: { [files.id]: [{ id: file, name: "plan.txt" }] } }));
    ok(await boris.patch(`/api/pages/${row}`, { propertiesView: "hidden" }));
    ok(await boris.delete(`/api/workspaces/${space}/members/${await alice.id()}`));
    await share(db.id, alice);
    await share(row, alice, "full");
    // Everything of the database, as long as she may read it.
    const token = ok(await alice.put(`/api/pages/${row}/public-link`, { wholeDatabases: true })).link.token as string;
    ok(await put(boris, db.id, 0, doc([], { [budget.id]: on(kind, "idea") })));
    const given = async () => (await new Client(app).get(`/api/public/${token}/attachments/${file}`)).statusCode;
    expect(await given()).toBe(200);
    ok(await boris.delete(`/api/pages/${db.id}/shares/${await alice.id()}`));
    expect(await given()).toBe(404);
    expect((await new Client(app).get(`/api/public/${token}/pages/${row}`)).body).toContain("Crash");
  });
});
