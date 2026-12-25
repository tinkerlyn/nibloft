import { randomBytes } from "node:crypto";
import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { ConnectionError } from "../../../src/connection/errors";
import { PROBE_INTERVAL } from "../../../src/document/edit/remote";
import { content, writeContent } from "../../../src/document/input/prototypeDocument";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { refuse } from "./fake-server";
import { author, paragraphs, world, type Launch, type TestPane } from "./session-fixture";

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
  let d: Launch = await w.launch();
  await d.download();
  let pane: TestPane = d.open();
  await d.settle();
  fault.send = fault.senderSnapshot = () => refuse(500, "internal");
  const read = async () => {
    await time.advance(PROBE_INTERVAL);
    await d.settle();
  };
  await read();
  return {
    server,
    fault,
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
    /** The server takes what waits, and the iPad does not hear back. */
    unheard: async () => {
      fault.senderSnapshot = undefined;
      fault.send = () => "lose";
      d.drafts.sender.resume();
      await d.send().catch(() => undefined);
      fault.send = fault.senderSnapshot = () => refuse(500, "internal");
    },
    /** The sends work, and the iPad reads, `count` times. */
    async passes(count: number) {
      for (let i = 0; i < count; i++) {
        d.drafts.sender.resume();
        await d.send();
        await read();
      }
    },
    download: async () => {
      await d.download();
      await d.settle();
    },
    close: async () => {
      pane.close();
      await d.settle();
    },
    reopen: async (killed: boolean) => {
      if (killed) {
        d.kill();
        d = await w.launch();
      } else {
        pane.close();
        await d.settle();
      }
      pane = d.open();
      await d.settle();
    },
    /**
     * The sends work again, until nothing waits; a closed page is opened after that, and gives back "extra". Then the
     * server, the replica and the page show the same lines.
     */
    async ends(expected: string[]) {
      fault.send = fault.senderSnapshot = undefined;
      for (let i = 0; i < 8; i++) {
        if (i === 4 && !d.sessions.session("p")) pane = d.open();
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

/**
 * What still goes wrong after such a loss (the README, "Not yet supported"), each beside a passing test of how it ends
 * today.
 */
describe.each([false, true])("after a read that shows a loss, known faults (strict: %s)", { timeout: 30_000 }, (strict) => {
  /** The person joins "second" to "alpha", a browser makes the same join, and the server loses "extra". */
  async function bothJoined(how: "stays open" | "is closed" | "is killed" | "was closed before the read") {
    const page = await start(strict, ["alpha", "second", "third"]);
    await page.join("second");
    if (how === "was closed before the read") await page.close();
    page.save((doc) => {
      textAt(doc, "alpha").insert(5, "second");
      remove(doc, "second");
    });
    page.lose();
    if (how !== "was closed before the read") await page.read();
    if (how === "is closed" || how === "is killed") await page.reopen(how === "is killed");
    return page;
  }

  it("a line that a browser joined too shows once when the page stays open", async () => {
    await (await bothJoined("stays open")).ends(["alphasecond", "third", "extra"]);
  });

  describe.each(["is closed", "is killed", "was closed before the read"] as const)("a line that a browser joined too, and the page %s", (how) => {
    it.fails("FAULT: it shows once", async () => {
      await (await bothJoined(how)).ends(["alphasecond", "third", "extra"]);
    });

    it("it shows twice, and nothing is lost", async () => {
      await (await bothJoined(how)).ends(["alphasecondsecond", "third", "extra"]);
    });
  });

  /**
   * The server takes the person's join, and the iPad does not hear back; then the server loses the join, with a browser's
   * " more" and "extra". After a timeout the rows go one per request. What the server lost goes back first, and `reaches`
   * says whether the join's own request does.
   */
  async function oneByOne(reaches: boolean) {
    const page = await start(strict, ["alpha", "second", "third"]);
    const failing = page.fault.send;
    // Typing that builds on what the server is going to lose, in a request that fails: the join is a row of its own.
    expect(page.pane().type(" mine", page.text().indexOf("extra")).status).toBe("applied");
    await page.launch().settle();
    await page.passes(1);
    await page.join("second");
    const join = (await page.launch().rows()).at(-1)!.bytes;
    await page.unheard();
    page.save((doc) => textAt(doc, "third").insert(5, " more"));
    await page.read();
    expect(page.text()).toEqual(["alphasecond", "third more", "extra mine"]);
    page.lose(1);
    page.fault.senderSnapshot = undefined;
    page.fault.send = () => new ConnectionError("timeout", { delivery: "unknown" });
    await page.passes(1);
    page.fault.send = (pageId, updates, ...rest) =>
      !reaches && updates.some(({ update }) => Buffer.from(update, "base64url").equals(join)) ? failing!(pageId, updates, ...rest) : undefined;
    await page.passes(8);
    return page;
  }

  it.fails("FAULT: a joined line stays when the edits go one by one and the join's request fails", async () => {
    const page = await oneByOne(false);
    expect(paragraphs(page.server.doc("p"))).toEqual(["alpha", "second", "third more", "extra mine"]);
    await page.ends(["alphasecond", "third more", "extra mine"]);
  });

  it("the joined line is gone for everyone then", async () => {
    const page = await oneByOne(false);
    expect(paragraphs(page.server.doc("p"))).toEqual(["alpha", "third more", "extra mine"]);
    await page.ends(["alpha", "third more", "extra mine"]);
  });

  it("the joined line stays when the join's request goes through", async () => {
    await (await oneByOne(true)).ends(["alphasecond", "third more", "extra mine"]);
  });
});
