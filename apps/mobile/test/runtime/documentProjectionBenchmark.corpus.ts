import * as Y from "yjs";
import { bindDocument, type Block, type EditIntent } from "../../src/reuse/document";
import { body, check, close, fresh, listItem, load, paragraph, range, text, xml } from "./documentFixtures";
import { defineCorpus } from "./suite";

const blocks = 5_000;
const warmups = 15;
const samples = 40;
const flat = () => Array.from({ length: blocks }, (_, index) => paragraph(`Paragraph ${index}: the quick brown fox.`));
const list = () => [xml("bulletList", ...Array.from({ length: blocks }, (_, index) => listItem(`Item ${index}`)))];

function peerUpdates(doc: Y.Doc) {
  const peer = load(Y.encodeStateAsUpdate(doc), 18);
  try {
    const runs = (body(peer).toArray() as Y.XmlElement[]).map(text);
    const updates: Uint8Array[] = [];
    peer.on("update", (update: Uint8Array) => updates.push(update));
    for (let index = 0; index < warmups + samples; index++) {
      peer.transact(() => {
        for (let row = index % 10; row < blocks; row += 10) runs[row].insert(0, "r");
      });
    }
    return updates;
  } finally {
    close(peer);
  }
}

function measure(build: () => Y.XmlElement[], target: (roots: readonly Block[], index: number) => EditIntent, subscribed = true, remote = false) {
  const doc = fresh(17);
  body(doc).insert(0, build());
  const updates = remote ? peerUpdates(doc) : undefined;
  const model = bindDocument(body(doc));
  try {
    let projection = model.project();
    let movementRecords = 0;
    if (subscribed) model.subscribe((_, changes) => (movementRecords += changes.moved.length));
    const elapsed: number[] = [];
    for (let index = 0; index < warmups + samples; index++) {
      const intent = remote ? undefined : target(projection.blocks, index);
      const start = performance.now();
      if (updates) Y.applyUpdate(doc, updates[index]);
      else check(model.apply(intent!, projection.revision).ok, "Unexpected benchmark refusal");
      projection = model.project();
      const ms = performance.now() - start;
      if (index >= warmups) elapsed.push(ms);
    }
    elapsed.sort((a, b) => a - b);
    const percentile = (fraction: number) => elapsed[Math.ceil(elapsed.length * fraction) - 1];
    return { blocks, warmups, samples, p50Ms: percentile(0.5), p95Ms: percentile(0.95), movementRecordsPerTransaction: movementRecords / (warmups + samples) };
  } finally {
    model.destroy();
    close(doc);
  }
}

export const documentProjectionBenchmarkCases = defineCorpus("Document performance", (_, fact) => {
  fact("5,000-block keystroke", () => measure(flat, (roots) => ({ type: "replaceText", range: range(roots[2_500].ref, 12), text: "x" }), false));
  for (const [where, first] of [
    ["start", 10],
    ["middle", 2_475],
    ["end", 4_945],
  ] as const) {
    fact(`Enter near ${where} of 5,000 paragraphs`, () =>
      measure(flat, (roots, index) => ({ type: "splitBlock", block: roots[first + 2 * index].ref, offset: 3 })),
    );
  }
  fact("Enter in an atom-free list item with a nested list in 5,000 root blocks", () => {
    const first = 2_475;
    return measure(
      () => {
        const roots = flat();
        for (let index = first; index < first + warmups + samples; index++) {
          roots[index] = xml("bulletList", xml("listItem", paragraph("aab"), xml("bulletList", listItem("tail"))));
        }
        return roots;
      },
      (roots, index) => {
        const list = roots[first + index];
        check(list.kind === "block", "Expected a list in the Enter workload");
        const [item] = list.children;
        check(item.kind === "block", "Expected a list item in the Enter workload");
        return { type: "splitBlock", block: item.children[0].ref, offset: 1 };
      },
    );
  });
  fact("keystroke in one 5,000-item list", () =>
    measure(list, ([root]) => {
      check(root.kind === "block", "Expected list");
      const item = root.children[2_500];
      check(item.kind === "block", "Expected list item");
      return { type: "replaceText", range: range(item.children[0].ref, 2), text: "x" };
    }),
  );
  fact("remote transaction touching 500 of 5,000 paragraphs", () =>
    measure(
      flat,
      () => {
        throw new Error("Expected a peer update");
      },
      true,
      true,
    ),
  );
});
