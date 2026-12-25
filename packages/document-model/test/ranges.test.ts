import { describe, expect, it, test } from "vitest";
import * as Y from "yjs";
import { bindDocument, DOCUMENT_EDIT_ORIGIN, UNDO_LIMIT, type EditIntent } from "../src/index";
import {
  across,
  around,
  BETWEEN,
  body,
  bullets,
  callout,
  divider,
  FAMILIES,
  heading,
  item,
  lineOf,
  lines,
  numbers,
  open,
  p,
  pageOf,
  quote,
  stored,
  textBlocks,
  toDo,
  toDos,
  type Node,
  type Part,
} from "./ranges-fixture";
import { encodeSubtree } from "./fixtures";
import { flat, random } from "./written-fixture";

/**
 * Deleting and typing over a range that starts in one block and ends in another. That the page ends up as the web's own
 * editor leaves it is compared in `apps/web/test/documentModelRanges.test.ts`; here is what stays in place and what is
 * written, for each kind of block at each end, and what is refused.
 */

const NAMES = Object.keys(FAMILIES);

function scene(...nodes: Node[]) {
  const doc = open(pageOf(...nodes));
  const model = bindDocument(body(doc), undefined, { trailingParagraph: true });
  const history = new Y.UndoManager(body(doc), { trackedOrigins: new Set([DOCUMENT_EDIT_ORIGIN]), captureTimeout: 0 });
  const seen = { transactions: 0 };
  doc.on("afterTransaction", () => seen.transactions++);
  return { doc, model, history, seen, page: () => stored(body(doc)) };
}
/** Deletes a range of a page: what the page is then. */
function after(nodes: Node[], from: readonly [string, number], to: readonly [string, number], text = ""): Part[] {
  const { model, page } = scene(...nodes);
  expect(across(model, from, to, text)).toMatchObject({ ok: true });
  return page();
}

describe.each(NAMES)("a range from the middle of one block to the middle of a later one: %s first", (first) => {
  it.each(NAMES)("%s last", (last) => {
    for (const [name, middle] of Object.entries(BETWEEN)) {
      for (const text of ["", "🖋 so"]) {
        const nodes = [p("before"), FAMILIES[first]!("alpha"), ...(middle ? [middle("middle")] : []), FAMILIES[last]!("omega"), p("after")];
        const { model, history, seen, page } = scene(...nodes);
        const label = `${first}, ${name}, ${last}, "${text}"`;
        const all = lines(model);
        const [from, to] = [all.indexOf("alpha"), all.indexOf("omega")];
        const start = textBlocks(model)[from]!;
        const [holders, original] = [around(model.project().blocks, start.ref), page()];
        const result = across(model, ["alpha", 2], ["omega", 2], text);
        expect(result, label).toMatchObject({ ok: true });
        expect(seen.transactions, label).toBe(1);
        // The first block takes the rest of the last one; what lay between is gone, and nothing else. A list whose first
        // item went in part can keep an empty line at its place, as on the web.
        expect(lines(model).filter(Boolean), label).toEqual([...all.slice(0, from), `al${text}ega`, ...all.slice(to + 1)]);
        const merged = textBlocks(model)[from]!;
        expect([merged.ref, merged.name, merged.attrs], label).toEqual([start.ref, start.name, start.attrs]);
        const now = around(model.project().blocks, merged.ref);
        expect(
          now.map(({ ref, name: kind }) => [ref, kind]),
          label,
        ).toEqual(holders.map(({ ref, name: kind }) => [ref, kind]));
        expect(flat(model.project().blocks).every(({ kind }) => kind !== "opaque-block")).toBe(true);
        const caret = { block: start.ref, offset: 2 + text.length };
        expect(result.ok && model.resolveSelection(result.selection!), label).toMatchObject({ from: caret, to: caret });
        history.undo();
        expect(page(), label).toEqual(original);
        history.redo();
        expect(lines(model)[from], label).toBe(`al${text}ega`);
        model.destroy();
      }
    }
  });
});

