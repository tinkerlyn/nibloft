import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readSidebarSnapshot } from "../../../src/sync/view";
import { identity, page as catalogPage } from "../../downloads/fixtures";
import { refuse } from "./fake-server";
import { deleteFirst, LIMIT, opened, pull, rowWaits, typedIntoLost, typedOpen } from "./large-page-fixture";
import { author, paragraphs, type Launch, type TestPane, type World } from "./session-fixture";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

/**
 * A page the server does not answer whole (over 4 MiB, `document_too_large`; `LIMIT` here), with edits of this iPad that
 * cannot leave before it has been read whole: what the editor screen is told (`DocumentDrafts.editorBlock`), and where
 * these edits count as unsent work. What the screen makes of it is in `editor-screen.test.tsx` and
 * `editor-screen.real.test.tsx`.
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
const HOUR = 3_600_000;
const INCOMPLETE = { status: "open", readOnly: "incomplete" };
const told = async (d: Launch) => (await d.drafts.editorBlock("p"))?.unsentTooLarge ?? false;
const state = (d: Launch) => d.sessions.session("p")?.state;
const typed = async (d: Launch) => (await d.rows()).map((row) => row.typed).join("");
/** Enter in the middle of "second" moves "ond", which the sender reads the page for. */
const splitSecond = (pane: TestPane) => expect(pane.edit({ type: "split", at: { block: pane.view!.blocks[1]!.ref, offset: 3 } }).status).toBe("applied");
/** What an open screen hears: whether it is told, each time it is asked to look again. */
function hears(d: Launch) {
  const heard: boolean[] = [];
  let reading = Promise.resolve();
  const stop = d.drafts.subscribeEditor("p", () => {
    reading = reading.then(async () => void heard.push(await told(d)));
  });
  cleanup.push(async () => stop());
  return async () => {
    await reading;
    return heard.filter((value, index) => value !== (index ? heard[index - 1] : false));
  };
}

it("tells the screen while a stored row waits, once, also after a relaunch, until the edits have left", async () => {
  const page = await rowWaits(cleanup);
  const { w } = page;
  let { d } = page;
  deleteFirst(page, cleanup);
  w.server.replyLimit = LIMIT;
  let heard = hears(d);
  const changed = vi.fn();
  d.drafts.sender.subscribeWaiting(changed);
  let pane = await opened(d);
  await w.time.advance(HOUR);
  expect(await told(d)).toBe(true);
  expect(state(d)).toEqual(INCOMPLETE);
  // The sender tries again every minute, and the screen hears it once.
  expect(await heard()).toEqual([true]);
  expect(changed).toHaveBeenCalledTimes(1);
  pane.close();
  await d.settle();
  expect(await told(d)).toBe(true);

  d.kill();
  d = await w.launch();
  heard = hears(d);
  pane = await opened(d);
  await w.time.advance(HOUR);
  expect(await heard()).toEqual([true]);
  expect(await typed(d)).toBe(" mine kept");

  w.server.replyLimit = 4 * 1024 * 1024;
  await w.time.advance(5 * 60_000);
  expect(await d.rows()).toEqual([]);
  expect(await heard()).toEqual([true, false]);
  expect(await d.recovered()).toBe(" mine");
  expect(paragraphs(w.server.doc("p"))[0]).toBe("second kept");
  // The open page was found too large itself, and is read again only when it is opened again.
  await w.time.advance(HOUR);
  expect(state(d)).toEqual(INCOMPLETE);
  pane.close();
  await d.settle();
  pane = await opened(d);
  expect(state(d)).toEqual({ status: "open", readOnly: null });
  pane.close();
});

