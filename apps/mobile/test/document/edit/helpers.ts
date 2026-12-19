import * as Y from "yjs";
import { expect } from "vitest";
import { DOCUMENT_FIELD } from "../../../src/reuse/document";
import { base64ToBytes } from "../../../src/reuse/surface";
import { DisplayAdapter, normalizeBlock } from "../../../src/document/edit/adapter";
import { createEditingContext } from "../../../src/document/edit/context";
import { DocumentController } from "../../../src/document/edit/controller";
import { documentDescriber } from "../../../src/document/edit/describe";
import { writeContent, type ContentNode } from "../../../src/document/input/prototypeDocument";
import { applyPatch, type Acknowledgment, type Delivery, type Edit, type Patch, type Snapshot } from "../../../src/document/input/protocol";
import webUpdates from "../../../../../packages/document-model/test/fixtures/web-updates.json";
import editorFamilies from "../fixtures/editor-families.json";

export { editorFamilies, webUpdates };

/** Card dates are relative to this moment, so the snapshots do not change with the day they run. */
export const NOW = new Date("2026-03-08T12:00:00Z");
export const describeOptions = { now: () => NOW, locale: "en" as const, dateOrder: "mdy" as const };

export const bytes = (base64: string) => base64ToBytes(base64)!;

/** A document as this device loads it: a fresh client ID, the body type first, then the web's update. */
export function loadDocument(update: Uint8Array, clientID: number) {
  const doc = new Y.Doc();
  doc.clientID = clientID;
  doc.getXmlFragment(DOCUMENT_FIELD);
  Y.applyUpdate(doc, update);
  return doc;
}

/** A document written by the web peer stand-in, loaded by this device as an update. */
export function contentDocument(body: readonly ContentNode[], clientID = 7, peerID = 1) {
  const peer = new Y.Doc();
  peer.clientID = peerID;
  writeContent(peer.getXmlFragment(DOCUMENT_FIELD), body);
  const doc = loadDocument(Y.encodeStateAsUpdate(peer), clientID);
  peer.destroy();
  return doc;
}

/** The display a fresh adapter shows for the document now: what every replica must equal. */
export function freshDisplay(doc: Y.Doc, binding: { project(): Parameters<DisplayAdapter["update"]>[0] }) {
  return new DisplayAdapter(binding.project(), { describe: documentDescriber(doc, describeOptions) }).snapshot().blocks;
}

/**
 * A controller over a document, with a replica of the view that changes only through the patches the controller
 * sends, and the deliveries it sent.
 */
export function editing(doc: Y.Doc, options: { trailingParagraph?: boolean } = {}) {
  const context = createEditingContext(doc.getXmlFragment(DOCUMENT_FIELD), options);
  const deliveries: Delivery[] = [];
  let replica: Snapshot;
  let sequence = 0;
  const take = (patch: Patch | undefined) => {
    if (patch) replica = applyPatch(replica, patch);
  };
  const controller = new DocumentController(context, {
    describe: documentDescriber(doc, describeOptions),
    schedule: () => () => {},
    send(delivery) {
      deliveries.push(delivery);
      if (delivery.type === "remote") take(delivery.patch);
      else if (delivery.type === "snapshot") replica = delivery.snapshot;
      else if (delivery.type === "acks") {
        for (const ack of delivery.acks) if (ack.status === "applied") take(ack.patch);
      }
    },
  });
  replica = controller.snapshot();
  const session = {
    doc,
    context,
    controller,
    deliveries,
    get replica() {
      return replica;
    },
    /** One edit as its own batch against the replica's revision. */
    edit(edit: Edit): Acknowledgment {
      return session.batch([edit])[0];
    },
    batch(edits: readonly Edit[], revision = replica.revision): Acknowledgment[] {
      return controller.applyBatch({ revision, edits: edits.map((edit) => ({ sequence: ++sequence, edit })) });
    },
    /** The replica equals a fresh flattening of the model, at the controller's revision. Runs compare merged. */
    verify() {
      expect(replica.revision).toBe(controller.revision);
      expect(replica.blocks.map(normalizeBlock)).toEqual(freshDisplay(doc, context.binding).map(normalizeBlock));
    },
    /** A display ref by position. */
    ref(index: number) {
      const block = replica.blocks.at(index);
      if (!block) throw new Error(`No display block at ${index}`);
      return block.ref;
    },
    text(index: number) {
      return replica.blocks
        .at(index)!
        .runs.map((run) => run.text)
        .join("");
    },
    /** A display block in canonical form. */
    block(index: number) {
      return normalizeBlock(replica.blocks.at(index)!);
    },
    texts() {
      return replica.blocks.map((block) =>
        block.kind === "card" ? `[${block.label}]` : block.kind === "divider" ? "---" : block.runs.map((run) => run.text).join(""),
      );
    },
    destroy() {
      controller.destroy();
      context.destroy();
    },
  };
  return session;
}

export const point = (block: string, offset: number) => ({ block, offset });
export const range = (block: string, from: number, to = from, end = block) => ({ from: point(block, from), to: point(end, to) });
