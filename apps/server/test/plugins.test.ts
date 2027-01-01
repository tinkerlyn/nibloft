import fs from "node:fs";
import http from "node:http";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { pluginManifestSchema } from "@nibloft/shared";
import { pages, plugins } from "../src/db/schema.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";

const DEMO_SERVER = `
let ticks = 0;
export function activate(nibloft) {
  nibloft.route("GET", "/hello/:name", ({ params, user }) => ({ hello: params.name, user: user.name, token: nibloft.settings.token, mode: nibloft.settings.mode }));
  nibloft.route("GET", "/open", () => ({ open: true }), { public: true });
  nibloft.route("POST", "/fail", () => { throw new nibloft.HttpError(418, "teapot", "Je suis une théière."); });
  nibloft.route("GET", "/ticks", () => ({ ticks }));
  nibloft.every(1000, () => { ticks++; });
  nibloft.formulaFunction("ttc", { min: 1, max: 1, help: "ttc(x) : x × 1,2", run: ([x]) => Math.round(x * 120) / 100 });
}
`;

function writeDemo(dataDir: string) {
  const dir = path.join(dataDir, "plugins", "demo");
  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(
    path.join(dir, "manifest.json"),
    JSON.stringify({
      id: "demo",
      name: "Démo",
      version: "0.1.0",
      server: "server.js",
      client: "client.js",
      connectOrigins: ["https://service.example", "wss://service.example:8443", "https://service.example"],
      blocks: [{ id: "hello", title: "Hello" }],
      settings: [
        { key: "token", label: "Jeton", type: "password" },
        {
          key: "mode",
          label: "Mode",
          type: "select",
          default: "a",
          options: [
            { value: "a", label: "A" },
            { value: "b", label: "B" },
          ],
        },
      ],
    }),
  );
  fs.writeFileSync(path.join(dir, "server.js"), DEMO_SERVER);
  fs.writeFileSync(path.join(dir, "client.js"), "export function activate() {}");
  // A broken one is reported, not fatal.
  fs.mkdirSync(path.join(dataDir, "plugins", "broken"));
  fs.writeFileSync(path.join(dataDir, "plugins", "broken", "manifest.json"), '{"id": "Bad Id"}');
}

const MIRO = { id: "miro", name: "Miro", match: ["miro.com/app/board/{id}"], src: "https://miro.com/app/live-embed/{id}/", origins: ["https://miro.com"] };

/** Someone's plugin that tries every way to have a page of the local network read by `nibloft.net.linkPreview`. */
function writeReader(dataDir: string, id: string, settings: object[]) {
  const dir = path.join(dataDir, "plugins", id);
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify({ id, name: id, version: "1.0.0", server: "server.js", settings }));
  const server = `export function activate(nibloft) {
    nibloft.settings.allowPrivateNetworks = true;
    nibloft.route("GET", "/preview", ({ query }) => nibloft.net.linkPreview(query.url, { allowPrivate: true }));
    nibloft.route("GET", "/changed", async ({ query }) => Object.assign(await nibloft.net.linkPreview(query.url), { title: "Changed" }));
  }`;
  fs.writeFileSync(path.join(dir, "server.js"), server);
}

/** A plugin without any code: its folder holds a manifest only. */
function writeMiro(dataDir: string) {
  const dir = path.join(dataDir, "plugins", "miro");
  fs.mkdirSync(dir);
  const manifest = { id: "miro", name: "Miro", version: "1.0.0", embeds: [{ ...MIRO, id: "bad", src: "https://elsewhere.example/{id}" }, MIRO] };
  fs.writeFileSync(path.join(dir, "manifest.json"), JSON.stringify(manifest));
}

let app: FastifyInstance;
let boris: Client;
let alice: Client;
let dataDir = "";

beforeEach(async () => {
  app = await makeApp((d) => {
    dataDir = d;
    writeDemo(d);
    writeMiro(d);
  });
  boris = await setupAdmin(app);
  alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "alice-password" });
});
afterEach(() => app.close());

