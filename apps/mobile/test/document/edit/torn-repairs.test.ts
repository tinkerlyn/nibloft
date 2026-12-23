import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { PROBE_INTERVAL } from "../../../src/document/edit/remote";
import { content, writeContent } from "../../../src/document/input/prototypeDocument";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { appendDocumentUpdate } from "../../../src/storage";
import { refuse } from "./fake-server";
import { author, paragraphs, world, type Launch, type TestPane, type World } from "./session-fixture";

vi.mock("expo-crypto", () => ({ getRandomValues: (bytes: Uint8Array) => (bytes.set(randomBytes(bytes.length)), bytes) }));

/**
 * Two rules of a read on a page with rows set aside that no other test tells apart (the edit README, "Storing a read"):
 * a torn page repairs nothing, and whether a move may be torn is kept as the read left it while its group is written.
 */
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});
const failing = () => refuse(500, "internal");
const text = (w: World) => paragraphs(w.server.doc("p"));
const textAt = (doc: Y.Doc, index: number) => (doc.getXmlFragment(DOCUMENT_FIELD).get(index) as Y.XmlElement).get(0) as Y.XmlText;
const turns = async () => {
  for (let i = 0; i < 40; i++) await new Promise((resolve) => setImmediate(resolve));
};
function seed(w: World, lines: string[]) {
  const peer = new Y.Doc();
  writeContent(
    peer.getXmlFragment(DOCUMENT_FIELD),
    lines.map((line) => content.paragraph(null, line)),
  );
  w.server.web("p", Y.encodeStateAsUpdate(peer));
  peer.destroy();
}
/** A browser with the server's page, whose changes the server takes. */
function browser(w: World, id: number) {
  const web = author(id);
  cleanup.push(async () => web.destroy());
  const save = (change: (doc: Y.Doc) => void) => {
    web.receive(Y.encodeStateAsUpdate(w.server.doc("p"), Y.encodeStateVector(web.doc)));
    const before = Y.encodeStateVector(web.doc);
    web.doc.transact(() => change(web.doc));
    w.server.web("p", Y.encodeStateAsUpdate(web.doc, before));
  };
  return { doc: web.doc, save };
}
const joinBack = (a: TestPane, index: number) =>
  expect(a.edit({ type: "joinBackward", at: { block: a.view!.blocks[index]!.ref, offset: 0 } }).status).toBe("applied");
async function rounds(w: World, d: Launch) {
  for (let i = 0; i < 6; i++) {
    d.drafts.sender.resume();
    await d.send();
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
  }
}

for (const strict of [false, true])
  describe(strict ? "strict" : "plain", { timeout: 30_000 }, () => {
    // Settled on the torn page, the iPad would delete its copy of "delta" for the browser's, which the server then loses.
    it("a torn page does not settle a join another browser made too: the server loses that join, and the paragraph stays", async () => {
      const w = await world(cleanup, undefined, { strict });
      seed(w, ["alpha", "bravo", "charlie", "delta"]);
      const d = await w.launch();
      await d.download();
      let a = d.open();
      await d.settle();
      const before = w.server.snapshot("p").update;
      // A browser moves "bravo" behind text the server never keeps: half of that move waits on the iPad.
      const web = author();
      cleanup.push(async () => web.destroy());
      web.receive(before);
      w.server.web("p", web.append("unsaved"));
      await d.download();
      await d.settle();
      const vector = Y.encodeStateVector(web.doc);
      web.doc.transact(() => {
        textAt(web.doc, 1).delete(0, "bravo".length);
        textAt(web.doc, 4).insert("unsaved".length, " bravo");
      });
      w.server.web("p", Y.encodeStateAsUpdate(web.doc, vector));
      await w.time.advance(PROBE_INTERVAL);
      await d.settle();
      d.sendContext.online = () => false;
      joinBack(a, 3);
      await d.settle();
      w.fault.changes = w.fault.snapshot = failing;
      w.server.restore("p", before);
      await d.download();
      await d.settle();
      a.close();
      await d.settle();
      w.fault.changes = w.fault.snapshot = undefined;
      browser(w, 3).save((doc) => {
        textAt(doc, 2).insert("charlie".length, "delta");
        doc.getXmlFragment(DOCUMENT_FIELD).delete(3, 1);
      });
      a = d.open();
      await d.settle();
      await w.time.advance(PROBE_INTERVAL);
      await d.settle();
      expect(d.sessions.session("p")?.state).toEqual({ status: "open", readOnly: "incomplete" });
      w.server.restore("p", before);
      await w.time.advance(PROBE_INTERVAL);
      await d.settle();
      d.sendContext.online = () => true;
      await rounds(w, d);
      expect(text(w).join("|").split("delta")).toHaveLength(2);
    });

    // Read after the write, `torn` would be the second read's, and what the first found missing would never be sent back.
    it("a second read tears the page while the first, which found a loss, is written: what the first missed is sent back", async () => {
      const w = await world(cleanup, undefined, { strict });
      seed(w, ["alpha line", "bravo line", "charlie line", "delta line"]);
      const d = await w.launch();
      await d.download();
      // A remote row that waits for text no copy holds, and deletes nothing: set aside, the page is not torn by it.
      const other = new Y.Doc();
      other.clientID = 424242;
      other.getText("aside").insert(0, "first");
      const first = Y.encodeStateVector(other);
      other.getText("aside").insert(5, " second");
      const waiting = Y.encodeStateAsUpdate(other, first);
      other.destroy();
      await d.replica.write((tx) => appendDocumentUpdate(tx, { pageId: "p", operationId: "waiting-row", bytes: waiting, origin: "remote" }));
      const a = d.open();
      await d.settle();
      await w.time.advance(PROBE_INTERVAL);
      await d.settle();
      expect(d.sessions.session("p")?.state).toEqual({ status: "open", readOnly: null });
      const whole = w.server.snapshot("p").update;
      const web = browser(w, 2);
      web.save((doc) => doc.getXmlFragment(DOCUMENT_FIELD).delete(2, 1));
      const deleted = w.server.snapshot("p").update;
      web.save((doc) => textAt(doc, 0).insert("alpha line".length, " wlost"));
      await w.time.advance(PROBE_INTERVAL);
      await d.settle();
      expect(a.text()).toEqual(["alpha line wlost", "bravo line", "delta line"]);
      // An own join, unsent: a send reads first.
      d.sendContext.online = () => false;
      joinBack(a, 2);
      await d.settle();
      w.server.restore("p", deleted);
      // The first read's write waits; meanwhile the sender's read finds the browser's deletion gone too.
      const { journal, sender } = d.drafts;
      const queueRead = journal.queueRead.bind(journal);
      const write = d.replica.write.bind(d.replica);
      let release!: () => void;
      const gate = new Promise<void>((resolve) => (release = resolve));
      let held = false;
      journal.queueRead = (...args) => {
        journal.queueRead = queueRead;
        d.replica.write = ((...written: Parameters<typeof write>) => {
          held = true;
          d.replica.write = write;
          return gate.then(() => write(...written));
        }) as typeof write;
        return queueRead(...args);
      };
      const reading = w.time.advance(PROBE_INTERVAL);
      await turns();
      expect(held).toBe(true);
      w.server.restore("p", whole);
      d.sendContext.online = () => true;
      const sending = sender.flush(d.sendContext);
      await turns();
      expect(d.sessions.session("p")?.state).toEqual({ status: "open", readOnly: "incomplete" });
      release();
      await reading;
      await sending;
      await d.settle();
      await rounds(w, d);
      expect(text(w).join("|").split("wlost")).toHaveLength(2);
    });
  });
