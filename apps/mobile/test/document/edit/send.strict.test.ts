import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { apiError } from "../../../src/connection/errors";
import { PROBE_INTERVAL } from "../../../src/document/edit/remote";
import { documentUpdateWire } from "../../../src/document/edit/send";
import type { Edit } from "../../../src/document/input/protocol";
import { content, writeContent, type ContentNode } from "../../../src/document/input/prototypeDocument";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { refuse } from "./fake-server";
import { author, paragraphs, world, type Launch, type TestPane, type World } from "./session-fixture";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

/**
 * Strict Document updates on the iPad (the README, "Sending and refusals"), through the session, the sender, the
 * replica and a server that checks strict batches: what is sent strict, the round after a refusal (read, repair,
 * naming row, recovery text), the fallbacks and their counts, and the faults around them.
 */

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const release of cleanup.splice(0).reverse()) await release();
});

const { paragraph, node } = content;
const p = (value: string) => paragraph(null, value);
const li = (value: string) => node("listItem", {}, p(value));
const ul = (...items: ContentNode[]) => node("bulletList", {}, ...items);

function seed(w: World, body: readonly ContentNode[], pageId = "p") {
  const peer = new Y.Doc();
  writeContent(peer.getXmlFragment(DOCUMENT_FIELD), body);
  w.server.web(pageId, Y.encodeStateAsUpdate(peer));
  peer.destroy();
}

/**
 * The same, with `bulk` characters in a root the editor does not show, so that each request of the page takes more
 * write units (one per started 512 KiB of the page's body and rows) without a larger page to edit.
 */
function seedBulk(w: World, body: readonly ContentNode[], bulk: number) {
  const peer = new Y.Doc();
  writeContent(peer.getXmlFragment(DOCUMENT_FIELD), body);
  peer.getText("bulk").insert(0, "x".repeat(bulk));
  w.server.web("p", Y.encodeStateAsUpdate(peer));
  peer.destroy();
}

/** A browser on the page: it starts from the server's copy and saves each change through the server. */
function browser(w: World, pageId = "p") {
  const web = author(2);
  cleanup.push(async () => web.destroy());
  web.receive(w.server.snapshot(pageId).update);
  const save = (change: (fragment: Y.XmlFragment) => void) => {
    web.receive(Y.encodeStateAsUpdate(w.server.doc(pageId), Y.encodeStateVector(web.doc)));
    const before = Y.encodeStateVector(web.doc);
    web.doc.transact(() => change(web.doc.getXmlFragment(DOCUMENT_FIELD)));
    w.server.web(pageId, Y.encodeStateAsUpdate(web.doc, before));
  };
  const textOf = (fragment: Y.XmlFragment, index: number) => (fragment.get(index) as Y.XmlElement).get(0) as Y.XmlText;
  return {
    /** Types at the end of the paragraph at `index`. */
    extend: (index: number, value: string) => save((f) => textOf(f, index).insert(textOf(f, index).length, value)),
    /** Deletes the top-level node at `index`. */
    remove: (index: number) => save((f) => f.delete(index, 1)),
    /** Backspace at the start of the paragraph at `index`. */
    join: (index: number) =>
      save((f) => {
        textOf(f, index - 1).insert(textOf(f, index - 1).length, textOf(f, index).toString());
        f.delete(index, 1);
      }),
  };
}

async function opened(w: World, options: { strict?: boolean; staleDiscovery?: boolean } = {}) {
  const d = await w.launch(options);
  await d.download();
  const a = d.open();
  await d.settle();
  return { d, a };
}

const join = (a: TestPane, index = 1): Edit => ({ type: "joinBackward", at: { block: a.view!.blocks[index]!.ref, offset: 0 } });
const text = (w: World) => paragraphs(w.server.doc("p"));
/** Every text block a reader sees on the server, lists included, depth first. */
function blocks(doc: Y.Doc) {
  const out: string[] = [];
  const visit = (node: Y.XmlElement | Y.XmlFragment) => {
    const children = node.toArray();
    if (node instanceof Y.XmlElement && (!children.length || children.some((child) => child instanceof Y.XmlText)))
      out.push(children.map((child) => (child instanceof Y.XmlText ? child.toString() : "")).join(""));
    else for (const child of children) if (child instanceof Y.XmlElement) visit(child);
  };
  visit(doc.getXmlFragment(DOCUMENT_FIELD));
  return out;
}
const sends = (w: World) => w.log.filter(({ kind }) => kind === "send").length;

describe("what goes strict", () => {
  it("nothing while discovery does not advertise strict updates", async () => {
    const w = await world(cleanup, undefined, { strict: false });
    seed(w, [p("Alpha")]);
    const { d, a } = await opened(w);
    a.type(" one");
    await d.send();
    expect(text(w)).toEqual(["Alpha one"]);
    expect(d.strictCounts().strict).toBe(0);
    expect(w.server.strictChecks).toEqual([]);
  });

  it("every editor request once it is advertised", async () => {
    const w = await world(cleanup, undefined, { strict: true });
    seed(w, [p("Alpha")]);
    const { d, a } = await opened(w);
    a.type(" one");
    await d.send();
    a.type(" two");
    await d.send();
    expect(text(w)).toEqual(["Alpha one two"]);
    expect(d.strictCounts()).toMatchObject({ strict: 2, refusals: 0 });
    expect(w.server.strictChecks.map(({ refused }) => refused)).toEqual([undefined, undefined]);
  });

  it("a server that refuses the field as invalid_input: discovery is read again and the same rows go plain at once, until a relaunch", async () => {
    const w = await world(cleanup, undefined, { strict: true });
    w.server.strictUpdates = false;
    seed(w, [p("Alpha")]);
    const { d, a } = await opened(w);
    a.type(" one");
    await d.send();
    expect(text(w)).toEqual(["Alpha one"]);
    expect(d.strictCounts()).toMatchObject({ strict: 1, discovery: 1 });
    expect(d.discoveryReads()).toBe(1);
    expect(sends(w)).toBe(2);
    a.type(" two");
    await d.send();
    expect(d.strictCounts()).toMatchObject({ strict: 1, discovery: 1 });
    // A relaunch attaches a new sender, which asks again (discovery may advertise strict by then).
    a.close();
    d.kill();
    w.server.strictUpdates = true;
    const again = await w.launch({ strict: true });
    await again.download();
    const b = again.open();
    await again.settle();
    b.type(" three");
    await again.send();
    expect(text(w)).toEqual(["Alpha one two three"]);
    expect(again.strictCounts()).toMatchObject({ strict: 1, discovery: 0 });
  });

  it("invalid_document_update on a strict request: the same rows go once without strict, and are taken", async () => {
    const w = await world(cleanup, undefined, { strict: true });
    seed(w, [p("Alpha")]);
    const { d, a } = await opened(w);
    w.server.strictFails = true;
    a.type(" one");
    await d.send();
    expect(text(w)).toEqual(["Alpha one"]);
    expect(d.strictCounts()).toMatchObject({ strict: 1, fallbacks: { invalid: 1 } });
    expect(await d.rows()).toEqual([]);
    // The next batch is strict again.
    w.server.strictFails = false;
    a.type(" two");
    await d.send();
    expect(d.strictCounts()).toMatchObject({ strict: 2 });
  });
});

