import { randomBytes, randomUUID } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { ConnectionError } from "../../../src/connection/errors";
import { endDocumentBody, recoverUnplaceableRows, serverStateFirst } from "../../../src/document/edit/access";
import { appendDocumentEdit, readRecords, setHeadBlock, UPDATE_LIMIT as ROW_LIMIT } from "../../../src/document/edit/journal";
import { normalizeBlock } from "../../../src/document/edit/adapter";
import type { EditingContext } from "../../../src/document/edit/context";
import { UPDATE_REFUSALS } from "../../../src/document/edit/send";
import { held, rowsOf, SESSION_REMOTE_ORIGIN, type SessionState } from "../../../src/document/edit/session";
import { readShownDocument } from "../../../src/document/edit/shown";
import { PROBE_INTERVAL, RequestsFull, SESSION_REQUESTS_PER_MINUTE, SessionRequests } from "../../../src/document/edit/remote";
import { blockText, type Acknowledgment } from "../../../src/document/input/protocol";
import { content, writeContent, type ContentNode } from "../../../src/document/input/prototypeDocument";
import { DOCUMENT_EDIT_ORIGIN, DOCUMENT_FIELD } from "../../../src/reuse/document";
import { finishSearchPurges } from "../../../src/search/indexing";
import { SidebarEdits } from "../../../src/sidebar/edits";
import { appendDocumentUpdate } from "../../../src/storage";
import { SyncEngine, type SyncTransport } from "../../../src/sync";
import { removePages } from "../../../src/downloads/purge";
import { page } from "../../downloads/fixtures";
import { refuse } from "./fake-server";
import { canonicalState } from "./helpers";
import { scanReplica } from "./replica-scan";
import { author, freshFlattening, occurrences, paragraphs, RESTORED, world, type Launch, type TestPane, type World } from "./session-fixture";
import { emptyRecord } from "../../../src/document/edit/record";
import { typedIn, untold } from "./record-fixture";
import { ViewModel } from "./view";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

vi.mock("expo-crypto", () => ({
  getRandomValues: (bytes: Uint8Array) => {
    bytes.set(randomBytes(bytes.length));
    return bytes;
  },
}));

/**
 * The editing session against the fake update, snapshot and changes routes, with the real editing context,
 * controller, journal, sender and replica. Panes hold the display a Swift view would, changed only by the deliveries
 * they receive.
 */

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

const { paragraph, text } = content;
const p = (value: string) => paragraph(null, value);
const MINUTE = 60_000;
/**
 * 160 one-letter runs, every other one a link with a 4,000-character address: under the copy estimate, which counts a
 * run and not its marks, but Enter in the middle copies 40 addresses (160 KB), so lines pasted there pass the update
 * limit midway. Enter keeps the longer half in place, so plain text no longer can.
 */
const linkedRuns = () =>
  Array.from({ length: 160 }, (_, i) => (i % 2 ? text("b") : text("a", { type: "link", attrs: { href: `https://example.test/${i}/${"x".repeat(4_000)}` } })));
const linkedMiddle = 80;
const lines = (count: number) => Array.from({ length: count }, () => "l").join("\n");
type PageFrame = ReturnType<typeof page>;

/** Writes `body` into the server's copy of the page as a browser save would. */
function seed(w: World, body: readonly ContentNode[], pageId = "p") {
  const peer = new Y.Doc();
  writeContent(peer.getXmlFragment(DOCUMENT_FIELD), body);
  w.server.web(pageId, Y.encodeStateAsUpdate(peer));
  peer.destroy();
}

/** A browser on the page: it starts from the server's copy and saves each change through the server. */
function browser(w: World, pageId = "p") {
  const web = author();
  cleanup.push(async () => web.destroy());
  web.receive(w.server.snapshot(pageId).update);
  return {
    append: (value: string) => w.server.web(pageId, web.append(value)),
    insert: (index: number, offset: number, value: string) => w.server.web(pageId, web.insert(index, offset, value)),
    doc: web.doc,
  };
}

/** A world with one page holding `body`, downloaded, and a pane open on it. */
async function opened(body: readonly ContentNode[] = [p("alpha")], team = false) {
  const w = await world(cleanup, undefined, { team });
  seed(w, body);
  const d = await w.launch();
  await d.download();
  const a = d.open();
  await d.settle();
  return { w, d, a };
}

const state = (d: Launch, pageId = "p"): SessionState | undefined => d.sessions.session(pageId)?.state;
const live = (d: Launch, pageId = "p") => d.documents.get(pageId)!();
const serverText = (w: World, pageId = "p") => paragraphs(w.server.doc(pageId)).join("\n");

/** Every state a session goes through from now on. */
function states(d: Launch, pageId = "p") {
  const seen: SessionState[] = [];
  d.sessions.session(pageId)!.subscribe((value) => seen.push(value));
  return seen;
}

/** The display equals a fresh flattening of the editing document, and the replica holds what the document holds. */
async function expectSound(d: Launch, pane: TestPane, pageId = "p") {
  expect(pane.view!.blocks.map(normalizeBlock)).toEqual(freshFlattening(live(d, pageId)).map(normalizeBlock));
  await d.settle();
  const stored = await d.stored(pageId);
  try {
    expect(canonicalState(stored)).toEqual(canonicalState(live(d, pageId)));
  } finally {
    stored.destroy();
  }
}

describe("opening", () => {
  it("builds the document from the body and every row in sequence order, and every pane shares one session", async () => {
    const w = await world(cleanup);
    seed(w, [p("alpha")]);
    const d = await w.launch();
    await d.download();
    // A web edit stored as a remote row, and a row typed in an earlier launch that the server has not acknowledged.
    const web = browser(w);
    const typing = author();
    cleanup.push(async () => typing.destroy());
    typing.receive(w.server.snapshot("p").update);
    web.append("beta");
    const remote = Y.encodeStateAsUpdate(web.doc, Y.encodeStateVector(typing.doc));
    await d.replica.write((tx) => appendDocumentUpdate(tx, { pageId: "p", operationId: "web-row", bytes: remote, origin: "remote" }));
    typing.receive(remote);
    await d.drafts.journal.queue({
      pageId: "p",
      session: w.catalog.session,
      generation: w.catalog.generation,
      update: typing.append("gamma"),
      typed: "gamma",
      record: untold("gamma"),
    });
    const a = d.open();
    const b = d.open();
    await d.settle();
    expect(a.text()).toEqual(["alpha", "beta", "gamma"]);
    expect(b.text()).toEqual(a.text());
    expect(d.holds.get("p")).toBe(1);
    expect(state(d)).toEqual({ status: "open", readOnly: null });
    // An edit in one pane reaches the other as a patch on its channel.
    expect(a.type(" one").status).toBe("applied");
    expect(b.text()).toEqual(["alpha", "beta", "gamma one"]);
    await expectSound(d, a);
    await expectSound(d, b);
    a.close();
    expect(d.released).toEqual([]);
    expect(b.type(" two").status).toBe("applied");
    b.close();
    // The last pane closing ends the session, releases the hold (the queue refreshes the body) and sends at once.
    expect(d.released).toEqual(["p"]);
    expect(state(d)).toBeUndefined();
    await d.settle();
    expect(paragraphs(w.server.doc("p"))).toEqual(["alpha", "beta", "gamma one two"]);
  });

  it("opens read-only on a locked page or without edit rights, and allows edits once the catalog grants them", async () => {
    const w = await world(cleanup, [{ ...page("p"), locked: true } as PageFrame]);
    seed(w, [p("alpha")]);
    const d = await w.launch();
    await d.download();
    const a = d.open();
    await d.settle();
    expect(state(d)).toEqual({ status: "open", readOnly: "not-writable" });
    expect(a.type("x")).toMatchObject({ status: "refused", reason: "read-only" });
    await d.publish({ frames: [{ ...page("p"), role: "viewer" } as PageFrame] });
    await d.settle();
    expect(state(d)).toEqual({ status: "open", readOnly: "not-writable" });
    await d.publish({ frames: [page("p")] });
    await d.settle();
    expect(state(d)).toEqual({ status: "open", readOnly: null });
    expect(a.type("x").status).toBe("applied");
    await d.settle();
    expect((await d.rows()).length).toBeGreaterThan(0);
  });

  it("waits for a body that has not downloaded, holding the page's download meanwhile", async () => {
    const w = await world(cleanup);
    seed(w, [p("alpha")]);
    const d = await w.launch();
    const a = d.open();
    await d.settle();
    expect(state(d)).toEqual({ status: "waiting" });
    expect(d.holds.get("p")).toBe(1);
    expect(a.view).toBeUndefined();
    // Edits sent while there is no document are refused rather than left without an answer.
    a.pane.receive({ type: "edits", revision: 0, edits: [{ sequence: 1, edit: { type: "undo" } }] });
    expect(a.deliveries.at(-1)).toEqual({ type: "acks", acks: [{ sequence: 1, status: "refused", reason: "read-only" }] });
    await d.download();
    await d.settle();
    expect(state(d)).toEqual({ status: "open", readOnly: null });
    expect(a.text()).toEqual(["alpha"]);
  });

  it("refuses a page that is no Document, and ends when the page is not in the catalog", async () => {
    const w = await world(cleanup, [{ ...page("p"), pageType: "whiteboard" } as PageFrame, page("q")]);
    const d = await w.launch();
    d.open("p");
    d.open("gone");
    await d.settle();
    expect(state(d, "p")).toEqual({ status: "unsupported" });
    expect(state(d, "gone")).toEqual({ status: "ended" });
  });
});