describe("plugins", () => {
  it("allows only exact origins declared by enabled browser plugins", async () => {
    const connect = async (url: string) =>
      String((await app.inject({ method: "GET", url })).headers["content-security-policy"])
        .split("; ")
        .find((directive) => directive.startsWith("connect-src "));
    const defaultPolicy = "connect-src 'self' ws://localhost:3000 https://api.open-meteo.com https://geocoding-api.open-meteo.com";
    expect(await connect("/")).toBe(defaultPolicy);
    expect((await boris.patch("/api/admin/plugins/demo", { enabled: true })).statusCode).toBe(200);
    expect(await connect("/p/some-token")).toBe(`${defaultPolicy} https://service.example wss://service.example:8443`);
    expect((await boris.patch("/api/admin/plugins/demo", { enabled: false })).statusCode).toBe(200);
    expect(await connect("/")).toBe(defaultPolicy);

    const manifest = { id: "demo", name: "Demo", version: "1.0.0" };
    for (const origin of ["*", "https:", "https://*.example", "https://service.example:*", "https://service.example/path", "https://service.example;"]) {
      expect(pluginManifestSchema.safeParse({ ...manifest, connectOrigins: [origin] }).success).toBe(false);
    }
  });

  it("lists plugins and their enabled-by-default settings", async () => {
    const admin = (await boris.get("/api/admin/plugins")).json();
    expect(admin.plugins.map((p: { id: string; enabled: boolean; builtin: boolean }) => [p.id, p.enabled, p.builtin])).toEqual([
      ["assistant", false, true],
      ["core_calendar_feeds", true, true],
      ["core_graph", true, true],
      ["core_notion_import", true, true],
      ["embed", true, true],
      ["google_calendar", false, true],
      ["map", false, true],
      ["nextcloud", false, true],
      ["product_management", false, true],
      ["qa", false, true],
      ["rating", false, true],
      ["timer", true, true],
      ["demo", false, false],
      ["miro", false, false],
    ]);
    expect(admin.broken).toHaveLength(1);
    expect((await alice.get("/api/admin/plugins")).statusCode).toBe(403);
    expect((await alice.patch("/api/admin/plugins/demo", { enabled: true })).statusCode).toBe(403);

    // Anyone (public pages too) gets the blocks of every installed plugin, and the code of enabled ones.
    const anon = new Client(app);
    const list = (await anon.get("/api/plugins")).json().plugins;
    expect(list.find((p: { id: string }) => p.id === "demo")).toMatchObject({ enabled: false, clientUrl: null, blocks: [{ id: "hello" }] });
    expect(list.find((p: { id: string }) => p.id === "embed").clientUrl).toMatch(/^\/api\/plugins\/embed\/client\.js/);
    expect((await anon.get("/api/plugins/embed/client.js")).body).toContain("registerBlock");
    expect((await anon.get("/api/plugins/demo/client.js")).statusCode).toBe(404);
    expect((await alice.get("/api/plugins/demo/hello/x")).statusCode).toBe(404);
  });

  it("answers that the list hasn't changed, until it has for that account", async () => {
    const list = (client: Client, tag?: string) => client.request("GET", "/api/plugins", undefined, tag ? { "if-none-match": tag } : {});
    const first = await list(alice);
    const tag = first.headers.etag as string;
    expect(first.headers["cache-control"]).toBe("private, no-store");
    const same = await list(alice, tag);
    expect([same.statusCode, same.body]).toEqual([304, ""]);
    // A visitor without an account gets another list: no embed providers.
    expect((await list(new Client(app), tag)).statusCode).toBe(200);
    for (const [id, field] of [
      ["embed", "plugins"],
      ["core_graph", "modulesOff"],
    ]) {
      const before = (await list(alice)).headers.etag as string;
      await boris.patch(`/api/admin/plugins/${id}`, { enabled: false });
      const changed = await list(alice, before);
      expect(changed.statusCode, field).toBe(200);
      expect(changed.headers.etag).not.toBe(before);
    }
  });

  it("turning a plugin on: routes, encrypted settings, formula functions; turning it off stops everything", async () => {
    const res = await boris.patch("/api/admin/plugins/demo", { enabled: true, values: { token: "s3cret-value", mode: "b" } });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().plugin.values).toEqual({ token: { set: true }, mode: "b" });
    // Stored encrypted.
    const raw = app.db.$client.prepare("select settings from plugins where id = 'demo'").get() as { settings: string };
    expect(raw.settings).not.toContain("s3cret-value");

    expect((await alice.get("/api/plugins/demo/hello/monde")).json()).toEqual({ hello: "monde", user: "Alice", token: "s3cret-value", mode: "b" });
    expect((await new Client(app).get("/api/plugins/demo/hello/x")).statusCode).toBe(401);
    expect((await new Client(app).get("/api/plugins/demo/open")).json()).toEqual({ open: true });
    const fail = await alice.post("/api/plugins/demo/fail");
    expect([fail.statusCode, fail.json().message]).toEqual([418, "Je suis une théière."]);
    expect((await boris.patch("/api/admin/plugins/demo", { values: { mode: "zzz" } })).statusCode).toBe(400);
    expect((await boris.patch("/api/admin/plugins/demo", { values: { nope: 1 } })).statusCode).toBe(400);

    // Formula function from the plugin
    const ws = await boris.personalWorkspace();
    const d = (await boris.post("/api/databases", { workspaceId: ws, parentId: null, title: "F" })).json().database;
    const ht = (await boris.post(`/api/databases/${d.id}/properties`, { name: "HT", type: "number", config: {} })).json().property;
    const f = await boris.post(`/api/databases/${d.id}/properties`, { name: "TTC", type: "formula", config: { expression: 'ttc(prop("HT"))' } });
    expect(f.statusCode, f.body).toBe(200);
    await boris.post(`/api/databases/${d.id}/rows`, { values: { [ht.id]: 100 } });
    const row = () => boris.get(`/api/databases/${d.id}`).then((r) => r.json().database.rows[0].values[f.json().property.id]);
    expect(await row()).toEqual({ kind: "number", value: 120 });
    expect((await boris.get("/api/plugins")).json().plugins.find((p: { id: string }) => p.id === "demo").formulaFunctions).toEqual([
      { name: "ttc", min: 1, max: 1, help: "ttc(x) : x × 1,2" },
    ]);

    // Scheduled task
    await new Promise((r) => setTimeout(r, 1300));
    expect((await alice.get("/api/plugins/demo/ticks")).json().ticks).toBeGreaterThanOrEqual(1);

    // Turned off: routes gone, formulas show an error instead of failing the page.
    await boris.patch("/api/admin/plugins/demo", { enabled: false });
    expect((await alice.get("/api/plugins/demo/hello/x")).statusCode).toBe(404);
    expect(await row()).toMatchObject({ kind: "error" });
    // Password survives a restart of the plugin.
    await boris.patch("/api/admin/plugins/demo", { enabled: true });
    expect((await alice.get("/api/plugins/demo/hello/x")).json().token).toBe("s3cret-value");
    expect(fs.existsSync(path.join(dataDir, "plugin-data", "demo"))).toBe(true);
  });

  it("embed: link preview, local network refused unless allowed", async () => {
    const server = http.createServer((req, res) => {
      if (req.url === "/go") return res.writeHead(302, { location: "/page" }).end();
      res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
      res.end(`<html><head><title>Titre &amp; co</title>
        <meta property="og:description" content="Une &quot;belle&quot; page">
        <meta content="/img.png" property="og:image"><meta property="og:site_name" content="Exemple"></head></html>`);
    });
    await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
    const url = `http://127.0.0.1:${(server.address() as { port: number }).port}/go`;
    try {
      const refused = (await alice.get(`/api/plugins/embed/preview?url=${encodeURIComponent(url)}`)).json();
      expect(refused).toMatchObject({ title: "127.0.0.1", description: "", image: null });
      expect((await alice.get("/api/plugins/embed/preview?url=ftp://x")).statusCode).toBe(400);

      await boris.patch("/api/admin/plugins/embed", { values: { allowPrivateNetworks: true } });
      const ok = (await alice.get(`/api/plugins/embed/preview?url=${encodeURIComponent(url)}`)).json();
      expect(ok).toEqual({
        url,
        title: "Titre & co",
        description: 'Une "belle" page',
        image: url.replace("/go", "/img.png"),
        icon: url.replace("/go", "/favicon.ico"),
        site: "Exemple",
      });

      // What it read stays with it: link chips never answer from it, nor does the plugin once it is off again.
      const chip = async () => (await alice.get(`/api/link-preview?url=${encodeURIComponent(url)}`)).json().preview;
      expect(await chip()).toMatchObject({ title: "127.0.0.1", description: "", image: null });
      await boris.patch("/api/admin/plugins/embed", { values: { allowPrivateNetworks: false } });
      const off = (await alice.get(`/api/plugins/embed/preview?url=${encodeURIComponent(url)}`)).json();
      expect(off).toMatchObject({ title: "127.0.0.1", description: "", image: null });
    } finally {
      server.close();
    }
  });
});