describe("the round after a refusal", () => {
  it("own typing in a paragraph the browser joined away: the read and the tracker's follow name it, the same rows go again first", async () => {
    const w = await world(cleanup, undefined, { strict: true });
    seed(w, [p("Alpha line"), p("Beta line")]);
    const { d, a } = await opened(w);
    d.setOnline(() => false);
    a.type(" ipad");
    await d.settle();
    browser(w).join(1);
    const typed = await d.rows();
    d.setOnline(() => true);
    await d.send();
    await d.settle();
    expect(text(w)).toEqual(["Alpha lineBeta line ipad"]);
    expect(a.text()).toEqual(text(w));
    expect(d.strictCounts()).toMatchObject({ refusals: 1, rounds: 1, named: 0, recovered: 0 });
    expect(Object.values(d.strictCounts().fallbacks).every((count) => count === 0)).toBe(true);
    // The refused rows went again under the same IDs and bytes, ahead of the repair.
    const [refused, taken] = w.server.strictChecks;
    expect(refused!.refused?.reason).toBe("arrives_deleted");
    expect(taken!.ids.slice(0, refused!.ids.length)).toEqual(refused!.ids);
    expect(taken!.ids.slice(0, typed.length)).toEqual(typed.map(({ operationId }) => operationId));
    expect(await d.recovered()).toBeUndefined();
  });

  it("an item typed into a list the browser deleted becomes recovery text, named, once; the page is the browser's", async () => {
    const w = await world(cleanup, undefined, { strict: true });
    seed(w, [p("Intro"), ul(li("one"), li("two"))]);
    const { d, a } = await opened(w);
    d.setOnline(() => false);
    a.enter();
    a.type("three");
    await d.settle();
    browser(w).remove(1);
    d.setOnline(() => true);
    await d.send();
    await d.settle();
    expect(blocks(w.server.doc("p"))).toEqual(["Intro"]);
    expect(await d.recovered()).toBe("three");
    expect(d.strictCounts()).toMatchObject({ refusals: 1, rounds: 1, named: 1, recovered: 1 });
    expect(await d.rows()).toEqual([]);
    // Each character once, after a relaunch too.
    a.close();
    d.kill();
    const again = await w.launch({ strict: true });
    expect(await again.recovered()).toBe("three");
    expect(await again.rows()).toEqual([]);
  });

  it("decided: the iPad deleting a paragraph the browser typed into, with no move, is delete wins through the fallback", async () => {
    const w = await world(cleanup, undefined, { strict: true });
    seed(w, [p("Alpha"), p("Beta"), p("Gamma")]);
    const { d, a } = await opened(w);
    d.setOnline(() => false);
    // Delete the text "Beta", then Backspace at the start of the empty paragraph: it goes, and nothing moves.
    expect(a.remove(1, 0, 4).status).toBe("applied");
    expect(a.edit(join(a)).status).toBe("applied");
    expect(a.text()).toEqual(["Alpha", "Gamma"]);
    await d.settle();
    browser(w).extend(1, " web");
    d.setOnline(() => true);
    await d.send();
    await d.settle();
    expect(text(w)).toEqual(["Alpha", "Gamma"]);
    expect(d.strictCounts()).toMatchObject({ refusals: 1, rounds: 1, fallbacks: { unaccounted: 1 } });
    expect(w.server.strictChecks[0]!.refused?.reason).toBe("deletes_unnamed");
    expect(await d.recovered()).toBeUndefined();
  });
});

/**
 * The list case of "the round after a refusal": the iPad adds an item "three" to a list while offline, and the browser
 * deletes the list. `before` is the server's state before the browser's delete.
 */
async function listDeleted(w: World, options: { close?: boolean } = {}) {
  seed(w, [p("Intro"), ul(li("one"), li("two"))]);
  const { d, a } = await opened(w);
  d.setOnline(() => false);
  a.enter();
  a.type("three");
  await d.settle();
  const before = w.server.snapshot("p").update;
  browser(w).remove(1);
  if (options.close) a.close();
  d.setOnline(() => true);
  return { d, a, before };
}
/** The list case's end state: the page is the browser's, "three" is recovery text once, nothing waits. */
async function listSettled(w: World, d: Launch) {
  expect(blocks(w.server.doc("p"))).toEqual(["Intro"]);
  expect(await d.recovered()).toBe("three");
  expect(await d.rows()).toEqual([]);
  const ids = w.server.accepted.map(({ id }) => id);
  expect(new Set(ids).size).toBe(ids.length);
}
const hides = (updates: readonly { id: string }[]) => apiError(409, { error: "document_update_hides_content", id: updates[0]!.id, reason: "arrives_deleted" });

describe("the read before a send", () => {
  const reads = (w: World) => w.reads.filter(({ kind }) => kind === "moves").length;
  const split = (a: TestPane, block: number, offset: number) => a.edit({ type: "split", at: { block: a.view!.blocks[block]!.ref, offset } });

  for (const strict of [false, true]) {
    it(`Enter inside own typing the server does not hold yet: ${strict ? "no read when strict" : "a read without strict"}`, async () => {
      const w = await world(cleanup, undefined, { strict });
      seed(w, [p("Alpha")]);
      const { d, a } = await opened(w);
      a.type(" typed tail");
      expect(split(a, 0, 11).status).toBe("applied");
      await d.send();
      expect(text(w)).toEqual(["Alpha typed", " tail"]);
      expect(reads(w)).toBe(strict ? 0 : 1);
    });

    it(`Enter in the middle of a paragraph the server holds: a read${strict ? ", strict too" : ""}`, async () => {
      const w = await world(cleanup, undefined, { strict });
      seed(w, [p("Alpha line")]);
      const { d, a } = await opened(w);
      expect(split(a, 0, 5).status).toBe("applied");
      await d.send();
      expect(text(w)).toEqual(["Alpha", " line"]);
      expect(reads(w)).toBe(1);
    });
  }
});

describe("the round, with the editor open or closed", () => {
  it("text recovered this way leaves the open page and reaches the recovery list at once: the drafts' subscription fires", async () => {
    const w = await world(cleanup, undefined, { strict: true });
    const { d, a } = await listDeleted(w);
    let changes = 0;
    const stop = d.drafts.subscribe("p", () => changes++);
    cleanup.push(async () => stop());
    expect(await d.drafts.read("p")).toBeUndefined();
    await d.send();
    await d.settle();
    expect(changes).toBeGreaterThan(0);
    // What the screen above the editor reads on that change, with the pane still open.
    expect(await d.drafts.read("p")).toEqual({ text: "three", issue: "dependencies", recovered: true });
    expect(a.text()).toEqual(["Intro"]);
    await listSettled(w, d);
  });

  it("the same with the editor closed: the round runs on the replica alone", async () => {
    const w = await world(cleanup, undefined, { strict: true });
    const { d } = await listDeleted(w, { close: true });
    await d.send();
    await d.settle();
    expect(d.strictCounts()).toMatchObject({ refusals: 1, rounds: 1, named: 1, recovered: 1 });
    await listSettled(w, d);
  });
});

