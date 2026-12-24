import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { openTracked, readStoredRows, type StoredRow } from "../../../src/document/edit/moves";
import { PROBE_INTERVAL } from "../../../src/document/edit/remote";
import { content, writeContent } from "../../../src/document/input/prototypeDocument";
import { DOCUMENT_FIELD, MoveTracker } from "../../../src/reuse/document";
import { author, paragraphs, world, type Launch } from "./session-fixture";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

/**
 * A page built again from its body and its rows, in the order the rows were stored (the README, "How a page is opened
 * again"): a read stored after the person's unsent join comes after it, as it did while the page was open.
 */

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const release of cleanup.splice(0).reverse()) await release();
});

const p = (value: string) => content.paragraph(null, value);
const fragmentOf = (doc: Y.Doc) => doc.getXmlFragment(DOCUMENT_FIELD);
const textIn = (doc: Y.Doc, index: number) => (fragmentOf(doc).get(index) as Y.XmlElement).get(0) as Y.XmlText;
const typeAtEnd = (doc: Y.Doc, index: number, value: string) => textIn(doc, index).insert(textIn(doc, index).length, value);
const join = (doc: Y.Doc, into: number, from: number) =>
  doc.transact(() => {
    typeAtEnd(doc, into, textIn(doc, from).toString());
    fragmentOf(doc).delete(from, 1);
  });

/** A page of some lines, and the rows an iPad stores while it is open: its own edits, and what it reads of a browser's. */
function stored(...lines: string[]) {
  const [ipad, web] = [new Y.Doc({ gc: false }), new Y.Doc()];
  // What both write at one place stands in the order of their IDs.
  [ipad.clientID, web.clientID] = [3, 2];
  cleanup.push(async () => [ipad, web].forEach((doc) => doc.destroy()));
  const seed = new Y.Doc();
  writeContent(fragmentOf(seed), lines.map(p));
  const body = Y.encodeStateAsUpdate(seed);
  seed.destroy();
  for (const doc of [ipad, web]) Y.applyUpdate(doc, body);
  const rows: StoredRow[] = [];
  const add = (row: Omit<StoredRow, "sequence">) => rows.push({ ...row, sequence: rows.length + 1 });
  const written = (doc: Y.Doc, edit: (doc: Y.Doc) => void) => {
    const before = Y.encodeStateVector(doc);
    const deleted: Uint8Array[] = [];
    const note = (update: Uint8Array) => deleted.push(update);
    doc.on("update", note);
    edit(doc);
    doc.off("update", note);
    return { update: Y.mergeUpdates(deleted), before };
  };
  return {
    body,
    rows,
    /** The person edits; `sent`: the server has taken the row. */
    edits: (edit: (doc: Y.Doc) => void, sent = false) => add({ bytes: written(ipad, edit).update, origin: "local", acknowledged: sent ? 1 : 0, server: false }),
    browser: (edit: (doc: Y.Doc) => void) => written(web, edit).update,
    /** The same in a tab that has read nothing since the page's first state: it arrives after all the browser did before. */
    oldTab: (edit: (doc: Y.Doc) => void) => {
      const tab = new Y.Doc();
      tab.clientID = 1;
      Y.applyUpdate(tab, body);
      Y.applyUpdate(web, written(tab, edit).update);
      tab.destroy();
    },
    /** The iPad reads what the browser has. */
    reads: () => {
      const update = Y.encodeStateAsUpdate(web, Y.encodeStateVector(ipad));
      Y.applyUpdate(ipad, update);
      add({ bytes: update, origin: "remote", acknowledged: 1, server: false });
    },
    /** The rows as if they had been stored the other way round. */
    reversed: () => [...rows].reverse().map((row, index) => ({ ...row, sequence: index + 1 })),
  };
}

