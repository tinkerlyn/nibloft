import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { content, writeContent, type ContentNode } from "../../../src/document/input/prototypeDocument";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { refuse } from "./fake-server";
import { author, paragraphs, world, type Launch, type TestPane } from "./session-fixture";
import { storeRecord } from "./stored-record";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

/**
 * Which text of an unsent row is the person's typing (the README, "Finding typing in typed text"), through the session, the
 * sender and a server that checks strict batches: typing in one paragraph that takes no letters from typing in another,
 * and text of someone else that must stay out of the recovery text. The rules one by one are in strict.test.ts.
 */

const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const release of cleanup.splice(0).reverse()) await release();
});

const { paragraph, node } = content;
const p = (value: string) => paragraph(null, value);

/** The iPad with the page open and offline; `before` edits it first, and what that wrote is sent. */
async function start(body: readonly ContentNode[], before?: (a: TestPane) => void, options: { downloadAgain?: boolean; records?: boolean } = {}) {
  const w = await world(cleanup, undefined, { strict: true, records: options.records });
  const peer = new Y.Doc();
  writeContent(peer.getXmlFragment(DOCUMENT_FIELD), body);
  w.server.web("p", Y.encodeStateAsUpdate(peer));
  peer.destroy();
  const d = await w.launch();
  await d.download();
  const a = d.open();
  await d.settle();
  if (before) {
    before(a);
    await d.settle();
    await d.send();
    await d.settle();
    expect(await d.rows()).toEqual([]);
    if (options.downloadAgain) await d.download();
    await d.settle();
  }
  d.setOnline(() => false);
  ends(d);
  return { w, d, a };
}
type Started = Awaited<ReturnType<typeof start>>;

/** The next edit is an undo step of its own. */
const ends = (d: Launch) =>
  (d.sessions as unknown as { sessions: Map<string, { context?: { undoManager: Y.UndoManager } }> }).sessions.get("p")!.context!.undoManager.stopCapturing();
const ok = (ack: { status: string }) => expect(ack.status).toBe("applied");
/** Types as a person does: one key, one edit. The editor notes who edited a paragraph after the first one in it. */
const keys = (a: TestPane, index: number, at: number, text: string) => [...text].forEach((key, k) => ok(a.insert(index, at + k, key)));
const join = (a: TestPane, index: number) => ok(a.edit({ type: "joinBackward", at: { block: a.view!.blocks[index]!.ref, offset: 0 } }));

/** A browser deletes `count` top-level blocks from `index` on, the server's copy as it is now. */
function remove({ w }: Started, index: number, count = 1) {
  const web = author(2);
  web.receive(Y.encodeStateAsUpdate(w.server.doc("p")));
  const before = Y.encodeStateVector(web.doc);
  web.doc.transact(() => web.doc.getXmlFragment(DOCUMENT_FIELD).delete(index, count));
  w.server.web("p", Y.encodeStateAsUpdate(web.doc, before));
  web.destroy();
}
/** Online again: everything is sent, with the rounds it takes. */
async function sent({ w, d }: Started) {
  await d.settle();
  d.setOnline(() => true);
  await d.send();
  await d.settle();
  expect(await d.rows()).toEqual([]);
  return { recovered: (await d.recovered())?.split("\n") ?? [], page: paragraphs(w.server.doc("p")), unaccounted: d.strictCounts().fallbacks.unaccounted };
}

