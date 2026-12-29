import { randomBytes } from "node:crypto";
import { groupRows, optionsOfBoard, type DatabaseData, type DatabaseProperty, type SelectOption, type ViewConfig } from "@nibloft/shared";
import { and, eq } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { beforeEach, describe, expect, it } from "vitest";
import { createApiToken } from "../src/api-tokens.js";
import { databaseProperties, databaseViews, pagePermissions, pages } from "../src/db/schema.js";
import { Client, inviteUser, makeApp, setupAdmin, usePartialDatabases } from "./helpers.js";
import { applyPage, collect, deviceDatabase, responsePage } from "./mobile-database-fixture.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

/**
 * Options offered for some rows only: a tracker with the projects App, Web and one that Nina, who edits the items, can't read.
 * People with a part of the items are in project-leaks.test.ts.
 */
const SECRET = "HIDDEN";
type When = SelectOption["when"];

let app: FastifyInstance;
let owner: Client;
let nina: Client;
let ninaId: string;
let ws: string;
let projects: string;
let items: string;
let view: string;
const p = {} as Record<"app" | "web" | "secret", string>;
const c = {} as Record<"project" | "status" | "area" | "labels" | "urgent" | "lead", string>;

const ok = (answer: LightMyRequestResponse) => {
  expect(answer.statusCode, answer.body).toBe(200);
  return answer.json();
};
const at = (path = "") => `/api/databases/${items}${path}`;
const option = (id: string, when?: When | null, group?: SelectOption["group"], name = id) => ({
  id,
  name,
  color: "gray" as const,
  ...(group && { group }),
  ...(when !== undefined && { when }),
});
const by = (propertyId: string, ...isAnyOf: string[]): When => ({ propertyId, isAnyOf });
const database = async (title: string, parentId: string | null = null) =>
  ok(await owner.post("/api/databases", { workspaceId: ws, parentId, title })).database as DatabaseData;
const add = async (id: string, name: string, type: string, config = {}): Promise<string> =>
  ok(await owner.post(`/api/databases/${id}/properties`, { name, type, config })).property.id;
const row = async (id: string, title: string, values = {}, client = owner): Promise<string> =>
  ok(await client.post(`/api/databases/${id}/rows`, { title, values })).row.id;
const optionsOf = (properties: DatabaseProperty[], id: string) => properties.find((column) => column.id === id)!.config.options!;
const sent = async (id: string, client = owner) => optionsOf(ok(await client.get(at("/properties"))).properties, id);
const stored = (id: string) =>
  (
    app.db
      .select()
      .from(databaseProperties)
      .where(and(eq(databaseProperties.id, id), eq(databaseProperties.databaseId, items)))
      .get()!.config as DatabaseProperty["config"]
  ).options!;
/** As the web saves: with the options the list was made from, those they are sent now if nothing else is said. */
const save = async (id: string, options: object[], client = owner, optionsBefore?: object[]) =>
  client.patch(at(`/properties/${id}`), { config: { options }, optionsBefore: optionsBefore ?? (await sent(id, client)) });
const ids = (options: { id: string }[]) => options.map(({ id }) => id);
const cells = (id: string) => app.db.select().from(pages).where(eq(pages.id, id)).get()!.props as Record<string, unknown>;

beforeEach(async () => {
  app = await makeApp();
  owner = await setupAdmin(app);
  ws = await owner.personalWorkspace();
  projects = (await database("Projects")).id;
  p.app = await row(projects, "App");
  p.web = await row(projects, "Web");
  p.secret = await row(projects, `${SECRET} project`);
  const made = await database("Items");
  items = made.id;
  view = made.views[0]!.id;
  c.project = await add(items, "Project", "relation", { databaseId: projects });
  ok(await owner.put(at(`/properties/${c.project}/meaning`), { single: true }));
  c.status = await add(items, "Status", "status", {
    options: [
      option("idea", by(c.project, p.web), "todo"),
      option("draft", by(c.project, p.app), "todo"),
      option("open", undefined, "todo"),
      option("mole", by(c.project, p.secret), "todo", `${SECRET} status`),
      option("both", by(c.project, p.app, p.secret), "in_progress"),
      option("live", by(c.project, p.web), "done"),
    ],
  });
  c.area = await add(items, "Area", "select", { options: [option("plain"), option("other")] });
  c.labels = await add(items, "Labels", "multi_select", {
    options: [option("bug"), option("seo", by(c.project, p.web)), option("dig", by(c.project, p.secret), undefined, `${SECRET} label`)],
  });
  c.urgent = await add(items, "Urgent", "checkbox");
  c.lead = await add(items, "Lead", "person");
  nina = await inviteUser(app, owner, { name: "Nina", email: "nina@example.com", password: "motdepasse-nina", locale: "en" });
  ninaId = await nina.id();
  const share = (pageId: string, role: "viewer" | "editor") => app.db.insert(pagePermissions).values({ pageId, userId: ninaId, role }).run();
  usePartialDatabases();
  share(items, "editor");
  share(p.app, "viewer");
  share(p.web, "viewer");
});

/** A database with its rows, as moving it to another space leaves it. */
const moveTo = (workspaceId: string, id: string) => {
  app.db.update(pages).set({ workspaceId, parentId: null }).where(eq(pages.id, id)).run();
  app.db.update(pages).set({ workspaceId }).where(eq(pages.parentId, id)).run();
};

const clean = (body: string) => {
  expect(body).not.toContain(SECRET);
  for (const id of [p.secret, "mole", "dig"]) expect(body.includes(`"${id}"`) ? body : "", id).toBe("");
};

describe("what an option can depend on", () => {
  it("is a value of another column of this database that controls conditions", async () => {
    const accept = async (when: When) => {
      expect(ok(await save(c.area, [option("plain", when)])).property.config.options).toEqual([option("plain", when)]);
      expect(stored(c.area)).toEqual([option("plain", when)]);
      ok(await save(c.area, [option("plain", null)]));
      expect(stored(c.area)).toEqual([option("plain")]);
    };
    await accept(by(c.project, p.app, p.web));
    await accept(by(c.status, "open"));
    await accept(by(c.labels, "bug", "seo"));
    await accept(by(c.urgent, "true"));
    await accept(by(c.lead, ninaId));
    const text = await add(items, "Text", "text");
    const elsewhere = await add(projects, "Kind", "select", { options: [option("x")] });
    for (const when of [
      by(c.area, "plain"),
      by(text, "x"),
      by(elsewhere, "x"),
      by("nowhere", "x"),
      by(c.project, items),
      by(c.project, "gone"),
      by(c.status, "gone"),
      by(c.urgent, "yes"),
    ]) {
      const refused = await save(c.area, [option("plain", when)]);
      expect([refused.statusCode, refused.json().error], JSON.stringify(when)).toEqual([400, "bad_option_condition"]);
    }
    expect((await save(c.area, [option("plain", by(c.lead, "nobody"))])).statusCode).toBe(400);
    expect((await save(c.area, [option("plain", by(c.project))])).statusCode).toBe(400);
    expect((await owner.post(at("/properties"), { name: "New", type: "select", config: { options: [option("x", by("nowhere", "x"))] } })).statusCode).toBe(400);
    expect(stored(c.area)).toEqual([option("plain")]);
  });

  it("goes in no circle", async () => {
    ok(await save(c.area, [option("plain", by(c.labels, "bug"))]));
    ok(await save(c.status, [option("open", by(c.area, "plain"), "todo")]));
    const refused = await save(c.labels, [option("bug", by(c.status, "open"))]);
    expect(refused.json().error).toBe("bad_option_condition");
  });

  it("stays when it is gone: a deleted project offers nothing, a deleted column no longer limits, and the column still saves", async () => {
    ok(await owner.post(`/api/databases/${projects}/rows/delete`, { ids: [p.web] }));
    const options = await sent(c.status);
    expect(options.at(-1)).toEqual(option("live", by(c.project, p.web), "done"));
    // Its name can be changed, and nothing else be added that names the project.
    ok(
      await save(
        c.status,
        options.map((one) => (one.id === "live" ? { ...one, name: "Online" } : one)),
      ),
    );
    expect(stored(c.status).at(-1)).toMatchObject({ name: "Online", when: by(c.project, p.web) });
    expect((await save(c.area, [option("plain", by(c.project, p.web))])).statusCode).toBe(400);
    ok(await owner.delete(at(`/properties/${c.project}`)));
    expect(ids(await sent(c.status))).toHaveLength(6);
    // Nothing limits it: a new item starts with the first of all.
    expect(cells(await row(items, "New"))[c.status]).toBe("idea");
    ok(
      await save(
        c.status,
        options.map((one) => ({ ...one, when: null })),
      ),
    );
    expect(stored(c.status).some(({ when }) => when)).toBe(false);
  });
});

