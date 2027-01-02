import { setTimeout as delay } from "node:timers/promises";
import {
  MOBILE_CATALOG_FINGERPRINT_VERSION,
  mobileCatalogChangesSchema,
  mobileCatalogSnapshotSchema,
  mobileLibraryLinksPageSchema,
  type MobileCatalogChange,
  type MobileCatalogEntry,
  type MobileCatalogWatermark,
  type MobileLibraryLinksPage,
} from "@nibloft/shared";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from "vitest";
import { setAccessColumn } from "../src/access-columns.js";
import { writeContent } from "../src/collab.js";
import { pageVisits } from "../src/db/schema.js";
import { catalogRelevance } from "../src/mobile/changes/relevance.js";
import { deviceCredential } from "../src/mobile/sessions/store.js";
import { libraryMetadataPublisher } from "../src/mobile/library/metadata.js";
import { CATALOG_DIGEST_INTERVAL_MS } from "../src/mobile/changes/store.js";
import { applyChanges, baselineOf, entryKey, ordered } from "./fixtures/mobile-changes.js";
import { makeApp, usePartialDatabases } from "./helpers.js";
import { makeLeakTracker, SECRET, withoutTrace, type LeakTracker } from "./project-leaks-data.js";
import { matrix, type Account } from "./project-leaks-matrix.js";
import { body, line as paragraph, text, titled } from "./stored-links.js";

/**
 * The list of pages on the iPad of somebody with one project, and the links between them. A stored list is brought up to
 * date in two ways here each time: by the changes the server tells of, and by reading it anew. Both must give the same, so a
 * change that the journal doesn't tell the right people of is found. In a file of its own, as it moves items and shares.
 */

// Each step asks for everybody's list twice, so the usual five seconds are short on a busy machine.
vi.setConfig({ testTimeout: 30_000, hookTimeout: 60_000 });

let app: FastifyInstance;
let tracker: LeakTracker;
type Json = Record<string, any>;
type Page = Extract<MobileCatalogEntry, { type: "page" }>;

const catalog = "/api/mobile/v1/catalog";
const readers = ["G", "E", "V", "H"] as const;
const everybody = [...readers, "S", "T", "O"] as const;
const sqlite = () => app.db.$client;
const run = (sql: string, ...params: unknown[]) =>
  sqlite()
    .prepare(sql)
    .run(...params);
const ok = (answer: LightMyRequestResponse): Json => {
  expect(answer.statusCode, answer.body).toBe(200);
  return answer.json();
};
/**
 * The time goes on between two questions: a server that has just compared a list waits before it does so again, and a list
 * can be read anew ten times a minute.
 */
let later = 0;
const now = Date.now;
const wait = (ms: number) => void (later += ms);
const starts = new Map<string, number[]>();
function startsAnew(what: string) {
  const last = starts.get(what) ?? [];
  const tenth = last.at(-10);
  if (tenth !== undefined) wait(Math.max(0, tenth + 61_000 - Date.now()));
  starts.set(what, [...last, Date.now()]);
}

const start = async () => {
  app = await makeApp(undefined, { RATE_LIMIT: "false" });
  tracker = await makeLeakTracker(app);
  await tracker.followProjects();
};
beforeAll(() => void vi.spyOn(Date, "now").mockImplementation(() => now() + later));
beforeEach(() => usePartialDatabases());
afterAll(() => {
  usePartialDatabases(false);
  vi.restoreAllMocks();
});

const tested = new Set<string>();
const line = (place: string) => {
  tested.add(place);
  return place;
};

/** Every answer of somebody with a part is looked through. */
async function device(account: Account, method: "GET" | "POST", url: string, payload?: Json) {
  const headers = await tracker.device(account);
  // Signed in once, for as long as this takes.
  run("UPDATE mobile_device_sessions SET access_expires_at = absolute_expires_at WHERE user_id = ?", tracker.ids[account]);
  const answer = await app.inject({ method, url, payload, headers });
  if (account !== "T" && account !== "O") withoutTrace(tracker, `${JSON.stringify(answer.headers)}\n${answer.body}`, `${account}: ${method} ${url}`);
  return answer;
}

/** What today's app asks for, and the oldest form of it. */
const forms = {
  new: { query: "&sidebarVersion=2&libraryMetadata=1&extendedRevisions=1", body: { sidebarVersion: 2, libraryMetadata: 1, extendedRevisions: true } },
  old: { query: "", body: {} },
};
type Form = keyof typeof forms;
async function snapshot(account: Account, form: Form = "new", limit = 500) {
  const entries: MobileCatalogEntry[] = [];
  let watermark: MobileCatalogWatermark;
  startsAnew(`pages of ${account}`);
  for (let cursor: string | null = ""; cursor !== null;) {
    const answer = ok(await device(account, "GET", `${catalog}/snapshot?limit=${limit}${forms[form].query}${cursor && `&cursor=${cursor}`}`));
    const part = mobileCatalogSnapshotSchema.parse(answer);
    entries.push(...part.entries);
    ({ watermark, nextCursor: cursor } = part);
  }
  return { entries, watermark: watermark! };
}
const pagesIn = (entries: MobileCatalogEntry[]) => entries.filter((entry): entry is Page => entry.type === "page");
const idsIn = (entries: MobileCatalogEntry[]) => pagesIn(entries).map(({ id }) => id);

