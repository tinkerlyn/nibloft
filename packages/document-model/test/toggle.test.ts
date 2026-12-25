import { describe, expect, it, test } from "vitest";
import * as Y from "yjs";
import { bindDocument, DOCUMENT_EDIT_ORIGIN, writtenBy, type Block, type EditIntent, type EditResult, type Written } from "../src/index";
import { ipad, pull, replica, send } from "./moves-fixture";
import { body, bullets, callout, code, item, open, p, pageOf, quote, stored, textBlocks, type Node, type Part } from "./ranges-fixture";
import { flat, idsOf, LINE_BREAK, units } from "./written-fixture";

// Toggles: what an edit at one writes and says it wrote, that no repair gives one a second title or box, and that it is
// a card where the model is told not to know it. What each key does is compared with the web's own in
// `apps/web/test/documentModelToggle.test.ts`.

const toggle = (title: Part[], ...held: Node[]): Node => [
  "details",
  { blockId: "id-toggle" },
  ["detailsSummary", {}, ...title],
  ["detailsContent", {}, ...held],
];
const bold = (text: string) => ({ text, marks: { bold: {} } });
const br: Node = ["hardBreak", {}];
const mention: Node = ["userMention", { name: "Ann" }];

type Told = { result: EditResult; typed: unknown[]; copies: [string, string][] };
function scene(...nodes: Node[]) {
  const doc = open(pageOf(...nodes));
  const model = bindDocument(body(doc));
  const history = new Y.UndoManager(body(doc), { trackedOrigins: new Set([DOCUMENT_EDIT_ORIGIN]), captureTimeout: 0 });
  let written: Written = { typed: [], copies: [], gone: [], undone: false };
  doc.on("afterTransaction", (transaction: Y.Transaction) => (written = writtenBy(body(doc), transaction)!));
  const run = (intent: (blocks: string[], toggles: string[]) => EditIntent): Told => {
    const before = units(doc, true);
    const all = flat(model.project().blocks);
    const toggles = all.filter(({ name }) => name === "details").map(({ ref }) => ref);
    const result = model.apply(
      intent(
        textBlocks(model).map(({ ref }) => ref),
        toggles,
      ),
      model.project().revision,
    );
    const shows = new Map([...before, ...units(doc, true)]);
    const read = (ids: string[]) => ids.map((id) => shows.get(id)).join("");
    return {
      result,
      typed: written.typed.map((part) => [read(idsOf(part)), part.inserted]),
      copies: written.copies.map((part) => [read(idsOf({ ...part, ...part.source })), read(idsOf(part))]),
    };
  };
  return { doc, model, history, run, page: () => stored(body(doc)) };
}

