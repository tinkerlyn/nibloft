import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { bindDocument, COPY_ALLOWANCE, COPY_LIMIT, DOCUMENT_EDIT_ORIGIN, type Block, type EditIntent } from "../src/index";
import {
  body,
  bullets,
  callout,
  divider,
  element,
  heading,
  item,
  lineOf,
  open,
  p,
  pageOf,
  quote,
  stored,
  textBlocks,
  toDo,
  toDos,
  type Node,
} from "./ranges-fixture";
import { flat } from "./written-fixture";

/**
 * Which block a move takes, what it writes and what it refuses. What the page looks like after one is compared with the
 * web's own editor in `apps/web/test/documentModelMoveBlock.test.ts`, and moves beside someone else's edits are in
 * `moveBlock.concurrent.test.ts`.
 */

const card = (inside: string): Node => ["futureCard", { size: 3 }, p(inside)];
const strange = (value: string): Node => p({ text: value, marks: { futureMark: { level: 1 } } });

function page(...nodes: Node[]) {
  const doc = open(pageOf(...nodes));
  const model = bindDocument(body(doc));
  const history = new Y.UndoManager(body(doc), { trackedOrigins: new Set([DOCUMENT_EDIT_ORIGIN]), captureTimeout: 0 });
  let transactions = 0;
  doc.on("afterTransaction", () => transactions++);
  const line = (text: string) => textBlocks(model).find((block) => lineOf(block) === text)!;
  const named = (name: string) => flat(model.project().blocks).find((block) => block.name === name)!;
  return {
    doc,
    model,
    history,
    line,
    named,
    transactions: () => transactions,
    shows: () => stored(body(doc)),
    move: (block: Block, direction: "up" | "down", to?: Block) =>
      model.apply({ type: "moveBlock", block: block.ref, ...(to && { to: to.ref }), direction } satisfies EditIntent, model.project().revision),
  };
}
type Page = ReturnType<typeof page>;
const caretOf = ({ model }: Page, result: ReturnType<Page["move"]>) => {
  const at = result.ok && result.selection ? model.resolveSelection(result.selection) : null;
  const block = at && textBlocks(model).find(({ ref }) => ref === at.from.block);
  return block ? [lineOf(block), at.from.offset, at.to.offset] : null;
};
const refused = (result: ReturnType<Page["move"]>, before: number, on: Page) => {
  expect(on.transactions()).toBe(before);
  return result.ok ? "moved" : result;
};

