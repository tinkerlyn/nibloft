import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { PROBE_INTERVAL } from "../../../src/document/edit/remote";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { page as frame } from "../../downloads/fixtures";
import { author, paragraphs, type TestPane } from "./session-fixture";
import { closed, EDITABLE, failing, halfMove, INCOMPLETE, joinSecond, opened, start, textAt, type Browser, type Page } from "./waiting-fixture";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

/**
 * A page that takes no edits because something of the server's waits (the README, "Set-aside rows"): the sender's read
 * comes with the repair of the iPad's moves, whatever waits. Without either, a strict refusal ends with the row sent
 * plain: refused typing is lost, or a browser's words in a line the person joined are. Before the page's first read:
 * `first-read.test.ts`.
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

const lineOf = (doc: Y.Doc, start: string) =>
  textAt(
    doc,
    paragraphs(doc).findIndex((line) => line.startsWith(start)),
  );
/** A browser types behind the line that starts with `start`. */
const typeBehind = (page: Page, one: Browser, start: string, more: string) =>
  page.change(one, (doc) => {
    const line = lineOf(doc, start);
    line.insert(line.length, more);
  });
/** A browser joins "second" to "alpha", or deletes "alpha". */
const joinLines = (doc: Y.Doc) => {
  textAt(doc, 0).insert("alpha".length, " second");
  doc.getXmlFragment(DOCUMENT_FIELD).delete(1, 1);
};
const deleteAlpha = (doc: Y.Doc) => doc.getXmlFragment(DOCUMENT_FIELD).delete(paragraphs(doc).indexOf("alpha"), 1);

/** A paragraph "late" that a tab has not saved, and a word typed behind it, which can be saved before it and then waits. */
function lateWord(page: Page) {
  const one = author();
  cleanup.push(async () => one.destroy());
  const late = one.append("late");
  const word = one.extend(0, " word");
  return { arrives: () => page.server.web("p", late), word: () => page.server.web("p", word) };
}

/** Passes each request to `around` with its number, and runs the sender once. */
async function sendThrough({ d, fault }: Page, around: (request: number, send: () => Promise<unknown>) => Promise<unknown>) {
  const { wire } = d.sendContext;
  const { send } = wire;
  let requests = 0;
  wire.send = (...args) => around(++requests, () => send(...args)) as ReturnType<typeof send>;
  fault.send = undefined;
  d.drafts.sender.resume();
  await d.send();
  wire.send = send;
  return requests;
}
async function failed({ fault }: Page, send: () => Promise<unknown>) {
  fault.send = failing;
  try {
    return await send();
  } finally {
    fault.send = undefined;
  }
}
async function settled({ d, state, text }: Page, pane: TestPane) {
  expect(state()).toEqual(EDITABLE);
  expect(pane.text()).toEqual(text());
  expect(await d.rows()).toEqual([]);
}

describe("typing a strict server refuses while a change of the server's has no place on the page", () => {
  it.each([false, true])("is recovery text (the change has its place by then: %s)", async (placed) => {
    const page = await start(cleanup);
    const { fault, d, pull, browser, change, sends, rounds, state, text } = page;
    await d.download();
    const pane = await opened(d);
    fault.send = failing;
    expect(pane.type(" mine", 0).status).toBe("applied");
    await d.settle();
    change(browser(), deleteAlpha);
    const { arrives, word } = lateWord(page);
    word();
    await pull();
    expect(state()).toEqual(INCOMPLETE);
    if (placed) {
      arrives();
      await pull();
      expect(state()).toEqual(EDITABLE);
    }
    await sends();
    if (!placed) arrives();
    await rounds();
    expect(text().sort()).toEqual(["late word", "second"]);
    await settled(page, pane);
    expect(await d.recovered()).toBe(" mine");
  });
});

/**
 * `edit` is unsent and a strict send is refused, while half of a browser's move is back on the server (`torn`) or not,
 * on a page that has been read (`read`) or not yet. The rest of the move comes back, and the page reads it, while the
 * sends are not over (`restIsRead`).
 */
