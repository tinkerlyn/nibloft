import { randomUUID } from "node:crypto";
import type { ServerResponse } from "node:http";
import { webLinkAddress, WEB_LINKS_MAX, type WebLink, type WebLinks } from "@nibloft/shared";
import { eq } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { externalLinks } from "../src/db/schema.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { bearer } from "./mobile-session-helpers.js";

/** Web links in the section "Links" of an item (web-links.ts). */

vi.setConfig({ testTimeout: 30_000, hookTimeout: 30_000 });

/** The internet: what each address answers, and where it leads to first, if that is elsewhere. Every request the server makes is noted. */
const web = vi.hoisted(() => ({
  asked: [] as { url: string; allowPrivate?: boolean }[],
  answer: (_url: string): unknown => null,
  leads: (url: string) => url,
}));
vi.mock("../src/net.js", async (original) => ({
  ...(await original<typeof import("../src/net.js")>()),
  outboundRequest: async (to: URL | string, options: { allowPrivate?: boolean }) => {
    const url = String(to);
    web.asked.push({ url, allowPrivate: options.allowPrivate });
    const html = await web.answer(url);
    if (typeof html !== "string") throw new Error("unreachable");
    return { ok: true, status: 200, url: new URL(web.leads(url)), headers: { "content-type": "text/html" }, body: Buffer.from(html) };
  },
}));

let app: FastifyInstance;
let boris: Client;
/** Has nothing of the space. */
let eve: Client;
/** Guests with one item and nothing else of its database or space. */
let editor: Client;
let viewer: Client;
let space: string;
let database: string;
let item: string;
let other: string;

const ok = <T = any>(res: LightMyRequestResponse): T => {
  expect(res.statusCode, res.body).toBe(200);
  return res.json();
};
const at = (page: string, id = "") => `/api/pages/${page}/web-links${id && `/${id}`}`;
/** A host of its own for each: what was read of an address is kept for an hour. */
const fresh = (path = "/") => `https://${randomUUID()}.example${path}`;
const add = async (page: string, url: string, by = boris) => ok<{ link: WebLink }>(await by.post(at(page), { url })).link;
const list = async (page: string, by = boris) => ok<WebLinks>(await by.get(at(page)));
const titles = async (page: string, by = boris) => (await list(page, by)).links.map(({ title }) => title);
const beside = async (row: string, by = boris) => ok(await by.get(`/api/databases/${database}/rows/${row}`)).webLinks as WebLink[] | undefined;
const row = async (title: string) => ok(await boris.post(`/api/databases/${database}/rows`, { title })).row.id as string;
const share = async (page: string, who: Client, role: string) => ok(await boris.put(`/api/pages/${page}/shares`, { userId: await who.id(), role }));
const stored = (page: string) => app.db.select().from(externalLinks).where(eq(externalLinks.pageId, page)).all();
const looked = (id: string) => vi.waitFor(() => expect(app.db.select().from(externalLinks).where(eq(externalLinks.id, id)).get()!.checkedAt).toBeTruthy());

beforeAll(async () => {
  app = await makeApp(undefined, { RATE_LIMIT: "false" });
  boris = await setupAdmin(app);
  space = await boris.personalWorkspace();
  const person = async (name: string, guest = true) => {
    const made = await inviteUser(app, boris, { name, email: `${name.toLowerCase()}@example.test`, password: `${name}-passphrase`, locale: "en" });
    if (guest) app.db.$client.prepare("UPDATE users SET role = 'guest' WHERE id = ?").run(await made.id());
    return made;
  };
  [eve, editor, viewer] = [await person("Eve", false), await person("Edda"), await person("Vera")];
  database = ok(await boris.post("/api/databases", { workspaceId: space, title: "Items" })).database.id;
});
beforeEach(async () => {
  web.asked = [];
  web.answer = () => null;
  web.leads = (url) => url;
  item = await row("Item");
  other = await row("Other item");
  await share(item, editor, "editor");
  await share(item, viewer, "viewer");
});
afterAll(() => app.close());

