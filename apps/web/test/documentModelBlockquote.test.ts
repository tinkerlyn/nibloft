import { Schema, type Node as PMNode } from "@tiptap/pm/model";
import * as Y from "yjs";
import { expect, test, vi } from "vitest";
import { body, close, fresh, load, paragraph, ref, remember, text, xml } from "../../mobile/test/runtime/documentFixtures";
import { atPath, blockquoteScenarios, structureFixture } from "../../mobile/test/runtime/documentStructureFixtures";
import type { EditIntent, RefusalReason } from "../../../packages/document-model/src/index";
import { deletedItemClocks } from "./documentModelAtomParity/gen";
import {
  apply,
  bindDocument,
  clone,
  counting,
  deleteFromHandle,
  deleteKey,
  enter,
  normalizedWire,
  schema,
  serialized,
  trailingNodePlugins,
  trailingNodePluginsFor,
  webPeer,
  type FakeView,
} from "./documentModelHarness";

vi.hoisted(() => {
  vi.stubGlobal("document", { querySelector: () => null, documentElement: { style: {} } });
  vi.stubGlobal("requestAnimationFrame", () => 0);
});

function pmAt(doc: PMNode, path: readonly number[]) {
  let pos = -1;
  let node = doc;
  for (const index of path) {
    pos++;
    for (let i = 0; i < index; i++) pos += node.child(i).nodeSize;
    node = node.child(index);
  }
  return { node, pos };
}

const names: Record<string, string> = { paragraph: "p", blockquote: "q", callout: "q", listItem: "li", bulletList: "ul" };

function shape(node: PMNode): string {
  const name = names[node.type.name];
  const children: string[] = [];
  if (!node.isTextblock) node.forEach((child) => children.push(shape(child)));
  return name ? `${name}(${node.isTextblock ? node.textContent : children.join(" ")})` : children.join(" ");
}

type Scenario = (typeof blockquoteScenarios)[number];
/** The web's keys do the same at the edges of a callout, whose content is a quote's. */
const withCallouts = <Case extends Scenario>(cases: readonly Case[]) => [
  ...cases.map((scenario) => ({ ...scenario, holder: "blockquote" as const })),
  ...cases.map((scenario) => ({ ...scenario, name: `${scenario.name}, with callouts for the quotes`, holder: "callout" as const })),
];

function webEdit(view: FakeView, scenario: Scenario) {
  const { node, pos } = pmAt(view.state.doc, scenario.target);
  if (scenario.key === "handle") deleteFromHandle(view, node, pos);
  else if (scenario.key === "Enter") view.dispatch(enter(view.state, pos + 1)!);
  else {
    const end = scenario.command.type === "replaceText" ? pos + 1 + node.content.size : pos + 1;
    expect(deleteKey(view, scenario.key, pos + 1, end)).toBe(true);
  }
}

function peerEdit(peer: Y.Doc, scenario: Scenario, kind: "type" | "attribute" | "insert beside quote" | "insert inside quote") {
  const quote = atPath(body(peer), scenario.quote);
  switch (kind) {
    case "type": {
      const target = scenario.target === scenario.quote ? atPath(body(peer), [...scenario.target, 0]) : atPath(body(peer), scenario.target);
      const child = target.get(0);
      if (child instanceof Y.XmlText) child.insert(Math.min(2, child.length), "peer");
      else {
        const run = new Y.XmlText();
        run.insert(0, "peer");
        target.insert(0, [run]);
      }
      break;
    }
    case "attribute":
      quote.setAttribute("color", "blue");
      break;
    case "insert beside quote": {
      const path = scenario.quote.slice(0, -1);
      const parent = path.length ? atPath(body(peer), path) : body(peer);
      parent.insert(scenario.quote.at(-1)! + 1, [paragraph("peer")]);
      break;
    }
    case "insert inside quote":
      quote.insert(1, [paragraph("peer")]);
      break;
  }
}

function merged(base: Y.Doc, local: Y.Doc, peer: Y.Doc) {
  const vector = Y.encodeStateVector(base);
  const localDelta = Y.encodeStateAsUpdate(local, vector);
  const peerDelta = Y.encodeStateAsUpdate(peer, vector);
  return [
    [localDelta, peerDelta],
    [peerDelta, localDelta],
  ].map((order) => {
    const doc = clone(base, 42);
    try {
      for (const delta of order) Y.applyUpdate(doc, delta);
      return { wire: normalizedWire(body(doc)), lostPeerItems: deletedItemClocks(peer, doc).filter((key) => key.startsWith(`${peer.clientID}:`)) };
    } finally {
      doc.destroy();
    }
  });
}

