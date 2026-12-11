import { hash } from "node:crypto";
import {
  MOBILE_CATALOG_FINGERPRINT_BYTES,
  MOBILE_CATALOG_MAX_BASELINE_FRAMES,
  mobileCatalogFingerprintInput,
  type MobileCatalogEntry,
  type MobileCatalogSidebarVersion,
} from "@nibloft/shared";
import type { Db } from "../../db/index.js";
import { catalogBindings, catalogEntriesFor, catalogEntryOrder, stageCatalogPages } from "../catalog/projection.js";
import { catalogProjectionDigest } from "../catalog/positions.js";
import { pageRevisionAccess } from "../catalog/revisions.js";
import { catalogProjection, catalogProjectionVariants, libraryMetadataBindings, libraryMetadataCheckpoints } from "../library/metadata.js";
import type { MobilePrincipal } from "../sessions/store.js";

// The existing SQLite projection serializes catalog frames. Only a bounded delta survives this transaction.
const maxCandidateVisits = 160_000;
const maxAncestorVisits = 1_000_000;
export const catalogChangesPageBytes = 512 * 1024;
// Only the latest evaluated projection is cached by the store. A larger honest
// baseline can still be reconciled in one streaming pass.
const maxCachedProjectionBytes = 32 * 1024 * 1024;
const maxUpserts = 10_000;
const maxUpsertBytes = 4 * 1024 * 1024;
// At most five field tokens of 163 bytes each, with their JSON keys.
const sidebarProofBytes = 920;

export function decodeBaseline(baseline: string) {
  const packed = Buffer.from(baseline, "base64url");
  if (packed.length % MOBILE_CATALOG_FINGERPRINT_BYTES || packed.toString("base64url") !== baseline) return null;
  const keys = new Map<string, number>();
  for (let i = 0; i < packed.length; i += MOBILE_CATALOG_FINGERPRINT_BYTES) {
    const key = packed.toString("hex", i, i + MOBILE_CATALOG_FINGERPRINT_BYTES);
    if (keys.has(key)) return null;
    keys.set(key, keys.size);
  }
  return keys;
}

function catalogComparison(baseline: Map<string, number>, sidebar: MobileCatalogSidebarVersion, extended: boolean) {
  const size = baseline.size;
  const mask = Buffer.alloc(Math.ceil(size / 8), 0xff);
  if (size % 8) mask[mask.length - 1] = (1 << (size % 8)) - 1;
  let removed = size;
  let upsertBytes = 0;
  const upserts: string[] = [];
  return {
    add(payload: string, entry: MobileCatalogEntry) {
      const fingerprint = hash("sha256", mobileCatalogFingerprintInput(entry));
      const retained = baseline.get(fingerprint);
      if (retained !== undefined) {
        mask[retained >> 3]! &= ~(1 << (retained & 7));
        removed--;
        return;
      }
      const operation = `{"type":"upsert","entry":${payload}}`;
      const proofBytes =
        sidebar && entry.type === "page" && (extended || pageRevisionAccess(entry).canEdit)
          ? extended
            ? sidebarProofBytes
            : 640
          : extended && entry.type === "sidebar"
            ? (entry.trash?.pages.length ?? 0) * 312 + 32
            : 0;
      const bytes = Buffer.byteLength(operation) + 1 + proofBytes;
      upsertBytes += bytes;
      if (upserts.length < maxUpserts && bytes <= catalogChangesPageBytes && upsertBytes <= maxUpsertBytes) upserts.push(operation);
    },
    finish(count: number) {
      const tooLarge = count !== upserts.length + size - removed;
      if (removed) upserts.unshift(JSON.stringify({ type: "remove", mask: mask.toString("base64url") }));
      return { operations: upserts, tooLarge };
    },
  };
}

export function compareCatalogFrames(frames: string[], baseline: Map<string, number>, sidebar: MobileCatalogSidebarVersion, extended: boolean) {
  const comparison = catalogComparison(baseline, sidebar, extended);
  for (const payload of frames) comparison.add(payload, JSON.parse(payload) as MobileCatalogEntry);
  return comparison.finish(frames.length);
}

export function createCatalogReconciler(db: Db) {
  const sqlite = db.$client;
  const budgetExceeded = new Error("Catalog projection work budget exceeded.");
  let ancestorVisits = 0;
  let candidateVisits = 0;
  sqlite.function("mobile_changes_ancestor_step", (_pageId: string) => {
    if (++ancestorVisits > maxAncestorVisits) throw budgetExceeded;
    return 1;
  });
  sqlite.function("mobile_changes_candidate_step", (_pageId: string) => {
    if (++candidateVisits > maxCandidateVisits) throw budgetExceeded;
    return 1;
  });
  const projectors = catalogProjectionVariants.map(({ sidebar, metadata }) => ({
    stage: sqlite.prepare(stageCatalogPages("mobile_changes_ancestor_step", "mobile_changes_candidate_step", sidebar > 0)),
    read: sqlite
      .prepare<ReturnType<typeof catalogBindings> & { sidebarExtras?: string }, string>(
        `
      ${catalogEntriesFor(sidebar, metadata)} SELECT payload FROM entries ORDER BY ${catalogEntryOrder} LIMIT ${MOBILE_CATALOG_MAX_BASELINE_FRAMES + 1}
    `,
      )
      .pluck(),
  }));
  const authors = libraryMetadataCheckpoints(db);
  const clear = sqlite.prepare("DELETE FROM mobile_catalog_projection");

  return (
    user: MobilePrincipal["user"],
    baseline: Map<string, number> | undefined,
    sidebar: MobileCatalogSidebarVersion,
    sidebarExtras?: string,
    metadata = false,
    extended = false,
  ) => {
    const bindings = catalogBindings(user);
    const { stage, read } = projectors[catalogProjection(sidebar, metadata)]!;
    // All real snapshot IDs are non-empty. A changes read has no pinned row dependencies.
    ancestorVisits = 0;
    candidateVisits = 0;
    try {
      stage.run({ ...bindings, snapshotId: "" });
      const comparison = baseline && catalogComparison(baseline, sidebar, extended);
      const projectionDigest = catalogProjectionDigest(metadata);
      let frames: string[] | undefined = [];
      let bytes = 0;
      let count = 0;
      const metadataBindings = metadata ? libraryMetadataBindings(db, user) : undefined;
      const authorProof = metadata ? authors.proof(user, metadataBindings) : undefined;
      for (const payload of read.iterate({ ...bindings, ...metadataBindings, sidebarExtras })) {
        if (++count > MOBILE_CATALOG_MAX_BASELINE_FRAMES) return "catalog_too_large" as const;
        const entry = metadata || baseline ? (JSON.parse(payload) as MobileCatalogEntry) : undefined;
        projectionDigest.add(payload, entry);
        comparison?.add(payload, entry!);
        if (frames) {
          bytes += Buffer.byteLength(payload) + 32;
          if (bytes > maxCachedProjectionBytes) frames = undefined;
          else frames.push(payload);
        }
      }
      return { comparison: comparison?.finish(count), frames, ...projectionDigest.finish(), authorProof };
    } catch (error) {
      if (error === budgetExceeded) return "projection_budget" as const;
      throw error;
    } finally {
      clear.run();
    }
  };
}
