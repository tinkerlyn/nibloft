// A link in a text to an item with a key shows its key, title and status. The text holds the item's id alone: the rest is
// looked up for each reader, with their rights.
import { randomUUID } from "node:crypto";
import { fromBuffer } from "yauzl";
import type { DatabaseProperty, KeyedItem, LinkedPages, ProseMirrorNode } from "@nibloft/shared";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writeContent } from "../src/collab.js";
import { recordSnapshot } from "../src/history.js";
import { itemMarks } from "../src/item-links.js";
import { Client, inviteUser, makeApp, setupAdmin, usePartialDatabases } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";
import { body, line, text } from "./stored-links.js";

let app: FastifyInstance;
let boris: Client;
let alice: Client;
let team: string;
/** In the team, which Alice reads, and in a space that she knows nothing of. */
let open: Tracker;
let hidden: Tracker;
let item: string;
let secret: string;
let page: string;

const GONE = "00000000-0000-4000-8000-000000000000";
const ok = <T = any>(res: LightMyRequestResponse, status = 200): T => {
  expect(res.statusCode, res.body).toBe(status);
  return res.headers["content-type"]?.toString().includes("json") ? res.json() : (res.body as T);
};
/** The files of a zip, by their paths. */
const unzip = (bytes: Buffer) =>
  new Promise<Record<string, string>>((resolve, reject) => {
    const files: Record<string, string> = {};
    fromBuffer(bytes, { lazyEntries: true }, (error, zip) => {
      if (error) return reject(error);
      zip.on("entry", (entry) =>
        zip.openReadStream(entry, (error, stream) => {
          if (error) return reject(error);
          const chunks: Buffer[] = [];
          stream.on("data", (chunk: Buffer) => chunks.push(chunk));
          stream.on("end", () => {
            files[entry.fileName] = Buffer.concat(chunks).toString();
            zip.readEntry();
          });
        }),
      );
      zip.on("end", () => resolve(files));
      zip.readEntry();
    });
  });
const link = (pageId: string): ProseMirrorNode => ({ type: "pageLink", attrs: { pageId } });
type Tracker = Awaited<ReturnType<typeof tracker>>;

/** A database with a status column and keys by project. */
async function tracker(workspaceId: string, prefixes: string[]) {
  const database = async (title: string) => ok(await boris.post("/api/databases", { workspaceId, parentId: null, title })).database.id as string;
  const [items, projects] = [await database("Items"), await database("Projects")];
  const column = async (id: string, name: string, type: string, config = {}) =>
    ok(await boris.post(`/api/databases/${id}/properties`, { name, type, config })).property as DatabaseProperty;
  const add = async (id: string, title: string, values = {}) => ok(await boris.post(`/api/databases/${id}/rows`, { title, values })).row.id as string;
  const key = (await column(projects, "Key", "text")).id;
  const ref = (await column(items, "ID", "unique_id", { prefix: "TASK" })).id;
  const project = (await column(items, "Project", "relation", { databaseId: projects })).id;
  const status = await column(items, "State", "status");
  const ids: string[] = [];
  for (const prefix of prefixes) ids.push(await add(projects, `Project ${prefix}`, { [key]: prefix }));
  ok(await boris.put(`/api/databases/${items}/properties/${project}/meaning`, { single: true }));
  ok(await boris.put(`/api/databases/${items}/properties/${ref}/meaning`, { numberBy: { relationPropertyId: project, keyPropertyId: key } }));
  return {
    items,
    projects: ids,
    ref,
    project,
    status: status.id,
    options: status.config.options!,
    add: (title: string, of = ids[0]!, state = status.config.options![0]!.id) => add(items, title, { [project]: [of], [status.id]: state }),
    write: async (row: string, change: object) => ok(await boris.patch(`/api/databases/${items}/rows/${row}`, change)),
  };
}