test.each(withCallouts(blockquoteScenarios))("$name matches the web and concurrent peers", (scenario) => {
  const { source, intent } = structureFixture(scenario, scenario.holder);
  const native = clone(source, 20);
  const web = clone(source, 20);
  const view = webPeer(web, scenario.trailingParagraph ? trailingNodePlugins : []);
  const model = bindDocument(body(native), undefined, { trailingParagraph: scenario.trailingParagraph });
  try {
    webEdit(view, scenario);
    expect(shape(view.state.doc)).toBe(scenario.shape);
    expect(apply(model, intent).ok).toBe(true);
    expect(normalizedWire(body(native))).toEqual(normalizedWire(body(web)));
    expect(deletedItemClocks(source, native)).toEqual(deletedItemClocks(source, web));
    for (const peerID of [19, 31]) {
      for (const kind of ["type", "attribute", "insert beside quote", "insert inside quote"] as const) {
        const peer = clone(source, peerID);
        try {
          peerEdit(peer, scenario, kind);
          const webResult = merged(source, web, peer);
          expect(webResult[1], kind).toEqual(webResult[0]);
          expect(merged(source, native, peer), kind).toEqual(webResult);
        } finally {
          peer.destroy();
        }
      }
    }
  } finally {
    view.destroy();
    model.destroy();
    close(source);
    native.destroy();
    web.destroy();
  }
});

const protectedCases = blockquoteScenarios.filter(({ name }) => name.endsWith("at the document start"));
function expectProtected(doc: Y.Doc, intent: EditIntent, reason: RefusalReason = "protected-content") {
  const model = bindDocument(body(doc));
  const previous = Y.encodeStateAsUpdate(doc);
  const changes = counting(doc);
  try {
    expect(apply(model, intent)).toEqual({ ok: false, reason });
    expect(changes).toEqual({ transactions: 0, updates: 0 });
    expect(Y.encodeStateAsUpdate(doc)).toEqual(previous);
  } finally {
    model.destroy();
    close(doc);
  }
}

for (const scenario of withCallouts(protectedCases)) {
  test.each(["mark", "quote attribute", "quote child"] as const)(scenario.name + " refuses an unknown %s when the edit would touch it", (kind) => {
    const { source, intent } = structureFixture(scenario, scenario.holder);
    const quote = atPath(body(source), scenario.quote);
    const target = atPath(body(source), scenario.target);
    if (kind === "quote attribute") {
      // Text-range deletion leaves the attributes of its ancestor alone.
      (scenario.command.type === "replaceText" ? target : quote).setAttribute("futureAttribute", "preserve");
    } else if (kind === "quote child") {
      if (scenario.command.type === "replaceText") target.insert(0, [xml("futureInline")]);
      else quote.insert(quote.length, [xml("futureBlock")]);
    } else {
      const prose = scenario.command.type === "backspaceAtBlockStart" && quote !== target.parent ? atPath(quote, [0]) : target;
      const run = prose.get(0);
      if (run instanceof Y.XmlText) text(prose).format(0, 1, { futureMark: {} });
      else {
        const unknown = new Y.XmlText();
        unknown.insert(0, "protected", { futureMark: {} });
        prose.insert(0, [unknown]);
      }
    }
    // The attribute hides the whole quote. Enter finds no line in it, as anywhere else in a hidden block.
    expectProtected(source, intent, scenario.key === "Enter" && kind === "quote attribute" ? "missing-block" : undefined);
  });
}

test("Backspace at the start of a quote refuses a preceding unknown block", () => {
  const doc = fresh(17);
  const target = paragraph("quoted");
  body(doc).insert(0, [xml("futureBlock", paragraph("opaque")), xml("blockquote", target)]);
  expectProtected(doc, { type: "backspaceAtBlockStart", block: ref(target) });
});

const newer = new Schema({
  nodes: schema.spec.nodes
    .update("paragraph", {
      ...schema.nodes.paragraph.spec,
      attrs: { ...schema.nodes.paragraph.spec.attrs, futureAttribute: { default: null } },
    })
    .addToEnd("futureBlock", { group: "block", content: "paragraph+" })
    .addToEnd("futureInline", { group: "inline", inline: true, atom: true, attrs: { payload: { default: null } } }),
  marks: schema.spec.marks.addToEnd("futureMark", { attrs: { payload: { default: null } } }),
});

const payloads = {
  block: newer.node("futureBlock", null, newer.node("paragraph", null, newer.text("opaque"))),
  attribute: newer.node("paragraph", { futureAttribute: "keep" }, newer.text("opaque")),
  mark: newer.node("paragraph", null, newer.text("opaque", [newer.mark("futureMark", { payload: "keep" })])),
  "inline node": newer.node("paragraph", null, [newer.text("opaque"), newer.node("futureInline", { payload: "keep" })]),
};

const containers = [
  { name: "at the root", path: [], leading: [], wrap: (children: PMNode[]) => children },
  { name: "in an outer quote", path: [0], leading: [], wrap: (children: PMNode[]) => [newer.node("blockquote", null, children)] },
  {
    name: "in a list item",
    path: [0, 0],
    leading: [newer.node("paragraph", null, newer.text("head"))],
    wrap: (children: PMNode[]) => [newer.node("bulletList", null, newer.node("listItem", null, children))],
  },
];