describe("what an edit at a toggle writes", () => {
  it.each<[string, Node[], (blocks: string[], toggles: string[]) => EditIntent, Node[], [string, string]?]>([
    [
      "a line made a toggle",
      [["paragraph", { blockId: "id-toggle", color: "blue" }, "a", bold("b")]],
      ([line]) => ({ type: "wrapInToggle", block: line! }),
      [["details", { blockId: "id-toggle", color: "blue" }, ["detailsSummary", {}, "a", bold("b")], ["detailsContent", {}, p()]]],
      ["ab", "ab"],
    ],
    [
      "a line with a break made a toggle: a title holds no break, so a space stands for it",
      [p("a", br, "b")],
      ([line]) => ({ type: "wrapInToggle", block: line!, level: 2 }),
      [["details", { level: 2 }, ["detailsSummary", {}, "a b"], ["detailsContent", {}, p()]]],
      [`a${LINE_BREAK}b`, "a b"],
    ],
    [
      "a toggle taken away from the menu",
      [toggle(["a", bold("b")], p("c", mention), quote(p("d")))],
      ([title]) => ({ type: "unwrapToggle", block: title! }),
      [["paragraph", { blockId: "id-toggle" }, "a", bold("b")], p("c", mention), quote(p("d"))],
      ["abcd", "abcd"],
    ],
    [
      "Backspace at the start of a title",
      [toggle(["ab"], p("c"))],
      ([title]) => ({ type: "backspaceAtBlockStart", block: title! }),
      [p("ab"), p("c")],
      ["abc", "abc"],
    ],
    [
      "Enter in the title of a closed toggle",
      [toggle(["ab"], p("c"))],
      ([title]) => ({ type: "splitBlock", block: title!, offset: 1 }),
      [toggle(["ab"], p("c")), p()],
    ],
    [
      "Enter in the title of an open one",
      [toggle(["ab"], p("c"))],
      ([title], toggles) => ({ type: "splitBlock", block: title!, offset: 1, open: toggles }),
      [toggle(["ab"], p(), p("c"))],
    ],
    [
      "Enter on the empty line at its end",
      [toggle(["ab"], p("c"), p())],
      ([, , line]) => ({ type: "splitBlock", block: line!, offset: 0 }),
      [toggle(["ab"], p("c")), p()],
    ],
    [
      "Backspace on an empty first line",
      [toggle(["ab"], p(), p("c"))],
      ([, line]) => ({ type: "backspaceAtBlockStart", block: line! }),
      [toggle(["ab"], p("c"))],
    ],
    [
      "Backspace on an empty line below",
      [toggle(["ab"], p("c")), p()],
      ([, , line]) => ({ type: "backspaceAtBlockStart", block: line! }),
      [toggle(["ab"], p("c"))],
    ],
  ])("%s", (_, nodes, intent, expected, copied) => {
    const { run, page, history } = scene(...nodes, p("t"));
    const { result, typed, copies } = run(intent);
    expect(result.ok).toBe(true);
    expect(page()).toEqual([...expected, p("t")]);
    // Nothing is typed, and each unit written again is told as the copy of the one it was, in the page's order.
    expect(typed).toEqual([]);
    const [sources, made] = [0, 1].map((side) =>
      copies
        .map((copy) => copy[side])
        .join("")
        .replaceAll("<userMention>", ""),
    );
    expect([sources, made]).toEqual(copied ?? ["", ""]);
    history.undo();
    expect(page()).toEqual([...nodes, p("t")]);
    history.redo();
    expect(page()).toEqual([...expected, p("t")]);
  });

  test("Enter in the title of an open toggle that holds one empty line writes nothing: the caret goes there", () => {
    const { doc, model, run } = scene(toggle(["ab"], p()), p("t"));
    const before = Y.encodeStateVector(doc);
    const { result } = run(([title], toggles) => ({ type: "splitBlock", block: title!, offset: 2, open: toggles }));
    expect(result).toMatchObject({ ok: true, inserted: [], changed: [], removed: [] });
    expect(result.ok && result.selection && model.resolveSelection(result.selection)?.from).toEqual({ block: textBlocks(model)[1]!.ref, offset: 0 });
    expect(Y.encodeStateVector(doc)).toEqual(before);
  });

  test("a mark on a title, and over a title and the lines below it", () => {
    const { run, page } = scene(toggle(["ab"], p("cd"), code("ef"), p("gh")), p("t"));
    const over = (from: number, start: number, to: number, end: number) => (blocks: string[]) =>
      ({ type: "toggleMark", mark: "bold", range: { from: { block: blocks[from]!, offset: start }, to: { block: blocks[to]!, offset: end } } }) as const;
    expect(run(over(0, 1, 0, 2)).result.ok).toBe(true);
    expect(page()[0]).toEqual(toggle(["a", bold("b")], p("cd"), code("ef"), p("gh")));
    expect(run(over(0, 0, 3, 1)).result.ok).toBe(true);
    expect(page()[0]).toEqual(toggle([bold("ab")], p(bold("cd")), code("ef"), p(bold("g"), "h")));
  });

  test("a toggle moves past other blocks as one, and lines inside it stay inside", () => {
    const { run, page } = scene(p("x"), toggle(["ab"], p("c"), p("d")), p("t"));
    const move = (index: number, direction: "up" | "down") => run((blocks) => ({ type: "moveBlock", block: blocks[index]!, direction }));
    expect(move(1, "up").result.ok).toBe(true);
    expect(page()).toEqual([toggle(["ab"], p("c"), p("d")), p("x"), p("t")]);
    for (const index of [0, 1, 2]) move(index, "up");
    const [[name, , title, held]] = page() as [Node];
    expect([name, (title as Node)[0], (held as Node)[0]]).toEqual(["details", "detailsSummary", "detailsContent"]);
    expect(page()).toEqual([toggle(["ab"], p("c"), p("d")), p("x"), p("t")]);
  });

  test("a selection that ends in a title keeps the toggle, its title and what it holds", () => {
    const { run, page } = scene(p("xy"), toggle(["ab"], p("c")), p("t"));
    const at = (block: string, offset: number) => ({ block, offset });
    expect(run(([line, title]) => ({ type: "replaceAcrossBlocks", from: at(line!, 1), to: at(title!, 1), text: "Q" })).result.ok).toBe(true);
    const held = JSON.stringify(page());
    expect(held).toContain(`["paragraph",{},"c"]`);
    expect(held).toContain("xQ");
    for (const [name, , ...children] of (page() as Node[]).filter(([kind]) => kind === "details"))
      expect([name, ...children.map((child) => (child as Node)[0])]).toEqual(["details", "detailsSummary", "detailsContent"]);
  });
});