describe.each([
  ["before the page's first read", false],
  ["on a page that has been read", true],
])("a strict refusal while a move may be torn, %s", (_, read) => {
  async function refused(torn: boolean, edit: (pane: TestPane) => { status: string }) {
    const page = await start(cleanup);
    const { server, time, d, pull, returns, reads, rounds, text } = page;
    const { pane: first, bravo, mover } = await halfMove(page);
    let pane = first;
    expect(edit(pane).status).toBe("applied");
    await d.settle();
    if (torn) server.web("p", bravo);
    if (read) await pull();
    else {
      await closed(d, pane);
      reads(false);
      pane = await opened(d);
      await d.download();
      await d.settle();
    }
    expect(page.state()).toEqual(read && !torn ? EDITABLE : INCOMPLETE);
    const restIsRead = async () => {
      reads(true);
      returns(mover);
      for (let i = 0; i < 3; i++) await time.advance(PROBE_INTERVAL);
    };
    return {
      ...page,
      restIsRead,
      async end() {
        await restIsRead();
        await rounds();
        await settled(page, pane);
        expect(text()).toContain("unsaved bravo");
      },
    };
  }

  // The person joined "second" to "alpha". A browser typed " theirs" behind "second", and " later" as the second request
  // leaves; the third finds the rest of the move back.
  it.each([true, false])("keeps a browser's words in a line the person joined (torn: %s)", async (torn) => {
    const page = await refused(torn, joinSecond);
    const web = page.browser();
    typeBehind(page, web, "second", " theirs");
    await sendThrough(page, async (request, send) => {
      if (request === 2) typeBehind(page, web, "second", " later");
      if (request === 3) await page.restIsRead();
      return send();
    });
    await page.end();
    expect(await page.d.recovered()).toBeUndefined();
    expect(page.text()[0]).toBe("alphasecond theirs later");
  });

  // The person typed " mine" into "second", and a browser joined that line to "alpha". The second request fails, and then
  // the page reads the rest of the move.
  it.each([true, false])("shows typing a browser moved on the page alone (torn: %s)", async (torn) => {
    const page = await refused(torn, (pane) => pane.type(" mine", 1));
    page.change(page.browser(), joinLines);
    await sendThrough(page, async (request, send) => {
      if (request !== 2) return send();
      try {
        return await failed(page, send);
      } finally {
        await page.restIsRead();
      }
    });
    await page.end();
    expect(page.text()[0]).toBe("alpha second mine");
    expect(await page.d.recovered()).toBeUndefined();
  });
});

describe("the repair for the sender's read", () => {
  // The page takes edits until then; its own reads fail.
  it.each([true, false])("runs when the read before a send is the one that finds half of a move (strict sends: %s)", async (strict) => {
    const page = await start(cleanup, strict);
    const { server, d, browser, reads, returns, rounds, state, text } = page;
    const { pane, bravo, mover } = await halfMove(page);
    expect(joinSecond(pane).status).toBe("applied");
    await d.settle();
    server.web("p", bravo);
    typeBehind(page, browser(), "second", " theirs");
    reads(false);
    await sendThrough(page, (_, send) => send());
    expect(state()).toEqual(INCOMPLETE);
    expect(text()).toEqual(["alphasecond theirs", "bravo"]);
    reads(true);
    returns(mover);
    await rounds();
    await settled(page, pane);
    expect(text().filter(Boolean).sort()).toEqual(["alphasecond theirs", "unsaved bravo"]);
  });

  /**
   * While a move may be torn, a browser moves "second" as well, which the person joined to "alpha" unsent. The page reads
   * that, and the server loses it. What the server is known to have held says that "second" is deleted there; it shows it.
   */
  it("goes by what the server holds now, not by a deletion it lost: the person's copy of the text stays", async () => {
    const page = await start(cleanup);
    const { server, fault, d, pull, browser, change, reads, rounds, state, text } = page;
    const { pane, bravo } = await halfMove(page);
    expect(joinSecond(pane).status).toBe("applied");
    await d.settle();
    server.web("p", bravo);
    await pull();
    expect(state()).toEqual(INCOMPLETE);
    server.web("p", browser().append("other"));
    const kept = server.snapshot("p").update;
    change(browser(), (doc) => {
      lineOf(doc, "second").delete(0, "second".length);
      lineOf(doc, "other").insert("other".length, " second");
    });
    await pull();
    expect(pane.text()).toContain("other second");
    reads(false);
    server.restore("p", kept);
    typeBehind(page, browser(), "second", " theirs");
    reads(true);
    fault.send = undefined;
    d.drafts.sender.resume();
    await d.send();
    await rounds();
    expect(text().sort()).toEqual(["alphasecond theirs", "bravo", "other"]);
  });

  /**
   * The round after a refusal is due while its read fails, and a tab moves "second", which the person joined to "alpha",
   * into a paragraph the server has not got. The server shows the text nowhere then and refuses every send.
   */
  it.each([true, false])("does not run while the server's own state waits: the person's copy stays (the paragraph arrives: %s)", async (arrives) => {
    const page = await start(cleanup);
    const { server, fault, d, pull, browser, change, reads, rounds, state, text } = page;
    await d.download();
    const pane = await opened(d);
    fault.send = failing;
    expect(joinSecond(pane).status).toBe("applied");
    await d.settle();
    typeBehind(page, browser(), "second", " theirs");
    fault.senderSnapshot = failing;
    reads(false);
    await sendThrough(page, (_, send) => send());
    const [mover, other] = [browser(), browser()];
    const late = other.append("late");
    mover.receive(late);
    change(mover, (doc) => {
      lineOf(doc, "second").delete(0, "second".length);
      lineOf(doc, "late").insert("late".length, " second");
    });
    expect(text()).toEqual(["alpha", " theirs"]);
    fault.senderSnapshot = undefined;
    d.drafts.sender.resume();
    await d.send();
    expect(state()).toEqual(INCOMPLETE);
    expect(pane.text()).toEqual(["alphasecond"]);
    reads(true);
    await pull();
    if (arrives) server.web("p", late);
    await rounds(12);
    if (arrives) {
      await settled(page, pane);
      expect(text()).toEqual(["alpha theirs", "late second"]);
      return;
    }
    expect(state()).toEqual({ status: "open", readOnly: "dependencies" });
    expect(pane.text()).toEqual(["alphasecond"]);
    expect(await d.rows()).toHaveLength(1);
  });

  // Nothing the page writes leaves any more: what a repair copies would show on this iPad alone.
  it("does not run on a page that becomes view-only while the read is under way", async () => {
    const page = await start(cleanup);
    const { fault, d, browser, reads, holdReplies, state } = page;
    await d.download();
    const pane = await opened(d);
    fault.send = failing;
    expect(joinSecond(pane).status).toBe("applied");
    await d.settle();
    typeBehind(page, browser(), "second", " theirs");
    reads(false);
    const arrive = holdReplies("sender");
    d.drafts.sender.resume();
    const sent = d.send();
    await page.time.quiet();
    await d.publish({ frames: [{ ...frame("p"), role: "viewer" } as ReturnType<typeof frame>] });
    await page.time.quiet();
    expect(state()).toEqual({ status: "open", readOnly: "not-writable" });
    const rows = await d.rows();
    arrive();
    await sent;
    await page.time.quiet();
    expect(pane.text()).toEqual(["alphasecond"]);
    expect(await d.rows()).toEqual(rows);
  });
});

