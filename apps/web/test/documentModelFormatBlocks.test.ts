import { getExtensionField } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import { TextSelection, type Plugin } from "@tiptap/pm/state";
import * as Y from "yjs";
import { expect, test, vi } from "vitest";
import { EditTracking } from "../src/editor/blockAttrs";
import { setTextKind, type TextKind } from "../src/editor/textKind";
import type { EditIntent } from "../../../packages/document-model/src/index";
import {
  apply,
  bindDocument,
  blocksInOrder,
  clone,
  normalizedWire,
  schema,
  serialized,
  tiptapEditor,
  trailingNodePlugins,
  webDoc,
  webPeer,
  type FakeView,
} from "./documentModelHarness";

/**
 * The block type menu, Tab and Shift-Tab over a selection of several blocks: the model beside the web's own commands (the
 * toolbar's text kinds, `toggleList`, `toggleBlockquote`, `setCallout`, `sinkListItem` and `liftListItem`), over every range
 * of the pages and over random ones.
 */

vi.hoisted(() => vi.stubGlobal("document", { querySelector: () => null, documentElement: { style: {} } }));

const node =
  (name: string, attrs: Record<string, unknown> | null = null) =>
  (...content: PMNode[]) =>
    schema.node(name, attrs, content);
const text = (value: string) => (value ? schema.text(value) : undefined);
const p = (value = "", attrs: Record<string, unknown> | null = null) => schema.node("paragraph", attrs, text(value));
const h = (value: string, level = 2) => schema.node("heading", { level, blockId: `id-${value}`, textAlign: "center" }, text(value));
const code = (value: string) => schema.node("codeBlock", { language: "ts", blockId: `id-${value}` }, text(value));
const [doc, li, ul, bq] = [node("doc"), node("listItem"), node("bulletList"), node("blockquote")];
const [ti, tl, ol, callout] = [node("taskItem", { checked: true }), node("taskList"), node("orderedList", { start: 3 }), node("callout", { emoji: "🌧️" })];
/** A toggle with every attribute it can have. */
const tg = (title: string, ...held: PMNode[]) =>
  schema.node("details", { level: 2, color: "green", blockId: `id-toggle-${title}` }, [
    schema.node("detailsSummary", { blockId: `id-title-${title}` }, text(title)),
    schema.node("detailsContent", null, held),
  ]);
const hr = () => schema.node("horizontalRule");
const image = () => schema.node("image", { src: "https://example.com/heron.jpg", alt: "A heron" });
const rich = () =>
  schema.node("paragraph", { textAlign: "center", color: "red", blockId: "rich" }, [
    schema.text("bold", [schema.mark("bold")]),
    schema.text(" and "),
    schema.node("userMention", { id: "m", userId: "ada", name: "Ada" }),
    schema.node("hardBreak"),
    schema.text("linked", [schema.mark("link", { href: "https://example.com" })]),
  ]);
const frag = (from: Y.Doc) => from.getXmlFragment("default");
/** A page as it is stored. The attributes of a block can stand in any order, which nothing reads. */
const stored = (from: Y.Doc) =>
  JSON.stringify(normalizedWire(frag(from)), (_, value: unknown) =>
    value && typeof value === "object" && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))) : value,
  );

const pages: Record<string, PMNode> = {
  "lines, headings and an empty one": doc(p("one"), h("two"), rich(), p(), h("five", 3), p("end")),
  "bullets with nested ones": doc(p("above"), ul(li(p("a")), li(p("b"), ul(li(p("b1")), li(p("b2")))), li(rich(), p("more")), li(p("d"))), p("end")),
  "a list of every kind inside another": doc(
    ol(li(p("a"), tl(ti(p("a1")), ti(p("a2")))), li(p("b"), ul(li(p("b1"))))),
    p("between"),
    tl(ti(p("c")), ti(p("d")), ti(p("e"))),
  ),
  "quotes, one in another": doc(p("above"), bq(p("a"), h("b"), p("c")), bq(p("d"), bq(p("e"), p("f"))), p("end")),
  "callouts, with a list and a quote": doc(callout(p("a"), p("b"), ul(li(p("c")), li(p("d")))), p("between"), callout(bq(p("e"), p("f")), p("g")), p("end")),
  "a list in a quote in an item": doc(ul(li(p("a"), bq(p("b"), ul(li(p("c")), li(p("d"))))), li(p("e"))), p("end")),
  "code among lines": doc(p("one"), code("a\n\n b\n"), p("two"), code("c"), code("d"), ul(li(p("e"), code("f")), li(p("g"))), p("end")),
  "toggles among lines": doc(p("one"), tg("title", p("a"), h("b"), code("c\nd")), p("two"), tg("next", p("e")), p("end")),
  "toggles with lists, and in them": doc(
    p("one"),
    tg("title", ul(li(p("a")), li(p("b"))), tg("inner", p("c"), p("d"))),
    ul(li(p("e"), tg("held", p("f"))), li(p("g"))),
    bq(tg("quoted", p("h")), p("i")),
    p("end"),
  ),
  "dividers and images between lines": doc(p("one"), hr(), p("two"), image(), h("three"), hr(), ul(li(p("a"), hr()), li(p("b"))), p("end")),
};

