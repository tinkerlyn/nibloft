import {
  applyMergePatch,
  compareByOrder,
  derivedItemId,
  KNOWN_ITEM_TYPES,
  validateOperation,
  validatePaper,
  validatePayload,
  type PublicSurfaceManifest,
  type SurfaceEpoch,
  type SurfaceItem,
  type SurfaceManifest,
  type SurfaceMutation,
  type SurfaceOperation,
  type SurfaceScope,
  type SurfaceTombstone,
} from "@nibloft/surface";
import { itemBounds } from "../bounds";
import { uuidv7 } from "../ids";
import type { CommitResult, SurfaceIntent } from "../store";

import type { DraftBinding } from "../../team-draft-recovery/client";

export type Manifest = SurfaceManifest | PublicSurfaceManifest;
export type Row = SurfaceItem | (SurfaceTombstone & { scopeId?: string });
export type ScopeRead = { cursor: number; rows: Map<string, Row> };
type ItemEffect = { scopeId: string; before?: SurfaceItem; after: Row; privateCopy?: boolean };
type ScopeEffect = { before?: SurfaceScope; after: SurfaceScope };
type Failure = Exclude<CommitResult, { outcome: "applied" }>;

export interface Gesture {
  operation: SurfaceOperation;
  dependencies: string[];
  items: ItemEffect[];
  scopes: ScopeEffect[];
  touched: string[];
  intent?: SurfaceIntent;
  teamDraft?: DraftBinding;
  phase: "queued" | "sent" | "acknowledged" | "recovery";
  uncertain?: boolean;
  position?: number;
  attempts?: number;
  batch?: string;
  covered?: string[];
  acknowledgedAt?: number;
  confirmed?: string[];
  heldForAccess?: boolean;
  failure?: Failure;
  receipt?: Extract<CommitResult, { outcome: "applied" }>;
}

export interface PageState {
  manifest?: Manifest;
  etag?: string;
  head: number;
  nextPosition?: number;
  writeAfter?: number;
  /** A lower head in the same incarnation requires an operator rotation. */
  frozen?: string;
  unavailable?: "access" | "version";
  reads: Map<string, ScopeRead>;
  journal: Map<string, Gesture>;
}

export const emptyPage = (): PageState => ({ head: 0, reads: new Map(), journal: new Map() });
export const sameEpoch = (a: SurfaceEpoch, b: SurfaceEpoch) => a.incarnation === b.incarnation && a.generation === b.generation;
export const isLive = (row: Row | undefined): row is SurfaceItem => !!row && "payload" in row;
export const outstanding = (gesture: Gesture) => gesture.phase === "queued" || gesture.phase === "sent";
export const storageRefused = (gesture: Gesture) => gesture.phase === "recovery" && gesture.failure?.error === "storage_limit";
export const openScopes = (manifest: Manifest) => manifest.scopes.filter((s) => s.kind === (manifest.pageType === "notebook" ? "sheet" : "board"));

export type Draft = {
  scopes: Map<string, SurfaceScope>;
  items: Map<string, Row>;
  origins: Map<string, string>;
};

export function project(state: PageState, provisional: readonly Gesture[]): Draft {
  const view: Draft = { scopes: new Map(), items: new Map(), origins: new Map() };
  if (!state.manifest || state.unavailable) return view;
  for (const scope of openScopes(state.manifest)) view.scopes.set(scope.id, scope);
  for (const read of state.reads.values()) for (const row of read.rows.values()) view.items.set(row.id, row);

  for (const gesture of [...state.journal.values(), ...provisional.filter((g) => !state.journal.has(g.operation.opId))]) {
    const { phase, operation, covered } = gesture;
    // Recovery is not drawn; an acknowledged gesture whose sheets were all read since is drawn by the server state.
    if (phase === "recovery" || (phase === "acknowledged" && covered?.length === gesture.touched.length)) continue;
    if (!sameEpoch(state.manifest.epoch, operation)) continue;
    for (const { after } of gesture.scopes) {
      if (covered?.includes(after.id) || (view.scopes.get(after.id)?.rev ?? 0) >= after.rev) continue;
      view.scopes.set(after.id, after);
      if (phase !== "acknowledged") view.origins.set(`s:${after.id}`, operation.opId);
    }
    for (const { scopeId, before, after } of gesture.items) {
      const current = view.items.get(after.id);
      if (covered?.includes(scopeId) || !view.scopes.has(scopeId) || (current?.rev ?? 0) >= after.rev) continue;
      view.items.set(after.id, after);
      if (phase !== "acknowledged") view.origins.set(`i:${after.id}`, operation.opId);
      const scope = view.scopes.get(scopeId)!;
      const delta = Number(isLive(after)) - Number(isLive(current ?? before));
      if (delta) view.scopes.set(scopeId, { ...scope, itemCount: Math.max(0, scope.itemCount + delta) });
    }
  }
  return view;
}