describe("one address", () => {
  const same = (...urls: string[]) => new Set(urls.map((url) => webLinkAddress(new URL(url)))).size === 1;

  it("is the same with capitals in the host, the usual port, slashes at the end, an empty query or fragment, and a password", () => {
    expect(
      same(
        "https://example.com/a/b",
        "HTTPS://EXAMPLE.com:443/a/b/",
        "https://example.com/a/b//",
        "https://example.com/a/b?",
        "https://example.com/a/b/#",
        "https://me:pw@example.com/a/b",
      ),
    ).toBe(true);
    expect(same("https://example.com", "https://example.com/")).toBe(true);
    expect(webLinkAddress(new URL("https://me:secret@example.com/a/"))).toBe("https://example.com/a");
  });

  it.each([
    ["http and https", "http://example.com/a"],
    ["www", "https://www.example.com/a"],
    ["a port of its own", "https://example.com:8443/a"],
    ["the case of the path", "https://example.com/A"],
    ["a query", "https://example.com/a?page=2"],
    ["a place on the page", "https://example.com/a#comment-7"],
  ])("is another with %s", (_, url) => expect(same("https://example.com/a", url)).toBe(false));

  it("can be added once to a page, and to any other page", async () => {
    await add(item, "https://Example.com/pulls/41/");
    for (const url of ["https://example.com/pulls/41", "https://EXAMPLE.COM:443/pulls/41//"]) {
      const again = await boris.post(at(item), { url });
      expect([again.statusCode, again.json().error]).toEqual([409, "link_exists"]);
    }
    await add(item, "https://example.com/pulls/42");
    await add(other, "https://example.com/pulls/41");
    expect((await list(item)).links.map(({ url }) => url)).toEqual(["https://example.com/pulls/41/", "https://example.com/pulls/42"]);
    // How a provider will find it.
    const found = app.db.select().from(externalLinks).where(eq(externalLinks.address, "https://example.com/pulls/41")).all();
    expect(found.map(({ pageId }) => pageId).sort()).toEqual([item, other].sort());
    expect(found[0]).toMatchObject({ provider: null, kind: null, state: null, data: null });
  });
});

describe("adding", () => {
  it("answers before the site does, and the title comes when it is there", async () => {
    let give = (_: string) => {};
    web.answer = () => new Promise((resolve) => (give = resolve));
    const url = fresh("/pulls/41");
    const link = await add(item, url);
    expect(link).toEqual({ id: expect.any(String), url, title: null });
    expect(await beside(item)).toEqual([link]);
    give("<title>Fix the login</title>");
    await looked(link.id);
    expect(await titles(item)).toEqual(["Fix the login"]);
    expect(await beside(item)).toEqual([{ ...link, title: "Fix the login" }]);
  });

  it("works when the site gives no title, or nothing at all", async () => {
    web.answer = (url) => (url.includes("empty") ? "<p>Hello</p>" : null);
    for (const path of ["/empty", "/down"]) await looked((await add(item, fresh(path))).id);
    expect(await titles(item)).toEqual([null, null]);
  });

  it("reads each new address once, as a link's preview does, and nothing when the page is opened", async () => {
    web.answer = () => "<title>Title</title>";
    const url = fresh();
    await looked((await add(item, url)).id);
    expect(web.asked).toEqual([{ url, allowPrivate: false }]);
    await list(item);
    await beside(item);
    ok(await boris.get(`/api/pages/${item}`));
    ok(await boris.get(`/api/databases/${database}`));
    expect((await boris.post(at(item), { url })).statusCode).toBe(409);
    expect((await eve.post(at(item), { url: fresh() })).statusCode).toBe(404);
    // Nibloft itself has nothing to say to somebody without a session.
    await add(item, `${app.config.appUrl}/page/${other}`);
    await new Promise((done) => setTimeout(done, 50));
    expect(web.asked).toHaveLength(1);
  });

  it("leaves a name and password out, of what is stored and of what is asked", async () => {
    web.answer = () => "<title>Plan</title>";
    const url = fresh("/plan");
    const link = await add(item, url.replace("//", "//me:pa55@"));
    expect(link.url).toBe(url);
    await looked(link.id);
    expect(web.asked.map((one) => one.url)).toEqual([url]);
  });

  it("takes of a title what can be seen", async () => {
    web.answer = (url) => `<title>${url.includes("blank") ? "&#x200B;&#x202E;" : "A&#0;B&#x202E;gnp.exe &#xD800;👨‍👩‍👧"}</title>`;
    for (const path of ["/a", "/blank"]) await looked((await add(item, fresh(path))).id);
    expect(await titles(item)).toEqual(["A Bgnp.exe 👨‍👩‍👧", null]);
    const [{ id }] = (await list(item)).links as [WebLink];
    for (const blank of ["\u200b\u202e", "\u3164", "\0"]) {
      expect(ok(await boris.patch(at(item, id), { title: "A\u202ename" })).link.title).toBe("Aname");
      expect(ok(await boris.patch(at(item, id), { title: blank })).link.title).toBe("A Bgnp.exe 👨‍👩‍👧");
    }
  });

  it("doesn't take the name of the site that an address leads to for a title", async () => {
    web.leads = () => "https://www.login.example/?next=plan";
    web.answer = (url) => (url.includes("blank") ? "<p>Sign in</p>" : "<title>Sign in</title>");
    for (const path of ["/blank", "/named"]) await looked((await add(item, fresh(path))).id);
    expect(await titles(item)).toEqual([null, "Sign in"]);
  });

  it("keeps the link when its title can't be stored", async () => {
    const lost: unknown[] = [];
    const note = (reason: unknown) => void lost.push(reason);
    process.on("unhandledRejection", note);
    const tried = vi.fn(() => 0);
    app.db.$client.function("tried", tried);
    app.db.$client.exec(`CREATE TEMP TRIGGER no_title BEFORE UPDATE ON main.external_links
      WHEN tried() = 0 BEGIN SELECT RAISE(ABORT, 'full'); END`);
    try {
      await add(item, fresh());
      await vi.waitFor(() => expect(tried).toHaveBeenCalled());
      await new Promise((done) => setTimeout(done, 50));
      expect([lost, await titles(item)]).toEqual([[], [null]]);
    } finally {
      app.db.$client.exec("DROP TRIGGER temp.no_title");
      process.off("unhandledRejection", note);
    }
  });

  it("stops at sixty a minute for each person", async () => {
    const busy = await inviteUser(app, boris, { name: "Busy", email: "busy@example.test", password: "busy-long-passphrase" });
    await share(item, busy, "editor");
    const url = fresh();
    await add(item, url, busy);
    for (let i = 1; i < 60; i++) expect((await busy.post(at(item), { url })).statusCode).toBe(409);
    expect((await busy.post(at(item), { url })).statusCode).toBe(429);
    expect((await boris.post(at(item), { url })).statusCode).toBe(409);
  });

  it.each([
    "javascript:alert(1)",
    "mailto:a@example.com",
    "file:///etc/passwd",
    "ftp://example.com/a",
    "//example.com",
    "example",
    "",
    7,
    `https://example.com/${"a".repeat(2000)}`,
    `https://example.com/${"é".repeat(1000)}`,
  ])("refuses what is no address on the web: %s", async (url) => {
    expect((await boris.post(at(item), { url })).statusCode).toBe(400);
    expect(stored(item)).toEqual([]);
    expect(web.asked).toEqual([]);
  });

  it("stops at a hundred", async () => {
    const links = Array.from({ length: WEB_LINKS_MAX }, (_, i) => ({
      id: randomUUID(),
      pageId: item,
      url: `https://example.com/${i}`,
      address: `https://example.com/${i}`,
    }));
    app.db.insert(externalLinks).values(links).run();
    const full = await boris.post(at(item), { url: fresh() });
    expect([full.statusCode, full.json().error]).toEqual([409, "too_many_links"]);
  });
});