/** The text blocks of a page, each with where its content starts. */
function linesIn(from: PMNode) {
  const found: { start: number; size: number }[] = [];
  from.descendants((child, pos) => {
    if (child.isTextblock) found.push({ start: pos + 1, size: child.content.size });
    return !child.isTextblock;
  });
  return found;
}
interface Range {
  first: number;
  last: number;
  start: number;
  end: number;
}
/** Every range from one text block of a page to a later one; `edges`: also from the end of a line, or up to the start of one. */
function* rangesOf(page: PMNode, edges = true): Generator<Range> {
  const lines = linesIn(page);
  for (const [first, from] of lines.entries())
    for (let last = first + 1; last < lines.length; last++)
      for (const [start, end] of edges ? [[0, lines[last].size] as const, [from.size, 0] as const] : [[Math.min(1, from.size), lines[last].size] as const])
        yield { first, last, start, end };
}
const pointsOf = (model: ReturnType<typeof bindDocument>, { first, last, start, end }: Range) => {
  const refs = blocksInOrder(model.project().blocks).filter(({ kind }) => kind === "text-block");
  return { from: { block: refs[first].ref, offset: start }, to: { block: refs[last].ref, offset: end } };
};
function select(view: FakeView, { first, last, start, end }: Range) {
  const lines = linesIn(view.state.doc);
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, lines[first].start + start, lines[last].start + end)));
}
type Format = Omit<Extract<EditIntent, { type: "formatBlocks" }>, "type" | "range">;
interface Command extends Format {
  name: string;
  web: (view: FakeView) => boolean;
}
const commandsOf = (view: FakeView) => tiptapEditor(view).commands as unknown as Record<string, (...args: unknown[]) => boolean>;
const kind = (view: FakeView, to: TextKind) => {
  view.hasFocus = () => true;
  return setTextKind(tiptapEditor(view), to);
};
/** The item a key moves: of the innermost list that holds all of the selection. */
const itemType = ({ state: { selection } }: FakeView) => {
  const list = selection.$from.blockRange(selection.$to, ({ firstChild }) => /^(list|task)Item$/.test(firstChild?.type.name ?? ""));
  return list?.parent.firstChild!.type.name ?? "listItem";
};
/** The web has no command that takes a callout off: there the model does what ProseMirror's `lift` does. */
const inCallout = ({ state: { selection } }: FakeView) => selection.$from.blockRange(selection.$to)!.parent.type === schema.nodes.callout;
const commands: Command[] = [
  { name: "Text", format: "paragraph", web: (view) => kind(view, "paragraph") },
  ...([1, 2, 3] as const).map((level): Command => ({ name: `Heading ${level}`, format: "heading", ...{ level }, web: (view) => kind(view, `h${level}`) })),
  { name: "Bulleted list", format: "bulletList", web: (view) => commandsOf(view).toggleBulletList() },
  { name: "Numbered list", format: "orderedList", web: (view) => commandsOf(view).toggleOrderedList() },
  { name: "To-do list", format: "taskList", web: (view) => commandsOf(view).toggleTaskList() },
  { name: "Quote", format: "blockquote", web: (view) => commandsOf(view).toggleBlockquote() },
  { name: "Callout", format: "callout", web: (view) => (inCallout(view) ? commandsOf(view).lift("callout") : commandsOf(view).wrapIn("callout")) },
  { name: "Indent", format: "indent", web: (view) => commandsOf(view).sinkListItem(itemType(view)) },
  { name: "Outdent", format: "outdent", web: (view) => commandsOf(view).liftListItem(itemType(view)) },
];
const intentOf = ({ name: _name, web: _web, ...format }: Command, range: ReturnType<typeof pointsOf>) =>
  ({ type: "formatBlocks", range, ...format }) as EditIntent;

