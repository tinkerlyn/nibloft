import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { PROBE_INTERVAL } from "../../../src/document/edit/remote";
import { content, writeContent } from "../../../src/document/input/prototypeDocument";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { refuse } from "./fake-server";
import { author, paragraphs, world } from "./session-fixture";

vi.mock("expo-crypto", () => ({ getRandomValues: (bytes: Uint8Array) => (bytes.set(randomBytes(bytes.length)), bytes) }));

/**
 * The server loses something unrelated while the iPad's own join waits, and a read or a downloaded body shows that. It
 * decides nothing about the joined line, and must leave the next read what it decides with, or that read takes the only
 * copy (the README, "Storing a read").
 */
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});
const textAt = (doc: Y.Doc, line: string) => {
  const lines = doc.getXmlFragment(DOCUMENT_FIELD);
  return (lines.get(paragraphs(doc).indexOf(line)) as Y.XmlElement).get(0) as Y.XmlText;
};
const remove = (doc: Y.Doc, line: string) => doc.getXmlFragment(DOCUMENT_FIELD).delete(paragraphs(doc).indexOf(line), 1);

/** `lines` and "extra" on the server and on the iPad, whose sends fail. `lose` takes the server back, without "extra". */
async function start(strict: boolean, lines: string[]) {
  const w = await world(cleanup, undefined, { strict });
  const { server, fault, time } = w;
  const seed = new Y.Doc();
  writeContent(
    seed.getXmlFragment(DOCUMENT_FIELD),
    lines.map((line) => content.paragraph(null, line)),
  );
  // What the server saves for good. "extra" is only ever served, as a browser's typing is before it is saved.
  const saved = [Y.encodeStateAsUpdate(seed)];
  seed.destroy();
  server.web("p", saved[0]!);
  const browser = () => {
    const one = author();
    cleanup.push(async () => one.destroy());
    one.receive(server.snapshot("p").update);
    return one;
  };
  const save = (change: (doc: Y.Doc) => void, one = browser()) => {
    const before = Y.encodeStateVector(one.doc);
    one.doc.transact(() => change(one.doc));
    const update = Y.encodeStateAsUpdate(one.doc, before);
    saved.push(update);
    server.web("p", update);
  };
  server.web("p", browser().append("extra"));
  const d = await w.launch();
  await d.download();
  const pane = d.open();
  await d.settle();
  fault.send = fault.senderSnapshot = () => refuse(500, "internal");
  const read = async () => {
    await time.advance(PROBE_INTERVAL);
    await d.settle();
  };
  await read();
  return {
    server,
    browser,
    save,
    read,
    text: () => pane.text(),
    pane: () => pane,
    launch: () => d,
    join: async (line: string) => {
      expect(pane.edit({ type: "joinBackward", at: { block: pane.view!.blocks[pane.text().indexOf(line)]!.ref, offset: 0 } }).status).toBe("applied");
      await d.settle();
    },
    /** `last`: how many of the browsers' last saves go too. What it returns brings all of it back. */
    lose(last = 0) {
      const whole = server.snapshot("p").update;
      const kept = new Y.Doc();
      for (const update of saved.slice(0, saved.length - last)) Y.applyUpdate(kept, update);
      server.restore("p", Y.encodeStateAsUpdate(kept));
      // The server saves a row and its receipt together, and loses them together.
      server.receipts.clear();
      kept.destroy();
      return () => server.restore("p", whole);
    },
    download: async () => {
      await d.download();
      await d.settle();
    },
    /**
     * The sends work again, until nothing waits. Then the server, the replica and the page show the same lines.
     */
    async ends(expected: string[]) {
      fault.send = fault.senderSnapshot = undefined;
      for (let i = 0; i < 8; i++) {
        d.drafts.sender.resume();
        await d.send();
        await read();
      }
      expect(paragraphs(server.doc("p"))).toEqual(expected);
      const stored = await d.stored();
      expect(paragraphs(stored)).toEqual(expected);
      stored.destroy();
      expect(pane.text()).toEqual(expected);
      expect(await d.recovered()).toBeUndefined();
      expect(await d.rows()).toEqual([]);
    },
  };
}

describe.each([false, true])("a read that shows a loss while the iPad's join waits (strict: %s)", { timeout: 30_000 }, (strict) => {
  /** The person deletes "gone" and joins "second" to "alpha"; a browser joins "second" to "gone", which it still shows. */
  async function outOfView() {
    const page = await start(strict, ["alpha", "gone", "second", "third"]);
    expect(page.pane().remove(page.text().indexOf("gone"), 0, 4).status).toBe("applied");
    await page.join("");
    await page.join("second");
    expect(page.text()).toEqual(["alphasecond", "third", "extra"]);
    page.save((doc) => {
      textAt(doc, "gone").insert(4, " second");
      remove(doc, "second");
    });
    return page;
  }

  it.each(["a read", "two reads", "a body", "a body, then a read"] as const)(
    "a browser joins the line into one the person deleted: it stays; the loss shows in %s",
    async (shows) => {
      const page = await outOfView();
      page.lose();
      if (shows.startsWith("a body")) await page.download();
      if (shows !== "a body") await page.read();
      if (shows === "two reads") await page.read();
      expect(page.text()).toEqual(["alphasecond", "third", "extra"]);
      await page.ends(["alphasecond", "third", "extra"]);
    },
  );

  it("the server loses the browser's join as well, and has it back: the line stays, and shows once", async () => {
    const page = await outOfView();
    page.lose();
    await page.read();
    const back = page.lose(1);
    await page.read();
    back();
    await page.ends(["alphasecond", "third", "extra"]);
  });

  it("the person types into a line a browser emptied, and another browser deletes it as empty: the typing stays", async () => {
    const page = await start(strict, ["alpha", "second", "third"]);
    page.save((doc) => textAt(doc, "second").delete(0, 6));
    const saw = page.browser();
    page.lose();
    await page.read();
    expect(page.pane().type("mine", page.text().indexOf("")).status).toBe("applied");
    await page.launch().settle();
    page.save((doc) => remove(doc, ""), saw);
    await page.read();
    await page.ends(["alpha", "mine", "third", "extra"]);
  });
});