export const sortedItems = (view: Draft, scopeId: string) =>
  [...view.items.values()].filter((item): item is SurfaceItem => isLive(item) && item.scopeId === scopeId).sort(compareByOrder);

export function failGestures(state: PageState, ids: Iterable<string>, failure: Failure, includeAcknowledged = false): PageState {
  const failed = new Set(ids);
  const journal = new Map(state.journal);
  for (const [id, gesture] of journal) {
    if (gesture.phase === "recovery" || (gesture.phase === "acknowledged" && !includeAcknowledged)) continue;
    const direct = failed.has(id);
    if (!direct && !gesture.dependencies.some((dep) => failed.has(dep))) continue;
    failed.add(id);
    journal.set(id, {
      ...gesture,
      covered: undefined,
      phase: "recovery",
      uncertain: gesture.uncertain ?? gesture.phase === "sent",
      failure: direct ? failure : { outcome: "rejected", error: "dependency_failed" },
    });
  }
  return { ...state, journal };
}

export function forgetPrivateState(state: PageState, accountId: string, reason: "access" | "version"): PageState {
  const journal = new Map<string, Gesture>();
  // Which limit was reached is for people who may see the owner's storage. Access can come back without that.
  const withoutReason = (failure: Failure): Failure => (failure.outcome === "rejected" ? { ...failure, reason: undefined } : failure);
  for (const [id, entry] of state.journal) {
    if (entry.phase === "acknowledged") continue;
    if (reason === "access" || entry.heldForAccess || entry.teamDraft) {
      journal.set(id, {
        ...entry,
        phase: "recovery",
        batch: undefined,
        heldForAccess: true,
        uncertain: entry.uncertain ?? entry.phase === "sent",
        failure: entry.failure ? withoutReason(entry.failure) : { outcome: "rejected", error: "access" },
      });
      continue;
    }
    if (storageRefused(entry)) continue;
    const items = entry.items.filter(({ before, after, privateCopy }) => !privateCopy && (before ?? (after as SurfaceItem)).createdBy === accountId);
    // Keep only authored item mutations. Scope descriptions can contain extension data from other authors.
    const authoredIds = new Set(items.map(({ after }) => after.id));
    const mutations = entry.operation.mutations.filter((m) =>
      m.op === "create" ? authoredIds.has(m.item.id) : (m.op === "update" || m.op === "delete") && authoredIds.has(m.id),
    );
    if (!mutations.length) continue;
    journal.set(id, {
      operation: { ...entry.operation, mutations },
      items,
      scopes: [],
      touched: [...new Set(items.map(({ scopeId }) => scopeId))],
      dependencies: [],
      phase: "recovery",
      position: entry.position,
      uncertain: entry.phase === "sent" || entry.uncertain,
      failure: { outcome: "rejected", error: reason },
    });
  }
  return { ...emptyPage(), frozen: state.frozen, nextPosition: state.nextPosition, journal, unavailable: reason };
}

