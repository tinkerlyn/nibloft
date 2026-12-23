import { describe, expect, test } from "vitest";
import * as Y from "yjs";
import { apply, everyUnitBut, field, ipad, pull, ref, replica, send, within } from "./moves-fixture";

/**
 * Text can hold any character, U+FFFE (a program that copies text out of a PDF can leave one) and U+FFFF too. In the
 * texts the tracker compares, a character stands between two of them and for each unit that is matched already, so it
 * takes two that none of the texts holds (`masksFor` in moves.ts). With U+FFFF and U+FFFE there, whatever the texts
 * hold, a unit counts for two beside one of these. What that does when a copy settles is in moves.settle.test.ts. The
 * characters that stand for a node or an embed are in moves.standins.test.ts.
 *
 * Here the iPad types into a paragraph, unsent, and the browser, which has not read it, deletes that paragraph and
 * writes others in one save. Where one of these is the deleted one moved, the typing follows it; else delete wins.
 */

const embed = { image: "x" };
/** A paragraph's text, in parts where it holds an embed. */
type Text = string | readonly (string | typeof embed)[];

function paragraph(value: Text) {
  const node = new Y.XmlElement("paragraph");
  const text = new Y.XmlText();
  text.applyDelta((typeof value === "string" ? [value] : value).map((insert) => ({ insert })));
  node.insert(0, [text]);
  return node;
}
const textAt = (doc: Y.Doc, block: number) => (doc.getXmlFragment(field).get(block) as Y.XmlElement).get(0) as Y.XmlText;
/** The text of each paragraph, an embed as "@". */
const shown = (doc: Y.Doc) =>
  doc
    .getXmlFragment(field)
    .toArray()
    .map((_, block) =>
      textAt(doc, block)
        .toDelta()
        .map(({ insert }: { insert: unknown }) => (typeof insert === "string" ? insert : "@"))
        .join(""),
    );

type Rewrite = {
  /** The paragraphs between "Alpha" and "Omega" that the browser deletes. The iPad types at the end of the last. */
  gone: readonly Text[];
  /** What the browser writes in their place, and where it types an X into the last of it in the same save. */
  written: readonly Text[];
  typedAt?: number;
  /** A paragraph after "Alpha" that the iPad joins into it and the browser leaves. */
  joined?: string;
};

/** What the iPad shows between "Alpha" and "Omega" once it has read the browser's save. */
function rewritten({ gone, written, typedAt, joined }: Rewrite) {
  const before = joined === undefined ? ["Alpha"] : ["Alpha", joined];
  const seed = new Y.Doc();
  seed.clientID = 1;
  seed.getXmlFragment(field).insert(0, [...before, ...gone, "Omega"].map(paragraph));
  const origin = Y.encodeStateAsUpdate(seed);
  const [server, web] = [replica(origin), replica(origin)];
  web.clientID = 20;
  const device = ipad(origin);
  pull(device, server);
  const typedIn = textAt(device.doc, before.length + gone.length - 1);
  typedIn.insert(typedIn.length, " iPad");
  if (joined !== undefined) expect(apply(device.model, { type: "joinBlocks", block: ref(device, 0), next: ref(device, 1) })).toMatchObject({ ok: true });
  web.transact(() => {
    web.getXmlFragment(field).delete(before.length, gone.length);
    web.getXmlFragment(field).insert(before.length, written.map(paragraph));
    if (typedAt !== undefined) textAt(web, before.length + written.length - 1).insert(typedAt, "X");
  });
  send(web, server);
  within(20_000, () => pull(device, server));
  const [first, ...rest] = shown(device.doc);
  expect([first, rest.pop()]).toEqual([`Alpha${joined ?? ""}`, "Omega"]);
  return rest;
}

