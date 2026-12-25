import * as Y from "yjs";
import { afterEach, describe, expect, test } from "vitest";
import type { StepResult } from "../../../src/document/edit/context";
import { personMention } from "../../../src/document/edit/mentions";
import { content, type ContentNode } from "../../../src/document/input/prototypeDocument";
import type { Edit } from "../../../src/document/input/protocol";
import { bindDocument, DOCUMENT_FIELD, type Block, type EditIntent } from "../../../src/reuse/document";
import { contentDocument, editing, loadDocument, point, range } from "./helpers";

/** Undo and redo on the iPad while someone else edits the same blocks (README, Undo: "Changes by someone else"). */

const { paragraph, node } = content;
const p = (value: string) => paragraph(null, value);
const code = (value = "") => node("codeBlock", { language: "python" }, ...(value ? [content.text(value)] : []));
const toggle = (title: string, ...held: ContentNode[]) =>
  node("details", {}, node("detailsSummary", {}, content.text(title)), node("detailsContent", {}, ...held));
const list = (...lines: string[]) => node("bulletList", {}, ...lines.map((line) => node("listItem", {}, p(line))));

const cleanup: (() => void)[] = [];
afterEach(() => {
  for (const release of cleanup.splice(0)) release();
});

type TextBlock = Extract<Block, { kind: "text-block" }>;
const textBlocks = (blocks: readonly Block[]): TextBlock[] =>
  blocks.flatMap((block) => (block.kind === "text-block" ? [block] : block.kind === "block" ? textBlocks(block.children) : []));
/** As the iPad shows it: a line break, also in code, and one character for a mention. */
const textOf = (block: TextBlock) =>
  block.inline.map((part) => (part.kind === "text" ? part.text.replaceAll("\n", "\u2028") : part.kind === "hard-break" ? "\u2028" : "\uFFFC")).join("");

/** The iPad and someone else on one page. What either writes reaches the other when `read` or `send` says so. */
function open(body: readonly ContentNode[], otherId = 200) {
  const session = editing(contentDocument(body, 100), { trailingParagraph: false });
  const { context } = session;
  const other = loadDocument(Y.encodeStateAsUpdate(session.doc), otherId);
  const binding = bindDocument(other.getXmlFragment(DOCUMENT_FIELD), { user: { id: "u2", name: "Ada" }, now: () => 1_700_000_000_000 });
  const toOther: Uint8Array[] = [];
  const toIpad: Uint8Array[] = [];
  context.onUpdate((update, origin) => origin !== "remote" && toOther.push(update));
  other.on("update", (update: Uint8Array, origin: unknown) => origin !== "remote" && toIpad.push(update));
  cleanup.push(
    () => session.destroy(),
    () => binding.destroy(),
    () => other.destroy(),
  );
  const theirs = () => textBlocks(binding.project().blocks).map(textOf);
  const place = (text: string) => {
    const block = textBlocks(binding.project().blocks).find((candidate) => textOf(candidate).includes(text));
    if (!block) throw new Error(`Nothing holds ${JSON.stringify(text)}: ${JSON.stringify(theirs())}`);
    return { ref: block.ref, at: textOf(block).indexOf(text) };
  };
  const world = {
    session,
    theirs,
    /** With every toggle open, as `theirs` lists them: which are open is no part of the page. */
    texts() {
      for (let index = 0; index < session.replica.blocks.length; index++) if (session.replica.blocks[index]!.toggle === "closed") session.disclose(index);
      return session.texts();
    },
    state: () => session.controller.state(),
    ref: (text: string) => session.replica.blocks.find((block) => block.runs.map((run) => run.text).join("") === text)?.ref ?? "missing",
    /** An edit on the iPad, as a step of its own. */
    ipad(edit: Edit) {
      expect(session.edit(edit)).toMatchObject({ status: "applied" });
      context.undoManager.stopCapturing();
      session.verify();
    },
    undo: () => outcome({ type: "undo" }),
    redo: () => outcome({ type: "redo" }),
    /** What someone else does. */
    does(intent: (at: typeof place) => EditIntent) {
      expect(binding.apply(intent(place), binding.project().revision)).toMatchObject({ ok: true });
    },
    /** Someone else types before `text`, or after it. */
    types(typed: string, where: { before: string } | { after: string }) {
      const text = "before" in where ? where.before : where.after;
      const { ref, at } = place(text);
      world.does(() => ({ type: "replaceText", range: range(ref, "before" in where ? at : at + text.length), text: typed }));
    },
    /** The iPad reads what the other person wrote. */
    read() {
      for (const update of toIpad.splice(0)) Y.applyUpdate(session.doc, update, "remote");
      session.verify();
    },
    /** The other person reads what the iPad wrote. */
    send() {
      for (const update of toOther.splice(0)) Y.applyUpdate(other, update, "remote");
    },
    /** Both have read everything, and show the same. */
    meet() {
      world.read();
      world.send();
      world.read();
      expect(theirs()).toEqual(world.texts());
    },
  };
  const outcome = (edit: Edit) => {
    const ack = session.edit(edit);
    session.verify();
    return ack.status === "applied" ? "applied" : ack.reason;
  };
  return world;
}

