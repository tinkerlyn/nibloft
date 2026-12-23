import { describe, expect, test } from "vitest";
import * as Y from "yjs";
import { bindDocument, MoveTracker } from "../src/index";
import { RangeBudget } from "../src/moves";
import { apply, blocks, field, replica } from "./moves-fixture";

/**
 * What the tracker costs on large changes (the README, "Moves and their repair", bounds): the time a document spends
 * applying a change with a tracker, beside the same change applied without one (main's iPad), for changes from the
 * browser and from the iPad. Matching stops once `MAX_WORK` units are compared and keeps what it found, so the time
 * stays bounded whatever the change. The ceilings are generous (a slow shared test machine); `MOVES_BUDGET_REPORT=1`
 * prints the times.
 */

const { env } = (globalThis as typeof globalThis & { process: { env: Record<string, string | undefined> } }).process;
const report = Boolean(env.MOVES_BUDGET_REPORT);
/** Generous ceiling on the tracker's own time for one change, in milliseconds. */
const CEILING_MS = 5_000;

function paragraphs(n: number, prefix: string) {
  return Array.from({ length: n }, (_, i) => {
    const paragraph = new Y.XmlElement("paragraph");
    const text = new Y.XmlText();
    text.insert(0, `${prefix} paragraph ${i} of the text, with a few more words`);
    paragraph.insert(0, [text]);
    return paragraph;
  });
}

function list(n: number, name: string) {
  const node = new Y.XmlElement(name);
  node.insert(
    0,
    Array.from({ length: n }, (_, i) => {
      const item = new Y.XmlElement("listItem");
      const paragraph = new Y.XmlElement("paragraph");
      const text = new Y.XmlText();
      text.insert(0, `Entry item number ${i} with some words`);
      paragraph.insert(0, [text]);
      item.insert(0, [paragraph]);
      return item;
    }),
  );
  return node;
}

function origin(fill: (fragment: Y.XmlFragment) => void) {
  const doc = new Y.Doc();
  doc.clientID = 1;
  fill(doc.getXmlFragment(field));
  return Y.encodeStateAsUpdate(doc);
}

/** Milliseconds to apply `update` on a document like the iPad's, with a tracker and without one. */
function timed(start: Uint8Array, update: Uint8Array) {
  const plain = replica(start, false);
  let at = performance.now();
  Y.applyUpdate(plain, update);
  const without = performance.now() - at;
  const doc = replica(start, false);
  const tracker = new MoveTracker(doc);
  at = performance.now();
  Y.applyUpdate(doc, update);
  const withTracker = performance.now() - at;
  tracker.destroy();
  return { without, withTracker, overhead: Math.max(0, withTracker - without) };
}

function check(label: string, times: ReturnType<typeof timed>, ceiling = CEILING_MS) {
  if (report) console.log(`${label}: ${times.without.toFixed(0)} ms without a tracker, ${times.withTracker.toFixed(0)} ms with one`);
  expect(times.overhead).toBeLessThan(ceiling);
}

