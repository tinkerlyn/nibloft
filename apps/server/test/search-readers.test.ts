import { randomUUID } from "node:crypto";
import type { ProseMirrorNode, SearchResult } from "@nibloft/shared";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { contentSearchText } from "../src/collab.js";
import { cleanPageLinks, createLinkCleaner, listSearchTexts } from "../src/page-links.js";
import { patchPolicy, readPolicy } from "../src/policy.js";
import { relevance } from "../src/search-relevance.js";
import { refreshCellsText } from "../src/search-index.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { body, line, text } from "./stored-links.js";

/**
 * The search is made of what its reader may read, and of nothing else: what they find, in which order and how much of it.
 * A page is found by the title of a page it links to, for those who may read that one.
 */

vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

let app: FastifyInstance;
/** Has pages that Alice can't open. */
let boris: Client;
let alice: Client;
let theirs: string;
let hers: string;

beforeEach(async () => {
  app = await makeApp(undefined, { RATE_LIMIT: "false" });
  boris = await setupAdmin(app);
  alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "alice-password" });
  theirs = (await boris.post("/api/workspaces", { name: "Board" })).json().workspace.id;
  hers = (await alice.post("/api/workspaces", { name: "Alice's" })).json().workspace.id;
});
afterEach(() => app.close());

const sqlite = () => app.db.$client;
const find = async (client: Client, q: string, more: Record<string, string> = {}) => {
  const answer = await client.get(`/api/search?${new URLSearchParams({ q, ...more })}`);
  expect(answer.statusCode, answer.body).toBe(200);
  return answer.json().results as SearchResult[];
};
const ids = async (...asked: Parameters<typeof find>) => (await find(...asked)).map(({ id }) => id);
const link = (pageId: string): ProseMirrorNode => ({ type: "pageLink", attrs: { pageId } });
const write = async (client: Client, id: string, ...content: ProseMirrorNode[]) => {
  const answer = await client.put(`/api/pages/${id}/content`, { content: body(line(...content)) });
  expect(answer.statusCode, answer.body).toBe(200);
};
const changedAt = (id: string, time: number) => sqlite().prepare("UPDATE pages SET updated_at = ? WHERE id = ?").run(time, id);

/** Many pages at once, the later ones changed later. */
async function many(client: Client, workspaceId: string, count: number, page: (i: number) => { title: string; content?: ProseMirrorNode; parentId?: string }) {
  const user = await client.id();
  const insert = sqlite().prepare(
    "INSERT INTO pages (id, workspace_id, parent_id, kind, title, content_json, content_text, created_by, created_at, updated_at) VALUES (?, ?, ?, 'page', ?, ?, ?, ?, ?, ?)",
  );
  return sqlite().transaction(() =>
    Array.from({ length: count }, (_, i) => {
      const { title, content, parentId } = page(i);
      const id = randomUUID();
      const at = Date.now() + i;
      insert.run(id, workspaceId, parentId ?? null, title, content ? JSON.stringify(content) : null, content ? contentSearchText(content) : null, user, at, at);
      return id;
    }),
  )();
}

/** The rows the server reads for an answer, by statement. */
async function work(run: () => Promise<unknown>) {
  const statement = Object.getPrototypeOf(sqlite().prepare("SELECT 1")) as {
    source: string;
    all: (...params: unknown[]) => unknown[];
    get: (...params: unknown[]) => unknown;
  };
  const { all, get } = statement;
  const log: [string, number][] = [];
  statement.all = function (...params) {
    const rows = all.apply(this, params);
    log.push([this.source, rows.length]);
    return rows;
  };
  statement.get = function (...params) {
    const row = get.apply(this, params);
    log.push([this.source, row === undefined ? 0 : 1]);
    return row;
  };
  try {
    await run();
    return log;
  } finally {
    Object.assign(statement, { all, get });
  }
}

