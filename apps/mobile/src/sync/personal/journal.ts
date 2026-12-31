import { commentBodyInput, type CommentFormat, type ReactionSign } from "../../reuse/personal";
import type { Task, WriteTransaction } from "../../storage";
import { discardCommentChanges, enqueueIn, newCommandId, type Entry } from "../outbox";
import type { SyncServices } from "../types";
import { giveFilesTo } from "../../discussion/uploads";
import { isDiscussionCommand, type DiscussionCommand } from "./commands";
import { readDiscussionSnapshot } from "./discussion";
import { canChangeComment, discussionPending, hasReacted, projectDiscussion } from "./projection";

/** `files` are its files in their order, those that are only on this iPad so far among them. Without it, a new comment has none and one that is changed keeps its own. */
type Written = { body: string; format?: CommentFormat; files?: string[] };
export type DiscussionAction =
  | ({ type: "comment.create" } & Written)
  | ({ type: "comment.reply" } & Written)
  | { type: "comment.resolve"; resolved: boolean }
  | ({ type: "comment.edit"; commentId: string; expectedBody?: string } & Written)
  | { type: "comment.delete"; commentId: string }
  | { type: "comment.react"; commentId: string; sign: ReactionSign; given: boolean };

export type DiscussionAuthor = { id: string; name: string; avatarUrl?: string | null };

const outbox = { table: "sync_outbox" };
const canFold = (entry: Entry) => entry.state === "queued" && !entry.wire_command;
const closed = () => new Error("The discussion is unavailable for editing.");
const active = (entry: Entry) => discussionPending(entry) || entry.state === "applied";

function threadWrite({ command }: Entry, threadId: string) {
  return (command.type === "comment.create" || command.type === "comment.reply" || command.type === "comment.resolve") && command.payload.id === threadId;
}

const reactsWith = ({ command }: Entry, id: string, sign: ReactionSign) =>
  command.type === "comment.react" && command.payload.id === id && command.payload.sign === sign;

function* discardNewThread(tx: WriteTransaction, entries: Entry[], threadId: string): Task<void> {
  for (const entry of entries) {
    if (canFold(entry) && isDiscussionCommand(entry.command) && (entry.effect.personal?.threadId ?? entry.command.payload.id) === threadId) {
      yield* tx.run(outbox, "DELETE FROM sync_outbox WHERE id = ?", [entry.id]);
    }
  }
}

