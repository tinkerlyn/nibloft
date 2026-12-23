import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { PROBE_INTERVAL } from "../../../src/document/edit/remote";
import { content, writeContent } from "../../../src/document/input/prototypeDocument";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { refuse } from "./fake-server";
import { author, paragraphs, world, type Launch, type TestPane } from "./session-fixture";

/**
 * Typing a strict server refuses on a page where a stored row waits for text the server lost (the README, "Set-aside
 * rows"). The page takes no edits before its first read, but its rows leave meanwhile, and the round after a refusal
 * needs a read the open page takes. A browser deleted the paragraph, so the typing has to end as recovery text.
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
const INCOMPLETE = { status: "open", readOnly: "incomplete" };
const failing = () => refuse(500, "internal");
const textAt = (doc: Y.Doc, index: number) => (doc.getXmlFragment(DOCUMENT_FIELD).get(index) as Y.XmlElement).get(0) as Y.XmlText;
type Browser = ReturnType<typeof author>;

async function start() {
  const w = await world(cleanup, undefined, { strict: true });
  const { server, time } = w;
  const peer = new Y.Doc();
  writeContent(
    peer.getXmlFragment(DOCUMENT_FIELD),
    ["alpha", "second"].map((value) => content.paragraph(null, value)),
  );
  server.web("p", Y.encodeStateAsUpdate(peer));
  peer.destroy();
  const d = await w.launch();
  // The rows the server took although it held all of them already.
  const idle: string[] = [];
  const handle = server.handle.bind(server);
  server.handle = (...args) => {
    const [before, fresh] = [Y.snapshot(server.doc("p")), server.accepted.length];
    handle(...args);
    if (Y.equalSnapshots(before, Y.snapshot(server.doc("p")))) idle.push(...server.accepted.slice(fresh).map(({ id }) => id));
  };
  const { wire } = d.sessions.options;
  const { snapshot } = wire;
  const pull = async () => {
    await time.advance(PROBE_INTERVAL);
    await d.settle();
  };
  return {
    ...w,
    d,
    idle,
    pull,
    text: () => paragraphs(server.doc("p")),
    state: () => d.sessions.session("p")?.state,
    browser() {
      const one = author();
      cleanup.push(async () => one.destroy());
      one.receive(server.snapshot("p").update);
      return one;
    },
    /** One browser change, saved as one update. */
    change(one: Browser, run: (doc: Y.Doc) => void) {
      const vector = Y.encodeStateVector(one.doc);
      one.doc.transact(() => run(one.doc));
      server.web("p", Y.encodeStateAsUpdate(one.doc, vector));
    },
    /** Everything a browser tab still has, sent when it comes back online. */
    returns: (one: Browser) => server.web("p", Y.encodeStateAsUpdate(one.doc)),
    /** The sends work again: the row leaves, and each refusal is answered. */
    async sends() {
      w.fault.send = undefined;
      for (let i = 0; i < 3; i++) {
        d.drafts.sender.resume();
        await d.send();
      }
    },
    async rounds(count = 8) {
      for (let i = 0; i < count; i++) {
        await pull();
        d.drafts.sender.resume();
        await d.send();
      }
    },
    /** The iPad can ask for nothing, or can again. */
    reads(work: boolean) {
      w.fault.changes = w.fault.snapshot = work ? undefined : failing;
    },
    /** Answers the page's reads and keeps the replies on their way until the function it returns is called. */
    holdReplies() {
      let arrive = () => {};
      const arrives = new Promise<void>((resolve) => (arrive = resolve));
      wire.snapshot = async (...args) => {
        const reply = await snapshot(...args);
        await arrives;
        return reply;
      };
      return () => {
        wire.snapshot = snapshot;
        arrive();
      };
    },
  };
}
type Page = Awaited<ReturnType<typeof start>>;
const opened = async (d: Launch) => {
  const pane = d.open();
  await d.settle();
  return pane;
};
const closed = async (d: Launch, pane: TestPane) => {
  pane.close();
  await d.settle();
};

/** The typing is in the recovery text alone, no word shows twice, and the server got nothing it had already. */
async function recoveredOnce({ d, text, state, server, idle }: Page, pane: TestPane) {
  expect(await d.recovered()).toBe(" mine");
  const words = text().join(" ").match(/\w+/g) ?? [];
  expect(words).not.toContain("mine");
  expect(words).toEqual([...new Set(words)]);
  expect(pane.text()).toEqual(text());
  expect(state()).toEqual(EDITABLE);
  expect(await d.rows()).toEqual([]);
  expect(idle).toEqual([]);
  const sent = server.accepted.map(({ id }) => id);
  expect(sent).toEqual([...new Set(sent)]);
}

const variants = ["before", "after"].flatMap((typed) =>
  ["fails", "is slow", "works"].flatMap((read) => [true, false].flatMap((back) => ["a move", "typing"].map((waiting) => ({ typed, read, waiting, back })))),
);