describe("which of the two blocks stays", () => {
  const middle = heading("middle");
  test("a deletion from the start of the first block leaves the last one, with its kind and attributes", () => {
    const { model } = scene(p("before"), p("alpha"), middle, ["heading", { level: 3, blockId: "last" }, "omega"], p("after"));
    const last = textBlocks(model)[3]!;
    expect(across(model, ["alpha", 0], ["omega", 2])).toMatchObject({ ok: true });
    expect(textBlocks(model)[1]).toMatchObject({ ref: last.ref, name: "heading", attrs: { level: 3, blockId: "last" } });
    expect(lines(model)).toEqual(["before", "ega", "after"]);
  });
  test("one that ends at the start of the last block leaves that untouched", () => {
    const { model, doc } = scene(p("alpha"), middle, bullets(item(p("omega"))), p("after"));
    const list = body(doc).get(2) as Y.XmlElement;
    const bytes = encodeSubtree(list);
    expect(across(model, ["alpha", 0], ["omega", 0])).toMatchObject({ ok: true });
    expect(body(doc).get(0)).toBe(list);
    expect(encodeSubtree(list)).toEqual(bytes);
  });
  test("one that ends at the end of the last block leaves an empty line of the first", () => {
    const { model } = scene(p("before"), heading("alpha"), middle, p("omega"), p("after"));
    const first = textBlocks(model)[1]!;
    expect(across(model, ["alpha", 0], ["omega", 5])).toMatchObject({ ok: true });
    expect(textBlocks(model)[1]).toMatchObject({ ref: first.ref, name: "heading", length: 0 });
    expect(lines(model)).toEqual(["before", "", "after"]);
  });
  test("typing keeps the first block, from its start too", () => {
    const { model } = scene(p("before"), heading("alpha"), p("omega"), p("after"));
    const first = textBlocks(model)[1]!;
    expect(across(model, ["alpha", 0], ["omega", 2], "x")).toMatchObject({ ok: true });
    expect(textBlocks(model)[1]).toMatchObject({ ref: first.ref, name: "heading" });
    expect(lines(model)).toEqual(["before", "xega", "after"]);
  });
  test("a page deleted from its first character to its last is one plain paragraph", () => {
    const { model, page } = scene(["paragraph", { textAlign: "center", blockId: "one" }, "alpha"], divider, quote(p("middle")), p("omega"));
    const first = textBlocks(model)[0]!;
    const result = across(model, ["alpha", 0], ["omega", 5]);
    expect(page()).toEqual([p()]);
    expect(result.ok && model.resolveSelection(result.selection!)).toMatchObject({ from: { block: first.ref, offset: 0 } });
  });
  test("a page that no longer ends in a paragraph gets an empty one", () => {
    expect(after([heading("alpha"), p("omega")], ["alpha", 2], ["omega", 2])).toEqual([["heading", { level: 2, blockId: "id-alpha" }, "alega"], p()]);
  });
});

describe("what is left of lists and quotes", () => {
  test("the rest of the last list joins the first, or stays where it cannot", () => {
    const last = [item(p("omega"), p("more")), item(p("next"))];
    expect(after([bullets(item(p("alpha"))), p("middle"), bullets(...last), p()], ["alpha", 2], ["omega", 2])).toEqual([
      bullets(item(p("alega"), p("more")), item(p("next"))),
      p(),
    ]);
    expect(after([p("alpha"), bullets(...last), p()], ["alpha", 2], ["omega", 2])).toEqual([p("alega"), bullets(item(p("more")), item(p("next"))), p()]);
    // An item must begin with a paragraph, so one that begins with a list now gets an empty one, as on the web.
    const nested = bullets(item(p("omega"), numbers(item(p("deep")))));
    expect(after([p("alpha"), nested, p()], ["alpha", 2], ["omega", 2])).toEqual([p("alega"), bullets(item(p(), numbers(item(p("deep"))))), p()]);
  });
  test("what follows a nested last item stays a list of its own", () => {
    const nodes = [bullets(item(p("alpha"))), bullets(item(p("outer"), numbers(item(p("omega")), item(p("next")))), item(p("last"))), p()];
    expect(after(nodes, ["alpha", 2], ["omega", 2])).toEqual([bullets(item(p("alega"), numbers(item(p("next")))), item(p("last"))), p()]);
  });
  test("a whole list or quote in the range goes with everything in it", () => {
    const nodes = [p("alpha"), toDos(toDo(true, p("one"), toDos(toDo(false, p("two"))))), quote(p("three"), quote(divider, p("four"))), p("omega")];
    expect(after(nodes, ["alpha", 5], ["omega", 0])).toEqual([p("alphaomega")]);
  });
});

