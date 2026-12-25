import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { PROBE_INTERVAL } from "../../../src/document/edit/remote";
import { content, writeContent } from "../../../src/document/input/prototypeDocument";
import { DOCUMENT_FIELD, MoveTracker } from "../../../src/reuse/document";
import { refuse } from "./fake-server";
import { author, paragraphs, world, type Launch, type TestPane } from "./session-fixture";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

/**
 * What the sender and the journal still get wrong after the server lost text, found by the loss walks and shrunk (the
 * README, "Not yet supported"). Each FAULT fails at its last expectations; the test beside it shows that everything
 * before them happens as described, and how the text comes back.
 */
vi.mock("expo-crypto", () => ({
  getRandomValues: (bytes: Uint8Array) => {
    bytes.set(randomBytes(bytes.length));
    return bytes;
  },
}));
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});
const EDITABLE = { status: "open", readOnly: null };
const failing = () => refuse(500, "internal");
const textAt = (doc: Y.Doc, index: number) => (doc.getXmlFragment(DOCUMENT_FIELD).get(index) as Y.XmlElement).get(0) as Y.XmlText;
type Browser = ReturnType<typeof author>;

async function start(first: string[], strict: boolean) {
  const w = await world(cleanup, undefined, { strict });
  const peer = new Y.Doc();
  writeContent(
    peer.getXmlFragment(DOCUMENT_FIELD),
    first.map((value) => content.paragraph(null, value)),
  );
  w.server.web("p", Y.encodeStateAsUpdate(peer));
  peer.destroy();
  const d = await w.launch();
  await d.download();
  const pull = async () => {
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
  };
  return {
    w,
    d,
    pull,
    text: () => paragraphs(w.server.doc("p")),
    state: () => d.sessions.session("p")?.state,
    browser() {
      const one = author();
      cleanup.push(async () => one.destroy());
      one.receive(w.server.snapshot("p").update);
      return one;
    },
    /** One browser change to the paragraph that starts with `line`, saved as one update. */
    change(one: Browser, line: string, run: (text: Y.XmlText) => void) {
      const vector = Y.encodeStateVector(one.doc);
      const index = paragraphs(one.doc).findIndex((value) => value.startsWith(line));
      one.doc.transact(() => run(textAt(one.doc, index)));
      w.server.web("p", Y.encodeStateAsUpdate(one.doc, vector));
    },
    /** Everything a browser tab still has, sent when it comes back online. */
    returns: (one: Browser) => w.server.web("p", Y.encodeStateAsUpdate(one.doc)),
    lose(state: Uint8Array) {
      w.server.restore("p", state);
      w.server.receipts.clear();
    },
    async rounds(count = 5) {
      for (let i = 0; i < count; i++) {
        d.drafts.sender.resume();
        await d.send();
        await pull();
      }
    },
  };
}
const opened = async (d: Launch) => {
  const pane = d.open();
  await d.settle();
  return pane;
};
const joinBackward = (pane: TestPane, index: number) => pane.edit({ type: "joinBackward", at: { block: pane.view!.blocks[index]!.ref, offset: 0 } }).status;

/**
 * A browser cuts "bravo", which is saved, and pastes it into another paragraph, which is lost; the iPad has a row to
 * send back what was lost besides. Before it leaves, the server goes back further, to before "bravo" was written. The
 * row is refused, and the sender's repair (`storedBeyond`) sends what the stored copy holds beyond the server's:
 * "bravo" too, which that copy holds as deleted.
 */