describe("writing", () => {
  it("takes any option, by id and by the name that is offered in that row", async () => {
    const item = await row(items, "App item", { [c.project]: [p.app], [c.status]: "live" });
    expect(cells(item)[c.status]).toBe("live");
    ok(await owner.patch(at(`/rows/${item}`), { values: { [c.status]: "Idea" } }));
    expect(cells(item)[c.status]).toBe("idea");
    // Two with one name.
    ok(await save(c.area, [option("w", by(c.project, p.web), undefined, "Same"), option("a", by(c.project, p.app), undefined, "Same")]));
    ok(await owner.patch(at(`/rows/${item}`), { values: { [c.area]: "same" } }));
    expect(cells(item)[c.area]).toBe("a");
    ok(await owner.patch(at(`/rows/${item}`), { values: { [c.area]: "Same", [c.project]: [p.web] } }));
    expect(cells(item)[c.area]).toBe("w");
    // The same where the change of the links names only what is added and removed.
    ok(await owner.patch(at(`/rows/${item}`), { values: { [c.area]: "Same", [c.project]: { add: [p.app], remove: [p.web] } } }));
    expect(cells(item)[c.area]).toBe("a");
    ok(await owner.patch(at(`/rows/${item}`), { values: { [c.area]: "Same", [c.project]: { add: [p.web], remove: [p.app] } } }));
    expect(cells(item)[c.area]).toBe("w");
    // It keeps its status, whatever project it goes to.
    expect(cells(item)[c.status]).toBe("idea");
    const found = async (project: string) =>
      ok(
        await owner.post(at("/query"), {
          filters: [
            { propertyId: c.project, operator: "contains", rowIds: [project] },
            { propertyId: c.area, operator: "is", value: "Same" },
          ],
        }),
      ).rows.length;
    expect([await found(p.web), await found(p.app)]).toEqual([1, 0]);
  });

  it("gives a new item the first status to do of its project, unless it comes with one", async () => {
    const start = async (values: object) => cells(await row(items, "New", values))[c.status] ?? null;
    expect(await start({ [c.project]: [p.app] })).toBe("draft");
    expect(await start({ [c.project]: [p.web] })).toBe("idea");
    expect(await start({})).toBe("open");
    expect(await start({ [c.project]: [p.app], [c.status]: "live" })).toBe("live");
    expect(await start({ [c.project]: [p.app], [c.status]: null })).toBeNull();
    // A view names its project by a text.
    const { row: named } = ok(await owner.post(at("/rows"), { title: "By title", links: { [c.project]: ["Web"] } }));
    expect(named.values[c.status]).toBe("idea");
    // Without conditions there is none, as ever.
    ok(
      await save(
        c.status,
        (await sent(c.status)).map((one) => ({ ...one, when: null })),
      ),
    );
    expect(await start({ [c.project]: [p.app] })).toBeNull();
  });

  it("starts from a template with what the template says", async () => {
    const template = ok(await owner.post(at("/templates"))).template.id as string;
    const from = async (values: object) => cells(ok(await owner.post(at("/rows"), { values, templateId: template })).row.id);
    ok(await owner.patch(at(`/rows/${template}`), { values: { [c.project]: [p.app] } }));
    expect(await from({})).toMatchObject({ [c.project]: [p.app], [c.status]: "draft" });
    expect(await from({ [c.project]: [p.web] })).toMatchObject({ [c.status]: "idea" });
    ok(await owner.patch(at(`/rows/${template}`), { values: { [c.status]: "both" } }));
    expect(await from({})).toMatchObject({ [c.status]: "both" });
    expect((await from({ [c.status]: null }))[c.status]).toBeUndefined();
  });
});