it("tells it on a page that takes edits, whose size the iPad has not met yet, and for what is typed meanwhile", async () => {
  const page = await typedOpen(cleanup);
  const { w, d, pane } = page;
  const heard = hears(d);
  deleteFirst(page, cleanup);
  w.server.replyLimit = LIMIT;
  await w.time.advance(HOUR);
  expect(state(d)).toEqual({ status: "open", readOnly: null });
  expect(await told(d)).toBe(true);
  // The server would take this row, which waits behind the other.
  expect(pane.type(" kept", 0).status).toBe("applied");
  await w.time.advance(HOUR);
  expect(await typed(d)).toBe(" mine kept");
  expect(await heard()).toEqual([true]);
  w.server.replyLimit = 4 * 1024 * 1024;
  await w.time.advance(5 * 60_000);
  expect(await d.rows()).toEqual([]);
  expect(await heard()).toEqual([true, false]);
  expect(paragraphs(w.server.doc("p"))[0]).toBe("second kept");
});

it("tells it for edits from before the person signed in again, which are matched with the server first", async () => {
  const { w, d } = await typedIntoLost(cleanup, { session: "session-2" });
  w.server.replyLimit = LIMIT;
  const heard = hears(d);
  const pane = await opened(d);
  await w.time.advance(HOUR);
  expect(state(d)).toEqual({ status: "reconciling" });
  expect(await heard()).toEqual([true]);
  expect(await typed(d)).toBe(" mine");
  w.server.replyLimit = 4 * 1024 * 1024;
  await w.time.advance(5 * 60_000);
  expect(await heard()).toEqual([true, false]);
  expect(await d.rows()).toEqual([]);
  expect(await d.recovered()).toBe(" mine");
  pane.close();
});

it("says nothing when the server takes the edits, though it does not answer the page whole", async () => {
  const { w, d } = await rowWaits(cleanup);
  w.server.replyLimit = LIMIT;
  const heard = hears(d);
  const pane = await opened(d);
  await w.time.advance(HOUR);
  expect(state(d)).toEqual(INCOMPLETE);
  expect(await d.rows()).toEqual([]);
  expect(paragraphs(w.server.doc("p")).slice(0, 2)).toEqual(["alpha mine", "second kept"]);
  expect(await heard()).toEqual([]);
  pane.close();
});

it("says nothing when only the read before a move is refused, without which the edits leave too", async () => {
  const { w, d, pane } = await typedOpen(cleanup);
  const heard = hears(d);
  splitSecond(pane);
  // Not even what the iPad lacks of the page is answered, and at first the server takes no edits for another reason.
  w.server.replyLimit = 0;
  w.fault.send = () => refuse(500, "internal");
  await w.time.advance(HOUR);
  expect(await d.rows()).not.toEqual([]);
  w.fault.send = undefined;
  await w.time.advance(HOUR);
  expect(await d.rows()).toEqual([]);
  expect(paragraphs(w.server.doc("p")).slice(0, 3)).toEqual(["alpha mine", "sec", "ond"]);
  expect(await heard()).toEqual([]);
});

it("goes on saying it when the read before a move is answered, which can be little of the page", async () => {
  const page = await typedOpen(cleanup);
  const { w, d, pane } = page;
  const heard = hears(d);
  deleteFirst(page, cleanup);
  w.server.replyLimit = LIMIT;
  await w.time.advance(HOUR);
  const before = w.reads.length;
  splitSecond(pane);
  await w.time.advance(HOUR);
  expect(w.reads.slice(before).map(({ kind }) => kind)).toContain("moves");
  expect(await heard()).toEqual([true]);
});

it("stops saying it once the page can be read whole, though the edits cannot leave for another reason", async () => {
  const page = await rowWaits(cleanup);
  const { w, d } = page;
  deleteFirst(page, cleanup);
  w.server.replyLimit = LIMIT;
  const heard = hears(d);
  const pane = await opened(d);
  await w.time.advance(HOUR);
  w.server.replyLimit = 4 * 1024 * 1024;
  w.fault.send = () => refuse(500, "internal");
  await w.time.advance(HOUR);
  expect(await typed(d)).toBe(" kept");
  expect(await heard()).toEqual([true, false]);
  pane.close();
});

