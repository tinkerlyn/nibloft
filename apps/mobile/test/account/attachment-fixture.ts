import { createHash } from "node:crypto";
import { join } from "node:path";
import type { Replica } from "../../src/storage";
import { account, type Ipad } from "./deleted-account-fixture";

/** `draft`: the picture of a comment that is still being written, `comment`: of one that wasn't sent. */
export type AttachmentKind = "cover" | "cell" | "page" | "comment" | "draft";
export const attachmentKinds: readonly AttachmentKind[] = ["cover", "cell", "page", "comment", "draft"];
const digest = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

/** One attachment waiting to be sent, kept the way its feature keeps it. */
export async function attach(replica: Replica, kind: AttachmentKind, text: string = kind, filename = "notes.txt") {
  const bytes = new TextEncoder().encode("attachment " + text);
  const file = { hash: digest(bytes), size: bytes.length };
  const id = digest(new TextEncoder().encode(kind + text + filename)).slice(0, 32);
  const stage = await replica.createStaging({ authored: true });
  await replica.appendStaging(stage, bytes);
  await replica.publishBlob(stage, { ...file, owner: "test:" + id, pendingUploadId: id });
  await replica.write(function* (tx) {
    if (kind === "cover") {
      const command = { id, type: "page.setCover", dependsOn: [], payload: { id: "own-page" } };
      yield* tx.run(
        { table: "sync_outbox" },
        "INSERT INTO sync_outbox (id, command, effect, generation, session, state, reason) VALUES (?, ?, '{}', 'generation', 'session', 'not_sent', 'conflicted')",
        [id, JSON.stringify(command)],
      );
      yield* tx.run(
        { table: "page_cover_drafts" },
        "INSERT INTO page_cover_drafts (command_id, hash, upload_id, size, filename, content_type) VALUES (?, ?, ?, ?, 'cover.png', 'image/png')",
        [id, file.hash, id, file.size],
      );
    } else if (kind === "comment" || kind === "draft") {
      if (kind === "comment") {
        const command = { id, type: "comment.create", dependsOn: [], payload: { id: "thread-" + id, pageId: "own-page", commentId: id, body: "Look", files: [id] } };
        yield* tx.run(
          { table: "sync_outbox" },
          "INSERT INTO sync_outbox (id, command, effect, generation, session, state, reason) VALUES (?, ?, '{}', 'generation', 'session', 'not_sent', 'comment_file_refused')",
          [id, JSON.stringify(command)],
        );
      }
      yield* tx.run(
        { table: "comment_uploads" },
        `INSERT INTO comment_uploads (id, key, page_id, command_id, hash, size, filename, media_type, start_request, finalize_request, created_at)
         VALUES (?, ?, 'own-page', ?, ?, ?, 'photo.png', 'image/png', ?, ?, 1)`,
        [id, "key-" + id, kind === "comment" ? id : null, file.hash, file.size, "start-" + id, "finalize-" + id],
      );
    } else if (kind === "cell") {
      yield* tx.run(
        { table: "database_file_uploads" },
        `INSERT INTO database_file_uploads (id, selection, database_id, row_id, property_id, row_title, property_name, hash, size, filename, media_type, start_request, finalize_request)
         VALUES (?, '{}', 'database', 'row', 'files', 'Row', 'Files', ?, ?, ?, 'text/plain', ?, ?)`,
        [id, file.hash, file.size, filename, "start-" + id, "finalize-" + id],
      );
    } else {
      const intent = {
        destination: { workspaceId: "personal", parentId: null },
        title: "Chapter",
        file: { ...file, filename: "chapter.pdf", contentType: "application/pdf" },
      };
      yield* tx.run({ table: "file_page_outbox" }, "INSERT INTO file_page_outbox (id, generation, intent) VALUES (?, 'generation', ?)", [
        id,
        JSON.stringify(intent),
      ]);
    }
  });
  const comment = `Comment-${file.hash}.png`;
  const name = { comment, draft: comment, cover: `Cover-${file.hash}.png`, cell: `FileCell-${file.hash}.${filename.split(".").pop()}`, page: `File-${file.hash}.pdf` }[kind];
  return { kind, id, hash: file.hash, name, text: "attachment " + text };
}
export type Attachment = Awaited<ReturnType<typeof attach>>;

export const originalOf = async (device: Ipad, { hash }: Attachment) => join(await device.directory(account), "originals", hash);

/** The file goes from storage while its record stays, as after a restore that lost it. */
export async function loseFile(device: Ipad, attachment: Attachment) {
  await device.files.remove(await originalOf(device, attachment));
}

const listOf = { cover: "coverDrafts", cell: "fileCells", page: "filePages", comment: "commentFiles", draft: "commentFiles" } as const;
type Listed = { separateFile: string | null };
export const body = (content: string) => JSON.parse(content.slice(content.indexOf("{"))) as Record<string, unknown> & { unreadable?: string[] };
/** The names under which the export says that it carries this kind of attachment. */
export const separateFiles = (content: string, kind: AttachmentKind) =>
  ((body(content)[listOf[kind]] ?? []) as Listed[]).map(({ separateFile }) => separateFile);