/** The page read a word that waits for its paragraph, and the server lost the word again: it waits on the page alone. */
describe("a strict refusal while a change the server lost waits on the page", () => {
  async function refused(edit: (pane: TestPane) => { status: string }) {
    const page = await start(cleanup);
    const { server, fault, d, pull, state } = page;
    await d.download();
    const pane = await opened(d);
    fault.send = failing;
    expect(edit(pane).status).toBe("applied");
    await d.settle();
    const before = server.snapshot("p").update;
    lateWord(page).word();
    await pull();
    expect(state()).toEqual(INCOMPLETE);
    server.restore("p", before);
    return { ...page, pane };
  }
  async function end(page: Awaited<ReturnType<typeof refused>>) {
    page.reads(true);
    await page.rounds();
    expect(page.state()).toEqual(INCOMPLETE);
    await closed(page.d, page.pane);
    const pane = await opened(page.d);
    await page.rounds(3);
    await settled(page, pane);
    expect(await page.d.recovered()).toBeUndefined();
  }

  it.each([false, true])("shows typing a browser moved on the page alone (the second request fails: %s)", async (fails) => {
    const page = await refused((pane) => pane.type(" mine", 1));
    page.change(page.browser(), joinLines);
    page.reads(false);
    await sendThrough(page, (request, send) => (request === 2 && fails ? failed(page, send) : send()));
    await end(page);
    expect(page.text()).toEqual(["alpha second mine"]);
  });

  it.each([false, true])("keeps a browser's words in a line the person joined (the second request fails: %s)", async (fails) => {
    const page = await refused(joinSecond);
    const web = page.browser();
    typeBehind(page, web, "second", " theirs");
    page.reads(false);
    await sendThrough(page, (request, send) => {
      if (request === 2) typeBehind(page, web, "second", " later");
      return request === 2 && fails ? failed(page, send) : send();
    });
    await end(page);
    expect(page.text()).toEqual(["alphasecond theirs later"]);
  });
});