it("says nothing when the read fails for another reason, and goes on saying it while the iPad is offline", async () => {
  const page = await rowWaits(cleanup);
  const { w, d } = page;
  deleteFirst(page, cleanup);
  w.fault.snapshot = w.fault.senderSnapshot = () => refuse(500, "internal");
  const heard = hears(d);
  const pane = await opened(d);
  await w.time.advance(HOUR);
  expect(await typed(d)).toBe(" mine kept");
  expect(await heard()).toEqual([]);
  w.fault.snapshot = w.fault.senderSnapshot = undefined;
  w.server.replyLimit = LIMIT;
  await w.time.advance(HOUR);
  expect(await heard()).toEqual([true]);
  d.setOnline(() => false);
  await w.time.advance(HOUR);
  d.setOnline(() => true);
  w.fault.send = w.fault.senderSnapshot = () => refuse(500, "internal");
  await w.time.advance(HOUR);
  expect(await told(d)).toBe(true);
  expect(await heard()).toEqual([true]);
  pane.close();
});

it("tells it for a page the trash gave back, whose text the iPad no longer has", async () => {
  const { w, d } = await typedIntoLost(cleanup, { frames: [], trash: ["p"] }, { frames: [catalogPage("p")], trash: [] });
  w.server.replyLimit = LIMIT;
  const heard = hears(d);
  const pane = await opened(d);
  await w.time.advance(HOUR);
  expect(state(d)).toEqual({ status: "waiting" });
  expect(await heard()).toEqual([true]);
  expect(await typed(d)).toBe(" mine");
  pane.close();
});

it("counts what the person typed, not text the server lost, which the iPad gives back", async () => {
  const page = await rowWaits(cleanup);
  const { w, d } = page;
  deleteFirst(page, cleanup);
  w.server.replyLimit = LIMIT;
  const heard = hears(d);
  const pane = await opened(d);
  await w.time.advance(HOUR);
  const mark = (server: number) =>
    d.replica.write(function* (tx) {
      yield* tx.run({ table: "document_edits", key: "p" }, "UPDATE document_edits SET server = ? WHERE page_id = 'p'", [server]);
    });
  await mark(1);
  expect(await heard()).toEqual([true, false]);
  await mark(0);
  expect(await heard()).toEqual([true, false, true]);
  pane.close();
});

it("does not say it of what is typed after the edits became recovery text, before the server was asked", async () => {
  const page = await rowWaits(cleanup);
  const { w, d } = page;
  deleteFirst(page, cleanup);
  w.server.replyLimit = LIMIT;
  let pane = await opened(d);
  await w.time.advance(HOUR);
  expect(await told(d)).toBe(true);
  await d.publish({ frames: [] });
  await d.settle();
  expect(await d.rows()).toEqual([]);
  expect(await d.recovered()).toBe(" mine kept");
  expect(await told(d)).toBe(false);
  pane.close();
  await d.publish({ frames: [catalogPage("p")] });
  await d.download();
  w.server.replyLimit = 4 * 1024 * 1024;
  pane = await opened(d);
  await pull(page);
  w.fault.send = () => refuse(500, "internal");
  expect(pane.type(" later", 0).status).toBe("applied");
  await d.settle();
  expect(await typed(d)).toBe(" later");
  expect(await told(d)).toBe(false);
  pane.close();
});

/**
 * An open page can take no read for the round after a strict refusal: its text is not on the iPad, it was found too large
 * itself, or a change on it has no place. The refusals in a row would send the typing plain at the third, into the
 * paragraph a browser deleted, while the page says that it is still on this iPad.
 */
