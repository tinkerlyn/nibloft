import * as Y from "yjs";
import { DOCUMENT_FIELD, writtenBy, type UnitRange, type Written } from "../../../src/reuse/document";
import { createEditingContext } from "../../../src/document/edit/context";
import { DocumentController } from "../../../src/document/edit/controller";
import { documentDescriber } from "../../../src/document/edit/describe";
import { emptyRecord, recordOf, TypedHere, UNKNOWN, type RowRecord } from "../../../src/document/edit/record";
import { applyPatch, hardBreak, type Edit, type Snapshot } from "../../../src/document/input/protocol";
import { describeOptions } from "./helpers";

/** What one attempt left behind: its updates, the text the person typed in it, and its record. */
export type Attempt = { edits: Edit[]; updates: Uint8Array[]; typed: string; record: RowRecord };

/**
 * An editor whose attempts are recorded beside it, as the write point will do it: the document's own transactions tell
 * what they wrote, the context which of them it kept, and the controller where an attempt ends and what was typed in it.
 */
export function recordingEditor(doc: Y.Doc, attempted: (attempt: Attempt) => void) {
  const context = createEditingContext(doc.getXmlFragment(DOCUMENT_FIELD), { tracking: { user: { id: "u", name: "iPad" }, now: () => 1_000_000 } });
  const here = new TypedHere();
  type Entry = { written: Written | undefined; update?: Uint8Array };
  let entries: Entry[] = [];
  let released = new Set<Uint8Array>();
  let batch: { sequence: number; edit: Edit }[] = [];
  const listen = () => {
    const { doc: current, fragment } = context;
    // Yjs starts a new undo step after 500 ms of its own clock, which no fake time moves: `pause` does it here instead.
    context.undoManager.captureTimeout = Number.POSITIVE_INFINITY;
    const told = new WeakMap<Y.Transaction, Entry>();
    current.on("afterTransaction", (transaction: Y.Transaction) => {
      const entry: Entry = { written: writtenBy(fragment, transaction) };
      told.set(transaction, entry);
      entries.push(entry);
    });
    current.on("update", (update: Uint8Array, _origin: unknown, _doc: Y.Doc, transaction: Y.Transaction) => {
      told.get(transaction)!.update = update;
    });
  };
  listen();
  context.onReplace(listen);
  context.onUpdate((update) => void released.add(update));
  /** What was written since the last call. A step the context took back released nothing, and wrote nothing. */
  const take = () => {
    const kept = entries.filter(({ update }) => !update || released.has(update));
    const taken = { writes: kept.map(({ written }) => written), updates: kept.flatMap(({ update }) => (update ? [update] : [])) };
    entries = [];
    released = new Set();
    return taken;
  };
  let replica!: Snapshot;
  let sequence = 0;
  const controller = new DocumentController(context, {
    describe: documentDescriber(() => context.doc, describeOptions),
    schedule: () => () => {},
    send(delivery) {
      if (delivery.type === "remote") replica = applyPatch(replica, delivery.patch);
      else if (delivery.type === "snapshot") replica = delivery.snapshot;
      else if (delivery.type === "acks") for (const ack of delivery.acks) if (ack.status === "applied" && ack.patch) replica = applyPatch(replica, ack.patch);
    },
    attempted(sequences, accepted, put) {
      const edits = batch.filter((member) => sequences.includes(member.sequence)).map(({ edit }) => edit);
      const typed = accepted ? (put ?? edits.map((edit) => ("text" in edit ? edit.text : edit.type === "split" ? "\n" : "")).join("")) : "";
      const { writes, updates } = take();
      // An attempt that wrote nothing makes no row.
      if (updates.length) attempted({ edits, updates, typed, record: recordOf(context.doc, writes, typed, "edit", here) });
    },
  });
  replica = controller.snapshot();
  return {
    context,
    get replica() {
      return replica;
    },
    /** One batch of the input view; `took`: the updates it wrote outside an attempt (the document's own upkeep). */
    batch(...edits: Edit[]) {
      batch = edits.map((edit) => ({ sequence: ++sequence, edit }));
      return { acks: controller.applyBatch({ revision: replica.revision, edits: batch }), took: take().updates };
    },
    /** The person waits: what they do next is another undo step. */
    pause: () => context.undoManager.stopCapturing(),
    destroy() {
      controller.destroy();
      context.destroy();
    },
  };
}

/** The record of a row that a test wrote with no edit to tell what it is: its typed text is unknown. */
export const untold = (typed = ""): RowRecord => ({
  ...emptyRecord(),
  complete: false,
  typed: typed ? [{ client: 0, clock: UNKNOWN, len: typed.length }] : [],
});

/** The record of a row that a test wrote with Yjs alone: the typed text is where `update` inserts it, in one piece. */
export function typedIn(update: Uint8Array, typed: string): RowRecord {
  for (const struct of Y.decodeUpdate(update).structs) {
    if (!(struct instanceof Y.Item) || !(struct.content instanceof Y.ContentString) || !struct.content.str.includes(typed)) continue;
    const clock = struct.id.clock + struct.content.str.indexOf(typed);
    return { ...emptyRecord(), typed: typed ? [{ client: struct.id.client, clock, len: typed.length }] : [] };
  }
  return untold(typed);
}

export const idOf = (client: number, clock: number) => `${client}:${clock}`;
/** The unit of each place in a range; a range that names none repeats its mark (`NO_UNIT`, `UNKNOWN`). */
export const idsOf = ({ client, clock, len }: UnitRange) => Array.from({ length: len }, (_, offset) => idOf(client, clock < 0 ? clock : clock + offset));

/** What an item shows at each of its places: characters, a hard break as the display protocol writes it, another node's name. */
export function shownBy({ content }: Y.Item): string[] {
  if (content instanceof Y.ContentString) return content.str.split("");
  if (!(content instanceof Y.ContentType && content.type instanceof Y.XmlElement)) return [];
  return [content.type.nodeName === "hardBreak" ? hardBreak : `<${content.type.nodeName}>`];
}

/** Every unit of a document in document order, with what it shows. `all`: the deleted ones too. */
export function unitsOf(doc: Y.Doc, all = false): Map<string, string> {
  const found = new Map<string, string>();
  const visit = (type: { _start: Y.Item | null }) => {
    for (let item = type._start; item; item = item.right) {
      if (item.deleted && !all) continue;
      const node = item.content instanceof Y.ContentType ? item.content.type : undefined;
      const inline =
        node instanceof Y.XmlElement && !node.length && item.parent instanceof Y.XmlElement && ["paragraph", "heading"].includes(item.parent.nodeName);
      if (node && !inline) visit(node);
      else for (const [offset, character] of shownBy(item).entries()) found.set(idOf(item.id.client, item.id.clock + offset), character);
    }
  };
  visit(doc.getXmlFragment(DOCUMENT_FIELD));
  return found;
}
