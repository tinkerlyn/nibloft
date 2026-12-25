import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { bindDocument, DOCUMENT_EDIT_ORIGIN, writtenBy, type Attributes, type EditIntent, type InlineAtomName, type Written } from "../src/index";
import { body, lines, open, p, pageOf, stored, textBlocks, type Node, type Part } from "./ranges-fixture";
import { idsOf, random, range, units } from "./written-fixture";

/** Putting a mention, a date, a page link, a chip or an equation in a line. `documentModelInlines.test.ts` of the web compares with its commands. */

const KINDS: Record<string, [InlineAtomName, Attributes]> = {
  person: ["userMention", { id: "m1", userId: "u1", groupId: null, name: "Ann Example", by: "u2" }],
  group: ["userMention", { id: "m2", userId: null, groupId: "g1", name: "Choir", by: "u2" }],
  date: ["dateMention", { id: "d1", date: "2026-11-15T09:00", reminder: 0, remindAt: "2026-11-15T08:00:00.000Z", remindUser: "u2" }],
  "day without a reminder": ["dateMention", { id: "d2", date: "2026-11-15", reminder: null, remindAt: null, remindUser: null }],
  page: ["pageLink", { pageId: "p1", title: "Plans" }],
  chip: ["linkChip", { href: "https://example.com/", title: "Example", icon: null }],
  equation: ["mathInline", { latex: "x^2" }],
};
const [name, attrs] = KINDS.person!;
const given = (attributes: Attributes) => Object.fromEntries(Object.entries(attributes).filter(([, value]) => value !== null));
const ann: Node = [name, given(attrs)];
const equation: Node = ["mathInline", { latex: "y" }];
const bold = (text: string): Part => ({ text, marks: { bold: {} } });

function scene(...nodes: Node[]) {
  const doc = open(pageOf(...nodes));
  const model = bindDocument(body(doc), undefined, { trailingParagraph: true });
  const history = new Y.UndoManager(body(doc), { trackedOrigins: new Set([DOCUMENT_EDIT_ORIGIN]), captureTimeout: 0 });
  let wrote: (Written | undefined)[] = [];
  let updates = 0;
  doc.on("afterTransaction", (transaction: Y.Transaction) => wrote.push(writtenBy(body(doc), transaction)));
  doc.on("update", () => void updates++);
  const first = () => textBlocks(model)[0]!.ref;
  return {
    doc,
    model,
    history,
    updates: () => updates,
    line: () => (stored(body(doc))[0] as Node).slice(2),
    ids: () => [...units(doc).keys()],
    apply: (intent: EditIntent) => model.apply(intent, model.project().revision),
    insert(from: number, to: number, text = " ", kind: [InlineAtomName, Attributes] = KINDS.person!) {
      wrote = [];
      const result = model.apply({ type: "insertInline", range: range(first(), from, to), name: kind[0], attrs: kind[1], text }, model.project().revision);
      return { result, written: wrote[0] };
    },
    told(act: () => void) {
      wrote = [];
      act();
      return wrote[0];
    },
  };
}

it.each(Object.entries(KINDS))("a %s goes in with the attributes it was given, those without a value left out", (_, [kind, attributes]) => {
  const { insert, line } = scene(p("Ask @ann today"));
  expect(insert(4, 8, " ", [kind, attributes]).result).toMatchObject({ ok: true, inserted: [], removed: [] });
  expect(line()).toEqual(["Ask ", [kind, given(attributes)], "  today"]);
});

describe("where it stands in its line", () => {
  const cases: [string, Part[], [number, number], string, Part[]][] = [
    ["in the middle", ["Ask @ann today"], [4, 8], "", ["Ask ", ann, " today"]],
    ["at the end", ["Ask @ann"], [4, 8], " ", ["Ask ", ann, " "]],
    ["at the start", ["@ann today"], [0, 4], " ", [ann, "  today"]],
    ["alone", ["@ann"], [0, 4], " ", [ann, " "]],
    ["in an empty line", [], [0, 0], " ", [ann, " "]],
    ["with nothing to replace", ["Ask today"], [4, 4], " ", ["Ask ", ann, " today"]],
    ["after another one", ["a", equation, "@ann"], [2, 6], " ", ["a", equation, ann, " "]],
    ["right between two", [equation, equation], [1, 1], "", [equation, ann, equation]],
    ["before another one", ["@ann", equation, "z"], [0, 4], " ", [ann, " ", equation, "z"]],
    ["over another one and text on both sides", ["ab", equation, "cd"], [1, 4], " ", ["a", ann, " d"]],
    ["over a whole other one", ["ab", equation, "cd"], [2, 3], "", ["ab", ann, "cd"]],
    ["in bold text, with a plain space", [bold("Ask @ann today")], [4, 8], " ", [bold("Ask "), ann, " ", bold(" today")]],
    ["at the start of bold text", [bold("@ann today")], [0, 4], " ", [ann, " ", bold(" today")]],
  ];
  it.each(cases)("%s", (_, content, [from, to], text, expected) => {
    const page = scene(p(...content), p("tail"));
    const before = page.line();
    const { result } = page.insert(from, to, text);
    expect(result).toMatchObject({ ok: true });
    expect(page.line()).toEqual(expected);
    const caret = range(textBlocks(page.model)[0]!.ref, from + 1 + text.length);
    expect(result.ok && page.model.resolveSelection(result.selection!)).toEqual(caret);
    page.history.undo();
    expect(page.line()).toEqual(before);
    page.history.redo();
    expect(page.line()).toEqual(expected);
  });
});