beforeEach(async () => {
  app = await makeApp();
  boris = await setupAdmin(app);
  alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "alice-password" });
  team = ok(await boris.post("/api/workspaces", { name: "Team" })).workspace.id;
  ok(await boris.put(`/api/workspaces/${team}/members`, { userId: await alice.id(), role: "editor" }));
  open = await tracker(team, ["WEB", "APP"]);
  hidden = await tracker(await boris.personalWorkspace(), ["ACME"]);
  item = await open.add("Fix login");
  secret = await hidden.add("Takeover");
  // Told apart from the open one by its colour and name too.
  ok(
    await boris.patch(`/api/databases/${hidden.items}/properties/${hidden.status}`, {
      config: { options: hidden.options.map((option, i) => (i ? option : { ...option, name: "Clandestine" })) },
    }),
  );
  page = await boris.createPage(team, "Agenda");
});
afterEach(() => app.close());

const links = async (who: Client, query = "") => ok<LinkedPages>(await who.get(`/api/pages/${page}/links${query}`));
const byKeys = async (who: Client, ...keys: string[]) =>
  ok<{ items: KeyedItem[] }>(await who.get(`/api/items/by-keys?keys=${keys.map(encodeURIComponent).join()}`)).items;
const markdown = async (who: Client, id = page) => ok(await who.get(`/api/pages/${id}/content`)).markdown as string;
const stored = async (id = page) => ok(await boris.get(`/api/pages/${id}/content`)).content as ProseMirrorNode;
const write = (...content: ProseMirrorNode[]) => writeContent(app.collab, app.db, page, body(...content));

describe("what a link to an item shows", () => {
  it("follows the title, the key and the status of the item", async () => {
    await write(line(text("See "), link(item)));
    const [first, second] = open.options;
    expect((await links(alice)).items).toEqual({ [item]: { key: "WEB-1", status: first } });
    await open.write(item, { title: "Fix sign-in", values: { [open.status]: second!.id } });
    const changed = await links(alice);
    expect([changed.pages[0]!.title, changed.items]).toEqual(["Fix sign-in", { [item]: { key: "WEB-1", status: second } }]);
    await open.write(item, { values: { [open.project]: [open.projects[1]] } });
    expect((await links(alice)).items[item]!.key).toBe("APP-1");
    expect(await markdown(alice)).toContain("[APP-1 Fix sign-in](");
    await open.write(item, { values: { [open.status]: null } });
    expect((await links(alice)).items).toEqual({ [item]: { key: "APP-1" } });
    // Nothing of it was written into the text.
    expect(await app.db.$client.prepare("SELECT content_json FROM pages WHERE id = ?").pluck().get(page)).toBe(
      JSON.stringify(body(line(text("See "), link(item)))),
    );
  });

  it("is what page links show for a row without a key, and without a status column", async () => {
    const plain = ok(await boris.post("/api/databases", { workspaceId: team, parentId: null, title: "Plain" })).database.id as string;
    const row = ok(await boris.post(`/api/databases/${plain}/rows`, { title: "A row" })).row.id as string;
    const bare = await open.add("No project", open.projects[0]);
    await open.write(bare, { values: { [open.project]: [] } });
    const other = await boris.createPage(team, "A page");
    await write(line(link(row), link(bare), link(other)));
    const { pages, items } = await links(alice);
    expect(pages.map(({ id }) => id).sort()).toEqual([row, bare, other].sort());
    // The one that left its project keeps the key it had; a bare number is none.
    expect(Object.keys(items)).toEqual([bare]);
    ok(await boris.post(`/api/databases/${plain}/properties`, { name: "No", type: "unique_id" }));
    expect(Object.keys((await links(alice)).items)).toEqual([bare]);
    const prefixed = ok(await boris.get(`/api/databases/${plain}/properties`)).properties.find(
      ({ type }: DatabaseProperty) => type === "unique_id",
    ) as DatabaseProperty;
    ok(await boris.patch(`/api/databases/${plain}/properties/${prefixed.id}`, { config: { prefix: "ROW" } }));
    expect((await links(alice)).items[row]).toEqual({ key: "ROW-1" });
  });

  it("comes for links written since, by their ids, for those the reader may see", async () => {
    const { pages, unavailable, items } = await links(alice, `?ids=${[item, secret, GONE].join()}`);
    expect(pages.map(({ id }) => id)).toEqual([item]);
    expect(unavailable).toEqual([secret, GONE]);
    expect(Object.keys(items)).toEqual([item]);
    ok(await alice.get(`/api/pages/${page}/links?ids=${Array.from({ length: 51 }, () => randomUUID()).join()}`), 400);
  });
});

