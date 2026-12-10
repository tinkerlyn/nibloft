import type { Node as PMNode } from "@tiptap/pm/model";
import * as Y from "yjs";
import { expect, test, vi } from "vitest";
import { body, close, fresh, paragraph, ref, text, xml } from "../../mobile/test/runtime/documentFixtures";
import { atPath, blockquoteScenarios, structureFixture } from "../../mobile/test/runtime/documentStructureFixtures";
import type { EditIntent } from "../../../packages/document-model/src/index";
import { deletedItemClocks } from "./documentModelAtomParity/gen";
import {
  apply,
  bindDocument,
  clone,
  counting,
  deleteFromHandle,
  deleteKey,
  normalizedWire,
  trailingNodePlugins,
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

const names: Record<string, string> = { paragraph: "p", blockquote: "q", listItem: "li", bulletList: "ul" };

function shape(node: PMNode): string {
  const name = names[node.type.name];
  const children: string[] = [];
  if (!node.isTextblock) node.forEach((child) => children.push(shape(child)));
  return name ? `${name}(${node.isTextblock ? node.textContent : children.join(" ")})` : children.join(" ");
}

type Scenario = (typeof blockquoteScenarios)[number];

function webEdit(view: FakeView, scenario: Scenario) {
  const { node, pos } = pmAt(view.state.doc, scenario.target);
  if (scenario.key === "handle") deleteFromHandle(view, node, pos);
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

test.each(blockquoteScenarios)("$name matches the web and concurrent peers", (scenario) => {
  const { source, intent } = structureFixture(scenario);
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
function expectProtected(doc: Y.Doc, intent: EditIntent) {
  const model = bindDocument(body(doc));
  const previous = Y.encodeStateAsUpdate(doc);
  const changes = counting(doc);
  try {
    expect(apply(model, intent)).toEqual({ ok: false, reason: "protected-content" });
    expect(changes).toEqual({ transactions: 0, updates: 0 });
    expect(Y.encodeStateAsUpdate(doc)).toEqual(previous);
  } finally {
    model.destroy();
    close(doc);
  }
}

for (const scenario of protectedCases) {
  test.each(["mark", "quote attribute", "quote child"] as const)(scenario.name + " refuses an unknown %s when the edit would touch it", (kind) => {
    const { source, intent } = structureFixture(scenario);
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
    expectProtected(source, intent);
  });
}

test("Backspace at the start of a quote refuses a preceding unknown block", () => {
  const doc = fresh(17);
  const target = paragraph("quoted");
  body(doc).insert(0, [xml("futureBlock", paragraph("opaque")), xml("blockquote", target)]);
  expectProtected(doc, { type: "backspaceAtBlockStart", block: ref(target) });
});

test.each(["attribute", "mark", "inline node"] as const)("deleting a quote refuses to update the following paragraph with an unknown %s", (kind) => {
  const doc = fresh(17);
  const quote = xml("blockquote", paragraph("quoted"));
  const next = paragraph("opaque");
  body(doc).insert(0, [quote, next]);
  if (kind === "attribute") next.setAttribute("futureAttribute", "preserve");
  else if (kind === "mark") text(next).format(0, 1, { futureMark: {} });
  else next.insert(0, [xml("futureInline")]);
  expectProtected(doc, { type: "deleteBlock", block: ref(quote) });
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
