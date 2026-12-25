import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { ConnectionError } from "../../../src/connection/errors";
import { serverStateFirst } from "../../../src/document/edit/access";
import { followBody } from "../../../src/document/edit/bodies";
import { appendDocumentEdit, readRecords, UPDATE_LIMIT as ROW_LIMIT } from "../../../src/document/edit/journal";
import { emptyRecord } from "../../../src/document/edit/record";
import { PROBE_INTERVAL } from "../../../src/document/edit/remote";
import { DOCUMENT_REQUESTS_PER_MINUTE } from "../../../src/document/edit/send";
import type { Edit } from "../../../src/document/input/protocol";
import { content, writeContent, type ContentNode } from "../../../src/document/input/prototypeDocument";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { appendDocumentUpdate } from "../../../src/storage";
import { page } from "../../downloads/fixtures";
import { saveBody } from "../../search/fixtures";
import { refuse } from "./fake-server";
import { untold } from "./record-fixture";
import { author, paragraphs, RESTORED, world, type Launch, type TestPane, type World } from "./session-fixture";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

/**
 * Edits that move text while another replica edits it (the README, "Edits that move text"), through the session, the
 * sender and the replica: a Backspace join while a browser types into the joined paragraph, offline and online, with
 * the app killed between the move and its repair, the repair running twice and meeting undo, and two iPads.
 */

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const release of cleanup.splice(0).reverse()) await release();
});

const { paragraph, node } = content;
const p = (value: string) => paragraph(null, value);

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

  it("no pane open: the sender's repair is stored with a record that tells what it wrote again", async () => {
    const { w, next } = await killedAfterJoin();
    w.fault.send = () => refuse(500, "internal");
    await next.send();
    const records = (await next.replica.readSnapshot((tx) => readRecords(tx, "p"))).map(({ record }) => record!);
    expect(records.map(({ kind, complete }) => [kind, complete])).toEqual([
      ["edit", true],
      ["repair", true],
    ]);
    // The browser's " wjoinlost", which the repair wrote after the joined text: a copy of the units the browser wrote.
    const [joined, repair] = records;
    const server = w.server.doc("p");
    const lost = ((server.getXmlFragment(DOCUMENT_FIELD).get(1) as Y.XmlElement).get(0) as Y.XmlText)._start!;
    const units: Y.Item[] = [];
    for (let item: Y.Item | null = lost; item; item = item.right) units.push(item);
    const { client, clock } = units.at(-1)!.id;
    expect(repair).toMatchObject({ typed: [], copies: [{ len: " wjoinlost".length, source: { client, clock } }], moved: [], back: [] });
    expect(joined!.copies.map(({ len }) => len)).toEqual(["Beta line".length]);
  });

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
      seed(
        w,
        Array.from({ length: 300 }, (_, i) => p(`Paragraph ${i} `.padEnd(100, "x"))),
      );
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
      const counts = {
        send: sends.length,
        changes: probes.length,
        reads: reads.reads,
        beforeSend: reads.reads - sessionReads,
        vector: reads.vector,
        longestGap,
      };
      // The most requests in any minute, the server's limit counting the snapshot, updates and changes routes together.
      const all = [...sends, ...probes, ...reads.at].sort((x, y) => x - y);
      const busiest = Math.max(...all.map((at) => all.filter((other) => other > at - 60_000 && other <= at).length));
      if (process.env.MOVES_BUDGET_REPORT)
        console.log(`requests over ${minutes} minutes and a probe${strict ? ", strict" : ""}:`, counts, `busiest minute: ${busiest}`);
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
    await d.replica.write((tx) =>
      appendDocumentEdit(tx, { pageId: "p", ...target, update: state, typed: "", record: emptyRecord("server"), server: true, operationId: "server-state" }),
    );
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
 * A kill between a read and the settle it leads to (the README, "Storing a read"). The iPad joins "Beta line" into
 * "Alpha line" offline; meanwhile the browser deletes "Beta line", or joins it the same way. The read that brings that
 * settles the iPad's copy: the browser's deletion holds, and the joined text shows once. The read is applied to the
 * editing document first and journaled with its repair as one group: a kill keeps both or neither, and a rebuild never
 * settles.
 */