describe("text and marks where the range is cut", () => {
  const old = { href: "https://example.com/a" };
  const full = { ...old, target: "_blank", rel: "noopener noreferrer nofollow", class: null, title: null, icon: null };
  const linked = (text: string, link: object = old): Part => ({ text, marks: { link } });
  test("a link stored without its defaults stays as it is stored, on both sides", () => {
    const bold: Part = { text: " bold", marks: { bold: {} } };
    const nodes = (link: object) => [p("see ", linked("one two"), " end"), p("gone"), p("and ", linked("three four", link), bold)];
    expect(after(nodes(old), ["see one two end", 7], ["and three four bold", 9])).toEqual([p("see ", linked("one four"), bold)]);
    expect(after(nodes(full), ["see one two end", 7], ["and three four bold", 9])).toEqual([p("see ", linked("one"), linked(" four", full), bold)]);
  });
  test("text typed over part of a link takes it, as the text on its left stores it, and none after its end", () => {
    const nodes = (link: object) => [p("see ", linked("one two", link)), p(linked("three", link), " end")];
    for (const link of [old, full]) expect(after(nodes(link), ["see one two", 7], ["three end", 2], "X")).toEqual([p("see ", linked("oneXree", link), " end")]);
    expect(after(nodes(old), ["see one two", 7], ["three end", 5], "X")).toEqual([p("see ", linked("oneX"), " end")]);
    expect(after(nodes(old), ["see one two", 11], ["three end", 2], "X")).toEqual([p("see ", linked("one two"), "X", linked("ree"), " end")]);
  });
  test("bold typed over goes on in bold", () => {
    const bold = (text: string): Part => ({ text, marks: { bold: {} } });
    expect(after([p("a", bold("lpha")), p("omega")], ["alpha", 2], ["omega", 2], "X")).toEqual([p("a", bold("lX"), "ega")]);
  });
  test("inline nodes on either side stay, those in the range go", () => {
    const [math, line]: Node[] = [
      ["mathInline", { latex: "x" }],
      ["hardBreak", {}],
    ];
    const nodes = [p("ab", math!, "cd", line!, "ef"), p(math!, "gh", ["mathInline", { latex: "y" }], "ij")];
    expect(after(nodes, ["ab\ufffccd\ufffcef", 4], ["\ufffcgh\ufffcij", 2])).toEqual([p("ab", math!, "ch", ["mathInline", { latex: "y" }], "ij")]);
    expect(after(nodes, ["ab\ufffccd\ufffcef", 2], ["\ufffcgh\ufffcij", 3])).toEqual([p("ab", ["mathInline", { latex: "y" }], "ij")]);
  });
  test("an emoji is never cut", () => {
    const { model, seen } = scene(p("a🖋b"), p("c🖋d"));
    expect(across(model, ["a🖋b", 2], ["c🖋d", 1])).toEqual({ ok: false, reason: "invalid-range" });
    expect(across(model, ["a🖋b", 1], ["c🖋d", 2])).toEqual({ ok: false, reason: "invalid-range" });
    expect(seen.transactions).toBe(0);
    expect(across(model, ["a🖋b", 3], ["c🖋d", 1])).toMatchObject({ ok: true });
    expect(lines(model)).toEqual(["a🖋🖋d"]);
  });
});

