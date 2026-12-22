import { afterEach, describe, expect, it } from "vitest";
import * as Y from "yjs";
import { PROBE_INTERVAL } from "../../../src/document/edit/remote";
import { content, writeContent } from "../../../src/document/input/prototypeDocument";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { author, paragraphs, world, type Launch, type TestPane } from "./session-fixture";

/**
 * The iPad's copy of text it moved, when the server says the original is gone (the README, "Settle"; the rule's own
 * cases are the model's, packages/document-model/test/moves.settle.test.ts). The browser moved the original into a
 * paragraph that was already gone on the server, so its copy arrived collected and the server shows the text nowhere:
 * the iPad's copy stays, whichever build of the page meets that read.
 */

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const release of cleanup.splice(0).reverse()) await release();
});

type Browser = { join(into: number, from: number): void; remove(index: number): void; type(index: number, value: string): void };

/** "Alpha", "ab", "XYZ" and "Omega" on the server, an earlier paragraph collected there, and a browser that has read it. */
async function scene(options: { strict?: boolean } = {}) {
  const w = await world(cleanup, undefined, options);
  const seed = new Y.Doc();
  const body = seed.getXmlFragment(DOCUMENT_FIELD);
  const p = (value: string) => content.paragraph(null, value);
  writeContent(body, [p("Alpha"), p("ab"), p("XYZ"), p("Omega"), p("written and removed before")]);
  w.server.web("p", Y.encodeStateAsUpdate(seed));
  body.delete(4, 1);
  w.server.web("p", Y.encodeStateAsUpdate(seed));
  seed.destroy();

  const web = author();
  cleanup.push(async () => web.destroy());
  web.receive(w.server.snapshot("p").update);
  const fragment = web.doc.getXmlFragment(DOCUMENT_FIELD);
  const textAt = (index: number) => (fragment.get(index) as Y.XmlElement).get(0) as Y.XmlText;
  const save = (edit: () => void) => {
    const before = Y.encodeStateVector(web.doc);
    web.doc.transact(edit);
    w.server.web("p", Y.encodeStateAsUpdate(web.doc, before));
  };
  const browser: Browser = {
    join: (into, from) =>
      save(() => {
        textAt(into).insert(textAt(into).length, textAt(from).toString());
        fragment.delete(from, 1);
      }),
    remove: (index) => save(() => fragment.delete(index, 1)),
    type: (index, value) => save(() => textAt(index).insert(textAt(index).length, value)),
  };
  return { w, browser, shown: () => paragraphs(w.server.doc("p")) };
}
type Scene = Awaited<ReturnType<typeof scene>>;

const joinInto = (a: TestPane, index: number) => a.edit({ type: "joinBackward", at: { block: a.view!.blocks[index]!.ref, offset: 0 } });
/** The page open on the iPad with "ab" emptied and removed by Backspace there and on the server, then "XYZ" joined into "Alpha", which waits unsent. */
async function joined({ w, shown }: Scene, removes = true) {
  const d = await w.launch();
  await d.download();
  const a = d.open();
  await d.settle();
  if (removes) {
    expect(a.remove(1, 0, 2).status).toBe("applied");
    expect(joinInto(a, 1).status).toBe("applied");
    await d.settle();
    await d.send();
    expect(shown()).toEqual(["Alpha", "XYZ", "Omega"]);
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
  }
  // Only the sender waits; the session reads.
  const online = d.sendContext.online;
  d.sendContext.online = () => false;
  expect(joinInto(a, removes ? 1 : 2).status).toBe("applied");
  await d.settle();
  expect(a.text()).toEqual(removes ? ["AlphaXYZ", "Omega"] : ["Alpha", "abXYZ", "Omega"]);
  return { d, a, sends: () => void (d.sendContext.online = online) };
}

/** Sends and reads until nothing waits. */
async function finish({ w }: Pick<Scene, "w">, d: Launch) {
  for (let i = 0; i < 3; i++) {
    await d.send();
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
  }
  expect(await d.rows()).toEqual([]);
}