describe("changing", () => {
  it("renames a link, and brings the site's title back with an empty name", async () => {
    let give = (_: string) => {};
    web.answer = () => new Promise((resolve) => (give = resolve));
    const { id } = await add(item, fresh());
    expect(ok(await boris.patch(at(item, id), { title: "  Ours  " })).link.title).toBe("Ours");
    // The title that comes later doesn't replace the name.
    give("<title>Theirs</title>");
    await looked(id);
    expect(await titles(item)).toEqual(["Ours"]);
    expect(ok(await boris.patch(at(item, id), { title: " " })).link.title).toBe("Theirs");
    for (const title of [undefined, null, 7, "x".repeat(301)]) expect((await boris.patch(at(item, id), { title })).statusCode).toBe(400);
  });

  it("removes a link, which can then be added again", async () => {
    const url = fresh();
    const { id } = await add(item, url);
    ok(await boris.delete(at(item, id)));
    expect([await list(item), await beside(item)]).toEqual([{ links: [], canEdit: true }, undefined]);
    for (const res of [await boris.delete(at(item, id)), await boris.patch(at(item, id), { title: "x" })]) expect(res.statusCode).toBe(404);
    await add(item, url);
  });

  it("isn't possible through another page, nor on a locked one", async () => {
    const { id } = await add(item, fresh());
    expect((await boris.patch(at(other, id), { title: "x" })).statusCode).toBe(404);
    expect((await boris.delete(at(other, id))).statusCode).toBe(404);
    ok(await boris.patch(`/api/pages/${item}`, { locked: true }));
    expect((await list(item)).canEdit).toBe(false);
    for (const res of [await boris.post(at(item), { url: fresh() }), await boris.patch(at(item, id), { title: "x" }), await boris.delete(at(item, id))])
      expect(res.statusCode).toBe(423);
    expect(stored(item)).toHaveLength(1);
  });
});

