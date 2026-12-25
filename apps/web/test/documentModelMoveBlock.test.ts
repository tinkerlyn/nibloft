import { getExtensionField, type Editor } from "@tiptap/core";
import { type Node as PMNode } from "@tiptap/pm/model";
import { TextSelection, type Plugin } from "@tiptap/pm/state";
import * as Y from "yjs";
import { expect, test, vi } from "vitest";
import { BlockShortcuts } from "../src/editor/blockActions";
import { EditTracking } from "../src/editor/blockAttrs";
import { blockRange, moveRange, selectBlocks } from "../src/editor/blockSelection";
import {
  apply,
  bindDocument,
  blocksInOrder,
  clone,
  counting,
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
 * Moving a block up and down: the model beside the web's own editor, for the same line and key (Mod+Shift+Arrow), with
 * who edited what. A page is compared as it is stored, so what moves keeps its link, formatting, mentions and checks.
 */

vi.hoisted(() => {
  vi.stubGlobal("document", { querySelector: () => null, documentElement: { style: {} } });
  vi.stubGlobal("requestAnimationFrame", () => 0);
});

type Direction = "up" | "down";
const DIRECTIONS = ["up", "down"] as const;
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
const [doc, li, ul, bq] = [node("doc"), node("listItem"), node("bulletList"), node("blockquote", { color: "gray", blockId: "id-quote" })];
const co = node("callout", { emoji: "🌧️", color: "blue-bg", blockId: "id-callout" });
const [ol, tl] = [node("orderedList", { start: 3, blockId: "id-numbers" }), node("taskList")];
const ti = (checked: boolean, ...content: PMNode[]) => node("taskItem", { checked, color: "green", blockId: `id-${content[0].textContent}` })(...content);
const hr = () => schema.node("horizontalRule", { blockId: "id-divider" });
const br = () => schema.node("hardBreak");
const math = (latex: string) => schema.node("mathInline", { latex });
const mention = (id: string) => schema.node("userMention", { id, userId: "u1", name: "Ann", by: "u2" });
const chip = () => schema.node("linkChip", { href: "https://example.com/", title: "Example" });
const table = (cell = "cell") => schema.node("table", null, [schema.node("tableRow", null, [schema.node("tableCell", null, [p(cell)])])]);
/** Every attribute the web gives a code block, none of them its default. */
const code = (value = "") => schema.node("codeBlock", { language: "typescript", wrap: true, blockId: `id-${value}` }, value ? text(value) : undefined);
const toggle = (title: string, ...held: PMNode[]) =>
  schema.node("details", { level: 2, blockId: `id-${title}` }, [
    schema.node("detailsSummary", null, title ? text(title, ["bold"]) : undefined),
    schema.node("detailsContent", null, held),
  ]);
const frag = (from: Y.Doc) => from.getXmlFragment("default");

const pages: Record<string, PMNode> = {
  "paragraphs and headings": doc(p("alpha"), h("beta"), styled("gamma"), p(), h("delta", 1), p("omega")),
  "a heading before the last line": doc(p("alpha"), h("beta"), p("omega")),
  "one line": doc(p("only")),
  "kinds of lists": doc(p("start"), ul(li(p("b1")), li(p("b2"))), ol(li(p("n1")), li(p("n2"))), tl(ti(true, p("t1")), ti(false, p("t2"))), p("end")),
  "lists side by side": doc(ul(li(p("a1")), li(p("a2"))), ul(li(p("b1")), li(p("b2"))), p(), ul(li(p("c1"))), p("end")),
  "nested lists": doc(ul(li(p("one"), ul(li(p("n1"), ul(li(p("d1")))), li(p("n2"))), p("tail")), li(p("two"), p("twob")), li(p("six"))), p("end")),
  "nested to-dos": doc(
    tl(ti(true, p("t1"), tl(ti(true, p("i1")), ti(false, p("i2")))), ti(false, p("t2"), h("head"))),
    ol(li(p("n1"), tl(ti(true, p("x"))))),
    p("end"),
  ),
  quotes: doc(bq(p("q1"), h("q2"), ul(li(p("i1")), li(p("i2")))), p("mid"), bq(p("r1"), bq(p("s1")), p("r2")), p("end")),
  callouts: doc(co(p("c1"), h("c2"), ul(li(p("i1")), li(p("i2")))), p("mid"), co(p("d1"), co(p("e1")), p("d2")), ul(li(p("x"), co(p("y"), p("z")))), p("end")),
  "callouts and quotes": doc(co(p("only")), bq(p("q1"), co(p("q2"))), co(bq(p("r1")), p("r2")), p()),
  code: doc(code("a\n\tb\n"), p("one"), code(), ul(li(p("i1"), code("c\nd")), li(p("i2"))), co(code("e")), code("f"), p("end")),
  dividers: doc(hr(), p("one"), hr(), hr(), ul(li(p("two"), hr(), p("three")), li(p("five"))), hr(), p("four")),
  toggles: doc(
    toggle("a", p("a1"), h("a2"), toggle("b", p("b1"), p("b2")), code("a3")),
    p("mid"),
    ul(li(p("i1"), toggle("c", p("c1"), ul(li(p("c2")), li(p("c3"))))), li(p("i2"))),
    co(toggle("d", p("d1"), p("d2")), p("e")),
    toggle("", p()),
    p("end"),
  ),
  "inline content": doc(
    p("ab", mention("m1"), "cd", br(), "ef", chip()),
    p(math("x"), "gh", math("y")),
    p(text("bold", ["bold"]), text("linked", ["link", { href: "https://example.com/" }]), text("both", ["italic"], ["strike"])),
    p(text("tone", ["textColor", { color: "red" }]), text("mark", ["highlight", { color: "yellow" }])),
    ul(li(p(mention("m2"))), li(p(text("site", ["code"]), br()))),
    p("end"),
  ),
};

/** What the iPad shows as a card: the model does not know it. */
const CARDS = ["table"];
/** Where the content of each text block starts, but for those in cards. */
function lines(from: PMNode) {
  const found: number[] = [];
  from.descendants((child, pos) => {
    if (child.isTextblock) found.push(pos + 1);
    return !child.isTextblock && !CARDS.includes(child.type.name);
  });
  return found;
}
const refsOf = (model: ReturnType<typeof bindDocument>) => blocksInOrder(model.project().blocks).filter(({ kind }) => kind === "text-block");

const user = { id: "staff", name: "Staff" };
function trackingPlugins() {
  const { options } = EditTracking.configure({ user });
  return getExtensionField(EditTracking, "addProseMirrorPlugins", { options } as never)!() as Plugin[];
}
/** Presses the web editor's own key; false when it does nothing. */
function press(view: FakeView, direction: Direction) {
  const editor = tiptapEditor(view) as Editor;
  const keys = getExtensionField(BlockShortcuts, "addKeyboardShortcuts", { name: "blockShortcuts", options: {}, editor } as never)!();
  return keys[direction === "up" ? "Mod-Shift-ArrowUp" : "Mod-Shift-ArrowDown"]!({ editor });
}
function withClock(run: () => void) {
  vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "Date"] });
  vi.stubGlobal("window", { setTimeout, clearTimeout });
  vi.setSystemTime(1_000_000);
  try {
    run();
  } finally {
    vi.useRealTimers();
    vi.stubGlobal("window", undefined);
  }
}
const endsInText = (page: PMNode) => page.lastChild!.type.name === "paragraph";

