import { randomBytes } from "node:crypto";
import { groupRows, optionsOfBoard, type DatabaseData, type DatabaseProperty, type SelectOption, type ViewConfig } from "@nibloft/shared";
import { and, eq } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { beforeEach, describe, expect, it } from "vitest";
import { createApiToken } from "../src/api-tokens.js";
import { databaseProperties, pagePermissions, pages } from "../src/db/schema.js";
import { Client, inviteUser, makeApp, setupAdmin, usePartialDatabases } from "./helpers.js";
import { collect, deviceDatabase } from "./mobile-database-fixture.js";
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
const save = (id: string, options: object[], client = owner) => client.patch(at(`/properties/${id}`), { config: { options } });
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
  const clean = (body: string) => {
    expect(body).not.toContain(SECRET);
    for (const id of [p.secret, "mole", "dig"]) expect(body.includes(`"${id}"`) ? body : "", id).toBe("");
  };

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

  it("wipes nothing with a command of an iPad", async () => {
    const headers = bearer((await signInDevice(new Client(app), nina)).access_token);
    const incarnation = ok(await app.inject({ url: "/api/mobile/v1/catalog/snapshot", headers })).watermark.incarnation;
    const revision = ok(
      await app.inject({ url: `/api/mobile/v1/commands/revisions?${new URLSearchParams({ id: c.status, kind: "property", databaseId: items })}`, headers }),
    );
    clean(JSON.stringify(revision));
    const before = stored(c.status);
    const update = async (options: object[], id = uuid()) =>
      app.inject({
        method: "POST",
        url: "/api/mobile/v1/commands",
        headers,
        payload: {
          incarnation,
          commands: [
            {
              id,
              type: "property.update",
              payload: { id: c.status, databaseId: items, config: { options } },
              base: { property: revision.fields.property.revision },
              dependsOn: [],
            },
          ],
        },
      });
    const options = (await sent(c.status, nina)).map(({ when: _, ...rest }) => rest);
    const answer = await update([{ ...options[0]!, name: "Online" }, ...options.slice(1)]);
    expect(ok(answer).outcomes[0].outcome, answer.body).toBe("applied");
    clean(answer.body);
    expect(stored(c.status)).toEqual(before.map((one) => (one.id === "idea" ? { ...one, name: "Online" } : one)));
  });
});

const uuid = () => {
  const clock = Date.now().toString(16).padStart(12, "0");
  const entropy = randomBytes(9).toString("hex");
  return `${clock.slice(0, 8)}-${clock.slice(8)}-7${entropy.slice(0, 3)}-8${entropy.slice(3, 6)}-${entropy.slice(6)}`;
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
  });
});
