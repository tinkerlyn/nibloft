import { builtins } from "../gallery/builtins.generated";
import { visibleDocumentEdits } from "../policy/document-access";
import { gallerySnapshot, type GallerySnapshot } from "../gallery/creation";
import type { PendingFile } from "../file/create";
import { pendingFiles } from "../file/queue";
import { isPageActionCommand, isSidebarCommand } from "../page-actions/commands";
import { projectPageActions } from "../page-actions/projection";
import { compareMobileCatalogSiblings, type MobileCatalogEntry, type MobileCatalogTrashedPage, type MobileCommandTarget } from "../reuse/contracts";
import { readCatalogState, readFrames } from "./catalog";
import { readOutbox, targetId, type Entry } from "./outbox";
import type { Replica } from "../storage";
import { readTrashHolds, RECOVERED_TEXT } from "../document/edit/access";
import { accessUnknown, hiddenTypingPages } from "../document/edit/rows";
import type { PageFrame, SpaceFrame } from "./types";

export type PageNode = { page: PageFrame; children: PageNode[] };
export type PageTree = {
  spaces: { space: SpaceFrame; roots: PageNode[] }[];
  shared: PageNode[];
  favorites: PageFrame[];
  recents: PageFrame[];
  /** When each recent page was last visited (ISO), by page ID. */
  recentVisits?: Record<string, string>;
  trashScope?: string;
  catalogStamp?: string;
  /** Cached navigation can survive a reset while download grants are unavailable. */
  grantsPending?: boolean;
  fileCreates?: PendingFile[];
  documentRecovery?: string[];
  pendingRowCopies?: { id: string; databaseId: string; title: string }[];
  cancellableTrash?: string[];
  deletingTrash?: MobileCatalogTrashedPage[];
  deletedTrash?: string[];
  pendingTrash?: { id: string; title: string; workspaceId: string }[];
  unlisted?: PageFrame[];
  sidebar: Extract<MobileCatalogEntry, { type: "sidebar" }> | undefined;
};

type FieldValue = MobileCommandTarget["fields"][string]["value"];
type Fields = Record<string, FieldValue>;

export function visibleReceiptTarget(entry: Entry): MobileCommandTarget | undefined {
  const receipt = entry.receipt;
  if (!receipt || !entry.receipt_visible) return;
  const target = receipt.outcome === "applied" ? receipt.target : "current" in receipt ? receipt.current : undefined;
  if (target?.id !== targetId(entry.command)) return;
  const { adoptedRowBases } = entry.effect;
  if (receipt.outcome !== "applied" || entry.command.type !== "row.setCells" || !adoptedRowBases) return target;
  // Keep the server receipt exact. Until refresh, the overlay also needs the
  // matching values and signed bases observed before this partial write.
  const fields = { ...target.fields };
  for (const [field, revision] of Object.entries(adoptedRowBases)) {
    fields[field] = { revision, value: entry.command.payload.values[field.slice(2)] as FieldValue };
  }
  return { ...target, fields };
}

export function receiptFields(entry: Entry): Fields | undefined {
  const target = visibleReceiptTarget(entry);
  return target && Object.fromEntries(Object.entries(target.fields).map(([field, state]) => [field, state.value]));
}

export function pendingFields(entry: Entry): Fields | undefined {
  if (entry.state !== "queued" && entry.state !== "sent") return;
  const { command, effect } = entry;
  switch (command.type) {
    case "page.rename":
      return { title: command.payload.title, ...effect.fields };
    case "row.setCells":
      return { ...Object.fromEntries(Object.entries(command.payload.values).map(([id, value]) => ["p:" + id, value as FieldValue])), ...effect.fields };
    default:
      return effect.fields ? { ...effect.fields } : undefined;
  }
}

function patchPage(page: PageFrame, fields?: Fields): PageFrame {
  if (!fields) return page;
  const { title, icon, pageType, location } = fields;
  const tuple = location && typeof location === "object" && !Array.isArray(location) ? location : undefined;
  return {
    ...page,
    ...(typeof title === "string" && { title }),
    ...((typeof icon === "string" || icon === null) && { icon }),
    ...((typeof pageType === "string" || pageType === null) && { pageType }),
    ...(typeof tuple?.workspaceId === "string" && { workspaceId: tuple.workspaceId }),
    ...(typeof tuple?.position === "number" && { position: tuple.position }),
    ...((typeof tuple?.parentId === "string" || tuple?.parentId === null) && {
      parentId: tuple.parentId,
      tree: page.tree && { ...page.tree, parentId: tuple.parentId },
    }),
  };
}