/** The most rows that one statement reads for an answer. */
const mostRows = async (run: () => Promise<unknown>) => Math.max(...(await work(run)).map(([, rows]) => rows));

describe("the title of a page somebody can't open", () => {
  it("finds pages only for those who can open it", async () => {
    const other = await boris.createPage(theirs, "Acquisition of Zanzibar");
    const page = await alice.createPage(hers, "Written");
    await write(alice, page, text("See "), link(other));
    for (const q of ["zanzibar", "see zanzibar"]) expect(await ids(alice, q), q).toEqual([]);
    expect(await ids(alice, "see")).toEqual([page]);
    expect((await boris.put(`/api/pages/${other}/shares`, { userId: await alice.id(), role: "viewer" })).statusCode).toBe(200);
    expect(await ids(alice, "zanzibar")).toEqual([other, page]);
    expect(await ids(alice, "see zanzibar")).toEqual([page]);
  });

  it("isn't stored with the pages that link to it", async () => {
    const hidden = await boris.createPage(theirs, "Acquisition of Zanzibar");
    const page = await alice.createPage(hers, "Words");
    await write(alice, page, text("See "), link(hidden), text(" now"));
    const stored = sqlite().prepare("SELECT content_text FROM pages WHERE id = ?").pluck().get(page);
    expect(stored).toBe("See   now");
    expect(sqlite().prepare("SELECT page_id FROM pages_fts WHERE pages_fts MATCH 'zanzibar'").pluck().all()).toEqual([hidden]);
  });
});

describe("the order of what somebody finds", () => {
  it("doesn't move with pages they can't open", async () => {
    // The words of both are in each, as often the other way round: which is rarer elsewhere would decide.
    const [one, two, long] = [await alice.createPage(hers, "One"), await alice.createPage(hers, "Two"), await alice.createPage(hers, "Long")];
    await write(alice, one, text("dugong dugong dugong dugong potoroo"));
    await write(alice, two, text("dugong potoroo potoroo potoroo potoroo"));
    await write(alice, long, text(`dugong dugong dugong potoroo potoroo potoroo ${"filler ".repeat(120)}`));
    [one, two, long].forEach((id, i) => changedAt(id, 1000 + i));
    const asked = async () => [await find(alice, "dugong potoroo"), await find(alice, "dugong"), await find(alice, "potoroo")];
    const before = await asked();
    expect(before[0]!.map(({ id }) => id)).toEqual([two, one, long]);
    expect(before[1]!.map(({ id }) => id)[0]).toBe(one);
    for (const word of ["dugong", "potoroo"]) {
      const made = await many(boris, theirs, 40, (i) => ({ title: `${word} ${i}`, content: body(line(text(`${word} `.repeat(300)))) }));
      expect(await asked(), word).toEqual(before);
      sqlite().prepare("DELETE FROM pages WHERE id IN (SELECT value FROM json_each(?))").run(JSON.stringify(made));
    }
  });

  it("puts a word in the title first, and more often before less often", async () => {
    const pages = await many(alice, hers, 4, (i) => ({
      title: i === 3 ? "Heron" : `Page ${i}`,
      content: body(line(text(["heron heron heron heron and more", "heron once in a text", `heron ${"among many other words ".repeat(60)}`, "nothing"][i]!))),
    }));
    expect(await ids(alice, "heron")).toEqual([pages[3], pages[0], pages[1], pages[2]]);
  });

  it("is by title, then the newest, when there are too many to weigh", async () => {
    const named = await alice.createPage(hers, "Old heron");
    changedAt(named, 1000);
    const pages = await many(alice, hers, 310, (i) => ({ title: `Page ${i}`, content: body(line(text("heron ".repeat(i === 0 ? 20 : 1)))) }));
    expect((await ids(alice, "heron", { limit: "4" })).slice(0, 4)).toEqual([named, ...pages.slice(-3).reverse()]);
  });

  it("counts the words of a text by themselves, whatever else the index holds", async () => {
    const texts = [
      [1, 0, 3],
      [0, 1, 30],
      [2, 40, 5000],
      [0, 500, 3],
      [0, 1, 100_000],
    ] as const;
    const made = await many(alice, hers, texts.length, (i) => ({
      title: `${"foo ".repeat(texts[i]![0])}x`,
      content: body(line(text("foo ".repeat(texts[i]![1]) + "bar ".repeat(texts[i]![2])))),
    }));
    const lines = made.map((id) => sqlite().prepare("SELECT fts_rowid FROM search_page_rowids WHERE page_id = ?").pluck().get(id) as number);
    const scores = () => lines.map((at) => relevance(app.db, "pages", [0, 8, 1, 2], ['"foo"'], lines).get(at)!);
    const before = scores();
    for (const [i, [title, own, other]] of texts.entries()) {
      const often = 8 * title + own;
      const length = title + 1 + own + other;
      expect(before[i]).toBeCloseTo(often / (often + 1.2 * (0.25 + (0.75 * length) / 150)), 12);
    }
    await many(boris, theirs, 30, () => ({ title: "foo", content: body(line(text("foo bar ".repeat(50)))) }));
    expect(scores()).toEqual(before);
  });
});