/** The downloaded body itself holds a word that waits for its paragraph. */
describe("a page opened with something of the server's waiting", () => {
  async function open(strict: boolean, unsent?: (pane: TestPane) => { status: string }) {
    const page = await start(cleanup, strict);
    const { fault, d, pull, state } = page;
    fault.send = failing;
    await d.download();
    let pane = await opened(d);
    if (unsent) expect(unsent(pane).status).toBe("applied");
    await d.settle();
    await closed(d, pane);
    const { arrives, word } = lateWord(page);
    word();
    await d.download();
    pane = await opened(d);
    await pull();
    expect(state()).toEqual(INCOMPLETE);
    return { ...page, pane, arrives };
  }
  const typeMine = (pane: TestPane) => pane.type(" mine", pane.text().indexOf("alpha"));

  it.each(["before", "after"])("makes typing a strict server refuses recovery text (typed %s the word has its place)", async (typed) => {
    const page = await open(true, typed === "before" ? typeMine : undefined);
    const { d, pull, browser, change, sends, rounds, text, pane, arrives } = page;
    if (typed === "after") {
      arrives();
      await pull();
      expect(typeMine(pane).status).toBe("applied");
      await d.settle();
    }
    change(browser(), deleteAlpha);
    if (typed === "before") arrives();
    await sends();
    await rounds();
    await settled(page, pane);
    expect(text().sort()).toEqual(["late word", "second"]);
    expect(await d.recovered()).toBe(" mine");
  });

  it.each([true, false])("keeps a browser's words in a line the person joined once the word has its place (strict sends: %s)", async (strict) => {
    const page = await open(strict);
    const { d, pull, browser, sends, rounds, text, pane, arrives } = page;
    arrives();
    await pull();
    const { blocks } = pane.view!;
    expect(pane.edit({ type: "joinBackward", at: { block: blocks[pane.text().indexOf("second")]!.ref, offset: 0 } }).status).toBe("applied");
    await d.settle();
    typeBehind(page, browser(), "second", " theirs");
    await sends();
    await rounds();
    await settled(page, pane);
    expect(text().join("|")).toContain("second theirs");
  });

  // It has not been opened again since: but for the sender's reads it does not know what the server holds.
  it("keeps a browser's words in a line the person joined when the page waits again", async () => {
    const page = await open(true);
    const { server, d, pull, browser, sends, rounds, text, state, pane, arrives } = page;
    arrives();
    await pull();
    const second = pane.view!.blocks[pane.text().indexOf("second")]!.ref;
    expect(pane.edit({ type: "joinBackward", at: { block: second, offset: 0 } }).status).toBe("applied");
    await d.settle();
    const clean = server.snapshot("p").update;
    lateWord(page).word();
    await pull();
    server.restore("p", clean);
    expect(state()).toEqual(INCOMPLETE);
    typeBehind(page, browser(), "second", " theirs");
    await sends();
    await rounds();
    expect(text().join("|")).toContain("second theirs");
  });

  /** The page reads something else while the sender's read is under way: it does not repair against that read. */
  async function readsMeanwhile(strict: boolean, fails: boolean) {
    const page = await open(strict);
    const { d, fault, time, pull, browser, holdReplies, rounds, text, state, pane, arrives } = page;
    arrives();
    await pull();
    const second = pane.view!.blocks[pane.text().indexOf("second")]!.ref;
    expect(pane.edit({ type: "joinBackward", at: { block: second, offset: 0 } }).status).toBe("applied");
    await d.settle();
    typeBehind(page, browser(), "second", " theirs");
    const arrive = holdReplies("sender");
    fault.send = undefined;
    d.drafts.sender.resume();
    const sending = d.send();
    await time.quiet();
    typeBehind(page, browser(), "late word", " more");
    await pull();
    expect(pane.text().join("|")).toContain("late word more");
    expect(state()).toEqual(EDITABLE);
    if (fails) fault.send = failing;
    arrive();
    await sending;
    await d.settle();
    fault.send = undefined;
    d.drafts.sender.resume();
    await d.send();
    await rounds();
    return text().join("|");
  }
  it.each([
    [true, false],
    [true, true],
    [false, false],
    [false, true],
  ])("keeps them too when the page reads something else meanwhile (strict sends: %s; the request after it fails: %s)", async (strict, fails) => {
    expect(await readsMeanwhile(strict, fails)).toContain("second theirs");
  });
});

/**
 * Unsent: the person joined "second" to "alpha" and typed " mine" into "third". One browser joined "second" to "alpha" as
 * well, another deleted "third", so that a strict send is refused. The server loses the first browser's join, which it had
 * not saved. A page that waits cannot send that join back: without the person's copy "second" would be gone on the server.
 */