/** Builds the page and returns the sequences of its rows in the order the tracker met them. */
function opened(body: Uint8Array | undefined, rows: readonly StoredRow[]) {
  const order: number[] = [];
  const met = (bytes: Uint8Array) => {
    const { sequence } = rows.find((row) => row.bytes === bytes)!;
    if (order.at(-1) !== sequence) order.push(sequence);
  };
  const { replay, acknowledged } = MoveTracker.prototype;
  const spies = [
    vi.spyOn(MoveTracker.prototype, "replay").mockImplementation(function (this: MoveTracker, bytes, apply) {
      met(bytes);
      return replay.call(this, bytes, apply) as never;
    }),
    vi.spyOn(MoveTracker.prototype, "acknowledged").mockImplementation(function (this: MoveTracker, bytes) {
      met(bytes);
      acknowledged.call(this, bytes);
    }),
  ];
  try {
    const page = openTracked(body, rows);
    cleanup.push(async () => page.doc.destroy());
    return { ...page, order };
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}

describe("the order in which a page's rows are applied", () => {
  it("what the server holds, then the unsent rows, on a page that has read nothing since the first of them", () => {
    const page = stored("alpha", "second", "third");
    page.edits((doc) => typeAtEnd(doc, 0, " sent"), true);
    page.browser((doc) => typeAtEnd(doc, 0, " theirs"));
    page.reads();
    page.edits((doc) => join(doc, 1, 2));
    page.edits((doc) => typeAtEnd(doc, 1, " mine"));
    const { order, doc, known } = opened(page.body, page.rows);
    expect(order).toEqual([1, 2, 3, 4]);
    expect(paragraphs(doc)).toEqual(["alpha theirs sent", "secondthird mine"]);
    expect(Y.equalSnapshots(known!, opened(page.body, page.rows.slice(0, 2)).known!)).toBe(true);
  });

  it("a read after the unsent rows that were stored before it, and the later ones after the read", () => {
    const page = stored("alpha", "second", "third");
    page.edits((doc) => join(doc, 0, 1));
    page.browser((doc) => typeAtEnd(doc, 2, " theirs"));
    page.reads();
    page.edits((doc) => typeAtEnd(doc, 1, " mine"));
    page.browser((doc) => typeAtEnd(doc, 0, " more"));
    page.reads();
    const { order, doc } = opened(page.body, page.rows);
    expect(order).toEqual([1, 2, 3, 4]);
    expect(paragraphs(doc)).toEqual(["alpha moresecond", "third theirs mine"]);
  });

  it("an unsent row after the later one it builds on, and the unsent rows behind it no earlier", () => {
    const page = stored("alpha", "second", "third");
    page.browser((doc) => typeAtEnd(doc, 0, " theirs"));
    page.reads();
    page.edits((doc) => typeAtEnd(doc, 0, " mine"));
    page.edits((doc) => typeAtEnd(doc, 2, " too"));
    page.browser((doc) => typeAtEnd(doc, 1, " more"));
    page.reads();
    // The text the first unsent row builds on is stored last: a newer body came without it, and a read brought it back.
    const [theirs, mine, too, more] = page.rows.map((row) => row.bytes);
    const rows = [mine, too, more, theirs].map((bytes, index) => {
      const row = page.rows.find((one) => one.bytes === bytes)!;
      return { ...row, sequence: index + 1 };
    });
    const { order, doc, broken } = opened(page.body, rows);
    expect(broken).toBe(false);
    expect(order).toEqual([3, 4, 1, 2]);
    expect(paragraphs(doc)).toEqual(["alpha theirs mine", "second more", "third too"]);
  });

  const typed = (doc: Y.Doc) => typeAtEnd(doc, 0, " theirs");
  it.each<[string, (doc: Y.Doc) => void, (doc: Y.Doc) => void, string[]]>([
    ["the text it follows", typed, (doc) => typeAtEnd(doc, 0, " mine"), ["alpha theirs mine", "second"]],
    ["the text it is before", (doc) => textIn(doc, 0).insert(0, "theirs "), (doc) => textIn(doc, 0).insert(0, "mine "), ["mine theirs alpha", "second"]],
    [
      "the paragraph it is in",
      (doc) => {
        const paragraph = new Y.XmlElement("paragraph");
        paragraph.insert(0, [new Y.XmlText()]);
        fragmentOf(doc).insert(2, [paragraph]);
      },
      (doc) => textIn(doc, 2).insert(0, "mine"),
      ["alpha", "second", "mine"],
    ],
    ["the text it deletes", typed, (doc) => textIn(doc, 0).delete("alpha".length, " theirs".length), ["alpha", "second"]],
  ])("an unsent row after the later one that brings %s", (_, theirs, mine, lines) => {
    const page = stored("alpha", "second");
    page.browser(theirs);
    page.reads();
    page.edits(mine);
    const { order, doc } = opened(page.body, page.reversed());
    expect(order).toEqual([2, 1]);
    expect(paragraphs(doc)).toEqual(lines);
  });

  it("an unsent row after a later one that holds what this iPad wrote before it", () => {
    const page = stored("alpha", "second");
    page.edits((doc) => typeAtEnd(doc, 0, " sent"), true);
    page.edits((doc) => typeAtEnd(doc, 1, " mine"));
    const { order, doc } = opened(page.body, page.reversed());
    expect(order).toEqual([2, 1]);
    expect(paragraphs(doc)).toEqual(["alpha sent", "second mine"]);
  });

  it("an unsent row that lacks a part of what this iPad wrote after the later one that holds it", () => {
    const page = stored("alpha", "second", "third");
    page.edits((doc) => typeAtEnd(doc, 0, " mine"));
    page.edits((doc) => typeAtEnd(doc, 1, " sent"), true);
    page.edits((doc) => typeAtEnd(doc, 2, " too"));
    const [first, sent, last] = page.rows as [StoredRow, StoredRow, StoredRow];
    const { order, doc } = opened(page.body, [{ ...first, bytes: Y.mergeUpdates([first.bytes, last.bytes]) }, sent]);
    expect(order).toEqual([2, 1]);
    expect(paragraphs(doc)).toEqual(["alpha mine", "second sent", "third too"]);
  });

  it("an unsent row with text that is collected in its place", () => {
    const page = stored("alpha", "second");
    const collected = new Y.Doc();
    Y.applyUpdate(collected, page.body);
    typeAtEnd(collected, 0, " gone");
    fragmentOf(collected).delete(0, 1);
    const bytes = Y.encodeStateAsUpdate(collected, Y.encodeStateVectorFromUpdate(page.body));
    collected.destroy();
    expect(Y.decodeUpdate(bytes).structs.some((struct) => struct instanceof Y.GC)).toBe(true);
    page.browser((doc) => typeAtEnd(doc, 1, " theirs"));
    page.reads();
    const rows = [
      { ...page.rows[0]!, bytes, origin: "local", acknowledged: 0 },
      { ...page.rows[0]!, sequence: 2 },
    ];
    const { order, doc } = opened(page.body, rows);
    expect(order).toEqual([1, 2]);
    expect(paragraphs(doc)).toEqual(["second theirs"]);
  });

  it("an unsent row that cannot be read last, so that the page still shows what the server holds", () => {
    const page = stored("alpha", "second");
    page.edits((doc) => typeAtEnd(doc, 0, " mine"));
    page.browser((doc) => typeAtEnd(doc, 1, " theirs"));
    page.reads();
    page.rows[0]!.bytes = new Uint8Array([1, 2, 3]);
    const { doc, broken, known } = opened(page.body, page.rows);
    expect(broken).toBe(true);
    expect(paragraphs(doc)).toEqual(["alpha", "second theirs"]);
    expect(known).toBeDefined();
  });

  it("the unsent row stays unknown to the server, wherever it is applied", () => {
    const page = stored("alpha", "second", "third");
    page.edits((doc) => join(doc, 0, 1));
    page.browser((doc) => join(doc, 1, 2));
    page.reads();
    const { known, doc } = opened(page.body, page.rows);
    const server = new Y.Doc({ gc: false });
    for (const bytes of [page.body, page.rows[1]!.bytes]) Y.applyUpdate(server, bytes);
    expect(Y.equalSnapshots(known!, Y.snapshot(server))).toBe(true);
    expect(Y.equalSnapshots(known!, Y.snapshot(doc))).toBe(false);
    server.destroy();
  });
});

describe("a line the person moved, unsent, on a page opened again after a read that deleted it", () => {
  const after = (person: (doc: Y.Doc) => void, browser: (doc: Y.Doc) => void) => {
    const page = stored("alpha", "second", "third");
    page.edits(person);
    page.browser(browser);
    page.reads();
    const { doc, tracker, known } = opened(page.body, page.rows);
    tracker.repair(known!);
    return paragraphs(doc);
  };

  it("shows once when the browser joined it to the same line", () => {
    expect(
      after(
        (doc) => join(doc, 0, 1),
        (doc) => join(doc, 0, 1),
      ),
    ).toEqual(["alphasecond", "third"]);
  });

  it("shows once, where the browser put it, when the browser moved it elsewhere", () => {
    expect(
      after(
        (doc) => join(doc, 0, 1),
        (doc) => join(doc, 2, 1),
      ),
    ).toEqual(["alpha", "thirdsecond"]);
  });

  it("stays deleted when the browser deleted it", () => {
    expect(
      after(
        (doc) => join(doc, 0, 1),
        (doc) => fragmentOf(doc).delete(1, 1),
      ),
    ).toEqual(["alpha", "third"]);
  });

  it("stays where the person put it when a browser moved it into a line that was gone, so that it shows nowhere else", () => {
    const page = stored("alpha", "second", "third");
    page.edits((doc) => join(doc, 0, 1));
    page.browser((doc) => fragmentOf(doc).delete(2, 1));
    page.oldTab((doc) => join(doc, 2, 1));
    page.reads();
    const { doc, tracker, known } = opened(page.body, page.rows);
    tracker.repair(known!);
    expect(paragraphs(doc)).toEqual(["alphasecond"]);
  });

  it("keeps what the browser typed into it", () => {
    expect(
      after(
        (doc) => join(doc, 0, 1),
        (doc) => typeAtEnd(doc, 1, " theirs"),
      ),
    ).toEqual(["alphasecond theirs", "third"]);
  });
});

/** A page of three lines open on the iPad, and a browser that has read it. */
async function scene() {
  const w = await world(cleanup);
  const seed = new Y.Doc();
  writeContent(fragmentOf(seed), ["alpha", "second", "third"].map(p));
  w.server.web("p", Y.encodeStateAsUpdate(seed));
  seed.destroy();
  const web = author();
  cleanup.push(async () => web.destroy());
  web.receive(w.server.snapshot("p").update);
  const d = await w.launch();
  await d.download();
  const pane = d.open();
  await d.settle();
  // The person joins "second" to "alpha"; nothing is sent yet.
  d.sendContext.online = () => false;
  expect(pane.edit({ type: "joinBackward", at: { block: pane.view!.blocks[1]!.ref, offset: 0 } }).status).toBe("applied");
  await d.settle();
  expect(pane.text()).toEqual(["alphasecond", "third"]);
  const browser = (edit: (doc: Y.Doc) => void) => {
    const before = Y.encodeStateVector(web.doc);
    web.doc.transact(() => edit(web.doc));
    w.server.web("p", Y.encodeStateAsUpdate(web.doc, before));
  };
  /** The iPad reads the page, and the app is killed once the read is stored, before the row of its repair is. */
  const killedAfterRead = async () => {
    const write = d.replica.write.bind(d.replica);
    let killed = false;
    d.replica.write = ((run: Parameters<typeof write>[0]) => {
      const result = write(run);
      if (!killed) void result.then(d.kill, d.kill);
      killed = true;
      return result;
    }) as typeof d.replica.write;
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    expect(killed).toBe(true);
  };
  const finish = async (now: Launch) => {
    for (let i = 0; i < 3; i++) {
      await now.send();
      await w.time.advance(PROBE_INTERVAL);
      await now.settle();
    }
    expect(await now.rows()).toEqual([]);
    return paragraphs(w.server.doc("p"));
  };
  return { w, d, pane, browser, killedAfterRead, finish };
}

describe("the app is killed after a read is stored and before its repair is", () => {
  const cases: [string, (doc: Y.Doc) => void, string[]][] = [
    ["a line the browser joined too shows once", (doc) => join(doc, 0, 1), ["alphasecond", "third"]],
    ["a line the browser moved elsewhere shows there", (doc) => join(doc, 2, 1), ["alpha", "thirdsecond"]],
    // Typing elsewhere, too: a read that brings only a deletion the page has made itself is not stored.
    [
      "a line the browser deleted stays deleted",
      (doc) => {
        fragmentOf(doc).delete(1, 1);
        typeAtEnd(doc, 1, " theirs");
      },
      ["alpha", "third theirs"],
    ],
  ];
  it.each(cases)("%s, when the page is opened again", async (_, edit, lines) => {
    const { w, browser, killedAfterRead, finish } = await scene();
    browser(edit);
    await killedAfterRead();
    const now = await w.launch();
    const rows = await now.replica.readSnapshot((tx) => readStoredRows(tx, "p"));
    expect(rows.map(({ origin, acknowledged }) => [origin, acknowledged])).toEqual([
      ["local", 0],
      ["remote", 1],
    ]);
    const pane = now.open();
    await now.settle();
    expect(pane.text()).toEqual(lines);
    expect(await finish(now)).toEqual(lines);
    expect(pane.text()).toEqual(lines);
  });

  it.each(cases)("%s, when the row leaves with the page closed", async (_, edit, lines) => {
    const { w, browser, killedAfterRead, finish } = await scene();
    browser(edit);
    await killedAfterRead();
    expect(await finish(await w.launch())).toEqual(lines);
  });
});
