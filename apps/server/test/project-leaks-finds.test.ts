import { randomUUID } from "node:crypto";
import type { PageDetail, SearchResult } from "@nibloft/shared";
import type { RowTask, RowTasksResponse } from "@nibloft/shared/row-tasks";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { writeContent } from "../src/collab.js";
import { pages, pageTasks } from "../src/db/schema.js";
import { mobileGeneration } from "../src/mobile/commands/generation.js";
import { NOTICE_WAIT } from "../src/notices.js";
import { getPageRole, partsOf } from "../src/permissions.js";
import { patchPolicy, readPolicy } from "../src/policy.js";
import { listRowTasks } from "../src/row-tasks.js";
import { listOrderedTasks, listTasks, TaskProjectionLimit } from "../src/tasks.js";
import { makeApp, usePartialDatabases } from "./helpers.js";
import { prefix } from "./mobile-personal-test-helpers.js";
import { makeLeakTracker, searched, SECRET, withoutTrace, type LeakTracker } from "./project-leaks-data.js";
import { matrix, type Account } from "./project-leaks-matrix.js";
import { body, line as paragraph, text, titled } from "./stored-links.js";

/**
 * Where somebody with one project comes across its items without opening the tracker: the search, tasks, links from other
 * pages, notices, the lists of pages and databases, and what an assistant finds for them. In a file of its own, as it moves
 * items and shares.
 */

let app: FastifyInstance;
let tracker: LeakTracker;
type Json = Record<string, any>;

const ok = (answer: LightMyRequestResponse): Json => {
  expect(answer.statusCode, answer.body).toBe(200);
  return answer.json();
};
const readers = ["G", "E", "V", "H"] as const;
const sqlite = () => app.db.$client;
let itemKey = "";

beforeAll(async () => {
  app = await makeApp(undefined, { RATE_LIMIT: "false" });
  tracker = await makeLeakTracker(app);
  await tracker.followProjects();
  const { client, page, column } = tracker;
  ok(await client.O.patch(`/api/databases/${page.items}/rows/${page.moved}`, { values: { [column.area]: null } }));
  itemKey = ok(await client.O.get(`/api/databases/${page.items}/rows/${page.plain}`)).row.keys[column.id];
}, 60_000);
afterAll(async () => {
  usePartialDatabases(false);
  await app.close();
});
beforeEach(() => usePartialDatabases());

const tested = new Set<string>();
const line = (place: string) => {
  tested.add(place);
  return place;
};

const make = async (title: string, project: string, values: Json = {}) =>
  ok(await tracker.client.O.post(`/api/databases/${tracker.page.items}/rows`, { title, values: { [tracker.column.project]: [project], ...values } })).row
    .id as string;
const move = async (id: string, project: string) =>
  void ok(await tracker.client.O.patch(`/api/databases/${tracker.page.items}/rows/${id}`, { values: { [tracker.column.project]: [project] } }));
const write = (id: string, ...content: Parameters<typeof body>) => writeContent(app.collab, app.db, id, body(...content));
/** Every answer of somebody with a part is looked through. */
const as = (account: Account) => (account === "O" || account === "T" ? tracker.client[account] : searched(tracker, account));
const find = async (account: Account, query: Record<string, string>) =>
  ok(await as(account).get(`/api/search?${new URLSearchParams(query)}`)).results as SearchResult[];
const ids = (results: { id: string }[]) => results.map(({ id }) => id);
async function device(account: Account, method: "GET" | "POST", url: string, payload?: Json) {
  const answer = await app.inject({ method, url, payload, headers: await tracker.device(account) });
  if (account !== "T" && account !== "O")
    withoutTrace(tracker, `${JSON.stringify(answer.headers)}\n${answer.body}`, `${account}: ${method} ${url} on the device`);
  return answer;
}