const PLACES = {
  before: { before: "one" },
  "at the same place": { after: "one" },
  after: { after: "three" },
} as const;

describe("the iPad's own typing is undone and redone, whatever someone else typed in the same paragraph", () => {
  const start = () => {
    const w = open([p("one two three"), p("end")]);
    return { w, typed: () => w.ipad({ type: "insert", at: point(w.session.ref(0), 3), text: "XY" }) };
  };

  test.each(Object.entries({ ...PLACES, inside: { after: "X" } }))("they read it first and typed %s", (_, where) => {
    const { w, typed } = start();
    typed();
    w.send();
    w.types("abc", where);
    w.read();
    const all = w.texts();
    expect(all[0]).toHaveLength("one two three".length + 5);
    expect(w.state()).toEqual({ canUndo: true, canRedo: false });
    expect(w.undo()).toBe("applied");
    const undone = [all[0]!.replace("X", "").replace("Y", ""), "end"];
    expect(w.texts()).toEqual(undone);
    w.meet();
    expect(w.redo()).toBe("applied");
    expect(w.texts()).toEqual(all);
    w.meet();
    // More typing of theirs between an undo and its redo.
    expect(w.undo()).toBe("applied");
    w.meet();
    w.types("d", { after: "abc" });
    w.read();
    const theirs = w.texts()[0];
    expect(theirs).toContain("abcd");
    expect(w.redo()).toBe("applied");
    expect(w.texts()[0]!.replace(/[XY]/g, "")).toBe(theirs);
    expect(w.texts()[0]).toMatch(/X.*Y/);
    w.meet();
  });

  test.each(Object.entries(PLACES).flatMap(([name, where]) => [50, 200].map((id) => [name, id, where] as const)))(
    "the two crossed: they typed %s, with the client ID %i",
    (_, id, where) => {
      const w = open([p("one two three"), p("end")], id);
      w.ipad({ type: "insert", at: point(w.session.ref(0), 3), text: "XY" });
      w.types("abc", where);
      w.read();
      const all = w.texts();
      expect(w.undo()).toBe("applied");
      expect(w.texts()).toEqual([all[0]!.replace("XY", ""), "end"]);
      expect(w.redo()).toBe("applied");
      expect(w.texts()).toEqual(all);
      w.meet();
    },
  );

  test.each(Object.entries({ ...PLACES, inside: { after: "X" } }))("their typing %s was still on its way at the undo", (_, where) => {
    const { w, typed } = start();
    typed();
    w.send();
    w.types("abc", where);
    const all = w.theirs();
    expect(w.undo()).toBe("applied");
    w.meet();
    expect(w.texts()).toEqual([all[0]!.replace("X", "").replace("Y", ""), "end"]);
    expect(w.redo()).toBe("applied");
    w.meet();
    expect(w.texts()).toEqual(all);
  });

  test("what someone else deleted of it stays deleted, and a step they deleted whole is passed over", () => {
    const { w, typed } = start();
    typed();
    w.ipad({ type: "insert", at: point(w.session.ref(0), 0), text: "Q" });
    w.send();
    w.does((at) => ({ type: "replaceText", range: range(at("Q").ref, 0, 1), text: "" }));
    w.does((at) => ({ type: "replaceText", range: range(at("X").ref, at("X").at, at("X").at + 1), text: "" }));
    w.read();
    expect(w.texts()).toEqual(["oneY two three", "end"]);
    expect(w.undo()).toBe("applied");
    expect(w.texts()).toEqual(["one two three", "end"]);
    expect(w.redo()).toBe("applied");
    expect(w.texts()).toEqual(["oneY two three", "end"]);
    w.meet();
  });
});