describe("somebody who edits the items, and can't read one of the projects", () => {
  it("gets only what is offered everywhere if they can't read any project", async () => {
    usePartialDatabases(false);
    clean((await nina.get(at())).body);
    expect(await sent(c.status, nina)).toEqual([option("open", undefined, "todo")]);
  });

  it("is sent no option that is only for that one, nor its id", async () => {
    const answers = [
      await nina.get(at()),
      await nina.get(at("/properties")),
      await nina.post(at("/query"), {}),
      await nina.patch(at(`/properties/${c.status}`), { name: "State" }),
      await nina.post(at("/views"), { name: "Board", type: "board" }),
      await nina.get(at(`/rows/${await row(items, "One")}`)),
    ];
    for (const answer of answers) {
      ok(answer);
      clean(answer.body);
    }
    const options = await sent(c.status, nina);
    expect(ids(options)).toEqual(["idea", "draft", "open", "both", "live"]);
    expect(options[3]).toEqual(option("both", by(c.project, p.app), "in_progress"));
    // What an unknown one gets.
    const refused = async (value: string) => (await nina.post(at("/rows"), { values: { [c.status]: value } })).json().error;
    expect(await refused(`${SECRET} status`)).toBe(await refused("No such status"));
    const condition = async (id: string) => (await save(c.area, [option("plain", by(c.project, id))], nina)).json();
    expect(await condition(p.secret)).toEqual(await condition("nothing"));
    // Nor in the column where an option names it already, whichever they send it with.
    for (const at of ["both", "open", "mole", "new"]) {
      const list = options.filter(({ id }) => id !== at);
      const answer = async (project: string) => {
        const { statusCode, body } = await save(c.status, [...list, option(at, by(c.project, p.app, project), "todo")], nina);
        return [statusCode, body];
      };
      expect((await answer(p.secret))[0], at).toBe(400);
      expect(await answer(p.secret), at).toEqual(await answer("nothing"));
    }
  });

  it("gets one that an item uses, without a word on what it is offered for", async () => {
    await row(items, "Moved", { [c.project]: [p.app], [c.status]: "mole", [c.labels]: ["bug", "dig"] });
    expect((await sent(c.status, nina)).find(({ id }) => id === "mole")).toEqual(option("mole", undefined, "todo", `${SECRET} status`));
    expect((await sent(c.labels, nina)).at(-1)).toEqual(option("dig", undefined, undefined, `${SECRET} label`));
    expect((await nina.get(at())).body).not.toContain(p.secret);
    // The owner sees all.
    expect((await sent(c.status)).find(({ id }) => id === "mole")!.when).toEqual(by(c.project, p.secret));
  });

  it("wipes nothing by saving the options they have", async () => {
    const before = stored(c.status);
    const options = await sent(c.status, nina);
    ok(await save(c.status, options, nina));
    expect(stored(c.status)).toEqual(before);
    // As an older app sends them, and with one more, renamed and in another order.
    ok(
      await save(
        c.status,
        options.map(({ when: _, ...rest }) => rest),
        nina,
      ),
    );
    expect(stored(c.status)).toEqual(before);
    const answer = await save(c.status, [option("new", undefined, "todo"), ...[...options].reverse().map((one) => ({ ...one, name: `${one.name}!` }))], nina);
    clean(answer.body);
    expect(ids(ok(answer).property.config.options)).toEqual(["new", "open", "draft", "idea", "both", "live"]);
    const after = stored(c.status);
    expect(ids(after).sort()).toEqual(["both", "draft", "idea", "live", "mole", "new", "open"]);
    for (const one of before) expect(after.find(({ id }) => id === one.id)!.when, one.id).toEqual(one.when);
    // Another project for an option that is also of the hidden one: that stays.
    ok(
      await save(
        c.status,
        (await sent(c.status, nina)).map((one) => (one.id === "both" ? { ...one, when: by(c.project, p.web) } : one)),
        nina,
      ),
    );
    expect([...stored(c.status).find(({ id }) => id === "both")!.when!.isAnyOf].sort()).toEqual([p.web, p.secret].sort());
    // Those they see can be deleted, and be offered everywhere.
    ok(
      await save(
        c.status,
        (await sent(c.status, nina)).filter(({ id }) => id !== "idea").map((one) => (one.id === "live" ? { ...one, when: null } : one)),
        nina,
      ),
    );
    expect(stored(c.status).find(({ id }) => id === "live")).not.toHaveProperty("when");
    expect(ids(stored(c.status))).not.toContain("idea");
  });

  it("wipes nothing of an option that an item shows them", async () => {
    await row(items, "Moved", { [c.status]: "mole" });
    const options = await sent(c.status, nina);
    ok(
      await save(
        c.status,
        options.map((one) => ({ ...one, when: one.id === "mole" ? null : one.when })),
        nina,
      ),
    );
    expect(stored(c.status).find(({ id }) => id === "mole")!.when).toEqual(by(c.project, p.secret));
    ok(
      await save(
        c.status,
        options.filter(({ id }) => id !== "mole"),
        nina,
      ),
    );
    expect(ids(stored(c.status))).toContain("mole");
  });

  it("gets the same on an iPad, an assistant and with a token", async () => {
    const headers = bearer((await signInDevice(new Client(app), nina)).access_token);
    const { frames } = await collect(deviceDatabase(app, headers), { databaseId: items });
    clean(JSON.stringify([...frames]));
    expect(JSON.stringify([...frames])).toContain(p.app);
    const { token } = createApiToken(app.db, ninaId, { name: "Script", workspaceIds: [ws], readOnly: false, expiresInDays: null });
    const direct = await app.inject({ url: at("/properties"), headers: bearer(token) });
    ok(direct);
    clean(direct.body);
    const described = await tool("get_database", { databaseId: items }, token);
    clean(described.body);
  });

  it("names on an iPad the projects and people of options that no item has, as far as they may know of them", async () => {
    ok(await save(c.area, [option("plain", by(c.lead, ninaId)), option("other")]));
    const named = (frames: Awaited<ReturnType<typeof collect>>["frames"]) =>
      [...frames.values()].flatMap((frame) => (frame.type === "relatedRow" ? [frame.label.title] : frame.type === "person" ? [frame.name] : []));
    const read = deviceDatabase(app, bearer((await signInDevice(new Client(app), nina)).access_token));
    const { frames, page } = await collect(read, { databaseId: items });
    expect(named(frames).sort()).toEqual(["App", "Nina", "Web"]);
    clean(JSON.stringify([...frames]));
    // One that is called something else from now on, though no item links to it.
    const web = [...frames.values()].find((frame) => frame.type === "relatedRow" && frame.raw.id === p.web)!;
    ok(await owner.patch(`/api/pages/${p.web}`, { title: "Website" }));
    const later = responsePage(await read("changes", { databaseId: items }, page.cursor));
    expect(later.changes).toEqual([
      expect.objectContaining({ op: "upsert", frame: expect.objectContaining({ raw: { ...(web as { raw: object }).raw, title: "Website" } }) }),
    ]);
    // Whoever has one item gets no condition, so nothing that it names.
    const pat = await inviteUser(app, owner, { name: "Pat", email: "pat@example.com", password: "motdepasse-pat", locale: "en" });
    const own = await row(items, "Own");
    app.db
      .insert(pagePermissions)
      .values({ pageId: own, userId: await pat.id(), role: "editor" })
      .run();
    const one = await collect(deviceDatabase(app, bearer((await signInDevice(new Client(app), pat)).access_token)), { databaseId: items, rowId: own });
    expect(named(one.frames)).not.toContain("App");
    expect(JSON.stringify([...one.frames])).not.toMatch(/"when"|Website/);
    // Nor does the copy of one item for somebody who may read all of them: only what the item itself names.
    const single = await collect(deviceDatabase(app, bearer((await signInDevice(new Client(app), owner)).access_token)), { databaseId: items, rowId: own });
    expect(named(single.frames)).toEqual([]);
  });

  it("wipes nothing with a command of an iPad", async () => {
    const { revision, update } = await ipad();
    clean(JSON.stringify(revision));
    const before = stored(c.status);
    const options = (await sent(c.status, nina)).map(({ when: _, ...rest }) => rest);
    const answer = await update([{ ...options[0]!, name: "Online" }, ...options.slice(1)]);
    expect(ok(answer).outcomes[0].outcome, answer.body).toBe("applied");
    clean(answer.body);
    expect(stored(c.status)).toEqual(before.map((one) => (one.id === "idea" ? { ...one, name: "Online" } : one)));
    // One that they have they can delete.
    const removed = await (await ipad()).update(options.slice(1), ["property", "cells"]);
    expect(ok(removed).outcomes[0].outcome, removed.body).toBe("applied");
    expect(stored(c.status)).toEqual(before.slice(1));
  });
});