async function sourceLostToo(strict: boolean, closed: boolean) {
  const page = await start(["alpha", "second"], strict);
  const { w, d, pull, browser, change, lose, rounds } = page;
  const first = w.server.snapshot("p").update;
  const [writer, mover, third] = [browser(), browser(), browser()];
  w.server.web("p", writer.append("bravo"));
  w.server.web("p", third.append("charlie"));
  mover.receive(w.server.snapshot("p").update);
  change(mover, "bravo", (text) => text.delete(0, "bravo".length));
  const cut = w.server.snapshot("p").update;
  w.server.web("p", mover.append("unsaved"));
  await d.download();
  let pane = await opened(d);
  change(mover, "unsaved", (text) => text.insert("unsaved".length, " bravo"));
  await pull();
  change(third, "charlie", (text) => text.insert("charlie".length, " extra"));
  await pull();
  expect(pane.text().filter(Boolean).sort()).toEqual(["alpha", "charlie extra", "second", "unsaved bravo"]);
  // The paste and " extra" are lost, and the iPad gets that page while it cannot ask for changes, with it closed.
  w.fault.changes = w.fault.snapshot = failing;
  lose(cut);
  await d.download();
  await d.settle();
  pane.close();
  await d.settle();
  w.fault.changes = w.fault.snapshot = undefined;
  w.fault.send = failing;
  pane = await opened(d);
  await pull();
  const between = { state: page.state(), rows: await d.rows() };
  if (closed) {
    pane.close();
    await d.settle();
  }
  lose(first);
  if (!closed) await pull();
  w.fault.send = undefined;
  await rounds(8);
  return { ...page, writer, mover, between };
}

describe.each([
  [false, false],
  [false, true],
  [true, false],
  [true, true],
])("the server goes back to before moved text was written (strict sends: %s, editor closed: %s)", (strict, closed) => {
  // `main` keeps the page read-only from the first loss on, sends nothing, and the word is there again.
  it.fails("FAULT: the text shows again when the tab that wrote it comes back", async () => {
    const { text, writer, returns, rounds } = await sourceLostToo(strict, closed);
    returns(writer);
    await rounds();
    expect(text()).toContain("bravo");
  });

  it("the text shows once when the tab that moved it comes back", async () => {
    const { d, text, writer, mover, returns, rounds, between } = await sourceLostToo(strict, closed);
    // The page took edits, one row of lost state waited, and the server took what the repair made of it.
    expect(between.state).toEqual(EDITABLE);
    expect(between.rows).toMatchObject([{ typed: "", server: true }]);
    expect(text().filter(Boolean)).toEqual(["alpha", "second", "charlie extra"]);
    expect(await d.rows()).toEqual([]);
    returns(writer);
    await rounds();
    returns(mover);
    await rounds();
    expect(text().filter(Boolean).sort()).toEqual(["alpha", "charlie extra", "second", "unsaved bravo"]);
  });
});

/**
 * The person joined "second" into "alpha", and a browser types " word" behind "second" in the paragraph that join
 * deletes, as its first edit since the server lost its paragraph "unsaved": no copy but the iPad's can place the word.
 * The person also typed behind "unsaved", so the first send is refused, and the repair brings back both.
 */
async function joinedParagraph(strict: boolean, withWord: boolean) {
  const page = await start(["alpha", "second", "third"], strict);
  const { w, d, pull, browser, change, lose, rounds } = page;
  const before = w.server.snapshot("p").update;
  const pane = await opened(d);
  const web = browser();
  w.server.web("p", web.append("unsaved"));
  await pull();
  w.fault.send = failing;
  expect(pane.type(" mine", 3).status).toBe("applied");
  await d.settle();
  expect(joinBackward(pane, 1)).toBe("applied");
  await d.settle();
  lose(before);
  await pull();
  if (withWord) {
    change(web, "second", (text) => text.insert("second".length, " word"));
    await pull();
    // The iPad has stored the word.
    const rows = await d.replica.read<{ bytes: Uint8Array }>("SELECT bytes FROM document_updates WHERE page_id = 'p' AND origin = 'remote'");
    expect(
      rows.flatMap(({ bytes }) => Y.decodeUpdate(bytes).structs.map((struct) => (struct instanceof Y.Item ? struct.content.getContent().join("") : ""))),
    ).toContain(" word");
    lose(before);
    await pull();
  }
  w.fault.send = undefined;
  await rounds(8);
  expect(page.text()).toEqual(pane.text());
  expect(page.state()).toEqual(EDITABLE);
  expect(await d.rows()).toEqual([]);
  return { ...page, pane, web };
}

