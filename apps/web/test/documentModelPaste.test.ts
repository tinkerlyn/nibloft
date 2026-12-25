import { Fragment, Slice, type Node as PMNode } from "@tiptap/pm/model";
import { Selection, TextSelection } from "@tiptap/pm/state";
import * as Y from "yjs";
import { expect, test, vi } from "vitest";
import { linkHref, parseTaskRepeat } from "@nibloft/shared";
import { readFragment, readHtml, type CopyRules } from "../../../packages/document-model/src/index";
import { apply, bindDocument, blocksInOrder, clone, normalizedWire, schema, serialized, trailingNodePlugins, webDoc, webPeer } from "./documentModelHarness";

/**
 * Copying a range and pasting it over another one: the model beside the web's own editor, for every kind of block the
 * iPad's editor has. What a real browser puts on its clipboard, and reads from it, is compared in the iPad app's
 * `test/document/mixed`; here is what a copy holds and what the page looks like after a paste.
 */

vi.hoisted(() => vi.stubGlobal("document", { querySelector: () => null, documentElement: { style: {} } }));

const origin = "https://notes.example";
const rules: CopyRules = {
  address: linkHref,
  repeat: (rule) => (parseTaskRepeat(rule) ? rule : null),
  page: (href) => (href.startsWith(`${origin}/page/`) ? href.slice(origin.length + 6) : null),
  label: (name) => name,
  opaque: ({ name }) => name,
  card: ({ name }) => name,
  pageAddress: (pageId) => `${origin}/page/${pageId}`,
  pageTitle: () => undefined,
};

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
const styled = (value: string) => schema.node("paragraph", { textAlign: "center", color: "red-bg", blockId: `id-${value}` }, text(value));
const h = (value: string, level = 2) => schema.node("heading", { level, blockId: `id-${value}` }, value ? text(value) : undefined);
const node =
  (name: string, attrs?: Record<string, unknown>) =>
  (...content: PMNode[]) =>
    schema.node(name, attrs, content);
const [doc, li, ul, bq, ol] = [node("doc"), node("listItem"), node("bulletList"), node("blockquote"), node("orderedList", { start: 3, type: "a" })];
const [co, tl] = [node("callout", { emoji: "🌧️", color: "blue-bg" }), node("taskList")];
const ti = (checked: boolean, ...content: PMNode[]) => node("taskItem", { checked, repeat: "1w:1,4" })(...content);
const code = (value: string) => schema.node("codeBlock", { language: "c++", wrap: true, blockId: `id-${value}` }, value ? text(value) : undefined);
const tg = (title: string | PMNode[], ...held: PMNode[]) =>
  schema.node("details", { level: 2, color: "green-bg", blockId: `id-${String(title)}` }, [
    schema.node("detailsSummary", null, typeof title === "string" ? (title ? text(title) : undefined) : title),
    schema.node("detailsContent", null, held),
  ]);
const hr = () => schema.node("horizontalRule");
const br = () => schema.node("hardBreak");
const inline = {
  bold: () => text("bold", ["bold"], ["italic"]),
  link: () => text("link", ["link", { href: "https://example.com/?a=1&b=2", icon: "🔗" }]),
  colours: () => text("tone", ["textColor", { color: "red" }], ["highlight", { color: "green" }]),
  code: () => text("a < b", ["code"]),
  mention: () => schema.node("userMention", { userId: "u1", name: "Ann" }),
  chip: () => schema.node("linkChip", { href: "https://example.com/x", title: 'A "chip"' }),
  page: () => schema.node("pageLink", { pageId: "p-1", title: "Target & co" }),
  date: () => schema.node("dateMention", { date: "2026-12-31" }),
  math: () => schema.node("mathInline", { latex: "x<y" }),
};
const rich = () =>
  p(
    "a ",
    inline.bold(),
    "  ",
    inline.link(),
    inline.mention(),
    inline.chip(),
    " ",
    inline.page(),
    br(),
    inline.date(),
    inline.math(),
    inline.colours(),
    inline.code(),
  );

