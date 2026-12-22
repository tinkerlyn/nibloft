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