describe("faults around the round", () => {
  it("a lost reply to the resend: the same IDs go again later and nothing is doubled", async () => {
    const w = await world(cleanup, undefined, { strict: true });
    const { d } = await listDeleted(w);
    let n = 0;
    w.fault.send = () => (++n === 2 ? "lose" : undefined);
    await d.send();
    await w.time.advance(60_000);
    await d.send();
    await d.settle();
    await listSettled(w, d);
    expect(d.strictCounts()).toMatchObject({ refusals: 1, rounds: 1, named: 1 });
  });

  it("killed during the round's read: the next launch runs the round again", async () => {
    const w = await world(cleanup, undefined, { strict: true });
    const { d } = await listDeleted(w);
    w.fault.senderSnapshot = () => {
      w.fault.senderSnapshot = undefined;
      d.kill();
      return refuse(500, "internal");
    };
    await d.send().catch(() => undefined);
    expect(await d.recovered()).toBeUndefined();
    const again = await w.launch({ strict: true });
    await again.send();
    await again.settle();
    await listSettled(w, again);
    expect(again.strictCounts()).toMatchObject({ refusals: 1, rounds: 1, named: 1, recovered: 1 });
  });

  it("killed after the naming row was written, before the resend: the next launch sends it strict and it is taken", async () => {
    const w = await world(cleanup, undefined, { strict: true });
    const { d } = await listDeleted(w);
    let n = 0;
    w.fault.send = () => {
      if (++n !== 2) return undefined;
      d.kill();
      return refuse(500, "internal");
    };
    await d.send().catch(() => undefined);
    expect(await d.recovered()).toBe("three");
    w.fault.send = undefined;
    const again = await w.launch({ strict: true });
    await again.send();
    await again.settle();
    await listSettled(w, again);
    expect(again.strictCounts()).toMatchObject({ strict: 1, refusals: 0, rounds: 0 });
  });

  it("killed after the resend reached the server: the next launch's resend is a replay, nothing doubled", async () => {
    const w = await world(cleanup, undefined, { strict: true });
    const { d } = await listDeleted(w);
    let n = 0;
    w.fault.send = () => {
      if (++n !== 2) return undefined;
      d.kill();
      return "lose";
    };
    await d.send().catch(() => undefined);
    const accepted = w.server.accepted.length;
    w.fault.send = undefined;
    const again = await w.launch({ strict: true });
    await again.send();
    await again.settle();
    await listSettled(w, again);
    expect(w.server.accepted).toHaveLength(accepted);
  });

  it("access ends during the round's read: the typing becomes recovery text once, as without strict", async () => {
    const w = await world(cleanup, undefined, { strict: true });
    const { d, a } = await listDeleted(w);
    w.fault.senderSnapshot = () => {
      w.fault.senderSnapshot = undefined;
      w.server.access.set("p", "hidden");
      return undefined;
    };
    await d.send().catch(() => undefined);
    a.close();
    await d.publish({ frames: [] });
    await d.settle();
    await d.send();
    expect(await d.recovered()).toBe("three");
    expect(await d.rows()).toEqual([]);
  });

  /** The page's unsent rows as stored, whatever may read them. */
  const raw = (d: Launch) =>
    d.replica.read(
      `SELECT u.operation_id, hex(u.bytes) AS bytes, e.typed FROM document_updates u JOIN document_edits e USING (page_id, operation_id)
       WHERE u.page_id = 'p' AND u.origin = 'local' AND u.acknowledged = 0 ORDER BY u.sequence`,
    );

  it.each(["open", "closed"] as const)("access to a team page ends at the round's read, the editor %s: its rows are locked with all their typing", async (editor) => {
    const w = await world(cleanup, undefined, { strict: true, team: true });
    const { d } = await listDeleted(w, { close: editor === "closed" });
    // The sender merges the unsent rows before it sends them, so what must stay is what they are at the round's read.
    let before: unknown;
    const read = d.sendContext.wire.snapshot!;
    d.sendContext.wire.snapshot = async (...args) => {
      before = await raw(d);
      return read(...args);
    };
    w.fault.senderSnapshot = () => apiError(404, { error: "not_found" });
    await d.send();
    expect(before).toEqual([expect.objectContaining({ typed: "\nthree" })]);
    await d.settle();
    expect(await d.replica.read("SELECT page_id FROM document_edit_holds")).toEqual([{ page_id: "p" }]);
    expect(await raw(d)).toEqual(before);
    expect(await d.replica.read("SELECT 1 FROM sync_detached_updates")).toEqual([]);
    expect(await d.recovered()).toBeUndefined();
    expect(d.strictCounts()).toMatchObject({ refusals: 1, rounds: 1, named: 0, recovered: 0 });
    // Nothing of it goes again, strict or plain.
    const requests = sends(w);
    w.fault.senderSnapshot = undefined;
    await w.time.advance(120_000);
    await d.send();
    expect(sends(w)).toBe(requests);
    expect(await raw(d)).toEqual(before);
  });

  it("access to a team page ends while the round's answer is on its way: the answer is dropped and nothing is moved", async () => {
    const w = await world(cleanup, undefined, { strict: true, team: true });
    const { d } = await listDeleted(w, { close: true });
    let before: unknown;
    const read = d.sendContext.wire.snapshot!;
    d.sendContext.wire.snapshot = async (...args) => {
      before = await raw(d);
      const answer = await read(...args);
      await d.publish({ frames: [] });
      return answer;
    };
    await d.send();
    await d.settle();
    expect(await d.replica.read("SELECT page_id FROM document_edit_holds")).toEqual([{ page_id: "p" }]);
    expect(before).toEqual([expect.objectContaining({ typed: "\nthree" })]);
    expect(await raw(d)).toEqual(before);
    expect(await d.replica.read("SELECT 1 FROM sync_detached_updates")).toEqual([]);
    expect(d.strictCounts()).toMatchObject({ rounds: 1, named: 0, recovered: 0 });
  });

  it("access ends after the naming row was written: the recovery text holds the typing once", async () => {
    const w = await world(cleanup, undefined, { strict: true });
    const { d, a } = await listDeleted(w);
    let n = 0;
    w.fault.send = () => {
      if (++n === 2) w.server.access.set("p", "hidden");
      return undefined;
    };
    await d.send().catch(() => undefined);
    a.close();
    await d.publish({ frames: [] });
    await d.settle();
    await d.send();
    expect(await d.recovered()).toBe("three");
    expect(await d.rows()).toEqual([]);
  });

  it("refused three times in a row: the rows go without strict, in six requests", async () => {
    const w = await world(cleanup, undefined, { strict: true });
    seed(w, [p("Alpha")]);
    const { d, a } = await opened(w);
    w.fault.send = (_pageId, updates, strict) => (strict ? hides(updates) : undefined);
    a.type(" one");
    await d.send();
    await d.settle();
    expect(text(w)).toEqual(["Alpha one"]);
    expect(d.strictCounts()).toMatchObject({ strict: 3, refusals: 3, rounds: 2, fallbacks: { refusals: 1 } });
    const requests = w.log.filter(({ kind }) => kind === "send").length + w.reads.filter(({ kind }) => kind === "sender").length;
    // Three strict sends, the two rounds' reads and the plain send.
    expect(requests).toBe(6);
    expect(await d.rows()).toEqual([]);
  });

  it("a restore of the server from a backup during the round: the rows are placed on the new base, the typing stays recovery text", async () => {
    const w = await world(cleanup, undefined, { strict: true });
    const { d, before } = await listDeleted(w);
    let n = 0;
    w.fault.send = () => {
      if (++n === 2) w.server.restoreGeneration("restored", new Map([["p", before]]));
      return undefined;
    };
    await d.send().catch(() => undefined);
    w.fault.send = undefined;
    await d.publish({ generation: "restored" });
    await d.download();
    await d.settle();
    for (let i = 0; i < 3; i++) {
      await d.send();
      await w.time.advance(60_000);
      await d.settle();
    }
    expect(await d.rows()).toEqual([]);
    expect(await d.recovered()).toBe("three");
    // The backup holds the list: the browser's delete is gone with the restore, the item the naming row hid with it.
    expect(blocks(w.server.doc("p"))).toEqual(["Intro", "one", "two"]);
  });
});