describe("a change from the browser, read by the iPad", () => {
  for (const n of [200, 1_000, 5_000]) {
    test(`select all and paste: ${n} paragraphs replaced by ${n} others`, () => {
      const start = origin((fragment) => fragment.insert(0, paragraphs(n, "Old")));
      const web = replica(start);
      const before = Y.encodeStateVector(web);
      web.transact(() => {
        const fragment = web.getXmlFragment(field);
        fragment.delete(0, fragment.length);
        fragment.insert(0, paragraphs(n, "New"));
      });
      check(`browser replaces ${n} paragraphs`, timed(start, Y.encodeStateAsUpdate(web, before)));
    }, 120_000);

    test(`a ${n}-item bullet list made an ordered list (every item copied)`, () => {
      const start = origin((fragment) => fragment.insert(0, [list(n, "bulletList")]));
      const web = replica(start);
      const before = Y.encodeStateVector(web);
      web.transact(() => {
        const fragment = web.getXmlFragment(field);
        fragment.delete(0, 1);
        fragment.insert(0, [list(n, "orderedList")]);
      });
      check(`browser recreates a ${n}-item list`, timed(start, Y.encodeStateAsUpdate(web, before)));
    }, 120_000);
  }

  test("a large paste: 5,000 paragraphs added", () => {
    const start = origin((fragment) => fragment.insert(0, paragraphs(10, "Old")));
    const web = replica(start);
    const before = Y.encodeStateVector(web);
    web.getXmlFragment(field).insert(5, paragraphs(5_000, "Pasted"));
    check("browser pastes 5,000 paragraphs", timed(start, Y.encodeStateAsUpdate(web, before)));
  }, 120_000);

  test("select all and delete: 5,000 paragraphs removed", () => {
    const start = origin((fragment) => fragment.insert(0, paragraphs(5_000, "Old")));
    const web = replica(start);
    const before = Y.encodeStateVector(web);
    web.transact(() => {
      const fragment = web.getXmlFragment(field);
      fragment.delete(0, fragment.length);
      fragment.insert(0, paragraphs(1, "Empty"));
    });
    check("browser deletes 5,000 paragraphs", timed(start, Y.encodeStateAsUpdate(web, before)));
  }, 120_000);
});

describe("a change made on the iPad", () => {
  for (const n of [200, 1_000, 5_000]) {
    test(`select all and paste of ${n} paragraphs over ${n} others`, () => {
      const start = origin((fragment) => fragment.insert(0, paragraphs(n, "Old")));
      const times = { without: 0, withTracker: 0, overhead: 0 };
      for (const tracked of [false, true]) {
        const doc = replica(start, false);
        const tracker = tracked ? new MoveTracker(doc) : undefined;
        const at = performance.now();
        doc.transact(() => {
          const fragment = doc.getXmlFragment(field);
          fragment.delete(0, fragment.length);
          fragment.insert(0, paragraphs(n, "New"));
        });
        const spent = performance.now() - at;
        if (tracked) times.withTracker = spent;
        else times.without = spent;
        tracker?.destroy();
      }
      times.overhead = Math.max(0, times.withTracker - times.without);
      check(`iPad replaces ${n} paragraphs`, times);
    }, 120_000);
  }

  test("Enter in a paragraph of 100,000 characters: the half that moves is matched within the bounds", () => {
    const long = "word ".repeat(20_000);
    const start = origin((fragment) => {
      const paragraph = new Y.XmlElement("paragraph");
      const text = new Y.XmlText();
      text.insert(0, long);
      paragraph.insert(0, [text]);
      fragment.insert(0, [paragraph]);
    });
    const times = { without: 0, withTracker: 0, overhead: 0 };
    for (const tracked of [false, true]) {
      const doc = replica(start, false);
      const tracker = tracked ? new MoveTracker(doc) : undefined;
      const model = bindDocument(doc.getXmlFragment(field));
      const at = performance.now();
      expect(apply(model, { type: "splitBlock", block: model.project().blocks[0]!.ref, offset: 30_000 })).toMatchObject({ ok: true });
      const spent = performance.now() - at;
      if (tracked) {
        times.withTracker = spent;
        // The move was found: the iPad asks for a read before it sends it.
        expect(tracker!.unsettled()).toBe(true);
      } else times.without = spent;
      tracker?.destroy();
    }
    times.overhead = Math.max(0, times.withTracker - times.without);
    check("iPad splits a 100,000-character paragraph", times);
  }, 120_000);
});