function implicitPage(entry: Entry, frames: MobileCatalogEntry[], pages: Map<string, PageFrame>): PageFrame | undefined {
  const { command } = entry;
  if (command.type !== "page.create") return;
  const { id, workspaceId, parentId, title, icon, pageType } = command.payload;
  const parent = parentId ? pages.get(parentId) : undefined;
  const sidebar = frames.find((entry) => entry.type === "sidebar");
  const space = frames.find((entry) => entry.type === "space" && entry.id === workspaceId);
  const section = parent?.tree?.section ?? "space";
  const treeParent = parentId === sidebar?.homePageId ? null : parent?.tree ? parentId : null;
  let rank = -1;
  for (const page of pages.values()) {
    if (page.workspaceId === workspaceId && page.tree?.parentId === treeParent) rank = Math.max(rank, page.position);
  }
  return {
    type: "page",
    id,
    workspaceId,
    parentId,
    title,
    icon: icon ?? null,
    pageType: pageType === "document" ? null : (pageType ?? null),
    kind: "page",
    role: parent?.role ?? (space?.type === "space" && space.role === "owner" ? "full" : "editor"),
    position: rank + 1,
    tree:
      parent?.kind === "row"
        ? null
        : {
            section,
            parentId: treeParent,
            createdAt: Number.parseInt(entry.id.slice(0, 8) + entry.id.slice(9, 13), 16),
            spaceRow: null,
            sharedGrant: null,
          },
  };
}

function overlay(frames: MobileCatalogEntry[], entries: Entry[]) {
  const pages = new Map(frames.flatMap((frame) => (frame.type === "page" ? [[frame.id, frame] as const] : [])));
  for (const entry of entries) {
    const { command, effect } = entry;
    const id = targetId(command);
    const pending = entry.state === "queued" || entry.state === "sent";
    const receipt = receiptFields(entry);
    const page = pages.get(id) ?? ((pending || receipt) && (effect.create ?? implicitPage(entry, frames, pages)));
    if (!page) continue;
    if (pending && command.type === "page.move") {
      const { workspaceId = page.workspaceId, parentId, index } = command.payload;
      const siblings = [...pages.values()]
        .filter((item) => item.id !== id && item.tree && item.workspaceId === workspaceId && item.tree.parentId === parentId)
        .sort(compareMobileCatalogSiblings);
      const position = index === undefined ? page.position : (siblings[index]?.position ?? (siblings.at(-1)?.position ?? 0) + 1) - 0.5;
      const parent = parentId ? pages.get(parentId) : undefined;
      const treeParent = parentId === parent?.id && parent.tree ? parentId : null;
      const tree = page.tree && { ...page.tree, section: parent?.tree?.section ?? page.tree.section, parentId: treeParent };
      pages.set(id, { ...page, workspaceId, parentId, position, tree });
    } else {
      pages.set(id, patchPage(page, receipt ?? pendingFields(entry)));
    }
  }
  return pages;
}

export function pendingTrashedPages(frames: MobileCatalogEntry[], entries: Entry[]) {
  if (!entries.some(({ command }) => command.type === "page.trash")) return new Set<string>();
  const pages = overlay(frames, entries);
  return projectPageActions(frames, pages, entries).trashed;
}

