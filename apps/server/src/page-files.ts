import { eq, sql } from "drizzle-orm";
import { atLeast, t, type PageFile, type PageFiles } from "@nibloft/shared";
import { cleanDeletedAttachments } from "./attachments.js";
import { yDocToProsemirrorJSON, type Collab } from "./collab.js";
import type { Db, DbLike } from "./db/index.js";
import { attachments } from "./db/schema.js";
import { HttpError, notFound } from "./http.js";
import { assertUnlocked } from "./locks.js";
import { pageReader, requirePageRole } from "./permissions.js";
import { avatarUrl } from "./users.js";

interface Listed {
  id: string;
  filename: string;
  mimeType: string;
  size: number;
  createdAt: number;
  userId: string | null;
  name: string;
  avatar: string | null;
}

/**
 * The section "Files" of a page: the files attached to it, whoever put them there and by which way. Only the role on this page is
 * asked for, never one on its database: somebody can have a single item of one.
 *
 * Left out are files that belong to something else on the page, which shows them itself and would break without them: its cover, the
 * PDF of a File page, a cover that a device is still choosing, and those of a file column. The last are left out after they were
 * taken out of the column too: that can be undone, and not everybody who reads the row is sent every column.
 */
const listed = (db: DbLike, pageId: string, fileId?: string) =>
  db.all<Listed>(sql`
    SELECT a.id, a.filename, a.mime_type AS mimeType, a.size, a.created_at AS createdAt, u.id AS userId, u.name, u.avatar
    FROM attachments a JOIN pages p ON p.id = a.page_id LEFT JOIN users u ON u.id = a.created_by
    WHERE a.page_id = ${pageId} ${fileId === undefined ? sql`` : sql`AND a.id = ${fileId}`}
      AND NOT instr(coalesce(p.cover, '') || ' ' || coalesce(p.icon, '') || ' ' || coalesce(p.props, ''), a.id)
      AND NOT EXISTS (SELECT 1 FROM file_page_bodies b WHERE b.attachment_id = a.id)
      AND NOT EXISTS (SELECT 1 FROM mobile_cover_drafts d WHERE d.attachment_id = a.id)
      AND NOT EXISTS (SELECT 1 FROM row_changes c WHERE c.row_id = a.page_id AND instr(c.cells, a.id))
    ORDER BY a.created_at DESC, a.id
  `);

const IDS = /[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}/g;
/**
 * The ids that the page's text names, as it is stored and, while somebody has it open, as it is being typed. Read as a text in one
 * pass, never as a document.
 */
function namedInText(collab: Pick<Collab, "documents">, db: DbLike, pageId: string): Set<string> {
  const stored = db.get<{ json: string | null }>(sql`SELECT content_json AS json FROM pages WHERE id = ${pageId}`)?.json ?? "";
  const live = collab.documents.get(pageId);
  return new Set([stored, live ? JSON.stringify(yDocToProsemirrorJSON(live)) : ""].flatMap((text) => text.match(IDS) ?? []));
}

export function listPageFiles(db: DbLike, collab: Pick<Collab, "documents">, userId: string, pageId: string): PageFiles {
  const { page, role } = requirePageRole(db, userId, pageId, "viewer");
  const rows = listed(db, page.id);
  const inText = rows.length ? namedInText(collab, db, page.id) : new Set<string>();
  return {
    files: rows.map(({ id, filename, mimeType, size, createdAt, userId, name, avatar }): PageFile => ({
      id,
      filename,
      mimeType,
      size,
      url: `/api/attachments/${id}`,
      createdAt: new Date(createdAt).toISOString(),
      createdBy: userId === null ? null : { id: userId, name, avatarUrl: avatarUrl({ id: userId, avatar }) },
      inText: inText.has(id),
    })),
    canEdit: atLeast(role, "editor") && !page.locked,
  };
}

/** A file of the list, for who may change it. One the list doesn't have is answered like one that doesn't exist. */
function requirePageFile(tx: DbLike, userId: string, pageId: string, fileId: string) {
  const { page } = requirePageRole(tx, userId, pageId, "editor");
  if (!listed(tx, page.id, fileId).length) throw notFound();
  assertUnlocked(page);
}

/** What is written in the text stays: a file block there has a name of its own. */
export const renamePageFile = (db: Db, userId: string, pageId: string, fileId: string, filename: string) =>
  db.transaction(
    (tx) => {
      requirePageFile(tx, userId, pageId, fileId);
      tx.update(attachments)
        .set({ filename: cleanFilename(filename) })
        .where(eq(attachments.id, fileId))
        .run();
    },
    { behavior: "immediate" },
  );

export const cleanFilename = (name: string) => name.replace(/[\\/\r\n]/g, "_").slice(0, 255);

/** Whether the text of another page that this person can open shows it: text copied there names the same file. */
function namedElsewhere(db: DbLike, userId: string, pageId: string, fileId: string): boolean {
  const others = db.all<{ id: string }>(sql`SELECT id FROM pages WHERE id <> ${pageId} AND deleted_at IS NULL AND instr(content_json, ${fileId})`);
  const ids = others.map(({ id }) => id);
  return ids.length > 0 && ids.some(pageReader(db, userId, ids));
}

/** `used`: the person was told that a text shows it. Without that, such a file stays. */
export async function deletePageFile(
  { db, collab, dataDir }: { db: Db; collab: Pick<Collab, "documents">; dataDir: string },
  file: { userId: string; pageId: string; fileId: string; used: boolean },
  onError: (error: unknown) => void,
) {
  const { userId, pageId, fileId, used } = file;
  db.transaction(
    (tx) => {
      requirePageFile(tx, userId, pageId, fileId);
      if (!used && namedInText(collab, tx, pageId).has(fileId)) throw new HttpError(409, "file_in_text", t("error.fileInText"));
      if (!used && namedElsewhere(tx, userId, pageId, fileId)) throw new HttpError(409, "file_in_other_text", t("error.fileInOtherText"));
      tx.delete(attachments).where(eq(attachments.id, fileId)).run();
    },
    { behavior: "immediate" },
  );
  // Its record is gone and with it all access: what couldn't be removed from the store goes with the next regular sweep.
  await cleanDeletedAttachments(db, dataDir, [fileId]).catch(onError);
}
