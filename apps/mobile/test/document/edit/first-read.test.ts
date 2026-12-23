import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { PROBE_INTERVAL } from "../../../src/document/edit/remote";
import { content, writeContent } from "../../../src/document/input/prototypeDocument";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { appendDocumentUpdate } from "../../../src/storage";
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
    /** Answers the page's reads, or the sender's, and keeps the replies on their way until the function it returns is called. */
    holdReplies(of: "page" | "sender" = "page") {
      const wire = (of === "page" ? d.sessions.options : d.sendContext).wire as { snapshot: (...args: unknown[]) => Promise<unknown> };
      const { snapshot } = wire;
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

  /** The row is refused, and the sender's read is answered and on its way. */
  async function senderReads(page: Awaited<ReturnType<typeof waiting>>) {
    const { d, fault, time } = page;
    const arrive = page.holdReplies("sender");
    const asked = page.log.length;
    fault.send = undefined;
    d.drafts.sender.resume();
    const sending = d.drafts.sender.flush(d.sendContext);
    await time.quiet();
    expect(page.log.slice(asked).map(({ kind }) => kind)).toEqual(["send"]);
    return async () => {
      arrive();
      await sending;
      await time.quiet();
    };
  }

  // Closed and opened again meanwhile, the page is built without that read, as an ordinary page is too.
  it("shows the typing beside the recovery text when it opens again during the sender's read, until a read works", async () => {
    const page = await waiting(false);
    const { d, time, reads, rounds } = page;
    reads(false);
    const arrive = await senderReads(page);
    page.pane.close();
    const pane = d.open();
    await time.quiet();
    await arrive();
    await time.advance(60_000);
    expect(await d.recovered()).toBe(" mine");
    expect(pane.text()[0]).toBe("alpha mine");
    page.arrive();
    reads(true);
    await rounds();
    await recoveredOnce(page, pane);
    expect(page.text()).toEqual(["second kept", "extra"]);
  });

  // The older reply lacks the deletion the page has read by then, which looks like half of a move (`torn`).
  it("is read-only again when the sender's older reply arrives after its own, until a send works", async () => {
    const page = await waiting(false);
    const { time, fault, browser, change, pull, rounds, state } = page;
    const arrive = await senderReads(page);
    change(browser(), (doc) => textAt(doc, paragraphs(doc).indexOf("extra")).delete(0, "extra".length));
    page.arrive();
    await pull();
    await pull();
    expect(page.pane.text()).not.toContain("extra");
    expect(state()).toEqual(EDITABLE);
    fault.send = failing;
    await arrive();
    expect(state()).toEqual(INCOMPLETE);
    await time.advance(3_600_000);
    expect(state()).toEqual(INCOMPLETE);
    fault.send = undefined;
    await rounds();
    await recoveredOnce(page, page.pane);
    expect(page.text()).toEqual(["second kept", ""]);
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

/**
 * The round after a refusal also repairs the iPad's moves against the read it took, as on a page that takes edits: typing
 * a browser moved follows the browser's copy, and what a browser typed into a line the person joined away is copied.
 */
describe("the repair before the page's first read", () => {
  /** A row waits, `edit` is unsent, and the page is closed. */
  async function unsent(edit: (pane: TestPane) => { status: string }) {
    const page = await start();
    const { server, fault, d, pull, browser, change, reads } = page;
    const [other, before] = [browser(), server.snapshot("p").update];
    server.web("p", other.append("unsaved"));
    await d.download();
    let pane = await opened(d);
    change(other, (doc) => textAt(doc, paragraphs(doc).indexOf("unsaved")).insert("unsaved".length, " more"));
    await pull();
    reads(false);
    server.restore("p", before);
    server.receipts.clear();
    await d.download();
    await closed(d, pane);
    reads(true);
    pane = await opened(d);
    await pull();
    fault.send = failing;
    expect(edit(pane).status).toBe("applied");
    await d.settle();
    await closed(d, pane);
    return page;
  }

  it.each([false, true])("keeps typing a browser moved on the page alone (a request after the refusal fails: %s)", async (fails) => {
    const page = await unsent((pane) => pane.type(" mine", 1));
    const { fault, d, browser, change, reads, rounds, text } = page;
    change(browser(), (doc) => {
      textAt(doc, 0).insert("alpha".length, " second");
      doc.getXmlFragment(DOCUMENT_FIELD).delete(1, 1);
    });
    reads(false);
    const pane = await opened(d);
    let requests = 0;
    fault.send = () => (++requests === 2 && fails ? failing() : undefined);
    d.drafts.sender.resume();
    await d.send();
    expect(page.state()).toEqual(INCOMPLETE);
    reads(true);
    await rounds();
    expect(text()).toEqual(["alpha second mine"]);
    expect(pane.text()).toEqual(text());
    expect(await d.recovered()).toBeUndefined();
    expect(page.state()).toEqual(EDITABLE);
  });

  it("keeps the next request strict, so that a browser's word on its way into a line the person joined is not hidden", async () => {
    const page = await unsent((pane) => pane.edit({ type: "joinBackward", at: { block: pane.view!.blocks[1]!.ref, offset: 0 } }));
    const { fault, d, server, browser, change, reads, rounds, text } = page;
    const web = browser();
    change(web, (doc) => textAt(doc, 1).insert("second".length, " theirs"));
    reads(false);
    const pane = await opened(d);
    const strict: boolean[] = [];
    fault.send = (_, __, one) => {
      if (strict.push(one) === 2) change(web, (doc) => textAt(doc, 1).insert("second theirs".length, " later"));
      return undefined;
    };
    d.drafts.sender.resume();
    await d.send();
    reads(true);
    await rounds();
    expect(strict).not.toContain(false);
    expect(server.text("p")).toContain("theirs later");
    expect(text()).toEqual(["alphasecond theirs later"]);
    expect(pane.text()).toEqual(text());
  });
});

/** The same, whenever the page's first read comes, and beside an ordinary page, whose rounds repair on `main` too. */
describe("the repair of a refused round, beside an ordinary page", () => {
  /** `edit` is unsent and the page is closed. `waits`: a stored row waits, so that it opens not read. */
  async function unsent(waits: boolean, edit: (pane: TestPane) => { status: string }) {
    const page = await start();
    const { server, fault, d, pull, browser, change, reads } = page;
    if (waits) {
      const [other, before] = [browser(), server.snapshot("p").update];
      server.web("p", other.append("unsaved"));
      await d.download();
      const pane = await opened(d);
      change(other, (doc) => textAt(doc, paragraphs(doc).indexOf("unsaved")).insert("unsaved".length, " more"));
      await pull();
      reads(false);
      server.restore("p", before);
      server.receipts.clear();
      await d.download();
      await closed(d, pane);
      reads(true);
    } else await d.download();
    fault.send = failing;
    const pane = await opened(d);
    await pull();
    expect(edit(pane).status).toBe("applied");
    await d.settle();
    await closed(d, pane);
    return page;
  }
  const joined = (doc: Y.Doc) => {
    textAt(doc, 0).insert("alpha".length, " second");
    doc.getXmlFragment(DOCUMENT_FIELD).delete(1, 1);
  };
  /** Opens the page with its first read as `first` says; the function it returns lets that read arrive or work. */
  async function open({ d, time, reads, holdReplies }: Page, first: string) {
    const arrive = first === "is slow" ? holdReplies() : () => {};
    reads(first !== "fails");
    const pane = d.open();
    if (first === "works") await d.settle();
    else await time.quiet();
    return {
      pane,
      firstRead() {
        reads(true);
        arrive();
      },
    };
  }

  it.each([
    [true, "is slow"],
    [true, "works"],
    [false, "fails"],
    [false, "is slow"],
    [false, "works"],
  ])("keeps typing a browser moved on the page alone (a stored row waits: %s; the first read %s)", async (waits, first) => {
    const page = await unsent(waits, (pane) => pane.type(" mine", 1));
    page.change(page.browser(), joined);
    const { pane, firstRead } = await open(page, first);
    await page.sends();
    firstRead();
    await page.rounds();
    expect(page.text()).toEqual(["alpha second mine"]);
    expect(pane.text()).toEqual(page.text());
    expect(await page.d.recovered()).toBeUndefined();
  });

  it.each([
    [true, "is slow"],
    [false, "is slow"],
    [false, "fails"],
  ])("shows that typing once when the request after the refusal fails (a stored row waits: %s; the first read %s)", async (waits, first) => {
    const page = await unsent(waits, (pane) => pane.type(" mine", 1));
    page.change(page.browser(), joined);
    const { pane, firstRead } = await open(page, first);
    let requests = 0;
    page.fault.send = () => (++requests === 2 ? failing() : undefined);
    page.d.drafts.sender.resume();
    await page.d.send();
    firstRead();
    await page.rounds();
    expect(page.text()).toEqual(["alpha second mine"]);
    expect(pane.text()).toEqual(page.text());
    expect(await page.d.recovered()).toBeUndefined();
  });

  // The browser types " later" as the second request leaves; an ordinary page reads before its first and needs no second.
  it.each([
    [true, "before the second request"],
    [true, "after the sends"],
    [false, "before the second request"],
    [false, "after the sends"],
    [false, "once the sends are over, having failed"],
  ])("keeps a browser's words in a line the person joined (a stored row waits: %s; the first read arrives %s)", async (waits, when) => {
    const page = await unsent(waits, (pane) => pane.edit({ type: "joinBackward", at: { block: pane.view!.blocks[1]!.ref, offset: 0 } }));
    const { d, fault, browser, change, pull, rounds, state, text } = page;
    const web = browser();
    change(web, (doc) => textAt(doc, 1).insert("second".length, " theirs"));
    const { pane, firstRead } = await open(page, when.endsWith("failed") ? "fails" : "is slow");
    const { wire } = d.sendContext;
    const { send } = wire;
    let requests = 0;
    wire.send = async (...args) => {
      if (++requests === 2) {
        if (when === "before the second request") {
          firstRead();
          await pull();
          expect(state()).toEqual(EDITABLE);
        }
        change(web, (doc) => textAt(doc, 1).insert("second theirs".length, " later"));
      }
      return send(...args);
    };
    fault.send = undefined;
    d.drafts.sender.resume();
    await d.send();
    wire.send = send;
    firstRead();
    await rounds();
    expect(requests > 1).toBe(waits);
    expect(text()).toEqual([`alphasecond theirs${waits ? " later" : ""}`]);
    expect(pane.text()).toEqual(text());
  });

  // As a kill leaves it between storing a read and the row its repair makes.
  it("does not repair when it only opens, before any read", async () => {
    const page = await unsent(true, (pane) => pane.edit({ type: "joinBackward", at: { block: pane.view!.blocks[1]!.ref, offset: 0 } }));
    const { d, time, reads, rounds, text } = page;
    const web = page.browser();
    const vector = Y.encodeStateVector(web.doc);
    page.change(web, (doc) => textAt(doc, 1).insert("second".length, " theirs"));
    const bytes = Y.encodeStateAsUpdate(web.doc, vector);
    await d.replica.write((tx) => appendDocumentUpdate(tx, { pageId: "p", operationId: page.newId(), bytes, origin: "remote" }));
    const rows = await d.rows();
    reads(false);
    const pane = await opened(d);
    await time.advance(60_000);
    expect(await d.rows()).toEqual(rows);
    expect(pane.text()[0]).toBe("alphasecond");
    reads(true);
    page.fault.send = undefined;
    await rounds();
    expect(text()).toEqual(["alphasecond theirs"]);
    expect(pane.text()).toEqual(text());
    expect(await d.rows()).toEqual([]);
  });
});