describe("what moves", () => {
  it("is the innermost list item with all it holds, or else the block of the page", () => {
    const nested = bullets(item(p("two"), p("more"), bullets(item(p("inner")), item(p("next")))), item(p("three")));
    const nodes = [p("one"), nested, quote(p("said"), bullets(item(p("point")), item(p("last")))), p("end")];
    const moved = (line: string, direction: "up" | "down") => {
      const on = page(...nodes);
      const result = on.move(on.line(line), direction);
      expect(caretOf(on, result)).toEqual([line, 0, 0]);
      return on.shows();
    };
    const items = nested.slice(2) as Node[];
    expect(moved("one", "down")).toEqual([nested, nodes[0], ...nodes.slice(2)]);
    for (const line of ["two", "more"]) expect(moved(line, "down")).toEqual([nodes[0], bullets(items[1]!, items[0]!), ...nodes.slice(2)]);
    expect(moved("next", "up")).toEqual([
      nodes[0],
      bullets(item(p("two"), p("more"), bullets(item(p("next")), item(p("inner")))), item(p("three"))),
      ...nodes.slice(2),
    ]);
    expect(moved("said", "up")).toEqual([nodes[0], nodes[2], nested, nodes[3]]);
    expect(moved("point", "down")).toEqual([...nodes.slice(0, 2), quote(p("said"), bullets(item(p("last")), item(p("point")))), nodes[3]]);
  });

  it.each([
    ["the first block up", "one", "up"],
    ["the last block down", "end", "down"],
    ["the first item up", "two", "up"],
    ["the last item down, with a block after its list", "three", "down"],
    ["the only item of a list in an item", "inner", "down"],
  ] as const)("is nothing at the edge, and nothing is written: %s", (_, line, direction) => {
    const on = page(p("one"), bullets(item(p("two"), bullets(item(p("inner")))), item(p("three"))), p("end"));
    const [before, shows] = [on.transactions(), on.shows()];
    expect(on.move(on.line(line), direction)).toEqual({ ok: true, inserted: [], changed: [], removed: [], selection: null });
    expect([on.transactions(), on.shows()]).toEqual([before, shows]);
  });

  it("are all blocks of a selection, in the innermost list or page that holds both its ends", () => {
    const nodes = [p("one"), bullets(item(p("a")), item(p("b"), bullets(item(p("c")))), item(p("d"))), p("two"), p("three")];
    const items = nodes[1]!.slice(2) as Node[];
    const moved = (from: string, to: string, direction: "up" | "down") => {
      const on = page(...nodes);
      const result = on.move(on.line(from), direction, on.line(to));
      expect(caretOf(on, result)).toEqual([from, 0, 0]);
      return on.shows();
    };
    expect(moved("a", "c", "down")).toEqual([nodes[0], bullets(items[2]!, items[0]!, items[1]!), nodes[2], nodes[3]]);
    expect(moved("b", "c", "up")).toEqual([nodes[0], bullets(items[1]!, items[0]!, items[2]!), nodes[2], nodes[3]]);
    expect(moved("d", "two", "up")).toEqual([nodes[1], nodes[2], nodes[0], nodes[3]]);
    expect(moved("one", "c", "down")).toEqual([nodes[2], nodes[0], nodes[1], nodes[3]]);
    const on = page(...nodes);
    expect(refused(on.move(on.line("two"), "up", on.line("one")), on.transactions(), on)).toEqual({ ok: false, reason: "invalid-range" });
  });
});

describe("what is written", () => {
  /** Each block of the page that is still the same Yjs type after the move. */
  const kept = (on: Page, act: () => unknown) => {
    const before = body(on.doc).toArray();
    act();
    return body(on.doc)
      .toArray()
      .map((node) => before.includes(node));
  };

  it("is what moves, and everything else stays", () => {
    for (const [line, direction, stays] of [
      ["beta", "down", [true, true, false, true]],
      ["beta", "up", [false, true, true, true]],
    ] as const) {
      const on = page(p("alpha"), heading("beta"), p("gamma"), p("omega"));
      expect(kept(on, () => on.move(on.line(line), direction))).toEqual(stays);
      expect(on.history.undoStack).toHaveLength(1);
      on.history.undo();
      expect(on.shows()).toEqual([p("alpha"), heading("beta"), p("gamma"), p("omega")]);
    }
  });

  it("keeps the link, alignment, colour, check, formatting and inline content of what moves", () => {
    const link = { link: { href: "https://example.com/", target: "_blank", rel: "noopener noreferrer nofollow", class: null, title: null, icon: null } };
    const rich: Node = [
      "paragraph",
      { textAlign: "right", color: "red-bg", blockId: "rich" },
      { text: "bold", marks: { bold: {} } },
      ["userMention", { id: "m", userId: "u", name: "Ann", by: "v" }],
      { text: "site", marks: link },
      ["linkChip", { href: "https://example.com/", title: "Example" }],
      ["hardBreak", {}],
      ["dateMention", { id: "d", date: "2026-12-25" }],
    ];
    const nodes = [p("one"), callout(rich, toDos(toDo(true, p("done")))), p("end")];
    const on = page(...nodes);
    expect(kept(on, () => on.move(on.named("callout"), "up"))).toEqual([false, true, true]);
    expect(on.shows()).toEqual([nodes[1], nodes[0], nodes[2]]);
  });

  it("is the line round a card, never the card", () => {
    for (const [line, direction, ends] of [
      ["alpha", "down", [card("held"), p("alpha"), p("omega")]],
      ["omega", "up", [p("alpha"), p("omega"), card("held")]],
    ] as const) {
      const on = page(p("alpha"), card("held"), p("omega"));
      const same = body(on.doc).get(1);
      expect(caretOf(on, on.move(on.line(line), direction))).toEqual([line, 0, 0]);
      expect(on.shows()).toEqual(ends);
      expect(body(on.doc).toArray()).toContain(same);
    }
  });

  it("is what a card passes, where the card is what moves", () => {
    const on = page(p("alpha"), card("held"), p("omega"));
    const same = body(on.doc).get(1);
    expect(on.move(on.named("futureCard"), "up")).toMatchObject({ ok: true, selection: null });
    expect(on.shows()).toEqual([card("held"), p("alpha"), p("omega")]);
    expect(body(on.doc).get(0)).toBe(same);
  });

  it("is the other block where the model does not fully know what moves, or it is over the copy limit", () => {
    const long = "x".repeat(COPY_LIMIT - COPY_ALLOWANCE.block - COPY_ALLOWANCE.run + 1);
    for (const [first, stays] of [
      [strange("alpha"), [false, true, true]],
      [quote(p("said"), bullets(item(strange("alpha")))), [false, true, true]],
      [p(long), [false, true, true]],
      [p(long.slice(1)), [true, false, true]],
    ] as const) {
      const on = page(first, p("beta"), p("omega"));
      expect(kept(on, () => on.move(textBlocks(on.model)[0]!, "down"))).toEqual(stays);
      expect(on.shows()).toEqual([p("beta"), first, p("omega")]);
    }
  });

  it("moves a divider, with no caret to give", () => {
    const on = page(p("alpha"), divider, p("omega"));
    expect(on.move(on.named("horizontalRule"), "down")).toMatchObject({ ok: true, selection: null });
    expect(on.shows()).toEqual([p("alpha"), p("omega"), divider]);
  });
});