describe("a list of options from before they could read more", () => {
  /** What Nina loads first, what happens before she saves, and what must still be there. */
  const cases: [string, () => Promise<unknown>, () => Promise<unknown>, string[]][] = [
    [
      "a project was shared with them",
      async () => {},
      async () => app.db.insert(pagePermissions).values({ pageId: p.secret, userId: ninaId, role: "viewer" }).run(),
      ["mole", "both"],
    ],
    [
      "a project came back from the trash",
      async () => ok(await owner.delete(`/api/pages/${p.app}`)),
      async () => ok(await owner.post(`/api/pages/${p.app}/restore`)),
      ["draft", "both"],
    ],
    [
      "an option of a project they can't read was offered everywhere",
      async () => {},
      async () => ok(await save(c.status, [{ ...stored(c.status)[3]!, when: null }, ...stored(c.status).filter(({ id }) => id !== "mole")])),
      ["mole"],
    ],
  ];
  let used: Record<string, string>;
  beforeEach(async () => {
    used = {};
    for (const id of ["mole", "draft"]) used[id] = await row(items, `Has ${id}`, { [c.project]: [id === "mole" ? p.secret : p.app] });
    // Written by hand, so that no item shows the option before.
    app.db
      .delete(pagePermissions)
      .where(and(eq(pagePermissions.pageId, p.secret), eq(pagePermissions.userId, ninaId)))
      .run();
  });
  const useThem = () => {
    for (const [id, item] of Object.entries(used))
      app.db
        .update(pages)
        .set({ props: { ...cells(item), [c.status]: id } })
        .where(eq(pages.id, item))
        .run();
  };
  const kept = () => {
    expect(cells(used.mole!)[c.status]).toBe("mole");
    expect(cells(used.draft!)[c.status]).toBe("draft");
  };
  const renamed = (options: SelectOption[]) => options.map((one) => (one.id === "open" ? { ...one, name: "Ready" } : one));

  it.each(cases)("deletes nothing on the web: %s", async (_, before, meanwhile, hidden) => {
    await before();
    const had = await sent(c.status, nina);
    expect(ids(had)).not.toEqual(expect.arrayContaining(hidden));
    await meanwhile();
    useThem();
    const now = stored(c.status);
    ok(await save(c.status, renamed(had), nina, had));
    expect(stored(c.status)).toEqual(renamed(now));
    kept();
    // What they had they can delete, and what they limited anew keeps what they didn't know of.
    const both = had.find(({ id }) => id === "both");
    ok(
      await save(
        c.status,
        had.filter(({ id }) => id !== "live").map((one) => (one === both ? { ...one, when: by(c.project, p.web) } : one)),
        nina,
        had,
      ),
    );
    expect(ids(stored(c.status))).toEqual(ids(now).filter((id) => id !== "live"));
    if (both) expect(stored(c.status).find(({ id }) => id === "both")!.when!.isAnyOf).toEqual([p.web, p.secret]);
    kept();
  });

  it("deletes nothing in a column without conditions either", async () => {
    const had = await sent(c.area, nina);
    ok(await save(c.area, [...stored(c.area), option("new")]));
    ok(await save(c.area, had.slice(1), nina, had));
    expect(ids(stored(c.area))).toEqual(["other", "new"]);
    // Together with what is kept there would be too many.
    const many = Array.from({ length: 499 }, (_, i) => option(`o${i}`));
    expect((await save(c.area, many, nina, [])).statusCode).toBe(400);
    expect(ids(stored(c.area))).toEqual(["other", "new"]);
  });

  it.each(cases.slice(0, 2))("asks a script that doesn't say what it had to load them again: %s", async (_, before, meanwhile) => {
    await before();
    const had = await sent(c.status, nina);
    await meanwhile();
    useThem();
    const now = stored(c.status);
    const answer = await nina.patch(at(`/properties/${c.status}`), { config: { options: renamed(had) } });
    expect([answer.statusCode, answer.json().error]).toEqual([409, "options_changed"]);
    expect(stored(c.status)).toEqual(now);
    kept();
    // Nothing is missing from a new one.
    ok(await nina.patch(at(`/properties/${c.status}`), { config: { options: renamed(await sent(c.status, nina)) } }));
    expect(stored(c.status)).toEqual(renamed(now));
  });

  it("tells a script nothing of hidden options: the others are deleted as in any column", async () => {
    ok(await save(c.labels, [option("bug"), option("seo", null), option("dig", by(c.project, p.secret), undefined, `${SECRET} label`)]));
    ok(await nina.patch(at(`/properties/${c.labels}`), { config: { options: [option("bug")] } }));
    expect(ids(stored(c.labels))).toEqual(["bug", "dig"]);
  });

  it("says nothing of what they claim to have had and weren't sent", async () => {
    const before = stored(c.status);
    const had = await sent(c.status, nina);
    clean((await save(c.status, had, nina, [...before, option("made up")])).body);
    expect(stored(c.status)).toEqual(before);
  });

  it.each(cases)("is a conflict for an iPad: %s", async (_, before, meanwhile) => {
    await before();
    const had = await sent(c.status, nina);
    const { update } = await ipad();
    await meanwhile();
    useThem();
    const now = stored(c.status);
    const answer = await update(renamed(had).map(({ when: _when, ...rest }) => rest));
    expect(ok(answer).outcomes[0].outcome, answer.body).toBe("conflicted");
    expect(stored(c.status)).toEqual(now);
    kept();
  });
});

/** Whether a view says something of the hidden options is the business of two protections of their own. */
describe("what tells of a hidden option when they change something else", () => {
  it("isn't the answer to its name in a cell: that of a name nobody has given (columnsAsSent in prepareRowEdit)", async () => {
    const item = await row(items, "One", { [c.project]: [p.app], [c.status]: "draft" });
    const change = async (client: Client, values: object) => {
      const { statusCode, body } = await client.patch(at(`/rows/${item}`), { values });
      return [statusCode, body];
    };
    for (const [column, name] of [
      [c.status, `${SECRET} status`],
      [c.labels, [`${SECRET} label`]],
    ] as const) {
      const answer = await change(nina, { [column]: name });
      expect(answer, column).toEqual(await change(nina, { [column]: Array.isArray(name) ? ["No such one"] : "No such one" }));
      expect(answer[0], column).toBe(400);
    }
    expect(cells(item)[c.status]).toBe("draft");
    // Who is sent it can write it by its name.
    expect((await change(owner, { [c.status]: `${SECRET} status` }))[0]).toBe(200);
    expect(cells(item)[c.status]).toBe("mole");
  });

  it("isn't the order of the groups or those that are folded, and saving the view keeps both", async () => {
    const settings = {
      groupBy: c.status,
      groupOrder: ["mole", "draft", "idea"],
      collapsedGroups: ["draft", "mole"],
      subGroupBy: c.labels,
      subGroupOrder: ["dig", "bug"],
      collapsedSubGroups: ["dig"],
    };
    ok(await owner.patch(at(`/views/${view}`), { type: "board", config: settings }));
    const config = async () => (ok(await nina.get(at())).database as DatabaseData).views.find(({ id }) => id === view)!.config;
    const shown = { ...settings, groupOrder: ["draft", "idea"], collapsedGroups: ["draft"], subGroupOrder: ["bug"], collapsedSubGroups: [] };
    expect(await config()).toMatchObject(shown);
    const headers = bearer((await signInDevice(new Client(app), nina)).access_token);
    const { frames } = await collect(deviceDatabase(app, headers), { databaseId: items });
    const copied = [...frames.values()].find((frame) => frame.type === "view" && frame.view.id === view);
    expect(copied).toMatchObject({ view: { config: shown } });
    const saved = await nina.patch(at(`/views/${view}`), { config: { ...(await config()), collapsedGroups: [] } });
    ok(saved);
    clean(saved.body);
    const kept = ok(await owner.get(at())).database.views.find(({ id }: { id: string }) => id === view).config;
    expect(kept).toMatchObject({
      groupOrder: settings.groupOrder,
      collapsedGroups: ["mole"],
      subGroupOrder: settings.subGroupOrder,
      collapsedSubGroups: ["dig"],
    });
  });
});

