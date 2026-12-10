import * as Y from "yjs";
import { bindDocument } from "../../src/reuse/document";
import {
  body,
  check,
  close,
  element,
  equalBytes,
  listItem,
  load,
  paragraph,
  range,
  ref,
  remember,
  run,
  snapshot,
  withProtectedInlineNeighbors,
  xml,
} from "./documentFixtures";
import { defineCorpus } from "./suite";

function pageLink(id: string) {
  const link = xml("pageLink");
  link.setAttribute("pageId", id);
  link.setAttribute("title", id);
  return link;
}

function combineEdits(
  doc: Y.Doc,
  edit: () => void,
  peerEdit: (peer: Y.Doc) => void,
  verifyMerged: (joined: Y.Doc) => void,
  verify: ReturnType<typeof remember>[],
) {
  const base = Y.encodeStateAsUpdate(doc);
  const vector = Y.encodeStateVector(doc);
  const peer = load(base, 31);
  const protection = (current: Y.Doc) => verify.reduce((sum, checkItem) => sum + checkItem(current), 0);
  try {
    peerEdit(peer);
    edit();
    let protectedItems = protection(doc);
    const changes = [Y.encodeStateAsUpdate(doc, vector), Y.encodeStateAsUpdate(peer, vector)];
    let merged: ReturnType<typeof snapshot> | undefined;
    for (const order of [changes, changes.slice().reverse()]) {
      const joined = load(base, 42);
      try {
        for (const update of order) Y.applyUpdate(joined, update);
        verifyMerged(joined);
        protectedItems += protection(joined);
        const state = snapshot(joined);
        if (merged) check(state.update === merged.update && state.vector === merged.vector, "The merge orders diverged");
        merged = state;
      } finally {
        close(joined);
      }
    }
    check(merged, "Expected both merged documents");
    return { protectedItems, local: snapshot(doc), merged };
  } finally {
    close(peer);
  }
}

function replaceRepeatedAtom(twoAnchors: boolean) {
  const first = pageLink("p");
  const second = pageLink(twoAnchors ? "p" : "q");
  const third = pageLink("q");
  const target = xml("paragraph", first, second, ...(twoAnchors ? [third] : []));
  const { doc, verify } = withProtectedInlineNeighbors(target);
  const model = bindDocument(body(doc));
  try {
    return combineEdits(
      doc,
      () => {
        const result = model.apply({ type: "replaceText", range: range(ref(target), 0, 1), text: "" }, model.project().revision);
        check(result.ok, "Deleting a known atom was refused");
        check(element(target, 0) === (twoAnchors ? second : first), "Atom reconciliation retained the wrong Yjs child");
        check(element(target, 0).getAttribute("pageId") === (twoAnchors ? "p" : "q"), "The retained atom has the wrong attributes");
      },
      (peer) => {
        const peerTarget = element(body(peer), 0);
        element(peerTarget, 0).setAttribute("title", "peer first");
        element(peerTarget, 1).setAttribute("futureAttribute", "peer second");
      },
      (joined) => {
        const kept = element(element(body(joined), 0), 0);
        if (twoAnchors) {
          check(kept.getAttribute("title") === "p" && kept.getAttribute("futureAttribute") === "peer second", "The surviving anchor lost the peer's attribute");
        } else {
          check(kept.getAttribute("title") === "peer first" && kept.getAttribute("futureAttribute") === undefined, "The left match lost the peer's title");
        }
      },
      verify,
    );
  } finally {
    model.destroy();
    close(doc);
  }
}