describe.each([false, true])("a word typed behind text the iPad moved, lost with what it builds on (strict sends: %s)", (strict) => {
  // `main` sends the word ahead of what it builds on, is refused until a later read shows the word, and keeps it then.
  it.fails("FAULT: is copied behind the moved text", async () => {
    const { text } = await joinedParagraph(strict, true);
    expect(text()).toEqual(["alphasecond word", "third", "unsaved mine"]);
  });

  it("everything else is kept, with nothing typed there", async () => {
    const { text } = await joinedParagraph(strict, false);
    expect(text()).toEqual(["alphasecond", "third", "unsaved mine"]);
  });
});

/**
 * The move tracker's part of the case above: a read of a server that does not hold the word does not take it for deleted
 * there, so a later read that shows it copies it.
 */
describe("the move tracker, for a word another replica typed behind text moved here", () => {
  function moved() {
    const doc = new Y.Doc({ gc: false });
    cleanup.push(async () => doc.destroy());
    const fragment = doc.getXmlFragment(DOCUMENT_FIELD);
    writeContent(
      fragment,
      ["alpha", "second"].map((value) => content.paragraph(null, value)),
    );
    const before = Y.snapshot(doc);
    const base = Y.encodeStateAsUpdate(doc);
    const tracker = new MoveTracker(doc);
    cleanup.push(async () => tracker.destroy());
    tracker.serverHolds(before.sv, before.ds);
    const other = new Y.Doc();
    cleanup.push(async () => other.destroy());
    Y.applyUpdate(other, base);
    textAt(other, 1).insert("second".length, " word");
    doc.transact(() => {
      textAt(doc, 0).insert("alpha".length, "second");
      fragment.delete(1, 1);
    });
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(other, Y.encodeStateVector(doc)));
    return { doc, tracker, before, holding: Y.snapshot(other) };
  }

  it("copies the word at the first read that shows it", () => {
    const { doc, tracker, holding } = moved();
    tracker.repair(holding);
    expect(paragraphs(doc)).toEqual(["alphasecond word"]);
  });

  it("copies it at a later read, after one of a server that did not hold it", () => {
    const { doc, tracker, before, holding } = moved();
    tracker.repair(before);
    tracker.repair(holding);
    expect(paragraphs(doc)).toEqual(["alphasecond word"]);
  });
});

/**
 * The person deleted "bravo", and the server took it. Then they typed " mine" into a browser's paragraph, the reply was
 * lost, and the browser typed behind it: a stored row builds on typing the iPad holds unsent. The server loses all of
 * it. The session finds the loss and cannot work out what to send while the stored copy waits; " mine" is refused, and
 * the sender's repair leaves out the deletion, which could be half of a move.
 */
async function deletionLeftOut(strict: boolean) {
  const page = await start(["alpha", "bravo"], strict);
  const { w, d, pull, browser, change, lose, rounds } = page;
  const pane = await opened(d);
  const before = w.server.snapshot("p").update;
  const web = browser();
  w.server.web("p", web.append("unsaved"));
  await pull();
  expect(pane.remove(1, 0, "bravo".length).status).toBe("applied");
  await d.settle();
  await d.send();
  await pull();
  expect(page.text()).toEqual(["alpha", "", "unsaved"]);
  w.fault.send = () => "lose";
  expect(pane.type(" mine", 2).status).toBe("applied");
  await d.settle();
  await d.send();
  web.receive(w.server.snapshot("p").update);
  change(web, "unsaved mine", (text) => text.insert("unsaved mine".length, " more"));
  await pull();
  expect(pane.text()).toEqual(["alpha", "", "unsaved mine more"]);
  lose(before);
  await pull();
  w.fault.send = undefined;
  await rounds(8);
  expect(page.state()).toEqual(EDITABLE);
  expect(pane.text()).toEqual(["alpha", "", "unsaved mine more"]);
  expect(await d.rows()).toEqual([]);
  return { ...page, pane };
}