describe("the iPad's own deletion is undone and redone, whatever someone else typed in the same paragraph", () => {
  const PLACES_OF_DELETION = {
    before: { before: "one" },
    "in front of it": { after: "one " },
    "behind it": { before: "three" },
    after: { after: "three" },
  } as const;
  const deleted = (id?: number) => {
    const w = open([p("one two three"), p("end")], id);
    w.ipad({ type: "delete", range: range(w.session.ref(0), 4, 8) });
    return w;
  };
  const bothThere = (text: string, typed: string) => {
    expect(text.replace(typed, "")).toBe("one two three");
    expect(text).toContain(typed);
  };

  test.each(Object.entries(PLACES_OF_DELETION))("they read it first and typed %s", (_, where) => {
    const w = deleted();
    w.send();
    w.types("ABC", where);
    w.read();
    const all = w.texts();
    expect(w.undo()).toBe("applied");
    bothThere(w.texts()[0]!, "ABC");
    w.meet();
    expect(w.redo()).toBe("applied");
    expect(w.texts()).toEqual(all);
    w.meet();
  });

  test.each(Object.entries({ ...PLACES_OF_DELETION, inside: { after: "tw" } }).flatMap(([name, where]) => [50, 200].map((id) => [name, id, where] as const)))(
    "the two crossed: they typed %s, with the client ID %i",
    (_, id, where) => {
      const w = deleted(id);
      w.types("ABC", where);
      w.read();
      const all = w.texts();
      expect(all[0]).toContain("ABC");
      expect(w.undo()).toBe("applied");
      bothThere(w.texts()[0]!, "ABC");
      expect(w.redo()).toBe("applied");
      expect(w.texts()).toEqual(all);
      w.meet();
    },
  );

  test("their typing was still on its way at the undo", () => {
    const w = deleted();
    w.types("ABC", { after: "tw" });
    expect(w.undo()).toBe("applied");
    w.meet();
    bothThere(w.texts()[0]!, "ABC");
  });
});

describe("marks count as typing: they hold no text", () => {
  test("bold on the iPad is undone after someone typed in it", () => {
    const w = open([p("one two three"), p("end")]);
    w.ipad({ type: "toggleMark", range: range(w.session.ref(0), 4, 7), mark: { type: "bold" } });
    w.send();
    w.types("abc", { after: "tw" });
    w.read();
    expect(w.undo()).toBe("applied");
    expect(w.session.block(0).runs).toEqual([{ text: "one twabco three" }]);
    w.meet();
  });

  test("typing on the iPad is undone after someone made it and the words around it bold", () => {
    const w = open([p("one two three"), p("end")]);
    w.ipad({ type: "insert", at: point(w.session.ref(0), 5), text: "XY" });
    w.send();
    w.does((at) => ({ type: "toggleMark", range: range(at("one").ref, 0, 9), mark: "bold" }));
    w.types("abc", { after: "X" });
    w.read();
    expect(w.undo()).toBe("applied");
    expect(w.session.block(0).runs).toEqual([{ text: "one tabcwo", marks: [{ type: "bold" }] }, { text: " three" }]);
    w.meet();
  });
});

describe("the first characters of an empty paragraph, undone", () => {
  test.each(["read before the undo", "on its way at the undo"])("take nothing of what someone else typed after them: %s", (when) => {
    const w = open([p("above"), paragraph(null)]);
    w.ipad({ type: "insert", at: point(w.session.ref(1), 0), text: "XY" });
    w.send();
    w.types("abc", { after: "XY" });
    if (when === "read before the undo") w.read();
    expect(w.undo()).toBe("applied");
    w.meet();
    expect(w.texts()).toEqual(["above", "abc"]);
    expect(w.redo()).toBe("applied");
    w.meet();
    expect(w.texts()).toEqual(["above", "XYabc"]);
  });
});

