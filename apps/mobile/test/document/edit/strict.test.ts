import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import fixtures from "../../../../../packages/document-model/test/fixtures/strict-updates.json";
import { mayMove, openInOrder, type StoredRow } from "../../../src/document/edit/moves";
import { hiddenContent, namingGuard, namingUpdate, planNames, type BatchRow, type HiddenReason, type StrictRange } from "../../../src/document/edit/strict";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";

/**
 * The iPad's copy of the server's strict check (strict.ts, `hiddenContent`) and the naming plan after a refusal
 * (`planNames`): the verdicts the server's own tests give for the shared fixtures (apps/server/test/mobile-documents-
 * strict.test.ts), and one test per rule of the naming table (the README, "Sending and refusals").
 */

type Fixture = { seed: string; browser: string; device: string[]; repair?: string[]; names?: string; namesText?: string; namesNodes?: string };
const cases = fixtures as Record<string, Fixture>;
const bytes = (text: string) => Uint8Array.from(Buffer.from(text, "base64"));
const IPAD = 900;

/** The server's state after the browser's edit, stored with or without collection. */
function serverState(fixture: Fixture, gc: boolean) {
  const doc = new Y.Doc({ gc });
  Y.applyUpdate(doc, bytes(fixture.seed));
  Y.applyUpdate(doc, bytes(fixture.browser));
  const state = Y.encodeStateAsUpdate(doc);
  doc.destroy();
  return state;
}

/** The server's verdicts (apps/server/test/mobile-documents-strict.test.ts, `outcomes`): a reason for the first device row, or taken. */
const outcomes: Record<string, { device: HiddenReason | "taken"; repaired?: HiddenReason | "taken"; named?: [number, number] }> = {
  joinedAway: { device: "arrives_deleted", repaired: "taken" },
  joinOverTyping: { device: "deletes_unnamed", repaired: "taken" },
  joinedInto: { device: "taken" },
  enterMiddle: { device: "taken" },
  enterStart: { device: "taken" },
  wordRewritten: { device: "taken" },
  paragraphReplaced: { device: "taken" },
  listEnter: { device: "taken" },
  concurrentTyping: { device: "taken" },
  concurrentDeletes: { device: "taken" },
  attributes: { device: "taken" },
  blockType: { device: "taken" },
  boldInJoined: { device: "taken" },
  boldJoinedAway: { device: "taken" },
  hardBreakJoinedAway: { device: "arrives_deleted", repaired: "arrives_deleted", named: [0, 0] },
  listItemDeletedList: { device: "arrives_deleted", repaired: "arrives_deleted", named: [0, 1] },
  mergedTextNode: { device: "arrives_deleted", repaired: "taken" },
};

const verdict = (base: Uint8Array, updates: Uint8Array[]) => {
  const { refusal } = hiddenContent(base, updates);
  return refusal ? { index: refusal.index, reason: refusal.reason } : "taken";
};