const pages: Record<string, PMNode> = {
  "paragraphs and headings": doc(p("alpha"), h("beta"), styled("gamma"), p(), h("delta", 1), p("omega")),
  "inline content": doc(rich(), ul(li(rich())), p("end")),
  lists: doc(p("start"), ul(li(p("b1")), li(p("b2"))), ol(li(p("n1")), li(p("n2"))), tl(ti(true, p("t1")), ti(false, p("t2"))), p("end")),
  nested: doc(
    ul(li(p("one"), ul(li(p("n1"), ol(li(p("d1")))), li(p("n2"))), p("tail")), li(p("two"))),
    tl(ti(true, p("t1"), tl(ti(false, p("t2"))))),
    p("end"),
  ),
  "quotes and callouts": doc(bq(p("q1"), h("q2"), ul(li(p("i1")))), co(p("c1"), bq(p("c2")), ul(li(p("c3")))), p(), p("end")),
  dividers: doc(hr(), p("one"), hr(), ul(li(p("two"), hr(), p("three"))), p("four")),
  code: doc(p("one"), code("a\n b\n"), rich(), ul(li(p("i1"), code("c\nd"), p("i2"))), bq(code("e"), p("q")), code(""), p("end")),
  toggles: doc(
    p("one"),
    tg("t1", p("h1"), p("h2")),
    tg([text("t"), inline.bold()], ul(li(p("i1"), tg("t2", p())), li(p("i2"))), code("c\nd"), rich()),
    bq(p("q"), tg("", bq(p("h3")))),
    p("end"),
  ),
  empty: doc(p()),
};

const frag = (from: Y.Doc) => from.getXmlFragment("default");
/** A page as the web writes it; one empty paragraph is not written by it, but can be left of a page. */
function written(page: PMNode, clientID: number) {
  const made = serialized(page, clientID);
  if (!frag(made).length) frag(made).push([new Y.XmlElement("paragraph")]);
  return made;
}
function textBlocks(from: PMNode) {
  const found: { start: number; size: number }[] = [];
  from.descendants((child, pos) => {
    if (child.isTextblock) found.push({ start: pos + 1, size: child.content.size });
    return !child.isTextblock;
  });
  return found;
}
type Range = { first: number; last: number; start: number; end: number; from: number; to: number };
/** Every range between the starts, middles and ends of a page's text blocks, carets included. */
function rangesOf(page: PMNode): Range[] {
  const points = textBlocks(page).flatMap(({ start, size }, block) =>
    [...new Set([0, Math.floor(size / 2), size])].map((offset) => ({ block, offset, at: start + offset })),
  );
  return points.flatMap((from, index) =>
    points.slice(index).map((to) => ({ first: from.block, last: to.block, start: from.offset, end: to.offset, from: from.at, to: to.at })),
  );
}

/** Every range that something is copied from. */
const copiesOf = (page: PMNode) => rangesOf(page).filter(({ from, to }) => from < to);

type Model = ReturnType<typeof bindDocument>;
const refsOf = (model: Model) => blocksInOrder(model.project().blocks).filter(({ kind }) => kind === "text-block");
const rangeIn = (model: Model, { first, last, start, end }: Range) => {
  const refs = refsOf(model);
  return { from: { block: refs[first].ref, offset: start }, to: { block: refs[last].ref, offset: end } };
};

/** What the web's copy holds of a range: the slice, without the attributes that its HTML leaves out. */
function webCopy(page: PMNode, { from, to }: Range): Slice {
  const hidden = ["blockId", "editedBy", "editedByName", "editedAt", "id", "by"];
  const shown = (part: PMNode): PMNode =>
    part.isText
      ? part
      : part.type.create(
          Object.fromEntries(Object.entries(part.attrs).filter(([key]) => !hidden.includes(key))),
          Fragment.from(part.content.content.map(shown)),
          part.marks,
        );
  const slice = page.slice(from, to, true);
  return new Slice(Fragment.from(slice.content.content.map(shown)), slice.openStart, slice.openEnd);
}