describe("when what the condition of a hidden option names is gone", () => {
  let token: string;
  let link: string;
  let pat: Client;
  let own: string;
  beforeEach(async () => {
    // They edit one item, and read nothing else.
    pat = await inviteUser(app, owner, { name: "Pat", email: "pat@example.com", password: "motdepasse-pat", locale: "en" });
    own = await row(items, "Own", { [c.project]: [p.app] });
    app.db
      .insert(pagePermissions)
      .values({ pageId: own, userId: await pat.id(), role: "editor" })
      .run();
    token = createApiToken(app.db, ninaId, { name: "Script", workspaceIds: [ws], readOnly: false, expiresInDays: null }).token;
    ok(await owner.put(`/api/pages/${items}/public-link`, { wholeDatabases: true }));
    link = (ok(await owner.get(`/api/pages/${items}/public-link`)).link.url as string).split("/").at(-1)!;
  });

  /** Everything that somebody gets who couldn't be told of the option before. */
  const unseen = async () => {
    const headers = bearer((await signInDevice(new Client(app), nina)).access_token);
    const copy = async (headers: Record<string, string>, rowId?: string) =>
      JSON.stringify([...(await collect(deviceDatabase(app, headers), { databaseId: items, ...(rowId && { rowId }) })).frames]);
    const revisions = await Promise.all(
      [c.status, c.area, c.labels].map((id) =>
        app.inject({ url: `/api/mobile/v1/commands/revisions?${new URLSearchParams({ id, kind: "property", databaseId: items })}`, headers }),
      ),
    );
    const answers: Record<string, string> = {
      web: (await nina.get(at())).body,
      columns: (await nina.get(at("/properties"))).body,
      query: (await nina.post(at("/query"), {})).body,
      "one item": (await pat.get(at(`/rows/${own}`))).body,
      iPad: await copy(headers),
      "iPad, one item": await copy(bearer((await signInDevice(new Client(app), pat)).access_token), own),
      revisions: revisions.map(({ body }) => body).join(),
      token: (await app.inject({ url: at("/properties"), headers: bearer(token) })).body,
      assistant: (await tool("get_database", { databaseId: items }, token)).body,
      "public link": (await new Client(app).get(`/api/public/${link}/databases/${items}`)).body,
    };
    return Object.entries(answers).flatMap(([name, body]) => {
      expect(body, name).toContain(name === "revisions" ? "property" : "Area");
      return body.includes(SECRET) || [p.secret, "mole", "dig", "deep"].some((id) => body.includes(`"${id}"`)) ? [name] : [];
    });
  };
  const nowhere = async () => expect(await unseen()).toEqual([]);
  const trash = async (id: string) => ok(await owner.delete(`/api/pages/${id}`));
  const restore = async (id: string) => ok(await owner.post(`/api/pages/${id}/restore`));
  const forever = async (id: string) => ok(await owner.delete(`/api/pages/${id}/permanent`));
  const change = async (id: string, body: object) => ok(await owner.patch(at(`/properties/${id}`), body));
  const write = (id: string, options: object[]) =>
    app.db
      .update(databaseProperties)
      .set({ config: { options } as never })
      .where(eq(databaseProperties.id, id))
      .run();

  it("is told to nobody when its column is deleted, also by themselves, and stays with those who had it", async () => {
    await nowhere();
    ok(await nina.delete(at(`/properties/${c.project}`)));
    await nowhere();
    const options = await sent(c.status, nina);
    expect(ids(options)).toEqual(["idea", "draft", "open", "both", "live"]);
    expect(options[3]!.when!.isAnyOf).toEqual([p.app]);
    expect(ids(await sent(c.status))).toHaveLength(6);
    // Theirs are offered for every item, and no new one starts with one of the others.
    ok(await save(c.status, [stored(c.status)[3]!, ...stored(c.status).filter(({ id }) => id !== "mole")]));
    expect(cells(await row(items, "New", {}, nina))[c.status]).toBe("idea");
    const template = ok(await owner.post(at("/templates"))).template.id as string;
    const made = ok(await nina.post(at("/rows"), { values: {}, templateId: template })).row.id;
    expect(cells(made)[c.status]).toBe("idea");
    // What they save wipes nothing.
    ok(await save(c.status, await sent(c.status, nina), nina));
    expect(ids(stored(c.status))).toContain("mole");
    await nowhere();
  });

  it("is told to nobody when the project goes to the trash, comes back or goes for good, before or after its column", async () => {
    await trash(p.secret);
    await nowhere();
    ok(await nina.delete(at(`/properties/${c.project}`)));
    await nowhere();
    await restore(p.secret);
    await nowhere();
    await trash(p.secret);
    await forever(p.secret);
    await nowhere();
    // Somebody can tidy up.
    expect(ids(await sent(c.status))).toHaveLength(6);
  });

  it("takes the options from an iPad whose reader loses the project after its column", async () => {
    ok(await nina.delete(at(`/properties/${c.project}`)));
    const read = deviceDatabase(app, bearer((await signInDevice(new Client(app), nina)).access_token));
    const { frames, page } = await collect(read, { databaseId: items });
    expect(JSON.stringify([...frames])).toContain('"idea"');
    app.db
      .delete(pagePermissions)
      .where(and(eq(pagePermissions.pageId, p.web), eq(pagePermissions.userId, ninaId)))
      .run();
    expect((await read("changes", { databaseId: items }, page.cursor)).json()).toMatchObject({ reason: "grants_changed" });
    expect(JSON.stringify([...(await collect(read, { databaseId: items })).frames])).not.toContain('"idea"');
  });

  describe("on an iPad that has the items open, and asks all the time what changed", () => {
    /** The options of the status as the iPad has them after it asked again. */
    const follow = async () => {
      const selector = { databaseId: items };
      const read = deviceDatabase(app, bearer((await signInDevice(new Client(app), nina)).access_token));
      let { frames, page } = await collect(read, selector);
      return async () => {
        const answer = await read("changes", selector, page.cursor);
        if (answer.json().reason === "grants_changed") ({ frames, page } = await collect(read, selector));
        else {
          page = responsePage(answer);
          expect(page.more).toBe(false);
          applyPage(frames, page);
        }
        const schema = [...frames.values()].flatMap((frame) => (frame.type === "schema" ? frame.properties : []));
        // Always what the web gets.
        expect(optionsOf(schema, c.status)).toEqual(await sent(c.status, nina));
        return optionsOf(schema, c.status);
      };
    };
    const share = (pageId: string) => app.db.insert(pagePermissions).values({ pageId, userId: ninaId, role: "viewer" }).run();

    it("come when a project is shared, and go when that ends", async () => {
      const options = await follow();
      expect(ids(await options())).not.toContain("mole");
      share(p.secret);
      expect((await options()).find(({ id }) => id === "mole")!.when).toEqual(by(c.project, p.secret));
      app.db
        .delete(pagePermissions)
        .where(and(eq(pagePermissions.pageId, p.secret), eq(pagePermissions.userId, ninaId)))
        .run();
      expect(ids(await options())).not.toContain("mole");
    });

    it("go and come with a project that only a condition names", async () => {
      const options = await follow();
      expect((await options()).find(({ id }) => id === "both")!.when).toEqual(by(c.project, p.app));
      await trash(p.app);
      await options();
      await restore(p.app);
      expect((await options()).find(({ id }) => id === "both")!.when).toEqual(by(c.project, p.app));
    });

    it("come when an item gets one, and go with it", async () => {
      const options = await follow();
      const one = await row(items, "Moved", { [c.status]: "mole" });
      expect(ids(await options())).toContain("mole");
      ok(await owner.patch(at(`/rows/${one}`), { values: { [c.status]: "open" } }));
      expect(ids(await options())).not.toContain("mole");
    });

    it("stay the same when a project they can't see is changed, goes to the trash or goes for good", async () => {
      const options = await follow();
      const before = await options();
      ok(await owner.patch(`/api/databases/${projects}/rows/${p.secret}`, { title: `${SECRET} again` }));
      expect(await options()).toEqual(before);
      await trash(p.secret);
      expect(await options()).toEqual(before);
      await forever(p.secret);
      expect(await options()).toEqual(before);
    });

    it("come to the owner of the space, to tidy up, when the project is gone for good", async () => {
      moveTo(await nina.personalWorkspace(), items);
      // Another column still leads to the projects.
      ok(await nina.delete(at(`/properties/${c.project}`)));
      app.db.insert(databaseProperties).values({ id: "other", databaseId: items, name: "Other", type: "relation", config: { databaseId: projects }, position: 99 }).run();
      await row(items, "One", {}, nina);
      const options = await follow();
      expect(ids(await options())).not.toContain("mole");
      await trash(p.secret);
      expect(ids(await options())).not.toContain("mole");
      await forever(p.secret);
      expect(ids(await options())).toContain("mole");
    });
  });

  it("is told to nobody when the project goes for good and its column stays", async () => {
    await trash(p.secret);
    await forever(p.secret);
    await nowhere();
    expect(ids(await sent(c.status, nina))).toEqual(["idea", "draft", "open", "both", "live"]);
  });

  it("is told to nobody when the database of the projects goes to the trash or for good", async () => {
    await trash(projects);
    await nowhere();
    ok(await nina.delete(at(`/properties/${c.project}`)));
    await nowhere();
    await forever(projects);
    await nowhere();
    expect(ids(await sent(c.status))).toHaveLength(6);
  });

  it("is told to nobody when that database goes for good and the column stays", async () => {
    await trash(projects);
    await forever(projects);
    await nowhere();
    expect(ids(await sent(c.status))).toHaveLength(6);
  });

  it("isn't told to the owner of the items' space either while the project exists", async () => {
    const space = await nina.personalWorkspace();
    moveTo(space, items);
    token = createApiToken(app.db, ninaId, { name: "Script", workspaceIds: [space], readOnly: false, expiresInDays: null }).token;
    ok(await nina.put(`/api/pages/${items}/public-link`, { wholeDatabases: true }));
    link = (ok(await nina.get(`/api/pages/${items}/public-link`)).link.url as string).split("/").at(-1)!;
    await nowhere();
    ok(await nina.delete(at(`/properties/${c.project}`)));
    await nowhere();
    await trash(p.secret);
    await nowhere();
    // Gone for good, nobody can tell any more, and somebody has to tidy up.
    await forever(p.secret);
    expect(ids(await sent(c.status, nina))).toContain("mole");
  });

  it("is told to nobody by a new column with the id of the deleted one", async () => {
    ok(await nina.delete(at(`/properties/${c.project}`)));
    const { command } = await ipad();
    for (const [type, config] of [
      ["checkbox", {}],
      ["select", { options: [option(p.app)] }],
      ["relation", { databaseId: items }],
    ] as const) {
      const answer = await command("property.create", { id: c.project, databaseId: items, name: "Again", type, config });
      expect(ok(answer).outcomes[0].outcome, answer.body).toBe("applied");
      clean(answer.body);
      await nowhere();
      expect(ids(await sent(c.status, nina))).toEqual(["idea", "draft", "open", "both", "live"]);
      ok(await nina.delete(at(`/properties/${c.project}`)));
    }
    // On the web the server gives the id.
    const made = ok(await nina.post(at("/properties"), { id: c.project, name: "Again", type: "checkbox" })).property;
    expect(made.id).not.toBe(c.project);
    await nowhere();
    expect(ids(await sent(c.status))).toHaveLength(6);
  });

  it("isn't named in the filters of a view when its column becomes a text", async () => {
    await row(items, "One", { [c.project]: [p.app], [c.status]: "draft" });
    const filter = (value: string) => ({ propertyId: c.status, operator: "is_not", value });
    const filters = ["mole", "draft", "open", "live"].map(filter);
    ok(await owner.patch(at(`/views/${view}`), { config: { filters, simpleFilters: [filter("mole")] } }));
    await change(c.status, { name: "Stage", type: "text" });
    expect((await nina.get(at())).body).not.toContain(SECRET);
    const { config } = app.db.select().from(databaseViews).where(eq(databaseViews.id, view)).get()!;
    // What a cell has as a text now, and what is for every item, by name; of the others no cell has any.
    expect((config as ViewConfig).filters!.map(({ value }) => value)).toEqual(["mole", "draft", "open", "live"]);
    expect((config as ViewConfig).simpleFilters!.map(({ value }) => value)).toEqual(["mole"]);
  });

  describe("by another option that they can't see", () => {
    const deep = () => option("deep", by(c.status, "mole"), undefined, `${SECRET} area`);
    beforeEach(async () => {
      ok(await save(c.area, [option("plain"), deep(), option("wide", by(c.status, "mole", "open")), option("far", by(c.status, "draft", "live"))]));
      await nowhere();
    });
    const limits = () => Object.fromEntries(stored(c.area).map(({ id, when }) => [id, when]));

    it.each([
      ["deleted", () => nina.delete(at(`/properties/${c.status}`))],
      ["turned into a text", () => owner.patch(at(`/properties/${c.status}`), { type: "text" })],
      ["turned into a checkbox", () => owner.patch(at(`/properties/${c.status}`), { type: "checkbox" })],
    ])("whose column is %s: it depends on what that one did", async (_, end) => {
      ok(await end());
      // The names of the options are in no cell.
      await nowhere();
      expect(limits()).toEqual({ plain: undefined, deep: by(c.project, p.secret), wide: undefined, far: by(c.project, p.app, p.web) });
      expect(ids(await sent(c.area, nina))).toEqual(["plain", "wide", "far"]);
      // And when that goes too.
      ok(await nina.delete(at(`/properties/${c.project}`)));
      await nowhere();
    });

    it("that is deleted", async () => {
      ok(
        await save(
          c.status,
          stored(c.status).filter(({ id }) => id !== "mole"),
        ),
      );
      await nowhere();
      expect(limits()).toEqual({ plain: undefined, deep: by(c.project, p.secret), wide: by(c.status, "open"), far: by(c.status, "draft", "live") });
    });

    it("whose column only becomes one of several entries: nothing changes", async () => {
      await change(c.status, { type: "multi_select" });
      await nowhere();
      expect(limits().deep).toEqual(by(c.status, "mole"));
    });

    it("that was offered everywhere: the limit names what is gone, as ever", async () => {
      ok(await save(c.area, [option("plain", by(c.status, "open"))]));
      ok(
        await save(
          c.status,
          stored(c.status).filter(({ id }) => id !== "open"),
        ),
      );
      expect(limits()).toEqual({ plain: by(c.status, "open") });
      expect(ids(await sent(c.area, nina))).toEqual(["plain"]);
    });
  });

  it.each([
    ["deleted", () => nina.delete(at(`/properties/${c.lead}`))],
    ["turned into a text", () => owner.patch(at(`/properties/${c.lead}`), { type: "text" })],
    ["turned into a select", () => owner.patch(at(`/properties/${c.lead}`), { type: "select" })],
    ...["select", "multi_select", "status", "checkbox"].map((type): [string, () => Promise<LightMyRequestResponse>] => [
      `turned into a text and that into a ${type}`,
      async () => {
        ok(await owner.patch(at(`/properties/${c.lead}`), { type: "text" }));
        return owner.patch(at(`/properties/${c.lead}`), { type });
      },
    ]),
  ])("is told to nobody who doesn't know the person it was for, when the column is %s", async (_, end) => {
    const stranger = await (await inviteUser(app, owner, { name: "Sam", email: "sam@example.com", password: "motdepasse-sam", locale: "en" })).id();
    write(c.area, [option("plain"), option("deep", by(c.lead, stranger), undefined, `${SECRET} area`), option("mine", by(c.lead, ninaId))]);
    await nowhere();
    ok(await end());
    await nowhere();
    expect(ids(await sent(c.area, nina))).toEqual(["plain", "mine"]);
    expect(ids(await sent(c.area))).toEqual(["plain", "deep", "mine"]);
  });
});

