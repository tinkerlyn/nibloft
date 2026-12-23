import { createHash } from "node:crypto";
import { and, asc, eq, sql } from "drizzle-orm";
import {
  applyMergePatch,
  canonicalJson,
  isCanonicalId,
  KNOWN_ITEM_TYPES,
  SURFACE_LIMITS,
  validateOperation,
  validatePaper,
  validatePayload,
  type CapacityLimit,
  type ConflictCode,
  type KnownItemType,
  type SurfaceConflict,
  type SurfaceEpoch,
  type SurfaceOperation,
  type SurfaceOpResult,
} from "@nibloft/surface";
import { t, type StorageLimitReason } from "@nibloft/shared";
import type { DbLike } from "./db/index.js";
import { surfaceHeads, surfaceItems, surfaceReceipts, surfaceRetiredItems, surfaceRetiredScopes, surfaceScopes } from "./db/schema.js";
import { HttpError, notFound } from "./http.js";
import type { StorageChange } from "./storage-allocations.js";
import { checkSurfaceStorageGrowth, storageLimitReason } from "./storage-quota.js";
import { inspectStroke, isMeteredSurfaceItem, itemStorageBytes, packedStroke, validatedPayload, type PayloadProblem } from "./surface-payload.js";
import { idBytes, invalidSurfaceInput, nextSurfaceNumber, readItem, readScope, RETENTION_MS, type Head, type Scope } from "./surface-store.js";

type Applied = Extract<SurfaceOpResult, { outcome: "applied" }>;
type Rejected = Extract<SurfaceOpResult, { outcome: "rejected" }>;
type StorageRejected = { opId: string; outcome: "rejected"; status: 413; error: "storage_limit"; message: string; reason?: StorageLimitReason };
type PreparedPayload = Extract<ReturnType<typeof validatedPayload>, { ok: true }>["value"];
type Candidate = ReturnType<typeof packedStroke>;
type Prepared = { operation: SurfaceOperation; hash: Buffer; payloads: Map<number, PreparedPayload>; strokes: Map<number, Candidate> };
type Staged = Prepared | Rejected;
type Target = Omit<SurfaceConflict, "current"> & { baseItemSeq?: number };

export const surfaceHash = (value: unknown) => createHash("sha256").update(canonicalJson(value)).digest().subarray(0, 16);
const knownType = (type: string): type is KnownItemType => KNOWN_ITEM_TYPES.some((known) => known === type);

function inputFailure(opId: string, prefix: string, problem?: PayloadProblem): Rejected {
  const path = problem?.path ? (prefix ? prefix + "." : "") + problem.path : prefix;
  if (problem?.code === "invalid_stroke") {
    return {
      opId,
      outcome: "rejected",
      status: 400,
      error: "invalid_stroke",
      path,
      message: t("error.surfaceInvalidStroke"),
      strokeError: problem.strokeError,
    };
  }
  if (problem?.code === "too_large") return { opId, outcome: "rejected", status: 413, error: "too_large", path, message: t("error.surfaceTooLarge") };
  return { opId, outcome: "rejected", status: 400, error: "invalid_input", path, message: t("error.invalidInput") };
}

function stage(raw: Record<string, unknown> & { opId: string }): Staged {
  const validation = validateOperation(raw);
  if (!validation.ok) return inputFailure(raw.opId, "", validation);
  const operation = validation.value;
  const payloads = new Map<number, PreparedPayload>();
  const strokes = new Map<number, Candidate>();
  for (const [index, mutation] of operation.mutations.entries()) {
    const path = "mutations." + index;
    switch (mutation.op) {
      case "create": {
        const { type, payload } = mutation.item;
        if (!knownType(type))
          return {
            opId: raw.opId,
            outcome: "rejected",
            status: 400,
            error: "unsupported_item_type",
            path: path + ".item.type",
            message: t("error.surfaceUnsupportedItem"),
          };
        const prepared = validatedPayload(type, payload);
        if (!prepared.ok) return inputFailure(raw.opId, path + ".item.payload", prepared);
        payloads.set(index, prepared.value);
        break;
      }
      case "addScope": {
        const paper = validatePaper(mutation.scope.paper);
        if (!paper.ok) return inputFailure(raw.opId, path + ".scope.paper", paper);
        break;
      }
      case "update":
        if (typeof mutation.payload?.data === "string") {
          const checked = validatePayload("stroke", { data: mutation.payload.data });
          strokes.set(index, checked.ok ? packedStroke(mutation.payload.data) : checked);
        }
        break;
      case "updateScope":
        if (mutation.paper && Object.hasOwn(mutation.paper, "background")) return inputFailure(raw.opId, path + ".paper.background");
        break;
    }
  }
  return { operation, hash: surfaceHash(raw), payloads, strokes };
}

