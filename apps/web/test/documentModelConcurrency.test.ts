import { type Node as PMNode } from "@tiptap/pm/model";
import { liftListItem, sinkListItem } from "@tiptap/pm/schema-list";
import { type EditorState, TextSelection, type Transaction } from "@tiptap/pm/state";
import * as Y from "yjs";
import { expect, test, vi } from "vitest";
import type { EditIntent } from "../../../packages/document-model/src/index";
import { apply, bindDocument, blocksInOrder, clone, schema, serialized, webDoc, webPeer, type FakeView } from "./documentModelHarness";

vi.hoisted(() => vi.stubGlobal("document", { querySelector: () => null, documentElement: { style: {} } }));

const p = (text: string) => schema.node("paragraph", null, text ? schema.text(text) : undefined);
const li = (text: string) => schema.node("listItem", null, [p(text)]);
const ul = (...items: PMNode[]) => schema.node("bulletList", null, items);
const doc = (...nodes: PMNode[]) => schema.node("doc", null, nodes);

/** Position just inside the text "needle" + offset. */
function at(state: EditorState, needle: string, offset = 0) {
  let found = -1;
  state.doc.descendants((n, pos) => {
    if (found < 0 && n.isText && n.text!.includes(needle)) found = pos + n.text!.indexOf(needle) + offset;
  });
  if (found < 0) throw new Error("missing " + needle);
  return found;
}
const select = (view: FakeView, pos: number) => view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, pos)));

type Scenario = {
  name: string;
  base: PMNode;
  native: (model: ReturnType<typeof bindDocument>) => EditIntent;
  web: (view: FakeView) => void;
};
type Concurrent = { name: string; run: (view: FakeView) => void; check: (text: string, d: PMNode) => boolean };

const textBlocks = (model: ReturnType<typeof bindDocument>) => blocksInOrder(model.project().blocks).filter((block) => block.kind === "text-block");
const items = (model: ReturnType<typeof bindDocument>) => {
  const list = model.project().blocks[0];
  if (list.kind !== "block") throw new Error("Missing list");
  return list.children;
};

const prose = doc(p("Hello brave world"), p("Second line"));
const list = doc(ul(li("one"), li("two"), li("three")));
const scenarios: Scenario[] = [
  {
    name: "splitBlock mid (offset 6)",
    base: prose,
    native: (m) => ({ type: "splitBlock", block: textBlocks(m)[0].ref, offset: 6 }),
    web: (v) => v.dispatch(v.state.tr.split(at(v.state, "brave"), 1)),
  },
  {
    name: "insertHardBreak mid (offset 6)",
    base: prose,
    native: (m) => ({ type: "insertHardBreak", block: textBlocks(m)[0].ref, offset: 6 }),
    web: (v) => v.dispatch(v.state.tr.insert(at(v.state, "brave"), schema.nodes.hardBreak.create())),
  },
  {
    name: "setBlockType heading",
    base: prose,
    native: (m) => ({ type: "setBlockType", block: textBlocks(m)[0].ref, blockType: "heading", level: 2 }),
    web: (v) => v.dispatch(v.state.tr.setBlockType(1, 1, schema.nodes.heading, { level: 2 })),
  },
  {
    name: "joinBlocks",
    base: prose,
    native: (m) => ({ type: "joinBlocks", block: textBlocks(m)[0].ref, next: textBlocks(m)[1].ref }),
    web: (v) => v.dispatch(v.state.tr.join(v.state.doc.child(0).nodeSize)),
  },
  {
    name: "indent item 2",
    base: list,
    native: (m) => ({ type: "indentListItem", block: items(m)[1].ref }),
    web: (v) => {
      select(v, at(v.state, "two"));
      sinkListItem(schema.nodes.listItem)(v.state, (tr: Transaction) => v.dispatch(tr));
    },
  },
  {
    name: "outdent item 1 (first)",
    base: list,
    native: (m) => ({ type: "outdentListItem", block: items(m)[0].ref }),
    web: (v) => {
      select(v, at(v.state, "one"));
      liftListItem(schema.nodes.listItem)(v.state, (tr: Transaction) => v.dispatch(tr));
    },
  },
  {
    name: "outdent item 2 (middle)",
    base: list,
    native: (m) => ({ type: "outdentListItem", block: items(m)[1].ref }),
    web: (v) => {
      select(v, at(v.state, "two"));
      liftListItem(schema.nodes.listItem)(v.state, (tr: Transaction) => v.dispatch(tr));
    },
  },
];