describe(line("Search, search for keys, suggestions"), () => {
  it("finds an item of the project by its title, text, cells, key and files, and none of another", async () => {
    const { page, column } = tracker;
    const here = await make("Quokka report", page.a, { [column.labels]: ["label"] });
    const there = await make(`${SECRET} quokka report`, page.b);
    const words = (more: string) => paragraph(text(`The wombat sleeps ${more}`), titled(page.inB, `${SECRET} link`));
    await write(here, words("here"));
    await write(there, words(SECRET));
    const attach = (on: string, name: string) =>
      sqlite()
        .prepare("INSERT INTO attachments (id, page_id, filename, mime_type, size, created_by, created_at) VALUES (?, ?, ?, 'text/plain', 1, ?, ?)")
        .run(randomUUID(), on, name, tracker.ids.O, Date.now());
    attach(here, "echidna.txt");
    attach(there, `${SECRET} echidna.txt`);
    for (const account of readers) {
      for (const q of ["quokka", "wombat", "wombat sleeps", "echidna"]) expect(ids(await find(account, { q })), `${account}: ${q}`).toEqual([here]);
      const [found] = await find(account, { q: "wombat" });
      expect(found).toMatchObject({ title: "Quokka report", path: [], match: "content" });
      expect(ids(await find(account, { q: "used label" }))).toEqual(expect.arrayContaining([here, page.plain]));
      expect((await find(account, { q: itemKey }))[0]).toMatchObject({ id: page.plain, key: itemKey });
      // The page below an item, and the item whose text links to it.
      expect((await find(account, { q: "below" })).map(({ title }) => title)).toEqual(["Below", "Item of A"]);
      expect((await find(account, { q: "below" }))[0]!.path).toEqual(["Item of A"]);
      // What to link to in a text.
      expect(ids(await find(account, { q: "quok", kind: "row", rowTitles: "1" }))).toEqual([here]);
      // With filters only, and in the tracker by its id.
      expect(ids(await find(account, { databaseId: page.items }))).toEqual(expect.arrayContaining([here, page.inA, page.plain]));
      for (const q of [SECRET, `${SECRET}B-1`, "sprint"]) expect(await find(account, { q }), `${account}: ${q}`).toEqual([]);
      expect(ok(await as(account).get("/api/search/databases")).databases.map(({ id }: Json) => id)).not.toContain(page.items);
    }
    expect(ids(await find("S", { q: "quokka" }))).toEqual([]);
    expect(ids(await find("O", { q: "quokka" })).sort()).toEqual([here, there].sort());
    await move(here, page.b);
    for (const account of readers) expect(await find(account, { q: "wombat" }), account).toEqual([]);
    await move(here, page.a);
  });

  it("puts files and the notes on them in such an order too", async () => {
    const { page } = tracker;
    const [one, two] = [await make("With a file", page.a), await make("With another", page.a)];
    let at = Date.now();
    const file = (on: string, name: string, words: string, note: string) => {
      const id = randomUUID();
      at += 1000;
      sqlite()
        .prepare(
          `INSERT INTO attachments (id, page_id, filename, mime_type, size, created_by, created_at, text, text_status) VALUES (?, ?, ?, 'text/plain', 1, ?, ?, ?, 'done')`,
        )
        .run(id, on, name, tracker.ids.O, at, words);
      sqlite()
        .prepare(
          `INSERT INTO file_annotations (id, attachment_id, kind, color, page, anchor, comment, seq, created_by, updated_at)
           VALUES (?, ?, 'note', 'yellow', 0, '{"v":1}', ?, 1, ?, ?)`,
        )
        .run(randomUUID(), id, note, tracker.ids.O, at);
    };
    file(one, "one.txt", "kowari kowari kowari kowari mulgara", "quoll quoll quoll quoll bandicoot");
    file(two, "two.txt", "kowari mulgara mulgara mulgara mulgara", "quoll bandicoot bandicoot bandicoot bandicoot");
    const words = { "kowari mulgara": ["kowari", "mulgara"], "quoll bandicoot": ["quoll", "bandicoot"] };
    for (const [q, each] of Object.entries(words)) {
      for (const word of each) {
        for (let i = 0; i < 25; i++) file(page.inB, `${SECRET}.txt`, q.startsWith("k") ? word : "", q.startsWith("q") ? word : "");
        for (const account of readers) expect(ids(await find(account, { q })), `${account}: ${word}`).toEqual([two, one]);
      }
    }
  });

  it("puts what they find in an order that nothing hidden changes", async () => {
    const { page } = tracker;
    const [one, two] = [await make("Numbat", page.a), await make("Bilby", page.a)];
    // The words of both are in each, as often the other way round: which is rarer elsewhere would decide.
    await write(one, paragraph(text("dugong dugong dugong dugong potoroo")));
    await write(two, paragraph(text("dugong potoroo potoroo potoroo potoroo")));
    sqlite().prepare("UPDATE pages SET updated_at = ? WHERE id IN (?, ?)").run(Date.now(), one, two);
    const asked = () => Promise.all(readers.map(async (account) => JSON.stringify(await find(account, { q: "dugong potoroo" }))));
    const before = await asked();
    expect(before[0]).toContain(one);
    const owners = ids(await find("O", { q: "dugong potoroo" }));
    for (const word of ["dugong", "potoroo"]) {
      const made = [];
      for (let i = 0; i < 25; i++) made.push(await make(`${SECRET} ${word} ${i}`, page.b));
      expect(await asked(), word).toEqual(before);
      if (word === "potoroo") expect(ids(await find("O", { q: "dugong potoroo" })).filter((id) => [one, two].includes(id))).toHaveLength(2);
      app.db.$client.prepare("DELETE FROM pages WHERE id IN (SELECT value FROM json_each(?))").run(JSON.stringify(made));
    }
    expect(owners).toHaveLength(2);
    // The words in a title come first, whenever it was changed.
    const three = await make("Dugong and potoroo", page.a);
    sqlite().prepare("UPDATE pages SET updated_at = 1000 WHERE id = ?").run(three);
    for (const account of readers) expect(ids(await find(account, { q: "dugong potoroo" }))[0], account).toBe(three);
  });
});

