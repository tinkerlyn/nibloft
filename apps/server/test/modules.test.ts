import fs from "node:fs";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { and, eq } from "drizzle-orm";
import { LOCALES } from "@nibloft/shared";
import { apiTokens, auditEvents, pages, plugins } from "../src/db/schema.js";
import { readModule } from "../src/modules.js";
import { builtinPluginsDir } from "../src/plugins.js";
import { patchPolicy } from "../src/policy.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";

const MODULES = fs
  .readdirSync(builtinPluginsDir())
  .map((dir) => JSON.parse(fs.readFileSync(path.join(builtinPluginsDir(), dir, "manifest.json"), "utf8")))
  .filter((manifest) => manifest.module);

/** Every route of the three, as registered. */
const ROUTES = [
  ["core_graph", "GET", "/api/pages/graph"],
  ["core_notion_import", "GET", "/api/import/notion"],
  ["core_notion_import", "POST", "/api/import/notion"],
  ["core_notion_import", "DELETE", "/api/import/notion/connection"],
  ["core_calendar_feeds", "GET", "/api/calendar-feeds/:pageId/:blockId"],
  ["core_calendar_feeds", "POST", "/api/calendar-feeds/:pageId/:blockId"],
  ["core_calendar_feeds", "DELETE", "/api/calendar-feeds/:pageId/:blockId"],
  ["core_calendar_feeds", "GET", "/api/ical/:file"],
] as const;

let app: FastifyInstance;
let boris: Client;
let alice: Client;

beforeEach(async () => {
  app = await makeApp((dataDir) => {
    const dir = path.join(dataDir, "plugins", "impostor");
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ id: "impostor", name: "Impostor", version: "1", module: { routes: ["/api/pages"] } }));
  });
  boris = await setupAdmin(app);
  alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "alice-password" });
});
afterEach(() => app.close());

const turn = async (id: string, enabled: boolean) => expect((await boris.patch(`/api/admin/plugins/${id}`, { enabled })).statusCode).toBe(200);