describe("typing in a paragraph someone deleted takes no letters from typing in one that stays", () => {
  /** The resend after the round fails, and access to the page ends: the rest of the row's typed text is recovery text too. */
  async function accessEnds(s: Started) {
    let requests = 0;
    s.w.fault.send = () => (++requests >= 2 ? refuse(500, "internal") : undefined);
    await s.d.settle();
    s.d.setOnline(() => true);
    await s.d.send();
    await s.d.publish({ frames: [] });
    await s.d.settle();
    return (await s.d.recovered())?.split("\n");
  }
  async function typing() {
    const s = await start([p("Alpha"), p("Beta"), p("Gamma")]);
    keys(s.a, 1, 4, " at");
    keys(s.a, 2, 5, " see that matter");
    await s.d.settle();
    remove(s, 1);
    return s;
  }

  it("key by key, access ending before the resend is acknowledged: both are recovered as typed", async () => {
    expect(await accessEnds(await typing())).toEqual([" at", " see that matter"]);
  });

  it("key by key, the browser deleting the other paragraph before the resend lands: both are recovered as typed", async () => {
    const s = await typing();
    let requests = 0;
    s.w.fault.send = () => {
      if (++requests === 2) remove(s, 1);
      return undefined;
    };
    expect(await sent(s)).toEqual({ recovered: [" at", " see that matter"], page: ["Alpha"], unaccounted: 0 });
  });

  it("key by key, back in the first paragraph at the end, access ending: both are recovered as typed", async () => {
    const s = await start([p("Alpha"), p("Beta"), p("Gamma")]);
    keys(s.a, 1, 4, " at");
    keys(s.a, 2, 5, " see that matter");
    keys(s.a, 1, 7, " on");
    await s.d.settle();
    remove(s, 1);
    expect(await accessEnds(s)).toEqual([" at on", " see that matter"]);
  });
});

describe("typing found as the page showed it keeps its letters beside typing out of order", () => {
  it("after the person's own words were deleted and brought back", async () => {
    const s = await start([p("Alpha"), p("Beta"), p("Gamma")]);
    ok(s.a.insert(1, 4, " one"));
    ok(s.a.insert(1, 4, " to"));
    ok(s.a.insert(0, 5, "!"));
    ok(s.a.insert(2, 5, " one way to go"));
    ends(s.d);
    ok(s.a.remove(2, 10, 13));
    ok(s.a.undo());
    expect(s.a.text()).toEqual(["Alpha!", "Beta to one", "Gamma one way to go"]);
    remove(s, 1, 2);
    expect((await sent(s)).recovered.join("\n")).toContain("way to go");
  });

  it("the same, key by key", async () => {
    const s = await start([p("Alpha"), p("Beta"), p("Gamma")]);
    keys(s.a, 1, 4, " one");
    keys(s.a, 1, 4, " to");
    keys(s.a, 2, 5, " see you at noon");
    ends(s.d);
    ok(s.a.remove(2, 9, 13));
    ok(s.a.undo());
    expect(s.a.text()).toEqual(["Alpha", "Beta to one", "Gamma see you at noon"]);
    remove(s, 1, 2);
    expect((await sent(s)).recovered.join("\n")).toContain(" see you at noon");
  });

  it("beside a word of someone else's that an undo wrote again", async () => {
    const s = await start([p("Alpha"), p("Beta"), p("The fly is here")], (a) => ok(a.remove(2, 4, 7)));
    ok(s.a.undo());
    ok(s.a.insert(1, 4, " one"));
    ok(s.a.insert(1, 4, " to"));
    ok(s.a.insert(0, 5, "!"));
    ok(s.a.insert(2, 15, " one way to go"));
    expect(s.a.text()).toEqual(["Alpha!", "Beta to one", "The fly is here one way to go"]);
    remove(s, 1, 2);
    expect((await sent(s)).recovered.join("\n")).toContain(" one way to go");
  });
});