describe("in code every key but the one that leaves it is typing, so its steps stay", () => {
  type World = ReturnType<typeof open>;
  const BODY = "one\n  two\nthree";
  const shown = (text: string) => text.replaceAll("\n", "\u2028");
  const inCode = (w: World, from: number, to = from) => range(w.session.ref(0), from, to);
  const steps: Record<string, [(w: World) => Edit, string]> = {
    Return: [(w) => ({ type: "split", at: inCode(w, 3).from }), "one\n\n  two\nthree"],
    "Tab at the caret": [(w) => ({ type: "indentCode", range: inCode(w, 3) }), "one  \n  two\nthree"],
    "Tab over lines": [(w) => ({ type: "indentCode", range: inCode(w, 0, 12) }), "  one\n    two\n  three"],
    "Shift-Tab": [(w) => ({ type: "outdentCode", range: inCode(w, 6) }), "one\ntwo\nthree"],
    "lines pasted over a line": [(w) => ({ type: "paste", range: inCode(w, 4, 9), text: "A\n\tB" }), "one\nA\n\tB\nthree"],
    "a deletion over lines": [(w) => ({ type: "delete", range: inCode(w, 2, 11) }), "onhree"],
  };
  test.each(Object.entries(steps).flatMap(([name, step]) => (["read", "crossed", "on its way"] as const).map((when) => [name, when, ...step] as const)))(
    "%s; their typing was %s at the undo",
    (_, when, edit, after) => {
      for (const id of [50, 200]) {
        const w = open([code(BODY), p("end")], id);
        w.ipad(edit(w));
        expect(w.texts()).toEqual([shown(after), "end"]);
        if (when !== "crossed") w.send();
        w.types("abc", { after: "hree" });
        if (when !== "on its way") w.read();
        expect(w.undo()).toBe("applied");
        w.meet();
        expect(w.texts()).toEqual([shown(`${BODY}abc`), "end"]);
        expect(w.redo()).toBe("applied");
        w.meet();
        expect(w.texts()).toEqual([shown(`${after}abc`), "end"]);
      }
    },
  );
  test("the first characters of empty code, undone, take nothing of what someone else typed after them", () => {
    const w = open([code(), p("end")]);
    w.ipad({ type: "insert", at: inCode(w, 0).from, text: "XY" });
    w.send();
    w.types("abc", { after: "XY" });
    w.read();
    expect(w.undo()).toBe("applied");
    w.meet();
    expect(w.texts()).toEqual(["abc", "end"]);
    expect(w.session.block(0).kind).toBe("codeBlock");
  });
});

describe("a step that must go takes the older ones with it, and the newer ones stay", () => {
  test("undo", () => {
    const w = open([p("one"), p("two"), p("end")]);
    w.ipad({ type: "insert", at: point(w.ref("one"), 3), text: " A" });
    w.ipad({ type: "split", at: point(w.ref("two"), 1) });
    w.ipad({ type: "insert", at: point(w.ref("one A"), 5), text: " B" });
    w.ipad({ type: "insert", at: point(w.ref("wo"), 0), text: "X" });
    w.send();
    w.types("abc", { after: "wo" });
    w.read();
    expect(w.state()).toEqual({ canUndo: true, canRedo: false });
    expect(w.undo()).toBe("applied");
    expect(w.texts()).toEqual(["one A B", "t", "woabc", "end"]);
    expect(w.undo()).toBe("applied");
    expect(w.texts()).toEqual(["one A", "t", "woabc", "end"]);
    expect(w.state()).toEqual({ canUndo: false, canRedo: true });
    expect(w.undo()).toBe("undo-unavailable");
    w.meet();
    expect(w.texts()).toEqual(["one A", "t", "woabc", "end"]);
  });

  test("redo: the ones it comes before, which were made after it", () => {
    const w = open([p("one"), p("two"), p("end")]);
    w.ipad({ type: "insert", at: point(w.ref("one"), 3), text: " A" });
    w.ipad({ type: "split", at: point(w.ref("two"), 1) });
    w.ipad({ type: "insert", at: point(w.ref("one A"), 5), text: " B" });
    for (let step = 0; step < 3; step++) expect(w.undo()).toBe("applied");
    w.send();
    w.types("abc", { after: "two" });
    w.read();
    expect(w.state()).toEqual({ canUndo: false, canRedo: true });
    expect(w.redo()).toBe("applied");
    expect(w.texts()).toEqual(["one A", "twoabc", "end"]);
    expect(w.state()).toEqual({ canUndo: true, canRedo: false });
    expect(w.redo()).toBe("undo-unavailable");
    w.meet();
  });

  test("the view is told when the last step goes, and not before", () => {
    const w = open([p("one"), p("two"), p("end")]);
    const states = () => w.session.deliveries.flatMap((delivery) => (delivery.type === "state" ? [delivery] : []));
    w.ipad({ type: "split", at: point(w.ref("one"), 1) });
    w.ipad({ type: "split", at: point(w.ref("two"), 1) });
    expect(states()).toHaveLength(1);
    w.send();
    w.types("abc", { after: "ne" });
    w.read();
    expect(states()).toHaveLength(1);
    w.types("abc", { after: "wo" });
    w.read();
    expect(states().slice(1)).toEqual([{ type: "state", canUndo: false, canRedo: false }]);
  });
});

