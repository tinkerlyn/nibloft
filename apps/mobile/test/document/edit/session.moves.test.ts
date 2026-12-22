import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { ConnectionError } from "../../../src/connection/errors";
import { serverStateFirst } from "../../../src/document/edit/access";
import { appendDocumentEdit, UPDATE_LIMIT as ROW_LIMIT } from "../../../src/document/edit/journal";
import { PROBE_INTERVAL } from "../../../src/document/edit/remote";
import { DOCUMENT_REQUESTS_PER_MINUTE } from "../../../src/document/edit/send";
import type { Edit } from "../../../src/document/input/protocol";
import { content, writeContent, type ContentNode } from "../../../src/document/input/prototypeDocument";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { appendDocumentUpdate } from "../../../src/storage";
import { page } from "../../downloads/fixtures";
import { refuse } from "./fake-server";
import { author, paragraphs, world, type Launch, type TestPane, type World } from "./session-fixture";

/**
 * Edits that move text while another replica edits it (the README, "Edits that move text"), through the session, the
 * sender and the replica: a Backspace join while a browser types into the joined paragraph, offline and online, with
 * the app killed between the move and its repair, the repair running twice and meeting undo, and two iPads.
 */

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const release of cleanup.splice(0).reverse()) await release();
});

const { paragraph } = content;
const p = (value: string) => paragraph(null, value);

function seed(w: World, body: readonly ContentNode[], pageId = "p") {
  const peer = new Y.Doc();
  writeContent(peer.getXmlFragment(DOCUMENT_FIELD), body);
  w.server.web(pageId, Y.encodeStateAsUpdate(peer));
  peer.destroy();
}

/** A browser on the page: it starts from the server's copy and saves each change through the server. */
function browser(w: World, pageId = "p", clientID?: number) {
  const web = author(clientID);
  cleanup.push(async () => web.destroy());
  web.receive(w.server.snapshot(pageId).update);
  return {
    extend: (index: number, value: string) => w.server.web(pageId, web.extend(index, value)),
    /** Deletes the paragraph at `index`, as Backspace over all of it and its break does. */
    remove: (index: number) => {
      const before = Y.encodeStateVector(web.doc);
      web.doc.getXmlFragment(DOCUMENT_FIELD).delete(index, 1);
      w.server.web(pageId, Y.encodeStateAsUpdate(web.doc, before));
    },
    /** Backspace at the start of the paragraph at `index`: its text is written again at the end of the one before. */
    join: (index: number) => {
      const before = Y.encodeStateVector(web.doc);
      const fragment = web.doc.getXmlFragment(DOCUMENT_FIELD);
      web.doc.transact(() => {
        const into = (fragment.get(index - 1) as Y.XmlElement).get(0) as Y.XmlText;
        into.insert(into.length, ((fragment.get(index) as Y.XmlElement).get(0) as Y.XmlText).toString());
        fragment.delete(index, 1);
      });
      w.server.web(pageId, Y.encodeStateAsUpdate(web.doc, before));
    },
    append: (value: string) => w.server.web(pageId, web.append(value)),
    /** y-tiptap's Enter at `offset` in the paragraph at `index`: the tail is deleted and written into a new paragraph. */
    enter: (index: number, offset: number) => {
      const before = Y.encodeStateVector(web.doc);
      const fragment = web.doc.getXmlFragment(DOCUMENT_FIELD);
      web.doc.transact(() => {
        const kept = (fragment.get(index) as Y.XmlElement).get(0) as Y.XmlText;
        const tail = kept.toString().slice(offset);
        kept.delete(offset, kept.length - offset);
        const paragraph = new Y.XmlElement("paragraph");
        paragraph.insert(0, [new Y.XmlText(tail)]);
        fragment.insert(index + 1, [paragraph]);
      });
      w.server.web(pageId, Y.encodeStateAsUpdate(web.doc, before));
    },
    receive: () => web.receive(Y.encodeStateAsUpdate(w.server.doc(pageId), Y.encodeStateVector(web.doc))),
    text: () => paragraphs(web.doc),
  };
}

async function opened(device: Launch | undefined, w: World) {
  const d = device ?? (await w.launch());
  await d.download();
  const a = d.open();
  await d.settle();
  return { d, a };
}

const join = (a: TestPane, index = 1): Edit => ({ type: "joinBackward", at: { block: a.view!.blocks[index]!.ref, offset: 0 } });
const text = (w: World) => paragraphs(w.server.doc("p"));
/** Counts the server's snapshot reads from here on, the sender's reads before a send included, and how many asked for the rest. */
function countReads(w: World) {
  const server = w.server as unknown as { snapshotAt: (pageId: string, generation: string, stateVector?: Uint8Array) => unknown };
  const original = server.snapshotAt.bind(server);
  const counts = { reads: 0, vector: 0, at: [] as number[] };
  server.snapshotAt = (pageId, generation, stateVector) => {
    counts.reads++;
    counts.at.push(w.time.now());
    if (stateVector) counts.vector++;
    return original(pageId, generation, stateVector);
  };
  return counts;
}
/** How often `piece` shows in `value`: the join leaves "lineBeta", so whole words would not count it. */
const occurrences = (value: string, piece: string) => value.split(piece).length - 1;

/** Each word once on the server, on the iPad and in what the browser receives. */
function once(w: World, words: readonly string[], ...others: string[][]) {
  const all = [text(w).join("\n"), ...others.map((value) => value.join("\n"))];
  for (const value of all) for (const word of words) expect(occurrences(value, word), `${word} in ${value}`).toBe(1);
}

