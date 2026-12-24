import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { PROBE_INTERVAL } from "../../../src/document/edit/remote";
import type { Edit } from "../../../src/document/input/protocol";
import { content, writeContent, type ContentNode } from "../../../src/document/input/prototypeDocument";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { refuse } from "./fake-server";
import { author, paragraphs, world, type World } from "./session-fixture";

/**
 * A read that reaches a torn page (the edit README, "Set-aside rows"): the session applies and stores it but repairs
 * nothing, as a move may be half applied. Here the read brings a browser's join of "delta" into "charlie", which the iPad
 * made too, unsent: the settle it calls for waits for a read after the page is whole again, which makes it. Killed in
 * between, the relaunch's build never settles (the README, "Storing a read"), and "delta" shows twice, as on `main`
 * after pull request 74. Holding reads on a torn page is no cure: only a read makes it whole (the README, "What
 * remains").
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
const p = (value: string) => content.paragraph(null, value);
const text = (w: World) => paragraphs(w.server.doc("p"));
const failing = () => refuse(500, "internal");
const textAt = (doc: Y.Doc, index: number) => (doc.getXmlFragment(DOCUMENT_FIELD).get(index) as Y.XmlElement).get(0) as Y.XmlText;

async function tornRead(strict: boolean, kill: boolean) {
  const w = await world(cleanup, undefined, { strict });
  const peer = new Y.Doc();
  writeContent(peer.getXmlFragment(DOCUMENT_FIELD), [p("alpha"), p("bravo"), p("charlie"), p("delta")] as ContentNode[]);
  w.server.web("p", Y.encodeStateAsUpdate(peer));
  peer.destroy();
  let d = await w.launch();
  await d.download();
  let a = d.open();
  await d.settle();
  const before = w.server.snapshot("p").update;
  // A browser adds a paragraph and moves "bravo" into it; the iPad reads both.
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
  expect(a.text()).toEqual(["alpha", "", "charlie", "delta", "unsaved bravo"]);
  // The iPad joins "delta" into "charlie", unsent.
  d.sendContext.online = () => false;
  const join: Edit = { type: "joinBackward", at: { block: a.view!.blocks[3]!.ref, offset: 0 } };
  expect(a.edit(join).status).toBe("applied");
  await d.settle();
  // The server loses the browser's work; the iPad stores the page without it while it cannot ask for changes.
  w.fault.changes = w.fault.snapshot = failing;
  w.server.restore("p", before);
  await d.download();
  await d.settle();
  a.close();
  await d.settle();
  w.fault.changes = w.fault.snapshot = undefined;
  // Another browser joins "delta" into "charlie" too. The page opens and reads it, torn: nothing is repaired.
  const second = author(3);
  cleanup.push(async () => second.destroy());
  second.receive(w.server.snapshot("p").update);
  const at = Y.encodeStateVector(second.doc);
  second.doc.transact(() => {
    textAt(second.doc, 2).insert("charlie".length, textAt(second.doc, 3).toString());
    second.doc.getXmlFragment(DOCUMENT_FIELD).delete(3, 1);
  });
  w.server.web("p", Y.encodeStateAsUpdate(second.doc, at));
  a = d.open();
  await d.settle();
  await w.time.advance(PROBE_INTERVAL);
  await d.settle();
  expect(d.sessions.session("p")?.state).toEqual({ status: "open", readOnly: "incomplete" });
  if (kill) {
    await d.drafts.journal.settled();
    d.kill();
    d = await w.launch();
    a = d.open();
    await d.settle();
  }
  // The first browser sends everything back: the page is whole again.
  w.server.web("p", Y.encodeStateAsUpdate(web.doc));
  d.sendContext.online = () => true;
  for (let i = 0; i < 6; i++) {
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
    await d.send();
  }
  expect(d.sessions.session("p")?.state).toEqual({ status: "open", readOnly: null });
  expect(await d.rows()).toEqual([]);
  return { server: text(w), shown: a.text() };
}

describe("a join the browser made too, read while the page is torn", () => {
  for (const strict of [false, true]) {
    it(`a read once the page is whole settles it: "delta" shows once${strict ? " (strict)" : ""}`, async () => {
      const { server, shown } = await tornRead(strict, false);
      expect(server).toEqual(["alpha", "", "charliedelta", "unsaved bravo"]);
      expect(shown).toEqual(server);
    }, 60_000);

    it.fails(
      `FAULT: killed after that read, "delta" shows once${strict ? " (strict)" : ""}`,
      async () => {
        const { server } = await tornRead(strict, true);
        expect(server).toEqual(["alpha", "", "charliedelta", "unsaved bravo"]);
      },
      60_000,
    );
  }
});
