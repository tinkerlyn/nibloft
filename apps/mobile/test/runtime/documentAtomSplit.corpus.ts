import * as Y from "yjs";
import { bindDocument } from "../../src/reuse/document";
import { body, check, close, element, flatten, load, ref, rememberItems, run, snapshot, visible, withProtectedInlineNeighbors, xml } from "./documentFixtures";
import { defineCorpus } from "./suite";

function splitFixture(shape: string, marked: boolean) {
  const content = [...shape.matchAll(/[ABH]|[a-z]+/g)].map(([part]) => {
    if (part === "H") return xml("hardBreak");
    if (part === "A" || part === "B") {
      const link = xml("pageLink");
      link.setAttribute("pageId", part.toLowerCase());
      link.setAttribute("title", part);
      return link;
    }
    const text = run(part);
    if (marked && part === "ab") text.format(0, part.length, { bold: {} });
    if (marked && part === "cd") text.format(0, part.length, { italic: {} });
    return text;
  });
  const target = xml("paragraph", ...content);
  return { target, ...withProtectedInlineNeighbors(xml("blockquote", target)) };
}

function concurrentSplit(shape: string, offset: number, marked = false) {
  const { doc, target, verify } = splitFixture(shape, marked);
  const initial = Y.encodeStateAsUpdate(doc);
  const vector = Y.encodeStateVector(doc);
  const model = bindDocument(body(doc));
  const peer = load(initial, 31);
  try {
    const originalLeadingRun = target.get(0);
    check(originalLeadingRun instanceof Y.XmlText, "Expected leading text");
    const peerTarget = element(element(body(peer), 0), 0);
    const peerRun = peerTarget.get(0);
    const peerAtom = peerTarget.toArray().findLast((child) => child instanceof Y.XmlElement);
    check(peerRun instanceof Y.XmlText && peerAtom instanceof Y.XmlElement, "Expected a peer text run and atom");
    peerRun.insert(peerRun.length, "!");
    const key = peerAtom.nodeName === "pageLink" ? "title" : "futureAttribute";
    peerAtom.setAttribute(key, "peer edit");
    const peerItems = (peer.store.clients.get(peer.clientID) ?? []).filter((item): item is Y.Item => item instanceof Y.Item && !item.deleted);
    const checkPeerItems = rememberItems(peerItems);

    const block = ref(target);
    const result = model.apply({ type: "splitBlock", block, offset }, model.project().revision);
    check(result.ok, "Splitting after a known atom was refused");
    const [left, right] = flatten(model.project().blocks).filter(({ kind }) => kind === "text-block");
    const withOffsets = shape.replace(/[ABH]/g, "\ufffc");
    check(visible(left) === withOffsets.slice(0, offset) && visible(right) === withOffsets.slice(offset), "The two split halves differ from the input");
    check(right.ref === block && target.get(0) === originalLeadingRun, "The web-kept leading XmlText was replaced");
    if (marked) {
      check(
        right.kind === "text-block" && right.inline[0]?.kind === "text" && right.inline[0].marks.map(({ type }) => type).join() === "italic",
        "The reused XmlText kept its obsolete formatting",
      );
    }
    let protectedItems = verify.reduce((total, verifyItem) => total + verifyItem(doc), 0);
    const deltas = [Y.encodeStateAsUpdate(doc, vector), Y.encodeStateAsUpdate(peer, vector)];
    let merged: ReturnType<typeof snapshot> | undefined;
    for (const order of [deltas, deltas.slice().reverse()]) {
      const joined = load(initial, 42);
      try {
        for (const delta of order) Y.applyUpdate(joined, delta);
        const joinedRight = element(element(body(joined), 0), 1);
        const joinedRun = joinedRight.get(0);
        const joinedAtom = joinedRight.toArray().findLast((child) => child instanceof Y.XmlElement);
        check(
          joinedRun instanceof Y.XmlText && joinedRun.toDelta().some(({ insert }: { insert: string }) => insert.includes("!")),
          "Concurrent typing in the reused text run was lost",
        );
        check(joinedAtom instanceof Y.XmlElement && joinedAtom.getAttribute(key) === "peer edit", "The concurrent change to the last atom was lost");
        protectedItems += checkPeerItems(joined) + verify.reduce((total, verifyItem) => total + verifyItem(joined), 0);
        const state = snapshot(joined);
        if (merged) check(state.update === merged.update && state.vector === merged.vector, "Split merge orders differ");
        else merged = state;
      } finally {
        close(joined);
      }
    }
    check(merged, "Expected the merged split");
    return { protectedItems, local: snapshot(doc), merged };
  } finally {
    model.destroy();
    close(peer);
    close(doc);
  }
}

export const documentAtomSplitCases = defineCorpus("Document model", (test) => {
  for (const [shape, offset] of [
    ["aAbBc", 2],
    ["aAbcBd", 2],
    ["aAbBcAd", 2],
    ["abAcdBe", 3],
    ["aHbAc", 2],
    ["aAbHc", 2],
    ["aHbHc", 2],
  ] as const) {
    test(`multi-atom split / ${shape} at ${offset} keeps concurrent text and the last atom's attributes`, () => concurrentSplit(shape, offset));
  }
  test("multi-atom split rewrites supported marks on a retained text run", () => concurrentSplit("abAcdBe", 3, true));
});