describe("the path above an item", () => {
  it("begins at the item, and has the id of the database only", async () => {
    const { page } = tracker;
    const read = async (account: Account, id: string) => ok(await as(account).get(`/api/pages/${id}`)).page as PageDetail;
    const look = async () => {
      for (const account of readers) {
        expect(await read(account, page.inA), account).toMatchObject({ breadcrumb: [], parentId: page.items });
        expect(
          (await read(account, page.below)).breadcrumb.map(({ title }) => title),
          account,
        ).toEqual(["Item of A"]);
      }
    };
    await look();
    // Also where the owner of the space decides about guests: then a page shared alone doesn't name what it is in.
    const { revision } = readPolicy(app.db, { kind: "instance" });
    patchPolicy(app.db, { kind: "instance" }, revision, { features: { guests: true } });
    try {
      await look();
      // Nothing of the kind for one item shared by itself, whose tracker isn't theirs.
      expect(await read("S", page.alone)).toMatchObject({ breadcrumb: [], parentId: null });
      usePartialDatabases(false);
      expect((await as("G").get(`/api/pages/${page.inA}`)).json().page?.parentId ?? null).toBeNull();
    } finally {
      patchPolicy(app.db, { kind: "instance" }, revision + 1, { features: { guests: null } });
    }
  });
});

describe(line("Backlinks, mentions, linked pages"), () => {
  it("are those of pages they read, on the web, in the graph and on the iPad", async () => {
    const { page } = tracker;
    const [from, hidden] = [await make("Links to it", page.a), await make(`${SECRET} links to it`, page.b)];
    const links = () =>
      paragraph(text("See "), titled(page.plain, "Plain item"), titled(page.inB, `${SECRET} link`), titled(page.inB, `${SECRET} link`, "pageMention"));
    for (const id of [from, hidden]) await write(id, links());
    const linkedOnDevice = async (account: Account) => {
      const found: Json[] = [];
      for (let cursor: unknown, more = true; more;) {
        const answer = ok(await device(account, "POST", "/api/mobile/v1/library/links", { cursor }));
        found.push(...answer.changes);
        cursor = answer.cursor;
        more = answer.more || answer.indexing;
      }
      return found.flatMap(({ op, link }) => (op === "upsert" && link.target === page.plain && link.backlink ? [link.source] : []));
    };
    for (const account of readers) {
      expect(ids(ok(await as(account).get(`/api/pages/${page.plain}/backlinks`)).pages), account).toEqual([from]);
      expect((await as(account).get(`/api/pages/${page.inB}/backlinks`)).statusCode).toBe(404);
      ok(await as(account).get("/api/pages/graph"));
      const onDevice = await linkedOnDevice(account);
      // Items reached through a project come to the iPad with its copy of them (C28.8).
      expect(onDevice, account).not.toContain(hidden);
    }
    expect(ids(ok(await as("O").get(`/api/pages/${page.plain}/backlinks`)).pages).sort()).toEqual([from, hidden].sort());
    await move(from, page.b);
    for (const account of readers) expect(ok(await as(account).get(`/api/pages/${page.plain}/backlinks`)).pages, account).toEqual([]);
  });
});

