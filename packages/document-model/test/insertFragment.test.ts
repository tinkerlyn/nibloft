import { describe, expect, it, test } from "vitest";
import * as Y from "yjs";
import { bindDocument, COPY_LIMIT, DOCUMENT_EDIT_ORIGIN, readFragment, type CleanFragment, type DocumentBinding, type EditIntent } from "../src/index";
import { meet, ORDERS, type Edit } from "./meet-fixture";
import {
  body,
  bullets,
  code,
  divider,
  FAMILIES,
  heading,
  isCard,
  item,
  lineOf,
  open,
  p,
  pageOf,
  quote,
  randomPage,
  stored,
  textBlocks,
  toDo,
  toDos,
  toggle,
  type Node,
  type Part,
} from "./ranges-fixture";
import { flat, idsOf, LINE_BREAK, random, units } from "./written-fixture";
import { PAGES, reworded, scene } from "./written-scene";

/**
 * Copied content put in a page (`insertFragment`): what the edit tells of itself, what stays where it is, what is refused
 * and what someone else's typing beside it comes to. That the page looks as it does after the web's own paste is the
 * web's `documentModelPaste.test.ts`; what is read of a pasteboard at all, `fragment.test.ts`.
 */

const rules = { address: (href: string) => href, repeat: (rule: string) => rule, page: () => null };
const raw = (part: Part): unknown => {
  if (typeof part === "string") return { type: "text", text: part };
  if ("text" in part) return { type: "text", text: part.text, marks: Object.keys(part.marks).map((type) => ({ type })) };
  const [type, attrs, ...content] = part;
  return { type, attrs, ...(content.length && { content: content.map(raw) }) };
};
/** Content cut open at its start and end as deep as given. */
const fragment = (openStart: number, openEnd: number, ...content: Part[]): CleanFragment =>
  readFragment({ version: 1, openStart, openEnd, content: content.map(raw) }, rules)!;
type At = readonly [block: number, offset: number];
function paste(model: DocumentBinding, from: At, to: At, content: CleanFragment, revision = model.project().revision) {
  const blocks = textBlocks(model);
  const at = ([block, offset]: At) => ({ block: blocks[block]!.ref, offset });
  return model.apply({ type: "insertFragment", range: { from: at(from), to: at(to) }, fragment: content }, revision);
}
const date: Node = ["dateMention", { date: "2026-12-31" }];

/** What is pasted, what it shows unit by unit, and the text the edit gives for it. */
const FRAGMENTS: [fragment: CleanFragment, units: string[], text: string][] = [
  [fragment(1, 1, p("yz")), ["y", "z"], "yz"],
  [fragment(1, 1, p("y"), p("z")), ["y", "z"], "y\nz"],
  [fragment(0, 0, heading("y"), bullets(item(p("z")))), ["y", "z"], "y\nz"],
  [fragment(3, 3, bullets(item(p("y")), item(p("z")))), ["y", "z"], "y\nz"],
  [fragment(1, 1, p("y", date, ["hardBreak", {}], "z")), ["y", "<dateMention>", LINE_BREAK, "z"], "y\ufffc\u2028z"],
  [fragment(0, 0, divider), [], ""],
  [fragment(0, 0, code("y\nz")), ["y", LINE_BREAK, "z"], "y\u2028z"],
  [fragment(1, 1, code("y\nz"), p("y")), ["y", LINE_BREAK, "z", "y"], "y\u2028z\ny"],
  [fragment(3, 1, toDos(toDo(true, p("y"))), quote(p("z")), p("y")), ["y", "z", "y"], "y\nz\ny"],
  [fragment(2, 0, toggle("y", p("z")), divider), ["y", "z"], "y\nz"],
];