describe("keys written in a text", () => {
  it("name the item that has them, or had them, and nothing where there are several", async () => {
    expect(await byKeys(alice, "WEB-1", "web-1", "WEB-99", "hello")).toEqual(
      ["WEB-1", "web-1"].map((asked) => ({
        asked,
        page: expect.objectContaining({ id: item, title: "Fix login" }),
        item: { key: "WEB-1", status: open.options[0] },
      })),
    );
    await open.write(item, { values: { [open.project]: [open.projects[1]] } });
    expect((await byKeys(alice, "WEB-1")).map((found) => [found.page.id, found.item?.key])).toEqual([[item, "APP-1"]]);
    const twin = await tracker(team, ["APP"]);
    const same = await twin.add("The same key");
    expect(await byKeys(alice, "APP-1")).toEqual([]);
    // One has it now, the other had it.
    await twin.write(same, { values: { [twin.project]: [] } });
    expect((await byKeys(alice, "APP-1")).length).toBeLessThanOrEqual(1);
  });

  it("find the same together as one by one, in databases read as a whole and in part", async () => {
    // A column that counts all its rows together, with a prefix.
    const bugs = ok(await boris.post("/api/databases", { workspaceId: await boris.personalWorkspace(), parentId: null, title: "Bugs" })).database.id;
    ok(await boris.post(`/api/databases/${bugs}/properties`, { name: "No", type: "unique_id", config: { prefix: "BUG" } }));
    const rows: string[] = [];
    for (const title of ["One", "Two", "Three"]) rows.push(ok(await boris.post(`/api/databases/${bugs}/rows`, { title })).row.id);
    for (const id of [rows[0]!, rows[2]!, secret]) ok(await boris.put(`/api/pages/${id}/shares`, { userId: await alice.id(), role: "viewer" }));
    const keys = ["BUG-3", "WEB-1", "ACME-9", "BUG-2", "ACME-1", "BUG-1", "web-1", "TASK-1"];
    const together = await byKeys(alice, ...keys);
    expect(together.map(({ asked }) => asked)).toEqual(["BUG-3", "WEB-1", "ACME-1", "BUG-1", "web-1"]);
    const alone = [];
    for (const key of keys) alone.push(...(await byKeys(alice, key)));
    expect(together).toEqual(alone);
  });

  it("may be asked for 120 times a minute by each account", async () => {
    const ask = (who: Client) => who.get("/api/items/by-keys?keys=WEB-1");
    for (const res of await Promise.all(Array.from({ length: 120 }, () => ask(alice)))) expect(res.statusCode).toBe(200);
    const refused = await ask(alice);
    expect([refused.statusCode, refused.json().error]).toEqual([429, "too_many_requests"]);
    expect((await ask(boris)).statusCode).toBe(200);
  });

  it("say nothing of an item somebody can't read", async () => {
    const [unreadable, unknown] = [await alice.get("/api/items/by-keys?keys=ACME-1"), await alice.get("/api/items/by-keys?keys=ACME-9")];
    expect([unreadable.statusCode, unreadable.body]).toEqual([200, unknown.body]);
    expect(unknown.json()).toEqual({ items: [] });
    expect((await byKeys(boris, "ACME-1"))[0]!.page.id).toBe(secret);
    ok(await new Client(app).get("/api/items/by-keys?keys=WEB-1"), 401);
    ok(await boris.get(`/api/items/by-keys?keys=${Array.from({ length: 51 }, (_, i) => `WEB-${i + 1}`).join()}`), 400);
  });
});

