import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { openTracked, readStoredRows, type StoredRow } from "../../../src/document/edit/moves";
import { PROBE_INTERVAL } from "../../../src/document/edit/remote";
import { content, writeContent } from "../../../src/document/input/prototypeDocument";
import { DOCUMENT_FIELD, MoveTracker } from "../../../src/reuse/document";
import { refuse } from "./fake-server";
import { author, paragraphs, world, type Launch } from "./session-fixture";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

/**
 * A page built again from its body and its rows (the README, "How a page is opened again"): what the server holds comes
 * first, and the moves the person's unsent rows made are taken from a second build, in the order they were made, where a
 * read that deletes the line of an unsent join comes after the join, as it did while the page was open.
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
    /** The rows as if the first had been stored last. */
    firstLast: () => [...rows.slice(1), rows[0]!].map((row, index) => ({ ...row, sequence: index + 1 })),
  };
}

/**
 * Builds the page and returns the sequences of its rows in the order the page's own tracker met them (`order`), and the
 * tracker of the second build (`stored`), when there was one.
 */
function opened(body: Uint8Array | undefined, rows: readonly StoredRow[]) {
  const orders = new Map<MoveTracker, number[]>();
  const met = (tracker: MoveTracker, bytes: Uint8Array) => {
    const { sequence } = rows.find((row) => row.bytes === bytes)!;
    let order = orders.get(tracker);
    if (!order) orders.set(tracker, (order = []));
    if (order.at(-1) !== sequence) order.push(sequence);
  };
  const { replay, acknowledged } = MoveTracker.prototype;
  const spies = [
    vi.spyOn(MoveTracker.prototype, "replay").mockImplementation(function (this: MoveTracker, bytes, apply) {
      met(this, bytes);
      return replay.call(this, bytes, apply) as never;
    }),
    vi.spyOn(MoveTracker.prototype, "acknowledged").mockImplementation(function (this: MoveTracker, bytes) {
      met(this, bytes);
      acknowledged.call(this, bytes);
    }),
  ];
  try {
    const page = openTracked(body, rows);
    cleanup.push(async () => page.doc.destroy());
    const [stored, ...more] = [...orders].filter(([tracker]) => tracker !== page.tracker).map(([, order]) => order);
    expect(more).toEqual([]);
    return { ...page, order: orders.get(page.tracker) ?? [], stored };
  } finally {
    for (const spy of spies) spy.mockRestore();
  }
}

