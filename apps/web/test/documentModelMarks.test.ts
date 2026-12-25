import { getExtensionField } from "@tiptap/core";
import { type Node as PMNode } from "@tiptap/pm/model";
import { TextSelection, type Plugin } from "@tiptap/pm/state";
import * as Y from "yjs";
import { expect, test, vi } from "vitest";
import { EditTracking } from "../src/editor/blockAttrs";
import { applyLink } from "../src/editor/links";
import type { EditIntent, MarkName } from "../../../packages/document-model/src/index";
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
  webDoc,
  webPeer,
  type FakeView,
} from "./documentModelHarness";

/**
 * Marks and links over a selection of several blocks: the model beside the web's own commands (`toggleMark`, `setTextColor`,
 * `setHighlight` and the link dialog's `applyLink`), over every range of the pages and over random ones.
 */

vi.hoisted(() => vi.stubGlobal("document", { querySelector: () => null, documentElement: { style: {} } }));

type Marked = readonly [name: MarkName, attrs?: Record<string, unknown>];
const text = (value: string, ...marks: Marked[]) =>
  schema.text(
    value,
    marks.map((mark) => schema.mark(...mark)),
  );
const inline = (content: (string | PMNode)[]) => content.map((part) => (typeof part === "string" ? text(part) : part));
const p = (...content: (string | PMNode)[]) => schema.node("paragraph", null, inline(content));
const h = (...content: (string | PMNode)[]) => schema.node("heading", { level: 2, blockId: "id-heading" }, inline(content));
const node =
  (name: string, attrs?: Record<string, unknown>) =>
  (...content: PMNode[]) =>
    schema.node(name, attrs, content);
const [doc, li, ul, bq, callout] = [node("doc"), node("listItem"), node("bulletList"), node("blockquote"), node("callout", { emoji: "🌧️" })];
const [ti, tl] = [node("taskItem", { checked: true }), node("taskList")];
const hr = () => schema.node("horizontalRule");
const br = () => schema.node("hardBreak");
const mention = () => schema.node("userMention", { id: "m1", userId: "u1", name: "Ann", by: "u2" });
const code = (value: string) => schema.node("codeBlock", { language: "ts" }, schema.text(value));
const toggle = (title: PMNode[], ...held: PMNode[]) =>
  schema.node("details", { level: 2 }, [schema.node("detailsSummary", null, title), schema.node("detailsContent", null, held)]);
const image = () => schema.node("image", { src: "https://example.com/heron.jpg", alt: "A heron" });
const equation = () => schema.node("mathBlock", { latex: "x^2" });
const [href, other] = ["https://example.com/", "https://example.org/other"];
const frag = (from: Y.Doc) => from.getXmlFragment("default");
/** A page as it is stored. Marks set one after another can stand in either order, which nothing reads. */
const stored = (from: Y.Doc) =>
  JSON.stringify(normalizedWire(frag(from)), (_, value: unknown) =>
    value && typeof value === "object" && !Array.isArray(value) ? Object.fromEntries(Object.entries(value).sort(([a], [b]) => a.localeCompare(b))) : value,
  );

const pages: Record<string, PMNode> = {
  "plain lines of every kind": doc(
    p("alpha"),
    h("beta"),
    p(),
    ul(li(p("one"), ul(li(p("two")))), li(p("three"))),
    tl(ti(p("to-do"))),
    bq(p("said")),
    callout(p("noted")),
  ),
  "one mark over all, one over some": doc(
    p(text("bold", ["bold"])),
    h(text("both", ["bold"], ["italic"])),
    p(text("half", ["bold"]), "rest"),
    p(text("last", ["bold"])),
  ),
  "code beside other marks": doc(
    p(text("code", ["code"]), "ab"),
    p(text("bold", ["bold"])),
    p(text("code", ["code"])),
    p(text("under", ["underline"]), text("struck", ["strike"])),
    p(text("site", ["link", { href }]), text("code", ["code"])),
  ),
  colours: doc(
    p(text("red", ["textColor", { color: "red" }]), text("blue", ["textColor", { color: "blue" }])),
    ul(li(p(text("red", ["textColor", { color: "red" }], ["bold"])))),
    p(text("yellow", ["highlight", { color: "yellow" }])),
    p(text("green", ["highlight", { color: "green" }]), "none"),
  ),
  links: doc(p("ab", text("cd", ["link", { href }])), p(text("ef", ["link", { href }], ["bold"])), h(text("gh", ["link", { href: other, icon: "🐦" }]), "ij")),
  "atoms and line breaks": doc(p("ab", mention(), "cd"), p(mention()), p("ef", br(), text("gh", ["bold"])), p(br())),
  "blocks without text to mark": doc(p("ab"), hr(), p(text("cd", ["bold"])), code("let a"), image(), equation(), ul(li(p("ef"), code("let b"))), p("gh")),
  toggles: doc(p("ab"), toggle([text("cd"), text("ef", ["bold"])], p("gh"), toggle([], p(text("ij", ["bold"])))), p("kl")),
};