/**
 * How much text still is where it was, with the characters someone else can be typing between, by the size of the lines. On
 * the web a line can also end up in what held another one: its binding pairs blocks by their place, the model by the lines
 * they hold. An image, which the model cannot write anew, comes before any text.
 */
function kept(base: Y.Doc, edited: Y.Doc) {
  const names = new Set(["paragraph", "heading", "codeBlock", "detailsSummary"]);
  const linesOf = (from: Y.Doc) => {
    const blocks = [...frag(from).createTreeWalker((type) => type instanceof Y.XmlElement && names.has(type.nodeName))] as Y.XmlElement[];
    return blocks.map((block) => `${JSON.stringify(block._item!.id)} ${JSON.stringify(normalizedWire(block))}`);
  };
  const after = linesOf(edited);
  const sizes = linesIn(webDoc(base)).map(({ size }) => size + 1);
  const images = [...frag(base).createTreeWalker((type) => type instanceof Y.XmlElement && type.nodeName === "image")] as Y.XmlElement[];
  const text = linesOf(base).reduce((total, line, index) => total + (line === after[index] ? sizes[index] : 0), 0);
  return text + 1_000_000 * images.filter((image) => !Y.getItem(edited.store, image._item!.id).deleted).length;
}

/** With lists of the same kind that stand side by side made one. */
function joined(blocks: unknown): unknown {
  if (!Array.isArray(blocks)) return blocks;
  const out: unknown[] = [];
  for (const block of blocks.map(joined)) {
    const last = out.at(-1);
    if (Array.isArray(block) && Array.isArray(last) && /List$/.test(String(block[0])) && block[0] === last[0]) {
      out[out.length - 1] = [last[0], last[1], [...(last[2] as unknown[]), ...(block[2] as unknown[])]];
    } else out.push(block);
  }
  return out;
}

/** How many newline characters there are in the text of a page outside code. */
function newlines(from: Y.Doc) {
  let count = 0;
  webDoc(from).descendants((block, _, parent) => {
    if (block.isText && !parent!.type.spec.code) count += block.text!.split("\n").length - 1;
  });
  return count;
}
/**
 * A page as it is compared. Where a list or Text takes code out of what holds it, the web leaves its newlines in the text as
 * characters. The model makes line breaks of them, which look the same: so they are here.
 */
function compared(from: Y.Doc) {
  if (!newlines(from)) return stored(from);
  const copy = clone(from, 30);
  const view = webPeer(copy);
  const { tr } = view.state;
  view.state.doc.descendants((block, pos, parent) => {
    if (!block.isText || parent!.type.spec.code) return;
    for (const { index } of block.text!.matchAll(/\n/g)) tr.replaceWith(pos + index, pos + index + 1, schema.node("hardBreak"));
  });
  view.dispatch(tr);
  view.destroy();
  return stored(copy);
}