function check(nodes: Node[], [first, start]: At, [last, end]: At, [content, put, text]: (typeof FRAGMENTS)[number]) {
  const { doc, model, history, ids, told, places } = scene(nodes);
  const line = textBlocks(model).map(({ length }) => length);
  const upTo = (index: number) => line.slice(0, index).reduce((sum, length) => sum + length, 0);
  const [from, to] = [upTo(first) + start, upTo(last) + end];
  const before = ids();
  const shows = () => [...units(doc).values()];
  const shown = shows();
  const clock = Y.getState(doc.store, doc.clientID);
  const written = told(() => expect(paste(model, [first, start], [last, end], content)).toMatchObject({ ok: true, text }));
  const after = [...shown.slice(0, from), ...put, ...shown.slice(to)];
  expect(shows()).toEqual(after);
  // What was pasted is told as typed, at its place, and each other unit stands for the one the page had there.
  const typed = written.typed.flatMap(idsOf);
  expect(typed).toEqual(ids().slice(from, from + put.length));
  const left = [...before.slice(0, from), ...before.slice(to)];
  const now = places();
  expect([...now.slice(0, from), ...now.slice(from + put.length)]).toEqual(left);
  const copied = new Set(written.copies.flatMap(idsOf));
  const inserted = ids().filter((id) => Number(id.split(":")[1]) >= clock && id.startsWith(`${doc.clientID}:`));
  expect(new Set([...typed, ...copied])).toEqual(new Set(inserted));
  expect([written.gone, written.undone]).toEqual([[], false]);

  // An undo that brings back what went tells of copies; one that only takes the paste out has none to tell of.
  const undone = told(() => history.undo());
  expect(undone.undone).toBe(undone.copies.length > 0);
  expect([shows(), places()]).toEqual([shown, before]);
  told(() => history.redo());
  expect(shows()).toEqual(after);
  expect(places()).toEqual([...left.slice(0, from), ...typed, ...left.slice(from)]);
  model.destroy();
  history.destroy();
}

describe.each(Object.entries(PAGES))("%s", (_, letters) => {
  const families = Object.keys(FAMILIES).filter((name) => !name.startsWith("code"));
  it.each(families)("pasted, copied and removed are told apart, and undone: %s", (first) => {
    let turn = 0;
    const inside = reworded([p("x"), FAMILIES[first]!("alpha"), p("x")], letters());
    const block = inside.words.indexOf("alpha");
    const ranges = [
      [0, 0],
      [1, 1],
      [2, 2],
      [3, 3],
      [1, 2],
      [0, 3],
    ] as const;
    for (const [at, [start, end]] of ranges.entries())
      for (const [index, content] of FRAGMENTS.entries())
        if ((at + index + families.indexOf(first)) % 2) check(inside.nodes, [block, start], [block, end], content);
    for (const last of Object.keys(FAMILIES)) {
      const { nodes, words } = reworded([p("x"), FAMILIES[first]!("alpha"), quote(p("middle")), FAMILIES[last]!("omega"), p("x")], letters());
      const across = [
        [1, 1],
        [3, 0],
        [0, 1],
        [0, 3],
      ] as const;
      for (const [start, end] of across.filter((_, index) => (index + Math.floor(turn / 2)) % 2))
        check(nodes, [words.indexOf("alpha"), start], [words.indexOf("omega"), end], FRAGMENTS[turn++ % FRAGMENTS.length]!);
    }
  });
});

const page = (...nodes: Node[]) => {
  const doc = open(pageOf(...nodes));
  const seen = { transactions: 0 };
  const model = bindDocument(body(doc), undefined, { trailingParagraph: true });
  doc.on("afterTransaction", () => seen.transactions++);
  return { doc, model, seen, now: () => stored(body(doc)) };
};

