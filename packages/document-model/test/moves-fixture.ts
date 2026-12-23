import { expect } from "vitest";
import * as Y from "yjs";
import { bindDocument, MoveTracker, type DocumentBinding, type EditIntent } from "../src/index";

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
/** The iPad reads the server and repairs against what it read; the tracker learns what the server holds first. */
export function pull(device: ReturnType<typeof ipad>, server: Y.Doc) {
  device.tracker.serverHolds(Y.snapshot(server).sv);
  send(server, device.doc);
  return device.tracker.repair(Y.snapshot(server));
}
export const ref = (device: ReturnType<typeof ipad>, index: number) => device.model.project().blocks[index]!.ref;
export const typeAt = (doc: Y.Doc, block: number, offset: number, text: string, node = 0) =>
  ((doc.getXmlFragment(field).get(block) as Y.XmlElement).get(node) as Y.XmlText).insert(offset, text);
export const endOf = (doc: Y.Doc, block: number, node = 0) => ((doc.getXmlFragment(field).get(block) as Y.XmlElement).get(node) as Y.XmlText).length;

export function agree(...docs: Y.Doc[]) {
  const [first, ...rest] = docs.map(blocks);
  for (const other of rest) expect(other).toEqual(first);
  return first;
}

type RunInNewContext = (code: string, context: object, options: { timeout: number }) => void;
const { getBuiltinModule } = (globalThis as typeof globalThis & { process: { getBuiltinModule: (name: string) => { runInNewContext: RunInNewContext } } })
  .process;
/** Runs `act`, stopped with an error after `ms`: a loop without end would hang the run, as no timeout of a test stops one. */
export const within = (ms: number, act: () => void) => getBuiltinModule("node:vm").runInNewContext("act()", { act }, { timeout: ms });

/** Every UTF-16 code unit there is but `missing`, once each, as one text: the surrogates in pairs, as emoji are, since Yjs keeps no half of one. */
export function everyUnitBut(missing: readonly number[]) {
  const units = Array.from({ length: 0x10000 }, (_, code) => code).filter((code) => (code < 0xd800 || code > 0xdfff) && !missing.includes(code));
  for (let pair = 0; pair < 0x400; pair++) units.push(0xd800 + pair, 0xdc00 + pair);
  expect(new Set(units).size).toBe(0x10000 - missing.length);
  return units.map((code) => String.fromCharCode(code)).join("");
}
