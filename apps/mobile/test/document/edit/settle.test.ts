import { afterEach, describe, expect, it, vi } from "vitest";
import * as Y from "yjs";
import { ConnectionError } from "../../../src/connection/errors";
import { openTracked, type StoredRow } from "../../../src/document/edit/moves";
import { PROBE_INTERVAL } from "../../../src/document/edit/remote";
import { content, writeContent } from "../../../src/document/input/prototypeDocument";
import { DOCUMENT_FIELD, MoveTracker } from "../../../src/reuse/document";
import { author, paragraphs, world, type Launch, type TestPane } from "./session-fixture";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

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

type Browser = {
  read(): void;
  join(into: number, from: number): void;
  split(index: number, at: number): void;
  remove(index: number): void;
  type(index: number, value: string): void;
};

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
    read: () => web.receive(w.server.snapshot("p").update),
    join: (into, from) =>
      save(() => {
        textAt(into).insert(textAt(into).length, textAt(from).toString());
        fragment.delete(from, 1);
      }),
    split: (index, at) =>
      save(() => {
        const tail = textAt(index).toString().slice(at);
        textAt(index).delete(at, tail.length);
        const [paragraph, text] = [new Y.XmlElement("paragraph"), new Y.XmlText()];
        text.insert(0, tail);
        paragraph.insert(0, [text]);
        fragment.insert(index + 1, [paragraph]);
      }),
    remove: (index) => save(() => fragment.delete(index, 1)),
    type: (index, value) => save(() => textAt(index).insert(textAt(index).length, value)),
  };
  return { w, browser, shown: () => paragraphs(w.server.doc("p")) };
}
type Scene = Awaited<ReturnType<typeof scene>>;

/** Only the sender waits; the session reads. Returns what lets it send again. */
function waits(d: Launch) {
  const online = d.sendContext.online;
  d.sendContext.online = () => false;
  return () => void (d.sendContext.online = online);
}
const joinInto = (a: TestPane, index: number) => a.edit({ type: "joinBackward", at: { block: a.view!.blocks[index]!.ref, offset: 0 } });
/**
 * The page open on the iPad with "ab" emptied and removed by Backspace there and on the server, then "XYZ" joined into
 * "Alpha", which waits unsent. With `pasted`, the iPad first pastes that over "XYZ", and the browser reads it.
 */
