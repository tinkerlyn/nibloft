import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { appendDocumentEdit, discardDocumentEdits } from "../../src/document/edit/journal";
import { content, writeContent } from "../../src/document/input/prototypeDocument";
import { holdDocumentEdits, releaseDocumentEdits } from "../../src/policy/document-access";
import { DOCUMENT_FIELD } from "../../src/reuse/document";
import { finishSearchPurges, indexStoredDocument, resumeSearchIndex, staleDocument } from "../../src/search/indexing";
import { querySearch, readSearchPassage, searchReplica } from "../../src/search/query";
import { TYPING_PAUSE, UnsentSearch } from "../../src/search/unsent";
import { SidebarEdits } from "../../src/sidebar/edits";
import type { Replica } from "../../src/storage";
import { SyncEngine, type SyncTransport } from "../../src/sync";
import { markReset } from "../../src/sync/catalog";
import { page, space } from "../downloads/fixtures";
import { recheckDocumentGrant } from "../document/edit/access-fixture";
import { refuse } from "../document/edit/fake-server";
import { untold } from "../document/edit/record-fixture";
import { scanFiles } from "../document/edit/replica-scan";
import { author, paragraphs, world, type Launch, type World } from "../document/edit/session-fixture";
import { fileTokens, replicaTokens, walTokens } from "../document/mixed/scan.mjs";
import { body, catalog, generation, saveBody, searchFixture, writeFault } from "./fixtures";

vi.mock("expo-crypto", () => ({ getRandomValues: (bytes: Uint8Array) => (bytes.set(randomBytes(bytes.length)), bytes) }));
vi.setConfig({ testTimeout: 30_000 }); // Each test runs the editor against a server, a second or more each, and longer on a busy machine.

/**
 * Search over Document edits that wait to be sent: found from the moment they are typed until the server's own copy
 * carries them, and never while they are locked or after they were discarded.
 */
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

const SERVER = "serverword";
const TYPED = "zebrafish";

/** An iPad on a page the server wrote, with its search running on the test's clock. */
async function ipad(w: World, { search = true } = {}) {
  const d = await w.launch({ realQueue: true });
  return { ...d, search: search ? new UnsentSearch(d.replica, d.alive, w.time.timers) : undefined };
}
async function start(options: { team?: boolean; search?: boolean } = {}) {
  const w = await world(cleanup, undefined, { team: options.team });
  const web = author(2);
  cleanup.push(async () => web.destroy());
  w.server.web("p", web.append(`Alpha ${SERVER}`));
  const d = await ipad(w, options);
  const pane = d.open();
  await d.settle();
  await d.search?.check();
  expect(await found(d.replica, SERVER)).toEqual(["p"]);
  return { w, web, d, pane };
}
function offline(d: Launch) {
  d.setOnline(() => false);
  d.sendContext.online = () => false;
}
function online(d: Launch) {
  d.setOnline(() => d.alive());
  d.sendContext.online = () => d.alive();
  d.drafts.sender.resume();
}

/** The pages an index lookup finds, without what a search does first. */
const found = async (replica: Replica, words: string) => (await searchReplica(replica, words)).map(({ id }) => id);

/** Everything a search could read: the live passages, the page index and its shadow tables through a match. */
async function searchable(replica: Replica, word: string) {
  const passages = await replica.read<{ original: string }>("SELECT original FROM replica_search_entries WHERE source <> 'retired'");
  const pages = await replica.read<{ body: string }>("SELECT body FROM search_pages");
  return {
    found: await found(replica, word),
    passages: passages.filter(({ original }) => original.includes(word)).length,
    bodies: pages.filter(({ body: text }) => text.includes(word)).length,
  };
}
const NOWHERE = { found: [], passages: 0, bodies: 0 };

/** Where the replica's search tables hold a word, their FTS segments and the write-ahead log's earlier states included. */
async function searchLeftovers(d: Pick<Launch, "replica">, root: string, word: string) {
  await d.replica.write(function* () {});
  const isSearch = (place: string) => /(^|: )(replica_search|search_)/.test(place);
  const tables = (await replicaTokens(d.replica, [word]))[word]!.filter(isSearch);
  return [...tables, ...walTokens(root, [word])[word]!.filter(isSearch)];
}