describe("a read that settles the iPad's copy of text the browser moved into a paragraph the iPad removed", () => {
  // The settle compares the copy with the text hidden on the iPad (`hiddenCopies`): units times units, by diagonals
  // up to `MAX_WORK`, by character past it.
  for (const n of [1_500, 20_000]) {
    test(`${n.toLocaleString("en")} characters moved by both: compared ${n * n > 4_000_000 ? "by character, past the bound" : "in full"}`, () => {
      const paragraph = (value: string) => {
        const node = new Y.XmlElement("paragraph");
        const text = new Y.XmlText();
        text.insert(0, value);
        node.insert(0, [text]);
        return node;
      };
      const long = "word ".repeat(n / 5);
      const start = origin((fragment) => fragment.insert(0, [paragraph("Alpha"), paragraph("Empty"), paragraph(long)]));
      const server = replica(start);
      const web = replica(start);
      // The browser joins the long paragraph into the one the iPad deletes.
      const before = Y.encodeStateVector(web);
      web.transact(() => {
        const fragment = web.getXmlFragment(field);
        const left = (fragment.get(1) as Y.XmlElement).get(0) as Y.XmlText;
        left.insert(left.length, long);
        fragment.delete(2, 1);
      });
      Y.applyUpdate(server, Y.encodeStateAsUpdate(web, before));
      const update = Y.encodeStateAsUpdate(server, Y.encodeStateVector(replica(start)));
      const times = { without: 0, withTracker: 0, overhead: 0 };
      for (const tracked of [false, true]) {
        const doc = replica(start, false);
        const tracker = tracked ? new MoveTracker(doc) : undefined;
        tracker?.serverHolds(Y.snapshot(replica(start)).sv);
        const model = bindDocument(doc.getXmlFragment(field));
        expect(apply(model, { type: "deleteBlock", block: model.project().blocks[1]!.ref })).toMatchObject({ ok: true });
        expect(apply(model, { type: "joinBlocks", block: model.project().blocks[0]!.ref, next: model.project().blocks[1]!.ref })).toMatchObject({ ok: true });
        const at = performance.now();
        Y.applyUpdate(doc, update);
        tracker?.repair(Y.snapshot(server));
        const spent = performance.now() - at;
        if (tracked) {
          times.withTracker = spent;
          // Nothing shows the browser's copy on the iPad: the iPad's stays.
          expect(blocks(doc)).toEqual([`Alpha${long}`]);
        } else times.without = spent;
        tracker?.destroy();
      }
      times.overhead = Math.max(0, times.withTracker - times.without);
      check(`iPad settles against ${n} hidden characters`, times);
    }, 120_000);
  }
});

