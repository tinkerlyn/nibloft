import { randomUUID } from "node:crypto";
import { and, eq, inArray, isNull } from "drizzle-orm";
import * as Y from "yjs";
import { BUILTIN_TEMPLATES, type GalleryTemplate, type Locale, type ProseMirrorNode } from "@nibloft/shared";
import { yDocToProsemirrorJSON, type Collab } from "./collab.js";
import type { DbLike } from "./db/index.js";
import { databaseProperties, databaseViews, pages, users } from "./db/schema.js";
import { builtinCategory, builtinTemplate, type BuiltinTree } from "./gallery-builtins.js";
import { notFound } from "./http.js";
import { settleKeys } from "./item-keys.js";
import { checkContent } from "./markdown-in.js";
import { isAccountSpace } from "./own-space.js";
import { requireNewPageDestination } from "./page-creation.js";
import { newUnreservedPageId } from "./page-ids.js";
import { nextPosition } from "./pages.js";
import { getChain, type ChainEntry } from "./permissions.js";

export function isGallerySpacePage(db: DbLike, chain: ChainEntry[]) {
  if (!chain.length || isAccountSpace(db, chain[0].workspaceId)) return false;
  // Legacy Home trees may not yet have moved to the account space.
  const path = chain.map((p) => p.id);
  return !db
    .select({ id: users.id })
    .from(users)
    .where(inArray(users.homePageId, path))
    .get();
}

export function requireGalleryParent(db: DbLike, userId: string, workspaceId: string, parentId: string) {
  requireNewPageDestination(db, userId, { workspaceId, parentId });
  if (!isGallerySpacePage(db, getChain(db, parentId))) throw notFound();
}

/** Only cache the cards. Sample dates and identifiers are generated again on use. */
const cards = new Map<Locale, GalleryTemplate[]>();
export function builtinList(locale: Locale): GalleryTemplate[] {
  let list = cards.get(locale);
  if (!list) {
    list = BUILTIN_TEMPLATES.map((key) => {
      const tree = builtinTemplate(key, locale);
      return {
        id: `builtin:${key}`,
        source: "builtin",
        name: tree.name,
        description: tree.description,
        icon: tree.icon,
        category: builtinCategory(key),
        contents: templateContents(tree),
      };
    });
    cards.set(locale, list);
  }
  return list;
}

function blank(doc: ProseMirrorNode) {
  const blocks = doc.content ?? [];
  return doc.type === "doc" && (blocks.length === 0 || (blocks.length === 1 && blocks[0].type === "paragraph" && !blocks[0].content?.length));
}

/** The live room includes unsaved typing. Without a room, check the Yjs state we would replace as well as its projection. */
export function emptyGalleryPage(db: DbLike, collab: Collab, id: string) {
  const child = db
    .select({ id: pages.id })
    .from(pages)
    .where(and(eq(pages.parentId, id), isNull(pages.deletedAt)))
    .get();
  if (child) return false;
  const live = collab.documents.get(id);
  if (live) return blank(yDocToProsemirrorJSON(live));
  const row = db.select({ state: pages.contentState, json: pages.contentJson }).from(pages).where(eq(pages.id, id)).get()!;
  if (row.json && !blank(row.json as ProseMirrorNode)) return false;
  if (!row.state) return true;
  const doc = new Y.Doc();
  try {
    Y.applyUpdate(doc, row.state);
    return blank(yDocToProsemirrorJSON(doc));
  } finally {
    doc.destroy();
  }
}

/** Replace both values and object keys (cells and calculations) throughout this server-generated tree. */
function remapTree(tx: DbLike, tree: BuiltinTree, into?: string): BuiltinTree {
  const ids = new Map<string, string>();
  for (const p of tree.pages) ids.set(p.id, p.id === tree.root && into ? into : newUnreservedPageId(tx));
  for (const x of [...tree.properties, ...tree.views]) ids.set(x.id, randomUUID());
  // The builder uses UUIDs and stores each reference as a whole JSON string.
  return JSON.parse(JSON.stringify(tree).replace(/"([a-f0-9-]{36})"/g, (original, id) => (ids.has(id) ? JSON.stringify(ids.get(id)) : original)));
}

/** The caller owns the transaction, including replacement of an existing document and the creation receipt. */
export function insertBuiltin(
  tx: DbLike,
  tree: BuiltinTree,
  target: { workspaceId: string; userId: string; parentId?: string } & ({ pageId?: string; newRootId?: never } | { newRootId: string; pageId?: never }),
  writeContent: (tx: DbLike, id: string, content: ProseMirrorNode) => void,
) {
  const { workspaceId, userId, pageId, parentId } = target;
  // Only pageId fills an existing page. A client-supplied newRootId always goes through INSERT.
  const copy = remapTree(tx, tree, target.newRootId ?? pageId);
  for (const { content, ...page } of copy.pages) {
    if (page.id === pageId) {
      tx.update(pages).set({ updatedAt: new Date() }).where(eq(pages.id, page.id)).run();
    } else {
      tx.insert(pages)
        .values({
          ...page,
          workspaceId,
          createdBy: userId,
          // The root goes below the chosen page, or at the end of the space's top level.
          ...(page.id === copy.root ? { parentId: parentId ?? null, position: nextPosition(tx, workspaceId, parentId ?? null) } : {}),
        })
        .run();
    }
    if (content) writeContent(tx, page.id, checkContent(content, userId));
  }
  for (const property of copy.properties) tx.insert(databaseProperties).values(property).run();
  for (const page of copy.pages) if (page.kind === "database") settleKeys(tx, page.id);
  for (const view of copy.views)
    tx.insert(databaseViews)
      .values({ ...view, config: { ...view.config } })
      .run();
  return copy.root;
}

/** What a template holds at its first level, for the gallery's cards. */
function templateContents(tree: BuiltinTree): GalleryTemplate["contents"] {
  const rows = new Map<string, number>();
  for (const p of tree.pages) if (p.kind === "row" && !p.template && p.parentId) rows.set(p.parentId, (rows.get(p.parentId) ?? 0) + 1);
  return tree.pages
    .filter((p) => p.parentId === tree.root && (p.kind === "page" || p.kind === "database"))
    .sort((a, b) => a.position - b.position)
    .map((p) => ({
      kind: p.kind as "page" | "database",
      title: p.title,
      icon: p.icon,
      ...(p.kind === "database" ? { rows: rows.get(p.id) ?? 0 } : {}),
    }));
}