describe("the key, title and status of an item somebody can't read", () => {
  it("are in no answer that shows the text, which is that of an item that is gone", async () => {
    const reminder = {
      type: "dateMention",
      attrs: { id: "due", date: "2030-01-10", remindAt: "2030-01-10T12:00:00.000Z", remindUser: await alice.id(), reminder: 0 },
    };
    const person = { type: "userMention", attrs: { id: "mention-1", userId: await alice.id(), name: "Alice" } };
    const target = (id: string) => [
      line(text("Today "), link(item), text(" and "), link(id), person),
      {
        type: "taskList",
        content: [{ type: "taskItem", attrs: { blockId: "task-1", checked: false }, content: [line(text("Do "), link(item), link(id), reminder)] }],
      },
    ];
    await write(...target(secret));
    await writeContent(app.collab, app.db, page, body(...target(secret)));
    recordSnapshot(app.db, page, { content: body(...target(secret)), authors: [await boris.id()], force: true });
    const [version] = ok(await alice.get(`/api/pages/${page}/history`)).versions as { id: string }[];
    const synced = ok(await boris.post(`/api/pages/${page}/synced-blocks`, { content: [line(link(item), link(secret))] })).id as string;
    const token = ok(await boris.put(`/api/pages/${page}/public-link`, {})).link.token as string;
    const device = bearer((await signInDevice(new Client(app), alice)).access_token);

    /** Every read of the text, and whether it names the item that Alice may read by its key. */
    const reads: [string, (who: Client) => Promise<LightMyRequestResponse>, boolean][] = [
      ["JSON and Markdown", (who) => who.get(`/api/pages/${page}/content`), true],
      ["links", (who) => who.get(`/api/pages/${page}/links`), true],
      ["links by id", (who) => who.get(`/api/pages/${page}/links?ids=${item},${secret}`), true],
      ["an older version", (who) => who.get(`/api/pages/${page}/history/${version!.id}`), true],
      ["synced blocks", (who) => who.get("/api/synced-blocks"), true],
      ["backlinks", (who) => who.get(`/api/pages/${item}/backlinks`), true],
      ["search", (who) => who.get("/api/search?q=today"), true],
      ["to-dos", (who) => who.get("/api/tasks"), true],
      ["reminders", (who) => (who === alice ? who.get("/api/reminders") : who.get("/api/tasks")), true],
      ["mentions", (who) => (who === alice ? who.get("/api/comments/notifications") : who.get("/api/tasks")), true],
    ];
    for (const [name, read, shown] of reads) {
      const answer = await read(alice);
      expect(answer.statusCode, `${name}: ${answer.body}`).toBe(200);
      expect(answer.body.includes("WEB-1"), `${name}: ${answer.body}`).toBe(shown);
      for (const word of ["ACME", "Takeover", "Clandestine"]) expect(answer.body.includes(word), `${name}: ${word}`).toBe(false);
      expect((await read(boris)).body, name).toContain("ACME-1");
    }
    const others = [
      (await alice.get(`/api/synced-blocks/${synced}`)).body,
      (await alice.get(`/api/pages/${synced}/links`)).body,
      (await new Client(app).get(`/api/public/${token}/pages/${page}`)).body,
      (await new Client(app).request("GET", `/api/mobile/v1/content/pages/${page}/history/${version!.id}`, undefined, device)).body,
      Object.values(await unzip((await alice.get(`/api/pages/${page}/export`)).rawPayload)).join(),
    ];
    // The device asks the browser's route, for links to items that its own copies don't hold, and gets the browser's answer.
    const onDevice = (path: string) => new Client(app).request("GET", path, undefined, device);
    for (const query of ["", `?ids=${item},${secret},${GONE}`]) {
      const answer = await onDevice(`/api/pages/${page}/links${query}`);
      expect(ok(answer)).toEqual(await links(alice, query));
      expect(answer.body).toContain("WEB-1");
      others.push(answer.body);
    }
    const [unreadable, gone] = [await onDevice(`/api/pages/${secret}/links?ids=${item}`), await onDevice(`/api/pages/${GONE}/links?ids=${item}`)];
    expect([unreadable.statusCode, unreadable.body]).toEqual([404, gone.body]);
    // Looking a typed key up stays with the copies on the device.
    ok(await onDevice("/api/items/by-keys?keys=WEB-1"), 403);
    for (const answer of others) for (const word of ["ACME", "Takeover", "Clandestine"]) expect(answer).not.toContain(word);
    for (const q of ["Takeover", "ACME-1", "Clandestine"]) expect(ok(await alice.get(`/api/search?q=${q}`)).results).toEqual([]);

    // Gone and not theirs read the same, but for the id that the text has.
    const seen = async () =>
      Promise.all(reads.map(async ([, read]) => (await read(alice)).body.replaceAll(secret, GONE).replace(/"(updatedAt|order)":("[^"]*"|\{[^}]*\})/g, "")));
    const before = await seen();
    app.db.$client.prepare("DELETE FROM pages WHERE id = ?").run(secret);
    expect(await seen()).toEqual(before);
  });

  it("checks a to-do from the list as it is shown there", async () => {
    await write({
      type: "taskList",
      content: [{ type: "taskItem", attrs: { checked: false }, content: [line(text("Do "), link(item), text(" and "), link(secret))] }],
    });
    const [task] = ok(await alice.get("/api/tasks")).tasks as { key: string; text: string }[];
    expect(task!.text).toBe("Do WEB-1 Fix login and");
    ok(await alice.post("/api/tasks/check", { pageId: page, key: task!.key, text: task!.text, checked: true, today: "2030-01-01" }));
  });
});

describe.each([false, true])("a guest of the text and one item, with access to a part of a database %s", (on) => {
  let gina: Client;
  let row: string;
  beforeEach(async () => {
    usePartialDatabases(on);
    gina = await inviteUser(app, boris, { name: "Gina", email: "gina@example.com", password: "gina-password" });
    row = await hidden.add("Shared row");
    for (const id of [page, row]) ok(await boris.put(`/api/pages/${id}/shares`, { userId: await gina.id(), role: "viewer" }));
    await write(line(text("Today "), link(row), link(secret)));
  });
  afterEach(() => usePartialDatabases(false));

  it("sees the key and the status of that item alone", async () => {
    expect((await links(gina)).items).toEqual({ [row]: { key: "ACME-2", status: expect.objectContaining({ id: hidden.options[0]!.id }) } });
    expect(itemMarks(app.db, await gina.id(), [row, secret, GONE])).toHaveProperty([row]);
    expect(Object.keys(itemMarks(app.db, await gina.id(), [row, secret, GONE]))).toEqual([row]);
  });

  it("sees no key when the ID column is kept from them", async () => {
    // Shown for the items of another project only.
    const other = ok(await boris.post("/api/databases", { workspaceId: await boris.personalWorkspace(), parentId: null, title: "Areas" })).database.id;
    const area = ok(await boris.post(`/api/databases/${other}/rows`, { title: "Area" })).row.id as string;
    const column = ok(
      await boris.post(`/api/databases/${hidden.items}/properties`, { name: "Area", type: "relation", config: { databaseId: other } }),
    ).property;
    const properties = { [hidden.ref]: { propertyId: column.id, isAnyOf: [area] } };
    ok(await boris.put(`/api/databases/${hidden.items}/presentation`, { baseVersion: 0, document: { format: 1, layouts: [], properties } }));
    recordSnapshot(app.db, page, { content: body(line(link(row))), authors: [await boris.id()], force: true });
    const [version] = ok(await gina.get(`/api/pages/${page}/history`)).versions as { id: string }[];
    expect((await links(gina)).pages.map(({ id }) => id)).toEqual([row]);
    for (const url of ["links", "content", `history/${version!.id}`]) expect((await gina.get(`/api/pages/${page}/${url}`)).body, url).not.toContain("ACME-2");
    expect((await gina.get("/api/search?q=today")).body).not.toContain("ACME-2");
    expect(await byKeys(gina, "ACME-2")).toEqual([]);
    expect((await boris.get(`/api/pages/${page}/links`)).body).toContain("ACME-2");
  });
});

describe("the backlinks of an item", () => {
  it("list the page while its text has the link", async () => {
    const listed = async () =>
      (ok(await alice.get(`/api/pages/${item}/backlinks`)).pages as { id: string; excerpt: string }[]).map(({ id, excerpt }) => [id, excerpt]);
    expect(await listed()).toEqual([]);
    await write(line(text("After "), link(item)));
    expect(await listed()).toEqual([[page, "After WEB-1 Fix login"]]);
    await write(line(text("After")));
    expect(await listed()).toEqual([]);
  });
});

describe("Markdown", () => {
  const address = (id: string) => `http://localhost:3000/page/${id}`;
  it("gives the link as key and title with the item's address, and takes it back as the link", async () => {
    await open.write(item, { title: "[Bug] *Login* <b> \\ `x`" });
    const other = await boris.createPage(team, "Other_page");
    const content = body(line(text("See "), link(item), text(", "), link(other), text(".")), {
      type: "bulletList",
      content: [{ type: "listItem", content: [line(link(item))] }],
    });
    await writeContent(app.collab, app.db, page, content);
    const out = await markdown(alice);
    expect(out).toContain(`](${address(item)})`);
    ok(await alice.put(`/api/pages/${page}/content`, { markdown: out }));
    const bare = (node: ProseMirrorNode): unknown => {
      const { type, text: words, attrs, content: inside } = node;
      return { type, ...(words && { text: words }), ...(attrs?.pageId ? { pageId: attrs.pageId } : {}), ...(inside && { content: inside.map(bare) }) };
    };
    expect(bare(await stored())).toEqual(bare(content));
    expect(await markdown(alice)).toBe(out);
    ok(await alice.post(`/api/pages/${page}/content`, { markdown: `Also [WEB-1](${address(item)})` }));
    expect(JSON.stringify(await stored()).split(`"pageId":"${item}"`)).toHaveLength(4);
  });

  it("leaves a link with words of its own, and one to a page the writer can't read, as they are", async () => {
    const hrefs = async (md: string) => {
      ok(await alice.put(`/api/pages/${page}/content`, { markdown: md }));
      const found: string[] = [];
      const walk = (node: ProseMirrorNode) => {
        if (node.type === "pageLink") found.push("page link");
        for (const mark of node.marks ?? []) if (mark.type === "link") found.push(`${node.text} ${mark.attrs!.href}`);
        node.content?.forEach(walk);
      };
      walk(await stored());
      return found;
    };
    expect(await hrefs(`[the login bug](${address(item)})`)).toEqual([`the login bug ${address(item)}`]);
    expect(await hrefs(`[ACME-1 Takeover](${address(secret)})`)).toEqual([`ACME-1 Takeover ${address(secret)}`]);
    expect(await hrefs(`[WEB-1 Fix login](https://elsewhere.example/page/${item})`)).toEqual([`WEB-1 Fix login https://elsewhere.example/page/${item}`]);
    expect(await hrefs(`[WEB-1 Fix login](${address(item)})`)).toEqual(["page link"]);
  });

  it("takes the path alone with the key or an escaped title as the link, also as the text of a new row", async () => {
    // What "Create item from this" starts the description with (apps/web/src/lib/itemFrom.ts).
    const other = await boris.createPage(team, "Notes_on *this* [draft] ~1~ `a` \\ b");
    const words = "Notes\\_on \\*this\\* \\[draft\\] \\~1\\~ \\`a\\` \\\\ b";
    const row = ok(await alice.post(`/api/databases/${open.items}/rows`, { title: "From a page", markdown: `[WEB-1](/page/${item}) and [${words}](/page/${other}), [ACME-1](/page/${secret})`, addText: true })).row.id as string;
    const text = JSON.stringify(await stored(row));
    expect(text).toContain(`{"type":"pageLink","attrs":{"pageId":"${item}"`);
    expect(text).toContain(`{"type":"pageLink","attrs":{"pageId":"${other}"`);
    // One that the writer can't read stays a link with the words they gave.
    expect(text).not.toContain(`"pageId":"${secret}"`);
  });

  it("keeps the link in an export and its import", async () => {
    await write(line(text("See "), link(item)));
    const files = await unzip((await boris.get(`/api/pages/${page}/export`)).rawPayload);
    const file = Object.entries(files).find(([name]) => name.endsWith(".md"))![1];
    // The item isn't in the export.
    expect(file).toContain(`See [WEB-1 Fix login](${address(item)})`);
    const boundary = "x";
    const payload = Buffer.concat([
      Buffer.from(
        `--${boundary}\r\ncontent-disposition: form-data; name="workspaceId"\r\n\r\n${team}\r\n--${boundary}\r\ncontent-disposition: form-data; name="file"; filename="Agenda.md"\r\ncontent-type: text/markdown\r\n\r\n`,
      ),
      Buffer.from(file),
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]);
    ok(await boris.request("POST", "/api/import/files", payload, { "content-type": `multipart/form-data; boundary=${boundary}` }));
    const copy = () =>
      app.db.$client.prepare("SELECT content_json FROM pages WHERE title = 'Agenda' AND id <> ? AND content_json IS NOT NULL").pluck().get(page) as
        string | undefined;
    await expect.poll(() => copy() ?? "", { timeout: 8000 }).toContain(`{"type":"pageLink","attrs":{"pageId":"${item}"`);
  });

  it("is what an assistant reads and writes", async () => {
    await write(line(text("See "), link(item)));
    const { token } = ok(await alice.post("/api/tokens", { name: "Agent", workspaceIds: [team], readOnly: false, expiresInDays: null }));
    const call = async (name: string, args: object) => {
      const answer = await app.inject({
        method: "POST",
        url: "/mcp",
        headers: { authorization: `Bearer ${token}`, accept: "application/json, text/event-stream" },
        payload: { jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: args } },
      });
      const said = /^data: (.*)$/m.exec(answer.body)?.[1] ?? answer.body;
      const { result } = JSON.parse(said);
      expect(result.isError ?? false, said).toBe(false);
      return result.content[0].text as string;
    };
    const wanted = `[WEB-1 Fix login](${address(item)})`;
    expect(await call("read_page", { pageId: page })).toContain(wanted);
    const kept = () => JSON.stringify(app.db.$client.prepare("SELECT content_json FROM pages WHERE id = ?").pluck().get(page)).split("pageLink").length - 1;
    await call("append_to_page", { pageId: page, markdown: `Also ${wanted}` });
    expect(kept()).toBe(2);
    await call("replace_page_content", { pageId: page, markdown: `Only ${wanted}` });
    expect(kept()).toBe(1);
  });
});

describe("a public page", () => {
  it("shows the key and the status of the items it publishes, as far as it publishes them", async () => {
    // An item below the page that is published, and its database.
    const host = await boris.createPage(team, "Site");
    const items = ok(await boris.post("/api/databases", { workspaceId: team, parentId: host, title: "Tasks" })).database.id as string;
    const column = async (name: string, type: string, config = {}) =>
      ok(await boris.post(`/api/databases/${items}/properties`, { name, type, config })).property as DatabaseProperty;
    const ref = await column("ID", "unique_id", { prefix: "SITE" });
    const status = await column("State", "status");
    const row = ok(await boris.post(`/api/databases/${items}/rows`, { title: "Launch", values: { [status.id]: status.config.options![0]!.id } })).row
      .id as string;
    await writeContent(app.collab, app.db, host, body(line(link(row), link(item))));
    const { token } = ok(await boris.put(`/api/pages/${host}/public-link`, { includeSubpages: true })).link as { token: string };
    const read = async () => {
      const { page: shown } = ok(await new Client(app).get(`/api/public/${token}/pages/${host}`));
      expect(JSON.stringify(shown)).not.toMatch(/WEB-1|Fix login/);
      return shown.items;
    };
    expect(await read()).toEqual({ [row]: { key: "SITE-1", status: status.config.options![0] } });
    const { views } = ok(await boris.get(`/api/databases/${items}`)).database as { views: { id: string; config: object }[] };
    const hide = async (...ids: string[]) =>
      ok(
        await boris.patch(`/api/databases/${items}/views/${views[0]!.id}`, {
          config: { ...views[0]!.config, columns: ids.map((propertyId) => ({ propertyId, hidden: true })) },
        }),
      );
    await hide(status.id);
    expect(await read()).toEqual({ [row]: { key: "SITE-1" } });
    await hide(ref.id);
    expect(await read()).toEqual({});
  });
});
