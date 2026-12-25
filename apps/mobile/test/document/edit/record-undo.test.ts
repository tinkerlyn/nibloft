import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { PROBE_INTERVAL } from "../../../src/document/edit/remote";
import { content, writeContent } from "../../../src/document/input/prototypeDocument";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { refuse } from "./fake-server";
import { author, paragraphs, world, type Launch, type World } from "./session-fixture";

vi.setConfig({ testTimeout: 30_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

/**
 * What an undo wrote again before the page was closed, when a browser had read the rows before it and edits that line.
 * The rows' records say that the text is here again and no move; it still has to go where its line went.
 */

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const release of cleanup.splice(0).reverse()) await release();
});

const ok = (ack: { status: string }) => expect(ack.status).toBe("applied");
const page = (w: World) => paragraphs(w.server.doc("p"));

async function start(strict: boolean, ...lines: string[]) {
  const w = await world(cleanup, undefined, { strict });
  const seed = new Y.Doc();
  writeContent(
    seed.getXmlFragment(DOCUMENT_FIELD),
    lines.map((line) => content.paragraph(null, line)),
  );
  w.server.web("p", Y.encodeStateAsUpdate(seed));
  seed.destroy();
  const d = await w.launch();
  await d.download();
  const a = d.open();
  await d.settle();
  return { w, d, a };
}

/** The app is closed, a browser that has read everything edits the page, and the app sends the rest: `opens`, or closed. */
async function ends(w: World, d: Launch, opens: boolean, browser: (fragment: Y.XmlFragment) => void) {
  d.kill();
  const web = author(4);
  web.receive(w.server.snapshot("p").update);
  const before = Y.encodeStateVector(web.doc);
  web.doc.transact(() => browser(web.doc.getXmlFragment(DOCUMENT_FIELD)));
  w.server.web("p", Y.encodeStateAsUpdate(web.doc, before));
  web.destroy();
  w.fault.send = undefined;
  const next = await w.launch();
  if (opens) next.open();
  await next.settle();
  for (let round = 0; round < 3; round++) {
    await w.time.advance(PROBE_INTERVAL);
    await next.send();
    await next.settle();
  }
  expect(await next.rows()).toEqual([]);
  return page(w);
}
const textOf = (fragment: Y.XmlFragment, index: number) => (fragment.get(index) as Y.XmlElement).get(0) as Y.XmlText;

const OPENS = [
  ["the page opened again", true],
  ["the sender, with the page closed", false],
] as const;

describe.each([
  ["plain", false],
  ["strict", true],
])("what an undo wrote again goes with its line, %s", (_, strict) => {
  it.each(OPENS)("typing in a line that was typed and split in one row, once the Enter is undone: %s", async (_name, opens) => {
    const { w, d, a } = await start(strict, "Alpha ", "Next");
    const block = a.view!.blocks[0]!.ref;
    ok(a.insert(0, 6, "Beta line"));
    await d.settle();
    // Longer than one undo step, so the undo takes the Enter only. The two rows wait together, so the sender merges them.
    await new Promise((resolve) => setTimeout(resolve, 700));
    ok(a.edit({ type: "split", at: { block, offset: 11 } }));
    for (let round = 0; round < 2; round++) {
      await d.settle();
      await d.send();
    }
    await d.settle();
    expect((await d.allRows()).filter(({ origin }) => origin === "local")).toMatchObject([{ acknowledged: 1 }]);
    expect(page(w)).toEqual(["Alpha Beta ", "line", "Next"]);
    d.setOnline(() => false);
    ok(a.undo());
    await d.settle();
    expect(a.text()).toEqual(["Alpha Beta line", "Next"]);
    expect(await ends(w, d, opens, (fragment) => textOf(fragment, 1).insert(3, "..."))).toEqual(["Alpha Beta lin...e", "Next"]);
  });
});

/** Sent plainly, this word is lost by records and by text alike, as before there were records. */
describe("what an undo wrote again goes with its line, strict", () => {
  it.each(OPENS)("someone else's word, when the reply to its deletion was lost: %s", async (_name, opens) => {
    const { w, d, a } = await start(true, "Alpha ", "Beta line", "Next");
    ok(a.remove(1, 5, 9));
    await d.settle();
    let lost = false;
    w.fault.send = () => {
      if (lost) return refuse(500, "internal");
      lost = true;
      return "lose";
    };
    await d.send();
    await d.settle();
    expect(page(w)).toEqual(["Alpha ", "Beta ", "Next"]);
    ok(a.undo());
    await d.settle();
    expect(a.text()).toEqual(["Alpha ", "Beta line", "Next"]);
    const shown = await ends(w, d, opens, (fragment) => {
      textOf(fragment, 0).insert(textOf(fragment, 0).length, textOf(fragment, 1).toString());
      fragment.delete(1, 1);
    });
    expect(shown).toEqual(["Alpha Beta line", "Next"]);
  });
});