describe("recording", () => {
  it("journals exactly what the context releases, one row per batch in release order, with the batch's typed text", async () => {
    const { w, d, a } = await opened([p("alpha")]);
    const batches: Uint8Array[][] = [];
    let batch: Uint8Array[] = [];
    // A second listener on the same stream, for reference: the session journals these updates and nothing else.
    const session = d.sessions.session("p") as unknown as { context: { onUpdate(listener: (update: Uint8Array, origin: unknown) => void): () => void } };
    session.context.onUpdate((update, origin) => {
      if (origin !== SESSION_REMOTE_ORIGIN) batch.push(update);
    });
    const applied = (status: string) => {
      expect(status).toBe("applied");
      batches.push(batch);
      batch = [];
    };
    applied(a.type(" one").status);
    applied(a.enter().status);
    applied(a.type("two").status);
    applied(a.paste("three\nfour").status);
    applied(a.undo().status);
    applied(a.redo().status);
    applied(a.undo().status);
    applied(a.type("five").status);
    await d.settle();
    const rows = await d.rows();
    const base64 = (bytes: Uint8Array) => Buffer.from(bytes).toString("base64");
    // The first keystroke releases the edit and the metadata stamp: one row, so that it is sent or recovered whole.
    expect(batches[0]).toHaveLength(2);
    expect(rows.map(({ bytes }) => base64(bytes))).toEqual(batches.map((updates) => base64(updates.length === 1 ? updates[0]! : Y.mergeUpdates(updates))));
    expect(rows.map(({ typed }) => typed)).toEqual([" one", "\n", "two", "three\nfour", "", "", "", "five"]);
    expect(rows.every(({ edit, session: rowSession, generation }) => edit && rowSession === w.catalog.session && generation === w.catalog.generation)).toBe(
      true,
    );
    await expectSound(d, a);
    await d.send();
    expect(paragraphs(w.server.doc("p"))).toEqual(paragraphs(live(d)));
  });

  it("journals and sends a divider and what is typed below it, and undo takes each back", async () => {
    const { w, d, a } = await opened([p("alpha")]);
    const divided = a.edit({ type: "insertBlock", at: { block: a.view!.blocks[0]!.ref, offset: 5 }, blockType: "divider" });
    expect(divided.status).toBe("applied");
    const below = divided.status === "applied" ? divided.selection!.from : undefined;
    expect(a.edit({ type: "insert", at: below!, text: "beta" }).status).toBe("applied");
    await expectSound(d, a);
    await d.send();
    expect(await d.rows()).toEqual([]);
    expect(freshFlattening(w.server.doc("p")).map((block) => [block.kind, blockText(block)])).toEqual([
      ["paragraph", "alpha"],
      ["divider", "\uFFFC"],
      ["paragraph", "beta"],
    ]);
    expect([a.undo().status, a.undo().status]).toEqual(["applied", "applied"]);
    await expectSound(d, a);
    await d.send();
    expect(paragraphs(w.server.doc("p"))).toEqual(["alpha"]);
  });

  it("journals and sends a list made one of another kind, and undo takes it back", async () => {
    const task = (checked: boolean, text: string) => content.node("taskItem", { checked }, p(text));
    const { w, d, a } = await opened([content.node("taskList", {}, task(true, "alpha"), task(false, "beta")), p("end")]);
    const kinds = () => freshFlattening(w.server.doc("p")).map((block) => [block.kind, block.checked, blockText(block)]);
    const before = kinds();
    expect(a.edit({ type: "setBlockType", at: { block: a.view!.blocks[1]!.ref, offset: 2 }, blockType: "ordered" }).status).toBe("applied");
    await expectSound(d, a);
    await d.send();
    expect(await d.rows()).toEqual([]);
    expect(kinds()).toEqual([
      ["ordered", undefined, "alpha"],
      ["ordered", undefined, "beta"],
      ["paragraph", undefined, "end"],
    ]);
    expect(a.undo().status).toBe("applied");
    await expectSound(d, a);
    await d.send();
    expect(kinds()).toEqual(before);
  });

  it("journals and sends a divider in the place of an empty line, and undo takes it back", async () => {
    const { w, d, a } = await opened([p("alpha"), p(""), p("end")]);
    const kinds = () => freshFlattening(w.server.doc("p")).map((block) => [block.kind, blockText(block)]);
    const before = kinds();
    expect(a.edit({ type: "insertBlock", at: { block: a.view!.blocks[1]!.ref, offset: 0 }, blockType: "divider" }).status).toBe("applied");
    await expectSound(d, a);
    await d.send();
    expect(await d.rows()).toEqual([]);
    expect(kinds()).toEqual([
      ["paragraph", "alpha"],
      ["divider", "\uFFFC"],
      ["paragraph", "end"],
    ]);
    expect(a.undo().status).toBe("applied");
    await expectSound(d, a);
    await d.send();
    expect(kinds()).toEqual(before);
  });

  it("journals and sends an empty line taken out of its quote, and undo puts it back", async () => {
    const { w, d, a } = await opened([content.node("blockquote", {}, p("alpha"), p("")), p("end")]);
    const quoted = () => freshFlattening(w.server.doc("p")).map((block) => (block.quote ? "> " : "") + blockText(block));
    expect(quoted()).toEqual(["> alpha", "> ", "end"]);
    const left = a.edit({ type: "split", at: { block: a.view!.blocks[1]!.ref, offset: 0 } });
    expect(left.status).toBe("applied");
    await expectSound(d, a);
    await d.send();
    expect(await d.rows()).toEqual([]);
    expect(quoted()).toEqual(["> alpha", "", "end"]);
    expect(a.undo().status).toBe("applied");
    await expectSound(d, a);
    await d.send();
    expect(quoted()).toEqual(["> alpha", "> ", "end"]);
  });

  it("journals and sends a line with text put in a quote and taken out of it, and undo takes each back", async () => {
    const { w, d, a } = await opened([p("alpha"), p("beta"), p("end")]);
    const quoted = () => freshFlattening(w.server.doc("p")).map((block) => (block.quote ? "> " : "") + blockText(block));
    const quote = async () => {
      expect(a.edit({ type: "insertBlock", at: { block: a.view!.blocks[1]!.ref, offset: 2 }, blockType: "quote" }).status).toBe("applied");
      await expectSound(d, a);
      await d.send();
      expect(await d.rows()).toEqual([]);
    };
    const [out, inside] = [
      ["alpha", "beta", "end"],
      ["alpha", "> beta", "end"],
    ];
    await quote();
    expect(quoted()).toEqual(inside);
    await quote();
    expect(quoted()).toEqual(out);
    for (const lines of [inside, out]) {
      expect(a.undo().status).toBe("applied");
      await expectSound(d, a);
      await d.send();
      expect(quoted()).toEqual(lines);
    }
  });

  it("journals and sends an empty line made a quote, and undo takes it back", async () => {
    const { w, d, a } = await opened([p("alpha"), p(""), p("end")]);
    const quoted = () => freshFlattening(w.server.doc("p")).map((block) => (block.quote ? "> " : "") + blockText(block));
    expect(a.edit({ type: "insertBlock", at: { block: a.view!.blocks[1]!.ref, offset: 0 }, blockType: "quote" }).status).toBe("applied");
    await expectSound(d, a);
    await d.send();
    expect(await d.rows()).toEqual([]);
    expect(quoted()).toEqual(["alpha", "> ", "end"]);
    expect(a.undo().status).toBe("applied");
    await expectSound(d, a);
    await d.send();
    expect(quoted()).toEqual(["alpha", "", "end"]);
  });

  it("sends or recovers a batch whole: a paste that cannot be placed after a restore becomes recovery text with all its lines", async () => {
    const { w, d, a } = await opened([p("alpha")]);
    const original = w.server.snapshot("p").update;
    browser(w).insert(0, "alpha".length, " beta");
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    expect(a.text()).toEqual(["alpha beta"]);
    // Offline, a paste in the browser's text moves the shorter rest of the paragraph, the browser's, below the new line.
    d.setOnline(() => false);
    const at = { block: a.view!.blocks[0]!.ref, offset: "alpha b".length };
    expect(a.edit({ type: "paste", range: { from: at, to: at }, text: "one\ntwo " }).status).toBe("applied");
    await d.settle();
    expect(a.text()).toEqual(["alpha bone", "two eta"]);
    expect((await d.rows()).map(({ typed }) => typed)).toEqual(["one\ntwo "]);
    // The server is restored to before the browser's text: the paste's move cannot be placed on that body.
    w.server.restoreGeneration(RESTORED, new Map([["p", original]]));
    d.setOnline(() => true);
    await d.publish({ generation: RESTORED });
    for (let round = 0; round < 4 && state(d)?.status !== "waiting"; round++) {
      await w.time.advance(30_000);
      await d.send();
      await d.settle();
    }
    expect(state(d)).toEqual({ status: "waiting" });
    await d.download();
    await d.settle();
    expect(await d.recovered()).toBe("one\ntwo ");
    expect(paragraphs(w.server.doc("p"))).toEqual(["alpha"]);
    expect(await d.rows()).toEqual([]);
  });

  it("never journals updates a refused paste held back, and goes on after the document is replaced with rows unsent", async () => {
    const { w, d, a } = await opened([paragraph(null, ...linkedRuns()), p("after")]);
    const [first] = paragraphs(w.server.doc("p"));
    expect(a.type(" one", 1).status).toBe("applied");
    await d.settle();
    const before = (await d.rows()).length;
    const doc = live(d);
    // The paste is refused as too large: the context replaces the editing document while rows are unsent.
    const at = { block: a.view!.blocks[0]!.ref, offset: linkedMiddle };
    expect(a.edit({ type: "paste", range: { from: at, to: at }, text: lines(30) })).toMatchObject({ status: "refused", reason: "too-large" });
    expect(live(d)).not.toBe(doc);
    await d.settle();
    expect(await d.rows()).toHaveLength(before);
    expect(a.type(" two", 1).status).toBe("applied");
    await expectSound(d, a);
    await d.send();
    expect(paragraphs(w.server.doc("p"))).toEqual([first, "after one two"]);
    expect(await d.rows()).toEqual([]);
  });

  it("records with each row what its batch wrote, and in an undo's what was typed since the page was opened", async () => {
    const { d, a } = await opened([p("alpha")]);
    const records = async () => {
      await d.settle();
      return (await d.replica.readSnapshot((tx) => readRecords(tx, "p"))).map(({ record }) => record!);
    };
    // Each batch is an undo step of its own.
    const steps = () => {
      const { context } = d.sessions.session("p") as unknown as { context: { current: { manager: { captureTimeout: number } } } };
      context.current.manager.captureTimeout = 0;
    };
    const cut = (pane: TestPane) => {
      const { ref } = pane.view!.blocks[0]!;
      const deleted = pane.edit({ type: "delete", range: { from: { block: ref, offset: 5 }, to: { block: ref, offset: 9 } } });
      expect([deleted, pane.undo()]).toMatchObject([{ status: "applied" }, { status: "applied" }]);
      expect(pane.text()).toEqual(["alpha one"]);
    };
    steps();
    expect(a.type(" one").status).toBe("applied");
    cut(a);
    const own = live(d).clientID;
    const [typed, deleted, undone] = await records();
    expect(typed).toEqual({ ...emptyRecord(), typed: [{ client: own, clock: expect.any(Number) as number, len: 4 }] });
    expect(deleted).toEqual(emptyRecord());
    const [copy] = undone!.copies;
    expect(undone).toMatchObject({ complete: true, copies: [{ client: own, len: 4, source: { client: own, clock: typed!.typed[0]!.clock } }] });
    expect(undone!.back).toEqual([{ client: own, clock: copy!.clock, len: 4 }]);
    // Another build has another undo history: after a write failed, and after the page was closed.
    const write = d.replica.write.bind(d.replica);
    d.replica.write = (() => {
      d.replica.write = write;
      return Promise.reject(new Error("SQLITE_FULL: injected"));
    }) as typeof d.replica.write;
    expect(a.type(" lost").status).toBe("applied");
    await d.settle();
    d.sessions.session("p")!.retry();
    await d.settle();
    steps();
    cut(a);
    const failed = (await records()).at(-1)!;
    expect(failed).toMatchObject({ complete: true, copies: [{ len: 4, source: { client: own, clock: copy!.clock } }] });
    expect(failed.back).toEqual([]);
    a.close();
    await d.settle();
    const b = d.open();
    await d.settle();
    steps();
    cut(b);
    const closed = (await records()).at(-1)!;
    expect(closed).toMatchObject({ complete: true, copies: [{ len: 4 }] });
    expect(closed.back).toEqual([]);
  });

  /** What `write` adds to the document while the acknowledgments of a batch leave, after its last attempt and in its turn. */
  async function afterAttempts(write: (context: EditingContext, d: Launch) => void) {
    const w = await world(cleanup, undefined, { records: false });
    seed(w, [p("alpha")]);
    const d = await w.launch();
    await d.download();
    let view: ViewModel | undefined;
    let once: typeof write | undefined = write;
    const pane = d.sessions.open("p", (delivery) => {
      if (delivery.type === "snapshot") view = new ViewModel(delivery.snapshot);
      else view!.receive(delivery);
      if (delivery.type !== "acks") return;
      const run = once;
      once = undefined;
      run?.((d.sessions.session("p") as unknown as { context: EditingContext }).context, d);
    });
    await d.settle();
    let sequence = 0;
    const type = async (text: string) => {
      const { ref } = view!.blocks[0]!;
      pane.receive({
        type: "edits",
        revision: view!.revision,
        edits: [{ sequence: ++sequence, edit: { type: "insert", at: { block: ref, offset: 5 }, text } }],
      });
      await d.settle();
      return (await d.replica.readSnapshot((tx) => readRecords(tx, "p"))).at(-1);
    };
    return { d, type };
  }
  const enterAt = (binding: EditingContext["binding"], offset: number) => {
    const { blocks, revision } = binding.project();
    expect(binding.apply({ type: "splitBlock", block: blocks[0]!.ref, offset }, revision).ok).toBe(true);
  };
  const typedOnly = (len: number) => ({ ...emptyRecord(), typed: [{ client: expect.any(Number) as number, clock: expect.any(Number) as number, len }] });

  it("tells what was written in a batch's turn after its last attempt", async () => {
    const enter = await afterAttempts(({ binding }) => {
      enterAt(binding, 2);
    });
    const moved = await enter.type("one");
    expect(paragraphs(live(enter.d))).toEqual(["al", "phaone"]);
    // The row holds both: "one" typed, and "al", which Enter wrote again above the new break.
    expect(moved).toMatchObject({ typed: "one", record: { complete: true, typed: [{ len: 3 }] } });
    expect(moved!.record!.copies.map(({ len }) => len)).toEqual([2]);
  });

  it("does not call a record complete when text nobody typed was written after the batch's last attempt", async () => {
    const text = await afterAttempts(({ doc, fragment }) =>
      doc.transact(() => ((fragment.get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(0, "stray "), DOCUMENT_EDIT_ORIGIN),
    );
    const stray = await text.type("one");
    expect(paragraphs(live(text.d))).toEqual(["stray alphaone"]);
    expect(stray).toMatchObject({ typed: "one", record: { ...typedOnly(3), complete: false } });
  });

  it("tells nothing of what a build wrote that is gone, when the page is rebuilt in the same turn", async () => {
    const { d, type } = await afterAttempts(({ binding }, launch) => {
      enterAt(binding, 2);
      // The build goes with its rows unqueued.
      const session = launch.sessions.session("p") as unknown as { epoch: number; rebuild(epoch: number): void };
      session.rebuild(session.epoch);
    });
    expect(await type("lost")).toBeUndefined();
    expect(paragraphs(live(d))).toEqual(["alpha"]);
    const next = await type("one");
    expect(paragraphs(live(d))).toEqual(["alphaone"]);
    expect(next).toMatchObject({ typed: "one", record: typedOnly(3) });
  });

  it("never journals server state", async () => {
    const { w, d, a } = await opened([p("alpha")]);
    const web = browser(w);
    web.append("from the web");
    await w.time.advance(PROBE_INTERVAL);
    expect(a.text()).toEqual(["alpha", "from the web"]);
    expect(a.type(" typed", 0).status).toBe("applied");
    await d.settle();
    const clients = new Set((await d.rows()).flatMap(({ bytes }) => Y.decodeUpdate(bytes).structs.map((struct) => struct.id.client)));
    expect(clients).toEqual(new Set([live(d).clientID]));
    expect((await d.allRows()).filter(({ origin }) => origin === "remote")).toHaveLength(1);
    await expectSound(d, a);
  });

  it("stops edits at a failed journal write and rebuilds from the replica, so no later row follows a lost one", async () => {
    const { d, a } = await opened([p("alpha")]);
    expect(a.type(" kept").status).toBe("applied");
    await d.settle();
    const write = d.replica.write.bind(d.replica);
    d.replica.write = (() => {
      d.replica.write = write;
      return Promise.reject(new Error("SQLITE_FULL: injected"));
    }) as typeof d.replica.write;
    expect(a.type(" lost").status).toBe("applied");
    // The rejection is handled before the next event from the view arrives.
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(a.type(" refused")).toMatchObject({ status: "refused", reason: "read-only" });
    await d.settle();
    expect(state(d)).toEqual({ status: "open", readOnly: "failed" });
    expect(a.text()).toEqual(["alpha kept"]);
    expect((await d.edits()).map(({ typed }) => typed).join("")).toBe(" kept");
    await expectSound(d, a);
    d.sessions.session("p")!.retry();
    await d.settle();
    expect(state(d)).toEqual({ status: "open", readOnly: null });
    expect(a.type(" again").status).toBe("applied");
    await d.settle();
    expect((await d.edits()).map(({ typed }) => typed).join("")).toBe(" kept again");
  });

  it("keeps the toggles that are open in a pane when it builds its document again, each pane its own, and closes them with the pane", async () => {
    const toggle = (title: string, held: string) =>
      content.node("details", {}, content.node("detailsSummary", {}, text(title)), content.node("detailsContent", {}, p(held)));
    const { d, a } = await opened([toggle("Trip", "train"), toggle("Bags", "boots"), p("below")]);
    const b = d.open();
    await d.settle();
    a.pane.receive({ type: "disclose", block: a.view!.blocks[0]!.ref, open: true });
    expect([a.text(), b.text()]).toEqual([
      ["Trip", "train", "Bags", "below"],
      ["Trip", "Bags", "below"],
    ]);
    const write = d.replica.write.bind(d.replica);
    d.replica.write = (() => {
      d.replica.write = write;
      return Promise.reject(new Error("SQLITE_FULL: injected"));
    }) as typeof d.replica.write;
    expect(a.type(" lost").status).toBe("applied");
    await d.settle();
    d.sessions.session("p")!.retry();
    await d.settle();
    expect(state(d)).toEqual({ status: "open", readOnly: null });
    expect([a.text(), b.text()]).toEqual([
      ["Trip", "train", "Bags", "below"],
      ["Trip", "Bags", "below"],
    ]);
    a.close();
    expect(d.open().text()).toEqual(["Trip", "Bags", "below"]);
  });
});

describe("server changes", () => {
  it("stores no server state that arrives after the catalog moved to a new restore generation", async () => {
    const { w, d } = await opened([p("alpha")]);
    browser(w).append("lateword");
    // The catalog's restore generation lands while the snapshot is on its way.
    w.fault.snapshot = () => {
      w.fault.snapshot = undefined;
      void d.publish({ generation: RESTORED });
      return undefined;
    };
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    expect(w.log.filter(({ kind }) => kind === "snapshot")).toHaveLength(1);
    expect((await d.allRows()).filter(({ origin }) => origin === "remote")).toEqual([]);
    expect((await d.head())?.generation).not.toBe(RESTORED);
    expect(occurrences(paragraphs(await d.stored()).join("\n"), "lateword")).toBe(0);
  });

  it("keeps a stored row that cannot integrate yet when a newer body arrives", async () => {
    const { w, d } = await opened([p("alpha")]);
    // A browser's second edit builds on its first; the iPad holds only the second, as a server row.
    const web = author();
    web.receive(w.server.snapshot("p").update);
    web.append("first");
    const second = web.extend(1, " second");
    await d.replica.write((tx) => appendDocumentUpdate(tx, { pageId: "p", operationId: w.newId(), bytes: second, origin: "remote" }));
    // A newer body without either edit.
    browser(w).append("other");
    await d.download();
    await d.settle();
    const rows = await d.allRows();
    expect(rows.filter(({ origin }) => origin === "remote").map(({ bytes }) => Buffer.from(bytes).equals(Buffer.from(second)))).toEqual([true]);
  });

  it("probes on open and every 10 seconds, and stores a web edit as a remote row and a new head before showing it", async () => {
    const { w, d, a } = await opened([p("alpha")]);
    const count = (kind: string) => w.log.filter((entry) => entry.kind === kind).length;
    expect(count("changes")).toBe(1);
    await w.time.advance(PROBE_INTERVAL * 3);
    expect(count("changes")).toBe(4);
    expect(count("snapshot")).toBe(0);
    browser(w).append("beta");
    await w.time.advance(PROBE_INTERVAL);
    expect(a.text()).toEqual(["alpha", "beta"]);
    expect(w.log.filter(({ kind }) => kind === "snapshot")).toEqual([expect.objectContaining({ pageId: "p", vector: true })]);
    expect((await d.allRows()).filter(({ origin }) => origin === "remote")).toHaveLength(1);
    expect(await d.head()).toMatchObject({ generation: w.catalog.generation, sequence: w.server.sequence("p"), blocked: null });
    await expectSound(d, a);
    // Nothing changed since: one probe, no snapshot.
    await w.time.advance(PROBE_INTERVAL);
    expect(count("changes")).toBe(6);
    expect(count("snapshot")).toBe(1);
  });

  it("probes only online and in the foreground, and at once when the connection or the foreground returns", async () => {
    const { w, d } = await opened([p("alpha")]);
    let online = false;
    d.setOnline(() => online);
    await w.time.advance(PROBE_INTERVAL * 3);
    const probes = () => w.log.filter(({ kind }) => kind === "changes").length;
    expect(probes()).toBe(1);
    online = true;
    d.sessions.resume();
    await w.time.advance(0);
    expect(probes()).toBe(2);
  });

  it("rebases an edit waiting in the view through the merged patch, so it still lands on the text it addressed", async () => {
    const { w, d, a } = await opened([p("hello world")]);
    const web = browser(w);
    // The view has an edit for "hello |world" waiting when the web inserts text before it.
    const ref = a.view!.blocks[0]!.ref;
    const waiting = { target: { from: { block: ref, offset: 6 }, to: { block: ref, offset: 6 } }, conflict: false };
    a.view!.waiting.push(waiting);
    web.insert(0, 0, "say ");
    await w.time.advance(PROBE_INTERVAL);
    expect(a.text()).toEqual(["say hello world"]);
    expect(waiting).toEqual({ target: { from: { block: ref, offset: 10 }, to: { block: ref, offset: 10 } }, conflict: false });
    expect(a.edit({ type: "insert", at: waiting.target.from, text: "big " }).status).toBe("applied");
    expect(a.text()).toEqual(["say hello big world"]);
    await expectSound(d, a);
    await d.send();
    expect(paragraphs(w.server.doc("p"))).toEqual(["say hello big world"]);
  });

  it("asks for the full state when the editing document's state vector is larger than 4 KiB", async () => {
    const w = await world(cleanup);
    // 1,200 authors, each with its own client: the state vector lists every one of them.
    const doc = new Y.Doc();
    const block = new Y.XmlElement("paragraph");
    doc.getXmlFragment(DOCUMENT_FIELD).push([block]);
    block.insert(0, [new Y.XmlText("")]);
    for (let client = 0; client < 1_200; client++) {
      const peer = new Y.Doc();
      peer.clientID = 100_000 + client;
      Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc));
      ((peer.getXmlFragment(DOCUMENT_FIELD).get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(0, "x");
      Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer, Y.encodeStateVector(doc)));
      peer.destroy();
    }
    expect(Y.encodeStateVector(doc).length).toBeGreaterThan(4 * 1024);
    w.server.web("p", Y.encodeStateAsUpdate(doc));
    doc.destroy();
    const d = await w.launch();
    await d.download();
    const a = d.open();
    await d.settle();
    browser(w).append("beta");
    await w.time.advance(PROBE_INTERVAL);
    expect(w.log.filter(({ kind }) => kind === "snapshot")).toEqual([expect.objectContaining({ vector: false })]);
    expect(a.text()).toEqual(["x".repeat(1_200), "beta"]);
    await expectSound(d, a);
    // Building a state vector of 1,200 clients takes about 2 seconds.
  }, 30_000);

  it("opens read-only while the stored state is incomplete, and allows edits once a full snapshot completes it", async () => {
    const w = await world(cleanup);
    seed(w, [p("alpha")]);
    const d = await w.launch();
    await d.download();
    // A remote row that builds on a web paragraph the body lacks: it leaves pending structs.
    const web = browser(w);
    web.append("beta");
    const before = Y.encodeStateVector(web.doc);
    web.append("gamma");
    const dependent = Y.encodeStateAsUpdate(web.doc, before);
    await d.replica.write((tx) => appendDocumentUpdate(tx, { pageId: "p", operationId: "dependent", bytes: dependent, origin: "remote" }));
    const a = d.open();
    const seen = states(d);
    await d.settle();
    expect(seen).toContainEqual({ status: "open", readOnly: "incomplete" });
    expect(w.log.find(({ kind }) => kind === "snapshot")).toMatchObject({ vector: false });
    expect(state(d)).toEqual({ status: "open", readOnly: null });
    expect(a.text()).toEqual(["alpha", "beta", "gamma"]);
    expect(a.type("!").status).toBe("applied");
    await expectSound(d, a);
  });

  it("opens a body larger than 4 MiB read-only and does not probe it", async () => {
    const { w, d, a } = await opened([p("b".repeat(4 * 1024 * 1024 + 10))]);
    expect(state(d)).toEqual({ status: "open", readOnly: "too-large" });
    expect(a.type("x")).toMatchObject({ status: "refused", reason: "read-only" });
    await w.time.advance(PROBE_INTERVAL * 2);
    expect(w.log).toEqual([]);
    // Storing and reading a 4 MiB body takes about 5 seconds.
  }, 30_000);

  it("deletes the remote and acknowledged rows a newer body covers and keeps the others", async () => {
    const { w, d, a } = await opened([p("alpha")]);
    expect(a.type(" acked").status).toBe("applied");
    await d.send();
    const web = browser(w);
    web.append("covered");
    await w.time.advance(PROBE_INTERVAL);
    // The queue downloads this state, but only after a second web edit and a second typed row.
    const body = w.server.snapshot("p").update;
    const version = w.server.sequence("p");
    web.append("later");
    await w.time.advance(PROBE_INTERVAL);
    expect(a.type(" unsent", 0).status).toBe("applied");
    await d.settle();
    const rows = await d.allRows();
    const later = rows.filter(({ origin }) => origin === "remote").at(-1)!;
    const unsent = rows.filter(({ acknowledged }) => !acknowledged);
    expect(rows.filter(({ acknowledged }) => acknowledged).length).toBeGreaterThanOrEqual(3);
    const shown = a.text();
    await d.replica.write(function* (tx) {
      yield* tx.run({ table: "download_pages", key: "p" }, "UPDATE download_pages SET body = ?, version = ? WHERE page_id = ?", [body, version, "p"]);
    });
    await d.settle();
    expect((await d.allRows()).map(({ operation_id }) => operation_id)).toEqual([later.operation_id, ...unsent.map(({ operation_id }) => operation_id)]);
    expect(a.text()).toEqual(shown);
    await expectSound(d, a);
  });

  it("applies the part of a newer body that the editing document lacks", async () => {
    const { w, d, a } = await opened([p("alpha")]);
    browser(w).append("beta");
    // The queue publishes the body before the session's own probe finds the change.
    await d.download();
    await d.settle();
    expect(a.text()).toEqual(["alpha", "beta"]);
    expect((await d.allRows()).filter(({ origin }) => origin === "remote")).toEqual([]);
    // The newer body holds all of the one it replaced: the next poll probes and fetches no snapshot to compare.
    const requests = w.log.length;
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    expect(w.log.slice(requests).map(({ kind }) => kind)).toEqual(["changes"]);
    await expectSound(d, a);
  });
});

describe("sending", () => {
  it("sends a row whose reply was lost again under the same ID, and the server holds it once", async () => {
    const { w, d, a } = await opened([p("alpha")]);
    expect(a.type(" once").status).toBe("applied");
    await d.settle();
    let lose = true;
    w.fault.send = () => {
      if (!lose) return undefined;
      lose = false;
      return "lose";
    };
    await d.send();
    expect((await d.rows()).length).toBeGreaterThan(0);
    await w.time.advance(5_000);
    await d.send();
    expect(await d.rows()).toEqual([]);
    expect(occurrences(serverText(w), "once")).toBe(1);
    // The probe sees the sequence move; the snapshot difference adds nothing, so no remote row is stored.
    await w.time.advance(PROBE_INTERVAL);
    expect((await d.allRows()).filter(({ origin }) => origin === "remote")).toEqual([]);
    expect(a.text()).toEqual(["alpha once"]);
  });

  // Refusals that block the page whatever rows the request carried. Others can block one row (a row the sender
  // merged is one row: `invalid_document_update` and `payload_too_large` of one row block it), or never block.
  const blocking: Record<string, string> = {
    "404 not_found": "gone",
    "423 locked": "locked",
    "400 invalid_input": "rejected",
    "413 document_too_large": "too-large",
  };

  it("knows every refusal in the sender's table", () => {
    expect(Object.keys(blocking).every((refusal) => refusal in UPDATE_REFUSALS)).toBe(true);
  });

  it.each(Object.keys(UPDATE_REFUSALS))("shows what the sender did after %s", async (refusal) => {
    const [status, code] = refusal.split(" ");
    const { w, d, a } = await opened([p("alpha")]);
    expect(a.type(" w1").status).toBe("applied");
    await d.settle();
    let refused = 0;
    w.fault.send = () => {
      if (refused) return undefined;
      refused++;
      return refuse(Number(status), code!, 1_000);
    };
    await d.send();
    expect(refused).toBe(1);
    await d.settle();
    // The session is read-only exactly while the sender's block stops the page (a clock wait does not).
    const stored = (await d.head())?.blocked ?? null;
    const block = stored === "clock" ? null : stored;
    if (blocking[refusal]) expect(block).toBe(blocking[refusal]);
    if (block) {
      expect(state(d)).toEqual({ status: "open", readOnly: block });
      expect(a.type(" w2")).toMatchObject({ status: "refused", reason: "read-only" });
      expect(occurrences(serverText(w), "w1")).toBe(0);
      return;
    }
    if (refusal === "409 unsupported_page_type") {
      // The rows became recovery text; the catalog refresh then shows the page as no Document any more.
      expect(await d.recovered()).toBe(" w1");
      await d.publish({ frames: [{ ...page("p"), pageType: "whiteboard" } as PageFrame] });
      await d.settle();
      expect(state(d)).toEqual({ status: "unsupported" });
      expect(await d.rows()).toEqual([]);
      return;
    }
    if (refusal === "409 mobile_generation_changed") {
      w.server.restoreGeneration(RESTORED);
      await d.publish({ generation: RESTORED });
      for (let round = 0; round < 4 && state(d)?.status !== "waiting"; round++) {
        await w.time.advance(30_000);
        await d.send();
        await d.settle();
      }
      expect(state(d)).toEqual({ status: "waiting" });
      await d.download();
      await d.settle();
    }
    expect(state(d)).toEqual({ status: "open", readOnly: null });
    for (let round = 0; round < 8 && (await d.rows()).length; round++) {
      await w.time.advance(30_000);
      await d.send();
    }
    expect(await d.rows()).toEqual([]);
    expect(occurrences(serverText(w), "w1")).toBe(1);
    expect(a.type(" w2").status).toBe("applied");
    await d.send();
    expect(paragraphs(w.server.doc("p"))).toEqual(["alpha w1 w2"]);
    await expectSound(d, a);
  });

  // The sender ends access on `409 unsupported_page_type` before a catalog refresh shows the page as something else.
  // What the editing document holds of the rows that became recovery text is on no disk and no server: no later row
  // may build on it.
  it("takes no edit after the server refuses the page as no Document until the catalog changes, then sends what is typed next", async () => {
    const { w, d, a } = await opened([p("alpha")]);
    expect(a.type(" first").status).toBe("applied");
    await d.settle();
    w.fault.send = () => {
      w.fault.send = undefined;
      return refuse(409, "unsupported_page_type");
    };
    const refreshes = d.refreshes();
    await d.send();
    expect(await d.recovered()).toBe(" first");
    await d.settle();
    // The catalog still lists the page as a Document: the page takes no edit, and the catalog is asked to refresh.
    expect(state(d)).toEqual({ status: "unsupported" });
    expect(d.refreshes()).toBeGreaterThan(refreshes);
    expect(a.type(" refused")).toMatchObject({ status: "refused", reason: "read-only" });
    await w.time.advance(PROBE_INTERVAL);
    await d.send();
    expect(w.log.filter(({ kind }) => kind === "send")).toHaveLength(1);
    expect(await d.rows()).toEqual([]);
    await d.publish();
    await d.settle();
    expect(state(d)).toEqual({ status: "open", readOnly: null });
    expect(a.text()).toEqual(["alpha"]);
    expect(a.type(" second").status).toBe("applied");
    await d.send();
    expect(await d.rows()).toEqual([]);
    expect(await d.head()).toMatchObject({ blocked: null });
    expect(paragraphs(w.server.doc("p"))).toEqual(["alpha second"]);
    await expectSound(d, a);
  });

  it("writes no row released after the write that ended access, before the session saw that write", async () => {
    const { w, d, a } = await opened([p("alpha")]);
    expect(a.type(" first").status).toBe("applied");
    await d.settle();
    // The keystroke comes in the commit's notification, after the session's own listener and before its read.
    let typed: string | undefined;
    const stop = d.replica.subscribe(({ changes }) => {
      if (typed === undefined && changes.some(({ table }) => table === "document_heads")) typed = a.type(" late").status;
    });
    await d.replica.write((tx) => endDocumentBody(tx, "p"));
    stop();
    expect(typed).toBe("applied");
    await d.settle();
    expect(await d.recovered()).toBe(" first");
    expect(await d.rows()).toEqual([]);
    expect(state(d)).toEqual({ status: "open", readOnly: null });
    expect(a.type(" second").status).toBe("applied");
    await d.send();
    expect(paragraphs(w.server.doc("p"))).toEqual(["alpha second"]);
    await expectSound(d, a);
  });

  it("writes no row of the earlier build after the rebuild's head, while the journal is busy with another page", async () => {
    const w = await world(cleanup, [page("p"), page("q")]);
    seed(w, [p("alpha")]);
    seed(w, [p("quiet")], "q");
    const d = await w.launch();
    await d.download("p");
    await d.download("q");
    const a = d.open("p");
    const b = d.open("q");
    await d.settle();
    expect(a.type(" first").status).toBe("applied");
    await d.settle();
    // In the commit's notification a keystroke on q starts a journal write, and one on p waits behind it.
    let typed: string[] | undefined;
    const stop = d.replica.subscribe(({ changes }) => {
      if (!typed && changes.some(({ table }) => table === "document_heads")) typed = [b.type(" other").status, a.type(" late").status];
    });
    await d.replica.write((tx) => endDocumentBody(tx, "p"));
    stop();
    expect(typed).toEqual(["applied", "applied"]);
    await d.settle();
    expect(await d.rows("p")).toEqual([]);
    expect(state(d, "p")).toEqual({ status: "open", readOnly: null });
    expect(a.type(" second").status).toBe("applied");
    await d.send();
    expect(paragraphs(w.server.doc("p"))).toEqual(["alpha second"]);
    expect(paragraphs(w.server.doc("q"))).toEqual(["quiet other"]);
  });

  it("stores no server state that arrives after the write that ended access, so the old build stays closed", async () => {
    const { w, d, a } = await opened([p("alpha")]);
    // The row stays unsent until access ends.
    w.fault.send = () => refuse(500, "internal");
    expect(a.type(" first").status).toBe("applied");
    await d.settle();
    browser(w).append("web");
    // The access-ending write commits while the probe's snapshot is on its way, and the snapshot's write comes after
    // it. The session's own read of what changed is held until then, as a busy reader on the iPad can be.
    let ended: Promise<unknown> | undefined;
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const readSnapshot = d.replica.readSnapshot.bind(d.replica);
    w.fault.snapshot = () => {
      w.fault.snapshot = w.fault.send = undefined;
      ended = d.replica.write((tx) => endDocumentBody(tx, "p"));
      d.replica.readSnapshot = (async (...args: Parameters<typeof readSnapshot>) => {
        await held;
        return readSnapshot(...args);
      }) as typeof d.replica.readSnapshot;
      return undefined;
    };
    await w.time.advance(PROBE_INTERVAL);
    expect(ended).toBeDefined();
    await ended;
    // Every write queued before this one, the snapshot's included, has committed or given up.
    await d.replica.write(function* () {});
    d.replica.readSnapshot = readSnapshot;
    release();
    await d.settle();
    expect(await d.recovered()).toBe(" first");
    expect(state(d)).toEqual({ status: "open", readOnly: null });
    expect(a.text()).toEqual(["alpha", "web"]);
    expect(a.type(" second").status).toBe("applied");
    await d.settle();
    expect(await d.rows()).toHaveLength(1);
    // The 500s left the page in its back-off.
    for (let round = 0; round < 8 && (await d.rows()).length; round++) {
      await w.time.advance(30_000);
      await d.send();
    }
    expect(await d.rows()).toEqual([]);
    expect(paragraphs(w.server.doc("p"))).toEqual(["alpha", "web second"]);
    await expectSound(d, a);
  });

  /**
   * A probe's snapshot request leaves with the vector of the current build's document and its reply is held; then
   * access ends for the rows, which deletes the acknowledged row, and the session rebuilds from the body alone.
   */
  async function heldPull() {
    const { w, d, a } = await opened([p("alpha")]);
    expect(a.type(" acked").status).toBe("applied");
    await d.send();
    expect(paragraphs(w.server.doc("p"))).toEqual(["alpha acked"]);
    // The browser types after the iPad's acknowledged text, which the downloaded body lacks.
    browser(w).insert(0, "alpha acked".length, " web");
    const { wire } = d.sessions.options;
    const snapshot = wire.snapshot.bind(wire);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let calls = 0;
    wire.snapshot = async (...args) => {
      if (calls++ === 0) await held;
      return snapshot(...args);
    };
    cleanup.push(async () => release());
    await w.time.advance(PROBE_INTERVAL);
    expect(calls).toBe(1);
    await d.replica.write((tx) => endDocumentBody(tx, "p"));
    for (let turn = 0; turn < 20 && a.text().join("\n") !== "alpha"; turn++) await w.time.advance(0);
    expect(a.text()).toEqual(["alpha"]);
    return { w, d, a, release, calls: () => calls };
  }

  it("applies no server state that a pull of the earlier build fetched, and the new build catches up by itself", async () => {
    const { w, d, a, release } = await heldPull();
    release();
    await d.settle();
    // The held reply was a difference against the earlier document: applied to this one, it could never integrate.
    expect(state(d)).toEqual({ status: "open", readOnly: null });
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    expect(a.text()).toEqual(["alpha acked web"]);
    expect(state(d)).toEqual({ status: "open", readOnly: null });
    await expectSound(d, a);
  });

  it("fetches a full snapshot for a build that opens incomplete while the earlier build's pull is on its way", async () => {
    const { w, d, a } = await opened([p("alpha")]);
    // A browser's second edit builds on its first. The earlier build's probe sees the change; its snapshot is held.
    const web = author();
    web.receive(w.server.snapshot("p").update);
    w.server.web("p", web.append("first"));
    const second = web.extend(1, " second");
    w.server.web("p", second);
    const { wire } = d.sessions.options;
    const snapshot = wire.snapshot.bind(wire);
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    let calls = 0;
    wire.snapshot = async (...args) => {
      if (calls++ === 0) await held;
      return snapshot(...args);
    };
    cleanup.push(async () => release());
    await w.time.advance(PROBE_INTERVAL);
    expect(calls).toBe(1);
    // The replica holds only the second edit, and a failed journal write makes the session rebuild: incomplete.
    await d.replica.write((tx) => appendDocumentUpdate(tx, { pageId: "p", operationId: w.newId(), bytes: second, origin: "remote" }));
    const write = d.replica.write.bind(d.replica);
    d.replica.write = (() => {
      d.replica.write = write;
      return Promise.reject(new Error("SQLITE_FULL: injected"));
    }) as typeof d.replica.write;
    expect(a.type(" lost").status).toBe("applied");
    for (let turn = 0; turn < 20 && calls < 2; turn++) await w.time.advance(0);
    // Its own full snapshot, not the earlier build's request, which was taken against another document.
    expect(calls).toBe(2);
    expect(paragraphs(live(d))).toEqual(["alpha", "first second"]);
    release();
    await d.settle();
    d.sessions.session("p")!.retry();
    await d.settle();
    expect(state(d)).toEqual({ status: "open", readOnly: null });
    expect(a.text()).toEqual(["alpha", "first second"]);
  });

  it("repairs, from what the replica stored, server state the server lost and a typed row builds on", async () => {
    const { w, d, a } = await opened([p("alpha")]);
    const before = w.server.snapshot("p").update;
    browser(w).append("unsaved");
    await w.time.advance(PROBE_INTERVAL);
    expect(a.text()).toEqual(["alpha", "unsaved"]);
    // The server stops before saving the browser's typing; the iPad typed into it.
    w.server.restore("p", before);
    expect(a.type(" ipad", 1).status).toBe("applied");
    await d.settle();
    expect(await d.rows()).toHaveLength(1);
    for (let round = 0; round < 3 && (await d.rows()).length; round++) {
      await d.send();
      await w.time.advance(10_000);
    }
    expect(await d.rows()).toEqual([]);
    expect(paragraphs(w.server.doc("p"))).toEqual(["alpha", "unsaved ipad"]);
  });
});