/** The list of pages that a device stores, and what it learns of when it asks for the changes. */
async function stored(account: Account, form: Form = "new") {
  let { entries, watermark } = await snapshot(account, form);
  return {
    ids: () => idsIn(entries),
    entries: () => entries as Json[],
    async sync() {
      wait(CATALOG_DIGEST_INTERVAL_MS);
      const changes: MobileCatalogChange[] = [];
      const ask = { ...forms[form].body, fingerprintVersion: MOBILE_CATALOG_FINGERPRINT_VERSION, limit: 500 };
      let input: Json = { ...ask, watermark, baseline: baselineOf(entries) };
      let mark: MobileCatalogWatermark | null = null;
      while (!mark) {
        const answer = mobileCatalogChangesSchema.parse(ok(await device(account, "POST", `${catalog}/changes`, input)));
        changes.push(...answer.changes);
        mark = answer.watermark;
        input = { ...ask, cursor: answer.cursor };
      }
      const before = entries;
      entries = applyChanges(entries, changes);
      watermark = mark;
      // What the journal told is all there is to know.
      expect(ordered(entries), account).toEqual(ordered((await snapshot(account, form)).entries));
      const keys = new Set(entries.map(entryKey));
      const had = new Set(before.map(entryKey));
      return {
        gone: idsIn(before.filter((entry) => !keys.has(entryKey(entry)))),
        came: idsIn(entries.filter((entry) => !had.has(entryKey(entry)))),
        changes: changes.length,
      };
    },
  };
}
const nothing = { gone: [], came: [], changes: 0 };

type Link = { source: string; target: string };
async function links(account: Account, cursor?: unknown) {
  const changes: MobileLibraryLinksPage["changes"] = [];
  if (!cursor) startsAnew(`links of ${account}`);
  for (let more = true; more;) {
    const answer = mobileLibraryLinksPageSchema.parse(ok(await device(account, "POST", "/api/mobile/v1/library/links", { cursor })));
    changes.push(...answer.changes);
    ({ cursor, more } = answer);
    if (answer.indexing) {
      more = true;
      await delay(20);
    }
  }
  return { changes, cursor };
}
/** The same for the links: told one by one, and read anew. */
async function storedLinks(account: Account) {
  const known = new Map<string, Link>();
  const apply = (changes: MobileLibraryLinksPage["changes"]) => {
    for (const change of changes) {
      if (change.op === "upsert") known.set(change.link.id, change.link);
      else known.delete(change.id);
    }
  };
  const all = () => [...known.values()].map(({ source, target }) => `${source} ${target}`).sort();
  let { changes, cursor } = await links(account);
  apply(changes);
  return {
    all,
    has: (source: string, target: string) => all().includes(`${source} ${target}`),
    async sync() {
      ({ changes, cursor } = await links(account, cursor));
      apply(changes);
      const told = all();
      const count = changes.length;
      ({ changes, cursor } = await links(account));
      known.clear();
      apply(changes);
      expect(told, account).toEqual(all());
      return count;
    },
  };
}

/** Whether what was written to the journal meanwhile makes the server look at somebody's list again. */
async function concerns(account: Account, change: () => unknown) {
  const { principal } = deviceCredential(app.db, (await tracker.device(account)).authorization!.slice("Bearer ".length));
  const last = () => String(sqlite().prepare("SELECT coalesce(max(seq), 0) FROM mobile_catalog_changes").pluck().get());
  const since = last();
  await change();
  return catalogRelevance(app.db)(principal!, since, last(), 2);
}

let made = 0;
/** An item with a page below it. */
async function item(project: string | null, title = "Item", below: string | null = "Page below") {
  const { client, page, column, workspaceId } = tracker;
  const name = `${title} ${++made}`;
  const values = project ? { [column.project]: [project] } : {};
  const id = ok(await client.O.post(`/api/databases/${page.items}/rows`, { title: name, values })).row.id as string;
  return { id, below: below === null ? "" : await client.O.createPage(workspaceId, `${below} ${made}`, id) };
}
const move = async (id: string, project: string | null) =>
  void ok(await tracker.client.O.patch(`/api/databases/${tracker.page.items}/rows/${id}`, { values: { [tracker.column.project]: project ? [project] : [] } }));
const trash = async (id: string) => void ok(await tracker.client.O.delete(`/api/pages/${id}`));
const restore = async (id: string) => void ok(await tracker.client.O.post(`/api/pages/${id}/restore`));
const setting = (on: boolean) => app.db.transaction((tx) => setAccessColumn(tx, tracker.ids.O, tracker.page.items, on ? tracker.column.project : null));

