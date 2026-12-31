import { randomUUID } from "node:crypto";
import { and, eq, isNull, sql } from "drizzle-orm";
import { alias } from "drizzle-orm/sqlite-core";
import { atLeast, t, withPageTitles, type SyncedBlockInfo, type SyncedBlockSummary } from "@nibloft/shared";
import type { Db } from "./db/index.js";
import { pages } from "./db/schema.js";
import { documentPageLabels } from "./item-links.js";
import { documentPageTitles, getChain, getPageRole, isTrashed, memberWorkspaceIds, pageReader, roleFromChain, sharedSpaces } from "./permissions.js";
import { assertDocumentBody } from "./page-types.js";
import { nextPosition } from "./pages.js";
import { prosemirrorToText, readContent, readStoredContents, writeContent, type Collab, type ProseMirrorNode } from "./collab.js";

/**
 * Synced blocks: the same blocks shown in several pages.
 *
 * The content lives in a hidden page of its own (kind "block"), child of the page where the block was made, so that
 * live editing, history, permissions and the trash work as for any page. Each page that shows it
 * holds a node `syncedBlock { sourceId }`, whose view edits that hidden page. Reading a copy needs access to the page
 * where the content lives: anyone else sees "No access to this content".
 */
export const SYNCED_NODE = "syncedBlock";

/** Creates the hidden page of a new synced block under `hostId`, with `content` (blocks of the editor's JSON). */
export async function createSyncedBlock(
  collab: Collab,
  db: Db,
  host: Pick<typeof pages.$inferSelect, "id" | "workspaceId" | "kind" | "pageType">,
  userId: string,
  content: ProseMirrorNode[] | undefined,
): Promise<string> {
  assertDocumentBody(host);
  const id = randomUUID();
  db.insert(pages)
    .values({
      id,
      workspaceId: host.workspaceId,
      parentId: host.id,
      kind: "block",
      title: "",
      position: nextPosition(db, host.workspaceId, host.id),
      createdBy: userId,
    })
    .run();
  await writeContent(collab, db, id, { type: "doc", content: content?.length ? content : [{ type: "paragraph" }] });
  return id;
}

/** Whether a node is (or holds) a synced block showing `id`. */
export function shows(node: ProseMirrorNode, id: string): boolean {
  if (node.type === SYNCED_NODE && node.attrs?.sourceId === id) return true;
  return (node.content ?? []).some((c) => shows(c, id));
}

/** Pages (live, readable by the user) that show the synced block, most recently edited first. */
export function syncedBlockPages(db: Db, userId: string, id: string): SyncedBlockInfo["pages"] {
  // Page ids are unique strings: a quick text search narrows down the pages, then their content is checked.
  const candidates = db
    .select({ id: pages.id, title: pages.title, icon: pages.icon, kind: pages.kind, content: pages.contentJson })
    .from(pages)
    .where(and(isNull(pages.deletedAt), sql`${pages.kind} <> 'block'`, sql`instr(${pages.contentJson}, ${id}) > 0`))
    .orderBy(sql`${pages.updatedAt} desc`)
    .all();
  return candidates
    .filter((p) => p.content && shows(p.content as ProseMirrorNode, id) && atLeast(getPageRole(db, userId, p.id), "viewer"))
    .map((p) => ({ id: p.id, title: p.title, icon: p.icon }));
}

/** What a page showing the synced block needs: its content, where it lives and where else it is shown. Null: no access. */
export function syncedBlockInfo(collab: Collab, db: Db, userId: string, id: string): SyncedBlockInfo | null {
  const chain = getChain(db, id);
  const block = chain[0] ? db.select({ kind: pages.kind, locked: pages.locked }).from(pages).where(eq(pages.id, id)).get() : undefined;
  if (!block || block.kind !== "block" || isTrashed(chain)) return null;
  const role = roleFromChain(db, userId, chain);
  if (!role || !atLeast(role, "viewer")) return null;
  const host = chain[1];
  const content = readContent(collab, db, id);
  return {
    id,
    host: host ? { id: host.id, title: host.title, icon: host.icon } : { id, title: "", icon: null },
    role,
    locked: block.locked,
    content: withPageTitles(content, documentPageTitles(db, userId, [content])),
    pages: syncedBlockPages(db, userId, id),
  };
}