/** Keeps raw authored data for a gesture that could not safely be projected or sent. */
export function rejectedGesture(
  state: PageState,
  view: Draft,
  account: string,
  mutations: SurfaceMutation[],
  failure: Failure,
  intent?: SurfaceIntent,
): Gesture {
  const operation = { ...state.manifest!.epoch, opId: uuidv7(), baseSeq: state.head, mutations };
  const items: ItemEffect[] = [];
  const touched = new Set<string>();
  const privateCopy = mutations.some((m) => m.op === "delete" && (view.items.get(m.id) as SurfaceItem | undefined)?.createdBy !== account);
  const now = new Date().toISOString();
  for (const m of mutations) {
    if (m.op === "create") {
      const after: SurfaceItem = { ...m.item, rev: 1, createdBy: account, createdAt: now, updatedAt: now, bounds: [0, 0, 0, 0] };
      items.push({ after, scopeId: after.scopeId, privateCopy });
      touched.add(after.scopeId);
      continue;
    }
    if (m.op !== "update" && m.op !== "delete") continue;
    const before = view.items.get(m.id);
    if (!isLive(before)) continue;
    const after =
      m.op === "delete"
        ? { id: m.id, rev: m.baseRev + 1 }
        : { ...before, order: m.order ?? before.order, payload: m.payload ? applyMergePatch(before.payload, m.payload) : before.payload, rev: m.baseRev + 1 };
    items.push({ before, after, scopeId: before.scopeId });
    touched.add(before.scopeId);
  }
  return { operation, dependencies: [], items, scopes: [], touched: [...touched], phase: "recovery", failure, intent };
}