describe("budget", () => {
  it("refuses a request at dispatch once the session's 10 of the minute are used, even after it waited for none", async () => {
    const { d } = await opened([p("alpha")]);
    const requests = new SessionRequests(d.drafts.requests, () => 0);
    const take = vi.spyOn(d.drafts.requests, "take");
    // Eleven requests passed the wait at the same time; the eleventh is refused as it leaves.
    const hooks = Array.from({ length: SESSION_REQUESTS_PER_MINUTE + 1 }, () => requests.beforeSend());
    for (const hook of hooks.slice(0, -1)) hook.checkAtDispatch!();
    expect(() => hooks.at(-1)!.checkAtDispatch!()).toThrow(RequestsFull);
    expect(take).toHaveBeenCalledTimes(SESSION_REQUESTS_PER_MINUTE);
  });

  it("waits while the account's 30 requests a minute are used up", async () => {
    const { w, d } = await opened([p("alpha")]);
    const probes = () => w.log.filter(({ kind }) => kind === "changes").map(({ at }) => at);
    expect(probes()).toHaveLength(1);
    // Downloads and the sender used up the minute.
    const full = w.time.now();
    for (let i = 0; i < 30; i++) d.drafts.requests.take();
    await w.time.advance(59_000);
    expect(probes()).toHaveLength(1);
    await w.time.advance(1_000);
    expect(probes()).toHaveLength(2);
    // The next one is 10 seconds after it, not at once.
    await w.time.advance(9_000);
    expect(probes()).toHaveLength(2);
    expect(probes()[1]).toBeGreaterThanOrEqual(full + MINUTE);
  });

  it("makes at most 10 requests a minute, so the sender keeps its 20", async () => {
    const { w, d } = await opened([p("alpha")]);
    const web = browser(w);
    // A web edit every second: each probe finds a change and asks for a snapshot.
    for (let second = 0; second < 180; second++) {
      web.append(`web ${second}`);
      await w.time.advance(1_000);
    }
    const made = w.log.filter(({ kind }) => kind !== "send").map(({ at }) => at);
    for (const at of made) expect(made.filter((other) => other > at - MINUTE && other <= at).length).toBeLessThanOrEqual(SESSION_REQUESTS_PER_MINUTE);
    expect(made.length).toBeGreaterThan(20);
    expect(d.drafts.requests.next(20)).toBe(0);
  });
});

describe("access", () => {
  it("destroys the live team Document and keeps its journal opaque when access ends", async () => {
    const { d, a } = await opened([p("alpha")], true);
    expect(a.type(" pending").status).toBe("applied");
    await d.settle();
    const before = await d.replica.read("SELECT operation_id, bytes FROM document_updates WHERE acknowledged = 0");
    expect(before).toHaveLength(1);
    await d.publish({ frames: [] });
    await d.settle();
    expect(state(d)).toEqual({ status: "ended" });
    expect(d.documents.get("p")!().isDestroyed).toBe(true);
    expect(a.type("more")).toMatchObject({ status: "refused", reason: "read-only" });
    expect(await d.recovered()).toBeUndefined();
    expect(await d.replica.read("SELECT operation_id, bytes FROM document_updates WHERE acknowledged = 0")).toEqual(before);
  });

  it("closes and destroys the document when access ends while a pane is open, keeping only the typed text", async () => {
    const { w, d, a } = await opened([p("alpha secretword")]);
    expect(a.type(" typedword").status).toBe("applied");
    await d.settle();
    await d.publish({ frames: [] });
    await d.settle();
    expect(state(d)).toEqual({ status: "ended" });
    expect(d.documents.get("p")!().isDestroyed).toBe(true);
    expect(a.type("x")).toMatchObject({ status: "refused", reason: "read-only" });
    expect(await d.recovered()).toBe(" typedword");
    await finishSearchPurges(d.replica);
    expect(await scanReplica(d.replica, ["secretword"])).toEqual([]);
    // The send the edit scheduled finds no rows: the sender goes idle (the manual clock fails on a timer that keeps
    // firing without time passing), the page is not probed and nothing is sent.
    await w.time.advance(10 * MINUTE);
    expect(w.log.map(({ kind }) => kind)).toEqual(["changes"]);
  });

  it("writes no row when access ends between an undo step's release and its journal write", async () => {
    const { d, a } = await opened([p("alpha secretword")]);
    expect(a.type(" undone").status).toBe("applied");
    await d.send();
    // The catalog's write that ends access is queued before the journal write of the undo step.
    const ending = d.publish({ frames: [] });
    expect(a.undo().status).toBe("applied");
    await ending;
    await d.settle();
    expect(state(d)).toEqual({ status: "ended" });
    expect(await d.allRows()).toEqual([]);
    expect(await d.edits()).toEqual([]);
    await finishSearchPurges(d.replica);
    expect(await scanReplica(d.replica, ["secretword", "undone"])).toEqual([]);
  });

  it("writes no row when access ends before the write of a typed update", async () => {
    const { d, a } = await opened([p("alpha secretword")]);
    const ending = d.publish({ frames: [] });
    expect(a.type(" latetyped").status).toBe("applied");
    await ending;
    await d.settle();
    expect(state(d)).toEqual({ status: "ended" });
    expect(await d.allRows()).toEqual([]);
    await finishSearchPurges(d.replica);
    expect(await scanReplica(d.replica, ["secretword", "latetyped"])).toEqual([]);
  });

  it("turns a row whose write was in flight when access ended into recovery text", async () => {
    const { d, a } = await opened([p("alpha secretword")]);
    expect(a.type(" inflight").status).toBe("applied");
    // The journal write was queued first; the catalog's purge follows it in the same queue.
    await d.publish({ frames: [] });
    await d.settle();
    expect(state(d)).toEqual({ status: "ended" });
    expect(await d.recovered()).toBe(" inflight");
    await finishSearchPurges(d.replica);
    expect(await scanReplica(d.replica, ["secretword"])).toEqual([]);
  });

  it("reopens from the new body after a restore generation, once the sender has reconciled what was typed", async () => {
    const { w, d, a } = await opened([p("alpha")]);
    expect(a.type(" sent").status).toBe("applied");
    await d.send();
    expect(a.type(" unsent").status).toBe("applied");
    await d.settle();
    const seen = states(d);
    w.server.restoreGeneration(RESTORED);
    await d.publish({ generation: RESTORED });
    await d.settle();
    await d.send();
    await d.settle();
    // The editing document closed; it reopens once the rows are reconciled and the new body is downloaded.
    expect(seen.map(({ status }) => status)).toContain("loading");
    expect(state(d)).toEqual({ status: "waiting" });
    await d.download();
    await d.settle();
    expect(state(d)).toEqual({ status: "open", readOnly: null });
    expect(a.text()).toEqual(["alpha sent unsent"]);
    await d.send();
    expect(paragraphs(w.server.doc("p"))).toEqual(["alpha sent unsent"]);
    expect(await d.rows()).toEqual([]);
  });

  it("reopens after signing in again, once the sender has reconciled the rows under the new session", async () => {
    const { w, d, a } = await opened([p("alpha")]);
    expect(a.type(" typed").status).toBe("applied");
    await d.settle();
    const seen = states(d);
    w.server.session = "session-2";
    await d.publish({ session: "session-2" });
    await d.settle();
    await d.send();
    await d.settle();
    expect(seen.map(({ status }) => status)).toContain("reconciling");
    expect(state(d)).toEqual({ status: "open", readOnly: null });
    expect((await d.edits()).every(({ session }) => session === "session-2")).toBe(true);
    await d.send();
    expect(occurrences(serverText(w), "typed")).toBe(1);
    expect(a.text()).toEqual(["alpha typed"]);
  });

  it("stays read-only and stores nothing on a replica restored from a device backup", async () => {
    const w = await world(cleanup);
    seed(w, [p("alpha")]);
    const d = await w.launch();
    await d.download();
    Object.defineProperty(d.replica, "restoredFromBackup", { get: () => true });
    const a = d.open();
    await d.settle();
    expect(state(d)).toEqual({ status: "open", readOnly: "restored" });
    expect(a.type("x")).toMatchObject({ status: "refused", reason: "read-only" });
    browser(w).append("beta");
    await w.time.advance(PROBE_INTERVAL * 2);
    expect(w.log).toEqual([]);
    expect(await d.allRows()).toEqual([]);
  });
});

describe("kill and relaunch", () => {
  it("keeps every journaled edit and sends nothing twice, whichever write a kill interrupts", async () => {
    for (let point = 1; point <= 14; point++) {
      for (const when of ["before", "after"] as const) {
        const w = await world(cleanup);
        seed(w, [p("alpha")]);
        let d = await w.launch();
        await d.download();
        const a = d.open();
        await d.settle();
        browser(w).append("webword");
        // Count this launch's writes from here; kill before the chosen one starts or after it commits.
        const write = d.replica.write.bind(d.replica);
        const first = d;
        let writes = 0;
        d.replica.write = ((run: Parameters<typeof write>[0]) => {
          writes++;
          if (writes === point && when === "before") first.kill();
          const result = write(run);
          if (writes === point && when === "after") void result.then(first.kill, first.kill);
          return result;
        }) as typeof d.replica.write;
        const confirmed: string[] = [];
        for (let step = 0; step < 4 && d.alive(); step++) {
          const word = `k${step}`;
          if (a.type(` ${word}`).status === "applied") {
            await d.settle();
            const journaled = (await d.edits()).some(({ typed }) => typed.includes(word));
            if (journaled || occurrences(serverText(w), word)) confirmed.push(word);
          }
          await w.time.advance(PROBE_INTERVAL);
          await d.send();
        }
        if (d.alive()) d.kill();
        d = await w.launch();
        const b = d.open();
        await d.settle();
        for (let round = 0; round < 4; round++) {
          await w.time.advance(30_000);
          await d.send();
        }
        const label = `kill ${when} write ${point}`;
        const server = serverText(w);
        const shown = b.text().join("\n");
        for (const word of confirmed) {
          expect(occurrences(server, word), `${word} on the server, ${label}`).toBe(1);
          expect(occurrences(shown, word), `${word} shown, ${label}`).toBe(1);
        }
        for (let step = 0; step < 4; step++) expect(occurrences(server, `k${step}`), label).toBeLessThanOrEqual(1);
        expect(occurrences(shown, "webword"), label).toBe(1);
        expect(shown, label).toBe(server);
        expect(await d.rows(), label).toEqual([]);
        await expectSound(d, b);
        for (const stop of cleanup.splice(0).reverse()) await stop();
      }
    }
  }, 120_000);
});

describe("batches over a row", () => {
  const big = "字".repeat(24_000);

  /** Two inserts of 24,000 three-byte characters in one batch, as Swift sends edits queued behind one in flight. */
  function largeBatch(pane: TestPane) {
    const block = pane.view!.blocks[0]!;
    const at = pane.deliveries.length;
    const offset = blockText(block).length;
    pane.pane.receive({
      type: "edits",
      revision: pane.view!.revision,
      edits: [
        { sequence: 1_001, edit: { type: "insert", at: { block: block.ref, offset }, text: big } },
        { sequence: 1_002, edit: { type: "insert", at: { block: block.ref, offset: offset + big.length }, text: big } },
      ],
    });
    const acks = pane.deliveries.slice(at).find((delivery) => delivery.type === "acks");
    return acks?.type === "acks" ? acks.acks.map(({ status }) => status) : [];
  }

  async function sendAll(w: World, d: Launch) {
    for (let round = 0; round < 6 && (await d.rows()).length; round++) {
      await d.send();
      await w.time.advance(5_000);
    }
  }

  it("journals a batch over 128 KiB as rows cut between its members, each within the limit, and the server gets it once", async () => {
    const { w, d, a } = await opened([p("alpha")]);
    expect(largeBatch(a)).toEqual(["applied", "applied"]);
    await d.settle();
    const rows = await d.rows();
    expect(rows.map(({ typed }) => typed)).toEqual([big, big]);
    for (const { bytes } of rows) expect(bytes.length).toBeLessThanOrEqual(ROW_LIMIT);
    await sendAll(w, d);
    expect(await d.rows()).toEqual([]);
    expect(await d.head()).toMatchObject({ blocked: null });
    expect(state(d)).toEqual({ status: "open", readOnly: null });
    expect(paragraphs(w.server.doc("p"))).toEqual(["alpha" + big + big]);
    await expectSound(d, a);
  });

  it("cuts exactly at the journal's row limit: members that fit share a row, one byte more makes two, and none is split", () => {
    const members = (second: number) => {
      const doc = new Y.Doc();
      doc.clientID = 7;
      const text = doc.getText("t");
      const updates: Uint8Array[] = [];
      doc.on("update", (update: Uint8Array) => updates.push(update));
      text.insert(0, "a".repeat(70_000));
      text.insert(70_000, "b".repeat(second));
      doc.destroy();
      return [
        { updates: [updates[0]!], typed: "a", record: typedIn(updates[0]!, "a") },
        { updates: [updates[1]!], typed: "b", record: typedIn(updates[1]!, "b") },
      ];
    };
    const merged = (second: number) => Y.mergeUpdates(members(second).map(({ updates }) => updates[0]!)).length;
    let second = ROW_LIMIT - 70_100;
    while (merged(second + 1) <= ROW_LIMIT) second++;
    expect(merged(second)).toBe(ROW_LIMIT);
    const fits = rowsOf(members(second));
    const [a, b] = [0, 70_000].map((clock) => ({ client: 7, clock, len: 1 }));
    expect(fits.map(({ update, typed, record }) => [update.length, typed, record.typed])).toEqual([[ROW_LIMIT, "ab", [a, b]]]);
    const over = rowsOf(members(second + 1));
    expect(over.map(({ typed, record }) => [typed, record.typed])).toEqual([
      ["a", [a]],
      ["b", [b]],
    ]);
    expect(over.every(({ update }) => update.length <= ROW_LIMIT)).toBe(true);
    // A member is one row even over the limit: the context keeps each within 96 KiB, so this never reaches the journal.
    expect(rowsOf([{ updates: members(70_000).flatMap(({ updates }) => updates), typed: "ab", record: untold("ab") }])).toHaveLength(1);
  });

  it("keeps whole members when a kill falls between the rows of one batch, and the server gets each once", async () => {
    const { w, d, a } = await opened([p("alpha")]);
    const write = d.replica.write.bind(d.replica);
    let writes = 0;
    // The batch's first row commits in the journal's next write; the process dies before the second.
    d.replica.write = (async (work: Parameters<typeof write>[0]) => {
      const result = await write(work);
      if (++writes === 1) d.kill();
      return result;
    }) as typeof d.replica.write;
    expect(largeBatch(a)).toEqual(["applied", "applied"]);
    await w.time.quiet();
    expect(d.alive()).toBe(false);
    const e = await w.launch();
    expect((await e.rows()).map(({ typed }) => typed)).toEqual([big]);
    const b = e.open();
    await e.settle();
    expect(b.text()).toEqual(["alpha" + big]);
    await sendAll(w, e);
    expect(await e.rows()).toEqual([]);
    expect(paragraphs(w.server.doc("p"))).toEqual(["alpha" + big]);
    await expectSound(e, b);
  });

  it("types only what the model accepted: a refusal that left a change behind is acknowledged but recovers no text", async () => {
    const { d, a } = await opened([p("alpha")]);
    const controller = (a.pane as unknown as { controller: { perform(edit: unknown): unknown } }).controller;
    const perform = controller.perform.bind(controller);
    controller.perform = (edit) => {
      perform(edit);
      return { ok: false, reason: "unsupported" };
    };
    expect(a.type(" left").status).toBe("applied");
    controller.perform = perform;
    expect(a.type(" typed").status).toBe("applied");
    await d.settle();
    expect((await d.rows()).map(({ typed }) => typed)).toEqual(["", " typed"]);
    expect(a.text()).toEqual(["alpha left typed"]);
  });
});