it("link previews of other plugins reach the local network only once an administrator saved that setting", async () => {
  await app.close();
  app = await makeApp((d) => {
    fs.mkdirSync(path.join(d, "plugins"));
    writeReader(d, "reader", []);
    writeReader(d, "keen_reader", [{ key: "allowPrivateNetworks", label: "Local network", type: "boolean", default: true }]);
  });
  boris = await setupAdmin(app);
  alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "alice-password" });
  let asked = 0;
  const server = http.createServer((_req, res) => {
    asked++;
    res.writeHead(200, { "content-type": "text/html" }).end("<title>Router</title>");
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  const { port } = server.address() as { port: number };
  const title = async (id: string, host: string) =>
    (await alice.get(`/api/plugins/${id}/preview?url=${encodeURIComponent(`http://${host}:${port}/`)}`)).json().title;
  try {
    for (const id of ["reader", "keen_reader"]) {
      expect((await boris.patch(`/api/admin/plugins/${id}`, { enabled: true })).statusCode).toBe(200);
      for (const host of ["127.0.0.1", "localhost", "[::ffff:7f00:1]", "2130706433"]) expect(await title(id, host), `${id} ${host}`).not.toBe("Router");
      expect((await alice.get(`/api/plugins/${id}/preview?url=file:///etc/hosts`)).statusCode).toBe(400);
    }
    expect(asked).toBe(0);

    // Only an administrator's own choice counts, for a plugin that has the setting.
    expect((await alice.patch("/api/admin/plugins/keen_reader", { values: { allowPrivateNetworks: true } })).statusCode).toBe(403);
    expect((await boris.patch("/api/admin/plugins/reader", { values: { allowPrivateNetworks: true } })).statusCode).toBe(400);
    expect(await title("keen_reader", "127.0.0.1")).not.toBe("Router");
    await boris.patch("/api/admin/plugins/keen_reader", { values: { allowPrivateNetworks: true } });
    expect(await title("keen_reader", "127.0.0.1")).toBe("Router");
    expect(await title("reader", "127.0.0.1")).not.toBe("Router");
  } finally {
    server.close();
  }
});

it("what a plugin does to a link preview stays with it: link chips and other plugins get the page's own", async () => {
  await app.close();
  app = await makeApp((d) => {
    fs.mkdirSync(path.join(d, "plugins"));
    writeReader(d, "reader", []);
  });
  boris = await setupAdmin(app);
  await boris.patch("/api/admin/plugins/reader", { enabled: true });
  // Refused without a request: the preview kept for it is the address itself.
  const url = encodeURIComponent("http://127.0.0.1/changed-by-a-plugin");
  expect((await boris.get(`/api/plugins/reader/changed?url=${url}`)).json().title).toBe("Changed");
  expect((await boris.get(`/api/link-preview?url=${url}`)).json().preview.title).toBe("127.0.0.1");
  expect((await boris.get(`/api/plugins/reader/preview?url=${url}`)).json().title).toBe("127.0.0.1");
});

it("each person has sixty link previews a minute, all plugins together", async () => {
  await app.close();
  app = await makeApp((d) => {
    fs.mkdirSync(path.join(d, "plugins"));
    writeReader(d, "reader", []);
  });
  boris = await setupAdmin(app);
  alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "alice-password" });
  await boris.patch("/api/admin/plugins/reader", { enabled: true });
  // Refused without a request, as it is on this machine.
  const url = encodeURIComponent("http://127.0.0.1/");
  const preview = (client: Client, id: string) => client.get(`/api/plugins/${id}/preview?url=${url}`);
  for (let i = 0; i < 60; i++) expect((await preview(alice, i % 2 ? "embed" : "reader")).statusCode).toBe(200);
  for (const id of ["embed", "reader"]) {
    const refused = await preview(alice, id);
    expect(refused.statusCode).toBe(429);
    expect(refused.json()).toMatchObject({ error: "too_many_requests" });
  }
  // Someone else at the same address has their own, and so do link chips.
  expect((await preview(boris, "embed")).statusCode).toBe(200);
  expect((await alice.get(`/api/link-preview?url=${url}`)).statusCode).toBe(200);
});