const uuid = () => {
  const clock = Date.now().toString(16).padStart(12, "0");
  const entropy = randomBytes(9).toString("hex");
  return `${clock.slice(0, 8)}-${clock.slice(8)}-7${entropy.slice(0, 3)}-8${entropy.slice(3, 6)}-${entropy.slice(6)}`;
};

/** Nina's iPad, with what it saw of the status column. */
const ipad = async () => {
  const headers = bearer((await signInDevice(new Client(app), nina)).access_token);
  const incarnation = ok(await app.inject({ url: "/api/mobile/v1/catalog/snapshot", headers })).watermark.incarnation;
  const saw = await app.inject({
    url: `/api/mobile/v1/commands/revisions?${new URLSearchParams({ id: c.status, kind: "property", databaseId: items })}`,
    headers,
  });
  const revision = ok(saw);
  const command = (type: string, payload: object, base = {}) =>
    app.inject({
      method: "POST",
      url: "/api/mobile/v1/commands",
      headers,
      payload: { incarnation, commands: [{ id: uuid(), type, payload, base, dependsOn: [] }] },
    });
  const update = (options: object[], fields = ["property"]) =>
    command(
      "property.update",
      { id: c.status, databaseId: items, config: { options } },
      Object.fromEntries(fields.map((field) => [field, revision.fields[field].revision])),
    );
  return { revision, command, update };
};

