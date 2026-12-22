import { expect } from "vitest";
import * as Y from "yjs";
import { bindDocument, MoveTracker, type DocumentBinding, type EditIntent, type RepairOptions } from "../src/index";

/**
 * Moves and their repair with plain Yjs replicas: an iPad (the model and a `MoveTracker` on a document that keeps
 * deleted content), the browser (direct Yjs writes as y-tiptap makes them) and the server (a document that collects
 * garbage, as the server's does).
 */

export const field = "default";
export const apply = (model: DocumentBinding, intent: EditIntent) => model.apply(intent, model.project().revision);

export function base(...paragraphs: (string | string[])[]) {
  const doc = new Y.Doc();
  doc.clientID = 1;
  doc.getXmlFragment(field).insert(
    0,
    paragraphs.map((texts) => {
      const paragraph = new Y.XmlElement("paragraph");
      paragraph.insert(
        0,
        (Array.isArray(texts) ? texts : [texts]).map((value) => {
          const text = new Y.XmlText();
          text.insert(0, value);
          return text;
        }),
      );
      return paragraph;
    }),
  );
  return Y.encodeStateAsUpdate(doc);
}

export const textOf = (node: Y.XmlElement) =>
  node
    .toArray()
    .map((child) =>
      child instanceof Y.XmlText
        ? child
            .toDelta()
            .map((op: { insert: unknown }) => (typeof op.insert === "string" ? op.insert : ""))
            .join("")
        : "",
    )
    .join("");
export const blocks = (doc: Y.Doc) =>
  doc
    .getXmlFragment(field)
    .toArray()
    .map((node) => textOf(node as Y.XmlElement));
export const count = (doc: Y.Doc, token: string) => blocks(doc).join("\n").split(token).length - 1;

export function replica(update: Uint8Array, gc = true) {
  const doc = new Y.Doc({ gc });
  doc.getXmlFragment(field);
  Y.applyUpdate(doc, update);
  return doc;
}

/** An iPad: a document that keeps deleted content, its model, its tracker and the updates it wrote. */
export function ipad(update: Uint8Array, own: number[] = []) {
  const doc = replica(update, false);
  const tracker = new MoveTracker(doc, { own });
  const model = bindDocument(doc.getXmlFragment(field));
  const written: Uint8Array[] = [];
  doc.on("update", (bytes: Uint8Array, _origin: unknown, _doc: Y.Doc, transaction: Y.Transaction) => {
    if (transaction.local) written.push(bytes);
  });
  return { doc, tracker, model, written };
}

/** What `to` lacks of `from`, applied. */
export const send = (from: Y.Doc, to: Y.Doc) => Y.applyUpdate(to, Y.encodeStateAsUpdate(from, Y.encodeStateVector(to)));
/**
 * The iPad reads the server and repairs against what it read; the tracker learns what the server holds first. Plain
 * sends unless `options` asks for what strict sends allow (`RepairOptions`).
 */
export function pull(device: ReturnType<typeof ipad>, server: Y.Doc, options: RepairOptions = {}) {
  device.tracker.serverHolds(Y.snapshot(server).sv);
  send(server, device.doc);
  return device.tracker.repair(Y.snapshot(server), options);
}
/** What a page whose sends are strict asks of a repair: typing follows the text another device's Enter moved. */
export const strict: RepairOptions = { follow: true };
export const ref = (device: ReturnType<typeof ipad>, index: number) => device.model.project().blocks[index]!.ref;
export const typeAt = (doc: Y.Doc, block: number, offset: number, text: string, node = 0) =>
  ((doc.getXmlFragment(field).get(block) as Y.XmlElement).get(node) as Y.XmlText).insert(offset, text);
export const endOf = (doc: Y.Doc, block: number, node = 0) => ((doc.getXmlFragment(field).get(block) as Y.XmlElement).get(node) as Y.XmlText).length;

export function agree(...docs: Y.Doc[]) {
  const [first, ...rest] = docs.map(blocks);
  for (const other of rest) expect(other).toEqual(first);
  return first;
}
