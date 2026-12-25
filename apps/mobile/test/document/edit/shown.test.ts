import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { appendDocumentEdit, discardDocumentEdits } from "../../../src/document/edit/journal";
import { readShownDocument, ShownCache } from "../../../src/document/edit/shown";
import { content, writeContent, type ContentNode } from "../../../src/document/input/prototypeDocument";
import { loadDocument } from "../../../src/document/read/load";
import { readBlocks } from "../../../src/document/read/model";
import { documentBodySelection, readableDocument } from "../../../src/downloads/store";
import { readReferenceDocument } from "../../../src/library/document";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { SidebarEdits } from "../../../src/sidebar/edits";
import { acknowledgeDocumentUpdate, appendDocumentUpdate } from "../../../src/storage";
import { SyncEngine, type SyncTransport } from "../../../src/sync";
import { page } from "../../downloads/fixtures";
import { refuse } from "./fake-server";
import { legacyDevice } from "./legacy-device";
import { author, paragraphs, world, type Launch, type World } from "./session-fixture";
import { untold } from "./record-fixture";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

vi.mock("expo-crypto", () => ({
  getRandomValues: (bytes: Uint8Array) => {
    bytes.set(randomBytes(bytes.length));
    return bytes;
  },
}));

/**
 * What a reader shows of a downloaded Document (`readShownDocument`, through `DownloadQueue.readDocument`). The pages
 * of today's app, which has no editing session, read exactly as on main: the body and its version. Only a page with
 * unsent editor rows reads with rows layered on: every row of the page, as the editing session builds from them.
 */

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

const p = (value: string) => content.paragraph(null, value);

function seed(w: World, body: readonly ContentNode[], pageId = "p") {
  const peer = new Y.Doc();
  writeContent(peer.getXmlFragment(DOCUMENT_FIELD), body);
  w.server.web(pageId, Y.encodeStateAsUpdate(peer));
  peer.destroy();
}

const text = (body: Uint8Array) => {
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, body);
    return paragraphs(doc);
  } finally {
    doc.destroy();
  }
};