describe("what somebody finds among many matches", () => {
  const LISTED = "wombat";
  const listed = async () => {
    const page = await alice.createPage(hers, "Mine");
    await write(alice, page, text(LISTED));
    changedAt(page, 1000);
    return page;
  };

  it("leaves no place to pages in the trash", async () => {
    const mine = await listed();
    const folder = await alice.createPage(hers, "Folder");
    const below = await alice.createPage(hers, "Below", folder);
    // One level down, and two.
    await many(alice, hers, 320, (i) => ({ title: `${LISTED} ${i} numbat`, parentId: folder }));
    await many(alice, hers, 320, (i) => ({ title: `${LISTED} ${i}`, parentId: below }));
    expect((await alice.delete(`/api/pages/${folder}`)).statusCode).toBe(200);
    expect(await ids(alice, LISTED)).toEqual([mine]);
    expect(await ids(alice, "", { workspaceId: hers })).toContain(mine);
    expect(await mostRows(() => ids(alice, "numbat"))).toBeLessThan(50);
  });

  it("leaves no place to pages of a space that lets no guest in any more", async () => {
    const shared = await boris.createPage(theirs, "Shared");
    await many(boris, theirs, 320, (i) => ({ title: `${LISTED} ${i}`, parentId: shared }));
    const carol = await inviteUser(app, boris, { name: "Carol", email: "carol@example.com", password: "carol-password" });
    const open = await carol.createPage(await carol.personalWorkspace(), `${LISTED} open`);
    changedAt(open, 1000);
    const guest = await alice.id();
    for (const [owner, page] of [
      [boris, shared],
      [carol, open],
    ] as const)
      expect((await owner.put(`/api/pages/${page}/shares`, { userId: guest, role: "viewer" })).statusCode).toBe(200);
    sqlite().prepare("UPDATE users SET role = 'guest' WHERE id = ?").run(guest);
    sqlite().prepare("DELETE FROM workspace_members WHERE user_id = ?").run(guest);
    expect(await ids(alice, LISTED)).toHaveLength(20);
    const scope = { kind: "account" as const, id: await boris.id() };
    patchPolicy(app.db, scope, readPolicy(app.db, scope).revision, { features: { guests: false } });
    expect(await ids(alice, LISTED)).toEqual([open]);
    expect(await mostRows(() => ids(alice, LISTED))).toBeLessThan(50);
  });

  it("leaves no place to pages of spaces that a token isn't for", async () => {
    const mine = await listed();
    const other = (await alice.post("/api/workspaces", { name: "Other" })).json().workspace.id as string;
    await many(alice, other, 320, (i) => ({ title: `${LISTED} ${i}` }));
    const created = await alice.post("/api/tokens", { name: "One space", workspaceIds: [hers], readOnly: true, expiresInDays: null });
    expect(created.json().token, created.body).toBeTruthy();
    const search = async () => {
      const answer = await app.inject({ url: `/api/search?q=${LISTED}`, headers: { authorization: `Bearer ${created.json().token}` } });
      return (answer.json().results as SearchResult[]).map(({ id }) => id);
    };
    expect(await search()).toEqual([mine]);
    expect(await mostRows(search)).toBeLessThan(50);
  });

  it("holds for synced blocks too: those of others leave the place to one's own", async () => {
    const page = await alice.createPage(hers, "Mine");
    const block = (await alice.post(`/api/pages/${page}/synced-blocks`, { content: [line(text(LISTED))] })).json().id as string;
    changedAt(block, 1000);
    const other = await boris.createPage(theirs, "Theirs");
    await many(boris, theirs, 2001, () => ({ title: "", content: body(line(text(LISTED))), parentId: other }));
    sqlite().prepare("UPDATE pages SET kind = 'block' WHERE parent_id = ?").run(other);
    const found = async () => ((await alice.get(`/api/synced-blocks?q=${LISTED}`)).json().blocks as { id: string }[]).map(({ id }) => id);
    expect(await mostRows(async () => expect(await found()).toEqual([block]))).toBeLessThan(50);
    // Also with a page in the space where the others are.
    const shared = await boris.createPage(theirs, "Shared");
    expect((await boris.put(`/api/pages/${shared}/shares`, { userId: await alice.id(), role: "viewer" })).statusCode).toBe(200);
    expect(await found()).toEqual([block]);
  });
});