interface Counts {
  changed: number;
  refused: number;
  named: number;
  unjoined: number;
  textOnLists: number;
  noList: number;
}
/** What differs between the model and the web after a command on a range: the page, the selection, or what was written anew. */
function difference(base: Y.Doc, range: Range, command: Command, counts: Counts, trailingParagraph = false): string[] {
  const [native, web] = [clone(base, 20), clone(base, 20)];
  const model = bindDocument(frag(native), undefined, { trailingParagraph });
  const view = webPeer(web, trailingParagraph ? trailingNodePlugins : []);
  const label = `${range.first}@${range.start} to ${range.last}@${range.end}, ${command.name}`;
  try {
    select(view, range);
    const before = stored(base);
    const result = apply(model, intentOf(command, pointsOf(model, range)));
    command.web(view);
    const same = stored(web) === before;
    if (newlines(native) > newlines(base)) return [`${label}: newlines of code are characters in a line of text`];
    const [mine, its] = [native, web].map(compared);
    if (!result.ok) {
      if (result.reason !== "protected-content") counts.refused++;
      if (result.reason === "protected-content") {
        // It would have to be written anew: an image or the like among the lines, or beside them in what moves with them.
        counts.named++;
        const named = blocksInOrder(model.project().blocks).find(({ ref }) => ref === result.block);
        return named?.kind === "opaque-block" ? [] : [`${label}: refused without the name of what is in the way`];
      }
      if (!same && result.reason === "unsupported-structure" && /List$/.test(command.format)) {
        // No list can be made of the title of a toggle. The web still takes the lines out of what holds them, as plain text.
        const apart = clone(base, 20);
        const other = webPeer(apart, trailingParagraph ? trailingNodePlugins : []);
        select(other, range);
        commandsOf(other).clearNodes();
        other.destroy();
        if (compared(apart) === its) {
          counts.noList++;
          return [];
        }
      }
      return same && result.reason === "unsupported-structure" ? [] : [`${label}: refused, ${JSON.stringify(result)}\n  web   ${its}`];
    }
    if (same && command.format === "paragraph" && stored(native) !== before) {
      counts.textOnLists++;
      return [];
    }
    if (!same) counts.changed++;
    // Where the web makes other items of a list, it can lose the selection, and then joins the lists around another place.
    const { anchor, head } = view.state.selection;
    const lost = anchor === head && JSON.stringify(joined(JSON.parse(mine))) === JSON.stringify(joined(JSON.parse(its)));
    if (mine !== its && !lost) return [`${label}:\n  model ${mine}\n  web   ${its}`];
    if (mine !== its) counts.unjoined++;
    const [stays, staysOnWeb] = [native, web].map((from) => kept(base, from));
    if (stays < staysOnWeb) return [`${label}: ${stays} characters stay where they are, on the web ${staysOnWeb}`];
    const selection = result.selection && model.resolveSelection(result.selection);
    const refs = blocksInOrder(model.project().blocks).filter(({ kind }) => kind === "text-block");
    const at = (ref?: string) => refs.findIndex((block) => block.ref === ref);
    const place = selection && { first: at(selection.from.block), last: at(selection.to.block), start: selection.from.offset, end: selection.to.offset };
    // The web's own is only a caret once bullets have become to-dos.
    return JSON.stringify(place) === JSON.stringify(range) ? [] : [`${label}: selection ${JSON.stringify(place)}`];
  } finally {
    model.destroy();
    view.destroy();
    native.destroy();
    web.destroy();
  }
}

/** How many of the edits of each page change it, are refused as the web does nothing, and so on. */
const expected: Record<keyof typeof pages, Partial<Counts>> = {
  "lines, headings and an empty one": { changed: 268, refused: 60 },
  "bullets with nested ones": { changed: 562, refused: 158, textOnLists: 72 },
  "a list of every kind inside another": { changed: 546, refused: 174, textOnLists: 72 },
  "quotes, one in another": { changed: 449, refused: 145 },
  "callouts, with a list and a quote": { changed: 574, refused: 146, textOnLists: 50 },
  "a list in a quote in an item": { changed: 230, refused: 70, textOnLists: 30 },
  "code among lines": { changed: 572, refused: 160, textOnLists: 42 },
  "toggles among lines": { changed: 472, refused: 292, noList: 126 },
  "toggles with lists, and in them": { changed: 1208, refused: 898, textOnLists: 182, noList: 402 },
  "dividers and images between lines": { changed: 176, refused: 30, named: 112, textOnLists: 6 },
};
const none = (): Counts => ({ changed: 0, refused: 0, named: 0, unjoined: 0, textOnLists: 0, noList: 0 });

test.each(Object.entries(pages))(
  "a block type, a list, a quote, a callout or a depth over every range of a page is as the web has it: %s",
  (name, page) => {
    const base = serialized(page, 10);
    const counts = none();
    const differences = [...rangesOf(webDoc(base))].flatMap((range) => commands.flatMap((command) => difference(base, range, command, counts)));
    expect(differences.slice(0, 6)).toEqual([]);
    expect(counts).toEqual({ ...none(), ...expected[name] });
  },
  60_000,
);