describe("what the model does not fully know", () => {
  const UNKNOWN: Record<string, Node> = {
    "a table": ["table", {}, ["tableRow", {}, ["tableCell", {}, p("cell")]]],
    "a callout with an attribute of a later version": ["callout", { emoji: "💡", attributeOfTomorrow: "1" }, p("inside")],
    "a code block with an attribute of a later version": ["codeBlock", { language: "ts", attributeOfTomorrow: "1" }, "let a;"],
    "a code block that holds formatted text": ["codeBlock", { language: "ts" }, { text: "let a;", marks: { bold: {} } }],
    "a block of a later version": ["blockOfTomorrow", { level: 9 }, p("inside")],
    "a paragraph with an attribute of a later version": ["paragraph", { attributeOfTomorrow: "1" }, "text"],
    "a paragraph with a mark of a later version": p("text ", { text: "marked", marks: { markOfTomorrow: {} } }),
    "a paragraph with an inline node of a later version": p("text ", ["inlineOfTomorrow", {}]),
  };
  const places: Record<string, (unknown: Node) => Node[]> = {
    "between the two": (unknown) => [p("alpha"), unknown, p("omega")],
    "in an item between them": (unknown) => [p("alpha"), bullets(item(p("one"), unknown)), p("omega")],
    "in a quote the range leaves": (unknown) => [quote(p("alpha"), unknown), p("omega")],
    "in an item the range ends in": (unknown) => [p("alpha"), bullets(item(p("one"), unknown, p("omega")))],
  };
  for (const [what, unknown] of Object.entries(UNKNOWN)) {
    it.each(Object.keys(places))(`${what} %s: refused, and named`, (place) => {
      const { model, doc, seen } = scene(...places[place]!(unknown), p("after"));
      const bytes = Y.encodeStateAsUpdate(doc);
      const block = flat(model.project().blocks).find(
        (entry) =>
          entry.kind === "opaque-block" ||
          (entry.kind === "text-block" && entry.inline.some((part) => part.kind === "opaque-inline" || (part.kind === "text" && part.unknownMarks))),
      )!;
      for (const text of ["", "x"])
        expect(across(model, ["alpha", 2], ["omega", 2], text)).toEqual({ ok: false, reason: "protected-content", block: block.ref });
      expect(seen.transactions).toBe(0);
      expect(Y.encodeStateAsUpdate(doc)).toEqual(bytes);
    });
  }
  test("a first or last block that is not fully known is refused as a whole, wherever its unknown part lies", () => {
    const partly = (value: string) => p(value, { text: "!", marks: { markOfTomorrow: {} } }, "rest");
    for (const nodes of [
      [partly("alpha"), p("omega")],
      [p("alpha"), partly("omega")],
    ]) {
      const { model, seen } = scene(...nodes);
      const [first, last] = textBlocks(model);
      const intent = (from: number, to: number): EditIntent => ({
        type: "replaceAcrossBlocks",
        from: { block: first!.ref, offset: from },
        to: { block: last!.ref, offset: to },
        text: "",
      });
      const named = nodes[0]!.length > 3 ? first! : last!;
      for (const [from, to] of [
        [first!.length, 0],
        [0, last!.length],
        [2, 2],
      ] as const)
        expect(model.apply(intent(from, to), model.project().revision)).toEqual({ ok: false, reason: "protected-content", block: named.ref });
      expect(seen.transactions).toBe(0);
    }
  });
  test("a card cannot be the first or the last block", () => {
    const { model } = scene(UNKNOWN["a table"]!, p("alpha"), UNKNOWN["a table"]!);
    const [first, middle, last] = model.project().blocks.map(({ ref }) => ref) as [string, string, string];
    const run = (from: string, to: string) =>
      model.apply({ type: "replaceAcrossBlocks", from: { block: from, offset: 0 }, to: { block: to, offset: 0 }, text: "" }, model.project().revision);
    expect(run(first, middle)).toEqual({ ok: false, reason: "protected-content", block: first });
    expect(run(middle, last)).toEqual({ ok: false, reason: "protected-content", block: last });
  });
  test("beside the range it stays as it is, byte for byte", () => {
    for (const unknown of Object.values(UNKNOWN)) {
      const { model, doc } = scene(unknown, p("alpha"), p("middle"), p("omega"), unknown, quote(unknown, p("one")), p("after"));
      const kept = [0, 4, 5].map((index) => body(doc).get(index) as Y.XmlElement);
      const bytes = kept.map(encodeSubtree);
      expect(across(model, ["alpha", 2], ["omega", 2])).toMatchObject({ ok: true });
      expect([0, 2, 3].map((index) => body(doc).get(index))).toEqual(kept);
      expect(kept.map(encodeSubtree)).toEqual(bytes);
    }
  });
  test("after the range, in a list whose rest would have to be copied, it is refused and named", () => {
    const unknown = UNKNOWN["a table"]!;
    const { model, seen } = scene(bullets(item(p("alpha"))), bullets(item(p("omega")), item(p("next"), unknown)), p("after"));
    const card = flat(model.project().blocks).find(({ kind }) => kind === "opaque-block")!;
    expect(across(model, ["alpha", 2], ["omega", 2])).toEqual({ ok: false, reason: "protected-content", block: card.ref });
    expect(seen.transactions).toBe(0);
    // In a list of another kind it can stay where it is.
    const other = scene(p("alpha"), bullets(item(p("omega")), item(p("next"), unknown)), p("after"));
    expect(across(other.model, ["alpha", 2], ["omega", 5])).toMatchObject({ ok: true });
    expect(other.page()).toEqual([p("al"), bullets(item(p("next"), unknown)), p("after")]);
  });
});