describe("a page that links to others", () => {
  it("is found by their titles as they are now, alone and with words of its own", async () => {
    const [agenda, plan] = [await alice.createPage(hers, "Agenda Solstice"), await alice.createPage(hers, "Plan")];
    const page = await alice.createPage(hers, "Meeting");
    await write(alice, page, text("Prepare "), link(agenda), text(" and "), link(plan), text(" chairs"));
    expect(await ids(alice, "solst")).toEqual([agenda, page]);
    expect(await ids(alice, "solstice plan")).toEqual([page]);
    const [found] = await find(alice, "chairs solstice");
    expect(found).toMatchObject({ id: page, match: "content" });
    expect(found!.snippet).toBe("Prepare Agenda \u0001Solstice\u0002 and Plan \u0001chairs\u0002");
    expect(await ids(alice, "meeting solstice")).toEqual([page]);
    expect(await ids(alice, "solstice tables")).toEqual([]);
    await alice.patch(`/api/pages/${agenda}`, { title: "Agenda Equinox" });
    expect(await ids(alice, "solstice")).toEqual([]);
    expect(await ids(alice, "chairs equinox")).toEqual([page]);
    // In the trash it has no title for anybody.
    await alice.delete(`/api/pages/${agenda}`);
    expect(await ids(alice, "chairs equinox")).toEqual([]);
    // No longer linked.
    await write(alice, page, text("Prepare chairs"));
    expect(await ids(alice, "chairs plan")).toEqual([]);
  });

  it("is found through its synced block, and with the filters", async () => {
    const agenda = await alice.createPage(hers, "Solstice");
    const page = await alice.createPage(hers, "Meeting");
    expect((await alice.post(`/api/pages/${page}/synced-blocks`, { content: [line(text("With "), link(agenda))] })).statusCode).toBe(200);
    expect(await ids(alice, "with solstice")).toEqual([page]);
    expect(await ids(alice, "solstice", { workspaceId: theirs })).toEqual([]);
    expect(await ids(alice, "solstice", { kind: "database" })).toEqual([]);
    // One that is nothing but a link is listed by its title, an empty one isn't.
    for (const content of [[line(link(agenda))], [line()]]) expect((await alice.post(`/api/pages/${page}/synced-blocks`, { content })).statusCode).toBe(200);
    const { blocks } = (await alice.get("/api/synced-blocks?q=")).json() as { blocks: { preview: string }[] };
    expect(blocks.map(({ preview }) => preview).sort()).toEqual(["Solstice", "With Solstice"]);
  });

  it("counts each of them once in how well it matches, and stays found by a word right beside a link", async () => {
    const [north, south] = [await alice.createPage(hers, "Harbour north"), await alice.createPage(hers, "Harbour south")];
    const [once, twice] = [await alice.createPage(hers, "Once"), await alice.createPage(hers, "Twice")];
    await write(alice, once, link(north), text(" and that is all"));
    await write(alice, twice, link(north), text(" and also "), link(south));
    changedAt(twice, 1000);
    expect((await ids(alice, "harbour")).slice(2)).toEqual([twice, once]);
    const beside = await alice.createPage(hers, "Beside");
    await write(alice, beside, text("pre"), link(north), text("fix"));
    expect(await ids(alice, "pre")).toContain(beside);
    // An address in a text shows its own words, not the title.
    const address = await alice.createPage(hers, "Address");
    await write(alice, address, { type: "text", text: "here", marks: [{ type: "link", attrs: { href: `http://localhost:3000/page/${north}` } }] });
    expect(await ids(alice, "harbour")).not.toContain(address);
  });

  it("is found by what it says and links to now, where the list of links is behind", async () => {
    const [agenda, plan] = [await alice.createPage(hers, "Solstice"), await alice.createPage(hers, "Plan")];
    const page = await alice.createPage(hers, "Meeting");
    await write(alice, page, text("Prepare "), link(plan));
    expect(await ids(alice, "prepare plan")).toEqual([page]);
    sqlite().prepare("UPDATE mobile_library_links SET target_id = ? WHERE body_id = ?").run(agenda, page);
    expect(await ids(alice, "prepare solstice")).toEqual([]);
  });

  it("needs its other words too before it counts as a match", async () => {
    const agenda = await alice.createPage(hers, "Solstice");
    const content = body(line(text("See "), link(agenda)));
    await many(alice, hers, 301, (i) => ({ title: `Page ${i}`, content }));
    await ids(alice, "warm");
    // The list of links is brought up to date by the searches.
    await expect.poll(() => ids(alice, "page solstice", { limit: "50" })).toHaveLength(50);
    expect(await ids(alice, "solstice tables")).toEqual([]);
    // None of them is even read as a match.
    const matches = (await work(() => ids(alice, "solstice tables"))).filter(([sql]) => sql.includes("AS ftsRowid"));
    expect(Math.max(...matches.map(([, rows]) => rows))).toBeLessThan(50);
  });

  it("isn't looked for by a word that hundreds of titles have", async () => {
    const titled = await many(alice, hers, 301, (i) => ({ title: `Solstice ${i}` }));
    const page = await alice.createPage(hers, "Meeting");
    await write(alice, page, text("Prepare "), link(titled[0]!));
    expect(await ids(alice, "prepare solstice")).toEqual([]);
    sqlite().prepare("UPDATE pages SET title = 'Equinox' WHERE id = ?").run(titled[1]!);
    expect(await ids(alice, "prepare solstice")).toEqual([page]);
  });
});