/** At most so many of the blocks that somebody can read are looked through. */
const BLOCKS_LOOKED_AT = 2000;

/** Synced blocks the user can read, for "/synced": those whose text or host page matches `query`, latest first. */
export function listSyncedBlocks(db: Db, userId: string, query: string, limit = 30): SyncedBlockSummary[] {
  const q = query.trim().toLowerCase();
  const host = alias(pages, "host");
  // In the spaces they have anything in; the roles decide, before anything is counted.
  const spaces = JSON.stringify([...memberWorkspaceIds(db, userId), ...sharedSpaces(db, userId)]);
  const rows = db
    .select({ id: pages.id, updatedAt: pages.updatedAt, host: { id: host.id, title: host.title, icon: host.icon } })
    .from(pages)
    .innerJoin(host, eq(pages.parentId, host.id))
    .where(and(eq(pages.kind, "block"), isNull(pages.deletedAt), sql`${pages.workspaceId} IN (SELECT value FROM json_each(${spaces}))`))
    .orderBy(sql`${pages.updatedAt} desc`)
    .all();
  const out: SyncedBlockSummary[] = [];
  let looked = 0;
  for (let offset = 0; offset < rows.length && looked < BLOCKS_LOOKED_AT; offset += 50) {
    const batch = rows.slice(offset, offset + 50);
    const canReadSource = pageReader(db, userId, batch.flatMap((r) => [r.id, r.host.id]));
    const readable = batch.filter((r) => canReadSource(r.id) && canReadSource(r.host.id)).slice(0, BLOCKS_LOOKED_AT - looked);
    looked += readable.length;
    const bodies = readStoredContents(
      db,
      readable.map((r) => r.id),
    );
    const label = documentPageLabels(db, userId, bodies.values());
    for (const r of readable) {
      const body = bodies.get(r.id);
      const text = (body ? prosemirrorToText(body, label) : "")
        .trim()
        .replace(/(?<!\s)\s*\n\s*/g, " · ")
        .replace(/\s+/g, " ");
      if (q && !text.toLowerCase().includes(q) && !r.host.title.toLowerCase().includes(q)) continue;
      if (!text && !syncedBlockPages(db, userId, r.id).length) continue;
      out.push({ id: r.id, host: r.host, preview: text.slice(0, 160), updatedAt: r.updatedAt.toISOString() });
      if (out.length >= limit) return out;
    }
  }
  return out;
}

/**
 * Content with the synced blocks replaced by their own content (exports, public pages, Markdown through the API).
 * `canRead` says whether the content of a synced block may be shown; the others become a line saying so.
 * `inlined` may change the blocks that come from a synced block, given its id.
 */
export function inlineSyncedBlocks(
  db: Db,
  node: ProseMirrorNode,
  canRead: (id: string) => boolean,
  seen: string[] = [],
  inlined: (block: ProseMirrorNode, sourceId: string) => ProseMirrorNode = (block) => block,
): ProseMirrorNode {
  if (!node.content) return node;
  const content: ProseMirrorNode[] = [];
  for (const child of node.content) {
    if (child.type !== SYNCED_NODE) {
      const source = seen.at(-1);
      content.push(inlineSyncedBlocks(db, source ? inlined(child, source) : child, canRead, seen, inlined));
      continue;
    }
    const id = typeof child.attrs?.sourceId === "string" ? child.attrs.sourceId : null;
    const row = id ? db.select({ kind: pages.kind, json: pages.contentJson }).from(pages).where(eq(pages.id, id)).get() : undefined;
    // A synced block that shows itself, deep down, stops there.
    if (!id || !row || row.kind !== "block" || seen.includes(id) || !canRead(id)) {
      content.push({ type: "paragraph", content: [{ type: "text", text: t("synced.noAccess"), marks: [{ type: "italic" }] }] });
      continue;
    }
    const inner = inlineSyncedBlocks(db, (row.json as ProseMirrorNode | null) ?? { type: "doc", content: [] }, canRead, [...seen, id], inlined);
    content.push(...(inner.content ?? []));
  }
  return { ...node, content };
}

/** Whether the user can read a synced block's content (live, and shared with them). */
export const canReadSynced = (db: Db, userId: string) => (id: string) => atLeast(getPageRole(db, userId, id), "viewer");