const concurrentFor = (s: Scenario): Concurrent[] =>
  s.base === prose
    ? [
        { name: "type Z at end of 'world'", run: (v) => v.dispatch(v.state.tr.insertText("Z", at(v.state, "world", 5))), check: (t) => t.includes("Z") },
        { name: "type A at start of block", run: (v) => v.dispatch(v.state.tr.insertText("A", 1)), check: (t) => t.includes("A") },
        { name: "type Q in 'Second'", run: (v) => v.dispatch(v.state.tr.insertText("Q", at(v.state, "line"))), check: (t) => t.includes("Q") },
        {
          name: "bold 'world'",
          run: (v) => v.dispatch(v.state.tr.addMark(at(v.state, "world"), at(v.state, "world", 5), schema.mark("bold"))),
          check: (_t, d) => {
            let ok = false;
            d.descendants((n) => {
              if (n.isText && n.text!.includes("world") && n.marks.some((m) => m.type.name === "bold")) ok = true;
            });
            return ok;
          },
        },
        {
          name: "color first block",
          run: (v) => v.dispatch(v.state.tr.setNodeAttribute(0, "color", "red")),
          check: (_t, d) => {
            let ok = false;
            d.descendants((n) => {
              if (n.attrs.color === "red") ok = true;
            });
            return ok;
          },
        },
      ]
    : [
        { name: "type Z in 'three'", run: (v) => v.dispatch(v.state.tr.insertText("Z", at(v.state, "three", 5))), check: (t) => t.includes("Z") },
        { name: "type Y in 'two'", run: (v) => v.dispatch(v.state.tr.insertText("Y", at(v.state, "two", 3))), check: (t) => t.includes("Y") },
        { name: "type X in 'one'", run: (v) => v.dispatch(v.state.tr.insertText("X", at(v.state, "one", 3))), check: (t) => t.includes("X") },
      ];

function runCase(s: Scenario, c: Concurrent, actor: "native" | "web", order: "a" | "b") {
  const base = serialized(s.base, 1);
  // Anchor on 'world' / 'three', created before the concurrent edits (as the web would).
  const anchorModel = bindDocument(clone(base, 50).getXmlFragment("default"));
  const target = s.base === prose ? { block: 0, from: 12, to: 17 } : { block: 2, from: 0, to: 5 };
  const ref = textBlocks(anchorModel)[target.block].ref;
  const passage = anchorModel.createAnchor({ from: { block: ref, offset: target.from }, to: { block: ref, offset: target.to } })!;

  const structural = clone(base, 2);
  const concurrent = clone(base, 3);
  const vs = Y.encodeStateVector(base);
  if (actor === "native") {
    const model = bindDocument(structural.getXmlFragment("default"));
    const result = apply(model, s.native(model));
    if (!result.ok) return { refused: result.reason };
  } else {
    const view = webPeer(structural);
    s.web(view);
    view.destroy();
  }
  const view = webPeer(concurrent);
  c.run(view);
  view.destroy();
  const u1 = Y.encodeStateAsUpdate(structural, vs);
  const u2 = Y.encodeStateAsUpdate(concurrent, vs);
  const merged = clone(base, 9);
  if (order === "a") {
    Y.applyUpdate(merged, u1);
    Y.applyUpdate(merged, u2);
  } else {
    Y.applyUpdate(merged, u2);
    Y.applyUpdate(merged, u1);
  }
  const d = webDoc(merged);
  const text = d.textBetween(0, d.content.size, "|");
  const anchor = bindDocument(merged.getXmlFragment("default")).resolveAnchor(passage.anchor);
  return { kept: c.check(text, d), anchor: anchor ? "relative" : "lost", text };
}

/**
 * Where the native edit keeps other original items than the web's: Enter in the middle keeps the longer half in place
 * (here the right one, "brave world"), so the comment anchored on "world" and a peer's mark on it stay, while text the
 * peer types into the shorter half moves to the start of the right paragraph. The web keeps the left half.
 */
const splitMid = "splitBlock mid (offset 6)";
const lost = (text: string) => ({ kept: true, anchor: "lost", text });
const expectedDifferences = {
  [`${splitMid} + type Z at end of 'world'`]: {
    native: { kept: true, anchor: "relative", text: "Hello |brave worldZ|Second line" },
    web: lost("Hello Z|brave world|Second line"),
  },
  [`${splitMid} + type A at start of block`]: {
    native: { kept: true, anchor: "relative", text: "Hello |Abrave world|Second line" },
    web: lost("AHello |brave world|Second line"),
  },
  [`${splitMid} + type Q in 'Second'`]: {
    native: { kept: true, anchor: "relative", text: "Hello |brave world|Second Qline" },
    web: lost("Hello |brave world|Second Qline"),
  },
  [`${splitMid} + bold 'world'`]: {
    native: { kept: true, anchor: "relative", text: "Hello |brave world|Second line" },
    web: { kept: false, anchor: "lost", text: "Hello |brave world|Second line" },
  },
  [`${splitMid} + color first block`]: {
    native: { kept: true, anchor: "relative", text: "Hello |brave world|Second line" },
    web: lost("Hello |brave world|Second line"),
  },
};

test("concurrency matrix: native vs web for the same structural edit", () => {
  const differences: Record<string, unknown> = {};
  for (const scenario of scenarios) {
    for (const concurrent of concurrentFor(scenario)) {
      const label = scenario.name + " + " + concurrent.name;
      const nativeFirst = runCase(scenario, concurrent, "native", "a");
      const nativeLast = runCase(scenario, concurrent, "native", "b");
      const webFirst = runCase(scenario, concurrent, "web", "a");
      const webLast = runCase(scenario, concurrent, "web", "b");
      expect(nativeFirst, label).toEqual(nativeLast);
      expect(webFirst, label).toEqual(webLast);
      if (JSON.stringify(nativeFirst) !== JSON.stringify(webFirst)) differences[label] = { native: nativeFirst, web: webFirst };
    }
  }
  expect(differences).toEqual(expectedDifferences);
});