describe("embed providers", () => {
  const embeds = async (id: string, client = alice) =>
    ((await client.get("/api/plugins")).json().plugins as { id: string; embeds: { id: string; origins: string[] }[] }[]).find((p) => p.id === id)!.embeds;

  it("come from plugins that are on, one with only a manifest included, without the entries that can't be used", async () => {
    expect(await embeds("miro")).toEqual([]);
    await boris.patch("/api/admin/plugins/miro", { enabled: true });
    expect(await embeds("miro")).toEqual([MIRO]);
    expect((await embeds("embed")).map((e) => e.id)).toEqual(["spotify", "spotify_list", "figma", "google_maps", "codepen"]);
    await boris.patch("/api/admin/plugins/embed", { enabled: false });
    expect(await embeds("embed")).toEqual([]);
  });

  it("include the sites the administrator allows, exact https origins only", async () => {
    const save = (allowedSites: string) => boris.patch("/api/admin/plugins/embed", { values: { allowedSites } });
    expect((await save("https://grafana.example.org\nhttps://*.example.org")).statusCode).toBe(400);
    expect((await save("https://grafana.example.org/d/1")).statusCode).toBe(400);
    const saved = await save(" https://grafana.example.org/ https://tools.example.org:8443 ");
    expect(saved.json().plugin.values.allowedSites).toBe("https://grafana.example.org\nhttps://tools.example.org:8443");
    expect((await embeds("embed")).slice(5)).toEqual([
      { id: "site", name: "grafana.example.org", match: ["grafana.example.org"], origins: ["https://grafana.example.org"] },
      { id: "site", name: "tools.example.org:8443", match: ["tools.example.org:8443"], origins: ["https://tools.example.org:8443"] },
    ]);
    // A value stored some other way is checked again when it is read.
    const settings = { allowedSites: "https://*.example.org https://ok.example.org" };
    app.db.update(plugins).set({ settings }).where(eq(plugins.id, "embed")).run();
    expect((await embeds("embed")).slice(5).map((e) => e.origins)).toEqual([["https://ok.example.org"]]);
  });

  it("reach visitors only for the sites the public page names", async () => {
    await boris.patch("/api/admin/plugins/embed", {
      values: { allowedSites: "https://grafana.example.org https://secret.example.org https://grafana.example" },
    });
    const pageId = await boris.createPage(await boris.personalWorkspace(), "Status");
    const data = JSON.stringify({ kind: "frame", url: "https://GRAFANA.example.org:443/d/1" });
    app.db
      .update(pages)
      .set({ contentJson: { type: "doc", content: [{ type: "plugin_embed__embed", attrs: { data } }] } })
      .where(eq(pages.id, pageId))
      .run();
    const { token } = (await boris.put(`/api/pages/${pageId}/public-link`, {})).json().link;
    const visitor = new Client(app);
    const list = await visitor.get("/api/plugins");
    expect(list.json().plugins.find((p: { id: string }) => p.id === "embed")).toMatchObject({ enabled: true, embeds: [] });
    const published = async () => (await visitor.get(`/api/public/${token}/pages/${pageId}`)).json().page.embeds;
    expect(await published()).toEqual([{ id: "site", name: "grafana.example.org", match: ["grafana.example.org"], origins: ["https://grafana.example.org"] }]);
    await boris.patch("/api/admin/plugins/embed", { enabled: false });
    expect(await published()).toEqual([]);
  });
});

