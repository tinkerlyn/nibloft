import { randomUUID } from "node:crypto";
import { eq, inArray, or, sql } from "drizzle-orm";
import * as Y from "yjs";
import { calendarSources, type DatabaseProperty, type ViewConfig } from "@nibloft/shared";
import type { ChangeContext } from "@nibloft/shared/row-events";
import type { Db, DbLike } from "./db/index.js";
import { madeInItsScope } from "./db/row-scopes.js";
import { attachments, databaseProperties, databaseViews, pages } from "./db/schema.js";
import { fileStore, holdFiles, type FileStore } from "./files.js";
import { contentSearchText, encodeContent, setProsemirrorJSON, writeContent, type Collab, type ProseMirrorNode } from "./collab.js";
import { assertDocumentBody, assertMayHaveChildren, assertPageTypeCreatable, isTypedPage, unsupportedPageType } from "./page-types.js";
import { getOriginalPdf, unavailableFileBody, verifyOriginalPdf } from "./file-page-assets.js";
import { copySurface } from "./surface-store.js";
import { newUnreservedPageId } from "./page-ids.js";
import { insertFilePageBody } from "./file-pages.js";
import { notFound } from "./http.js";
import { canReadAs, readableColumns, readableGroups, toProperty, toViewInfo } from "./databases.js";
import { copyKeys, settleKeys } from "./item-keys.js";
import { releaseKeyColumn } from "./numbering.js";
import { assertUnlocked } from "./locks.js";
import { CAN_CREATE_ROOT_PAGES, pageReader, requirePageRole, requireWorkspaceRole } from "./permissions.js";
import { getPageMeta, listDescendants, type PageMeta } from "./pages.js";
import { copyPresentation } from "./presentations.js";
import { recordChanges } from "./row-changes.js";
import { beginStorageWrites, consumeStorage, pageStorageWorkspace } from "./storage-quota.js";

export interface CopyTarget {
  /** Who copies and by which way, for the change record: a copied database can hold rows. */
  change: ChangeContext;
  workspaceId: string;
  parentId: string | null;
  position: number;
  userId: string;
  /** Whether the copy's root is itself a template (making a template from a page). */
  template?: boolean;
  rootId?: string;
  title?: string;
  icon?: string | null;
  /** A gallery copy must not carry a private embed, linked view or cached page label into another space. */
  requireReadableReferences?: boolean;
  onFilesCopied?: () => void;
  /** The live page the copy goes under, if whoever makes it may put one there; else it throws. Without: as an editor of that page. */
  requireParent?: (tx: DbLike) => PageMeta;
  /** Finalize creation at the same commit as the copied pages and attachments. */
  beforeCommit?: (tx: DbLike) => void;
  afterCommit?: () => void;
  applyContent?: (tx: DbLike, id: string, content: ProseMirrorNode) => void;
  onCreate?: (tx: DbLike, id: string) => void;
  /**
   * The root alone, without its text and what is under it, as an empty Document: with its cells, icon and cover (`frame`) or
   * with its cells only (`cells`). Of its files those that these name.
   */
  only?: "frame" | "cells";
  /** Use the staged copy inside the caller's commit. Return false when the copy was not committed. */
  commitCopy?: (write: (tx: DbLike) => void, effects: { filesCopied: boolean; hasTypedRows: boolean }) => boolean;
}

interface CopyBodyContext {
  source: typeof pages.$inferSelect;
  destinationId: string;
  ids: ReadonlyMap<string, string>;
  userId: string;
}

interface PreparedBodyCopy {
  /** Attachments handled by this body, excluded from the optional legacy attachment copy. */
  attachments?: readonly string[];
  stage?(store: FileStore): Promise<void>;
  commit(tx: DbLike): void;
}

type CopyBodyHandler = (db: DbLike, context: CopyBodyContext) => PreparedBodyCopy;