describe("the browser joined the text into a paragraph the iPad had removed, before it read the removal: the iPad's copy stays", () => {
  it("with the page open: the session's read keeps it", async () => {
    const s = await scene();
    const { d, a, sends } = await joined(s);
    s.browser.join(1, 2);
    expect(s.shown()).toEqual(["Alpha", "Omega"]);
    await s.w.time.advance(PROBE_INTERVAL);
    await d.settle();
    expect(a.text()).toEqual(["AlphaXYZ", "Omega"]);
    sends();
    await finish(s, d);
    expect(a.text()).toEqual(["AlphaXYZ", "Omega"]);
    expect(s.shown()).toEqual(["AlphaXYZ", "Omega"]);
  });

  it("with the page closed: the sender's read before the send keeps it", async () => {
    const s = await scene();
    const { d, a, sends } = await joined(s);
    a.close();
    await d.settle();
    s.browser.join(1, 2);
    sends();
    await finish(s, d);
    expect(s.shown()).toEqual(["AlphaXYZ", "Omega"]);
  });

  it("with the page closed and its body downloaded again since: it stays", async () => {
    const s = await scene();
    const { d, a, sends } = await joined(s);
    a.close();
    await d.settle();
    s.browser.join(1, 2);
    await d.download();
    const b = d.open();
    await d.settle();
    expect(b.text()).toEqual(["AlphaXYZ", "Omega"]);
    sends();
    await finish(s, d);
    expect(s.shown()).toEqual(["AlphaXYZ", "Omega"]);
  });

  it("after a relaunch before the read: the new build's read keeps it", async () => {
    const s = await scene();
    const { d } = await joined(s);
    d.kill();
    s.browser.join(1, 2);
    const again = await s.w.launch();
    const b = again.open();
    await again.settle();
    await finish(s, again);
    expect(b.text()).toEqual(["AlphaXYZ", "Omega"]);
    expect(s.shown()).toEqual(["AlphaXYZ", "Omega"]);
  });

  it("after a relaunch between the read that kept it and the send: a later read does not take it", async () => {
    const s = await scene();
    const { d, a } = await joined(s);
    s.browser.join(1, 2);
    await s.w.time.advance(PROBE_INTERVAL);
    await d.settle();
    expect(a.text()).toEqual(["AlphaXYZ", "Omega"]);
    d.kill();
    s.browser.type(2, " typed later");
    const again = await s.w.launch();
    const b = again.open();
    await again.settle();
    await finish(s, again);
    expect(b.text()).toEqual(["AlphaXYZ", "Omega typed later"]);
    expect(s.shown()).toEqual(["AlphaXYZ", "Omega typed later"]);
  });
});

describe("the browser deleted the paragraph the iPad joined, on a page that held collected text already: delete wins", () => {
  for (const closed of [false, true])
    it(`with the page ${closed ? "closed" : "open"}`, async () => {
      const s = await scene();
      const { d, a, sends } = await joined(s, false);
      if (closed) a.close();
      await d.settle();
      s.browser.remove(2);
      if (!closed) {
        await s.w.time.advance(PROBE_INTERVAL);
        await d.settle();
        expect(a.text()).toEqual(["Alpha", "ab", "Omega"]);
      }
      sends();
      await finish(s, d);
      expect(s.shown()).toEqual(["Alpha", "ab", "Omega"]);
    });
});

// To fix before the Document editor is switched on (the README, "Not yet supported"): the naming plan of a strict send
// takes a copy whose source the server deleted for text that a delete took, though the tracker kept it because its text
// may be shown nowhere else.
describe("a copy the tracker kept, whose new paragraph the browser removes before the send", () => {
  async function removedMeanwhile() {
    const s = await scene({ strict: true });
    const { d, a, sends } = await joined(s);
    s.browser.join(1, 2);
    await s.w.time.advance(PROBE_INTERVAL);
    await d.settle();
    expect(a.text()).toEqual(["AlphaXYZ", "Omega"]);
    s.browser.remove(0);
    sends();
    await finish(s, d);
    return { d, a, shown: s.shown() };
  }

  it("the fault's setup: the server refuses the send once, and the page is the browser's", async () => {
    const { d, a, shown } = await removedMeanwhile();
    expect(d.strictCounts()).toMatchObject({ refusals: 1, rounds: 1 });
    expect(a.text()).toEqual(["Omega"]);
    expect(shown).toEqual(["Omega"]);
  });

  it.fails("FAULT: its text becomes recovery text, not nothing", async () => {
    const { d } = await removedMeanwhile();
    expect(await d.recovered()).toBe("XYZ");
  });
});

// Known and not fixed here (the README, "What remains"): no settle takes part in it, and two browsers do the same
// (apps/web/test/documentModelMoves.test.ts).
describe("a join into the page's first paragraph of one with a hard break, which the browser deletes before it reads the join", () => {
  for (const strict of [false, true])
    it(`${strict ? "with" : "without"} strict updates: the first paragraph's text, which nobody deleted, goes too, without recovery text`, async () => {
      const w = await world(cleanup, undefined, { strict });
      const seed = new Y.Doc();
      const body = seed.getXmlFragment(DOCUMENT_FIELD);
      writeContent(
        body,
        ["Alpha", "Beta line", "Omega"].map((value) => content.paragraph(null, value)),
      );
      const after = new Y.XmlText();
      after.insert(0, "second line");
      (body.get(1) as Y.XmlElement).insert(1, [new Y.XmlElement("hardBreak"), after]);
      w.server.web("p", Y.encodeStateAsUpdate(seed));
      const d = await w.launch();
      await d.download();
      const a = d.open();
      await d.settle();
      expect(joinInto(a, 1).status).toBe("applied");
      const before = Y.encodeStateVector(seed);
      body.delete(1, 1);
      w.server.web("p", Y.encodeStateAsUpdate(seed, before));
      seed.destroy();
      await finish({ w }, d);
      // Wanted: ["Alpha", "Omega"].
      expect(a.text()).toEqual(["Omega"]);
      expect(paragraphs(w.server.doc("p"))).toEqual(["Omega"]);
      expect(await d.recovered()).toBeUndefined();
    });
});