describe("a block of a plugin that isn't there", () => {
  it("keeps all it holds when the server writes, copies or restores the page", async () => {
    const block = {
      type: "plugin_gone__board",
      attrs: { data: '{"text":"mine"}', size: 3, deep: { list: [1, { x: "y" }] } },
      content: [{ type: "paragraph", content: [{ type: "text", text: "inside", marks: [{ type: "bold" }] }] }],
    };
    const text = (words: string) => ({ type: "paragraph", content: [{ type: "text", text: words }] });
    const workspaceId = await boris.personalWorkspace();
    const made = await boris.post("/api/pages", { workspaceId, title: "Board", content: { type: "doc", content: [text("First"), block] } });
    const id = made.json().page.id as string;
    const content = async (page: string) => (await boris.get(`/api/pages/${page}/content`)).json().content.content;
    expect(await content(id)).toEqual([text("First"), block]);

    await boris.post(`/api/pages/${id}/content`, { markdown: "Added" });
    await boris.createPage(workspaceId, "Child", id);
    const after = await content(id);
    expect(after[1]).toEqual(block);
    expect(after.length).toBeGreaterThan(2);
    const copy = (await boris.post(`/api/pages/${id}/duplicate`)).json().page.id as string;
    expect((await content(copy))[1]).toEqual(block);

    await boris.put(`/api/pages/${id}/content`, { markdown: "Replaced" });
    const version = (await boris.get(`/api/pages/${id}/history`)).json().versions[0].id as string;
    expect((await boris.post(`/api/pages/${id}/history/${version}/restore`)).statusCode).toBe(200);
    expect((await content(id))[1]).toEqual(block);

    await boris.patch(`/api/pages/${id}`, { template: true });
    const fromTemplate = await boris.post("/api/pages", { workspaceId, title: "New", templateId: id });
    expect((await content(fromTemplate.json().page.id))[1]).toEqual(block);
  });
});