describe("what stays where it is", () => {
  const two = fragment(1, 1, p("one"), p("two"));
  test("one line pasted into a line writes only its own letters, in one transaction", () => {
    const { doc, model, seen, now } = page(heading("alpha"), p("after"));
    const [block, text] = [body(doc).get(0), (body(doc).get(0) as Y.XmlElement).get(0)];
    const clock = Y.getState(doc.store, doc.clientID);
    expect(paste(model, [0, 2], [0, 3], fragment(1, 1, p("XY")))).toMatchObject({ ok: true, inserted: [], removed: [] });
    expect(now()).toEqual([["heading", { level: 2, blockId: "id-alpha" }, "alXYha"], p("after")]);
    expect([body(doc).get(0), (body(doc).get(0) as Y.XmlElement).get(0)]).toEqual([block, text]);
    expect(Y.getState(doc.store, doc.clientID) - clock).toBe(2);
    expect(seen.transactions).toBe(1);
  });
  test("the longer part of a line that is cut stays, with the block; one ID is on one block", () => {
    for (const [offset, kept] of [
      [1, 1],
      [4, 0],
    ] as const) {
      const { doc, model, now } = page(["paragraph", { blockId: "id-alpha", color: "red" }, "alpha"], p("after"));
      const block = body(doc).get(0);
      expect(paste(model, [0, offset], [0, offset], two)).toMatchObject({ ok: true });
      expect(body(doc).get(kept)).toBe(block);
      const [first, second] = now() as Node[];
      expect([first!.slice(2), second!.slice(2)]).toEqual([["alpha".slice(0, offset) + "one"], ["two" + "alpha".slice(offset)]]);
      expect([first![1].blockId, second![1].blockId].filter(Boolean)).toEqual(["id-alpha"]);
      // On the web the first one has the look of the line, and the last one that of what was copied.
      expect([first![1].color, second![1].color]).toEqual(["red", undefined]);
    }
  });
  test("whole blocks between two lines leave both", () => {
    const { doc, model, now } = page(p("alpha"), p(), p("omega"));
    const [first, last] = [body(doc).get(0), body(doc).get(2)];
    expect(paste(model, [1, 0], [1, 0], fragment(0, 0, heading("title"), divider, bullets(item(p("one")))))).toMatchObject({ ok: true });
    expect(now()).toEqual([p("alpha"), ["heading", { level: 2 }, "title"], divider, bullets(item(p("one"))), p("omega")]);
    expect([body(doc).get(0), body(doc).get(4)]).toEqual([first, last]);
  });
  test("a card beside the paste stays, and a range over one is refused", () => {
    const card: Node = ["table", {}, ["tableRow", {}, ["tableCell", {}, p("cell")]]];
    const { doc, model, seen } = page(card, p("alpha"), card, p("omega"));
    const cards = [body(doc).get(0), body(doc).get(2)];
    expect(paste(model, [0, 2], [0, 2], two)).toMatchObject({ ok: true });
    expect([body(doc).get(0), body(doc).get(3)]).toEqual(cards);
    const bytes = Y.encodeStateAsUpdate(doc);
    const refs = flat(model.project().blocks).filter(({ kind }) => kind === "opaque-block");
    expect(paste(model, [0, 2], [2, 2], two)).toEqual({ ok: false, reason: "protected-content", block: refs[1]!.ref });
    expect([seen.transactions, Y.encodeStateAsUpdate(doc)]).toEqual([1, bytes]);
  });
  test("who edited last is written on the lines that were pasted or changed, and on no other", () => {
    const doc = open(pageOf(p("before"), p("alpha"), p("omega"), p("after")));
    const model = bindDocument(body(doc), { user: { id: "u-1", name: "Ann" }, now: () => 7 }, { trailingParagraph: true });
    expect(paste(model, [1, 2], [2, 2], fragment(1, 1, p("x"), quote(p("y")), p("z")))).toMatchObject({ ok: true });
    const by = textBlocks(model).map((block) => [lineOf(block), block.attrs.editedBy ?? null]);
    expect(by).toEqual([
      ["before", null],
      ["alx", "u-1"],
      ["y", "u-1"],
      ["zega", "u-1"],
      ["after", null],
    ]);
  });
  test("a page that ends in what was pasted gets an empty line below it", () => {
    const { model, now } = page(p());
    expect(paste(model, [0, 0], [0, 0], fragment(0, 0, bullets(item(p("one")))))).toMatchObject({ ok: true });
    expect(now()).toEqual([bullets(item(p("one"))), p()]);
  });
});