export function captureGesture(
  state: PageState,
  view: Draft,
  accountId: string,
  mutations: SurfaceMutation[],
  dependencies: string[] = [],
  privateCopies = new Set<string>(),
): Gesture | Failure {
  const manifest = state.manifest;
  if (!manifest || !("limits" in manifest)) return { outcome: "rejected", error: "not_ready" };
  const operation = { ...manifest.epoch, opId: uuidv7(), baseSeq: state.head, mutations };
  const checked = validateOperation(operation, manifest.limits);
  if (!checked.ok) return { outcome: "rejected", error: "invalid_input", message: checked.path };
  const items: ItemEffect[] = [];
  const scopes: ScopeEffect[] = [];
  const touched = new Set<string>();
  const depends = new Set(dependencies);
  const scopeDraft = new Map<string, SurfaceScope>();
  const now = new Date().toISOString();
  const depend = (key: string) => {
    const parent = view.origins.get(key);
    if (parent) depends.add(parent);
  };
  const hasPrivateSource = mutations.some((m) => m.op === "delete" && (view.items.get(m.id) as SurfaceItem | undefined)?.createdBy !== accountId);
  for (const m of mutations) {
    switch (m.op) {
      case "create":
      case "update":
      case "delete": {
        const id = m.op === "create" ? m.item.id : m.id;
        const row = view.items.get(id);
        const before = isLive(row) ? row : undefined;
        const scopeId = m.op === "create" ? m.item.scopeId : row?.scopeId;
        if (m.op !== "create" && row && !isLive(row) && scopeId)
          return {
            outcome: "conflict",
            error: "item_deleted",
            conflicts: [
              { mutation: items.length + scopes.length, target: "item", id, baseRev: m.baseRev, current: { id, scopeId, rev: row.rev, deleted: true } },
            ],
          };
        if (!scopeId || (m.op !== "create" && !before)) return { outcome: "rejected", error: "not_found" };
        const scope = scopeDraft.get(scopeId) ?? view.scopes.get(scopeId);
        if (!scope) return { outcome: "rejected", error: "not_found" };
        if (scope.deletedAt)
          return {
            outcome: "conflict",
            error: "scope_deleted",
            conflicts: [
              {
                mutation: items.length + scopes.length,
                target: "scope",
                id: scopeId,
                current: { id: scopeId, rev: scope.rev, itemSeq: scope.itemSeq, deleted: true },
              },
            ],
          };
        if (m.op !== "create" && before!.rev !== m.baseRev)
          return {
            outcome: "conflict",
            error: "rev_mismatch",
            conflicts: [
              { mutation: items.length + scopes.length, target: "item", id, baseRev: m.baseRev, current: { id, scopeId, rev: before!.rev, deleted: false } },
            ],
          };
        depend(`s:${scopeId}`);
        depend(`i:${id}`);
        touched.add(scopeId);
        if (m.op === "delete") {
          items.push({ scopeId, before, after: { id, scopeId, rev: m.baseRev + 1 } });
          break;
        }
        const item = m.op === "create" ? m.item : before!;
        const payload = m.op === "update" && m.payload ? applyMergePatch(item.payload, m.payload) : item.payload;
        const known = KNOWN_ITEM_TYPES.find((type) => type === item.type);
        if ((m.op === "create" && !manifest.itemTypes.includes(item.type)) || (m.op === "update" && m.payload && !known))
          return { outcome: "rejected", error: "unsupported_item_type" };
        if (known && !validatePayload(known, payload, manifest.limits).ok) return { outcome: "rejected", error: "invalid_input" };
        const bounds = m.op === "update" && !m.payload ? before!.bounds : itemBounds(item.type, payload);
        if (!bounds) return { outcome: "rejected", error: "invalid_stroke" };
        items.push({
          scopeId,
          before: m.op === "create" ? undefined : before,
          after: {
            ...item,
            order: m.op === "update" ? (m.order ?? item.order) : item.order,
            rev: m.op === "create" ? 1 : m.baseRev + 1,
            payload,
            bounds,
            createdBy: m.op === "create" ? accountId : before!.createdBy,
            createdAt: m.op === "create" ? now : before!.createdAt,
            updatedAt: now,
          },
          privateCopy: privateCopies.has(id) || (m.op === "create" && hasPrivateSource),
        });
        break;
      }
      case "duplicateScope":
        return { outcome: "rejected", error: "invalid_input" };
      default: {
        const id = m.op === "addScope" ? m.scope.id : m.id;
        const before = view.scopes.get(id);
        if (m.op !== "addScope" && !before) return { outcome: "rejected", error: "not_found" };
        if (m.op !== "addScope" && before!.rev !== m.baseRev)
          return {
            outcome: "conflict",
            error: "rev_mismatch",
            conflicts: [
              {
                mutation: items.length + scopes.length,
                target: "scope",
                id,
                baseRev: m.baseRev,
                current: { id, rev: before!.rev, itemSeq: before!.itemSeq, deleted: !!before!.deletedAt },
              },
            ],
          };
        depend(`s:${id}`);
        const after: SurfaceScope =
          m.op === "addScope"
            ? { ...m.scope, rev: 1, seq: 0, itemSeq: 0, itemCount: 0, createdBy: accountId, createdAt: now, updatedAt: now, deletedAt: null }
            : { ...before!, rev: m.baseRev + 1, updatedAt: now };
        if (m.op === "deleteScope") after.deletedAt = now;
        if (m.op === "restoreScope") after.deletedAt = null;
        if (m.op === "updateScope") {
          if (m.height !== undefined) after.height = m.height;
          if (m.order !== undefined) after.order = m.order;
          if (m.paper) {
            const paper = validatePaper(applyMergePatch(after.paper ?? {}, m.paper));
            if (!paper.ok) return { outcome: "rejected", error: "invalid_input", message: paper.path };
            after.paper = paper.value;
          }
        }
        scopeDraft.set(id, after);
        scopes.push({ before: m.op === "addScope" ? undefined : before, after });
        touched.add(id);
      }
    }
  }
  return { operation, dependencies: [...depends], items, scopes, touched: [...touched], phase: "queued" };
}

export function duplicateMutations(scope: SurfaceScope, items: SurfaceItem[], request: Extract<SurfaceMutation, { op: "duplicateScope" }>, accountId: string) {
  const add: SurfaceMutation = { op: "addScope", scope: { id: request.id, kind: "sheet", order: request.order, height: scope.height!, paper: scope.paper! } };
  const copies: SurfaceMutation[] = [];
  const privateCopies = new Set<string>();
  for (const { id, type, order, payload, createdBy } of items) {
    const itemId = derivedItemId(request.id, id);
    copies.push({ op: "create", item: { id: itemId, scopeId: request.id, type, order, payload } });
    if (createdBy !== accountId) privateCopies.add(itemId);
  }
  return { add, copies, privateCopies };
}
