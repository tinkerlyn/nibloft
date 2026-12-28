import { extensions as coreExtensions, getExtensionField } from "@tiptap/core";
import { type Node as PMNode } from "@tiptap/pm/model";
import { Selection, TextSelection, type Plugin } from "@tiptap/pm/state";
import * as Y from "yjs";
import { expect, test, vi } from "vitest";
import { EditTracking } from "../src/editor/blockAttrs";
import {
  apply,
  bindDocument,
  blocksInOrder,
  clone,
  deleteKey,
  normalizedWire,
  schema,
  serialized,
  tiptapEditor,
  trailingNodePlugins,
  webDoc,
  webPeer,
  type FakeView,
} from "./documentModelHarness";

// Longer limits: this file is known to stop at the usual ones when several test suites run on the machine at once.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

/**
 * Deleting and typing over a range that starts in one block and ends in another: the model beside the web's own editor,
 * for the same selection and key. Every block family of the iPad's editor stands first, last and in between.
 */

vi.hoisted(() => vi.stubGlobal("document", { querySelector: () => null, documentElement: { style: {} } }));

const text = (value: string, ...marks: Parameters<typeof schema.mark>[]) =>
  schema.text(
    value,
    marks.map((mark) => schema.mark(...mark)),
  );
const p = (...content: (string | PMNode)[]) =>
  schema.node(
    "paragraph",
    null,
    content.map((part) => (typeof part === "string" ? text(part) : part)),
  );
const styled = (value: string) => schema.node("paragraph", { textAlign: "center", color: "red", blockId: `id-${value}` }, text(value));
const h = (value: string, level = 2) => schema.node("heading", { level, blockId: `id-${value}` }, value ? text(value) : undefined);
const node =
  (name: string, attrs?: Record<string, unknown>) =>
  (...content: PMNode[]) =>
    schema.node(name, attrs, content);
const [doc, li, ul, bq] = [node("doc"), node("listItem"), node("bulletList"), node("blockquote")];
const co = node("callout", { emoji: "🌧️", color: "blue-bg", blockId: "id-callout" });
/** A toggle with every attribute it can have. */
const tg = (title: string, ...held: PMNode[]) =>
  schema.node("details", { level: 2, color: "green", blockId: `id-toggle-${title}` }, [
    schema.node("detailsSummary", { blockId: `id-title-${title}` }, title ? text(title) : undefined),
    schema.node("detailsContent", null, held),
  ]);
const [ol, tl] = [node("orderedList", { start: 3 }), node("taskList")];
const ti = (checked: boolean, ...content: PMNode[]) => node("taskItem", { checked })(...content);
const hr = () => schema.node("horizontalRule");
const br = () => schema.node("hardBreak");
const math = (latex: string) => schema.node("mathInline", { latex });
const mention = (id: string) => schema.node("userMention", { id, userId: "u1", name: "Ann", by: "u2" });
const href = "https://example.com/";
const link = (value: string) => text(value, ["link", { href }]);
const frag = (from: Y.Doc) => from.getXmlFragment("default");

