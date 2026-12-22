import { createHash } from "node:crypto";
import { MOBILE_DOCUMENT_VECTOR_LIMIT, t } from "@nibloft/shared";
import * as Y from "yjs";
import { CONTENT_FIELD, encodeContent } from "../../collab.js";
import { HttpError } from "../../http.js";

export const MAX_DOCUMENT_STATE = 16 * 1024 * 1024;
const MAX_DOCUMENT_DEPTH = 256;

export const revisionOf = (state: Uint8Array) => createHash("sha256").update(state).digest("hex");
export const tooLarge = () => new HttpError(413, "document_too_large", t("error.documentTooLarge"));
export const invalidUpdate = () => new HttpError(400, "invalid_document_update", t("error.invalidDocumentUpdate"));

export function decodeBase64(value: string, limit: number) {
  if (value.length > Math.ceil((limit * 4) / 3)) throw new HttpError(413, "payload_too_large", t("error.requestTooLarge"));
  const bytes = Buffer.from(value, "base64url");
  if (bytes.toString("base64url") !== value) throw new HttpError(400, "invalid_input", t("error.invalidInput"));
  return bytes;
}

export function decodeVector(input: string) {
  const vector = decodeBase64(input, MOBILE_DOCUMENT_VECTOR_LIMIT);
  try {
    if (Buffer.from(Y.encodeStateVector(Y.decodeStateVector(vector))).equals(vector)) return vector;
  } catch {
    // The Yjs decoder throws for a truncated vector.
  }
  throw new HttpError(400, "invalid_input", t("error.invalidInput"));
}

/**
 * Parsing an update normally ignores its trailing bytes. Consume the entire wire value. With `infos`, also records each
 * struct's info byte in order (GC and skip structs included), which the decoded structs do not keep.
 */
export function assertUpdateEncoding(update: Uint8Array, infos?: number[]) {
  let end: ConstructorParameters<typeof Y.UpdateDecoderV1>[0] | undefined;
  let decoded: ReturnType<typeof Y.decodeUpdate>;
  try {
    decoded = Y.decodeUpdateV2(
      update,
      class extends Y.UpdateDecoderV1 {
        constructor(decoder: ConstructorParameters<typeof Y.UpdateDecoderV1>[0]) {
          super(decoder);
          end = this.restDecoder;
        }
        override readInfo() {
          const info = super.readInfo();
          infos?.push(info);
          return info;
        }
      },
    );
  } catch {
    throw invalidUpdate();
  }
  if (end?.pos !== update.length) throw invalidUpdate();
  return decoded;
}

type DeleteSet = ReturnType<typeof Y.createDeleteSet>;
type Range = { client: number; clock: number; len: number };
export type HiddenReason = "arrives_deleted" | "deletes_unnamed";

/**
 * Item info: the low five bits are the content type; bit 6 marks a map entry (`Item.write`), but Yjs reads it only for
 * an item without an origin. One with an origin takes its key from its neighbour when it integrates.
 */
const CONTENT_BITS = 0b1_1111;
const MAP_ENTRY = 0b10_0000;
/** Text, an embed or a node: `ContentString`, `ContentEmbed`, `ContentType`. Marks, attributes and deleted placeholders are not content. */
const CONTENT = new Set([4, 5, 7]);
const isContent = (struct: Y.Item | Y.GC): struct is Y.Item => struct instanceof Y.Item && struct.parentSub === null && CONTENT.has(struct.content.getRef());

/** Read-only walk over a client's structs covering [from, to), clipped to each struct. */
function walk(doc: Y.Doc, client: number, from: number, to: number, visit: (struct: Y.Item | Y.GC, start: number, end: number) => void) {
  const structs = doc.store.clients.get(client);
  if (!structs) return;
  for (let i = Y.findIndexSS(structs, from); i < structs.length; i++) {
    const struct = structs[i]!;
    if (struct.id.clock >= to) break;
    visit(struct, Math.max(from, struct.id.clock), Math.min(to, struct.id.clock + struct.length));
  }
}

/** Whether a merged delete set lists every clock of the range. */
function names(ds: DeleteSet, { client, clock, len }: Range) {
  const ranges = ds.clients.get(client) ?? [];
  let low = 0;
  let high = ranges.length - 1;
  while (low <= high) {
    const middle = (low + high) >> 1;
    const range = ranges[middle]!;
    if (range.clock + range.len <= clock) low = middle + 1;
    else if (range.clock > clock) high = middle - 1;
    else return range.clock + range.len >= clock + len;
  }
  return false;
}

/**
 * Strict updates (README, "Strict updates"): collects, per fresh update staged on `doc`, the content units it deletes
 * that existed before its transaction and the content units it inserts that are deleted when its transaction ends.
 * `refusal` names the first update whose units the batch's delete sets do not all name. The caller turns any throw
 * from here into a refusal of the update (store.ts), never a server error.
 */
