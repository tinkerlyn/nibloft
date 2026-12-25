import * as Y from "yjs";
import { bindDocument } from "../../src/reuse/document";
import { body, check, close, equalBytes, load, paragraph, rememberItems, snapshot, xml } from "./documentFixtures";
import {
  blockquoteScenarios,
  expectedRemovedCharacters,
  expectedRemovedNodes,
  emptyJoinScenarios,
  emptyLeftProtections,
  originalNodes,
  removedCharacters,
  removedNodes,
  protectEmptyLeft,
  structureFixture,
  structureScenarios,
} from "./documentStructureFixtures";
import { defineCorpus, toHex } from "./suite";

type Scenario = (typeof structureScenarios)[number];
type Payload = "attribute" | "mark" | "partial mark" | "child";

function addPayload(doc: Y.Doc, id: Y.ID, payload: Payload) {
  const source = Y.getItem(doc.store, id);
  check(source.content instanceof Y.ContentType, "Expected an original XML node");
  const node = source.content.type;
  check(node instanceof Y.XmlElement || node instanceof Y.XmlText, "Expected an XML element or text");
  switch (payload) {
    case "attribute":
      node.setAttribute("futureAttribute", "preserve 🖋 e\u0301");
      break;
    case "mark":
    case "partial mark": {
      if (!(node instanceof Y.XmlText)) return [];
      const start = node.length;
      const attrs = { futureMark: { value: "kept", levels: [1, 2] } };
      if (payload === "partial mark") {
        node.insert(start, "new words", {});
        node.format(start + 1, 2, attrs);
      } else {
        node.insert(start, "🖋", attrs);
      }
      break;
    }
    case "child": {
      if (!(node instanceof Y.XmlElement)) return [];
      const child = xml("futureChild", paragraph("opaque child"));
      child.setAttribute("payload", "preserve 🖋");
      node.insert(node.length, [child]);
      break;
    }
  }
  const items = (doc.store.clients.get(doc.clientID) ?? []).filter((item): item is Y.Item => item instanceof Y.Item && !item.deleted);
  check(items.length > 0, "The peer created no protected items");
  return items;
}

function exercise(scenario: Scenario, payload: Payload, holder?: "callout") {
  const { source, intent } = structureFixture(scenario, holder);
  const nodes = originalNodes(source);
  const removed = expectedRemovedNodes(scenario, nodes, "native");
  const expectedText = expectedRemovedCharacters(scenario, "native");
  const initial = Y.encodeStateAsUpdate(source);
  const vector = Y.encodeStateVector(source);
  const native = load(initial, 20);
  const options = { trailingParagraph: scenario.trailingParagraph };
  const model = bindDocument(body(native), undefined, options);
  let protectedItems = 0;
  let lostItems = 0;
  const projections: { path: string; preflight: string; merged: string }[] = [];
  try {
    check(model.apply(intent, model.project().revision).ok, "The clean edit was refused");
    check(JSON.stringify(removedNodes(nodes, native)) === JSON.stringify(removed), "The edit changed which original XML nodes it removes");
    check(JSON.stringify(removedCharacters(nodes, native)) === JSON.stringify(expectedText), "The edit changed which original text offsets it removes");
    const localDelta = Y.encodeStateAsUpdate(native, vector);
    for (const { id, path } of nodes) {
      const author = load(initial, 31);
      try {
        const items = addPayload(author, id, payload);
        if (!items.length) continue;
        const verify = rememberItems(items);
        const peerDelta = Y.encodeStateAsUpdate(author, vector);
        const control = bindDocument(body(author), undefined, options);
        let preflight: string;
        try {
          const before = Y.encodeStateAsUpdate(author);
          let transactions = 0;
          author.on("afterTransaction", () => transactions++);
          const result = control.apply(intent, control.project().revision);
          preflight = result.ok ? "applied" : result.reason;
          protectedItems += verify(author);
          if (!result.ok) {
            equalBytes(Y.encodeStateAsUpdate(author), before, "Refusing an integrated protected item wrote bytes");
            check(transactions === 0, "Refusing integrated protected content opened a transaction");
          }
        } finally {
          control.destroy();
        }

        let merged: Uint8Array | undefined;
        for (const order of [
          [peerDelta, localDelta],
          [localDelta, peerDelta],
        ]) {
          const doc = load(initial, 42);
          try {
            for (const delta of order) Y.applyUpdate(doc, delta);
            if (removed.includes(path)) {
              for (const item of items) {
                check(Y.getItem(doc.store, item.id).deleted, `Peer item at recreated or deleted node ${path} survived`);
                lostItems++;
              }
            } else {
              protectedItems += verify(doc);
            }
            const state = Y.encodeStateAsUpdate(doc);
            if (merged) equalBytes(state, merged, `Opposite merge orders diverged at ${path}`);
            else merged = state;
          } finally {
            close(doc);
          }
        }
        check(merged, "Expected a merged update");
        projections.push({ path, preflight, merged: toHex(merged) });
      } finally {
        close(author);
      }
    }
    return { protectedItems, lostItems, removed, removedText: expectedText, ...snapshot(native), outcomes: projections };
  } finally {
    model.destroy();
    close(source);
    close(native);
  }
}

export const documentStructureCases = defineCorpus("Document model", (test) => {
  for (const scenario of [...structureScenarios, ...blockquoteScenarios]) {
    for (const payload of ["attribute", "child", "mark", "partial mark"] as const) {
      test(`structural identity / ${scenario.name} with a peer's unknown ${payload}`, () => exercise(scenario, payload));
    }
  }
  // A callout is edited as a quote is: the same nodes stay and go.
  for (const scenario of blockquoteScenarios) {
    for (const payload of ["attribute", "child", "mark", "partial mark"] as const) {
      test(`structural identity / ${scenario.name}, in a callout, with a peer's unknown ${payload}`, () => exercise(scenario, payload, "callout"));
    }
  }
  for (const scenario of emptyJoinScenarios.filter(({ name }) => name.endsWith("plain prose"))) {
    for (const protection of emptyLeftProtections) {
      test(`${scenario.name} refuses to delete an empty block with an unknown ${protection}`, () => {
        const { source, intent } = structureFixture(scenario);
        const protectedItem = protectEmptyLeft(source, protection);
        const verify = rememberItems([protectedItem]);
        const before = Y.encodeStateAsUpdate(source);
        const model = bindDocument(body(source));
        let transactions = 0;
        source.on("afterTransaction", () => transactions++);
        try {
          const result = model.apply(intent, model.project().revision);
          check(!result.ok && result.reason === "protected-content", "Join discarded protected empty prose");
          check(transactions === 0, "Refused join opened a transaction");
          equalBytes(Y.encodeStateAsUpdate(source), before, "Refused join wrote bytes");
          return { protectedItems: verify(source), ...snapshot(source) };
        } finally {
          model.destroy();
          close(source);
        }
      });
    }
  }
});