const pages: Record<string, PMNode> = {
  "paragraphs and headings": doc(p("alpha"), h("beta"), styled("gamma"), p(), h("delta", 1), p("omega")),
  "ends in a heading": doc(h("alpha"), p("beta"), h("gamma")),
  "kinds of lists": doc(p("start"), ul(li(p("b1")), li(p("b2"))), ol(li(p("n1")), li(p("n2"))), tl(ti(true, p("t1")), ti(false, p("t2"))), p("end")),
  "lists side by side": doc(ul(li(p("a1")), li(p("a2"))), ul(li(p("b1")), li(p("b2"))), p(), ul(li(p("c1")))),
  "nested lists": doc(ul(li(p("one"), ul(li(p("n1"), ul(li(p("d1")))), li(p("n2"))), p("tail")), li(p("two"), p("twob")), li(p("six"))), p("end")),
  "nested to-dos": doc(tl(ti(true, p("t1"), tl(ti(true, p("i1")), ti(false, p("i2")))), ti(false, p("t2"), h("head"))), ol(li(p("n1"), tl(ti(true, p("x")))))),
  quotes: doc(bq(p("q1"), h("q2"), ul(li(p("i1")), li(p("i2")))), p("mid"), bq(p("r1"), bq(p("s1")), p("r2")), p("end")),
  callouts: doc(co(p("c1"), h("c2"), ul(li(p("i1")), li(p("i2")))), p("mid"), co(p("d1"), co(p("e1")), p("d2")), ul(li(p("x"), co(p("y"), p("z")))), p("end")),
  "callouts and quotes": doc(co(p("only")), bq(p("q1"), co(p("q2"))), co(bq(p("r1")), p("r2")), p()),
  "a list first in a quote": doc(bq(ul(li(p("i1"), p("i2")))), bq(p("only")), ul(li(p("x"), bq(p("y"), p("z")))), p()),
  toggles: doc(p("above"), tg("title", p("one"), h("two"), p()), p("mid"), tg("lone", p()), tg("", p("nt"), hr()), p("end")),
  "toggles in a toggle": doc(tg("outer", p("x"), tg("inner", p("y"), p("z")), p("w")), tg("next", tg("only", p("v"))), p("end")),
  "toggles in lists, quotes and callouts": doc(
    ul(li(p("i1"), tg("t1", p("a1"), ul(li(p("b1")), li(p("b2"))))), li(p("i2"))),
    bq(tg("t2", bq(p("c1")), p("c2"))),
    co(p("d1"), tg("t3", p("d2"))),
    p("end"),
  ),
  dividers: doc(hr(), p("one"), hr(), hr(), ul(li(p("two"), hr(), p("three"))), hr(), p("four")),
  "inline content": doc(
    p("ab", mention("m1"), "cd", br(), "ef"),
    p(math("x"), "gh", math("y")),
    p(text("bold", ["bold"]), link("linked"), text("both", ["link", { href }], ["bold"])),
    p(text("tone", ["textColor", { color: "red" }]), text("mark", ["highlight", { color: "yellow" }])),
    ul(li(p(mention("m2"))), li(p(link("site"), br()))),
    p("end"),
  ),
};

/** The text blocks of a document, each with where its content starts. */
function textBlocks(from: PMNode) {
  const found: { block: PMNode; start: number; size: number }[] = [];
  from.descendants((child, pos) => {
    if (child.isTextblock) found.push({ block: child, start: pos + 1, size: child.content.size });
    return !child.isTextblock;
  });
  return found;
}
const refsOf = (model: ReturnType<typeof bindDocument>) => blocksInOrder(model.project().blocks).filter(({ kind }) => kind === "text-block");

/**
 * The web's editor on a page, with what its extensions add to a deletion: a last line of text, and one plain line where
 * the whole page was deleted. A page that doesn't end in a paragraph gets one on the web as soon as it opens, before
 * any key, so such a page is compared without that extension on either side.
 */
function webPage(from: Y.Doc, trailing: boolean) {
  let view: FakeView | undefined;
  const editor = new Proxy({} as ReturnType<typeof tiptapEditor>, { get: (_, key) => Reflect.get(tiptapEditor(view!), key) });
  const keymap = getExtensionField(coreExtensions.Keymap, "addProseMirrorPlugins", { name: "keymap", options: {}, editor })!() as Plugin[];
  const clears = keymap.filter((plugin) => plugin.spec.appendTransaction);
  expect(clears).toHaveLength(1);
  return (view = webPeer(from, [...(trailing ? trailingNodePlugins : []), ...clears]));
}

const offsets = (size: number) => [...new Set([0, Math.min(1, size), Math.floor(size / 2), size])];
const keys = ["Backspace", "Delete", "type"] as const;

function pressed(view: FakeView, key: (typeof keys)[number], from: number, to: number) {
  if (key !== "type") return deleteKey(view, key, from, to);
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, from, to)));
  view.dispatch(view.state.tr.insertText("Xy"));
  return true;
}

/** Every range from one text block of a page to a later one. */
function* rangesOf(page: PMNode) {
  const blocks = textBlocks(page);
  for (const [first, from] of blocks.entries())
    for (const [index, to] of blocks.slice(first + 1).entries())
      for (const start of offsets(from.size))
        for (const end of offsets(to.size)) yield { first, last: first + 1 + index, start, end, from: from.start + start, to: to.start + end };
}
type Range = ReturnType<typeof rangesOf> extends Generator<infer T> ? T : never;