type Tally = { moves: number; stays: number; refused: number };
const none = (): Tally => ({ moves: 0, stays: 0, refused: 0 });
/** `web`: another way to move than the key at `line`, for the blocks up to the one `to` is in. */
type Options = { tracked?: boolean; to?: number; web?: (view: FakeView) => boolean };
/**
 * What differs between the model and the web after one move of the block a line is in. Without `tracked`, not who edited
 * what: moving a line down past a card, the web notes the lines in the card as edited, which the model never writes in.
 */
function difference(base: Y.Doc, line: number, direction: Direction, tally: Tally, { tracked = true, to = line, web }: Options = {}): string[] {
  const trailing = endsInText(webDoc(base));
  const [native, browser] = [clone(base, 20), clone(base, 20)];
  const model = bindDocument(frag(native), tracked ? { user, now: Date.now } : undefined, { trailingParagraph: trailing });
  const view = webPeer(browser, [...(trailing ? trailingNodePlugins : []), ...(tracked ? trackingPlugins() : [])]);
  const label = `line ${line}${to === line ? "" : ` to ${to}`} ${direction}`;
  try {
    const refs = refsOf(model);
    const shows = (at: number) => refsOf(model)[at] as Extract<(typeof refs)[number], { kind: "text-block" }>;
    const inline = shows(line).inline;
    const writes = counting(native);
    if (!web) view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, lines(view.state.doc)[line])));
    const moved = web ? web(view) : press(view, direction);
    vi.runOnlyPendingTimers();
    const result = apply(model, { type: "moveBlock", block: refs[line].ref, ...(to === line ? {} : { to: refs[to].ref }), direction });
    if (!result.ok) {
      tally.refused++;
      const card = blocksInOrder(model.project().blocks).find(({ ref }) => ref === result.block)?.name ?? "";
      return !writes.transactions && moved && result.reason === "protected-content" && CARDS.includes(card) ? [] : [`${label}: ${JSON.stringify(result)}`];
    }
    if (!moved) {
      tally.stays++;
      return writes.transactions || result.changed.length || result.inserted.length ? [`${label}: moved something, the web nothing`] : [];
    }
    tally.moves++;
    webDoc(native).check();
    const [mine, its] = [JSON.stringify(normalizedWire(frag(native))), JSON.stringify(normalizedWire(frag(browser)))];
    if (mine !== its) return [`${label}:\n  model ${mine}\n  web   ${its}`];
    const at = result.selection && model.resolveSelection(result.selection);
    const landed = at ? refsOf(model).findIndex(({ ref }) => ref === at.from.block) : -1;
    if (landed < 0 || at!.from.offset || JSON.stringify(shows(landed).inline) !== JSON.stringify(inline))
      return [`${label}: the caret is not in the moved line`];
    return [];
  } finally {
    model.destroy();
    view.destroy();
    native.destroy();
    browser.destroy();
  }
}