describe("the order in which a page's rows are applied", () => {
  it("what the server holds, then the unsent rows, and nothing else when those delete nothing", () => {
    const page = stored("alpha", "second", "third");
    page.edits((doc) => typeAtEnd(doc, 0, " sent"), true);
    page.browser((doc) => typeAtEnd(doc, 0, " theirs"));
    page.reads();
    page.edits((doc) => typeAtEnd(doc, 1, " mine"));
    page.edits((doc) => typeAtEnd(doc, 2, " too"));
    const { order, stored: again, doc, known } = opened(page.body, page.rows);
    expect(order).toEqual([1, 2, 3, 4]);
    expect(again).toBeUndefined();
    expect(paragraphs(doc)).toEqual(["alpha theirs sent", "second mine", "third too"]);
    expect(Y.equalSnapshots(known!, opened(page.body, page.rows.slice(0, 2)).known!)).toBe(true);
  });

  it("nothing else either when the server holds none of the rows", () => {
    const page = stored("alpha", "second", "third");
    page.edits((doc) => join(doc, 1, 2));
    page.edits((doc) => typeAtEnd(doc, 1, " mine"));
    const { order, stored: again, doc } = opened(page.body, page.rows);
    expect(order).toEqual([1, 2]);
    expect(again).toBeUndefined();
    expect(paragraphs(doc)).toEqual(["alpha", "secondthird mine"]);
  });

  it("its moves from a build that takes what the server holds after the unsent rows that do not build on it", () => {
    const page = stored("alpha", "second", "third");
    page.edits((doc) => join(doc, 0, 1));
    page.browser((doc) => typeAtEnd(doc, 2, " theirs"));
    page.reads();
    page.edits((doc) => typeAtEnd(doc, 1, " mine"));
    page.browser((doc) => typeAtEnd(doc, 0, " more"));
    page.reads();
    const { order, stored: again, doc } = opened(page.body, page.rows);
    expect(order).toEqual([2, 4, 1, 3]);
    expect(again).toEqual([1, 2, 3, 4]);
    expect(paragraphs(doc)).toEqual(["alpha moresecond", "third theirs mine"]);
  });

  it("wherever they are stored: an edit made while a read is being written is stored after it", () => {
    const page = stored("alpha", "second", "third");
    page.edits((doc) => join(doc, 0, 1));
    page.browser((doc) => join(doc, 0, 1));
    page.reads();
    const { order, stored: again, tracker, known, doc } = opened(page.body, page.firstLast());
    expect(order).toEqual([1, 2]);
    expect(again).toEqual([2, 1]);
    tracker.repair(known!);
    expect(paragraphs(doc)).toEqual(["alphasecond", "third"]);
  });

  it("an unsent row after the one it builds on, and the unsent rows behind it no earlier", () => {
    const page = stored("alpha", "second", "third");
    page.browser((doc) => typeAtEnd(doc, 0, " theirs"));
    page.reads();
    page.edits((doc) => typeAtEnd(doc, 0, " mine"));
    page.edits((doc) => textIn(doc, 2).delete(0, 1));
    page.browser((doc) => typeAtEnd(doc, 1, " more"));
    page.reads();
    // The text the first unsent row builds on is stored last: a newer body came without it, and a read brought it back.
    const [theirs, mine, deleted, more] = page.rows.map((row) => row.bytes);
    const inOrder = (...all: (Uint8Array | undefined)[]) =>
      all.map((bytes, index) => ({ ...page.rows.find((row) => row.bytes === bytes)!, sequence: index + 1 }));
    const { order, stored: again, doc, broken } = opened(page.body, inOrder(mine, deleted, more, theirs));
    expect(broken).toBe(false);
    expect(order).toEqual([3, 4, 1, 2]);
    expect(again).toEqual([3, 4, 1, 2]);
    expect(paragraphs(doc)).toEqual(["alpha theirs mine", "second more", "hird"]);
    // The other way round only the row that waits is after what the server holds.
    expect(opened(page.body, inOrder(deleted, mine, more, theirs)).stored).toEqual([1, 3, 4, 2]);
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
    // An unsent row that deletes something, for without one there is no second build.
    page.edits((doc) => textIn(doc, 1).delete(0, 1));
    const { order, stored: again, doc } = opened(page.body, page.firstLast());
    expect(order).toEqual([3, 1, 2]);
    expect(again).toEqual([3, 1, 2]);
    expect(paragraphs(doc)).toEqual(lines.map((line, index) => (index === 1 ? line.slice(1) : line)));
  });

  it("an unsent row after the later one that brings a part of the text it deletes", () => {
    const page = stored("alpha", "second");
    page.browser((doc) => typeAtEnd(doc, 0, " the"));
    page.reads();
    page.browser((doc) => typeAtEnd(doc, 0, "irs"));
    page.reads();
    page.edits((doc) => textIn(doc, 0).delete("alpha".length, " theirs".length));
    const [part, rest, deletes] = page.rows as [StoredRow, StoredRow, StoredRow];
    const rows = [part, deletes, rest].map((row, index) => ({ ...row, sequence: index + 1 }));
    const { stored: again, doc } = opened(page.body, rows);
    expect(again).toEqual([1, 3, 2]);
    expect(paragraphs(doc)).toEqual(["alpha", "second"]);
  });

  it("an unsent row after a later one that holds what this iPad wrote before it", () => {
    const page = stored("alpha", "second", "third");
    page.edits((doc) => typeAtEnd(doc, 0, " sent"), true);
    page.edits((doc) => join(doc, 1, 2));
    const { order, stored: again, doc } = opened(page.body, page.firstLast());
    expect(order).toEqual([2, 1]);
    expect(again).toEqual([2, 1]);
    expect(paragraphs(doc)).toEqual(["alpha sent", "secondthird"]);
  });

  it("an unsent row that lacks a part of what this iPad wrote after the later one that holds it", () => {
    const page = stored("alpha", "second", "third");
    page.edits((doc) => typeAtEnd(doc, 0, " mine"));
    page.edits((doc) => typeAtEnd(doc, 1, " sent"), true);
    page.edits((doc) => {
      typeAtEnd(doc, 2, " too");
      textIn(doc, 2).delete(0, 1);
    });
    const [first, sent, last] = page.rows as [StoredRow, StoredRow, StoredRow];
    const { order, stored: again, doc } = opened(page.body, [{ ...first, bytes: Y.mergeUpdates([first.bytes, last.bytes]) }, sent]);
    expect(order).toEqual([2, 1]);
    expect(again).toEqual([2, 1]);
    expect(paragraphs(doc)).toEqual(["alpha mine", "second sent", "hird too"]);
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
    const { stored: again, doc } = opened(page.body, rows);
    expect(again).toEqual([1, 2]);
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

  it("an unsent row that carries server state where it is stored: it holds what other replicas wrote", () => {
    const page = stored("alpha", "second", "third");
    // The iPad gave back a browser's move that the server had lost, and the server took that row; then it lost the row, and
    // another tab's move of the same line is to be given back.
    page.edits((doc) => join(doc, 0, 1), true);
    page.oldTab((doc) => join(doc, 2, 1));
    page.reads();
    page.edits((doc) => textIn(doc, 0).delete(0, 1));
    const [first, second, deletes] = page.rows as [StoredRow, StoredRow, StoredRow];
    const { doc, tracker } = opened(page.body, [first, { ...second, origin: "local", acknowledged: 0, server: true }, deletes]);
    const server = new Y.Doc({ gc: false });
    for (const bytes of [page.body, second.bytes]) Y.applyUpdate(server, bytes);
    tracker.repair(Y.snapshot(server));
    server.destroy();
    expect(paragraphs(doc)).toEqual(["lpha", "thirdsecond"]);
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

  const gone = (doc: Y.Doc, index: number) => {
    // The person selects the line's text and deletes it, then takes the empty line with Backspace.
    textIn(doc, index).delete(0, textIn(doc, index).length);
    fragmentOf(doc).delete(index, 1);
  };

  // With the unsent rows applied before the read, the browser's move of a line that this iPad had deleted cannot be told
  // from typing, and what was moved with it goes: the two below ended without "second", the first without " mine" as well.
  it("keeps what the person typed into another line that the browser moved behind a line the person deleted", () => {
    expect(
      after(
        (doc) => {
          typeAtEnd(doc, 1, " mine");
          gone(doc, 0);
        },
        (doc) => {
          join(doc, 2, 0);
          join(doc, 1, 0);
        },
      ),
    ).toEqual(["thirdalphasecond mine"]);
  });

  it("keeps a line nobody deleted when the browser joined it to a line the person deleted", () => {
    expect(
      after(
        (doc) => {
          gone(doc, 2);
          gone(doc, 0);
        },
        (doc) => {
          join(doc, 1, 2);
          join(doc, 0, 1);
        },
      ).join("|"),
    ).toContain("second");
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

/** A page of some lines open on the iPad, and a browser that has read it. */
async function page(lines: string[]) {
  const w = await world(cleanup);
  const seed = new Y.Doc();
  writeContent(fragmentOf(seed), lines.map(p));
  w.server.web("p", Y.encodeStateAsUpdate(seed));
  seed.destroy();
  const web = author();
  cleanup.push(async () => web.destroy());
  web.receive(w.server.snapshot("p").update);
  const d = await w.launch();
  await d.download();
  const pane = d.open();
  await d.settle();
  const browser = (edit: (doc: Y.Doc) => void) => {
    web.receive(w.server.snapshot("p").update);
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
    for (let i = 0; i < 4; i++) {
      now.drafts.sender.resume();
      await now.send();
      await w.time.advance(PROBE_INTERVAL);
      await now.settle();
    }
    expect(await now.rows()).toEqual([]);
    return paragraphs(w.server.doc("p"));
  };
  return { w, d, pane, browser, killedAfterRead, finish };
}

/** A page of three lines where the person has joined "second" to "alpha"; nothing is sent yet. */
async function scene() {
  const found = await page(["alpha", "second", "third"]);
  const { d, pane } = found;
  d.sendContext.online = () => false;
  expect(pane.edit({ type: "joinBackward", at: { block: pane.view!.blocks[1]!.ref, offset: 0 } }).status).toBe("applied");
  await d.settle();
  expect(pane.text()).toEqual(["alphasecond", "third"]);
  return found;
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

it.each(["closed", "killed"] as const)("a line joined here while the read that deletes it is being stored shows once, on a page %s then", async (how) => {
  const { w, d, pane, browser, finish } = await page(["alpha", "second", "third"]);
  d.sendContext.online = () => false;
  browser((doc) => join(doc, 0, 1));
  const write = d.replica.write.bind(d.replica);
  let writes = 0;
  d.replica.write = ((run: Parameters<typeof write>[0]) => {
    const result = write(run);
    // The read is on its way to the disk and the page still shows the line. The next write is the row of the join.
    if (++writes === 1) expect(pane.edit({ type: "joinBackward", at: { block: pane.view!.blocks[1]!.ref, offset: 0 } }).status).toBe("applied");
    else if (writes === 2 && how === "killed") void result.then(d.kill, d.kill);
    return result;
  }) as typeof d.replica.write;
  await w.time.advance(PROBE_INTERVAL);
  await d.settle();
  if (how === "closed") pane.close();
  await d.settle();
  const now = how === "killed" ? await w.launch() : d;
  const rows = await now.replica.readSnapshot((tx) => readStoredRows(tx, "p"));
  expect(rows.map(({ origin }) => origin).slice(0, 2)).toEqual(["remote", "local"]);
  now.sendContext.online = () => true;
  const again = now.open();
  await now.settle();
  expect(await finish(now)).toEqual(["alphasecond", "third"]);
  expect(again.text()).toEqual(["alphasecond", "third"]);
});

/**
 * The stored read brings the deletion of the line the person moved, and it is the person's own: the server had taken the
 * row, and no row says so. A copy that went for it when the page opens would be the only one, for everyone.
 */
describe("the server takes a row and its reply is lost, and a read brings what someone typed elsewhere", () => {
  it.each([
    ["the join", "joinBackward", 0, ["alphasecond", "third"], "closed"],
    ["the join", "joinBackward", 0, ["alphasecond", "third"], "killed"],
    ["the Enter", "split", 3, ["alpha", "sec", "ond", "third"], "closed"],
    ["the Enter", "split", 3, ["alpha", "sec", "ond", "third"], "killed"],
  ] as const)("%s (%s at %i) stays on the page opened again: %j, %s", async (_, type, offset, lines, how) => {
    const { w, d, pane, browser, finish } = await page(["alpha", "second", "third"]);
    expect(pane.edit({ type, at: { block: pane.view!.blocks[1]!.ref, offset } }).status).toBe("applied");
    await d.settle();
    w.fault.send = () => "lose";
    await d.send();
    expect(paragraphs(w.server.doc("p"))).toEqual(lines);
    browser((doc) => typeAtEnd(doc, lines.length - 1, " theirs"));
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    expect((await d.rows()).length).toBeGreaterThan(0);
    if (how === "killed") d.kill();
    else pane.close();
    await d.settle();
    w.fault.send = undefined;
    const now = how === "killed" ? await w.launch() : d;
    const ends = [...lines.slice(0, -1), "third theirs"];
    const again = now.open();
    await now.settle();
    expect(again.text()).toEqual(ends);
    expect(await finish(now)).toEqual(ends);
    expect(again.text()).toEqual(ends);
  });

  it("and on a page that is built again while it is open, although it had read the server before", async () => {
    const { w, d, pane, browser, finish } = await page(["alpha", "second", "third"]);
    expect(pane.edit({ type: "joinBackward", at: { block: pane.view!.blocks[1]!.ref, offset: 0 } }).status).toBe("applied");
    await d.settle();
    w.fault.send = () => "lose";
    await d.send();
    browser((doc) => typeAtEnd(doc, 1, " theirs"));
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    // The iPad is offline: nothing is sent, and the page reads nothing.
    d.sendContext.online = () => false;
    w.fault.changes = w.fault.snapshot = () => refuse(500, "internal");
    // Without its head the page is built again from its rows.
    const seen: string[] = [];
    d.sessions.session("p")!.subscribe(({ status }) => seen.push(status));
    await d.replica.write((tx) => tx.run({ table: "document_heads", key: "p" }, "DELETE FROM document_heads WHERE page_id = 'p'"));
    await d.settle();
    expect(seen).toContain("loading");
    expect(pane.text()).toEqual(["alphasecond", "third theirs"]);
    w.fault.send = w.fault.changes = w.fault.snapshot = undefined;
    d.sendContext.online = () => true;
    expect(await finish(d)).toEqual(["alphasecond", "third theirs"]);
  });
});

describe("lines that a browser joined to lines the person had deleted, unsent", () => {
  type Pane = Awaited<ReturnType<typeof page>>["pane"];
  const at = (pane: Pane, line: string) => pane.text().findIndex((text) => text.startsWith(line));
  /** The person selects the line's text and deletes it, then takes the empty line with Backspace. */
  const removes = (pane: Pane, line: string) => {
    const block = pane.view!.blocks[at(pane, line)]!.ref;
    expect(pane.edit({ type: "delete", range: { from: { block, offset: 0 }, to: { block, offset: line.length } } }).status).toBe("applied");
    expect(pane.edit({ type: "joinBackward", at: { block, offset: 0 } }).status).toBe("applied");
  };
  const cases: [string, string[], (pane: Pane) => void, (doc: Y.Doc) => void, string][] = [
    [
      "what the person typed into one of them",
      ["title", "alpha", "bravo", "charlie"],
      (pane) => {
        expect(pane.type(" typed here", at(pane, "bravo")).status).toBe("applied");
        removes(pane, "alpha");
      },
      (doc) => {
        join(doc, 3, 1);
        join(doc, 2, 1);
      },
      "bravo typed here",
    ],
    [
      "one that nobody deleted",
      ["title", "alpha", "bravo", "charlie", "delta"],
      (pane) => {
        removes(pane, "alpha");
        removes(pane, "charlie");
      },
      (doc) => {
        join(doc, 2, 3);
        join(doc, 1, 2);
      },
      "bravo",
    ],
  ];
  it.each(cases.flatMap((one) => (["closed", "killed"] as const).map((how) => [one[0], how, one] as const)))(
    "%s stays on the page opened again (%s)",
    async (_, how, [, lines, person, edit, kept]) => {
      const { w, d, pane, browser, finish } = await page(lines);
      d.sendContext.online = () => false;
      person(pane);
      await d.settle();
      browser(edit);
      await w.time.advance(PROBE_INTERVAL);
      await d.settle();
      if (how === "killed") d.kill();
      else pane.close();
      await d.settle();
      const now = how === "killed" ? await w.launch() : d;
      now.sendContext.online = () => true;
      const again = now.open();
      await now.settle();
      expect((await finish(now)).join("|")).toContain(kept);
      expect(again.text().join("|")).toContain(kept);
    },
  );
});