describe("a Backspace join while the browser types into the joined paragraph", () => {
  it("offline: the read before the send rescues the browser's saved typing, once, where it was typed", async () => {
    const w = await world(cleanup);
    seed(w, [p("Alpha line"), p("Beta line")]);
    const { d, a } = await opened(undefined, w);
    d.setOnline(() => false);
    expect(a.edit(join(a)).status).toBe("applied");
    expect(a.text()).toEqual(["Alpha lineBeta line"]);
    await d.settle();
    // Three hours offline: the browser saved its typing into the paragraph the iPad joined away.
    const web = browser(w);
    web.extend(1, " wjoinlost");
    await w.time.advance(3 * 60 * 60_000);
    d.setOnline(() => true);
    await d.send();
    await d.settle();
    expect(text(w)).toEqual(["Alpha lineBeta line wjoinlost"]);
    expect(a.text()).toEqual(text(w));
    web.receive();
    expect(web.text()).toEqual(text(w));
    expect(await d.rows()).toEqual([]);
    // The join and its rescue left in one request.
    expect(w.log.filter(({ kind }) => kind === "send")).toHaveLength(1);
  });

  it("online: an ordinary read rescues it; the read before the send then finds nothing more to do", async () => {
    const w = await world(cleanup);
    seed(w, [p("Alpha line"), p("Beta line")]);
    const { d, a } = await opened(undefined, w);
    const web = browser(w);
    d.setOnline(() => false);
    expect(a.edit(join(a)).status).toBe("applied");
    await d.settle();
    web.extend(1, " wjoinlost");
    d.setOnline(() => true);
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    expect(a.text()).toEqual(["Alpha lineBeta line wjoinlost"]);
    await d.send();
    await d.settle();
    expect(text(w)).toEqual(["Alpha lineBeta line wjoinlost"]);
    // The repair ran after both reads: the second found the rescue done.
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    expect(a.text()).toEqual(text(w));
    once(w, ["wjoinlost", "Beta"], a.text());
  });

  it("killed between the join and the read: the next launch's sender repairs from the replica before it sends", async () => {
    const w = await world(cleanup);
    seed(w, [p("Alpha line"), p("Beta line")]);
    const { d, a } = await opened(undefined, w);
    d.setOnline(() => false);
    expect(a.edit(join(a)).status).toBe("applied");
    await d.settle();
    d.kill();
    browser(w).extend(1, " wjoinlost");
    // No pane opens: the sender builds the page from the replica, reads, stores the read and the repair, then sends.
    const next = await w.launch();
    await next.send();
    expect(text(w)).toEqual(["Alpha lineBeta line wjoinlost"]);
    expect(await next.rows()).toEqual([]);
    const b = next.open();
    await next.settle();
    expect(b.text()).toEqual(text(w));
  });

  it("killed after the read was stored and before its repair: the next build repairs from the replayed rows", async () => {
    const w = await world(cleanup);
    seed(w, [p("Alpha line"), p("Beta line")]);
    const { d, a } = await opened(undefined, w);
    d.setOnline(() => false);
    expect(a.edit(join(a)).status).toBe("applied");
    await d.settle();
    browser(w).extend(1, " wjoinlost");
    // The read's remote row reaches the replica; the process dies before the repair's row does.
    const stored = await d.stored();
    const read = Y.encodeStateAsUpdate(w.server.doc("p"), Y.encodeStateVector(stored));
    stored.destroy();
    await d.replica.write((tx) => appendDocumentUpdate(tx, { pageId: "p", operationId: "read-row", bytes: read, origin: "remote" }));
    d.kill();
    const next = await w.launch({ online: () => false });
    const b = next.open();
    await next.settle();
    expect(b.text()).toEqual(["Alpha lineBeta line wjoinlost"]);
    next.setOnline(() => true);
    await next.send();
    expect(text(w)).toEqual(["Alpha lineBeta line wjoinlost"]);
    once(w, ["wjoinlost", "Beta"], b.text());
  });

  it("the repair meets undo: whatever undo does after it, every text shows once on every side", async () => {
    const w = await world(cleanup);
    seed(w, [p("Alpha line"), p("Beta line")]);
    const { d, a } = await opened(undefined, w);
    d.setOnline(() => false);
    expect(a.edit(join(a)).status).toBe("applied");
    await d.settle();
    browser(w).extend(1, " wjoinlost");
    d.setOnline(() => true);
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    expect(a.text()).toEqual(["Alpha lineBeta line wjoinlost"]);
    // The repair touched the joined paragraph in another origin: the join's undo step went with it.
    expect(a.undo()).toMatchObject({ status: "refused", reason: "undo-unavailable" });
    await d.send();
    await d.settle();
    expect(a.text()).toEqual(text(w));
    once(w, ["wjoinlost", "Beta", "Alpha"], a.text());
  });
});

describe("the read before a send, when it fails or its rows meet trouble", () => {
  /** A join made offline, the app killed, the browser's typing in the joined paragraph: the next launch has no pane. */
  async function killedAfterJoin() {
    const w = await world(cleanup);
    seed(w, [p("Alpha line"), p("Beta line")]);
    const { d, a } = await opened(undefined, w);
    d.setOnline(() => false);
    expect(a.edit(join(a)).status).toBe("applied");
    await d.settle();
    d.kill();
    browser(w).extend(1, " wjoinlost");
    return { w, next: await w.launch() };
  }
  const remoteRows = async (d: Launch) => (await d.allRows()).filter(({ origin }) => origin === "remote").length;

  for (const [what, failure] of [
    ["the page is gone (404)", () => refuse(404, "not_found")],
    ["a newer restore generation", () => refuse(409, "mobile_generation_changed")],
    ["another page type", () => refuse(409, "unsupported_page_type")],
    ["no reply", () => "lose" as const],
  ] as const) {
    it(`no pane open, the read fails (${what}): the rows leave as they are, as before this change, and nothing of it is stored`, async () => {
      const { w, next } = await killedAfterJoin();
      const before = await remoteRows(next);
      let reads = 0;
      w.fault.senderSnapshot = () => {
        reads++;
        return failure();
      };
      await next.send();
      expect(reads).toBe(1);
      // No repair: the join reached the server as main sends it, and the browser's typing went with the joined paragraph.
      expect(text(w)).toEqual(["Alpha lineBeta line"]);
      expect(await next.rows()).toEqual([]);
      expect(await remoteRows(next)).toBe(before);
    });
  }

  it("the reply to the join and its rescue is lost: the retry sends the same rows, and every text shows once", async () => {
    const w = await world(cleanup);
    seed(w, [p("Alpha line"), p("Beta line")]);
    const { d, a } = await opened(undefined, w);
    d.setOnline(() => false);
    expect(a.edit(join(a)).status).toBe("applied");
    await d.settle();
    const web = browser(w);
    web.extend(1, " wjoinlost");
    d.setOnline(() => true);
    w.fault.send = () => {
      w.fault.send = undefined;
      return "lose";
    };
    await d.send();
    await d.settle();
    expect(text(w)).toEqual(["Alpha lineBeta line wjoinlost"]);
    await w.time.advance(60_000);
    await d.send();
    await d.settle();
    expect(await d.rows()).toEqual([]);
    // Each row the server took twice carried the same bytes both times, and was applied once.
    const byId = new Map<string, string[]>();
    for (const { id, update } of w.sent) byId.set(id, [...(byId.get(id) ?? []), Buffer.from(update).toString("hex")]);
    expect([...byId.values()].some((sent) => sent.length > 1)).toBe(true);
    for (const sent of byId.values()) expect(new Set(sent).size).toBe(1);
    web.receive();
    once(w, ["wjoinlost", "Beta"], a.text(), web.text());
  });

  it("a rescue larger than a row: every row stays within 128 KiB and the text reaches the server once", async () => {
    const w = await world(cleanup);
    seed(w, [p("Alpha line"), p("Beta line")]);
    const { d, a } = await opened(undefined, w);
    d.setOnline(() => false);
    expect(a.edit(join(a)).status).toBe("applied");
    await d.settle();
    const web = browser(w);
    // The browser saves 150,000 characters of typing, more than a row's 128 KiB, in fifteen saves (Yjs merges them
    // into one item): the repair writes it in rows within the limit, in order.
    let typed = "";
    for (let k = 0; k < 15; k++) {
      const save = ` w${k}${"x".repeat(10_000)}`;
      web.extend(1, save);
      typed += save;
    }
    d.setOnline(() => true);
    await d.send();
    await d.settle();
    expect(await d.rows()).toEqual([]);
    expect(w.sent.every(({ update }) => update.length <= 128 * 1024)).toBe(true);
    expect(w.sent.length).toBeGreaterThan(2);
    expect(text(w)).toEqual([`Alpha lineBeta line${typed}`]);
    expect(a.text()).toEqual(text(w));
  });
});