/** Counts the writes that touched the index, and any rebuild job, which the search sheet shows as updating. */
function watch(replica: Replica) {
  const seen = { index: 0, jobs: 0 };
  replica.subscribe(({ changes }) => {
    if (changes.some(({ table }) => table === "replica_search_entries")) seen.index++;
    if (changes.some(({ table }) => table === "search_backfill")) seen.jobs++;
  });
  return seen;
}

describe("typing", () => {
  it("is found offline once it pauses, indexed once and without an updating state", async () => {
    const { w, d, pane } = await start();
    offline(d);
    const seen = watch(d.replica);
    for (const letter of ` ${TYPED}`) {
      expect(pane.type(letter).status).toBe("applied");
      await w.time.advance(100);
    }
    expect(await found(d.replica, TYPED)).toEqual([]);
    expect(seen).toEqual({ index: 0, jobs: 0 });
    await w.time.advance(TYPING_PAUSE);
    expect(await found(d.replica, TYPED)).toEqual(["p"]);
    expect(await found(d.replica, SERVER)).toEqual(["p"]);
    expect(seen.index).toBe(1);
    expect(seen.jobs).toBe(0);
    expect((await querySearch(d.replica, TYPED)).rebuilding).toBe(false);
    // Nothing more to do: no timer and no search writes again.
    await w.time.advance(60_000);
    await d.search!.flush();
    await d.search!.check();
    expect(seen.index).toBe(1);
    expect((await d.rows()).length).toBeGreaterThan(0);
  });

  it("is found by a search before it pauses, and when its page closes", async () => {
    const { w, d, pane } = await start();
    offline(d);
    pane.type(` ${TYPED}`);
    await d.settle();
    expect(await found(d.replica, TYPED)).toEqual([]);
    await d.search!.flush();
    expect(await found(d.replica, TYPED)).toEqual(["p"]);
    pane.type(" giraffe");
    pane.close();
    await w.time.advance(0);
    await vi.waitFor(async () => expect(await found(d.replica, "giraffe")).toEqual(["p"]));
  });

  it("no longer finds what an unsent edit deleted", async () => {
    const { d, pane } = await start();
    offline(d);
    pane.remove(0, 0, `Alpha ${SERVER}`.length);
    pane.type(TYPED);
    await d.settle();
    await d.search!.flush();
    expect(await searchable(d.replica, SERVER)).toEqual(NOWHERE);
    expect(await found(d.replica, TYPED)).toEqual(["p"]);
  });

  it("leaves out a page the server does not have yet, and adds no page without a catalog title", async () => {
    const { d } = await start();
    offline(d);
    await d.drafts.journal.queue({ pageId: "new", session: "session", generation: await catalogGeneration(d.replica), update: body(TYPED), typed: TYPED, record: untold(TYPED) });
    await d.search!.flush();
    expect(await found(d.replica, TYPED)).toEqual([]);
    expect(await d.replica.read("SELECT 1 FROM replica_search_entries WHERE page_id = 'new'")).toEqual([]);
  });
});

const catalogGeneration = async (replica: Replica) =>
  (await replica.read<{ generation: string }>("SELECT watermark ->> 'incarnation' AS generation FROM sync_catalog"))[0]!.generation;