test("each line of every page moves its block as the web's key does", () => {
  withClock(() => {
    const [differences, tally] = [[] as string[], none()];
    for (const [name, page] of Object.entries(pages)) {
      const base = serialized(page, 10);
      for (const line of lines(webDoc(base)).keys())
        for (const direction of DIRECTIONS) differences.push(...difference(base, line, direction, tally).map((what) => `${name}, ${what}`));
    }
    expect(differences.slice(0, 6)).toEqual([]);
    expect(tally).toEqual({ moves: 138, stays: 84, refused: 0 });
  });
});

/** `MOVE_PAGES=2000` compares more of them. */
test("the block of a random line of random pages moves as on the web", () => {
  let seed = 0;
  const r = (below: number) => {
    seed = (seed + 0x6d2b79f5) | 0;
    let value = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) % below;
  };
  const some = <T>(most: number, make: () => T) => Array.from({ length: 1 + r(most) }, make);
  const line = () => [p(), p("ab"), p("abc"), p("ab", br(), "c"), p(text("abc", ["bold"])), h("abc", 1 + r(3)), h("")][r(7)];
  const block = (depth: number): PMNode => {
    const kind = r(depth ? 10 : 5);
    if (kind < 4) return line();
    if (kind === 4) return hr();
    if (kind === 9) return r(2) ? table() : toggle(["", "ab"][r(2)], ...some(3, () => block(depth - 1)));
    const items = () => some(3, () => [r(3) ? p("ab") : p(), ...(r(2) ? some(2, () => block(depth - 1)) : [])]);
    if (kind === 5) return (r(2) ? bq : co)(...some(3, () => block(depth - 1)));
    if (kind === 6) return ul(...items().map((content) => li(...content)));
    if (kind === 7) return ol(...items().map((content) => li(...content)));
    return tl(...items().map((content) => ti(!r(2), ...content)));
  };
  withClock(() => {
    const [differences, tally] = [[] as string[], none()];
    const total = Number(process.env.MOVE_PAGES ?? 60);
    for (let page = 0; page < total; page++) {
      seed = page * 7919;
      const from = doc(...some(6, () => block(3)), p(...(r(2) ? ["end"] : [])));
      const base = serialized(from, 10);
      for (const line of lines(webDoc(base)).keys()) {
        const direction = DIRECTIONS[r(2)];
        const tracked = !/table/.test(String(from));
        differences.push(...difference(base, line, direction, tally, { tracked }).map((what) => `page ${page}, ${from}: ${what}`));
      }
    }
    expect(differences.slice(0, 6)).toEqual([]);
    expect(Math.min(tally.moves, tally.stays, tally.refused * 100)).toBeGreaterThan(total);
  });
}, 600_000);

test("blocks side by side move together as the web's selected blocks do", () => {
  withClock(() => {
    const [differences, tally] = [[] as string[], none()];
    for (const [name, page] of Object.entries(pages)) {
      const base = serialized(page, 10);
      const from = webDoc(base);
      const starts = lines(from);
      /** Every two children of the page or of a list that hold lines, with the lines of the first and the last. */
      const groups: { from: number; to: number; first: number; last: number }[] = [];
      const visit = (parent: PMNode, start: number) => {
        const children: { pos: number; end: number; lines: number[] }[] = [];
        parent.forEach((child, offset) => {
          const [pos, end] = [start + offset, start + offset + child.nodeSize];
          children.push({ pos, end, lines: [...starts.keys()].filter((line) => starts[line] > pos && starts[line] < end) });
          visit(child, pos + 1);
        });
        if (parent !== from && !["bulletList", "orderedList", "taskList"].includes(parent.type.name)) return;
        const held = children.filter((child) => child.lines.length);
        for (const [index, first] of held.entries())
          for (const last of held.slice(index + 1)) groups.push({ from: first.pos, to: last.end, first: first.lines.at(-1)!, last: last.lines[0] });
      };
      visit(from, 0);
      for (const group of groups) {
        for (const direction of DIRECTIONS) {
          const web = (view: FakeView) => {
            view.dispatch(selectBlocks(view.state.tr, group.from, group.to));
            const tr = moveRange(view.state, blockRange(view.state.selection)!, direction === "up" ? -1 : 1);
            if (tr) view.dispatch(tr);
            return !!tr;
          };
          differences.push(...difference(base, group.first, direction, tally, { web, to: group.last }).map((what) => `${name}, ${what}`));
        }
      }
    }
    expect(differences.slice(0, 6)).toEqual([]);
    expect(tally).toEqual({ moves: 148, stays: 124, refused: 0 });
  });
});