describe("server state the server lost", () => {
  it("sends again, as a row with no typed text, browser typing the server served and then lost", async () => {
    const { w, d, a } = await opened([p("alpha")]);
    const before = w.server.snapshot("p").update;
    browser(w).append("unsaved");
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    expect(a.text()).toEqual(["alpha", "unsaved"]);
    // The server stops before saving the browser's typing: its copy lacks the paragraph, and its head moved.
    w.server.restore("p", before);
    expect(a.type(" more", 0).status).toBe("applied");
    await d.send();
    expect(paragraphs(w.server.doc("p"))).toEqual(["alpha more"]);
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    expect((await d.rows()).map(({ typed }) => typed)).toEqual([""]);
    await d.send();
    expect(paragraphs(w.server.doc("p"))).toEqual(["alpha more", "unsaved"]);
    expect(a.text()).toEqual(paragraphs(w.server.doc("p")));
    // Sent once: later pulls compare again and find nothing missing.
    for (let i = 0; i < 3; i++) await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    expect(await d.rows()).toEqual([]);
    expect(w.server.accepted).toHaveLength(2);
    await expectSound(d, a);
  });

  it("sends again browser typing it learned from a newer body and the server then lost", async () => {
    const { w, d, a } = await opened([p("alpha")]);
    const before = w.server.snapshot("p").update;
    // The session's probes fail: the iPad learns of the browser's paragraph only from the body the queue downloads.
    w.fault.changes = () => refuse(500, "internal");
    browser(w).append("unsaved");
    await d.download();
    await d.settle();
    expect(a.text()).toEqual(["alpha", "unsaved"]);
    w.server.restore("p", before);
    w.fault.changes = undefined;
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    expect((await d.rows()).map(({ typed, server }) => [typed, server])).toEqual([["", true]]);
    await d.send();
    expect(paragraphs(w.server.doc("p"))).toEqual(["alpha", "unsaved"]);
    expect(a.text()).toEqual(paragraphs(w.server.doc("p")));
    await expectSound(d, a);
  });

  it("sends again browser typing it learned from a body that a later body without it replaced before the next pull", async () => {
    const { w, d, a } = await opened([p("alpha")]);
    const before = w.server.snapshot("p").update;
    w.fault.changes = () => refuse(500, "internal");
    browser(w).append("unsaved");
    await d.download();
    await d.settle();
    expect(a.text()).toEqual(["alpha", "unsaved"]);
    // The server loses the paragraph, the browser types on, and the next body the queue stores lacks the paragraph: the
    // replica no longer holds what the iPad showed, only the editing document does.
    w.server.restore("p", before);
    browser(w).append("later");
    await d.download();
    await d.settle();
    expect([...a.text()].sort()).toEqual(["alpha", "later", "unsaved"]);
    w.fault.changes = undefined;
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    expect((await d.rows()).map(({ typed, server }) => [typed, server])).toEqual([["", true]]);
    await d.send();
    expect([...paragraphs(w.server.doc("p"))].sort()).toEqual(["alpha", "later", "unsaved"]);
    expect(a.text()).toEqual(paragraphs(w.server.doc("p")));
    await expectSound(d, a);
  });

  it("keeps a replaced body for the build: the server can get the paragraph back from elsewhere and lose it again", async () => {
    const { w, d, a } = await opened([p("alpha")]);
    const before = w.server.snapshot("p").update;
    w.fault.changes = () => refuse(500, "internal");
    browser(w).append("unsaved");
    const saved = w.server.snapshot("p").update;
    await d.download();
    await d.settle();
    w.server.restore("p", before);
    browser(w).append("later");
    await d.download();
    await d.settle();
    const lost = w.server.snapshot("p").update;
    // Another replica sends the paragraph back before this iPad's next pull, which then finds nothing missing.
    w.server.restore("p", Y.mergeUpdates([saved, lost]));
    w.fault.changes = undefined;
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    expect(await d.rows()).toEqual([]);
    // The server loses it again: the iPad sends it back from what it stored when the server had it again, or from the
    // replaced body.
    w.server.restore("p", lost);
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    expect((await d.rows()).map(({ typed, server }) => [typed, server])).toEqual([["", true]]);
    await d.send();
    expect([...paragraphs(w.server.doc("p"))].sort()).toEqual(["alpha", "later", "unsaved"]);
    expect(a.text()).toEqual(paragraphs(w.server.doc("p")));
    await expectSound(d, a);
  });

  // Seeds 70169 and 90299 of session.random, reduced. The browser's paragraph reaches the iPad only in a body, a later
  // body without it replaces that body, and the server then gets it back from elsewhere. Nothing was lost by the time of
  // the next pull, and the pull asks only for what the editing document lacks, which still shows the paragraph: the
  // replica's copy kept lacking it, until a relaunch at the earliest.
  it("stores browser typing the server got back after a later body without it replaced the body that held it", async () => {
    const { w, d, a } = await opened([p("alpha")]);
    const before = w.server.snapshot("p").update;
    browser(w).append("unsaved");
    const withText = w.server.snapshot("p").update;
    await d.download();
    await d.settle();
    w.server.restore("p", before);
    await d.download();
    await d.settle();
    w.server.restore("p", withText);
    for (let i = 0; i < 4; i++) {
      await w.time.advance(PROBE_INTERVAL);
      await d.settle();
    }
    expect(await d.rows()).toEqual([]);
    expect(a.text()).toEqual(["alpha", "unsaved"]);
    const stored = await d.stored();
    expect(paragraphs(stored)).toEqual(["alpha", "unsaved"]);
    expect(Buffer.from(canonicalState(stored)).equals(Buffer.from(canonicalState(w.server.doc("p"))))).toBe(true);
    stored.destroy();
  });

  // Seed 90299 of session.random, reduced: the server gets back only part of what the replaced body held, and the
  // browser types into that part before the next pull. That pull's remote row builds on text the replica lacks, and the
  // row of what the server still lacks is journaled. Once the server acknowledges that row, the next pull stores the
  // rest: the replica's copy is complete and equal to the server's.
  it("stores what the server got back of a replaced body once the row of what it still lacked is acknowledged", async () => {
    const { w, d, a } = await opened([p("alpha")]);
    const before = w.server.snapshot("p").update;
    const web = browser(w);
    web.append("one");
    const one = w.server.snapshot("p").update;
    web.append("two");
    await d.download();
    await d.settle();
    w.server.restore("p", before);
    await d.download();
    await d.settle();
    w.server.restore("p", one);
    web.insert(1, 3, " more");
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    expect((await d.rows()).map(({ typed, server }) => [typed, server])).toEqual([["", true]]);
    await d.send();
    for (let i = 0; i < 2; i++) {
      await w.time.advance(PROBE_INTERVAL);
      await d.settle();
    }
    expect(await d.rows()).toEqual([]);
    expect(paragraphs(w.server.doc("p"))).toEqual(["alpha", "one more", "two"]);
    expect(a.text()).toEqual(paragraphs(w.server.doc("p")));
    const stored = await d.stored();
    expect(paragraphs(stored)).toEqual(["alpha", "one more", "two"]);
    expect(Buffer.from(canonicalState(stored)).equals(Buffer.from(canonicalState(w.server.doc("p"))))).toBe(true);
    stored.destroy();
  });

  // Until the server holds it again, what only a replaced body held stays out of the stored copy: the row of it waits
  // unsent, and a stored copy that held it would count it as the server's, so signing in again would drop that row.
  it("keeps what the server still lacks of a replaced body out of the stored copy while the row of it waits", async () => {
    const { w, d, a } = await typedIntoReplacedBody();
    browser(w).append("later");
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    // The order of the two paragraphs depends on the documents' client IDs.
    expect([...a.text()].sort()).toEqual(["alpha", "later", "unsaved typed"]);
    // The server state the replica stored: the body and the remote and acknowledged rows.
    const [body] = await d.replica.read<{ body: Uint8Array }>("SELECT body FROM download_pages WHERE page_id = 'p'");
    const rows = await d.replica.read<{ bytes: Uint8Array }>(
      "SELECT bytes FROM document_updates WHERE page_id = 'p' AND (origin = 'remote' OR acknowledged = 1) ORDER BY sequence",
    );
    const stored = new Y.Doc();
    cleanup.push(async () => stored.destroy());
    stored.getXmlFragment(DOCUMENT_FIELD);
    Y.applyUpdate(stored, body!.body);
    for (const { bytes } of rows) Y.applyUpdate(stored, bytes);
    expect(paragraphs(stored)).toEqual(["alpha", "later"]);
    expect((await d.rows()).map(({ server }) => server)).toEqual([false, true]);
  });

  // Once stored, what the server got back is not stored again: a later pull stores only its own change.
  it("stores what the server got back of a replaced body once, not again at later pulls", async () => {
    const { w, d } = await opened([p("alpha")]);
    const before = w.server.snapshot("p").update;
    browser(w).append("unsaved");
    const withText = w.server.snapshot("p").update;
    await d.download();
    await d.settle();
    w.server.restore("p", before);
    await d.download();
    await d.settle();
    w.server.restore("p", withText);
    for (let i = 0; i < 2; i++) {
      await w.time.advance(PROBE_INTERVAL);
      await d.settle();
    }
    const remote = async () =>
      (await d.replica.read<{ n: number }>("SELECT count(*) AS n FROM document_updates WHERE page_id = 'p' AND origin = 'remote'"))[0]!.n;
    const after = await remote();
    for (const text of ["later", "and later"]) {
      browser(w).append(text);
      await w.time.advance(PROBE_INTERVAL);
      await d.settle();
    }
    expect(await remote()).toBe(after + 2);
    expect(paragraphs(w.server.doc("p"))).toEqual(["alpha", "unsaved", "later", "and later"]);
  });

  /**
   * Counts the pull's reads of the stored copy for the replaced bodies (`regained`: the body and the acknowledged rows,
   * without the unsent rows `restoreLost` reads too), and runs `during` while the first waits.
   */
  function regainReads(d: Launch, during?: () => Promise<void>) {
    const replica = d.replica as unknown as { readSnapshot: (fn: unknown) => Promise<unknown> };
    const original = replica.readSnapshot.bind(replica);
    const reads = { count: 0 };
    replica.readSnapshot = async (fn: unknown) => {
      const result = (await original(fn)) as Record<string, unknown> | undefined;
      if (result && typeof result === "object" && "rows" in result && "body" in result && !("unsent" in result)) {
        reads.count++;
        if (reads.count === 1) await during?.();
      }
      return result;
    };
    cleanup.push(async () => void (replica.readSnapshot = original));
    return reads;
  }

  async function replacedThenRegained() {
    const { w, d, a } = await opened([p("alpha")]);
    const before = w.server.snapshot("p").update;
    const web = author();
    cleanup.push(async () => web.destroy());
    web.receive(w.server.snapshot("p").update);
    w.server.web("p", web.append("unsaved"));
    const withText = w.server.snapshot("p").update;
    await d.download();
    await d.settle();
    expect(a.text()).toEqual(["alpha", "unsaved"]);
    return { w, d, a, web, before, withText };
  }

  // The review's Q8. What the server got back used to be stored after the pull's row, in a write of its own. When the
  // browser deleted that text before the pull, the pull's row held a deletion of items the stored copy lacked, which
  // waited at its place, and the reader, which layers the unsent rows on the stored copy in order, showed the deleted
  // text that neither the editor nor the server had. Stored first, in the pull's write, the deletion applies.
  it("stores what the server got back ahead of the pull's row in one write, so the reader leaves out what the browser deleted", async () => {
    const { w, d, a, web, before, withText } = await replacedThenRegained();
    w.fault.send = () => refuse(500, "internal");
    expect(a.type(" typed", 0).status).toBe("applied");
    await d.settle();
    w.server.restore("p", before);
    await d.download();
    await d.settle();
    w.server.restore("p", withText);
    let deletion: Uint8Array | undefined;
    const take = (update: Uint8Array) => (deletion = update);
    web.doc.on("update", take);
    web.doc.getXmlFragment(DOCUMENT_FIELD).delete(1, 1);
    web.doc.off("update", take);
    w.server.web("p", deletion!);
    const remote = async () =>
      (await d.replica.read<{ n: number }>("SELECT count(*) AS n FROM document_updates WHERE page_id = 'p' AND origin = 'remote'"))[0]!.n;
    const counts: number[] = [await remote()];
    const replica = d.replica as unknown as { write: (fn: unknown) => Promise<unknown> };
    const write = replica.write.bind(replica);
    replica.write = async (fn: unknown) => {
      const result = await write(fn);
      counts.push(await remote());
      return result;
    };
    cleanup.push(async () => void (replica.write = write));
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    replica.write = write;
    // The pull wrote both rows in one write: a kill keeps both or neither.
    const steps = counts.slice(1).map((count, index) => count - counts[index]!);
    expect(steps.filter((step) => step > 0)).toEqual([2]);
    expect(paragraphs(w.server.doc("p"))).toEqual(["alpha"]);
    expect(a.text()).toEqual(["alpha typed"]);
    const shown = await d.replica.readSnapshot((tx) => readShownDocument(tx, "p"));
    const reader = new Y.Doc();
    cleanup.push(async () => reader.destroy());
    reader.getXmlFragment(DOCUMENT_FIELD);
    Y.applyUpdate(reader, shown!.body);
    expect(paragraphs(reader)).toEqual(["alpha typed"]);
    const stored = await d.stored();
    expect(paragraphs(stored)).toEqual(["alpha typed"]);
    stored.destroy();
  });

  // The review's Q3a and Q3b: access ends while the pull reads the stored copy for the replaced bodies. The pull's
  // write checks that the build is still current (`current`), so no row of the page is stored after access ended.
  it.each(["removed", "trash"] as const)("stores nothing of what the server got back when access ends while the pull compares (%s)", async (ending) => {
    const { w, d, before, withText } = await replacedThenRegained();
    w.server.restore("p", before);
    await d.download();
    await d.settle();
    w.server.restore("p", withText);
    const reads = regainReads(d, async () => {
      await d.publish({ frames: [], trash: ending === "trash" ? ["p"] : [] });
    });
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    expect(reads.count).toBeGreaterThan(0);
    const rows = await d.allRows();
    if (ending === "removed") expect(rows).toEqual([]);
    else expect(rows.filter(({ origin }) => origin === "remote")).toEqual([]);
  });

  // What the server got back is stored in the group of the pull's read (the README, "Storing a read"): a kill after
  // the read was applied and before that group was written keeps neither row, and the next launch reads it again.
  it("keeps neither what the server got back nor the pull's row across a kill before their write, and a relaunch stores the text once", async () => {
    const { w, d, a, before, withText } = await replacedThenRegained();
    w.fault.send = () => refuse(500, "internal");
    expect(a.type(" typed", 0).status).toBe("applied");
    await d.settle();
    w.server.restore("p", before);
    await d.download();
    await d.settle();
    w.server.restore("p", withText);
    const remote = async () =>
      (await d.replica.read<{ n: number }>("SELECT count(*) AS n FROM document_updates WHERE page_id = 'p' AND origin = 'remote'"))[0]!.n;
    const rows = await remote();
    const head = await d.head();
    const journal = d.drafts.journal as unknown as { queueRead: (...args: unknown[]) => Promise<void> };
    const queueRead = journal.queueRead.bind(journal);
    journal.queueRead = (...args: unknown[]) => {
      journal.queueRead = queueRead;
      d.kill();
      return queueRead(...args);
    };
    cleanup.push(async () => void (journal.queueRead = queueRead));
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    expect(await remote()).toBe(rows);
    expect(await d.head()).toEqual(head);
    w.fault.send = undefined;
    const next = await w.launch();
    const b = next.open();
    await next.settle();
    await w.time.advance(PROBE_INTERVAL);
    await next.settle();
    await next.send();
    await next.settle();
    expect(paragraphs(w.server.doc("p"))).toEqual(["alpha typed", "unsaved"]);
    expect(b.text()).toEqual(["alpha typed", "unsaved"]);
    const stored = await next.stored();
    expect(paragraphs(stored)).toEqual(["alpha typed", "unsaved"]);
    stored.destroy();
    expect(await next.rows()).toEqual([]);
  });

  it("keeps a replaced body after a loss it journaled from, for a later loss of what the server still held then", async () => {
    const { w, d, a } = await opened([p("alpha")]);
    const before = w.server.snapshot("p").update;
    w.fault.changes = () => refuse(500, "internal");
    browser(w).append("one");
    const one = w.server.snapshot("p").update;
    browser(w).append("two");
    await d.download();
    await d.settle();
    w.server.restore("p", before);
    browser(w).append("later");
    await d.download();
    await d.settle();
    const lost = w.server.snapshot("p").update;
    // The server gets "one" back from elsewhere but not "two": this iPad journals "two" and sends it.
    w.server.restore("p", Y.mergeUpdates([one, lost]));
    w.fault.changes = undefined;
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    expect((await d.rows()).map(({ typed, server }) => [typed, server])).toEqual([["", true]]);
    await d.send();
    expect([...paragraphs(w.server.doc("p"))].sort()).toEqual(["alpha", "later", "one", "two"]);
    // The server loses both again: "two" is in the acknowledged row, "one" only in the replaced body.
    w.server.restore("p", lost);
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    await d.send();
    expect([...paragraphs(w.server.doc("p"))].sort()).toEqual(["alpha", "later", "one", "two"]);
    expect(a.text()).toEqual(paragraphs(w.server.doc("p")));
    await expectSound(d, a);
  });

  it("journals what the server lost once, even when the server changes again before that row is sent", async () => {
    const { w, d, a } = await opened([p("alpha")]);
    const before = w.server.snapshot("p").update;
    browser(w).append("unsaved");
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    // Sends fail for now, so the row that restores what the server lost stays unsent across the next pulls.
    w.fault.send = () => refuse(500, "internal");
    w.server.restore("p", before);
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    expect((await d.rows()).map(({ typed }) => typed)).toEqual([""]);
    browser(w).append("later");
    for (let i = 0; i < 2; i++) await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    expect([...a.text()].sort()).toEqual(["alpha", "later", "unsaved"]);
    // The server's state after the loss is what the iPad compares with from then on: nothing new is missing.
    expect((await d.rows()).map(({ typed }) => typed)).toEqual([""]);
    w.fault.send = undefined;
    // The failed sends backed the page off; returning to the foreground ends the back-off.
    d.drafts.sender.resume();
    await d.send();
    expect(await d.rows()).toEqual([]);
    expect(paragraphs(w.server.doc("p")).sort()).toEqual(["alpha", "later", "unsaved"]);
    expect(a.text()).toEqual(paragraphs(w.server.doc("p")));
    expect(w.server.accepted).toHaveLength(1);
  });

  it("compares at once after a relaunch on a newer body that lacks a stored remote row, and sends what the server lost", async () => {
    const w = await world(cleanup);
    seed(w, [p("alpha")]);
    const d = await w.launch();
    await d.download();
    const a = d.open();
    await d.settle();
    const before = w.server.snapshot("p").update;
    browser(w).append("unsaved");
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    expect(a.text()).toEqual(["alpha", "unsaved"]);
    a.close();
    await d.settle();
    d.kill();
    w.server.restore("p", before);
    const e = await w.launch();
    await e.download();
    expect((await e.allRows()).map(({ origin }) => origin)).toEqual(["remote"]);
    // The body and the server agree; the stored row says the server held more. The first request is a snapshot.
    const requests = w.log.length;
    const b = e.open();
    await e.settle();
    expect(w.log.slice(requests).map(({ kind }) => kind)).toEqual(["snapshot"]);
    expect((await e.rows()).map(({ typed }) => typed)).toEqual([""]);
    await e.send();
    expect(paragraphs(w.server.doc("p"))).toEqual(["alpha", "unsaved"]);
    expect(b.text()).toEqual(paragraphs(w.server.doc("p")));
  });

  it("reads what the replica stored only for a snapshot that lacks what it knew, and once for one loss", async () => {
    const { w, d } = await opened([p("alpha")]);
    // Counts the reads of what the server lost (`restoreLost`), recognised by their query of the unsent rows.
    const replica = d.replica as unknown as { readSnapshot: (task: (tx: unknown) => unknown) => Promise<unknown> };
    const readSnapshot = replica.readSnapshot.bind(replica);
    let reads = 0;
    replica.readSnapshot = (task) =>
      readSnapshot((tx) =>
        task(
          new Proxy(tx as object, {
            get: (target, key, receiver) => {
              const value = Reflect.get(target, key, receiver) as unknown;
              if (key !== "all" || typeof value !== "function") return value;
              return (query: string, ...rest: unknown[]) => {
                if (query.startsWith("SELECT bytes FROM document_updates WHERE page_id = ? AND origin = 'local' AND acknowledged = 0")) reads++;
                return (value as (...args: unknown[]) => unknown).call(target, query, ...rest);
              };
            },
          }),
        ),
      );
    const before = w.server.snapshot("p").update;
    browser(w).append("unsaved");
    for (let i = 0; i < 2; i++) await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    expect(reads).toBe(0);
    w.fault.send = () => refuse(500, "internal");
    w.server.restore("p", before);
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    expect(reads).toBe(1);
    // From then on the iPad compares with the server's state after the loss: a later change finds nothing lost.
    browser(w).append("later");
    for (let i = 0; i < 2; i++) await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    expect(reads).toBe(1);
    expect((await d.rows()).map(({ typed }) => typed)).toEqual([""]);
  });

  /** The browser's paragraph "unsaved" reaches the iPad, then the server loses it while sends fail. */
  async function lostWhileSendsFail() {
    const { w, d, a } = await opened([p("alpha")]);
    const before = w.server.snapshot("p").update;
    browser(w).append("unsaved");
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    w.fault.send = () => refuse(500, "internal");
    w.server.restore("p", before);
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    expect((await d.rows()).map(({ typed }) => typed)).toEqual([""]);
    return { w, d, a, before };
  }

  /** Sends what is left once sends work again. */
  async function sendRest(w: World, d: Launch) {
    w.fault.send = undefined;
    d.drafts.sender.resume();
    for (let i = 0; i < 4 && (await d.rows()).length; i++) {
      await d.send();
      await w.time.advance(10_000);
    }
    expect(await d.rows()).toEqual([]);
  }

  it("journals what the server lost once, however often a pane reopens before that row is sent", async () => {
    const { w, d, a } = await lostWhileSendsFail();
    let pane = a;
    for (let i = 0; i < 3; i++) {
      pane.close();
      await d.settle();
      // Each new build opens on the body and the stored remote row, finds the same loss and sees it already journaled.
      pane = d.open();
      await d.settle();
      await w.time.advance(PROBE_INTERVAL);
      await d.settle();
      expect((await d.rows()).map(({ typed }) => typed)).toEqual([""]);
    }
    await sendRest(w, d);
    expect(paragraphs(w.server.doc("p"))).toEqual(["alpha", "unsaved"]);
    expect(w.server.accepted).toHaveLength(1);
    expect(pane.text()).toEqual(["alpha", "unsaved"]);
  });

  it("journals what the server lost once across a kill between journaling that row and sending it", async () => {
    const { w, d, a } = await lostWhileSendsFail();
    a.close();
    await d.settle();
    d.kill();
    const e = await w.launch();
    const b = e.open();
    await e.settle();
    await w.time.advance(PROBE_INTERVAL);
    await e.settle();
    expect((await e.rows()).map(({ typed }) => typed)).toEqual([""]);
    await sendRest(w, e);
    expect(paragraphs(w.server.doc("p"))).toEqual(["alpha", "unsaved"]);
    expect(w.server.accepted).toHaveLength(1);
    expect(b.text()).toEqual(["alpha", "unsaved"]);
  });

  it("journals what the server lost once when the server deleted text after that row was stored", async () => {
    const { w, d, a } = await lostWhileSendsFail();
    // A deletion the server holds and the stored row does not: what the server lost is still all in that row.
    const web = browser(w);
    ((web.doc.getXmlFragment(DOCUMENT_FIELD).get(0) as Y.XmlElement).get(0) as Y.XmlText).delete(0, 2);
    w.server.web("p", Y.encodeStateAsUpdate(web.doc));
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    expect(a.text()).toEqual(["pha", "unsaved"]);
    a.close();
    await d.settle();
    const b = d.open();
    await d.settle();
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    expect((await d.rows()).map(({ typed }) => typed)).toEqual([""]);
    await sendRest(w, d);
    expect(paragraphs(w.server.doc("p"))).toEqual(["pha", "unsaved"]);
    expect(b.text()).toEqual(["pha", "unsaved"]);
  });

  it("puts only what the server lost in that row, never the person's unsent typing", async () => {
    const { w, d, a } = await opened([p("alpha")]);
    const before = w.server.snapshot("p").update;
    browser(w).append("unsaved");
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    w.fault.send = () => refuse(500, "internal");
    expect(a.type(" typed", 0).status).toBe("applied");
    await d.settle();
    w.server.restore("p", before);
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    const rows = await d.rows();
    expect(rows.map(({ typed }) => typed)).toEqual([" typed", ""]);
    const strings = Y.decodeUpdate(rows[1]!.bytes).structs.flatMap((struct) =>
      struct instanceof Y.Item && struct.content instanceof Y.ContentString ? [struct.content.str] : [],
    );
    expect(strings.join("")).toContain("unsaved");
    expect(strings.join("")).not.toContain("typed");
    await sendRest(w, d);
    expect(paragraphs(w.server.doc("p"))).toEqual(["alpha typed", "unsaved"]);
  });

  // Seed 7202 of session.random, and the real-server test of the same name. The row of what the server lost is
  // journaled behind the person's unsent row that types into that text, so the server refuses the batch for a missing
  // dependency. The sender's repair holds the same text, from the iPad's remote row: the row of what the server lost
  // is deleted in the write that journals the repair (`serverStateFirst`), or the server accepts the same update under
  // two IDs.
  it("sends what the server lost once, also when the person's unsent row types into it", async () => {
    const { w, d, a } = await opened([p("alpha")]);
    const before = w.server.snapshot("p").update;
    browser(w).append("unsaved");
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    w.fault.send = () => refuse(500, "internal");
    expect(a.type(" typed", 1).status).toBe("applied");
    await d.settle();
    w.server.restore("p", before);
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    expect((await d.rows()).map(({ typed }) => typed)).toEqual([" typed", ""]);
    await sendRest(w, d);
    expect(paragraphs(w.server.doc("p"))).toEqual(["alpha", "unsaved typed"]);
    const updates = w.server.accepted.map(({ update }) => update);
    expect(new Set(updates).size).toBe(updates.length);
  });

  /**
   * The browser's paragraph "unsaved" reaches the iPad only in a downloaded body, the person types into it while sends
   * fail, and the server loses it: the queue's next body lacks it, so the session keeps the replaced body in memory and
   * journals what the server lost behind the typed row. The sender's repair reads only the stored body and rows, which
   * no longer hold "unsaved".
   */
  async function typedIntoReplacedBody() {
    const { w, d, a } = await opened([p("alpha")]);
    const before = w.server.snapshot("p").update;
    browser(w).append("unsaved");
    await d.download();
    await d.settle();
    expect(a.text()).toEqual(["alpha", "unsaved"]);
    w.fault.send = () => refuse(500, "internal");
    expect(a.type(" typed", 1).status).toBe("applied");
    await d.settle();
    w.server.restore("p", before);
    await d.download();
    await d.settle();
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    expect((await d.rows()).map(({ typed, server }) => [typed, server])).toEqual([
      [" typed", false],
      ["", true],
    ]);
    return { w, d, a };
  }

  // Refused for the missing dependency, the row of what the server lost moves ahead of the typed row, keeping its ID:
  // it holds only server state. Left behind it, the page blocked as `dependencies` with every row unsent.
  it("sends what the server lost ahead of the person's row typed into it, when only a replaced body held that text", async () => {
    const { w, d, a } = await typedIntoReplacedBody();
    const lost = (await d.rows())[1]!.operationId;
    await sendRest(w, d);
    expect(paragraphs(w.server.doc("p"))).toEqual(["alpha", "unsaved typed"]);
    expect(w.server.accepted.map(({ id }) => id)[0]).toBe(lost);
    expect(w.server.accepted).toHaveLength(2);
    expect(await d.head()).toMatchObject({ blocked: null });
    expect(a.text()).toEqual(paragraphs(w.server.doc("p")));
  });

  it("moves what the server lost ahead of the typed row when the editor is closed", async () => {
    const { w, d, a } = await typedIntoReplacedBody();
    a.close();
    await d.settle();
    await sendRest(w, d);
    expect(paragraphs(w.server.doc("p"))).toEqual(["alpha", "unsaved typed"]);
    expect(w.server.accepted).toHaveLength(2);
  });

  // A sender with no snapshot route has no repair to take and nothing to place the rows on: server state only moves
  // ahead of the typing, and the third refusal blocks.
  it("moves what the server lost ahead of the typing with no snapshot route, and takes no snapshot", async () => {
    const { w, d, a } = await typedIntoReplacedBody();
    a.close();
    await d.settle();
    d.sendContext.wire = { send: d.sendContext.wire.send };
    const snapshots = vi.spyOn(w.server, "snapshotAt");
    await sendRest(w, d);
    expect(snapshots).not.toHaveBeenCalled();
    expect(paragraphs(w.server.doc("p"))).toEqual(["alpha", "unsaved typed"]);
    expect(w.server.accepted).toHaveLength(2);
  });

  /**
   * As `typedIntoReplacedBody`, except that sends work again before the session's poll finds the loss: the row of what
   * the server lost is journaled behind the typed row while the sender's refusal rounds run, after their second when the
   * poll comes late. The round that finds it moves it ahead and places nothing; placing first would turn the typing into
   * recovery text and drop the row, losing the browser's text for good. Only the phase of the poll varies.
   */
  it.each([0, 1, 2, 3, 4, 5, 6, 7, 8, 9])("sends what the server lost ahead of the typing in it, whatever the phase of the poll (%i s)", async (offset) => {
    const { w, d, a } = await opened([p("alpha")]);
    const before = w.server.snapshot("p").update;
    browser(w).append("unsaved");
    await d.download();
    await d.settle();
    w.fault.send = () => refuse(500, "internal");
    expect(a.type(" typed", 1).status).toBe("applied");
    await d.settle();
    await w.time.advance(offset * 1_000);
    await d.settle();
    w.server.restore("p", before);
    await d.download();
    await d.settle();
    w.fault.send = undefined;
    d.drafts.sender.resume();
    await d.send();
    for (let i = 0; i < 60; i++) {
      await w.time.advance(1_000);
      await d.settle();
    }
    expect(paragraphs(w.server.doc("p"))).toEqual(["alpha", "unsaved typed"]);
    expect(await d.recovered()).toBeUndefined();
    expect(await d.rows()).toEqual([]);
    expect(a.text()).toEqual(["alpha", "unsaved typed"]);
  });

  // The same, with the session's polls failing (pulls and snapshots) through the refusals, so that no poll finds the
  // loss: only the build's replaced body holds the browser's text. The session's repair reads that body too, so the
  // first refusal journals the text ahead of the typing and the rows go once that round's wait has passed. Before, the
  // rows waited for the poll (this test expected them unsent after the second refusal), and when the polls failed past
  // the third refusal the typing became recovery text and the rebuild dropped the replaced body, the last copy of the
  // browser's text (the review's Q5, below).
  it("sends what only a replaced body holds ahead of the typing at the first refusal, while the session's polls fail", async () => {
    const { w, d, a } = await opened([p("alpha")]);
    const before = w.server.snapshot("p").update;
    browser(w).append("unsaved");
    await d.download();
    await d.settle();
    w.fault.send = () => refuse(500, "internal");
    expect(a.type(" typed", 1).status).toBe("applied");
    await d.settle();
    w.fault.changes = () => refuse(500, "internal");
    w.fault.snapshot = () => refuse(500, "internal");
    w.server.restore("p", before);
    await d.download();
    await d.settle();
    w.fault.send = undefined;
    d.drafts.sender.resume();
    await d.send();
    expect((await d.rows()).map(({ typed, server }) => [typed, server])).toEqual([
      ["", true],
      [" typed", false],
    ]);
    expect(w.server.accepted).toEqual([]);
    await w.time.advance(5_000);
    await d.send();
    expect(w.server.accepted).toHaveLength(2);
    expect(await d.rows()).toEqual([]);
    expect(paragraphs(w.server.doc("p"))).toEqual(["alpha", "unsaved typed"]);
    w.fault.changes = undefined;
    w.fault.snapshot = undefined;
    for (let i = 0; i < 3; i++) {
      await w.time.advance(PROBE_INTERVAL);
      await d.settle();
      await d.send();
    }
    expect(w.server.accepted).toHaveLength(2);
    expect(await d.recovered()).toBeUndefined();
    expect(a.text()).toEqual(["alpha", "unsaved typed"]);
  });

  // The review's Q5: the polls fail for 40 seconds, past the third refusal. Nothing is recovered and nothing is lost.
  it("keeps the browser's text that only a replaced body holds when the session's polls fail past the third refusal", async () => {
    const { w, d, a } = await opened([p("alpha")]);
    const before = w.server.snapshot("p").update;
    browser(w).append("unsaved");
    await d.download();
    await d.settle();
    w.fault.send = () => refuse(500, "internal");
    expect(a.type(" typed", 1).status).toBe("applied");
    await d.settle();
    w.fault.changes = () => refuse(500, "internal");
    w.fault.snapshot = () => refuse(500, "internal");
    w.server.restore("p", before);
    await d.download();
    await d.settle();
    w.fault.send = undefined;
    d.drafts.sender.resume();
    for (let i = 0; i < 40; i++) {
      await d.send();
      await w.time.advance(1_000);
      await d.settle();
      expect(await d.recovered()).toBeUndefined();
    }
    w.fault.changes = undefined;
    w.fault.snapshot = undefined;
    for (let i = 0; i < 6; i++) {
      await w.time.advance(PROBE_INTERVAL);
      await d.settle();
      await d.send();
    }
    expect(paragraphs(w.server.doc("p"))).toEqual(["alpha", "unsaved typed"]);
    expect(w.server.accepted).toHaveLength(2);
    expect(a.text()).toEqual(["alpha", "unsaved typed"]);
    const stored = await d.stored();
    expect(paragraphs(stored)).toEqual(["alpha", "unsaved typed"]);
    stored.destroy();
  });

  // The row of what the server lost went out in the refused request, and another replica sent the same text back
  // before the round's snapshot. A row that was dispatched keeps its ID and goes again, as every dispatched row does
  // until the server acknowledges it: the server records it without changing the body.
  it("sends a row of what the server lost again under its ID when it was dispatched, also when the server holds it by then", async () => {
    const { w, d, a } = await opened([p("alpha")]);
    const before = w.server.snapshot("p").update;
    browser(w).append("unsaved");
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    const withText = w.server.snapshot("p").update;
    w.fault.send = () => refuse(500, "internal");
    expect(a.type(" typed", 1).status).toBe("applied");
    await d.settle();
    w.server.restore("p", before);
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    const [typed, lost] = await d.rows();
    expect([typed!.typed, lost!.server]).toEqual([" typed", true]);
    w.fault.send = () => {
      w.fault.send = undefined;
      w.server.restore("p", withText);
      return refuse(409, "document_dependencies_missing");
    };
    d.drafts.sender.resume();
    await d.send();
    expect((await d.rows()).map(({ operationId, dispatched }) => [operationId, dispatched])).toEqual([
      [lost!.operationId, true],
      [typed!.operationId, true],
    ]);
    await sendRest(w, d);
    expect(w.server.accepted.map(({ id }) => id)).toEqual([lost!.operationId, typed!.operationId]);
    expect(paragraphs(w.server.doc("p"))).toEqual(["alpha", "unsaved typed"]);
    expect(a.text()).toEqual(["alpha", "unsaved typed"]);
  });

  // The row of what the server lost is journaled while the request that is refused is on its way, so it was never
  // dispatched. The round's repair holds the same text, from the iPad's remote row, and goes first: the row is deleted
  // in the same write, or the server would accept that text again under a second ID.
  it("deletes a row of what the server lost that was never dispatched when the repair ahead of it holds the same text", async () => {
    const { w, d, a } = await opened([p("alpha")]);
    const before = w.server.snapshot("p").update;
    browser(w).append("unsaved");
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    // What the session journals when it finds the loss: the server state the iPad stored beyond the server's copy.
    const missing = Y.diffUpdate(w.server.snapshot("p").update, Y.encodeStateVectorFromUpdate(before));
    w.fault.send = () => refuse(500, "internal");
    expect(a.type(" typed", 1).status).toBe("applied");
    await d.settle();
    w.server.restore("p", before);
    let lost: Promise<string> | undefined;
    w.fault.send = () => {
      w.fault.send = undefined;
      lost = d.drafts.journal.queue({
        pageId: "p",
        session: w.catalog.session,
        generation: w.catalog.generation,
        update: missing,
        typed: "",
        record: emptyRecord("server"),
        server: true,
      });
      return refuse(409, "document_dependencies_missing");
    };
    d.drafts.sender.resume();
    await d.send();
    const id = await lost!;
    const rows = await d.rows();
    expect(rows.map(({ typed, server, dispatched }) => [typed, server, dispatched])).toEqual([
      ["", true, false],
      [" typed", false, true],
    ]);
    expect(rows.map(({ operationId }) => operationId)).not.toContain(id);
    await sendRest(w, d);
    expect(w.server.accepted.map(({ id: accepted }) => accepted)).not.toContain(id);
    const updates = w.server.accepted.map(({ update }) => update);
    expect(new Set(updates).size).toBe(updates.length);
    expect(paragraphs(w.server.doc("p"))).toEqual(["alpha", "unsaved typed"]);
    expect(a.text()).toEqual(["alpha", "unsaved typed"]);
  });

  // The sender's repair leaves out what a dispatched row of server state carries, so the write that sorts the rows
  // counts that as held: an undispatched row of the same server state is deleted, and the dispatched one stays.
  it("deletes an undispatched row of server state that a dispatched row already carries, and keeps the dispatched one", async () => {
    const w = await world(cleanup);
    seed(w, [p("alpha")]);
    const d = await w.launch();
    await d.download();
    const lost = author();
    cleanup.push(async () => lost.destroy());
    lost.receive(w.server.snapshot("p").update);
    const target = { session: w.catalog.session, generation: w.catalog.generation };
    const entry = { ...target, pageId: "p", update: lost.append("lost"), typed: "", record: emptyRecord("server"), server: true };
    const first = await d.drafts.journal.queue(entry);
    w.fault.send = () => refuse(500, "internal");
    await d.send();
    const second = await d.drafts.journal.queue(entry);
    expect((await d.rows()).map(({ operationId, dispatched }) => [operationId, dispatched])).toEqual([
      [first, true],
      [second, false],
    ]);
    expect(await d.replica.write((tx) => serverStateFirst(tx, "p", target, w.server.snapshot("p").update))).toBe(true);
    expect((await d.rows()).map(({ operationId }) => operationId)).toEqual([first]);
  });

  it("journals nothing when what the server lost is larger than a row, and stays editable", async () => {
    const { w, d, a } = await opened([p("alpha")]);
    const before = w.server.snapshot("p").update;
    browser(w).append("u".repeat(ROW_LIMIT + 1_024));
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    expect(a.text()).toHaveLength(2);
    w.server.restore("p", before);
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    expect(await d.rows()).toEqual([]);
    expect(state(d)).toEqual({ status: "open", readOnly: null });
    expect(a.type(" typed", 0).status).toBe("applied");
  });

  it("sends again a deletion the server served and then lost", async () => {
    const { w, d, a } = await opened([p("alpha beta")]);
    const before = w.server.snapshot("p").update;
    const web = browser(w);
    ((web.doc.getXmlFragment(DOCUMENT_FIELD).get(0) as Y.XmlElement).get(0) as Y.XmlText).delete(5, 5);
    w.server.web("p", Y.encodeStateAsUpdate(web.doc));
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    expect(a.text()).toEqual(["alpha"]);
    w.server.restore("p", before);
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    expect((await d.rows()).map(({ typed }) => typed)).toEqual([""]);
    await d.send();
    expect(paragraphs(w.server.doc("p"))).toEqual(["alpha"]);
  });

  it("journals nothing a build found lost when a restore replaced that build before its read of the replica returned", async () => {
    const { w, d, a } = await opened([p("alpha")]);
    const before = w.server.snapshot("p").update;
    browser(w).append("unsaved");
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    // The next pull finds the paragraph lost; its read of what the replica stored is held once it has run.
    const replica = d.replica as unknown as { readSnapshot: (task: (tx: unknown) => unknown) => Promise<unknown> };
    const readSnapshot = replica.readSnapshot.bind(replica);
    let reached!: () => void;
    const atRead = new Promise<void>((resolve) => (reached = resolve));
    let release!: () => void;
    const released = new Promise<void>((resolve) => (release = resolve));
    replica.readSnapshot = async (task) => {
      const queries: string[] = [];
      const result = await readSnapshot((tx) =>
        task(
          new Proxy(tx as object, {
            get: (target, key, receiver) => {
              const value = Reflect.get(target, key, receiver) as unknown;
              if (key !== "all" || typeof value !== "function") return value;
              return (query: string, ...rest: unknown[]) => {
                queries.push(query);
                return (value as (...args: unknown[]) => unknown).call(target, query, ...rest);
              };
            },
          }),
        ),
      );
      if (queries.some((query) => query.includes("origin = 'local' AND acknowledged = 0 ORDER BY sequence"))) {
        replica.readSnapshot = readSnapshot;
        reached();
        await released;
      }
      return result;
    };
    w.server.restore("p", before);
    void w.time.advance(PROBE_INTERVAL);
    await atRead;
    // A restore to a new generation, and the new build open on its body, before that read returns.
    w.server.restoreGeneration(RESTORED, new Map([["p", before]]));
    await d.publish({ generation: RESTORED });
    await d.download();
    for (let i = 0; i < 10 && d.sessions.session("p")?.state.status !== "open"; i++) {
      await w.time.advance(0);
      await d.drafts.journal.settled();
    }
    expect(state(d)).toEqual({ status: "open", readOnly: null });
    release();
    await d.settle();
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    // The restore's state stands: the earlier build's finding is not sent in the new generation.
    expect(await d.rows()).toEqual([]);
    expect(a.text()).toEqual(["alpha"]);
  });

  it("compares at once after a newer body that lacks an acknowledged row, and sends what the server lost", async () => {
    const { w, d, a } = await opened([p("alpha")]);
    const before = w.server.snapshot("p").update;
    expect(a.type(" more", 0).status).toBe("applied");
    await d.send();
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    expect(paragraphs(w.server.doc("p"))).toEqual(["alpha more"]);
    // The server loses the iPad's row, and the queue stores the server's newer body, which lacks it.
    w.server.restore("p", before);
    await d.download();
    await d.settle();
    const requests = w.log.length;
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    expect(w.log.slice(requests).map(({ kind }) => kind)).toEqual(["snapshot"]);
    expect((await d.rows()).map(({ typed }) => typed)).toEqual([""]);
    await d.send();
    expect(paragraphs(w.server.doc("p"))).toEqual(["alpha more"]);
    expect(a.text()).toEqual(["alpha more"]);
  });

  it("probes, and asks for no snapshot, on opening with rows the server has not acknowledged and none it has", async () => {
    const { w, d, a } = await opened([p("alpha")]);
    w.fault.send = () => refuse(500, "internal");
    expect(a.type(" typed").status).toBe("applied");
    await d.settle();
    a.close();
    await d.settle();
    const requests = w.log.length;
    d.open();
    await d.settle();
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    expect(w.log.slice(requests).flatMap(({ kind }) => (kind === "send" ? [] : [kind]))).toEqual(["changes", "changes"]);
  });

  it("drops what it would send again when access ends first: the person typed none of it", async () => {
    const { w, d, a } = await opened([p("alpha")]);
    const before = w.server.snapshot("p").update;
    browser(w).append("unsaved");
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    w.server.restore("p", before);
    w.fault.send = () => refuse(500, "internal");
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    expect((await d.rows()).map(({ typed }) => typed)).toEqual([""]);
    await d.publish({ frames: [] });
    await d.settle();
    expect(state(d)).toEqual({ status: "ended" });
    expect(await d.rows()).toEqual([]);
    expect(await d.recovered()).toBeFalsy();
    void a;
  });

  it("does not count a row's Skip over what the server lost as holding it: a merge of rows with a clock gap", () => {
    const doc = new Y.Doc();
    doc.clientID = 7;
    const updates: Uint8Array[] = [];
    doc.on("update", (update: Uint8Array) => updates.push(update));
    const text = doc.getText("t");
    for (const part of ["aaaaa", "bbbbb", "ccccc"]) text.insert(text.length, part);
    doc.destroy();
    const [first, lost, third] = updates as [Uint8Array, Uint8Array, Uint8Array];
    const merged = Y.mergeUpdates([first, third]);
    expect(Y.decodeUpdate(merged).structs.some((struct) => struct instanceof Y.Skip)).toBe(true);
    // The server holds the first five characters; it lost the next five.
    const server = Y.createSnapshot(Y.createDeleteSet(), new Map([[7, 5]]));
    expect(held(server, [merged], lost)).toBe(false);
    expect(held(server, [merged, lost], lost)).toBe(true);
  });

  it("reopened three times while sends fail, keeps one row for a lost deletion", async () => {
    const { w, d, a } = await opened([p("alpha beta")]);
    const before = w.server.snapshot("p").update;
    const web = browser(w);
    ((web.doc.getXmlFragment(DOCUMENT_FIELD).get(0) as Y.XmlElement).get(0) as Y.XmlText).delete(5, 5);
    w.server.web("p", Y.encodeStateAsUpdate(web.doc));
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    expect(a.text()).toEqual(["alpha"]);
    w.fault.send = () => refuse(500, "internal");
    w.server.restore("p", before);
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    const counts = [(await d.rows()).length];
    let pane = a;
    for (let i = 0; i < 3; i++) {
      pane.close();
      await d.settle();
      pane = d.open();
      await d.settle();
      await w.time.advance(PROBE_INTERVAL);
      await d.settle();
      counts.push((await d.rows()).length);
    }
    expect(counts).toEqual([1, 1, 1, 1]);
    await sendRest(w, d);
    expect(paragraphs(w.server.doc("p"))).toEqual(["alpha"]);
  });

  describe("across a restore generation", () => {
    /** The server is restored from `backup` to a new restore generation, and the iPad learns of it and downloads. */
    async function restoreTo(w: World, d: Launch, backup: Uint8Array, generation = RESTORED) {
      w.server.restoreGeneration(generation, new Map([["p", backup]]));
      await d.publish({ generation });
      await d.settle();
      await d.download();
      await d.settle();
    }
    const acceptedIn = (w: World, generation: string) => w.server.accepted.filter((accepted) => accepted.generation === generation);
    /** The page holds "alpha beta" when `backup` is taken; the browser deletes " beta", then types "unsaved", which the server loses. */
    async function deletionThenLoss() {
      const { w, d, a } = await opened([p("alpha beta")]);
      const backup = w.server.snapshot("p").update;
      const web = browser(w);
      ((web.doc.getXmlFragment(DOCUMENT_FIELD).get(0) as Y.XmlElement).get(0) as Y.XmlText).delete(5, 5);
      w.server.web("p", Y.encodeStateAsUpdate(web.doc));
      await w.time.advance(PROBE_INTERVAL);
      await d.settle();
      const saved = w.server.snapshot("p").update;
      browser(w).append("unsaved");
      await w.time.advance(PROBE_INTERVAL);
      await d.settle();
      expect(a.text()).toEqual(["alpha", "unsaved"]);
      w.fault.send = () => refuse(500, "internal");
      w.server.restore("p", saved);
      await w.time.advance(PROBE_INTERVAL);
      await d.settle();
      expect((await d.rows()).map(({ typed, server }) => [typed, server])).toEqual([["", true]]);
      return { w, d, a, backup };
    }

    it("keeps no replaced body from before a restore: a loss in the restored generation sends only what it lost", async () => {
      const { w, d, a } = await opened([p("alpha")]);
      const backup = w.server.snapshot("p").update;
      // Before the restore the session keeps a replaced body that holds "unsaved", which the server lost.
      w.fault.changes = () => refuse(500, "internal");
      browser(w).append("unsaved");
      await d.download();
      await d.settle();
      w.server.restore("p", backup);
      browser(w).append("later");
      await d.download();
      await d.settle();
      w.server.restoreGeneration(RESTORED, new Map([["p", backup]]));
      await d.publish({ generation: RESTORED });
      await d.settle();
      w.fault.changes = undefined;
      await d.download();
      await d.settle();
      for (let i = 0; i < 2; i++) {
        await w.time.advance(PROBE_INTERVAL);
        await d.settle();
      }
      // In the restored generation the iPad learns browser typing from a body, then the server loses it.
      const restored = w.server.snapshot("p").update;
      w.fault.changes = () => refuse(500, "internal");
      browser(w).append("gen2");
      await d.download();
      await d.settle();
      w.server.restore("p", restored);
      w.fault.changes = undefined;
      await w.time.advance(PROBE_INTERVAL);
      await d.settle();
      await sendRest(w, d);
      expect(paragraphs(w.server.doc("p"))).toEqual(["alpha", "gen2"]);
      expect(a.text()).toEqual(paragraphs(w.server.doc("p")));
      expect(await d.recovered()).toBeFalsy();
    });

    it("drops what the server lost before a restore: the restored text stays and the lost paragraph does not come back", async () => {
      // The row holds the paragraph and the replica's whole delete set, the browser's deletion of " beta" with it.
      const { w, d, a, backup } = await deletionThenLoss();
      await restoreTo(w, d, backup);
      await sendRest(w, d);
      expect(paragraphs(w.server.doc("p"))).toEqual(["alpha beta"]);
      expect(acceptedIn(w, RESTORED)).toEqual([]);
      expect(a.text()).toEqual(["alpha beta"]);
      expect(await d.allRows()).toHaveLength(0);
      expect(await d.recovered()).toBeFalsy();
    });

    it("drops what the server lost before a restore to a point before that text", async () => {
      const { w, d, a, before } = await lostWhileSendsFail();
      await restoreTo(w, d, before);
      await sendRest(w, d);
      expect(paragraphs(w.server.doc("p"))).toEqual(["alpha"]);
      expect(acceptedIn(w, RESTORED)).toEqual([]);
      expect(a.text()).toEqual(["alpha"]);
      expect(await d.recovered()).toBeFalsy();
    });

    it("sends typing after a lost-state row that cannot be placed, as it sends the same typing without the loss", async () => {
      const typedAcross = async (loss: boolean) => {
        const { w, d, a } = await opened([p("alpha")]);
        const first = w.server.snapshot("p").update;
        const web = browser(w);
        web.append("base");
        await w.time.advance(PROBE_INTERVAL);
        await d.settle();
        const based = w.server.snapshot("p").update;
        if (loss) {
          web.append("unsaved");
          await w.time.advance(PROBE_INTERVAL);
          await d.settle();
        }
        w.fault.send = () => refuse(500, "internal");
        if (loss) {
          w.server.restore("p", based);
          await w.time.advance(PROBE_INTERVAL);
          await d.settle();
        }
        expect(a.type(" typed", 0).status).toBe("applied");
        await d.settle();
        const rows = (await d.rows()).map(({ typed, server }) => [typed, server]);
        // A restore to before "base": the lost paragraph follows "base", so its row cannot be placed; the typing can.
        await restoreTo(w, d, first);
        await sendRest(w, d);
        return { rows, server: paragraphs(w.server.doc("p")), recovered: await d.recovered(), pane: a.text() };
      };
      expect(await typedAcross(true)).toEqual({
        rows: [
          ["", true],
          [" typed", false],
        ],
        server: ["alpha typed"],
        recovered: undefined,
        pane: ["alpha typed"],
      });
      expect(await typedAcross(false)).toEqual({ rows: [[" typed", false]], server: ["alpha typed"], recovered: undefined, pane: ["alpha typed"] });
    });

    it("turns typing that builds on what the server lost into recovery text after a restore, as it truly depends on that row", async () => {
      const { w, d, a, before } = await lostWhileSendsFail();
      expect(a.type(" typed", 1).status).toBe("applied");
      await d.settle();
      expect((await d.rows()).map(({ typed, server }) => [typed, server])).toEqual([
        ["", true],
        [" typed", false],
      ]);
      await restoreTo(w, d, before);
      await sendRest(w, d);
      expect(paragraphs(w.server.doc("p"))).toEqual(["alpha"]);
      expect(await d.recovered()).toBe(" typed");
      expect(acceptedIn(w, RESTORED)).toEqual([]);
    });

    it("drops the row after a kill between the restore's catalog write and the reconciling write", async () => {
      const { w, d, a, before } = await lostWhileSendsFail();
      const generation = w.catalog.generation;
      a.close();
      await d.settle();
      w.server.restoreGeneration(RESTORED, new Map([["p", before]]));
      await d.publish({ generation: RESTORED });
      d.kill();
      const e = await w.launch();
      // The row is still there, marked, of the earlier generation: the kill came before the reconciling write.
      expect((await e.rows()).map(({ server, generation: of }) => [server, of])).toEqual([[true, generation]]);
      const b = e.open();
      await e.settle();
      await e.download();
      await e.settle();
      await sendRest(w, e);
      expect(paragraphs(w.server.doc("p"))).toEqual(["alpha"]);
      expect(acceptedIn(w, RESTORED)).toEqual([]);
      expect(b.text()).toEqual(["alpha"]);
    });

    it("drops the sender's repair row of an earlier generation as it drops a lost-state row", async () => {
      const { w, d, a } = await opened([p("alpha")]);
      const before = w.server.snapshot("p").update;
      browser(w).append("unsaved");
      await w.time.advance(PROBE_INTERVAL);
      await d.settle();
      // The session's probes fail, so only the sender learns that the server lost "unsaved": the person typed into it.
      w.fault.changes = () => refuse(500, "internal");
      w.server.restore("p", before);
      expect(a.type(" typed", 1).status).toBe("applied");
      await d.settle();
      // The first send is refused for missing dependencies; the sender prepends its repair; the next sends fail.
      let sends = 0;
      w.fault.send = () => (sends++ ? refuse(500, "internal") : undefined);
      await d.send();
      expect((await d.rows()).map(({ typed, server }) => [typed, server])).toEqual([
        ["", true],
        [" typed", false],
      ]);
      w.fault.changes = undefined;
      await restoreTo(w, d, before);
      await sendRest(w, d);
      expect(paragraphs(w.server.doc("p"))).toEqual(["alpha"]);
      expect(await d.recovered()).toBe(" typed");
      expect(acceptedIn(w, RESTORED)).toEqual([]);
    });

    it("drops the row at the first of two restores in a row and sends the typing after it into the second", async () => {
      const { w, d, a, backup } = await deletionThenLoss();
      expect(a.type(" typed", 0).status).toBe("applied");
      await d.settle();
      await restoreTo(w, d, backup);
      expect((await d.rows()).map(({ typed, server, generation }) => [typed, server, generation])).toEqual([[" typed", false, RESTORED]]);
      const second = "d".repeat(32);
      await restoreTo(w, d, backup, second);
      // Sends still fail: the sender's next try, after its backoff, reconciles the row into the second generation.
      await w.time.advance(60_000);
      await d.settle();
      expect((await d.rows()).map(({ typed, generation }) => [typed, generation])).toEqual([[" typed", second]]);
      await sendRest(w, d);
      // Typed at the paragraph's end, after the deleted " beta" (Yjs places typing after deleted items), which the
      // restore brings back.
      expect(paragraphs(w.server.doc("p"))).toEqual(["alpha beta typed"]);
      expect(acceptedIn(w, RESTORED)).toEqual([]);
      expect(acceptedIn(w, second)).toHaveLength(1);
      expect(a.text()).toEqual(["alpha beta typed"]);
    });

    it("after signing in again in the same generation, sends what the server lost once, under the new session", async () => {
      const { w, d, a } = await lostWhileSendsFail();
      w.server.session = "session-2";
      await d.publish({ session: "session-2" });
      await d.settle();
      w.fault.send = undefined;
      d.drafts.sender.resume();
      for (let i = 0; i < 4 && occurrences(serverText(w), "unsaved") === 0; i++) {
        await d.send();
        await w.time.advance(PROBE_INTERVAL);
        await d.settle();
      }
      await sendRest(w, d);
      expect(paragraphs(w.server.doc("p"))).toEqual(["alpha", "unsaved"]);
      expect(w.server.accepted.every(({ session }) => session === "session-2")).toBe(true);
      expect(a.text()).toEqual(["alpha", "unsaved"]);
    });
  });
});