/** `FORMAT_PAGES=2000` compares more pages. */
test("several-line formats over random ranges of random pages, one after another, are as the web has them", () => {
  let seed = 0;
  const r = (below: number) => {
    seed = (seed + 0x6d2b79f5) | 0;
    let value = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) % below;
  };
  const some = <T>(most: number, make: () => T) => Array.from({ length: r(most + 1) }, make);
  // Lines that are alike, so that a guess by comparing them would go wrong.
  const line = () => [() => p("abc".slice(r(3))), () => p("a"), rich, () => p("ab", { color: "red" }), () => h("a", 1 + r(3)), () => p()][r(6)]();
  const block = (depth: number): PMNode => {
    const kind = r(depth ? 12 : 7);
    if (kind < 5) return line();
    if (kind === 5) return code("a\nb".slice(r(3)));
    if (kind === 6) return r(3) ? hr() : image();
    const inside = () => [block(depth - 1), ...some(2, () => block(depth - 1))];
    if (kind === 7) return (r(2) ? bq : callout)(...inside());
    if (kind === 11) return tg("ab".slice(r(3)), ...inside());
    const items = [line(), ...some(2, line)].map((first) => [first.type.name === "heading" ? p("a") : first, ...some(1, () => block(depth - 1))]);
    if (kind === 8) return tl(...items.map((content) => ti(...content)));
    return (kind === 9 ? ul : ol)(...items.map((content) => li(...content)));
  };
  const total = Number(process.env.FORMAT_PAGES ?? 60);
  const counts = none();
  const differences: string[] = [];
  for (let page = 0; page < total; page++) {
    seed = page * 7919;
    const trailing = !!r(2);
    const base = serialized(doc(p("start"), ...some(6, () => block(2)), p("end")), 10);
    for (let turn = 0; turn < 8; turn++) {
      const ranges = [...rangesOf(webDoc(base), false)];
      if (!ranges.length) break;
      const [range, command] = [ranges[r(ranges.length)], commands[r(commands.length)]];
      differences.push(...difference(base, range, command, counts, trailing).map((what) => `page ${page}, turn ${turn}: ${what}`));
      // The page goes on as the web left it.
      const view = webPeer(base, trailing ? trailingNodePlugins : []);
      select(view, range);
      command.web(view);
      view.destroy();
    }
  }
  expect(differences.slice(0, 4)).toEqual([]);
  const { changed, refused, named, textOnLists, noList } = counts;
  expect(Math.min(changed, refused, named, textOnLists, noList)).toBeGreaterThan(total / 20);
}, 600_000);

const isTitle = (type: unknown) => type instanceof Y.XmlElement && type.nodeName === "detailsSummary";
/** Where the web changes the kind of a list it writes all its lines anew, and stamps those that stay as they were as well. */
test("the lines a format changed are marked as edited as on the web, and no others", () => {
  const user = { id: "staff", name: "Staff" };
  let [compared, stamped, rewritten] = [0, 0, 0];
  vi.useFakeTimers();
  vi.stubGlobal("window", { setTimeout, clearTimeout });
  vi.setSystemTime(1_000_000);
  try {
    const tracked = EditTracking.configure({ user });
    const plugins = () => getExtensionField(tracked, "addProseMirrorPlugins", { options: tracked.options } as never)!() as Plugin[];
    const lines = (from: Y.Doc) => {
      const found: { by: unknown; line: string }[] = [];
      webDoc(from).descendants((child) => {
        const { editedBy, editedByName: _name, editedAt: _at, ...attrs } = child.attrs;
        if (child.isTextblock) found.push({ by: editedBy, line: JSON.stringify([child.type.name, attrs, child.content]) });
      });
      return found;
    };
    for (const page of Object.values(pages)) {
      const base = serialized(page, 10);
      const old = lines(base);
      for (const range of rangesOf(webDoc(base), false)) {
        for (const command of commands) {
          const [native, web] = [clone(base, 20), clone(base, 21)];
          const model = bindDocument(frag(native), { user, now: Date.now });
          const view = webPeer(web, plugins());
          select(view, range);
          const done = apply(model, intentOf(command, pointsOf(model, range))).ok;
          command.web(view);
          vi.runOnlyPendingTimers();
          const its = lines(web);
          for (const [index, { by, line }] of done ? lines(native).entries() : []) {
            // The title of a toggle has no place for who edited it.
            if (by === undefined) continue;
            const changed = line !== old[index].line;
            const where = `${JSON.stringify(range)}, ${command.name}, line ${index}`;
            expect(by, where).toBe(changed ? "staff" : null);
            if (changed) expect(its[index].by, where).toBe("staff");
            else if (its[index].by) {
              expect(command.format, where).toMatch(/List$/);
              rewritten++;
            }
            stamped += Number(changed);
          }
          expect([...frag(native).createTreeWalker(isTitle)].some((title) => (title as Y.XmlElement).getAttribute("editedBy"))).toBe(false);
          compared += Number(done);
          model.destroy();
          view.destroy();
        }
      }
    }
  } finally {
    vi.useRealTimers();
    vi.stubGlobal("window", undefined);
  }
  expect([compared, stamped, rewritten].every((count) => count > 100)).toBe(true);
}, 600_000);