describe("lines from inside a quote, a callout or a list go on in the one they are pasted into", () => {
  const box = (emoji: string, ...lines: Node[]): Node => ["callout", { emoji }, ...lines];
  const [one, two] = [p("one"), p("two")];
  test.each<[name: string, into: Node, content: CleanFragment, after: Node]>([
    ["a word at the start of a quoted line", quote(two), fragment(2, 2, quote(p("x"))), quote(p("xtwo"))],
    ["a quoted line with its line break", quote(two), fragment(2, 2, quote(one, p())), quote(one, two)],
    ["a line of a callout", box("🧭", two), fragment(2, 2, box("🧭", one, p())), box("🧭", one, two)],
    ["a callout that looks different is another one", box("🧭", two), fragment(2, 2, box("🔥", one)), box("🧭", box("🔥", p("onetwo")))],
    ["a quote that was copied whole is another one", quote(two), fragment(0, 0, quote(one)), quote(quote(one), two)],
    ["items of a list", bullets(item(two)), fragment(3, 3, bullets(item(one), item(p()))), bullets(item(one), item(two))],
    ["a word of an item", bullets(item(two)), fragment(3, 3, bullets(item(p("x")))), bullets(item(p("xtwo")))],
    [
      "to-dos, each with its tick",
      toDos(toDo(false, two)),
      fragment(3, 3, toDos(toDo(true, one), toDo(false, p()))),
      toDos(toDo(false, one), toDo(false, two)),
    ],
    ["the items of a quoted list", quote(bullets(item(two))), fragment(4, 4, quote(bullets(item(one), item(p())))), quote(bullets(item(one), item(two)))],
    ["quoted lines in a quoted list", quote(bullets(item(two))), fragment(2, 2, quote(one, p())), quote(bullets(item(one, two)))],
  ])("%s", (_, into, content, after) => {
    const { model, now } = page(into, p("end"));
    expect(paste(model, [0, 0], [0, 0], content)).toMatchObject({ ok: true });
    expect(now()).toEqual([after, p("end")]);
  });
});

describe("toggles", () => {
  const nested = toggle("one", p("two"), bullets(item(p("three"), toggle("four", quote(p("five"))))));
  const pasted = (content: CleanFragment, into: Node[] = [p("ab"), p("end")], at = 1) => {
    const { model, now } = page(...into);
    expect(paste(model, [0, at], [0, at], content)).toMatchObject({ ok: true });
    return now();
  };
  const summary = (value: string): Node => ["detailsSummary", {}, value];
  const box = (...held: Node[]): Node => ["detailsContent", {}, ...held];
  const cut = (...parts: Node[]): Node => ["details", {}, ...parts];
  test("a whole one goes between the parts of a line, or in the place of an empty one, with those inside it", () => {
    expect(pasted(fragment(0, 0, nested))).toEqual([p("a"), nested, p("b"), p("end")]);
    expect(pasted(fragment(0, 0, nested), [p(), p("end")], 0)).toEqual([nested, p("end")]);
    // At the end of the page the web puts an empty line below it.
    expect(pasted(fragment(0, 0, nested), [p()], 0)).toEqual([nested, p()]);
  });
  // Without its title it is a toggle with an empty one, and without its lines it holds what comes after.
  test.each<[string, CleanFragment, Node[]]>([
    ["a piece of a title", fragment(2, 2, cut(summary("x"))), [p("axb")]],
    ["from its title to a line in it", fragment(2, 3, toggle("x", p("y"))), [p("a"), toggle("x", p("yb"))]],
    ["from a line above to a line in it", fragment(1, 3, p("x"), toggle("y", p("z"))), [p("ax"), toggle("y", p("zb"))]],
    ["from a line above to its title", fragment(1, 2, p("x"), cut(summary("y"))), [p("ax"), cut(summary("yb"), box(p()))]],
    ["the end of what it holds", fragment(3, 1, cut(box(p("x"), p("y"))), p("z")), [p("a"), cut(["detailsSummary", {}], box(p("x"), p("y"))), p("zb")]],
  ])("cut open: %s", (_, content, after) => {
    expect(pasted(content)).toEqual([...after, p("end")]);
  });
  test("lines of one toggle go on in another one, and those of a title in a title", () => {
    const into = [toggle("title", p("held")), p("end")];
    const { model, now } = page(...into);
    expect(paste(model, [1, 0], [1, 0], fragment(3, 3, ["details", {}, ["detailsContent", {}, p("one"), p()]]))).toMatchObject({ ok: true });
    expect(paste(model, [0, 0], [0, 0], fragment(2, 2, ["details", {}, summary("a ")]))).toMatchObject({ ok: true });
    expect(now()).toEqual([toggle("a title", p("one"), p("held")), p("end")]);
  });
  test("a line break is a space in a title, and what no title can hold leaves it whole", () => {
    const into = [toggle("ab", p("held")), p("end")];
    expect(pasted(fragment(1, 1, code("x\ny")), into)).toEqual([toggle("ax yb", p("held")), p("end")]);
    // The web puts the mention in a line below: the toggle keeps a title of text.
    const [first] = pasted(fragment(1, 1, p("x", date, "y")), into);
    expect(JSON.stringify((first as Node)[2])).not.toContain("dateMention");
  });
  test("what a stranger wrote is never a broken one", () => {
    const [title, held, mention] = [summary("t"), box(p("h")), ["userMention", { userId: "u", name: "Ann" }] as Node];
    const hostile: Node[][] = [
      [title, title, held],
      [held, title],
      [title, held, held],
      [["detailsSummary", {}, "t", mention], held],
      [title, p("x"), held],
      [title],
      [held],
    ];
    for (const content of hostile) {
      for (const [openStart, openEnd] of [
        [0, 0],
        [2, 2],
        [9, 9],
      ] as const) {
        const copied = fragment(openStart, openEnd, ["details", { level: 1 }, ...content]);
        for (const into of [
          [p("ab"), p("end")],
          [bullets(item(p("ab"))), p("end")],
        ]) {
          const { doc, model } = page(...into);
          expect(paste(model, [0, 1], [0, 1], copied)).toMatchObject({ ok: true });
          for (const node of body(doc).querySelectorAll("details") as Y.XmlElement[]) {
            expect(node.toArray().map((child) => (child as Y.XmlElement).nodeName)).toEqual(["detailsSummary", "detailsContent"]);
          }
          expect(flat(model.project().blocks).filter(isCard)).toEqual([]);
        }
      }
    }
  });
  test("a toggle that a paste goes over keeps its own title and box", () => {
    const { doc, model, now } = page(p("ab"), toggle("title", p("held"), p("more")), p("end"));
    const parts = () => (body(doc).querySelectorAll("details") as Y.XmlElement[]).flatMap((node) => node.toArray());
    const before = parts();
    expect(paste(model, [0, 1], [2, 2], fragment(1, 1, p("x"), p("y")))).toMatchObject({ ok: true });
    for (const [index, part] of parts().entries()) expect(part).toBe(before[index]);
    expect(now()).toEqual([p("ax"), p("yld"), toggle("", p("more")), p("end")]);
  });
});

