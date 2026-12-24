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
  // With the page closed, the body write makes it recovery text as it stores the newer body (the README, "A body stored
  // under unsent rows"); with the page open, the session applies the body, and the typing is still lost.
  (closed ? it : it.fails)(`${closed ? "" : "FAULT: "}is recovery text when the page was downloaded again before the send`, async () => {
    expect(await (await refused(true)).recovered()).toBe(" mine");
  });

  it("is recovery text when it was not", async () => {
    expect(await (await refused(false)).recovered()).toBe(" mine");
  });
});

/**
 * The same typing and deletion, and a change of the server's waits for text the server has not got yet, so the open page
 * is `incomplete`. The round after a refusal needs a read that page takes, and it takes none; the third refusal sends the
 * row plain. `main` has this fault.
 */
describe("typing a strict server refuses while a change of the server's has no place on the page", () => {
  async function refused(placed: boolean) {
    const { w, d, pull, browser, text, state, rounds } = await start(["alpha", "second"], true);
    const pane = await opened(d);
    w.fault.send = failing;
    expect(pane.type(" mine", 0).status).toBe("applied");
    await d.settle();
    const [web, other] = [browser(), author()];
    cleanup.push(async () => other.destroy());
    const vector = Y.encodeStateVector(web.doc);
    web.doc.getXmlFragment(DOCUMENT_FIELD).delete(0, 1);
    w.server.web("p", Y.encodeStateAsUpdate(web.doc, vector));
    const late = other.append("late");
    w.server.web("p", other.extend(0, " word"));
    await pull();
    expect(state()).toEqual({ status: "open", readOnly: "incomplete" });
    if (placed) {
      w.server.web("p", late);
      await pull();
      expect(state()).toEqual(EDITABLE);
    }
    w.fault.send = undefined;
    for (let i = 0; i < 3; i++) {
      d.drafts.sender.resume();
      await d.send();
    }
    if (!placed) w.server.web("p", late);
    await rounds();
    expect(text().sort()).toEqual(["late word", "second"]);
    expect(pane.text()).toEqual(text());
    expect(state()).toEqual(EDITABLE);
    expect(await d.rows()).toEqual([]);
    return d;
  }

  it.fails("FAULT: is recovery text", async () => {
    expect(await (await refused(false)).recovered()).toBe(" mine");
  });

  it("is recovery text once the change has its place", async () => {
    expect(await (await refused(true)).recovered()).toBe(" mine");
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
 * `edit` is unsent and a strict send is refused, while half of a browser's move is back on the server (`torn`) or not,
 * on a page that has been read (`read`) or not yet. The round after a refusal takes the sender's read but repairs
 * nothing while a move may be torn, and goes on without that. When the rest of the move comes back and the page reads it
 * before the sends are over, the page repairs then, and what the round did meanwhile is wrong. `main` has both faults on
 * a page that has been read; before the first read it takes no read, asks again as it was, and has neither.
 */
describe.each([
  ["before the page's first read", false],
  ["on a page that has been read", true],
])("a strict refusal while a move may be torn, %s", (_, read) => {
  async function refused(torn: boolean, edit: (pane: TestPane) => { status: string }) {
    const page = await start(["alpha", "second"], true);
    const { w, d, pull, browser, change, returns, lose, rounds, text } = page;
    const reads = (work: boolean) => void (w.fault.snapshot = w.fault.changes = work ? undefined : failing);
    const before = w.server.snapshot("p").update;
    const [writer, mover] = [browser(), browser()];
    const bravo = writer.append("bravo");
    w.server.web("p", mover.append("unsaved"));
    w.server.web("p", bravo);
    await d.download();
    let pane = await opened(d);
    mover.receive(bravo);
    change(mover, "bravo", (line) => line.delete(0, "bravo".length));
    change(mover, "unsaved", (line) => line.insert("unsaved".length, " bravo"));
    await pull();
    reads(false);
    lose(before);
    await d.download();
    pane.close();
    await d.settle();
    reads(true);
    pane = await opened(d);
    await pull();
    w.fault.send = failing;
    expect(edit(pane).status).toBe("applied");
    await d.settle();
    if (torn) w.server.web("p", bravo);
    if (read) await pull();
    else {
      pane.close();
      await d.settle();
      reads(false);
      pane = await opened(d);
      await d.download();
      await d.settle();
    }
    expect(page.state()).toEqual(read && !torn ? EDITABLE : { status: "open", readOnly: "incomplete" });
    return {
      ...page,
      /** Sends, each request through `around`, which can let the rest of the move come back and be read; then it is back for good. */
      async sends(around: (request: number, send: () => Promise<unknown>, restIsRead: () => Promise<void>) => Promise<unknown>) {
        const { wire } = d.sendContext;
        const { send } = wire;
        let requests = 0;
        const restIsRead = async () => {
          reads(true);
          returns(mover);
          for (let i = 0; i < 3; i++) await w.time.advance(PROBE_INTERVAL);
        };
        wire.send = (...args) => around(++requests, () => send(...args), restIsRead) as ReturnType<typeof send>;
        w.fault.send = undefined;
        d.drafts.sender.resume();
        await d.send();
        wire.send = send;
        await restIsRead();
        await rounds(8);
        expect(page.state()).toEqual(EDITABLE);
        expect(pane.text()).toEqual(text());
        expect(await d.rows()).toEqual([]);
        expect(text()).toContain("unsaved bravo");
      },
    };
  }

  // The person joined "second" to "alpha". A browser typed " theirs" behind "second", and " later" as the second request
  // leaves; the third finds the rest of the move back. The round leaves " theirs" unaccounted: the second goes plain.
  async function words(torn: boolean) {
    const page = await refused(torn, (pane) => pane.edit({ type: "joinBackward", at: { block: pane.view!.blocks[1]!.ref, offset: 0 } }));
    const web = page.browser();
    page.change(web, "second", (line) => line.insert("second".length, " theirs"));
    await page.sends(async (request, send, restIsRead) => {
      if (request === 2) page.change(web, "second", (line) => line.insert("second theirs".length, " later"));
      if (request === 3) await restIsRead();
      return send();
    });
    expect(await page.d.recovered()).toBeUndefined();
    return page.text()[0];
  }

  it.fails("FAULT: keeps a browser's words in a line the person joined", async () => {
    expect(await words(true)).toBe("alphasecond theirs later");
  });

  it("keeps them when none may be", async () => {
    expect(await words(false)).toBe("alphasecond theirs later");
  });

  // The person typed " mine" into "second", and a browser joined that line to "alpha". The round makes " mine" recovery
  // text and the second request fails; then the page reads the rest of the move, and its repair follows " mine".
  async function typing(torn: boolean) {
    const page = await refused(torn, (pane) => pane.type(" mine", 1));
    const web = page.browser();
    const vector = Y.encodeStateVector(web.doc);
    web.doc.transact(() => {
      textAt(web.doc, 0).insert("alpha".length, " second");
      web.doc.getXmlFragment(DOCUMENT_FIELD).delete(1, 1);
    });
    page.w.server.web("p", Y.encodeStateAsUpdate(web.doc, vector));
    await page.sends(async (request, send, restIsRead) => {
      if (request !== 2) return send();
      page.w.fault.send = failing;
      try {
        return await send();
      } finally {
        page.w.fault.send = undefined;
        await restIsRead();
      }
    });
    expect(page.text()[0]).toBe("alpha second mine");
    return page.d.recovered();
  }

  it.fails("FAULT: shows typing a browser moved on the page alone", async () => {
    expect(await typing(true)).toBeUndefined();
  });

  it("shows it there alone when none may be", async () => {
    expect(await typing(false)).toBeUndefined();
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