describe.each([false, true])("a deletion the server lost while the stored copy waits for unsent typing (strict sends: %s)", (strict) => {
  // `main` sends the deletion again with the repair.
  it.fails("FAULT: is sent again while the page stays open", async () => {
    const { text, rounds } = await deletionLeftOut(strict);
    await rounds(8);
    expect(text()[1]).toBe("");
  });

  it("is sent again once the page is opened again", async () => {
    const { d, text, pane, rounds } = await deletionLeftOut(strict);
    expect(text()[1]).toBe("bravo");
    pane.close();
    await d.settle();
    const again = await opened(d);
    await rounds();
    expect(text()).toEqual(["alpha", "", "unsaved mine more"]);
    expect(again.text()).toEqual(text());
  });
});

/**
 * The server takes " mine", and the iPad downloads a body that holds it, so the typing's row goes. The server then loses
 * it, and the iPad downloads that older body: from then on only the open page holds " mine", and it closes before it
 * asks the server again. With `waiting`, a stored row nothing can place stands before the typing's row.
 */
async function onlyInAReplacedBody(strict: boolean, waiting: boolean, closed: boolean) {
  const page = await start(["alpha", "second"], strict);
  const { w, d, pull, browser, change, lose, rounds } = page;
  const before = w.server.snapshot("p").update;
  let pane = await opened(d);
  const again = async () => {
    pane.close();
    await d.settle();
    pane = await opened(d);
  };
  w.fault.send = failing;
  if (waiting) {
    const web = browser();
    w.server.web("p", web.append("unsaved"));
    await pull();
    await d.download();
    await d.settle();
    change(web, "unsaved", (text) => text.insert("unsaved".length, " more"));
    await pull();
  }
  expect(pane.type(" mine", 0).status).toBe("applied");
  await d.settle();
  if (waiting) {
    lose(before);
    await d.download();
    await d.settle();
    await again();
  }
  w.fault.send = undefined;
  await rounds();
  expect(page.text()).toEqual(["alpha mine", "second"]);
  await d.download();
  await d.settle();
  await pull();
  lose(before);
  await d.download();
  await d.settle();
  if (closed) await again();
  await rounds();
  expect(page.state()).toEqual(EDITABLE);
  return { ...page, pane };
}

describe.each([
  [false, false],
  [false, true],
  [true, false],
  [true, true],
])("typing the server took and lost, which only a replaced body holds (strict sends: %s, another row waits: %s)", (strict, waiting) => {
  // `main` loses it too, but for one case: it deletes no covered row behind one that waits, so there the page still shows it.
  it.fails("FAULT: is still on the iPad when the page was closed before the next read", async () => {
    const { pane } = await onlyInAReplacedBody(strict, waiting, true);
    expect(pane.text()).toEqual(["alpha mine", "second"]);
  });

  it("is sent again while the page stays open", async () => {
    const { pane, text } = await onlyInAReplacedBody(strict, waiting, false);
    expect(text()).toEqual(["alpha mine", "second"]);
    expect(pane.text()).toEqual(text());
  });
});

/**
 * The person typed " mine" into "alpha" with no connection for sends, and a browser deletes that paragraph, so a strict
 * server refuses the typing. Nothing is lost on the server. `main` has this fault.
 */
describe.each([false, true])("typing a strict server refuses in a paragraph a browser deleted (the page closed: %s)", (closed) => {
  async function refused(download: boolean) {
    const { w, d, browser, text, rounds } = await start(["alpha", "second"], true);
    const pane = await opened(d);
    w.fault.send = failing;
    expect(pane.type(" mine", 0).status).toBe("applied");
    await d.settle();
    if (closed) pane.close();
    const web = browser();
    const vector = Y.encodeStateVector(web.doc);
    web.doc.getXmlFragment(DOCUMENT_FIELD).delete(0, 1);
    w.server.web("p", Y.encodeStateAsUpdate(web.doc, vector));
    if (download) await d.download();
    await d.settle();
    w.fault.send = undefined;
    await rounds();
    expect(text()).toEqual(["second"]);
    expect(await d.rows()).toEqual([]);
    return d;
  }

  // Yjs keeps nothing of what is typed into a paragraph it has collected, so the naming plan does not find the typing.
  // The write that stores the newer body makes it recovery text (the README, "A body stored under unsent rows" and "A
  // body stored under an open page").
  it("is recovery text when the page was downloaded again before the send", async () => {
    expect(await (await refused(true)).recovered()).toBe(" mine");
  });

  it("is recovery text when it was not", async () => {
    expect(await (await refused(false)).recovered()).toBe(" mine");
  });
});