test.each([
  ["a line", p],
  ["code", code],
])("the page can hold a text of any length beside what is pasted: %s", (_, block) => {
  const long = "x".repeat(200_000);
  const { model, doc } = page(p("alpha"), block(long), p("end"));
  expect(paste(model, [0, 2], [0, 2], fragment(1, 1, p("y"), p("z")))).toMatchObject({ ok: true });
  expect(textBlocks(model).map(({ length }) => length)).toEqual([3, 4, 200_000, 3]);
  expect(units(doc).size).toBe(200_010);
});

describe("refusals write nothing", () => {
  const word = fragment(1, 1, p("x"));
  const refuses = (nodes: Node[], act: (model: DocumentBinding) => unknown) => {
    const { doc, model, seen } = page(...nodes);
    const bytes = Y.encodeStateAsUpdate(doc);
    const result = act(model);
    expect([seen.transactions, Y.encodeStateAsUpdate(doc)]).toEqual([0, bytes]);
    return result;
  };
  test("a range the wrong way round, past the end, in half a character, or of a block that is gone", () => {
    const nodes = [p("alpha"), p("😀")];
    const run = (from: At, to: At) => refuses(nodes, (model) => paste(model, from, to, word));
    for (const [from, to] of [
      [
        [1, 0],
        [0, 0],
      ],
      [
        [0, 3],
        [0, 2],
      ],
      [
        [0, 0],
        [0, 6],
      ],
      [
        [0, -1],
        [0, 0],
      ],
      [
        [0, 0.5],
        [0, 1],
      ],
      [
        [0, 0],
        [1, 1],
      ],
    ] as const)
      expect(run(from, to)).toEqual({ ok: false, reason: "invalid-range" });
    const gone: EditIntent = { type: "insertFragment", range: { from: { block: "none", offset: 0 }, to: { block: "none", offset: 0 } }, fragment: word };
    expect(refuses(nodes, (model) => model.apply(gone, model.project().revision))).toEqual({ ok: false, reason: "missing-block" });
    expect(refuses(nodes, (model) => paste(model, [0, 0], [0, 0], word, model.project().revision - 1))).toMatchObject({ ok: false });
  });
  test("code takes plain text only", () => {
    expect(refuses([code("alpha"), p("omega")], (model) => paste(model, [0, 1], [1, 2], word))).toEqual({ ok: false, reason: "unsupported-structure" });
  });
  test("deeper nesting than a page can have", () => {
    const nested = (depth: number, line: Node): Node => (depth ? quote(nested(depth - 1, line)) : line);
    const run = (depth: number) => paste(page(nested(depth, p("alpha")), p("end")).model, [0, 2], [0, 2], fragment(0, 0, nested(60, p("x"))));
    expect(run(60)).toMatchObject({ ok: true });
    expect(refuses([nested(70, p("alpha")), p("end")], (model) => paste(model, [0, 2], [0, 2], fragment(0, 0, nested(60, p("x")))))).toEqual({
      ok: false,
      reason: "unsupported-structure",
    });
  });
  test("more than one update can carry, with what it has to copy", () => {
    const long = fragment(1, 1, p("x".repeat(COPY_LIMIT / 2)), p("y"));
    const run = (length: number) => (model: DocumentBinding) => paste(model, [0, length], [0, length], long);
    // The longer part of the line stays, so the shorter one is copied with the paste.
    expect(run(1000)(page(p("a".repeat(2000))).model)).toMatchObject({ ok: true });
    expect(refuses([p("a".repeat(COPY_LIMIT))], run(COPY_LIMIT / 2))).toEqual({ ok: false, reason: "unsupported-structure", tooLarge: true });
  });
  test("more than one update can carry of marks and addresses, which weigh less than they take", () => {
    const colours = ["textColor", "highlight"].map((type) => ({ type, attrs: { color: "red" } }));
    const marks = [...["bold", "italic", "underline", "strike"].map((type) => ({ type })), ...colours];
    const runs = (count: number) =>
      Array.from({ length: count }, (_, index) => ({
        type: "text",
        text: "x",
        marks: index % 2 ? marks : [{ type: "link", attrs: { href: "https://a.example" } }],
      }));
    const marked = (count: number, open: number) =>
      readFragment({ version: 1, openStart: open, openEnd: open, content: [{ type: "paragraph", content: runs(count) }] }, rules)!;
    // In a line of the page, and as a block of its own.
    for (const open of [1, 0]) {
      expect(paste(page(p("alpha")).model, [0, 2], [0, 2], marked(100, open))).toMatchObject({ ok: true });
      expect(refuses([p("alpha")], (model) => paste(model, [0, 2], [0, 2], marked(500, open)))).toEqual({
        ok: false,
        reason: "unsupported-structure",
        tooLarge: true,
      });
    }
  });
});