/** The edit of a range, by the model of a document it is given. */
const across = (model: ReturnType<typeof bindDocument>, { first, last, start, end }: Range, value: string) => {
  const refs = refsOf(model);
  return apply(model, {
    type: "replaceAcrossBlocks",
    from: { block: refs[first].ref, offset: start },
    to: { block: refs[last].ref, offset: end },
    text: value,
  });
};

/** What a page stores. Where a range takes all of a toggle's title, the web puts in a new empty one, without the ID the old one had. */
const wireOf = (from: Y.Doc) => JSON.stringify(normalizedWire(frag(from))).replace(/(\["detailsSummary",)\{"blockId":"[^"]*"\}/g, "$1{}");

/** What differs between the model and the web after one key on a range: the page, or the caret. */
function difference(base: Y.Doc, range: Range, key: (typeof keys)[number], trailing: boolean): string[] {
  const [native, web] = [clone(base, 20), clone(base, 20)];
  const model = bindDocument(frag(native), undefined, { trailingParagraph: trailing });
  const view = webPage(web, trailing);
  const label = `${range.first}@${range.start} to ${range.last}@${range.end} ${key}`;
  try {
    const result = across(model, range, key === "type" ? "Xy" : "");
    expect(pressed(view, key, range.from, range.to)).toBe(true);
    if (!result.ok) return [`${label}: refused, ${JSON.stringify(result)}`];
    webDoc(native).check();
    const [mine, its] = [wireOf(native), wireOf(web)];
    if (mine !== its) return [`${label}:\n  model ${mine}\n  web   ${its}`];
    const { selection } = view.state;
    const at = result.selection && model.resolveSelection(result.selection);
    const place = at && [refsOf(model).findIndex(({ ref }) => ref === at.from.block), at.from.offset];
    // The web selects a divider that a deletion left the caret beside; the model has a caret in text only.
    const caret =
      selection instanceof TextSelection ? selection : (Selection.findFrom(selection.$from, 1, true) ?? Selection.findFrom(selection.$from, -1, true));
    let expected = caret && [textBlocks(view.state.doc).findIndex(({ start }) => start === caret.$from.start()), caret.$from.parentOffset];
    // Typed into a title that cannot take the rest of the last line, which stays a line: the web puts the caret there.
    const { block } = textBlocks(webDoc(base))[range.first];
    const typed = [range.first, range.start + 2];
    if (key === "type" && block.type.name === "detailsSummary" && expected?.[1] === 0) expected = typed;
    return JSON.stringify(place) === JSON.stringify(expected) ? [] : [`${label}: caret ${JSON.stringify(place)}, the web's ${JSON.stringify(expected)}`];
  } finally {
    model.destroy();
    view.destroy();
    native.destroy();
    web.destroy();
  }
}

const endsInText = (page: PMNode) => page.lastChild!.type.name === "paragraph";

test.each(Object.entries(pages))(
  "deletes and types over every range of a page as the web does: %s",
  (_, page) => {
    const base = serialized(page, 10);
    const cases = [...rangesOf(webDoc(base))].flatMap((range) => keys.map((key) => [range, key] as const));
    expect(cases.length).toBeGreaterThan(50);
    expect(cases.flatMap(([range, key]) => difference(base, range, key, endsInText(page))).slice(0, 8)).toEqual([]);
  },
  60_000,
);

/** One line of text in each kind of block the iPad's editor edits, at the depths it can have there. */
const families: Record<string, (value: string) => PMNode> = {
  paragraph: (value) => styled(value),
  heading: (value) => h(value),
  bullet: (value) => ul(li(p(value))),
  number: (value) => ol(li(p(value))),
  "to-do": (value) => tl(ti(true, p(value))),
  "nested bullet": (value) => ul(li(p("outer"), ul(li(p(value)), li(p("next"))))),
  "nested to-do": (value) => tl(ti(false, p("outer"), tl(ti(true, p(value)), ti(false, p("next"))))),
  quote: (value) => bq(p(value)),
  "bullet in a quote": (value) => bq(h("head"), ul(li(p(value)), li(p("next")))),
  callout: (value) => co(p(value)),
  "bullet in a callout": (value) => co(h("head"), ul(li(p(value)), li(p("next")))),
  "toggle's title": (value) => tg(value, p("held")),
  "line in a toggle": (value) => tg("title", p(value), p("next")),
  "bullet in a toggle": (value) => tg("title", ul(li(p(value)), li(p("next")))),
};
const between: Record<string, ((value: string) => PMNode) | undefined> = { nothing: undefined, divider: hr, ...families };

test.each(Object.keys(families))(
  "a range that starts in this kind of block and ends in each other, over each other: %s",
  (start) => {
    const differences: string[] = [];
    let compared = 0;
    for (const end of Object.keys(families)) {
      for (const [name, middle] of Object.entries(between)) {
        const page = doc(p("before"), families[start]("alpha"), ...(middle ? [middle("middle")] : []), families[end]("omega"), p("after"));
        const base = serialized(page, 10);
        const lines: string[] = [];
        page.descendants((child) => void (child.isTextblock && lines.push(child.textContent)));
        const [first, last] = [lines.indexOf("alpha"), lines.indexOf("omega")];
        for (const range of rangesOf(webDoc(base))) {
          if (range.first !== first || range.last !== last || range.start === 1 || range.end === 1) continue;
          for (const key of keys) {
            if (key === "Delete") continue; // The same command as Backspace, compared on the pages above.
            compared++;
            differences.push(...difference(base, range, key, true).map((what) => `${start}, ${name}, ${end}: ${what}`));
          }
        }
      }
    }
    expect(compared).toBe(Object.keys(families).length * Object.keys(between).length * 9 * 2);
    expect(differences.slice(0, 6)).toEqual([]);
  },
  60_000,
);

/** `RANGE_PAGES=2000` compares more of them. */
test("random ranges on random pages are deleted and typed over as on the web", () => {
  const differences: string[] = [];
  let [compared, seed] = [0, 0];
  const r = (below: number) => {
    seed = (seed + 0x6d2b79f5) | 0;
    let value = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) % below;
  };
  const some = <T>(most: number, make: () => T) => Array.from({ length: 1 + r(most) }, make);
  const line = () => [p(), p("ab"), p("abc"), p("ab", br(), "c"), p(link("abc")), h("abc", 1 + r(3)), h("")][r(7)];
  const block = (depth: number): PMNode => {
    const kind = r(depth ? 10 : 5);
    if (kind < 4) return line();
    if (kind === 4) return hr();
    const items = () => some(3, () => [r(3) ? p("ab") : p(), ...(r(2) ? some(2, () => block(depth - 1)) : [])]);
    if (kind === 5) return (r(2) ? bq : co)(...some(3, () => block(depth - 1)));
    if (kind === 6) return ul(...items().map((content) => li(...content)));
    if (kind === 7) return ol(...items().map((content) => li(...content)));
    if (kind === 9) return tg(["", "ab", "abc"][r(3)], ...some(3, () => block(depth - 1)));
    return tl(...items().map((content) => ti(!r(2), ...content)));
  };
  const total = Number(process.env.RANGE_PAGES ?? 60);
  for (let page = 0; page < total; page++) {
    seed = page * 7919;
    const from = doc(...some(5, () => block(3)), p(...(r(2) ? ["end"] : [])));
    const base = serialized(from, 10);
    const ranges = [...rangesOf(webDoc(base))];
    for (let turn = 0; ranges.length && turn < 12; turn++) {
      compared++;
      differences.push(...difference(base, ranges[r(ranges.length)], keys[r(3)], true).map((what) => `page ${page}, ${from}: ${what}`));
    }
  }
  expect(compared).toBeGreaterThan(total * 9);
  expect(differences.slice(0, 6)).toEqual([]);
}, 600_000);

/** The web stamps the blocks that a deletion or typing changed, and none that only moved up. */
test("a range that was deleted or typed over is marked as edited as on the web", () => {
  const user = { id: "staff", name: "Staff" };
  const differences: string[] = [];
  let compared = 0;
  vi.useFakeTimers();
  vi.stubGlobal("window", { setTimeout, clearTimeout });
  vi.setSystemTime(1_000_000);
  try {
    const tracked = EditTracking.configure({ user });
    for (const page of [
      pages["paragraphs and headings"],
      pages["nested lists"],
      pages["nested to-dos"],
      pages.quotes,
      pages.callouts,
      pages.toggles,
      pages.dividers,
    ]) {
      const base = serialized(page, 10);
      for (const range of rangesOf(webDoc(base))) {
        for (const value of ["", "Xy"]) {
          const [native, web] = [clone(base, 20), clone(base, 21)];
          const model = bindDocument(frag(native), { user, now: Date.now });
          const view = webPeer(web, getExtensionField(tracked, "addProseMirrorPlugins", { options: tracked.options } as never)!() as Plugin[]);
          expect(across(model, range, value).ok).toBe(true);
          view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, range.from, range.to)));
          const { tr } = view.state;
          view.dispatch(value ? tr.insertText(value) : tr.deleteRange(range.from, range.to));
          vi.runOnlyPendingTimers();
          compared++;
          const [mine, its] = [wireOf(native), wireOf(web)];
          if (mine !== its) differences.push(`${JSON.stringify(range)} "${value}":\n  model ${mine}\n  web   ${its}`);
          model.destroy();
          view.destroy();
          native.destroy();
          web.destroy();
        }
      }
    }
  } finally {
    vi.useRealTimers();
    vi.stubGlobal("window", undefined);
  }
  expect(compared).toBeGreaterThan(1000);
  expect(differences.slice(0, 6)).toEqual([]);
});

