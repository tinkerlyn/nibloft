import { randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { hashToken } from "../src/auth/tokens.js";
import { ADMIN, Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

// "database" and "comments": what an open database or a page's comments are told instead of asking every few seconds.
let app: FastifyInstance;
let boris: Client;
let alice: Client;
let space: string;
let db: string;
let text: string;
let row: string;

type Credential = Parameters<FastifyInstance["liveEvents"]["connect"]>[2];

/** A fake open tab: keeps what it is sent, word for word. */
function tab(userId: string, credential?: Credential, id?: string) {
  const got: string[] = [];
  const res = { write: (chunk: string) => got.push(chunk) > 0, end() {}, destroy() {} } as unknown as ServerResponse;
  app.liveEvents.connect(userId, res, credential, id);
  return got;
}
const frame = (type: string, pageId: string) => `data: ${JSON.stringify({ type, pageId })}\n\n`;
/** What a tab was sent about databases or comments since the last time. */
function told(got: string[]) {
  app.liveEvents.flush();
  return got.splice(0).filter((chunk) => /"type":"(database|comments|page)"/.test(chunk));
}
function ok<T = any>(res: Awaited<ReturnType<Client["get"]>>): T {
  expect(res.statusCode, res.body).toBeLessThan(300);
  return res.json();
}
const token = async (body: object) => ({
  authorization: `Bearer ${ok(await boris.post("/api/tokens", { name: "Script", expiresInDays: null, ...body })).token}`,
});
const edit = (value: string, client = boris, headers?: Record<string, string>) =>
  client.request("PATCH", `/api/databases/${db}/rows/${row}`, { values: { [text]: value } }, headers);

beforeEach(async () => {
  app = await makeApp();
  boris = await setupAdmin(app);
  alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "alice-password" });
  space = ok(await boris.post("/api/workspaces", { name: "Famille" })).workspace.id;
  db = ok(await boris.post("/api/databases", { workspaceId: space, parentId: null, title: "Tâches" })).database.id;
  text = ok(await boris.post(`/api/databases/${db}/properties`, { name: "Note", type: "text", config: {} })).property.id;
  row = ok(await boris.post(`/api/databases/${db}/rows`, { title: "Une" })).row.id;
  app.liveEvents.flush();
});
afterEach(() => app.close());