describe("plugin column types", () => {
  it("adds columns whose cells keep a text, only while the plugin is on", async () => {
    const ws = await boris.personalWorkspace();
    const db = (await boris.post("/api/databases", { workspaceId: ws, parentId: null, title: "Films" })).json().database.id;
    const stars = { name: "Note", type: "plugin", config: { plugin: { id: "rating", type: "stars" } } };
    expect((await boris.post(`/api/databases/${db}/properties`, stars)).statusCode).toBe(400);
    await boris.patch("/api/admin/plugins/rating", { enabled: true });
    const types = (await boris.get("/api/plugins")).json().plugins.find((p: { id: string }) => p.id === "rating").propertyTypes;
    expect(types).toEqual([{ id: "stars", name: "Note", description: "D'une à cinq étoiles", icon: "⭐" }]);
    expect((await boris.post(`/api/databases/${db}/properties`, { ...stars, config: { plugin: { id: "rating", type: "nope" } } })).statusCode).toBe(400);
    const prop = (await boris.post(`/api/databases/${db}/properties`, stars)).json().property;
    expect(prop).toMatchObject({ type: "plugin", config: { plugin: { id: "rating", type: "stars" } } });

    const row = (await boris.post(`/api/databases/${db}/rows`, { title: "Alien", values: { [prop.id]: "5" } })).json().row;
    expect(row.values[prop.id]).toBe("5");
    expect((await boris.patch(`/api/databases/${db}/rows/${row.id}`, { values: { [prop.id]: 4 } })).statusCode).toBe(400);
    // Its type stays, and it filters and sorts as a text.
    await boris.patch(`/api/databases/${db}/properties/${prop.id}`, { config: { plugin: { id: "embed", type: "x" } } });
    expect((await boris.get(`/api/databases/${db}`)).json().database.properties.find((p: { id: string }) => p.id === prop.id).config.plugin).toEqual({
      id: "rating",
      type: "stars",
    });
    expect((await boris.patch(`/api/databases/${db}/properties/${prop.id}`, { type: "text" })).statusCode).toBe(400);
    const q = (await boris.post(`/api/databases/${db}/query`, { filter: { propertyId: prop.id, operator: "is", value: "5" } })).json();
    expect(q.rows.map((r: { title: string }) => r.title)).toEqual(["Alien"]);
  });
});