/**
 * Risk 1 of the design, which this change leaves (the README, "Not yet supported"): a naming row is worked out against
 * the old restore generation's server state, then placed on the new one. When the restore brings back the source of a
 * copy the naming row names, the iPad's move deletes the source again and the naming row deletes the copy: the text is
 * nowhere. Settle rows have the same fault today. The cure is a marker that drops such rows across a restore.
 */
describe("repair rows across a restore that brings the source back", () => {
  it.fails("FAULT: a copy the naming row named keeps its text when a restore brings its source back", async () => {
    const w = await world(cleanup, undefined, { strict: true });
    seed(w, [p("Alpha"), p("Beta"), p("Gamma")]);
    const { d, a } = await opened(w);
    const backup = w.server.snapshot("p").update;
    d.setOnline(() => false);
    // Backspace at the start of "Beta" joins it into "Alpha": the iPad copies "Beta" and deletes its source.
    expect(a.edit(join(a)).status).toBe("applied");
    await d.settle();
    // The browser deletes "Alpha" and "Beta": the copy arrives deleted, its source already gone. Delete wins: named.
    const web = browser(w);
    web.remove(0);
    web.remove(0);
    let n = 0;
    w.fault.send = () => {
      if (++n === 2) w.server.restoreGeneration("restored", new Map([["p", backup]]));
      return undefined;
    };
    d.setOnline(() => true);
    await d.send().catch(() => undefined);
    expect(d.strictCounts()).toMatchObject({ refusals: 1, named: 1 });
    w.fault.send = undefined;
    await d.publish({ generation: "restored" });
    await d.download();
    await d.settle();
    for (let i = 0; i < 3; i++) {
      await d.send();
      await w.time.advance(60_000);
      await d.settle();
    }
    expect(await d.rows()).toEqual([]);
    // The backup has "Alpha" and "Beta": the iPad's join should leave "AlphaBeta". The move and the naming row leave "Alpha".
    expect(text(w)).toEqual(["AlphaBeta", "Gamma"]);
  });

  it.fails("FAULT: a copy the tracker's settle row deleted keeps its text when a restore brings its source back", async () => {
    const w = await world(cleanup, undefined, { strict: true });
    seed(w, [p("Alpha"), p("Beta"), p("Gamma")]);
    const { d, a } = await opened(w);
    const backup = w.server.snapshot("p").update;
    d.setOnline(() => false);
    expect(a.edit(join(a)).status).toBe("applied");
    await d.settle();
    // The browser deletes "Beta", the source of the iPad's copy: the read before the send settles the copy (delete wins),
    // and the batch names it, so the server takes it at once.
    browser(w).remove(1);
    let n = 0;
    w.fault.send = () => {
      if (++n === 1) w.server.restoreGeneration("restored", new Map([["p", backup]]));
      return undefined;
    };
    d.setOnline(() => true);
    await d.send().catch(() => undefined);
    expect(a.text()).toEqual(["Alpha", "Gamma"]);
    w.fault.send = undefined;
    await d.publish({ generation: "restored" });
    await d.download();
    await d.settle();
    for (let i = 0; i < 3; i++) {
      await d.send();
      await w.time.advance(60_000);
      await d.settle();
    }
    expect(await d.rows()).toEqual([]);
    expect(d.strictCounts().refusals).toBe(0);
    // The backup has "Beta": the iPad's join should leave "AlphaBeta". The move and the settle row leave "Alpha".
    expect(text(w)).toEqual(["AlphaBeta", "Gamma"]);
  });

  it("the tracker's rescue of typing in a paragraph the browser joined away keeps the typing across a restore that brings the paragraph back", async () => {
    const w = await world(cleanup, undefined, { strict: true });
    seed(w, [p("Alpha line"), p("Beta line")]);
    const { d, a } = await opened(w);
    const backup = w.server.snapshot("p").update;
    d.setOnline(() => false);
    a.type(" ipad");
    await d.settle();
    // The browser joins "Beta line" into "Alpha line": the round's repair copies " ipad" into the browser's paragraph and
    // settles the source, the typing in the paragraph the join deleted.
    browser(w).join(1);
    let n = 0;
    w.fault.send = () => {
      if (++n === 2) w.server.restoreGeneration("restored", new Map([["p", backup]]));
      return undefined;
    };
    d.setOnline(() => true);
    await d.send().catch(() => undefined);
    expect(d.strictCounts()).toMatchObject({ refusals: 1, rounds: 1 });
    w.fault.send = undefined;
    await d.publish({ generation: "restored" });
    await d.download();
    await d.settle();
    for (let i = 0; i < 3; i++) {
      await d.send();
      await w.time.advance(60_000);
      await d.settle();
    }
    expect(await d.rows()).toEqual([]);
    // The backup has "Beta line" as its own paragraph again, without the browser's copy: the typing belongs there.
    expect(text(w)).toEqual(["Alpha line", "Beta line ipad"]);
  });
});

describe("strict mode off after invalid_input", () => {
  it("stays off until the sender is attached again, though discovery read again still advertises strict updates", async () => {
    const w = await world(cleanup, undefined, { strict: true });
    w.server.strictUpdates = false;
    seed(w, [p("Alpha")]);
    const { d, a } = await opened(w, { staleDiscovery: true });
    a.type(" one");
    await d.send();
    a.type(" two");
    await d.send();
    a.type(" three");
    await d.send();
    expect(text(w)).toEqual(["Alpha one two three"]);
    // One strict request, refused; discovery read once; every later request plain at once.
    expect(d.strictCounts()).toMatchObject({ strict: 1, discovery: 1 });
    expect(sends(w)).toBe(4);
    a.close();
    d.kill();
    w.server.strictUpdates = true;
    const again = await w.launch({ strict: true, staleDiscovery: true });
    await again.download();
    const b = again.open();
    await again.settle();
    b.type(" four");
    await again.send();
    expect(text(w)).toEqual(["Alpha one two three four"]);
    expect(again.strictCounts()).toMatchObject({ strict: 1, discovery: 0 });
  });
});

