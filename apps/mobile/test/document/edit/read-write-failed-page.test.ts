import { randomBytes } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { PROBE_INTERVAL } from "../../../src/document/edit/remote";
import { content, writeContent } from "../../../src/document/input/prototypeDocument";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { author, paragraphs, world, type Launch } from "./session-fixture";

vi.mock("expo-crypto", () => ({ getRandomValues: (bytes: Uint8Array) => (bytes.set(randomBytes(bytes.length)), bytes) }));

/**
 * A repair that could not be stored (`read-write-fails.test.ts`) and called for by typing alone: no move of the iPad's
 * waits, a browser joined the paragraph the person typed in. A `failed` page takes no read, so its rows wait for Retry: a
 * read stored without the repair would end the wait, and the typing would leave for a paragraph that is no longer there.
 */
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});
const count = (value: string, piece: string) => value.split(piece).length - 1;

/** The page open and offline, and a browser that changes the server's copy. */
async function opened(strict: boolean) {
  const w = await world(cleanup, undefined, { strict });
  const web = author(2);
  cleanup.push(async () => web.destroy());
  const lines = web.doc.getXmlFragment(DOCUMENT_FIELD);
  const text = (index: number) => (lines.get(index) as Y.XmlElement).get(0) as Y.XmlText;
  const save = (change: () => void) => {
    const before = Y.encodeStateVector(web.doc);
    web.doc.transact(change);
    w.server.web("p", Y.encodeStateAsUpdate(web.doc, before));
  };
  save(() =>
    writeContent(
      lines,
      ["Alpha line", "Beta line", "Gamma line"].map((line) => content.paragraph(null, line)),
    ),
  );
  const d = await w.launch();
  await d.download();
  const a = d.open();
  await d.settle();
  d.setOnline(() => false);
  d.sendContext.online = () => false;
  return { w, d, a, lines, text, save };
}

/** Fails the two tries of the first read's group that brings a repair, and calls `then` in the turn it is queued. */
function failRepair(d: Launch, then: () => void) {
  const replica = d.replica as unknown as { write: (...args: unknown[]) => Promise<unknown> };
  const write = replica.write.bind(replica);
  const { journal } = d.drafts;
  const queueRead = journal.queueRead.bind(journal);
  const seen = { failed: 0 };
  let left = -1;
  journal.queueRead = (...args) => {
    if (args[2].length && left < 0) {
      left = 2;
      queueMicrotask(then);
    }
    return queueRead(...args);
  };
  replica.write = (...args: unknown[]) => {
    if (left <= 0) return write(...args);
    left--;
    seen.failed++;
    return Promise.reject(new Error("disk I/O error"));
  };
  return seen;
}

it.each([false, true])(
  "a failed page takes no read while a repair is not stored: the typing waits for Retry, then follows the browser's join (strict: %s)",
  { timeout: 30_000 },
  async (strict) => {
    const { w, d, a, lines, text, save } = await opened(strict);
    expect(a.type(" own", 1).status).toBe("applied");
    await d.settle();
    save(() => {
      text(0).insert("Alpha line".length, "Beta line");
      lines.delete(1, 1);
    });
    const seen = failRepair(d, () => void a.type(" lost", 1));
    d.setOnline(() => true);
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    expect(seen.failed).toBe(2);
    expect(d.sessions.session("p")?.state).toEqual({ status: "open", readOnly: "failed" });
    d.sendContext.online = () => d.alive();
    const rounds = async () => {
      for (let i = 0; i < 4; i++) {
        d.drafts.sender.resume();
        await d.send();
        await w.time.advance(PROBE_INTERVAL);
        await d.settle();
      }
    };
    await rounds();
    expect({ rows: (await d.rows()).length, page: paragraphs(w.server.doc("p")).join("|") }).toEqual({ rows: 1, page: "Alpha lineBeta line|Gamma line" });
    d.sessions.session("p")!.retry();
    await d.settle();
    await rounds();
    const page = paragraphs(w.server.doc("p")).join("|");
    expect({ rows: (await d.rows()).length, own: count(page, " own") + count((await d.recovered()) ?? "", " own") }).toEqual({ rows: 0, own: 1 });
    expect(a.text().join("|")).toBe(page);
  },
);
