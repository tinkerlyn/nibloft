import { createHash } from "node:crypto";
import { applyUpdate, Doc, encodeStateAsUpdate, encodeStateVector } from "yjs";
import { apiError } from "../../../src/connection/errors";
import { uuidTime } from "../../../src/document/edit/send";
import { hiddenContent, type HiddenReason } from "../../../src/document/edit/strict";
import { generation as firstGeneration } from "../../downloads/fixtures";

const DAY = 86_400_000;
export const refuse = (status: number, error: string, retryAfterMs?: number) => apiError(status, { error }, retryAfterMs);

export type Access = "hidden" | "locked" | "forbidden";

/**
 * The Document update route's rules, in the server's order (apps/server/src/mobile/documents/store.ts): the
 * generation, the page's access and the size limits, then per update the 30-day expiry, the receipt (the same ID
 * with other bytes is refused, a replay is skipped) and the clock skew for fresh IDs; then one atomic apply that
 * refuses missing dependencies. Receipts bind the device session, restore generation, page, ID and bytes. A fresh ID
 * for bytes the body already holds is recorded as a new receipt without changing the body, as on the server.
 *
 * A strict request (the server's README, "Strict updates") is refused as `invalid_input` by a server without strict
 * updates (`strictUpdates`), and otherwise checked after the apply, before anything is committed. The check is the
 * iPad's own copy of the server's (strict.ts, `hiddenContent`): these tests drive the sender's state machine, and the
 * real-server tests compare that copy with the server.
 */
export class FakeServer {
  docs = new Map<string, Doc>();
  /** Keyed by device session, restore generation, page and ID. */
  receipts = new Map<string, string>();
  /** Every fresh ID the server accepted, with its session, generation, page and bytes, in order. */
  accepted: { session: string; generation: string; pageId: string; id: string; update: string }[] = [];
  generation = firstGeneration;
  /** The device session the iPad's requests are signed in with. */
  session = "session";
  /** Pages the account cannot write to now; others are writable. */
  access = new Map<string, Access>();
  /** Updates the server cannot decode or apply, refused with `invalid_document_update`. */
  invalid: (bytes: Buffer) => boolean = () => false;
  /** Whether the server takes `strict`, as its discovery advertises. */
  strictUpdates = true;
  /** The strict check itself fails: the server answers `invalid_document_update`, as for bytes it cannot apply. */
  strictFails = false;
  /** Every strict request that reached the check, with its verdict. */
  strictChecks: { pageId: string; ids: string[]; refused?: { id: string; reason: HiddenReason } }[] = [];
  /** The Document clock: each change to a body moves its page's head to the next position. */
  private clockValue = 0n;
  private heads = new Map<string, bigint>();

  constructor(private clock: () => number) {}

  doc(pageId: string) {
    let doc = this.docs.get(pageId);
    if (!doc) {
      doc = new Doc();
      this.docs.set(pageId, doc);
    }
    return doc;
  }

  handle(pageId: string, incarnation: string, updates: readonly { id: string; update: string }[], strict = false) {
    // The envelope is checked before anything else: an older server does not know the field.
    if (strict && !this.strictUpdates) throw refuse(400, "invalid_input");
    if (incarnation !== this.generation) throw refuse(409, "mobile_generation_changed");
    const access = this.access.get(pageId);
    if (access === "hidden") throw refuse(404, "not_found");
    if (access === "locked") throw refuse(423, "locked");
    if (access === "forbidden") throw refuse(403, "forbidden");
    let total = 0;
    for (const { update } of updates) {
      const bytes = Buffer.from(update, "base64url");
      total += bytes.length;
      if (bytes.length > 128 * 1024 || total > 256 * 1024) throw refuse(413, "payload_too_large");
      if (this.invalid(bytes)) throw refuse(400, "invalid_document_update");
    }
    const now = this.clock();
    const fresh: { id: string; update: string }[] = [];
    for (const row of updates) {
      const issued = uuidTime(row.id);
      if (issued <= now - 30 * DAY) throw refuse(409, "document_update_expired");
      const seen = this.receipt(pageId, row.id) ?? fresh.find(({ id }) => id === row.id)?.update;
      if (seen !== undefined && seen !== row.update) throw refuse(409, "document_update_id_reused");
      if (seen !== undefined) continue;
      if (issued > now + 5 * 60_000) throw refuse(409, "document_clock_skew");
      fresh.push(row);
    }
    if (!fresh.length) return;
    const doc = new Doc();
    try {
      applyUpdate(doc, encodeStateAsUpdate(this.doc(pageId)));
      // In input order, each update checked once applied, as the server does (`applyDocumentUpdates` in store.ts): an
      // update that needs one later in the batch is refused.
      for (const { update } of fresh) {
        applyUpdate(doc, Buffer.from(update, "base64url"));
        if (doc.store.pendingStructs || doc.store.pendingDs) throw refuse(409, "document_dependencies_missing");
      }
      if (strict) {
        if (this.strictFails) throw refuse(400, "invalid_document_update");
        const { refusal } = hiddenContent(
          encodeStateAsUpdate(this.doc(pageId)),
          fresh.map(({ update }) => Buffer.from(update, "base64url")),
        );
        const refused = refusal && { id: fresh[refusal.index]!.id, reason: refusal.reason };
        this.strictChecks.push({ pageId, ids: fresh.map(({ id }) => id), refused });
        if (refused) throw apiError(409, { error: "document_update_hides_content", ...refused });
      }
    } catch (error) {
      doc.destroy();
      throw error;
    }
    for (const row of fresh) {
      this.receipts.set(this.key(pageId, row.id), row.update);
      this.accepted.push({ session: this.session, generation: this.generation, pageId, ...row });
    }
    this.doc(pageId).destroy();
    this.docs.set(pageId, doc);
    this.advance(pageId);
  }