/** The link dialog, opened on the selection and closed with an address, or with "Remove". */
function dialog(view: FakeView, link: string | null) {
  const { from, to } = view.state.selection;
  const shown = view.state.doc.textBetween(from, to, " ");
  applyLink(view as never, { kind: "mark", from, to }, link ? { style: "link", href: link, text: shown, icon: null, description: "", image: null } : null);
}
/**
 * The dialog takes the text of a selection that begins or ends with a space or an empty line for a new one, and puts it in
 * one line in place of all of them. The model has only what it does for any other selection: the lines stay.
 */
const dialogKeepsLines = ({ state: { doc, selection } }: FakeView) => {
  const shown = doc.textBetween(selection.from, selection.to, " ");
  return shown !== "" && shown === shown.trim();
};

type Command = { name: string; intent: (range: Extract<EditIntent, { type: "toggleMark" }>["range"]) => EditIntent; web: (view: FakeView) => void };
const toggles: Marked[] = [["bold"], ["italic"], ["underline"], ["strike"], ["code"], ["textColor", { color: "red" }], ["highlight", { color: "yellow" }]];
const commandsOf = (view: FakeView) => tiptapEditor(view).commands as unknown as Record<string, (...args: unknown[]) => boolean>;
const commands: Command[] = [
  ...toggles.map(([mark, attrs]): Command => ({
    name: `toggle ${mark}`,
    intent: (range) => ({ type: "toggleMark", range, mark, attrs: attrs as never }),
    web: (view) => void commandsOf(view).toggleMark(mark, attrs),
  })),
  {
    name: "no colour",
    intent: (range) => ({ type: "setMark", range, mark: "textColor", attrs: null }),
    web: (view) => void commandsOf(view).unsetMark("textColor"),
  },
  ...[href, null].map((link): Command => ({
    name: link ? "link" : "no link",
    intent: (range) => ({ type: "setMark", range, mark: "link", attrs: link ? { href: link } : null }),
    web: (view) => {
      const { from, to } = view.state.selection;
      if (link && !dialogKeepsLines(view)) {
        const mark = schema.marks.link.create({ href: link });
        view.dispatch(view.state.tr.removeMark(from, to, mark.type).addMark(from, to, mark));
      } else dialog(view, link);
    },
  })),
];

/** The text blocks the model edits, each with where its content starts. */
function lines(from: PMNode) {
  const found: { start: number; size: number }[] = [];
  from.descendants((child, pos) => {
    if (child.isTextblock) found.push({ start: pos + 1, size: child.content.size });
    return !child.isTextblock;
  });
  return found;
}
const offsets = (size: number) => [...new Set([0, Math.min(1, size), Math.floor(size / 2), size])];

/** Every range from one text block of a page to a later one. */
function* rangesOf(page: PMNode) {
  const blocks = lines(page);
  for (const [first, from] of blocks.entries())
    for (const [index, to] of blocks.slice(first + 1).entries())
      for (const start of offsets(from.size))
        for (const end of offsets(to.size)) yield { first, last: first + 1 + index, start, end, from: from.start + start, to: to.start + end };
}
type Range = ReturnType<typeof rangesOf> extends Generator<infer T> ? T : never;

