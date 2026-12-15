import { createHmac } from "node:crypto";
import {
  MOBILE_CATALOG_FINGERPRINT_BYTES,
  MOBILE_CATALOG_FINGERPRINT_VERSION,
  MOBILE_CATALOG_MAX_BASELINE_FRAMES,
  type MobileCatalogChange,
  type MobileCatalogChanges,
  type MobileCatalogChangesInput,
  type MobileCatalogChangesReset,
  type MobileCatalogChangesRetry,
  type MobileCatalogWatermark,
} from "@nibloft/shared";
import type { Db, DbLike } from "../../db/index.js";
import type { MobilePrincipal } from "../sessions/store.js";
import { catalogCursors } from "./cursor.js";
import { catalogClockQuery, observeMobileWatermark, type CatalogClock } from "./generation.js";
import { catalogRelevance } from "./relevance.js";
import { catalogWatermarks } from "./watermark.js";
import { catalogChangesPageBytes, compareCatalogFrames, createCatalogReconciler, decodeBaseline, maxCachedProjectionBytes } from "./reconcile.js";
import { catalogProjection, catalogProjectionSecrets, libraryMetadataCheckpoints } from "../library/metadata.js";
import { catalogRevisionReader } from "../catalog/revisions.js";
import { catalogSidebarExtras } from "../catalog/extras.js";
import { catalogAccessHead, catalogReaderPositions, readerCatalogSecrets } from "../catalog/positions.js";
import { catalogTrash } from "../catalog/trash.js";
import { CATALOG_DIGEST_INTERVAL_MS, catalogCommandWrites } from "./writes.js";

export { CATALOG_DIGEST_INTERVAL_MS } from "./writes.js";

const batchTtl = 5 * 60_000;
const maxBatches = 16;
const maxAccountBatches = 2;
const maxFrameAccounts = 16;

interface Batch {
  id: string;
  sessionId: string;
  userId: string;
  digest: string;
  access: string;
  target: MobileCatalogWatermark;
  expiresAt: number;
  operations: string[];
  projection: number;
}

export interface DeferredRead {
  waitFor: number;
  resumeAt: number;
  ownWriteThrough?: string;
}

type Result =
  | MobileCatalogChanges
  | { reset: MobileCatalogChangesReset["reason"]; generation: string }
  | { retry: MobileCatalogChangesRetry["reason"] }
  | { snapshotOnly: "catalog_too_large" | "projection_budget"; generation: string }
  | { invalid: true }
  | { retryAfter: number }
  | DeferredRead;