describe(line("The iPad's list of pages, with subpages of items, and its library links"), () => {
  beforeAll(start, 60_000);
  afterAll(() => app.close());

  it.each(["new", "old"] as const)("holds the project, its part of the tracker and the pages below its items, in the %s form", async (form) => {
    const { page } = tracker;
    const own: Partial<Record<Account, string[]>> = { G: [page.reports], E: [page.reports, page.elsewhere] };
    const roles = { G: "commenter", E: "editor", V: "viewer", H: "editor" } as const;
    for (const account of readers) {
      const { entries } = await snapshot(account, form, 2);
      const projects = account === "H" ? [page.a] : [page.a, page.empty];
      expect(idsIn(entries).sort(), account).toEqual([...projects, page.items, page.below, ...(own[account] ?? [])].sort());
      const [part, below] = [page.items, page.below].map((id) => pagesIn(entries).find((entry) => entry.id === id)!);
      // No place, edit version or dates of it: changes to the rest of it would show in them.
      expect(part, account).toEqual({
        type: "page",
        id: page.items,
        workspaceId: tracker.workspaceId,
        parentId: null,
        kind: "database",
        pageType: null,
        title: "Items",
        icon: null,
        position: 0,
        role: "viewer",
        tree: null,
        partial: true,
        ...(form === "new" && { locked: false, editVersion: 0 }),
      });
      expect(below, account).toMatchObject({ title: "Below", role: roles[account], parentId: null, tree: null });
      expect(below).not.toHaveProperty("partial");
      // In the sidebar stands what is shared itself, and nothing that comes with it.
      const inSidebar = pagesIn(entries).filter(({ tree }) => tree);
      // By their database they open with their fields, though it isn't listed.
      for (const id of projects) expect(inSidebar.find((entry) => entry.id === id), account).toMatchObject({ kind: "row", parentId: page.projects });
      expect(inSidebar.map(({ id }) => id).sort(), account).toEqual([...projects, ...(own[account] ?? [])].sort());
    }
    expect(idsIn((await snapshot("S", form)).entries).sort()).toEqual([page.alone, page.elsewhere].sort());
    for (const account of ["T", "O"] as const) {
      const pages = pagesIn((await snapshot(account, form)).entries);
      expect(pages.filter((entry) => entry.partial)).toEqual([]);
      expect(pages.map(({ id }) => id)).toEqual(expect.arrayContaining([page.items, page.below, page.belowB]));
    }
    // The whole tracker as a viewer, and project A as an editor.
    const ofT = pagesIn((await snapshot("T", form)).entries);
    expect([page.items, page.below, page.belowB].map((id) => ofT.find((entry) => entry.id === id)?.role)).toEqual(["viewer", "editor", "viewer"]);
  });

  it("holds the items of their project that they starred, opened or chose as their home, until these leave it", async () => {
    const { page, client, ids } = tracker;
    const [starred, plain, opened] = [await item(page.a), await item(page.a, "Plain", null), await item(page.a, "Opened", null)];
    const list = await stored("E");
    for (const id of [starred.id, plain.id, opened.id]) expect(list.ids()).not.toContain(id);
    ok(await client.E.put(`/api/favorites/${starred.id}`, {}));
    app.db.insert(pageVisits).values({ userId: ids.E, pageId: opened.id, visitedAt: new Date() }).run();
    run("UPDATE users SET home_page_id = ?, capture_target = ? WHERE id = ?", plain.id, JSON.stringify({ pageId: starred.id }), ids.E);
    expect((await list.sync()).came.sort()).toEqual([starred.id, plain.id, opened.id].sort());
    const entries = list.entries();
    for (const { id } of [starred, plain, opened])
      expect(entries.find((entry) => entry.type === "page" && entry.id === id)).toMatchObject({
        kind: "row",
        role: "editor",
        parentId: page.items,
        position: 0,
        // Not in the sidebar: only the project itself is there.
        tree: null,
      });
    expect(entries.find((entry) => entry.type === "page" && entry.id === starred.below)).toMatchObject({ parentId: starred.id, tree: null });
    expect(entries.find(({ type }) => type === "sidebar")).toMatchObject({ homePageId: plain.id, captureTargetPageId: starred.id });
    const named = (type: string) => entries.filter((entry) => entry.type === type).map(({ pageId }) => pageId);
    expect([named("favorite"), named("recent")]).toEqual([[starred.id], [opened.id]]);

    for (const { id } of [starred, plain, opened]) await move(id, page.b);
    expect((await list.sync()).gone.sort()).toEqual([starred.id, starred.below, plain.id, opened.id].sort());
    const without = list.entries();
    expect(without.find(({ type }) => type === "sidebar")).toMatchObject({ homePageId: null, captureTargetPageId: null });
    expect(without.filter(({ type }) => type === "favorite" || type === "recent")).toEqual([]);
    await move(starred.id, page.a);
    expect((await list.sync()).came.sort()).toEqual([starred.id, starred.below].sort());
    run("UPDATE users SET home_page_id = NULL, capture_target = NULL WHERE id = ?", ids.E);
    run("DELETE FROM favorites WHERE user_id = ?", ids.E);
    run("DELETE FROM page_visits WHERE user_id = ?", ids.E);
    for (const { id } of [starred, plain, opened]) await trash(id);
  });

  it("gives somebody who reads the whole tracker the items they starred, and no others", async () => {
    const { page, client, ids } = tracker;
    const rows = async () => pagesIn((await snapshot("T")).entries).filter(({ kind }) => kind === "row");
    const before = (await rows()).map(({ id }) => id);
    expect(before).toEqual([page.a]);
    const [starredPlain, opened, chosen] = [await item(page.a, "Starred", null), await item(page.a, "Opened", null), await item(page.a, "Chosen", null)];
    for (const id of [page.inA, page.inB, starredPlain.id]) ok(await client.T.put(`/api/favorites/${id}`, {}));
    app.db.insert(pageVisits).values({ userId: ids.T, pageId: opened.id, visitedAt: new Date() }).run();
    run("UPDATE users SET home_page_id = ? WHERE id = ?", chosen.id, ids.T);
    const starred = (await rows()).filter(({ id }) => id !== page.a);
    expect(starred.map(({ id, role, parentId }) => [id, role, parentId]).sort()).toEqual(
      [
        [page.inA, "editor", page.items],
        [page.inB, "viewer", page.items],
        // None of these has a page below it.
        [starredPlain.id, "editor", page.items],
        [opened.id, "editor", page.items],
        [chosen.id, "editor", page.items],
      ].sort(),
    );
    run("DELETE FROM page_visits WHERE user_id = ?", ids.T);
    run("UPDATE users SET home_page_id = NULL WHERE id = ?", ids.T);
    run("DELETE FROM favorites WHERE user_id = ?", ids.T);
  });

  it("gives an item shared by itself, too, with the better of the two roles", async () => {
    const { page, share, unshare } = tracker;
    const both = await item(page.a);
    const plain = await item(page.a, "Plain", null);
    for (const { id } of [both, plain]) {
      share("V", id, "editor");
      share("E", id, "viewer");
    }
    for (const account of ["V", "E"] as const) {
      const { entries } = await snapshot(account);
      for (const id of [both.id, both.below, plain.id]) expect(pagesIn(entries).find((entry) => entry.id === id)?.role, account).toBe("editor");
      const lists = await stored(account);
      await move(both.id, page.b);
      const { came, gone } = await lists.sync();
      expect([came, gone]).toEqual([[], []]);
      const now = pagesIn((await snapshot(account)).entries).filter(({ id }) => id === both.id || id === both.below);
      expect(now.map(({ role }) => role)).toEqual(account === "V" ? ["editor", "editor"] : ["viewer", "viewer"]);
      await move(both.id, page.a);
      unshare(account, both.id);
      unshare(account, plain.id);
    }
  });

  it("tells nothing of what changes in the rest of the tracker", async () => {
    const { page, client, column, workspaceId } = tracker;
    const hidden = await item(page.b, SECRET, SECRET);
    const lists = new Map<Account, Awaited<ReturnType<typeof stored>>>();
    const linked = new Map<Account, unknown>();
    const raw = new Map<Account, string>();
    // When a page was last edited is told a minute later.
    const tellDates = () => libraryMetadataPublisher(app.db)(Number.MAX_SAFE_INTEGER);
    tellDates();
    for (const account of readers) {
      lists.set(account, await stored(account));
      linked.set(account, (await links(account)).cursor);
      raw.set(account, JSON.stringify(await snapshot(account)));
    }
    ok(await client.O.patch(`/api/pages/${hidden.below}`, { title: `${SECRET} renamed` }));
    await client.O.createPage(workspaceId, `${SECRET} another`, hidden.id);
    await move(hidden.id, page.unshared);
    await move(hidden.id, null);
    await trash(hidden.below);
    await move(hidden.id, page.b);
    ok(await client.O.post(`/api/databases/${page.items}/properties`, { name: `${SECRET} new column`, type: "text" }));
    ok(await client.O.patch(`/api/databases/${page.items}/rows/${page.inB}`, { values: { [column.estimate]: 5 } }));
    ok(await client.O.patch(`/api/pages/${page.b}`, { title: `${SECRET} project B, renamed` }));
    await trash(page.unshared);
    await restore(page.unshared);
    ok(await client.O.patch(`/api/pages/${page.items}`, { cover: "gradient:sunset" }));
    expect(tellDates()).toBeGreaterThan(0);
    for (const account of readers) {
      expect(await lists.get(account)!.sync(), account).toEqual(nothing);
      expect(JSON.stringify(await snapshot(account)), account).toBe(raw.get(account));
      const answer = ok(await device(account, "POST", "/api/mobile/v1/library/links", { cursor: linked.get(account) }));
      expect(answer, account).toMatchObject({ cursor: linked.get(account), changes: [], revalidating: false });
    }
  });

  it("tells nothing of a project's items to somebody who has the list of projects, or a page below the project", async () => {
    const { page, client, ids, share, unshare, workspaceId } = tracker;
    const notes = await client.O.createPage(workspaceId, "Notes of A", page.a);
    const [inside, outside, bare] = [await item(page.a, SECRET, SECRET), await item(page.b, SECRET, SECRET), await item(page.a, SECRET, null)];
    const shares = app.db.$client.prepare("SELECT page_id FROM page_permissions WHERE user_id = ?").pluck().all(ids.S) as string[];
    for (const id of shares) unshare("S", id);
    for (const [given, role] of [
      [page.projects, "viewer"],
      [notes, "editor"],
    ] as const) {
      share("S", given, role);
      const ask = async (cursor: unknown) => ok(await device("S", "POST", "/api/mobile/v1/library/links", { cursor }));
      const { cursor } = await links("S");
      const changes: Record<string, () => unknown> = {
        "an item leaves it": () => move(inside.id, page.b),
        "an item comes": () => move(inside.id, page.a),
        "an item gets a page": () => client.O.createPage(workspaceId, SECRET, inside.id),
        "a page is put below an item": async () => void ok(await client.O.post(`/api/pages/${outside.below}/move`, { parentId: bare.id })),
        "and taken away": async () => void ok(await client.O.post(`/api/pages/${outside.below}/move`, { parentId: outside.id })),
        "the setting goes": () => setting(false),
        "the setting comes": () => setting(true),
      };
      for (const [what, change] of Object.entries(changes)) {
        const about = `${what}, with ${given === notes ? "a page below the project" : "the list of projects"}`;
        // Nothing to send is not enough: the time it takes to find that out would tell, too.
        expect(await concerns("S", change), about).toBe(false);
        expect(await ask(cursor), about).toMatchObject({ cursor, changes: [], revalidating: false });
      }
      unshare("S", given);
    }
    // Whoever has the project itself is told, also through a group.
    for (const account of readers) {
      expect(await concerns(account, () => move(inside.id, page.b)), account).toBe(true);
      expect(await concerns(account, () => move(inside.id, page.a)), account).toBe(true);
      expect(await concerns(account, () => setting(false)), account).toBe(true);
      expect(await concerns(account, () => setting(true)), account).toBe(true);
    }
    share("S", page.alone, "editor");
    share("S", page.elsewhere, "editor");
    for (const id of [notes, inside.id, outside.id, bare.id]) await trash(id);
  });

  it("gives proofs for what they read, and none that tell more of the tracker", async () => {
    const { page } = tracker;
    for (const account of readers) {
      const ask = async (ids: string[]) => ok(await device(account, "POST", `${catalog}/revisions`, { ids, extendedRevisions: true })).pages as Json[];
      expect(
        (await ask([page.below, page.belowB, page.items, page.inB, "made-up"])).map(({ id }) => id),
        account,
      ).toEqual([page.below]);
      const answer = ok(
        await device(account, "POST", `${catalog}/changes`, {
          ...forms.new.body,
          fingerprintVersion: MOBILE_CATALOG_FINGERPRINT_VERSION,
          limit: 500,
          ...(await (async () => {
            const { entries, watermark } = await snapshot(account);
            const list = entries.filter((entry) => !(entry.type === "page" && entry.partial));
            // As if the device had not got the part: the server sends it, without proofs.
            return { watermark, baseline: baselineOf([...list, { ...(pagesIn(entries).find((entry) => entry.partial) as Page), title: "Old" }]) };
          })()),
        }),
      );
      // Nothing changed since, so nothing is compared either.
      expect(answer.changes, account).toEqual([]);
      for (const url of [`${catalog}/trash`, "/api/mobile/v1/library/saved-searches"]) ok(await device(account, "GET", url));
    }
    const list = await stored("E");
    ok(await tracker.client.O.patch(`/api/pages/${page.items}`, { icon: "🧭" }));
    wait(CATALOG_DIGEST_INTERVAL_MS);
    const { entries, watermark } = await snapshot("V");
    ok(await tracker.client.O.patch(`/api/pages/${page.items}`, { title: "Items", icon: null }));
    const answer = ok(
      await device("V", "POST", `${catalog}/changes`, {
        ...forms.new.body,
        fingerprintVersion: MOBILE_CATALOG_FINGERPRINT_VERSION,
        limit: 500,
        watermark,
        baseline: baselineOf(entries),
      }),
    );
    const sent = answer.changes.filter((change: Json) => change.type === "upsert");
    expect(sent).toEqual([{ type: "upsert", entry: expect.objectContaining({ id: page.items, partial: true, icon: null }) }]);
    expect(await list.sync()).toEqual(nothing);
  });

  it("gives links between the pages they can read only", async () => {
    const { page } = tracker;
    const [one, two, other] = [await item(page.a), await item(page.a), await item(page.b, SECRET, SECRET)];
    const to = (...ids: string[]) => body(paragraph(text("See "), ...ids.map((id) => titled(id, `${SECRET} link`))));
    await writeContent(app.collab, app.db, one.below, to(two.below, two.id, other.below, page.a));
    await writeContent(app.collab, app.db, one.id, to(two.below));
    await writeContent(app.collab, app.db, other.below, to(one.below));
    const lists = new Map<Account, Awaited<ReturnType<typeof storedLinks>>>();
    for (const account of everybody) lists.set(account, await storedLinks(account));
    for (const account of readers) {
      const mine = lists
        .get(account)!
        .all()
        .filter((pair) => [one.id, one.below, two.id, two.below, other.id, other.below].some((id) => pair.includes(id)));
      expect(mine, account).toEqual(
        [...[two.below, two.id, page.a].map((id) => `${one.below} ${id}`), `${one.id} ${two.below}`, `${two.id} ${two.below}`].sort(),
      );
    }
    expect(lists.get("S")!.all().join()).not.toContain(one.below);
    for (const account of ["T", "O"] as const) expect(lists.get(account)!.has(one.id, two.below) && lists.get(account)!.has(other.below, one.below)).toBe(true);
    await move(one.id, page.b);
    await move(other.id, page.a);
    for (const account of everybody) await lists.get(account)!.sync();
    for (const account of readers) {
      expect(lists.get(account)!.has(one.below, two.below), account).toBe(false);
      expect(
        lists
          .get(account)!
          .all()
          .some((pair) => pair.startsWith(other.below)),
      ).toBe(false);
    }
    // Both in the project again, and a page put below an item that had none.
    await move(one.id, page.a);
    const late = await item(page.a, "Late", null);
    const below = await tracker.client.O.createPage(tracker.workspaceId, "First below", late.id);
    await writeContent(app.collab, app.db, below, to(one.below));
    for (const account of everybody) await lists.get(account)!.sync();
    for (const account of readers) {
      expect(lists.get(account)!.has(one.below, two.below), account).toBe(true);
      expect(lists.get(account)!.has(below, one.below), account).toBe(true);
    }
    const from = await tracker.client.O.createPage(tracker.workspaceId, "Put below it later");
    await writeContent(app.collab, app.db, from, to(one.below));
    for (const account of everybody) await lists.get(account)!.sync();
    ok(await tracker.client.O.post(`/api/pages/${from}/move`, { parentId: late.id }));
    for (const account of everybody) await lists.get(account)!.sync();
    for (const account of readers) expect(lists.get(account)!.has(from, one.below), account).toBe(true);
    for (const { id } of [one, two, other, late]) await trash(id);
  });
});