describe("who is told that a database changed", () => {
  it("its readers, by its id alone, and no one else", async () => {
    const eve = await inviteUser(app, boris, { name: "Eve", email: "eve@example.com", password: "eve-password" });
    // A guest: only what is shared with them.
    const gina = new Client(app);
    const { url } = ok(await boris.post(`/api/pages/${db}/guests`, { email: "gina@dehors.fr", role: "viewer" }));
    ok(
      await gina.post(`/api/invitations/${url.split("/invite/")[1]}/accept`, {
        name: "Gina",
        email: "gina@dehors.fr",
        password: "gina-password",
        locale: "fr",
      }),
    );
    const rowOnly = await inviteUser(app, boris, { name: "Rose", email: "rose@example.com", password: "rose-password" });
    ok(await boris.put(`/api/workspaces/${space}/members`, { userId: await alice.id(), role: "viewer" }));
    ok(await boris.put(`/api/pages/${row}/shares`, { userId: await rowOnly.id(), role: "editor" }));
    const other = ok(await boris.post("/api/databases", { workspaceId: await boris.personalWorkspace(), parentId: null, title: "Privé" })).database.id;
    const [member, guest, stranger, one] = await Promise.all([alice, gina, eve, rowOnly].map(async (c) => tab(await c.id())));
    told(member!);
    for (const got of [guest!, stranger!, one!]) got.length = 0;

    ok(await edit("changé"));
    ok(await boris.post(`/api/databases/${other}/rows`, { title: "Secret" }));
    expect(told(member!)).toEqual([frame("database", db)]);
    expect(guest!).toEqual([frame("database", db)]);
    expect(stranger!).toEqual([]);
    expect(one!).toEqual([]);

    // Access that ended meanwhile counts at once; so does the database going to the trash.
    guest!.length = 0;
    ok(await boris.delete(`/api/pages/${db}/shares/${await gina.id()}`));
    ok(await edit("encore"));
    expect(told(member!)).toEqual([frame("database", db)]);
    expect(guest!).not.toContain(frame("database", db));
    ok(await edit("puis la corbeille"));
    ok(await boris.delete(`/api/pages/${db}`));
    expect(told(member!)).toEqual([]);
  });

  it("not a session that ended, nor a stream opened with a token", async () => {
    const userId = await boris.id();
    const session = (client: Client) => ({ kind: "session" as const, userId, digest: hashToken(client.cookie.replace("nibloft_session=", "")) });
    const second = new Client(app);
    ok(await second.post("/api/auth/login", { email: ADMIN.email, password: ADMIN.password }));
    const open = tab(userId, session(boris));
    const left = tab(userId, session(second));
    ok(await second.post("/api/auth/logout"));
    const made = ok(await boris.post("/api/tokens", { name: "Reader", workspaceIds: [space], readOnly: true, expiresInDays: null }));
    const machine = tab(userId, { kind: "token", userId, tokenId: made.apiToken.id, digest: hashToken(made.token) });
    ok(await edit("changé"));
    expect(told(open)).toEqual([frame("database", db)]);
    expect(left).toEqual([]);
    expect(machine).toEqual([]);
  });

  it("all of them, whatever the reach of the token that made the change", async () => {
    ok(await boris.put(`/api/pages/${db}/shares`, { userId: await alice.id(), role: "viewer" }));
    const mine = tab(await boris.id());
    const reader = tab(await alice.id());
    told(mine);
    reader.length = 0;
    const narrow = await token({ workspaceIds: [space], readOnly: false });
    // Left to the timer, which runs in the context of the request that made the change.
    ok(await edit("par un script", new Client(app), narrow));
    await expect.poll(() => reader).toEqual([frame("database", db)]);
    expect(told(mine)).toEqual([frame("database", db)]);
    // Refused: nothing to tell.
    const elsewhere = await token({ workspaceIds: [await boris.personalWorkspace()], readOnly: false });
    expect((await edit("refusé", new Client(app), elsewhere)).statusCode).toBe(404);
    expect(told(mine)).toEqual([]);
  });

  it("not the tab that made the change and shows its answer, unless something else changed too", async () => {
    const [here, there, stranger] = ["tab-aaaaaaaa", "tab-bbbbbbbb", "tab-cccccccc"];
    ok(await boris.put(`/api/workspaces/${space}/members`, { userId: await alice.id(), role: "editor" }));
    const mine = tab(await boris.id(), null, here);
    const other = tab(await boris.id(), null, there);
    // An id is only that of a tab of the same person.
    const spoofed = tab(await alice.id(), null, here);
    const as = (id: string) => ({ "x-nibloft-tab": id });
    told(mine);
    for (const got of [other, spoofed]) got.length = 0;

    ok(await edit("a", boris, as(here!)));
    ok(await edit("b", boris, as(here!)));
    expect(told(mine)).toEqual([]);
    expect(told(other)).toEqual([frame("database", db)]);
    expect(told(spoofed)).toEqual([frame("database", db)]);

    ok(await edit("c", boris, as(here!)));
    ok(await edit("d", boris, as(there!)));
    expect(told(mine)).toEqual([frame("database", db)]);
    ok(await edit("e", boris, as(stranger!)));
    expect(told(mine)).toEqual([frame("database", db)]);
    // Only a cell's answer says it all.
    ok(await boris.post(`/api/databases/${db}/rows`, { title: "Deux" }, as(here!)));
    expect(told(mine)).toEqual([frame("database", db)]);

    // What an automation adds to the change is not in the answer.
    ok(
      await boris.post(`/api/databases/${db}/automations`, {
        trigger: { type: "property_changed", propertyId: text },
        steps: [{ type: "add_row", databaseId: db, values: {} }],
      }),
    );
    told(mine);
    ok(await edit("f", boris, as(here!)));
    await app.automations.idle();
    expect(told(mine)).toEqual([frame("database", db)]);
  });

  it("a stream the tabs of a browser share, with the tab that need not read; another person's isn't told which", async () => {
    ok(await boris.put(`/api/workspaces/${space}/members`, { userId: await alice.id(), role: "editor" }));
    const [mine, theirs] = [tab(await boris.id(), null, "*"), tab(await alice.id(), null, "*")];
    const as = { "x-nibloft-tab": "tab-aaaaaaaa" };
    told(mine);
    theirs.length = 0;
    const named = `data: ${JSON.stringify({ type: "database", pageId: db, tab: "tab-aaaaaaaa" })}\n\n`;

    ok(await edit("a", boris, as));
    expect(told(mine)).toEqual([named]);
    expect(told(theirs)).toEqual([frame("database", db)]);
    // Something else changed too: every tab reads.
    ok(await edit("b", boris, as));
    ok(await edit("c", alice));
    expect(told(mine)).toEqual([frame("database", db)]);
    // "*" names no tab.
    ok(await edit("d", boris, { "x-nibloft-tab": "*" }));
    expect(told(mine)).toEqual([frame("database", db)]);
  });

  it("the tab that made the change too, when other rows are computed from it", async () => {
    const as = { "x-nibloft-tab": "tab-aaaaaaaa" };
    const mine = tab(await boris.id(), null, as["x-nibloft-tab"]);
    const path = `/api/databases/${db}`;
    const { properties } = ok(await boris.put(`${path}/structure`, { subItems: true }));
    const relation = (role: string) => properties.find((p: any) => p.config.role === role).id;
    const parent = ok(await boris.post(`${path}/rows`, { title: "Mère" })).row.id;
    ok(await boris.patch(`${path}/rows/${row}`, { values: { [relation("parent")]: [parent] } }));
    told(mine);
    // A relation alone shows nothing of the cell.
    ok(await edit("a", boris, as));
    expect(told(mine)).toEqual([]);
    const config = { relationPropertyId: relation("children"), targetPropertyId: text, rollupFunction: "show_original" };
    const rollup = ok(await boris.post(`${path}/properties`, { name: "Notes", type: "rollup", config })).property.id;
    told(mine);
    const answer = ok(await edit("b", boris, as));
    expect(answer.row.id).toBe(row);
    const shown = ok(await boris.get(path)).database.rows.find((r: any) => r.id === parent).values[rollup];
    expect(JSON.stringify(shown)).toContain('"b"');
    expect(told(mine)).toEqual([frame("database", db)]);
  });

  it("only who can read the page of a linked view, when its views change", async () => {
    ok(await boris.put(`/api/workspaces/${space}/members`, { userId: await alice.id(), role: "editor" }));
    const secret = await boris.createPage(await boris.personalWorkspace(), "Journal");
    const mine = tab(await boris.id());
    const reader = tab(await alice.id());
    told(mine);
    reader.length = 0;
    const linked = `/api/databases/${db}?page=${secret}&block=${randomUUID()}`;
    const view = ok(await boris.get(linked)).database.views[0].id;
    expect(told(mine)).toEqual([frame("database", db)]);
    ok(await boris.patch(`/api/databases/${db}/views/${view}`, { name: "À moi" }));
    expect(told(mine)).toEqual([frame("database", db)]);
    expect(reader).toEqual([]);
    ok(await boris.put(`/api/pages/${secret}/shares`, { userId: await alice.id(), role: "viewer" }));
    told(mine);
    reader.length = 0;
    ok(await boris.patch(`/api/databases/${db}/views/${view}`, { name: "À nous" }));
    expect(told(mine)).toEqual([frame("database", db)]);
    expect(reader).toEqual([frame("database", db)]);
  });

  it("the next time, when telling them failed once, with the server still up", async () => {
    const mine = tab(await boris.id());
    told(mine);
    ok(await edit("perdu"));
    const { prepare: real } = app.db.$client;
    const prepare = vi.spyOn(app.db.$client, "prepare").mockImplementation(function (this: typeof app.db.$client, sql: string) {
      if (sql.includes("SELECT pp.user_id FROM effective_page_permissions")) throw new Error("disk I/O error");
      return real.call(this, sql);
    } as typeof real);
    // Left to the timer: an error thrown there ends the process.
    await expect.poll(() => prepare.mock.results.some(({ type }) => type === "throw")).toBe(true);
    prepare.mockRestore();
    expect(mine).toEqual([]);
    ok(await edit("suivant"));
    await expect.poll(() => mine).toEqual([frame("database", db)]);
  });

  it("a sign of life the app can see, and the comment of old to a token", async () => {
    const userId = await boris.id();
    const made = ok(await boris.post("/api/tokens", { name: "Reader", workspaceIds: [space], readOnly: true, expiresInDays: null }));
    const digest = (secret: string) => hashToken(secret);
    const beat = (credential: Credential) => {
      const got: string[] = [];
      const res = { write: (chunk: string) => got.push(chunk) > 0, end() {}, destroy() {} } as unknown as ServerResponse;
      app.liveEvents.connect(userId, res, credential).ping();
      return got;
    };
    expect(beat({ kind: "session", userId, digest: digest(boris.cookie.replace("nibloft_session=", "")) })).toEqual(["event: ping\ndata: 1\n\n"]);
    expect(beat({ kind: "token", userId, tokenId: made.apiToken.id, digest: digest(made.token) })).toEqual([": ping\n\n"]);
  });
});