it("nothing of the line is written again but the text that follows it in the same run", () => {
  const page = scene(p("Ask @ann today", equation, "and", ["hardBreak", {}], "more"), p("tail"));
  const before = page.ids();
  page.insert(4, 8);
  const now = page.ids();
  // `ids` has no place for the mention: "Ask ", the space and " today" are eleven.
  expect(now.slice(0, 4)).toEqual(before.slice(0, 4));
  expect(now.slice(11)).toEqual(before.slice(14));
  const start = scene(p("@ann today"));
  const [, , , , ...rest] = start.ids();
  start.insert(0, 4);
  expect(start.ids().slice(1)).toEqual(rest);
});

describe("refused, with nothing written", () => {
  const unknown: Node = ["mystery", {}];
  const cases: [string, Node[], Partial<Extract<EditIntent, { type: "insertInline" }>>, string][] = [
    ["an attribute the kind does not have", [p("ab")], { attrs: { ...attrs, mood: "good" } }, "invalid-attribute"],
    ["an attribute of another type", [p("ab")], { attrs: { ...attrs, name: 5 } }, "invalid-attribute"],
    ["a hard break, which has an edit of its own", [p("ab")], { name: "hardBreak" as InlineAtomName, attrs: {} }, "unsupported-structure"],
    ["a block", [p("ab")], { name: "horizontalRule" as InlineAtomName, attrs: {} }, "unsupported-structure"],
    ["a kind nobody knows", [p("ab")], { name: "constructor" as InlineAtomName, attrs: {} }, "unsupported-structure"],
    ["half an emoji after it", [p("ab")], { text: "\ud83d" }, "invalid-text"],
    ["a line with something unknown in it", [p("ab", unknown)], {}, "protected-content"],
  ];
  it.each(cases)("%s", (_, nodes, given, reason) => {
    const page = scene(...nodes);
    expect(page.apply({ type: "insertInline", range: range(textBlocks(page.model)[0]!.ref, 1), name, attrs, text: " ", ...given })).toEqual({
      ok: false,
      reason,
    });
    expect(page.updates()).toBe(0);
  });
  it("a range that is none, over two lines, or in a line that is gone", () => {
    const page = scene(p("a😀b"), p("cd"));
    const [first, second] = textBlocks(page.model).map(({ ref }) => ref) as [string, string];
    const at = (given: ReturnType<typeof range>) => page.apply({ type: "insertInline", range: given, name, attrs });
    expect(at(range(first, 2))).toEqual({ ok: false, reason: "invalid-range" });
    expect(at(range(first, 0, 9))).toEqual({ ok: false, reason: "invalid-range" });
    expect(at(range(first, 3, 1))).toEqual({ ok: false, reason: "invalid-range" });
    expect(at({ from: { block: first, offset: 0 }, to: { block: second, offset: 1 } })).toEqual({ ok: false, reason: "unsupported-structure" });
    expect(at(range("gone", 0))).toEqual({ ok: false, reason: "missing-block" });
    expect(page.updates()).toBe(0);
  });
});

/**
 * For the records a strict update is judged by: the new node and the text after it are told as typed, what the edit wrote
 * again as copies, and the word it replaced as nothing, so as gone. On random lines, with letters that repeat and without.
 */
it.each(["repeated", "different"])("tells what it wrote, in lines of %s letters", (letters) => {
  let copies = 0;
  for (let seed = 1; seed <= 600; seed++) {
    const r = random(seed);
    let next = 0x4e00;
    const word = () => Array.from({ length: 1 + r(5) }, () => (letters === "different" ? String.fromCharCode(next++) : "ab"[r(2)]!)).join("");
    const part = () => (r(4) ? (r(3) ? word() : bold(word())) : r(2) ? equation : (["hardBreak", {}] as Node));
    const page = scene(p(...Array.from({ length: r(5) }, part)), p(word()));
    const size = textBlocks(page.model)[0]!.length;
    const from = r(size + 1);
    const to = from + r(size - from + 1);
    const text = r(3) ? " " : r(2) ? "" : word();
    const [before, shown] = [page.ids(), lines(page.model)[0]!];
    const { result, written } = page.insert(from, to, text);
    expect(result, `seed ${seed}`).toMatchObject({ ok: true });
    expect(lines(page.model)[0], `seed ${seed}`).toBe(`${shown.slice(0, from)}\ufffc${text}${shown.slice(to)}`);
    const now = page.ids();
    // `units` of the fixture leaves mentions out: the node's own unit is the one before what follows it.
    const typed = written!.typed.flatMap(idsOf);
    expect(typed, `seed ${seed}`).toHaveLength(1 + text.length);
    expect(typed.slice(1)).toEqual(now.slice(from, from + text.length));
    expect(written!.typed.every(({ inserted }) => inserted)).toBe(true);
    const stands = new Map(written!.copies.flatMap((copy) => idsOf(copy).map((id, at) => [id, idsOf({ ...copy, ...copy.source })[at]!] as const)));
    expect([...now.slice(0, from), ...now.slice(from + text.length)].map((id) => stands.get(id) ?? id)).toEqual([
      ...before.slice(0, from),
      ...before.slice(to),
    ]);
    expect([written!.gone, written!.undone]).toEqual([[], false]);
    copies += stands.size;

    const undone = page.told(() => page.history.undo());
    expect(lines(page.model)[0], `seed ${seed}`).toBe(shown);
    expect(undone, `seed ${seed}`).toMatchObject({ typed: [], undone: from < to || stands.size > 0 });
  }
  expect(copies).toBeGreaterThan(300);
});