describe("a paragraph of the iPad's own text that the browser deleted after it saw it", () => {
  /** The iPad adds "Own words" as a paragraph of its own and the server acknowledges it; then the app is killed. */
  async function ownParagraph() {
    const w = await world(cleanup);
    seed(w, [p("Alpha line"), p("Beta line")]);
    const { d, a } = await opened(undefined, w);
    expect(a.enter().status).toBe("applied");
    expect(a.type("Own words").status).toBe("applied");
    await d.send();
    await d.settle();
    expect(text(w)).toEqual(["Alpha line", "Beta line", "Own words"]);
    expect(await d.rows()).toEqual([]);
    return { w, d, a };
  }

  it("stays deleted when a new build's first read brings the deletion, with the iPad's unsent typing elsewhere", async () => {
    const { w, d, a } = await ownParagraph();
    // Typing that waits to be sent: the build replays it as this iPad's own, so the paragraph's text counts as own too.
    d.setOnline(() => false);
    expect(a.type(" more", 0).status).toBe("applied");
    await d.settle();
    d.kill();
    // The page opens offline, from the replica; the deletion comes with the first read after the build.
    const next = await w.launch({ online: () => false });
    const b = next.open();
    await next.settle();
    expect(b.text()).toEqual(["Alpha line more", "Beta line", "Own words"]);
    browser(w).remove(2);
    next.setOnline(() => true);
    await w.time.advance(PROBE_INTERVAL);
    await next.settle();
    // What the server held when the build opened, the browser saw: its deletion wins.
    expect(b.text()).toEqual(["Alpha line more", "Beta line"]);
    await next.send();
    expect(text(w)).toEqual(["Alpha line more", "Beta line"]);
    expect(await next.rows()).toEqual([]);
  });

  it("stays deleted when the sender reads before sending a join, with no pane open", async () => {
    const { w, d, a } = await ownParagraph();
    d.setOnline(() => false);
    expect(a.edit(join(a)).status).toBe("applied");
    await d.settle();
    d.kill();
    browser(w).remove(2);
    // The sender builds the page from the replica, reads the server and repairs the join against it.
    const next = await w.launch();
    await next.send();
    expect(text(w)).toEqual(["Alpha lineBeta line"]);
    expect(await next.rows()).toEqual([]);
  });
});

describe("a paragraph the iPad sent, which the browser deletes before the iPad's next read", () => {
  it("stays deleted in the live session, the sender and the replica, read after read", async () => {
    const w = await world(cleanup);
    seed(w, [p("Alpha line"), p("Beta line")]);
    const { d, a } = await opened(undefined, w);
    // One ordinary read first, so that the session has read once since its build.
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    expect(a.enter().status).toBe("applied");
    expect(a.type("Unwanted words").status).toBe("applied");
    await d.send();
    await d.settle();
    expect(text(w)).toEqual(["Alpha line", "Beta line", "Unwanted words"]);
    const web = browser(w);
    web.receive();
    // The browser shows the line and deletes it a few seconds later, before the iPad reads again: the acknowledgment
    // holds it, so the iPad's read does not bring it back.
    web.remove(2);
    expect(text(w)).toEqual(["Alpha line", "Beta line"]);
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    await d.send();
    await d.settle();
    expect(text(w)).toEqual(["Alpha line", "Beta line"]);
    expect(a.text()).toEqual(["Alpha line", "Beta line"]);
    expect(await d.rows()).toEqual([]);
  });
});

describe("the read before a send is fresh for ten seconds while nothing new needs one (MOVE_READ_FRESH_MS)", () => {
  /**
   * An unsent Enter that needs a read, and a send that fails once its read is done; then the iPad is offline until
   * `recover`, so the row waits to be sent again with no retry meanwhile. The session's own reads fail, so that every
   * read counted is one before a send.
   */
  async function failedAfterRead() {
    const w = await world(cleanup);
    seed(w, [p("Alpha line"), p("Beta line words")]);
    const { d, a } = await opened(undefined, w);
    w.fault.snapshot = () => refuse(500, "internal");
    w.fault.changes = () => refuse(500, "internal");
    expect(a.edit({ type: "split", at: { block: a.view!.blocks[1]!.ref, offset: 4 } }).status).toBe("applied");
    await d.settle();
    let fail = true;
    w.fault.send = () => (fail ? new Error("offline") : undefined);
    const counts = countReads(w);
    await d.send();
    const reads = () => counts.reads;
    expect(reads()).toBe(1);
    expect((await d.rows()).length).toBeGreaterThan(0);
    fail = false;
    d.setOnline(() => false);
    return { w, d, reads, recover: () => d.setOnline(() => true) };
  }

  it("sent again within the ten seconds, with nothing new, the row leaves without a second read", async () => {
    const { w, d, reads, recover } = await failedAfterRead();
    await w.time.advance(9_000);
    recover();
    await d.send();
    expect(reads()).toBe(1);
    expect(await d.rows()).toEqual([]);
    expect(text(w)).toEqual(["Alpha line", "Beta", " line words"]);
  });

  it("sent again after the ten seconds, the server is read again first", async () => {
    const { w, d, reads, recover } = await failedAfterRead();
    await w.time.advance(10_000);
    recover();
    await d.send();
    expect(reads()).toBe(2);
    expect(await d.rows()).toEqual([]);
    expect(text(w)).toEqual(["Alpha line", "Beta", " line words"]);
  });
});