export function watchHiddenContent(doc: Y.Doc) {
  const named: DeleteSet[] = [];
  const found: { id: string; deletes: Range[]; arrives: Range[] }[] = [];
  let current: (typeof found)[number] | undefined;
  let failed = false;
  // Emitted once the transaction's delete set is complete and before the collection replaces deleted items, so their
  // content and parent are still readable. Only the update's own transaction counts: Yjs's formatting cleanup runs in
  // later local transactions and deletes only marks. A failure is kept for refusal() rather than thrown into Yjs.
  const observe = (transaction: Y.Transaction) => {
    if (!current || transaction.local) return;
    try {
      for (const [client, items] of transaction.deleteSet.clients) {
        const before = transaction.beforeState.get(client) ?? 0;
        for (const { clock, len } of items) {
          const end = Math.min(clock + len, before);
          if (clock < end)
            walk(doc, client, clock, end, (struct, start, stop) => {
              if (isContent(struct)) current!.deletes.push({ client, clock: start, len: stop - start });
            });
        }
      }
    } catch {
      failed = true;
    }
  };
  doc.on("beforeObserverCalls", observe);
  return {
    /** Call before applying a fresh update; `infos` come from `assertUpdateEncoding`. */
    watch(id: string, decoded: ReturnType<typeof Y.decodeUpdate>, infos: number[]) {
      named.push(decoded.ds);
      const before = new Map<number, number>();
      // Yjs integrates only the last group of structs an update lists for a client; a group starts where the client
      // changes or its clocks stop following on.
      const lastGroup = new Map<number, number>();
      decoded.structs.forEach(({ id: { client, clock } }, index) => {
        const previous = decoded.structs[index - 1];
        if (previous?.id.client !== client || previous.id.clock + previous.length !== clock) lastGroup.set(client, index);
        if (!before.has(client)) before.set(client, Y.getState(doc.store, client));
      });
      const entry = { id, deletes: [] as Range[], arrives: [] as Range[] };
      found.push(entry);
      current = entry;
      return {
        stop: () => (current = undefined),
        /**
         * After the update integrated. An item whose neighbour or parent the server collected integrates as a GC struct
         * and enters no delete set, so its content type comes from the update's own structs. Whether it is a map entry
         * comes from the stored item when it integrated as one, and from bit 6 only for an item without an origin,
         * where Yjs reads it too; an item with an origin that landed as a GC struct counts as content.
         */
        arrived() {
          decoded.structs.forEach((struct, index) => {
            const info = infos[index]!;
            if (!(struct instanceof Y.Item) || !CONTENT.has(info & CONTENT_BITS)) return;
            const { client, clock } = struct.id;
            if (index < lastGroup.get(client)!) return;
            if (struct.origin === null && struct.rightOrigin === null && info & MAP_ENTRY) return;
            const from = Math.max(clock, before.get(client)!);
            const to = Math.min(clock + struct.length, Y.getState(doc.store, client));
            if (from < to)
              walk(doc, client, from, to, (stored, start, stop) => {
                if (stored.deleted && !(stored instanceof Y.Item && stored.parentSub !== null)) entry.arrives.push({ client, clock: start, len: stop - start });
              });
          });
        },
      };
    },
    /** The first update, in input order, with a unit the batch does not name; deleting comes first within one update. */
    refusal(): { id: string; reason: HiddenReason } | undefined {
      if (failed) throw new Error("The strict check failed while an update was applied");
      const all = Y.mergeDeleteSets(named);
      for (const { id, deletes, arrives } of found) {
        if (deletes.some((range) => !names(all, range))) return { id, reason: "deletes_unnamed" };
        if (arrives.some((range) => !names(all, range))) return { id, reason: "arrives_deleted" };
      }
      return undefined;
    },
  };
}

export const hidesContent = (refusal: { id: string; reason: HiddenReason }) =>
  new HttpError(409, "document_update_hides_content", t("error.documentUpdateHidesContent"), refusal);

export function assertIntegratedUpdate(doc: Y.Doc) {
  if (doc.store.pendingStructs || doc.store.pendingDs) throw new HttpError(409, "document_dependencies_missing", t("error.documentDependenciesMissing"));
}

export function projectUpdate(doc: Y.Doc) {
  try {
    const fragment = doc.getXmlFragment(CONTENT_FIELD);
    // A named Y.Map can use the same root name, but it does not represent a Document body.
    for (const item of fragment._map.values()) if (!item.deleted) throw invalidUpdate();
    function inspect(parent: Y.XmlFragment | Y.XmlElement, depth: number) {
      if (depth > MAX_DOCUMENT_DEPTH) throw invalidUpdate();
      for (const child of parent.toArray()) {
        if (child instanceof Y.XmlElement || child instanceof Y.XmlFragment) inspect(child, depth + 1);
        else if (!(child instanceof Y.XmlText) || child.toDelta().some(({ insert }: { insert: unknown }) => typeof insert !== "string")) throw invalidUpdate();
      }
    }
    inspect(fragment, 0);
    const encoded = encodeContent(doc);
    JSON.stringify(encoded.json);
    if (encoded.state.length > MAX_DOCUMENT_STATE) throw tooLarge();
    return encoded;
  } catch (error) {
    if (error instanceof HttpError) throw error;
    throw invalidUpdate();
  }
}