/**
 * A browser moved "bravo" behind "unsaved", or typed " more" there (`waiting`), and the server lost both paragraphs: the
 * row waits. " mine" was typed into "alpha" before the loss, or after it on the page once read (`typed`), and has not
 * left; the page is closed, "bravo" comes back alone or does not (`back`), and a browser deletes "alpha". The page opens
 * and its row leaves, while its first read fails, is slow or works. The tab that has the rest comes back at the end.
 */
describe("typing a strict server refuses around the page's first read", () => {
  it.each(variants)("is recovery text: typed $typed the loss, the read $read, $waiting waits, bravo is back: $back", async (variant) => {
    const page = await start();
    const { server, time, fault, d, pull, browser, change, returns, sends, rounds, reads, holdReplies, state, text } = page;
    const before = server.snapshot("p").update;
    const [writer, other] = [browser(), browser()];
    const bravo = writer.append("bravo");
    server.web("p", other.append("unsaved"));
    server.web("p", bravo);
    await d.download();
    let pane = await opened(d);
    other.receive(bravo);
    const at = (line: string) => textAt(other.doc, paragraphs(other.doc).indexOf(line));
    change(other, () => {
      const [from, to] = [at("bravo"), at("unsaved")];
      const move = variant.waiting === "a move";
      if (move) from.delete(0, "bravo".length);
      to.insert("unsaved".length, move ? " bravo" : " more");
    });
    await pull();
    fault.send = failing;
    if (variant.typed === "before") {
      expect(pane.type(" mine", 0).status).toBe("applied");
      await d.settle();
    }
    reads(false);
    server.restore("p", before);
    server.receipts.clear();
    await d.download();
    await closed(d, pane);
    if (variant.typed === "after") {
      reads(true);
      pane = await opened(d);
      await pull();
      expect(pane.type(" mine", 0).status).toBe("applied");
      await closed(d, pane);
    }
    if (variant.back) server.web("p", bravo);
    change(browser(), (doc) => doc.getXmlFragment(DOCUMENT_FIELD).delete(0, 1));

    reads(variant.read !== "fails");
    const arrive = variant.read === "is slow" ? holdReplies() : undefined;
    pane = d.open();
    if (arrive) await time.quiet();
    else await d.settle();
    expect((await d.rows()).map(({ typed }) => typed)).toEqual([" mine"]);
    await sends();
    // The round moved it before the page's first read, and the page takes no edits any earlier for it.
    expect(await d.recovered()).toBe(" mine");
    expect(pane.text().join(" ")).not.toContain("mine");
    if (variant.read !== "works") {
      expect(state()).toEqual(INCOMPLETE);
      expect(pane.type(" more", 0).status).toBe("refused");
    }
    reads(true);
    arrive?.();
    await rounds();
    // Half of the move is back: read-only until the rest is, as before this page was opened.
    expect(state()).toEqual(variant.back && variant.waiting === "a move" ? INCOMPLETE : EDITABLE);
    returns(other);
    await rounds();
    await recoveredOnce(page, pane);
    expect(text().filter(Boolean).sort()).toEqual(variant.waiting === "a move" ? ["second", "unsaved bravo"] : ["bravo", "second", "unsaved more"]);
  });
});

/**
 * The same, in the steps a loss walk found: the typing after the loss, the read failing throughout, and the page looked
 * at again before the sends: `unread`, with "bravo" back so that a move may be torn (`torn`), and with a further change
 * of the server's that has no place on the page (`pending`).
 */
describe("typing a strict server refuses on a page where a stored row waits", () => {
  it.each([
    ["before the page's first read", { unread: true, torn: false, pending: false }],
    ["before that read, when a move may be torn", { unread: true, torn: true, pending: false }],
    ["while another change has no place on the page", { unread: false, torn: true, pending: true }],
    ["once the page has been read and takes edits", { unread: false, torn: false, pending: false }],
    ["once the page has been read and a move may be torn", { unread: false, torn: true, pending: false }],
  ])("is recovery text %s", async (_, { unread, torn, pending }) => {
    const page = await start();
    const { server, fault, d, pull, browser, change, returns, sends, rounds, reads, state, text } = page;
    const before = server.snapshot("p").update;
    const [writer, mover, other] = [browser(), browser(), author()];
    cleanup.push(async () => other.destroy());
    const bravo = writer.append("bravo");
    server.web("p", mover.append("unsaved"));
    server.web("p", bravo);
    await d.download();
    let pane = await opened(d);
    mover.receive(bravo);
    const at = (line: string) => textAt(mover.doc, paragraphs(mover.doc).indexOf(line));
    change(mover, () => at("bravo").delete(0, "bravo".length));
    change(mover, () => at("unsaved").insert("unsaved".length, " bravo"));
    await pull();
    reads(false);
    server.restore("p", before);
    server.receipts.clear();
    await d.download();
    await closed(d, pane);
    reads(true);
    pane = await opened(d);
    await pull();
    expect(state()).toEqual(EDITABLE);
    fault.send = failing;
    expect(pane.type(" mine", 0).status).toBe("applied");
    await d.settle();
    if (unread) {
      await closed(d, pane);
      reads(false);
      pane = await opened(d);
    }
    if (torn) {
      server.web("p", bravo);
      if (unread) await d.download().then(() => d.settle());
      else await pull();
    }
    change(browser(), (doc) => doc.getXmlFragment(DOCUMENT_FIELD).delete(0, 1));
    const lost = other.append("lost");
    if (pending) server.web("p", other.extend(0, " word"));
    if (!unread) await pull();
    expect(state()).toEqual(torn || unread ? INCOMPLETE : EDITABLE);
    await sends();
    reads(true);
    if (pending) server.web("p", lost);
    await rounds();
    expect(state()).toEqual(torn ? INCOMPLETE : EDITABLE);
    returns(mover);
    await rounds();
    await recoveredOnce(page, pane);
    expect(text().filter(Boolean).sort()).toEqual([...(pending ? ["lost word"] : []), "second", "unsaved bravo"]);
  });
});