describe("a line the person and a browser both joined, when the server loses the browser's join", () => {
  type Waits = "a move may be torn" | "a change has no place" | "the page opened with something waiting";
  it.each([
    ["a move may be torn", true],
    ["a move may be torn", false],
    ["a change has no place", true],
    ["a change has no place", false],
    ["the page opened with something waiting", true],
    ["the page opened with something waiting", false],
  ] as [Waits, boolean][])("stays on the server (%s; lost before the next request: %s)", async (waits, before) => {
    const page = await start(cleanup);
    const { server, fault, d, pull, browser, change, rounds, state, text } = page;
    server.web("p", browser().append("third"));
    let pane: TestPane;
    let bravo: Uint8Array | undefined;
    if (waits === "a move may be torn") ({ pane, bravo } = await halfMove(page));
    else {
      const { arrives, word } = lateWord(page);
      if (waits === "the page opened with something waiting") word();
      await d.download();
      pane = await opened(d);
      if (waits === "the page opened with something waiting") {
        await pull();
        arrives();
        await pull();
      }
      fault.send = failing;
    }
    expect(state()).toEqual(EDITABLE);
    const second = pane.view!.blocks[pane.text().indexOf("second")]!.ref;
    expect(pane.edit({ type: "joinBackward", at: { block: second, offset: 0 } }).status).toBe("applied");
    expect(pane.type(" mine", pane.text().indexOf("third")).status).toBe("applied");
    await d.settle();
    if (bravo) {
      server.web("p", bravo);
      await pull();
    } else if (waits === "a change has no place") {
      const clean = server.snapshot("p").update;
      lateWord(page).word();
      await pull();
      server.restore("p", clean);
    }
    expect(state()).toEqual(waits === "the page opened with something waiting" ? EDITABLE : INCOMPLETE);
    change(browser(), (doc) => doc.getXmlFragment(DOCUMENT_FIELD).delete(paragraphs(doc).indexOf("third"), 1));
    const kept = server.snapshot("p").update;
    const sent = server.accepted.length;
    change(browser(), (doc) => {
      const [first, second] = [paragraphs(doc).findIndex((line) => line.startsWith("alpha")), paragraphs(doc).indexOf("second")];
      textAt(doc, first).insert("alpha".length, " second");
      doc.getXmlFragment(DOCUMENT_FIELD).delete(second, 1);
    });
    const lose = () => {
      server.restore("p", kept);
      for (const { update } of server.accepted.slice(sent)) server.web("p", Buffer.from(update, "base64url"));
    };
    await sendThrough(page, async (request, send) => {
      if (before && request === 2) lose();
      return send();
    });
    if (!before) lose();
    await rounds();
    expect(text().join("|")).toContain("second");
    expect(await d.recovered()).toBe(" mine");
  });
});

/**
 * The same, and the browser's copy shows nowhere: it joined "second" to "other", which a tab had deleted, so the server collected
 * that copy at once and this iPad's is the only one. The sender's read finds that while the page waits, the next request fails, and
 * what the page waits for arrives. Meanwhile "alpha" was moved, with the paragraph that holds the person's copy, or not.
 */
describe("a line the person joined, when the browser's copy of it shows nowhere", () => {
  it.each([
    [true, true],
    [true, false],
    [false, true],
    [false, false],
  ])('stays (torn: %s, a browser moved "alpha": %s; else the same words arrived before)', async (torn, moved) => {
    const page = await start(cleanup);
    const { server, fault, d, pull, browser, change, returns, rounds, state, text } = page;
    for (const line of ["other", "third", "end"]) server.web("p", browser().append(line));
    const half = torn ? await halfMove(page) : undefined;
    if (!half) await d.download();
    const pane = half?.pane ?? (await opened(d));
    if (!moved) {
      server.web("p", browser().append("second"));
      await pull();
    }
    fault.send = failing;
    const second = pane.view!.blocks[pane.text().indexOf("second")]!.ref;
    expect(pane.edit({ type: "joinBackward", at: { block: second, offset: 0 } }).status).toBe("applied");
    expect(pane.type(" mine", pane.text().indexOf("third")).status).toBe("applied");
    await d.settle();
    const { arrives, word } = lateWord(page);
    const clean = server.snapshot("p").update;
    if (half) server.web("p", half.bravo);
    else word();
    await pull();
    expect(state()).toEqual(INCOMPLETE);
    if (!half) server.restore("p", clean);
    const web = browser();
    const drop = (doc: Y.Doc, line: string) => doc.getXmlFragment(DOCUMENT_FIELD).delete(paragraphs(doc).indexOf(line), 1);
    change(browser(), (doc) => drop(doc, "third"));
    change(browser(), (doc) => drop(doc, "other"));
    change(web, (doc) => {
      lineOf(doc, "other").insert("other".length, " second");
      drop(doc, "second");
    });
    if (moved)
      change(browser(), (doc) => {
        lineOf(doc, "end").insert("end".length, " alpha");
        drop(doc, "alpha");
      });
    await sendThrough(page, (request, send) => (request === 1 ? send() : failed(page, send)));
    if (half) returns(half.mover);
    else {
      arrives();
      word();
    }
    await rounds();
    expect(text().join("|")).toContain("alphasecond");
    expect(await d.recovered()).toBe(" mine");
  });
});