/** One test for each line of the table "The journal" of the plan, and for each case it names. */
describe("what the journal tells", () => {
  const lists = new Map<Account, Awaited<ReturnType<typeof stored>>>();
  const linked = new Map<Account, Awaited<ReturnType<typeof storedLinks>>>();
  let inA: Awaited<ReturnType<typeof item>>;
  let inB: Awaited<ReturnType<typeof item>>;
  /** B is shared with V too, by `share`: a reader of both projects, with another role in each. */
  beforeAll(async () => {
    await start();
    inA = await item(tracker.page.a);
    inB = await item(tracker.page.b);
    // Links between the pages below items, so that those come and go with them.
    for (const [from, to] of [
      [inA.below, tracker.page.below],
      [tracker.page.below, inA.below],
      [inB.below, tracker.page.belowB],
      [inB.below, inA.below],
    ] as const)
      await writeContent(app.collab, app.db, from, body(paragraph(text("See "), titled(to, `${SECRET} link`))));
    for (const account of everybody) {
      lists.set(account, await stored(account));
      linked.set(account, await storedLinks(account));
    }
  }, 60_000);
  afterAll(() => app.close());
  /** What everybody is told since the last time, each also compared with a new list. */
  async function told() {
    const all = {} as Record<Account, Awaited<ReturnType<Awaited<ReturnType<typeof stored>>["sync"]>>>;
    for (const account of everybody) {
      all[account] = await lists.get(account)!.sync();
      await linked.get(account)!.sync();
    }
    return all;
  }
  const expectReaders = (all: Awaited<ReturnType<typeof told>>, expected: { came?: string[]; gone?: string[] }, among: readonly Account[] = readers) => {
    for (const account of among) {
      expect(all[account].came.sort(), `${account}: came`).toEqual([...(expected.came ?? [])].sort());
      expect(all[account].gone.sort(), `${account}: gone`).toEqual([...(expected.gone ?? [])].sort());
    }
  };

  describe("a pointer comes or goes", () => {
    it("an item is moved: its subpage goes from the old readers and comes to the new ones", async () => {
      const { page } = tracker;
      await move(inA.id, page.b);
      await move(inB.id, page.a);
      const all = await told();
      expectReaders(all, { came: [inB.below], gone: [inA.below] });
      expect([all.S, all.O.came, all.O.gone]).toEqual([nothing, [], []]);
      await move(inA.id, page.a);
      await move(inB.id, page.b);
      expectReaders(await told(), { came: [inA.below], gone: [inB.below] });
    });

    it("an item is moved between two projects of somebody: its subpage stays, with the other role", async () => {
      const { page, client, share, unshare } = tracker;
      const other = ok(await client.O.post(`/api/databases/${page.projects}/rows`, { title: "Project C" })).row.id as string;
      share("E", other, "viewer");
      expectReaders(await told(), { came: [other] }, ["E"]);
      for (const [project, role] of [
        [other, "viewer"],
        [page.a, "editor"],
      ] as const) {
        await move(inA.id, project);
        const { E } = await told();
        expect([E.came, E.gone, E.changes > 0]).toEqual([[], [], true]);
        expect(pagesIn((await snapshot("E")).entries).find(({ id }) => id === inA.below)?.role).toBe(role);
      }
      unshare("E", other);
      expectReaders(await told(), { gone: [other] }, ["E"]);
    });

    it("an item without a subpage that somebody with the whole tracker starred is moved: their role on it changes", async () => {
      const { page, client, ids } = tracker;
      const starred = await item(null, "Starred", null);
      ok(await client.T.put(`/api/favorites/${starred.id}`, {}));
      // In the oldest form, which has no dates to tell of the change as well.
      const old = await stored("T", "old");
      for (const [project, role] of [
        [page.a, "editor"],
        [null, "viewer"],
      ] as const) {
        await move(starred.id, project);
        expect((await old.sync()).changes).toBeGreaterThan(0);
        expect(pagesIn((await snapshot("T")).entries).find(({ id }) => id === starred.id)?.role).toBe(role);
      }
      run("DELETE FROM favorites WHERE user_id = ?", ids.T);
      await trash(starred.id);
      await told();
    });

    it("a subpage is put below that of another item of the project: it gets a parent", async () => {
      const { page, client } = tracker;
      const [from, to] = [await item(page.a), await item(page.a)];
      const lists = new Map<Account, Awaited<ReturnType<typeof stored>>>();
      for (const account of readers) lists.set(account, await stored(account, "old"));
      ok(await client.O.post(`/api/pages/${from.below}/move`, { parentId: to.below }));
      for (const account of readers) {
        expect((await lists.get(account)!.sync()).changes, account).toBeGreaterThan(0);
        expect(pagesIn((await snapshot(account, "old")).entries).find(({ id }) => id === from.below)?.parentId, account).toBe(to.below);
      }
      for (const { id } of [from, to]) await trash(id);
      await told();
    });

    it("an item is made with a subpage, gets one, loses it and is taken out of its project", async () => {
      const { page, client, workspaceId } = tracker;
      const fresh = await item(page.a);
      expectReaders(await told(), { came: [fresh.below] });
      const second = await client.O.createPage(workspaceId, "Second", fresh.id);
      const below = await client.O.createPage(workspaceId, "Below the second", second);
      expectReaders(await told(), { came: [second, below] });
      // Out of the item, and the item out of the project, before anybody asks.
      ok(await client.O.post(`/api/pages/${second}/move`, { parentId: page.belowB }));
      await trash(fresh.below);
      await move(fresh.id, null);
      expectReaders(await told(), { gone: [fresh.below, second, below] });
    });

    it("an item whose only subpage was moved away or deleted for good leaves its project before anybody asks", async () => {
      const { page, client } = tracker;
      const gone = async (away: (below: string) => Promise<void>) => {
        // The oldest form, too: it has no dates, which alone make the server look at a list again.
        const old = await stored("E", "old");
        const made = await item(page.a);
        expectReaders(await told(), { came: [made.below] });
        expect((await old.sync()).came).toEqual([made.below]);
        // The journal forgets with time.
        run("DELETE FROM mobile_catalog_changes WHERE parent_id = ? OR entity_id = ?", made.id, made.below);
        await away(made.below);
        await move(made.id, page.b);
        expect((await old.sync()).gone).toEqual([made.below]);
        expectReaders(await told(), { gone: [made.below] });
      };
      await gone(async (below) => void ok(await client.O.post(`/api/pages/${below}/move`, { parentId: page.belowB })));
      await gone(async (below) => {
        await trash(below);
        ok(await client.O.delete(`/api/pages/${below}/permanent`));
      });
    });

    it("an item is trashed, restored and deleted for good", async () => {
      const { page, client } = tracker;
      const gone = await item(page.a);
      expectReaders(await told(), { came: [gone.below] });
      await trash(gone.id);
      expectReaders(await told(), { gone: [gone.below] });
      await restore(gone.id);
      expectReaders(await told(), { came: [gone.below] });
      await trash(gone.id);
      ok(await client.O.delete(`/api/pages/${gone.id}/permanent`));
      expectReaders(await told(), { gone: [gone.below] });
    });

    it("a share of a project ends or comes back, also through a group", async () => {
      const { page, unshare, share } = tracker;
      const part = [page.a, page.below, inA.below];
      unshare("V", page.a);
      run("DELETE FROM group_members WHERE user_id = ?", tracker.ids.H);
      let all = await told();
      // V keeps the empty project, and with it an empty part of the tracker.
      expectReaders(all, { gone: part }, ["V"]);
      expectReaders(all, { gone: [...part, page.items] }, ["H"]);
      share("V", page.a, "viewer");
      run("INSERT INTO group_members (group_id, user_id) VALUES ('of-a', ?)", tracker.ids.H);
      all = await told();
      expectReaders(all, { came: part }, ["V"]);
      expectReaders(all, { came: [...part, page.items] }, ["H"]);
    });
  });

  it("the setting is switched off and on: the part comes and goes, also without an item", async () => {
    const { page, unshare, share } = tracker;
    unshare("V", page.a);
    await told();
    const part = [page.items, page.below, inA.below];
    setting(false);
    let all = await told();
    expectReaders(all, { gone: part }, ["G", "E", "H"]);
    expectReaders(all, { gone: [page.items] }, ["V"]);
    setting(true);
    all = await told();
    expectReaders(all, { came: part }, ["G", "E", "H"]);
    expectReaders(all, { came: [page.items] }, ["V"]);
    share("V", page.a, "viewer");
    await told();
  });

  describe("something above is trashed, restored or moved", () => {
    const part = () => [tracker.page.items, tracker.page.below, inA.below];
    /** V has the empty project only, so that no item or subpage can carry the news. */
    beforeAll(async () => {
      usePartialDatabases();
      tracker.unshare("V", tracker.page.a);
      await told();
    });
    const comesAndGoes = async (away: () => Promise<void>, back: () => Promise<void>, also: { V: string[]; rest: string[]; H: string[] }) => {
      for (const [change, key] of [
        [away, "gone"],
        [back, "came"],
      ] as const) {
        await change();
        const all = await told();
        expectReaders(all, { [key]: [...part(), ...also.rest] }, ["G", "E"]);
        expectReaders(all, { [key]: [...part(), ...also.H] }, ["H"]);
        expectReaders(all, { [key]: [tracker.page.items, ...also.V] }, ["V"]);
      }
    };
    const none = { V: [], rest: [], H: [] };
    const projects = () => ({ V: [tracker.page.empty], rest: [tracker.page.a, tracker.page.empty], H: [tracker.page.a] });

    it("a project", async () => {
      const { page } = tracker;
      for (const [change, key] of [
        [trash, "gone"],
        [restore, "came"],
      ] as const) {
        await change(page.a);
        const all = await told();
        expectReaders(all, { [key]: [page.a, page.below, inA.below] }, ["G", "E"]);
        expectReaders(all, { [key]: [page.a, ...part()] }, ["H"]);
        expect(all.V).toEqual(nothing);
      }
    });
    it("the database of projects", () =>
      comesAndGoes(
        () => trash(tracker.page.projects),
        () => restore(tracker.page.projects),
        projects(),
      ));
    it("the database of items", () =>
      comesAndGoes(
        () => trash(tracker.page.items),
        () => restore(tracker.page.items),
        none,
      ));
    it("a page above either", async () => {
      const { page, client, workspaceId } = tracker;
      const above = await client.O.createPage(workspaceId, `${SECRET} above`);
      for (const [database, also] of [
        [page.items, none],
        [page.projects, projects()],
      ] as const) {
        ok(await client.O.post(`/api/pages/${database}/move`, { parentId: above }));
        expectReaders(await told(), {});
        await comesAndGoes(
          () => trash(above),
          () => restore(above),
          also,
        );
        ok(await client.O.post(`/api/pages/${database}/move`, { parentId: null }));
        expectReaders(await told(), {});
      }
    });
    it("either database moved to another space and back", async () => {
      const { page, client, workspaceId } = tracker;
      const other = ok(await client.O.post("/api/workspaces", { name: `${SECRET} other space` })).workspace.id as string;
      const spaces = (to: string, id: string) => {
        // As spaces-move.ts does: every page below changes its space, and the setting stays.
        run(
          `UPDATE pages SET workspace_id = ? WHERE id IN (WITH RECURSIVE below(id) AS (SELECT ? UNION SELECT p.id FROM below JOIN pages p ON p.parent_id = below.id) SELECT id FROM below)`,
          to,
          id,
        );
        return Promise.resolve();
      };
      for (const id of [page.items, page.projects]) {
        await comesAndGoes(
          () => spaces(other, id),
          () => spaces(workspaceId, id),
          none,
        );
      }
    });
    it("the tracker gets another name, icon or lock", async () => {
      const { page, client } = tracker;
      for (const change of [{ title: "Work items" }, { icon: "🧭" }, { locked: true }, { locked: false }]) {
        ok(await client.O.patch(`/api/pages/${page.items}`, change));
        const all = await told();
        for (const account of readers) expect(all[account], account).toEqual({ gone: [], came: [], changes: 2 });
        expect(pagesIn((await snapshot("V")).entries).find(({ id }) => id === page.items)).toMatchObject(change);
      }
    });
  });

  it("a list that is being read starts anew when a page of it is no longer theirs", async () => {
    const { page } = tracker;
    for (const form of ["new", "old"] as const) {
      for (const [account, change, undo] of [
        ["E", () => move(inA.id, page.b), () => move(inA.id, page.a)],
        ["G", async () => setting(false), async () => setting(true)],
        // With the empty project alone: nothing but the part itself goes.
        ["V", async () => setting(false), async () => setting(true)],
      ] as const) {
        const url = `${catalog}/snapshot?limit=1${forms[form].query}`;
        startsAnew(`pages of ${account}`);
        const first = ok(await device(account, "GET", url));
        await move(inB.id, page.unshared);
        ok(await device(account, "GET", `${url}&cursor=${first.nextCursor}`));
        // To another project of theirs: looked at, and nothing is lost by it.
        await move(inA.id, page.empty);
        ok(await device(account, "GET", `${url}&cursor=${first.nextCursor}`));
        await move(inA.id, page.a);
        await change();
        const answer = await device(account, "GET", `${url}&cursor=${first.nextCursor}`);
        expect([answer.statusCode, answer.json().reason], `${account}, ${form}`).toEqual([409, "grants_changed"]);
        await undo();
        await move(inB.id, page.b);
      }
    }
  });

  it("the column that gives access is deleted", async () => {
    const { page, column, client } = tracker;
    await told();
    ok(await client.O.delete(`/api/databases/${page.items}/properties/${column.project}`));
    const all = await told();
    expectReaders(all, { gone: [page.items, page.below, inA.below] }, ["G", "E", "H"]);
    expectReaders(all, { gone: [page.items] }, ["V"]);
  });
});

it("is not there while access to a part is switched off", async () => {
  await start();
  usePartialDatabases(false);
  expect(pagesIn((await snapshot("G")).entries).filter(({ partial }) => partial)).toEqual([]);
  // No database can have the setting then.
  usePartialDatabases();
  setting(false);
  usePartialDatabases(false);
  for (const account of readers) {
    const ids = idsIn((await snapshot(account)).entries);
    expect(ids).toContain(tracker.page.a);
    expect(ids).not.toContain(tracker.page.items);
    expect(ids).not.toContain(tracker.page.below);
  }
  await app.close();
});

it("tests every line of the matrix that names this suite", () => {
  expect([...tested].sort()).toEqual(matrix.flatMap(({ place, suite }) => (suite === "device" ? [place] : [])).sort());
});
