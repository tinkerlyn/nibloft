import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { apiError } from "../../../src/connection/errors";
import type { Edit } from "../../../src/document/input/protocol";
import { content, writeContent, type ContentNode } from "../../../src/document/input/prototypeDocument";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { refuse } from "./fake-server";
import { author, paragraphs, world, type Launch, type TestPane, type World } from "./session-fixture";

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

async function opened(w: World, options: { strict?: boolean } = {}) {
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