describe("limits of a strict request", () => {
  it("a page whose refused strict requests would pass 12 write units falls back (units): a 2.3 MB page at its second refusal", async () => {
    const w = await world(cleanup, undefined, { strict: true });
    // Five write units a request: the first refusal leaves room for a round (5 + 5), the second does not (10 + 5).
    seedBulk(w, [p("Alpha")], 2_300_000);
    const { d, a } = await opened(w);
    w.fault.send = (_pageId, updates, strict) => (strict ? hides(updates) : undefined);
    a.type(" one");
    await d.send();
    await d.settle();
    expect(text(w)).toEqual(["Alpha one"]);
    expect(d.strictCounts()).toMatchObject({ strict: 2, refusals: 2, rounds: 1, fallbacks: { units: 1, refusals: 0 } });
    expect(await d.rows()).toEqual([]);
  });

  it("a round whose rows no longer fit one request goes without strict (size): after 413 halved the rows a request carries", async () => {
    const w = await world(cleanup, undefined, { strict: true });
    seed(w, [p("Alpha")]);
    const { d, a } = await opened(w);
    let n = 0;
    w.fault.send = (_pageId, updates, strict) => {
      n++;
      // The first row leaves in a request that fails, so the row typed next is not merged with it.
      if (n === 1) return refuse(500, "internal");
      // Both rows together are too large: one row a request from now on.
      if (n === 2) return refuse(413, "payload_too_large");
      // The first row alone is refused: the round plans for both rows, which no longer fit one request.
      if (n === 3 && strict) return hides(updates);
      return undefined;
    };
    a.type(" one");
    await d.send();
    a.type(" two", 0);
    await d.settle();
    await w.time.advance(60_000);
    await d.send();
    await d.settle();
    expect(text(w)).toEqual(["Alpha one two"]);
    expect(d.strictCounts()).toMatchObject({ refusals: 1, rounds: 1, fallbacks: { size: 1, refusals: 0 } });
    expect(await d.rows()).toEqual([]);
  });

  it("refusals count in a row: a refused batch that was then taken starts the count again", async () => {
    const w = await world(cleanup, undefined, { strict: true });
    seed(w, [p("Alpha")]);
    const { d, a } = await opened(w);
    // Every other strict request is refused: each batch is refused once, then taken after its round.
    let n = 0;
    w.fault.send = (_pageId, updates, strict) => (strict && ++n % 2 === 1 ? hides(updates) : undefined);
    for (const word of [" one", " two", " three"]) {
      a.type(word);
      await d.send();
      await d.settle();
    }
    expect(text(w)).toEqual(["Alpha one two three"]);
    expect(d.strictCounts()).toMatchObject({ strict: 6, refusals: 3, rounds: 3, fallbacks: { refusals: 0 } });
  });

  it("a plain request carries no strict field at all, byte for byte as before strict updates; a strict one carries it", async () => {
    const bodies: unknown[] = [];
    const incarnation = "c".repeat(32);
    const connection = {
      pinAccount: async () => ({
        request: async (_path: string, init: { body: { updates: { id: string }[] } }) => {
          bodies.push(init.body);
          return { notModified: false, data: { incarnation, outcomes: init.body.updates.map(({ id }) => ({ id, revision: "a".repeat(64), outcome: "applied" })) } };
        },
      }),
    };
    const wire = documentUpdateWire(connection as never, {} as never);
    const updates = [{ id: "0190a0a0-0000-7000-8000-000000000001", update: "AAA" }];
    await wire.send("p", incarnation, updates, async () => undefined);
    await wire.send("p", incarnation, updates, async () => undefined, false);
    await wire.send("p", incarnation, updates, async () => undefined, true);
    expect(bodies.map((body) => JSON.stringify(body))).toEqual([
      JSON.stringify({ id: "p", incarnation, updates }),
      JSON.stringify({ id: "p", incarnation, updates }),
      JSON.stringify({ id: "p", incarnation, strict: true, updates }),
    ]);
  });
});

describe("a strict request that goes plain without a round reads first, as a plain request does", () => {
  /** Typing, then Enter inside it, while offline; the browser joins that paragraph into the one before. */
  async function enterInJoined(w: World) {
    const { d, a } = await opened(w);
    d.setOnline(() => false);
    expect(a.type(" ipad words", 1).status).toBe("applied");
    expect(a.edit({ type: "split", at: { block: a.view!.blocks[1]!.ref, offset: 14 } }).status).toBe("applied");
    await d.settle();
    browser(w).join(1);
    d.setOnline(() => true);
    return d;
  }

  for (const route of ["without strict", "invalid_document_update", "invalid_input", "units, at the first refusal"] as const) {
    it(`${route}: the typing the Enter moved follows the browser's copy`, async () => {
      const w = await world(cleanup, undefined, { strict: route !== "without strict" });
      // Eight write units a request: the first refusal already falls back as units.
      if (route === "units, at the first refusal") seedBulk(w, [p("Alpha line"), p("Beta line")], 3_700_000);
      else seed(w, [p("Alpha line"), p("Beta line")]);
      const d = await enterInJoined(w);
      if (route === "invalid_document_update") w.server.strictFails = true;
      if (route === "invalid_input") w.server.strictUpdates = false;
      await d.send();
      await d.settle();
      expect(text(w)).toEqual(["Alpha lineBeta line ipad", " words"]);
      expect(await d.rows()).toEqual([]);
      const counts = d.strictCounts();
      // The repair row the plain read journals goes strict after them, and the server refuses it the same way.
      if (route === "invalid_document_update") expect(counts).toMatchObject({ rounds: 0, fallbacks: { invalid: 2 } });
      if (route === "invalid_input") expect(counts).toMatchObject({ rounds: 0, discovery: 1 });
      if (route === "units, at the first refusal") expect(counts).toMatchObject({ refusals: 1, rounds: 0, fallbacks: { units: 1 } });
    });
  }
});