describe("typing in one paragraph, then another, then the first again, which the browser deletes", () => {
  it("each word one edit", async () => {
    const s = await start([p("Alpha"), p("keep")]);
    s.a.type(" one", 0);
    s.a.type(" two", 1);
    s.a.type(" three", 0);
    remove(s, 0);
    expect(await sent(s)).toEqual({ recovered: [" one three"], page: ["keep two"], unaccounted: 0 });
  });

  it("key by key", async () => {
    const s = await start([p("Alpha"), p("keep")]);
    keys(s.a, 0, 5, " one");
    keys(s.a, 1, 4, " two");
    keys(s.a, 0, 9, " three");
    remove(s, 0);
    expect(await sent(s)).toEqual({ recovered: [" one three"], page: ["keep two"], unaccounted: 0 });
  });

  it("back and forth three times, with the same words in the paragraph that stays", async () => {
    const s = await start([p("Alpha"), p("keep")]);
    keys(s.a, 0, 5, " one");
    keys(s.a, 1, 4, " three");
    keys(s.a, 0, 9, " two");
    keys(s.a, 1, 10, " one");
    keys(s.a, 0, 13, " three");
    remove(s, 0);
    expect(await sent(s)).toEqual({ recovered: [" one two three"], page: ["keep three one"], unaccounted: 0 });
  });

  it("the first word deleted and brought back at the end", async () => {
    const s = await start([p("Alpha"), p("keep")]);
    s.a.type(" one", 0);
    s.a.type(" two", 1);
    s.a.type(" three", 0);
    ends(s.d);
    ok(s.a.remove(0, 5, 9));
    ok(s.a.undo());
    remove(s, 0);
    expect(await sent(s)).toEqual({ recovered: [" one three"], page: ["keep two"], unaccounted: 0 });
  });

  it.fails("FAULT: beside a word of someone else's that an undo wrote again in the same row, sharing a letter", async () => {
    // The README, "Not yet supported": "here" shows an "e" more than the person typed, and nothing tells which.
    const s = await start([p("Alpha"), p("keep it here")], (a) => ok(a.remove(1, 8, 12)));
    ok(s.a.undo());
    s.a.type(" one", 0);
    s.a.type(" two", 1);
    s.a.type(" three", 0);
    remove(s, 0);
    expect((await sent(s)).recovered).toEqual([" one three"]);
  });
});