describe("a kill between a read and the settle it leads to", { timeout: 30_000 }, () => {
  // Deleted by the browser too, the paragraph's deletion is in the iPad's document already: the read stores no remote
  // row, only the head, and its settle is the iPad's row.
  const cases = [
    { what: "deletes", act: (web: ReturnType<typeof browser>) => web.remove(1), after: ["Alpha line"], stored: ["local", "local"] },
    { what: "joins", act: (web: ReturnType<typeof browser>) => web.join(1), after: ["Alpha lineBeta line"], stored: ["local", "remote", "local"] },
  ];

  /** The iPad's offline join, then the browser's change; the session is online again, the sender not yet. */
  async function joined(act: (web: ReturnType<typeof browser>) => void) {
    const w = await world(cleanup);
    seed(w, [p("Alpha line"), p("Beta line")]);
    const { d, a } = await opened(undefined, w);
    d.setOnline(() => false);
    expect(a.edit(join(a)).status).toBe("applied");
    await d.settle();
    act(browser(w));
    d.sendContext.online = () => false;
    d.setOnline(() => true);
    return { w, d, a };
  }

  /**
   * Calls `run` once the session has applied a read and repaired against it, as it hands both to the journal as one
   * group (`queueRead`), before the group is written.
   */
  function onGroup(d: Launch, run: () => void) {
    const journal = d.drafts.journal as unknown as { queueRead: (...args: unknown[]) => Promise<void> };
    const queueRead = journal.queueRead.bind(journal);
    journal.queueRead = (...args: unknown[]) => {
      journal.queueRead = queueRead;
      run();
      return queueRead(...args);
    };
    cleanup.push(async () => void (journal.queueRead = queueRead));
  }

  /** Fails the replica's next `count` writes from the moment the returned function is called. */
  function failingWrites(d: Launch) {
    const replica = d.replica as unknown as { write: (task: unknown) => Promise<unknown> };
    const write = replica.write.bind(replica);
    let left = 0;
    replica.write = (task: unknown) => {
      if (!left) return write(task);
      left--;
      return Promise.reject(new Error("SQLITE_IOERR: injected interruption"));
    };
    cleanup.push(async () => void (replica.write = write));
    return (count: number) => void (left = count);
  }

  const origins = async (d: Launch) => (await d.allRows()).map(({ origin }) => origin);

  /** A relaunch, offline first: the page as the replica holds it; then online, its reads and its sends. */
  async function relaunch(w: World) {
    const next = await w.launch({ online: () => false });
    const b = next.open();
    await next.settle();
    const opened = b.text();
    next.setOnline(() => true);
    for (let i = 0; i < 3; i++) {
      await w.time.advance(PROBE_INTERVAL);
      await next.settle();
      await next.send();
    }
    return { next, b, opened };
  }

  for (const { what, act, after, stored } of cases) {
    it(`the browser ${what}; killed after the read was applied, before its group was written: nothing of it is stored, and the relaunch reads and settles`, async () => {
      const { w, d, a } = await joined(act);
      const head = await d.head();
      onGroup(d, () => d.kill());
      await w.time.advance(PROBE_INTERVAL);
      await d.settle();
      expect(a.text()).toEqual(after);
      expect(await origins(d)).toEqual(["local"]);
      expect(await d.head()).toEqual(head);
      const { next, b, opened } = await relaunch(w);
      expect(opened).toEqual(["Alpha lineBeta line"]);
      expect(b.text()).toEqual(after);
      expect(text(w)).toEqual(after);
      expect(await next.rows()).toEqual([]);
      once(w, ["Alpha"], b.text());
    });

    it(`the browser ${what}; killed after the group was written: the read and the settle are both stored, and the relaunch settles nothing again`, async () => {
      const { w, d, a } = await joined(act);
      const head = await d.head();
      await w.time.advance(PROBE_INTERVAL);
      await d.settle();
      expect(a.text()).toEqual(after);
      // The join, then the read's remote row if it adds anything, then the settle.
      expect(await origins(d)).toEqual(stored);
      expect(await d.head()).not.toEqual(head);
      d.kill();
      const next = await w.launch({ online: () => false });
      const b = next.open();
      await next.settle();
      expect(b.text()).toEqual(after);
      expect(await origins(next)).toEqual(stored);
      next.setOnline(() => true);
      await next.send();
      await next.settle();
      expect(text(w)).toEqual(after);
      expect(b.text()).toEqual(after);
      expect(await next.rows()).toEqual([]);
      once(w, ["Alpha"], b.text());
    });

    it(`the browser ${what}; killed as soon as the write that stores the read commits: the settle is in that write`, async () => {
      const { w, d } = await joined(act);
      const head = await d.head();
      type Tx = { run: (...args: unknown[]) => unknown };
      const replica = d.replica as unknown as { write: (task: (tx: Tx) => Generator<unknown, unknown, unknown>) => Promise<unknown> };
      const write = replica.write.bind(replica);
      // The kill comes before anything awaiting the write runs: no later write of this launch commits.
      replica.write = (task) => {
        let read = false;
        return write(function* (tx) {
          const run = tx.run.bind(tx);
          tx.run = (...args: unknown[]) => {
            if (String(args[1]).includes("INSERT INTO document_heads(page_id, generation, sequence, revision)")) read = true;
            return run(...args);
          };
          return yield* task(tx);
        }).then((result) => {
          if (read) d.kill();
          return result;
        });
      };
      cleanup.push(async () => void (replica.write = write));
      await w.time.advance(PROBE_INTERVAL);
      await d.settle();
      expect(d.alive()).toBe(false);
      expect(await origins(d)).toEqual(stored);
      expect(await d.head()).not.toEqual(head);
      const next = await w.launch({ online: () => false });
      const b = next.open();
      await next.settle();
      expect(b.text()).toEqual(after);
      expect(await origins(next)).toEqual(stored);
      next.setOnline(() => true);
      await next.send();
      await next.settle();
      expect(text(w)).toEqual(after);
      expect(await next.rows()).toEqual([]);
      once(w, ["Alpha"], b.text());
    });

    it(`the browser ${what} while the page is locked: the read-only build that holds the join neither applies nor stores a read, and once unlocked after a relaunch it reads and settles`, async () => {
      const { w, d, a } = await joined(act);
      const head = await d.head();
      await d.publish({ frames: [{ ...page("p"), locked: true } as ReturnType<typeof page>] });
      await d.settle();
      expect(d.sessions.session("p")?.state).toEqual({ status: "open", readOnly: "not-writable" });
      const reads = countReads(w);
      for (let i = 0; i < 2; i++) {
        await w.time.advance(PROBE_INTERVAL);
        await d.settle();
      }
      // Not polled either: a read it would not store is not made.
      expect(reads.reads).toBe(0);
      // A read stored now, without the settle a read-only build does not make, could not be settled by any later build.
      expect(a.text()).toEqual(["Alpha lineBeta line"]);
      expect(await origins(d)).toEqual(["local"]);
      expect(await d.head()).toEqual(head);
      d.kill();
      const next = await w.launch({ online: () => false });
      await next.publish({ frames: [page("p")] });
      const b = next.open();
      await next.settle();
      expect(b.text()).toEqual(["Alpha lineBeta line"]);
      next.setOnline(() => true);
      for (let i = 0; i < 3; i++) {
        await w.time.advance(PROBE_INTERVAL);
        await next.settle();
        await next.send();
      }
      expect(b.text()).toEqual(after);
      expect(text(w)).toEqual(after);
      expect(await next.rows()).toEqual([]);
      once(w, ["Alpha"], b.text());
    });

    it(`the browser ${what}; the group's write fails after the read was applied, and fails again: the session rebuilds from the replica, editable, then a relaunch reads and settles`, async () => {
      const { w, d, a } = await joined(act);
      const head = await d.head();
      const failNext = failingWrites(d);
      // Offline from the failure on: the rebuilt session reads nothing before the relaunch.
      onGroup(d, () => {
        failNext(2);
        d.setOnline(() => false);
      });
      await w.time.advance(PROBE_INTERVAL);
      await d.settle();
      // Built again from the replica: the join as it was, nothing of the read, and edits allowed.
      expect(d.sessions.session("p")?.state).toEqual({ status: "open", readOnly: null });
      expect(a.text()).toEqual(["Alpha lineBeta line"]);
      expect(await origins(d)).toEqual(["local"]);
      expect(await d.head()).toEqual(head);
      d.kill();
      const { next, b, opened } = await relaunch(w);
      expect(opened).toEqual(["Alpha lineBeta line"]);
      expect(b.text()).toEqual(after);
      expect(text(w)).toEqual(after);
      expect(await next.rows()).toEqual([]);
      once(w, ["Alpha"], b.text());
    });

    it(`the browser ${what}; the group's write fails once, with typing queued behind it: the read, its settle and the typing are stored at the second try, and the page shows them throughout`, async () => {
      const { w, d, a } = await joined(act);
      const failNext = failingWrites(d);
      onGroup(d, () => {
        failNext(1);
        d.setOnline(() => false);
        queueMicrotask(() => void a.type(" more"));
      });
      await w.time.advance(PROBE_INTERVAL);
      await d.settle();
      const more = after.map((line) => `${line} more`);
      expect(d.sessions.session("p")?.state).toEqual({ status: "open", readOnly: null });
      expect(a.text()).toEqual(more);
      expect(await origins(d)).toEqual([...stored, "local"]);
      d.kill();
      const { next, b, opened } = await relaunch(w);
      expect(opened).toEqual(more);
      expect(b.text()).toEqual(more);
      expect(text(w)).toEqual(more);
      expect(await next.rows()).toEqual([]);
      once(w, ["Alpha", "more"], b.text());
    });

    it(`the browser ${what}; the group's write fails with typing queued behind it, and fails again: the session is failed, as for any failed write of typing`, async () => {
      const { w, d, a } = await joined(act);
      const failNext = failingWrites(d);
      onGroup(d, () => {
        failNext(2);
        d.setOnline(() => false);
        queueMicrotask(() => void a.type(" more"));
      });
      await w.time.advance(PROBE_INTERVAL);
      await d.settle();
      expect(d.sessions.session("p")?.state).toEqual({ status: "open", readOnly: "failed" });
      expect(a.text()).toEqual(["Alpha lineBeta line"]);
      expect(await origins(d)).toEqual(["local"]);
      d.kill();
      const { next, b } = await relaunch(w);
      expect(b.text()).toEqual(after);
      expect(text(w)).toEqual(after);
      expect(await next.rows()).toEqual([]);
      once(w, ["Alpha"], b.text());
    });
  }

  it("typing in the turn after the read was applied is journaled behind the read and its settle, in the order the document applied them", async () => {
    const { w, d, a } = await joined((web) => web.join(1));
    onGroup(d, () => queueMicrotask(() => void a.type(" more")));
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    expect(a.text()).toEqual(["Alpha lineBeta line more"]);
    expect(await origins(d)).toEqual(["local", "remote", "local", "local"]);
    d.kill();
    const next = await w.launch();
    const b = next.open();
    await next.settle();
    expect(b.text()).toEqual(["Alpha lineBeta line more"]);
    await next.send();
    await next.settle();
    expect(text(w)).toEqual(["Alpha lineBeta line more"]);
    once(w, ["Alpha", "more"], b.text());
  });
});

/**
 * A browser's join that reaches the iPad in a body stored while no session has the page open (the README, "A body
 * stored under unsent rows"). The iPad types " ipadtyped" at the end of "Beta line" and the pane closes before it is
 * sent; the browser joins "Beta line" into "Alpha line". The server collects the joined paragraph's text, so typing
 * replayed onto the newer body lands nowhere: the write that stores the body rebuilds the page from the body before and
 * the rows, applies the newer body as another replica's change and journals the repair, and typing whose place is gone
 * becomes recovery text with a naming row.
 */