function tree(frames: MobileCatalogEntry[], pages: Map<string, PageFrame>, commands: Entry[] = []): PageTree {
  const lifecycle = projectPageActions(frames, pages, commands);
  const spaces = frames.filter((frame): frame is SpaceFrame => frame.type === "space").sort((a, b) => a.order - b.order);
  const sections = new Map(spaces.map((space) => [space.id, { space, roots: [] as PageNode[] }]));
  const shared: PageNode[] = [];
  const nodes = new Map([...pages.values()].filter((page) => page.tree).map((page) => [page.id, { page, children: [] as PageNode[] }]));
  // Detect cycles from pending moves without recursive tree walking.
  const visited = new Set<string>();
  const detached = new Set<string>();
  for (const node of nodes.values()) {
    const path = new Set<string>();
    let cursor: PageNode | undefined = node;
    while (cursor && !visited.has(cursor.page.id)) {
      if (path.has(cursor.page.id)) {
        detached.add(cursor.page.id);
        break;
      }
      path.add(cursor.page.id);
      cursor = nodes.get(cursor.page.tree!.parentId ?? "");
    }
    for (const id of path) visited.add(id);
  }
  for (const node of nodes.values()) {
    const info = node.page.tree!;
    const parent = info.parentId && nodes.get(info.parentId);
    if (
      parent &&
      !detached.has(node.page.id) &&
      parent.page.tree!.section === info.section &&
      (info.section === "shared" || parent.page.workspaceId === node.page.workspaceId)
    ) {
      parent.children.push(node);
    } else {
      const roots = info.section === "shared" ? shared : sections.get(node.page.workspaceId)?.roots;
      roots?.push(node);
    }
  }
  const compare = (a: PageNode, b: PageNode) => compareMobileCatalogSiblings(a.page, b.page);
  for (const node of nodes.values()) node.children.sort(compare);
  for (const section of sections.values()) section.roots.sort(compare);
  shared.sort(compare);
  const orderedReferences = (type: "favorite" | "recent") =>
    frames
      .filter((entry): entry is Extract<MobileCatalogEntry, { type: "favorite" | "recent" }> => entry.type === type)
      .sort((a, b) => a.order - b.order)
      .flatMap(({ pageId }) => pages.get(pageId) ?? []);
  const recentVisits = Object.fromEntries(
    frames.flatMap((entry) => (entry.type === "recent" ? [[entry.pageId, entry.visitedAt] as const] : [])),
  );
  const unlisted = [...pages.values()].filter((page) => !page.tree);
  return {
    ...(unlisted.length && { unlisted }),
    spaces: [...sections.values()],
    shared,
    favorites: lifecycle.favorites,
    ...(lifecycle.pendingRowCopies.length && { pendingRowCopies: lifecycle.pendingRowCopies }),
    ...(lifecycle.cancellable.length && { cancellableTrash: lifecycle.cancellable }),
    ...(lifecycle.deleting.length && { deletingTrash: lifecycle.deleting }),
    ...(lifecycle.deleted.length && { deletedTrash: lifecycle.deleted }),
    ...(lifecycle.pendingTrash.length && { pendingTrash: lifecycle.pendingTrash }),
    recents: orderedReferences("recent"),
    ...(Object.keys(recentVisits).length && { recentVisits }),
    sidebar: lifecycle.sidebar,
  };
}