describe("typing a strict server refuses, on an open page that takes no read", () => {
  type Page = { w: World; d: Launch };
  const FULL = 4 * 1024 * 1024;
  const failing = () => refuse(500, "internal");
  /** The page is closed, the server has refused to answer it whole, and " mine" waits in a paragraph a browser deleted. */
  async function noted() {
    const page = await typedOpen(cleanup);
    const { w, d } = page;
    w.fault.send = failing;
    page.pane.close();
    await d.settle();
    deleteFirst(page, cleanup);
    w.server.replyLimit = LIMIT;
    w.fault.send = undefined;
    await w.time.advance(HOUR);
    return page;
  }
  /** Typing of a browser's reaches the open page before the paragraph it is in, which the server has got since. */
  async function withoutPlace(page: Page) {
    const other = author();
    cleanup.push(async () => other.destroy());
    const late = other.append("late");
    page.w.server.web("p", other.extend(0, " word"));
    await pull(page);
    expect(state(page.d)).toEqual(INCOMPLETE);
    page.w.server.web("p", late);
  }
  /** Three attempts of the sender in a row, before anything else runs. */
  async function attempts({ d }: Pick<Page, "d">) {
    for (let i = 0; i < 3; i++) {
      d.drafts.sender.resume();
      await d.send();
    }
  }
  /**
   * An incomplete page takes the sender's read: the typing is recovery text at once. On the others it waits on for the open
   * page to take the smaller page or to close, and is recovery text then.
   */
  async function smaller({ w, d, pane, ends }: Page & { pane: TestPane; ends: () => Promise<unknown> }) {
    const incomplete = JSON.stringify(state(d)) === JSON.stringify(INCOMPLETE);
    w.server.replyLimit = FULL;
    await attempts({ d });
    if (incomplete) {
      expect(await d.rows()).toEqual([]);
      expect(await d.recovered()).toBe(" mine");
    } else expect(await typed(d)).toContain(" mine");
    await ends();
    await d.settle();
    await w.time.advance(HOUR);
    expect(await d.rows()).toEqual([]);
    expect(await d.recovered()).toBe(" mine");
    expect(paragraphs(w.server.doc("p")).join("")).not.toContain(" mine");
    pane.close();
  }
  const cases = {
    /** The trash gave the page back without its text. */
    async waiting() {
      const page = await rowWaits(cleanup);
      const { w, d } = page;
      deleteFirst(page, cleanup);
      w.server.replyLimit = LIMIT;
      await d.publish({ frames: [], trash: ["p"] });
      await d.publish({ frames: [catalogPage("p")], trash: [] });
      await w.time.advance(HOUR);
      const pane = await opened(d);
      expect(state(d)).toEqual({ status: "waiting" });
      return { ...page, pane, ends: () => d.download() };
    },
    /** Its own read was refused for its size too, so it reads again only when it is opened again. */
    async "too large"() {
      const page = await noted();
      const { w, d } = page;
      w.server.replyLimit = 10;
      const pane = await opened(d);
      expect(state(d)).toEqual({ status: "open", readOnly: "too-large" });
      return { ...page, pane, ends: async () => pane.close() };
    },
    /** A browser typed into a paragraph that reached the server after that typing, and not the iPad yet. */
    async incomplete() {
      const page = await noted();
      const pane = await opened(page.d);
      await pull(page);
      await withoutPlace(page);
      return { ...page, pane, ends: () => pull(page) };
    },
    /** The same, and the server has not refused a read of the page before. */
    async "incomplete, not refused before"() {
      const page = await typedOpen(cleanup);
      const { w } = page;
      w.fault.send = failing;
      deleteFirst(page, cleanup);
      await withoutPlace(page);
      w.server.replyLimit = LIMIT;
      w.fault.send = undefined;
      return { ...page, ends: () => pull(page) };
    },
  };

  it("waits while a page the trash gave back is closed", async () => {
    const page = await cases.waiting();
    page.pane.close();
    await page.d.settle();
    await page.w.time.advance(HOUR);
    expect(await told(page.d)).toBe(true);
    expect(await typed(page.d)).toContain(" mine");
  });

  // With the page open it is kept (below). Closed, the read that is answered names nothing the typing was in.
  it.fails("FAULT: is recovery text after that page has become smaller while it was closed, not lost", async () => {
    const { w, d, pane } = await cases.waiting();
    pane.close();
    await d.settle();
    w.server.replyLimit = FULL;
    await w.time.advance(HOUR);
    expect(await d.recovered()).toBe(" mine");
  });

  describe.each(Object.keys(cases) as (keyof typeof cases)[])("%s", (kind) => {
    it("waits as the page says, while the server does not answer it whole", async () => {
      const page = await cases[kind]();
      await attempts(page);
      expect(await told(page.d)).toBe(true);
      expect(await typed(page.d)).toContain(" mine");
      await page.w.time.advance(HOUR);
      expect(await told(page.d)).toBe(true);
      expect(await typed(page.d)).toContain(" mine");
      page.pane.close();
    });

    it("is recovery text after the page has become smaller, not lost", async () => {
      const page = await cases[kind]();
      await attempts(page);
      await smaller(page);
    });
  });

  it.each(["too large", "incomplete"] as const)("%s: is recovery text when the page became smaller before the open page's first attempt", async (kind) => {
    await smaller(await cases[kind]());
  });

  it("waits when the server says that the page is too large only at the last read before the typing goes plain", async () => {
    const page = await cases["incomplete, not refused before"]();
    const { w, d } = page;
    let reads = 0;
    w.fault.senderSnapshot = () => (++reads < 2 ? failing() : undefined);
    await attempts(page);
    expect(reads).toBeGreaterThan(1);
    expect(await told(d)).toBe(true);
    expect(await typed(d)).toContain(" mine");
    page.pane.close();
  });

  it("asks for nothing when the server takes the edits", async () => {
    const { w, d, pane } = await typedOpen(cleanup);
    await d.send();
    expect(await d.rows()).toEqual([]);
    expect(w.reads.filter(({ kind }) => kind === "sender" || kind === "moves")).toEqual([]);
    pane.close();
  });
});