for (const { name, path, leading, wrap } of containers) {
  const cases = Object.entries(payloads).flatMap(([kind, tail]) =>
    [false, true].flatMap((trailingParagraph) => (["deleteBlock", "backspaceAtBlockStart"] as const).map((type) => ({ kind, tail, trailingParagraph, type }))),
  );
  test.each(cases)(`$type ${name} preserves an unknown $kind (trailing paragraph: $trailingParagraph)`, ({ tail, trailingParagraph, type }) => {
    const quote = newer.node("blockquote", null, newer.node("paragraph", null, newer.text("quoted")));
    const joining = type === "backspaceAtBlockStart";
    const line = newer.node("paragraph", null, newer.text("join"));
    const source = serialized(newer.node("doc", null, wrap([...leading, quote, ...(joining ? [line] : []), tail])), 19);
    const native = clone(source, 20);
    const web = clone(source, 21);
    const protectedBlock = atPath(body(native), [...path, leading.length + 1 + Number(joining)]);
    const protectedID = protectedBlock._item!.id;
    const verify = remember(protectedBlock);
    const targetPath = [...path, leading.length + Number(joining)];
    const target = atPath(body(native), targetPath);
    const model = bindDocument(body(native), undefined, { trailingParagraph });
    const view = webPeer(web, trailingParagraph ? trailingNodePluginsFor(newer) : [], newer);
    try {
      const { node, pos } = pmAt(view.state.doc, targetPath);
      if (joining) expect(deleteKey(view, "Backspace", pos + 1)).toBe(true);
      else deleteFromHandle(view, node, pos);
      expect(apply(model, { type, block: ref(target) }).ok).toBe(true);
      expect(atPath(body(native), [...path, leading.length + Number(joining)])._item?.id).toEqual(protectedID);
      verify(native);
      expect(normalizedWire(body(native))).toEqual(normalizedWire(body(web)));
    } finally {
      view.destroy();
      model.destroy();
      for (const doc of [source, native, web]) doc.destroy();
    }
  });
}

test.each((["paragraph", "heading"] as const).flatMap((name) => [false, true].map((trailingParagraph) => ({ name, trailingParagraph }))))(
  "deleting a quote keeps the following known $name (trailing paragraph: $trailingParagraph)",
  ({ name, trailingParagraph }) => {
    const quote = schema.node("blockquote", null, schema.node("paragraph", null, schema.text("quoted")));
    const sibling = schema.node(name, name === "heading" ? { level: 2 } : null, schema.text("keep"));
    const source = serialized(schema.node("doc", null, [quote, sibling]), 19);
    const native = clone(source, 20);
    const web = clone(source, 21);
    const verify = remember(atPath(body(native), [1]));
    const model = bindDocument(body(native), undefined, { trailingParagraph });
    const view = webPeer(web, trailingParagraph ? trailingNodePlugins : []);
    try {
      deleteFromHandle(view, view.state.doc.firstChild!, 0);
      expect(apply(model, { type: "deleteBlock", block: ref(atPath(body(native), [0])) }).ok).toBe(true);
      verify(native);
      expect(normalizedWire(body(native))).toEqual(normalizedWire(body(web)));
      expect(deletedItemClocks(source, web)).toEqual(expect.arrayContaining(deletedItemClocks(source, native)));
    } finally {
      view.destroy();
      model.destroy();
      for (const doc of [source, native, web]) doc.destroy();
    }
  },
);

test.each(Object.entries(payloads).filter(([kind]) => kind !== "block"))("Backspace refuses to update a following paragraph with an unknown %s", (_, tail) => {
  const source = serialized(newer.node("doc", null, [newer.node("blockquote", null, newer.node("paragraph", null, newer.text("quoted"))), tail]), 19);
  const doc = load(Y.encodeStateAsUpdate(source), 20);
  source.destroy();
  expectProtected(doc, { type: "backspaceAtBlockStart", block: ref(atPath(body(doc), [1])) });
});

test("Backspace refuses to bring an unknown block from the next quote into the preceding quote", () => {
  const doc = fresh(17);
  const target = paragraph("between");
  body(doc).insert(0, [xml("blockquote", paragraph("first")), target, xml("blockquote", paragraph("second"), xml("futureBlock", paragraph("opaque")))]);
  expectProtected(doc, { type: "backspaceAtBlockStart", block: ref(target) });
});

test("lifting a quote preserves an unrelated opaque sibling", () => {
  const scenario = blockquoteScenarios.find(({ name }) => name === "Backspace lifts the first quoted paragraph at the document start")!;
  const { source, intent } = structureFixture(scenario);
  const sibling = xml("futureBlock", paragraph("opaque"));
  body(source).insert(1, [sibling]);
  const model = bindDocument(body(source));
  try {
    expect(apply(model, intent).ok).toBe(true);
    expect(body(source).get(1)).toBe(sibling);
    expect(sibling.toString()).toBe("<futureblock><paragraph>opaque</paragraph></futureblock>");
  } finally {
    model.destroy();
    close(source);
  }
});