function retainsFormattedPrefix(shape: "split" | "replace across" | "replace beside") {
  const inList = shape === "split";
  const beside = shape === "replace beside";
  const target = inList ? paragraph("aab") : beside ? xml("paragraph", pageLink("p"), run("aa")) : xml("paragraph", run("ab"), pageLink("p"), run("ac"));
  const retainedText = (node: Y.XmlElement) => node.get(beside ? 1 : 0) as Y.XmlText;
  const root = inList ? xml("bulletList", xml("listItem", target, xml("bulletList", listItem("tail")))) : target;
  const { doc, verify } = withProtectedInlineNeighbors(root);
  const model = bindDocument(body(doc));
  const first = (document: Y.Doc) => (inList ? element(element(element(body(document), 0), 0), 0) : element(body(document), 0));
  try {
    return combineEdits(
      doc,
      () => {
        const block = ref(target);
        const intent = inList
          ? { type: "splitBlock" as const, block, offset: 1 }
          : { type: "replaceText" as const, range: beside ? range(block, 1, 2) : range(block, 0, 3), text: "" };
        check(model.apply(intent, model.project().revision).ok, "The clean edit was refused");
        check(retainedText(target).toString() === (inList ? "ab" : beside ? "a" : "ac"), "The surviving run contains the wrong text");
      },
      (peer) => {
        retainedText(first(peer)).format(0, 1, { bold: {} });
      },
      (joined) => {
        const retained = inList ? element(element(element(body(joined), 0), 1), 0) : first(joined);
        const [leading] = retainedText(retained).toDelta();
        check(leading.insert === "a" && leading.attributes?.bold !== undefined, "The peer's prefix formatting was lost");
      },
      verify,
    );
  } finally {
    model.destroy();
    close(doc);
  }
}

function orderedHeading(protection?: "heading" | "item" | "list" | "quote") {
  const heading = xml("heading", run("title"));
  (heading as Y.XmlElement<Record<string, string | number>>).setAttribute("level", 2);
  const tail = paragraph("tail");
  const item = xml("listItem", paragraph("lead"), heading, tail);
  const list = xml("orderedList", item);
  const listWithStart = list as Y.XmlElement<Record<string, string | number>>;
  listWithStart.setAttribute("start", 5);
  const quote = xml("blockquote", list);
  const protectedNode = protection && { heading, item, list, quote }[protection];
  protectedNode && protectedNode.setAttribute("futureAttribute", "keep");
  const { doc, verify } = withProtectedInlineNeighbors(quote);
  if (protectedNode) verify.push(remember(protectedNode));
  const model = bindDocument(body(doc));
  try {
    const before = Y.encodeStateAsUpdate(doc);
    const result = model.apply({ type: "splitBlock", block: ref(heading), offset: 5 }, model.project().revision);
    if (protectedNode) {
      check(!result.ok, "Splitting protected list content applied");
      equalBytes(Y.encodeStateAsUpdate(doc), before, "Refused heading split wrote bytes");
    } else {
      check(result.ok, "Splitting the clean heading was refused");
      check(list.length === 1 && listWithStart.getAttribute("start") === 5 && element(list, 0) === item, "Enter changed the original ordered list");
      check(
        element(item, 1) === heading && element(item, 2).nodeName === "paragraph" && element(item, 2).length === 0 && element(item, 3) === tail,
        "Enter did not insert an empty paragraph inside the item",
      );
    }
    return { protectedItems: verify.reduce((sum, checkItem) => sum + checkItem(doc), 0), local: snapshot(doc) };
  } finally {
    model.destroy();
    close(doc);
  }
}

export const documentAtomReconcileCases = defineCorpus("Document model", (test) => {
  test("atom reconciliation prefers the left same-name atom in the middle", () => replaceRepeatedAtom(false));
  test("atom reconciliation keeps two shifted mapped anchors", () => replaceRepeatedAtom(true));
  test("atom replacement retains a peer's formatting on the common prefix", () => retainsFormattedPrefix("replace across"));
  test("replacing identical text beside an atom retains a peer’s formatting on the common prefix", () => retainsFormattedPrefix("replace beside"));
  test("atom-free list-item split retains a peer's formatting on the common prefix", () => retainsFormattedPrefix("split"));
  test("Enter at the end of a later heading inserts prose inside its ordered list item", () => orderedHeading());
  for (const protection of ["heading", "item", "list", "quote"] as const) {
    test(`later heading split refuses when the ${protection} has an unknown attribute`, () => orderedHeading(protection));
  }
});
