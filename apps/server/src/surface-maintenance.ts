import { and, asc, eq, gt, isNull, lte, or, sql } from "drizzle-orm";
import type { FastifyBaseLogger } from "fastify";
import type { Db, DbLike } from "./db/index.js";
import { pages, surfaceHeads } from "./db/schema.js";
import { nextSurfaceNumber, RETENTION_MS, scopesInOrder } from "./surface-store.js";

export function purgeSurfaces(db: Db, now = Date.now()) {
  const cutoff = now - RETENTION_MS;
  // Only the expired rows are read here, through the age indexes. (A UNION of the three would sort by head and walk
  // the whole item index.) `items` says whether a head has expired item tombstones.
  const affected = db.$client
    .prepare(
      `
    SELECT head, max(items) AS items FROM (
      SELECT head, 1 AS items FROM surface_items WHERE deleted_at <= ?
      UNION ALL SELECT head, 0 FROM surface_scopes WHERE deleted_at <= ?
      UNION ALL SELECT head, 0 FROM surface_receipts WHERE created_at <= ?
    ) GROUP BY head
  `,
    )
    .all(cutoff, cutoff, cutoff) as { head: number; items: number }[];
  const purge = db.$client.transaction((pk: number, expiredItems: boolean) => {
    const head = db.select().from(surfaceHeads).where(eq(surfaceHeads.pk, pk)).get();
    if (!head) return;
    const doomedScopes = "SELECT pk FROM surface_scopes WHERE head = @pk AND deleted_at <= @cutoff";
    const doomedItems = `head = @pk AND (deleted_at <= @cutoff OR scope IN (${doomedScopes}))`;
    const params = { pk, cutoff };
    const scopes = db.$client
      .prepare("SELECT count(*) AS count, coalesce(max(seq), 0) AS seq FROM surface_scopes WHERE head = @pk AND deleted_at <= @cutoff")
      .get(params) as { count: number; seq: number };
    // A head whose only expired rows are receipts (the usual hourly case) is not walked item by item.
    const items =
      expiredItems || scopes.count
        ? (db.$client
            .prepare(
              `
      SELECT count(*) AS count, coalesce(max(seq), 0) AS seq,
        coalesce(sum(CASE WHEN deleted_at IS NULL THEN length(CAST(payload AS BLOB)) + coalesce(length(data), 0) + 128 ELSE 0 END), 0) AS bytes
      FROM surface_items WHERE ${doomedItems}
    `,
            )
            .get(params) as { count: number; seq: number; bytes: number })
        : { count: 0, seq: 0, bytes: 0 };
    const receipts = db.$client
      .prepare("SELECT count(*) AS count, coalesce(max(seq), 0) AS seq FROM surface_receipts WHERE head = @pk AND created_at <= @cutoff")
      .get(params) as { count: number; seq: number };
    if (!items.count && !scopes.count && !receipts.count) return;
    if (items.count) {
      db.$client.prepare(`INSERT INTO surface_retired_items (head, id) SELECT head, id FROM surface_items WHERE ${doomedItems}`).run(params);
      db.$client.prepare(`DELETE FROM surface_items WHERE ${doomedItems}`).run(params);
    }
    if (scopes.count) {
      db.$client
        .prepare("INSERT INTO surface_retired_scopes (head, id) SELECT head, id FROM surface_scopes WHERE head = @pk AND deleted_at <= @cutoff")
        .run(params);
      db.$client.prepare("DELETE FROM surface_scopes WHERE head = @pk AND deleted_at <= @cutoff").run(params);
    }
    if (receipts.count) db.$client.prepare("DELETE FROM surface_receipts WHERE head = @pk AND created_at <= @cutoff").run(params);
    db.update(surfaceHeads)
      .set({
        seq: nextSurfaceNumber(head.seq),
        lowWater: Math.max(head.lowWater, items.seq, scopes.seq, receipts.seq),
        retainedBytes: head.retainedBytes - items.bytes,
        retainedScopes: head.retainedScopes - scopes.count,
        receiptCount: head.receiptCount - receipts.count,
        updatedAt: new Date(now),
      })
      .where(eq(surfaceHeads.pk, pk))
      .run();
  });
  for (const { head, items } of affected) purge.immediate(head, items === 1);
}

function surfaceText(db: Db, tx: DbLike, head: number) {
  const parts: string[] = [];
  let remaining = 64 * 1024;
  const query = db.$client.prepare(`
    SELECT json_extract(payload, '$.text') AS text
    FROM surface_items WHERE head = ? AND scope = ? AND deleted_at IS NULL AND type IN ('text', 'sticky')
    ORDER BY order_key, id
  `);
  for (const scope of scopesInOrder(tx, head, true)) {
    for (const { text } of query.iterate(head, scope.pk) as Iterable<{ text: string }>) {
      const prefix = parts.length ? "\n" : "";
      const value = prefix + text;
      let end = 0;
      for (const scalar of value) {
        remaining -= Buffer.byteLength(scalar);
        if (remaining < 0) return parts.join("") + value.slice(0, end);
        end += scalar.length;
      }
      parts.push(value);
    }
  }
  return parts.join("");
}

export function projectSurfaceText(db: Db, after = 0, now = Date.now()) {
  const eligible = or(isNull(surfaceHeads.textIndexedAt), lte(surfaceHeads.textIndexedAt, new Date(now - 60_000)));
  const select = (after: number, limit: number) =>
    db
      .select({ pk: surfaceHeads.pk })
      .from(surfaceHeads)
      .where(and(sql`text_dirty = 1`, eligible, gt(surfaceHeads.pk, after)))
      .orderBy(asc(surfaceHeads.pk))
      .limit(limit)
      .all();
  const project = (pk: number) =>
    db.transaction(
      (tx) => {
        const row = tx
          .select({ pageId: surfaceHeads.pageId })
          .from(surfaceHeads)
          .where(and(eq(surfaceHeads.pk, pk), sql`text_dirty = 1`, eligible))
          .get();
        if (!row) return;
        const contentText = surfaceText(db, tx, pk);
        tx.update(pages)
          .set({ contentText })
          .where(and(eq(pages.id, row.pageId), sql`coalesce(${pages.contentText}, '') <> ${contentText}`))
          .run();
        tx.update(surfaceHeads)
          .set({ textDirty: false, textIndexedAt: new Date(now) })
          .where(eq(surfaceHeads.pk, pk))
          .run();
      },
      { behavior: "immediate" },
    );
  const first = select(after, 20);
  const wrapped = first.length < 20 && after > 0 ? select(0, 20 - first.length).filter((row) => row.pk <= after) : [];
  const batch = [...first, ...wrapped];
  for (const { pk } of batch) project(pk);
  return batch.at(-1)?.pk ?? 0;
}

export function startSurfaceMaintenance(db: Db, log: FastifyBaseLogger) {
  purgeSurfaces(db);
  let after = 0;
  const text = setInterval(() => {
    try {
      after = projectSurfaceText(db, after);
    } catch (error) {
      log.warn({ error }, "Could not update surface search text");
    }
  }, 5000).unref();
  const purge = setInterval(() => {
    try {
      purgeSurfaces(db);
    } catch (error) {
      log.warn({ error }, "Could not purge expired surface history");
    }
  }, 60 * 60_000).unref();
  return () => {
    clearInterval(text);
    clearInterval(purge);
  };
}
