import * as Y from "yjs";
import { bindDocument, type EditIntent } from "../../src/reuse/document";
import {
  body,
  check,
  close,
  code,
  codeEdits,
  editCases,
  editTypes,
  equalBytes,
  flatten,
  fresh,
  inPlace,
  listItem,
  load,
  paragraph,
  permutations,
  ref,
  rememberItems,
  snapshot,
  text,
  title,
  toggle,
  xml,
} from "./documentFixtures";
import { defineCorpus, toHex } from "./suite";

const hosts = ["list item", "list", "quote"] as const;
type Host = (typeof hosts)[number];
const structural = new Set<EditIntent["type"]>(["splitBlock", "joinBlocks", "indentListItem", "outdentListItem"]);

function fixtures(host: Host, type: EditIntent["type"]) {
  const doc = fresh(17);
  const target = codeEdits.has(type) ? code("  abcd") : type === "unwrapToggle" ? title("abcd") : paragraph("abcd");
  const next = paragraph("next");
  // The first child of a list item must stay a paragraph.
  const held = type === "unwrapToggle" ? toggle(target, paragraph("held")) : target;
  const item = codeEdits.has(type) || held !== target || type === "wrapInToggle" ? xml("listItem", next, held) : xml("listItem", target, next);
  const list = xml("bulletList", listItem("before"), item, listItem("after"));
  const outerItem = xml("listItem", paragraph("lead"), list);
  const root = xml("blockquote", xml("bulletList", outerItem));
  body(doc).insert(0, [root]);
  const container = host === "list item" ? outerItem : host === "list" ? list : root;
  return { doc, container, target, refs: { first: ref(target), next: ref(next), list: ref(list), item: ref(item), root: ref(root), offset: 2 } };
}

function relative(node: Y.XmlElement | Y.XmlText) {
  return Y.createRelativePositionFromTypeIndex(node, 0);
}

function addUnknownAttribute(container: Y.XmlElement) {
  container.setAttribute("futureAttribute", "preserve 🖋 e\u0301");
  const attribute = container._map.get("futureAttribute");
  check(container._item && attribute, "Expected the original container and attribute items");
  return rememberItems([container._item, attribute]);
}

function exerciseAncestor(host: Host, type: EditIntent["type"]) {
  const { doc, container, target, refs } = fixtures(host, type);
  const base = Y.encodeStateAsUpdate(doc);
  const vector = Y.encodeStateVector(doc);
  const author = load(base, 31);
  const collaborator = load(base, 32);
  const native = load(base, 33);
  const protectedDoc = load(base, 34);
  const nativeModel = bindDocument(body(native));
  const protectedModel = bindDocument(body(protectedDoc));
  try {
    const peerContainer = Y.createAbsolutePositionFromRelativePosition(relative(container), author)?.type;
    check(peerContainer instanceof Y.XmlElement, "Could not find the ancestor on the remote peer");
    const verify = addUnknownAttribute(peerContainer);
    const attributeUpdate = Y.encodeStateAsUpdate(author, vector);

    const peerText = Y.createAbsolutePositionFromRelativePosition(relative(text(target)), collaborator)?.type;
    check(peerText instanceof Y.XmlText, "Could not find the adjacent editable text");
    peerText.insert(1, "📝");

    const intent = editCases[type](refs);
    Y.applyUpdate(protectedDoc, attributeUpdate);
    const protectedProjection = protectedModel.project();
    const owner = flatten(protectedProjection.blocks).find((block) => block.ref === ref(container));
    check(owner?.kind === "opaque-block" && owner.reason === "unknown-attribute", "The unknown ancestor attribute was not projected as opaque");
    const before = Y.encodeStateAsUpdate(protectedDoc);
    const protectedResult = protectedModel.apply(intent, protectedProjection.revision);
    if (inPlace.has(type) || structural.has(type)) {
      check(!protectedResult.ok && protectedResult.reason === "missing-block", "The opaque ancestor did not hide its editable descendant");
      equalBytes(Y.encodeStateAsUpdate(protectedDoc), before, "Refusing an edit inside the opaque ancestor wrote bytes");
    }
    let protectedItems = verify(protectedDoc);

    const nativeResult = nativeModel.apply(intent, nativeModel.project().revision);
    if (inPlace.has(type) || structural.has(type)) check(nativeResult.ok, "The same edit was refused without the ancestor attribute");

    const deltas = [Y.encodeStateAsUpdate(native, vector), attributeUpdate, Y.encodeStateAsUpdate(collaborator, vector)];
    let merged: ReturnType<typeof snapshot> | undefined;
    for (const order of permutations(deltas)) {
      const joined = load(base, 42);
      try {
        for (const update of order) Y.applyUpdate(joined, update);
        protectedItems += verify(joined);
        const state = snapshot(joined);
        if (merged) check(state.update === merged.update && state.vector === merged.vector, "Ancestor attribute merges diverged");
        else merged = state;
      } finally {
        close(joined);
      }
    }

    let duringWrite: ReturnType<typeof snapshot> | null = null;
    if (inPlace.has(type)) {
      const racing = load(base, 35);
      const model = bindDocument(body(racing));
      try {
        const { revision } = model.project();
        const racingContainer = Y.createAbsolutePositionFromRelativePosition(relative(container), racing)?.type;
        check(racingContainer instanceof Y.XmlElement, "Could not find the ancestor at transaction start");
        let verifyConcurrentWrite: ReturnType<typeof addUnknownAttribute> | undefined;
        // A transaction listener can add ancestor metadata after edit preflight.
        // The edit still has to preserve the original item and the new attribute bytes.
        racing.once("beforeTransaction", () => {
          verifyConcurrentWrite = addUnknownAttribute(racingContainer);
        });
        check(model.apply(intent, revision).ok, "The in-place edit was refused after preflight");
        check(verifyConcurrentWrite, "The transaction listener did not add the unknown attribute");
        protectedItems += verifyConcurrentWrite(racing);
        duringWrite = snapshot(racing);
      } finally {
        model.destroy();
        close(racing);
      }
    }
    check(merged, "Expected a merged ancestor result");
    return {
      protectedItems,
      beforeDelivery: nativeResult.ok ? "applied" : nativeResult.reason,
      afterDelivery: protectedResult.ok ? "applied" : protectedResult.reason,
      deltas: deltas.map(toHex),
      merged,
      duringWrite,
    };
  } finally {
    nativeModel.destroy();
    protectedModel.destroy();
    for (const open of [doc, author, collaborator, native, protectedDoc]) close(open);
  }
}

export const documentAncestorCases = defineCorpus("Document model", (test) => {
  for (const host of hosts) {
    for (const type of editTypes) {
      test(`unknown ${host} attribute / ${type} preserves the ancestor around the edited paragraph`, () => exerciseAncestor(host, type));
    }
  }
});