// Document content is handled below. Each other body prepares its own state and commits it with the copied frame.
const bodyCopyHandlers = new Map<string, CopyBodyHandler>([
  [
    "file",
    (db, { source, destinationId, ids, userId }) => {
      const original = getOriginalPdf(db, source.id);
      const copy = { ...original, id: ids.get(original.id)! };
      return {
        attachments: [original.id],
        async stage(store) {
          if (!(await store.copy(original.id, copy.id))) throw unavailableFileBody();
          await verifyOriginalPdf(store, copy);
        },
        commit(tx) {
          if (getOriginalPdf(tx, source.id).id !== original.id) throw unavailableFileBody();
          insertFilePageBody(tx, destinationId, userId, copy);
        },
      };
    },
  ],
  ["notebook", prepareSurfaceCopy],
  ["whiteboard", prepareSurfaceCopy],
]);

function prepareSurfaceCopy(_db: DbLike, { source, destinationId, userId }: CopyBodyContext): PreparedBodyCopy {
  return { commit: (tx) => copySurface(tx, source, destinationId, userId) };
}

function assertCopyableBodies(db: DbLike, sources: Pick<PageMeta, "id" | "kind" | "pageType">[]) {
  for (const p of sources) {
    if (!isTypedPage(p)) continue;
    if (!bodyCopyHandlers.has(p.pageType!)) throw unsupportedPageType(p);
    assertPageTypeCreatable(db, p.pageType!);
  }
}

/**
 * Calendar blocks get a new id, so iCal links of the original don't follow the copy. Dates lose their reminder:
 * it was set for the original.
 */
function renewBlockIds(node: ProseMirrorNode): ProseMirrorNode {
  const attrs =
    (node.type === "calendarBlock" || node.type === "buttonBlock") && node.attrs
      ? { ...node.attrs, id: randomUUID() }
      : node.type === "dateMention" && node.attrs
        ? { ...node.attrs, id: randomUUID(), reminder: null, remindAt: null, remindUser: null }
        : node.attrs;
  return { ...node, ...(attrs ? { attrs } : {}), ...(node.content ? { content: node.content.map(renewBlockIds) } : {}) };
}

function collectReferences(node: ProseMirrorNode, ids: Set<string>) {
  const { type, attrs } = node;
  if (type === "calendarBlock") for (const source of calendarSources(attrs?.sources)) ids.add(source.databaseId);
  if (type === "syncedBlock" && typeof attrs?.sourceId === "string") ids.add(attrs.sourceId);
  if (["pageLink", "pageMention", "databaseBlock"].includes(type) && typeof attrs?.pageId === "string") ids.add(attrs.pageId);
  if (typeof attrs?.databaseId === "string" && attrs.databaseId) ids.add(attrs.databaseId);
  for (const child of node.content ?? []) collectReferences(child, ids);
}

/**
 * Copies a page with everything under it: subpages, databases (columns, views, rows, row templates), content and
 * attached files. Every id inside the copy (pages, columns, views, files) is replaced by the new one, wherever it
 * appears: links between pages, cells, view settings, file links. Links to pages outside the copy are kept.
 *
 * Of options that are offered for some rows only, a copy has those its maker is sent (`readableColumns`): nobody could tell
 * later, in another space, who may know of the others.
 *
 * With `into`, the root's content goes into that existing page (applying a template), and its subpages under it.
 * Returns the id of the copy's root.
 */