async function joined({ w, browser, shown }: Scene, removes = true, pasted?: string) {
  const d = await w.launch();
  await d.download();
  const a = d.open();
  await d.settle();
  const text = pasted ?? "XYZ";
  if (pasted) {
    const { ref } = a.view!.blocks[2]!;
    expect(a.edit({ type: "paste", range: { from: { block: ref, offset: 0 }, to: { block: ref, offset: 3 } }, text: pasted }).status).toBe("applied");
    await d.settle();
    await d.send();
    browser.read();
  }
  if (removes) {
    expect(a.remove(1, 0, 2).status).toBe("applied");
    expect(joinInto(a, 1).status).toBe("applied");
    await d.settle();
    await d.send();
    expect(shown()).toEqual(["Alpha", text, "Omega"]);
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
  }
  const sends = waits(d);
  expect(joinInto(a, removes ? 1 : 2).status).toBe("applied");
  await d.settle();
  expect(a.text()).toEqual(removes ? [`Alpha${text}`, "Omega"] : ["Alpha", `ab${text}`, "Omega"]);
  return { d, a, sends };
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

describe("the iPad pasted text that holds a character no text should (from a PDF, for one), before a line the browser split there and half hid", () => {
  for (const [name, mark] of [
    ["U+FFFE", "\uFFFE"],
    ["U+FFFF", "\uFFFF"],
  ] as const)
    for (const closed of [false, true])
      it(`${name}, with the page ${closed ? "closed" : "open"}: the repair does not throw, the hidden half stays and the shown one goes`, async () => {
        const repair = vi.spyOn(MoveTracker.prototype, "repair");
        cleanup.push(async () => repair.mockRestore());
        const s = await scene();
        const { d, a, sends } = await joined(s, true, `first${mark}meeting in May`);
        if (closed) {
          a.close();
          await d.settle();
        }
        // Typing elsewhere, Enter after the odd character, then the first half joined into the paragraph the iPad had removed.
        s.browser.type(3, " typed");
        s.browser.split(2, `first${mark}`.length);
        s.browser.join(1, 2);
        expect(s.shown()).toEqual(["Alpha", "meeting in May", "Omega typed"]);
        sends();
        await finish(s, d);
        expect(s.shown()).toEqual([`Alphafirst${mark}`, "meeting in May", "Omega typed"]);
        expect(repair.mock.results.length).toBeGreaterThan(0);
        expect(repair.mock.results.filter(({ type }) => type !== "return")).toEqual([]);
      });
});

describe("the browser hid a line the iPad had pasted, and wrote a new one that shares its longest stretch and holds an odd character", () => {
  for (const [name, mark] of [
    ["a hyphen", "-"],
    ["U+FFFE", "\uFFFE"],
    ["U+FFFF", "\uFFFF"],
  ] as const)
    it(`${name}: what the new line does not show of the hidden one stays`, async () => {
      const s = await scene();
      const { d, sends } = await joined(s, true, "9 Call the dentist");
      s.browser.type(3, `Call the dentist ${mark}5`);
      s.browser.split(3, "Omega".length);
      s.browser.join(1, 2);
      sends();
      await finish(s, d);
      expect(s.shown()).toEqual(["Alpha9 ", "Omega", `Call the dentist ${mark}5`]);
    });

  it("emoji in both lines: the 5 of the hidden one stays, as it does without emoji", async () => {
    const smile = "\u{1F600}";
    const s = await scene();
    const { d, sends } = await joined(s, true, `Call the dentist${smile}5${smile}`);
    s.browser.type(3, `${smile} Call the dentist ${smile}${smile} 5`);
    s.browser.split(3, "Omega".length);
    s.browser.join(1, 2);
    sends();
    await finish(s, d);
    expect(s.shown()).toEqual(["Alpha5", "Omega", `${smile} Call the dentist ${smile}${smile} 5`]);
  });
});

// The server lost the browser's typing, and the iPad gave it back in a row that carries server state (`restoreLost`). Once
// that is acknowledged, a build replays the row as one of the iPad's own, so the browser's client counts as own there.
describe("a page opened again after a row of the iPad's gave the browser's lost typing back to the server", () => {
  const p = (value: string) => content.paragraph(null, value);
  const textIn = (doc: Y.Doc, index: number) => (doc.getXmlFragment(DOCUMENT_FIELD).get(index) as Y.XmlElement).get(0) as Y.XmlText;
  const join = (doc: Y.Doc, into: number, from: number) =>
    doc.transact(() => {
      textIn(doc, into).insert(textIn(doc, into).length, textIn(doc, from).toString());
      doc.getXmlFragment(DOCUMENT_FIELD).delete(from, 1);
    });

  for (const givenBack of [false, true])
    it(`${givenBack ? "what the browser wrote where the server collected it still counts" : "the same where the typing came by a read"}: the iPad's copy stays`, () => {
      const [server, web] = [new Y.Doc(), new Y.Doc()];
      cleanup.push(async () => [server, web].forEach((doc) => doc.destroy()));
      writeContent(server.getXmlFragment(DOCUMENT_FIELD), [p("Alpha"), p("ab"), p("Beta line, a whole sentence"), p("Omega")]);
      const body = Y.encodeStateAsUpdate(server);
      Y.applyUpdate(web, body);
      textIn(web, 3).insert(5, " typed");
      const lost = Y.encodeStateAsUpdate(web, Y.encodeStateVector(server));
      Y.applyUpdate(server, lost);
      const rows: StoredRow[] = [{ bytes: lost, origin: givenBack ? "local" : "remote", server: givenBack, acknowledged: 1, sequence: 1 }];
      const write = (edit: (doc: Y.Doc) => void, acknowledged: number) => {
        const { doc } = openTracked(body, rows);
        const updates: Uint8Array[] = [];
        doc.on("update", (bytes: Uint8Array) => updates.push(bytes));
        edit(doc);
        rows.push({ bytes: Y.mergeUpdates(updates), origin: "local", server: false, acknowledged, sequence: rows.length + 1 });
        doc.destroy();
      };
      // "ab" removed and acknowledged, then the sentence joined into "Alpha", unsent.
      write((doc) => doc.getXmlFragment(DOCUMENT_FIELD).delete(1, 1), 1);
      Y.applyUpdate(server, rows[1]!.bytes);
      write((doc) => join(doc, 0, 1), 0);

      const { doc, tracker, known, broken } = openTracked(body, rows);
      cleanup.push(async () => doc.destroy());
      expect(broken).toBe(false);
      tracker.repair(known!);
      // The browser, which has not read the removal, joins the sentence into the paragraph the iPad removed.
      join(web, 1, 2);
      Y.applyUpdate(server, Y.encodeStateAsUpdate(web, Y.encodeStateVector(server)));
      tracker.serverHolds(Y.snapshot(server).sv);
      Y.applyUpdate(doc, Y.encodeStateAsUpdate(server, Y.encodeStateVector(doc)));
      tracker.repair(Y.snapshot(server));
      expect(paragraphs(doc)).toEqual(["AlphaBeta line, a whole sentence", "Omega typed"]);
      expect(paragraphs(server)).toEqual(["Alpha", "Omega typed"]);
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

// The rule itself is the model's (packages/document-model/test/moves.putback.test.ts); here it goes through the session,
// the journal and the sender, however the page meets the browser's deletion.
describe("the browser deletes the paragraph the iPad's join kept, before it reads the join: the other one is put back", () => {
  /** The iPad joins `lines[at]`, with `typed` at its end, into the line before it, unsent; `deletes` is the browser's. */
  async function joinedUnsent(strict: boolean, lines: string[], at: number, { more, typed }: { more?: (body: Y.XmlFragment) => void; typed?: string } = {}) {
    const w = await world(cleanup, undefined, { strict });
    const seed = new Y.Doc();
    cleanup.push(async () => seed.destroy());
    const body = seed.getXmlFragment(DOCUMENT_FIELD);
    writeContent(
      body,
      lines.map((value) => content.paragraph(null, value)),
    );
    more?.(body);
    w.server.web("p", Y.encodeStateAsUpdate(seed));
    const d = await w.launch();
    await d.download();
    const a = d.open();
    await d.settle();
    const sends = waits(d);
    if (typed) a.type(typed, at);
    expect(joinInto(a, at).status).toBe("applied");
    await d.settle();
    const deletes = (index: number) => {
      const before = Y.encodeStateVector(seed);
      body.delete(index, 1);
      w.server.web("p", Y.encodeStateAsUpdate(seed, before));
    };
    return { w, d, a, sends, deletes, shown: () => paragraphs(w.server.doc("p")) };
  }
  const reads = async ({ w }: { w: Scene["w"] }, d: Launch) => {
    await w.time.advance(PROBE_INTERVAL);
    await d.settle();
  };

  for (const strict of [false, true]) {
    const updates = strict ? "with strict updates" : "without strict updates";
    // Joining paragraphs around a hard break, the web's editor keeps the second one; so does the iPad.
    it(`${updates}: the page's first paragraph, joined by one with a hard break`, async () => {
      const s = await joinedUnsent(strict, ["Alpha", "Beta line", "Omega"], 1, {
        more: (body) => {
          const after = new Y.XmlText();
          after.insert(0, "second line");
          (body.get(1) as Y.XmlElement).insert(1, [new Y.XmlElement("hardBreak"), after]);
        },
      });
      s.deletes(1);
      s.sends();
      await finish(s, s.d);
      expect(s.a.text()).toEqual(["Alpha", "Omega"]);
      expect(s.shown()).toEqual(["Alpha", "Omega"]);
      expect(await s.d.recovered()).toBeUndefined();
    });

    // LIMIT with strict updates: the naming plan finds the text in the join's deleted copy, and does not see the line put back.
    it(`${updates}: what the person typed into the line before they joined it comes back with it${strict ? ", and is recovery text too" : ""}`, async () => {
      const s = await joinedUnsent(strict, ["Title", "Alpha", "Beta", "Omega"], 2, { typed: " and more" });
      s.deletes(1);
      s.sends();
      await finish(s, s.d);
      expect(s.a.text()).toEqual(["Title", "Beta and more", "Omega"]);
      expect(s.shown()).toEqual(["Title", "Beta and more", "Omega"]);
      expect(await s.d.recovered()).toBe(strict ? " and more" : undefined);
    });

    for (const how of ["open", "closed", "closed, and downloaded again", "killed after the read", "killed after the read, and downloaded again"])
      it(`${updates}, the page ${how}: once, where it was`, async () => {
        const s = await joinedUnsent(strict, ["Title", "Alpha", "Beta", "Omega"], 2);
        let { d, a } = s;
        if (how.startsWith("closed")) {
          a.close();
          await d.settle();
          s.deletes(1);
          if (how.includes("downloaded")) await d.download();
        } else {
          s.deletes(1);
          await reads(s, d);
          expect(a.text()).toEqual(["Title", "Beta", "Omega"]);
        }
        if (how.startsWith("killed")) {
          d.kill();
          d = await s.w.launch();
          if (how.includes("downloaded")) await d.download();
          a = d.open();
          await d.settle();
          expect(a.text()).toEqual(["Title", "Beta", "Omega"]);
        } else s.sends();
        await finish(s, d);
        expect(s.shown()).toEqual(["Title", "Beta", "Omega"]);
        expect(await d.recovered()).toBeUndefined();
        expect(await d.rows()).toEqual([]);
        // The naming plan does not know the put-back line, so the batch goes in the plain way, as it did without one.
        if (strict && how === "open") expect(d.strictCounts()).toMatchObject({ refusals: 1, rounds: 1, fallbacks: { unaccounted: 1 } });
      });

    it(`${updates}, no line is put back: Enter in a line, its first part joined up, the request fails and the iPad is killed: the second part stays`, async () => {
      const w = await world(cleanup, undefined, { strict });
      const seed = new Y.Doc();
      cleanup.push(async () => seed.destroy());
      const body = seed.getXmlFragment(DOCUMENT_FIELD);
      writeContent(
        body,
        ["Title", "Alpha", "first part second part", "Omega", "Psi"].map((value) => content.paragraph(null, value)),
      );
      w.server.web("p", Y.encodeStateAsUpdate(seed));
      const d = await w.launch();
      await d.download();
      const a = d.open();
      await d.settle();
      const sends = waits(d);
      expect(a.edit({ type: "split", at: { block: a.view!.blocks[2]!.ref, offset: 11 } }).status).toBe("applied");
      expect(joinInto(a, 2).status).toBe("applied");
      await d.settle();
      expect(a.text()).toEqual(["Title", "Alphafirst part ", "second part", "Omega", "Psi"]);
      sends();
      w.fault.send = () => new ConnectionError("offline");
      await d.send();
      w.fault.send = undefined;
      d.kill();
      // One browser deletes "Omega"; another, which has not read that, joins the line into it.
      const other = new Y.Doc();
      cleanup.push(async () => other.destroy());
      Y.applyUpdate(other, Y.encodeStateAsUpdate(seed));
      other.getXmlFragment(DOCUMENT_FIELD).delete(3, 1);
      w.server.web("p", Y.encodeStateAsUpdate(other));
      seed.transact(() => {
        ((body.get(3) as Y.XmlElement).get(0) as Y.XmlText).insert(0, "first part second part");
        body.delete(2, 1);
      });
      w.server.web("p", Y.encodeStateAsUpdate(seed));
      const again = await w.launch();
      const opened = again.open();
      await again.settle();
      for (let k = 0; k < 3; k++) {
        await w.time.advance(PROBE_INTERVAL);
        await again.settle();
        await again.send();
        await again.settle();
      }
      expect(opened.text()).toEqual(["Title", "Alphafirst part ", "second part", "Psi"]);
      expect(paragraphs(w.server.doc("p"))).toEqual(["Title", "Alphafirst part ", "second part", "Psi"]);
    });

    // The send that fails stores the rows as one: the join, the line put back and the person's deletion of that line.
    for (const answer of ["the request fails", "the reply is lost"])
      it(`${updates}, the person deletes the line put back, ${answer} and the iPad is killed: it stays deleted`, async () => {
        const s = await joinedUnsent(strict, ["Title", "Alpha", "Beta", "Omega"], 2);
        s.deletes(1);
        await reads(s, s.d);
        expect(s.a.text()).toEqual(["Title", "Beta", "Omega"]);
        expect(s.a.remove(1, 0, 4).status).toBe("applied");
        expect(joinInto(s.a, 1).status).toBe("applied");
        await s.d.settle();
        expect(s.a.text()).toEqual(["Title", "Omega"]);
        s.sends();
        s.w.fault.send = answer === "the request fails" ? () => new ConnectionError("offline") : () => "lose";
        await s.d.send();
        s.w.fault.send = undefined;
        s.d.kill();
        const d = await s.w.launch();
        const a = d.open();
        await d.settle();
        expect(a.text()).toEqual(["Title", "Omega"]);
        await finish(s, d);
        expect(s.shown()).toEqual(["Title", "Omega"]);
        expect(await d.recovered()).toBeUndefined();
      });
  }
});

/**
 * The read that keeps the copy is stored with the repair it calls for, in one write, and a build never settles (the
 * README, "Storing a read"; "A body stored under unsent rows"). The tracker is told what the server held before such a
 * read is applied: at a build the body and the stored rows, at a read or a body write nothing newer until it is
 * applied. Told the read's state first, a build would see nothing collected since and take the copy.
 */
describe("the read that kept the iPad's copy, through the replica's writes", () => {
  type Tx = { run: (...args: unknown[]) => unknown };
  type Writes = { write: (task: (tx: Tx) => Generator<unknown, unknown, unknown>) => Promise<unknown> };

  it("killed as soon as the write that stores the read commits: the relaunch's build and reads keep it", async () => {
    const s = await scene();
    const { d } = await joined(s);
    const replica = d.replica as unknown as Writes;
    const write = replica.write.bind(replica);
    replica.write = (task) => {
      let read = false;
      return write(function* (tx) {
        const run = tx.run.bind(tx);
        tx.run = (...args: unknown[]) => {
          if (String(args[1]).includes("INSERT INTO document_heads(page_id, generation, sequence, revision)")) read = true;
          return run(...args);
        };
        return yield* task(tx);
      }).then((result) => {
        if (read) d.kill();
        return result;
      });
    };
    cleanup.push(async () => void (replica.write = write));
    s.browser.join(1, 2);
    await s.w.time.advance(PROBE_INTERVAL);
    await d.settle();
    expect(d.alive()).toBe(false);
    s.browser.type(2, " typed later");
    const again = await s.w.launch();
    const b = again.open();
    await again.settle();
    await finish(s, again);
    expect(b.text()).toEqual(["AlphaXYZ", "Omega typed later"]);
    expect(s.shown()).toEqual(["AlphaXYZ", "Omega typed later"]);
  });

  it("the write that stores the read fails after the read was applied: the session rebuilds, and its next read keeps it", async () => {
    const s = await scene();
    const { d, a, sends } = await joined(s);
    const replica = d.replica as unknown as Writes;
    const write = replica.write.bind(replica);
    let armed = false;
    replica.write = (task) => {
      if (!armed) return write(task);
      armed = false;
      return Promise.reject(new Error("SQLITE_IOERR: injected interruption"));
    };
    cleanup.push(async () => void (replica.write = write));
    const journal = d.drafts.journal as unknown as { queueRead: (...args: unknown[]) => Promise<void> };
    const queueRead = journal.queueRead.bind(journal);
    journal.queueRead = (...args: unknown[]) => {
      journal.queueRead = queueRead;
      armed = true;
      return queueRead(...args);
    };
    cleanup.push(async () => void (journal.queueRead = queueRead));
    s.browser.join(1, 2);
    await s.w.time.advance(PROBE_INTERVAL);
    await d.settle();
    expect(d.sessions.session("p")?.state).toEqual({ status: "open", readOnly: null });
    for (let i = 0; i < 2; i++) {
      await s.w.time.advance(PROBE_INTERVAL);
      await d.settle();
    }
    expect(a.text()).toEqual(["AlphaXYZ", "Omega"]);
    sends();
    await finish(s, d);
    expect(s.shown()).toEqual(["AlphaXYZ", "Omega"]);
  });

  it("the page closed, its newer body stored by the download queue: the body write keeps it, and so do the build and reads after", async () => {
    const s = await scene();
    const d = await s.w.launch({ realQueue: true });
    await d.download();
    const a = d.open();
    await d.settle();
    expect(a.remove(1, 0, 2).status).toBe("applied");
    expect(joinInto(a, 1).status).toBe("applied");
    await d.settle();
    await d.send();
    await s.w.time.advance(PROBE_INTERVAL);
    await d.settle();
    const online = d.sendContext.online;
    d.sendContext.online = () => false;
    expect(joinInto(a, 1).status).toBe("applied");
    await d.settle();
    a.close();
    await d.settle();
    s.browser.join(1, 2);
    const close = d.queue!.viewPage("p");
    await d.settle();
    close();
    const stored = await d.stored();
    expect(paragraphs(stored)).toEqual(["AlphaXYZ", "Omega"]);
    stored.destroy();
    d.kill();
    const again = await s.w.launch({ realQueue: true });
    const b = again.open();
    await again.settle();
    expect(b.text()).toEqual(["AlphaXYZ", "Omega"]);
    again.sendContext.online = online;
    await finish(s, again);
    expect(b.text()).toEqual(["AlphaXYZ", "Omega"]);
    expect(s.shown()).toEqual(["AlphaXYZ", "Omega"]);
  });
});