/**
 * The iPad itself hides the browser's copy: the person deleted "gone" and joined "second" to "alpha", both unsent, and a browser
 * joined "second" to "gone". The sender's read finds that while the page waits, and the next request fails.
 */
describe("a line the person joined, when the browser joined it to one the person deleted", () => {
  it.each([true, false])("stays (torn: %s)", async (torn) => {
    const page = await start(cleanup);
    const { server, fault, d, pull, browser, change, returns, rounds, state, text } = page;
    for (const line of ["gone", "third"]) server.web("p", browser().append(line));
    const half = torn ? await halfMove(page) : undefined;
    if (!half) await d.download();
    const pane = half?.pane ?? (await opened(d));
    fault.send = failing;
    const joinUp = (index: number) => pane.edit({ type: "joinBackward", at: { block: pane.view!.blocks[index]!.ref, offset: 0 } }).status;
    const gone = pane.text().indexOf("gone");
    expect(pane.remove(gone, 0, "gone".length).status).toBe("applied");
    expect(joinUp(gone)).toBe("applied");
    expect(joinUp(pane.text().indexOf("second"))).toBe("applied");
    expect(pane.type(" mine", pane.text().indexOf("third")).status).toBe("applied");
    await d.settle();
    const { arrives, word } = lateWord(page);
    const clean = server.snapshot("p").update;
    if (half) server.web("p", half.bravo);
    else word();
    await pull();
    expect(state()).toEqual(INCOMPLETE);
    if (!half) server.restore("p", clean);
    const drop = (doc: Y.Doc, line: string) => doc.getXmlFragment(DOCUMENT_FIELD).delete(paragraphs(doc).indexOf(line), 1);
    change(browser(), (doc) => drop(doc, "third"));
    change(browser(), (doc) => {
      lineOf(doc, "gone").insert("gone".length, " second");
      drop(doc, "second");
    });
    await sendThrough(page, (request, send) => (request === 1 ? send() : failed(page, send)));
    if (half) returns(half.mover);
    else {
      arrives();
      word();
    }
    await rounds();
    expect(text().join("|")).toContain("alphasecond");
  });
});

/**
 * Unsent: the person joined "second" to "alpha" and typed " mine" into "third". One browser joined "second" to "alpha" as well,
 * another deleted "third", so that a strict send is refused. The sender's read brings both while the page waits, and the iPad
 * keeps its own copy beside the browser's (`settle: false`): "second" shows twice. `main` keeps it in the same way while a move
 * may be torn; on the other two pages it shows the browser's copy only once it has read again.
 *
 * `further`: the person joined "third" to "second", and that line to "alpha", and typed into "fourth"; the browser joined
 * "third" to "second" only. The browser's copy then is in a line the person's row deletes. The repair writes it again behind
 * "alpha", as on any page, and as that text is this iPad's own, the person's first copy goes: the line shows once.
 */