describe("typing whose place is gone, recovered as typed", () => {
  for (const typo of [false, true]) {
    it(`${typo ? '"thrx", Backspace, "ee"' : '"three"'} in a list the browser deletes: "three" becomes recovery text, once`, async () => {
      const w = await world(cleanup, undefined, { strict: true });
      seed(w, [p("Intro"), ul(li("one"), li("two"))]);
      const { d, a } = await opened(w);
      d.setOnline(() => false);
      a.enter();
      if (typo) {
        a.type("thrx");
        const last = a.text().length - 1;
        expect(a.remove(last, 3, 4).status).toBe("applied");
        a.type("ee");
      } else a.type("three");
      await d.settle();
      expect(a.text().at(-1)).toBe("three");
      browser(w).remove(1);
      d.setOnline(() => true);
      await d.send();
      await d.settle();
      expect(blocks(w.server.doc("p"))).toEqual(["Intro"]);
      expect(await d.recovered()).toBe("three");
      expect(d.strictCounts()).toMatchObject({ refusals: 1, rounds: 1, named: 1, recovered: 1 });
      expect(await d.rows()).toEqual([]);
    });
  }

  for (const strict of [false, true]) {
    it(`own typing cut out of an item the browser deletes and pasted into a paragraph that stays: the text once${strict ? ", strict" : ""}`, async () => {
      const w = await world(cleanup, undefined, { strict });
      seed(w, [p("Intro"), ul(li("one"), li("two"))]);
      const { d, a } = await opened(w);
      d.setOnline(() => false);
      a.enter();
      a.type("hello world");
      const last = a.text().length - 1;
      expect(a.remove(last, 5, 11).status).toBe("applied");
      const at = { block: a.view!.blocks[0]!.ref, offset: 5 };
      expect(a.edit({ type: "paste", range: { from: at, to: at }, text: " world" }).status).toBe("applied");
      await d.settle();
      expect(a.text()).toEqual(["Intro world", "one", "two", "hello"]);
      browser(w).remove(1);
      d.setOnline(() => true);
      await d.send();
      await d.settle();
      expect(blocks(w.server.doc("p"))).toEqual(["Intro world"]);
      const recovered = (await d.recovered()) ?? "";
      const all = `${blocks(w.server.doc("p")).join("\n")}\n${recovered}`;
      expect(all.split("world").length - 1).toBe(1);
      expect(all.split("hello").length - 1).toBe(strict ? 1 : 0);
      if (strict) expect(recovered).toBe("hello");
    });
  }
});

describe("typing out of order at one place, in a paragraph the browser deletes: once, as the page showed it", () => {
  /** " one" at the end of "Beta" and " two" before it, not sent, and the browser deleting the paragraph. */
  async function typedApart(w: World, more?: (a: TestPane) => void) {
    seed(w, [p("Alpha"), p("Beta")]);
    const { d, a } = await opened(w);
    d.setOnline(() => false);
    expect(a.insert(1, 4, " one").status).toBe("applied");
    expect(a.insert(1, 4, " two").status).toBe("applied");
    more?.(a);
    await d.settle();
    browser(w).remove(1);
    d.setOnline(() => true);
    return { d, a };
  }
  /** Recovered once, with nothing on the page, nothing left to send and nothing unaccounted. */
  async function recovered(w: World, d: Launch, value: string) {
    expect(text(w)).toEqual(["Alpha"]);
    expect(await d.recovered()).toBe(value);
    expect(await d.rows()).toEqual([]);
    expect(d.strictCounts().fallbacks.unaccounted).toBe(0);
  }

  it("with the editor open: the batch stays strict, and the open page no longer shows it", async () => {
    const w = await world(cleanup, undefined, { strict: true });
    const { d, a } = await typedApart(w);
    expect(a.text()).toEqual(["Alpha", "Beta two one"]);
    await d.send();
    await d.settle();
    await recovered(w, d, " two one");
    expect(a.text()).toEqual(["Alpha"]);
    expect(d.strictCounts()).toMatchObject({ strict: 2, refusals: 1, rounds: 1, named: 1, recovered: 1 });
    expect(Object.values(d.strictCounts().fallbacks)).toEqual([0, 0, 0, 0, 0, 0, 0]);
  });

  it("with a letter corrected in between", async () => {
    const w = await world(cleanup, undefined, { strict: true });
    const { d } = await typedApart(w, (a) => {
      expect(a.insert(1, 6, "x").status).toBe("applied");
      expect(a.remove(1, 6, 7).status).toBe("applied");
      expect(a.insert(1, 8, " three").status).toBe("applied");
    });
    await d.send();
    await d.settle();
    await recovered(w, d, " two three one");
  });

  it("a paste between the two words", async () => {
    const w = await world(cleanup, undefined, { strict: true });
    const { d } = await typedApart(w, (a) => {
      const at = { block: a.view!.blocks[1]!.ref, offset: 8 };
      expect(a.edit({ type: "paste", range: { from: at, to: at }, text: " pasted" }).status).toBe("applied");
    });
    await d.send();
    await d.settle();
    await recovered(w, d, " two pasted one");
  });

  it("a paste of two lines between them, whose second line takes the end of the paragraph along: once, on the page", async () => {
    const w = await world(cleanup, undefined, { strict: true });
    const { d } = await typedApart(w, (a) => {
      const at = { block: a.view!.blocks[1]!.ref, offset: 8 };
      expect(a.edit({ type: "paste", range: { from: at, to: at }, text: " pasted\nline" }).status).toBe("applied");
      expect(a.text()).toEqual(["Alpha", "Beta two pasted", "line one"]);
    });
    await d.send();
    await d.settle();
    // The tracker's repair moves the typing beside the text the paste moved on, before the plan has to name anything.
    expect(text(w)).toEqual(["Alpha", "line two pasted one"]);
    expect(await d.recovered()).toBeUndefined();
  });

  it("typed across a relaunch, the round run by the later launch on the rebuilt page", async () => {
    const w = await world(cleanup, undefined, { strict: true });
    const { d } = await typedApart(w);
    d.kill();
    const again = await w.launch({ online: () => false });
    const b = again.open();
    await again.settle();
    expect(b.text()).toEqual(["Alpha", "Beta two one"]);
    expect(b.insert(1, 6, "XX").status).toBe("applied");
    expect(b.insert(1, 4, "Y").status).toBe("applied");
    await again.settle();
    again.setOnline(() => true);
    await again.send();
    await again.settle();
    await recovered(w, again, "Y tXXwo one");
  });

  it("with the editor closed since a relaunch: the round runs on the replica alone", async () => {
    const w = await world(cleanup, undefined, { strict: true });
    const { d } = await typedApart(w);
    d.kill();
    const again = await w.launch();
    await again.send();
    await again.settle();
    await recovered(w, again, " two one");
  });

  it("a lost reply to the resend: the same rows again, nothing doubled", async () => {
    const w = await world(cleanup, undefined, { strict: true });
    const { d } = await typedApart(w);
    let n = 0;
    w.fault.send = () => (++n === 2 ? "lose" : undefined);
    await d.send();
    await w.time.advance(60_000);
    await d.send();
    await d.settle();
    expect(n).toBeGreaterThan(2);
    await recovered(w, d, " two one");
  });

  it("killed after the round's write, before the resend: the next launch sends it strict, and it is there once", async () => {
    const w = await world(cleanup, undefined, { strict: true });
    const { d } = await typedApart(w);
    let n = 0;
    w.fault.send = () => {
      if (++n !== 2) return undefined;
      d.kill();
      return refuse(500, "internal");
    };
    await d.send().catch(() => undefined);
    w.fault.send = undefined;
    const again = await w.launch();
    await again.send();
    await again.settle();
    await recovered(w, again, " two one");
  });

  it("typing before it while the round reads is recovered with it", async () => {
    const w = await world(cleanup, undefined, { strict: true });
    const { d, a } = await typedApart(w);
    w.fault.senderSnapshot = () => {
      w.fault.senderSnapshot = undefined;
      expect(a.insert(1, 6, "XX").status).toBe("applied");
      expect(a.insert(1, 4, " three").status).toBe("applied");
      return undefined;
    };
    await d.send();
    await d.settle();
    await recovered(w, d, " three tXXwo one");
  });

  it("access ends after the round: the recovery text still holds it once, and the letters of the typing that stayed once", async () => {
    const w = await world(cleanup, undefined, { strict: true });
    const { d } = await typedApart(w, (a) => expect(a.insert(0, 5, " one").status).toBe("applied"));
    let n = 0;
    w.fault.send = () => (++n >= 2 ? refuse(500, "internal") : undefined);
    await d.send();
    await d.publish({ frames: [] });
    await d.settle();
    expect(((await d.recovered()) ?? "").split("\n")).toEqual([" two one", " one"]);
  });
});