describe(line("Notices, e-mail, push, reminders"), () => {
  it("are of items they read, name nothing hidden, and are gone when the item is", async () => {
    const { page, client, ids: people, column } = tracker;
    const id = await make("Watched", page.a);
    const other = await make(`${SECRET} watched`, page.b);
    const inbox = async (account: Account) => {
      const answers = [
        await as(account).get("/api/notices?list=open"),
        await as(account).get("/api/comments/notifications"),
        await as(account).get("/api/notices/count"),
        await as(account).get("/api/reminders"),
      ];
      return { all: answers.map((answer) => ok(answer)), body: answers.map(({ body }) => body).join("\n") };
    };
    for (const account of ["G", "E", "V"] as const) {
      ok(await as(account).put(`/api/pages/${id}/watch`, { watching: true }));
      const [refused, unknown] = [
        await as(account).put(`/api/pages/${other}/watch`, { watching: true }),
        await as(account).put(`/api/pages/${randomUUID()}/watch`, { watching: true }),
      ];
      expect([refused.statusCode, refused.body]).toEqual([unknown.statusCode, unknown.body]);
      // Whom they are told of who watches it: people of the project.
      expect((await as(account).get(`/api/pages/${id}/watch`)).statusCode).toBe(200);
    }
    const before = await inbox("V");
    // A change that names something hidden, and one that only changes something hidden.
    ok(await client.O.patch(`/api/databases/${page.items}/rows/${id}`, { values: { [column.sprint]: [page.sprint] } }));
    ok(await client.O.patch(`/api/databases/${page.items}/rows/${other}`, { values: { [column.lead]: [people.V, people.O] } }));
    await app.eventDelivery.idle();
    await app.notices.tick(Date.now() + NOTICE_WAIT + 1000);
    expect((await inbox("V")).body).toBe(before.body);
    ok(await client.O.post(`/api/pages/${id}/comments`, { body: `See <@${people.V}>`, format: "markdown" }));
    ok(await client.O.patch(`/api/databases/${page.items}/rows/${id}`, { values: { [column.lead]: [people.V] } }));
    await app.eventDelivery.idle();
    await app.notices.tick(Date.now() + NOTICE_WAIT + 1000);
    expect((await inbox("V")).body).toContain(id);
    expect((await device("V", "POST", `${prefix}/snapshot`, { limit: 200 })).body).toContain(id);
    const push = await device("V", "POST", "/api/mobile/v1/push/pending", { incarnation: mobileGeneration(app.db) });
    expect(push.statusCode).toBeLessThan(500);
    // One that waits when the item goes away.
    ok(await client.O.post(`/api/pages/${id}/comments`, { body: `Again <@${people.V}>`, format: "markdown" }));
    await move(id, page.b);
    await app.eventDelivery.idle();
    await app.notices.tick(Date.now() + 2 * NOTICE_WAIT + 2000);
    const after = await inbox("V");
    expect(after.body).not.toContain(id);
    expect(after.all[2]!.unread).toBe(before.all[2]!.unread);
    expect((await device("V", "POST", `${prefix}/snapshot`, { limit: 200 })).body).not.toContain(id);
  });
});