describe("request cost", () => {
  it("makes one request every 10 seconds while the person types, and the sender sends as it does with the page idle", async () => {
    /** Three minutes of a keystroke every 2.5 seconds; the session probes only when `probing`. */
    const typing = async (probing: boolean) => {
      const { w, d, a } = await opened([p("alpha")]);
      if (!probing) (d.sessions.options as { active: () => boolean }).active = () => false;
      const start = w.time.now();
      for (let i = 0; i < 72; i++) {
        expect(a.type(` w${i}`, 0).status).toBe("applied");
        await w.time.advance(2_500);
      }
      await d.settle();
      const entries = w.log.filter((entry) => entry.at >= start);
      const sends = entries.filter(({ kind }) => kind === "send").map(({ at }) => at - start);
      const session = entries.filter(({ kind }) => kind !== "send").length;
      const left = (await d.rows()).length;
      // The sender's next place in its 20 a minute comes within 15 seconds and takes what is left.
      await w.time.advance(15_000);
      await d.settle();
      expect(await d.rows()).toEqual([]);
      expect(paragraphs(w.server.doc("p"))).toEqual(paragraphs(live(d)));
      // Each snapshot after an own send found nothing else: no remote row was stored.
      expect((await d.allRows()).filter(({ origin }) => origin === "remote")).toEqual([]);
      return { sends, session, left };
    };
    const open = await typing(true);
    const idle = await typing(false);
    // Before: 19 probes and 12 snapshots (10.3 a minute) left the sender 33 sends and 11 rows; alone it made 60.
    expect(open.session).toBeLessThanOrEqual(20);
    expect(open.sends.length).toBeGreaterThanOrEqual(55);
    expect(open.sends).toEqual(idle.sends);
    expect(open.left).toBe(idle.left);
    // Two runs of three minutes of typing take about 5 seconds.
  }, 60_000);

  it("stores only what the editing document lacks when it asks for the full state", async () => {
    const w = await world(cleanup);
    const doc = new Y.Doc();
    const block = new Y.XmlElement("paragraph");
    doc.getXmlFragment(DOCUMENT_FIELD).push([block]);
    block.insert(0, [new Y.XmlText("")]);
    for (let client = 0; client < 1_200; client++) {
      const peer = new Y.Doc();
      peer.clientID = 100_000 + client;
      Y.applyUpdate(peer, Y.encodeStateAsUpdate(doc));
      ((peer.getXmlFragment(DOCUMENT_FIELD).get(0) as Y.XmlElement).get(0) as Y.XmlText).insert(0, "x".repeat(200));
      Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer, Y.encodeStateVector(doc)));
      peer.destroy();
    }
    w.server.web("p", Y.encodeStateAsUpdate(doc));
    doc.destroy();
    const d = await w.launch();
    await d.download();
    const a = d.open();
    await d.settle();
    const web = browser(w);
    for (let i = 0; i < 6; i++) {
      web.append(`web ${i}`);
      await w.time.advance(PROBE_INTERVAL);
    }
    await d.settle();
    expect(w.log.filter(({ kind }) => kind === "snapshot").every(({ vector }) => !vector)).toBe(true);
    const remote = (await d.allRows()).filter(({ origin }) => origin === "remote");
    expect(remote.length).toBeGreaterThan(0);
    // Before, each row held the whole state, 254 KB.
    for (const { bytes } of remote) expect(bytes.length).toBeLessThan(1_000);
    expect(a.text().slice(1)).toEqual(["web 0", "web 1", "web 2", "web 3", "web 4", "web 5"]);
    await expectSound(d, a);
    // Building a state vector of 1,200 clients takes about 2 seconds.
  }, 30_000);
});