/**
 * What taking that read costs. The rows wait for it, also what the server would take of them. And the page's own first
 * read can be answered before it and arrive after it: then the older state looks as if the server had lost what was
 * written between the two.
 */
describe("a page whose first read arrives after the read of a refused round", () => {
  /** A row waits, " mine" and " kept" are unsent, and a pull brought "extra", which the server loses too or keeps (`lost`). */
  async function waiting(lost: boolean) {
    const page = await start();
    const { server, fault, d, pull, browser, change, reads, time, holdReplies } = page;
    const [other, writer] = [browser(), browser()];
    const [before, extra] = [server.snapshot("p").update, writer.append("extra")];
    server.web("p", other.append("unsaved"));
    await d.download();
    let pane = await opened(d);
    change(other, (doc) => textAt(doc, paragraphs(doc).indexOf("unsaved")).insert("unsaved".length, " more"));
    server.web("p", extra);
    await pull();
    expect(pane.text()).toContain("extra");
    fault.send = failing;
    expect(pane.type(" mine", 0).status).toBe("applied");
    expect(pane.type(" kept", 1).status).toBe("applied");
    await d.settle();
    reads(false);
    server.restore("p", before);
    server.receipts.clear();
    if (!lost) server.web("p", extra);
    await d.download();
    await closed(d, pane);
    change(browser(), (doc) => doc.getXmlFragment(DOCUMENT_FIELD).delete(0, 1));
    reads(true);
    const arrive = holdReplies();
    pane = d.open();
    await time.quiet();
    expect(page.state()).toEqual(INCOMPLETE);
    return { ...page, pane, arrive };
  }

  it("sends what the server lost besides once, and it shows once", async () => {
    const page = await waiting(true);
    expect(page.text()).toEqual(["second"]);
    await page.sends();
    page.arrive();
    await page.rounds();
    await recoveredOnce(page, page.pane);
    expect(page.text()).toEqual(["second kept", "extra"]);
  });

  it("keeps all of the typing unsent while the sender's read fails, and sends it once that works", async () => {
    const page = await waiting(false);
    page.fault.senderSnapshot = failing;
    await page.sends();
    expect((await page.d.rows()).map(({ typed }) => typed).join("")).toBe(" mine kept");
    expect(await page.d.recovered()).toBeUndefined();
    expect(page.text()).toEqual(["second", "extra"]);
    page.fault.senderSnapshot = undefined;
    page.arrive();
    await page.rounds();
    await recoveredOnce(page, page.pane);
    expect(page.text()).toEqual(["second kept", "extra"]);
  });

  it("sends a browser's text from between the two reads once more, which changes nothing", async () => {
    const page = await waiting(false);
    page.server.web("p", page.browser().append("newer"));
    await page.sends();
    const { length } = page.idle;
    page.arrive();
    await page.rounds();
    expect({ length, after: page.idle.length }).toEqual({ length: 0, after: 1 });
    page.idle.length = 0;
    await recoveredOnce(page, page.pane);
    expect(page.text()).toEqual(["second kept", "extra", "newer"]);
  });

  it("does the same as an ordinary page whose later read is overtaken", async () => {
    const page = await start();
    const { server, time, fault, d, browser, change, sends, rounds, holdReplies } = page;
    const pane = await opened(d);
    await d.download();
    await d.settle();
    const web = browser();
    fault.send = failing;
    expect(pane.type(" mine", 0).status).toBe("applied");
    await d.settle();
    const arrive = holdReplies();
    change(web, (doc) => doc.getXmlFragment(DOCUMENT_FIELD).delete(0, 1));
    await time.advance(PROBE_INTERVAL);
    server.web("p", web.append("newer"));
    await sends();
    expect(page.idle).toEqual([]);
    arrive();
    await rounds();
    expect(page.idle).toHaveLength(1);
    page.idle.length = 0;
    await recoveredOnce(page, pane);
    expect(page.text()).toEqual(["second", "newer"]);
  });
});