/**
 * "alpha" and "second", and a browser's row on the iPad that waits for text the server lost ("unsaved"), so the page is
 * `incomplete` until its first read. `edit` is unsent and the page closed.
 */
async function rowWaits(edit: (pane: TestPane) => void) {
  const page = await start(["alpha", "second"], true);
  const { w, d, pull, browser, change, lose } = page;
  const [other, before] = [browser(), w.server.snapshot("p").update];
  w.server.web("p", other.append("unsaved"));
  await d.download();
  let pane = await opened(d);
  change(other, "unsaved", (text) => text.insert("unsaved".length, " more"));
  await pull();
  w.fault.snapshot = w.fault.changes = failing;
  lose(before);
  await d.download();
  pane.close();
  await d.settle();
  w.fault.snapshot = w.fault.changes = undefined;
  w.fault.send = failing;
  pane = await opened(d);
  await pull();
  expect(page.state()).toEqual(EDITABLE);
  edit(pane);
  await d.settle();
  pane.close();
  await d.settle();
  return page;
}
const typeBoth = (pane: TestPane) => {
  expect(pane.type(" mine", 0).status).toBe("applied");
  expect(pane.type(" kept", 1).status).toBe("applied");
};
const deleteFirst = ({ w, browser }: Awaited<ReturnType<typeof start>>) => {
  const web = browser();
  const vector = Y.encodeStateVector(web.doc);
  web.doc.getXmlFragment(DOCUMENT_FIELD).delete(0, 1);
  w.server.web("p", Y.encodeStateAsUpdate(web.doc, vector));
};

/**
 * A page the server cannot answer whole (over 4 MiB, `document_too_large`) has no first read and no read for the round
 * after a refusal. The rows wait for one, also what the server would take, and the person is told so.
 */
describe("typing a strict server refuses on a page too large to read, where a stored row waits", () => {
  async function large() {
    const page = await rowWaits(typeBoth);
    deleteFirst(page);
    page.w.server.replyLimit = 10;
    page.w.fault.send = undefined;
    const pane = page.d.open();
    await page.w.time.advance(24 * 3_600_000);
    return { ...page, pane };
  }

  it("is said to be unsent, and why (`large-page.test.ts` has the rest)", async () => {
    const { d, state } = await large();
    expect(state()).toEqual({ status: "open", readOnly: "incomplete" });
    expect(await d.drafts.editorBlock("p")).toEqual({ blocked: null, blockedCatalog: null, draft: false, unsentTooLarge: true });
  });

  it("stays unsent, through a closed page and the next launch, and leaves once the page can be read", async () => {
    const page = await large();
    const { w, text } = page;
    let { d, pane } = page;
    const unsent = async () => {
      expect((await d.rows()).map(({ typed }) => typed).join("")).toBe(" mine kept");
      expect(d.sessions.session("p")?.state).toEqual({ status: "open", readOnly: "incomplete" });
      expect(await d.recovered()).toBeUndefined();
      expect(text()).toEqual(["second"]);
    };
    await unsent();
    pane.close();
    await d.settle();
    pane = d.open();
    await w.time.advance(3_600_000);
    await unsent();
    d.kill();
    d = await w.launch();
    pane = d.open();
    await w.time.advance(3_600_000);
    await unsent();
    w.server.replyLimit = 4 * 1024 * 1024;
    await w.time.advance(5 * 60_000);
    expect(await d.rows()).toEqual([]);
    expect(await d.recovered()).toBe(" mine");
    expect(text()).toEqual(["second kept"]);
    // A page found too large is read again when it is opened again.
    pane.close();
    await d.settle();
    pane = await opened(d);
    expect(pane.text()).toEqual(text());
    expect(d.sessions.session("p")?.state).toEqual(EDITABLE);
  });
});

