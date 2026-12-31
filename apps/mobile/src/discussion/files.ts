import { accountAssetLimit, type AssetChunk } from "../connection/assets";
import { ConnectionError } from "../connection/errors";
import type { CommentFile } from "../reuse/personal";
import type { Replica, WriteTransaction } from "../storage";
import { finishFilePurges } from "../sync/catalog";

/*
 * The pictures and files of comments. They are fetched when a discussion shows them, or when one is opened, never ahead, and
 * kept in the replica from then on (see migration.ts), so that they are there offline too.
 */

/** The smaller copy that a list shows, as on the web. */
export const LIST_WIDTH = 640;
/** What the copies may take up here together. The ones not seen for longest go first. */
export const KEEP_BYTES = 200 * 1024 * 1024;
const DAY = 86_400_000;

export type CommentFileRemote = {
  /** Up to 2 MiB of a file: the smaller copy of a picture, or a part of the file itself. */
  read(id: string, part: { width: number } | { start: number; end: number }, signal?: AbortSignal): Promise<{ status: number; data?: AssetChunk }>;
};
export type FileStore = Pick<
  Replica,
  "read" | "write" | "createStaging" | "appendStaging" | "digestStaging" | "discardStaging" | "publishBlob" | "originalPath" | "collectBlob"
>;
/** A copy on this iPad, and what kind of file it is: a smaller copy is a WebP, whatever the picture is. */
export type KeptCopy = { path: string; mediaType: string };

/** The comment that has the file isn't on this iPad any more: it was deleted, or access has ended. */
export class CommentFileGone extends Error {}

const bytesOf = (base64: string) => Uint8Array.from(atob(base64), (value) => value.charCodeAt(0));
const table = { table: "comment_files" };
const ownerOf = (id: string, width: number) => `comment-file:${id}:${width}`;

export class CommentFiles {
  readonly #running = new Map<string, Promise<KeptCopy>>();
  /** Pictures come one after the other, so that a long discussion doesn't use up what the server allows in a minute. */
  #pictures: Promise<unknown> = Promise.resolve();
  #notBefore = 0;

  constructor(
    readonly replica: Replica | FileStore,
    private readonly remote: CommentFileRemote,
    private readonly now = Date.now,
    private readonly budget = KEEP_BYTES,
  ) {}

  /** The copy that is here, if it is: also of a file that hasn't left this iPad yet. */
  async kept(id: string, width = 0): Promise<KeptCopy | undefined> {
    const [row] = await this.replica.read<{ hash: string; media_type: string; used_at: number }>(
      "SELECT hash, media_type, used_at FROM comment_files WHERE id = ? AND width = ?",
      [id, width],
    );
    const path = row && (await this.replica.originalPath(row.hash));
    if (!path) return width ? undefined : this.#waiting(id);
    const now = this.now();
    if (row.used_at < now - DAY)
      await this.replica.write((tx) => tx.run(table, "UPDATE comment_files SET used_at = ? WHERE id = ? AND width = ?", [now, id, width]));
    return { path, mediaType: row.media_type };
  }