describe("the read before a send, after a lost reply", () => {
  for (const strict of [false, true]) {
    it(`Enter inside own text whose reply was lost, the browser joins the paragraph: the text once${strict ? ", strict" : ""}`, async () => {
      const w = await world(cleanup, undefined, { strict });
      seed(w, [p("Before line"), p("Alpha line words")]);
      const { d, a } = await opened(w);
      expect(a.type(" qzxsent", 1).status).toBe("applied");
      await d.settle();
      // The server takes the typing, and the reply is lost; the retries fail.
      let lost = false;
      w.fault.send = () => {
        if (lost) return refuse(500, "internal");
        lost = true;
        return "lose";
      };
      await d.send();
      await d.settle();
      expect(text(w)[1]).toBe("Alpha line words qzxsent");
      expect(a.edit({ type: "split", at: { block: a.view!.blocks[1]!.ref, offset: 20 } }).status).toBe("applied");
      await d.settle();
      expect(a.text()).toEqual(["Before line", "Alpha line words qzx", "sent"]);
      browser(w).join(1);
      w.fault.send = undefined;
      await w.time.advance(60_000);
      await d.send();
      await d.settle();
      const all = text(w).join("\n");
      expect(all.split("sent").length - 1).toBe(1);
      expect(all.split("qzx").length - 1).toBe(1);
      expect(await d.rows()).toEqual([]);
      // The row sent before and never acknowledged calls for the read a plain request makes.
      expect(w.reads.filter(({ kind }) => kind === "moves").length).toBeGreaterThan(0);
    });
  }
});

describe("the read before a send, with the editor closed", () => {
  for (const strict of [false, true]) {
    it(`Enter inside own typing the server does not hold yet: ${strict ? "no read when strict" : "a read without strict"}`, async () => {
      const w = await world(cleanup, undefined, { strict });
      seed(w, [p("Alpha")]);
      const { d, a } = await opened(w);
      d.setOnline(() => false);
      a.type(" typed tail");
      expect(a.edit({ type: "split", at: { block: a.view!.blocks[0]!.ref, offset: 11 } }).status).toBe("applied");
      await d.settle();
      a.close();
      await d.settle();
      d.setOnline(() => true);
      await d.send();
      expect(text(w)).toEqual(["Alpha typed", " tail"]);
      expect(w.reads.filter(({ kind }) => kind === "moves").length).toBe(strict ? 0 : 1);
    });
  }
});

describe("rows of server state in a strict batch", () => {
  it("are never named: a list item the server lost, sent back into a list the browser deleted, falls back (unaccounted)", async () => {
    const w = await world(cleanup, undefined, { strict: true });
    seed(w, [p("Intro"), ul(li("one"), li("two"))]);
    const { d, a } = await opened(w);
    const before = w.server.snapshot("p").update;
    // An empty item after "two", which the server takes and then loses: the iPad sends it back as server state.
    a.enter();
    await d.send();
    expect(blocks(w.server.doc("p"))).toEqual(["Intro", "one", "two", ""]);
    // The editor reads it back from the server, so it knows the server held it.
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    w.server.restore("p", before);
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    expect(await d.rows()).toHaveLength(1);
    d.setOnline(() => false);
    browser(w).remove(1);
    d.setOnline(() => true);
    await d.send();
    await d.settle();
    expect(blocks(w.server.doc("p"))).toEqual(["Intro"]);
    expect(d.strictCounts()).toMatchObject({ refusals: 1, rounds: 1, named: 0, fallbacks: { unaccounted: 1 } });
    expect(await d.rows()).toEqual([]);
  });
});

