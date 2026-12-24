import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { PROBE_INTERVAL } from "../../../src/document/edit/remote";
import { content, writeContent } from "../../../src/document/input/prototypeDocument";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { refuse } from "./fake-server";
import { author, paragraphs, world, type Launch, type TestPane } from "./session-fixture";

vi.setConfig({ testTimeout: 30_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

/**
 * Edits that a send merged into one row, on a page opened again: replayed as one edit, they can read like a move the person
 * did not make, or like one move where there were two.
 */
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const release of cleanup.splice(0).reverse()) await release();
});

const SERVERS = [
  ["a server with strict updates", true],
  ["a server without them", false],
] as const;
type Way = "left open" | "closed" | "killed";

const fragmentOf = (doc: Y.Doc) => doc.getXmlFragment(DOCUMENT_FIELD);
const at = (lines: readonly string[], start: string) => lines.findIndex((line) => line.startsWith(start));
const textOf = (doc: Y.Doc, start: string) => (fragmentOf(doc).get(at(paragraphs(doc), start)) as Y.XmlElement).get(0) as Y.XmlText;
const typeAtEnd = (doc: Y.Doc, start: string, value: string) => textOf(doc, start).insert(textOf(doc, start).length, value);
/** A page open on the iPad, and a browser that has read it. */
async function start(lines: readonly string[], strict: boolean) {
  const w = await world(cleanup, undefined, { strict });
  const seed = new Y.Doc();
  writeContent(
    fragmentOf(seed),
    lines.map((line) => content.paragraph(null, line)),
  );
  w.server.web("p", Y.encodeStateAsUpdate(seed));
  seed.destroy();
  const web = author();
  cleanup.push(async () => web.destroy());
  web.receive(w.server.snapshot("p").update);
  const d = await w.launch();
  await d.download();
  const pane = d.open();
  await d.settle();
  const line = (from: string) => pane.view!.blocks[at(pane.text(), from)]!.ref;
  const reads = async (launch: Launch) => {
    await w.time.advance(PROBE_INTERVAL);
    await launch.settle();
  };
  return {
    w,
    d,
    pane,
    web,
    reads,
    browser: (edit: (doc: Y.Doc) => void) => {
      const before = Y.encodeStateVector(web.doc);
      web.doc.transact(() => edit(web.doc));
      w.server.web("p", Y.encodeStateAsUpdate(web.doc, before));
    },
    types: (text: string, start: string) => expect(pane.type(text, at(pane.text(), start)).status).toBe("applied"),
    joins: (from: string) => expect(pane.edit({ type: "joinBackward", at: { block: line(from), offset: 0 } }).status).toBe("applied"),
    splits: (from: string, offset: number) => expect(pane.edit({ type: "split", at: { block: line(from), offset } }).status).toBe("applied"),
    /** The person selects the line's text and deletes it, then takes the empty line with Backspace. */
    removes: (from: string) => {
      const block = line(from);
      const { length } = pane.text()[at(pane.text(), from)]!;
      expect(pane.edit({ type: "delete", range: { from: { block, offset: 0 }, to: { block, offset: length } } }).status).toBe("applied");
      expect(pane.edit({ type: "joinBackward", at: { block, offset: 0 } }).status).toBe("applied");
    },
    /** The page reads what the server has, is left this way, and opened again if that is part of it, with sends from then on (`online`). */
    async leaves(way: Way, online = true): Promise<{ now: Launch; pane?: TestPane }> {
      await reads(d);
      if (way === "left open") {
        d.sendContext.online = () => online;
        return { now: d, pane };
      }
      if (way === "closed") {
        pane.close();
        await d.settle();
      } else d.kill();
      const now = way === "closed" ? d : await w.launch();
      now.sendContext.online = () => online;
      const again = now.open();
      await now.settle();
      return { now, pane: again };
    },
    /** Everything leaves the iPad and is read again. Returns the page on the server. */
    async finish(launch: Launch) {
      for (let i = 0; i < 4; i++) {
        launch.drafts.sender.resume();
        await launch.send();
        await reads(launch);
      }
      expect(await launch.rows()).toEqual([]);
      return paragraphs(w.server.doc("p"));
    },
  };
}

/**
 * The person types a word in one line and deletes another line that has the same word: they write it again instead of cutting
 * and pasting. Before the first send the two become one row. The open page saw two edits; the page opened again replays one, in
 * which the typed word reads like a copy of the deleted one. The journal says what the person typed in the row.
 */