describe(line("Token, MCP, plugin, assistant"), () => {
  const call = async (account: Account, tool: string, input: object) => {
    const answer = await tracker.assistant(account, tool, input);
    if (account !== "T" && account !== "O") withoutTrace(tracker, answer.body, `${account}'s assistant: ${tool}`);
    const data = answer.headers["content-type"]?.toString().startsWith("text/event-stream")
      ? JSON.parse(/^data: (.*)$/m.exec(answer.body)![1]!)
      : answer.json();
    return data.result as { isError?: boolean; content: { text: string }[] };
  };
  it("find and read what the account does", async () => {
    const { page } = tracker;
    for (const account of ["E", "V", "H"] as const) {
      const listed = JSON.parse((await call(account, "list_databases", {})).content[0]!.text) as Json[];
      const items = listed.find(({ id }) => id === page.items);
      expect(items, account).toEqual({
        id: page.items,
        title: "Items",
        icon: null,
        workspaceId: tracker.workspaceId,
        partial: true,
        createIn: account === "E" ? expect.arrayContaining([page.a, page.empty]) : account === "H" ? [page.a] : [],
      });
      expect(listed.map(({ id }) => id)).not.toContain(page.projects);
      expect((await call(account, "query_database", { databaseId: page.items })).content[0]!.text).toContain("Plain item");
      expect((await call(account, "search", { query: "Plain" })).content[0]!.text).toContain(page.plain);
      expect((await call(account, "read_page", { pageId: page.inA })).content[0]!.text).toContain("Item of A");
      expect((await call(account, "read_page", { pageId: itemKey })).content[0]!.text).toContain("Plain item");
      const [hidden, invented] = [await call(account, "read_page", { pageId: page.inB }), await call(account, "read_page", { pageId: randomUUID() })];
      expect(hidden).toEqual(invented);
      expect(hidden.isError).toBe(true);
      await call(account, "list_people", {});
      await call(account, "list_pages", { spaceId: tracker.workspaceId });
    }
    // Asked for as before, the tracker isn't named: whoever knows only whole databases gets those.
    for (const account of readers) {
      expect(
        ok(await as(account).get("/api/databases")).databases.map(({ id }: Json) => id),
        account,
      ).not.toContain(page.items);
      expect(
        ok(await as(account).get("/api/databases?partial=1")).databases.map(({ id }: Json) => id),
        account,
      ).toContain(page.items);
    }
    expect(ok(await as("S").get("/api/databases?partial=1")).databases).toEqual([]);
    // Not when the project is in the trash, or the tracker, and not while access to a part is switched off.
    const partial = async () => ok(await tracker.client.S.get("/api/databases?partial=1")).databases.map(({ id }: Json) => id) as string[];
    tracker.share("S", page.empty, "viewer");
    expect(await partial()).toEqual([page.items]);
    usePartialDatabases(false);
    expect(await partial()).toEqual([]);
    usePartialDatabases();
    const trashed = (id: string, at: number | null) => sqlite().prepare("UPDATE pages SET deleted_at = ? WHERE id = ?").run(at, id);
    for (const id of [page.empty, page.items]) {
      trashed(id, Date.now());
      expect(await partial()).toEqual([]);
      trashed(id, null);
      expect(await partial()).toEqual([page.items]);
    }
    tracker.unshare("S", page.empty);
    expect(await partial()).toEqual([]);
    // Whoever reads all of it gets it as before.
    expect([...partsOf(app.db, tracker.ids.T).keys()]).toEqual([]);
    expect(ok(await as("T").get("/api/databases?partial=1")).databases.find(({ id }: Json) => id === page.items)).not.toHaveProperty("partial");
  });
  it("a plugin that asks for an account is told of no hidden page", async () => {
    const { page, ids: people } = tracker;
    expect(getPageRole(app.db, people.V, page.plain)).toBe("viewer");
    expect(getPageRole(app.db, people.V, page.inB)).toBeNull();
  });
});