describe("requests while a person writes with Enter, the page open and online", () => {
  // MOVES_BUDGET_MINUTES makes the run longer; MOVES_BUDGET_REPORT prints its requests.
  for (const strict of [false, true])
  it(`an Enter every three seconds for two minutes${strict ? ", strict: no read before a send" : ": a read before each send of a move"}, within the 30 requests a minute`, async () => {
    const w = await world(cleanup, undefined, { strict });
    seed(w, Array.from({ length: 300 }, (_, i) => p(`Paragraph ${i} `.padEnd(100, "x"))));
    const { d, a } = await opened(undefined, w);
    const mark = w.log.length;
    const reads = countReads(w);
    const minutes = Number(process.env.MOVES_BUDGET_MINUTES ?? 2);
    for (let step = 0; step < (minutes * 60_000) / 3_000; step++) {
      expect(a.type(` w${step}`).status).toBe("applied");
      expect(a.enter().status).toBe("applied");
      await w.time.advance(3_000);
      await d.settle();
    }
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    const log = w.log.slice(mark);
    const sends = log.filter(({ kind }) => kind === "send").map(({ at }) => at);
    const probes = log.filter(({ kind }) => kind === "changes").map(({ at }) => at);
    const sessionReads = log.filter(({ kind }) => kind === "snapshot").length;
    const longestGap = Math.max(...sends.slice(1).map((at, i) => at - sends[i]!));
    const counts = { send: sends.length, changes: probes.length, reads: reads.reads, beforeSend: reads.reads - sessionReads, vector: reads.vector, longestGap };
    // The most requests in any minute, the server's limit counting the snapshot, updates and changes routes together.
    const all = [...sends, ...probes, ...reads.at].sort((x, y) => x - y);
    const busiest = Math.max(...all.map((at) => all.filter((other) => other > at - 60_000 && other <= at).length));
    if (process.env.MOVES_BUDGET_REPORT) console.log(`requests over ${minutes} minutes and a probe${strict ? ", strict" : ""}:`, counts, `busiest minute: ${busiest}`);
    // Every read asks for what the server holds beyond the iPad's state.
    expect(counts.vector).toBe(counts.reads);
    // Every send of an Enter was read for first (the sends are batched, so fewer than the Enters), and no read was skipped;
    // strict, nothing these Enters move is text the server holds, so the sender never reads, and sends every three seconds.
    if (strict) {
      expect(counts.beforeSend).toBe(0);
      expect(counts.longestGap).toBeLessThanOrEqual(6_000);
    } else expect(counts.beforeSend).toBeGreaterThanOrEqual(counts.send - 1);
    // The reads are counted in the request budget: no minute reaches the server's 30 (DOCUMENT_REQUESTS_PER_MINUTE).
    expect(busiest).toBeLessThanOrEqual(DOCUMENT_REQUESTS_PER_MINUTE);
    expect(await d.rows()).toEqual([]);
  }, 120_000);
});

describe("two iPads and a browser", () => {
  it("both join offline while the browser types: the browser's typing shows once, and nothing is lost", async () => {
    const w = await world(cleanup);
    seed(w, [p("Alpha line"), p("Beta line")]);
    const { d: first, a } = await opened(undefined, w);
    const { d: second, a: b } = await opened(await w.device().launch(), w);
    for (const [device, pane] of [
      [first, a],
      [second, b],
    ] as const) {
      device.setOnline(() => false);
      expect(pane.edit(join(pane)).status).toBe("applied");
      await device.settle();
    }
    const web = browser(w);
    web.extend(1, " wjoinlost");
    first.setOnline(() => true);
    await first.send();
    second.setOnline(() => true);
    await second.send();
    for (const device of [first, second]) {
      await w.time.advance(PROBE_INTERVAL);
      await device.settle();
    }
    web.receive();
    const shown = text(w).join("\n");
    expect(occurrences(shown, "wjoinlost")).toBe(1);
    expect(occurrences(shown, "Alpha")).toBe(1);
    // The second iPad read the first's join before it sent its own: its copy of "Beta line" was settled away.
    expect(occurrences(shown, "Beta")).toBe(1);
    expect(a.text()).toEqual(text(w));
    expect(b.text()).toEqual(text(w));
    expect(web.text()).toEqual(text(w));
  });
});

describe("own text the server took though its reply was lost, in a paragraph the browser joins away", () => {
  /**
   * "Alpha" gets " qzxsent", which the server takes though its reply is lost, then " iunsent", which waits: sends fail
   * from then on. Only the read's state vector tells the iPad that the server holds " qzxsent".
   */
  async function lostReply(seeded: ContentNode[]) {
    const w = await world(cleanup);
    seed(w, seeded);
    const { d, a } = await opened(undefined, w);
    expect(a.type(" qzxsent", 1).status).toBe("applied");
    await d.settle();
    let lost = false;
    w.fault.send = () => {
      if (lost) return refuse(500, "internal");
      lost = true;
      return "lose";
    };
    await d.send();
    await d.settle();
    expect(text(w)[1]).toBe("Alpha line words qzxsent");
    expect(await d.rows()).not.toEqual([]);
    expect(a.type(" iunsent", 1).status).toBe("applied");
    await d.settle();
    return { w, d, a };
  }

  it("the live session's read: the waiting typing follows the join, after the text the server took", async () => {
    const { w, d, a } = await lostReply([p("Before line"), p("Alpha line words")]);
    const web = browser(w);
    web.join(1);
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    expect(a.text()).toEqual(["Before lineAlpha line words qzxsent iunsent"]);
    w.fault.send = undefined;
    await w.time.advance(60_000);
    await d.send();
    await d.settle();
    expect(text(w)).toEqual(["Before lineAlpha line words qzxsent iunsent"]);
    expect(await d.rows()).toEqual([]);
    web.receive();
    once(w, ["qzxsent", "iunsent"], a.text(), web.text());
  });

  it("the live session's read, then a rebuild before the resend: the text the server took shows once", async () => {
    const { w, d, a } = await lostReply([p("Before line"), p("Alpha line words")]);
    const web = browser(w);
    web.join(1);
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    expect(a.text()).toEqual(["Before lineAlpha line words qzxsent iunsent"]);
    // The page opens again offline before the rows reach the server: the stored read deletes what the server took, so
    // the build holds it, as the live read did by its state vector, and only the waiting typing has followed.
    d.kill();
    const next = await w.launch({ online: () => false });
    const b = next.open();
    await next.settle();
    expect(b.text()).toEqual(["Before lineAlpha line words qzxsent iunsent"]);
    w.fault.send = undefined;
    next.setOnline(() => true);
    await next.send();
    await next.settle();
    expect(text(w)).toEqual(["Before lineAlpha line words qzxsent iunsent"]);
    expect(await next.rows()).toEqual([]);
    web.receive();
    once(w, ["qzxsent", "iunsent"], b.text(), web.text());
  });

  it("no pane open: the sender's read before it sends an Enter finds the join, and the waiting typing follows it", async () => {
    const { w, d, a } = await lostReply([p("Before line"), p("Alpha line words"), p("Other line")]);
    // An Enter in another paragraph: a move, which needs a read before it leaves.
    expect(a.edit({ type: "split", at: { block: a.view!.blocks[2]!.ref, offset: 5 } }).status).toBe("applied");
    await d.settle();
    d.kill();
    const web = browser(w);
    web.join(1);
    w.fault.send = undefined;
    const next = await w.launch();
    await next.send();
    expect(text(w)).toEqual(["Before lineAlpha line words qzxsent iunsent", "Other", " line"]);
    expect(await next.rows()).toEqual([]);
    web.receive();
    once(w, ["qzxsent", "iunsent"], web.text());
  });
});

