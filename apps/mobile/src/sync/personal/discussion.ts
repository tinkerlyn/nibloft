import { pageUploads } from "../../discussion/uploads";
import { commentMentions, type CommentFile } from "../../reuse/personal";
import { readPageAccess } from "../../document/edit/pageAccess";
import type { ReadTransaction, Replica, Task } from "../../storage";
import { readCatalogState } from "../catalog";
import { readOutbox, recoveryLocked, type Entry } from "../outbox";
import type { CommandContext } from "../types";
import { discussionAccess, type DiscussionAccess } from "./foreground";
import { hasCommentHead, readCommentHead, readCommentThreads } from "./store";
import type { PersonalThread } from "./wire";

export type DiscussionCache = {
  status: "loading" | "ready" | "unavailable";
  threads: PersonalThread[];
  entries: Entry[];
  context?: CommandContext;
  access?: DiscussionAccess;
  names?: Record<string, string>;
  /** The files of comments written here that haven't arrived. */
  uploads?: CommentFile[];
  canComment: boolean;
};

const empty: DiscussionCache = { status: "unavailable", threads: [], entries: [], canComment: false };

export async function readDiscussion(replica: Replica, id: string, active: () => boolean, panel = false): Promise<DiscussionCache> {
  if (replica.restoredFromBackup) return empty;
  const snapshot = await replica.readSnapshot(function* (tx) {
    const cache = yield* readDiscussionSnapshot(tx, id);
    if (!panel) return cache;
    const access = yield* discussionAccess(tx, id, Date.now());
    return access ? { ...cache, access } : { ...empty, entries: cache.entries };
  });
  return active() ? snapshot : empty;
}

export function* readDiscussionSnapshot(tx: ReadTransaction, id: string): Task<DiscussionCache> {
  if (yield* recoveryLocked(tx)) return empty;
  const entries = yield* readOutbox(tx, false, id);
  const head = yield* readCommentHead(tx, id);
  const catalog = yield* readCatalogState(tx);
  if (!catalog || head?.unavailable) return { ...empty, entries, status: head?.unavailable ? "unavailable" : "loading" };
  const context = { session: catalog.session, generation: catalog.watermark.incarnation };
  if (!hasCommentHead(head, context)) return { ...empty, entries, status: "loading" };
  const threads = yield* readCommentThreads(tx, id);
  const comments = threads.flatMap(({ comments }) => comments);
  const mentioned = new Set(comments.flatMap(({ body }) => commentMentions(body)));
  for (const { authorId, authorName } of comments) if (authorName) mentioned.delete(authorId);
  const authors = mentioned.size
    ? yield* tx.all<{ author: string; name: string }>(
        `SELECT json_extract(frame, '$.value.authorId') AS author, json_extract(frame, '$.value.authorName') AS name
           FROM personal_frames WHERE kind = 'comment' AND name <> '' AND author IN (SELECT value FROM json_each(?))
           ORDER BY json_extract(frame, '$.value.createdAt')`,
        [JSON.stringify([...mentioned])],
      )
    : [];
  // An item that the catalog doesn't list has the role of its database.
  const role = (yield* readPageAccess(tx, id))?.role;
  const uploads = yield* pageUploads(tx, id);
  return {
    status: "ready",
    threads,
    context,
    entries,
    ...(uploads.length && { uploads }),
    names: Object.fromEntries(authors.map(({ author, name }) => [author, name])),
    canComment: !catalog.reset && role !== "viewer" && (role !== undefined || threads.some(({ target }) => !!target)),
  };
}