describe.each([
  ["a hyphen", "-"],
  ["U+FFFE", "\uFFFE"],
  ["U+FFFF", "\uFFFF"],
])("%s", (_name, mark) => {
  test.each<[string, Rewrite]>([
    ["in a deleted text alone", { gone: [`${mark}5`, "Milk"], written: ["Milk5 at"] }],
    ["in a text the iPad joined into another, which the browser still had", { joined: `${mark}5`, gone: ["Milk"], written: ["Milk5 at"] }],
    ["in the written text alone, at its end", { gone: ["MilkMilk"], written: [`Milk${mark}${mark}`] }],
    ["in the written text alone, at its start", { gone: ["MilkMilk"], written: [`${mark}${mark}Milk`] }],
    ["in both", { gone: [`MilkMilk${mark}`], written: [`${mark}${mark}Milk`] }],
    ["beside an embed", { gone: [["Milk", embed, "Milk"]], written: [[`Milk${mark}`, embed]] }],
    ["beside an emoji", { gone: ["5\u{1F600}"], written: [`5${mark}\u{1F600}`] }],
  ])("%s: a new text that shares half with the deleted one is not that one moved, and the typing goes with it", (_where, rewrite) => {
    const [last] = rewrite.written.slice(-1);
    expect(rewritten(rewrite)).toEqual([typeof last === "string" ? last : `Milk${mark}@`]);
  });

  test.each<[string, Text, Text, string]>([
    ["at both ends of it", `${mark}Milk${mark}`, `5 ${mark}Milk${mark}`, `5 ${mark}Milk${mark} iPad`],
    ["between an embed and an emoji", [embed, `${mark}\u{1F600}Milk`], ["5", embed, `${mark}\u{1F600}Milk`], `5@${mark}\u{1F600}Milk iPad`],
    ["and nothing else in it", mark, mark, `${mark} iPad`],
  ])("%s: a text that moved is found, and the typing follows it", (_where, gone, written, left) => {
    expect(rewritten({ gone: [gone], written: [written] })).toEqual([left]);
  });

  // The search for whole texts joins those it looks in, with a character between. A text looked for that holds the same
  // one is found at each of the 1,500 joints, which spends the work for the whole save before the next one's turn.
  describe("in a short text of a save that writes 1,500 lines: another one that moved is found all the same", () => {
    const lines = Array.from({ length: 1_500 }, (_line, i) => `1 ${i} 1`);
    const odd = `1${mark}1`;
    test.each<[string, Rewrite, string[]]>([
      ["a deleted one", { gone: [odd, "ab"], written: [...lines, "abc"] }, ["ab iPadc"]],
      ["a written one, where the browser deletes the lines", { gone: [...lines, "abc"], written: [odd, "ab"] }, [odd, "ab iPad"]],
      ["a deleted one, and the browser typed into the one it moved", { gone: [odd, "ab"], written: [...lines, "ab"], typedAt: 1 }, ["aXb iPad"]],
    ])("%s", (_which, rewrite, left) => {
      expect(rewritten(rewrite).filter((text) => !lines.includes(text))).toEqual(left);
    });
  });
});