describe("typing in a paragraph the browser joins away, when the join comes in a body stored while the page was closed", { timeout: 30_000 }, () => {
  /** The typing, journaled and unsent, the pane closed, then the browser's change; the sender still offline. */
  async function closedJoin(
    options: {
      strict?: boolean;
      realQueue?: boolean;
      seeded?: ContentNode[];
      typing?: (a: TestPane) => void;
      act?: (web: ReturnType<typeof browser>) => void;
      records?: boolean;
    } = {},
  ) {
    const w = await world(cleanup, undefined, { strict: options.strict, records: options.records });
    seed(w, options.seeded ?? [p("Alpha line"), p("Beta line")]);
    const d = await w.launch({ realQueue: options.realQueue });
    await d.download();
    const a = d.open();
    await d.settle();
    const web = browser(w);
    const senderOnline = d.sendContext.online;
    d.sendContext.online = () => false;
    if (options.typing) options.typing(a);
    else expect(a.type(" ipadtyped").status).toBe("applied");
    await d.settle();
    a.close();
    await d.settle();
    (options.act ?? ((browser) => browser.join(1)))(web);
    return { w, d, web, senderOnline };
  }

  /** Opens the page, sends and reads until nothing is left to send. */
  async function reopen(w: World, d: Launch) {
    const b = d.open();
    await d.settle();
    for (let i = 0; i < 3; i++) {
      await d.send();
      await w.time.advance(PROBE_INTERVAL);
      await d.settle();
    }
    return b;
  }

  /** The browser types into "Beta line" before it joins it: its copy holds more of its own text than the iPad saw. */
  const typedThenJoined = (web: ReturnType<typeof browser>) => {
    web.extend(1, " and a longer sentence the browser typed");
    web.join(1);
  };
  const longer = "Alpha lineBeta line and a longer sentence the browser typed";

  for (const strict of [false, true]) {
    it(`is followed into the joined paragraph by the body write's repair, journaled in the same write${strict ? " (strict)" : ""}`, async () => {
      const { w, d, senderOnline } = await closedJoin({ strict });
      const version = (await d.head())?.sequence;
      await d.download();
      // The typing's row, then the repair the newer body called for, with nothing typed of its own.
      expect((await d.edits()).map(({ typed }) => typed)).toEqual([" ipadtyped", ""]);
      expect(await d.recovered()).toBeUndefined();
      const [typing, repair] = (await d.replica.readSnapshot((tx) => readRecords(tx, "p"))).map(({ record }) => record!);
      expect(typing).toMatchObject({ kind: "edit", complete: true, typed: [{ len: " ipadtyped".length }] });
      expect(repair).toMatchObject({ kind: "repair", complete: true, typed: [] });
      expect(repair!.copies).toContainEqual(
        expect.objectContaining({ len: typing!.typed[0]!.len, source: { client: typing!.typed[0]!.client, clock: typing!.typed[0]!.clock } }),
      );
      d.sendContext.online = senderOnline;
      const b = await reopen(w, d);
      expect(b.text()).toEqual(["Alpha lineBeta line ipadtyped"]);
      expect(text(w)).toEqual(["Alpha lineBeta line ipadtyped"]);
      expect(await d.rows()).toEqual([]);
      expect((await d.head())?.sequence).not.toBe(version);
      once(w, ["ipadtyped"], b.text());
    });

    it(`whose place the browser's copy does not show becomes recovery text once, with a naming row${strict ? " (strict)" : ""}`, async () => {
      const { w, d, senderOnline } = await closedJoin({ strict, act: typedThenJoined });
      await d.download();
      expect(await d.recovered()).toBe(" ipadtyped");
      // The typing's row keeps its update and no longer its text; the naming row deletes the units the server collected.
      expect((await d.edits()).map(({ typed }) => typed)).toEqual(["", ""]);
      // The records say the same: the units left `typed` for `moved`, and the naming row has its reason for each.
      const [typing, naming] = (await d.replica.readSnapshot((tx) => readRecords(tx, "p"))).map(({ record }) => record!);
      expect(typing).toMatchObject({ kind: "edit", complete: true, typed: [], moved: [{ len: " ipadtyped".length }] });
      expect(naming).toMatchObject({ kind: "naming", complete: true, typed: [], gone: [] });
      d.sendContext.online = senderOnline;
      const b = await reopen(w, d);
      expect(b.text()).toEqual([longer]);
      expect(text(w)).toEqual([longer]);
      expect(await d.rows()).toEqual([]);
      expect(await d.recovered()).toBe(" ipadtyped");
    });
  }

  /** The browser removes the paragraph, or the whole list, the typing is in: no copy anywhere, so nothing to follow. */
  const removals = [
    { what: "a paragraph the browser deletes", seeded: [p("Alpha line"), p("Beta line")] },
    {
      what: "a list the browser removes whole",
      seeded: [p("Alpha line"), node("bulletList", {}, node("listItem", {}, p("One item")), node("listItem", {}, p("Two item")))],
    },
  ];
  for (const { what, seeded } of removals)
    for (const strict of [false, true]) {
      it(`in ${what}: the typing becomes recovery text once, with a naming row${strict ? " (strict)" : ""}`, async () => {
        const { w, d, senderOnline } = await closedJoin({ strict, seeded, act: (web) => web.remove(1) });
        await d.download();
        expect(await d.recovered()).toBe(" ipadtyped");
        expect((await d.edits()).map(({ typed }) => typed)).toEqual(["", ""]);
        d.sendContext.online = senderOnline;
        const b = await reopen(w, d);
        expect(b.text()).toEqual(["Alpha line"]);
        expect(text(w)).toEqual(["Alpha line"]);
        expect(await d.rows()).toEqual([]);
        expect(await d.recovered()).toBe(" ipadtyped");
      });
    }

  for (const strict of [false, true]) {
    it(`typing out of order at one place, in a paragraph the browser deletes: recovery text once, in the order it was typed${strict ? " (strict)" : ""}`, async () => {
      // " one", then " two" typed before it: the page shows "Beta line two one", the rows hold " one" and " two".
      const typing = (a: TestPane) => {
        expect(a.type(" one").status).toBe("applied");
        expect(a.insert(1, "Beta line".length, " two").status).toBe("applied");
        expect(a.text()).toEqual(["Alpha line", "Beta line two one"]);
      };
      const { w, d, senderOnline } = await closedJoin({ strict, typing, act: (web) => web.remove(1) });
      await d.download();
      // Read from the rows in the order they were typed, each row's piece on a line of its own.
      expect(await d.recovered()).toBe(" one\n two");
      d.sendContext.online = senderOnline;
      const b = await reopen(w, d);
      expect(b.text()).toEqual(["Alpha line"]);
      expect(text(w)).toEqual(["Alpha line"]);
      expect(await d.rows()).toEqual([]);
      expect(await d.recovered()).toBe(" one\n two");
    });
  }

  it("through the download queue, the page opened while its newer body downloads: the session follows the typing, the body write adds nothing, and the typing shows once", async () => {
    const { w, d, senderOnline } = await closedJoin({ realQueue: true });
    // The page opens as the queue fetches the newer body: the write that stores it finds the page held by the session,
    // which applies the body and repairs itself (`refreshBody`).
    const server = w.server as unknown as { snapshot: (pageId: string) => { update: Uint8Array } };
    const snapshot = server.snapshot.bind(server);
    let b: TestPane | undefined;
    server.snapshot = (pageId) => {
      b ??= d.open();
      return snapshot(pageId);
    };
    cleanup.push(async () => void (server.snapshot = snapshot));
    const close = d.queue!.viewPage("p");
    await d.settle();
    close();
    expect(b).toBeDefined();
    server.snapshot = snapshot;
    d.sendContext.online = senderOnline;
    for (let i = 0; i < 3; i++) {
      await d.send();
      await w.time.advance(PROBE_INTERVAL);
      await d.settle();
    }
    expect(b!.text()).toEqual(["Alpha lineBeta line ipadtyped"]);
    expect(text(w)).toEqual(["Alpha lineBeta line ipadtyped"]);
    expect(await d.rows()).toEqual([]);
    once(w, ["ipadtyped"], b!.text());
  });

  it("typing undone and written again by redo, in a paragraph the browser deletes: the redo's row does not hold its text, so it waits for access to end, which offers it once", async () => {
    const typing = (a: TestPane) => {
      expect(a.type(" qabc").status).toBe("applied");
      expect(a.undo().status).toBe("applied");
      expect(a.redo().status).toBe("applied");
      expect(a.text()).toEqual(["Alpha line", "Beta line qabc"]);
    };
    const { d } = await closedJoin({ typing, act: (web) => web.remove(1) });
    await d.download();
    // Its text is in the typed text of the row the undo deleted, not of the redo's: when not sure, nothing is taken.
    expect(await d.recovered()).toBeUndefined();
    await d.publish({ frames: [] });
    await d.settle();
    expect(occurrences((await d.recovered()) ?? "", "qabc")).toBe(1);
  });

  it("own typing the server took though its reply was lost stays out of the recovery text: the browser's copy shows it", async () => {
    const w = await world(cleanup);
    seed(w, [p("Alpha line"), p("Beta line")]);
    const d = await w.launch();
    await d.download();
    const a = d.open();
    await d.settle();
    expect(a.type(" qzxsent").status).toBe("applied");
    await d.settle();
    let lost = false;
    w.fault.send = () => {
      if (lost) return refuse(500, "internal");
      lost = true;
      return "lose";
    };
    await d.send();
    await d.settle();
    expect(text(w)).toEqual(["Alpha line", "Beta line qzxsent"]);
    expect(a.type(" iunsent").status).toBe("applied");
    await d.settle();
    a.close();
    await d.settle();
    expect(await d.rows()).not.toEqual([]);
    // The browser saw what the server took, and joins it away with its paragraph: the server collects the iPad's units.
    const web = browser(w);
    web.join(1);
    await d.download();
    expect(await d.recovered()).toBeUndefined();
    w.fault.send = undefined;
    const b = await reopen(w, d);
    expect(b.text()).toEqual(["Alpha lineBeta line qzxsent iunsent"]);
    expect(text(w)).toEqual(["Alpha lineBeta line qzxsent iunsent"]);
    expect(await d.rows()).toEqual([]);
    expect(await d.recovered()).toBeUndefined();
    web.receive();
    once(w, ["qzxsent", "iunsent"], b.text(), web.text());
  });

  it("through the download queue: the newer body and its repair are stored in one write, and a write that fails stores neither", async () => {
    const { w, d, senderOnline } = await closedJoin({ realQueue: true });
    type Tx = { run: (...args: unknown[]) => unknown };
    const replica = d.replica as unknown as { write: (task: (tx: Tx) => Generator<unknown, unknown, unknown>) => Promise<unknown> };
    const write = replica.write.bind(replica);
    let failing = true;
    let failed = 0;
    // The queue's write that stores the body fails while `failing`, after everything in it ran.
    replica.write = (task) =>
      write(function* (tx) {
        let body = false;
        const run = tx.run.bind(tx);
        tx.run = (...args: unknown[]) => {
          if (String(args[1]).includes("wanted_version = NULL, body")) body = true;
          return run(...args);
        };
        const result = yield* task(tx);
        if (body && failing) {
          failed++;
          throw new Error("SQLITE_IOERR: injected interruption");
        }
        return result;
      });
    cleanup.push(async () => void (replica.write = write));
    let close = d.queue!.viewPage("p");
    await d.settle();
    close();
    expect(failed).toBeGreaterThan(0);
    expect((await d.edits()).map(({ typed }) => typed)).toEqual([" ipadtyped"]);
    const before = await d.stored();
    expect(paragraphs(before)).toEqual(["Alpha line", "Beta line ipadtyped"]);
    before.destroy();
    failing = false;
    for (let i = 0; i < 5 && (await d.edits()).length < 2; i++) {
      await w.time.advance(60_000);
      close = d.queue!.viewPage("p");
      await d.settle();
      close();
    }
    expect((await d.edits()).map(({ typed }) => typed)).toEqual([" ipadtyped", ""]);
    const after = await d.stored();
    expect(paragraphs(after)).toEqual(["Alpha lineBeta line ipadtyped"]);
    after.destroy();
    d.sendContext.online = senderOnline;
    const b = await reopen(w, d);
    expect(text(w)).toEqual(["Alpha lineBeta line ipadtyped"]);
    once(w, ["ipadtyped"], b.text());
  });

  it("a body stored before this change, under the rows: the next build turns the typing whose place is gone into recovery text once", async () => {
    const { w, d, senderOnline } = await closedJoin({ act: typedThenJoined });
    // Stored as the download queue stored it before this change: the body alone.
    const { update } = w.server.snapshot("p");
    await d.replica.write(function* (tx) {
      yield* saveBody(tx, "p", update, w.catalog.generation);
    });
    expect(await d.recovered()).toBeUndefined();
    const b = d.open();
    await d.settle();
    expect(await d.recovered()).toBe(" ipadtyped");
    expect((await d.edits()).map(({ typed }) => typed)).toEqual(["", ""]);
    d.sendContext.online = senderOnline;
    for (let i = 0; i < 3; i++) {
      await d.send();
      await w.time.advance(PROBE_INTERVAL);
      await d.settle();
    }
    expect(b.text()).toEqual([longer]);
    expect(text(w)).toEqual([longer]);
    expect(await d.rows()).toEqual([]);
    expect(await d.recovered()).toBe(" ipadtyped");
  });

  // Fault 2 after a trash purge, a reconcile or signing in again (the README, "Not yet supported"): when the newer body
  // comes after the ending, before the rows are reconciled, the typing goes to recovery text, not into the joined
  // paragraph; when it came before, the body write's repair followed it. Each shows it exactly once.
  const endings: { what: string; end: (w: World, d: Launch) => Promise<void>; followed: "recovered" | "joined" }[] = [
    {
      what: "the page purged from the trash, then back",
      end: async (_w, d) => {
        await d.publish({ frames: [] });
        await d.settle();
        await d.publish({ frames: [page("p")] });
      },
      followed: "recovered",
    },
    {
      what: "a restore generation",
      end: async (w, d) => {
        w.server.restoreGeneration(RESTORED, new Map([["p", w.server.snapshot("p").update]]));
        await d.publish({ generation: RESTORED });
      },
      followed: "joined",
    },
    {
      what: "signing in again",
      end: async (w, d) => {
        w.server.session = "session-2";
        await d.publish({ session: "session-2" });
      },
      followed: "joined",
    },
  ];
  /** Back online: the sender reconciles and sends, then the page opens and reads. */
  async function online(w: World, d: Launch, senderOnline: () => boolean) {
    d.sendContext.online = senderOnline;
    for (let round = 0; round < 4; round++) {
      await w.time.advance(30_000);
      await d.send();
      await d.settle();
    }
    await d.download();
    return reopen(w, d);
  }
  for (const { what, end, followed } of endings) {
    it(`${what}, then the newer body before the rows are reconciled: the typing is in the recovery text exactly once`, async () => {
      const { w, d, senderOnline } = await closedJoin();
      await end(w, d);
      await d.settle();
      await d.download();
      const b = await online(w, d, senderOnline);
      expect(occurrences((await d.recovered()) ?? "", "ipadtyped")).toBe(1);
      expect(b.text()).toEqual(["Alpha lineBeta line"]);
      expect(text(w)).toEqual(["Alpha lineBeta line"]);
      expect(await d.rows()).toEqual([]);
    });

    it(`the newer body, then ${what}: the typing shows exactly once, ${followed === "joined" ? "in the joined paragraph" : "in the recovery text"}`, async () => {
      const { w, d, senderOnline } = await closedJoin();
      await d.download();
      expect((await d.edits()).map(({ typed }) => typed)).toEqual([" ipadtyped", ""]);
      await end(w, d);
      await d.settle();
      const b = await online(w, d, senderOnline);
      const shown = followed === "joined" ? "Alpha lineBeta line ipadtyped" : "Alpha lineBeta line";
      expect(b.text()).toEqual([shown]);
      expect(text(w)).toEqual([shown]);
      expect(await d.recovered()).toBe(followed === "joined" ? undefined : " ipadtyped");
      expect(await d.rows()).toEqual([]);
    });
  }
  const list = (...items: string[]) => node("bulletList", {}, ...items.map((item) => node("listItem", {}, p(item))));
  const split = (a: TestPane, index: number, offset: number): Edit => ({ type: "split", at: { block: a.view!.blocks[index]!.ref, offset } });

  for (const strict of [false, true]) {
    it(`typing Enter moved into a list the browser removes whole: both pieces come back once, read from the row that typed them${strict ? " (strict)" : ""}`, async () => {
      // " qone qtwo" typed in "Two item", then Enter between the words, in a row of its own: " qtwo" is the Enter's copy.
      const typing = (a: TestPane) => {
        expect(a.type(" qone qtwo", 2).status).toBe("applied");
        expect(a.edit(split(a, 2, "Two item qone".length)).status).toBe("applied");
      };
      const { w, d, senderOnline } = await closedJoin({ strict, seeded: [p("Alpha line"), list("One item", "Two item")], typing, act: (web) => web.remove(1) });
      await d.download();
      const recovered = (await d.recovered()) ?? "";
      expect(occurrences(recovered, "qone"), recovered).toBe(1);
      expect(occurrences(recovered, "qtwo"), recovered).toBe(1);
      d.sendContext.online = senderOnline;
      await reopen(w, d);
      expect(text(w)).toEqual(["Alpha line"]);
      expect(await d.rows()).toEqual([]);
      expect(await d.recovered()).toBe(recovered);
    });

    it(`someone else's word that the person also typed, copied by Enter in the same row into a list the browser removes: nobody's typing, nothing is offered${strict ? " (strict)" : ""}`, async () => {
      // The person types "tea" after "Alpha line" and presses Enter before the browser's "tea", in one row.
      const typing = (a: TestPane) => {
        const acks = a.batch([
          { type: "insert", at: { block: a.view!.blocks[0]!.ref, offset: "Alpha line".length }, text: "tea" },
          split(a, 2, "milk ".length),
        ]);
        expect(acks.map(({ status }) => status)).toEqual(["applied", "applied"]);
      };
      const { w, d, senderOnline } = await closedJoin({ strict, seeded: [p("Alpha line"), list("One item", "milk tea")], typing, act: (web) => web.remove(1) });
      await d.download();
      expect(await d.recovered()).toBeUndefined();
      // The row's typed text, its Enter as a line break: nothing was taken out of it.
      expect((await d.edits()).map(({ typed }) => typed)).toEqual(["tea\n"]);
      d.sendContext.online = senderOnline;
      await reopen(w, d);
      expect(text(w)).toEqual(["Alpha linetea"]);
      expect(await d.rows()).toEqual([]);
      expect(await d.recovered()).toBeUndefined();
    });
  }

  it("a sentence with the browser's word, then Enter before that word in a list the browser removes, and access ends: the recovery text is the person's sentence, whole, and holds nothing of the browser's", async () => {
    const sentence = " and some tea for the party";
    const typing = (a: TestPane) => {
      const acks = a.batch([
        { type: "insert", at: { block: a.view!.blocks[0]!.ref, offset: "Alpha line".length }, text: sentence },
        split(a, 2, "green ".length),
      ]);
      expect(acks.map(({ status }) => status)).toEqual(["applied", "applied"]);
    };
    const { d } = await closedJoin({ seeded: [p("Alpha line"), list("Milk", "green tea")], typing, act: (web) => web.remove(1) });
    await d.download();
    expect(await d.recovered()).toBeUndefined();
    await d.publish({ frames: [] });
    await d.settle();
    // Access ended: the row's typed text, its Enter as a line break.
    expect(await d.recovered()).toBe(`${sentence}\n`);
  });

  describe("the page opened as the newer body is stored: the body write rebuilds until the session has read the page", () => {
    const cases = [
      {
        what: "the iPad's join, which the browser made too",
        typing: (a: TestPane) => expect(a.edit(join(a)).status).toBe("applied"),
        act: (web: ReturnType<typeof browser>) => web.join(1),
        shown: ["Alpha lineBeta line"],
        recovered: undefined,
      },
      {
        what: "typing in a paragraph the browser joins away",
        typing: (a: TestPane) => expect(a.type(" ipadtyped").status).toBe("applied"),
        act: (web: ReturnType<typeof browser>) => web.join(1),
        shown: ["Alpha lineBeta line ipadtyped"],
        recovered: undefined,
      },
      {
        what: "typing in a paragraph the browser deletes",
        typing: (a: TestPane) => expect(a.type(" ipadtyped").status).toBe("applied"),
        act: (web: ReturnType<typeof browser>) => web.remove(1),
        shown: ["Alpha line"],
        recovered: " ipadtyped",
      },
    ];
    for (const { what, typing, act, shown, recovered } of cases)
      for (const strict of [false, true]) {
        it(`${what}: the session takes its hold, the body is stored, then the session reads it${strict ? " (strict)" : ""}`, async () => {
          const { w, d, senderOnline } = await closedJoin({ strict, typing, act });
          // The hold is taken as the pane opens; the session reads the replica in a later write, queued behind this one.
          const b = d.open();
          await d.download();
          await d.settle();
          expect(b.text()).toEqual(shown);
          expect(await d.recovered()).toBe(recovered);
          d.sendContext.online = senderOnline;
          for (let i = 0; i < 3; i++) {
            await d.send();
            await w.time.advance(PROBE_INTERVAL);
            await d.settle();
          }
          expect(b.text()).toEqual(shown);
          expect(text(w)).toEqual(shown);
          expect(await d.rows()).toEqual([]);
          expect(await d.recovered()).toBe(recovered);
        });
      }

    it("through the download queue: the page opens as the queue fetches the newer body, and the session reads the page only once the queue's write has committed", async () => {
      const { w, d, senderOnline } = await closedJoin({ realQueue: true, typing: (a) => expect(a.edit(join(a)).status).toBe("applied") });
      const server = w.server as unknown as { snapshot: (pageId: string) => { update: Uint8Array } };
      const snapshot = server.snapshot.bind(server);
      const journal = d.drafts.journal as unknown as { settled: () => Promise<void> };
      const settled = journal.settled.bind(journal);
      let stored!: () => void;
      const bodyStored = new Promise<void>((resolve) => (stored = resolve));
      const stop = d.replica.subscribe(({ changes }) => {
        if (changes.some(({ table, key }) => table === "download_pages" && key === "p")) stored();
      });
      let b: TestPane | undefined;
      server.snapshot = (pageId) => {
        if (!b) {
          // The session's build waits for the journal first: here, for the queue's write too.
          journal.settled = async () => {
            journal.settled = settled;
            await settled();
            await bodyStored;
          };
          b = d.open();
        }
        return snapshot(pageId);
      };
      cleanup.push(async () => {
        server.snapshot = snapshot;
        journal.settled = settled;
        stop();
      });
      const close = d.queue!.viewPage("p");
      await d.settle();
      close();
      expect(b).toBeDefined();
      server.snapshot = snapshot;
      expect(b!.text()).toEqual(["Alpha lineBeta line"]);
      d.sendContext.online = senderOnline;
      for (let i = 0; i < 3; i++) {
        await d.send();
        await w.time.advance(PROBE_INTERVAL);
        await d.settle();
      }
      expect(b!.text()).toEqual(["Alpha lineBeta line"]);
      expect(text(w)).toEqual(["Alpha lineBeta line"]);
      expect(await d.rows()).toEqual([]);
    });

    /** Runs `after` once the session's write that reads the page has run, before the session goes on with what it read. */
    function afterTheRead(d: Launch, after: () => Promise<unknown>) {
      const replica = d.replica as unknown as { write: (...args: unknown[]) => Promise<unknown> };
      const write = replica.write.bind(replica);
      let armed = true;
      replica.write = async (...args: unknown[]) => {
        const result = await write(...args);
        if (armed && result && typeof result === "object" && "kind" in result && result.kind === "ready" && "target" in result) {
          armed = false;
          await after();
        }
        return result;
      };
      cleanup.push(async () => {
        replica.write = write;
      });
    }

    /** Opens the page with the newer body stored `when`, then sends and reads until nothing is left to send. */
    async function storedAround(w: World, d: Launch, senderOnline: () => boolean, when: "between" | "after") {
      // Between, the queue asks the session, which answers once it has built.
      let body: Promise<unknown> | undefined;
      if (when === "between") afterTheRead(d, async () => void (body = d.download()));
      const b = d.open();
      await d.settle();
      await body;
      await d.settle();
      if (when === "after") {
        await d.download();
        await d.settle();
      }
      d.sendContext.online = senderOnline;
      for (let i = 0; i < 3; i++) {
        await d.send();
        await w.time.advance(PROBE_INTERVAL);
        await d.settle();
      }
      return b;
    }

    for (const { what, typing, act, shown } of cases.filter(({ recovered }) => !recovered))
      for (const strict of [false, true]) {
        it(`${what}: the session reads the page and the body is stored before it builds: the rows are left to the session${strict ? " (strict)" : ""}`, async () => {
          const { w, d, senderOnline } = await closedJoin({ strict, typing, act });
          const b = await storedAround(w, d, senderOnline, "between");
          expect(b.text()).toEqual(shown);
          expect(text(w)).toEqual(shown);
          expect(await d.rows()).toEqual([]);
          expect(await d.recovered()).toBeUndefined();
        });
      }

    // Recovery text in the write that stores the body. Otherwise the newer body would replace the read that brought the
    // deletion (`dropCovered`), so that the typing reads as typed after it and the strict round lets delete win.
    for (const [when, stored] of [
      ["between", "between the session's read and its build"],
      ["after", "once the session is open"],
    ] as const)
      it(`typing in a paragraph the browser deletes, the newer body stored ${stored}: the typing is recovered (strict)`, async () => {
        const { w, d, senderOnline } = await closedJoin({ strict: true, act: (web) => web.remove(1) });
        const b = await storedAround(w, d, senderOnline, when);
        expect(b.text()).toEqual(["Alpha line"]);
        expect(text(w)).toEqual(["Alpha line"]);
        expect(await d.recovered()).toBe(" ipadtyped");
      });

    it("a rebuild of an open session, the newer body stored before it reads the page again: the body write rebuilds", async () => {
      const w = await world(cleanup);
      seed(w, [p("Alpha line"), p("Beta line")]);
      const d = await w.launch();
      await d.download();
      const a = d.open();
      await d.settle();
      const senderOnline = d.sendContext.online;
      d.sendContext.online = () => false;
      d.setOnline(() => false);
      expect(a.edit(join(a)).status).toBe("applied");
      await d.settle();
      browser(w).join(1);
      // A rebuild waits for the journal before it reads: the body is stored then, after the build went.
      const journal = d.drafts.journal as unknown as { settled: () => Promise<void> };
      const settled = journal.settled.bind(journal);
      journal.settled = async () => {
        journal.settled = settled;
        await settled();
        await d.download();
      };
      cleanup.push(async () => void (journal.settled = settled));
      // As a refused group or an access check rebuilds the session.
      const session = d.sessions.session("p") as unknown as { epoch: number; rebuild: (epoch: number) => void };
      session.rebuild(session.epoch);
      await d.settle();
      expect(a.text()).toEqual(["Alpha lineBeta line"]);
      d.setOnline(() => true);
      d.sendContext.online = senderOnline;
      for (let i = 0; i < 3; i++) {
        await d.send();
        await w.time.advance(PROBE_INTERVAL);
        await d.settle();
      }
      expect(a.text()).toEqual(["Alpha lineBeta line"]);
      expect(text(w)).toEqual(["Alpha lineBeta line"]);
      expect(await d.rows()).toEqual([]);
    });

    it("a read whose write fails after it read the page: the session has not read it, and the body write rebuilds", async () => {
      const { w, d, senderOnline } = await closedJoin({ typing: (a) => expect(a.edit(join(a)).status).toBe("applied") });
      afterTheRead(d, async () => {
        throw new Error("disk I/O error");
      });
      const b = d.open();
      await d.settle();
      expect(d.sessions.session("p")?.state).toEqual({ status: "ended" });
      expect(b.text()).toEqual([]);
      await d.download();
      await d.settle();
      b.close();
      await d.settle();
      d.sendContext.online = senderOnline;
      const c = await reopen(w, d);
      expect(c.text()).toEqual(["Alpha lineBeta line"]);
      expect(text(w)).toEqual(["Alpha lineBeta line"]);
      expect(await d.rows()).toEqual([]);
    });
  });
  for (const [what, act] of [
    ["deletes", (web: ReturnType<typeof browser>) => web.remove(1)],
    ["joins away", (web: ReturnType<typeof browser>) => web.join(1)],
  ] as const) {
    it(`a body write that commits while a strict round plans, the browser having ${what === "deletes" ? "deleted" : "joined away"} the paragraph: the round plans again, and the typing shows once`, async () => {
      const { w, d, senderOnline } = await closedJoin({ strict: true, act });
      // From the round's full read on, the first snapshot of the replica that reads the plan with its rows: the body
      // write is queued as that read ends, ahead of the round's write.
      let armed = false;
      let body: Promise<unknown> | undefined;
      const replica = d.replica as unknown as { readSnapshot: (...args: unknown[]) => Promise<unknown> };
      const read = replica.readSnapshot.bind(replica);
      replica.readSnapshot = async (...args: unknown[]) => {
        const result = await read(...args);
        if (armed && !body && result && typeof result === "object" && "stored" in result && "plan" in result) body = d.download();
        return result;
      };
      const wire = d.sendContext.wire as unknown as { snapshot: (...args: unknown[]) => Promise<unknown> };
      const snapshot = wire.snapshot;
      wire.snapshot = async (...args: unknown[]) => {
        armed = true;
        return snapshot(...args);
      };
      cleanup.push(async () => {
        replica.readSnapshot = read;
        wire.snapshot = snapshot;
      });
      d.sendContext.online = senderOnline;
      await d.send();
      expect(body).toBeDefined();
      await body;
      replica.readSnapshot = read;
      wire.snapshot = snapshot;
      for (let i = 0; i < 3; i++) {
        await d.send();
        await w.time.advance(PROBE_INTERVAL);
        await d.settle();
      }
      const recovered = (await d.recovered()) ?? "";
      expect(occurrences(text(w).join("\n"), "ipadtyped") + occurrences(recovered, "ipadtyped"), JSON.stringify({ shown: text(w), recovered })).toBe(1);
      expect(await d.rows()).toEqual([]);
    });
  }
  describe("the conditions of the body write", () => {
    it("a body older than a read the replica stored without its repair: the read's text is the server's, and the body write follows it", async () => {
      const w = await world(cleanup);
      seed(w, [p("Alpha line"), p("Beta line"), p("Gamma line")]);
      const d = await w.launch();
      await d.download();
      const web = browser(w);
      const a = d.open();
      await d.settle();
      const senderOnline = d.sendContext.online;
      d.sendContext.online = () => false;
      d.setOnline(() => false);
      expect(a.edit(join(a)).status).toBe("applied");
      await d.settle();
      a.close();
      await d.settle();
      web.extend(2, " W");
      // The queue fetched this body before the browser typed into the paragraph the iPad joined away.
      const older = w.server.snapshot("p").update;
      web.extend(1, " X");
      // A read stored without its repair, as a kill between the two left it before reads and repairs were one write.
      const stored = await d.stored();
      const read = Y.encodeStateAsUpdate(w.server.doc("p"), Y.encodeStateVector(stored));
      stored.destroy();
      await d.replica.write((tx) => appendDocumentUpdate(tx, { pageId: "p", operationId: "read-row", bytes: read, origin: "remote" }));
      const before = new Set((await d.allRows()).map(({ operation_id }) => operation_id));
      await d.replica.write((tx) => followBody(tx, d.replica, "p", older, w.newId, new Set()));
      // What the read showed the server holds, though the body lacks it: the repair follows the browser's typing.
      const written = (await d.allRows())
        .filter(({ operation_id }) => !before.has(operation_id))
        .flatMap(({ bytes }) =>
          Y.decodeUpdate(bytes).structs.flatMap((struct) =>
            struct instanceof Y.Item && struct.content instanceof Y.ContentString ? [struct.content.str] : [],
          ),
        )
        .join("");
      expect(written).toContain(" X");
      d.setOnline(() => true);
      d.sendContext.online = senderOnline;
      const b = await reopen(w, d);
      expect(b.text()).toEqual(["Alpha lineBeta line X", "Gamma line W"]);
      expect(text(w)).toEqual(["Alpha lineBeta line X", "Gamma line W"]);
      expect(await d.rows()).toEqual([]);
    });

    it("typing that goes on in a later row from where the row before stopped is one piece of recovery text", async () => {
      // The first typing in a paragraph writes items of the text's attributes after its letters: from the second on,
      // each row's typing goes on from the clock where the one before stopped.
      const typing = (a: TestPane) => {
        expect(a.type(" qone", 1).status).toBe("applied");
        expect(a.type(" qtwo", 1).status).toBe("applied");
        expect(a.type(" qthree", 1).status).toBe("applied");
      };
      const { d } = await closedJoin({ typing, act: (web) => web.remove(1) });
      // Each typing released and journaled on its own.
      expect((await d.edits()).map(({ typed }) => typed)).toEqual([" qone", " qtwo", " qthree"]);
      await d.download();
      expect(await d.recovered()).toBe(" qone\n qtwo qthree");
    });

    it("a repair larger than a row is not journaled: the typing it would have followed becomes recovery text, once", async () => {
      // Typing in seven rows, 20,000 letters each: the follow would write all of it again in one row, over 128 KiB.
      const long = (n: number) => ` q${n}${"x".repeat(20_000)}`;
      const pieces = [1, 2, 3, 4, 5, 6, 7];
      const typing = (a: TestPane) => {
        for (const n of pieces) expect(a.type(long(n)).status).toBe("applied");
      };
      const { d } = await closedJoin({ typing });
      const before = (await d.allRows()).length;
      await d.download();
      const rows = await d.allRows();
      for (const { bytes } of rows) expect(bytes.length).toBeLessThanOrEqual(ROW_LIMIT);
      // The naming row only: no repair.
      expect(rows.length).toBe(before + 1);
      // Each row's piece on a line of its own where the clocks do not go on.
      expect((await d.recovered())?.replaceAll("\n", "")).toBe(pieces.map(long).join(""));
    }, 60_000);

    it("own text the server acknowledged and later lost is held as the server's, not written again by the body write's repair", async () => {
      const w = await world(cleanup);
      seed(w, [p("Alpha line"), p("Beta line")]);
      const d = await w.launch();
      await d.download();
      const backup = w.server.snapshot("p").update;
      const web = browser(w);
      const a = d.open();
      await d.settle();
      expect(a.type(" qacked").status).toBe("applied");
      await d.settle();
      await d.send();
      await d.settle();
      expect(text(w)).toEqual(["Alpha line", "Beta line qacked"]);
      const senderOnline = d.sendContext.online;
      d.sendContext.online = () => false;
      expect(a.type(" qunsent").status).toBe("applied");
      await d.settle();
      a.close();
      await d.settle();
      // The server loses the acknowledged typing; the browser, which never saw it, joins its paragraph away.
      w.server.restore("p", backup);
      web.join(1);
      const stored = new Set((await d.allRows()).map(({ operation_id }) => operation_id));
      await d.download();
      // Acknowledged, the typing is the server's as the iPad knew it: delete wins, and no repair writes it again.
      const written = (await d.allRows())
        .filter(({ operation_id }) => !stored.has(operation_id))
        .flatMap(({ bytes }) =>
          Y.decodeUpdate(bytes).structs.flatMap((struct) =>
            struct instanceof Y.Item && struct.content instanceof Y.ContentString ? [struct.content.str] : [],
          ),
        )
        .join("");
      expect(written).not.toContain("qacked");
      d.sendContext.online = senderOnline;
      const b = d.open();
      await d.settle();
      for (let i = 0; i < 3; i++) {
        await d.send();
        await w.time.advance(PROBE_INTERVAL);
        await d.settle();
      }
      const recovered = (await d.recovered()) ?? "";
      const shown = text(w).join("\n");
      for (const word of ["qacked", "qunsent"])
        expect(occurrences(shown, word) + occurrences(recovered, word), JSON.stringify({ word, shown, recovered })).toBeLessThanOrEqual(1);
      expect(occurrences(shown, "qunsent") + occurrences(recovered, "qunsent")).toBe(1);
      expect(b.text().join("\n")).toBe(shown);
      expect(await d.rows()).toEqual([]);
    });

    /** The second half of another client's text, whose first half the replica never stored: it waits at any build. */
    function secondHalf() {
      const other = new Y.Doc();
      other.clientID = 424242;
      other.getText("aside").insert(0, "first");
      const first = Y.encodeStateVector(other);
      other.getText("aside").insert(5, " second");
      const waiting = Y.encodeStateAsUpdate(other, first);
      other.destroy();
      return waiting;
    }
    /** Server state that waits: the build sets the row aside (the README, "Set-aside rows"). */
    const waitingRow = (d: Launch) =>
      d.replica.write((tx) => appendDocumentUpdate(tx, { pageId: "p", operationId: "waiting-row", bytes: secondHalf(), origin: "remote" }));

    it("an unsent row that waits for something the replica lacks: the body write neither repairs nor recovers", async () => {
      const { d } = await closedJoin();
      const [edit] = await d.edits();
      await d.replica.write((tx) =>
        appendDocumentEdit(tx, {
          pageId: "p",
          session: edit!.session,
          generation: edit!.generation,
          update: secondHalf(),
          typed: "",
          record: untold(),
          operationId: "waiting-row",
        }),
      );
      const before = (await d.allRows()).length;
      await d.download();
      expect((await d.allRows()).length).toBe(before);
      expect(await d.recovered()).toBeUndefined();
      expect((await d.edits()).map(({ typed }) => typed)).toEqual([" ipadtyped", ""]);
    });

    it("a row set aside: the body write repairs nothing, and the typing whose place is gone becomes recovery text with a naming row", async () => {
      const { d } = await closedJoin();
      await waitingRow(d);
      const before = await d.allRows();
      await d.download();
      const added = (await d.allRows()).slice(before.length);
      // The naming row alone, which only deletes: nothing followed the join.
      expect(added.map(({ bytes }) => Y.decodeUpdate(bytes).structs.length)).toEqual([0]);
      expect(await d.recovered()).toBe(" ipadtyped");
      expect((await d.edits()).map(({ typed }) => typed)).toEqual(["", ""]);
    });

    // Not followed, as half of a move can wait in such a row (`torn-repairs.test.ts`), and not lost: recovery text.
    const gone = [
      { what: "joins it away", act: (web: ReturnType<typeof browser>) => web.join(1), shown: "Alpha lineBeta line" },
      { what: "types into it and joins it away", act: typedThenJoined, shown: longer },
      { what: "deletes it", act: (web: ReturnType<typeof browser>) => web.remove(1), shown: "Alpha line" },
    ];
    for (const strict of [false, true])
      for (const { what, act, shown } of gone)
        for (const [when, stored] of [
          ["sent with the page closed", "closed"],
          ["the page opened before the send", "opened"],
          ["the body stored by an open session, and the page opened again before the send", "session"],
        ] as const)
          it(`with a row set aside, typing in a paragraph and the browser ${what}: recovery text once, ${when}${strict ? " (strict)" : ""}`, async () => {
            const { w, d, senderOnline } = await closedJoin({ strict, act });
            await waitingRow(d);
            if (stored === "session") {
              // The body alone, as the queue stores it under a session, which goes before it repairs.
              const { update } = w.server.snapshot("p");
              await d.replica.write((tx) => saveBody(tx, "p", update, w.catalog.generation));
              expect(await d.recovered()).toBeUndefined();
            } else await d.download();
            if (stored !== "closed") {
              const c = d.open();
              await d.settle();
              await w.time.advance(PROBE_INTERVAL);
              await d.settle();
              c.close();
              await d.settle();
            }
            d.sendContext.online = senderOnline;
            await d.send();
            await d.settle();
            const b = await reopen(w, d);
            expect(await d.rows()).toEqual([]);
            expect(b.text()).toEqual([shown]);
            expect(text(w)).toEqual([shown]);
            expect(await d.recovered()).toBe(" ipadtyped");
          });

    it("with a row set aside, a word of the browser's that Enter copied into a list the browser removes is not the person's: nothing is offered", async () => {
      const typing = (a: TestPane) => {
        const acks = a.batch([
          { type: "insert", at: { block: a.view!.blocks[0]!.ref, offset: "Alpha line".length }, text: "tea" },
          split(a, 2, "milk ".length),
        ]);
        expect(acks.map(({ status }) => status)).toEqual(["applied", "applied"]);
      };
      const { d } = await closedJoin({ seeded: [p("Alpha line"), list("One item", "milk tea")], typing, act: (web) => web.remove(1) });
      await waitingRow(d);
      await d.download();
      expect(await d.recovered()).toBeUndefined();
      expect((await d.edits()).map(({ typed }) => typed)).toEqual(["tea\n"]);
    });

    // Recovery text in the write that stores the body, with a row set aside as without one.
    for (const strict of [false, true])
      for (const { what, act } of gone.slice(1))
        for (const aside of [true, false])
          it(`${aside ? "with" : "without"} a row set aside, typing in a paragraph and the browser ${what}, the page open throughout: on the page or recovery text once${strict ? " (strict)" : ""}`, async () => {
            const w = await world(cleanup, undefined, { strict });
            seed(w, [p("Alpha line"), p("Beta line")]);
            const d = await w.launch();
            await d.download();
            if (aside) await waitingRow(d);
            const a = d.open();
            await d.settle();
            await w.time.advance(PROBE_INTERVAL);
            await d.settle();
            const senderOnline = d.sendContext.online;
            d.sendContext.online = () => false;
            d.setOnline(() => false);
            expect(a.type(" ipadtyped").status).toBe("applied");
            await d.settle();
            act(browser(w));
            await d.download();
            await d.settle();
            d.setOnline(() => true);
            d.sendContext.online = senderOnline;
            for (let i = 0; i < 3; i++) {
              await d.send();
              await w.time.advance(PROBE_INTERVAL);
              await d.settle();
            }
            expect(await d.rows()).toEqual([]);
            expect(a.text().join("\n")).toBe(text(w).join("\n"));
            expect(occurrences(text(w).join("\n"), " ipadtyped") + occurrences((await d.recovered()) ?? "", " ipadtyped")).toBe(1);
          });

    it("a build that a stored row breaks: the body write neither repairs nor recovers", async () => {
      // The check of every row's record reads the row's bytes, which nobody can here.
      const { d } = await closedJoin({ records: false });
      // A row of the page's own, after the typing, that no build can apply.
      const [edit] = await d.edits();
      await d.replica.write((tx) =>
        appendDocumentEdit(tx, {
          pageId: "p",
          session: edit!.session,
          generation: edit!.generation,
          update: Uint8Array.of(1, 2, 3, 4),
          typed: "",
          record: untold(),
          operationId: "broken-row",
        }),
      );
      const before = (await d.allRows()).length;
      await d.download();
      expect((await d.allRows()).length).toBe(before);
      expect(await d.recovered()).toBeUndefined();
      expect((await d.edits()).map(({ typed }) => typed)).toEqual([" ipadtyped", ""]);
    });

    it("while account recovery holds the replica, the body write leaves the rows as they are", async () => {
      const { d } = await closedJoin({ act: (web) => web.remove(1) });
      await d.replica.write((tx) => tx.run({ table: "sync_recovery" }, "INSERT INTO sync_recovery VALUES (1, 'session_expired', 'purge')"));
      const before = await d.allRows();
      await d.download();
      expect((await d.allRows()).map(({ operation_id }) => operation_id)).toEqual(before.map(({ operation_id }) => operation_id));
      expect(await d.recovered()).toBeUndefined();
    });
  });
});