/**
 * The page could not write to its journal once (the disk is full) and stopped, and its own reads fail. It does not take
 * the sender's for the round after a refusal either, and the third refusal sends the row plain. `main` has this fault,
 * on any page.
 */
describe.each([true, false])("typing a strict server refuses after a journal write failed (a stored row waits: %s)", (waits) => {
  async function refused(retry: boolean) {
    const typeMine = (pane: TestPane) => expect(pane.type(" mine", 0).status).toBe("applied");
    const page = waits ? await rowWaits(typeMine) : await start(["alpha", "second"], true);
    const { w, d, text, state, rounds } = page;
    w.fault.send = failing;
    const pane = await opened(d);
    await page.pull();
    if (!waits) typeMine(pane);
    await d.settle();
    w.fault.snapshot = w.fault.changes = failing;
    vi.spyOn(d.replica, "write").mockRejectedValueOnce(new Error("SQLITE_FULL: database or disk is full"));
    expect(pane.type(" lost", 1).status).toBe("applied");
    await d.settle();
    expect(state()).toEqual({ status: "open", readOnly: "failed" });
    deleteFirst(page);
    if (retry) {
      d.sessions.session("p")!.retry();
      await d.settle();
    }
    w.fault.send = undefined;
    for (let i = 0; i < 3; i++) {
      d.drafts.sender.resume();
      await d.send();
    }
    w.fault.snapshot = w.fault.changes = undefined;
    d.sessions.session("p")!.retry();
    await d.settle();
    await rounds();
    expect(state()).toEqual(EDITABLE);
    expect(await d.rows()).toEqual([]);
    expect(pane.text()).toEqual(text());
    expect(text().join(" ")).not.toContain("mine");
    return (await d.recovered()) ?? "";
  }

  it.fails("FAULT: is recovery text", async () => {
    expect(await refused(false)).toContain(" mine");
  });

  it("is recovery text when the page was opened again before", async () => {
    expect(await refused(true)).toContain(" mine");
  });
});

/**
 * Nobody types on the iPad. A browser joins "second" to "alpha", and the iPad has that from a download: the copy is in
 * that body alone. The row stored for the page's next read holds every deletion of the server's, that of "second" too.
 * Then the server loses the join, and the iPad downloads that older page. With `waited`, the page opened from a body that
 * waited for text and is whole by then.
 */
describe.each([false, true])("a line a browser moved, after the server lost the move (the page opened waiting: %s)", (waited) => {
  async function moveLost(closed: boolean) {
    const page = await start(["alpha", "second"], true);
    const { w, d, pull, browser, change, lose, rounds, state, text } = page;
    w.server.web("p", browser().append("third"));
    let late: Uint8Array | undefined;
    if (waited) {
      const one = browser();
      late = one.append("late");
      w.server.web("p", one.extend(paragraphs(one.doc).length - 1, " word"));
    }
    await d.download();
    let pane = await opened(d);
    await pull();
    expect(state()).toEqual(waited ? { status: "open", readOnly: "incomplete" } : EDITABLE);
    if (late) {
      w.server.web("p", late);
      await pull();
      expect(state()).toEqual(EDITABLE);
    }
    const before = w.server.snapshot("p").update;
    const tab = browser();
    const vector = Y.encodeStateVector(tab.doc);
    tab.doc.transact(() => {
      textAt(tab.doc, 0).insert("alpha".length, " second");
      tab.doc.getXmlFragment(DOCUMENT_FIELD).delete(1, 1);
    });
    w.server.web("p", Y.encodeStateAsUpdate(tab.doc, vector));
    await d.download();
    await d.settle();
    change(browser(), "third", (line) => line.insert("third".length, " more"));
    await pull();
    expect(pane.text().slice(0, 2)).toEqual(["alpha second", "third more"]);
    lose(before);
    await d.download();
    await d.settle();
    if (closed) {
      pane.close();
      await d.settle();
      pane = await opened(d);
    }
    await rounds(8);
    expect(state()).toEqual(EDITABLE);
    // Until it is opened again, a page that opened waiting does not notice what the server lost, and sends nothing back.
    if (closed || !waited) expect(pane.text()).toEqual(text());
    return text().join("|");
  }

  it.fails("FAULT: is still on the server when the page was closed before its next read", async () => {
    expect(await moveLost(true)).toContain("second");
  });

  it("is on the server while the page stays open", async () => {
    expect(await moveLost(false)).toContain("second");
  });
});