describe("a step that made or removed blocks or things in the text goes once someone else typed there, and their words stay", () => {
  const ann = personMention("m1", { id: "u1", name: "Ann Example" }, "me");
  type World = ReturnType<typeof open>;
  type Case = [string, ContentNode[], (w: World) => Edit, { before: string } | { after: string }];
  const lines = [p("top one"), p("two"), p("three last")];
  /** From behind "top", or from another place in its line, to in front of "last" two lines below. */
  const over = (w: World, from = 3) => ({ from: point(w.ref("top one"), from), to: point(w.ref("three last"), 6) });
  const cases: Case[] = [
    ["Enter, in the new paragraph", [p("one two")], (w) => ({ type: "split", at: point(w.ref("one two"), 3) }), { after: "two" }],
    ["Enter, in the paragraph it divided", [p("one two")], (w) => ({ type: "split", at: point(w.ref("one two"), 3) }), { after: "one" }],
    ["Enter in a list", [list("one two")], (w) => ({ type: "split", at: point(w.ref("one two"), 3) }), { after: "two" }],
    ["Backspace that joined two paragraphs", [p("one"), p("two")], (w) => ({ type: "joinBackward", at: point(w.ref("two"), 0) }), { after: "two" }],
    ["Delete that joined two paragraphs", [p("one"), p("two")], (w) => ({ type: "joinForward", at: point(w.ref("one"), 3) }), { before: "one" }],
    ["Backspace that took a line out of its list", [list("one", "two")], (w) => ({ type: "joinBackward", at: point(w.ref("one"), 0) }), { after: "one" }],
    ["a paragraph made a heading", [p("one two")], (w) => ({ type: "setBlockType", at: point(w.ref("one two"), 0), blockType: "heading1" }), { after: "two" }],
    [
      "a heading of another size",
      [node("heading", { level: 1 }, content.text("one two"))],
      (w) => ({ type: "setBlockType", at: point(w.ref("one two"), 0), blockType: "heading2" }),
      { after: "two" },
    ],
    ["a paragraph made a bullet", [p("one two")], (w) => ({ type: "setBlockType", at: point(w.ref("one two"), 0), blockType: "bullet" }), { after: "two" }],
    ["an indented line", [list("one", "two")], (w) => ({ type: "indent", at: point(w.ref("two"), 0) }), { after: "two" }],
    [
      "an outdented line",
      [node("bulletList", {}, node("listItem", {}, p("one"), list("two")))],
      (w) => ({ type: "outdent", at: point(w.ref("two"), 0) }),
      { after: "two" },
    ],
    ["a paragraph made code", [p("one two")], (w) => ({ type: "setBlockType", at: point(w.ref("one two"), 0), blockType: "codeBlock" }), { after: "two" }],
    [
      "code made a paragraph",
      [code("one\ntwo")],
      (w) => ({ type: "setBlockType", at: point(w.ref("one\u2028two"), 0), blockType: "paragraph" }),
      { after: "two" },
    ],
    ["a line joined to code", [code("one"), p("two")], (w) => ({ type: "joinBackward", at: point(w.ref("two"), 0) }), { after: "two" }],
    ["Return that left code", [code("one\n\n")], (w) => ({ type: "split", at: point(w.ref("one\u2028\u2028"), 5) }), { after: "one" }],
    [
      "a deletion from code into a line below",
      [code("one\ntwo"), p("last")],
      (w) => ({ type: "delete", range: { from: point(w.ref("one\u2028two"), 5), to: point(w.ref("last"), 1) } }),
      { after: "ast" },
    ],
    ["a line put in a callout", [p("one two")], (w) => ({ type: "toggleCallout", at: point(w.ref("one two"), 0) }), { after: "two" }],
    [
      "a line taken out of the middle of a callout",
      [node("callout", { emoji: "🧭" }, p("one"), p("two"), p("three"))],
      (w) => ({ type: "toggleCallout", at: point(w.ref("two"), 0) }),
      { after: "two" },
    ],
    [
      "a callout divided by a line taken out of it, in the part that was copied",
      [node("callout", { emoji: "🧭" }, p("one and more"), p("two"), p("three"))],
      (w) => ({ type: "toggleCallout", at: point(w.ref("two"), 0) }),
      { after: "three" },
    ],
    ["a line made a toggle", [p("one two")], (w) => ({ type: "toggleDetails", at: point(w.ref("one two"), 0) }), { after: "two" }],
    [
      "a toggle taken away, in its title",
      [toggle("one two", p("inner"))],
      (w) => ({ type: "toggleDetails", at: point(w.ref("one two"), 0) }),
      { after: "two" },
    ],
    [
      "a toggle taken away, in what it held",
      [toggle("one two", p("inner"))],
      (w) => ({ type: "joinBackward", at: point(w.ref("one two"), 0) }),
      { after: "inn" },
    ],
    ["a line moved up", [p("one"), p("two")], (w) => ({ type: "moveBlock", range: range(w.ref("two"), 1), direction: "up" }), { after: "two" }],
    ["a list item moved down", [list("one", "two")], (w) => ({ type: "moveBlock", range: range(w.ref("one"), 1), direction: "down" }), { after: "one" }],
    ["pasted lines", [p("one two")], (w) => ({ type: "paste", range: range(w.ref("one two"), 3), text: "A\nB" }), { after: "two" }],
    ["a deletion over three lines, in what was left of the last one", lines, (w) => ({ type: "delete", range: over(w) }), { after: "last" }],
    ["a deletion over three lines, in what was left of the first one", lines, (w) => ({ type: "delete", range: over(w) }), { before: "top" }],
    ["a deletion from the start of a line into a later one", lines, (w) => ({ type: "delete", range: over(w, 0) }), { after: "last" }],
    ["a deletion over items of a list", [list("top one", "two", "three last", "four")], (w) => ({ type: "delete", range: over(w) }), { after: "last" }],
    ["typing over three lines", lines, (w) => ({ type: "replace", range: over(w), text: "XYZ" }), { after: "last" }],
    ["lines pasted over three lines, in the first", lines, (w) => ({ type: "paste", range: over(w), text: "A\nB\nC" }), { before: "top" }],
    ["lines pasted over three lines, in the last", lines, (w) => ({ type: "paste", range: over(w), text: "A\nB\nC" }), { after: "last" }],
    [
      "a mention, whose undo puts the text behind it back",
      [p("one @an two")],
      (w) => ({ type: "insertInline", range: range(w.ref("one @an two"), 4, 7), expected: "@an", inline: JSON.stringify(ann) }),
      { after: "two" },
    ],
    [
      "typing over a mention",
      [paragraph(null, "one ", node("userMention", { id: "m1", userId: "u1", name: "Ann Example" }), " two")],
      (w) => ({ type: "replace", range: range(w.ref("one \uFFFC two"), 4, 5), text: "X" }),
      { after: "two" },
    ],
  ];

  test.each(cases)("%s", (_, body, edit, where) => {
    const w = open([p("first"), ...body, p("end")]);
    w.ipad({ type: "insert", at: point(w.ref("first"), 5), text: "!" });
    w.ipad(edit(w));
    w.send();
    w.types("abc", where);
    w.read();
    const shown = w.texts();
    expect(shown.join("|")).toContain("abc");
    expect(w.state()).toEqual({ canUndo: false, canRedo: false });
    expect(w.undo()).toBe("undo-unavailable");
    expect(w.texts()).toEqual(shown);
    w.meet();
    expect(w.texts()).toEqual(shown);
  });

  test.each(cases.flatMap(([name, ...rest]) => [50, 200].map((id) => [name, id, ...rest] as const)))(
    "%s, crossed by their typing, with the client ID %i",
    (_, id, body, edit, where) => {
      const w = open([p("first"), ...body, p("end")], id);
      w.ipad(edit(w));
      w.types("abc", where);
      w.read();
      // Where the iPad had moved the text away, the page's session places their words again; here they are gone already.
      const shown = w.texts();
      const result = w.undo();
      if (shown.join("|").includes("abc")) {
        expect(result).toBe("undo-unavailable");
        expect(w.texts()).toEqual(shown);
      }
      w.meet();
    },
  );

  test.each(cases)("%s, undone: its redo goes", (_, body, edit, where) => {
    const w = open([p("first"), ...body, p("end")]);
    w.ipad(edit(w));
    expect(w.undo()).toBe("applied");
    w.send();
    w.types("abc", where);
    w.read();
    expect(w.state()).toEqual({ canUndo: false, canRedo: false });
    const shown = w.texts();
    expect(shown.join("|")).toContain("abc");
    expect(w.redo()).toBe("undo-unavailable");
    expect(w.texts()).toEqual(shown);
    w.meet();
  });

  test("a line moved past another stays while someone types in that one, and undo puts the line back", () => {
    const w = open([p("one"), p("two"), p("end")]);
    w.ipad({ type: "moveBlock", range: range(w.ref("two"), 1), direction: "up" });
    w.send();
    w.types("abc", { after: "one" });
    w.read();
    expect(w.undo()).toBe("applied");
    expect(w.texts()).toEqual(["oneabc", "two", "end"]);
    w.meet();
    expect(w.redo()).toBe("applied");
    expect(w.texts()).toEqual(["two", "oneabc", "end"]);
    w.meet();
  });

  test("a deletion over three lines stays while someone types in the line below it, and undo brings the three back", () => {
    const w = open([...lines, p("below")]);
    w.ipad({ type: "delete", range: over(w) });
    w.send();
    w.types("abc", { before: "below" });
    w.read();
    expect(w.undo()).toBe("applied");
    expect(w.texts()).toEqual(["top one", "two", "three last", "abcbelow"]);
    w.meet();
    w.types("def", { after: "below" });
    w.read();
    expect(w.redo()).toBe("applied");
    expect(w.texts()).toEqual(["toplast", "abcbelowdef"]);
    w.meet();
  });

  test("a deletion over three lines goes with the typing before it, and typing in another line after it stays", () => {
    const w = open([p("first"), ...lines, p("below")]);
    w.ipad({ type: "insert", at: point(w.ref("first"), 5), text: "!" });
    w.ipad({ type: "delete", range: over(w) });
    w.ipad({ type: "insert", at: point(w.ref("below"), 5), text: "?" });
    w.send();
    w.types("abc", { after: "last" });
    w.read();
    expect(w.undo()).toBe("applied");
    expect(w.texts()).toEqual(["first!", "toplastabc", "below"]);
    expect(w.undo()).toBe("undo-unavailable");
    expect(w.redo()).toBe("applied");
    expect(w.texts()).toEqual(["first!", "toplastabc", "below?"]);
    w.meet();
  });

  test("Enter whose paragraph was joined away and brought back by undo: typing in what came back counts", () => {
    const w = open([p("one two"), p("end")]);
    w.ipad({ type: "split", at: point(w.ref("one two"), 3) });
    w.ipad({ type: "joinBackward", at: point(w.ref(" two"), 0) });
    expect(w.undo()).toBe("applied");
    expect(w.texts()).toEqual(["one", " two", "end"]);
    w.send();
    w.types("abc", { after: " two" });
    w.read();
    expect(w.undo()).toBe("undo-unavailable");
    expect(w.texts()).toEqual(["one", " twoabc", "end"]);
    w.meet();
  });
});