/** A page created on the iPad and typed into with `LocalDocument`'s plain-text save, as today's app does. */
async function draft(d: Launch, typed: string) {
  const edits = new SidebarEdits(
    SyncEngine.open(d.replica, { transport: { supportsSidebarCommands: () => true } as SyncTransport, digest: async () => new Uint8Array(32), randomBytes }),
  );
  const id = randomUUID();
  await edits.create({ id, workspaceId: "w", title: "Note", parentId: null, linkInParent: false });
  await d.drafts.save(id, typed);
  await d.publish({ frames: [page(id)] });
  await d.replica.write((tx) => tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET state = 'applied'"));
  return id;
}

/** Sends until no row is left or `times` passes are over. */
async function sendAll(w: World, d: Launch, pageId: string, times = 3) {
  for (let i = 0; i < times && (await d.rows(pageId)).length; i++) {
    await d.send();
    await w.time.advance(10_000);
  }
}

/** Main's read: the downloaded body and its version, nothing else. */
async function mainRead(d: Launch, pageId: string) {
  const [row] = await d.replica.read<{ body: Uint8Array; version: string }>(`SELECT p.body, p.version ${readableDocument}`, [pageId]);
  return row;
}

/** Main's `DownloadQueue.readDocument`, as on origin/main before the editor: the body and version, or null. */
async function mainReadDocument(d: Launch, pageId: string, pluginCandidate = false) {
  const [result] = await d.replica.read<{ body: Uint8Array; version: string }>(
    `SELECT p.body, p.version ${readableDocument} ${pluginCandidate ? "AND instr(p.body, CAST('plugin_' AS BLOB)) > 0" : ""}`,
    [pageId],
  );
  return result ?? null;
}

/** `readDocument`, `loadDocument`, `previewAvailable` and `canPreview` answer as on main. */
async function expectAsMain(d: Launch, pageId: string) {
  const queue = d.queue!;
  const main = await mainRead(d, pageId);
  expect(main).toBeDefined();
  const read = await queue.readDocument(pageId);
  expect(read).toEqual({ body: main!.body, version: main!.version, shown: main!.version });
  expect(await loadDocument(queue, pageId)).toEqual({
    version: main!.version,
    shown: main!.version,
    blocks: readBlocks(readReferenceDocument(main!.body)!, undefined),
  });
  expect(queue.previewAvailable(pageId, read!.version)).toBe(queue.previewAvailable(pageId, main!.version));
  expect(await queue.canPreview(pageId, read!.version)).toBe(await queue.canPreview(pageId, main!.version));
  return read!;
}

describe("today's draft flow, with no editing session", () => {
  it("reads a draft as on main before its first acknowledgement", async () => {
    const w = await world(cleanup, []);
    const d = await w.launch({ realQueue: true });
    w.fault.send = () => refuse(500, "internal");
    const id = await draft(d, "Not sent yet");
    await sendAll(w, d, id);
    const close = d.queue!.viewPage(id);
    await d.settle();
    expect((await d.rows(id)).map(({ edit }) => edit)).toEqual([false]);
    const read = await expectAsMain(d, id);
    expect(text(read.body).join("\n")).not.toContain("Not sent yet");
    close();
  });

  it("reads a retired draft as on main: its kept row changes no version, and card previews stay available", async () => {
    const w = await world(cleanup, []);
    const d = await w.launch({ realQueue: true });
    const id = await draft(d, "Typed on the iPad");
    await sendAll(w, d, id);
    expect(await d.rows(id)).toEqual([]);
    const close = d.queue!.viewPage(id);
    await d.settle();
    // Reading the draft retires it once the body covers its rows.
    expect(await d.drafts.read(id)).toBeUndefined();
    expect(await d.replica.read("SELECT retired FROM document_drafts WHERE page_id = ?", [id])).toEqual([{ retired: 1 }]);
    // The acknowledged draft row stays for the drafts' lifecycle.
    expect((await d.allRows(id)).map(({ origin, acknowledged }) => [origin, acknowledged])).toEqual([["local", 1]]);
    const read = await expectAsMain(d, id);
    expect(read.version).toBe("1");
    expect(d.queue!.previewAvailable(id, read.version)).toBe(true);
    expect(await d.queue!.canPreview(id, read.version)).toBe(true);
    close();
  });

  it("reads a draft whose body turned rich as on main: the unsent typing shows once, in the draft's text box", async () => {
    const w = await world(cleanup, []);
    const d = await w.launch({ realQueue: true });
    w.fault.send = () => refuse(500, "internal");
    const id = await draft(d, "Typed on the iPad");
    const peer = new Y.Doc();
    const heading = new Y.XmlElement("heading");
    heading.setAttribute("level", 1 as never);
    heading.insert(0, [new Y.XmlText("Web heading")]);
    peer.getXmlFragment(DOCUMENT_FIELD).push([heading]);
    w.server.web(id, Y.encodeStateAsUpdate(peer));
    peer.destroy();
    const close = d.queue!.viewPage(id);
    await d.settle();
    expect((await d.drafts.read(id))?.issue).toBe("rich");
    const read = await expectAsMain(d, id);
    expect(text(read.body)).toEqual(["Web heading"]);
    close();
  });

  it("reads a draft the server refused as on main: no text the server never got", async () => {
    const w = await world(cleanup, []);
    const d = await w.launch({ realQueue: true });
    w.fault.send = () => refuse(400, "invalid_input");
    const id = await draft(d, "Rejected words");
    await sendAll(w, d, id);
    const close = d.queue!.viewPage(id);
    await d.settle();
    expect((await d.drafts.read(id))?.issue).toBe("rejected");
    const read = await expectAsMain(d, id);
    expect(text(read.body).join("\n")).not.toContain("Rejected words");
    close();
  });
});

describe("pages a build without the editor can hold read as on main", () => {
  async function setup() {
    const w = await world(cleanup);
    seed(w, [p("alpha")]);
    const d = await w.launch({ realQueue: true });
    const release = d.queue!.holdForEditing("p");
    cleanup.push(async () => release());
    await d.download();
    await d.settle();
    const writer = author();
    cleanup.push(async () => writer.destroy());
    writer.receive(w.server.snapshot("p").update);
    return { w, d, writer };
  }
  /** `readDocument`, with and without the plugin filter, and `loadDocument`'s blocks and their reuse, as on main. */
  async function expectShipped(d: Launch, pageId: string) {
    const queue = d.queue!;
    for (const plugin of [false, true]) {
      const main = await mainReadDocument(d, pageId, plugin);
      expect(await queue.readDocument(pageId, plugin), `plugin filter ${plugin}`).toEqual(main ? { ...main, shown: main.version } : null);
    }
    const main = await mainReadDocument(d, pageId);
    if (!main) return;
    const first = await loadDocument(queue, pageId);
    expect(first).toEqual({ version: main.version, shown: main.version, blocks: readBlocks(readReferenceDocument(main.body)!, undefined) });
    // A second read of the same version reuses the parsed blocks.
    expect(await loadDocument(queue, pageId)).toBe(first);
    expect(queue.previewAvailable(pageId, first!.version)).toBe(queue.previewAvailable(pageId, main.version));
  }

  it("a page without rows, and a page this iPad does not hold", async () => {
    const { d } = await setup();
    await expectShipped(d, "p");
    await expectShipped(d, "missing");
  });

  it("an unsent local row without a journal row, the shape of every draft row", async () => {
    const { d, writer } = await setup();
    await d.replica.write((tx) => appendDocumentUpdate(tx, { pageId: "p", operationId: "draft-1", bytes: writer.append("draft"), origin: "local" }));
    await expectShipped(d, "p");
  });

  it("only remote and acknowledged local rows", async () => {
    const { d, writer } = await setup();
    await d.replica.write(function* (tx) {
      yield* appendDocumentUpdate(tx, { pageId: "p", operationId: "remote-1", bytes: writer.append("remote"), origin: "remote" });
      yield* appendDocumentUpdate(tx, { pageId: "p", operationId: "local-1", bytes: writer.append("acked"), origin: "local" });
      yield* acknowledgeDocumentUpdate(tx, "p", "local-1");
    });
    await expectShipped(d, "p");
  });

  it("editor rows of an earlier catalog session and of an earlier restore generation only", async () => {
    const { w, d, writer } = await setup();
    await d.replica.write(function* (tx) {
      const { session, generation } = w.catalog;
      yield* appendDocumentEdit(tx, {
        pageId: "p",
        operationId: "old-s",
        session: "earlier",
        generation,
        update: writer.append("old session"),
        typed: "old session",
        record: untold("old session"),
      });
      yield* appendDocumentEdit(tx, {
        pageId: "p",
        operationId: "old-g",
        session,
        generation: "g-earlier",
        update: writer.append("old gen"),
        typed: "old gen",
        record: untold("old gen"),
      });
      yield* appendDocumentUpdate(tx, { pageId: "p", operationId: "remote-1", bytes: writer.append("remote"), origin: "remote" });
    });
    await expectShipped(d, "p");
  });

  it("a body that holds a plugin block, with and without the plugin filter", async () => {
    const w = await world(cleanup);
    const peer = new Y.Doc();
    peer.getXmlFragment(DOCUMENT_FIELD).push([new Y.XmlElement("plugin_demo")]);
    w.server.web("p", Y.encodeStateAsUpdate(peer));
    peer.destroy();
    const d = await w.launch({ realQueue: true });
    await d.download();
    for (const plugin of [false, true]) {
      const main = await mainReadDocument(d, "p", plugin);
      expect(await d.queue!.readDocument("p", plugin)).toEqual(main ? { ...main, shown: main.version } : null);
    }
  });

  it("a replica opened with an older migration list, which has no editor tables, reads its body as it is", async () => {
    const d = await legacyDevice();
    const id = await d.createPage("Typed on the iPad");
    await d.publish([page(id)]);
    const peer = new Y.Doc();
    writeContent(peer.getXmlFragment(DOCUMENT_FIELD), [p("server")]);
    d.server.web(id, Y.encodeStateAsUpdate(peer));
    peer.destroy();
    await d.download(id);
    const [main] = await d.replica.read<{ body: Uint8Array; version: string }>(`SELECT p.body, p.version ${documentBodySelection}`, [id]);
    expect(await d.replica.read("SELECT 1 FROM document_updates WHERE page_id = ? AND origin = 'local' AND acknowledged = 0", [id])).toHaveLength(1);
    expect(await d.replica.readSnapshot((tx) => readShownDocument(tx, id))).toEqual({ ...main, shown: main!.version });
  });
});

describe("a page created on the iPad and typed into in the editor", () => {
  it("shows the editor's typing on the draft's text after the editor closes, as the session showed it", async () => {
    const w = await world(cleanup, []);
    const d = await w.launch({ realQueue: true });
    w.fault.send = () => refuse(500, "internal");
    const id = await draft(d, "Draft words");
    const a = d.open(id);
    await d.settle();
    expect(a.text()).toEqual(["Draft words"]);
    expect(a.type(" and more").status).toBe("applied");
    await d.settle();
    expect((await d.rows(id)).map(({ edit, typed }) => [edit, typed])).toEqual([
      [false, ""],
      [true, " and more"],
    ]);
    a.close();
    await d.settle();
    const read = (await d.queue!.readDocument(id))!;
    expect(text(read.body)).toEqual(["Draft words and more"]);
    // The draft's own read now finds rich text: the drafts' text box (`LocalDocument`) and the editor are never both
    // offered for one page (the README, "The editor screen").
    expect(await d.drafts.read(id)).toMatchObject({ text: "Draft words\n and more", issue: "rich" });
  });
});

describe("a page with editor rows", () => {
  /**
   * A downloaded page holding "alpha", an author that writes rows on top of it, and the read `DownloadQueue.readDocument`
   * makes, with its cache.
   */
  async function page0() {
    const w = await world(cleanup);
    seed(w, [p("alpha")]);
    const d = await w.launch();
    await d.download();
    const cache = new ShownCache();
    const queue = {
      readDocument: async (pageId: string) => (await d.replica.readSnapshot((tx) => readShownDocument(tx, pageId, "", cache.reader()))) ?? null,
    };
    /** An author that starts from the body. */
    const fresh = () => {
      const writer = author();
      cleanup.push(async () => writer.destroy());
      writer.receive(w.server.snapshot("p").update);
      return writer;
    };
    const writer = fresh();
    const shown = async () => {
      const read = (await queue.readDocument("p"))!;
      return { ...read, text: text(read.body) };
    };
    const edit = (update: Uint8Array, typed = "", session = w.catalog.session, generation = w.catalog.generation) =>
      d.drafts.journal.queue({ pageId: "p", session, generation, update, typed, record: untold(typed) });
    return { w, d, writer, fresh, shown, edit, queue, cache };
  }

  it("layers its unsent editor rows and the remote and acknowledged rows under them, and keeps the body's version", async () => {
    const { w, d, writer, shown, edit } = await page0();
    const version = (await mainRead(d, "p"))!.version;
    const web = writer.append("from the web");
    w.server.web("p", web);
    await d.replica.write((tx) => appendDocumentUpdate(tx, { pageId: "p", operationId: "web", bytes: web, origin: "remote" }));
    // Server state alone changes nothing: the reader shows the body until an unsent editor row exists.
    expect(await shown()).toMatchObject({ text: ["alpha"], version, shown: version });
    await edit(writer.append("typed"), "typed");
    const read = await shown();
    expect(read).toMatchObject({ text: ["alpha", "from the web", "typed"], version });
    expect(read.shown).not.toBe(version);
    // Once sent, the reader shows the body again, until it catches up.
    await d.send();
    await w.time.quiet();
    expect(await d.rows()).toEqual([]);
    expect(await shown()).toMatchObject({ text: ["alpha"], version, shown: version });
  });

  it.each(["session", "generation"] as const)(
    "shows the body alone while a row of an earlier catalog %s waits for reconciliation, as the session waits",
    async (earlier) => {
      const { w, d, writer, fresh, shown, edit } = await page0();
      const version = (await mainRead(d, "p"))!.version;
      if (earlier === "session") await edit(writer.append("earlier"), "earlier", "earlier");
      else await edit(writer.append("earlier"), "earlier", w.catalog.session, `${w.catalog.generation}-earlier`);
      await edit(fresh().append("current"), "current");
      expect(await shown()).toMatchObject({ text: ["alpha"], version, shown: version });
    },
  );

  it("layers draft rows with the editor rows, as the session builds from both, and leaves out a row that does not integrate", async () => {
    const { d, writer, fresh, shown, edit } = await page0();
    // A plain local row is a draft's: alone it changes nothing.
    await d.replica.write((tx) => appendDocumentUpdate(tx, { pageId: "p", operationId: "draft", bytes: writer.append("draft row"), origin: "local" }));
    expect((await shown()).text).toEqual(["alpha"]);
    // A row built on an item the replica does not have.
    const missing = fresh();
    missing.append("never stored");
    await edit(missing.append("depends on it"), "depends on it");
    await edit(fresh().append("current session"), "current session");
    const read = await shown();
    // Two paragraphs appended concurrently: Yjs orders them by client.
    expect([...read.text].sort()).toEqual(["alpha", "current session", "draft row"]);
    // The row left out is not carried along either: nothing in the body waits for an item it lacks.
    const doc = new Y.Doc();
    Y.applyUpdate(doc, read.body);
    expect([doc.store.pendingStructs, doc.store.pendingDs]).toEqual([null, null]);
    doc.destroy();
  });

  it("names a different set of rows differently, so a reader's parsed blocks follow even at the same count", async () => {
    const { d, writer, fresh, shown, edit, queue } = await page0();
    await edit(writer.append("first"), "first");
    const first = await shown();
    expect(first.text).toEqual(["alpha", "first"]);
    expect(JSON.stringify((await loadDocument(queue, "p"))?.blocks)).toContain("first");
    // The row is replaced by another one: the same number of rows, other IDs.
    await d.replica.write((tx) => discardDocumentEdits(tx, "p"));
    await edit(fresh().append("second"), "second");
    const second = await shown();
    expect(second.text).toEqual(["alpha", "second"]);
    expect(second.shown).not.toBe(first.shown);
    const loaded = await loadDocument(queue, "p");
    expect(JSON.stringify(loaded?.blocks)).toContain("second");
    expect(JSON.stringify(loaded?.blocks)).not.toContain("first");
  });

  it("reads 5,000 editor rows once per change: a read with the same rows reuses the layered body", async () => {
    const { d, writer, edit } = await page0();
    const writes: Promise<unknown>[] = [];
    for (let i = 0; i < 5_000; i++) writes.push(edit(writer.extend(0, "x"), "x"));
    await Promise.all(writes);
    expect((await d.rows()).length).toBe(5_000);
    const cache = new ShownCache();
    const read = () => d.replica.readSnapshot((tx) => readShownDocument(tx, "p", "", cache.reader()));
    const timed = async () => {
      const start = performance.now();
      const result = await read();
      return { result: result!, ms: performance.now() - start };
    };
    const first = await timed();
    expect(text(first.result.body)).toEqual(["alpha" + "x".repeat(5_000)]);
    const again: number[] = [];
    for (let i = 0; i < 5; i++) {
      const next = await timed();
      expect(next.result.body).toBe(first.result.body);
      again.push(next.ms);
    }
    again.sort((a, b) => a - b);
    // NIBLOFT_SESSION_MEASURE=1 prints both; the bound is loose, since this runs among other tests.
    if (process.env.NIBLOFT_SESSION_MEASURE) console.log(`5,000 editor rows: first read ${first.ms.toFixed(1)} ms, again ${again[2]!.toFixed(1)} ms`);
    expect(again[2]!).toBeLessThan(first.ms);
  }, 60_000);

  it("shows a newer body under unchanged editor rows", async () => {
    const w = await world(cleanup);
    seed(w, [p("alpha")]);
    const d = await w.launch({ realQueue: true });
    const a = d.open();
    await d.settle();
    d.setOnline(() => false);
    expect(a.type(" typed", 0).status).toBe("applied");
    await d.settle();
    a.close();
    await d.settle();
    const first = (await d.queue!.readDocument("p"))!;
    expect(text(first.body)).toEqual(["alpha typed"]);
    const web = author();
    cleanup.push(async () => web.destroy());
    web.receive(w.server.snapshot("p").update);
    w.server.web("p", web.append("web"));
    await d.download();
    const second = (await d.queue!.readDocument("p"))!;
    expect(text(second.body)).toEqual(["alpha typed", "web"]);
    expect(second.version).not.toBe(first.version);
    expect(second.shown).not.toBe(first.shown);
  });

  it("shows the body as it is when layering fails", async () => {
    const { d, writer, edit } = await page0();
    await edit(writer.append("typed"), "typed");
    // A body that does not decode: the reader gets it as stored, and `loadDocument` reads it as no copy.
    const broken = new Uint8Array([0xff, 0xff, 0xff, 0xff]);
    await d.replica.write((tx) => tx.run({ table: "download_pages", key: "p" }, "UPDATE download_pages SET body = ? WHERE page_id = 'p'", [broken]));
    const version = (await mainRead(d, "p"))!.version;
    expect(await d.replica.readSnapshot((tx) => readShownDocument(tx, "p"))).toEqual({ body: broken, version, shown: version });
  });
});

describe("the layered reads the download queue keeps", () => {
  const cached = (d: Launch) => (d.queue as unknown as { shown: ShownCache }).shown.pages();
  async function layered() {
    const w = await world(cleanup);
    seed(w, [p("alpha")]);
    const d = await w.launch({ realQueue: true });
    await d.download();
    const writer = author();
    cleanup.push(async () => writer.destroy());
    writer.receive(w.server.snapshot("p").update);
    await d.drafts.journal.queue({
      pageId: "p",
      session: w.catalog.session,
      generation: w.catalog.generation,
      update: writer.append("typed"),
      typed: "typed",
      record: untold("typed"),
    });
    await d.drafts.journal.settled();
    expect(text((await d.queue!.readDocument("p"))!.body)).toEqual(["alpha", "typed"]);
    expect(cached(d)).toEqual(["p"]);
    return { w, d, writer };
  }

  it("forgets a page's layered read when its rows change", async () => {
    const { d } = await layered();
    await d.replica.write((tx) => discardDocumentEdits(tx, "p"));
    expect(cached(d)).toEqual([]);
  });

  it("forgets a page's layered read when its access ends and its rows and body are purged", async () => {
    const { d } = await layered();
    await d.publish({ frames: [] });
    await d.settle();
    expect(await d.allRows()).toEqual([]);
    expect(cached(d)).toEqual([]);
    expect(await d.queue!.readDocument("p")).toBeNull();
  });

  it("forgets a page's layered read when its body is removed, alone or with other pages, while its rows stay", async () => {
    const { d } = await layered();
    const removeBody = (key: string) => d.replica.write((tx) => tx.run({ table: "download_pages", key }, "DELETE FROM download_pages WHERE page_id = 'p'"));
    await removeBody("unavailable:p");
    expect(cached(d)).toEqual([]);
    expect(await d.queue!.readDocument("p")).toBeNull();
    await d.download();
    expect(text((await d.queue!.readDocument("p"))!.body)).toEqual(["alpha", "typed"]);
    expect(cached(d)).toEqual(["p"]);
    await removeBody("unavailable");
    expect(cached(d)).toEqual([]);
    expect((await d.rows()).map(({ typed }) => typed)).toEqual(["typed"]);
  });

  it("forgets every layered read when it stops, as at sign-out", async () => {
    const { d } = await layered();
    d.queue!.stop();
    expect(cached(d)).toEqual([]);
  });

  it("does not keep what a read layered when a page was dropped while it ran", () => {
    const cache = new ShownCache();
    const entry = { ids: "v\na", shown: "v+1", body: new Uint8Array([1]) };
    const early = cache.reader();
    cache.drop("q");
    early.store("p", entry);
    expect(cache.pages()).toEqual([]);
    const late = cache.reader();
    late.store("p", entry);
    expect(cache.pages()).toEqual(["p"]);
    expect(late.get("p", "v\na")).toBe(entry);
    // Another list of rows with the same body version is not the same entry.
    expect(late.get("p", "v\nb")).toBeUndefined();
    cache.drop();
    expect(cache.pages()).toEqual([]);
  });

  it("keeps the layered reads of the last eight pages, each under its own page", () => {
    const cache = new ShownCache();
    const reader = cache.reader();
    const entries = Array.from({ length: 9 }, (_, index) => ({ ids: `v\n${index}`, shown: `v+${index}`, body: new Uint8Array([index]) }));
    entries.forEach((entry, index) => reader.store(`p${index}`, entry));
    expect(cache.pages()).toEqual(entries.slice(1).map((_, index) => `p${index + 1}`));
    for (let index = 1; index < entries.length; index++) expect(reader.get(`p${index}`, `v\n${index}`)).toBe(entries[index]);
    expect(reader.get("p0", "v\n0")).toBeUndefined();
  });
});