describe("modules", () => {
  it("are all on until an administrator says otherwise, with nothing stored about them", async () => {
    expect(MODULES.map(({ id }) => id)).toEqual(["core_calendar_feeds", "core_graph", "core_notion_import"]);
    expect(app.plugins.modulesOff()).toEqual([]);
    expect(app.db.select().from(plugins).all()).toEqual([]);
    expect((await alice.get("/api/pages/graph")).statusCode).toBe(200);
  });

  it("declare routes that exist, and speak every language", () => {
    for (const [, method, url] of ROUTES) expect(app.hasRoute({ method, url }), url).toBe(true);
    for (const { id, name, description, module } of MODULES) {
      for (const text of [name, description]) expect(Object.keys(text).sort(), id).toEqual([...LOCALES].sort());
      for (const route of module.routes)
        expect(
          ROUTES.some(([owner, , url]) => owner === id && `${url}/`.startsWith(`${route}/`)),
          route,
        ).toBe(true);
    }
  });

  it("answer 404 on all their routes while off, to everyone and before anything else, and leave the others alone", async () => {
    const { token } = (
      await boris.post("/api/tokens", { name: "Script", workspaceIds: [await boris.personalWorkspace()], readOnly: true, expiresInDays: null })
    ).json();
    expect(token).toMatch(/^nt_/);
    const callers: [Client, Record<string, string>?][] = [
      [boris],
      [alice],
      [new Client(app)],
      [new Client(app), { authorization: `Bearer ${token}` }],
      [new Client(app), { authorization: "Bearer nt_wrong" }],
      [new Client(app), { origin: "https://elsewhere.example" }],
    ];
    for (const { id } of MODULES) await turn(id, false);
    for (const [, method, url] of ROUTES)
      for (const [client, headers] of callers) {
        const res = await client.request(method, url.replace(/:\w+/g, "x"), method === "POST" ? {} : undefined, headers);
        expect([res.statusCode, res.json().error], `${method} ${url}`).toEqual([404, "not_found"]);
        expect(res.headers["x-content-type-options"]).toBe("nosniff");
      }
    // An address written another way is the same route.
    expect((await boris.get("/api/pages/%67raph?x=1")).statusCode).toBe(404);
    expect(app.db.select({ used: apiTokens.lastUsedAt }).from(apiTokens).get()?.used).toBeNull();
    for (const url of ["/api/pages/all", "/api/workspaces", "/api/plugins"]) expect((await alice.get(url)).statusCode, url).toBe(200);

    await turn("core_graph", true);
    expect((await alice.get("/api/pages/graph")).statusCode).toBe(200);
    // The route's own checks are still there.
    expect((await new Client(app).get("/api/pages/graph")).statusCode).toBe(401);
    expect((await boris.get("/api/import/notion")).statusCode).toBe(404);
  });

  it("keep the calendar links that were made, for when they are on again", async () => {
    const agenda = await boris.createPage(await boris.personalWorkspace(), "Agenda");
    const content = { type: "doc", content: [{ type: "calendarBlock", attrs: { id: "cal", sources: [] } }] };
    app.db.update(pages).set({ contentJson: content }).where(eq(pages.id, agenda)).run();
    const { url } = (await boris.post(`/api/calendar-feeds/${agenda}/cal`)).json().feed;
    const read = async () => (await new Client(app).get(new URL(url).pathname)).statusCode;
    expect(await read()).toBe(200);
    await turn("core_calendar_feeds", false);
    expect(await read()).toBe(404);
    await turn("core_calendar_feeds", true);
    expect(await read()).toBe(200);
    expect((await boris.get(`/api/calendar-feeds/${agenda}/cal`)).json().feed.url).toBe(url);
  });

  it("are switched by administrators only, in the activity log like plugins, and stay as they were set", async () => {
    expect((await alice.patch("/api/admin/plugins/core_graph", { enabled: false })).statusCode).toBe(403);
    expect(app.plugins.moduleOn("core_graph")).toBe(true);
    await turn("core_graph", false);
    expect(app.db.select().from(plugins).all()).toMatchObject([{ id: "core_graph", enabled: false }]);
    expect(
      app.db
        .select()
        .from(auditEvents)
        .where(and(eq(auditEvents.action, "settings.changed"), eq(auditEvents.targetId, "core_graph")))
        .all(),
    ).toHaveLength(1);
    const listed = (await boris.get("/api/admin/plugins")).json().plugins;
    expect(listed.filter((p: { module: boolean }) => p.module).map((p: { id: string; enabled: boolean }) => [p.id, p.enabled])).toEqual([
      ["core_calendar_feeds", true],
      ["core_graph", false],
      ["core_notion_import", true],
    ]);
  });

  it("are told to the web app apart from the plugins, which the iPad and the setup assistant count", async () => {
    await turn("core_graph", false);
    const { plugins: list, modulesOff } = (await alice.get("/api/plugins")).json();
    expect(modulesOff).toEqual(["core_graph", "/api/pages/graph", "/graph"]);
    expect(list.filter((p: { id: string }) => p.id.startsWith("core_"))).toEqual([]);
    expect((await boris.get("/api/admin/setup")).json().plugins.total).toBe(list.length);
  });

  it("don't depend on whether plugins are allowed, nor can policies name them", async () => {
    const instance = { kind: "instance" } as const;
    expect(() => patchPolicy(app.db, instance, 0, { pluginAllowlist: ["core_graph"] }, (id) => app.plugins.isInstalled(id))).toThrow();
    patchPolicy(app.db, instance, 0, { features: { plugins: false } });
    expect(app.plugins.modulesOff()).toEqual([]);
    expect((await alice.get("/api/pages/graph")).statusCode).toBe(200);
  });

  it("only come with Nibloft: another plugin can't take a part of it away", async () => {
    expect(app.plugins.adminList().find((p) => p.id === "impostor")).toMatchObject({ module: false, enabled: false });
    expect(app.plugins.moduleOn("/api/pages")).toBe(true);
  });

  it("are refused whole, with a warning, when a part of the declaration is wrong", () => {
    const warnings: string[] = [];
    const read = (input: unknown) => readModule(input, (message) => warnings.push(message));
    expect(read(undefined)).toBeUndefined();
    expect(warnings).toEqual([]);
    expect(read({ routes: ["/api/pages/graph"] })).toEqual({ routes: ["/api/pages/graph"], places: [] });
    for (const wrong of [{ routes: ["/api/ical", "/"] }, { routes: ["/api"] }, { places: ["graph"] }, { places: ["/"] }, { blocks: [] }, true])
      expect(read(wrong)).toBeUndefined();
    expect(warnings).toHaveLength(6);
    expect(warnings[0]).toBe("module refused: routes.1: not a route under /api");
  });
});