export function createCatalogChangesStore(db: Db, secret: string) {
  const sqlite = db.$client;
  const clock = sqlite.prepare<[], CatalogClock>(catalogClockQuery);
  const secrets = readerCatalogSecrets(secret);
  const oldSecrets = catalogProjectionSecrets(secret);
  const oldCursors = oldSecrets.map(catalogCursors);
  const oldWatermarks = oldSecrets.map(catalogWatermarks);
  const cursors = secrets.map(catalogCursors);
  const extras = catalogSidebarExtras(db, catalogTrash(db, secret));
  const reconcile = createCatalogReconciler(db);
  const batches = new Map<string, Batch>();
  const watermarks = secrets.map(catalogWatermarks);
  const revisions = catalogRevisionReader(db, secret);
  const changed = catalogRelevance(sqlite);
  const authors = libraryMetadataCheckpoints(db);
  const positions = catalogReaderPositions(db);
  const accessHead = catalogAccessHead(db);
  const comparisons = new Map<string, { until: number; count: number }>();

  const writes = catalogCommandWrites(db);
  const evaluations = new Map<string, { until: number; usedExtra: boolean; unchangedGrant: boolean }>();
  const framesByAccount = new Map<string, { key: string; digest: string; frames: string[]; expiresAt: number; bytes: number }>();

  function cacheFrames(userId: string, key: string, digest: string, frames: string[] | undefined, bytes: number, now: number) {
    framesByAccount.delete(userId);
    if (!frames) return;
    let total = bytes;
    for (const entry of framesByAccount.values()) total += entry.bytes;
    for (const [id, entry] of framesByAccount) {
      if (total <= maxCachedProjectionBytes && framesByAccount.size < maxFrameAccounts) break;
      framesByAccount.delete(id);
      total -= entry.bytes;
    }
    framesByAccount.set(userId, { key, digest, frames, bytes, expiresAt: now + 60_000 });
  }

  function comparisonDelay(userId: string, now: number) {
    const budget = comparisons.get(userId);
    if (budget && budget.until > now && budget.count >= 10) return Math.ceil((budget.until - now) / 1000);
  }

  function takeComparison(userId: string, now: number) {
    const budget = comparisons.get(userId);
    if (!budget || budget.until <= now) {
      comparisons.set(userId, { until: now + 60_000, count: 1 });
      return;
    }
    budget.count++;
  }

  function result(principal: MobilePrincipal, target: MobileCatalogWatermark, changes: MobileCatalogChange[], projection: number): MobileCatalogChanges {
    return {
      cursor: cursors[projection]!.issue(principal, target.incarnation, target),
      more: false,
      watermark: target,
      fingerprintVersion: MOBILE_CATALOG_FINGERPRINT_VERSION,
      changes,
    };
  }

  function page(principal: MobilePrincipal, batch: Batch, after: number, limit: number, projection: number): MobileCatalogChanges {
    const changes: MobileCatalogChange[] = [];
    let bytes = 0;
    for (let i = after; i < Math.min(after + limit, batch.operations.length); i++) {
      const operation = batch.operations[i]!;
      bytes += Buffer.byteLength(operation) + 1;
      if (bytes > catalogChangesPageBytes) break;
      changes.push(JSON.parse(operation) as MobileCatalogChange);
    }
    const next = after + changes.length;
    return next === batch.operations.length
      ? result(principal, batch.target, changes, projection)
      : {
          cursor: cursors[projection]!.issue(principal, batch.target.incarnation, { batchId: batch.id, after: next }),
          more: true,
          watermark: null,
          fingerprintVersion: MOBILE_CATALOG_FINGERPRINT_VERSION,
          changes,
        };
  }

  function expire(now = Date.now()) {
    for (const [id, batch] of batches) if (batch.expiresAt <= now) batches.delete(id);
    for (const [id, budget] of comparisons) if (budget.until <= now) comparisons.delete(id);
    for (const [key, window] of evaluations) if (window.until <= now) evaluations.delete(key);
    writes.expire(now);
    for (const [id, entry] of framesByAccount) if (entry.expiresAt <= now) framesByAccount.delete(id);
  }

  function retain(batch: Batch, now: number): number | undefined {
    expire(now);
    for (const [id, old] of batches) if (old.sessionId === batch.sessionId && old.projection === batch.projection) batches.delete(id);
    const all = [...batches.values()];
    const own = all.filter((old) => old.userId === batch.userId);
    const full = all.length >= maxBatches ? all : own.length >= maxAccountBatches ? own : null;
    if (full) return Math.max(1, Math.ceil((Math.min(...full.map((old) => old.expiresAt)) - now) / 1000));
    batches.set(batch.id, batch);
  }

  function read(authorize: (tx: DbLike) => MobilePrincipal, input: MobileCatalogChangesInput, deferred?: DeferredRead): Result {
    return db.transaction(
      (tx): Result => {
        const principal = authorize(tx);
        const { user, sessionId } = principal;
        const current = clock.get()!;
        const { incarnation, seq, floor } = current;
        const now = Date.now();
        const sidebar = input.sidebarVersion ?? 0;
        const metadata = input.libraryMetadata === 1;
        const extended = !!input.extendedRevisions;
        if (extended && !sidebar) return { invalid: true };
        const projection = catalogProjection(sidebar, metadata, extended);
        // Extended revisions add proofs to upserts, while both projections apply identical frames.
        const compatible = catalogProjection(sidebar, metadata);
        const scope = { userId: user.id, projection: compatible, incarnation };
        const marks = watermarks[projection]!;
        const reset = (reason: MobileCatalogChangesReset["reason"]) => ({ reset: reason, generation: incarnation });
        const oldFormat = (generation: string) => reset(generation === incarnation ? "cursor_pruned" : "generation_changed");
        let base: MobileCatalogWatermark;
        let baseProjection = projection;
        let pending: { batch: Batch; after: number } | undefined;
        if ("cursor" in input) {
          let position = cursors[projection]!.read(principal, input.cursor);
          if (!position && extended) {
            const previous = cursors[compatible]!.read(principal, input.cursor);
            if (previous && "seq" in previous) {
              position = previous;
              baseProjection = compatible;
            }
          }
          if (!position) {
            const legacy = oldCursors[projection]!.read(principal, input.cursor) ?? (extended && oldCursors[compatible]!.read(principal, input.cursor));
            return legacy ? oldFormat(input.cursor.generation) : { invalid: true };
          }
          if (incarnation !== input.cursor.generation) return reset("generation_changed");
          if ("batchId" in position) {
            if (input.baseline !== undefined) return { invalid: true };
            const batch = batches.get(position.batchId);
            if (!batch || batch.expiresAt <= now) {
              batches.delete(position.batchId);
              return { retry: "batch_unavailable" };
            }
            if (batch.projection !== projection || batch.sessionId !== sessionId || batch.userId !== user.id) return { invalid: true };
            pending = { batch, after: position.after };
            base = batch.target;
          } else base = marks.issue(user.id, { incarnation, ...position }, position.frameCount);
        } else {
          if (marks.valid(user.id, input.watermark)) base = input.watermark;
          else if (extended && watermarks[compatible]!.valid(user.id, input.watermark)) {
            base = marks.issue(user.id, input.watermark, input.watermark.frameCount);
            baseProjection = compatible;
          } else {
            const legacy =
              oldWatermarks[projection]!.valid(user.id, input.watermark) || (extended && oldWatermarks[compatible]!.valid(user.id, input.watermark));
            return legacy ? oldFormat(input.watermark.incarnation) : { invalid: true };
          }
        }
        if (base.incarnation !== incarnation) return reset("generation_changed");
        const latest = positions.head(scope);
        if (!latest) return reset("cursor_pruned");
        let head = latest;
        if (BigInt(base.seq) > BigInt(head.seq) || BigInt(head.through) > BigInt(seq)) return reset("cursor_ahead");
        const saved = base.seq === head.seq && base.metadataRevision === head.authorProof?.metadataRevision ? head : positions.find(scope, base);
        if (saved && saved.count !== base.frameCount) return { invalid: true };
        if (Math.max(base.frameCount, head.count) > MOBILE_CATALOG_MAX_BASELINE_FRAMES) return { snapshotOnly: "catalog_too_large", generation: incarnation };
        if (!pending && saved?.digest !== head.digest && input.baseline === undefined) return { retry: "baseline_required" };
        const baseAuthorProof = metadata && authors.read(sessionId, baseProjection, base);
        if (metadata) authors.subscribe(sessionId);
        const access = accessHead(user.id, user.role === "guest");
        if (pending && pending.batch.access !== access) {
          batches.delete(pending.batch.id);
          return { retry: "batch_changed" };
        }

        const grantsChanged = BigInt(access) > BigInt(head.through);
        const metadataSeq = metadata ? authors.sequence() : undefined;
        const proof = head.authorProof;
        const metadataSince = proof && metadataSeq !== proof.metadataSeq ? proof.metadataSeq : undefined;
        const key = JSON.stringify(scope);
        const accountWindow = JSON.stringify([user.id, incarnation]);
        const digestNow = Math.max(now, deferred?.resumeAt ?? 0);
        const window = evaluations.get(accountWindow);
        // The global marker may expire while this request waits behind another projection.
        // Carry only the unchecked journal position and retire it once this projection catches up.
        const through = writes.pending(user.id, incarnation, head.through, now) ?? deferred?.ownWriteThrough;
        const ownWrite = through && BigInt(through) > BigInt(head.through) ? through : undefined;
        const targetMark = () => marks.issue(user.id, { incarnation, seq: head.seq, metadataRevision: head.authorProof?.metadataRevision }, head.count);
        const wait = () => (window && !(ownWrite && !window.usedExtra) ? Math.max(0, window.until - digestNow) : 0);
        const defer = (waitFor: number) => ({ waitFor, resumeAt: digestNow + waitFor, ownWriteThrough: ownWrite });
        const evaluate = (baseline?: Map<string, number>) => {
          const active = window && window.until > digestNow ? window : undefined;
          const budget = active ?? { until: digestNow + CATALOG_DIGEST_INTERVAL_MS, usedExtra: false, unchangedGrant: false };
          if (active) budget.usedExtra = true;
          else evaluations.set(accountWindow, budget);
          const projected = reconcile(user, baseline, sidebar, sidebar === 2 ? JSON.stringify(extras(principal)) : undefined, metadata, extended);
          if (typeof projected === "string") return projected;
          const recorded = positions.record(scope, head, projected, seq);
          if (recorded.changed) observeMobileWatermark(db, current);
          // A redundant grant still costs an evaluation. Wait for the next slot
          // instead of hiding a subsequent visible edit until the next sync.
          else if (grantsChanged) budget.unchangedGrant = true;
          head = recorded;
          cacheFrames(user.id, key, head.digest, projected.frames, projected.bytes, now);
          return projected.comparison;
        };
        const snapshotOnly = (reason: "catalog_too_large" | "projection_budget"): Result =>
          pending ? { retry: "batch_changed" } : { snapshotOnly: reason, generation: incarnation };
        const readBaseline = () =>
          input.baseline !== undefined && input.baseline.length === Math.ceil((base.frameCount * MOBILE_CATALOG_FINGERPRINT_BYTES * 4) / 3)
            ? decodeBaseline(input.baseline)
            : undefined;
        const batchId = (target: MobileCatalogWatermark) =>
          createHmac("sha256", secrets[projection]!)
            .update(JSON.stringify([sessionId, base.proof, target.proof, input.baseline]))
            .digest("base64url")
            .slice(0, 22);
        const replay = (target: MobileCatalogWatermark) => {
          const batch = batches.get(batchId(target));
          return batch && batch.expiresAt > now && batch.access === access ? batch : undefined;
        };
        let baseline: ReturnType<typeof readBaseline>;
        const budgetDelay = comparisonDelay(user.id, now);
        // A previously verified difference can be throttled without looking at new events.
        if (budgetDelay !== undefined && !pending && saved?.digest !== head.digest && !replay(targetMark())) {
          return readBaseline() ? { retryAfter: budgetDelay } : { invalid: true };
        }
        let compared: Exclude<ReturnType<typeof evaluate>, string>;
        const possible =
          ownWrite ||
          BigInt(head.through) < BigInt(floor) ||
          changed(principal, head.through, seq, sidebar, metadataSince) ||
          (proof && (head.through !== seq || metadataSince !== undefined) && authors.possible(user, head.through, proof));
        if (possible || (metadata && !baseAuthorProof && saved?.digest === head.digest)) {
          const delay = wait();
          // A grant change may have removed access. A sync before opening a reminder
          // needs to observe it, even when another device used the allowance.
          if (delay) {
            const mustRefresh = pending || ownWrite || grantsChanged || window?.unchangedGrant || saved?.digest !== head.digest;
            return mustRefresh ? defer(delay) : result(principal, targetMark(), [], projection);
          }
          if (budgetDelay === undefined) baseline = readBaseline();
          const evaluated = evaluate(baseline ?? undefined);
          if (typeof evaluated === "string") return snapshotOnly(evaluated);
          compared = evaluated;
        } else {
          positions.scan(scope, head, seq, metadataSeq);
        }

        if (pending) {
          if (pending.batch.digest !== head.digest) {
            batches.delete(pending.batch.id);
            return { retry: "batch_changed" };
          }
          return page(principal, pending.batch, pending.after, input.limit, projection);
        }

        const remember = (mark: MobileCatalogWatermark) => {
          if (head.authorProof) authors.remember(sessionId, projection, mark, head.authorProof);
        };
        let target = targetMark();
        if (saved?.digest === head.digest) {
          if (baseProjection !== projection || base.proof !== target.proof || (metadata && !baseAuthorProof)) remember(target);
          return result(principal, target, [], projection);
        }
        if (input.baseline === undefined) return { retry: "baseline_required" };
        baseline ??= readBaseline();
        if (!baseline) return { invalid: true };
        const retry = replay(target);
        if (retry) return page(principal, retry, 0, input.limit, projection);
        if (budgetDelay !== undefined) return { retryAfter: budgetDelay };
        const cached = framesByAccount.get(user.id);
        if (!compared && cached?.key === key && cached.digest === head.digest && cached.expiresAt > now) {
          compared = compareCatalogFrames(cached.frames, baseline, sidebar, extended);
        }
        if (!compared) {
          const delay = wait();
          // The reader already knows their catalog changed. A quiet reply here would
          // make the device drop its own applied edit, so wait for the window instead.
          if (delay) return defer(delay);
          const evaluated = evaluate(baseline);
          if (typeof evaluated === "string") return snapshotOnly(evaluated);
          compared = evaluated!;
          target = targetMark();
        }
        takeComparison(user.id, now);
        if (compared.tooLarge) return reset("change_too_large");
        const id = batchId(target);
        remember(target);
        const readRevisions = sidebar ? revisions.forDelta({ userId: user.id, sessionId, incarnation }, extended) : null;
        const operations = readRevisions
          ? compared.operations.map((operation) => {
              const change = JSON.parse(operation) as MobileCatalogChange;
              if (change.type === "upsert" && change.entry.type === "page") change.revisions = readRevisions.page(change.entry);
              if (extended && change.type === "upsert" && change.entry.type === "sidebar" && change.entry.trash) {
                change.trashRevisions = readRevisions.trash(change.entry.trash.pages.map(({ id }) => id));
              }
              return JSON.stringify(change);
            })
          : compared.operations;
        const batch: Batch = { id, sessionId, userId: user.id, target, digest: head.digest, access, expiresAt: now + batchTtl, operations, projection };
        const first = page(principal, batch, 0, input.limit, projection);
        if (!first.more) return first;
        const retryAfter = retain(batch, now);
        return retryAfter === undefined ? first : { retryAfter };
      },
      { behavior: "immediate" },
    );
  }

  return { read, expire };
}