const object = (value: unknown): value is Record<string, unknown> => !!value && typeof value === "object" && !Array.isArray(value);

export function stageSurfaceRequest(body: unknown): Staged[] {
  if (
    !object(body) ||
    Object.keys(body).some((key) => key !== "operations") ||
    !Array.isArray(body.operations) ||
    body.operations.length < 1 ||
    body.operations.length > SURFACE_LIMITS.opsPerRequest
  )
    throw invalidSurfaceInput();
  const ids = new Set<string>();
  let total = 0;
  for (const op of body.operations) {
    if (!object(op) || !isCanonicalId(op.opId) || ids.has(op.opId)) throw invalidSurfaceInput();
    ids.add(op.opId);
    if (Array.isArray(op.mutations)) total += op.mutations.length;
  }
  if (total > SURFACE_LIMITS.mutationsPerRequest) throw invalidSurfaceInput();
  return body.operations.map(stage);
}

function applied(operation: SurfaceOperation, replayed: boolean): Applied {
  const result: Applied = { opId: operation.opId, outcome: "applied", status: 200, replayed, items: [], scopes: [] };
  for (const mutation of operation.mutations) {
    switch (mutation.op) {
      case "create":
        result.items.push({ id: mutation.item.id, rev: 1 });
        break;
      case "update":
        result.items.push({ id: mutation.id, rev: mutation.baseRev + 1 });
        break;
      case "delete":
        result.items.push({ id: mutation.id, rev: mutation.baseRev + 1, deleted: true });
        break;
      case "addScope":
        result.scopes.push({ id: mutation.scope.id, rev: 1 });
        break;
      case "updateScope":
      case "restoreScope":
        result.scopes.push({ id: mutation.id, rev: mutation.baseRev + 1 });
        break;
      case "deleteScope":
        result.scopes.push({ id: mutation.id, rev: mutation.baseRev + 1, deleted: true });
        break;
    }
  }
  return result;
}

class MutationFailure extends Error {
  constructor(readonly problem: Rejected | { code: Exclude<ConflictCode, "limit_exceeded">; target: Target } | { limit: CapacityLimit }) {
    super();
  }
}

function capacity(opId: string, limit: CapacityLimit, retryAt?: string): SurfaceOpResult {
  return {
    opId,
    outcome: "conflict",
    status: 409,
    error: "limit_exceeded",
    conflicts: [],
    limit,
    message: t("error.surfaceLimit"),
    ...(retryAt && { retryAt }),
  };
}

function retiredItem(db: DbLike, head: number, id: string) {
  return db
    .select({ id: surfaceRetiredItems.id })
    .from(surfaceRetiredItems)
    .where(and(eq(surfaceRetiredItems.head, head), eq(surfaceRetiredItems.id, idBytes(id))))
    .get();
}

function retiredScope(db: DbLike, head: number, id: string) {
  return db
    .select({ id: surfaceRetiredScopes.id })
    .from(surfaceRetiredScopes)
    .where(and(eq(surfaceRetiredScopes.head, head), eq(surfaceRetiredScopes.id, id)))
    .get();
}

function describeConflict(db: DbLike, head: number, target: Target): SurfaceConflict {
  if (target.target === "scope") {
    const row = readScope(db, head, target.id);
    return {
      ...target,
      target: "scope",
      current: row
        ? { id: row.id, rev: row.rev, itemSeq: row.itemSeq, deleted: row.deletedAt !== null }
        : retiredScope(db, head, target.id)
          ? { id: target.id, retired: true }
          : null,
    };
  }
  const { baseItemSeq: _, ...itemTarget } = target;
  const row = readItem(db, head, target.id);
  const scope = row && db.select({ id: surfaceScopes.id }).from(surfaceScopes).where(eq(surfaceScopes.pk, row.scope)).get();
  return {
    ...itemTarget,
    target: "item",
    current:
      row && scope
        ? { id: target.id, scopeId: scope.id, rev: row.rev, deleted: row.deletedAt !== null }
        : retiredItem(db, head, target.id)
          ? { id: target.id, retired: true }
          : null,
  };
}