const tool = async (name: string, input: object, token: string) => {
  const answer = await app.inject({
    method: "POST",
    url: "/mcp",
    headers: { ...bearer(token), accept: "application/json, text/event-stream" },
    payload: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: input } },
  });
  expect(answer.statusCode, answer.body).toBe(200);
  return answer;
};

describe("a copy", () => {
  it("has its own columns and rows in the conditions, and what is outside stays", async () => {
    const folder = await owner.createPage(ws, "Folder");
    const kinds = (await database("Kinds", folder)).id;
    const bug = await row(kinds, "Bug");
    items = (await database("Tracker", folder)).id;
    const kind = await add(items, "Kind", "relation", { databaseId: kinds });
    const project = await add(items, "Project", "relation", { databaseId: projects });
    await add(items, "Status", "status", {
      options: [option("a", by(kind, bug), "todo"), option("b", by(project, p.app), "todo"), option("c", undefined, "done")],
    });
    const copyOf = async (page: string) => ok(await owner.post(`/api/pages/${page}/duplicate`)).page.id as string;
    const inside = async (parent: string, title: string) =>
      app.db
        .select()
        .from(pages)
        .where(and(eq(pages.parentId, parent), eq(pages.title, title)))
        .get()!.id;

    const copy = await copyOf(folder);
    items = await inside(copy, "Tracker");
    const properties = ok(await owner.get(at("/properties"))).properties as DatabaseProperty[];
    const own = (name: string) => properties.find((column) => column.name === name)!;
    expect(own("Kind").id).not.toBe(kind);
    expect(own("Status").config.options).toEqual([
      option("a", by(own("Kind").id, await inside(await inside(copy, "Kinds"), "Bug")), "todo"),
      option("b", by(own("Project").id, p.app), "todo"),
      option("c", undefined, "done"),
    ]);
  });

  it("has only the options that its maker is sent, also where they own it", async () => {
    const space = await nina.personalWorkspace();
    const folder = await owner.createPage(ws, "Folder");
    app.db.insert(pagePermissions).values({ pageId: folder, userId: ninaId, role: "editor" }).run();
    ok(await owner.post(`/api/pages/${items}/move`, { parentId: folder }));
    await row(items, "Shown", { [c.project]: [p.secret], [c.labels]: ["dig"] });
    ok(await save(c.area, [option("plain"), option("deep", by(c.status, "mole", "open")), option("far", by(c.status, "mole"), undefined, `${SECRET} area`)]));
    ok(await owner.patch(at(`/views/${view}`), { config: { groupBy: c.status, groupOrder: ["mole", "live", "open"], collapsedGroups: ["mole", "live"] } }));
    const made = ok(await nina.post(`/api/pages/${items}/duplicate`)).page.id as string;
    moveTo(space, made);
    items = made;
    const columns = app.db.select().from(databaseProperties).where(eq(databaseProperties.databaseId, made)).all();
    const own = (name: string) => columns.find((column) => column.name === name)!;
    const optionsIn = (name: string) => (own(name).config as DatabaseProperty["config"]).options!;
    expect(optionsIn("Status")).toEqual([
      option("idea", by(own("Project").id, p.web), "todo"),
      option("draft", by(own("Project").id, p.app), "todo"),
      option("open", undefined, "todo"),
      option("both", by(own("Project").id, p.app), "in_progress"),
      option("live", by(own("Project").id, p.web), "done"),
    ]);
    expect(optionsIn("Area")).toEqual([option("plain"), option("deep", by(own("Status").id, "open"))]);
    // One that an item uses stays, and says no more of its project than before.
    expect(optionsIn("Labels").map(({ id, when }) => [id, !!when])).toEqual([
      ["bug", false],
      ["seo", true],
      ["dig", false],
    ]);
    const { config } = app.db.select().from(databaseViews).where(eq(databaseViews.databaseId, made)).get()!;
    expect(config).toMatchObject({ groupOrder: ["live", "open"], collapsedGroups: ["live"] });
    // Not even once nobody can tell any more.
    ok(await nina.delete(at(`/properties/${own("Project").id}`)));
    ok(await owner.delete(`/api/pages/${p.secret}`));
    ok(await owner.delete(`/api/pages/${p.secret}/permanent`));
    expect(ids(await sent(own("Status").id, nina))).toEqual(["idea", "draft", "open", "both", "live"]);
  });
});