describe("a read whose group is written after the catalog moved on (signed in again, or the server restored)", { timeout: 30_000 }, () => {
  /**
   * Calls `before` as the session hands a read and its repair to the journal (`queueRead`), and `after` once it has:
   * the catalog's change is written ahead of the group, and the typing behind it.
   */
  function aroundGroup(d: Launch, before: () => void, after: () => void) {
    const journal = d.drafts.journal as unknown as { queueRead: (...args: unknown[]) => Promise<void> };
    const queueRead = journal.queueRead.bind(journal);
    journal.queueRead = (...args: unknown[]) => {
      journal.queueRead = queueRead;
      before();
      const done = queueRead(...args);
      after();
      return done;
    };
    cleanup.push(async () => void (journal.queueRead = queueRead));
  }

  const cases = [
    {
      what: "the read brings the browser's typing, which needs no repair",
      act: (a: TestPane, web: ReturnType<typeof browser>) => {
        void a;
        web.extend(0, " webtext");
      },
      own: [] as string[],
    },
    {
      what: "the read's repair writes the iPad's typing again where the browser's join put its paragraph",
      act: (a: TestPane, web: ReturnType<typeof browser>) => {
        expect(a.type(" ipadtyped", 1).status).toBe("applied");
        web.join(1);
      },
      own: ["ipadtyped"],
    },
    {
      what: "the read's repair settles the iPad's join, which the browser made too",
      act: (a: TestPane, web: ReturnType<typeof browser>) => {
        expect(a.edit(join(a)).status).toBe("applied");
        web.join(1);
      },
      own: ["Beta"],
    },
  ];

  for (const { what, act, own } of cases) {
    for (const change of ["signed in again", "restored to before the browser's change"] as const) {
      it(`${what}; ${change}: the typing behind the group is kept, and the iPad's text shows once`, async () => {
        const w = await world(cleanup);
        seed(w, [p("Alpha line"), p("Beta line")]);
        const { d, a } = await opened(undefined, w);
        const backup = w.server.snapshot("p").update;
        d.setOnline(() => false);
        d.sendContext.online = () => false;
        act(a, browser(w));
        await d.settle();
        let changing: Promise<void> | undefined;
        let typed = "";
        aroundGroup(
          d,
          () => {
            if (change === "signed in again") changing = d.publish({ session: "session-2" });
            else {
              w.server.restoreGeneration(RESTORED, new Map([["p", backup]]));
              changing = d.publish({ generation: RESTORED });
            }
          },
          () => {
            typed = a.type(" qlate", 0).status;
          },
        );
        d.setOnline(() => true);
        await w.time.advance(PROBE_INTERVAL);
        await d.settle();
        await changing;
        await d.settle();
        expect(typed).toBe("applied");
        // The read arrived for the catalog before: left out, unless a repair made against it stays (signed in again).
        expect((await d.allRows()).filter(({ origin }) => origin === "remote")).toHaveLength(change === "signed in again" && own.length ? 1 : 0);
        d.sendContext.online = () => true;
        for (let i = 0; i < 4; i++) {
          await d.send();
          await w.time.advance(30_000);
          await d.settle();
        }
        const shown = text(w).join("\n");
        const recovered = (await d.recovered()) ?? "";
        if (change === "signed in again") {
          // As on `main`, where the read is not stored and the typing is reconciled: on the page.
          expect(occurrences(shown, "qlate"), JSON.stringify({ shown, recovered })).toBe(1);
          expect(occurrences(recovered, "qlate")).toBe(0);
        } else {
          // Typed after what the read brought, which the restored server lacks: recovery text, as typing after any
          // read the iPad stored before the restore is.
          expect(occurrences(shown, "qlate") + occurrences(recovered, "qlate"), JSON.stringify({ shown, recovered })).toBe(1);
        }
        for (const word of own) expect(occurrences(shown, word) + occurrences(recovered, word), JSON.stringify({ word, shown, recovered })).toBe(1);
        expect(await d.rows()).toEqual([]);
      });
    }
  }
});