describe("other refusals change nothing", () => {
  test("a range the wrong way round, inside one block, past its end, or of a block that is gone", () => {
    const { model, seen } = scene(p("alpha"), p("omega"));
    const [first, last] = textBlocks(model).map(({ ref }) => ref) as [string, string];
    const run = (from: [string, number], to: [string, number], text = "") =>
      model.apply(
        { type: "replaceAcrossBlocks", from: { block: from[0], offset: from[1] }, to: { block: to[0], offset: to[1] }, text },
        model.project().revision,
      );
    expect(run([last, 0], [first, 0])).toEqual({ ok: false, reason: "invalid-range" });
    expect(run([first, 0], [first, 3])).toEqual({ ok: false, reason: "invalid-range" });
    expect(run([first, 6], [last, 0])).toEqual({ ok: false, reason: "invalid-range" });
    expect(run([first, 0], [last, -1])).toEqual({ ok: false, reason: "invalid-range" });
    expect(run([first, 0], [last, 1.5])).toEqual({ ok: false, reason: "invalid-range" });
    expect(run([first, 0], ["none", 0])).toEqual({ ok: false, reason: "missing-block" });
    expect(run([first, 0], [last, 0], "\ud800")).toEqual({ ok: false, reason: "invalid-text" });
    const old = model.project().revision;
    expect(seen.transactions).toBe(0);
    expect(run([first, 0], [last, 1])).toMatchObject({ ok: true });
    expect(model.apply({ type: "replaceAcrossBlocks", from: { block: last, offset: 0 }, to: { block: last, offset: 0 }, text: "" }, old)).toMatchObject({
      ok: false,
    });
  });
  test("a deletion larger than one undo can bring back", () => {
    const text = (size: number) => "x".repeat(size);
    const run = (size: number) => {
      const { model, seen, history, doc } = scene(p("alpha"), p(text(size / 2)), quote(p(text(size / 2))), p("omega"));
      const result = across(model, ["alpha", 2], ["omega", 2]);
      if (!result.ok) return { result, transactions: seen.transactions };
      let bytes = 0;
      doc.on("update", (update: Uint8Array) => (bytes += update.length));
      history.undo();
      return { result, bytes };
    };
    expect(run(UNDO_LIMIT)).toEqual({ result: { ok: false, reason: "unsupported-structure", tooLarge: true }, transactions: 0 });
    const most = run(UNDO_LIMIT - 400);
    expect(most.result.ok).toBe(true);
    expect(most.bytes).toBeGreaterThan(UNDO_LIMIT - 400);
    expect(most.bytes).toBeLessThanOrEqual(UNDO_LIMIT);
  });
});