describe("a line the person and a browser both joined, on a page that waits", () => {
  type Waits = "a move may be torn" | "a change has no place" | "the page opened with something waiting";
  const WAITS: Waits[] = ["a move may be torn", "a change has no place", "the page opened with something waiting"];
  /** Up to the end of the sender's round. `leaves`: the request after the read works, or fails. */
  async function doubled(waits: Waits, leaves: boolean, further = false) {
    const page = await start(cleanup);
    const { server, fault, d, pull, browser, change, returns, state, text } = page;
    const [line, above, refused] = further ? ["third", "second", "fourth"] : ["second", "alpha", "third"];
    for (const one of further ? ["third", "fourth"] : ["third"]) server.web("p", browser().append(one));
    const late = lateWord(page);
    let half: Awaited<ReturnType<typeof halfMove>> | undefined;
    let pane: TestPane;
    if (waits === "a move may be torn") {
      half = await halfMove(page);
      pane = half.pane;
    } else {
      if (waits === "the page opened with something waiting") late.word();
      await d.download();
      pane = await opened(d);
      if (waits === "the page opened with something waiting") {
        await pull();
        late.arrives();
        await pull();
      }
      fault.send = failing;
    }
    expect(state()).toEqual(EDITABLE);
    for (const start of further ? [line, above] : [line]) {
      const block = pane.view!.blocks[pane.text().findIndex((one) => one.startsWith(start))]!.ref;
      expect(pane.edit({ type: "joinBackward", at: { block, offset: 0 } }).status).toBe("applied");
    }
    expect(pane.type(" mine", pane.text().indexOf(refused)).status).toBe("applied");
    await d.settle();
    if (half) {
      server.web("p", half.bravo);
      await pull();
    } else if (waits === "a change has no place") {
      const clean = server.snapshot("p").update;
      late.word();
      await pull();
      server.restore("p", clean);
    }
    // Built again when what it waited for arrived: it takes edits, and settles as any page does.
    const once = further || waits === "the page opened with something waiting";
    const waiting = waits === "the page opened with something waiting" ? EDITABLE : INCOMPLETE;
    expect(state()).toEqual(waiting);
    change(browser(), (doc) => doc.getXmlFragment(DOCUMENT_FIELD).delete(paragraphs(doc).indexOf(refused), 1));
    change(browser(), (doc) => {
      lineOf(doc, above).insert(above.length, ` ${line}`);
      doc.getXmlFragment(DOCUMENT_FIELD).delete(paragraphs(doc).indexOf(line), 1);
    });
    expect(await sendThrough(page, (request, send) => (leaves || request === 1 ? send() : failed(page, send)))).toBe(2);
    expect(state()).toEqual(waiting);
    expect(times(pane.text(), line)).toBe(once ? 1 : 2);
    expect(times(text(), line)).toBe(leaves && !once ? 2 : 1);
    /** What the page waits for arrives. */
    const whole = () => {
      if (half) return returns(half.mover);
      late.arrives();
      late.word();
    };
    return { ...page, pane, whole };
  }
  const times = (lines: string[], line = "second") => lines.join("|").split(line).length - 1;

  it.each(["a move may be torn", "a change has no place"] as Waits[])("shows once again when the page is whole before the row leaves (%s)", async (waits) => {
    const page = await doubled(waits, false);
    page.fault.send = failing;
    page.whole();
    await page.pull();
    await page.pull();
    expect(times(page.pane.text())).toBe(1);
    page.fault.send = undefined;
    await page.rounds();
    await settled(page, page.pane);
    expect(times(page.text())).toBe(1);
    expect(await page.d.recovered()).toBe(" mine");
  });

  // As on `main`, which shows it twice there as well, and without " mine" as recovery text on the second page.
  it.each([
    ["is on the server twice, for good,", "a move may be torn", 2],
    ["is on the server twice, for good,", "a change has no place", 2],
    ["shows once", "the page opened with something waiting", 1],
  ] as const)("%s when the row leaves while the page waits (%s)", async (_, waits, count) => {
    const page = await doubled(waits, true);
    page.whole();
    await page.rounds();
    await settled(page, page.pane);
    expect(times(page.text())).toBe(count);
    expect(await page.d.recovered()).toBe(" mine");
  });

  it.each(WAITS)("shows once when the person joined it further up, and the row leaves while the page waits (%s)", async (waits) => {
    const page = await doubled(waits, true, true);
    page.whole();
    await page.rounds();
    await settled(page, page.pane);
    expect(await page.d.recovered()).toBe(" mine");
    expect(times(page.text(), "third")).toBe(1);
  });

  /** The page is closed, or the app killed, before a request works; then the page is whole and opened again. */
  async function again(waits: Waits, how: "closed" | "killed") {
    const page = await doubled(waits, false);
    if (how === "killed") page.d.kill();
    else await closed(page.d, page.pane);
    page.whole();
    const d = how === "killed" ? await page.launch() : page.d;
    const pane = await opened(d);
    for (let i = 0; i < 8; i++) {
      await page.time.advance(PROBE_INTERVAL);
      await d.settle();
      d.drafts.sender.resume();
      await d.send();
    }
    expect(d.sessions.session("p")?.state).toEqual(EDITABLE);
    expect(await d.rows()).toEqual([]);
    expect(await d.recovered()).toBe(" mine");
    expect(pane.text()).toEqual(page.text());
    return times(page.text());
  }
  const ways = (waits: Waits[]) => waits.flatMap((one) => (["closed", "killed"] as const).map((how) => [one, how] as const));
  const AGAIN = ways(["a move may be torn", "a change has no place"]);

  it.each(ways(["the page opened with something waiting"]))("shows once when the page is opened again before the row leaves (%s; %s)", async (waits, how) => {
    expect(await again(waits, how)).toBe(1);
  });

  // `main` has it too: at times where a move may be torn, and on every such page that has read the browser's change by itself.
  it.fails.each(AGAIN)("FAULT: shows once when the page is opened again before the row leaves (%s; %s)", async (waits, how) => {
    expect(await again(waits, how)).toBe(1);
  });

  it.each(AGAIN)("is on the server twice then, for everyone (%s; %s)", async (waits, how) => {
    expect(await again(waits, how)).toBe(2);
  });

  it.each(WAITS)("is on the server once when access to the page ends before the row leaves (%s)", async (waits) => {
    const { d, text } = await doubled(waits, false);
    await d.publish({ frames: [] });
    await d.settle();
    expect(d.sessions.session("p")?.state).toEqual({ status: "ended" });
    expect(await d.rows()).toEqual([]);
    expect(await d.recovered()).toBe(" mine");
    expect(times(text())).toBe(1);
  });
});

