import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { bindDocument, DOCUMENT_EDIT_ORIGIN, writtenBy, type EditIntent, type MarkName, type TextRange, type Written } from "../src/index";
import { body, bullets, callout, divider, FAMILIES, heading, item, open, p, pageOf, quote, stored, textBlocks, type Node, type Part } from "./ranges-fixture";
import { flat, random, units } from "./written-fixture";

/**
 * Marks over a range of several blocks. That the page ends up as the web's own commands leave it is compared in
 * `apps/web/test/documentModelMarks.test.ts`; here is what is written, where a range may end, and what is refused.
 */

const link = { href: "https://example.com/", target: "_blank", rel: "noopener noreferrer nofollow", class: null, title: null, icon: null };

function scene(...nodes: Node[]) {
  const doc = open(pageOf(...nodes));
  const model = bindDocument(body(doc));
  const history = new Y.UndoManager(body(doc), { trackedOrigins: new Set([DOCUMENT_EDIT_ORIGIN]), captureTimeout: 0 });
  const wrote: (Written | undefined)[] = [];
  doc.on("afterTransaction", (transaction: Y.Transaction) => void wrote.push(writtenBy(body(doc), transaction)));
  const refs = () => flat(model.project().blocks);
  return {
    doc,
    model,
    history,
    wrote,
    page: () => stored(body(doc)),
    /** From an offset in one block to one in another, both counted among all blocks of the page. */
    range: (first: number, start: number, last: number, end: number): TextRange => ({
      from: { block: refs()[first]!.ref, offset: start },
      to: { block: refs()[last]!.ref, offset: end },
    }),
    apply: (intent: EditIntent) => model.apply(intent, model.project().revision),
  };
}
const bold = (range: TextRange): EditIntent => ({ type: "toggleMark", range, mark: "bold" });
const withMark = (text: string, marks: Record<string, unknown> = { bold: {} }): Part => ({ text, marks });

/** Code takes no marks. */
const MARKED = Object.keys(FAMILIES).filter((name) => !name.startsWith("code"));

it.each(MARKED)("only the text is marked, in one transaction, and undone in one step: %s", (name) => {
  const { doc, model, history, wrote, page } = scene(p("before"), FAMILIES[name]!("alpha"), divider, heading("omega"), p("after"));
  const [before, lines] = [page(), textBlocks(model)];
  const [first, last] = ["alpha", "omega"].map((line) => lines.find(({ inline }) => inline[0]?.kind === "text" && inline[0].text === line)!);
  const [ids, refs] = [[...units(doc).keys()], flat(model.project().blocks).map(({ ref }) => ref)];
  const range = { from: { block: first!.ref, offset: 2 }, to: { block: last!.ref, offset: 3 } };
  const result = model.apply(bold(range), model.project().revision);
  expect(result).toMatchObject({ ok: true, inserted: [], removed: [] });
  // Nothing is typed, moved or removed, for the records of what the iPad wrote.
  expect(wrote).toMatchObject([{ typed: [], copies: [], gone: [], undone: false }]);
  expect([[...units(doc).keys()], flat(model.project().blocks).map(({ ref }) => ref)]).toEqual([ids, refs]);
  expect(result.ok && model.resolveSelection(result.selection!)).toEqual(range);
  const shown = JSON.stringify(page());
  expect(shown).toContain(JSON.stringify(["al", withMark("pha")]).slice(1, -1));
  expect(shown).toContain(JSON.stringify([withMark("ome"), "ga"]).slice(1, -1));
  history.undo();
  expect([page(), history.undoStack.length]).toEqual([before, 0]);
  history.redo();
  expect(JSON.stringify(page())).toBe(shown);
});