/**
 * The server loses nothing here. The person joins "Meet [node] at five" to "second", and before that is sent a browser does the
 * same. The iPad's join keeps the lower paragraph and writes the upper one's text into it, the browser's keeps the upper one:
 * neither is left, and the repair writes back the text alone.
 */
describe.each(["userMention", "hardBreak"])("a line with a node in it that the person and a browser both joined to the one above (%s)", (kind) => {
  async function joined(both: boolean) {
    const { w, d, browser, rounds, state } = await start(["alpha", "second"], true);
    /** The lines of a Document, a node in one as "@". */
    const lines = (doc: Y.Doc) =>
      doc
        .getXmlFragment(DOCUMENT_FIELD)
        .toArray()
        .map((line) => (line as Y.XmlElement).toArray().map((part) => (part instanceof Y.XmlText ? part.toString() : "@")))
        .map((parts) => parts.join(""));
    const save = (run: (page: Y.XmlFragment) => void) => {
      const one = browser();
      const vector = Y.encodeStateVector(one.doc);
      one.doc.transact(() => run(one.doc.getXmlFragment(DOCUMENT_FIELD)));
      w.server.web("p", Y.encodeStateAsUpdate(one.doc, vector));
    };
    save((page) => {
      const line = new Y.XmlElement("paragraph");
      line.insert(0, [new Y.XmlText("Meet "), new Y.XmlElement(kind), new Y.XmlText(" at five")]);
      page.insert(2, [line]);
    });
    await d.download();
    const pane = await opened(d);
    w.fault.send = failing;
    expect(joinBackward(pane, 2)).toBe("applied");
    await d.settle();
    if (both)
      save((page) => {
        const [into, from] = [page.get(1) as Y.XmlElement, page.get(2) as Y.XmlElement];
        into.insert(
          into.length,
          from.toArray().map((part) => part.clone() as Y.XmlText | Y.XmlElement),
        );
        page.delete(2, 1);
      });
    w.fault.send = undefined;
    await rounds();
    expect(state()).toEqual(EDITABLE);
    expect(await d.rows()).toEqual([]);
    return lines(w.server.doc("p"));
  }

  it.fails("FAULT: is one line, with the node", async () => {
    expect(await joined(true)).toEqual(["alpha", "secondMeet @ at five"]);
  });

  it("keeps its text, in two lines and without the node", async () => {
    expect(await joined(true)).toEqual(["alpha", "secondMeet ", " at five"]);
  });

  it("is one line, with the node, when only the person joined it", async () => {
    expect(await joined(false)).toEqual(["alpha", "secondMeet @ at five"]);
  });
});

/**
 * The server takes the person's word, and its reply is lost. A browser types behind that word, adds a line and deletes one,
 * and the page reads it: what it stores builds on a row that is unsent as far as the iPad knows. Then the server is put back
 * to an older backup. What it lost cannot be told from the stored copy alone, which waits for that row, so nothing is given
 * back (`restoreLost`), nothing says so, and no later read of the open page compares it again.
 */