describe("a word the person typed that a line they deleted has too, when a send fails and the page is opened again", () => {
  const ends = async (typed: string, line: string, theirs: "moves" | "deletes", way: Way, fails: boolean, strict: boolean) => {
    const { w, d, types, removes, browser, leaves, finish } = await start(["Title", "Shopping", line, "Last"], strict);
    d.sendContext.online = () => false;
    types(typed, "Shopping");
    removes(line);
    types(" x", "Title");
    await d.settle();
    expect((await d.rows()).length).toBeGreaterThan(1);
    if (fails) {
      d.sendContext.online = () => true;
      w.fault.send = () => refuse(500, "internal");
      await d.send();
      expect(await d.rows()).toHaveLength(1);
    }
    browser((doc) => {
      if (theirs === "moves") typeAtEnd(doc, "Last", ` ${line}`);
      fragmentOf(doc).delete(at(paragraphs(doc), line), 1);
    });
    const { now } = await leaves(way, false);
    now.sendContext.online = () => true;
    w.fault.send = undefined;
    const end = await finish(now);
    expect(await now.recovered()).toBeUndefined();
    return end;
  };
  const words = [
    [" milk", "milk"],
    [" tomorrow morning", "in the morning"],
  ] as const;
  const again = (["closed", "killed"] as const).flatMap((way) => SERVERS.map((server) => [way, ...server] as const));
  const cases = (["moves", "deletes"] as const).flatMap((theirs) =>
    words.flatMap(([typed, line]) => again.map(([way, server, strict]) => [typed, line, theirs, way, server, strict] as const)),
  );
  const whole = (typed: string, line: string, theirs: "moves" | "deletes") => ["Title x", `Shopping${typed}`, theirs === "moves" ? `Last ${line}` : "Last"];
  it.each(cases)(
    '"%s" stays without a failed send, when they deleted "%s" and a browser %s it, on a page %s (%s)',
    async (typed, line, theirs, way, _, strict) => {
      expect(await ends(typed, line, theirs, way, false, strict)).toEqual(whole(typed, line, theirs));
    },
  );
  it.each(cases.filter(([, , , way, , strict]) => way === "closed" && strict))(
    '"%s" stays on a page left open, when they deleted "%s" and a browser %s it',
    async (typed, line, theirs) => {
      expect(await ends(typed, line, theirs, "left open", true, true)).toEqual(whole(typed, line, theirs));
    },
  );
  it.each(cases)(
    '"%s" stays after a failed send, when they deleted "%s" and a browser %s it, on a page %s (%s)',
    async (typed, line, theirs, way, _, strict) => {
      expect(await ends(typed, line, theirs, way, true, strict)).toEqual(whole(typed, line, theirs));
    },
  );
});

/**
 * The person joins "third" to "second", and the reply to that is lost; then they join the line to "alpha". After signing in
 * again both joins are rows the server has not been offered, and a send merges them. Replayed as one edit, "third" was copied
 * once, from its first place to its last. The server has deleted that first place, as the iPad's own first join did it, and
 * shows a copy, the first join's. That one is the iPad's own, and nobody else shows the line: the last copy stays.
 */
describe("a line the person joined twice, the first time with a lost reply, once a send has merged both joins", () => {
  const ends = async (theirs: "types elsewhere" | "does nothing", merged: boolean, left: "killed" | "closed", strict: boolean) => {
    const { w, d, pane, joins, browser, reads, finish } = await start(["Title", "alpha", "second", "third", "Last"], strict);
    joins("third");
    await d.settle();
    w.fault.send = () => "lose";
    await d.send();
    expect(paragraphs(w.server.doc("p"))).toEqual(["Title", "alpha", "secondthird", "Last"]);
    w.fault.send = () => refuse(500, "internal");
    joins("second");
    await d.settle();
    if (theirs === "types elsewhere") browser((doc) => typeAtEnd(doc, "Last", " theirs"));
    await reads(d);
    const shown = pane.text();
    expect(shown).toEqual(["Title", "alphasecondthird", theirs === "types elsewhere" ? "Last theirs" : "Last"]);
    d.kill();
    let now = await w.launch();
    if (merged) await now.publish({ session: "session-2" });
    const again = now.open();
    await now.settle();
    await now.send();
    expect((await now.rows()).length === 1).toBe(merged);
    if (left === "killed") {
      now.kill();
      now = await w.launch();
    } else {
      again.close();
      await now.settle();
    }
    now.open();
    await now.settle();
    w.fault.send = undefined;
    const end = await finish(now);
    expect(await now.recovered()).toBeUndefined();
    return { shown, end };
  };
  const cases = (["types elsewhere", "does nothing"] as const).flatMap((theirs) =>
    (["closed", "killed"] as const).flatMap((left) => SERVERS.map(([server, strict]) => [theirs, left, server, strict] as const)),
  );
  it.each(cases)("stays when a browser %s and the page is %s and opened again (%s)", async (theirs, left, _, strict) => {
    for (const merged of [true, false]) {
      const { shown, end } = await ends(theirs, merged, left, strict);
      expect(end).toEqual(shown);
    }
  });
});