describe(line("Lists of databases, sidebar, home, favourites"), () => {
  it("have the project and what somebody opened, and lose an item that goes away", async () => {
    const { page } = tracker;
    const id = await make("Opened often", page.a);
    const lists = ["/api/pages/shared", "/api/pages/all", "/api/pages/templates", "/api/recent", "/api/favorites", "/api/databases"];
    for (const account of readers) {
      const reader = as(account);
      ok(await reader.post(`/api/pages/${id}/visit`, {}));
      ok(await reader.request("PUT", `/api/favorites/${id}`, {}));
      const [refused, unknown] = [
        await reader.request("PUT", `/api/favorites/${page.inB}`, {}),
        await reader.request("PUT", `/api/favorites/${randomUUID()}`, {}),
      ];
      expect([refused.statusCode, refused.body]).toEqual([unknown.statusCode, unknown.body]);
      const found: Record<string, string> = {};
      for (const list of lists) found[list] = (await (list === "/api/pages/all" ? tracker.client[account] : reader).get(list)).body;
      // It names the space of whatever is shared with somebody, as it always did.
      withoutTrace(tracker, found["/api/pages/all"]!.replaceAll(`"workspaceName":"${SECRET} space"`, ""), `${account}: all pages`);
      expect(found["/api/pages/shared"], account).toContain(page.a);
      expect(found["/api/pages/shared"]).not.toContain(page.plain);
      expect(found["/api/pages/all"]).not.toContain(page.plain);
      expect(found["/api/recent"]).toContain(id);
      expect(found["/api/favorites"]).toContain(id);
      if (account !== "G") ok(await reader.get("/api/home"));
    }
    await move(id, page.b);
    for (const account of readers) for (const list of lists) expect((await tracker.client[account].get(list)).body, `${account}: ${list}`).not.toContain(id);
  });
});

describe("Tasks of the items of a project", () => {
  const todo = (words: string, block = "one") =>
    ({ type: "taskList", content: [{ type: "taskItem", attrs: { checked: false, blockId: block }, content: [paragraph(text(words))] }] }) as never;
  const tasksOf = async (account: Account) => ok(await as(account).get("/api/tasks")).tasks as Json[];

  it("are in the list with those of the pages shared by themselves, also below an item, in the browser and on the iPad", async () => {
    const { page } = tracker;
    const [here, there] = [await make("To do", page.a), await make(`${SECRET} to do`, page.b)];
    await write(here, todo("Water the plants"));
    await write(there, todo(`${SECRET} plants`));
    await write(page.below, todo("Below the item"));
    await write(page.a, todo("On the project"));
    for (const account of readers) {
      const found = await tasksOf(account);
      expect(found.map(({ text }) => text).sort(), account).toEqual(["Below the item", "On the project", "Water the plants"]);
      expect(found.map(({ canEdit }) => canEdit)).toEqual(found.map(() => account === "E" || account === "H"));
      const frames = await device(account, "POST", `${prefix}/snapshot`, { limit: 200 });
      expect(frames.body, account).toContain("Water the plants");
    }
    expect((await tasksOf("S")).map(({ pageId }) => pageId)).toEqual([]);
    await move(here, page.b);
    for (const account of readers) {
      expect((await tasksOf(account)).map(({ text }) => text).sort(), account).toEqual(["Below the item", "On the project"]);
      expect((await device(account, "POST", `${prefix}/snapshot`, { limit: 200 })).body).not.toContain("Water the plants");
    }
  });

  it("are found with the same few questions for 400 items as for one", async () => {
    const { page, ids: people, column } = tracker;
    const count = async () => {
      const statement = Object.getPrototypeOf(sqlite().prepare("SELECT 1")) as Record<"all" | "get", (...params: unknown[]) => unknown>;
      const { all, get } = statement;
      let asked = 0;
      statement.all = function (...params) {
        asked++;
        return all.apply(this, params);
      };
      statement.get = function (...params) {
        asked++;
        return get.apply(this, params);
      };
      try {
        const { tasks } = listTasks(app.db, people.V);
        return { asked, tasks: tasks.length };
      } finally {
        Object.assign(statement, { all, get });
      }
    };
    const before = await count();
    app.db.transaction((tx) => {
      for (let i = 0; i < 400; i++) {
        const id = randomUUID();
        tx.insert(pages)
          .values({
            id,
            workspaceId: tracker.workspaceId,
            parentId: page.items,
            kind: "row",
            title: `Item ${i}`,
            position: 1000 + i,
            props: { [column.project]: [page.a] },
          })
          .run();
      }
      const some = randomUUID();
      tx.insert(pages)
        .values({
          id: some,
          workspaceId: tracker.workspaceId,
          parentId: page.items,
          kind: "row",
          title: "With one",
          position: 2000,
          props: { [column.project]: [page.a] },
        })
        .run();
      tx.insert(pageTasks)
        .values({ pageId: some, position: 0, blockId: "b", text: "x", checked: false, date: null, mentions: [], repeat: null, checkedAt: null })
        .run();
    });
    listTasks(app.db, people.V);
    const after = await count();
    expect(after.asked).toBeLessThanOrEqual(before.asked + 1);
    // An iPad is sent none rather than half of them when somebody has too many pages to look through.
    expect(() => listOrderedTasks(app.db, people.V, {}, new Date(), 300)).toThrow(TaskProjectionLimit);
    expect(listOrderedTasks(app.db, people.V, {}, new Date(), 3000).tasks).toHaveLength(after.tasks);
  });
});