export async function readSidebarSnapshot(replica: Replica, frozen = false): Promise<{ catalogReady: boolean; tree: PageTree; gallery?: GallerySnapshot }> {
  if (frozen) return { catalogReady: false, tree: tree([], new Map()) };
  const { catalogReady, frames, commands, gallery, catalogStamp, trashScope, fileCreates, documentRecovery, grantsPending } = await replica.readSnapshot(function* (tx) {
    const catalog = yield* readCatalogState(tx);
    const recovery = yield* tx.all("SELECT 1 FROM sync_recovery");
    if (recovery.length || !catalog || replica.restoredFromBackup) return { catalogReady: false, frames: [], commands: [] };
    const frames = yield* readFrames(tx);
    const commands = yield* readOutbox(tx);
    const fileCreates = yield* pendingFiles(tx, replica);
    // Keep recovery addresses separate from catalog pages. These IDs grant
    // access to local draft work only, never to the removed page's content.
    // Text recovered from editor rows when access to a page ended or a restore could not place them is listed too,
    // and so is a draft in the trash with unsent text, of this catalog session or an earlier one: the trash keeps its
    // rows to send if the page is restored. So is typing in the editor rows of a page that cannot be shown
    // (`hiddenTypingPages`), once, whatever else lists the page, and text the server lost that only such rows hold.
    const held = (yield* readTrashHolds(tx)).map(({ page_id }) => page_id);
    const recoverable = (yield* tx.all<{ page_id: string }>(
      `SELECT d.page_id FROM document_drafts d WHERE (d.session = ? OR d.page_id IN (SELECT value FROM json_each(?))) AND d.retired = 0 AND
         (d.blocked = 1 OR EXISTS (SELECT 1 FROM sync_detached_updates x WHERE x.page_id = d.page_id)
          OR ((d.generation <> ? OR d.page_id IN (SELECT value FROM json_each(?))) AND EXISTS (
            SELECT 1 FROM document_updates u WHERE u.page_id = d.page_id AND u.origin = 'local' AND u.acknowledged = 0
         ))) AND ${visibleDocumentEdits("d.page_id")}
       UNION SELECT page_id FROM sync_detached_updates WHERE operation_id = ? AND ${visibleDocumentEdits("sync_detached_updates.page_id")} ORDER BY 1`,
      [catalog.session, JSON.stringify(held), catalog.watermark.incarnation, JSON.stringify(held), RECOVERED_TEXT],
    )).map(({ page_id }) => page_id);
    // A shared page's is kept but not listed while the catalog awaits a grant check (`accessUnknown`).
    if (catalog.reset) for (const id of recoverable.splice(0)) if (!(yield* accessUnknown(tx, id))) recoverable.push(id);
    const documentRecovery = [...new Set([...recoverable, ...(yield* hiddenTypingPages(tx))])].sort();
    if (!catalog.reset) {
      const trashScope = frames.some((frame) => frame.type === "sidebar" && frame.trash)
        ? JSON.stringify([catalog.session, catalog.watermark.incarnation])
        : undefined;
      return {
        catalogReady: true,
        frames,
        commands,
        gallery: gallerySnapshot(catalog, frames, commands),
        fileCreates,
        documentRecovery,
        trashScope,
        catalogStamp: trashScope && catalog.watermark.seq,
      };
    }
    return {
      catalogReady: true,
      grantsPending: true,
      fileCreates,
      documentRecovery,
      frames: frames.map((frame) => (frame.type === "sidebar" ? { ...frame, trash: undefined } : frame)),
      commands: commands.filter(({ command }) => !isSidebarCommand(command) && !isPageActionCommand(command)),
    };
  });
  const pages = overlay(frames, commands);
  const pendingGallery = gallery?.status;
  if (!grantsPending && pendingGallery?.pendingId && !pages.has(pendingGallery.pendingId)) {
    const { workspaceId, parentId = null, locale, templateId } = pendingGallery.command.payload;
    const template = builtins[locale].find(({ id }) => id === templateId);
    const parent = parentId ? pages.get(parentId) : undefined;
    if (template && (!parentId || (parent?.workspaceId === workspaceId && !parent.locked && (parent.role === "editor" || parent.role === "full")))) pages.set(pendingGallery.pendingId, {
      type: "page", id: pendingGallery.pendingId, workspaceId, parentId, title: template.name, icon: template.icon,
      pageType: null, kind: "page", role: "editor", position: Number.MAX_SAFE_INTEGER,
      tree: { section: "space", parentId, createdAt: 0, spaceRow: null, sharedGrant: null },
    });
  }
  if (!grantsPending) for (const { pageId: id, title, destination, failure } of fileCreates ?? []) {
    if (!id || failure || pages.has(id)) continue;
    const { workspaceId } = destination;
    const parentId = destination.databaseId ?? destination.parentId ?? null;
    const parent = parentId ? pages.get(parentId) : undefined;
    // One that can't be made in a database any more has a failure: somebody can add rows to some projects of one they may only read.
    const row = !!destination.databaseId;
    if (parentId && (!parent || parent.workspaceId !== workspaceId || parent.locked || (!row && parent.role === "viewer"))) continue;
    pages.set(id, {
      type: "page", id, workspaceId, parentId, title, kind: row ? "row" : "page", pageType: "file", icon: null,
      role: parent?.role === "viewer" ? "editor" : (parent?.role ?? "editor"), position: Number.MAX_SAFE_INTEGER,
      // The pending File sidebar row already carries its status and opening action.
      tree: null,
    });
  }
  return {
    catalogReady,
    gallery,
    tree: {
      ...tree(frames, pages, commands),
      ...(grantsPending && { grantsPending }),
      ...(fileCreates?.length && { fileCreates }),
      ...(documentRecovery?.length && { documentRecovery }),
      ...(trashScope && { trashScope, catalogStamp }),
    },
  };
}

export async function readLocalFields(replica: Replica, target: string): Promise<Fields> {
  return replica.readSnapshot(function* (tx) {
    const catalog = yield* readCatalogState(tx);
    const recovery = yield* tx.all("SELECT 1 FROM sync_recovery");
    if (recovery.length || !catalog || replica.restoredFromBackup) return {};
    const entries = yield* readOutbox(tx);
    const fields: Fields = {};
    for (const entry of entries) {
      if (targetId(entry.command) !== target) continue;
      if (
        (entry.command.type === "row.create" || entry.command.type === "row.setCells") &&
        (entry.generation !== catalog.watermark.incarnation || entry.session !== catalog.session || catalog.reset)
      )
        continue;
      Object.assign(fields, receiptFields(entry), pendingFields(entry));
    }
    return fields;
  });
}