/** The same blocks with every toggle one of a later version, which is a card. */
const later = ([name, attrs, ...content]: Node): Node => [
  name,
  name === "details" ? { ...attrs, futureAttribute: 1 } : attrs,
  ...content.map((part): Part => (typeof part === "string" || "text" in part ? part : later(part))),
];
/** `PASTE_SEEDS=5000` tries more pages. */
it("random copies put over random ranges of pages with cards leave the rest as it is, or name a card in the way", () => {
  const { env } = (globalThis as typeof globalThis & { process: { env: Record<string, string | undefined> } }).process;
  const seeds = Number(env.PASTE_SEEDS ?? 600);
  const totals = { made: 0, refused: 0 };
  const copying = { ...rules, label: String, opaque: () => "?", card: () => "[card]", pageAddress: String, pageTitle: () => undefined };
  const textOf = (model: DocumentBinding) => textBlocks(model).map(lineOf).join("");
  for (let seed = 1; seed <= seeds; seed++) {
    const r = random(seed);
    // Every other seed has toggles, on a page where they are cards or not.
    const [toggles, shown] = [seed % 2 === 0, seed % 4 === 0];
    const [from, into] = [randomPage(r, toggles), randomPage(r, toggles)];
    const [source, target] = [page(...from), page(...(shown ? into : into.map(later)))];
    const spot = (model: DocumentBinding) => {
      const known = textBlocks(model).filter((block) => !isCard(block));
      const first = r(known.length);
      const last = first + r(Math.min(4, known.length - first));
      const from = r(known[first]!.length + 1);
      const to = first === last ? from + r(known[first]!.length - from + 1) : r(known[last]!.length + 1);
      return { from: { block: known[first]!.ref, offset: from }, to: { block: known[last]!.ref, offset: to } };
    };
    const { doc, model, seen, now } = target;
    const history = new Y.UndoManager(body(doc), { trackedOrigins: new Set([DOCUMENT_EDIT_ORIGIN]), captureTimeout: 0 });
    const cards = () =>
      flat(model.project().blocks)
        .filter(isCard)
        .map(({ ref }) => ref);
    for (let turn = 0; turn < 3; turn++) {
      const copied = source.model.copy(spot(source.model), copying);
      if (!copied) continue;
      const content = readFragment(JSON.parse(copied.fragment), rules)!;
      const range = spot(model);
      const [before, bytes, stands, all, transactions] = [cards(), Y.encodeStateAsUpdate(doc), now(), textBlocks(model), seen.transactions];
      const result = model.apply({ type: "insertFragment", range, fragment: content }, model.project().revision);
      const label = `seed ${seed}, turn ${turn}`;
      if (!result.ok) {
        totals.refused++;
        expect(result, label).toEqual({ ok: false, reason: "protected-content", block: result.block });
        expect(before, label).toContain(result.block);
        expect([seen.transactions, Y.encodeStateAsUpdate(doc)], label).toEqual([transactions, bytes]);
        continue;
      }
      totals.made++;
      expect(cards(), label).toEqual(before);
      const made = body(doc).querySelectorAll("details") as Y.XmlElement[];
      if (!toggles) expect(made, label).toEqual([]);
      for (const node of made)
        expect(
          node.toArray().map((child) => (child as Y.XmlElement).nodeName),
          label,
        ).toEqual(["detailsSummary", "detailsContent"]);
      const [start, end] = [range.from, range.to].map(({ block }) => all.findIndex(({ ref }) => ref === block)) as [number, number];
      const rest = [all.slice(0, start).map(lineOf).join("") + lineOf(all[start]!).slice(0, range.from.offset), lineOf(all[end]!).slice(range.to.offset)];
      expect(textOf(model), label).toBe(
        rest[0]! +
          result.text!.replaceAll("\n", "") +
          rest[1]! +
          all
            .slice(end + 1)
            .map(lineOf)
            .join(""),
      );
      const after = now();
      history.undo();
      expect(now(), label).toEqual(stands);
      history.redo();
      expect(now(), label).toEqual(after);
    }
    for (const { model } of [source, target]) model.destroy();
    history.destroy();
  }
  expect(Math.min(totals.made, totals.refused * 5)).toBeGreaterThan(seeds);
}, 600_000);

