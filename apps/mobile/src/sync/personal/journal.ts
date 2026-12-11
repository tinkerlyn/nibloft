import { commentBodyInput } from "../../reuse/personal";
import type { Task, WriteTransaction } from "../../storage";
import { discardCommentEdits, enqueueIn, newCommandId, type Entry } from "../outbox";
import type { SyncServices } from "../types";
import { isDiscussionCommand, type DiscussionCommand } from "./commands";
import { readDiscussionSnapshot } from "./discussion";
import { canChangeComment, discussionPending, projectDiscussion } from "./projection";

export type DiscussionAction =
  | { type: "comment.create"; body: string }
  | { type: "comment.reply"; body: string }
  | { type: "comment.resolve"; resolved: boolean }
  | { type: "comment.edit"; commentId: string; body: string; expectedBody?: string }
  | { type: "comment.delete"; commentId: string };

export type DiscussionAuthor = { id: string; name: string; avatarUrl?: string | null };

const outbox = { table: "sync_outbox" };
const canFold = (entry: Entry) => entry.state === "queued" && !entry.wire_command;
const closed = () => new Error("The discussion is unavailable for editing.");
const active = (entry: Entry) => discussionPending(entry) || entry.state === "applied";

function threadWrite({ command }: Entry, threadId: string) {
  return (command.type === "comment.create" || command.type === "comment.reply" || command.type === "comment.resolve") && command.payload.id === threadId;
}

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
  if (action.type !== "comment.reply" && action.type !== "comment.resolve" && !support?.commentWrites) throw closed();
  const cache = yield* readDiscussionSnapshot(tx, pageId);
  const { context, entries } = cache;
  if (!cache.canComment || !context) throw closed();
  const body = "body" in action ? commentBodyInput.parse({ body: action.body }).body : "";
  const personal = { pageId, threadId, authorName: author.name, authorAvatarUrl: author.avatarUrl };
  if (action.type === "comment.create") {
    const id = newCommandId(services);
    const commentId = newCommandId(services);
    yield* enqueueIn(
      tx,
      services,
      { type: action.type, payload: { id, pageId, commentId, body }, base: {}, dependsOn: [] },
      { personal: { ...personal, threadId: id } },
      context,
    );
    return id;
  }

  const thread = projectDiscussion(cache, author.id).threads.find(({ id }) => id === threadId);
  if (!thread || (!thread.target && !thread.localCreate)) throw closed();
  const prerequisite = entries.findLast((entry) => active(entry) && threadWrite(entry, threadId));
  if (action.type === "comment.reply") {
    return yield* enqueueIn(
      tx,
      services,
      {
        type: action.type,
        payload: { id: threadId, body },
        base: {},
        dependsOn: thread.localCreate ? [thread.localCreate] : [],
      },
      { personal },
      context,
    );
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
  if (!comment || !canChangeComment(comment, author.id)) throw closed();
  if (action.type === "comment.edit" && action.expectedBody !== undefined && action.expectedBody !== comment.body) {
    const held = yield* enqueueIn(tx, services, { type: action.type, payload: { id, body }, base: {}, dependsOn: [] }, { personal }, context);
    yield* tx.run(outbox, "UPDATE sync_outbox SET state = 'not_sent', reason = 'conflicted', base_values = ?, review_values = ? WHERE id = ?", [
      JSON.stringify({ body: action.expectedBody }),
      JSON.stringify({ body: comment.body }),
      held,
    ]);
    return held;
  }
  const source = comment.source;
  const edit = entries.findLast((entry) => active(entry) && entry.command.type === "comment.edit" && entry.command.payload.id === id);
  if (action.type === "comment.delete") yield* discardCommentEdits(tx, pageId, id);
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
        JSON.stringify({ ...command, payload: { ...command.payload, body } }),
        source.id,
      ]);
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
  return yield* enqueueIn(
    tx,
    services,
    {
      type: "comment.edit",
      payload: { id, body },
      base: edit ? { body: { commandId: edit.id } } : revision ? { body: revision } : {},
      dependsOn,
    },
    { personal: { ...personal, replyId, awaitBody: !edit && !revision ? comment.body : undefined } },
    comment.target ? { ...context, target: comment.target } : context,
  );
}
