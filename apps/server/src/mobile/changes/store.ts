import { randomBytes } from "node:crypto";
import {
  MOBILE_CATALOG_FINGERPRINT_BYTES,
  MOBILE_CATALOG_FINGERPRINT_VERSION,
  MOBILE_CATALOG_MAX_BASELINE_FRAMES,
  type MobileCatalogClock,
  type MobileCatalogChange,
  type MobileCatalogSidebarVersion,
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
import { catalogProbeCheckpoints } from "./probes.js";
import { catalogRelevance } from "./relevance.js";
import { catalogWatermarks } from "./watermark.js";
import { catalogChangesPageBytes, createCatalogReconciler, decodeBaseline } from "./reconcile.js";
import { catalogProjection, catalogProjectionSecrets, libraryMetadataCheckpoints } from "../library/metadata.js";
import { catalogRevisionReader } from "../catalog/revisions.js";
import { catalogSidebarExtras } from "../catalog/extras.js";
import { catalogTrash } from "../catalog/trash.js";

const batchTtl = 5 * 60_000;
const maxBatches = 16;
const maxAccountBatches = 2;

interface Batch {
  id: string;
  sessionId: string;
  userId: string;
  base: MobileCatalogWatermark;
  target: MobileCatalogWatermark;
  expiresAt: number;
  operations: string[];
  extended: boolean;
  projection: number;
}

type Result =
  | MobileCatalogChanges
  | { reset: MobileCatalogChangesReset["reason"]; generation: string }
  | { retry: MobileCatalogChangesRetry["reason"] }
  | { snapshotOnly: "catalog_too_large" | "projection_budget"; generation: string }
  | { invalid: true }
  | { retryAfter: number };

type PreparedResult = Result | { batch: Batch; first: MobileCatalogChanges };

function resetCheck(base: MobileCatalogClock, current: CatalogClock, through = base.seq): MobileCatalogChangesReset["reason"] | null {
  if (base.incarnation !== current.incarnation) return "generation_changed";
  if (BigInt(through) < BigInt(current.floor)) return "cursor_pruned";
  if (BigInt(base.seq) > BigInt(current.seq)) return "cursor_ahead";
  return null;
}

export function createCatalogChangesStore(db: Db, secret: string) {
  const sqlite = db.$client;
  const clock = sqlite.prepare<[], CatalogClock>(catalogClockQuery);
  const secrets = catalogProjectionSecrets(secret);
  const cursors = secrets.map(catalogCursors);
  const extras = catalogSidebarExtras(db, catalogTrash(db, secret));
  const reconcile = createCatalogReconciler(db);
  const batches = new Map<string, Batch>();
  const watermarks = secrets.map(catalogWatermarks);
  const revisions = catalogRevisionReader(db, secret);
  const changed = catalogRelevance(sqlite);
  const authors = libraryMetadataCheckpoints(db);
  const checkpoints = secrets.map((_, projection) => catalogProbeCheckpoints(sqlite, projection));
  const comparisons = new Map<string, { until: number; count: number }>();

  function takeComparison(userId: string, now: number) {
    const budget = comparisons.get(userId);
    if (!budget || budget.until <= now) {
      comparisons.set(userId, { until: now + 60_000, count: 1 });
      return;
    }
    if (budget.count >= 10) return Math.ceil((budget.until - now) / 1000);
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

  function page(
    principal: MobilePrincipal,
    batch: Batch,
    after: number,
    limit: number,
    sidebar: MobileCatalogSidebarVersion,
    projection: number,
  ): MobileCatalogChanges {
    const changes: MobileCatalogChange[] = [];
    const readRevisions = sidebar
      ? revisions.forDelta({ userId: principal.user.id, sessionId: principal.sessionId, incarnation: batch.target.incarnation }, batch.extended)
      : null;
    let bytes = 0;
    for (let i = after; i < Math.min(after + limit, batch.operations.length); i++) {
      const operation = batch.operations[i]!;
      const change = JSON.parse(operation) as MobileCatalogChange;
      if (readRevisions && change.type === "upsert" && change.entry.type === "page") {
        change.revisions = readRevisions.page(change.entry);
      }
      if (readRevisions && batch.extended && change.type === "upsert" && change.entry.type === "sidebar" && change.entry.trash) {
        change.trashRevisions = readRevisions.trash(change.entry.trash.pages.map(({ id }) => id));
      }
      const withProofs = change.type === "upsert" && (change.revisions || change.trashRevisions);
      bytes += Buffer.byteLength(withProofs ? JSON.stringify(change) : operation) + 1;
      if (bytes > catalogChangesPageBytes) break;
      changes.push(change);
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

  function prepare(authorize: (tx: DbLike) => MobilePrincipal, input: MobileCatalogChangesInput): PreparedResult {
    return db.transaction((tx): PreparedResult => {
      const principal = authorize(tx);
      const { incarnation, seq, floor } = clock.get()!;
      const current = { incarnation, seq };
      const now = Date.now();
      const sidebar = input.sidebarVersion ?? 0;
      const metadata = input.libraryMetadata === 1;
      const extended = !!input.extendedRevisions;
      if (extended && !sidebar) return { invalid: true };
      const projection = catalogProjection(sidebar, metadata, extended);
      // S19 clients can opt in to revision fields using an existing baseline of identical catalog entries.
      const compatible = catalogProjection(sidebar, metadata);
      const metadataSeq = metadata ? authors.sequence() : undefined;
      const positions = cursors[projection]!;
      const marks = watermarks[projection]!;
      let base: MobileCatalogWatermark;
      let baseProjection = projection;
      if ("cursor" in input) {
        let position = positions.read(principal, input.cursor);
        if (!position && extended) {
          const previous = cursors[compatible]!.read(principal, input.cursor);
          if (previous && "seq" in previous) {
            position = previous;
            baseProjection = compatible;
          }
        }
        if (!position) return { invalid: true };
        if (incarnation !== input.cursor.generation) return { reset: "generation_changed", generation: incarnation };
        if ("batchId" in position) {
          if (input.baseline !== undefined) return { invalid: true };
          const batch = batches.get(position.batchId);
          if (!batch || batch.expiresAt <= now) {
            batches.delete(position.batchId);
            return { retry: "batch_unavailable" };
          }
          const reset = resetCheck(batch.base, { ...current, floor }, batch.target.seq);
          if (reset) return { reset, generation: incarnation };
          // Never send another frozen frame once a relevant event could have changed its authorization.
          const proof = metadata && authors.read(principal.sessionId, projection, batch.target);
          if (
            BigInt(seq) < BigInt(batch.target.seq) ||
            changed(principal, batch.target.seq, seq, sidebar, proof && proof.metadataSeq !== metadataSeq ? proof.metadataSeq : undefined) ||
            (metadata && (!proof || authors.changed(principal.user, batch.target.seq, proof)))
          ) {
            batches.delete(batch.id);
            return { retry: "batch_changed" };
          }
          if (batch.projection !== projection || batch.extended !== extended) return { invalid: true };
          return page(principal, batch, position.after, input.limit, sidebar, projection);
        }
        base = marks.issue(principal.user.id, { incarnation: input.cursor.generation, ...position }, position.frameCount);
      } else {
        if (marks.valid(principal.user.id, input.watermark)) base = input.watermark;
        else if (extended && watermarks[compatible]!.valid(principal.user.id, input.watermark)) {
          base = marks.issue(principal.user.id, input.watermark, input.watermark.frameCount);
          baseProjection = compatible;
        } else return { invalid: true };
      }

      const probes = checkpoints[projection]!;
      const through = probes.through(principal.sessionId, principal.user.id, base, seq, floor);
      const reset = resetCheck(base, { ...current, floor }, through);
      if (reset) return { reset, generation: incarnation };
      const proof = metadata && authors.read(principal.sessionId, baseProjection, base);
      if (metadata && !proof) return { reset: "cursor_pruned", generation: incarnation };
      if (
        !changed(principal, through, seq, sidebar, proof && proof.metadataSeq !== metadataSeq ? proof.metadataSeq : undefined) &&
        !(proof && authors.changed(principal.user, through, proof))
      ) {
        probes.advance(principal.sessionId, base, through, seq);
        if (proof && baseProjection !== projection) authors.remember(principal.sessionId, projection, base, proof);
        return result(principal, base, [], projection);
      }
      if (base.frameCount > MOBILE_CATALOG_MAX_BASELINE_FRAMES) return { snapshotOnly: "catalog_too_large", generation: incarnation };
      if (input.baseline === undefined) return { retry: "baseline_required" };
      if (input.baseline.length !== Math.ceil((base.frameCount * MOBILE_CATALOG_FINGERPRINT_BYTES * 4) / 3)) return { invalid: true };
      const baseline = decodeBaseline(input.baseline);
      if (!baseline) return { invalid: true };
      const budgetDelay = takeComparison(principal.user.id, now);
      if (budgetDelay !== undefined) return { retryAfter: budgetDelay };
      const compared = reconcile(principal.user, baseline, sidebar, sidebar === 2 ? JSON.stringify(extras(principal)) : undefined, metadata, extended);
      if (compared === "change_too_large") return { reset: compared, generation: incarnation };
      if (typeof compared === "string") return { snapshotOnly: compared, generation: incarnation };
      const batch: Batch = {
        id: randomBytes(16).toString("base64url"),
        sessionId: principal.sessionId,
        userId: principal.user.id,
        base,
        target: marks.issue(principal.user.id, { ...current, metadataRevision: compared.authorProof?.metadataRevision }, compared.count),
        expiresAt: now + batchTtl,
        operations: compared.operations,
        extended,
        projection,
      };
      if (compared.authorProof) authors.remember(principal.sessionId, projection, current, compared.authorProof);
      return { batch, first: page(principal, batch, 0, input.limit, sidebar, projection) };
    });
  }

  function read(authorize: (tx: DbLike) => MobilePrincipal, input: MobileCatalogChangesInput): Result {
    const prepared = prepare(authorize, input);
    if ("batch" in prepared) {
      const { batch, first } = prepared;
      try {
        // Publish the target before exposing a cursor or replacing an existing batch.
        observeMobileWatermark(db, batch.target);
      } catch (error) {
        const budget = comparisons.get(batch.userId)!;
        budget.count--;
        throw error;
      }
      if (!first.more) return first;
      const retryAfter = retain(batch, Date.now());
      return retryAfter === undefined ? first : { retryAfter };
    }
    if ("watermark" in prepared && prepared.watermark) observeMobileWatermark(db, prepared.watermark);
    return prepared;
  }

  return { read, expire };
}