describe("setMark", () => {
  it("replaces another link and leaves one with the same address as it is stored, with what it has besides", () => {
    const { apply, range, page, history } = scene(
      p("see ", withMark("one", { link: { ...link, icon: "🐦" } })),
      quote(p(withMark("two", { link: { href: "https://example.org/" }, bold: {} }))),
    );
    expect(apply({ type: "setMark", range: range(0, 2, 2, 3), mark: "link", attrs: { href: link.href } })).toMatchObject({ ok: true });
    expect(page()).toEqual([
      p("se", withMark("e ", { link }), withMark("one", { link: { ...link, icon: "🐦" } })),
      quote(p(withMark("two", { bold: {}, link }))),
    ]);
    expect(history.undoStack).toHaveLength(1);
    // With its icon too, it has the attributes asked for nowhere.
    expect(apply({ type: "setMark", range: range(0, 4, 0, 7), mark: "link", attrs: { href: link.href, icon: null } })).toMatchObject({ ok: true });
    expect(page()[0]).toEqual(p("se", withMark("e one", { link })));
  });

  it("takes a mark off whatever its attributes are, also where only some of the text has it, and writes nothing where none has", () => {
    const { apply, range, page, wrote } = scene(
      p("a", withMark("b", { textColor: { color: "red" } })),
      p(withMark("c", { textColor: { color: "blue" } }), "d"),
    );
    expect(apply({ type: "setMark", range: range(0, 0, 1, 2), mark: "textColor", attrs: null })).toMatchObject({ ok: true });
    expect(page()).toEqual([p("ab"), p("cd")]);
    expect(apply({ type: "setMark", range: range(0, 0, 1, 2), mark: "textColor", attrs: null })).toMatchObject({ ok: true, changed: [] });
    expect(wrote).toHaveLength(1);
  });
});

describe("where a range starts and ends", () => {
  const code: Node = ["codeBlock", { language: "ts" }, "let a"];
  const table: Node = ["table", {}, ["tableRow", {}, ["tableCell", {}, p("cell")]]];

  it("beside a divider or a block without text to mark, which are passed over", () => {
    const { apply, range, page } = scene(divider, p("one"), code, p(), p("two"), code);
    const result = apply(bold(range(0, 0, 5, 1)));
    expect(result).toMatchObject({ ok: true, selection: null });
    expect(page()).toEqual([divider, p(withMark("one")), code, p(), p(withMark("two")), code]);
    expect(apply(bold(range(2, 0, 3, 0)))).toMatchObject({ ok: true, changed: [] });
    // Between two places in it and up to one, code is passed over; a range within it has nothing to mark.
    expect(apply(bold(range(2, 2, 4, 1)))).toMatchObject({ ok: true });
    expect(page().slice(2, 5)).toEqual([code, p(), p("t", withMark("wo"))]);
    expect(apply(bold(range(2, 1, 2, 3)))).toEqual({ ok: false, reason: "unsupported-structure" });
  });

  it("in or around code, which no mark is written in and which does not count for whether it goes on or off", () => {
    const listed = bullets(item(p("two"), code));
    const strange: Node = ["codeBlock", { language: "ts", later: 1 }, "let b"];
    const marks: [MarkName, Record<string, string>?][] = [
      ["bold"],
      ["italic"],
      ["underline"],
      ["strike"],
      ["code"],
      ["textColor", { color: "red" }],
      ["highlight", { color: "yellow" }],
      ["link", { href: link.href }],
    ];
    for (const [mark, attrs] of marks) {
      // From a paragraph past code of every kind into another, and from code into code.
      for (const [first, start, last, end] of [
        [0, 1, 8, 2],
        [1, 2, 7, 1],
      ] as const) {
        const { apply, range, page, model } = scene(p("one"), code, listed, quote(code), strange, p("end"));
        const kept = JSON.stringify([page()[1], page()[3], page()[4]]);
        const blocks = flat(model.project().blocks);
        expect(blocks.map(({ kind }) => kind).filter((kind) => kind === "text-block")).toHaveLength(6);
        const over = range(first, start, blocks.length - (last === 8 ? 1 : 2), last === 8 ? end : 1);
        const coded = () => JSON.stringify([page()[1], page()[3], page()[4]]);
        const marked = () => JSON.stringify(page()).includes(`"${mark}":{`);
        for (const edit of [{ type: "toggleMark", range: over, mark, attrs } as const, { type: "setMark", range: over, mark, attrs: attrs ?? {} } as const]) {
          expect(apply(edit), `${mark} ${edit.type}`).toMatchObject({ ok: true });
          expect([marked(), coded()], `${mark} ${edit.type}`).toEqual([true, kept]);
          expect(JSON.stringify((page()[2] as Node)[2])).toContain(JSON.stringify(code));
          // The code has it nowhere, and all the rest has: off again.
          expect(apply({ type: "toggleMark", range: over, mark, attrs })).toMatchObject({ ok: true });
          expect([marked(), coded()], `${mark} off after ${edit.type}`).toEqual([false, kept]);
        }
      }
    }
  });

  it("not at a block around others, past a block's end, or before its start", () => {
    const { apply, range, page } = scene(p("one"), bullets(item(p("two"))), divider, p("😀"));
    const before = page();
    for (const wrong of [range(1, 0, 5, 0), range(0, 0, 4, 2), range(0, 4, 5, 0), range(0, 0, 5, 1), range(5, 0, 0, 1), range(4, 0, 4, 1)])
      expect(apply(bold(wrong))).toEqual({ ok: false, reason: "invalid-range" });
    expect(apply(bold({ ...range(0, 0, 0, 1), to: { block: "gone", offset: 0 } }))).toEqual({ ok: false, reason: "missing-block" });
    expect(apply({ type: "toggleMark", range: range(0, 0, 3, 1), mark: "blink" as never })).toEqual({ ok: false, reason: "invalid-mark" });
    expect(apply({ type: "setMark", range: range(0, 0, 3, 1), mark: "link", attrs: { onclick: "x" } })).toEqual({ ok: false, reason: "invalid-attribute" });
    expect(page()).toEqual(before);
  });

  it("text the model may not write refuses all of it and is named; outside the range it is not in the way", () => {
    const { apply, range, page, model } = scene(p("one"), table, callout(p("ab", withMark("cd", { sparkle: {} }))), p("end"));
    const [before, blocks] = [page(), flat(model.project().blocks)];
    const [cell, strange] = [blocks[1]!.ref, blocks[3]!.ref];
    expect(apply(bold(range(0, 1, 4, 1)))).toEqual({ ok: false, reason: "protected-content", block: cell });
    expect(apply(bold(range(1, 0, 4, 1)))).toEqual({ ok: false, reason: "protected-content", block: cell });
    expect(apply(bold(range(1, 1, 4, 1)))).toEqual({ ok: false, reason: "protected-content", block: strange });
    expect(page()).toEqual(before);
    expect(apply(bold(range(3, 4, 4, 1)))).toMatchObject({ ok: true });
    expect(page()[3]).toEqual(p(withMark("e"), "nd"));
  });
});