describe.each([true, false])("the server goes back to an older backup, and what the iPad read builds on a row not sent yet (strict sends: %s)", (strict) => {
  async function builds(on: "the person's word" | "a word the server had") {
    const { w, d, pull, text, state, browser, change, lose, rounds } = await start(["alpha", "second", "charlie"], strict);
    const one = browser();
    const pane = await opened(d);
    const backup = w.server.snapshot("p").update;
    w.fault.send = () => "lose";
    expect(pane.type(" mine", 0).status).toBe("applied");
    await d.settle();
    await d.send();
    expect(text()).toEqual(["alpha mine", "second", "charlie"]);
    w.fault.send = failing;
    one.receive(w.server.snapshot("p").update);
    change(one, on === "the person's word" ? "alpha" : "second", (line) => line.insert(line.length, " theirs"));
    w.server.web("p", one.append("later"));
    const vector = Y.encodeStateVector(one.doc);
    one.doc.getXmlFragment(DOCUMENT_FIELD).delete(2, 1);
    w.server.web("p", Y.encodeStateAsUpdate(one.doc, vector));
    await pull();
    const shown = pane.text();
    expect(shown).toEqual(on === "the person's word" ? ["alpha mine theirs", "second", "later"] : ["alpha mine", "second theirs", "later"]);
    expect(text()).toEqual(shown);
    lose(backup);
    await pull();
    expect(text()).toEqual(["alpha", "second", "charlie"]);
    w.fault.send = undefined;
    await rounds();
    expect(await d.rows()).toEqual([]);
    expect(state()).toEqual(EDITABLE);
    expect(pane.text()).toEqual(shown);
    return { d, pane, shown, text, rounds };
  }

  it.fails("FAULT: what the server lost is given back while the page stays open", async () => {
    const { shown, text } = await builds("the person's word");
    expect(text()).toEqual(shown);
  });

  it("the page shows what the server does not have, and it is given back once the page is opened again", async () => {
    const { d, pane, shown, text, rounds } = await builds("the person's word");
    expect(text()).toEqual(["alpha mine", "second", "charlie"]);
    expect(await d.recovered()).toBeUndefined();
    pane.close();
    await d.settle();
    await opened(d);
    await rounds();
    expect(text()).toEqual(shown);
  });

  it("what the server lost is given back when none of it builds on that row", async () => {
    const { shown, text } = await builds("a word the server had");
    expect(text()).toEqual(shown);
  });
});

/**
 * The person types into a line, unsent, and the page reads that a browser deleted it. Sent like that, the word becomes recovery
 * text. When the server is put back to a backup that still has the line, it takes the word instead; then the iPad gives back
 * the browser's deletion, which the server lost, and the word goes with the line.
 */
describe("the server goes back to a backup that still has a line, which the person typed into and a browser deleted", () => {
  async function typedInto(restored: boolean) {
    const { w, d, pull, text, state, browser, change, lose, rounds } = await start(["alpha", "second", "charlie"], true);
    const one = browser();
    const pane = await opened(d);
    const backup = w.server.snapshot("p").update;
    w.fault.send = failing;
    expect(pane.type(" mine", 1).status).toBe("applied");
    await d.settle();
    change(one, "second", (line) => (line.parent!.parent as Y.XmlFragment).delete(1, 1));
    await pull();
    expect(pane.text()).toEqual(["alpha", "charlie"]);
    if (restored) lose(backup);
    w.fault.send = undefined;
    if (restored) {
      await d.drafts.sender.retry("p");
      await d.send();
      expect(text()).toEqual(["alpha", "second mine", "charlie"]);
    }
    await rounds();
    expect(await d.rows()).toEqual([]);
    expect(state()).toEqual(EDITABLE);
    expect(pane.text()).toEqual(["alpha", "charlie"]);
    expect(text()).toEqual(["alpha", "charlie"]);
    return d.recovered();
  }

  it.fails("FAULT: the word the person typed becomes recovery text", async () => {
    expect(await typedInto(true)).toContain("mine");
  });

  it("the word the person typed is gone, without recovery text", async () => {
    expect(await typedInto(true)).toBeUndefined();
  });

  it("the word the person typed becomes recovery text when the server lost nothing", async () => {
    expect(await typedInto(false)).toContain("mine");
  });
});