function mutate(tx: DbLike, previous: Head, actor: string, staged: Prepared, now: Date): Head {
  const head = { ...previous, updatedAt: now };
  const pk = head.pk;
  const { operation, hash, payloads, strokes } = staged;
  const { opId, baseSeq, mutations } = operation;
  const visibility = new Set(mutations.flatMap((m) => (m.op === "deleteScope" || m.op === "restoreScope" ? [m.id] : [])));
  const touched = new Set<number>();
  const seq = () => (head.seq = nextSurfaceNumber(head.seq));
  const fail = (target: Target, code: Exclude<ConflictCode, "limit_exceeded">): never => {
    throw new MutationFailure({ code, target });
  };
  const invalid = (path: string, problem?: PayloadProblem): never => {
    throw new MutationFailure(inputFailure(opId, path, problem));
  };
  const missing = (): never => {
    throw new MutationFailure({ opId, outcome: "rejected", status: 404, error: "not_found", message: notFound().message });
  };
  const limit = (field: CapacityLimit): never => {
    throw new MutationFailure({ limit: field });
  };
  let lastDelete = -1;
  const storageChanges: StorageChange[] = [];

  function scopeOf(pk: number) {
    return tx.select().from(surfaceScopes).where(eq(surfaceScopes.pk, pk)).get() ?? missing();
  }

  function boundedScope(scope: Scope, mutation: number, path: string, baseRev?: number) {
    const target: Target = { mutation, target: "scope", id: scope.id, ...(baseRev !== undefined && { baseRev }) };
    if (visibility.has(scope.id)) invalid(path);
    if (scope.deletedAt !== null) fail(target, "scope_deleted");
    if (baseSeq < scope.restoredSeq) fail(target, "scope_changed");
  }

  for (const [index, mutation] of mutations.entries()) {
    const path = "mutations." + index;
    switch (mutation.op) {
      case "create":
      case "update":
      case "delete": {
        const id = mutation.op === "create" ? mutation.item.id : mutation.id;
        const row = readItem(tx, pk, id);
        const target: Target = { mutation: index, target: "item", id, ...(mutation.op !== "create" && { baseRev: mutation.baseRev }) };
        const reserved = !row && retiredItem(tx, pk, id);
        let scope: Scope;
        let prepared: PreparedPayload | undefined;
        let reuseStroke = false;
        if (mutation.op === "create") {
          if (row || reserved) fail(target, "item_exists");
          scope = readScope(tx, pk, mutation.item.scopeId) ?? missing();
          boundedScope(scope, index, path + ".item.scopeId");
          prepared = payloads.get(index)!;
        } else {
          if (reserved || row?.deletedAt) fail(target, "item_deleted");
          if (!row) return missing();
          scope = scopeOf(row.scope);
          boundedScope(scope, index, path + ".id");
          if (row.rev !== mutation.baseRev) fail(target, "rev_mismatch");
          if (mutation.op === "update" && mutation.payload) {
            if (!knownType(row.type)) {
              throw new MutationFailure({
                opId,
                outcome: "rejected",
                status: 400,
                error: "unsupported_item_type",
                path: path + ".payload",
                message: t("error.surfaceUnsupportedItem"),
              });
            }
            const merged = applyMergePatch(row.payload!, mutation.payload);
            reuseStroke = row.type === "stroke" && row.data !== null && !Object.hasOwn(mutation.payload, "data");
            const candidate = reuseStroke ? inspectStroke(row.data!) : row.type === "stroke" ? strokes.get(index) : undefined;
            if (candidate && !candidate.ok) return invalid(path + ".payload", candidate);
            const checked = validatedPayload(row.type, merged, candidate?.ok ? candidate.value : undefined);
            if (!checked.ok) return invalid(path + ".payload", checked);
            prepared = checked.value;
          }
        }
        const itemSeq = seq();
        const deleteItem = mutation.op === "delete";
        const content = prepared
          ? {
              payload: prepared.payload,
              ...(!reuseStroke && { data: prepared.data }),
              minX: prepared.bounds[0],
              minY: prepared.bounds[1],
              maxX: prepared.bounds[2],
              maxY: prepared.bounds[3],
            }
          : deleteItem
            ? { payload: null, data: null, minX: null, minY: null, maxX: null, maxY: null }
            : {};
        if (mutation.op === "create") {
          tx.insert(surfaceItems)
            .values({
              head: pk,
              scope: scope.pk,
              id: idBytes(id),
              type: mutation.item.type,
              orderKey: mutation.item.order,
              rev: 1,
              seq: itemSeq,
              createdBy: actor,
              createdAt: now,
              updatedAt: now,
              ...content,
            })
            .run();
          head.issuedItems++;
        } else {
          tx.update(surfaceItems)
            .set({
              ...content,
              rev: nextSurfaceNumber(mutation.baseRev),
              seq: itemSeq,
              updatedAt: now,
              ...(mutation.op === "update" && mutation.order && { orderKey: mutation.order }),
              ...(deleteItem && { deletedAt: now }),
            })
            .where(and(eq(surfaceItems.head, pk), eq(surfaceItems.id, idBytes(id))))
            .run();
        }
        const count = mutation.op === "create" ? 1 : deleteItem ? -1 : 0;
        const oldBytes = itemStorageBytes(row?.payload ?? null, row?.data ?? null);
        const bytes = prepared ? itemStorageBytes(prepared.payload, prepared.data) - oldBytes : deleteItem ? -oldBytes : 0;
        const type = row?.type ?? (mutation.op === "create" ? mutation.item.type : "");
        if (isMeteredSurfaceItem(type)) {
          // Dated no earlier than its sheet, as the member counters are.
          const at = row && row.createdAt > scope.createdAt ? row.createdAt : row ? scope.createdAt : now;
          storageChanges.push({ accountId: row ? row.createdBy : actor, at, bytes });
        } else head.textDirty = true;
        head.liveItems += count;
        head.retainedBytes += bytes;
        tx.update(surfaceScopes)
          .set({ itemSeq, liveItems: scope.liveItems + count, liveBytes: scope.liveBytes + bytes })
          .where(eq(surfaceScopes.pk, scope.pk))
          .run();
        touched.add(scope.pk);
        break;
      }
      case "addScope": {
        if (head.pageType !== "notebook") invalid(path + ".op");
        const sheet = mutation.scope;
        const target: Target = { mutation: index, target: "scope", id: sheet.id };
        if (readScope(tx, pk, sheet.id) || retiredScope(tx, pk, sheet.id)) fail(target, "scope_exists");
        tx.insert(surfaceScopes)
          .values({
            head: pk,
            id: sheet.id,
            kind: "sheet",
            orderKey: sheet.order,
            height: sheet.height,
            paper: sheet.paper,
            rev: 1,
            seq: seq(),
            createdBy: actor,
            createdAt: now,
            updatedAt: now,
          })
          .run();
        head.liveScopes++;
        head.retainedScopes++;
        head.issuedScopes++;
        break;
      }
      case "updateScope":
      case "deleteScope":
      case "restoreScope": {
        if (head.pageType !== "notebook") invalid(path + ".op");
        const { id, baseRev } = mutation;
        const target: Target = { mutation: index, target: "scope", id, baseRev, ...(mutation.op === "deleteScope" && { baseItemSeq: mutation.baseItemSeq }) };
        const scope = readScope(tx, pk, id) ?? missing();
        if (mutation.op !== "restoreScope" && scope.deletedAt !== null) fail(target, "scope_deleted");
        if (scope.rev !== baseRev) fail(target, "rev_mismatch");
        if (mutation.op === "restoreScope" && scope.deletedAt === null) fail(target, "scope_not_deleted");
        if (mutation.op === "deleteScope" && scope.itemSeq !== mutation.baseItemSeq) fail(target, "scope_changed");
        const scopeSeq = seq();
        const changes: Partial<Scope> = { rev: nextSurfaceNumber(scope.rev), seq: scopeSeq, updatedAt: now };
        if (mutation.op === "updateScope") {
          changes.orderKey = mutation.order;
          changes.height = mutation.height;
          if (mutation.paper) {
            const paper = validatePaper(applyMergePatch(scope.paper!, mutation.paper));
            if (!paper.ok) return invalid(path + ".paper", paper);
            changes.paper = paper.value;
          }
        } else {
          const deleting = mutation.op === "deleteScope";
          changes.deletedAt = deleting ? now : null;
          if (deleting) lastDelete = index;
          else changes.restoredSeq = scopeSeq;
          head.liveScopes += deleting ? -1 : 1;
          head.liveItems += deleting ? -scope.liveItems : scope.liveItems;
        }
        if (scope.liveItems && (mutation.op !== "updateScope" || mutation.order !== undefined)) {
          head.textDirty ||= !!tx
            .select({ id: surfaceItems.id })
            .from(surfaceItems)
            .where(and(eq(surfaceItems.head, pk), eq(surfaceItems.scope, scope.pk), sqlLiveText()))
            .get();
        }
        tx.update(surfaceScopes).set(changes).where(eq(surfaceScopes.pk, scope.pk)).run();
        break;
      }
      default:
        invalid(path + ".op");
    }
  }

  if (head.liveScopes === 0) invalid("mutations." + lastDelete + ".id");
  if (head.liveScopes > SURFACE_LIMITS.notebookSheets) limit("notebookSheets");
  if (head.retainedScopes > SURFACE_LIMITS.retainedSheets) limit("retainedSheets");
  if (head.retainedBytes > SURFACE_LIMITS.pageBytes) limit("pageBytes");
  if (head.issuedItems > SURFACE_LIMITS.issuedItemIds) limit("issuedItemIds");
  if (head.issuedScopes > SURFACE_LIMITS.issuedScopeIds) limit("issuedScopeIds");
  const board = head.pageType === "whiteboard";
  const itemLimit = board ? "boardItems" : "sheetItems";
  const byteLimit = board ? "boardBytes" : "sheetBytes";
  for (const scopePk of touched) {
    const scope = scopeOf(scopePk);
    if (scope.liveItems > SURFACE_LIMITS[itemLimit]) limit(itemLimit);
    if (scope.liveBytes > SURFACE_LIMITS[byteLimit]) limit(byteLimit);
  }
  checkSurfaceStorageGrowth(tx, head.pageId, actor, storageChanges);
  head.receiptCount++;
  tx.update(surfaceHeads).set(head).where(eq(surfaceHeads.pk, pk)).run();
  tx.insert(surfaceReceipts)
    .values({ head: pk, opId: idBytes(opId), actor, hash, seq: head.seq, createdAt: now })
    .run();
  return head;
}