/** prosemirror-view's `doPaste`. */
function webPaste(view: ReturnType<typeof webPeer>, { from, to }: Range, slice: Slice) {
  const { tr } = view.state;
  tr.setSelection(TextSelection.create(view.state.doc, from, to));
  const single = !slice.openStart && !slice.openEnd && slice.content.childCount === 1 ? slice.content.firstChild : null;
  view.dispatch(single ? tr.replaceSelectionWith(single, false) : tr.replaceSelection(slice));
}

/**
 * What the web's editor is given where the model differs from it on purpose: lines from inside a quote, a callout or a list
 * go on in the one they are pasted into. The web puts another one inside it when they go in at the start of a line.
 */
function goingOn(slice: Slice, page: PMNode, pos: number): Slice {
  const $pos = page.resolve(pos);
  const looks = ({ type, attrs }: PMNode) => [type.name, ...(type.name === "blockquote" || type.name === "callout" ? [attrs.color, attrs.emoji] : [])].join();
  const place = Array.from({ length: $pos.depth }, (_, index) => looks($pos.node(index + 1)));
  const isLine = (block: PMNode | null) => !block || block.isTextblock || block.isInline;
  let best = slice;
  for (let [{ content, openStart, openEnd }, around] = [slice, [] as string[]]; openStart && openEnd && content.childCount === 1;) {
    const [box] = content.content;
    if (isLine(box)) break;
    around = [...around, looks(box)];
    ({ content } = box);
    [openStart, openEnd] = [openStart - 1, openEnd - 1];
    const next = content.firstChild;
    const fits = place.some((_, at) => {
      const after = place[at + around.length];
      return (
        around.every((look, index) => look === place[at + index]) &&
        after !== undefined &&
        (at + around.length === place.length - 1 || after.split(",")[0] === next?.type.name)
      );
    });
    if (fits) best = new Slice(content, openStart, openEnd);
  }
  return best;
}

type Stored = [name: string, attrs: object, content: Stored[]] | { text: { insert: string; attributes?: object }[] };
/**
 * The web leaves the newlines of code as characters in a line of text; the model makes hard breaks of them, as when typed,
 * and spaces in the title of a toggle.
 */
const broken = (nodes: Stored[], holder = ""): unknown[] =>
  nodes.flatMap((node): unknown[] => {
    if (Array.isArray(node)) return [[node[0], node[1], broken(node[2], node[0])]];
    return node.text.flatMap(({ insert, attributes }) =>
      (holder === "codeBlock" ? [insert] : holder === "detailsSummary" ? [insert.replaceAll("\n", " ")] : insert.split("\n")).flatMap((line, index) => [
        ...(index ? [["hardBreak", {}, []]] : []),
        ...(line ? [[line, attributes]] : []),
      ]),
    );
  });
/** A page as stored, without who wrote a block and what links to it: those are for the model's own tests. */
const compared = (from: Y.Doc) =>
  JSON.stringify(broken(normalizedWire(frag(from)) as Stored[]), (key, value: unknown) => (key === "blockId" || key.startsWith("edited") ? undefined : value));

/** A slice as a copy has it: each page link with its address, without which it could be of any server. */
const json = (slice: Slice) => {
  const content: unknown = JSON.parse(JSON.stringify(slice.content.toJSON()), (_, value: { type?: string; attrs: { pageId: string } } | null) =>
    value?.type === "pageLink" ? { ...value, attrs: { ...value.attrs, href: rules.pageAddress(value.attrs.pageId) } } : value,
  );
  return { version: 1, openStart: slice.openStart, openEnd: slice.openEnd, content };
};

