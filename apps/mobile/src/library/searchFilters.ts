import type { DatabaseRow } from "../reuse/database";
import { editedSinceTime, type SearchFilters } from "../reuse/search";

export function savedSearchConditions(filters: SearchFilters, now = Date.now()) {
  const conditions: string[] = [];
  const args: (string | number)[] = [];
  if (filters.workspaceId) {
    conditions.push("f.frame ->> 'workspaceId' = ?");
    args.push(filters.workspaceId);
  }
  if (filters.kind === "file") conditions.push("e.source = 'annotation' AND e.locator ->> 'file' IS NOT NULL");
  else if (filters.kind) {
    conditions.push("f.frame ->> 'kind' = ? AND e.source <> 'annotation'");
    args.push(filters.kind);
  }
  if (filters.databaseId) {
    conditions.push("f.frame ->> 'parentId' = ? AND f.frame ->> 'kind' = 'row'");
    args.push(filters.databaseId);
  }
  if (filters.authorId) {
    // The catalog deliberately omits author IDs. Use the exact ID when a current
    // database projection supplies it, and never infer identity from a name.
    conditions.push(`e.source <> 'annotation' AND EXISTS (
      SELECT 1 FROM database_frames df JOIN database_selections ds ON ds.key = df.selection
      JOIN sync_catalog c ON c.session = ds.session AND c.watermark ->> 'incarnation' = ds.generation
      WHERE df.source = f.frame ->> 'parentId' AND df.kind = 'row' AND df.subject = e.page_id
        AND ds.state IS NOT NULL AND df.body ->> '$.row.createdBy' = ?
    )`);
    args.push(filters.authorId);
  }
  if (filters.editedSince) {
    const since = editedSinceTime(filters.editedSince, now);
    if (since !== null) {
      conditions.push("e.source <> 'annotation' AND unixepoch(f.frame ->> '$.library.updatedAt', 'subsec') * 1000 >= ?");
      args.push(since);
    }
  }
  return { sql: conditions.join(" AND ") || "1", args };
}

/** The same filters for a row found by its key, which its database's copy describes: most rows aren't in the catalog. */
export function keyMatchFits(filters: SearchFilters, { databaseId, row, workspaceId }: { databaseId: string; row: DatabaseRow; workspaceId?: string }, now = Date.now()) {
  if (filters.kind && filters.kind !== "row") return false;
  if (filters.workspaceId && filters.workspaceId !== workspaceId) return false;
  if (filters.databaseId && filters.databaseId !== databaseId) return false;
  if (filters.authorId && filters.authorId !== row.createdBy) return false;
  const since = filters.editedSince ? editedSinceTime(filters.editedSince, now) : null;
  return since === null || Date.parse(row.updatedAt) >= since;
}