describe("the iPad's typing goes from the history when someone else did more than type in its paragraph", () => {
  const ref = (at: (text: string) => { ref: string }) => at("XY").ref;
  const cases: [string, (at: (text: string) => { ref: string; at: number }) => EditIntent][] = [
    ["Enter that moved it", (at) => ({ type: "splitBlock", block: ref(at), offset: 2 })],
    ["a heading", (at) => ({ type: "setBlockType", block: ref(at), blockType: "heading", level: 1 })],
    ["a bullet", (at) => ({ type: "convertToList", block: ref(at), listType: "bulletList" })],
    ["a line break in it", (at) => ({ type: "insertHardBreak", block: ref(at), offset: 2 })],
    ["another alignment", (at) => ({ type: "setBlockAttribute", block: ref(at), key: "textAlign", value: "center" })],
    ["joined to the paragraph above", (at) => ({ type: "backspaceAtBlockStart", block: ref(at) })],
    ["deleted", (at) => ({ type: "deleteBlock", block: ref(at) })],
  ];
  test.each(cases)("%s", (_, intent) => {
    const w = open([p("first"), p("one two"), p("end")]);
    w.ipad({ type: "insert", at: point(w.ref("one two"), 3), text: "XY" });
    w.ipad({ type: "insert", at: point(w.ref("end"), 3), text: "!" });
    w.send();
    w.does(intent);
    w.read();
    expect(w.undo()).toBe("applied");
    const shown = w.texts();
    expect(shown.at(-1)).toBe("end");
    expect(w.undo()).toBe("undo-unavailable");
    expect(w.texts()).toEqual(shown);
    w.meet();
  });

  test("Enter behind it did not move it: it stays", () => {
    const w = open([p("one two"), p("end")]);
    w.ipad({ type: "insert", at: point(w.ref("one two"), 3), text: "XY" });
    w.send();
    w.does((at) => ({ type: "splitBlock", block: at("two").ref, offset: 9 }));
    w.read();
    expect(w.undo()).toBe("applied");
    expect(w.texts()).toEqual(["one two", "", "end"]);
    w.meet();
  });
});