/**
 * Someone else types at the same moment, in each line of a page. Two browsers are the measure: what they keep, the model
 * keeps. The iPad's `MoveTracker`, which follows typing in a line that moved up, is not part of this.
 */
test.each(["paragraphs", "one list", "lists"] as const)("typing of someone else is kept wherever two browsers keep it: %s", (name) => {
  const page = {
    paragraphs: doc(p("before"), p("alpha"), p("middle"), p("omega"), p("after")),
    "one list": doc(p("before"), ul(li(p("alpha")), li(p("middle")), li(p("omega")), li(p("next"))), p("after")),
    lists: doc(p("before"), ul(li(p("alpha"))), p("middle"), ul(li(p("omega")), li(p("next"))), p("after")),
  }[name];
  const base = serialized(page, 10);
  const texts = (from: Y.XmlFragment | Y.XmlElement): Y.XmlText[] =>
    from.toArray().flatMap((child) => (child instanceof Y.XmlText ? [child] : child instanceof Y.XmlElement ? texts(child) : []));
  /** Both edits in one document, in both orders: the lines it shows. */
  const merged = (one: Y.Doc, other: Y.Doc) => {
    const [first, second] = [
      [one, other],
      [other, one],
    ].map((order) => {
      const all = clone(base, 42);
      for (const from of order) Y.applyUpdate(all, Y.encodeStateAsUpdate(from));
      return normalizedWire(frag(all));
    });
    expect(second).toEqual(first);
    return JSON.stringify(first);
  };
  const tally = { both: 0, model: 0, web: 0, neither: 0 };
  for (const range of rangesOf(webDoc(base))) {
    if (range.first !== 1 || range.last !== 3) continue;
    for (const value of ["", "Xy"]) {
      const [native, web] = [clone(base, 20), clone(base, 20)];
      const model = bindDocument(frag(native));
      const view = webPeer(web);
      expect(across(model, range, value).ok).toBe(true);
      view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, range.from, range.to)));
      view.dispatch(value ? view.state.tr.insertText(value) : view.state.tr.deleteRange(range.from, range.to));
      for (const line of texts(frag(base)).keys()) {
        for (const at of [0, 1, 3, 4]) {
          for (const peerID of [15, 30]) {
            const peer = clone(base, peerID);
            texts(frag(peer))[line].insert(at, "[P]");
            const [mine, its] = [native, web].map((edited) => merged(edited, peer).split("[P]").length - 1);
            expect(Math.max(mine, its)).toBeLessThan(2);
            tally[mine ? (its ? "both" : "model") : its ? "web" : "neither"]++;
            // Where the first line goes from its start on, one of two empty halves stays: the web keeps the first
            // paragraph's node with the last one's text in it, the model the last paragraph itself, with all its text.
            const firstGoes = !value && range.start === 0;
            if (its && !mine) expect([line, firstGoes], JSON.stringify([range, value, line, at])).toEqual([1, true]);
            peer.destroy();
          }
        }
      }
      view.destroy();
      model.destroy();
      native.destroy();
      web.destroy();
    }
  }
  expect(tally.both).toBeGreaterThan(tally.neither);
  // The model keeps typing in the rest of the last line in more cases than the web loses it in the first.
  expect(tally.model).toBeGreaterThanOrEqual(tally.web);
});