const pointsOf = (model: ReturnType<typeof bindDocument>, { first, last, start, end }: Range) => {
  const refs = blocksInOrder(model.project().blocks).filter(({ kind }) => kind === "text-block");
  return { from: { block: refs[first].ref, offset: start }, to: { block: refs[last].ref, offset: end } };
};
const select = (view: FakeView, { from, to }: Range) => view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, from, to)));

/** What differs between the model and the web after a command on a range: the page, the selection, or whether it wrote. */
function difference(base: Y.Doc, range: Range, command: Command): string[] {
  const [native, web] = [clone(base, 20), clone(base, 20)];
  const model = bindDocument(frag(native));
  const view = webPeer(web);
  const label = `${range.first}@${range.start} to ${range.last}@${range.end}, ${command.name}`;
  try {
    select(view, range);
    const [mine, its] = [counting(native), counting(web)];
    const points = pointsOf(model, range);
    const result = apply(model, command.intent(points));
    command.web(view);
    if (!result.ok) return [`${label}: refused, ${JSON.stringify(result)}`];
    if (stored(native) !== stored(web)) return [`${label}:\n  model ${stored(native)}\n  web   ${stored(web)}`];
    if (!!mine.updates !== !!its.updates) return [`${label}: ${mine.updates} updates, the web's ${its.updates}`];
    const selection = result.selection && model.resolveSelection(result.selection);
    return JSON.stringify(selection) === JSON.stringify(points) ? [] : [`${label}: selection ${JSON.stringify(selection)}`];
  } finally {
    model.destroy();
    view.destroy();
    native.destroy();
    web.destroy();
  }
}

test.each(Object.entries(pages))(
  "a mark, a colour or a link over every range of a page is as the web has it: %s",
  (_, page) => {
    const base = serialized(page, 10);
    const cases = [...rangesOf(webDoc(base))].flatMap((range) => commands.map((command) => [range, command] as const));
    expect(cases.length).toBeGreaterThan(200);
    expect(cases.flatMap(([range, command]) => difference(base, range, command)).slice(0, 6)).toEqual([]);
  },
  60_000,
);

/** The code a page holds, as the web's editor shows it once it has read the page, and as is stored then. */
function codeOnTheWeb(from: Y.Doc) {
  const wrote = counting(from);
  const view = webPeer(from);
  const codes = (page: PMNode) => {
    const found: string[] = [];
    page.descendants((block) => void (block.type.name === "codeBlock" && found.push(block.textContent)));
    return found;
  };
  const shown = { shown: codes(view.state.doc), stored: codes(webDoc(from)), wrote: wrote.updates };
  view.destroy();
  return shown;
}
test("the web's editor still shows the code in a selection that was marked on the iPad; it would drop code with a mark in it, for everyone", () => {
  const page = doc(p("one two"), code("let a\nlet b"), p("three four"), ul(li(p("five"), code("let c"))), bq(code("let d")), p("six"));
  const base = serialized(page, 10);
  const texts = ["let a\nlet b", "let c", "let d"];
  const range = [...rangesOf(webDoc(base))].find(({ first, last, start, end }) => !first && last === 6 && start === 1 && end === 1)!;
  for (const command of commands.filter(({ name }) => !name.startsWith("no "))) {
    const native = clone(base, 20);
    const model = bindDocument(frag(native));
    expect(apply(model, command.intent(pointsOf(model, range))), command.name).toMatchObject({
      ok: true,
      changed: expect.arrayContaining([expect.anything()]) as never,
    });
    model.destroy();
    expect(codeOnTheWeb(native), command.name).toEqual({ shown: texts, stored: texts, wrote: 0 });
  }
  const marked = clone(base, 20);
  ((frag(marked).get(1) as Y.XmlElement).get(0) as Y.XmlText).format(0, 3, { bold: {} });
  expect(codeOnTheWeb(marked)).toEqual({ shown: texts.slice(1), stored: texts.slice(1), wrote: 1 });
});