/**
 * Unsent: the person joined "second" to "alpha". A browser typed " theirs" behind "second", which the page has read (`seen`) or
 * not. The sender's read is answered and on its way when something changes.
 */
describe("the sender's read arrives late on a page that waits", () => {
  async function unsentJoin(torn: boolean, seen = true) {
    const page = await start(cleanup);
    const { server, fault, d, time, log, pull, browser, holdReplies, state } = page;
    server.web("p", browser().append("third"));
    let pane: TestPane;
    let bravo: Uint8Array | undefined;
    if (torn) ({ pane, bravo } = await halfMove(page));
    else {
      await d.download();
      pane = await opened(d);
      fault.send = failing;
    }
    expect(joinSecond(pane).status).toBe("applied");
    await d.settle();
    if (bravo) server.web("p", bravo);
    const clean = server.snapshot("p").update;
    if (!torn) lateWord(page).word();
    await pull();
    if (!torn) server.restore("p", clean);
    expect(state()).toEqual(INCOMPLETE);
    const web = browser();
    typeBehind(page, web, "second", " theirs");
    if (seen) await pull();
    const arrive = holdReplies("sender");
    fault.send = undefined;
    d.drafts.sender.resume();
    const sending = d.send();
    await time.quiet();
    return {
      ...page,
      pane,
      web,
      /** The page's own next read. Its requests are limited: polls until one leaves. */
      async read() {
        const count = () => log.filter(({ kind }) => kind === "snapshot").length;
        const before = count();
        for (let i = 0; i < 12 && count() === before; i++) await pull();
        expect(count()).toBeGreaterThan(before);
      },
      async arrives() {
        arrive();
        await sending;
        await d.settle();
      },
    };
  }

  // The page's own read brings that a browser deleted the word again, or moved it. The sender's older reply still shows it.
  it.each([
    [true, false],
    [true, true],
    [false, false],
    [false, true],
  ])("a word deleted since does not come back, nor one moved show twice (torn: %s, moved: %s)", async (torn, moved) => {
    const page = await unsentJoin(torn);
    page.change(page.web, (doc) => {
      lineOf(doc, "second").delete("second".length, " theirs".length);
      if (moved) lineOf(doc, "third").insert("third".length, " theirs");
    });
    await page.read();
    await page.arrives();
    await page.rounds();
    expect(page.text().slice(0, 2)).toEqual(["alphasecond", moved ? "third theirs" : "third"]);
  });

  // The page's own read brings another browser's word, and repairs nothing while the page waits.
  it.each([true, false])("the browser's words in the joined line are kept when the page read something else since (torn: %s)", async (torn) => {
    const page = await unsentJoin(torn, false);
    typeBehind(page, page.browser(), "third", " more");
    await page.read();
    await page.arrives();
    await page.rounds();
    expect(page.text().slice(0, 2)).toEqual(["alphasecond theirs", "third more"]);
  });

  // The page is `incomplete`, which hides that it is view-only as well.
  it("writes nothing when the page became view-only meanwhile", async () => {
    const page = await unsentJoin(true);
    await page.d.publish({ frames: [{ ...frame("p"), role: "viewer" } as ReturnType<typeof frame>] });
    await page.time.quiet();
    expect(page.state()).toEqual(INCOMPLETE);
    const rows = await page.d.rows();
    await page.arrives();
    expect(await page.d.rows()).toEqual(rows);
  });
});