describe("the rows a round or a fallback ends at", () => {
  it("typing journaled while the round reads goes once, after the fallback's rows", async () => {
    const w = await world(cleanup, undefined, { strict: true });
    seed(w, [p("Alpha"), p("Beta"), p("Gamma")]);
    const { d, a } = await opened(w);
    d.setOnline(() => false);
    // The decided case: the iPad deletes a paragraph the browser types into, which no round can account for.
    expect(a.remove(1, 0, 4).status).toBe("applied");
    expect(a.edit(join(a)).status).toBe("applied");
    await d.settle();
    browser(w).extend(1, " web");
    // Two rows typed while the round reads. The round's read is stored as a remote row between them and the rows it
    // planned for, so they merge with each other only.
    w.fault.senderSnapshot = () => {
      w.fault.senderSnapshot = undefined;
      a.type(" t1", 1);
      a.type(" t2", 1);
      return undefined;
    };
    d.setOnline(() => true);
    await d.send();
    await d.settle();
    expect(text(w)).toEqual(["Alpha", "Gamma t1 t2"]);
    expect(d.strictCounts()).toMatchObject({ refusals: 1, rounds: 1, fallbacks: { unaccounted: 1 } });
    expect(await d.rows()).toEqual([]);
  });

  it("keep their IDs when typing after the round's write would merge with them: the naming row reaches the server as written", async () => {
    const w = await world(cleanup, undefined, { strict: true });
    seed(w, [p("Alpha line"), p("Beta line"), ul(li("one"), li("two"))]);
    const { d, a } = await opened(w);
    d.setOnline(() => false);
    // Typing in a paragraph the browser joins away (the round's repair follows it) and an item in a list the browser
    // deletes (the naming row names it): the round writes a repair row, then the naming row, after its read.
    a.type(" ipad", 1);
    a.enter();
    a.type("three");
    await d.settle();
    browser(w).join(1);
    browser(w).remove(1);
    // The link drops while the round reads: the round writes, and the pass stops before the resend.
    w.fault.senderSnapshot = () => {
      w.fault.senderSnapshot = undefined;
      d.setOnline(() => false);
      return undefined;
    };
    d.setOnline(() => true);
    await d.send();
    await d.settle();
    expect(d.strictCounts()).toMatchObject({ refusals: 1, rounds: 1, named: 1, recovered: 1 });
    const written = await d.rows();
    const naming = written.at(-1)!;
    expect(naming).toMatchObject({ typed: "", dispatched: false });
    // Typing after it, of the build the repair row is of: merged with both under a new ID, the round's last row would
    // be gone, and the page would keep its larger strict request size for good.
    a.type(" t2", 0);
    await d.settle();
    d.setOnline(() => true);
    await d.send();
    await d.settle();
    expect(text(w)).toEqual(["Alpha lineBeta line ipad t2"]);
    expect(await d.recovered()).toBe("three");
    const [, taken] = w.server.strictChecks;
    expect(taken!.refused).toBeUndefined();
    expect(taken!.ids).toContain(naming.operationId);
    expect(d.strictCounts()).toMatchObject({ refusals: 1, rounds: 1, named: 1 });
    expect(Object.values(d.strictCounts().fallbacks).every((count) => count === 0)).toBe(true);
    expect(await d.rows()).toEqual([]);
  });

  it("keep their IDs when typing after a fallback's last row would merge with it: the fallback is not skipped", async () => {
    const w = await world(cleanup, undefined, { strict: true });
    seed(w, [p("Alpha line"), p("Beta line"), p("Gamma"), p("Delta"), ul(li("one"), li("two"))]);
    const { d, a } = await opened(w);
    d.setOnline(() => false);
    // Typing the browser's join moves (the round's repair follows it), a paragraph the iPad deletes that the browser
    // types into (unaccounted: the rows fall back through the naming row), and an item typed into a list the browser
    // deletes (named, recovered).
    a.type(" ipad", 1);
    expect(a.remove(2, 0, 5).status).toBe("applied");
    expect(a.edit(join(a, 2)).status).toBe("applied");
    a.enter();
    a.type("three");
    await d.settle();
    browser(w).join(1);
    browser(w).extend(1, " web");
    browser(w).remove(3);
    // The link drops while the round reads: the round writes and falls back, and the pass stops before the plain send.
    w.fault.senderSnapshot = () => {
      w.fault.senderSnapshot = undefined;
      d.setOnline(() => false);
      return undefined;
    };
    d.setOnline(() => true);
    await d.send();
    await d.settle();
    expect(d.strictCounts()).toMatchObject({ refusals: 1, rounds: 1, named: 1, recovered: 1, fallbacks: { unaccounted: 1 } });
    // Typing after the naming row, of the build the repair row is of: merged with both under a new ID, the fallback's
    // last row would be gone, and the rows would go strict again, to a second refusal and a second round.
    a.type(" t2", 0);
    await d.settle();
    d.setOnline(() => true);
    await d.send();
    await d.settle();
    expect(paragraphs(w.server.doc("p"))).toEqual(["Alpha lineBeta line ipad t2", "Delta"]);
    expect(await d.recovered()).toBe("three");
    expect(d.strictCounts()).toMatchObject({ refusals: 1, rounds: 1, named: 1, recovered: 1, fallbacks: { unaccounted: 1 } });
    expect(await d.rows()).toEqual([]);
  });
});

describe("a round whose read the open editor did not take", () => {
  /** Makes the open editor's next `failures` stores of server state fail, as a replica write that fails does. */
  function failStores(d: Launch, failures: number) {
    const session = d.sessions.session("p") as unknown as { storeServerState: (...args: unknown[]) => Promise<boolean> };
    const store = session.storeServerState.bind(session);
    let left = failures;
    session.storeServerState = async (...args: unknown[]) => (left-- > 0 ? false : store(...args));
  }

  it("writes nothing: the rows go strict again, and the next round, which the editor takes, recovers the typing once", async () => {
    const w = await world(cleanup, undefined, { strict: true });
    const { d, a } = await listDeleted(w);
    failStores(d, 1);
    let recoveredAtSecondRefusal: string | undefined = "unread";
    let n = 0;
    w.fault.send = () => {
      if (++n === 2) void d.recovered().then((value) => (recoveredAtSecondRefusal = value));
      return undefined;
    };
    await d.send();
    await d.settle();
    expect(recoveredAtSecondRefusal).toBeUndefined();
    expect(d.strictCounts()).toMatchObject({ refusals: 2, rounds: 2, named: 1, recovered: 1 });
    expect(Object.values(d.strictCounts().fallbacks).every((count) => count === 0)).toBe(true);
    expect(a.text()).toEqual(["Intro"]);
    await listSettled(w, d);
  });

  // The read is applied to the editing document before it is stored (the README, "Storing a read"): a write of it that
  // fails after that writes nothing in this round, and the editor, built again from the replica, takes the next.
  it("writes nothing when the write of its read fails after the read was applied, and the next round, which the rebuilt editor takes, recovers the typing once", async () => {
    const w = await world(cleanup, undefined, { strict: true });
    const { d, a } = await listDeleted(w);
    const journal = d.drafts.journal as unknown as { queueRead: (...args: unknown[]) => Promise<void> };
    const queueRead = journal.queueRead.bind(journal);
    const replica = d.replica as unknown as { write: (task: unknown) => Promise<unknown> };
    const write = replica.write.bind(replica);
    let failing = 0;
    let recoveredAtSecondRefusal: string | undefined = "unread";
    let n = 0;
    w.fault.send = () => {
      if (++n === 2) void d.recovered().then((value) => (recoveredAtSecondRefusal = value));
      if (n === 1) {
        // The round's read: its group fails to be written, and at the journal's second try too.
        journal.queueRead = (...args: unknown[]) => {
          journal.queueRead = queueRead;
          failing = 2;
          return queueRead(...args);
        };
      }
      return undefined;
    };
    replica.write = (task: unknown) => {
      if (!failing) return write(task);
      failing--;
      return Promise.reject(new Error("SQLITE_IOERR: injected interruption"));
    };
    cleanup.push(async () => {
      replica.write = write;
      journal.queueRead = queueRead;
    });
    await d.send();
    await d.settle();
    expect(recoveredAtSecondRefusal).toBeUndefined();
    expect(d.strictCounts()).toMatchObject({ refusals: 2, rounds: 2, named: 1, recovered: 1 });
    expect(Object.values(d.strictCounts().fallbacks).every((count) => count === 0)).toBe(true);
    expect(d.sessions.session("p")?.state).toEqual({ status: "open", readOnly: null });
    expect(a.text()).toEqual(["Intro"]);
    await listSettled(w, d);
    d.kill();
    const next = await w.launch();
    next.open();
    await next.settle();
    await next.send();
    await next.settle();
    await listSettled(w, next);
  });

  it("when the editor never takes it, the third refusal falls back (refusals) and no recovery text is written", async () => {
    const w = await world(cleanup, undefined, { strict: true });
    const { d } = await listDeleted(w);
    failStores(d, Infinity);
    await d.send();
    await d.settle();
    expect(d.strictCounts()).toMatchObject({ refusals: 3, rounds: 2, named: 0, recovered: 0, fallbacks: { refusals: 1 } });
    expect(await d.recovered()).toBeUndefined();
    expect(blocks(w.server.doc("p"))).toEqual(["Intro"]);
    expect(await d.rows()).toEqual([]);
  });
});