describe("a build that replays own text the server acknowledged, then the browser's join of its paragraph", () => {
  /** Stores what the server holds beyond the replica as a read's remote row, then kills the app before it is applied. */
  async function storedReadThenKilled(w: World, d: Launch) {
    const stored = await d.stored();
    const read = Y.encodeStateAsUpdate(w.server.doc("p"), Y.encodeStateVector(stored));
    stored.destroy();
    await d.replica.write((tx) => appendDocumentUpdate(tx, { pageId: "p", operationId: "read-row", bytes: read, origin: "remote" }));
    d.kill();
    const next = await w.launch({ online: () => false });
    const b = next.open();
    await next.settle();
    return { next, b };
  }
  const acknowledgedRows = async (d: Launch) => (await d.allRows()).filter(({ origin, acknowledged }) => origin === "local" && acknowledged).length;

  it("an acknowledged row before the join: the waiting typing follows the join, after the acknowledged text", async () => {
    const w = await world(cleanup);
    seed(w, [p("Before line"), p("Alpha")]);
    const { d, a } = await opened(undefined, w);
    expect(a.type(" qzxsent", 1).status).toBe("applied");
    await d.send();
    await d.settle();
    expect(text(w)).toEqual(["Before line", "Alpha qzxsent"]);
    // The acknowledged row stays in the replica until a newer body covers it.
    expect(await acknowledgedRows(d)).toBe(1);
    d.setOnline(() => false);
    expect(a.type(" iunsent", 1).status).toBe("applied");
    await d.settle();
    browser(w).join(1);
    const { next, b } = await storedReadThenKilled(w, d);
    expect(b.text()).toEqual(["Before lineAlpha qzxsent iunsent"]);
    next.setOnline(() => true);
    await next.send();
    expect(text(w)).toEqual(["Before lineAlpha qzxsent iunsent"]);
    once(w, ["qzxsent", "iunsent"], b.text());
  });

  it("own text in the body from an earlier row of the same editing document: the waiting typing follows after it", async () => {
    const w = await world(cleanup);
    seed(w, [p("Before line"), p("Alpha")]);
    const { d, a } = await opened(undefined, w);
    expect(a.type(" qzxbody", 1).status).toBe("applied");
    await d.send();
    await d.settle();
    // A newer body covers the row: the replica no longer keeps it.
    await d.download();
    await d.settle();
    expect(await acknowledgedRows(d)).toBe(0);
    expect(a.type(" qzxrow", 1).status).toBe("applied");
    await d.send();
    await d.settle();
    expect(text(w)).toEqual(["Before line", "Alpha qzxbody qzxrow"]);
    expect(await acknowledgedRows(d)).toBe(1);
    d.setOnline(() => false);
    expect(a.insert(1, "Alpha qzxbody".length, " iunsent").status).toBe("applied");
    await d.settle();
    browser(w).join(1);
    const { next, b } = await storedReadThenKilled(w, d);
    expect(b.text()).toEqual(["Before lineAlpha qzxbody iunsent qzxrow"]);
    next.setOnline(() => true);
    await next.send();
    expect(text(w)).toEqual(["Before lineAlpha qzxbody iunsent qzxrow"]);
    once(w, ["qzxbody", "qzxrow", "iunsent"], b.text());
  });
});

describe("an Enter the server acknowledged is on the server: nothing reads for it again", () => {
  it("typing sent later, while the session's own reads fail, leaves without a read before it", async () => {
    const w = await world(cleanup);
    seed(w, [p("Alpha line"), p("Beta line words")]);
    const { d, a } = await opened(undefined, w);
    // Only the sender's reads get through: the session learns of the acknowledgment from the replica alone.
    w.fault.snapshot = () => refuse(500, "internal");
    w.fault.changes = () => refuse(500, "internal");
    const counts = countReads(w);
    expect(a.edit({ type: "split", at: { block: a.view!.blocks[1]!.ref, offset: 4 } }).status).toBe("applied");
    await d.send();
    await d.settle();
    expect(counts.reads).toBe(1);
    expect(text(w)).toEqual(["Alpha line", "Beta", " line words"]);
    // Past the ten seconds a read before a send stays fresh (MOVE_READ_FRESH_MS).
    await w.time.advance(60_000);
    await d.settle();
    expect(a.type(" more", 0).status).toBe("applied");
    await d.send();
    await d.settle();
    expect(counts.reads).toBe(1);
    expect(text(w)).toEqual(["Alpha line more", "Beta", " line words"]);
  });
});

/**
 * Repair rows through the journal's merging (`mergeUndispatched`, which merges only rows of one Yjs client, that is of
 * one editing build, and a row of deletions only only between two rows of one client), renumbering, the split of a
 * request and the rounds for missing dependencies. A repair row is an editor row with no typed text: a rescue or a
 * follow inserts copies under the build's client, a settle only deletes. A read the repair follows stores a remote row
 * between the move and its rescue or follow, so those two were never one row; a settle that a read brings with nothing
 * new to store comes right after its move.
 */