describe("the app's search", () => {
  const transport = { session: async () => "session" } as unknown as SyncTransport;
  const engineOf = (d: Launch) => SyncEngine.open(d.replica, { transport, digest: async () => new Uint8Array(32), randomBytes });

  it("finds a word typed a moment ago, offline, and never says it is updating for it", async () => {
    const { d, pane } = await start({ search: false });
    offline(d);
    const engine = engineOf(d);
    for (const word of [TYPED, "giraffe", "ocelot"]) {
      pane.type(` ${word}`);
      await d.drafts.journal.settled();
      const answer = await engine.querySearch(word);
      expect(answer).toMatchObject({ status: "ready", rebuilding: false });
      expect(answer.hits.map(({ id }) => id)).toEqual(["p"]);
      expect(await engine.searchPassage(answer.hits[0]!.locator)).toContain(word);
    }
  });

  it("tells an open sheet to drop the page's results when its edits are locked or discarded", async () => {
    for (const end of ["lock", "discard"] as const) {
      const { d, pane } = await start({ search: false, team: true });
      offline(d);
      const engine = engineOf(d);
      pane.type(` ${TYPED}`);
      await d.settle();
      expect((await engine.search(TYPED)).map(({ id }) => id)).toEqual(["p"]);
      // A whole new catalog hides every result until it is searched again; other writes name the page.
      let dropped = false;
      engine.subscribeSearch((change) => {
        dropped ||= change === "hide" || (change instanceof Set && change.has("p"));
      });
      if (end === "lock") await d.publish({ frames: [{ ...page("p"), role: "viewer" }] });
      else {
        pane.close();
        await d.settle();
        await d.drafts.discardEdits("p");
      }
      expect(dropped, end).toBe(true);
      expect((await engine.search(TYPED)).map(({ id }) => id)).toEqual([]);
      await vi.waitFor(async () => expect((await engine.search(SERVER)).map(({ id }) => id)).toEqual(["p"]));
    }
  });
});

describe("the app is killed", () => {
  it("before the typing was indexed: the next launch finds it from its rows", async () => {
    const { w, d, pane } = await start();
    offline(d);
    pane.type(` ${TYPED}`);
    await d.settle();
    expect(await found(d.replica, TYPED)).toEqual([]);
    d.kill();
    const again = await ipad(w);
    offline(again);
    expect(await found(again.replica, TYPED)).toEqual([]);
    await again.search!.check();
    expect(await found(again.replica, TYPED)).toEqual(["p"]);
  });

  it("after it was indexed: it is found at once, and the launch writes nothing", async () => {
    const { w, d, pane } = await start();
    offline(d);
    pane.type(` ${TYPED}`);
    await d.settle();
    await d.search!.flush();
    d.kill();
    const again = await ipad(w);
    offline(again);
    expect(await found(again.replica, TYPED)).toEqual(["p"]);
    const seen = watch(again.replica);
    await again.search!.check();
    expect(seen).toEqual({ index: 0, jobs: 0 });
  });
});

describe("a newer body stored under unsent edits", () => {
  it.each([["open", true], ["closed", false]] as const)("keeps them in the index in its own write, with the page %s", async (_, stays) => {
    const { w, web, d, pane } = await start();
    offline(d);
    pane.type(` ${TYPED}`);
    await d.settle();
    await d.search!.flush();
    if (!stays) pane.close();
    await d.settle();
    // Sends fail, so that the rows stay under the body.
    w.fault.send = () => refuse(500, "internal");
    const lost: string[] = [];
    d.replica.subscribe(async () => {
      if (!(await found(d.replica, TYPED)).length) lost.push("lost");
    });
    w.server.web("p", web.append("newerbody"));
    online(d);
    const release = d.queue!.viewPage("p");
    for (let i = 0; i < 12 && !(await found(d.replica, "newerbody")).length; i++) {
      await w.time.advance(5_000);
      await d.settle();
    }
    release();
    expect(await found(d.replica, "newerbody")).toEqual(["p"]);
    expect(await found(d.replica, TYPED)).toEqual(["p"]);
    expect(lost).toEqual([]);
    expect((await d.rows()).length).toBeGreaterThan(0);
  });

  it("in a write of the queue alone, with nothing else running", async () => {
    const { w, web, d, pane } = await start({ search: false });
    offline(d);
    pane.type(` ${TYPED}`);
    pane.close();
    await d.settle();
    d.kill();
    // No indexer in this launch: what finds the words is the write that stores the body.
    const again = await ipad(w, { search: false });
    w.fault.send = () => refuse(500, "internal");
    expect(await found(again.replica, TYPED)).toEqual([]);
    w.server.web("p", web.append("newerbody"));
    const release = again.queue!.viewPage("p");
    for (let i = 0; i < 12 && !(await found(again.replica, "newerbody")).length; i++) {
      await w.time.advance(5_000);
      await again.settle();
    }
    release();
    expect(await found(again.replica, "newerbody")).toEqual(["p"]);
    expect(await found(again.replica, TYPED)).toEqual(["p"]);
  });

  it("the rebuild after an update of the app indexes them too", async () => {
    const { d, pane } = await start({ search: false });
    offline(d);
    pane.type(` ${TYPED}`);
    await d.settle();
    await d.replica.write((tx) => tx.run({ table: "search_backfill" }, "INSERT INTO search_backfill VALUES ('document', 'p')"));
    await resumeSearchIndex(d.replica, () => true);
    expect(await found(d.replica, TYPED)).toEqual(["p"]);
  });
});