describe("a toggle the model does not know in full", () => {
  const shape = ({ kind, name, ...rest }: Block): unknown => [kind, name, ...("children" in rest ? rest.children.map(shape) : [])];
  const reads = (nodes: Node[], options?: { toggles: boolean }) => {
    const doc = open(pageOf(...nodes));
    return bindDocument(body(doc), undefined, options).project().blocks.map(shape);
  };
  const card = ["opaque-block", "details"];
  const line = ["text-block", "paragraph"];

  test("with toggles: false each one is a card, wherever it stands, and nothing makes or unmakes one", () => {
    const nodes = [toggle(["a"], p("b")), bullets(item(p("c"), toggle(["d"], p("e")))), callout(toggle(["f"], p("g"))), p("t")];
    const known = ["block", "details", ["text-block", "detailsSummary"], ["block", "detailsContent", line]];
    expect(reads(nodes)).toEqual([known, ["block", "bulletList", ["block", "listItem", line, known]], ["block", "callout", known], line]);
    expect(reads(nodes, { toggles: false })).toEqual([card, ["block", "bulletList", ["block", "listItem", line, card]], ["block", "callout", card], line]);
  });

  test.each<[string, Node]>([
    ["a mention in its title", toggle(["a", mention], p("b"))],
    ["a hard break in its title", toggle(["a", br], p("b"))],
    ["no box", ["details", {}, ["detailsSummary", {}, "a"]]],
    ["two titles", ["details", {}, ["detailsSummary", {}, "a"], ["detailsSummary", {}, "b"], ["detailsContent", {}, p("c")]]],
    ["an empty box", ["details", {}, ["detailsSummary", {}, "a"], ["detailsContent", {}]]],
    ["an attribute of a later version", ["details", { futureAttribute: 1 }, ["detailsSummary", {}, "a"], ["detailsContent", {}, p("b")]]],
    ["a level no heading has", ["details", { level: 9 }, ["detailsSummary", {}, "a"], ["detailsContent", {}, p("b")]]],
  ])("one with %s is a card, whole", (_, node) => {
    expect(reads([node, p("t")])).toEqual([card, line]);
  });

  test("an unknown block inside stays, and only what would copy it is refused, naming it", () => {
    const later: Node = ["futureBlock", { payload: "x" }];
    const { model, run, page } = scene(toggle(["a"], p("b"), later), p("t"));
    const unknown = flat(model.project().blocks).find(({ kind }) => kind === "opaque-block")!.ref;
    for (const type of ["unwrapToggle", "backspaceAtBlockStart"] as const)
      expect(run(([title]) => ({ type, block: title! })).result).toEqual({ ok: false, reason: "protected-content", block: unknown });
    const at = (block: string) => ({ block, offset: 1 });
    expect(run(([title]) => ({ type: "replaceText", range: { from: at(title!), to: at(title!) }, text: "Q" })).result.ok).toBe(true);
    expect(page()).toEqual([toggle(["aQ"], p("b"), later), p("t")]);
  });
});

