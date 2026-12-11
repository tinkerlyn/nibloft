import { hash } from "node:crypto";
import {
  MOBILE_CATALOG_FINGERPRINT_VERSION,
  mobileCatalogChangesSchema,
  mobileCatalogFingerprintInput,
  mobileCatalogSnapshotSchema,
  type MobileCatalogChange,
  type MobileCatalogEntry,
  type MobileCatalogWatermark,
  type MobileCatalogChangesInput,
  type MobileCatalogChanges,
} from "@nibloft/shared";
import { expect, vi } from "vitest";
import { CATALOG_DIGEST_INTERVAL_MS } from "../../src/mobile/changes/store.js";
import { ok } from "./mobile-catalog.js";
import type { Client } from "../helpers.js";

export const changesPath = "/api/mobile/v1/catalog/changes";
export const snapshotPath = "/api/mobile/v1/catalog/snapshot";

export function advanceCatalogDigestWindow() {
  const now = Date.now();
  vi.spyOn(Date, "now").mockReturnValue(now + CATALOG_DIGEST_INTERVAL_MS);
}

export interface Replica {
  watermark: MobileCatalogWatermark;
  entries: MobileCatalogEntry[];
}

export function baselineOf(entries: MobileCatalogEntry[]) {
  return Buffer.concat(entries.map((entry) => hash("sha256", mobileCatalogFingerprintInput(entry), "buffer"))).toString("base64url");
}

export function entryKey(entry: MobileCatalogEntry) {
  switch (entry.type) {
    case "space":
    case "page":
      return `${entry.type}:${entry.id}`;
    case "favorite":
    case "recent":
      return `${entry.type}:${entry.pageId}`;
    case "sidebar":
      return entry.type;
  }
}

export function applyChanges(entries: MobileCatalogEntry[], changes: MobileCatalogChange[]) {
  const local = new Map(entries.map((entry) => [entryKey(entry), entry]));
  for (const change of changes) {
    if (change.type === "upsert") {
      local.set(entryKey(change.entry), change.entry);
    } else {
      const mask = Buffer.from(change.mask, "base64url");
      expect(mask).toHaveLength(Math.ceil(entries.length / 8));
      for (const [index, entry] of entries.entries()) {
        if (mask[index >> 3]! & (1 << (index & 7))) local.delete(entryKey(entry));
      }
    }
  }
  return [...local.values()];
}

export function ordered(entries: MobileCatalogEntry[]) {
  return [...entries].sort((a, b) => entryKey(a).localeCompare(entryKey(b)));
}

export async function snapshot(anon: Client, headers: Record<string, string>, limit = 500): Promise<Replica> {
  const entries: MobileCatalogEntry[] = [];
  let cursor: string | null = null;
  let watermark: MobileCatalogWatermark | undefined;
  do {
    const url = `${snapshotPath}?limit=${limit}${cursor ? `&cursor=${cursor}` : ""}`;
    const body = mobileCatalogSnapshotSchema.parse(ok(await anon.request("GET", url, undefined, headers)));
    watermark ??= body.watermark;
    expect(body.watermark).toEqual(watermark);
    entries.push(...body.entries);
    cursor = body.nextCursor;
  } while (cursor);
  return { entries, watermark: watermark! };
}

export async function pull(anon: Client, headers: Record<string, string>, replica: Replica, randomLimit: () => number) {
  let input: MobileCatalogChangesInput = {
    fingerprintVersion: MOBILE_CATALOG_FINGERPRINT_VERSION,
    watermark: replica.watermark,
    baseline: baselineOf(replica.entries),
    limit: randomLimit(),
  };
  const changes: MobileCatalogChange[] = [];
  const responses: string[] = [];
  let body: MobileCatalogChanges;
  do {
    const response = await anon.post(changesPath, input, headers);
    responses.push(response.body);
    body = mobileCatalogChangesSchema.parse(ok(response));
    changes.push(...body.changes);
    input = { fingerprintVersion: MOBILE_CATALOG_FINGERPRINT_VERSION, cursor: body.cursor, limit: randomLimit() };
    expect(body.watermark === null).toBe(body.more);
  } while (body.more);
  expect(changes.slice(1).every((operation) => operation.type !== "remove")).toBe(true);
  return { entries: applyChanges(replica.entries, changes), watermark: body.watermark!, changes, responses, cursor: body.cursor };
}
