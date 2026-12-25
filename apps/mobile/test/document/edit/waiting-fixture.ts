import * as Y from "yjs";
import { expect } from "vitest";
import { PROBE_INTERVAL } from "../../../src/document/edit/remote";
import { content, writeContent } from "../../../src/document/input/prototypeDocument";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { refuse } from "./fake-server";
import { author, paragraphs, world, type Launch, type TestPane } from "./session-fixture";

/**
 * A page and the browsers beside it, for what a page does while something of the server's waits for text (the README,
 * "Set-aside rows"): `first-read.test.ts` and `waiting-page.test.ts`. The test file replaces `expo-crypto` itself.
 */
export const EDITABLE = { status: "open", readOnly: null };
export const INCOMPLETE = { status: "open", readOnly: "incomplete" };
export const failing = () => refuse(500, "internal");
export const textAt = (doc: Y.Doc, index: number) => (doc.getXmlFragment(DOCUMENT_FIELD).get(index) as Y.XmlElement).get(0) as Y.XmlText;
export type Browser = ReturnType<typeof author>;

/** "alpha" and "second" on the server, and an iPad that has not downloaded them. `strict`: its sends are strict. */
export async function start(cleanup: (() => Promise<unknown>)[], strict = true) {
  const w = await world(cleanup, undefined, { strict });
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
export type Page = Awaited<ReturnType<typeof start>>;
export const opened = async (d: Launch) => {
  const pane = d.open();
  await d.settle();
  return pane;
};
export const closed = async (d: Launch, pane: TestPane) => {
  pane.close();
  await d.settle();
};
/** The iPad joins its second paragraph to its first. */
export const joinSecond = (pane: TestPane) => pane.edit({ type: "joinBackward", at: { block: pane.view!.blocks[1]!.ref, offset: 0 } });

/**
 * A browser (`mover`) moved "bravo" behind "unsaved", the page read that, and the server lost both paragraphs: the row
 * waits, and the page takes edits. Sends fail. Once "bravo" alone is back, the row's deletion is half of a move.
 */
export async function halfMove(page: Page) {
  const { server, fault, d, pull, browser, change, reads } = page;
  const before = server.snapshot("p").update;
  const [writer, mover] = [browser(), browser()];
  const bravo = writer.append("bravo");
  server.web("p", mover.append("unsaved"));
  server.web("p", bravo);
  await d.download();
  const first = await opened(d);
  mover.receive(bravo);
  change(mover, (doc) => {
    textAt(doc, paragraphs(doc).indexOf("bravo")).delete(0, "bravo".length);
    textAt(doc, paragraphs(doc).indexOf("unsaved")).insert("unsaved".length, " bravo");
  });
  await pull();
  reads(false);
  server.restore("p", before);
  server.receipts.clear();
  await d.download();
  await closed(d, first);
  reads(true);
  const pane = await opened(d);
  await pull();
  expect(page.state()).toEqual(EDITABLE);
  fault.send = failing;
  return { pane, bravo, mover };
}
