import { closeSync, openSync, writeSync } from "node:fs";
import { t } from "@nibloft/shared";
import type { Db } from "./db/index.js";
import { HttpError } from "./http.js";
import { requirePageRole } from "./permissions.js";
import { itemId, scopesInOrder, surfaceHead } from "./surface-store.js";

export const SURFACE_ARCHIVE_SUFFIX = ".nibloft-surface.json";
export const isSurfaceArchiveName = (name: string) => name.toLowerCase().endsWith(SURFACE_ARCHIVE_SUFFIX);
export const SURFACE_ARCHIVE_VERSION = 1;
export const SURFACE_ARCHIVE_MAX_BYTES = 512 * 1024 * 1024;

interface ArchiveRow {
  id: Buffer;
  type: string;
  orderKey: string;
  payload: string | null;
  data: Buffer | null;
  createdAt: number;
}

export function stageSurfaceArchive(db: Db, userId: string, pageId: string, destination: string, chargeBytes?: (n: number) => void) {
  const fd = openSync(destination, "wx", 0o600);
  try {
    db.transaction((tx) => {
      const { page } = requirePageRole(tx, userId, pageId, "viewer");
      const head = surfaceHead(tx, page);
      if (head.schemaVersion !== 1) {
        throw new HttpError(409, "unsupported_surface_version", t("error.surfaceUnsupportedVersion"), { schemaVersion: head.schemaVersion });
      }
      const scopes = scopesInOrder(tx, head.pk, true);
      if (
        !scopes.length ||
        (head.pageType === "whiteboard" && (scopes.length !== 1 || scopes[0].kind !== "board" || scopes[0].id !== pageId)) ||
        (head.pageType === "notebook" && scopes.some((scope) => scope.kind !== "sheet" || scope.height === null || scope.paper === null))
      ) {
        throw new Error("Cannot export an invalid surface");
      }
      const header = JSON.stringify({
        format: "nibloft-surface",
        version: SURFACE_ARCHIVE_VERSION,
        pageId,
        pageType: head.pageType,
        title: page.title,
        exportedAt: new Date().toISOString(),
        scopes: scopes.map(({ id, kind, orderKey, height, paper }) => ({ id, kind, order: orderKey, height, paper })),
      });
      const write = (value: string) => {
        const bytes = Buffer.from(value);
        chargeBytes?.(bytes.length);
        let offset = 0;
        while (offset < bytes.length) offset += writeSync(fd, bytes, offset, bytes.length - offset);
      };
      write(header.slice(0, -1) + ',"items":[');
      const rows = db.$client.prepare(`
        SELECT id, type, order_key AS orderKey, payload, data, created_at AS createdAt
        FROM surface_items WHERE head = ? AND scope = ? AND deleted_at IS NULL
        ORDER BY order_key, id
      `);
      let count = 0;
      for (const scope of scopes) {
        for (const row of rows.iterate(head.pk, scope.pk) as Iterable<ArchiveRow>) {
          if (!row.payload || (row.type === "stroke" && !row.data)) throw new Error("Surface item lacks live content");
          const payload = JSON.parse(row.payload);
          if (row.data) payload.data = row.data.toString("base64");
          const item = {
            id: itemId(row.id),
            scopeId: scope.id,
            type: row.type,
            order: row.orderKey,
            payload,
            createdAt: new Date(row.createdAt).toISOString(),
          };
          write((count++ ? "," : "") + JSON.stringify(item));
        }
      }
      write("]}");
    });
  } finally {
    closeSync(fd);
  }
}