describe("the texts of an older version", () => {
  /** As versions up to 0.5 kept them for the search: with the titles of the links. */
  const old = (id: string, words: string) => sqlite().prepare("UPDATE pages SET content_text = ? WHERE id = ?").run(words, id);
  const again = () => sqlite().prepare("DELETE FROM instance_settings WHERE id = 'search-text'").run();
  const waiting = () => sqlite().prepare("SELECT page_id FROM page_link_work ORDER BY page_id").pluck().all();
  const textOf = (id: string) => sqlite().prepare("SELECT content_text FROM pages WHERE id = ?").pluck().get(id);

  it("are listed once, those with links, and made again in the background, on from where a stopped server was", async () => {
    const target = await alice.createPage(hers, "Zanzibar");
    const plain = await alice.createPage(hers, "Plain");
    await write(alice, plain, text("Nothing linked"));
    await ids(alice, "warm");
    const holders = await many(alice, hers, 12, (i) => ({ title: `Holder ${i}`, content: body(line(text(`Holds ${i} `), link(target))) }));
    const block = (await alice.post(`/api/pages/${plain}/synced-blocks`, { content: [line(link(plain))] })).json().id as string;
    await ids(alice, "zanzibar");
    expect(waiting()).toEqual([]);
    for (const id of holders) old(id, "Holds Zanzibar");
    old(block, "Plain");
    again();
    listSearchTexts(app.db);
    expect(waiting()).toEqual([...holders, block].sort());
    // The server that was stopped had done some of them.
    for (const id of holders.slice(0, 4)) cleanPageLinks(app.db, id);
    listSearchTexts(app.db);
    expect(waiting()).toHaveLength(9);
    const cleaner = createLinkCleaner(app.db);
    cleaner.start();
    await expect.poll(waiting).toEqual([]);
    cleaner.stop();
    expect(holders.map(textOf)).toEqual(holders.map((_, i) => `Holds ${i}`));
    expect(textOf(block)).toBe("");
    // The next start finds nothing to do.
    old(holders[0]!, "As it is");
    listSearchTexts(app.db);
    expect(waiting()).toEqual([]);
    // The start itself makes the list, the first time.
    again();
    const first = createLinkCleaner(app.db);
    first.start();
    await expect.poll(() => textOf(holders[0]!)).toBe("Holds 0");
    first.stop();
  });

  it("wait while the title and the cells of their page are searched", async () => {
    const target = await boris.createPage(theirs, "Zanzibar");
    const holders = await many(alice, hers, 8, (i) => ({ title: `Note ${i}`, content: body(line(text("See "), link(target))) }));
    for (const id of holders) old(id, "See Zanzibar");
    // They can't be made again: they stay in the list.
    sqlite().prepare("UPDATE pages SET content_state = CAST('pageLink' AS BLOB) WHERE title LIKE 'Note %'").run();
    again();
    listSearchTexts(app.db);
    await ids(alice, "warm");
    expect(waiting()).toEqual([...holders].sort());
    expect(await ids(alice, "zanzibar")).toEqual([]);
    expect(await ids(alice, "note zanzibar")).toEqual([]);
    expect(await ids(alice, "note 7")).toEqual([holders[7]]);
    // Nor does what they hold move them in the order.
    const other = await alice.createPage(hers, "Note 7 as well");
    changedAt(other, 1000);
    old(holders[7]!, "See " + "Note 7 ".repeat(20));
    expect(await ids(alice, "note 7")).toEqual([other, holders[7]]);
  });

  it("don't make a page a match by its links either", async () => {
    const target = await alice.createPage(hers, "Solstice");
    const page = await alice.createPage(hers, "Holder");
    await write(alice, page, text("Prepare "), link(target));
    old(page, "Prepare chairs");
    sqlite().prepare("UPDATE pages SET content_state = CAST('pageLink' AS BLOB) WHERE id = ?").run(page);
    sqlite().prepare("INSERT INTO page_link_work (page_id) VALUES (?)").run(page);
    expect(await ids(alice, "holder solstice")).toEqual([page]);
    const log = await work(async () => expect(await ids(alice, "chairs solstice")).toEqual([]));
    expect(log.filter(([sql]) => sql.includes("AS ftsRowid")).map(([, rows]) => rows)).not.toContain(1);
  });

  it("don't count where the list doesn't have them", async () => {
    const hidden = await boris.createPage(theirs, "Zanzibar");
    const page = await alice.createPage(hers, "Holder");
    await write(alice, page, text("Holds "), link(hidden));
    old(page, "Holds Zanzibar");
    expect(waiting()).toEqual([]);
    expect(await ids(alice, "zanzibar")).toEqual([]);
    expect(await ids(alice, "holds")).toEqual([page]);
  });

  it("are made again at once for whoever searches, as far as that goes quickly", async () => {
    const target = await alice.createPage(hers, "Zanzibar");
    const page = await alice.createPage(hers, "Holder");
    await write(alice, page, text("Holds "), link(target), text(" chairs"));
    const others = await boris.createPage(theirs, "Theirs");
    await write(boris, others, text("Holds "), link(others));
    old(page, "Holds Zanzibar chairs");
    old(others, "Holds Theirs");
    app.db.$client.prepare("INSERT INTO page_link_work (page_id) VALUES (?), (?)").run(page, others);
    expect(await ids(alice, "chairs")).toEqual([page]);
    expect(waiting()).toEqual([others]);
    expect(textOf(page)).toBe("Holds   chairs");
  });
});