describe("the server accepts the edits", () => {
  it("and they stay found, at the same block, at every commit until the body carries them", async () => {
    const { w, d, pane } = await start();
    offline(d);
    pane.enter();
    pane.type(`Second ${TYPED}`);
    await d.settle();
    await d.search!.flush();
    const [before] = await searchReplica(d.replica, TYPED);
    expect(before!.locator.block).toBeTruthy();
    expect(await readSearchPassage(d.replica, before!.locator)).toBe(`Second ${TYPED}`);
    let commits = 0;
    const checks: Promise<void>[] = [];
    d.replica.subscribe(() => {
      commits++;
      checks.push(searchReplica(d.replica, TYPED).then(([hit]) => expect(hit?.locator).toEqual(before!.locator)));
    });
    online(d);
    await d.send();
    expect(await d.rows()).toEqual([]);
    // Accepted, and the stored body does not have them yet.
    await d.search!.check();
    expect(await found(d.replica, TYPED)).toEqual(["p"]);
    pane.close();
    const release = d.queue!.viewPage("p");
    const carried = async () => {
      const [stored] = await d.replica.read<{ body: Uint8Array }>("SELECT body FROM download_pages WHERE page_id = 'p'");
      const doc = new Y.Doc();
      Y.applyUpdate(doc, stored!.body);
      const text = paragraphs(doc).join("\n");
      doc.destroy();
      return text.includes(TYPED);
    };
    for (let i = 0; i < 12 && !(await carried()); i++) {
      await w.time.advance(5_000);
      await d.settle();
    }
    release();
    expect(await carried()).toBe(true);
    await w.time.advance(TYPING_PAUSE);
    await d.search!.check();
    await Promise.all(checks);
    expect(commits).toBeGreaterThan(2);
    const [after] = await searchReplica(d.replica, TYPED);
    expect(after!.locator).toEqual(before!.locator);
    expect(await readSearchPassage(d.replica, after!.locator)).toBe(`Second ${TYPED}`);
  });
});