  private advance(pageId: string) {
    this.heads.set(pageId, ++this.clockValue);
  }

  /** The page's head on the Document clock, as a decimal string; 0 before its first change. */
  sequence(pageId: string) {
    return String(this.heads.get(pageId) ?? 0n);
  }

  /** The changes route: pages whose head moved from the position given, and pages this account cannot read. */
  changes(incarnation: string, documents: readonly { id: string; sequence: string }[]) {
    if (incarnation !== this.generation) throw refuse(409, "mobile_generation_changed");
    const changed: { id: string; sequence: string }[] = [];
    const unavailable: string[] = [];
    for (const { id, sequence } of documents) {
      if (this.access.get(id) === "hidden") unavailable.push(id);
      else if (this.sequence(id) !== sequence) changed.push({ id, sequence: this.sequence(id) });
    }
    return { incarnation, changed, unavailable };
  }

  /** The snapshot route: the difference from `stateVector`, or the full state, with the page's head and revision. */
  snapshotAt(pageId: string, incarnation: string, stateVector?: Uint8Array) {
    if (incarnation !== this.generation) throw refuse(409, "mobile_generation_changed");
    if (this.access.get(pageId) === "hidden") throw refuse(404, "not_found");
    const doc = this.doc(pageId);
    const full = encodeStateAsUpdate(doc);
    const update = stateVector ? encodeStateAsUpdate(doc, stateVector) : full;
    const vector = encodeStateVector(doc);
    if (update.length + vector.length > this.replyLimit) throw refuse(413, "document_too_large");
    return {
      id: pageId,
      incarnation,
      revision: createHash("sha256").update(full).digest("hex"),
      sequence: this.sequence(pageId),
      stateVector: vector,
      update,
    };
  }

  /** Replies allow 4 MiB of decoded update and state-vector bytes. */
  replyLimit = 4 * 1024 * 1024;

  private key(pageId: string, id: string) {
    return `${this.session}:${this.generation}:${pageId}:${id}`;
  }

  /** The bytes the current generation's receipt for this ID binds, if it holds one. */
  receipt(pageId: string, id: string) {
    return this.receipts.get(this.key(pageId, id));
  }

  /** Records a receipt that binds this ID to other bytes, as a UUID collision would. */
  plant(pageId: string, id: string, update: string) {
    this.receipts.set(this.key(pageId, id), update);
  }

  /**
   * A restore from a backup: a new generation with no receipts. Pages in `backup` go back to the state it holds; the
   * others keep their bodies.
   */
  restoreGeneration(generation: string, backup: ReadonlyMap<string, Uint8Array> = new Map()) {
    this.generation = generation;
    for (const [pageId, state] of backup) this.restore(pageId, state);
  }

  /** Applies a web client's update directly, as a browser save does. */
  web(pageId: string, update: Uint8Array) {
    applyUpdate(this.doc(pageId), update, "web");
    this.advance(pageId);
  }

  /** Puts the body back to an earlier state, as a server that stopped before saving browser typing does. */
  restore(pageId: string, state: Uint8Array) {
    const doc = new Doc();
    applyUpdate(doc, state);
    this.doc(pageId).destroy();
    this.docs.set(pageId, doc);
    this.advance(pageId);
  }

  snapshot(pageId: string) {
    const doc = this.doc(pageId);
    return { update: encodeStateAsUpdate(doc), stateVector: encodeStateVector(doc) };
  }

  text(pageId: string) {
    return this.doc(pageId).getXmlFragment("default").toString();
  }

  /** How many fresh IDs carried these bytes. */
  acceptedTimes(update: Uint8Array) {
    const bytes = Buffer.from(update).toString("base64url");
    return this.accepted.filter((row) => row.update === bytes).length;
  }

  destroy() {
    for (const doc of this.docs.values()) doc.destroy();
  }
}