/** The second time a mark is off again wherever the first time put it on; `MARK_PAGES=2000` compares more pages. */
test("marks over random ranges of random pages, one after another, are as the web has them", () => {
  const differences: string[] = [];
  let [compared, seed] = [0, 0];
  const r = (below: number) => {
    seed = (seed + 0x6d2b79f5) | 0;
    let value = Math.imul(seed ^ (seed >>> 15), 1 | seed);
    value = (value + Math.imul(value ^ (value >>> 7), 61 | value)) ^ value;
    return ((value ^ (value >>> 14)) >>> 0) % below;
  };
  const links: Marked[] = [
    ["link", { href }],
    ["link", { href: other }],
  ];
  const some = <T>(most: number, make: () => T) => Array.from({ length: r(most + 1) }, make);
  const marked = () => (r(6) ? [...toggles, ...links].filter(([name]) => name !== "code" && !r(4)) : [["code"] as const]);
  const piece = () => (r(6) ? text("abc".slice(r(3)), ...marked()) : r(2) ? mention() : br());
  const line = () => (r(4) ? p : h)(...some(3, piece));
  const block = (depth: number): PMNode => {
    const kind = r(depth ? 10 : 6);
    if (kind < 5) return line();
    if (kind === 5) return [hr, image, equation, () => code("let a")][r(4)]();
    const inside = () => [block(depth - 1), ...some(2, () => block(depth - 1))];
    if (kind === 6) return (r(2) ? bq : callout)(...inside());
    if (kind === 9) return toggle(r(4) ? [text("abc".slice(r(3)), ...marked())] : [], ...inside());
    const items = [p("ab"), ...some(2, line)].map((first) => [first.type.name === "heading" ? p("cd") : first, ...some(1, () => block(depth - 1))]);
    return kind === 7 ? ul(...items.map((content) => li(...content))) : tl(...items.map((content) => ti(...content)));
  };
  const total = Number(process.env.MARK_PAGES ?? 60);
  for (let page = 0; page < total; page++) {
    seed = page * 7919;
    const base = serialized(doc(p("start"), ...some(6, () => block(2)), p("end")), 10);
    const ranges = [...rangesOf(webDoc(base))];
    for (let turn = 0; turn < 8; turn++) {
      const [range, command] = [ranges[r(ranges.length)], commands[r(commands.length)]];
      compared++;
      differences.push(...difference(base, range, command).map((what) => `page ${page}: ${what}`));
      // The page goes on as the web left it.
      const view = webPeer(base);
      select(view, range);
      command.web(view);
      view.destroy();
    }
  }
  expect(compared).toBe(total * 8);
  expect(differences.slice(0, 4)).toEqual([]);
}, 600_000);

/** The web also stamps a line that a command went over without changing it: all code, or with that link already. */
test("the lines a mark changed are marked as edited as on the web, and no others", () => {
  const user = { id: "staff", name: "Staff" };
  let [compared, unchanged] = [0, 0];
  vi.useFakeTimers();
  vi.stubGlobal("window", { setTimeout, clearTimeout });
  vi.setSystemTime(1_000_000);
  try {
    const tracked = EditTracking.configure({ user });
    const plugins = () => getExtensionField(tracked, "addProseMirrorPlugins", { options: tracked.options } as never)!() as Plugin[];
    const linesOf = (from: Y.Doc) => {
      const found: { stamp: unknown[]; content: string }[] = [];
      webDoc(from).descendants((child) => {
        const { editedBy, editedByName, editedAt } = child.attrs;
        if (child.isTextblock) found.push({ stamp: [editedBy, editedByName, editedAt], content: JSON.stringify(child.content) });
      });
      return found;
    };
    for (const page of Object.values(pages)) {
      const base = serialized(page, 10);
      const old = linesOf(base);
      for (const range of rangesOf(webDoc(base))) {
        for (const command of commands.filter(({ name }) => ["toggle bold", "toggle code", "link", "no link"].includes(name))) {
          const [native, web] = [clone(base, 20), clone(base, 21)];
          const model = bindDocument(frag(native), { user, now: Date.now });
          const view = webPeer(web, plugins());
          select(view, range);
          expect(apply(model, command.intent(pointsOf(model, range))).ok).toBe(true);
          command.web(view);
          vi.runOnlyPendingTimers();
          const its = linesOf(web).map((line, index) => {
            if (line.content !== old[index].content) return line;
            if (line.stamp[0]) unchanged++;
            return old[index];
          });
          expect(linesOf(native), JSON.stringify([range, command.name])).toEqual(its);
          compared++;
          model.destroy();
          view.destroy();
        }
      }
    }
  } finally {
    vi.useRealTimers();
    vi.stubGlobal("window", undefined);
  }
  expect(compared).toBeGreaterThan(1000);
  expect(unchanged).toBeGreaterThan(0);
}, 60_000);