describe("faults of Yjs 13.6.33 that lose text when a step is undone", () => {
  test("typing whose copy merged with the text beside it: only the typing goes, also without anyone else", () => {
    const w = open([p("one two three"), p("end")]);
    w.ipad({ type: "insert", at: point(w.session.ref(0), 8), text: "XY" });
    // The first undo writes "three" again, right behind "XY": Yjs joins the two. The second writes them again as one.
    w.ipad({ type: "delete", range: range(w.session.ref(0), 10, 15) });
    expect(w.undo()).toBe("applied");
    w.ipad({ type: "delete", range: range(w.session.ref(0), 8, 15) });
    expect(w.undo()).toBe("applied");
    expect(w.texts()).toEqual(["one two XYthree", "end"]);
    expect(w.undo()).toBe("applied");
    expect(w.texts()).toEqual(["one two three", "end"]);
    expect(w.redo()).toBe("applied");
    expect(w.redo()).toBe("applied");
    expect(w.texts()).toEqual(["one two ", "end"]);
    w.meet();
  });

  /** A line joined to the one above it, with a letter of theirs in the middle of what the iPad deleted and brought back. */
  const joined = () => {
    const w = open([p("above"), p("abcdef"), p("end")]);
    w.ipad({ type: "delete", range: range(w.ref("abcdef"), 2, 4) });
    w.types("z", { after: "abc" });
    expect(w.undo()).toBe("applied");
    // Their letter stands in the middle of what the iPad had deleted, behind the copy its undo wrote.
    w.meet();
    expect(w.texts()).toEqual(["above", "abcdzef", "end"]);
    w.ipad({ type: "joinBackward", at: point(w.ref("abcdzef"), 0) });
    expect(w.texts()).toEqual(["aboveabcdzef", "end"]);
    return w;
  };

  test("an item that Yjs would split while it restores the text around it comes back whole", () => {
    const w = joined();
    expect(w.undo()).toBe("applied");
    // Their letter stands where they typed it: between the two that the iPad had deleted at that moment.
    expect(w.texts()).toEqual(["above", "abczdef", "end"]);
    w.meet();
    expect(w.redo()).toBe("applied");
    expect([...w.texts()[0]].sort().join("")).toBe([..."aboveabcdzef"].sort().join(""));
    w.meet();
  });

  test("a step that would bring back less than it deleted is refused, and the page stays as it was", () => {
    const w = joined();
    const results: StepResult["status"][] = [];
    const { context } = w.session;
    // Yjs as it is, without the split before the step (`splitAtCopies`): the check behind it has to hold alone.
    const { doc } = w.session;
    const on = doc.on.bind(doc);
    doc.on = ((name: "update", listener: () => void) => ((name as string) === "beforeTransaction" ? listener : on(name, listener))) as typeof doc.on;
    const step = context.step.bind(context);
    context.step = (direction) => {
      const result = step(direction);
      results.push(result.status);
      return result;
    };
    expect(w.undo()).toBe("undo-unavailable");
    expect(results).toEqual(["diverged"]);
    expect(w.texts()).toEqual(["aboveabcdzef", "end"]);
    expect(w.state()).toEqual({ canUndo: false, canRedo: false });
    w.meet();
    expect(w.texts()).toEqual(["aboveabcdzef", "end"]);
  });
});