describe("access", () => {
  const SECRET = "https://secret.example/plan";
  const tryAll = async (who: Client, page: string, id: string, headers?: Record<string, string>) =>
    [
      await who.request("GET", at(page), undefined, headers),
      await who.request("POST", at(page), { url: "https://example.com/new" }, headers),
      await who.request("PATCH", at(page, id), { title: "Taken" }, headers),
      await who.request("DELETE", at(page, id), undefined, headers),
    ].map(({ statusCode, body }) => [statusCode, body] as const);
  const statuses = (answers: (readonly [number, string])[]) => answers.map(([status]) => status);
  const token = async (workspaceIds: string[], readOnly = false) =>
    bearer(ok(await boris.post("/api/tokens", { name: "Helper", workspaceIds, readOnly, expiresInDays: null })).token);

  it("answers somebody without the page as if it didn't exist, and lets who reads it read only", async () => {
    const { id } = await add(item, SECRET);
    const real = await tryAll(eve, item, id);
    expect(statuses(real)).toEqual([404, 404, 404, 404]);
    expect(real).toEqual(await tryAll(eve, randomUUID(), id));
    expect((await eve.get(`/api/databases/${database}/rows/${item}`)).statusCode).toBe(404);
    const hidden = await add(other, SECRET);
    for (const guest of [editor, viewer]) expect(statuses(await tryAll(guest, other, hidden.id))).toEqual([404, 404, 404, 404]);
    expect(statuses(await tryAll(viewer, item, id))).toEqual([200, 404, 404, 404]);
    expect(await list(item, viewer)).toMatchObject({ canEdit: false, links: [{ id, url: SECRET }] });
    expect(await beside(item, viewer)).toMatchObject([{ id }]);
    expect(statuses(await tryAll(new Client(app), item, id))).toEqual([401, 401, 401, 401]);
  });

  it("lets a guest with this one item change its links, though the database isn't there for them", async () => {
    expect((await editor.get(`/api/databases/${database}`)).statusCode).toBe(404);
    const { id } = await add(item, fresh(), editor);
    ok(await editor.patch(at(item, id), { title: "Theirs" }));
    expect(await titles(item)).toEqual(["Theirs"]);
    ok(await editor.delete(at(item, id)));
  });

  it("keeps a token to its spaces and to reading", async () => {
    const { id } = await add(item, SECRET);
    const elsewhere = ok(await boris.post("/api/workspaces", { name: "Elsewhere" })).workspace.id as string;
    const anyone = new Client(app);
    const limited = await token([elsewhere]);
    const own = await token([space]);
    const made = ok(await anyone.request("POST", at(other), { url: fresh() }, own)).link.id;
    ok(await anyone.request("PATCH", at(other, made), { title: "Mine" }, own));
    ok(await anyone.request("DELETE", at(other, made), undefined, own));
    // In the list of what its person's tokens did.
    const done = ok(await boris.get("/api/tokens/activity")).activity as { action: string; pageId: string }[];
    expect(done.slice(0, 3)).toMatchObject(Array(3).fill({ action: "page.update", pageId: other }));
    const refused = await tryAll(anyone, item, id, limited);
    expect(statuses(refused)).toEqual([404, 404, 404, 404]);
    expect(refused).toEqual(await tryAll(anyone, randomUUID(), id, limited));
    expect((await anyone.request("GET", `/api/databases/${database}/rows/${item}`, undefined, limited)).statusCode).toBe(404);
    expect(statuses(await tryAll(anyone, item, id, await token([space], true)))).toEqual([200, 403, 403, 403]);
    expect(statuses(await tryAll(anyone, item, id, await token([space])))).toEqual([200, 200, 200, 200]);
  });

  it("isn't told to a visitor of a public page", async () => {
    const { id } = await add(item, SECRET);
    ok(await boris.patch(at(item, id), { title: "Secret plan" }));
    for (const page of [item, database]) {
      const { link } = ok(await boris.put(`/api/pages/${page}/public-link`, {}));
      const visitor = new Client(app);
      const answers = [
        await visitor.get(`/api/public/${link.token}`),
        await visitor.get(`/api/public/${link.token}/pages/${item}`),
        await visitor.get(`/api/public/${link.token}/databases/${database}`),
      ];
      expect(answers[1]!.json().page.title).toBe("Item");
      for (const { body } of answers) expect(body).not.toMatch(/secret|webLinks/i);
      expect((await visitor.get(`/api/public/${link.token}/pages/${item}/web-links`)).statusCode).toBe(404);
    }
  });

  it("isn't told by any tool of the MCP server", async () => {
    await add(item, SECRET);
    const headers = { ...(await token([space])), accept: "application/json, text/event-stream" };
    const call = (name: string, args: object) =>
      new Client(app).post("/mcp", { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } }, headers);
    for (const res of [
      await call("read_page", { pageId: item }),
      await call("query_database", { databaseId: database }),
      await call("get_database", { databaseId: database }),
    ]) {
      expect(res.statusCode, res.body).toBe(200);
      expect(res.body).toContain("Item");
      expect(res.body).not.toMatch(/secret\.example|isError":true/);
    }
  });
});