describe("a public board", () => {
  const publish = async (body: object = {}) => {
    ok(await owner.put(`/api/pages/${items}/public-link`, body));
    const link = ok(await owner.get(`/api/pages/${items}/public-link`)).link;
    return (link.url as string).split("/").at(-1)!;
  };
  const visit = async (token: string) => {
    const answer = await new Client(app).get(`/api/public/${token}/databases/${items}`);
    ok(answer);
    expect(answer.body).not.toContain('"when"');
    for (const id of Object.values(p)) expect(answer.body).not.toContain(id);
    const data = answer.json().database as DatabaseData;
    const ctx = { properties: data.properties, rows: data.rows, people: {}, related: {}, rollupTargets: {}, locale: "en" as const };
    const column = data.properties.find(({ id }) => id === c.status)!;
    return {
      data,
      body: answer.body,
      lanes: groupRows(column, data.rows, ctx, null, undefined, optionsOfBoard(ctx, data.views[0]!, column)).map(({ key }) => key),
    };
  };
  const board = async (config: ViewConfig = {}) =>
    ok(
      await owner.patch(at(`/views/${view}`), { type: "board", config: { groupBy: c.status, columns: [{ propertyId: c.project, hidden: true }], ...config } }),
    );
  const of = (id: string) => ({ propertyId: c.project, operator: "contains" as const, rowIds: [id] });

  it("of one project has its columns and those its cards use, without a condition or an id of a project", async () => {
    await row(items, "Of App", { [c.project]: [p.app], [c.status]: "draft" });
    await row(items, "From Web", { [c.project]: [p.app], [c.status]: "live" });
    await row(items, "Of Web", { [c.project]: [p.web], [c.status]: "idea" });
    await board({ filters: [of(p.app)] });
    const { lanes, body, data } = await visit(await publish());
    expect(lanes).toEqual(["draft", "open", "both", "live", ""]);
    expect(body).not.toContain(SECRET);
    expect(ids(optionsOf(data.properties, c.status)).sort()).toEqual(["both", "draft", "live", "open"]);
  });

  it("of all projects tells no option that nobody could see in use", async () => {
    await row(items, "Of App", { [c.project]: [p.app], [c.status]: "draft" });
    await board();
    const { body, lanes } = await visit(await publish());
    expect(body).not.toContain(SECRET);
    expect(lanes).toEqual(expect.arrayContaining(["draft", "open"]));
  });

  it("tells nothing of them as what a rollup shows", async () => {
    const folder = await owner.createPage(ws, "Folder");
    app.db.update(pages).set({ parentId: folder }).where(eq(pages.id, items)).run();
    const weeks = (await database("Weeks", folder)).id;
    const of = await add(weeks, "Items", "relation", { databaseId: items });
    const shown = await add(weeks, "Statuses", "rollup", { relationPropertyId: of, targetPropertyId: c.status, rollupFunction: "show_original" });
    await row(weeks, "One", { [of]: [await row(items, "Of App", { [c.project]: [p.app], [c.status]: "draft" })] });
    ok(await owner.put(`/api/pages/${folder}/public-link`, { includeSubpages: true, wholeDatabases: true }));
    const { url } = ok(await owner.get(`/api/pages/${folder}/public-link`)).link;
    const answer = await new Client(app).get(`/api/public/${(url as string).split("/").at(-1)}/databases/${weeks}`);
    ok(answer);
    const target = (answer.json().database as DatabaseData).rollupTargets[shown]!;
    expect(ids(target.config.options!)).toEqual(expect.arrayContaining(["draft", "open"]));
    expect(answer.body).not.toContain(SECRET);
    expect(answer.body).not.toContain('"mole"');
  });

  it("is as ever without conditions", async () => {
    for (const id of [c.status, c.labels])
      ok(
        await save(
          id,
          stored(id).map((one) => ({ ...one, when: null })),
        ),
      );
    await board({ filters: [of(p.app)] });
    const { data, lanes } = await visit(await publish());
    expect(data.views[0]).not.toHaveProperty("optionGroups");
    expect(lanes).toEqual(["idea", "draft", "open", "mole", "both", "live", ""]);
  });
});

describe("an assistant", () => {
  it("reads and sets what options are offered for, by names", async () => {
    const { token } = createApiToken(app.db, await owner.id(), { name: "Assistant", workspaceIds: [ws], readOnly: false, expiresInDays: null });
    const call = async (name: string, input: object) => {
      const { result } = (await tool(name, input, token)).json();
      return { error: !!result.isError, text: result.content[0].text as string };
    };
    const described = await call("get_database", { databaseId: items });
    const { columns } = JSON.parse(described.text);
    const status = columns.find(({ name }: { name: string }) => name === "Status").options;
    expect(status[1]).toEqual({ name: "draft", color: "gray", group: "todo", offeredFor: { column: "Project", values: [{ id: p.app, title: "App" }] } });
    expect(status[2]).toEqual({ name: "open", color: "gray", group: "todo" });

    const change = (options: object) => call("update_options", { databaseId: items, column: "Area", ...options });
    let answer = await change({
      add: [{ name: "iOS", offeredFor: { column: "Project", values: ["App"] } }],
      change: [{ option: "plain", offeredFor: { column: "Urgent", values: [true] } }],
    });
    expect(answer.error, answer.text).toBe(false);
    expect(stored(c.area).map(({ name, when }) => [name, when])).toEqual([
      ["plain", by(c.urgent, "true")],
      ["other", undefined],
      ["iOS", by(c.project, p.app)],
    ]);
    answer = await change({ add: [{ name: "iOS", offeredFor: { column: "Project", values: ["Web"] } }], change: [{ option: "plain", offeredFor: null }] });
    expect(answer.error, answer.text).toBe(false);
    expect(stored(c.area)[0]).not.toHaveProperty("when");
    expect(stored(c.area).filter(({ name }) => name === "iOS")).toHaveLength(2);
    expect((await change({ add: ["iOS"] })).error).toBe(true);
    expect((await change({ add: [{ name: "x", offeredFor: { column: "Name", values: ["App"] } }] })).error).toBe(true);
    answer = await call("add_column", {
      databaseId: items,
      name: "Part",
      type: "select",
      options: ["a", { name: "b", offeredFor: { column: "Status", values: ["open"] } }],
    });
    expect(answer.error, answer.text).toBe(false);
    answer = await call("update_options", { databaseId: items, column: "Part", delete: ["b"] });
    expect(answer.error, answer.text).toBe(false);
    expect(answer.text).not.toContain('"b"');
  });
});