describe("the key of an item", () => {
  it("isn't in its text for the search where the layout keeps it from some", async () => {
    const { database } = (await boris.post("/api/databases", { workspaceId: theirs, title: "Items" })).json();
    const add = async (name: string, type: string, config = {}) =>
      (await boris.post(`/api/databases/${database.id}/properties`, { name, type, config })).json().property.id as string;
    const projects = (await boris.post("/api/databases", { workspaceId: theirs, title: "Projects" })).json().database.id as string;
    const project = (await boris.post(`/api/databases/${projects}/rows`, { title: "Move" })).json().row.id as string;
    const [key, about] = [await add("ID", "unique_id", { prefix: "WEB" }), await add("Project", "relation", { databaseId: projects })];
    const row = (await boris.post(`/api/databases/${database.id}/rows`, { title: "Chairs" })).json().row.id as string;
    const cells = () => {
      refreshCellsText(app.db);
      return sqlite().prepare("SELECT cells_text FROM pages WHERE id = ?").pluck().get(row) as string | null;
    };
    expect(cells()).toContain("WEB-1");
    expect((await boris.put(`/api/pages/${row}/shares`, { userId: await alice.id(), role: "viewer" })).statusCode).toBe(200);
    expect(await ids(alice, "chairs web")).toEqual([row]);
    const save = async (baseVersion: number, properties: object) => {
      const document = { format: 1, layouts: [], properties };
      const answer = await boris.put(`/api/databases/${database.id}/presentation`, { baseVersion, document });
      expect(answer.statusCode, answer.body).toBe(200);
    };
    await save(0, { [key]: { propertyId: about, isAnyOf: [project] } });
    expect(cells() ?? "").not.toContain("WEB-1");
    expect(await ids(alice, "chairs web")).toEqual([]);
    // Also while the text of the item is still the one from before, which the first start after the upgrade puts in the list.
    sqlite().prepare("UPDATE pages SET cells_text = 'ID: WEB-1' WHERE id = ?").run(row);
    sqlite().prepare("DELETE FROM search_stale").run();
    expect(await ids(alice, "chairs web")).toEqual([]);
    expect(cells()).toContain("WEB-1");
    sqlite().prepare("DELETE FROM instance_settings WHERE id = 'search-text'").run();
    listSearchTexts(app.db);
    expect(cells() ?? "").not.toContain("WEB-1");
    // Whoever gets it finds the item by it.
    expect(await ids(boris, "WEB-1")).toEqual([row]);
    // The same in a copy.
    const copied = await boris.post(`/api/pages/${database.id}/duplicate`, { includeChildren: true });
    expect(copied.statusCode, copied.body).toBeLessThan(300);
    refreshCellsText(app.db);
    const chairs = sqlite().prepare("SELECT id, cells_text AS cells FROM pages WHERE title = 'Chairs'").all() as { id: string; cells: string | null }[];
    expect(chairs).toHaveLength(2);
    expect(chairs.map(({ cells }) => cells ?? "").join()).not.toMatch(/-1/);
    await save(1, {});
    expect(cells()).toContain("WEB-1");
  });
});