describe("beside someone else's typing, unseen", () => {
  const nodes = [p("before"), p("alpha"), p("omega"), p("after")];
  const at = (model: DocumentBinding, line: string) => textBlocks(model).findIndex((block) => lineOf(block) === line);
  const pasted =
    (from: readonly [string, number], to: readonly [string, number], content: CleanFragment): Edit =>
    ({ model }) =>
      paste(model, [at(model, from[0]), from[1]], [at(model, to[0]), to[1]], content);
  const [one, two] = [fragment(1, 1, p("Xy")), fragment(1, 1, p("Xy"), p("Zz"))];
  describe.each(ORDERS)("%s", (order) => {
    it.each([false, true])("their words stay before, in what is kept of the line, and after (app closed in between: %s)", (closed) => {
      const inLine = (place: readonly [string, number]) => meet(nodes, order, pasted(["alpha", 2], ["alpha", 3], one), place, closed);
      expect(inLine(["alpha", 1])).toEqual(["before", "a[P]lXyha", "omega", "after"]);
      expect(inLine(["alpha", 4])).toEqual(["before", "alXyh[P]a", "omega", "after"]);
      const cut = (place: readonly [string, number]) => meet(nodes, order, pasted(["alpha", 4], ["alpha", 4], two), place, closed);
      expect(cut(["alpha", 1])).toEqual(["before", "a[P]lphXy", "Zza", "omega", "after"]);
      expect(cut(["before", 3])).toEqual(["bef[P]ore", "alphXy", "Zza", "omega", "after"]);
      const over = (place: readonly [string, number]) => meet(nodes, order, pasted(["alpha", 2], ["omega", 2], two), place, closed);
      expect(over(["alpha", 1])).toEqual(["before", "a[P]lXy", "Zzega", "after"]);
      expect(over(["omega", 4])).toEqual(["before", "alXy", "Zzeg[P]a", "after"]);
      expect(over(["after", 1])).toEqual(["before", "alXy", "Zzega", "a[P]fter"]);
    });
  });
});
