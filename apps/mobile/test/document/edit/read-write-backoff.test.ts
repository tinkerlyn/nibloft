import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { ConnectionError } from "../../../src/connection/errors";
import { PROBE_INTERVAL } from "../../../src/document/edit/remote";
import { content, writeContent } from "../../../src/document/input/prototypeDocument";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { author, paragraphs, world, type Launch } from "./session-fixture";

vi.mock("expo-crypto", () => ({ getRandomValues: (bytes: Uint8Array) => (bytes.set(randomBytes(bytes.length)), bytes) }));

/**
 * Rows that wait for a repair that could not be stored (`read-write-fails.test.ts`): the sender backs their page off,
 * up to a minute. What ends the wait (Retry, the page closing, a read that is stored) ends the backoff too, so that the
 * rows leave at once and not after the person has left the app.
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

describe.each([false, true])("the backoff of a page whose repair was not stored (strict: %s)", { timeout: 30_000 }, (strict) => {
  it.each(["Retry", "the page closes", "a read is stored"] as const)("ends with the wait: %s", async (ends) => {
    const { w, d, a, text, save } = await opened(strict);
    expect(a.edit({ type: "joinBackward", at: { block: a.view!.blocks[1]!.ref, offset: 0 } }).status).toBe("applied");
    await d.settle();
    save(() => text(1).insert("Beta line".length, " wone"));
    const typing = ends !== "a read is stored";
    const seen = failRepair(d, () => {
      if (typing) a.type(" own", 1);
      // The page's own reads fail until the sender waits its longest.
      else d.setOnline(() => false);
    });
    d.setOnline(() => true);
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    expect(seen.failed).toBe(2);
    d.sendContext.online = () => d.alive();
    const snapshot = d.sendContext.wire.snapshot!;
    if (!typing) d.sendContext.wire.snapshot = () => Promise.reject(new Error("no answer"));
    d.drafts.sender.edited(["p"]);
    for (let i = 0; i < 10; i++) await w.time.advance(30_500);
    d.sendContext.wire.snapshot = snapshot;
    expect((await d.rows()).length).toBe(1);
    if (ends === "Retry") d.sessions.session("p")!.retry();
    else if (ends === "the page closes") a.close();
    else d.setOnline(() => true);
    await w.time.advance(ends === "a read is stored" ? PROBE_INTERVAL + 100 : 100);
    await d.settle();
    await w.time.advance(100);
    await d.settle();
    expect((await d.rows()).length).toBe(0);
    expect(count(paragraphs(w.server.doc("p")).join("|"), " wone")).toBe(1);
  });

  it.each(["Retry", "the page closes", "a read is stored with its repair"] as const)("stays for a server that fails, with no repair lost: %s", async (then) => {
    const { w, d, a, text, save } = await opened(strict);
    expect(a.edit({ type: "joinBackward", at: { block: a.view!.blocks[1]!.ref, offset: 0 } }).status).toBe("applied");
    await d.settle();
    w.fault.send = () => new ConnectionError("server_error", { status: 500 });
    d.sendContext.online = () => d.alive();
    d.drafts.sender.edited(["p"]);
    for (let i = 0; i < 10; i++) await w.time.advance(30_500);
    const sends = () => w.log.filter(({ kind }) => kind === "send").length;
    const before = sends();
    expect(before).toBeGreaterThan(3);
    if (then === "Retry") d.sessions.session("p")!.retry();
    else if (then === "the page closes") a.close();
    else {
      save(() => text(1).insert("Beta line".length, " wone"));
      d.setOnline(() => true);
      await w.time.advance(PROBE_INTERVAL);
      expect(a.text()[0]).toContain(" wone");
    }
    await w.time.advance(100);
    await d.settle();
    await w.time.advance(100);
    expect(sends()).toBe(before);
    expect((await d.rows()).length).toBeGreaterThan(0);
  });
});