describe("repair rows through the journal's merging, renumbering, a split request and the rounds for missing dependencies", () => {
  /** The text a row inserts, in order. */
  const inserts = (bytes: Uint8Array) =>
    Y.decodeUpdate(bytes)
      .structs.flatMap((struct) => (struct instanceof Y.Item && struct.content instanceof Y.ContentString ? [struct.content.str] : []))
      .join("");
  const editorRows = async (d: Launch) => (await d.rows()).filter(({ edit }) => edit).map(({ typed, bytes }) => ({ typed, inserts: inserts(bytes) }));
  const operationIds = async (d: Launch) => (await d.rows()).map(({ operationId }) => operationId);
  const unreachable = () => new ConnectionError("offline");

  type Kind = "rescue" | "follow" | "settle";
  const bodies: Record<Kind, ContentNode[]> = {
    rescue: [p("Alpha line"), p("Beta line")],
    follow: [p("Before line"), p("Alpha line")],
    settle: [p("Alpha line"), p("Beta line"), p("Gamma")],
  };
  /** Where the iPad types after the repair: the end of the joined paragraph, or of "Gamma" after a settle. */
  const typedAt = (kind: Kind) => (kind === "settle" ? 1 : 0);

  /**
   * The iPad moves (a join; for a follow it types " iunsent" into "Alpha line", which the browser joins away); the
   * browser types into the joined paragraph, joins, or deletes "Beta line"; the session's own read repairs while the
   * sender is held back, so nothing is dispatched yet.
   */
  async function repaired(kind: Kind) {
    const w = await world(cleanup);
    seed(w, bodies[kind]);
    const { d, a } = await opened(undefined, w);
    const senderOnline = d.sendContext.online;
    d.sendContext.online = () => false;
    d.setOnline(() => false);
    if (kind === "follow") expect(a.type(" iunsent", 1).status).toBe("applied");
    else expect(a.edit(join(a)).status).toBe("applied");
    await d.settle();
    const web = browser(w);
    if (kind === "rescue") web.extend(1, " wjoinlost");
    if (kind === "follow") web.join(1);
    if (kind === "settle") web.remove(1);
    d.setOnline(() => true);
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    return { w, d, a, release: () => (d.sendContext.online = senderOnline) };
  }

  const final: Record<Kind, (typed: string) => string[]> = {
    rescue: (typed) => [`Alpha lineBeta line wjoinlost${typed}`],
    follow: (typed) => [`Before lineAlpha line iunsent${typed}`],
    settle: (typed) => ["Alpha line", `Gamma${typed}`],
  };
  /** The editor rows after the sender's merge, for typing of the same build, of another build, or none. */
  const merged: Record<Kind, Record<"same" | "other" | "none", { typed: string; inserts: string }[]>> = {
    rescue: {
      same: [
        { typed: "", inserts: "Beta line" },
        { typed: " ipadsame", inserts: " wjoinlost ipadsame" },
      ],
      other: [
        { typed: "", inserts: "Beta line" },
        { typed: "", inserts: " wjoinlost" },
        { typed: " ipadother", inserts: " ipadother" },
      ],
      none: [
        { typed: "", inserts: "Beta line" },
        { typed: "", inserts: " wjoinlost" },
      ],
    },
    follow: {
      same: [
        { typed: " iunsent", inserts: " iunsent" },
        { typed: " ipadsame", inserts: " iunsent ipadsame" },
      ],
      other: [
        { typed: " iunsent", inserts: " iunsent" },
        { typed: "", inserts: " iunsent" },
        { typed: " ipadother", inserts: " ipadother" },
      ],
      none: [
        { typed: " iunsent", inserts: " iunsent" },
        { typed: "", inserts: " iunsent" },
      ],
    },
    settle: {
      // The settle only deletes: between two rows of the build it is that build's, and the three rows merge.
      same: [{ typed: " ipadsame", inserts: "Beta line ipadsame" }],
      other: [
        { typed: "", inserts: "Beta line" },
        { typed: "", inserts: "" },
        { typed: " ipadother", inserts: " ipadother" },
      ],
      // At the end of the rows the settle merges with nothing: two rows, which still leave in one request.
      none: [
        { typed: "", inserts: "Beta line" },
        { typed: "", inserts: "" },
      ],
    },
  };

  for (const kind of ["rescue", "follow", "settle"] as const) {
    for (const after of ["same", "other", "none"] as const) {
      const what = { same: "typing of the same build", other: "typing of the next build", none: "nothing" }[after];
      it(`a ${kind} row followed by ${what}: merged as the build rule says, and a relaunch that replays it repairs nothing again`, async () => {
        const { w, d, a, release } = await repaired(kind);
        // The first request merges the rows it takes, then fails before the server: the rows stay as merged.
        const requests: number[] = [];
        w.fault.send = (_pageId, updates) => {
          requests.push(updates.length);
          return unreachable();
        };
        let device = d;
        let typed = "";
        if (after === "same") {
          typed = " ipadsame";
          expect(a.type(typed, typedAt(kind)).status).toBe("applied");
        }
        if (after === "other") {
          d.kill();
          device = await w.launch({ online: () => false });
          const pane = device.open();
          await device.settle();
          typed = " ipadother";
          expect(pane.type(typed, typedAt(kind)).status).toBe("applied");
        } else release();
        await device.settle();
        device.setOnline(() => true);
        await device.send();
        await device.settle();
        expect(await editorRows(device)).toEqual(merged[kind][after]);
        expect(requests[0]).toBe(merged[kind][after].length);
        const kept = await operationIds(device);
        device.kill();
        const next = await w.launch({ online: () => false });
        const b = next.open();
        await next.settle();
        // The replayed rows show the build the repair done: no second rescue, follow or settle.
        expect(await operationIds(next)).toEqual(kept);
        expect(b.text()).toEqual(final[kind](typed));
        w.fault.send = undefined;
        next.setOnline(() => true);
        await w.time.advance(60_000);
        await next.send();
        await next.settle();
        expect(await next.rows()).toEqual([]);
        expect(text(w)).toEqual(final[kind](typed));
        expect(b.text()).toEqual(text(w));
      });
    }
  }

  /** The join and its repair, held back from the sender, then sent with the first request refused as too large. */
  async function splitRequest(kind: "rescue" | "settle", second: () => Error | undefined) {
    const { w, d, release } = await repaired(kind);
    release();
    const between: string[][] = [];
    const requests: number[] = [];
    w.fault.send = (_pageId, updates) => {
      requests.push(updates.length);
      if (requests.length === 1) return refuse(413, "payload_too_large");
      if (requests.length === 3) between.push(text(w));
      return requests.length >= 3 ? second() : undefined;
    };
    await d.send();
    await d.settle();
    return { w, d, between, requests };
  }

  it("a 413 halves the request: the join reaches the server alone, the browser's typing is missing there until the rescue's request, then shows once", async () => {
    const { w, d, between, requests } = await splitRequest("rescue", () => undefined);
    expect(requests).toEqual([2, 1, 1]);
    // In between the server holds the join as main would keep it: the typing went with the paragraph the join removed.
    expect(between).toEqual([["Alpha lineBeta line"]]);
    expect(text(w)).toEqual(["Alpha lineBeta line wjoinlost"]);
    expect(await d.rows()).toEqual([]);
  });

  it("a 413 halves the request: the join's copy of text the browser deleted is on the server until the settle's request removes it", async () => {
    const { w, d, between, requests } = await splitRequest("settle", () => undefined);
    expect(requests).toEqual([2, 1, 1]);
    // In between the browser sees "Beta line" again, as it would for good on main; the settle's request removes it.
    expect(between).toEqual([["Alpha lineBeta line", "Gamma"]]);
    expect(text(w)).toEqual(["Alpha line", "Gamma"]);
    expect(await d.rows()).toEqual([]);
  });

  it("killed between the join's request and the rescue's: the next launch sends the rescue row it journaled, once", async () => {
    const { w, d, between } = await splitRequest("rescue", unreachable);
    expect(between).toEqual([["Alpha lineBeta line"]]);
    expect(await editorRows(d)).toEqual([{ typed: "", inserts: " wjoinlost" }]);
    d.kill();
    w.fault.send = undefined;
    const next = await w.launch();
    await w.time.advance(60_000);
    await next.send();
    await next.settle();
    expect(await next.rows()).toEqual([]);
    expect(text(w)).toEqual(["Alpha lineBeta line wjoinlost"]);
    const b = next.open();
    await next.settle();
    expect(b.text()).toEqual(text(w));
  });

  it("a rescue row the server refuses as an ID used before is sent again under a new ID, once", async () => {
    const { w, d, release } = await repaired("rescue");
    release();
    const [, rescue] = await d.rows();
    let requests = 0;
    w.fault.send = () => {
      requests++;
      // The first refusal isolates the rows; the rescue, alone, is refused again and renumbered.
      return requests === 1 || requests === 3 ? refuse(409, "document_update_id_reused") : undefined;
    };
    await d.send();
    await d.settle();
    expect(requests).toBe(4);
    expect(w.server.accepted).toHaveLength(2);
    expect(w.server.accepted[1]!.id).not.toBe(rescue!.operationId);
    expect(Buffer.from(w.server.accepted[1]!.update, "base64url")).toEqual(Buffer.from(rescue!.bytes));
    expect(text(w)).toEqual(["Alpha lineBeta line wjoinlost"]);
    d.kill();
    const next = await w.launch();
    const b = next.open();
    await next.settle();
    expect(await next.rows()).toEqual([]);
    expect(b.text()).toEqual(text(w));
  });

  it("a rescue larger than a row, then typing of the same build: merged rows stay within 128 KiB, and a relaunch rescues nothing again", async () => {
    const w = await world(cleanup);
    seed(w, [p("Alpha line"), p("Beta line")]);
    const { d, a } = await opened(undefined, w);
    const senderOnline = d.sendContext.online;
    d.sendContext.online = () => false;
    d.setOnline(() => false);
    expect(a.edit(join(a)).status).toBe("applied");
    await d.settle();
    const web = browser(w);
    let saved = "";
    for (let k = 0; k < 15; k++) {
      const save = ` w${k}${"x".repeat(10_000)}`;
      web.extend(1, save);
      saved += save;
    }
    d.setOnline(() => true);
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    expect(a.type(" ipadsame", 0).status).toBe("applied");
    await d.settle();
    d.sendContext.online = senderOnline;
    w.fault.send = unreachable;
    await d.send();
    await d.settle();
    const rows = await d.rows();
    expect(rows.length).toBeGreaterThan(2);
    expect(rows.every(({ bytes }) => bytes.length <= ROW_LIMIT)).toBe(true);
    expect(rows.at(-1)!.typed).toBe(" ipadsame");
    const kept = rows.map(({ operationId }) => operationId);
    d.kill();
    const next = await w.launch({ online: () => false });
    const b = next.open();
    await next.settle();
    expect(await operationIds(next)).toEqual(kept);
    w.fault.send = undefined;
    next.setOnline(() => true);
    await w.time.advance(60_000);
    await next.send();
    await next.settle();
    expect(await next.rows()).toEqual([]);
    expect(w.sent.every(({ update }) => update.length <= ROW_LIMIT)).toBe(true);
    expect(text(w)).toEqual([`Alpha lineBeta line${saved} ipadsame`]);
    expect(b.text()).toEqual(text(w));
  });

  it("serverStateFirst moves a server-state row ahead and leaves a rescue row after the join it builds on", async () => {
    const { w, d, release } = await repaired("rescue");
    release();
    const [joinRow, rescueRow] = await d.rows();
    const target = { session: joinRow!.session!, generation: joinRow!.generation! };
    // Server state the iPad sends on the server's behalf (as `restoreLost` journals it): here, the browser's typing.
    const state = Y.encodeStateAsUpdate(w.server.doc("p"));
    await d.replica.write((tx) => appendDocumentEdit(tx, { pageId: "p", ...target, update: state, typed: "", server: true, operationId: "server-state" }));
    const moved = await d.replica.write((tx) => serverStateFirst(tx, "p", target));
    expect(moved).toBe(true);
    expect(await operationIds(d)).toEqual(["server-state", joinRow!.operationId, rescueRow!.operationId]);
  });

  for (const merge of [false, true]) {
    it(`the third refusal for missing dependencies: the join and a rescue row nothing can place go with no recovery text, the person's typing ${merge ? "merged into the rescue's row" : "after them"} becomes recovery text`, async () => {
      const w = await world(cleanup);
      seed(w, [p("alpha")]);
      const { d, a } = await opened(undefined, w);
      const before = w.server.snapshot("p").update;
      const web = browser(w);
      web.append("unsaved one");
      web.append("unsaved two");
      await w.time.advance(PROBE_INTERVAL);
      await d.settle();
      expect(a.text()).toEqual(["alpha", "unsaved one", "unsaved two"]);
      // Sends fail from now on; the iPad joins the browser's second paragraph into its first, the browser types into
      // the second, and the session's read rescues that typing; the iPad then types after it. Held back, the sender
      // takes the rescue and the typing in one request, which merges them.
      w.fault.send = () => refuse(500, "internal");
      const senderOnline = d.sendContext.online;
      if (merge) d.sendContext.online = () => false;
      expect(a.edit(join(a, 2)).status).toBe("applied");
      await d.settle();
      web.extend(2, " wjoinlost");
      await w.time.advance(PROBE_INTERVAL);
      await d.settle();
      expect(a.text()).toEqual(["alpha", "unsaved oneunsaved two wjoinlost"]);
      expect(a.type(" ipadtyped", 1).status).toBe("applied");
      await d.settle();
      d.sendContext.online = senderOnline;
      await d.send();
      expect(await editorRows(d)).toEqual(
        merge
          ? [
              { typed: "", inserts: "unsaved two" },
              { typed: " ipadtyped", inserts: " wjoinlost ipadtyped" },
            ]
          : [
              { typed: "", inserts: "unsaved two" },
              { typed: "", inserts: " wjoinlost" },
              { typed: " ipadtyped", inserts: " ipadtyped" },
            ],
      );
      // The trash's hold purges the iPad's copy of the browser's paragraphs; the server then loses them.
      await d.publish({ frames: [], trash: ["p"] });
      await d.settle();
      w.server.restore("p", before);
      w.fault.send = undefined;
      await d.publish({ frames: [page("p")], trash: [] });
      await d.download();
      await d.settle();
      for (let i = 0; i < 4; i++) {
        await d.send();
        await w.time.advance(PROBE_INTERVAL);
        await d.settle();
      }
      expect(await d.rows()).toEqual([]);
      // The join and the rescue hold nothing the person typed; the person's typing comes back as recovery text.
      expect(await d.recovered()).toBe(" ipadtyped");
      expect(text(w)).toEqual(["alpha"]);
      expect(await d.head()).toMatchObject({ blocked: null });
    });
  }
});