describe("refusals and blocks", () => {
  /** Holds the replica's snapshot reads, the session's reads of what changed, until `release`. */
  function holdReads(d: Launch) {
    let release!: () => void;
    const held = new Promise<void>((resolve) => (release = resolve));
    const readSnapshot = d.replica.readSnapshot.bind(d.replica);
    d.replica.readSnapshot = (async (...args: Parameters<typeof readSnapshot>) => {
      await held;
      return readSnapshot(...args);
    }) as typeof d.replica.readSnapshot;
    return () => {
      d.replica.readSnapshot = readSnapshot;
      release();
    };
  }

  it("rebuilds, and stays editable, when the head is gone under a keystroke, whichever the session sees first", async () => {
    for (const first of ["refusal", "read"] as const) {
      const { w, d, a } = await opened([p("alpha")]);
      expect(a.type(" first").status).toBe("applied");
      await d.settle();
      const seen = states(d);
      let release = () => {};
      let typed: string | undefined;
      if (first === "refusal") {
        // The session's read of what changed is slow; the journal's write refuses the keystroke first.
        release = holdReads(d);
      } else {
        // The journal's write is slow; the session sees the head missing and rebuilds first.
        const write = d.replica.write.bind(d.replica);
        let hold = false;
        let resume!: () => void;
        const held = new Promise<void>((resolve) => (resume = resolve));
        d.replica.write = (async (work: Parameters<typeof write>[0]) => {
          if (hold) {
            hold = false;
            await held;
          }
          return write(work);
        }) as typeof d.replica.write;
        release = () => {
          d.replica.write = write;
          resume();
        };
        d.replica.subscribe(({ changes }) => {
          if (changes.some(({ table }) => table === "document_heads")) hold = typed === undefined;
        });
      }
      const stop = d.replica.subscribe(({ changes }) => {
        if (typed === undefined && changes.some(({ table }) => table === "document_heads")) typed = a.type(" late").status;
      });
      await d.replica.write((tx) => endDocumentBody(tx, "p"));
      stop();
      for (let i = 0; i < 5; i++) await new Promise<void>((resolve) => setImmediate(resolve));
      release();
      await d.settle();
      expect(typed, first).toBe("applied");
      expect(seen, first).not.toContainEqual({ status: "open", readOnly: "failed" });
      expect(state(d), first).toEqual({ status: "open", readOnly: null });
      expect(await d.recovered(), first).toBe(" first");
      expect(a.text(), first).toEqual(["alpha"]);
      expect(a.type(" next").status, first).toBe("applied");
      await d.send();
      expect(paragraphs(w.server.doc("p")), first).toEqual(["alpha next"]);
      for (const stopping of cleanup.splice(0).reverse()) await stopping();
    }
  });

  it("writes no head for a refusal that arrives after access ended, and opens editable when access returns", async () => {
    const { w, d, a } = await opened([p("alpha")]);
    expect(a.type(" first").status).toBe("applied");
    await d.settle();
    const original = d.sendContext.wire.send;
    d.sendContext.wire.send = async (_pageId, _generation, _updates, beforeSend) => {
      const guard = await beforeSend();
      await (guard ? guard(async () => undefined) : Promise.resolve());
      // Access ends while the request is out: the catalog no longer lists the page.
      await d.publish({ frames: [] });
      throw refuse(404, "not_found");
    };
    await d.send();
    d.sendContext.wire.send = original;
    await d.settle();
    expect(state(d)).toEqual({ status: "ended" });
    expect(await d.head()).toBeUndefined();
    expect(await d.recovered()).toBe(" first");
    await d.publish({ frames: [page("p")] });
    await d.download();
    await d.settle();
    expect(state(d)).toEqual({ status: "open", readOnly: null });
    expect(a.type(" again").status).toBe("applied");
    await d.send();
    expect(paragraphs(w.server.doc("p"))).toEqual(["alpha again"]);
  });

  it("drops a block for rows that are gone when the page opens editable with nothing to send, and keeps one with rows", async () => {
    const { w, d, a } = await opened([p("alpha")]);
    a.close();
    await d.settle();
    await d.replica.write((tx) => setHeadBlock(tx, "p", w.catalog.generation, "gone", "an earlier catalog"));
    const b = d.open();
    await d.settle();
    expect(state(d)).toEqual({ status: "open", readOnly: null });
    expect(await d.head()).toMatchObject({ blocked: null });
    // With a row to send the block stays: the sender clears it when it sends.
    w.fault.send = () => refuse(500, "internal");
    expect(b.type(" typed").status).toBe("applied");
    await d.settle();
    b.close();
    await d.settle();
    await d.replica.write((tx) => setHeadBlock(tx, "p", w.catalog.generation, "gone", "an earlier catalog"));
    d.open();
    await d.settle();
    expect(state(d)).toEqual({ status: "open", readOnly: "gone" });
  });

  it("keeps a forbidden block on a page it may not edit, and a block the sender set, when it opens with nothing to send", async () => {
    const w = await world(cleanup, [{ ...page("p"), role: "viewer" } as PageFrame]);
    seed(w, [p("alpha")]);
    const d = await w.launch();
    await d.download();
    await d.replica.write((tx) => setHeadBlock(tx, "p", w.catalog.generation, "forbidden", "an earlier catalog"));
    const a = d.open();
    await d.settle();
    // Without edit rights the refusal still holds.
    expect(await d.head()).toMatchObject({ blocked: "forbidden" });
    a.close();
    await d.settle();
    // On an editable page a block of the sender's own waits for Retry or Discard.
    await d.publish({ frames: [page("p")] });
    await d.replica.write((tx) => setHeadBlock(tx, "p", w.catalog.generation, "rejected", null));
    d.open();
    await d.settle();
    expect(await d.head()).toMatchObject({ blocked: "rejected" });
    expect(state(d)).toEqual({ status: "open", readOnly: "rejected" });
  });

  it("refuses at once a keystroke that follows one the admit check refused, before that refusal is handled", async () => {
    const { d, a } = await opened([p("alpha")]);
    const release = holdReads(d);
    await d.replica.write((tx) => endDocumentBody(tx, "p"));
    const write = d.replica.write.bind(d.replica);
    let after: (() => void) | undefined;
    d.replica.write = (async (work: Parameters<typeof write>[0]) => {
      const result = await write(work);
      const run = after;
      after = undefined;
      run?.();
      return result;
    }) as typeof d.replica.write;
    let second: string | undefined;
    let third: Acknowledgment | undefined;
    // In the moment after the write that refused the first keystroke commits, before its rejection is handled.
    after = () => {
      second = a.type(" second").status;
      third = a.type(" third");
    };
    expect(a.type(" first").status).toBe("applied");
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(second).toBe("applied");
    expect(third).toMatchObject({ status: "refused", reason: "read-only" });
    d.replica.write = write;
    release();
    await d.settle();
    expect(await d.edits()).toEqual([]);
    expect(state(d)).toEqual({ status: "open", readOnly: null });
  });

  it("writes no later row of a refused chain, even when a write recreates the head between them", async () => {
    const { w, d, a } = await opened([p("alpha")]);
    const release = holdReads(d);
    const write = d.replica.write.bind(d.replica);
    void write((tx) => endDocumentBody(tx, "p"));
    let writes = 0;
    d.replica.write = (async (work: Parameters<typeof write>[0]) => {
      const result = await write(work);
      // After the write that refused the first row, before the next: a head appears again.
      if (++writes === 1) {
        void write((tx) =>
          tx.run({ table: "document_heads", key: "p" }, "INSERT INTO document_heads(page_id, generation, sequence, revision) VALUES ('p', ?, '0', '')", [
            w.catalog.generation,
          ]),
        );
      }
      return result;
    }) as typeof d.replica.write;
    expect(a.type(" one").status).toBe("applied");
    expect(a.type(" two").status).toBe("applied");
    await w.time.quiet();
    d.replica.write = write;
    release();
    await d.settle();
    expect(await d.edits()).toEqual([]);
  });

  it("writes no row for a keystroke in the write that moved the page to the trash", async () => {
    const { w, d, a } = await opened([p("alpha")]);
    w.fault.send = () => refuse(500, "internal");
    expect(a.type(" first").status).toBe("applied");
    await d.settle();
    let typed: string | undefined;
    const stop = d.replica.subscribe(({ changes }) => {
      if (typed === undefined && changes.some(({ table }) => table === "sync_frames")) typed = a.type(" late").status;
    });
    await d.publish({ frames: [], trash: ["p"] });
    stop();
    await d.settle();
    expect(typed).toBe("applied");
    expect(state(d)).toEqual({ status: "ended" });
    // The trash keeps the page's rows and blocks its head; the keystroke after it is not among them.
    expect(await d.head()).toMatchObject({ blocked: "gone" });
    expect((await d.rows()).map(({ typed: text }) => text)).toEqual([" first"]);
    w.fault.send = undefined;
    await d.publish({ frames: [page("p")], trash: [] });
    await d.download();
    await d.settle();
    for (let i = 0; i < 3; i++) {
      await d.send();
      await w.time.advance(PROBE_INTERVAL);
      await d.settle();
    }
    expect(state(d)).toEqual({ status: "open", readOnly: null });
    expect(paragraphs(w.server.doc("p"))).toEqual(["alpha first"]);
    expect(a.text()).toEqual(["alpha first"]);
  });

  // Seed 61243 of session.random, reduced, and the real-server test of the same name. The person types into browser
  // text the server has not saved; the trash's hold purges the iPad's copy of that text (the body and the remote row)
  // and keeps the typed row; then the server loses the text. Nothing holds what the row was typed into any more, so
  // the server refuses it for a missing dependency and the repair finds nothing to send. At the third refusal the row
  // becomes recovery text (`recoverUnplaceableRows`). It used to stay unsent, blocked as `dependencies`, behind a
  // session read-only as `incomplete` that never ended, and nothing showed it.
  it("offers typing as recovery text when what it was typed into is gone from the server and from the iPad's copy", async () => {
    const { w, d, a } = await opened([p("alpha")]);
    const before = w.server.snapshot("p").update;
    browser(w).append("unsaved");
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    expect(a.text()).toEqual(["alpha", "unsaved"]);
    w.fault.send = () => refuse(500, "internal");
    expect(a.type(" typed", 1).status).toBe("applied");
    await d.settle();
    await d.publish({ frames: [], trash: ["p"] });
    await d.settle();
    expect(state(d)).toEqual({ status: "ended" });
    expect((await d.allRows()).map(({ origin }) => origin)).toEqual(["local"]);
    w.server.restore("p", before);
    w.fault.send = undefined;
    await d.publish({ frames: [page("p")], trash: [] });
    await d.download();
    await d.settle();
    const requests = w.log.length;
    for (let i = 0; i < 4; i++) {
      await d.send();
      await w.time.advance(PROBE_INTERVAL);
      await d.settle();
    }
    expect(w.log.slice(requests).filter(({ kind }) => kind === "send")).toHaveLength(3);
    expect(await d.rows()).toEqual([]);
    expect(await d.recovered()).toBe(" typed");
    expect(await d.head()).toMatchObject({ blocked: null });
    expect(state(d)).toEqual({ status: "open", readOnly: null });
    expect(paragraphs(w.server.doc("p"))).toEqual(["alpha"]);
    expect(a.text()).toEqual(["alpha"]);
    expect(a.type(" again", 0).status).toBe("applied");
  });

  // The same refusal when the server's copy places every row: nothing explains it, so the rows stay, unsent and blocked
  // as `dependencies`, until Retry or Discard. None becomes recovery text.
  it("keeps the rows and blocks as dependencies after three refusals that the server's copy does not explain", async () => {
    const { w, d, a } = await opened([p("alpha")]);
    w.fault.send = () => refuse(409, "document_dependencies_missing");
    expect(a.type(" typed", 0).status).toBe("applied");
    await d.settle();
    for (let i = 0; i < 4; i++) {
      await d.send();
      await w.time.advance(PROBE_INTERVAL);
      await d.settle();
    }
    expect(w.log.filter(({ kind }) => kind === "send")).toHaveLength(3);
    expect(await d.head()).toMatchObject({ blocked: "dependencies" });
    expect((await d.rows()).map(({ typed }) => typed)).toEqual([" typed"]);
    expect(await d.recovered()).toBeUndefined();
    expect(state(d)).toEqual({ status: "open", readOnly: "dependencies" });
    expect(a.text()).toEqual(["alpha typed"]);
  });

  /**
   * As in seed 61243: the person types into browser text the server has not saved, the trash's hold purges the iPad's
   * copy of that text, and the server loses it. `more` types in a pane opened again after the typed row was dispatched,
   * while sends fail: a new build, whose rows have a Yjs client of their own.
   */
  async function typedIntoPurgedText(more?: (pane: TestPane) => void) {
    const { w, d, a } = await opened([p("alpha")]);
    const before = w.server.snapshot("p").update;
    browser(w).append("unsaved");
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    w.fault.send = () => refuse(500, "internal");
    expect(a.type(" typed", 1).status).toBe("applied");
    await d.settle();
    await d.send();
    let pane = a;
    if (more) {
      pane.close();
      await d.settle();
      pane = d.open();
      await d.settle();
      more(pane);
      await d.settle();
    }
    await d.publish({ frames: [], trash: ["p"] });
    await d.settle();
    w.server.restore("p", before);
    w.fault.send = undefined;
    await d.publish({ frames: [page("p")], trash: [] });
    await d.download();
    await d.settle();
    return { w, d, a: pane };
  }

  async function refusalRounds(w: World, d: Launch, rounds = 4) {
    for (let i = 0; i < rounds; i++) {
      await d.send();
      await w.time.advance(PROBE_INTERVAL);
      await d.settle();
    }
  }

  // The same as with the editor open, with no editing session: the sender places the rows on a fresh snapshot and on
  // what the iPad's stored copy holds beyond it (`knownServerState`). It used to block as `dependencies`, and the editor
  // then opened read-only as `incomplete`, with no way to act.
  it("offers typing as recovery text at the third refusal also when the editor is closed, and opens editable", async () => {
    const { w, d, a } = await typedIntoPurgedText();
    a.close();
    await d.settle();
    await refusalRounds(w, d);
    expect(w.log.filter(({ kind }) => kind === "send").length).toBeGreaterThanOrEqual(3);
    expect(await d.rows()).toEqual([]);
    expect(await d.recovered()).toBe(" typed");
    expect((await d.head())?.blocked ?? null).toBeNull();
    const b = d.open();
    await d.settle();
    expect(state(d)).toEqual({ status: "open", readOnly: null });
    expect(b.text()).toEqual(["alpha"]);
    expect(b.type(" again", 0).status).toBe("applied");
  });

  // With the editor closed nothing finds that the server lost the browser's text, so no row of it is journaled. The
  // iPad's stored copy holds it (the remote row of the last pull): the sender journals it ahead of the typing, and the
  // rows go once the round's wait has passed.
  it("sends what the iPad's stored copy holds ahead of the typing that needs it when the editor is closed", async () => {
    const { w, d, a } = await opened([p("alpha")]);
    const before = w.server.snapshot("p").update;
    browser(w).append("unsaved");
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    w.fault.send = () => refuse(500, "internal");
    expect(a.type(" typed", 1).status).toBe("applied");
    await d.settle();
    a.close();
    await d.settle();
    w.server.restore("p", before);
    w.fault.send = undefined;
    d.drafts.sender.resume();
    const sends = () => w.log.filter(({ kind }) => kind === "send").length;
    const at = sends();
    await d.send();
    expect(sends() - at).toBe(1);
    expect((await d.rows()).map(({ typed, server }) => [typed, server])).toEqual([
      ["", true],
      [" typed", false],
    ]);
    await w.time.advance(4_000);
    await d.settle();
    expect(sends() - at).toBe(1);
    await w.time.advance(1_000);
    await d.settle();
    expect(sends() - at).toBe(2);
    expect(await d.rows()).toEqual([]);
    expect(paragraphs(w.server.doc("p"))).toEqual(["alpha", "unsaved typed"]);
    const updates = w.server.accepted.map(({ update }) => update);
    expect(new Set(updates).size).toBe(updates.length);
  });

  // The review's R4b: the editor is open and its polls fail, so only the stored copy's repair can send the browser's
  // text the server lost. Each part of the stored copy is applied on its own: an unreadable stored row next to it adds
  // nothing and takes nothing away, and the typing is sent behind the browser's text rather than recovered.
  it.each([false, true])("sends the stored copy's repair ahead of the typing, also next to an unreadable stored row (%s)", async (unreadable) => {
    const { w, d, a } = await opened([p("alpha")]);
    const before = w.server.snapshot("p").update;
    browser(w).append("unsaved");
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    w.fault.send = () => refuse(500, "internal");
    expect(a.type(" typed", 1).status).toBe("applied");
    await d.settle();
    w.fault.changes = () => refuse(500, "internal");
    w.fault.snapshot = () => refuse(500, "internal");
    if (unreadable) {
      const bytes = new Uint8Array([0xff, 0xff, 0xff, 0xff]);
      await d.replica.write((tx) => appendDocumentUpdate(tx, { pageId: "p", operationId: w.newId(), bytes, origin: "remote" }));
    }
    w.server.restore("p", before);
    w.fault.send = undefined;
    d.drafts.sender.resume();
    for (let i = 0; i < 120; i++) {
      await d.send();
      await w.time.advance(1_000);
      await d.settle();
    }
    expect(await d.recovered()).toBeUndefined();
    expect(await d.rows()).toEqual([]);
    expect(paragraphs(w.server.doc("p"))).toEqual(["alpha", "unsaved typed"]);
    expect(state(d)).toEqual({ status: "open", readOnly: null });
  });

  /**
   * One scripted sequence, run with the editor closed before the refusals or with it open and its polls failing (so
   * that nothing but the refusal rounds acts), recording after each send the unsent rows, the recovery text and the
   * block, and at the end the server's paragraphs. Open or closed, the same rows must be sent and the same rows
   * recovered: the sender's round with the editor closed takes what the editor's repair takes (`storedBeyond`).
   *
   * - `kept`: the browser's text is in the stored copy (the remote row of the last pull);
   * - `removed`: the downloaded body is removed, the remote row with the browser's text stays (the review's Q2);
   * - `unavailable`: the downloaded body is marked unreadable, the remote row stays (Q2);
   * - `pending`: the stored copy cannot be integrated: a pulled row builds on the iPad's own row, whose reply was lost
   *   and which the iPad has not seen acknowledged (Q4);
   * - `purged`: the typing is in text that no copy holds any more (the trash hold purged it): recovered either way.
   */
  type Script = "kept" | "removed" | "unavailable" | "pending" | "purged";
  async function scripted(script: Script, closed: boolean) {
    let w: World, d: Launch, a: TestPane;
    let before: Uint8Array | undefined;
    if (script === "purged") ({ w, d, a } = await typedIntoPurgedText());
    else if (script === "pending") {
      ({ w, d, a } = await opened([p("alpha")]));
      let once = true;
      w.fault.send = () => {
        if (!once) return refuse(500, "internal");
        once = false;
        return "lose";
      };
      expect(a.type(" one", 0).status).toBe("applied");
      await d.settle();
      await d.send();
      const before = w.server.snapshot("p").update;
      browser(w).insert(0, "alpha one".length, " web");
      await w.time.advance(PROBE_INTERVAL);
      await d.settle();
      expect(a.text()).toEqual(["alpha one web"]);
      w.server.restore("p", before);
      await w.time.advance(PROBE_INTERVAL);
      await d.settle();
      expect(a.type(" typed", 0).status).toBe("applied");
      await d.settle();
    } else {
      ({ w, d, a } = await opened([p("alpha")]));
      before = w.server.snapshot("p").update;
      browser(w).append("unsaved");
      await w.time.advance(PROBE_INTERVAL);
      await d.settle();
      w.fault.send = () => refuse(500, "internal");
      expect(a.type(" typed", 1).status).toBe("applied");
      await d.settle();
    }
    if (closed) {
      a.close();
      await d.settle();
    } else {
      w.fault.changes = () => refuse(500, "internal");
      w.fault.snapshot = () => refuse(500, "internal");
    }
    if (script === "removed") await d.replica.write((tx) => removePages(tx, ["p"]));
    if (script === "unavailable")
      await d.replica.write((tx) =>
        tx.run({ table: "download_pages", key: "p" }, "UPDATE download_pages SET reason = 'body_unavailable' WHERE page_id = ?", ["p"]),
      );
    // The server loses the browser's text.
    if (before) w.server.restore("p", before);
    w.fault.send = undefined;
    d.drafts.sender.resume();
    const trace: unknown[] = [];
    for (let i = 0; i < 6; i++) {
      await d.send();
      await w.time.advance(PROBE_INTERVAL);
      await d.settle();
      trace.push([(await d.rows()).map(({ typed, server }) => [typed, server]), (await d.recovered()) ?? null, (await d.head())?.blocked ?? null]);
    }
    return { trace, server: paragraphs(w.server.doc("p")), recovered: (await d.recovered()) ?? null, rows: (await d.rows()).length };
  }

  it.each(["kept", "removed", "unavailable", "pending", "purged"] as const)(
    "sends and recovers the same rows with the editor open or closed (%s)",
    async (script) => {
      const open = await scripted(script, false);
      const closed = await scripted(script, true);
      expect(closed).toEqual(open);
      if (script === "purged") {
        expect(closed.recovered).toBe(" typed");
        expect(closed.server).toEqual(["alpha"]);
      } else {
        expect(closed.recovered).toBeNull();
        expect(closed.server).toEqual(script === "pending" ? ["alpha one web typed"] : ["alpha", "unsaved typed"]);
      }
      expect(closed.rows).toBe(0);
    },
  );

  /**
   * The review's R1. The stored copy holds a remote row (" web", typed by the browser into "unsaved") that builds on
   * "unsaved", which only the downloaded body held. The person types " typed" after " web" while sends and the
   * session's polls fail; the server loses "unsaved" and " web", and a newer body without them replaces the old one, or
   * the body becomes unreadable. The remote row stays, and no copy holds what it builds on. The repair holds only what
   * places on the server's snapshot, nothing here, so the third refusal recovers the typing. The repair used to carry
   * the remote row, which stayed pending on the server: every round journaled it again and started the count again,
   * and the page sent without end (100 sends and 100 rows in ten minutes).
   */
  it.each(["closed", "reopened", "unreadable"] as const)(
    "ends the refusal rounds when the stored copy builds on text that no copy holds (%s)",
    async (variant) => {
      const { w, d, a } = await opened([p("alpha")]);
      const before = w.server.snapshot("p").update;
      const web = browser(w);
      web.append("unsaved");
      await d.download();
      await d.settle();
      expect(a.text()).toEqual(["alpha", "unsaved"]);
      web.insert(1, "unsaved".length, " web");
      await w.time.advance(PROBE_INTERVAL);
      await d.settle();
      expect(a.text()).toEqual(["alpha", "unsaved web"]);
      w.fault.send = () => refuse(500, "internal");
      expect(a.type(" typed", 1).status).toBe("applied");
      await d.settle();
      w.fault.changes = () => refuse(500, "internal");
      w.fault.snapshot = () => refuse(500, "internal");
      w.server.restore("p", before);
      if (variant === "unreadable") {
        await d.replica.write((tx) =>
          tx.run({ table: "download_pages", key: "p" }, "UPDATE download_pages SET reason = 'body_unavailable' WHERE page_id = ?", ["p"]),
        );
      } else {
        await d.download();
        await d.settle();
      }
      a.close();
      await d.settle();
      w.fault.changes = undefined;
      w.fault.snapshot = undefined;
      expect((await d.allRows()).map(({ origin, acknowledged }) => `${origin}:${acknowledged}`)).toEqual(["remote:1", "local:0"]);
      if (variant === "reopened") {
        d.open();
        await d.settle();
      }
      w.fault.send = undefined;
      d.drafts.sender.resume();
      const sends = () => w.log.filter(({ kind }) => kind === "send").length;
      const at = sends();
      // The journal's rows at the end of each of ten minutes: no repair row is journaled again.
      const journal: number[] = [];
      for (let minute = 0; minute < 10; minute++) {
        for (let i = 0; i < 60; i++) {
          await d.send();
          await w.time.advance(1_000);
          await d.settle();
        }
        journal.push((await d.rows()).length);
      }
      expect(sends() - at).toBe(3);
      expect(journal).toEqual(Array.from({ length: 10 }, () => 0));
      expect(await d.recovered()).toBe(" typed");
      expect((await d.head())?.blocked ?? null).toBeNull();
      expect(paragraphs(w.server.doc("p"))).toEqual(["alpha"]);
      expect(w.server.accepted).toEqual([]);
    },
  );

  // A `dependencies` block that stays, here as the sender of an earlier build left it after its third refusal, with the
  // typed row unplaceable on the iPad's copy. The editor shows the block and its Retry, not `incomplete`, which would
  // last for good: the row it is waiting for is the one the block keeps. A kill and relaunch keep it so.
  it("shows a dependencies block rather than incomplete, also after a kill and relaunch, and Retry places the rows", async () => {
    const { w, d, a } = await typedIntoPurgedText();
    a.close();
    await d.settle();
    await d.replica.write((tx) => setHeadBlock(tx, "p", w.catalog.generation, "dependencies", null));
    const b = d.open();
    await d.settle();
    expect(state(d)).toEqual({ status: "open", readOnly: "dependencies" });
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    expect(state(d)).toEqual({ status: "open", readOnly: "dependencies" });
    b.close();
    await d.settle();
    d.kill();
    const e = await w.launch();
    const c = e.open();
    await e.settle();
    expect(state(e)).toEqual({ status: "open", readOnly: "dependencies" });
    expect((await e.rows()).map(({ typed }) => typed)).toEqual([" typed"]);
    await e.drafts.sender.retry("p");
    await refusalRounds(w, e);
    expect(await e.rows()).toEqual([]);
    expect(await e.recovered()).toBe(" typed");
    expect(state(e)).toEqual({ status: "open", readOnly: null });
    expect(c.text()).toEqual(["alpha"]);
  });

  // Rows after one that cannot be placed are placed on their own merits: a deletion and typing in "alpha", in a later
  // build, depend on nothing the server lost, so they are sent with their IDs; only the typing into the lost text
  // becomes recovery text.
  it("sends the rows that place after a row that becomes recovery text, and recovers only that row", async () => {
    const { w, d, a } = await typedIntoPurgedText((pane) => {
      expect(pane.remove(0, 1, 3).status).toBe("applied");
      expect(pane.type(" more", 0).status).toBe("applied");
    });
    // The first refused request dispatches the later build's rows, which keep their IDs from then on.
    d.drafts.sender.resume();
    await d.send();
    const kept = (await d.rows()).filter(({ typed }) => typed !== " typed");
    expect(kept.length).toBeGreaterThan(0);
    expect(kept.every(({ dispatched }) => dispatched)).toBe(true);
    await refusalRounds(w, d);
    expect(await d.rows()).toEqual([]);
    expect(await d.recovered()).toBe(" typed");
    expect(w.server.accepted.map(({ id }) => id)).toEqual(kept.map(({ operationId }) => operationId));
    expect(paragraphs(w.server.doc("p"))).toEqual(["aha more"]);
    expect(state(d)).toEqual({ status: "open", readOnly: null });
    expect(a.text()).toEqual(["aha more"]);
  });

  /**
   * The review's Q1b and Q1c: offline, the person types into the browser's text, closes the pane, reopens it (a new
   * build, a new Yjs client) and types into "alpha" or deletes part of it; the server loses the browser's text and the
   * trash hold purges the iPad's copy. Rows of the two builds were merged before their first request, so the later
   * build's row shared the fate of the first: its typing became recovery text with it, or its deletion was undone. Rows
   * of two builds are no longer merged (`mergeUndispatched`), and the later build's row is placed on its own.
   */
  async function laterBuildOffline(change: (pane: TestPane) => void) {
    const { w, d, a } = await opened([p("alpha")]);
    const before = w.server.snapshot("p").update;
    browser(w).append("unsaved");
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    let online = false;
    d.setOnline(() => online);
    expect(a.type(" typed", 1).status).toBe("applied");
    await d.settle();
    a.close();
    await d.settle();
    const b = d.open();
    await d.settle();
    change(b);
    await d.settle();
    b.close();
    await d.settle();
    await d.publish({ frames: [], trash: ["p"] });
    await d.settle();
    w.server.restore("p", before);
    await d.publish({ frames: [page("p")], trash: [] });
    await d.download();
    await d.settle();
    online = true;
    d.drafts.sender.resume();
    await d.send();
    // Two rows, each its build's, never merged.
    expect((await d.rows()).map(({ typed }) => typed)).toEqual([" typed", expect.any(String)]);
    await refusalRounds(w, d);
    expect(await d.rows()).toEqual([]);
    expect(await d.recovered()).toBe(" typed");
    return { w, d };
  }

  it("sends a later build's typing that was journaled offline with typing nothing can place, and recovers only that", async () => {
    const { w } = await laterBuildOffline((pane) => expect(pane.type(" more", 0).status).toBe("applied"));
    expect(paragraphs(w.server.doc("p"))).toEqual(["alpha more"]);
  });

  it("sends a later build's deletion that was journaled offline with typing nothing can place, rather than undo it", async () => {
    const { w, d } = await laterBuildOffline((pane) => expect(pane.remove(0, 1, 3).status).toBe("applied"));
    expect(paragraphs(w.server.doc("p"))).toEqual(["aha"]);
    const c = d.open();
    await d.settle();
    expect(c.text()).toEqual(["aha"]);
  });

  // The review's R3d: build A types " typed" into the browser's text offline and deletes its last character; the pane
  // opens again and build B deletes "lp" of "alpha" (deletion only: the block keeps its edit stamp). A row that only
  // deletes merges only between two rows of one build, so A's deletion and B's stay apart: A's rows are recovered and
  // B's deletion is sent. The two deletions used to merge, and B's was undone with A's typing without notice.
  it("sends a later build's deletion that follows an earlier build's deletion, rather than undo it with the earlier build's typing", async () => {
    const { w, d, a } = await opened([p("alpha")]);
    const before = w.server.snapshot("p").update;
    browser(w).append("unsaved");
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    expect(a.type(" x", 0).status).toBe("applied");
    await d.settle();
    await d.send();
    expect(await d.rows()).toEqual([]);
    let online = false;
    d.setOnline(() => online);
    expect(a.type(" typed", 1).status).toBe("applied");
    await d.settle();
    expect(a.remove(1, "unsaved typed".length - 1, "unsaved typed".length).status).toBe("applied");
    await d.settle();
    a.close();
    await d.settle();
    const b = d.open();
    await d.settle();
    expect(b.remove(0, 1, 3).status).toBe("applied");
    await d.settle();
    b.close();
    await d.settle();
    await d.publish({ frames: [], trash: ["p"] });
    await d.settle();
    w.server.restore("p", before);
    await d.publish({ frames: [page("p")], trash: [] });
    await d.download();
    await d.settle();
    online = true;
    d.drafts.sender.resume();
    await d.send();
    expect((await d.rows()).map(({ typed }) => typed)).toEqual([" typed", "", ""]);
    await refusalRounds(w, d, 6);
    expect(await d.recovered()).toBe(" typed");
    expect(paragraphs(w.server.doc("p"))).toEqual(["aha"]);
    const c = d.open();
    await d.settle();
    expect(c.text()).toEqual(["aha"]);
  });

  // Rows typed in the same build after it share its Yjs client, and Yjs integrates a client's items only in order: they
  // depend on it, so they cannot be placed without it and become recovery text with it.
  it("recovers the later rows of the same build with a row that cannot be placed", async () => {
    const { w, d, a } = await opened([p("alpha")]);
    const before = w.server.snapshot("p").update;
    browser(w).append("unsaved");
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    w.fault.send = () => refuse(500, "internal");
    expect(a.type(" typed", 1).status).toBe("applied");
    await d.settle();
    await d.send();
    expect(a.type(" more", 0).status).toBe("applied");
    await d.settle();
    await d.publish({ frames: [], trash: ["p"] });
    await d.settle();
    w.server.restore("p", before);
    w.fault.send = undefined;
    await d.publish({ frames: [page("p")], trash: [] });
    await d.download();
    await d.settle();
    expect((await d.rows()).map(({ typed }) => typed)).toEqual([" typed", " more"]);
    await refusalRounds(w, d);
    expect(await d.rows()).toEqual([]);
    expect(await d.recovered()).toBe(" typed more");
    expect(w.server.accepted).toEqual([]);
    expect(paragraphs(w.server.doc("p"))).toEqual(["alpha"]);
  });

  // A server-state row built on something neither the server nor this iPad holds is dropped at the third refusal: the
  // person typed none of it, and the iPad's stored copy still holds what it carries if it ever did. The typed row
  // behind it places and is sent.
  it("drops a server-state row nothing can place at the third refusal and sends the typing behind it", async () => {
    const { w, d, a } = await opened([p("alpha")]);
    a.close();
    await d.settle();
    const ghost = author();
    cleanup.push(async () => ghost.destroy());
    ghost.receive(w.server.snapshot("p").update);
    ghost.append("ghost");
    const inside = ghost.extend(1, " text");
    const typing = author();
    cleanup.push(async () => typing.destroy());
    typing.receive(w.server.snapshot("p").update);
    const target = { pageId: "p", session: w.catalog.session, generation: w.catalog.generation };
    await d.drafts.journal.queue({ ...target, update: inside, typed: "", record: emptyRecord("server"), server: true });
    const typed = await d.drafts.journal.queue({ ...target, update: typing.extend(0, " typed"), typed: " typed", record: untold(" typed") });
    await refusalRounds(w, d, 6);
    expect(await d.rows()).toEqual([]);
    expect(await d.recovered()).toBeUndefined();
    expect(w.server.accepted.map(({ id }) => id)).toEqual([typed]);
    expect(paragraphs(w.server.doc("p"))).toEqual(["alpha typed"]);
  });

  // Every round waits before the rows go again (5 seconds, then 10) and takes a fresh snapshot; the third places the
  // rows, and when every row places it blocks. Another refusal between rounds (here the ID refused as reused, which
  // gives the row a new ID) starts the count again, as a round that changes the rows does.
  it("waits between refusal rounds, takes a snapshot in each, and counts again after another refusal", async () => {
    const { w, d, a } = await opened([p("alpha")]);
    const answers = [
      "document_dependencies_missing",
      "document_dependencies_missing",
      "document_update_id_reused",
      ...Array(3).fill("document_dependencies_missing"),
    ];
    const times: number[] = [];
    w.fault.send = () => {
      times.push(w.time.now());
      return refuse(409, answers.shift() ?? "document_dependencies_missing");
    };
    const snapshots = vi.spyOn(w.server, "snapshotAt");
    expect(a.type(" typed", 0).status).toBe("applied");
    // With the editor closed, every snapshot is the sender's.
    a.close();
    await d.settle();
    for (let i = 0; i < 60; i++) {
      await w.time.advance(1_000);
      await d.settle();
    }
    const start = times[0]!;
    expect(times.map((at) => at - start)).toEqual([0, 5_000, 15_000, 15_000, 20_000, 30_000]);
    expect(snapshots).toHaveBeenCalledTimes(5);
    expect(await d.head()).toMatchObject({ blocked: "dependencies" });
    expect((await d.rows()).map(({ typed }) => typed)).toEqual([" typed"]);
    expect(await d.recovered()).toBeUndefined();
  });

  // An answer that says nothing about the rows leaves the count as it is (`KEEPS_DEPENDENCY_COUNT`): a timeout, a 5xx, a
  // 429, no connection, the end of the session (401), the checkpoint's 503, clock skew, or a 413 without the server's
  // code. Before, such answers started the count again, so refusals alternating with timeouts went on for good (28
  // sends in ten minutes, the review's Q7).
  it.each(["timeout", "500", "429", "offline", "401", "checkpoint", "clock skew", "proxy 413"] as const)(
    "keeps the count of refusals across %s answers between them, and blocks at the third",
    async (other) => {
      const { w, d, a } = await opened([p("alpha")]);
      const answers = {
        timeout: () => new ConnectionError("timeout", { delivery: "unknown" }),
        500: () => refuse(500, "internal"),
        429: () => refuse(429, "too_many_requests", 15_000),
        offline: () => new ConnectionError("offline"),
        401: () => refuse(401, "session_revoked"),
        checkpoint: () => refuse(503, "catalog_checkpoint_unavailable"),
        "clock skew": () => refuse(409, "document_clock_skew"),
        "proxy 413": () => refuse(413, "request_entity_too_large"),
      };
      let n = 0;
      w.fault.send = () => (n++ % 2 === 0 ? refuse(409, "document_dependencies_missing") : answers[other]());
      expect(a.type(" typed", 0).status).toBe("applied");
      await d.settle();
      const sent = w.log.filter(({ kind }) => kind === "send").length;
      for (let i = 0; i < 600; i++) {
        await d.send();
        await w.time.advance(1_000);
      }
      await d.settle();
      expect(w.log.filter(({ kind }) => kind === "send").length - sent).toBe(5);
      expect(await d.head()).toMatchObject({ blocked: "dependencies" });
      expect((await d.rows()).map(({ typed }) => typed)).toEqual([" typed"]);
      expect(await d.recovered()).toBeUndefined();
    },
  );

  // The server's 413 for a request too large halves the request: the rows sent next are not the rows refused, so the
  // count starts again, as after any other refusal, and three more refusals pass before the page blocks.
  it("counts the refusals again after a 413 that halves the request", async () => {
    const { w, d, a } = await opened([p("alpha")]);
    let sends = 0;
    w.fault.send = () => (++sends === 2 ? refuse(413, "payload_too_large") : refuse(409, "document_dependencies_missing"));
    expect(a.type(" typed", 0).status).toBe("applied");
    await d.settle();
    await d.send();
    // A second row, typed after the first was sent: the second request carries both, and the server finds it too
    // large. A single row would block as `too-large`; two are halved and sent one at a time.
    expect(a.type(" more", 0).status).toBe("applied");
    await d.settle();
    for (let i = 0; i < 120; i++) {
      await d.send();
      await w.time.advance(1_000);
      await d.settle();
    }
    // One refusal before the 413, then three after it.
    expect(sends).toBe(5);
    expect(await d.head()).toMatchObject({ blocked: "dependencies" });
    expect((await d.rows()).map(({ typed }) => typed)).toEqual([" typed", " more"]);
    expect(await d.recovered()).toBeUndefined();
  });

  // A round that moved a row starts the count again: the rows sent next are not the rows refused, so three more
  // refusals pass before the rows are placed (here every row places, and the page blocks).
  it("counts the refusals again after a round that moved a row of server state", async () => {
    const { w, d, a } = await opened([p("alpha")]);
    const times: number[] = [];
    w.fault.send = () => {
      times.push(w.time.now());
      return refuse(409, "document_dependencies_missing");
    };
    expect(a.type(" typed", 0).status).toBe("applied");
    a.close();
    await d.settle();
    await w.time.advance(5_000);
    await d.settle();
    expect(times).toHaveLength(2);
    // Server state journaled behind the typing before the third refusal: that round moves it ahead.
    const lost = author();
    cleanup.push(async () => lost.destroy());
    lost.receive(w.server.snapshot("p").update);
    await d.drafts.journal.queue({
      pageId: "p",
      session: w.catalog.session,
      generation: w.catalog.generation,
      update: lost.append("lost"),
      typed: "",
      record: emptyRecord("server"),
      server: true,
    });
    for (let i = 0; i < 60; i++) {
      await w.time.advance(1_000);
      await d.settle();
    }
    const start = times[0]!;
    expect(times.map((at) => at - start)).toEqual([0, 5_000, 15_000, 20_000, 25_000, 35_000]);
    expect((await d.rows()).map(({ typed, server }) => [typed, server])).toEqual([
      ["", true],
      [" typed", false],
    ]);
    expect(await d.head()).toMatchObject({ blocked: "dependencies" });
  });

  // A round that moved a row places nothing, also at the third refusal: the rows sent next are not the rows refused, and
  // three more rounds compare them with fresh snapshots before any is placed.
  it("places nothing in a round that moved a row of server state, also at the third refusal", async () => {
    const { w, d, a } = await typedIntoPurgedText();
    const sends = () => w.log.filter(({ kind }) => kind === "send").length;
    const earlier = sends();
    a.close();
    await d.settle();
    await w.time.advance(5_000);
    await d.settle();
    const lost = author();
    cleanup.push(async () => lost.destroy());
    lost.receive(w.server.snapshot("p").update);
    await d.drafts.journal.queue({
      pageId: "p",
      session: w.catalog.session,
      generation: w.catalog.generation,
      update: lost.append("lost"),
      typed: "",
      record: emptyRecord("server"),
      server: true,
    });
    await w.time.advance(10_000);
    await d.settle();
    expect(sends() - earlier).toBe(3);
    expect(await d.recovered()).toBeUndefined();
    expect((await d.rows()).map(({ typed, server }) => [typed, server])).toEqual([
      ["", true],
      [" typed", false],
    ]);
    for (let i = 0; i < 60; i++) {
      await w.time.advance(1_000);
      await d.settle();
    }
    expect(await d.recovered()).toBe(" typed");
    expect(await d.rows()).toEqual([]);
    expect(paragraphs(w.server.doc("p"))).toEqual(["alpha", "lost"]);
  });

  // After a round that turned typing into recovery text, the count starts again: a refusal of the rows left is the
  // first of three, not a fourth that would place them at once.
  // The review's Q9. Typing into text no copy holds, the editor closed: two rounds find nothing to repair. Before the
  // third, the iPad's stored copy gains text that the server then loses, so the third round journals a repair. A round
  // that journals a row starts the count again: it places nothing, and the typing is recovered only three refusals on.
  it("counts the refusals again after a round that journaled a repair, and places nothing in that round", async () => {
    const { w, d, a } = await typedIntoPurgedText();
    const times: number[] = [];
    w.fault.send = () => {
      times.push(w.time.now());
      return undefined;
    };
    a.close();
    await d.settle();
    let injected = false;
    let third: { rows: unknown; recovered: unknown } | undefined;
    for (let i = 0; i < 40 && !third; i++) {
      if (times.length === 2 && !injected) {
        injected = true;
        const plain = w.server.snapshot("p").update;
        browser(w).append("zed");
        await d.download();
        w.server.restore("p", plain);
      }
      await w.time.advance(1_000);
      await d.settle();
      if (times.length >= 3) third = { rows: (await d.rows()).map(({ typed, server }) => [typed, server]), recovered: await d.recovered() };
    }
    expect(times.map((at) => at - times[0]!)).toEqual([0, 5_000, 15_000]);
    expect(third).toEqual({
      rows: [
        ["", true],
        [" typed", false],
      ],
      recovered: undefined,
    });
    await refusalRounds(w, d, 6);
    expect(paragraphs(w.server.doc("p"))).toEqual(["alpha", "zed"]);
    expect(await d.recovered()).toBe(" typed");
    expect(await d.rows()).toEqual([]);
  });

  it("counts the refusals again after a round that turned typing into recovery text", async () => {
    const { w, d, a } = await typedIntoPurgedText((pane) => {
      expect(pane.remove(0, 1, 3).status).toBe("applied");
      expect(pane.type(" more", 0).status).toBe("applied");
    });
    d.drafts.sender.resume();
    let refusals = 0;
    for (let i = 0; i < 8; i++) {
      await d.send();
      await w.time.advance(PROBE_INTERVAL);
      await d.settle();
      if ((await d.recovered()) && !refusals++) {
        w.fault.send = () => {
          w.fault.send = undefined;
          return refuse(409, "document_dependencies_missing");
        };
      }
    }
    expect(await d.recovered()).toBe(" typed");
    expect(await d.rows()).toEqual([]);
    expect(await d.head()).not.toMatchObject({ blocked: "dependencies" });
    expect(paragraphs(w.server.doc("p"))).toEqual(["aha more"]);
    expect(a.text()).toEqual(["aha more"]);
  });

  it("blocks as dependencies at the third refusal with no snapshot route, and keeps the rows", async () => {
    const { w, d, a } = await opened([p("alpha")]);
    d.sendContext.wire = { send: d.sendContext.wire.send };
    w.fault.send = () => refuse(409, "document_dependencies_missing");
    expect(a.type(" typed", 0).status).toBe("applied");
    a.close();
    await d.settle();
    for (let i = 0; i < 90; i++) {
      await w.time.advance(1_000);
      await d.settle();
    }
    expect(w.log.filter(({ kind }) => kind === "send")).toHaveLength(3);
    expect((await d.rows()).map(({ typed }) => typed)).toEqual([" typed"]);
    expect(await d.head()).toMatchObject({ blocked: "dependencies" });
  });

  // The round's snapshot counts against the request budget like the send: when the refused send used up the
  // sender's share of the minute, the round takes no snapshot until the budget allows one.
  it("waits for the request budget before a refusal round's snapshot", async () => {
    const { w, d, a } = await opened([p("alpha")]);
    w.fault.send = () => refuse(409, "document_dependencies_missing");
    const snapshots = vi.spyOn(w.server, "snapshotAt");
    expect(a.type(" typed", 0).status).toBe("applied");
    for (let i = 0; i < 19; i++) d.drafts.requests.take();
    a.close();
    await d.settle();
    expect(w.log.filter(({ kind }) => kind === "send")).toHaveLength(1);
    expect(snapshots).not.toHaveBeenCalled();
    for (let i = 0; i < 70; i++) {
      await w.time.advance(1_000);
      await d.settle();
    }
    expect(snapshots).toHaveBeenCalled();
  });

  // The guards behind the sender's, which never refuses the rows while rows of another catalog session or restore
  // generation wait for reconciliation: neither write touches a page that holds such a row.
  it("leaves rows as they are when asked to place them or move server state first while a row of another session waits", async () => {
    const w = await world(cleanup);
    seed(w, [p("alpha")]);
    const d = await w.launch();
    await d.download();
    const ghost = author();
    cleanup.push(async () => ghost.destroy());
    ghost.receive(w.server.snapshot("p").update);
    ghost.append("ghost");
    const lost = author();
    cleanup.push(async () => lost.destroy());
    lost.receive(w.server.snapshot("p").update);
    const target = { session: w.catalog.session, generation: w.catalog.generation };
    await d.drafts.journal.queue({ ...target, pageId: "p", update: ghost.extend(1, " typed"), typed: " typed", record: untold(" typed") });
    await d.drafts.journal.queue({
      ...target,
      session: "an earlier session",
      pageId: "p",
      update: lost.append("lost"),
      typed: "",
      record: emptyRecord("server"),
      server: true,
    });
    const before = await d.rows();
    const base = w.server.snapshot("p").update;
    expect(await d.replica.write((tx) => serverStateFirst(tx, "p", target, base))).toBe(false);
    expect(await d.replica.write((tx) => recoverUnplaceableRows(tx, "p", base, target))).toBe(false);
    expect(await d.rows()).toEqual(before);
    expect(await d.recovered()).toBeUndefined();
  });

  // Rows are placed only on a complete base: on a snapshot and repair that miss something themselves, every row would
  // look unplaceable, and the person's typing would become recovery text for a gap that is not the rows'.
  it("places no row on a snapshot and repair that are incomplete themselves", async () => {
    const w = await world(cleanup);
    seed(w, [p("alpha")]);
    const d = await w.launch();
    await d.download();
    const typist = author();
    cleanup.push(async () => typist.destroy());
    typist.receive(w.server.snapshot("p").update);
    const target = { session: w.catalog.session, generation: w.catalog.generation };
    await d.drafts.journal.queue({ ...target, pageId: "p", update: typist.extend(0, " typed"), typed: " typed", record: untold(" typed") });
    // A repair built on an item neither it nor the snapshot holds.
    const gap = author();
    cleanup.push(async () => gap.destroy());
    gap.receive(w.server.snapshot("p").update);
    gap.append("gap");
    const base = Y.mergeUpdates([w.server.snapshot("p").update, gap.extend(1, " more")]);
    const before = await d.rows();
    expect(await d.replica.write((tx) => recoverUnplaceableRows(tx, "p", base, target))).toBe(false);
    expect(await d.rows()).toEqual(before);
    expect(await d.recovered()).toBeUndefined();
  });

  // Another iPad still holds the browser's text but is offline until after this iPad's third refusal: the typing becomes recovery text, complete and offered once, and only its place in the
  // text is lost. The other iPad sends the text back later; it does not bring the typing back, and the recovery text
  // stays as it was.
  it("offers the typing as recovery text once when another iPad sends the lost text back only after the third refusal", async () => {
    const w = await world(cleanup);
    seed(w, [p("alpha")]);
    const d = await w.launch();
    await d.download();
    const a = d.open();
    await d.settle();
    const other = w.device();
    const e = await other.launch();
    await e.download();
    const b = e.open();
    await e.settle();
    const before = w.server.snapshot("p").update;
    browser(w).append("unsaved");
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    await e.settle();
    expect(b.text()).toEqual(["alpha", "unsaved"]);
    w.fault.send = () => refuse(500, "internal");
    expect(a.type(" typed", 1).status).toBe("applied");
    await d.settle();
    e.setOnline(() => false);
    await d.publish({ frames: [], trash: ["p"] });
    await d.settle();
    w.server.restore("p", before);
    w.fault.send = undefined;
    await d.publish({ frames: [page("p")], trash: [] });
    await d.download();
    await d.settle();
    await refusalRounds(w, d);
    expect(await d.recovered()).toBe(" typed");
    expect(await d.rows()).toEqual([]);
    e.setOnline(() => true);
    e.sessions.resume();
    for (let i = 0; i < 4; i++) {
      await w.time.advance(PROBE_INTERVAL);
      await e.settle();
      await e.send();
      await d.settle();
    }
    expect(paragraphs(w.server.doc("p"))).toEqual(["alpha", "unsaved"]);
    expect(a.text()).toEqual(["alpha", "unsaved"]);
    expect(await d.recovered()).toBe(" typed");
  });

  it("stores no server state while an editor row of another catalog session or generation waits", async () => {
    const { w, d, a } = await opened([p("alpha")]);
    const head = await d.head();
    const other = author();
    cleanup.push(async () => other.destroy());
    const update = other.append("other");
    await d.replica.write((tx) =>
      appendDocumentEdit(tx, {
        pageId: "p",
        operationId: w.newId(),
        session: "an earlier session",
        generation: w.catalog.generation,
        update,
        typed: "other",
        record: untold("other"),
      }),
    );
    // The sender waits, so the row waits: it would reconcile it.
    d.sendContext.online = () => false;
    browser(w).append("web");
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    expect(w.log.filter(({ kind }) => kind === "snapshot")).toHaveLength(1);
    expect((await d.allRows()).filter(({ origin }) => origin === "remote")).toEqual([]);
    expect(await d.head()).toEqual(head);
    // The read was applied before it was stored (the README, "Storing a read"): refused, it goes with its build, and the
    // session opens again from the replica, which waits for the row's reconciliation; no pane shows the page meanwhile.
    expect(d.sessions.session("p")?.state.status).toBe("reconciling");
    expect(a.pane.snapshot()).toBeUndefined();
  });
});