describe("the unsent edits of such a page", () => {
  async function waiting() {
    const page = await rowWaits(cleanup);
    deleteFirst(page, cleanup);
    page.w.server.replyLimit = LIMIT;
    const pane = await opened(page.d);
    await page.w.time.advance(HOUR);
    expect(await told(page.d)).toBe(true);
    return { ...page, pane };
  }
  const listed = async (d: Launch) => (await readSidebarSnapshot(d.replica)).tree.documentRecovery ?? [];

  it("keep the account from being signed out without the question", async () => {
    const { d, pane } = await waiting();
    pane.close();
    await d.settle();
    expect(await d.manager.hasOtherUnsentWork(d.replica)).toBe(true);
    await expect(d.manager.delete(identity)).rejects.toMatchObject({ code: "pending-work" });
    expect(await typed(d)).toBe(" mine kept");
  });

  it("are told by the page itself, and listed as unsaved work once the page is in the trash", async () => {
    const { d, pane } = await waiting();
    expect(await listed(d)).toEqual([]);
    await d.publish({ frames: [], trash: ["p"] });
    await d.settle();
    expect(await listed(d)).toEqual(["p"]);
    expect(await d.drafts.editorTyped("p")).toBe(" mine kept");
    pane.close();
  });

  it("can be copied, and are gone after Discard, with the message", async () => {
    const { w, d, pane } = await waiting();
    const heard = hears(d);
    expect(await d.drafts.editorTyped("p")).toBe(" mine kept");
    await d.drafts.discardEdits("p");
    pane.pane.session.retry();
    await d.settle();
    expect(await d.rows()).toEqual([]);
    expect(await told(d)).toBe(false);
    w.server.replyLimit = 4 * 1024 * 1024;
    await w.time.advance(HOUR);
    expect(await d.recovered()).toBeUndefined();
    expect(paragraphs(w.server.doc("p"))[0]).toBe("second");
    expect(await heard()).toEqual([]);
    expect(await d.manager.hasOtherUnsentWork(d.replica)).toBe(false);
    pane.close();
  });
});