/**
 * A fault this change leaves, which `main` has too, found by the session walk with the browser's Backspace (seeds 9,
 * 25 and 30 of 1-40: the trash ends the session, or a reconcile and a relaunch, and the page comes back with a newer
 * body). The tracker follows another device's move when it sees it change text the iPad holds: a read or a newer body
 * applied to the open session. A body stored while no session has the page open replaces the one before, and the
 * server collected the joined paragraph's text, so the build that replays the unsent typing onto it has nothing to match
 * the browser's copy against: the typing shows deleted with the paragraph and leaves without a repair, deleted on
 * arrival.
 */
describe("typing in a paragraph the browser joins away, when the join comes in a body stored while the page was closed", () => {
  it.fails("FAULT: is followed into the joined paragraph by the next build", async () => {
    const w = await world(cleanup);
    seed(w, [p("Alpha line"), p("Beta line")]);
    const { d, a } = await opened(undefined, w);
    const web = browser(w);
    // Only the sender waits; the session reads.
    const senderOnline = d.sendContext.online;
    d.sendContext.online = () => false;
    expect(a.type(" ipadtyped").status).toBe("applied");
    await d.settle();
    a.close();
    await d.settle();
    web.join(1);
    await d.download();
    const b = d.open();
    await d.settle();
    d.sendContext.online = senderOnline;
    for (let i = 0; i < 3; i++) {
      await d.send();
      await w.time.advance(PROBE_INTERVAL);
      await d.settle();
    }
    expect(b.text()).toEqual(["Alpha lineBeta line ipadtyped"]);
    expect(text(w)).toEqual(["Alpha lineBeta line ipadtyped"]);
  });
});

