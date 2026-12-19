import * as Y from "yjs";
import { bindDocument, DOCUMENT_FIELD } from "../../src/reuse/document";
import { bytesToBase64 } from "../../src/reuse/surface";
import { createEditingContext } from "../../src/document/edit/context";
import { DocumentController } from "../../src/document/edit/controller";
import { longDocument, longDocumentMiddle } from "../../src/document/input/longDocument";
import { writeContent } from "../../src/document/input/prototypeDocument";
import type { Acknowledgment, Edit } from "../../src/document/input/protocol";
import { check } from "./documentFixtures";
import { defineCorpus } from "./suite";

const warmups = 15;
const samples = 60;

function find(parent: Y.XmlFragment | Y.XmlElement, name: string): Y.XmlElement | undefined {
  for (const child of parent.toArray()) {
    if (!(child instanceof Y.XmlElement)) continue;
    if (child.getAttribute("blockId") === name) return child;
    const inner = find(child, name);
    if (inner) return inner;
  }
}

const refOf = (element: Y.XmlElement) => bytesToBase64(Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(element, element.length)));

function stats(elapsed: number[]) {
  const sorted = [...elapsed].sort((a, b) => a - b);
  const percentile = (fraction: number) => sorted[Math.ceil(sorted.length * fraction) - 1];
  return { samples: sorted.length, p50Ms: Math.round(percentile(0.5) * 1000) / 1000, p95Ms: Math.round(percentile(0.95) * 1000) / 1000 };
}

/**
 * The controller in the middle of a 5,000-item list, as the prototype's long Document: the time from a batch arriving
 * to its acknowledgments being sent, and from a collaborator's update arriving to its patch being sent.
 */
function measure(keys: number, remote = false) {
  const peer = new Y.Doc();
  peer.clientID = 31;
  writeContent(peer.getXmlFragment(DOCUMENT_FIELD), longDocument());
  const doc = new Y.Doc();
  doc.clientID = 32;
  const fragment = doc.getXmlFragment(DOCUMENT_FIELD);
  Y.applyUpdate(doc, Y.encodeStateAsUpdate(peer));
  const context = createEditingContext(fragment);
  let sent = 0;
  const controller = new DocumentController(context, { send: () => sent++, schedule: () => () => {} });
  const peerBinding = remote ? bindDocument(peer.getXmlFragment(DOCUMENT_FIELD)) : undefined;
  try {
    const element = find(fragment, longDocumentMiddle);
    check(element, "The long Document has no middle item");
    const ref = refOf(element);
    const blocks = controller.blocks().length;
    let offset = (
      controller
        .entry(ref)!
        .block.runs.map((run) => run.text)
        .join("") as string
    ).length;
    const elapsed: number[] = [];
    for (let index = 0; index < warmups + samples; index++) {
      if (peerBinding) {
        const update = (() => {
          const updates: Uint8Array[] = [];
          const collect = (bytes: Uint8Array) => updates.push(bytes);
          peer.on("update", collect);
          const result = peerBinding.apply(
            { type: "replaceText", range: { from: { block: ref, offset: 0 }, to: { block: ref, offset: 0 } }, text: "r" },
            peerBinding.project().revision,
          );
          peer.off("update", collect);
          check(result.ok, "The peer refused its edit");
          return updates[0];
        })();
        const before = sent;
        const start = performance.now();
        Y.applyUpdate(doc, update, "remote");
        const ms = performance.now() - start;
        check(sent > before, "The remote edit sent no patch");
        if (index >= warmups) elapsed.push(ms);
        continue;
      }
      const edits: { sequence: number; edit: Edit }[] = Array.from({ length: keys }, (_, key) => ({
        sequence: index * keys + key,
        edit: { type: "insert", at: { block: ref, offset: offset + key }, text: "x" },
      }));
      const start = performance.now();
      const acks: Acknowledgment[] = controller.applyBatch({ revision: controller.revision, edits });
      const ms = performance.now() - start;
      check(
        acks.every((ack) => ack.status === "applied"),
        "The benchmark batch was refused",
      );
      offset += keys;
      if (index >= warmups) elapsed.push(ms);
    }
    return { blocks, keysPerBatch: remote ? 0 : keys, warmups, ...stats(elapsed) };
  } finally {
    peerBinding?.destroy();
    controller.destroy();
    context.destroy();
    doc.destroy();
    peer.destroy();
  }
}

export const documentEditorBenchmarkCases = defineCorpus("Document editor performance", (_, fact) => {
  fact("controller keystroke in the middle of a 5,000-item list", () => measure(1));
  fact("controller nine-key batch in the middle of a 5,000-item list", () => measure(9));
  fact("controller remote keystroke in the middle of a 5,000-item list", () => measure(1, true));
});