export function* queueDiscussionIn(
  tx: WriteTransaction,
  services: SyncServices,
  pageId: string,
  threadId: string,
  author: DiscussionAuthor,
  action: DiscussionAction,
): Task<string> {
  const support = services.transport.personal?.support();
  if (action.type === "comment.react") {
    if (!support?.commentReactions) throw closed();
  } else if (action.type !== "comment.reply" && action.type !== "comment.resolve" && !support?.commentWrites) throw closed();
  const cache = yield* readDiscussionSnapshot(tx, pageId);
  const { context, entries } = cache;
  if (!cache.canComment || !context) throw closed();
  // Only for a server that takes it. One that doesn't makes a new comment plain, and leaves the format of one that is there.
  const files = "body" in action ? action.files : undefined;
  if (files?.length && !support?.commentFileWrites) throw closed();
  const written =
    "body" in action
      ? commentBodyInput.parse({ body: action.body, ...(support?.commentFormats && { format: action.format }), ...(support?.commentFileWrites && files && { files }) })
      : { body: "" };
  const personal = { pageId, threadId, authorName: author.name, authorAvatarUrl: author.avatarUrl };
  if (action.type === "comment.create") {
    const id = newCommandId(services);
    const commentId = newCommandId(services);
    const command = yield* enqueueIn(
      tx,
      services,
      { type: action.type, payload: { id, pageId, commentId, ...written }, base: {}, dependsOn: [] },
      { personal: { ...personal, threadId: id } },
      context,
    );
    if (files) yield* giveFilesTo(tx, command, pageId, files, new Set());
    return id;
  }

  const thread = projectDiscussion(cache, author.id).threads.find(({ id }) => id === threadId);
  if (!thread || (!thread.target && !thread.localCreate)) throw closed();
  const prerequisite = entries.findLast((entry) => active(entry) && threadWrite(entry, threadId));
  if (action.type === "comment.reply") {
    const command = yield* enqueueIn(
      tx,
      services,
      {
        type: action.type,
        payload: { id: threadId, ...written },
        base: {},
        dependsOn: thread.localCreate ? [thread.localCreate] : [],
      },
      { personal },
      context,
    );
    if (files) yield* giveFilesTo(tx, command, pageId, files, new Set());
    return command;
  }
  if (action.type === "comment.resolve") {
    const revision = thread.target?.fields.resolved?.revision;
    if (!revision && !prerequisite) throw closed();
    return yield* enqueueIn(
      tx,
      services,
      {
        type: action.type,
        payload: { id: threadId, resolved: action.resolved },
        base: { resolved: prerequisite ? { commandId: prerequisite.id } : revision! },
        dependsOn: prerequisite ? [prerequisite.id] : [],
      },
      { personal, fields: { resolved: action.resolved } },
      thread.target ? { ...context, target: thread.target } : context,
    );
  }

  const provisional = action.commentId;
  const [proof] = yield* tx.all<{ target_id: string }>(
    "SELECT target_id FROM sync_command_proofs WHERE id = ? AND scope_id = ? AND session = ? AND generation = ? AND expires_at > ?",
    [provisional, pageId, context.session, context.generation, (services.now ?? Date.now)()],
  );
  const id = proof?.target_id ?? provisional;
  const comment = thread.comments.find((item) => item.id === id);
  if (action.type === "comment.react") {
    if (!comment) throw closed();
    const { sign, given } = action;
    // Only the last word on a sign goes out: what is still waiting, or was held back, says no more.
    const outdated = new Set(entries.filter((entry) => (canFold(entry) || entry.state === "not_sent") && reactsWith(entry, id, sign)).map((entry) => entry.id));
    for (const entry of outdated) yield* tx.run(outbox, "DELETE FROM sync_outbox WHERE id = ?", [entry]);
    const left = projectDiscussion({ ...cache, entries: entries.filter((entry) => !outdated.has(entry.id)) }, author.id);
    const now = left.threads.find((item) => item.id === threadId)?.comments.find((item) => item.id === id);
    if (now && hasReacted(now, sign, author.id) === given) return id;
    const { source } = comment;
    const waits = source && source.state !== "applied";
    return yield* enqueueIn(
      tx,
      services,
      { type: action.type, payload: { id, sign, given }, base: {}, dependsOn: waits ? [source.id] : [] },
      { personal: { ...personal, replyId: waits && source.command.type === "comment.reply" ? source.id : undefined } },
      context,
    );
  }
  if (!comment || !canChangeComment(comment, author.id)) throw closed();
  const known = new Set(comment.files?.map((file) => file.id));
  if (action.type === "comment.edit" && action.expectedBody !== undefined && action.expectedBody !== comment.body) {
    const held = yield* enqueueIn(tx, services, { type: action.type, payload: { id, ...written }, base: {}, dependsOn: [] }, { personal }, context);
    yield* tx.run(outbox, "UPDATE sync_outbox SET state = 'not_sent', reason = 'conflicted', base_values = ?, review_values = ? WHERE id = ?", [
      JSON.stringify({ body: action.expectedBody }),
      JSON.stringify({ body: comment.body }),
      held,
    ]);
    if (files) yield* giveFilesTo(tx, held, pageId, files, known);
    return held;
  }
  const source = comment.source;
  const edit = entries.findLast((entry) => active(entry) && entry.command.type === "comment.edit" && entry.command.payload.id === id);
  if (action.type === "comment.delete") yield* discardCommentChanges(tx, pageId, id);
  if (
    (action.type === "comment.delete" || !edit) &&
    source &&
    canFold(source) &&
    source.session === context.session &&
    source.generation === context.generation &&
    (action.type !== "comment.delete" || source.command.type !== "comment.create" || thread.comments.length === 1)
  ) {
    if (action.type === "comment.edit") {
      const command = source.command as Extract<DiscussionCommand, { type: "comment.create" | "comment.reply" }>;
      yield* tx.run(outbox, "UPDATE sync_outbox SET command = ? WHERE id = ?", [
        JSON.stringify({ ...command, payload: { ...command.payload, ...written } }),
        source.id,
      ]);
      if (files) yield* giveFilesTo(tx, source.id, pageId, files, known);
    } else if (source.command.type === "comment.create") {
      yield* discardNewThread(tx, entries, threadId);
    } else {
      const create = entries.find(({ id }) => id === thread.localCreate);
      if (thread.comments.length === 1 && create?.command.type === "comment.create" && canFold(create)) {
        const firstId = create.command.payload.commentId;
        if (entries.some((entry) => canFold(entry) && entry.command.type === "comment.delete" && entry.command.payload.id === firstId)) {
          yield* discardNewThread(tx, entries, threadId);
          return source.id;
        }
      }
      yield* tx.run(outbox, "DELETE FROM sync_outbox WHERE id = ?", [source.id]);
      for (const entry of entries) {
        const { command } = entry;
        if (!canFold(entry) || command.type !== "comment.resolve" || !command.dependsOn.includes(source.id)) continue;
        const prior = entries.findLast((item) => item.id !== source.id && item.sequence < entry.sequence && active(item) && threadWrite(item, threadId));
        const revision = thread.target?.fields.resolved?.revision;
        if (!prior && !revision) continue;
        const replacement = { ...command, base: { resolved: prior ? { commandId: prior.id } : revision }, dependsOn: prior ? [prior.id] : [] };
        yield* tx.run(outbox, "UPDATE sync_outbox SET command = ? WHERE id = ?", [JSON.stringify(replacement), entry.id]);
      }
    }
    return source.id;
  }

  const replyId = source?.command.type === "comment.reply" && source.state !== "applied" ? source.id : undefined;
  if (action.type === "comment.delete") {
    const dependsOn = source && source.state !== "applied" ? [source.id] : [];
    return yield* enqueueIn(tx, services, { type: action.type, payload: { id }, base: {}, dependsOn }, { personal: { ...personal, replyId } }, context);
  }
  const dependsOn = edit ? [edit.id] : source ? [source.id] : [];
  const revision = comment.target?.fields.body?.revision;
  const command = yield* enqueueIn(
    tx,
    services,
    {
      type: "comment.edit",
      payload: { id, ...written },
      base: edit ? { body: { commandId: edit.id } } : revision ? { body: revision } : {},
      dependsOn,
    },
    { personal: { ...personal, replyId, awaitBody: !edit && !revision ? comment.body : undefined } },
    comment.target ? { ...context, target: comment.target } : context,
  );
  if (files) yield* giveFilesTo(tx, command, pageId, files, known);
  return command;
}