describe("every way to change a database tells of it", () => {
  let got: string[];
  beforeEach(async () => {
    got = tab(await boris.id());
  });
  /** One event for the change, however many rows it touched, and none for doing nothing. */
  const tells = async (change: () => Promise<unknown>) => {
    told(got);
    await change();
    expect(told(got)).toEqual([frame("database", db)]);
  };
  const path = (suffix: string) => `/api/databases/${db}${suffix}`;

  it("rows, cells, columns and views, from the interface", async () => {
    const add = async (title: string) => ok(await boris.post(path("/rows"), { title })).row.id as string;
    let second = "";
    await tells(async () => (second = await add("Deux")));
    await tells(() => edit("x"));
    await tells(() => boris.patch(`/api/pages/${row}`, { title: "Renommée" }));
    await tells(() => boris.patch(`/api/pages/${row}`, { icon: "🌵" }));
    await tells(() => boris.post(path(`/rows/${second}/move`), { after: null }));
    await tells(() => boris.post(path(`/rows/${second}/duplicate`), {}));
    await tells(() => boris.post(path("/rows/delete"), { ids: [second] }));
    await tells(() => boris.post(`/api/pages/${second}/restore`));
    await tells(() => boris.delete(`/api/pages/${second}`));
    let column = "";
    await tells(async () => (column = ok(await boris.post(path("/properties"), { name: "Prix", type: "number", config: {} })).property.id));
    await tells(() => boris.patch(path(`/properties/${column}`), { name: "Coût" }));
    await tells(() => boris.delete(path(`/properties/${column}`)));
    await tells(() => boris.put(path("/structure"), { subItems: true }));
    let view = "";
    await tells(async () => (view = ok(await boris.post(path("/views"), { name: "Tableau", type: "board" })).view.id));
    await tells(() => boris.patch(path(`/views/${view}`), { name: "Kanban" }));
    await tells(() => boris.delete(path(`/views/${view}`)));
    let template = "";
    await tells(async () => (template = ok(await boris.post(path("/templates"), {})).template.id));
    await tells(() => boris.put(path("/default-template"), { templateId: template }));

    // Reading it, writing in a row's page, or saving what was already there, tells nothing.
    await boris.get(path(""));
    told(got);
    await boris.get(path(""));
    ok(await edit("x"));
    app.db.$client.prepare("UPDATE pages SET content_text = 'x', content_state = x'00', updated_at = updated_at + 1 WHERE id = ?").run(row);
    expect(told(got)).toEqual([]);
  });

  it("an import, an automation, a token, an agent, a public form and an iPad", async () => {
    await tells(async () => ok(await boris.post(path("/import"), { csv: `Nom,Note\n${"A,b\n".repeat(200)}` })));

    const source = ok(await boris.post("/api/databases", { workspaceId: space, parentId: null, title: "Source" })).database.id;
    ok(await boris.post(`/api/databases/${source}/automations`, { trigger: { type: "row_added" }, steps: [{ type: "add_row", databaseId: db, values: {} }] }));
    told(got);
    ok(await boris.post(`/api/databases/${source}/rows`, { title: "Départ" }));
    await app.automations.idle();
    expect(told(got).sort()).toEqual([frame("database", db), frame("database", source)].sort());

    const headers = await token({ workspaceIds: [space], readOnly: false });
    await tells(async () => ok(await new Client(app).post(path("/rows"), { title: "Par un script" }, headers)));

    const base = await app.listen({ port: 0, host: "127.0.0.1" });
    const mcp = new McpClient({ name: "test", version: "1.0.0" });
    await mcp.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers } }));
    await tells(async () => expect((await mcp.callTool({ name: "add_database_row", arguments: { databaseId: db, values: {} } })).isError ?? false).toBe(false));
    await mcp.close();

    const steps = [{ type: "add_row", databaseId: db, values: { [text]: "{{form.Idée}}" } }];
    const config = { label: "Proposer", form: { title: "Une idée ?", fields: [{ id: "f1", label: "Idée", type: "text", required: true }] }, steps };
    const page = await boris.createPage(space, "Idées");
    ok(await boris.put(`/api/pages/${page}/content`, { content: { type: "doc", content: [{ type: "buttonBlock", attrs: { id: "btn-1", config } }] } }));
    const { link } = ok(await boris.put("/api/buttons/public-link", { pageId: page, blockId: "btn-1", publish: config }));
    const anon = new Client(app);
    const { revision } = ok(await anon.get(`/api/forms/${link.token}`));
    await tells(async () => ok(await anon.post(`/api/forms/${link.token}`, { now: "2026-11-02T10:00", revision, form: { f1: "Pique-nique" } })));

    const device = bearer((await signInDevice(anon, boris)).access_token);
    const { incarnation } = ok(await anon.request("GET", "/api/mobile/v1/catalog/snapshot", undefined, device)).watermark;
    const { fields } = ok(await anon.request("GET", `/api/mobile/v1/commands/revisions?id=${row}`, undefined, device));
    const cell = `p:${text}`;
    const clock = Date.now().toString(16).padStart(12, "0");
    const command = {
      id: `${clock.slice(0, 8)}-${clock.slice(8)}-7${randomUUID().slice(15)}`,
      type: "row.setCells",
      payload: { id: row, databaseId: db, values: { [text]: "iPad" } },
      base: { [cell]: fields[cell].revision },
      dependsOn: [],
    };
    await tells(async () => {
      const { outcomes } = ok(await anon.post("/api/mobile/v1/commands", { incarnation, commands: [command] }, device));
      expect(outcomes[0].outcome).toBe("applied");
    });
  });
});

it("tells a page's readers of its comments, from every write", async () => {
  const eve = await inviteUser(app, boris, { name: "Eve", email: "eve@example.com", password: "eve-password" });
  ok(await boris.put(`/api/workspaces/${space}/members`, { userId: await alice.id(), role: "viewer" }));
  const page = await boris.createPage(space, "Voyage");
  const reader = tab(await alice.id());
  const stranger = tab(await eve.id());
  told(reader);
  stranger.length = 0;
  let thread = { id: "", comments: [{ id: "" }] };
  for (const write of [
    async () => (thread = ok(await boris.post(`/api/pages/${page}/comments`, { body: "Où ?" })).thread),
    async () => ok(await boris.post(`/api/comments/threads/${thread.id}/replies`, { body: "Ici" })),
    async () => ok(await boris.patch(`/api/comments/${thread.comments[0]!.id}`, { body: "Quand ?" })),
    async () => ok(await boris.post(`/api/comments/threads/${thread.id}/resolve`, { resolved: true })),
    async () => ok(await boris.delete(`/api/comments/${thread.comments[0]!.id}`)),
  ]) {
    await write();
    expect(told(reader)).toEqual([frame("comments", page)]);
  }
  expect(stranger).toEqual([]);
});