describe("a read that brings collected text, with a long paragraph both devices moved (20,000 characters)", () => {
  // The settle looks for the paragraph in what the browser wrote (`seenUnits`), through an index of its 8-character
  // stretches: pairs of characters would be 400 million, and stop a hundredth of the way. Then it deletes the copy, by
  // the run: by the character that alone took 2 to 4 seconds. Measured at 30 to 60 ms.
  const ceiling = 2_000;
  const size = 20_000;
  const words =
    "the of and to in is you that it he was for on are as with his they at be this have from or one had by word but not what all were we when your can said there use an each which she do how their if will up other about out many then them these so some her would make like him into time has look two more write go see number no way could people my than first water been call who oil its now find long down day did get come made may part".split(
      " ",
    );
  let state = 7;
  const next = () => (state = (state * 48_271) % 2_147_483_647);
  let varied = "";
  while (varied.length < size) varied += `${words[next() % words.length]} `;
  varied = varied.slice(0, size);
  // Its short stretches repeat in every line, its longer ones hold the line's number.
  const lines = Array.from({ length: size / 40 }, (_, i) => `| row number ${String(i).padStart(5, "0")} | done | nothing`.padEnd(40)).join("");

  const cases = [
    { name: "prose, as a short paragraph does", text: varied, typed: undefined, settles: true },
    { name: "prose the browser typed into after its join", text: varied, typed: 9_000, settles: true },
    { name: "lines that differ in a number, typed into", text: lines, typed: 9_000, settles: true },
    { name: "one word over and over", text: "word ".repeat(size / 5), typed: undefined, settles: true },
    // Every stretch is like every other: the search's work runs out, and what it found by then counts.
    { name: "one letter 80,000 times, typed into", text: "a".repeat(80_000), typed: 9_000, settles: false },
  ];
  for (const { name, text: long, typed, settles } of cases) {
    test(`${name}: ${settles ? "the iPad's copy settles" : "the search stops at its bound, and what it found by then settles"}`, () => {
      const paragraph = (value: string) => {
        const node = new Y.XmlElement("paragraph");
        const text = new Y.XmlText();
        text.insert(0, value);
        node.insert(0, [text]);
        return node;
      };
      const start = origin((fragment) => fragment.insert(0, [paragraph("Alpha"), paragraph("ab"), paragraph(long), paragraph("Omega")]));
      const server = replica(start);
      const web = replica(start);
      web.transact(() => {
        const fragment = web.getXmlFragment(field);
        const target = (fragment.get(1) as Y.XmlElement).get(0) as Y.XmlText;
        target.insert(target.length, long);
        fragment.delete(2, 1);
      });
      if (typed !== undefined) ((web.getXmlFragment(field).get(1) as Y.XmlElement).get(0) as Y.XmlText).insert(typed, " typed meanwhile ");
      ((web.getXmlFragment(field).get(2) as Y.XmlElement).get(0) as Y.XmlText).insert(5, " tmp");
      web.getXmlFragment(field).delete(2, 1);
      const shown = blocks(web);
      Y.applyUpdate(server, Y.encodeStateAsUpdate(web, Y.encodeStateVector(server)));
      const update = Y.encodeStateAsUpdate(server, Y.encodeStateVector(replica(start)));
      const times = { without: 0, withTracker: 0, overhead: 0 };
      for (const tracked of [false, true]) {
        const doc = replica(start, false);
        const tracker = tracked ? new MoveTracker(doc) : undefined;
        const before = Y.snapshot(replica(start));
        tracker?.serverHolds(before.sv, before.ds);
        const model = bindDocument(doc.getXmlFragment(field));
        expect(apply(model, { type: "joinBlocks", block: model.project().blocks[1]!.ref, next: model.project().blocks[2]!.ref })).toMatchObject({ ok: true });
        const at = performance.now();
        Y.applyUpdate(doc, update);
        tracker?.repair(Y.snapshot(server));
        const spent = performance.now() - at;
        if (!tracked) times.without = spent;
        else {
          times.withTracker = spent;
          if (settles) expect(blocks(doc)).toEqual(shown);
          else {
            // Nothing the browser shows goes, and what the search had found when its work ran out is gone.
            const left = blocks(doc)[1]!.length - shown[1]!.length;
            if (report) console.log(`${name}: ${left} characters stay`);
            expect(left).toBeGreaterThan(0);
            expect(left).toBeLessThan(long.length);
          }
        }
        tracker?.destroy();
      }
      times.overhead = Math.max(0, times.withTracker - times.without);
      check(`iPad looks for ${long.length} moved characters, ${name}`, times, ceiling);
    }, 120_000);
  }
});

