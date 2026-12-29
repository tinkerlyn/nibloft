import {
  MOBILE_COMMAND_FUTURE_MS,
  MOBILE_DOCUMENT_BATCH_LIMIT,
  MOBILE_DOCUMENT_SNAPSHOT_LIMIT,
  MOBILE_DOCUMENT_UPDATE_LIMIT,
  t,
  type MobileDocumentUpdateReceipt,
  type MobileDocumentUpdates,
} from "@nibloft/shared";
import { eq, sql } from "drizzle-orm";
import * as Y from "yjs";
import type { Collab } from "../../collab.js";
import type { DbLike } from "../../db/index.js";
import { pages } from "../../db/schema.js";
import { HttpError } from "../../http.js";
import { assertUnlocked } from "../../locks.js";
import { findMentions } from "../../mentions.js";
import { cleanPageLinks } from "../../page-links.js";
import { assertDocumentBody, unsupportedPageType } from "../../page-types.js";
import { requirePageRole } from "../../permissions.js";
import { canonicalPayloadHash } from "../../page-creation.js";
import { enqueueEffect } from "../commands/effects.js";
import { commandTime, type Actor } from "../commands/revisions.js";
import { advanceCommandRetention } from "../commands/store.js";
import {
  MAX_DOCUMENT_STATE,
  assertIntegratedUpdate,
  assertUpdateEncoding,
  decodeBase64,
  hidesContent,
  invalidUpdate,
  projectUpdate,
  revisionOf,
  tooLarge,
  watchHiddenContent,
} from "./wire.js";

type Receipt = { payloadHash: string; outcome: string };

/** The strict check failing on an update refuses it as one Yjs cannot apply (README, "Strict updates"), never as a server error. */
function checked<T>(step: () => T): T {
  try {
    return step();
  } catch {
    throw invalidUpdate();
  }
}
type Update = { id: string; bytes: Buffer; payloadHash: string };

export function requireDocument(db: DbLike, userId: string, pageId: string, write = false) {
  const { page } = requirePageRole(db, userId, pageId, write ? "editor" : "viewer");
  if (page.kind !== "page" && page.kind !== "row") throw unsupportedPageType(page);
  assertDocumentBody(page);
  if (write) assertUnlocked(page);
}

export function documentSequence(tx: DbLike, pageId: string) {
  return tx.get<{ seq: string }>(sql`SELECT CAST(seq AS TEXT) AS seq FROM mobile_document_heads WHERE page_id = ${pageId}`)?.seq ?? "0";
}

function storedSize(tx: DbLike, pageId: string) {
  return (
    tx
      .select({ size: sql<number | null>`length(${pages.contentState})` })
      .from(pages)
      .where(eq(pages.id, pageId))
      .get()?.size ?? 0
  );
}

/** The bytes of the state a read takes: the open room's, or the stored one's. */
export function documentSize(tx: DbLike, collab: Pick<Collab, "documentRoomState">, pageId: string) {
  return Math.max(collab.documentRoomState(pageId)?.size ?? 0, storedSize(tx, pageId));
}

function storedState(tx: DbLike, pageId: string, size = storedSize(tx, pageId)) {
  if (!size) return null;
  if (size > MAX_DOCUMENT_STATE) throw tooLarge();
  return tx.select({ state: pages.contentState }).from(pages).where(eq(pages.id, pageId)).get()!.state;
}

/** Snapshot or live socket bootstrap. The caller must authorize the Document in this transaction. */
export function readDocumentState(tx: DbLike, collab: Pick<Collab, "documents">, pageId: string, vector?: Uint8Array) {
  const live = collab.documents.get(pageId);
  const doc = live ?? new Y.Doc();
  try {
    if (!live) {
      cleanPageLinks(tx, pageId);
      const state = storedState(tx, pageId);
      if (state) Y.applyUpdate(doc, state);
    }
    const full = Y.encodeStateAsUpdate(doc);
    if (full.length > MAX_DOCUMENT_STATE) throw tooLarge();
    const update = vector ? Y.encodeStateAsUpdate(doc, vector) : full;
    const stateVector = Y.encodeStateVector(doc);
    if (update.length + stateVector.length > MOBILE_DOCUMENT_SNAPSHOT_LIMIT) throw tooLarge();
    return {
      id: pageId,
      revision: revisionOf(full),
      sequence: documentSequence(tx, pageId),
      stateVector: Buffer.from(stateVector).toString("base64url"),
      update: Buffer.from(update).toString("base64url"),
    };
  } finally {
    if (!live) doc.destroy();
  }
}

export function prepareUpdates(pageId: string, input: MobileDocumentUpdates): Update[] {
  let total = 0;
  return input.updates.map(({ id, update }) => {
    const bytes = decodeBase64(update, MOBILE_DOCUMENT_UPDATE_LIMIT);
    total += bytes.length;
    if (total > MOBILE_DOCUMENT_BATCH_LIMIT) throw new HttpError(413, "payload_too_large", t("error.requestTooLarge"));
    return { id, bytes, payloadHash: canonicalPayloadHash(["documents", pageId, update]) };
  });
}