describe(line("Items assigned to somebody, in Tasks"), () => {
  let state = "";
  const everyone = ["G", "E", "V", "H", "S"] as const;
  const rowsOf = async (account: Account, query = "") => ok(await as(account).get(`/api/tasks/rows${query}`)) as RowTasksResponse;
  const named = (tasks: RowTask[]) => tasks.map(({ title }) => title).sort();
  const nothing: RowTasksResponse = { tasks: [], done: [], more: false };
  const assigned = (values: Json = {}) => ({ [tracker.column.lead]: everyone.map((account) => tracker.ids[account]), ...values });

  beforeAll(async () => {
    const { client, page, column } = tracker;
    const inB = { when: { propertyId: column.project, isAnyOf: [page.b] } };
    const options = [
      { id: "open", name: "Open", color: "gray", group: "todo" },
      { id: "done", name: "Done", color: "green", group: "done" },
      { id: "done-b", name: `${SECRET} done in B`, color: "green", group: "done", ...inB },
    ];
    const made = ok(await client.O.post(`/api/databases/${page.items}/properties`, { name: "State", type: "status", config: { options } }));
    state = made.property.id;
    ok(await client.O.put(`/api/databases/${page.items}/task-columns`, { status: state, assignee: column.lead, due: null }));
  });

  it("are those of the project, with what it offers, and only the item itself for who has it alone", async () => {
    const { page, client } = tracker;
    await make("Assigned in A", page.a, assigned({ [state]: "open" }));
    await make(`${SECRET} assigned in B`, page.b, assigned({ [state]: "open" }));
    for (const id of [page.none, page.two, page.alone]) ok(await client.O.patch(`/api/databases/${page.items}/rows/${id}`, { values: assigned() }));
    for (const account of readers) {
      const { tasks, done, more } = await rowsOf(account);
      expect(named(tasks), account).toEqual(["Assigned in A", "Item shared alone"]);
      expect([done, more], account).toEqual([[], false]);
      const edits = account === "E" || account === "H";
      for (const task of tasks) {
        expect(task, account).toMatchObject({ canEdit: edits, project: { id: page.a, title: "Project A" }, database: { id: page.items, title: "Items" } });
        expect(
          task.finish.map(({ name }) => name),
          account,
        ).toEqual(edits ? ["Done"] : []);
      }
      // All that can't be read comes after these two, or would.
      expect((await rowsOf(account, "?limit=2")).more, account).toBe(false);
      expect((await rowsOf(account, "?limit=1")).more, account).toBe(true);
    }
    const alone = await rowsOf("S");
    expect(named(alone.tasks)).toEqual(["Item shared alone"]);
    expect(alone.tasks[0]).not.toHaveProperty("database");
    expect(alone.tasks[0]).not.toHaveProperty("project");
    expect(alone.more).toBe(false);
  });

  it("are gone with the item, the share and the setting, and come back with them", async () => {
    const { page } = tracker;
    const moving = await make("Assigned and moved", page.a, assigned());
    const has = async (account: Account) => named((await rowsOf(account)).tasks).includes("Assigned and moved");
    for (const account of readers) expect(await has(account), account).toBe(true);
    await move(moving, page.b);
    for (const account of everyone) expect(await has(account), account).toBe(false);
    await move(moving, page.a);
    expect(await has("V")).toBe(true);
    tracker.unshare("V", page.a);
    try {
      expect(await rowsOf("V")).toEqual(nothing);
    } finally {
      tracker.share("V", page.a, "viewer");
    }
    sqlite().prepare("UPDATE pages SET deleted_at = 1 WHERE id = ?").run(page.a);
    try {
      for (const account of readers) expect(named((await rowsOf(account)).tasks), account).not.toContain("Assigned and moved");
    } finally {
      sqlite().prepare("UPDATE pages SET deleted_at = NULL WHERE id = ?").run(page.a);
    }
    expect(await has("V")).toBe(true);
  });

  it("can be ticked by who may edit them, and what isn't theirs answers like what isn't there", async () => {
    const { page } = tracker;
    const here = await make("Assigned to be done", page.a, assigned({ [state]: "open" }));
    const there = await make(`${SECRET} to be done`, page.b, assigned({ [state]: "open" }));
    const tick = (account: Account, id: string, to = "done") => as(account).patch(`/api/databases/${page.items}/rows/${id}`, { values: { [state]: to } });
    const missing = await tick("E", randomUUID());
    expect(missing.statusCode).toBe(404);
    for (const account of everyone) expect((await tick(account, there)).body, account).toBe(missing.body);
    for (const account of ["G", "V", "S"] as const) expect((await tick(account, here)).body, account).toBe(missing.body);
    expect((await tick("E", here, "done-b")).statusCode).toBe(400);
    ok(await tick("E", here));
    for (const account of readers)
      expect(
        (await rowsOf(account)).done.map(({ id }) => id),
        account,
      ).toEqual([here]);
  });

  it("say nothing of an item that was done before it came to the project", async () => {
    const { page } = tracker;
    const came = await make("Done elsewhere", page.b, assigned({ [state]: "open" }));
    ok(await tracker.client.O.patch(`/api/databases/${page.items}/rows/${came}`, { values: { [state]: "done" } }));
    await new Promise((done) => setTimeout(done, 5));
    await move(came, page.a);
    const doneBy = async (account: Account) => (await rowsOf(account)).done.map(({ id }) => id);
    for (const account of readers) expect(await doneBy(account), account).not.toContain(came);
    ok(await tracker.client.E.patch(`/api/databases/${page.items}/rows/${came}`, { values: { [state]: "open" } }));
    ok(await tracker.client.E.patch(`/api/databases/${page.items}/rows/${came}`, { values: { [state]: "done" } }));
    for (const account of readers) expect(await doneBy(account), account).toContain(came);
  });

  it("are, while access to a part is switched off, what a role on the page of an item gives", async () => {
    const { page, ids: people } = tracker;
    const before = Object.fromEntries(await Promise.all(everyone.map(async (account) => [account, (await rowsOf(account)).tasks.map(({ id }) => id).sort()])));
    usePartialDatabases(false);
    for (const account of everyone) {
      const { tasks } = ok(await tracker.client[account].get("/api/tasks/rows")) as RowTasksResponse;
      expect(tasks.map(({ id }) => id).sort(), account).toEqual(before[account]);
      for (const { id } of tasks) expect(getPageRole(app.db, people[account], id), account).not.toBeNull();
      for (const task of tasks) expect(task.database, account).toBeUndefined();
    }
    expect(before.S).toEqual([page.alone]);
  });

  it("cost the same few questions for 400 items as for one", async () => {
    const { page, ids: people, workspaceId } = tracker;
    const count = () => {
      const statement = Object.getPrototypeOf(sqlite().prepare("SELECT 1")) as Record<"all" | "get", (...params: unknown[]) => unknown>;
      const spies = [vi.spyOn(statement, "all"), vi.spyOn(statement, "get")];
      try {
        const { tasks } = listRowTasks(app.db, people.V, { limit: 2000 });
        return { asked: spies.reduce((sum, { mock }) => sum + mock.calls.length, 0), tasks: tasks.length };
      } finally {
        for (const spy of spies) spy.mockRestore();
      }
    };
    count();
    const before = count();
    app.db.transaction((tx) => {
      for (let i = 0; i < 400; i++)
        tx.insert(pages)
          .values({
            id: randomUUID(),
            workspaceId,
            parentId: page.items,
            kind: "row",
            title: "One",
            props: { [tracker.column.project]: [page.a], ...assigned() },
          })
          .run();
    });
    count();
    const after = count();
    expect(after.tasks).toBe(before.tasks + 400);
    expect(after.asked).toBeLessThanOrEqual(before.asked + 2);
  });
});

it("tests every line of the matrix that names this suite", () => {
  expect([...tested].sort()).toEqual(matrix.flatMap(({ place, suite }) => (suite === "finds" ? [place] : [])).sort());
});