/**
 * An edit at a toggle on the iPad while a browser writes in the lines it copies, neither having seen the other's edit. The
 * iPad's repair puts what the browser wrote beside the copy. The web deletes a toggle for everyone that has a break or
 * a mention in its title, a second title or a second box, so no repair may write one.
 */
describe("a toggle made, or taken away, while someone writes in it", () => {
  const marked = (text: string) => {
    const node = new Y.XmlText();
    node.insert(0, text, { bold: {} });
    return node;
  };
  const inline = (name: string) => {
    const node = new Y.XmlElement(name);
    if (name === "userMention") node.setAttribute("name", "Ann");
    return node;
  };
  const text = (line: Y.XmlElement) => line.get(0) as Y.XmlText;
  /** Every toggle has one title of text and marks, and one box that holds something. */
  const sound = (parts: readonly Part[]): void => {
    for (const part of parts) {
      if (!Array.isArray(part)) continue;
      const [name, , ...content] = part as Node;
      if (name === "details") expect(content.map((child) => (child as Node)[0])).toEqual(["detailsSummary", "detailsContent"]);
      if (name === "detailsSummary") expect(content.filter((child) => Array.isArray(child))).toEqual([]);
      if (name === "detailsContent") expect(content.length).toBeGreaterThan(0);
      sound(content);
    }
  };
  const meet = (nodes: Node[], intent: (blocks: string[]) => EditIntent, write: (page: Y.XmlFragment) => void) => {
    const origin = pageOf(...nodes);
    const [server, web, device] = [replica(origin), replica(origin), ipad(origin)];
    expect(device.model.apply(intent(textBlocks(device.model).map(({ ref }) => ref)), device.model.project().revision).ok).toBe(true);
    web.transact(() => write(body(web)));
    send(web, server);
    pull(device, server);
    send(device.doc, server);
    // A second read finds nothing more to do.
    expect(pull(device, server)).toBe(false);
    expect(stored(body(server))).toEqual(stored(body(device.doc)));
    sound(stored(body(server)));
    return stored(body(server));
  };

  it.each<[string, (line: Y.XmlElement) => void, Part[]]>([
    ["types plain text", (line) => text(line).insert(5, " peer"), ["alpha peer omega"]],
    ["types bold text", (line) => text(line).insert(5, " peer", { bold: {} }), ["alpha", bold(" peer"), " omega"]],
    ["adds a line break and text", (line) => line.insert(1, [inline("hardBreak"), new Y.XmlText("peer")]), ["alpha omega peer"]],
    ["adds a line break and bold text", (line) => line.insert(1, [inline("hardBreak"), marked("peer")]), ["alpha omega ", bold("peer")]],
    ["adds a mention and text", (line) => line.insert(1, [inline("userMention"), new Y.XmlText(" peer")]), ["alpha omega peer"]],
  ])("a line made a toggle, and the browser %s", (_, write, title) => {
    const page = meet(
      [p("alpha omega"), p("t")],
      ([line]) => ({ type: "wrapInToggle", block: line! }),
      (web) => write(web.get(0) as Y.XmlElement),
    );
    expect(page).toEqual([["details", {}, ["detailsSummary", {}, ...title], ["detailsContent", {}, p()]], p("t")]);
  });

  const inTitle = (page: Y.XmlFragment) => text((page.get(0) as Y.XmlElement).get(0) as Y.XmlElement);
  const inBox = (page: Y.XmlFragment) => text(((page.get(0) as Y.XmlElement).get(1) as Y.XmlElement).get(0) as Y.XmlElement);
  it.each<[string, "unwrapToggle" | "backspaceAtBlockStart"]>([
    ["from the menu", "unwrapToggle"],
    ["by Backspace", "backspaceAtBlockStart"],
  ])("a toggle taken away %s, and the browser types in its title and in a line it holds", (_, type) => {
    const page = meet(
      [toggle(["alpha"], p("beta"), p("gamma")), p("t")],
      ([title]) => ({ type, block: title! }),
      (web) => {
        inTitle(web).insert(5, " peer");
        inBox(web).insert(4, " too");
      },
    );
    const line: Node = type === "unwrapToggle" ? ["paragraph", { blockId: "id-toggle" }, "alpha peer"] : p("alpha peer");
    expect(page).toEqual([line, p("beta too"), p("gamma"), p("t")]);
  });

  test("a line joined into the box of a toggle that the browser takes away meanwhile is not put back in the toggle itself", () => {
    // The browser unwraps: it writes the lines again below each other and deletes the toggle with its title and box.
    const page = meet(
      [toggle(["alpha"], p("beta"), p("gamma")), p("t")],
      ([, , gamma]) => ({ type: "backspaceAtBlockStart", block: gamma! }),
      (web) => {
        web.delete(0, 1);
        web.insert(
          0,
          ["alpha", "beta", "gamma"].map((value) => {
            const line = new Y.XmlElement("paragraph");
            line.insert(0, [new Y.XmlText(value)]);
            return line;
          }),
        );
      },
    );
    expect(page).toEqual([p("alpha"), p("beta"), p("gamma"), p("t")]);
  });

  test("the iPad types in the title while the browser takes the toggle away: the typing follows the line", () => {
    const origin = pageOf(toggle(["alpha"], p("beta")), p("t"));
    const [server, web, device] = [replica(origin), replica(origin), ipad(origin)];
    const at = { block: textBlocks(device.model)[0]!.ref, offset: 5 };
    expect(device.model.apply({ type: "replaceText", range: { from: at, to: at }, text: " mine" }, device.model.project().revision).ok).toBe(true);
    const browser = bindDocument(body(web));
    expect(browser.apply({ type: "unwrapToggle", block: textBlocks(browser)[0]!.ref }, browser.project().revision).ok).toBe(true);
    send(web, server);
    pull(device, server);
    send(device.doc, server);
    expect(stored(body(server))).toEqual([["paragraph", { blockId: "id-toggle" }, "alpha mine"], p("beta"), p("t")]);
  });

  test.each([
    ["an empty title: the typing goes into the new one", [], 0, "othermine"],
    ["a title with text it held: delete wins, as in a line", ["alpha"], 5, "other"],
  ] as const)("the browser writes a new title in the place of one the iPad types in, %s", (_, title, offset, left) => {
    const origin = pageOf(toggle([...title], p("beta")), p("t"));
    const [server, web, device] = [replica(origin), replica(origin), ipad(origin)];
    const at = { block: textBlocks(device.model)[0]!.ref, offset };
    expect(device.model.apply({ type: "replaceText", range: { from: at, to: at }, text: "mine" }, device.model.project().revision).ok).toBe(true);
    web.transact(() => {
      const box = body(web).get(0) as Y.XmlElement;
      const made = new Y.XmlElement("detailsSummary");
      made.insert(0, [new Y.XmlText("other")]);
      box.delete(0, 1);
      box.insert(0, [made]);
    });
    send(web, server);
    pull(device, server);
    send(device.doc, server);
    expect(stored(body(server))).toEqual([toggle([left], p("beta")), p("t")]);
  });

  test("two people make a toggle of the same line at once: each toggle that is left is one a browser takes", () => {
    const origin = pageOf(p("alpha"), p("t"));
    const [server, other, device] = [replica(origin), replica(origin), ipad(origin)];
    for (const model of [device.model, bindDocument(body(other))])
      expect(model.apply({ type: "wrapInToggle", block: textBlocks(model)[0]!.ref }, model.project().revision).ok).toBe(true);
    send(other, server);
    pull(device, server);
    send(device.doc, server);
    sound(stored(body(server)));
    expect(JSON.stringify(stored(body(server)))).toContain("alpha");
  });
});
