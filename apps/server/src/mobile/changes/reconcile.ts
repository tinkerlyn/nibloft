import { hash } from "node:crypto";
import {
  MOBILE_CATALOG_FINGERPRINT_BYTES,
  MOBILE_CATALOG_MAX_BASELINE_FRAMES,
  mobileCatalogFingerprintInput,
  type MobileCatalogEntry,
  type MobileCatalogSidebarVersion,
} from "@nibloft/shared";
import type { Db } from "../../db/index.js";
import { catalogBindings, catalogEntriesFor, stageCatalogPages } from "../catalog/projection.js";
import { pageRevisionAccess } from "../catalog/revisions.js";
import { catalogProjection, catalogProjectionVariants, libraryMetadataBindings, libraryMetadataCheckpoints } from "../library/metadata.js";
import type { MobilePrincipal } from "../sessions/store.js";

// The existing SQLite projection serializes catalog frames. Only a bounded delta survives this transaction.
const maxCandidateVisits = 160_000;
const maxAncestorVisits = 1_000_000;
export const catalogChangesPageBytes = 512 * 1024;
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
      ${catalogEntriesFor(sidebar, metadata)} SELECT payload FROM entries LIMIT ${MOBILE_CATALOG_MAX_BASELINE_FRAMES + 1}
    `,
      )
      .pluck(),
  }));
  const authors = libraryMetadataCheckpoints(db);
  const clear = sqlite.prepare("DELETE FROM mobile_catalog_projection");

  return (
    user: MobilePrincipal["user"],
    baseline: Map<string, number>,
    sidebar: MobileCatalogSidebarVersion,
    sidebarExtras?: string,
    metadata = false,
    extended = false,
  ):
    | { operations: string[]; count: number; authorProof?: ReturnType<typeof authors.proof> }
    | "catalog_too_large"
    | "projection_budget"
    | "change_too_large" => {
    const bindings = catalogBindings(user);
    const { stage, read } = projectors[catalogProjection(sidebar, metadata)]!;
    // All real snapshot IDs are non-empty. A changes read has no pinned row dependencies.
    ancestorVisits = 0;
    candidateVisits = 0;
    try {
      stage.run({ ...bindings, snapshotId: "" });
      const mask = Buffer.alloc(Math.ceil(baseline.size / 8), 0xff);
      if (baseline.size % 8) mask[mask.length - 1] = (1 << (baseline.size % 8)) - 1;
      let removed = baseline.size;
      let count = 0;
      let upsertBytes = 0;
      const upserts: string[] = [];
      const metadataBindings = metadata ? libraryMetadataBindings(db, user) : undefined;
      const authorProof = metadata ? authors.proof(user, metadataBindings) : undefined;
      for (const payload of read.iterate({ ...bindings, ...metadataBindings, sidebarExtras })) {
        if (++count > MOBILE_CATALOG_MAX_BASELINE_FRAMES) return "catalog_too_large";
        const entry = JSON.parse(payload) as MobileCatalogEntry;
        const fingerprint = hash("sha256", mobileCatalogFingerprintInput(entry));
        const retained = baseline.get(fingerprint);
        if (retained !== undefined) {
          mask[retained >> 3]! &= ~(1 << (retained & 7));
          removed--;
          continue;
        }
        const operation = `{"type":"upsert","entry":${payload}}`;
        const proofBytes = sidebar && entry.type === "page" && (extended || pageRevisionAccess(entry).canEdit)
          ? (extended ? sidebarProofBytes : 640)
          : extended && entry.type === "sidebar" ? (entry.trash?.pages.length ?? 0) * 312 + 32 : 0;
        const bytes = Buffer.byteLength(operation) + 1 + proofBytes;
        upsertBytes += bytes;

        // Finish counting even after a delta overflow, so a permanently oversized
        // projection receives the snapshot-only status rather than a reset loop.
        if (upserts.length === maxUpserts || bytes > catalogChangesPageBytes || upsertBytes > maxUpsertBytes) {
          continue;
        }
        upserts.push(operation);
      }
      if (count !== upserts.length + baseline.size - removed) return "change_too_large";
      if (!removed) return { operations: upserts, count, authorProof };
      return { operations: [JSON.stringify({ type: "remove", mask: mask.toString("base64url") }), ...upserts], count, authorProof };
    } catch (error) {
      if (error === budgetExceeded) return "projection_budget";
      throw error;
    } finally {
      clear.run();
    }
  };
}