// Spelled as in the partial index surface_items_live_text, so that this is one index seek rather than a walk of the sheet.
function sqlLiveText() {
  return sql`deleted_at IS NULL AND type IN ('text', 'sticky')`;
}

export function applySurfaceRequest(tx: DbLike, head: Head, epoch: SurfaceEpoch, actor: string, staged: Staged[]) {
  const startingSeq = head.seq;
  let committed = false;
  let stopped = false;
  const now = new Date();
  const results: (SurfaceOpResult | StorageRejected)[] = [];
  for (const entry of staged) {
    const opId = "operation" in entry ? entry.operation.opId : entry.opId;
    let result: SurfaceOpResult | StorageRejected;
    if (stopped) result = { opId, outcome: "skipped", status: 424 };
    else if (!("operation" in entry)) result = entry;
    else {
      const { operation, hash } = entry;
      const reject = { opId, outcome: "rejected", status: 409 } as const;
      const receipt = () =>
        tx
          .select()
          .from(surfaceReceipts)
          .where(and(eq(surfaceReceipts.head, head.pk), eq(surfaceReceipts.opId, idBytes(opId))))
          .get();
      if (operation.incarnation !== epoch.incarnation || operation.generation !== epoch.generation) {
        result = { ...reject, error: "stale_epoch", epoch, message: t("error.surfaceStaleEpoch") };
      } else {
        const previous = receipt();
        if (previous) {
          result =
            previous.actor === actor && previous.hash.equals(hash)
              ? applied(operation, true)
              : { ...reject, error: "operation_id_reused", message: t("error.creationKeyReused") };
        } else if (operation.baseSeq > startingSeq) {
          result = { ...reject, error: "base_ahead", message: t("error.surfaceResync") };
        } else if (operation.baseSeq < head.lowWater) {
          result = { ...reject, error: "rebase_required", lowWater: head.lowWater, message: t("error.surfaceResync") };
        } else if (head.receiptCount >= SURFACE_LIMITS.receiptsPerPage) {
          const oldest = tx
            .select({ createdAt: surfaceReceipts.createdAt })
            .from(surfaceReceipts)
            .where(eq(surfaceReceipts.head, head.pk))
            .orderBy(asc(surfaceReceipts.createdAt))
            .get()!;
          result = capacity(opId, "receiptsPerPage", new Date(oldest.createdAt.getTime() + RETENTION_MS).toISOString());
        } else {
          try {
            head = tx.transaction((savepoint) => mutate(savepoint, head, actor, entry, now));
            result = applied(operation, false);
            committed = true;
          } catch (error) {
            if (error instanceof HttpError && error.code === "storage_limit") {
              const reason = storageLimitReason(error);
              result = { opId, outcome: "rejected", status: 413, error: "storage_limit", message: error.message, ...(reason && { reason }) };
            } else if (error instanceof MutationFailure) {
              const problem = error.problem;
              result =
                "outcome" in problem
                  ? problem
                  : "limit" in problem
                    ? capacity(opId, problem.limit)
                    : {
                        opId,
                        outcome: "conflict",
                        status: 409,
                        error: problem.code,
                        conflicts: [describeConflict(tx, head.pk, problem.target)],
                        message: t("error.surfaceConflict"),
                      };
            } else throw error;
          }
        }
      }
    }
    stopped ||= result.outcome !== "applied";
    results.push(result);
  }
  return { results, committed };
}