describe("drafts", () => {
  it("opens a draft the catalog lists editable, journals what is typed, and sends it after the draft's earlier rows", async () => {
    const w = await world(cleanup, []);
    const d = await w.launch();
    const edits = new SidebarEdits(
      SyncEngine.open(d.replica, { transport: { supportsSidebarCommands: () => true } as SyncTransport, digest: async () => new Uint8Array(32), randomBytes }),
    );
    const id = randomUUID();
    await edits.create({ id, workspaceId: "w", title: "Note", parentId: null, linkInParent: false });
    await d.drafts.save(id, "Typed in Note");
    await d.publish({ frames: [page(id)] });
    await d.replica.write((tx) => tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET state = 'applied'"));
    const earlier = (await d.rows(id)).map(({ operationId }) => operationId);
    expect(earlier).toHaveLength(1);
    const a = d.open(id);
    await d.settle();
    expect(state(d, id)).toEqual({ status: "open", readOnly: null });
    expect(a.text()).toEqual(["Typed in Note"]);
    expect(a.type(" and more").status).toBe("applied");
    await d.settle();
    const rows = await d.rows(id);
    expect(rows.map(({ operationId }) => operationId).slice(0, 1)).toEqual(earlier);
    expect(rows.slice(1).map(({ edit, typed }) => [edit, typed])).toEqual([[true, " and more"]]);
    for (let round = 0; round < 4 && (await d.rows(id)).length; round++) {
      await d.send();
      await w.time.advance(10_000);
    }
    expect(await d.rows(id)).toEqual([]);
    expect(w.server.accepted.map(({ id: value }) => value)).toEqual(rows.map(({ operationId }) => operationId));
    expect(paragraphs(w.server.doc(id))).toEqual(["Typed in Note and more"]);
    await expectSound(d, a, id);
  });

  /** A page created on this iPad with one saved draft row, listed by the catalog. */
  async function savedDraft() {
    const w = await world(cleanup, []);
    const d = await w.launch();
    const edits = new SidebarEdits(
      SyncEngine.open(d.replica, { transport: { supportsSidebarCommands: () => true } as SyncTransport, digest: async () => new Uint8Array(32), randomBytes }),
    );
    const id = randomUUID();
    await edits.create({ id, workspaceId: "w", title: "Note", parentId: null, linkInParent: false });
    await d.drafts.save(id, "Typed in Note");
    await d.publish({ frames: [page(id)] });
    await d.replica.write((tx) => tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET state = 'applied'"));
    return { w, d, id };
  }

  /** The draft's own row is acknowledged; the open editor keeps the draft from retiring, so its rows are editor rows. */
  async function draftWithEditorRowsOnly() {
    const { w, d, id } = await savedDraft();
    const a = d.open(id);
    await d.settle();
    await d.send();
    await d.settle();
    expect(await d.rows(id)).toEqual([]);
    return { w, d, id, a };
  }

  // For missing dependencies a page created on this iPad keeps the path it took before, with none of the writes an
  // editor page's rounds make: every write and every snapshot of its three refusals is counted.
  it("keeps the drafts' path for missing dependencies: waits of 5 and 10 seconds, no snapshot without a repair, one write for the block", async () => {
    const { w, d, id } = await savedDraft();
    const times: number[] = [];
    w.fault.send = () => {
      times.push(w.time.now());
      return refuse(409, "document_dependencies_missing");
    };
    const snapshots = vi.spyOn(w.server, "snapshotAt");
    const writes = vi.spyOn(d.replica, "write");
    await d.send();
    for (let i = 0; i < 30; i++) {
      await w.time.advance(1_000);
      await d.settle();
    }
    expect(times.map((at) => at - times[0]!)).toEqual([0, 5_000, 15_000]);
    expect(snapshots).not.toHaveBeenCalled();
    expect(writes).toHaveBeenCalledTimes(1);
    expect(await d.replica.read("SELECT blocked, refusal FROM document_drafts WHERE page_id = ?", [id])).toEqual([{ blocked: 1, refusal: "dependencies" }]);
  });

  // A draft keeps its count across other refusals, as before: the third refusal for missing dependencies blocks it,
  // whatever came between. The refusal between is one that starts an editor page's count again (the ID refused as
  // reused); a `5xx` would leave any page's count as it is and so would not tell the two paths apart.
  it("blocks a page created on this iPad at its third refusal for missing dependencies, also with another refusal between", async () => {
    const { w, d, id } = await savedDraft();
    const answers = ["document_dependencies_missing", "document_update_id_reused", "document_dependencies_missing", "document_dependencies_missing"];
    w.fault.send = () => refuse(409, answers.shift() ?? "document_dependencies_missing");
    await d.send();
    for (let i = 0; i < 60; i++) {
      await w.time.advance(1_000);
      await d.settle();
    }
    expect(answers).toEqual([]);
    expect(w.log.filter(({ kind }) => kind === "send")).toHaveLength(4);
    expect(await d.replica.read("SELECT blocked, refusal FROM document_drafts WHERE page_id = ?", [id])).toEqual([{ blocked: 1, refusal: "dependencies" }]);
  });

  // Typing in the editor on a page created on this iPad journals editor rows, and once the draft's own row is
  // acknowledged they are its only unsent rows while the editor keeps the draft. The drafts' path still holds: the third
  // refusal blocks the draft, and no row becomes recovery text.
  it("blocks a page created on this iPad at the third refusal when its only unsent rows are editor rows, and recovers nothing", async () => {
    const { w, d, id, a } = await draftWithEditorRowsOnly();
    w.fault.send = () => refuse(409, "document_dependencies_missing");
    expect(a.type(" and more").status).toBe("applied");
    await d.settle();
    for (let i = 0; i < 4; i++) {
      await d.send();
      await w.time.advance(PROBE_INTERVAL);
      await d.settle();
    }
    expect(w.log.filter(({ kind }) => kind === "send")).toHaveLength(4);
    expect((await d.rows(id)).map(({ edit, typed }) => [edit, typed])).toEqual([[true, " and more"]]);
    expect(await d.recovered(id)).toBeUndefined();
    expect(await d.replica.read("SELECT blocked, refusal FROM document_drafts WHERE page_id = ?", [id])).toEqual([{ blocked: 1, refusal: "dependencies" }]);
    expect(state(d, id)).toEqual({ status: "open", readOnly: "dependencies" });
  });

  // The guard behind the sender's: placing rows and moving server state first change nothing on a page whose draft has
  // not retired, also when all its rows are editor rows.
  it("leaves the editor rows of a page created on this iPad as they are when asked to place them or move server state first", async () => {
    const { w, d, id } = await draftWithEditorRowsOnly();
    const ghost = author();
    cleanup.push(async () => ghost.destroy());
    ghost.receive(w.server.snapshot(id).update);
    ghost.append("ghost");
    const lost = author();
    cleanup.push(async () => lost.destroy());
    lost.receive(w.server.snapshot(id).update);
    const entry = { pageId: id, session: w.catalog.session, generation: w.catalog.generation };
    await d.drafts.journal.queue({ ...entry, update: ghost.extend(1, " typed"), typed: " typed", record: untold(" typed") });
    await d.drafts.journal.queue({ ...entry, update: lost.append("lost"), typed: "", record: emptyRecord("server"), server: true });
    const before = await d.rows(id);
    expect(before.map(({ edit, server }) => [edit, server])).toEqual([
      [true, false],
      [true, true],
    ]);
    const base = w.server.snapshot(id).update;
    const target = { session: w.catalog.session, generation: w.catalog.generation };
    expect(await d.replica.write((tx) => serverStateFirst(tx, id, target, base))).toBe(false);
    expect(await d.replica.write((tx) => recoverUnplaceableRows(tx, id, base, target))).toBe(false);
    expect(await d.rows(id)).toEqual(before);
    expect(await d.recovered(id)).toBeUndefined();
  });
});

describe("after the last pane closes", () => {
  it("shows in the reader what the editor showed, before the body catches up and offline", async () => {
    const w = await world(cleanup);
    seed(w, [p("alpha")]);
    const d = await w.launch({ realQueue: true });
    // The held page downloads like an open reader's.
    const a = d.open();
    await d.settle();
    expect(state(d)).toEqual({ status: "open", readOnly: null });
    expect(a.text()).toEqual(["alpha"]);
    const read = async () => {
      const shown = await d.queue!.readDocument("p");
      const doc = new Y.Doc();
      Y.applyUpdate(doc, shown!.body);
      try {
        return { paragraphs: paragraphs(doc), version: shown!.version, shown: shown!.shown };
      } finally {
        doc.destroy();
      }
    };
    const body = await read();
    browser(w).append("web");
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    d.setOnline(() => false);
    expect(a.type(" typed", 0).status).toBe("applied");
    await d.settle();
    a.close();
    await d.settle();
    const shown = await read();
    expect(shown.paragraphs).toEqual(["alpha typed", "web"]);
    // The body's version stays for card previews; what is shown has its own name for caches.
    expect(shown.version).toBe(body.version);
    expect(shown.shown).not.toBe(body.shown);
    expect((await d.rows()).map(({ typed }) => typed)).toEqual([" typed"]);
  });
});