describe("what is refused, with nothing written", () => {
  it("a card past a card, or past a block that holds one, and the one that would have to move is named", () => {
    const on = page(card("one"), card("two"), bullets(item(p("alpha"), card("three"))), p("omega"));
    const cards = flat(on.model.project().blocks).filter(({ kind }) => kind === "opaque-block");
    const before = on.transactions();
    const names = (result: ReturnType<Page["move"]>) => refused(result, before, on);
    expect(names(on.move(cards[0]!, "down"))).toEqual({ ok: false, reason: "protected-content", block: cards[0]!.ref });
    expect(names(on.move(cards[1]!, "up"))).toEqual({ ok: false, reason: "protected-content", block: cards[1]!.ref });
    expect(names(on.move(on.named("bulletList"), "up"))).toEqual({ ok: false, reason: "protected-content", block: cards[2]!.ref });
    expect(on.move(on.named("bulletList"), "down")).toMatchObject({ ok: true });
  });

  it("a line the model does not fully know past a card: the line is named", () => {
    const on = page(strange("alpha"), card("held"), p("omega"));
    const alpha = on.line("alpha");
    expect(refused(on.move(alpha, "down"), on.transactions(), on)).toEqual({ ok: false, reason: "protected-content", block: alpha.ref });
  });

  it("two blocks over the copy limit, and one of them past a card", () => {
    const long = p("x".repeat(COPY_LIMIT));
    const on = page(long, long, card("held"), p("omega"));
    const before = on.transactions();
    const [first, second] = textBlocks(on.model);
    const tooLarge = { ok: false, reason: "unsupported-structure", tooLarge: true };
    expect(refused(on.move(first!, "down"), before, on)).toEqual(tooLarge);
    expect(refused(on.move(second!, "down"), before, on)).toEqual(tooLarge);
  });

  it("a block that is not there, and an edit of a page that changed since", () => {
    const on = page(p("alpha"), p("omega"));
    const { ref: block } = on.line("alpha");
    const { revision } = on.model.project();
    expect(on.model.apply({ type: "moveBlock", block: "nowhere", direction: "down" }, revision)).toEqual({ ok: false, reason: "missing-block" });
    expect(on.model.apply({ type: "moveBlock", block, to: "nowhere", direction: "down" }, revision)).toEqual({ ok: false, reason: "missing-block" });
    body(on.doc).push([element(p("new"))]);
    expect(on.model.apply({ type: "moveBlock", block, direction: "down" }, revision)).toEqual({ ok: false, reason: "stale-projection" });
  });
});