/** `RANGE_SEEDS=5000` tries more pages. */
it("random ranges on random pages with cards take away what they cover and nothing else, or name a card in the way", () => {
  const { env } = (globalThis as typeof globalThis & { process: { env: Record<string, string | undefined> } }).process;
  const seeds = Number(env.RANGE_SEEDS ?? 400);
  const totals = { made: 0, refused: 0 };
  for (let seed = 1; seed <= seeds; seed++) {
    const r = random(seed);
    let count = 0;
    const some = <T>(most: number, make: () => T) => Array.from({ length: 1 + r(most) }, make);
    const line = () => (r(4) ? p(`line ${count++}`) : heading(`line ${count++}`));
    const block = (depth: number): Node => {
      const kind = r(depth ? 10 : 6);
      if (kind < 4) return line();
      if (kind === 4) return divider;
      if (kind === 5) return r(2) ? ["callout", { emoji: "x", attributeOfTomorrow: "1" }, p("inside")] : p("text ", ["inlineOfTomorrow", {}]);
      const items = () => some(3, () => [p(`line ${count++}`), ...(r(2) ? some(2, () => block(depth - 1)) : [])]);
      if (kind === 6) return (r(2) ? quote : callout)(...some(3, () => block(depth - 1)));
      if (kind === 7) return toDos(...items().map((content) => toDo(!r(2), ...content)));
      return (kind === 8 ? bullets : numbers)(...items().map((content) => item(...content)));
    };
    const nodes = [line(), ...some(6, () => block(3)), line()];
    for (let turn = 0; turn < 6; turn++) {
      const { doc, model, seen, history, page } = scene(...nodes);
      const cards = () =>
        flat(model.project().blocks)
          .filter((entry) => entry.kind === "opaque-block" || (entry.kind === "text-block" && entry.inline.some(({ kind }) => kind === "opaque-inline")))
          .map(({ ref }) => ref);
      const known = textBlocks(model).filter(({ ref }) => !cards().includes(ref));
      const first = r(known.length - 1);
      const last = first + 1 + r(known.length - first - 1);
      const [from, to] = [r(known[first]!.length + 1), r(known[last]!.length + 1)];
      const text = r(2) ? "typed" : "";
      const [before, bytes, all, names] = [cards(), Y.encodeStateAsUpdate(doc), lines(model), page()];
      const range = { from: { block: known[first]!.ref, offset: from }, to: { block: known[last]!.ref, offset: to } };
      const result = model.apply({ type: "replaceAcrossBlocks", ...range, text }, model.project().revision);
      const label = `seed ${seed}, turn ${turn}`;
      if (!result.ok) {
        totals.refused++;
        expect(result, label).toEqual({ ok: false, reason: "protected-content", block: result.block });
        expect(before, label).toContain(result.block);
        expect([seen.transactions, Y.encodeStateAsUpdate(doc)], label).toEqual([0, bytes]);
        continue;
      }
      totals.made++;
      expect(cards(), label).toEqual(before);
      const [start, end] = [all.indexOf(lineOf(known[first]!)), all.indexOf(lineOf(known[last]!))];
      const joined = all[start]!.slice(0, from) + text + all[end]!.slice(to);
      expect(lines(model).filter(Boolean), label).toEqual([...all.slice(0, start), joined, ...all.slice(end + 1)].filter(Boolean));
      history.undo();
      expect(page(), label).toEqual(names);
      history.destroy();
      model.destroy();
    }
  }
  expect(Math.min(totals.made, totals.refused)).toBeGreaterThan(seeds);
}, 600_000);