describe("the browser's Enter before the iPad's unsent typing, then its Backspace joins the new paragraph back before the iPad's send lands", () => {
  // The typing follows the text it was typed after only where the page's sends are strict: a browser that has not
  // seen the follow can join the new paragraph back, and a plain send would leave the typing in the paragraph it
  // removed. The strict send is refused and its round repairs; with plain sends the typing stays where Yjs puts it,
  // and the join takes it along, as between two browsers and as before the follow. There the join's text and the
  // typing are written at the same place, and Yjs orders them by client ID: the browser's is the lower one here.
  for (const strict of [false, true]) {
    for (const relaunch of [false, true]) {
      const mode = `${strict ? "strict" : "plain"} sends${relaunch ? ", the app killed after its read" : ""}`;
      it(`${mode}: the typing reaches every side once, at the end of the joined paragraph`, async () => {
        const w = await world(cleanup, undefined, { strict });
        seed(w, [p("Alpha"), p("Gamma first second"), p("Omega")]);
        const { d, a } = await opened(undefined, w);
        // The sends fail until the live read has brought the Enter: the typing waits unsent.
        w.fault.send = () => refuse(500, "internal");
        expect(a.type(" late", 1).status).toBe("applied");
        await d.settle();
        const web = browser(w, "p", 7);
        web.enter(1, 5);
        await w.time.advance(PROBE_INTERVAL);
        await d.settle();
        expect(a.text()).toEqual(strict ? ["Alpha", "Gamma", " first second late", "Omega"] : ["Alpha", "Gamma late", " first second", "Omega"]);
        if (relaunch) d.kill();
        let joined = false;
        w.fault.send = () => {
          if (!joined) {
            joined = true;
            web.join(2);
          }
          return undefined;
        };
        const next = relaunch ? await w.launch() : d;
        for (let k = 0; k < 6; k++) {
          await w.time.advance(PROBE_INTERVAL * 3);
          await next.settle();
          await next.send();
          await next.settle();
        }
        expect(joined).toBe(true);
        web.receive();
        expect(text(w)).toEqual(["Alpha", "Gamma first second late", "Omega"]);
        expect(web.text()).toEqual(["Alpha", "Gamma first second late", "Omega"]);
        if (!relaunch) expect(a.text()).toEqual(["Alpha", "Gamma first second late", "Omega"]);
        expect(await next.recovered()).toBeUndefined();
        expect(await next.rows()).toEqual([]);
        // Strict: the send of the follow was refused, and the round repaired before the rows went again.
        expect(next.strictCounts().refusals).toBe(strict ? 1 : 0);
      });
    }
  }
});

describe("a follow journaled while the sends were strict, whose batch then goes plain (the README, \"What a fallback can lose\")", () => {
  // The server stops taking the strict field (`invalid_input`): the same rows go plain at once, after a read by the plain
  // rule, which a read just before counts as (`MOVE_READ_FRESH_MS`). The browser, which has not seen the follow, joins
  // the new paragraph back or removes it, either before that read or between the read and the plain send.
  const cases = [
    { edit: "join", at: "read", ends: ["Alpha", "Gamma first second late", "Omega"] },
    { edit: "join", at: "send", ends: ["Alpha", "Gamma first second", "Omega"] },
    { edit: "remove", at: "read", ends: ["Alpha", "Gamma", "Omega"] },
    { edit: "remove", at: "send", ends: ["Alpha", "Gamma", "Omega"] },
  ] as const;
  for (const { edit, at, ends } of cases) {
    const when = at === "read" ? "is on the server at the fallback's read" : "lands between the fallback's read and its send";
    const name =
      ends.length === 3 && ends[1].endsWith("late")
        ? `the browser's join ${when}: the read's repair brings the typing to the end of the joined paragraph`
        : `decided: the browser's ${edit === "join" ? "join" : "removal of the new paragraph"} ${when}: the typing the follow moved there is lost, as an own copy in a paragraph someone removed is with plain sends`;
    it(name, async () => {
      const w = await world(cleanup, undefined, { strict: true });
      seed(w, [p("Alpha"), p("Gamma first second"), p("Omega")]);
      const { d, a } = await opened(undefined, w);
      w.fault.send = () => refuse(500, "internal");
      expect(a.type(" late", 1).status).toBe("applied");
      await d.settle();
      const web = browser(w, "p", 7);
      web.enter(1, 5);
      await w.time.advance(PROBE_INTERVAL);
      await d.settle();
      expect(a.text()).toEqual(["Alpha", "Gamma", " first second late", "Omega"]);
      w.server.strictUpdates = false;
      let done = false;
      const change = () => {
        if (done) return;
        done = true;
        if (edit === "join") web.join(2);
        else web.remove(2);
      };
      const steps: string[] = [];
      const server = w.server as unknown as { snapshotAt: (...args: unknown[]) => unknown };
      const original = server.snapshotAt.bind(server);
      server.snapshotAt = (...args: unknown[]) => {
        if (at === "read") change();
        steps.push("read");
        return original(...args);
      };
      w.fault.send = (_pageId, _updates, strict) => {
        steps.push(strict ? "strict" : "plain");
        if (at === "send" && !strict) change();
        return undefined;
      };
      for (let k = 0; k < 4; k++) {
        await w.time.advance(PROBE_INTERVAL * 3);
        await d.settle();
        await d.send();
        await d.settle();
      }
      expect(done).toBe(true);
      // The read before the strict request (rows sent and never acknowledged read by the plain rule), the refusal, and the
      // plain request with no read of its own.
      expect(steps.slice(0, 3)).toEqual(["read", "strict", "plain"]);
      expect(d.strictCounts().discovery).toBe(1);
      web.receive();
      expect(text(w)).toEqual(ends);
      expect(web.text()).toEqual(ends);
      expect(a.text()).toEqual(ends);
      expect(await d.recovered()).toBeUndefined();
      expect(await d.rows()).toEqual([]);
    });
  }
});