// A page can hold every UTF-16 code unit there is. Nothing is left then that could stand for what is no text, and it goes
// as without the tracker: what someone typed into moved text is lost, and text that two devices moved shows twice. For a
// copy that is about to settle it is safe: it stays (moves.settle.test.ts, "every UTF-16 code unit"). Two characters are
// enough where only texts are compared, as in what the browser wrote. A join of the iPad's puts a paragraph and its text
// node beside them, which take one each. Half of an emoji is never taken.
describe.each<[string, number[], { text: boolean; join: boolean }]>([
  ["none: nothing is matched", [], { text: false, join: false }],
  ["one, U+0000: the two sides would match in it, so nothing is", [0], { text: false, join: false }],
  ["one, U+FFFF: the same", [0xffff], { text: false, join: false }],
  ["two: a text that the browser moved is found, and not one that the iPad joined", [0, 1], { text: true, join: false }],
  ["three: the same", [0, 1, 0xffff], { text: true, join: false }],
  ["four: both are found", [0, 1, 2, 0xffff], { text: true, join: true }],
])("a text holds every UTF-16 code unit but %s", (_name, missing, found) => {
  const every = everyUnitBut(missing);
  const names = (texts: readonly string[]) => texts.map((text) => (text === every ? "every one" : text));

  test("the browser writes it in the save that moves another", () => {
    const left = rewritten({ gone: ["Call the dentist"], written: [every, "Call the dentist at 5"] });
    expect(names(left)).toEqual(["every one", found.text ? "Call the dentist iPad at 5" : "Call the dentist at 5"]);
  }, 60_000);

  test("the iPad joins it into another", () => {
    const seed = new Y.Doc();
    seed.clientID = 1;
    seed.getXmlFragment(field).insert(0, ["Alpha", every].map(paragraph));
    const device = ipad(Y.encodeStateAsUpdate(seed));
    within(20_000, () => expect(apply(device.model, { type: "joinBlocks", block: ref(device, 0), next: ref(device, 1) })).toMatchObject({ ok: true }));
    expect(names(shown(device.doc).map((text) => text.replace("Alpha", "")))).toEqual(["every one"]);
    expect(!!device.tracker.copiedFrom(Y.createID(device.doc.clientID, 0))).toBe(found.join);
  }, 60_000);

  /** The iPad joined it into "Alpha", unsent; the browser, which has not read that, does something with the line it is in. */
  function joinedMeanwhile(browser: (web: Y.Doc) => void) {
    const seed = new Y.Doc();
    seed.clientID = 1;
    seed.getXmlFragment(field).insert(0, ["Alpha", every, "Omega"].map(paragraph));
    const origin = Y.encodeStateAsUpdate(seed);
    const [server, web] = [replica(origin), replica(origin)];
    web.clientID = 20;
    const device = ipad(origin);
    pull(device, server);
    expect(apply(device.model, { type: "joinBlocks", block: ref(device, 0), next: ref(device, 1) })).toMatchObject({ ok: true });
    web.transact(() => browser(web));
    send(web, server);
    within(20_000, () => pull(device, server));
    send(device.doc, server);
    expect(shown(server)).toEqual(shown(device.doc));
    return shown(server).map((text) => text.replaceAll(every, "[every one]"));
  }

  test(`the iPad joins it into another while the browser types at its end: what the browser typed is ${found.join ? "kept" : "lost"}`, () => {
    const left = joinedMeanwhile((web) => textAt(web, 1).insert(every.length, " web"));
    expect(left).toEqual([`Alpha[every one]${found.join ? " web" : ""}`, "Omega"]);
  }, 60_000);

  test(`the iPad and the browser both join it into the one above: it shows ${found.join ? "once" : "twice"}`, () => {
    const left = joinedMeanwhile((web) => {
      textAt(web, 0).insert(5, every);
      web.getXmlFragment(field).delete(1, 1);
    });
    expect(left).toEqual([`Alpha[every one]${found.join ? "" : "[every one]"}`, "Omega"]);
  }, 60_000);
});

test.each([
  ["every character that is not half of an emoji: a half stands for nothing, so nothing is matched", 0, "Call the dentist at 5"],
  ["all of these but one: the same", 1, "Call the dentist at 5"],
  ["all of these but two: a text that moved is found", 2, "Call the dentist iPad at 5"],
])("the browser writes %s", (_name, missing, moved) => {
  const text = everyUnitBut(Array.from({ length: missing }, (_, code) => code)).replace(/[\ud800-\udfff]/g, "");
  expect(text).toHaveLength(63_488 - missing);
  const left = rewritten({ gone: ["Call the dentist"], written: [text, "Call the dentist at 5"] });
  expect(left.map((line) => line.replace(text, "[text]"))).toEqual(["[text]", moved]);
});