describe("the page they are on", () => {
  it("leaves them behind in every copy", async () => {
    await add(item, "https://example.com/pulls/41");
    const copies = [
      ok(await boris.post(`/api/databases/${database}/rows/${item}/duplicate`, {})).row.id as string,
      ok(await boris.post(`/api/pages/${database}/duplicate`, {})).page.id as string,
    ];
    expect(copies[0]).not.toBe(item);
    expect(
      app.db
        .select()
        .from(externalLinks)
        .where(eq(externalLinks.address, "https://example.com/pulls/41"))
        .all()
        .filter(({ pageId }) => pageId !== item && copies.includes(pageId)),
    ).toEqual([]);
    const { n } = app.db.$client
      .prepare("SELECT count(*) AS n FROM external_links l JOIN pages p ON p.id = l.page_id WHERE p.title = 'Item' AND l.page_id <> ? AND p.parent_id <> ?")
      .get(item, database) as { n: number };
    expect(n).toBe(0);
    const zip = await boris.get(`/api/pages/${item}/export`);
    expect(zip.statusCode).toBe(200);
    expect(zip.rawPayload.includes("pulls/41")).toBe(false);
  });

  it("keeps them in the trash, gives them back with it, and takes them along for good", async () => {
    const { id } = await add(item, fresh());
    ok(await boris.delete(`/api/pages/${item}`));
    expect((await boris.get(at(item))).statusCode).toBe(404);
    expect(stored(item)).toHaveLength(1);
    ok(await boris.post(`/api/pages/${item}/restore`, {}));
    expect((await list(item)).links).toMatchObject([{ id }]);
    ok(await boris.delete(`/api/pages/${item}`));
    ok(await boris.delete(`/api/pages/${item}/permanent`));
    expect(stored(item)).toEqual([]);
  });
});

it("tells the open pages of its readers, and nobody else, of each change that shows", async () => {
  const tab = async (who: Client) => {
    const got: { type: string }[] = [];
    app.liveEvents.connect(await who.id(), {
      write: (chunk: string) => void got.push(JSON.parse(chunk.replace(/^data: /, ""))),
      end() {},
    } as unknown as ServerResponse);
    return () => {
      app.liveEvents.flush();
      return got.splice(0).filter(({ type }) => type === "web-links");
    };
  };
  app.liveEvents.flush();
  const [reader, stranger] = [await tab(viewer), await tab(eve)];
  const told = [{ type: "web-links", pageId: item }];
  let give = (_: string) => {};
  web.answer = () => new Promise((resolve) => (give = resolve));
  const { id } = await add(item, fresh());
  expect(reader()).toEqual(told);
  give("<title>There it is</title>");
  await looked(id);
  expect(reader()).toEqual(told);
  ok(await boris.patch(at(item, id), { title: "Ours" }));
  expect(reader()).toEqual(told);
  ok(await boris.patch(at(item, id), { title: "Ours" }));
  expect(reader()).toEqual([]);
  ok(await boris.delete(at(item, id)));
  expect(reader()).toEqual(told);
  await add(other, fresh());
  expect(reader()).toEqual([]);
  expect(stranger()).toEqual([]);
  // So many pages at once are a space deleted or the like: nobody is told of each.
  const write = app.db.$client.prepare(
    "INSERT INTO external_links (id, page_id, url, address, created_at) SELECT lower(hex(randomblob(16))), id, 'https://a.example/b', ?, 0 FROM pages WHERE id = ? OR id IN (SELECT id FROM pages WHERE id <> ? LIMIT ?)",
  );
  for (let i = 0; i < 101; i++) await row(`Row ${i}`);
  app.liveEvents.flush();
  reader();
  write.run("few", item, item, 99);
  expect(reader()).toEqual(expect.arrayContaining(told));
  write.run("many", item, item, 100);
  expect(reader()).toEqual([]);
});