/** Writes only to SQLite and a private Y.Doc. The route publishes to the room after this transaction commits. */
export function applyDocumentUpdates(
  tx: DbLike,
  collab: Collab,
  pageId: string,
  actor: Actor,
  updates: Update[],
  now: number,
  charge: (bytes: number) => void,
  strict = false,
) {
  const cutoff = advanceCommandRetention(tx, now);
  const key = sql`user_id = ${actor.userId} AND session_id = ${actor.sessionId} AND incarnation = ${actor.incarnation}`;
  // Structured commands accept bare UUIDs only. Keep their dependency lookup disjoint from Document receipts.
  const receiptId = (id: string) => `document:${id}`;
  const fresh = new Map<string, Update>();
  const previous = new Map<string, MobileDocumentUpdateReceipt>();
  for (const update of updates) {
    const { id, payloadHash } = update;
    const issuedAt = commandTime(id);
    if (issuedAt <= cutoff) throw new HttpError(409, "document_update_expired", t("error.documentUpdateExpired"), { id });
    const receipt = tx.get<Receipt>(sql`
      SELECT payload_hash AS payloadHash, outcome FROM mobile_command_receipts WHERE ${key} AND command_id = ${receiptId(id)}
    `);
    const seen = receipt ?? fresh.get(id);
    if (seen && seen.payloadHash !== payloadHash) throw new HttpError(409, "document_update_id_reused", t("error.documentUpdateIdReused"), { id });
    if (receipt) previous.set(id, JSON.parse(receipt.outcome) as MobileDocumentUpdateReceipt);
    if (seen) continue;
    if (issuedAt > now + MOBILE_COMMAND_FUTURE_MS) throw new HttpError(409, "document_clock_skew", t("error.documentClockSkew"), { id });
    fresh.set(id, update);
  }
  const outcomes = () => updates.map(({ id }) => previous.get(id)!);
  if (!fresh.size) return { outcomes: outcomes() };

  cleanPageLinks(tx, pageId);
  const live = collab.documentRoomState(pageId);
  const size = storedSize(tx, pageId);
  const inputBytes = [...fresh.values()].reduce((sum, { bytes }) => sum + bytes.length, 0);
  charge(Math.min(MAX_DOCUMENT_STATE, Math.max(live?.size ?? 0, size) + inputBytes));
  const durable = storedState(tx, pageId, size);
  const base = live ? Y.encodeStateAsUpdate(live.room) : durable;
  if (base && base.length > MAX_DOCUMENT_STATE) throw tooLarge();
  const doc = new Y.Doc();
  const hidden = strict ? watchHiddenContent(doc) : undefined;
  try {
    if (base) Y.applyUpdate(doc, base);
    const integrated: Uint8Array[] = [];
    doc.on("update", (update: Uint8Array) => integrated.push(update));
    for (const { id, bytes } of fresh.values()) {
      const infos = hidden ? ([] as number[]) : undefined;
      const decoded = assertUpdateEncoding(bytes, infos);
      const watch = hidden && checked(() => hidden.watch(id, decoded, infos!));
      try {
        Y.applyUpdate(doc, bytes);
      } catch {
        throw invalidUpdate();
      } finally {
        watch?.stop();
      }
      assertIntegratedUpdate(doc);
      if (watch) checked(() => watch.arrived());
    }
    // Before this point only the retention step has written: the cutoff, expired receipts and the expired bootstrap
    // reply, personal receipts and database creates. A refusal rolls all of it back with the transaction.
    const refusal = hidden && checked(() => hidden.refusal());
    if (refusal) throw hidesContent(refusal);

    // A replay from another device can be a no-op, or its bytes can be present in a pending web save.
    const stateChanged = integrated.length > 0 || (base !== null && !(durable?.equals(base) ?? base.length === 2));
    const encoded = stateChanged ? projectUpdate(doc) : undefined;
    const revision = revisionOf(encoded?.state ?? durable ?? new Uint8Array([0, 0]));
    for (const { id, payloadHash } of fresh.values()) {
      const outcome: MobileDocumentUpdateReceipt = { id, outcome: "applied", revision };
      previous.set(id, outcome);
      tx.run(sql`
        INSERT INTO mobile_command_receipts (user_id, session_id, incarnation, command_id, payload_hash, issued_at, outcome)
        VALUES (${actor.userId}, ${actor.sessionId}, ${actor.incarnation}, ${receiptId(id)}, ${payloadHash}, ${commandTime(id)}, ${JSON.stringify(outcome)})
      `);
    }
    if (!encoded) return { outcomes: outcomes() };

    const version = collab.storeDocument(tx, pageId, encoded, new Date(now), actor.userId);
    if (findMentions(encoded.json).length) {
      // The command worker claims and delivers this with the same hook used after a web store.
      enqueueEffect(tx, actor, receiptId(fresh.keys().next().value!), {
        type: "action",
        deliveries: [{ type: "content", pageId, content: encoded.json }],
      });
    }
    const update = live && integrated.length ? (integrated.length === 1 ? integrated[0] : Y.mergeUpdates(integrated)) : undefined;
    return { outcomes: outcomes(), stored: { update, size: encoded.state.byteLength, version } };
  } finally {
    doc.destroy();
  }
}