it("an attribute that someone's edit adds as the transaction starts stops it", () => {
  const { doc, apply, range, page } = scene(quote(p("one")), p("two"));
  const over = range(1, 0, 2, 1);
  doc.once("beforeTransaction", () => (body(doc).get(0) as Y.XmlElement).setAttribute("later", "1"));
  expect(apply(bold(over))).toEqual({ ok: false, reason: "stale-projection" });
  expect(page()).toEqual([["blockquote", { later: "1" }, p("one")], p("two")]);
});

it("over random ranges, on or off by the text they hold, undone to the letter", () => {
  let changed = 0;
  for (let seed = 1; seed <= 200; seed++) {
    const r = random(seed);
    const line = (): Part[] => Array.from({ length: r(4) }, () => (r(2) ? "abc".slice(r(3)) : withMark("de".slice(r(2)))));
    const block = (): Node => [() => p(...line()), () => divider, () => bullets(item(p(...line())), item(p(...line()))), () => quote(p(...line()))][r(4)]!();
    const { model, history, page } = scene(p("start"), ...Array.from({ length: 1 + r(5) }, block), p("end"));
    const lines = textBlocks(model);
    const first = r(lines.length - 1);
    const until = first + 1 + r(lines.length - 1 - first);
    const range = {
      from: { block: lines[first]!.ref, offset: r(lines[first]!.length + 1) },
      to: { block: lines[until]!.ref, offset: r(lines[until]!.length + 1) },
    };
    /** Whether each character of the range is bold. */
    const inside = () =>
      textBlocks(model)
        .slice(first, until + 1)
        .flatMap(({ inline, length }, index, all) =>
          inline.flatMap((part) => {
            const from = Math.max(part.from, index ? 0 : range.from.offset);
            const to = Math.min(part.to, index === all.length - 1 ? range.to.offset : length);
            return part.kind === "text" ? Array.from({ length: Math.max(0, to - from) }, () => part.marks.length > 0) : [];
          }),
        );
    const [before, was] = [page(), inside()];
    expect(model.apply(bold(range), model.project().revision).ok).toBe(true);
    expect(inside(), `seed ${seed}`).toEqual(was.map(() => !was.every(Boolean)));
    if (!was.length) continue;
    changed++;
    history.undo();
    expect(page(), `seed ${seed}`).toEqual(before);
  }
  expect(changed).toBeGreaterThan(100);
});
