import { base64ToBytes, decodeStroke, outlineToSvgPath, resolveStrokeColor, strokeBounds, strokeToOutline } from "@nibloft/surface";
import { randomId } from "../lib/browser";
import { journalTransaction, requestResult } from "../surface/sync/journal-db";
import type { Gesture } from "../surface/sync/model";
import { draftTuple, recoveryUnavailable, sameBinding, withRecoverySession, type DraftBinding } from "./client";

const INDEX = "team-draft-ink";
const EVENT = "nibloft-team-draft-ink";

export function isolatedInk(entry: Gesture, accountId: string) {
  const [mutation] = entry.operation.mutations;
  const [effect] = entry.items;
  if (
    entry.operation.mutations.length !== 1 ||
    mutation?.op !== "create" ||
    mutation.item.type !== "stroke" ||
    entry.items.length !== 1 ||
    !effect ||
    effect.before ||
    effect.privateCopy ||
    entry.scopes.length ||
    entry.dependencies.length ||
    entry.intent ||
    !("payload" in effect.after) ||
    effect.after.createdBy !== accountId ||
    effect.after.id !== mutation.item.id
  )
    return;
  const payload = mutation.item.payload;
  if (Object.keys(payload).length !== 1 || typeof payload.data !== "string") return;
  return payload.data;
}

interface InkIndexEntry {
  pageKey: string;
  opId: string;
  binding: DraftBinding;
}

/** Maintain this metadata-only index in the same transaction as the original immutable gesture. */
export function indexInkDraft(store: IDBObjectStore, pageKey: string, opId: string, before?: Gesture, after?: Gesture) {
  if (!before?.teamDraft && !after?.teamDraft) return false;
  const [origin, accountId] = JSON.parse(pageKey) as unknown[];
  if (typeof origin !== "string" || typeof accountId !== "string") return false;
  const previous = before?.phase !== "acknowledged" ? before?.teamDraft : undefined;
  const current = after?.phase !== "acknowledged" ? after?.teamDraft : undefined;
  if (previous?.draftRef === current?.draftRef) return false;
  if (previous) store.delete([INDEX, origin, accountId, previous.draftRef]);
  if (current) store.put({ pageKey, opId, binding: current } satisfies InkIndexEntry, [INDEX, origin, accountId, current.draftRef]);
  return true;
}

export function signalInkDraftChange() {
  window.dispatchEvent(new Event(EVENT));
  try {
    localStorage.setItem(EVENT, randomId());
  } catch {
    // The local tab still sees the change.
  }
}

export function subscribeInkDrafts(listener: () => void) {
  const storage = (event: StorageEvent) => {
    if (event.key === EVENT || event.key === null) listener();
  };
  window.addEventListener(EVENT, listener);
  window.addEventListener("storage", storage);
  return () => {
    window.removeEventListener(EVENT, listener);
    window.removeEventListener("storage", storage);
  };
}

export async function listInkDrafts(accountId: string): Promise<DraftBinding[]> {
  if (typeof indexedDB === "undefined") return [];
  const prefix = [INDEX, location.origin, accountId];
  return journalTransaction(async (store) => {
    const entries: InkIndexEntry[] = await requestResult(store.getAll(IDBKeyRange.bound(prefix, [...prefix, []])));
    return entries.map(({ binding }) => draftTuple(binding));
  });
}

async function findInkDraft(store: IDBObjectStore, accountId: string, binding: DraftBinding) {
  const origin = location.origin;
  const entry: InkIndexEntry | undefined = await requestResult(store.get([INDEX, origin, accountId, binding.draftRef]));
  if (!entry || !sameBinding(entry.binding, binding)) return;
  const [pageOrigin, pageAccount, pageId] = JSON.parse(entry.pageKey) as unknown[];
  if (pageOrigin === origin && pageAccount === accountId && typeof pageId === "string") return entry;
}

export function askAboutInk(accountId: string, binding: DraftBinding, signal: AbortSignal, action: "request" | "check") {
  return withRecoverySession(accountId, signal, async (session) => {
    if (!(await journalTransaction((store) => findInkDraft(store, accountId, binding)))) throw recoveryUnavailable();
    if (action === "check") return session.check(binding);
    await session.request(binding);
    return "requested" as const;
  });
}

/** Read the original gesture only after online approval. Revalidate it against the durable index. */
function readInkDraft(accountId: string, binding: DraftBinding) {
  return journalTransaction(async (store) => {
    const entry = await findInkDraft(store, accountId, binding);
    if (!entry) return;
    const [, gesture] = (await requestResult<[string, Gesture] | undefined>(store.get([entry.pageKey, "gesture", entry.opId]))) ?? [];
    if (!gesture || gesture.phase === "acknowledged" || gesture.operation.opId !== entry.opId || !sameBinding(gesture.teamDraft, binding)) return;
    return isolatedInk(gesture, accountId);
  });
}

/** A standalone stroke, translated to its own bounding box. No sheet, page, layer, IDs, timestamps or references. */
export function inkSvg(data: string) {
  const bytes = base64ToBytes(data);
  if (!bytes) throw recoveryUnavailable();
  const decoded = decodeStroke(bytes);
  if (!decoded.ok) throw recoveryUnavailable();
  const stroke = decoded.stroke;
  const { minX: left, minY: top, maxX: right, maxY: bottom } = strokeBounds(stroke);
  const local = { ...stroke, points: stroke.points.map((point) => ({ ...point, x: point.x - left, y: point.y - top })) };
  const path = outlineToSvgPath(strokeToOutline(local));
  const color = resolveStrokeColor(stroke.color, false);
  return `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${right - left} ${bottom - top}"><path fill="${color}" d="${path}"/></svg>`;
}

export function recoverInk(accountId: string, binding: DraftBinding, signal: AbortSignal, save: (svg: string) => void) {
  return withRecoverySession(accountId, signal, async (session) => {
    const state = await session.check(binding);
    if (state !== "approved") return state;
    const data = await readInkDraft(accountId, binding);
    if (!data) throw recoveryUnavailable();
    const svg = inkSvg(data);
    // The local read and preparation may have taken time. Revalidate immediately before releasing bytes.
    const final = await session.check(binding);
    if (final !== "approved") return final;
    session.assertCurrent();
    save(svg);
    return "saved" as const;
  });
}