describe("Discard", () => {
  it("takes the words out of search in its own write, and out of the index and the log after it", async () => {
    const { w, d, pane } = await start();
    offline(d);
    pane.type(` ${TYPED}`);
    await d.settle();
    await d.search!.flush();
    expect(await found(d.replica, TYPED)).toEqual(["p"]);
    pane.close();
    await d.settle();
    // Before anything else can run: what a search reads from the first commit that has no unsent row.
    const states: Promise<{ rows: number; places: Awaited<ReturnType<typeof searchable>> }>[] = [];
    const stop = d.replica.subscribe(() => {
      states.push((async () => ({ rows: (await d.rows()).length, places: await searchable(d.replica, TYPED) }))());
    });
    await d.drafts.discardEdits("p");
    await vi.waitFor(async () => expect(await found(d.replica, SERVER)).toEqual(["p"]));
    stop();
    for (const { rows, places } of await Promise.all(states)) if (!rows) expect(places).toEqual(NOWHERE);
    expect(states.length).toBeGreaterThan(0);
    await finishSearchPurges(d.replica);
    await w.time.advance(TYPING_PAUSE);
    expect(await searchable(d.replica, TYPED)).toEqual(NOWHERE);
    expect((await replicaTokens(d.replica, [TYPED]))[TYPED]).toEqual([]);
    expect(await scanFiles(d.replica, w.root, [TYPED])).toEqual([]);
    expect(fileTokens(w.root, [TYPED])[TYPED]).toEqual([]);
    expect(walTokens(w.root, [TYPED])[TYPED]).toEqual([]);
    expect(await d.replica.read("SELECT 1 FROM search_backfill")).toEqual([]);
  });

  it("of a page created on this iPad, whose draft owns the edits, does the same", async () => {
    const { w, d } = await start();
    const id = randomUUID();
    const edits = new SidebarEdits(
      SyncEngine.open(d.replica, { transport: { supportsSidebarCommands: () => true } as SyncTransport, digest: async () => new Uint8Array(32), randomBytes }),
    );
    await edits.create({ id, workspaceId: "w", title: "Note", parentId: null, linkInParent: false });
    await d.publish({ frames: [page("p"), page(id)] });
    await d.replica.write((tx) => tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET state = 'applied'"));
    w.server.web(id, body("bodyofnote"));
    await d.download(id);
    offline(d);
    await d.drafts.journal.queue({ pageId: id, session: "session", generation: await catalogGeneration(d.replica), update: body(TYPED), typed: TYPED, record: untold(TYPED) });
    await d.search!.flush();
    expect(await found(d.replica, TYPED)).toEqual([id]);
    expect(await d.replica.read("SELECT retired FROM document_drafts WHERE page_id = ?", [id])).toEqual([{ retired: 0 }]);
    await d.drafts.discard(id);
    expect(await d.replica.read("SELECT retired FROM document_drafts WHERE page_id = ?", [id])).toEqual([{ retired: 1 }]);
    expect(await searchable(d.replica, TYPED)).toEqual(NOWHERE);
    await finishSearchPurges(d.replica);
    expect(await searchLeftovers(d, w.root, TYPED)).toEqual([]);
  });

  it("restores what an unsent edit had deleted", async () => {
    const { d, pane } = await start();
    offline(d);
    pane.remove(0, 0, `Alpha ${SERVER}`.length);
    pane.close();
    await d.settle();
    await d.search!.flush();
    expect(await searchable(d.replica, SERVER)).toEqual(NOWHERE);
    await d.drafts.discardEdits("p");
    await vi.waitFor(async () => expect(await found(d.replica, SERVER)).toEqual(["p"]));
  });
});

/** A page of a shared space with typing the index holds, as every lock finds it. */
async function indexedTyping() {
  const s = await start({ team: true });
  offline(s.d);
  s.pane.type(` ${TYPED}`);
  await s.d.settle();
  await s.d.search!.flush();
  expect(await found(s.d.replica, TYPED)).toEqual(["p"]);
  /** At every commit from here on: no locked word is found, or stored where a search reads. */
  const leaks: Promise<unknown>[] = [];
  const stop = s.d.replica.subscribe(() => {
    leaks.push(
      (async () => {
        const [state] = await s.d.replica.read<{ held: number }>("SELECT EXISTS (SELECT 1 FROM document_edit_holds WHERE page_id = 'p') AS held");
        // Read after the lock was seen, so a release in between can only make this pass.
        const places = await searchable(s.d.replica, TYPED);
        const [after] = await s.d.replica.read<{ held: number }>("SELECT EXISTS (SELECT 1 FROM document_edit_holds WHERE page_id = 'p') AS held");
        return state!.held && after!.held ? places : NOWHERE;
      })(),
    );
  });
  return {
    ...s,
    async neverLeaked() {
      stop();
      expect(leaks.length).toBeGreaterThan(0);
      for (const places of await Promise.all(leaks)) expect(places).toEqual(NOWHERE);
    },
  };
}
const held = async (d: Launch) => (await d.replica.read("SELECT 1 FROM document_edit_holds WHERE page_id = 'p'")).length > 0;
const viewer = [{ ...page("p"), role: "viewer" as const }];

describe("access falls to reading only", () => {
  it("locks the words out of search in the same write, finds the server's text, and gives them back with the grant", async () => {
    const { w, d, neverLeaked } = await indexedTyping();
    await d.publish({ frames: viewer });
    expect(await held(d)).toBe(true);
    expect(await searchable(d.replica, TYPED)).toEqual(NOWHERE);
    // The body stays readable: its own text is found again without a sync.
    await vi.waitFor(async () => expect(await found(d.replica, SERVER)).toEqual(["p"]));
    // Nothing brings them back: not the pause, a search, a closing page, a pass over every page, or a relaunch.
    await w.time.advance(60_000);
    await d.search!.flush();
    await d.search!.check();
    expect(await searchable(d.replica, TYPED)).toEqual(NOWHERE);
    await finishSearchPurges(d.replica);
    expect(await searchLeftovers(d, w.root, TYPED)).toEqual([]);
    // The rows are kept for the grant that may come.
    expect((await d.allRows()).filter(({ acknowledged }) => !acknowledged).length).toBeGreaterThan(0);
    await neverLeaked();
    d.kill();
    const again = await ipad(w);
    offline(again);
    await again.search!.check();
    expect(await searchable(again.replica, TYPED)).toEqual(NOWHERE);
    expect(await found(again.replica, SERVER)).toEqual(["p"]);
    // Listed for editing again, still locked until the exact grant.
    await again.publish({ frames: [page("p")] });
    await again.search!.check();
    expect(await held(again)).toBe(true);
    expect(await searchable(again.replica, TYPED)).toEqual(NOWHERE);
    await recheckDocumentGrant(again.replica, page("p"));
    expect(await held(again)).toBe(false);
    await w.time.advance(TYPING_PAUSE);
    expect(await found(again.replica, TYPED)).toEqual(["p"]);
    expect(await found(again.replica, SERVER)).toEqual(["p"]);
  });

  it("does not index them again with a newer body, a rebuild or typing that comes after the lock", async () => {
    const { w, web, d, pane, neverLeaked } = await indexedTyping();
    await d.publish({ frames: viewer });
    pane.type(" giraffe");
    pane.close();
    await d.settle();
    w.server.web("p", web.append("newerbody"));
    w.fault.send = () => refuse(403, "forbidden");
    online(d);
    const release = d.queue!.viewPage("p");
    for (let i = 0; i < 12 && !(await found(d.replica, "newerbody")).length; i++) {
      await w.time.advance(5_000);
      await d.settle();
    }
    release();
    expect(await found(d.replica, "newerbody")).toEqual(["p"]);
    expect(await held(d)).toBe(true);
    expect(await searchable(d.replica, TYPED)).toEqual(NOWHERE);
    expect(await searchable(d.replica, "giraffe")).toEqual(NOWHERE);
    await d.replica.write((tx) => tx.run({ table: "search_backfill" }, "INSERT INTO search_backfill VALUES ('document', 'p')"));
    await resumeSearchIndex(d.replica, () => true);
    await d.search!.check();
    expect(await searchable(d.replica, TYPED)).toEqual(NOWHERE);
    expect(await found(d.replica, SERVER)).toEqual(["p"]);
    await neverLeaked();
  });

  it("is not searched again by a sync that finds the page still locked", async () => {
    const { d } = await indexedTyping();
    await d.publish({ frames: viewer });
    await vi.waitFor(async () => expect(await found(d.replica, SERVER)).toEqual(["p"]));
    await d.search!.check();
    const seen = watch(d.replica);
    await d.publish({ frames: viewer });
    expect(await found(d.replica, SERVER)).toEqual(["p"]);
    expect(seen.jobs).toBe(0);
  });
});

describe("access ends", () => {
  it("with a refusal of the edits, before any catalog says so: the words are locked out of search in that write", async () => {
    const { w, d, neverLeaked } = await indexedTyping();
    w.fault.send = () => refuse(403, "forbidden");
    online(d);
    await d.send();
    expect(await held(d)).toBe(true);
    expect(await searchable(d.replica, TYPED)).toEqual(NOWHERE);
    await d.search!.check();
    await finishSearchPurges(d.replica);
    expect(await searchLeftovers(d, w.root, TYPED)).toEqual([]);
    await neverLeaked();
  });

  it("with the page: nothing of it is found or left in the index and its log, also after a grant until it is proven", async () => {
    const { w, d, pane, neverLeaked } = await indexedTyping();
    pane.close();
    await d.publish({ frames: [] });
    expect(await held(d)).toBe(true);
    expect(await searchable(d.replica, TYPED)).toEqual(NOWHERE);
    expect(await searchable(d.replica, SERVER)).toEqual(NOWHERE);
    await d.search!.check();
    await finishSearchPurges(d.replica);
    expect(await searchLeftovers(d, w.root, TYPED)).toEqual([]);
    expect(await searchLeftovers(d, w.root, SERVER)).toEqual([]);
    expect(await d.replica.read("SELECT 1 FROM search_links WHERE page_id = 'p'")).toEqual([]);

    await d.publish({ frames: [page("p")] });
    online(d);
    w.fault.send = () => refuse(500, "internal");
    const release = d.queue!.viewPage("p");
    for (let i = 0; i < 12 && !(await found(d.replica, SERVER)).length; i++) {
      await w.time.advance(5_000);
      await d.settle();
    }
    release();
    expect(await found(d.replica, SERVER)).toEqual(["p"]);
    expect(await held(d)).toBe(true);
    await d.search!.check();
    expect(await searchable(d.replica, TYPED)).toEqual(NOWHERE);
    await neverLeaked();
    await recheckDocumentGrant(d.replica, page("p"));
    expect(await held(d)).toBe(false);
    await w.time.advance(TYPING_PAUSE);
    expect(await found(d.replica, TYPED)).toEqual(["p"]);
  });

  it("while access is checked again nothing is indexed, and a page whose grant is gone never is", async () => {
    const { w, d, pane } = await indexedTyping();
    pane.type(" giraffe");
    await d.settle();
    await d.replica.write((tx) => markReset(tx, "access_changed"));
    await w.time.advance(TYPING_PAUSE);
    await d.search!.flush();
    expect(await querySearch(d.replica, TYPED)).toEqual({ status: "updating", hits: [], rebuilding: false });
    const passages = await d.replica.read<{ original: string }>("SELECT original FROM replica_search_entries WHERE source = 'document'");
    expect(passages.map(({ original }) => original).join()).not.toContain("giraffe");
    await d.publish({ frames: viewer });
    await d.search!.check();
    expect(await searchable(d.replica, TYPED)).toEqual(NOWHERE);
    expect(await searchable(d.replica, "giraffe")).toEqual(NOWHERE);
  });
});

describe("a crash at any write", () => {
  const SECOND = "paragraphs of the body, with ";
  /** A page of three blocks whose unsent row adds `TYPED`, both indexed, on a driver that fails when told to. */
  async function indexed(space_ = false) {
    const fault = writeFault();
    const f = await searchFixture(fault.driver);
    cleanup.push(f.close);
    await catalog(f.replica, [...(space_ ? [space()] : []), page("p")]);
    const bytes = body(`Alpha ${SERVER}`, SECOND);
    await f.replica.write((tx) => saveBody(tx, "p", bytes));
    const doc = new Y.Doc();
    Y.applyUpdate(doc, bytes);
    let update!: Uint8Array;
    doc.once("update", (value: Uint8Array) => (update = value));
    const peer = doc.getXmlFragment(DOCUMENT_FIELD);
    doc.transact(() => ((peer.get(1) as Y.XmlElement).get(0) as Y.XmlText).insert(0, `${TYPED} `));
    doc.destroy();
    await f.replica.write((tx) => appendDocumentEdit(tx, { pageId: "p", session: "session", generation, update, typed: TYPED, operationId: "row", record: untold(TYPED) }));
    await f.replica.write(function* (tx) {
      yield* indexStoredDocument(tx, "p", (yield* staleDocument(tx, "p"))!, "indexed");
    });
    expect(await found(f.replica, TYPED)).toEqual(["p"]);
    return { f, fault };
  }
  const steps = Array.from({ length: 14 }, (_, i) => i + 1);

  it.each(steps)("Discard killed at write %i keeps the rows and their words together, or neither", async (step) => {
    const { f, fault } = await indexed();
    fault.interruptAfter(step);
    await f.replica.write((tx) => discardDocumentEdits(tx, "p")).catch(() => undefined);
    fault.interruptAfter(0);
    const replica = await f.reopen();
    const rows = await replica.read("SELECT 1 FROM document_updates WHERE page_id = 'p'");
    expect(await searchable(replica, TYPED)).toEqual(rows.length ? { found: ["p"], passages: 1, bodies: 1 } : NOWHERE);
    await resumeSearchIndex(replica, () => true);
    expect(await found(replica, SERVER)).toEqual(["p"]);
    expect(await found(replica, TYPED)).toEqual(rows.length ? ["p"] : []);
    if (!rows.length) expect(await searchLeftovers({ replica }, f.root, TYPED)).toEqual([]);
  });

  it.each(steps)("a lock killed at write %i locks the words and takes them out of search together, or neither", async (step) => {
    const { f, fault } = await indexed(true);
    fault.interruptAfter(step);
    await f.replica.write((tx) => holdDocumentEdits(tx, { pageId: "p", workspaceId: "w" }, generation)).catch(() => undefined);
    fault.interruptAfter(0);
    const replica = await f.reopen();
    const locked = (await replica.read("SELECT 1 FROM document_edit_holds")).length > 0;
    expect(await searchable(replica, TYPED)).toEqual(locked ? NOWHERE : { found: ["p"], passages: 1, bodies: 1 });
    await resumeSearchIndex(replica, () => true);
    const search = new UnsentSearch(replica, () => true);
    await search.check();
    expect(await found(replica, SERVER)).toEqual(["p"]);
    expect(await found(replica, TYPED)).toEqual(locked ? [] : ["p"]);
    if (locked) expect(await searchLeftovers({ replica }, f.root, TYPED)).toEqual([]);
    await replica.write((tx) => releaseDocumentEdits(tx, "p"));
    await search.flush();
    expect(await found(replica, TYPED)).toEqual(["p"]);
  });
});

/** A long page, for the numbers in the pull request: NIBLOFT_UNSENT_BENCH=1 prints them. */
it.runIf(process.env.NIBLOFT_UNSENT_BENCH)("cost of indexing a page with unsent edits", async () => {
  for (const blocks of [50, 500, 2_000]) {
    const f = await searchFixture();
    cleanup.push(f.close);
    await catalog(f.replica, [page("p")]);
    const doc = new Y.Doc();
    const fragment = doc.getXmlFragment(DOCUMENT_FIELD);
    writeContent(fragment, Array.from({ length: blocks }, (_, i) => content.paragraph(null, `Paragraph ${i} ${"with some ordinary words in it ".repeat(6)}`)));
    await f.replica.write((tx) => saveBody(tx, "p", Y.encodeStateAsUpdate(doc)));
    const times: number[] = [];
    const nothing: number[] = [];
    const index = () => f.replica.write(function* (tx) {
      const stored = yield* staleDocument(tx, "p");
      if (stored) yield* indexStoredDocument(tx, "p", stored, "indexed");
      return !!stored;
    });
    for (let run = 0; run < 12; run++) {
      let update!: Uint8Array;
      doc.once("update", (value: Uint8Array) => (update = value));
      ((fragment.get(blocks >> 1) as Y.XmlElement).get(0) as Y.XmlText).insert(0, `${TYPED}${run} `);
      await f.replica.write((tx) => appendDocumentEdit(tx, { pageId: "p", session: "session", generation, update, typed: TYPED, operationId: `row-${run}`, record: untold(TYPED) }));
      let from = performance.now();
      expect(await index()).toBe(true);
      times.push(performance.now() - from);
      from = performance.now();
      expect(await index()).toBe(false);
      nothing.push(performance.now() - from);
    }
    const middle = (list: number[]) => list.sort((a, b) => a - b)[list.length >> 1]!.toFixed(1);
    console.info(`BENCH ${blocks} blocks, body ${Math.round(Y.encodeStateAsUpdate(doc).length / 1024)} KB: index ${middle(times)} ms (worst ${Math.max(...times).toFixed(1)}), nothing to do ${middle(nothing)} ms`);
    doc.destroy();
  }
});
