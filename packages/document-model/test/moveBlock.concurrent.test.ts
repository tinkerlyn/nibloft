import { describe, expect, it } from "vitest";
import * as Y from "yjs";
import { meet, ORDERS, textIn, type Edit } from "./meet-fixture";
import { bullets, callout, heading, item, lineOf, p, quote, textBlocks, toDo, toDos, type Node } from "./ranges-fixture";

/**
 * An iPad moves "alpha" down past "omega", or "omega" up past "alpha", while someone else edits the same page, unseen.
 * What moves is written anew, as Yjs cannot move content, so the rules are those of the package's other moves (README,
 * "Moves"): the tests named `FAULT:` pin what ends wrong today, there too.
 */

/** The lines of each page once the two changed places. */
const PAGES: Record<string, { nodes: Node[]; ends: string[] }> = {
  paragraphs: { nodes: [p("before"), p("alpha"), p("omega"), p("after")], ends: ["before", "omega", "alpha", "after"] },
  "a heading and a line": { nodes: [p("before"), heading("alpha"), p("omega"), p("after")], ends: ["before", "omega", "alpha", "after"] },
  "list items": {
    nodes: [p("before"), bullets(item(p("one")), item(p("alpha")), item(p("omega")), item(p("two"))), p("after")],
    ends: ["before", "one", "omega", "alpha", "two", "after"],
  },
  "nested to-dos": {
    nodes: [toDos(toDo(false, p("one"), toDos(toDo(true, p("alpha"), p("inner")), toDo(false, p("omega")))), toDo(true, p("two"))), p("after")],
    ends: ["one", "omega", "alpha", "inner", "two", "after"],
  },
  "a quote and a callout": {
    nodes: [p("before"), quote(p("alpha"), p("inner")), callout(p("omega")), p("after")],
    ends: ["before", "omega", "alpha", "inner", "after"],
  },
};
const MOVES = [
  { moved: "alpha", past: "omega", direction: "down" },
  { moved: "omega", past: "alpha", direction: "up" },
] as const;
type Move = (typeof MOVES)[number];

const moves =
  ({ moved, direction }: Pick<Move, "moved" | "direction">): Edit =>
  ({ model }) =>
    model.apply({ type: "moveBlock", block: textBlocks(model).find((block) => lineOf(block) === moved)!.ref, direction }, model.project().revision);

/** As the browser writes the same move, by the line that ends below: deleted, and written anew under the other one. */
const browserSwaps = (above: string) => (fragment: Y.XmlFragment) => {
  const { parent, index, node } = unitOf(fragment, above);
  const copy = node.clone();
  fragment.doc!.transact(() => {
    parent.delete(index, 1);
    parent.insert(index + 1, [copy]);
  });
};
function unitOf(fragment: Y.XmlFragment, line: string) {
  let node = textIn(fragment.doc!, line).parent as Y.XmlElement;
  while (node.parent instanceof Y.XmlElement && !["listItem", "taskItem"].includes(node.nodeName)) node = node.parent;
  const parent = node.parent as Y.XmlFragment;
  return { node, parent, index: parent.toArray().indexOf(node) };
}
const typed = (ends: readonly string[], line: string, offset: number) =>
  ends.map((shown) => (shown === line ? `${line.slice(0, offset)}[P]${line.slice(offset)}` : shown));

describe.each(Object.entries(PAGES))("%s", (_, { nodes, ends }) => {
  describe.each(MOVES)("$moved moves $direction", (move) => {
    it.each(ORDERS)("typing in the block it passes is kept, also when the app was closed in between: %s", (order) => {
      for (const closed of [false, true])
        for (const offset of [0, 3, 5]) expect(meet(nodes, order, moves(move), [move.past, offset], closed)).toEqual(typed(ends, move.past, offset));
    });

    it("typing in what moves follows it, if it was there to be read, also when the app was closed in between", () => {
      for (const closed of [false, true])
        for (const offset of [0, 3, 5]) expect(meet(nodes, ORDERS[1], moves(move), [move.moved, offset], closed)).toEqual(typed(ends, move.moved, offset));
    });

    it("FAULT: typing in what moves goes when it arrives after the move, as with a plain join", () => {
      // As it should end, "[P]" is in the line that moved.
      for (const closed of [false, true]) expect(meet(nodes, ORDERS[0], moves(move), [move.moved, 3], closed)).toEqual(ends);
    });
  });

  it.each(ORDERS)("someone else moves one of the two and the iPad the other: they change places once: %s", (order) => {
    // The browser writes "alpha" anew whichever of the two the person moved, and the iPad what it moves.
    expect(meet(nodes, order, moves(MOVES[1]), browserSwaps("alpha"))).toEqual(ends);
  });

  it("FAULT: a block that both move is shown twice when the iPad's move arrives first", () => {
    const at = ends.indexOf("alpha");
    const whole = ends.includes("inner") ? ["alpha", "inner"] : ["alpha"];
    // As it should end, it is there once.
    expect(meet(nodes, ORDERS[0], moves(MOVES[0]), browserSwaps("alpha"))).toEqual([...ends.slice(0, at), ...whole, ...ends.slice(at)]);
  });

  it("FAULT: a block that both move leaves an empty one behind when the iPad read the other move", () => {
    const at = ends.indexOf("alpha");
    const whole = ends.includes("inner") ? ["alpha", "inner"] : ["alpha"];
    // As it should end, nothing is left of the iPad's copy.
    expect(meet(nodes, ORDERS[1], moves(MOVES[0]), browserSwaps("alpha"))).toEqual([
      ...ends.slice(0, at),
      ...whole,
      ...whole.map(() => ""),
      ...ends.slice(at + whole.length),
    ]);
  });
});
