import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { PROBE_INTERVAL } from "../../../src/document/edit/remote";
import { content, writeContent } from "../../../src/document/input/prototypeDocument";
import { DOCUMENT_FIELD, MoveTracker } from "../../../src/reuse/document";
import { refuse } from "./fake-server";
import { author, paragraphs, world, type Launch, type TestPane } from "./session-fixture";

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
 * One of the two causes of the fault above, in the move tracker: a read of a server that does not hold the word takes
 * it for deleted there, and no later read brings it back into consideration.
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

  it.fails("FAULT: copies it at a later read, after one of a server that did not hold it", () => {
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
 * A browser moved "bravo" into a paragraph, and the server lost both: a stored row waits, and the page took edits once
 * it had read that. The person typed " mine" into "alpha", with no connection for sends, and a browser deletes that
 * paragraph, so a strict server refuses the typing. The round after a refusal needs a read that the open page takes. It
 * takes none before its first read (`unread`), whether or not "bravo" is back without the rest of its move (`torn`), nor
 * while a change of the server's has no place on it (`pending`). The third refusal then sends the row plain.
 */
async function refusedWhileARowWaits({ unread, torn, pending }: { unread: boolean; torn: boolean; pending: boolean }) {
  const page = await start(["alpha", "second"], true);
  const { w, d, pull, browser, lose, rounds } = page;
  const before = w.server.snapshot("p").update;
  const [writer, mover, other] = [browser(), browser(), author()];
  cleanup.push(async () => other.destroy());
  const bravo = writer.append("bravo");
  w.server.web("p", mover.append("unsaved"));
  w.server.web("p", bravo);
  await d.download();
  let pane = await opened(d);
  mover.receive(bravo);
  page.change(mover, "bravo", (text) => text.delete(0, "bravo".length));
  page.change(mover, "unsaved", (text) => text.insert("unsaved".length, " bravo"));
  await pull();
  w.fault.changes = w.fault.snapshot = failing;
  lose(before);
  await d.download();
  await d.settle();
  pane.close();
  await d.settle();
  w.fault.changes = w.fault.snapshot = undefined;
  pane = await opened(d);
  await pull();
  expect(page.state()).toEqual(EDITABLE);
  w.fault.send = failing;
  expect(pane.type(" mine", 0).status).toBe("applied");
  await d.settle();
  if (unread) {
    pane.close();
    await d.settle();
    w.fault.changes = w.fault.snapshot = failing;
    pane = await opened(d);
  }
  if (torn) {
    w.server.web("p", bravo);
    if (unread) await d.download().then(() => d.settle());
    else await pull();
  }
  const third = browser();
  const vector = Y.encodeStateVector(third.doc);
  third.doc.getXmlFragment(DOCUMENT_FIELD).delete(0, 1);
  w.server.web("p", Y.encodeStateAsUpdate(third.doc, vector));
  const lost = other.append("lost");
  if (pending) w.server.web("p", other.extend(0, " word"));
  if (!unread) await pull();
  expect(page.state()).toEqual(torn || unread ? { status: "open", readOnly: "incomplete" } : EDITABLE);
  w.fault.send = undefined;
  for (let i = 0; i < 3; i++) {
    d.drafts.sender.resume();
    await d.send();
  }
  w.fault.changes = w.fault.snapshot = undefined;
  if (pending) w.server.web("p", lost);
  await rounds(8);
  expect(await d.rows()).toEqual([]);
  expect(page.text().join("|")).not.toContain("mine");
  return page;
}

describe("typing a strict server refuses on a page where a stored row waits", () => {
  // `main` takes no typing on such a page, and loses the same way what was typed before the server lost anything.
  it.fails.each([
    ["before the page's first read", { unread: true, torn: false, pending: false }],
    ["before that read, when a move may be torn", { unread: true, torn: true, pending: false }],
    ["while another change has no place on the page", { unread: false, torn: true, pending: true }],
  ])("FAULT: is recovery text %s", async (_, page) => {
    const { d } = await refusedWhileARowWaits(page);
    expect(await d.recovered()).toBe(" mine");
  });

  it.each([
    ["the page takes edits", { unread: false, torn: false, pending: false }],
    ["a move may be torn", { unread: false, torn: true, pending: false }],
  ])("is recovery text once the page has been read and %s", async (_, page) => {
    const { d } = await refusedWhileARowWaits(page);
    expect(await d.recovered()).toBe(" mine");
  });
});

/** The same refusal on an ordinary page, with nothing lost on the server. `main` has this fault. */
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
  it.fails("FAULT: is recovery text when the page was downloaded again before the send", async () => {
    expect(await (await refused(true)).recovered()).toBe(" mine");
  });

  it("is recovery text when it was not", async () => {
    expect(await (await refused(false)).recovered()).toBe(" mine");
  });
});