describe("what the tracker keeps on a long session", () => {
  /** Paragraphs of `lengths` characters, each joined into the short one before it: one move of that many pairs each. */
  function joins(lengths: readonly number[]) {
    const values = lengths.flatMap((length, k) => [String.fromCharCode(65 + 2 * k), String.fromCharCode(98 + 2 * k).repeat(length)]);
    const start = origin((fragment) => {
      fragment.insert(
        0,
        values.map((value) => {
          const paragraph = new Y.XmlElement("paragraph");
          const text = new Y.XmlText();
          text.insert(0, value);
          paragraph.insert(0, [text]);
          return paragraph;
        }),
      );
    });
    const server = replica(start);
    const web = replica(start);
    const doc = replica(start, false);
    const tracker = new MoveTracker(doc);
    tracker.serverHolds(Y.snapshot(server).sv);
    const model = bindDocument(doc.getXmlFragment(field));
    const copies: Y.ID[] = [];
    for (const block of lengths.keys()) {
      const blocksNow = model.project().blocks;
      const before = Y.getState(doc.store, doc.clientID);
      expect(apply(model, { type: "joinBlocks", block: blocksNow[block]!.ref, next: blocksNow[block + 1]!.ref })).toMatchObject({ ok: true });
      copies.push(Y.createID(doc.clientID, before));
    }
    return { server, web, doc, tracker, copies };
  }

  /** Three paragraphs of 40,000 characters: three moves of 40,000 pairs. */
  const threeJoins = () => joins([40_000, 40_000, 40_000]);

  test("own moves of 100,000 pairs exactly are all kept", () => {
    const { tracker, copies } = joins([50_000, 50_000]);
    expect(tracker.copiedFrom(copies[0]!)).toBeDefined();
    expect(tracker.copiedFrom(copies[1]!)).toBeDefined();
    tracker.destroy();
  }, 120_000);

  test("own moves past 100,000 pairs: the oldest is forgotten whole, the newest kept", () => {
    const { tracker, copies } = threeJoins();
    // Each copy's first unit came from the first unit of its paragraph; the first move's is no longer known.
    expect(tracker.copiedFrom(copies[0]!)).toBeUndefined();
    expect(tracker.copiedFrom(copies[1]!)).toBeDefined();
    expect(tracker.copiedFrom(copies[2]!)).toBeDefined();
    tracker.destroy();
  }, 120_000);

  test("a forgotten move settles nothing: the browser deletes its source and the iPad's copy stays, as on main; a kept one settles", () => {
    const { server, web, doc, tracker } = threeJoins();
    web.transact(() => {
      const fragment = web.getXmlFragment(field);
      fragment.delete(5, 1);
      fragment.delete(1, 1);
    });
    Y.applyUpdate(server, Y.encodeStateAsUpdate(web, Y.encodeStateVector(server)));
    tracker.serverHolds(Y.snapshot(server).sv);
    Y.applyUpdate(doc, Y.encodeStateAsUpdate(server, Y.encodeStateVector(doc)));
    expect(tracker.repair(Y.snapshot(server))).toBe(true);
    const shown = blocks(doc).map((text) => `${text.slice(0, 3)}…${text.length}`);
    expect(shown).toEqual(["Abb…40001", "Cdd…40001", "E…1"]);
    tracker.destroy();
  }, 120_000);
});

describe("RangeBudget, the set of another replica's copies", () => {
  test("past its limit the oldest ranges are forgotten first", () => {
    const set = new RangeBudget(3);
    for (let k = 0; k < 5; k++) set.add(7, k * 10, 2);
    expect(set.size).toBe(3);
    expect([0, 10, 20, 30, 40].map((clock) => set.has(Y.createID(7, clock)))).toEqual([false, false, true, true, true]);
    expect(set.has(Y.createID(7, 41))).toBe(true);
    expect(set.has(Y.createID(7, 42))).toBe(false);
  });

  test("a range right after the last one extends it", () => {
    const set = new RangeBudget(2);
    for (let k = 0; k < 1_000; k++) set.add(7, k, 1);
    expect(set.size).toBe(1);
    expect(set.has(Y.createID(7, 0))).toBe(true);
    expect(set.has(Y.createID(7, 999))).toBe(true);
  });

  test("lookups stay right across clients, out of order and after the forgotten ones are let go", () => {
    const set = new RangeBudget(100);
    for (let k = 0; k < 10_000; k++) set.add(k % 3, 100_000 - k * 5, 1);
    expect(set.size).toBe(100);
    for (let k = 0; k < 10_000; k++) expect(set.has(Y.createID(k % 3, 100_000 - k * 5))).toBe(k >= 9_900);
  });
});