export async function copyTree(
  db: Db,
  collab: Collab,
  dataDir: string,
  sourceId: string,
  target: CopyTarget,
  into?: { pageId: string; title: string; icon: string | null; cover: string | null } | { pageId: string; preserveIdentity: true },
): Promise<string> {
  const stored = db.select().from(pages).where(eq(pages.id, sourceId)).get();
  if (!stored) throw notFound();
  const root = target.only
    ? { ...stored, pageType: null, contentJson: null, ...(target.only === "cells" && { icon: null, cover: null, coverCredit: null, description: "" }) }
    : stored;
  if (into) {
    const destination = getPageMeta(db, into.pageId);
    if (!destination) throw notFound();
    assertDocumentBody(destination);
    assertDocumentBody(root);
  }
  const parent = target.parentId ? getPageMeta(db, target.parentId) : undefined;
  if (parent) assertMayHaveChildren(parent);
  const below = target.only ? [] : listDescendants(db, sourceId);
  const sources = [
    root,
    ...db
      .select()
      .from(pages)
      .where(
        inArray(
          pages.id,
          below.map((p) => p.id),
        ),
      )
      .all(),
  ];
  for (const p of sources) requirePageRole(db, target.userId, p.id, "viewer");
  const typedSources = sources.filter(isTypedPage);
  assertCopyableBodies(db, typedSources);
  const pageIds = sources.map((p) => p.id);

  const ids = new Map<string, string>(pageIds.map((id) => [id, id === sourceId && target.rootId ? target.rootId : newUnreservedPageId(db)]));
  if (into) ids.set(sourceId, into.pageId);
  const databases = sources.filter((p) => p.kind === "database").map((p) => p.id);
  const props = databases.length ? db.select().from(databaseProperties).where(inArray(databaseProperties.databaseId, databases)).all() : [];
  const views = target.only
    ? []
    : db
        .select()
        .from(databaseViews)
        .where(
          or(
            databases.length ? inArray(databaseViews.databaseId, databases) : undefined,
            // Linked views in the copied pages, of databases elsewhere: their filters are copied too.
            inArray(databaseViews.ownerPageId, pageIds),
          ),
        )
        .all();
  const references = new Set<string>();
  if (target.requireReadableReferences) {
    for (const p of sources) if (p.contentJson) collectReferences(p.contentJson as ProseMirrorNode, references);
    // Those of a database's sections are left out where they can't be read (`copyPresentation`).
    for (const view of views) if (view.ownerPageId && ids.has(view.ownerPageId) && !databases.includes(view.ownerPageId)) references.add(view.databaseId);
    for (const prop of props) if (prop.type === "relation" && typeof prop.config.databaseId === "string") references.add(prop.config.databaseId);
    // The source pages themselves already have individual grant checks, including at commit.
    for (const id of pageIds) references.delete(id);
  }
  const unusedDrafts = new Set(
    db
      .all<{ id: string }>(
        sql`
      SELECT a.id FROM attachments a JOIN mobile_cover_drafts d ON d.attachment_id = a.id
      WHERE ${inArray(sql`a.page_id`, pageIds)}
    `,
      )
      .map(({ id }) => id),
  );
  // Pending uploads only belong in the copy if a copied page already uses them.
  if (unusedDrafts.size) {
    for (const { cover, contentJson, props } of sources) {
      for (const [id] of JSON.stringify([cover, contentJson, props]).matchAll(/[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g)) {
        unusedDrafts.delete(id);
      }
    }
  }
  const named = target.only && JSON.stringify([root.cover, root.props]);
  const files = db
    .select()
    .from(attachments)
    .where(inArray(attachments.pageId, pageIds))
    .all()
    .filter((file) => !unusedDrafts.has(file.id) && (!named || named.includes(file.id)));
  for (const x of [...props, ...views, ...files]) ids.set(x.id, randomUUID());
  const bodies = typedSources.map((source) =>
    bodyCopyHandlers.get(source.pageType!)!(db, { source, destinationId: ids.get(source.id)!, ids, userId: target.userId }),
  );
  const owned = new Set(bodies.flatMap((body) => body.attachments ?? []));
  const ordinaryFiles = files.filter((f) => !owned.has(f.id));

  const pattern = new RegExp([...ids.keys()].map((id) => id.replace(/[.*+?^${}()|[\]\\]/g, "\\$&")).join("|"), "g");
  const remap = <T>(value: T): T =>
    value === null || value === undefined ? value : (JSON.parse(JSON.stringify(value).replace(pattern, (m) => ids.get(m)!)) as T);

  const contents = new Map<string, ProseMirrorNode>();
  // Files are copied first (outside the transaction, which can't wait), and kept from the orphan cleaner until their
  // rows are in.
  const store = fileStore(dataDir);
  const copied = new Set<string>();
  const newFileIds = files.map((f) => ids.get(f.id)!);
  const writeRows = () => {
    const writeCopy = (tx: DbLike) => {
      target.beforeCommit?.(tx);
      if (target.parentId) {
        const liveParent = target.requireParent ? target.requireParent(tx) : requirePageRole(tx, target.userId, target.parentId, "editor").page;
        if (liveParent.workspaceId !== target.workspaceId || (root.kind === "row" && liveParent.kind !== "database")) throw notFound();
        assertMayHaveChildren(liveParent);
        if (into) assertUnlocked(liveParent);
      } else {
        requireWorkspaceRole(tx, target.userId, target.workspaceId, CAN_CREATE_ROOT_PAGES);
      }
      for (const p of sources) {
        const { page: liveSource } = requirePageRole(tx, target.userId, p.id, "viewer");
        if (liveSource.parentId !== p.parentId || liveSource.workspaceId !== p.workspaceId || liveSource.template !== p.template) throw notFound();
      }
      if (references.size) {
        const readable = pageReader(tx, target.userId, references);
        for (const id of references) if (!readable(id)) throw notFound();
      }
      for (const p of typedSources) assertPageTypeCreatable(tx, p.pageType!);
      for (const p of sources) {
        const id = ids.get(p.id)!;
        const content = !isTypedPage(p) && p.contentJson ? renewBlockIds(remap(p.contentJson as ProseMirrorNode)) : null;
        if (p.id === sourceId && into) {
          if (content && target.applyContent) target.applyContent(tx, id, content);
          else if (content) contents.set(id, content);
          continue;
        }
        let encoded: ReturnType<typeof encodeContent> | null = null;
        if (content) {
          const doc = new Y.Doc();
          setProsemirrorJSON(doc, content);
          encoded = encodeContent(doc);
        }
        const isRoot = p.id === sourceId;
        tx.insert(pages)
          .values({
            id,
            workspaceId: target.workspaceId,
            parentId: isRoot ? target.parentId : ids.get(p.parentId!)!,
            kind: p.kind,
            pageType: p.pageType,
            title: isRoot ? target.title || p.title : p.title,
            icon: isRoot ? (target.icon ?? p.icon) : p.icon,
            description: p.description,
            fullWidth: p.fullWidth,
            propertiesView: p.propertiesView,
            cover: remap(p.cover),
            coverPosition: p.coverPosition,
            coverCredit: p.coverCredit,
            position: isRoot ? target.position : p.position,
            createdBy: target.userId,
            contentState: encoded?.state ?? null,
            contentJson: encoded?.json ?? null,
            contentText: encoded && contentSearchText(encoded.json),
            props: remap(p.props),
            template: isRoot ? (target.template ?? false) : p.template,
            defaultTemplateId: p.defaultTemplateId ? (ids.get(p.defaultTemplateId) ?? null) : null,
          })
          .run();
      }
      const canRead = canReadAs(tx, target.userId);
      const carried = new Map<string, DatabaseProperty>();
      /** Databases of which options stay behind. */
      const narrowed = new Map<string, DatabaseProperty[]>();
      for (const id of databases) {
        const columns = props.filter((prop) => prop.databaseId === id).map(toProperty);
        const sent = readableColumns(tx, id, columns, canRead);
        for (const column of sent) carried.set(column.id, column);
        if (sent !== columns) narrowed.set(id, columns);
      }
      for (const prop of props) {
        const config = { ...(carried.get(prop.id)!.config as Record<string, unknown>) };
        // A two-way relation to a database left out of the copy stays one-way.
        if (typeof config.twinPropertyId === "string" && !ids.has(config.twinPropertyId)) config.twinPropertyId = null;
        tx.insert(databaseProperties)
          .values({
            id: ids.get(prop.id)!,
            databaseId: ids.get(prop.databaseId)!,
            name: prop.name,
            type: prop.type,
            config: remap(config),
            position: prop.position,
          })
          .run();
      }
      // The copied rows keep their numbers and keys; new ones go on after the highest.
      for (const { id, config } of props) if ((config as DatabaseProperty["config"]).numberBy) copyKeys(tx, id, ids);
      for (const { id, config } of props)
        if ((config as DatabaseProperty["config"]).meaning?.includes("number.key")) releaseKeyColumn(tx, { keyPropertyId: ids.get(id)! });
      for (const id of databases) settleKeys(tx, ids.get(id)!);
      for (const v of views) {
        // A linked view's views go with its page: copied with it, left behind when it isn't copied.
        if (v.ownerPageId && !ids.has(v.ownerPageId)) continue;
        if (v.ownerPageId && databases.includes(v.ownerPageId) && canRead.grants(v.databaseId) !== true) continue;
        const columns = narrowed.get(v.databaseId);
        const config = columns ? readableGroups(tx, v.databaseId, columns, [toViewInfo(v)], canRead)[0]!.config : (v.config as ViewConfig);
        tx.insert(databaseViews)
          .values({
            id: ids.get(v.id)!,
            databaseId: ids.get(v.databaseId) ?? v.databaseId,
            name: v.name,
            type: v.type,
            config: remap({ ...config }),
            position: v.position,
            ownerPageId: v.ownerPageId ? ids.get(v.ownerPageId)! : null,
            ownerBlockId: v.ownerBlockId,
          })
          .run();
      }
      for (const id of databases) copyPresentation(tx, target.userId, id, ids.get(id)!, remap);
      for (const f of ordinaryFiles) {
        const id = ids.get(f.id)!;
        if (!copied.has(f.id)) continue;
        const pageId = ids.get(f.pageId)!;
        consumeStorage(tx, { id, workspaceId: pageStorageWorkspace(tx, pageId), bytes: f.size });
        tx.insert(attachments)
          .values({
            id,
            pageId,
            filename: f.filename,
            mimeType: f.mimeType,
            size: f.size,
            createdBy: target.userId,
            text: f.text,
            textStatus: f.textStatus,
          })
          .run();
      }
      for (const body of bodies) body.commit(tx);
      for (const f of files) {
        if (owned.has(f.id)) {
          consumeStorage(tx, { id: ids.get(f.id)!, workspaceId: pageStorageWorkspace(tx, ids.get(f.pageId)!), bytes: f.size });
        }
      }
      if (into) {
        tx.update(pages)
          .set({
            // The gallery keeps even empty fields and any changes made while files were staged.
            ...("preserveIdentity" in into
              ? {}
              : {
                  title: into.title || root.title,
                  icon: into.icon ?? root.icon,
                  cover: into.cover ?? remap(root.cover),
                  coverPosition: into.cover ? undefined : root.coverPosition,
                  coverCredit: into.cover ? undefined : root.coverCredit,
                }),
            fullWidth: root.fullWidth,
            propertiesView: root.propertiesView,
            updatedAt: new Date(),
          })
          .where(eq(pages.id, into.pageId))
          .run();
      }
      target.onCreate?.(tx, ids.get(sourceId)!);
      if (!into) madeInItsScope(tx, ids.get(sourceId)!);
    };
    const write = (tx: DbLike) => recordChanges(tx, target.change, () => writeCopy(tx));
    if (target.commitCopy) {
      return target.commitCopy(write, {
        filesCopied: owned.size > 0 || copied.size > 0,
        hasTypedRows: typedSources.some((page) => page.kind === "row"),
      });
    }
    db.transaction(write, target.beforeCommit || target.onCreate || typedSources.length || files.length ? { behavior: "immediate" } : undefined);
    return true;
  };

  let committed = true;
  await holdFiles(newFileIds, async () => {
    const reservation = files.length
      ? beginStorageWrites(
          db,
          { workspaceId: target.workspaceId, accountId: target.userId },
          files.map((f) => ({ id: ids.get(f.id)!, bytes: f.size })),
        )
      : undefined;
    const attempted = new Set<string>();
    try {
      for (const body of bodies) {
        for (const id of body.attachments ?? []) attempted.add(ids.get(id)!);
        await body.stage?.(store);
      }
      for (const f of ordinaryFiles) {
        const id = ids.get(f.id)!;
        attempted.add(id);
        if (await store.copy(f.id, id)) copied.add(f.id);
      }
      committed = writeRows();
      if (!committed) await Promise.allSettled([...attempted].map((id) => store.remove(id)));
    } catch (error) {
      await Promise.allSettled([...attempted].map((id) => store.remove(id)));
      throw error;
    } finally {
      reservation?.close();
    }
    target.afterCommit?.();
  });

  if (!committed) return ids.get(sourceId)!;
  if (owned.size || copied.size) target.onFilesCopied?.();

  // The page being filled may be open in an editor: its content goes through the live document.
  for (const [pageId, content] of contents) await writeContent(collab, db, pageId, content);
  return ids.get(sourceId)!;
}
