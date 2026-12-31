import { eq } from "drizzle-orm";
import { t, type CellValue, type FileBody, type PageRole } from "@nibloft/shared";
import { newOperation } from "./change-context.js";
import type { Db, DbLike } from "./db/index.js";
import { attachments, filePageBodies, pages } from "./db/schema.js";
import { canAnnotate } from "./annotations.js";
import { fileStore, holdFiles, isAttachmentId } from "./files.js";
import { HttpError, notFound } from "./http.js";
import { settleKeys } from "./item-keys.js";
import { nextPosition, type PageMeta } from "./pages.js";
import { assertMayHaveChildren, assertPageTypeCreatable } from "./page-types.js";
import { CAN_CREATE_ROOT_PAGES, getChain, requirePageRole, requireWorkspaceRole } from "./permissions.js";
import { recordChanges } from "./row-changes.js";
import { insertRow } from "./row-creation.js";
import { requireRowMaker } from "./row-rights.js";

export interface StoredPdf {
  id: string;
  filename: string;
  mimeType: "application/pdf";
  size: number;
  sha256: string;
  pageCount?: number;
}

interface FileDestination {
  userId: string;
  workspaceId?: string;
  parentId?: string | null;
  databaseId?: string;
  /** Into a database, only for editors of the whole of it: see `requireRowMaker`. */
  whole?: boolean;
}

interface NewFilePage extends FileDestination {
  id: string;
  title: string;
  icon?: string | null;
  props?: Record<string, unknown>;
  attachment: StoredPdf;
}

const unavailableBody = () => new HttpError(409, "file_body_unavailable", t("error.fileBodyUnavailable"));

type FilePageInput = {
  id: string;
  workspaceId: string;
  parentId: string | null;
  kind: "page" | "row";
  title: string;
  userId: string;
  attachment: StoredPdf;
  props?: Record<string, CellValue>;
};

export function assertFilePageDestination(
  db: DbLike,
  { userId, workspaceId, parentId, kind }: Pick<FilePageInput, "userId" | "workspaceId" | "parentId" | "kind">,
) {
  if (parentId) {
    const { page: parent } = requirePageRole(db, userId, parentId, "editor");
    if (parent.workspaceId !== workspaceId || (kind === "row" && parent.kind !== "database")) throw notFound();
    if (kind === "page" && parent.kind === "database") throw new HttpError(400, "database_parent", t("error.addRowInstead"));
    assertMayHaveChildren(parent);
  } else {
    if (kind === "row") throw notFound();
    requireWorkspaceRole(db, userId, workspaceId, CAN_CREATE_ROOT_PAGES);
  }
  assertPageTypeCreatable(db, "file");
}

export function insertFilePageBody(db: DbLike, pageId: string, userId: string, attachment: StoredPdf) {
  db.insert(attachments)
    .values({ ...attachment, pageId, createdBy: userId })
    .run();
  db.insert(filePageBodies).values({ pageId, attachmentId: attachment.id }).run();
}

/** Writes a File page whose destination and cell values the caller has already checked (imports, internal callers). */
export function insertFilePageRecord(db: DbLike, input: FilePageInput) {
  const { id, workspaceId, parentId, kind, title, userId, attachment, props } = input;
  const page = db
    .insert(pages)
    .values({ id, workspaceId, parentId, kind, pageType: "file", title, props, createdBy: userId, position: nextPosition(db, workspaceId, parentId) })
    .returning()
    .get();
  insertFilePageBody(db, id, userId, attachment);
  if (kind === "row") settleKeys(db, parentId!, [id]);
  return page;
}

export function checkFileDestination(db: DbLike, { userId, workspaceId, parentId, databaseId, whole }: FileDestination) {
  if (databaseId) {
    const { page } = requireRowMaker(db, userId, databaseId, whole);
    if (getChain(db, page.id).at(-1)?.parentId !== null) throw notFound();
    if (workspaceId !== undefined && page.workspaceId !== workspaceId) throw notFound();
    return page.workspaceId;
  }
  if (!workspaceId) throw notFound();
  if (parentId) {
    const { page, chain } = requirePageRole(db, userId, parentId, "editor");
    if (chain.at(-1)?.parentId !== null) throw notFound();
    if (page.workspaceId !== workspaceId) throw notFound();
    assertMayHaveChildren(page);
    if (page.kind !== "page" && page.kind !== "row") throw new HttpError(400, "validation", t("error.filePageParent"));
  } else {
    requireWorkspaceRole(db, userId, workspaceId, CAN_CREATE_ROOT_PAGES);
  }
  return workspaceId;
}

/** Publishes a staged PDF verified by the caller, using its reserved attachment ID. */
export function insertFilePage(tx: DbLike, input: NewFilePage) {
  const { id, parentId, databaseId, userId, attachment, title, icon } = input;
  const workspaceId = checkFileDestination(tx, input);
  assertPageTypeCreatable(tx, "file");
  const page = databaseId
    ? insertRow(tx, { id, databaseId, userId, title, icon, values: input.props ?? {}, pageType: "file", whole: input.whole })
    : tx
        .insert(pages)
        .values({
          id,
          workspaceId,
          parentId,
          title,
          icon,
          pageType: "file",
          createdBy: userId,
          position: nextPosition(tx, workspaceId, parentId ?? null),
        })
        .returning()
        .get();
  insertFilePageBody(tx, id, userId, attachment);
  return page;
}

/** Publishes an already stored, validated PDF. The uploader retains responsibility for staging and retries. */
export async function createFilePage(db: Db, dataDir: string, input: FilePageInput) {
  const { attachment } = input;
  return holdFiles([attachment.id], async () => {
    if (
      !isAttachmentId(attachment.id) ||
      attachment.mimeType !== "application/pdf" ||
      !/^[0-9a-f]{64}$/.test(attachment.sha256) ||
      attachment.size <= 0 ||
      (await fileStore(dataDir).size(attachment.id)) !== attachment.size
    )
      throw unavailableBody();
    return db.transaction((tx) => {
      assertFilePageDestination(tx, input);
      return recordChanges(tx, newOperation("web", input.userId), () => insertFilePageRecord(tx, input));
    });
  });
}

export function filePageAttachment(db: DbLike, pageId: string) {
  const file = db
    .select({ attachment: attachments })
    .from(filePageBodies)
    .innerJoin(attachments, eq(attachments.id, filePageBodies.attachmentId))
    .where(eq(filePageBodies.pageId, pageId))
    .get()?.attachment;
  return file?.pageId === pageId && file.mimeType === "application/pdf" ? file : undefined;
}

export function filePageOriginal(db: DbLike, pageId: string) {
  const file = filePageAttachment(db, pageId);
  return file?.sha256 ? { ...file, sha256: file.sha256 } : undefined;
}

export async function readFileBody(db: Db, dataDir: string, page: Pick<PageMeta, "id" | "locked">, role: PageRole): Promise<FileBody> {
  const file = filePageOriginal(db, page.id);
  if (!file) throw unavailableBody();
  const actions: FileBody["actions"] = [];
  if ((await fileStore(dataDir).size(file.id)) === file.size) {
    actions.push("download");
    if (!page.locked && canAnnotate(role)) actions.push("annotate");
  }
  return {
    pageType: "file",
    schemaVersion: 1,
    revision: 1,
    attachmentId: file.id,
    filename: file.filename,
    mimeType: file.mimeType,
    size: file.size,
    sha256: file.sha256,
    ...(file.pageCount !== null ? { pageCount: file.pageCount } : {}),
    actions,
  };
}