  async #waiting(id: string): Promise<KeptCopy | undefined> {
    const [row] = await this.replica.read<{ hash: string; media_type: string }>("SELECT hash, media_type FROM comment_uploads WHERE id = ?", [id]);
    const path = row && (await this.replica.originalPath(row.hash));
    return path ? { path, mediaType: row.media_type } : undefined;
  }

  /** A picture for the list: from here, else from the server. */
  picture(pageId: string, file: CommentFile, signal?: AbortSignal): Promise<KeptCopy> {
    return this.#once(ownerOf(file.id, LIST_WIDTH), async () => {
      const here = (await this.kept(file.id, LIST_WIDTH)) ?? (await this.kept(file.id));
      if (here) return here;
      const turn = this.#pictures.then(() => this.#small(pageId, file, signal));
      this.#pictures = turn.catch(() => undefined);
      return turn;
    });
  }

  /** The file itself, to open it: from here, else from the server. */
  original(pageId: string, file: CommentFile, signal?: AbortSignal): Promise<KeptCopy> {
    return this.#once(ownerOf(file.id, 0), async () => (await this.kept(file.id)) ?? this.#parts(pageId, file, signal));
  }

  #once(key: string, work: () => Promise<KeptCopy>) {
    const running = this.#running.get(key);
    if (running) return running;
    const started = work().finally(() => this.#running.delete(key));
    this.#running.set(key, started);
    return started;
  }

  async #small(pageId: string, file: CommentFile, signal?: AbortSignal): Promise<KeptCopy> {
    signal?.throwIfAborted();
    if (this.now() < this.#notBefore) throw new ConnectionError("api_error", { status: 429 });
    let answer;
    try {
      answer = await this.remote.read(file.id, { width: LIST_WIDTH }, signal);
    } catch (error) {
      if (!(error instanceof ConnectionError)) throw error;
      if (error.details.status === 429) this.#notBefore = this.now() + (error.details.retryAfterMs ?? 60_000);
      // A large picture that the server has no smaller copy of.
      if (error.code === "response_too_large") return this.original(pageId, file, signal);
      throw error;
    }
    const { status, data } = answer;
    const bytes = data && bytesOf(data.base64);
    const mediaType = data?.contentType.split(";")[0]!.trim();
    if (status !== 200 || !bytes || !mediaType?.startsWith("image/")) throw new ConnectionError("malformed");
    return this.#keep(pageId, file.id, LIST_WIDTH, mediaType, (append) => append(bytes), signal);
  }

  #parts(pageId: string, file: CommentFile, signal?: AbortSignal) {
    return this.#keep(
      pageId,
      file.id,
      0,
      file.mimeType,
      async (append) => {
        for (let start = 0; start < file.size;) {
          const end = Math.min(start + accountAssetLimit, file.size) - 1;
          const { status, data } = await this.remote.read(file.id, { start, end }, signal);
          const bytes = data && bytesOf(data.base64);
          const whole = status === 200 && start === 0 && end === file.size - 1;
          if (bytes?.length !== end - start + 1 || !(whole || (status === 206 && data?.contentRange === `bytes ${start}-${end}/${file.size}`)))
            throw new ConnectionError("malformed");
          await append(bytes);
          start = end + 1;
        }
      },
      signal,
    );
  }

  async #keep(
    pageId: string,
    id: string,
    width: number,
    mediaType: string,
    fill: (append: (bytes: Uint8Array) => Promise<void>) => Promise<void>,
    signal?: AbortSignal,
  ): Promise<KeptCopy> {
    const { replica } = this;
    const now = this.now();
    const stage = await replica.createStaging();
    let hash: string;
    try {
      await fill(async (bytes) => {
        signal?.throwIfAborted();
        await replica.appendStaging(stage, bytes);
      });
      signal?.throwIfAborted();
      const digest = await replica.digestStaging(stage);
      hash = digest.hash;
      await replica.publishBlob(stage, { hash, size: digest.size, owner: ownerOf(id, width) }, function* (tx) {
        // It was asked for by somebody who had the comment. Only if that still holds is it kept, and shown.
        const [comment] = yield* tx.all(
          `SELECT 1 FROM personal_comment_threads t, json_each(t.thread, '$.comments') c, json_each(c.value, '$.files') f
           WHERE t.page_id = ? AND f.value ->> 'id' = ? LIMIT 1`,
          [pageId, id],
        );
        if (!comment) throw new CommentFileGone();
        yield* tx.run(table, "DELETE FROM comment_files WHERE id = ? AND width = ?", [id, width]);
        yield* tx.run(table, "INSERT INTO comment_files VALUES (?, ?, ?, ?, ?, ?, ?)", [id, width, pageId, hash, digest.size, mediaType, now]);
      });
    } catch (error) {
      await replica.discardStaging(stage).catch(() => undefined);
      throw error;
    }
    const { budget } = this;
    const dropped = await replica.write((tx) => dropOldest(tx, budget, id));
    if (dropped) await finishFilePurges(replica as Replica);
    const path = await replica.originalPath(hash);
    if (!path) throw new CommentFileGone();
    return { path, mediaType };
  }
}

function* dropOldest(tx: WriteTransaction, budget: number, except: string) {
  const { changes } = yield* tx.run(
    table,
    `DELETE FROM comment_files WHERE id <> ? AND (id, width) IN (
      SELECT id, width FROM (SELECT id, width, sum(size) OVER (ORDER BY used_at DESC, id, width) AS total FROM comment_files) WHERE total > ?
    )`,
    [except, budget],
  );
  return changes > 0;
}