describe("someone else's word, deleted and brought back here, stays out of the recovery text", () => {
  /** " noon" typed and deleted in "Alpha", so its letters are free in typed text; then "about " typed before the word. */
  function typing(a: TestPane, index: number, at: number) {
    ok(a.insert(0, 5, " noon"));
    ok(a.remove(0, 5, 10));
    ok(a.insert(0, 5, "!"));
    ok(a.insert(index, at, "about "));
    expect(a.text()[index]).toContain("about noon");
  }
  const word = [p("Alpha"), p("Meet at noon")];
  const cut = (a: TestPane) => ok(a.remove(1, 8, 12));

  it("the deletion sent before", async () => {
    const s = await start(word, cut);
    ok(s.a.undo());
    typing(s.a, 1, 8);
    remove(s, 1);
    expect(await sent(s)).toEqual({ recovered: [], page: ["Alpha!"], unaccounted: 1 });
  });

  it("the deletion sent before and the page downloaded again, which no longer holds the word", async () => {
    const s = await start(word, cut, { downloadAgain: true });
    ok(s.a.undo());
    typing(s.a, 1, 8);
    remove(s, 1);
    expect(await sent(s)).toEqual({ recovered: [], page: ["Alpha!"], unaccounted: 1 });
  });

  it("deleted and brought back a second time", async () => {
    const s = await start(word, cut);
    ok(s.a.undo());
    ends(s.d);
    cut(s.a);
    ok(s.a.undo());
    typing(s.a, 1, 8);
    remove(s, 1);
    expect(await sent(s)).toEqual({ recovered: [], page: ["Alpha!"], unaccounted: 1 });
  });

  it("one letter, in the row that deleted it, with a typo of that letter corrected", async () => {
    const s = await start([p("Alpha"), p("Plan B")]);
    ok(s.a.insert(0, 5, " Bx"));
    ok(s.a.remove(0, 5, 8));
    ends(s.d);
    ok(s.a.remove(1, 5, 6));
    ok(s.a.undo());
    ok(s.a.insert(0, 5, "!"));
    ok(s.a.insert(1, 5, "not "));
    expect(s.a.text()).toEqual(["Alpha!", "Plan not B"]);
    remove(s, 1);
    expect((await sent(s)).recovered.join("\n")).not.toContain("B");
  });

  for (const [name, body] of [
    ["list", node("bulletList", {}, node("listItem", {}, p("first")), node("listItem", {}, p("noon")))],
    ["quote", node("blockquote", {}, p("first"), p("noon"))],
  ] as const) {
    it(`with its line in a ${name}, which the undo made again and the browser deletes`, async () => {
      const s = await start([p("Alpha"), body], (a) => {
        ok(a.remove(2, 0, 4));
        while (a.text().length > 2) join(a, 2);
      });
      while (s.a.text().length < 3 || s.a.text()[2] !== "noon") ok(s.a.undo());
      expect(s.a.text()).toEqual(["Alpha", "first", "noon"]);
      typing(s.a, 2, 0);
      remove(s, 1);
      expect(await sent(s)).toEqual({ recovered: [], page: ["Alpha!"], unaccounted: 1 });
    });
  }

  /** The iPad killed and opened again, offline: what it wrote before stays in a row of its own. */
  async function relaunched(s: Started): Promise<Started> {
    await s.d.settle();
    s.d.kill();
    const d = await s.w.launch({ online: () => false });
    const a = d.open();
    await d.settle();
    ends(d);
    return { w: s.w, d, a };
  }

  it("deleted and brought back in one go with a letter typed after it", async () => {
    // The line "cat" joined up and sent, "s" typed after it, " cats" typed and deleted elsewhere: the undo writes "cats" in
    // one piece, someone else's word and the person's letter.
    const s = await start([p("Alpha"), p("feed "), p("cat")], (a) => {
      ok(a.insert(1, 5, "!"));
      ok(a.remove(1, 5, 6));
      join(a, 2);
    });
    ok(s.a.insert(1, 8, "s"));
    keys(s.a, 0, 5, " cats");
    ok(s.a.remove(0, 5, 10));
    ends(s.d);
    ok(s.a.remove(1, 5, 9));
    ok(s.a.undo());
    ok(s.a.insert(1, 5, "big "));
    expect(s.a.text()).toEqual(["Alpha", "feed big cats"]);
    remove(s, 1);
    expect((await sent(s)).recovered.join("\n")).not.toContain("cat");
  });

  it("its line joined up before a relaunch, then the word deleted and brought back", async () => {
    const before = await start([p("Alpha"), p("Meet at "), p("noon")]);
    join(before.a, 2);
    const s = await relaunched(before);
    cut(s.a);
    ok(s.a.undo());
    typing(s.a, 1, 8);
    remove(s, 1, 2);
    expect(await sent(s)).toEqual({ recovered: [], page: ["Alpha!"], unaccounted: 1 });
  });

  it("moved into a new line of a quote before a relaunch, then deleted and brought back", async () => {
    const before = await start([p("Alpha"), node("blockquote", {}, p("Meet noon"))]);
    ok(before.a.edit({ type: "split", at: { block: before.a.view!.blocks[1]!.ref, offset: 5 } }));
    const s = await relaunched(before);
    ok(s.a.remove(2, 0, 4));
    ok(s.a.undo());
    typing(s.a, 2, 0);
    remove(s, 1);
    expect(await sent(s)).toEqual({ recovered: [], page: ["Alpha!"], unaccounted: 1 });
  });

  it("moved by Enter and back by Backspace in one row, with typing in between and nothing undone", async () => {
    const s = await start([p("Alpha"), p("Meet noon")]);
    ok(s.a.edit({ type: "split", at: { block: s.a.view!.blocks[1]!.ref, offset: 5 } }));
    keys(s.a, 1, 5, "at ");
    keys(s.a, 0, 5, " noon");
    ok(s.a.remove(0, 5, 10));
    join(s.a, 2);
    keys(s.a, 1, 8, "about ");
    expect(s.a.text()).toEqual(["Alpha", "Meet at about noon"]);
    remove(s, 1);
    expect((await sent(s)).recovered.join("\n")).not.toContain("noon");
  });

  // The rows' records say which characters a join moved. A page with a row that has none goes by their text, as it did before
  // there were records: equal characters are then taken for each other (the README, "The limit of matching by text").
  describe.each([
    ["the rows with their records", true],
    ["the rows without a record", false],
  ])("%s", (_, told) => {
    async function joined(body: string[], edit: (s: Started) => void, page: string[]) {
      const s = await start(body.map(p), undefined, { records: told });
      edit(s);
      expect(s.a.text()).toEqual(page);
      await s.d.settle();
      if (!told) storeRecord(s.w.root, null);
      remove(s, 1, 2);
      return sent(s);
    }

    it("its line joined to the one before, with typing inside it, when the person typed the same words in a line that stays", async () => {
      const edit = ({ a }: Started) => {
        ok(a.insert(0, 5, " at noon"));
        join(a, 2);
        ok(a.insert(1, 15, " tomorrow"));
      };
      const result = await joined(["Alpha", "Lunch ", "with Anna at noon"], edit, ["Alpha at noon", "Lunch with Anna tomorrow at noon"]);
      // By text the join moved the " at noon" typed in "Alpha", and its own copy of that text has no source.
      expect(result).toMatchObject({ page: ["Alpha at noon"], ...(told ? { recovered: [" tomorrow"] } : { recovered: [], unaccounted: 1 }) });
    });

    it("joined to the line before, when the person typed the same letters beside it", async () => {
      const edit = ({ a }: Started) => {
        join(a, 2);
        keys(a, 1, 4, " and on");
        ok(a.remove(1, 4, 5));
      };
      const { recovered } = await joined(["Alpha", "go", "on Monday"], edit, ["Alpha", "goonand on Monday"]);
      // By text the two "on" change places.
      expect(recovered).toEqual([told ? "and on" : "onand "]);
    });
  });

  it.fails("FAULT: alone in its place, when the person typed the same word elsewhere in the row", async () => {
    // The README, "Finding typing in typed text": "noon" is in typed text in one piece, and the lookup as the page showed it
    // asks for no more. It also takes "noon" from the typed text of the words that stay.
    const s = await start(word, cut);
    ok(s.a.undo());
    keys(s.a, 0, 5, " see you at noon");
    remove(s, 1);
    expect(await sent(s)).toMatchObject({ recovered: [], page: ["Alpha see you at noon"] });
  });
});

describe("typing at the end of a line, deleted together with a word before it and brought back by undo, then typed on", () => {
  /** The paragraph is gone on the server when the iPad sends. */
  async function typed(deleted: boolean) {
    const s = await start([p("Alpha"), p("stone water"), p("Omega")]);
    ok(s.a.insert(1, 11, " typedone"));
    if (deleted) {
      ends(s.d);
      ok(s.a.remove(1, 6, 14));
      ok(s.a.undo());
    }
    ends(s.d);
    ok(s.a.insert(1, 20, " typedtwo"));
    expect(s.a.text()).toEqual(["Alpha", "stone water typedone typedtwo", "Omega"]);
    remove(s, 1);
    return sent(s);
  }

  it("typed alone, it is all recovered", async () => {
    expect(await typed(false)).toEqual({ recovered: [" typedone typedtwo"], page: ["Alpha", "Omega"], unaccounted: 0 });
  });

  it.fails("FAULT: brought back by undo, it is recovered as well", async () => {
    // It ends as " ty", and the send falls back with typing unaccounted for. To fix before the Document editor is
    // switched on.
    expect((await typed(true)).recovered).toEqual([" typedone typedtwo"]);
  });
});