describe("hiddenContent gives the server's verdicts on the shared fixtures", () => {
  it("lists every fixture the server's tests list", () => {
    expect(Object.keys(outcomes).sort()).toEqual(Object.keys(cases).sort());
  });

  for (const gc of [true, false]) {
    for (const [name, expected] of Object.entries(outcomes)) {
      it(`${name} on a ${gc ? "collected" : "uncollected"} stored body`, () => {
        const fixture = cases[name]!;
        const base = serverState(fixture, gc);
        const device = fixture.device.map(bytes);
        const repair = (fixture.repair ?? []).map(bytes);
        const want = (value: HiddenReason | "taken", index = 0) => (value === "taken" ? "taken" : { index, reason: value });
        expect(verdict(base, device)).toEqual(want(expected.device));
        if (expected.repaired) expect(verdict(base, [...device, ...repair])).toEqual(want(expected.repaired));
        if (expected.named) {
          const [textOnly, nodesOnly] = expected.named;
          expect(verdict(base, [...device, ...repair, bytes(fixture.namesText!)])).toEqual({ index: textOnly, reason: "arrives_deleted" });
          expect(verdict(base, [...device, ...repair, bytes(fixture.namesNodes!)])).toEqual({ index: nodesOnly, reason: "arrives_deleted" });
          expect(verdict(base, [...device, ...repair, bytes(fixture.names!)])).toBe("taken");
        }
      });
    }
  }

  it("reports a batch that leaves something pending, as the server refuses it for missing dependencies first", () => {
    const fixture = cases.joinedAway!;
    const check = hiddenContent(bytes(fixture.seed), [bytes(fixture.repair![0]!)]);
    expect(check.pending).toBe(true);
    expect(check.refusal).toBeUndefined();
  });

  it("encodes a naming row the server decodes as a delete set and nothing else", () => {
    const ranges: StrictRange[] = [
      { client: IPAD, clock: 0, len: 3 },
      { client: IPAD, clock: 5, len: 1 },
      { client: 70_000, clock: 200, len: 130 },
    ];
    const { structs, ds } = Y.decodeUpdate(namingUpdate(ranges));
    expect(structs).toEqual([]);
    expect([...ds.clients].map(([client, list]) => [client, list.map(({ clock, len }) => [clock, len])])).toEqual([
      [IPAD, [[0, 3], [5, 1]]],
      [70_000, [[200, 130]]],
    ]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------

type Step = { bytes: Uint8Array; typed?: string; own?: boolean; remote?: boolean };

/**
 * The page as the sender's round builds it (`openInOrder`): seed as the body, the iPad's rows, then the read as a remote
 * row. `copiedFrom` stands in for the tracker's, for copies no edit here makes.
 */
function plan(seed: Uint8Array, steps: Step[], server: Uint8Array, batch?: number[], copiedFrom?: (id: Y.ID) => Y.ID | undefined) {
  const stored: StoredRow[] = [];
  steps.forEach((step, sequence) => stored.push({ bytes: step.bytes, acknowledged: step.remote ? 1 : 0, sequence, origin: step.remote ? "remote" : "local", server: step.own === false }));
  stored.push({ bytes: server, acknowledged: 1, sequence: stored.length, origin: "remote", server: false });
  const { doc, tracker, broken } = openInOrder(seed, stored);
  expect(broken).toBe(false);
  const rows: BatchRow[] = steps
    .map((step, index) => ({ step, index }))
    .filter(({ step, index }) => !step.remote && (!batch || batch.includes(index)))
    .map(({ step, index }) => ({ operationId: `row-${index}`, bytes: step.bytes, typed: step.typed ?? "", own: step.own !== false }));
  try {
    return planNames({ server, rows, doc, copiedFrom: copiedFrom ?? ((id) => tracker.copiedFrom(id)) });
  } finally {
    tracker.destroy();
    doc.destroy();
  }
}

/** The units a list of ranges covers, for comparing delete sets however they split their ranges. */
const unitsOf = (ranges: readonly StrictRange[]) => ranges.flatMap(({ client, clock, len }) => Array.from({ length: len }, (_, k) => `${client}:${clock + k}`)).sort();
const dsRanges = (update: Uint8Array) => [...Y.decodeUpdate(update).ds.clients].flatMap(([client, list]) => list.map(({ clock, len }) => ({ client, clock, len })));
/** The paragraphs a reader sees after the batch (and the naming row) on the server's state. */
function after(server: Uint8Array, updates: Uint8Array[]) {
  const doc = new Y.Doc();
  Y.applyUpdate(doc, server);
  for (const update of updates) Y.applyUpdate(doc, update);
  const out: string[] = [];
  const visit = (node: Y.XmlElement | Y.XmlFragment) => {
    const children = node.toArray();
    if (node instanceof Y.XmlElement && (!children.length || children.some((child) => child instanceof Y.XmlText)))
      out.push(children.map((child) => (child instanceof Y.XmlText ? child.toString() : "")).join(""));
    else for (const child of children) if (child instanceof Y.XmlElement) visit(child);
  };
  visit(doc.getXmlFragment(DOCUMENT_FIELD));
  doc.destroy();
  return out;
}

describe("planNames on the shared fixtures", () => {
  for (const name of ["joinedAway", "joinOverTyping", "mergedTextNode"]) {
    it(`${name}: the tracker's repair names everything, nothing more is named`, () => {
      const fixture = cases[name]!;
      const server = serverState(fixture, true);
      const result = plan(bytes(fixture.seed), [...fixture.device.map((text) => ({ bytes: bytes(text), typed: " ipad" })), ...fixture.repair!.map((text) => ({ bytes: bytes(text) }))], server);
      expect(result).toMatchObject({ named: [], recovered: "", unaccounted: [], taken: true });
      expect(result.names).toBeUndefined();
    });
  }

  it("joinedAway without the tracker's repair: the typing that arrives deleted becomes recovery text and is named", () => {
    const fixture = cases.joinedAway!;
    const server = serverState(fixture, true);
    const result = plan(bytes(fixture.seed), [{ bytes: bytes(fixture.device[0]!), typed: " ipad" }], server);
    expect(result).toMatchObject({ recovered: " ipad", unaccounted: [], taken: true });
    expect(result.typed.get("row-0")).toBe("");
    expect(after(server, [bytes(fixture.device[0]!), result.names!])).toEqual(["Alpha lineBeta line"]);
  });

  it("decided: a hard break the iPad added in a paragraph someone joined away is named and lost, with the copy the break made", () => {
    const fixture = cases.hardBreakJoinedAway!;
    const server = serverState(fixture, true);
    const result = plan(bytes(fixture.seed), [{ bytes: bytes(fixture.device[0]!), typed: "" }], server);
    // The break node, its new text node and " line" moved after the break, whose source the browser had moved away.
    expect(result).toMatchObject({ recovered: "", unaccounted: [], taken: true });
    expect(unitsOf(result.named)).toEqual(unitsOf(dsRanges(bytes(fixture.names!))));
    expect(after(server, [bytes(fixture.device[0]!), result.names!])).toEqual(["Alpha lineBeta line"]);
  });

  it("listItemDeletedList: the item typed into a deleted list becomes recovery text; the item, its paragraph and text node are named", () => {
    const fixture = cases.listItemDeletedList!;
    const server = serverState(fixture, true);
    const steps = [
      { bytes: bytes(fixture.device[0]!), typed: "\n" },
      { bytes: bytes(fixture.device[1]!), typed: "three" },
    ];
    const result = plan(bytes(fixture.seed), steps, server);
    expect(result).toMatchObject({ recovered: "three", unaccounted: [], taken: true });
    expect(result.typed).toEqual(new Map([["row-1", ""]]));
    expect(unitsOf(result.named)).toEqual(unitsOf(dsRanges(bytes(fixture.names!))));
    expect(after(server, [...steps.map((step) => step.bytes), result.names!])).toEqual(["Intro"]);
  });
});

// ---------------------------------------------------------------------------------------------------------------------

/** A seed of paragraphs by client 1, and replicas that edit it: the iPad (900, keeping deleted content) and a browser (2). */
function scene(...texts: string[]) {
  const seedDoc = new Y.Doc();
  seedDoc.clientID = 1;
  const fragment = seedDoc.getXmlFragment(DOCUMENT_FIELD);
  fragment.insert(
    0,
    texts.map((text) => {
      const paragraph = new Y.XmlElement("paragraph");
      paragraph.insert(0, [new Y.XmlText(text)]);
      return paragraph;
    }),
  );
  const seed = Y.encodeStateAsUpdate(seedDoc);
  seedDoc.destroy();
  const replica = (client: number, gc: boolean) => {
    const doc = new Y.Doc({ gc });
    doc.clientID = client;
    Y.applyUpdate(doc, seed);
    /** One transaction, and the update it wrote. */
    const edit = (change: (fragment: Y.XmlFragment) => void) => {
      const updates: Uint8Array[] = [];
      const listener = (update: Uint8Array) => updates.push(update);
      doc.on("update", listener);
      try {
        doc.transact(() => change(doc.getXmlFragment(DOCUMENT_FIELD)));
        return Y.mergeUpdates(updates);
      } finally {
        doc.off("update", listener);
      }
    };
    return { doc, edit };
  };
  return { seed, ipad: replica(IPAD, false), browser: replica(2, true) };
}
const paragraph = (fragment: Y.XmlFragment, index: number) => fragment.get(index) as Y.XmlElement;
const textAt = (fragment: Y.XmlFragment, index: number, node = 0) => paragraph(fragment, index).get(node) as Y.XmlText;
const stateOf = (doc: Y.Doc) => Y.encodeStateAsUpdate(doc);

describe("the naming table, one rule at a time", () => {
  it("another person's typing in a paragraph the iPad deletes is never named here: unaccounted, the batch stays refused", () => {
    const { seed, ipad, browser } = scene("Alpha", "Beta");
    const typed = browser.edit((f) => textAt(f, 1).insert(4, " web"));
    const remove = ipad.edit((f) => f.delete(1, 1));
    const result = plan(seed, [{ bytes: remove }], stateOf(browser.doc));
    expect(typed.length).toBeGreaterThan(0);
    expect(result.taken).toBe(false);
    expect(result.named).toEqual([]);
    expect(result.unaccounted.map(({ why }) => why)).toEqual(["deletes"]);
  });

  it("own typing into a paragraph someone deleted is found in the row's typed text: recovery text, then named", () => {
    const { seed, ipad, browser } = scene("Alpha", "Beta");
    browser.edit((f) => f.delete(1, 1));
    const typing = ipad.edit((f) => textAt(f, 1).insert(4, " more"));
    const result = plan(seed, [{ bytes: typing, typed: " more" }], stateOf(browser.doc));
    expect(result).toMatchObject({ recovered: " more", unaccounted: [], taken: true });
    expect(result.named).toEqual([{ client: IPAD, clock: 0, len: 5 }]);
  });

  it("own typing that is not in the row's typed text is not named: an undo's rewrite or a copy the tracker did not infer", () => {
    const { seed, ipad, browser } = scene("Alpha", "Beta");
    browser.edit((f) => f.delete(1, 1));
    const typing = ipad.edit((f) => textAt(f, 1).insert(4, " more"));
    const result = plan(seed, [{ bytes: typing, typed: "" }], stateOf(browser.doc));
    expect(result.taken).toBe(false);
    expect(result.unaccounted.map(({ why }) => why)).toEqual(["not-typed"]);
    expect(result.recovered).toBe("");
  });

  it("an own copy whose source the batch deletes while the server still had it is not named: the text would be nowhere", () => {
    // The iPad joins "Beta" into "Alpha" while the browser deletes "Alpha": the copy lands in a deleted paragraph and
    // the join deletes the only other copy.
    const { seed, ipad, browser } = scene("Alpha", "Beta", "Gamma");
    browser.edit((f) => f.delete(0, 1));
    const join = ipad.edit((f) => {
      textAt(f, 0).insert(5, textAt(f, 1).toString());
      f.delete(1, 1);
    });
    const result = plan(seed, [{ bytes: join, typed: "" }], stateOf(browser.doc));
    expect(result.taken).toBe(false);
    expect(result.named).toEqual([]);
    expect(result.unaccounted.map(({ why }) => why)).toContain("copy-of-live");
  });

  it("an own copy whose source the server had deleted before the batch is named: delete or the other copy wins", () => {
    // The browser joins "Beta" into "Alpha", so its copy shows the text, and deletes "Gamma". The iPad meanwhile moves
    // "Beta" to the end of "Gamma": its copy lands in a deleted paragraph, and the server had deleted the source.
    const { seed, ipad, browser } = scene("Alpha", "Beta", "Gamma");
    browser.edit((f) => {
      textAt(f, 0).insert(5, textAt(f, 1).toString());
      f.delete(1, 2);
    });
    const join = ipad.edit((f) => {
      textAt(f, 2).insert(5, textAt(f, 1).toString());
      f.delete(1, 1);
    });
    const result = plan(seed, [{ bytes: join, typed: "" }], stateOf(browser.doc));
    expect(result).toMatchObject({ unaccounted: [], taken: true, recovered: "" });
    expect(after(stateOf(browser.doc), [join, result.names!])).toEqual(["AlphaBeta"]);
  });

  it("a copy of a copy is decided by the first unit the server had", () => {
    // Two joins on the iPad: "Gamma" into "Beta", then "BetaGamma" into "Alpha". The browser deleted "Alpha", so the
    // final copies arrive deleted; their chain ends at the server's "Beta" and "Gamma", which the batch deletes.
    const { seed, ipad, browser } = scene("Alpha", "Beta", "Gamma");
    browser.edit((f) => f.delete(0, 1));
    const first = ipad.edit((f) => {
      textAt(f, 1).insert(4, textAt(f, 2).toString());
      f.delete(2, 1);
    });
    const second = ipad.edit((f) => {
      textAt(f, 0).insert(5, textAt(f, 1).toString());
      f.delete(1, 1);
    });
    const result = plan(seed, [{ bytes: first }, { bytes: second }], stateOf(browser.doc));
    expect(result.taken).toBe(false);
    expect(new Set(result.unaccounted.map(({ why }) => why))).toEqual(new Set(["copy-of-live"]));
  });

  it("an own node is named once everything in it is; with typing nothing accounts for, it is not", () => {
    const fixture = cases.listItemDeletedList!;
    const server = serverState(fixture, true);
    const steps = [
      { bytes: bytes(fixture.device[0]!), typed: "\n" },
      { bytes: bytes(fixture.device[1]!), typed: "" },
    ];
    const result = plan(bytes(fixture.seed), steps, server);
    expect(result.taken).toBe(false);
    expect(new Set(result.unaccounted.map(({ why }) => why))).toEqual(new Set(["node", "not-typed"]));
    expect(result.named).toEqual([]);
  });

  it("units a row of server state carries are never named here, the iPad's own client included", () => {
    const { seed, ipad, browser } = scene("Alpha", "Beta");
    browser.edit((f) => f.delete(1, 1));
    const typing = ipad.edit((f) => textAt(f, 0).insert(5, "x"));
    const lost = ipad.edit((f) => textAt(f, 1).insert(4, " lost"));
    const result = plan(seed, [{ bytes: typing, typed: "x" }, { bytes: lost, typed: " lost", own: false }], stateOf(browser.doc));
    expect(result.taken).toBe(false);
    expect(result.unaccounted.map(({ why }) => why)).toEqual(["server-row"]);
  });
});

describe("typing moved to the recovery text holds each character once", () => {
  it("the same word typed into a live and a dead place in one row: one copy moves, the other stays typed", () => {
    const { seed, ipad, browser } = scene("Alpha", "Beta");
    browser.edit((f) => f.delete(1, 1));
    const typing = ipad.edit((f) => {
      textAt(f, 0).insert(5, "cat");
      textAt(f, 1).insert(4, "cat");
    });
    const result = plan(seed, [{ bytes: typing, typed: "catcat" }], stateOf(browser.doc));
    expect(result).toMatchObject({ recovered: "cat", taken: true });
    expect(result.typed.get("row-0")).toBe("cat");
    expect(after(stateOf(browser.doc), [typing, result.names!])).toEqual(["Alphacat"]);
  });

  it("the same word typed first into the live place, with more after it: the later one moves", () => {
    const { seed, ipad, browser } = scene("Alpha", "Beta");
    browser.edit((f) => f.delete(1, 1));
    const updates = [ipad.edit((f) => textAt(f, 0).insert(5, " one more")), ipad.edit((f) => textAt(f, 1).insert(4, " one"))];
    const result = plan(seed, [{ bytes: Y.mergeUpdates(updates), typed: " one more one" }], stateOf(browser.doc));
    expect(result).toMatchObject({ recovered: " one", unaccounted: [], taken: true });
    expect(result.typed.get("row-0")).toBe(" one more");
  });

  it("text typed by two rows side by side is one piece, each row giving its part", () => {
    const { seed, ipad, browser } = scene("Alpha", "Beta");
    browser.edit((f) => f.delete(1, 1));
    const one = ipad.edit((f) => textAt(f, 1).insert(4, "hel"));
    const two = ipad.edit((f) => textAt(f, 1).insert(7, "lo"));
    const result = plan(seed, [{ bytes: one, typed: "hel" }, { bytes: two, typed: "lo" }], stateOf(browser.doc));
    expect(result).toMatchObject({ recovered: "hello", taken: true });
    expect(result.typed).toEqual(new Map([["row-0", ""], ["row-1", ""]]));
  });

  it("characters outside the basic plane and composed ones count in UTF-16 units, as Yjs counts them", () => {
    const { seed, ipad, browser } = scene("Alpha", "Beta");
    browser.edit((f) => f.delete(1, 1));
    const text = "a😀e\u0301 Ǆ👩‍💻";
    const typing = ipad.edit((f) => textAt(f, 1).insert(4, text));
    const result = plan(seed, [{ bytes: typing, typed: `x${text}y` }], stateOf(browser.doc));
    expect(result).toMatchObject({ recovered: text, taken: true });
    expect(result.typed.get("row-0")).toBe("xy");
    expect(result.named).toEqual([{ client: IPAD, clock: 0, len: text.length }]);
  });

  it("two places in one paragraph with live text between are two lines of recovery text", () => {
    const { seed, ipad, browser } = scene("Alpha", "Beta");
    browser.edit((f) => f.delete(1, 1));
    const typing = ipad.edit((f) => {
      textAt(f, 1).insert(4, "Z");
      textAt(f, 1).insert(0, "A");
    });
    const result = plan(seed, [{ bytes: typing, typed: "ZA" }], stateOf(browser.doc));
    expect(result).toMatchObject({ recovered: "A\nZ", taken: true });
    expect(result.typed.get("row-0")).toBe("");
  });
});

/** Edits of one unsent row, as the journal merges them: text typed at an offset of a paragraph, or a stretch deleted. */
type Typing = [index: number, at: number, text: string] | [index: number, at: number, remove: number];
function rowOf(ipad: ReturnType<typeof scene>["ipad"], edits: readonly Typing[]) {
  const updates = edits.map(([index, at, value]) => ipad.edit((f) => (typeof value === "string" ? textAt(f, index).insert(at, value) : textAt(f, index).delete(at, value))));
  return { bytes: Y.mergeUpdates(updates), typed: edits.map(([, , value]) => (typeof value === "string" ? value : "")).join("") };
}

/** Enter before `tail`, the end of the paragraph at `index`: it is deleted and written into a new paragraph after it. */
const enter = (ipad: ReturnType<typeof scene>["ipad"], index: number, tail: string) =>
  ipad.edit((f) => {
    const kept = textAt(f, index);
    kept.delete(kept.length - tail.length, tail.length);
    const next = new Y.XmlElement("paragraph");
    next.insert(0, [new Y.XmlText(tail)]);
    f.insert(index + 1, [next]);
  });

describe("typing out of order at one place, in a paragraph someone deleted: once in the recovery text, as the page showed it", () => {
  /** What the iPad typed into "Beta" (4 characters), which the browser deletes: the recovery text and the typed text left. */
  const cases: [name: string, edits: Typing[], recovered: string, left: string][] = [
    ["a word before an earlier one", [[1, 4, " one"], [1, 4, " two"]], " two one", ""],
    ["a word inside an earlier one", [[1, 4, "onetwo"], [1, 7, " and "]], "one and two", ""],
    ["three pieces in mixed order", [[1, 4, " one"], [1, 4, " two"], [1, 8, " three"]], " two three one", ""],
    ["a letter corrected between the pieces", [[1, 4, " onze"], [1, 7, 1], [1, 4, " two"]], " two one", "z"],
    ["a letter corrected inside the later piece", [[1, 4, " one"], [1, 4, " tzwo"], [1, 6, 1]], " two one", "z"],
    ["the same character over and over", [[1, 4, "aa"], [1, 4, "a"]], "aaa", ""],
    ["pieces that hold each other's characters", [[1, 4, "aab"], [1, 4, "ab"], [1, 5, "ba"]], "ababaab", ""],
    ["characters outside the basic plane", [[1, 4, "😀e\u0301"], [1, 4, "👩‍💻 "], [1, 9, "😀"]], "👩‍💻😀 😀e\u0301", ""],
    ["in order, with typing in a paragraph that stays between", [[1, 4, "one"], [0, 5, " live"], [1, 7, "two"]], "onetwo", " live"],
    ["before an earlier word, with the same word typed into a paragraph that stays", [[0, 5, "one"], [1, 4, "one"], [1, 4, "two"]], "twoone", "one"],
  ];
  for (const [name, edits, recovered, left] of cases) {
    it(name, () => {
      const { seed, ipad, browser } = scene("Alpha", "Beta");
      browser.edit((f) => f.delete(1, 1));
      const row = rowOf(ipad, edits);
      const shown = (index: number) => textAt(ipad.doc.getXmlFragment(DOCUMENT_FIELD), index).toString();
      expect(shown(1)).toBe(`Beta${recovered}`);
      const result = plan(seed, [row], stateOf(browser.doc));
      expect(result).toMatchObject({ recovered, unaccounted: [], taken: true });
      expect(result.typed.get("row-0")).toBe(left);
      expect(after(stateOf(browser.doc), [row.bytes, result.names!])).toEqual([shown(0)]);
    });
  }

  it("spread over two rows, one typed inside and before the other: each row gives its own characters", () => {
    const { seed, ipad, browser } = scene("Alpha", "Beta");
    browser.edit((f) => f.delete(1, 1));
    const first = rowOf(ipad, [[1, 4, " one"], [1, 4, " two"]]);
    const second = rowOf(ipad, [[1, 6, "XX"], [1, 4, "Y"], [0, 5, "live"]]);
    const result = plan(seed, [first, second], stateOf(browser.doc));
    expect(result).toMatchObject({ recovered: "Y tXXwo one", unaccounted: [], taken: true });
    expect(result.typed).toEqual(new Map([["row-0", ""], ["row-1", "live"]]));
  });

  it("in two places of one row that share a letter: neither takes the other's", () => {
    // "b" in "Beta", then "a" and "cb" before it in "Gamma". Found one after the other, the first "b" would take the "b"
    // of "cb", and "cba" would not be found.
    const { seed, ipad, browser } = scene("Alpha", "Beta", "Gamma");
    browser.edit((f) => f.delete(1, 2));
    const row = rowOf(ipad, [[1, 4, "b"], [2, 5, "a"], [2, 5, "cb"]]);
    const result = plan(seed, [row], stateOf(browser.doc));
    expect(result).toMatchObject({ recovered: "b\ncba", unaccounted: [], taken: true });
    expect(result.typed.get("row-0")).toBe("");
  });

  it("moved by a later row into another paragraph someone deleted: the order is that of the typing, not of the copy", () => {
    const { seed, ipad, browser } = scene("Alpha", "Beta");
    browser.edit((f) => f.delete(0, 2));
    const row = rowOf(ipad, [[1, 4, " one"], [1, 4, " two"]]);
    const join = ipad.edit((f) => {
      textAt(f, 0).insert(5, textAt(f, 1).toString());
      f.delete(1, 1);
    });
    const result = plan(seed, [row, { bytes: join }], stateOf(browser.doc));
    expect(result).toMatchObject({ recovered: " two one", unaccounted: [], taken: true });
    expect(result.typed.get("row-0")).toBe("");
  });

  it("beside a letter the same row moved into a new paragraph: the moved letter counts once", () => {
    const { seed, ipad, browser } = scene("Alpha", "Beta");
    browser.edit((f) => f.delete(1, 1));
    const typing = rowOf(ipad, [[1, 4, "no"], [1, 4, "on"]]);
    const bytes = Y.mergeUpdates([typing.bytes, enter(ipad, 1, "o")]);
    const result = plan(seed, [{ bytes, typed: "noon\n" }], stateOf(browser.doc));
    expect(result).toMatchObject({ recovered: "onn", unaccounted: [], taken: true });
    expect(result.typed.get("row-0")).toBe("o\n");
    expect(after(stateOf(browser.doc), [bytes, result.names!])).toEqual(["Alpha", "o"]);
  });

  it("with a paste of two lines inside it: the first line is recovered, the second and the end stay in its new paragraph", () => {
    // "ad", then "b", Enter and "c" pasted between: "d" moves on with the second line.
    const { seed, ipad, browser } = scene("Alpha", "Beta");
    browser.edit((f) => f.delete(1, 1));
    const typing = rowOf(ipad, [[1, 4, "ad"], [1, 5, "b"]]);
    const split = enter(ipad, 1, "d");
    const line = ipad.edit((f) => textAt(f, 2).insert(0, "c"));
    const bytes = Y.mergeUpdates([typing.bytes, split, line]);
    const result = plan(seed, [{ bytes, typed: "adb\nc" }], stateOf(browser.doc));
    expect(result).toMatchObject({ recovered: "ab", unaccounted: [], taken: true });
    expect(result.typed.get("row-0")).toBe("d\nc");
    expect(after(stateOf(browser.doc), [bytes, result.names!])).toEqual(["Alpha", "cd"]);
  });

  it("in a row that moves the server's text with the same letters: that text is not the row's own", () => {
    const { seed, ipad, browser } = scene("Alpha one", "Beta");
    browser.edit((f) => f.delete(1, 1));
    const typing = rowOf(ipad, [[1, 4, " one"], [1, 4, " two"]]);
    const bytes = Y.mergeUpdates([typing.bytes, enter(ipad, 0, " one")]);
    const result = plan(seed, [{ bytes, typed: " one two\n" }], stateOf(browser.doc));
    expect(result).toMatchObject({ recovered: " two one", unaccounted: [], taken: true });
    expect(result.typed.get("row-0")).toBe("\n");
  });

  it("beside something typed text does not explain: the typing is recovered, the rest stays unaccounted", () => {
    // An undo's rewrite ("fly", typed by someone else) in "Gamma", with typing out of order at the end of "Beta" and in
    // order at its start, in one row.
    const { seed, ipad, browser } = scene("Alpha", "Beta", "Gamma");
    browser.edit((f) => f.delete(1, 2));
    const { bytes } = rowOf(ipad, [[1, 4, "cat"], [1, 4, "dog"], [1, 0, "bee"], [2, 5, "fly"]]);
    const result = plan(seed, [{ bytes, typed: "catdogbee" }], stateOf(browser.doc));
    expect(result).toMatchObject({ recovered: "bee\ndogcat", taken: false });
    expect(result.typed.get("row-0")).toBe("");
    expect(result.unaccounted).toEqual([{ range: { client: IPAD, clock: 9, len: 3 }, why: "not-typed" }]);
  });

  it("typing in order, whose first key stands apart: the words of a paragraph that stays keep their letters in typed text", () => {
    // The editor notes who edited a paragraph after the first edit in it, so " " and "at" have no consecutive clocks. " at"
    // is in typed text as shown; looked up in two stretches, "at" would come out of "matter".
    const { seed, ipad, browser } = scene("Alpha", "Beta", "Gamma");
    browser.edit((f) => f.delete(1, 1));
    const updates = [
      ipad.edit((f) => textAt(f, 1).insert(4, " ")),
      ipad.edit((f) => paragraph(f, 1).setAttribute("editedBy", "ipad")),
      ipad.edit((f) => textAt(f, 1).insert(5, "at")),
      ipad.edit((f) => textAt(f, 2).insert(5, " see that matter")),
    ];
    const result = plan(seed, [{ bytes: Y.mergeUpdates(updates), typed: " at see that matter" }], stateOf(browser.doc));
    expect(result).toMatchObject({ recovered: " at", unaccounted: [], taken: true });
    expect(result.typed.get("row-0")).toBe(" see that matter");
  });

  it("typing in order with typing in another paragraph in between, whose first key stands apart: the same", () => {
    // " at" and " on" in "Beta", " see that matter" typed between them. Not in typed text as shown; looked up without the
    // attributes between " " and "at", "at" would come out of "matter".
    const { seed, ipad, browser } = scene("Alpha", "Beta", "Gamma");
    browser.edit((f) => f.delete(1, 1));
    const updates = [
      ipad.edit((f) => textAt(f, 1).insert(4, " ")),
      ipad.edit((f) => paragraph(f, 1).setAttribute("editedBy", "ipad")),
      ipad.edit((f) => textAt(f, 1).insert(5, "at")),
      ipad.edit((f) => textAt(f, 2).insert(5, " see that matter")),
      ipad.edit((f) => textAt(f, 1).insert(7, " on")),
    ];
    const result = plan(seed, [{ bytes: Y.mergeUpdates(updates), typed: " at see that matter on" }], stateOf(browser.doc));
    expect(result).toMatchObject({ recovered: " at on", unaccounted: [], taken: true });
    expect(result.typed.get("row-0")).toBe(" see that matter");
  });

  it("typing in order whose last letter was deleted and brought back: a word that stays keeps its letters in typed text", () => {
    // " on" is in typed text as shown. In the order of the clocks its "n" was written last, and would come out of " no".
    const { seed, ipad, browser } = scene("Alpha", "Beta");
    browser.edit((f) => f.delete(1, 1));
    const updates: Uint8Array[] = [];
    ipad.doc.on("update", (update: Uint8Array) => updates.push(update));
    const manager = new Y.UndoManager(ipad.doc.getXmlFragment(DOCUMENT_FIELD), { trackedOrigins: new Set([null]), captureTimeout: 0 });
    rowOf(ipad, [[1, 4, " on"], [1, 6, 1]]);
    manager.undo();
    manager.destroy();
    rowOf(ipad, [[0, 5, " no"]]);
    const result = plan(seed, [{ bytes: Y.mergeUpdates(updates), typed: " on no" }], stateOf(browser.doc));
    expect(result).toMatchObject({ recovered: " on", unaccounted: [], taken: true });
    expect(result.typed.get("row-0")).toBe(" no");
  });

  it("a longer text typed in order is not taken apart for the letters of an earlier paragraph's typing out of order", () => {
    // " to one" in "Beta" is not in typed text as shown, " see one go to it" in "Gamma" is. "fly", which an undo wrote
    // again there, keeps the row's typing from being found at once.
    const { seed, ipad, browser } = scene("Alpha", "Beta", "Gamma");
    browser.edit((f) => f.delete(1, 2));
    const { bytes } = rowOf(ipad, [[2, 0, "fly"], [1, 4, " one"], [0, 5, "!"], [1, 4, " to"], [2, 8, " see one go to it"]]);
    const result = plan(seed, [{ bytes, typed: " one! to see one go to it" }], stateOf(browser.doc));
    expect(result).toMatchObject({ recovered: " to one\n see one go to it", taken: false });
    expect(result.typed.get("row-0")).toBe("!");
    expect(result.unaccounted).toEqual([{ range: { client: IPAD, clock: 0, len: 3 }, why: "not-typed" }]);
  });

  it("beside a rewrite that shares a letter with it, it is left: nothing tells which of the two was typed", () => {
    const { seed, ipad, browser } = scene("Alpha", "Beta", "Gamma");
    browser.edit((f) => f.delete(1, 2));
    const { bytes } = rowOf(ipad, [[1, 4, "cat"], [1, 4, "dog"], [2, 5, "o"]]);
    const result = plan(seed, [{ bytes, typed: "catdog" }], stateOf(browser.doc));
    // The rewritten "o" alone is found as before, in typed text as the page showed it; "dogcat" is not taken with it.
    expect(result).toMatchObject({ recovered: "o", taken: false });
    expect(result.typed.get("row-0")).toBe("catdg");
  });

  it("typing in order is found as before beside a rewrite with the same letters", () => {
    const { seed, ipad, browser } = scene("Alpha", "Beta", "Gamma");
    browser.edit((f) => f.delete(1, 2));
    const { bytes } = rowOf(ipad, [[1, 4, "stop"], [2, 5, "pots"]]);
    const result = plan(seed, [{ bytes, typed: "stop" }], stateOf(browser.doc));
    expect(result).toMatchObject({ recovered: "stop", taken: false });
    expect(result.unaccounted).toEqual([{ range: { client: IPAD, clock: 4, len: 4 }, why: "not-typed" }]);
  });

  it("anywhere, in any order, with corrections, over one to three rows: every hidden letter once, as the page showed it", () => {
    let state = 1;
    const r = (n: number) => (state = (state * 48_271) % 2_147_483_647) % n;
    // Lower case is typed; few letters, so that most typing could be found in more than one arrangement.
    const typedIn = (text: string) => text.replace(/[A-Z]/g, "");
    const letters = (text: string) => [...text.replace(/\n/g, "")].sort().join("");
    let apart = 0;
    let gaps = 0;
    for (let round = 0; round < 400; round++) {
      const { seed, ipad, browser } = scene("ALPHA", "BETA", "GAMMA");
      const line = (index: number) => textAt(ipad.doc.getXmlFragment(DOCUMENT_FIELD), index).toString();
      // In half the rounds the iPad types as the editor writes: a key at a time, and after the first one in a paragraph it
      // notes there who edited it, so that key has no consecutive clock with the next.
      const keyed = round % 2 === 1;
      const noted = new Set<number>();
      const typeAt = (index: number, at: number, text: string) => {
        if (!keyed) return rowOf(ipad, [[index, at, text]]);
        const updates = [...text].flatMap((key, k) => {
          const typing = rowOf(ipad, [[index, at + k, key]]).bytes;
          if (noted.has(index)) return [typing];
          noted.add(index);
          if (k + 1 < text.length) gaps++;
          return [typing, ipad.edit((f) => ["editedBy", "editedAt"].forEach((name) => paragraph(f, index).setAttribute(name, "x")))];
        });
        return { bytes: Y.mergeUpdates(updates), typed: text };
      };
      const rows = Array.from({ length: 1 + r(3) }, () => {
        const steps = Array.from({ length: 1 + r(5) }, () => {
          const index = r(3);
          const text = line(index);
          const at = r(text.length + 1);
          const letter = text[at];
          if (letter && typedIn(letter) && r(2)) return rowOf(ipad, [[index, at, 1]]);
          return typeAt(index, at, Array.from({ length: 1 + r(3) }, () => "abc"[r(3)]).join(""));
        });
        return { bytes: Y.mergeUpdates(steps.map(({ bytes }) => bytes)), typed: steps.map(({ typed }) => typed).join("") };
      });
      const [stays, hidden] = [line(0), typedIn(line(1) + line(2))];
      browser.edit((f) => f.delete(1, 2));
      const result = plan(seed, rows, stateOf(browser.doc));
      const at = `round ${round}: ${JSON.stringify({ rows: rows.map(({ typed }) => typed), lines: [0, 1, 2].map(line) })}`;
      expect(result.unaccounted, at).toEqual([]);
      expect(result.taken, at).toBe(true);
      expect(result.recovered.replace(/\n/g, ""), at).toBe(hidden);
      const kept = rows.map(({ typed }, index) => result.typed.get(`row-${index}`) ?? typed).join("");
      expect(letters(result.recovered + kept), at).toBe(letters(rows.map(({ typed }) => typed).join("")));
      expect(after(stateOf(browser.doc), [...rows.map(({ bytes }) => bytes), ...(result.names ? [result.names] : [])]), at).toEqual([stays]);
      if (hidden && !rows.some(({ typed }) => typed.includes(hidden))) apart++;
    }
    expect(apart).toBeGreaterThan(150);
    expect(gaps).toBeGreaterThan(100);
  });

  it.fails("FAULT: moved by the same row before it was sent, it is found and recovered", () => {
    // The README, "Not yet supported": the iPad joins the paragraph into "Alpha" before anything is sent. The copy is
    // one insertion, " two one", which nobody typed in that order, and the tracker sees no move inside one row.
    const { seed, ipad, browser } = scene("Alpha", "Beta");
    const typing = rowOf(ipad, [[1, 4, " one"], [1, 4, " two"]]);
    const join = ipad.edit((f) => {
      textAt(f, 0).insert(5, textAt(f, 1).toString());
      f.delete(1, 1);
    });
    browser.edit((f) => f.delete(0, 2));
    const result = plan(seed, [{ bytes: Y.mergeUpdates([typing.bytes, join]), typed: " one two" }], stateOf(browser.doc));
    expect(result).toMatchObject({ recovered: " two one", unaccounted: [], taken: true });
  });
});

describe("what typed text does not prove", () => {
  /** Text written into "Beta", which the browser deletes, that the plan must leave alone: nothing recovered or named. */
  const left = (write: (ipad: ReturnType<typeof scene>["ipad"]) => Step[]) => {
    const { seed, ipad, browser } = scene("Alpha", "Beta");
    browser.edit((f) => f.delete(1, 1));
    const result = plan(seed, write(ipad), stateOf(browser.doc));
    expect(result).toMatchObject({ named: [], recovered: "", typed: new Map(), taken: false });
    expect(new Set(result.unaccounted.map(({ why }) => why))).toEqual(new Set(["not-typed"]));
  };

  it("letters someone else wrote and an undo wrote again, in the order of letters typed into a paragraph that stays", () => {
    // "ab" typed into "Alpha" and still there; "ba" in "Beta" written again, its "a" first.
    left((ipad) => [{ bytes: rowOf(ipad, [[0, 5, "ab"], [1, 4, "a"], [1, 4, "b"]]).bytes, typed: "ab" }]);
  });

  it("the same after a later row moved the typed letters: they still show, and count for the row that typed them", () => {
    left((ipad) => {
      const { bytes } = rowOf(ipad, [[0, 5, "ab"], [1, 4, "a"], [1, 4, "b"]]);
      return [{ bytes, typed: "ab" }, { bytes: enter(ipad, 0, "ab"), typed: "\n" }];
    });
  });

  describe("a word someone else wrote that an undo wrote again, beside typing, though the person typed and deleted that word", () => {
    // "Beta" deleted and brought back, " Beta" typed and deleted in "Alpha", so that its letters are free in typed text,
    // then "about " typed before the word: "about Beta" is not the person's.
    const history = (ipad: ReturnType<typeof scene>["ipad"]) => {
      const manager = new Y.UndoManager(ipad.doc.getXmlFragment(DOCUMENT_FIELD), { trackedOrigins: new Set([null]), captureTimeout: 0 });
      const recorded = (change: () => void) => {
        const updates: Uint8Array[] = [];
        const listener = (update: Uint8Array) => updates.push(update);
        ipad.doc.on("update", listener);
        change();
        ipad.doc.off("update", listener);
        return Y.mergeUpdates(updates);
      };
      return { manager, undo: () => recorded(() => void manager.undo()) };
    };
    const typing = (ipad: ReturnType<typeof scene>["ipad"], index = 1) => {
      const { bytes } = rowOf(ipad, [[0, 5, " Beta"], [0, 5, 5], [0, 5, "!"]]);
      const about = ipad.edit((f) => textAt(f, index).insert(0, "about "));
      expect(textAt(ipad.doc.getXmlFragment(DOCUMENT_FIELD), index).toString()).toBe("about Beta");
      return { bytes: Y.mergeUpdates([bytes, about]), typed: " Beta!about " };
    };

    it("deleted in an earlier row, or in the same one", () => {
      for (const same of [false, true]) {
        left((ipad) => {
          const { undo } = history(ipad);
          const removed = ipad.edit((f) => textAt(f, 1).delete(0, 4));
          const undone = undo();
          const row = typing(ipad);
          if (same) return [{ ...row, bytes: Y.mergeUpdates([removed, undone, row.bytes]) }];
          return [{ bytes: removed }, { ...row, bytes: Y.mergeUpdates([undone, row.bytes]) }];
        });
      }
    });

    it("written again a second time: what the second undo replaces is the first one's text", () => {
      left((ipad) => {
        const { undo } = history(ipad);
        const removed = ipad.edit((f) => textAt(f, 1).delete(0, 4));
        const updates = [undo(), ipad.edit((f) => textAt(f, 1).delete(0, 4)), undo()];
        const row = typing(ipad);
        return [{ bytes: removed }, { ...row, bytes: Y.mergeUpdates([...updates, row.bytes]) }];
      });
    });

    it("the deletion sent and the page downloaded again: the body no longer holds the word to compare", () => {
      const { seed, ipad, browser } = scene("Alpha", "Beta");
      const { undo } = history(ipad);
      const removed = ipad.edit((f) => textAt(f, 1).delete(0, 4));
      Y.applyUpdate(browser.doc, removed);
      const body = stateOf(browser.doc);
      expect(body.length).toBeLessThan(Y.mergeUpdates([seed, removed]).length);
      const undone = undo();
      const row = typing(ipad);
      browser.edit((f) => f.delete(1, 1));
      const result = plan(body, [{ ...row, bytes: Y.mergeUpdates([undone, row.bytes]) }], stateOf(browser.doc));
      expect(result).toMatchObject({ named: [], recovered: "", taken: false });
    });

    for (const [name, collected, twice] of [["", false, false], [", the node it replaces collected", true, false], [" a second time", false, true]] as const) {
      it(`in a node the undo made again${name}`, () => {
        // "Beta" is the first paragraph of a quote, which the browser deletes; the iPad deleted its text and joined it away.
        const { seed: base, ipad, browser } = scene("Alpha");
        const quote = browser.edit((f) => {
          const node = new Y.XmlElement("blockquote");
          node.insert(0, ["Beta", "Gamma"].map((text) => {
            const child = new Y.XmlElement("paragraph");
            child.insert(0, [new Y.XmlText(text)]);
            return child;
          }));
          f.insert(1, [node]);
        });
        Y.applyUpdate(ipad.doc, quote);
        const inner = (f: Y.XmlFragment, index: number) => paragraph(f, 1).get(index) as Y.XmlElement;
        const { manager, undo } = history(ipad);
        manager.captureTimeout = Number.POSITIVE_INFINITY;
        const remove = () => {
          manager.stopCapturing();
          return Y.mergeUpdates([ipad.edit((f) => (inner(f, 0).get(0) as Y.XmlText).delete(0, 4)), ipad.edit((f) => paragraph(f, 1).delete(0, 1))]);
        };
        const removed = remove();
        const undone = twice ? Y.mergeUpdates([undo(), remove(), undo()]) : undo();
        const free = rowOf(ipad, [[0, 5, " Beta"], [0, 5, 5], [0, 5, "!"]]).bytes;
        const about = ipad.edit((f) => (inner(f, 0).get(0) as Y.XmlText).insert(0, "about "));
        expect((inner(ipad.doc.getXmlFragment(DOCUMENT_FIELD), 0).get(0) as Y.XmlText).toString()).toBe("about Beta");
        const row = { bytes: Y.mergeUpdates([undone, free, about]), typed: " Beta!about " };
        Y.applyUpdate(browser.doc, removed);
        const body = collected ? stateOf(browser.doc) : Y.mergeUpdates([base, quote, removed]);
        browser.edit((f) => f.delete(1, 1));
        const result = plan(body, [row], stateOf(browser.doc));
        expect(result).toMatchObject({ recovered: "", taken: false });
        expect(result.unaccounted).toContainEqual(expect.objectContaining({ why: "not-typed" }));
      });
    }

    it("the person's own typing written again is still found beside typing out of order", () => {
      // " two" and " one" before it; " one" deleted and brought back, then "x" typed before it. " one" was written twice, but
      // no one else's text stood where the undo wrote it: at the end of "Beta", and inside it, where other letters stand.
      for (const at of [4, 2]) {
        const { seed, ipad, browser } = scene("Alpha", "Beta");
        browser.edit((f) => f.delete(1, 1));
        const { undo } = history(ipad);
        const row = rowOf(ipad, [[1, at, " two"], [1, at, " one"], [1, at, 4]]);
        const updates = [row.bytes, undo(), ipad.edit((f) => textAt(f, 1).insert(at, "x"))];
        const result = plan(seed, [{ bytes: Y.mergeUpdates(updates), typed: " two onex" }], stateOf(browser.doc));
        expect(result).toMatchObject({ recovered: "x one two", unaccounted: [], taken: true });
        expect(result.typed.get("row-0")).toBe("");
      }
    });

    it("the same in a paragraph the person made before another of their own", () => {
      // Two paragraphs added to a quote the browser deletes, the second one made before the first: it replaces nothing.
      const { seed: base, ipad, browser } = scene("Alpha");
      const added = () => {
        const node = new Y.XmlElement("paragraph");
        node.insert(0, [new Y.XmlText()]);
        return node;
      };
      const quote = browser.edit((f) => {
        const node = new Y.XmlElement("blockquote");
        const child = new Y.XmlElement("paragraph");
        child.insert(0, [new Y.XmlText("Beta")]);
        node.insert(0, [child]);
        f.insert(1, [node]);
      });
      Y.applyUpdate(ipad.doc, quote);
      browser.edit((f) => f.delete(1, 1));
      const inside = (f: Y.XmlFragment) => paragraph(f, 1).get(1) as Y.XmlElement;
      const made = [ipad.edit((f) => paragraph(f, 1).insert(1, [added()])), ipad.edit((f) => paragraph(f, 1).insert(1, [added()]))];
      const { undo } = history(ipad);
      const type = (change: (text: Y.XmlText) => void) => ipad.edit((f) => change(inside(f).get(0) as Y.XmlText));
      const updates = [...made, type((t) => t.insert(0, " two")), type((t) => t.insert(0, " one")), type((t) => t.delete(0, 4)), undo(), type((t) => t.insert(0, "x"))];
      const result = plan(Y.mergeUpdates([base, quote]), [{ bytes: Y.mergeUpdates(updates), typed: "\n\n two onex" }], stateOf(browser.doc));
      expect(result).toMatchObject({ recovered: "x one two", unaccounted: [], taken: true });
    });

    it("a letter typed before the same letter of someone else, deleted since, is still found: it was written once", () => {
      // "B" before "Beta", "x" before that, "Beta" deleted: "B" stands where an undo would have written it, but "B" was typed
      // as often as it was written.
      const { seed, ipad, browser } = scene("Alpha", "Beta");
      browser.edit((f) => f.delete(1, 1));
      const result = plan(seed, [rowOf(ipad, [[1, 0, "B"], [1, 0, "x"], [1, 2, 4]])], stateOf(browser.doc));
      expect(result).toMatchObject({ recovered: "xB", unaccounted: [], taken: true });
    });
  });

  it.fails("FAULT: someone else's letter, joined to the line before, when the person typed and deleted the same letter beside it", () => {
    // The README, "Finding typing in typed text": "B" typed before the line "B" and sent without an answer, then deleted, and
    // the line joined. The tracker takes the "B" that moved for the typed one, which is still in typed text.
    const { seed, ipad, browser } = scene("Alpha", "Plan ", "B");
    const row = rowOf(ipad, [[2, 0, "B"]]);
    const join = ipad.edit((f) => {
      textAt(f, 2).delete(0, 1);
      textAt(f, 1).insert(5, textAt(f, 2).toString());
      f.delete(2, 1);
    });
    browser.edit((f) => f.delete(1, 2));
    expect(plan(seed, [row, { bytes: join }], stateOf(browser.doc)).recovered).toBe("");
  });

  it("text written in one go whose letters were typed apart", () => {
    // "axb" typed and deleted, so its letters are free; "ab" written again as one insertion.
    left((ipad) => [{ bytes: rowOf(ipad, [[0, 5, "axb"], [0, 5, 3], [1, 4, "ab"]]).bytes, typed: "axb" }]);
  });

  it("pieces that would take one typed letter twice", () => {
    // "abab" typed and deleted; "ab" and "ba" written again: typed text holds each, but not one after the other.
    left((ipad) => [{ bytes: rowOf(ipad, [[0, 5, "abab"], [0, 5, 4], [1, 4, "ab"], [0, 5, "x"], [1, 4, "ba"]]).bytes, typed: "ababx" }]);
  });

  it("text whose letters were typed in another order", () => {
    // "ab" typed and deleted; "ba" written again, its "b" first.
    left((ipad) => [{ bytes: rowOf(ipad, [[0, 5, "ab"], [0, 5, 2], [1, 4, "b"], [0, 5, "x"], [1, 5, "a"]]).bytes, typed: "abx" }]);
  });
});

describe("the naming table: what the server reports and what the plan reaches", () => {
  it("the server reports a stored unit's whole range when the batch named part of it; the plan recovers only what it did not name", () => {
    // "thrx", Backspace, "ee" typed at the end of "Beta", merged into one row as the journal merges unsent rows; the
    // browser deletes "Beta". The "x" the row deleted itself is named by the row and is not recovered.
    const { seed, ipad, browser } = scene("Alpha", "Beta");
    browser.edit((f) => f.delete(1, 1));
    const rows = [
      ipad.edit((f) => textAt(f, 1).insert(4, "thrx")),
      ipad.edit((f) => textAt(f, 1).delete(7, 1)),
      ipad.edit((f) => textAt(f, 1).insert(7, "ee")),
    ];
    const merged = Y.mergeUpdates(rows);
    const units = (check: ReturnType<typeof hiddenContent>) => unitsOf(check.unnamed.map(({ range }) => range));
    // Row by row or merged, the server reports the same units: those of "thrx" and "ee", the named "x" included.
    expect(units(hiddenContent(stateOf(browser.doc), [merged]))).toEqual(units(hiddenContent(stateOf(browser.doc), rows)));
    expect(units(hiddenContent(stateOf(browser.doc), [merged]))).toEqual(unitsOf([{ client: IPAD, clock: 0, len: 6 }]));
    const result = plan(seed, [{ bytes: merged, typed: "thrxee" }], stateOf(browser.doc));
    expect(result).toMatchObject({ recovered: "three", unaccounted: [], taken: true });
    expect(result.typed.get("row-0")).toBe("x");
    expect(after(stateOf(browser.doc), [merged, result.names!])).toEqual(["Alpha"]);
  });

  it("an own copy of text the server still shows after the batch is named: the text shows there", () => {
    // Typing in "Beta", which the browser deleted, stood in for as a copy of "Alpha", which nothing deletes.
    const { seed, ipad, browser } = scene("Alpha", "Beta");
    browser.edit((f) => f.delete(1, 1));
    const typing = ipad.edit((f) => textAt(f, 1).insert(4, "Alph"));
    const copiedFrom = (id: Y.ID) => (id.client === IPAD ? Y.createID(1, id.clock) : undefined);
    const result = plan(seed, [{ bytes: typing, typed: "" }], stateOf(browser.doc), undefined, copiedFrom);
    expect(result).toMatchObject({ recovered: "", unaccounted: [], taken: true });
    expect(result.named).toEqual([{ client: IPAD, clock: 0, len: 4 }]);
  });

  it("an own embed in a paragraph someone deleted is not named: unaccounted, it has no text to recover", () => {
    const { seed, ipad, browser } = scene("Alpha", "Beta");
    browser.edit((f) => f.delete(1, 1));
    const embed = ipad.edit((f) => textAt(f, 1).insertEmbed(4, { image: "x" }));
    const result = plan(seed, [{ bytes: embed, typed: "" }], stateOf(browser.doc));
    expect(result).toMatchObject({ recovered: "", taken: false });
    expect(result.unaccounted.map(({ why }) => why)).toEqual(["embed"]);
  });

  it("typing the plan cannot reach, in a text kept as an attribute, leaves the batch refused though no rule failed", () => {
    // No editor writes such a text; the plan walks only the document's content, so it neither recovers nor names it.
    const { seed, ipad, browser } = scene("Alpha", "Beta");
    browser.edit((f) => f.delete(1, 1));
    const note = new Y.XmlText();
    const attribute = ipad.edit((f) => paragraph(f, 1).setAttribute("note", note as never));
    const typing = ipad.edit(() => note.insert(0, "abc"));
    const result = plan(seed, [{ bytes: attribute }, { bytes: typing, typed: "abc" }], stateOf(browser.doc));
    expect(result).toMatchObject({ recovered: "", unaccounted: [], named: [], taken: false });
  });

  it("a batch that leaves something pending is not refused for hidden content, though it hides some: missing dependencies come first", () => {
    const { ipad, browser } = scene("Alpha", "Beta");
    browser.edit((f) => f.delete(1, 1));
    const hides = ipad.edit((f) => textAt(f, 1).insert(4, " more"));
    expect(hiddenContent(stateOf(browser.doc), [hides]).refusal).toEqual({ index: 0, reason: "arrives_deleted" });
    // An update that builds on text of a client the server never saw.
    const other = new Y.Doc();
    other.clientID = 778;
    other.getText("t").insert(0, "x");
    const after778 = new Y.Doc();
    after778.clientID = 777;
    Y.applyUpdate(after778, Y.encodeStateAsUpdate(other));
    const vector = Y.encodeStateVector(after778);
    after778.getText("t").insert(1, "y");
    const dependent = Y.encodeStateAsUpdate(after778, vector);
    other.destroy();
    after778.destroy();
    const check = hiddenContent(stateOf(browser.doc), [hides, dependent]);
    expect(check.pending).toBe(true);
    expect(check.refusal).toBeUndefined();
  });
});

describe("the read before a strict send, from the rows alone", () => {
  it("a row that inserts a node without deleting calls for the read before a plain send only", () => {
    const { ipad } = scene("Alpha");
    const node = ipad.edit((f) => f.insert(1, [new Y.XmlElement("paragraph")]));
    expect(mayMove(node)).toBe(true);
    expect(mayMove(node, true)).toBe(false);
  });

  it("a row that deletes and inserts calls for it before both; one that only types, before neither", () => {
    const { ipad } = scene("Alpha", "Beta");
    const join = ipad.edit((f) => {
      textAt(f, 0).insert(5, textAt(f, 1).toString());
      f.delete(1, 1);
    });
    const typing = ipad.edit((f) => textAt(f, 0).insert(0, "x"));
    expect([mayMove(join), mayMove(join, true)]).toEqual([true, true]);
    expect([mayMove(typing), mayMove(typing, true)]).toEqual([false, false]);
  });
});

describe("namingGuard", () => {
  const setup = () => {
    const { seed, ipad, browser } = scene("Alpha", "Beta");
    browser.edit((f) => f.delete(1, 1));
    const typing = ipad.edit((f) => {
      textAt(f, 0).insert(5, "live");
      textAt(f, 1).insert(4, "dead");
    });
    void seed;
    return { server: stateOf(browser.doc), rows: [{ bytes: typing, own: true }] };
  };

  it("lets a naming row through that names only units the batch's own rows inserted, deleted after the batch", () => {
    const { server, rows } = setup();
    expect(namingGuard({ server, rows, named: [{ client: IPAD, clock: 4, len: 4 }] })).toBeUndefined();
  });

  it("refuses a naming row that names a unit the server's state shows live", () => {
    const { server, rows } = setup();
    expect(namingGuard({ server, rows, named: [{ client: IPAD, clock: 0, len: 4 }] })).toBe("live");
  });

  it("refuses a naming row that names another Yjs client's units, deleted or not", () => {
    const { server, rows } = setup();
    // Client 1's "Beta" is deleted on the server: still not this iPad's to name.
    expect(namingGuard({ server, rows, named: [{ client: 1, clock: 8, len: 4 }] })).toBe("client");
  });

  it("refuses a naming row that names a unit a row of server state inserted, though it is deleted and of this iPad's client", () => {
    const { server, rows } = setup();
    // The same typing, sent back as server state the server lost: not this iPad's to name.
    expect(namingGuard({ server, rows: rows.map((row) => ({ ...row, own: false })), named: [{ client: IPAD, clock: 4, len: 4 }] })).toBe("client");
  });

  it("refuses a naming row that reaches past what the batch's own rows inserted", () => {
    const { server, rows } = setup();
    expect(namingGuard({ server, rows, named: [{ client: IPAD, clock: 4, len: 5 }] })).toBe("client");
  });
});