test.each(Object.entries(pages).filter(([name]) => name !== "empty"))("a copy holds what the web's holds, as JSON and as HTML: %s", (_, page) => {
  const base = written(page, 10);
  const model = bindDocument(frag(base));
  const its = webDoc(base);
  for (const range of copiesOf(its)) {
    const copied = model.copy(rangeIn(model, range), rules)!;
    const expected = readFragment(json(webCopy(its, range)), rules)!.slice;
    for (const read of [JSON.parse(copied.fragment), readHtml(copied.html)]) {
      const { slice } = readFragment(read, rules)!;
      // ProseMirror drops a hard break that ends a block of HTML.
      if (/<br><\/(p|h\d)>/.test(copied.html)) continue;
      expect([slice.toString(), JSON.stringify(slice.toJSON())]).toEqual([expected.toString(), JSON.stringify(expected.toJSON())]);
    }
  }
  model.destroy();
});

/** What differs between the model and the web after a paste: the page, or the caret. */
function difference(base: Y.Doc, range: Range, slice: Slice, trailing: boolean): string[] {
  const [native, web] = [clone(base, 20), clone(base, 20)];
  const model = bindDocument(frag(native), undefined, { trailingParagraph: trailing });
  const view = webPeer(web, trailing ? trailingNodePlugins : []);
  const label = `${range.first}@${range.start} to ${range.last}@${range.end}, ${slice}`;
  try {
    const before = compared(native);
    // In code the web's editor reads a paste as plain text, whatever it is: that is a `replaceText` here.
    const inCode = view.state.doc.resolve(range.from).parent.type.name === "codeBlock";
    webPaste(view, range, goingOn(slice, view.state.doc, range.from));
    const fragment = readFragment(json(slice), rules)!;
    const result = apply(model, { type: "insertFragment", range: rangeIn(model, range), fragment });
    if (!result.ok) return inCode && compared(native) === before ? [] : [`${label}: refused, ${JSON.stringify(result)}`];
    if (inCode) return [`${label}: pasted into code`];
    webDoc(native).check();
    const [mine, its] = [compared(native), compared(web)];
    if (mine !== its) return [`${label}:\n  model ${mine}\n  web   ${its}`];
    const { selection } = view.state;
    const at = result.selection && model.resolveSelection(result.selection);
    const place = at && [refsOf(model).findIndex(({ ref }) => ref === at.from.block), at.from.offset];
    const caret =
      selection instanceof TextSelection ? selection : (Selection.findFrom(selection.$from, 1, true) ?? Selection.findFrom(selection.$from, -1, true));
    const expected = caret && [textBlocks(view.state.doc).findIndex(({ start }) => start === caret.$from.start()), caret.$from.parentOffset];
    return JSON.stringify(place) === JSON.stringify(expected) ? [] : [`${label}: caret ${JSON.stringify(place)}, the web's ${JSON.stringify(expected)}`];
  } finally {
    model.destroy();
    view.destroy();
    native.destroy();
    web.destroy();
  }
}

test.each(Object.entries(pages))(
  "a paste leaves the page as the web's does, over every range: %s",
  (_, page) => {
    const base = written(page, 10);
    const targets = rangesOf(webDoc(base));
    const every = targets.length > 600 ? 1 : 3;
    const differences: string[] = [];
    let [copy, turn] = [0, 0];
    for (const source of Object.values(pages)) {
      const its = webDoc(written(source, 11));
      for (const range of copiesOf(its)) {
        const slice = webCopy(its, range);
        // Every third copy, others on each page, or each one on a page with many ranges, and each over another range:
        // together over all of them.
        if (copy++ % every !== Object.values(pages).indexOf(page) % every) continue;
        const target = targets[turn++ % targets.length];
        differences.push(...difference(base, target, slice, page.lastChild!.type.name === "paragraph"));
      }
    }
    expect(turn).toBeGreaterThan(targets.length);
    expect(differences.slice(0, 4)).toEqual([]);
  },
  120_000,
);