/** Two browsers are the measure: what one of them types in a line while the other marks the range looks the same here. */
test("a mark set while someone else types in each line leaves what two browsers have", () => {
  const page = doc(p("alpha"), h("beta"), ul(li(p("one")), li(p("two"))), p("omega"));
  const base = serialized(page, 10);
  const texts = (from: Y.XmlFragment | Y.XmlElement): Y.XmlText[] =>
    from.toArray().flatMap((child) => (child instanceof Y.XmlText ? [child] : child instanceof Y.XmlElement ? texts(child) : []));
  let compared = 0;
  for (const range of rangesOf(webDoc(base))) {
    for (const command of commands.filter(({ name }) => ["toggle bold", "link"].includes(name))) {
      const [native, web] = [clone(base, 20), clone(base, 20)];
      const model = bindDocument(frag(native));
      const view = webPeer(web);
      select(view, range);
      expect(apply(model, command.intent(pointsOf(model, range))).ok).toBe(true);
      command.web(view);
      for (const line of texts(frag(base)).keys()) {
        for (const [at, peerID] of [
          [0, 15],
          [1, 30],
          [3, 30],
        ]) {
          const peer = clone(base, peerID);
          texts(frag(peer))[line].insert(at, "[P]");
          const [mine, its] = [native, web].map((edited) => {
            const merged = clone(base, 42);
            for (const from of [edited, peer]) Y.applyUpdate(merged, Y.encodeStateAsUpdate(from));
            return stored(merged);
          });
          compared++;
          expect(mine, JSON.stringify([range, command.name, line, at])).toBe(its);
        }
      }
      model.destroy();
      view.destroy();
    }
  }
  expect(compared).toBeGreaterThan(1000);
}, 60_000);

test("a link over a selection that ends in an empty line leaves the lines, where the web's dialog makes one of them", () => {
  const base = serialized(doc(p("ab"), p("cd"), p(), p("ef")), 10);
  const range = [...rangesOf(webDoc(base))].find(({ first, last, start }) => !first && last === 2 && !start)!;
  const model = bindDocument(frag(clone(base, 20)));
  const view = webPeer(clone(base, 21));
  select(view, range);
  expect(dialogKeepsLines(view)).toBe(false);
  dialog(view, href);
  expect(view.state.doc.textBetween(0, view.state.doc.content.size, "|")).toBe("ab cd|ef");
  expect(apply(model, { type: "setMark", range: pointsOf(model, range), mark: "link", attrs: { href } }).ok).toBe(true);
  expect(model.project().blocks).toMatchObject([
    { inline: [{ text: "ab", marks: [{ type: "link" }] }] },
    { inline: [{ text: "cd", marks: [{ type: "link" }] }] },
    { inline: [] },
    { inline: [{ text: "ef", marks: [] }] },
  ]);
  view.destroy();
  model.destroy();
});

test("text the web would mark in a block the model does not know refuses the whole edit and names the block", () => {
  const cell = node("table")(node("tableRow")(node("tableCell")(p("cell"))));
  const empty = node("table")(node("tableRow")(node("tableCell")(p())));
  const native = serialized(doc(p("ab"), cell, p("cd"), empty, p("ef")), 10);
  const model = bindDocument(frag(native));
  const [first, table, second, , third] = model.project().blocks;
  const range = (from: string, to: string) => ({ from: { block: from, offset: 0 }, to: { block: to, offset: 1 } });
  const before = Y.encodeStateAsUpdate(native);
  expect(apply(model, { type: "toggleMark", range: range(first.ref, second.ref), mark: "bold" })).toEqual({
    ok: false,
    reason: "protected-content",
    block: table.ref,
  });
  expect(Y.encodeStateAsUpdate(native)).toEqual(before);
  expect(apply(model, { type: "toggleMark", range: range(second.ref, third.ref), mark: "bold" })).toMatchObject({ ok: true, changed: [second.ref, third.ref] });
});
