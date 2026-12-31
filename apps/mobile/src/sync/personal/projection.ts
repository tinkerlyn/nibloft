import { COMMENT_REACTIONS, REACTION_SIGNS, type CommentFile, type ReactionSign } from "../../reuse/personal";
import { isDiscussionCommand, type DiscussionCommand } from "./commands";
import type { DiscussionCache } from "./discussion";
import type { Entry } from "../outbox";
import type { PersonalThread } from "./wire";

export type Reply = PersonalThread["comments"][number] & { pending?: boolean; source?: Entry };
export type DiscussionThread = Omit<PersonalThread, "comments"> & { comments: Reply[]; pendingResolution?: boolean; localCreate?: string };
export type HeldComment = { id: string; threadId: string; command: DiscussionCommand; reason: string | null; currentBody?: string };

export const discussionPending = (entry: Entry) => entry.state === "queued" || (entry.state === "sent" && entry.reason !== "clock_skew");

export function projectDiscussion(cache: DiscussionCache, accountId: string) {
  const threads = new Map<string, DiscussionThread>(cache.threads.map((thread) => [thread.id, { ...thread, comments: [...thread.comments] }]));
  const held: HeldComment[] = [];
  const here = new Map<string, CommentFile>();
  for (const file of [...(cache.uploads ?? []), ...cache.threads.flatMap(({ comments }) => comments.flatMap(({ files }) => files ?? []))]) here.set(file.id, file);
  const filesOf = (ids: readonly string[]) => ids.flatMap((id) => here.get(id) ?? []);
  for (const entry of cache.entries) {
    const { command, receipt } = entry;
    if (!isDiscussionCommand(command)) continue;
    const threadId = entry.effect.personal?.threadId ?? command.payload.id;
    if (entry.state === "not_sent" || entry.reason === "clock_skew") {
      const current = entry.review_values.body ?? (receipt && "current" in receipt ? receipt.current.fields.body?.value : undefined);
      held.push({ id: entry.id, threadId, command, reason: entry.reason, currentBody: typeof current === "string" ? current : undefined });
      continue;
    }
    if (cache.status !== "ready" || (!discussionPending(entry) && entry.state !== "applied")) continue;
    const createdAt = new Date(Number.parseInt(entry.id.slice(0, 8) + entry.id.slice(9, 13), 16)).toISOString();
    if (command.type === "comment.create" && !threads.has(threadId)) {
      threads.set(threadId, {
        id: threadId,
        pageId: command.payload.pageId,
        resolvedAt: null,
        resolvedByName: null,
        anchor: null,
        quote: "",
        target: receipt?.outcome === "applied" ? receipt.target : null,
        comments: [],
        localCreate: entry.id,
      });
    }
    const thread = threads.get(threadId);
    if (!thread) continue;
    if (command.type === "comment.react") {
      const { id, sign, given } = command.payload;
      const person = { id: accountId, name: entry.effect.personal?.authorName ?? "" };
      thread.comments = thread.comments.map((comment) =>
        comment.id === id && hasReacted(comment, sign, accountId) !== given ? { ...comment, reactions: withReaction(comment, sign, person, given) } : comment,
      );
      continue;
    }
    if (command.type === "comment.edit" || command.type === "comment.delete") {
      if (command.type === "comment.delete") {
        thread.comments = thread.comments.filter(({ id }) => id !== command.payload.id);
        if (!thread.comments.length) threads.delete(threadId);
      } else {
        thread.comments = thread.comments.map((comment) =>
          comment.id === command.payload.id
            ? { ...comment, body: command.payload.body, format: command.payload.format ?? comment.format, files: command.payload.files ? filesOf(command.payload.files) : comment.files, editedAt: createdAt, pending: entry.state !== "applied" }
            : comment,
        );
      }
      continue;
    }
    if (command.type === "comment.create" || command.type === "comment.reply") {
      const confirmedId = receipt?.outcome === "applied" ? receipt.target.fields.commentId?.value : undefined;
      const id = command.type === "comment.create" ? command.payload.commentId : typeof confirmedId === "string" ? confirmedId : entry.id;
      if (!thread.comments.some((comment) => comment.id === id)) {
        thread.comments.push({
          id,
          body: command.payload.body,
          format: command.payload.format,
          files: command.payload.files && filesOf(command.payload.files),
          authorId: accountId,
          authorName: entry.effect.personal?.authorName ?? "",
          authorAvatarUrl: entry.effect.personal?.authorAvatarUrl ?? null,
          createdAt,
          editedAt: null,
          pending: entry.state !== "applied",
          source: entry,
        });
      }
      if (command.type === "comment.create") continue;
    }
    const resolved =
      receipt?.outcome === "applied" ? receipt.target.fields.resolved?.value === true : command.type === "comment.resolve" && command.payload.resolved;
    thread.resolvedAt = resolved ? createdAt : null;
    thread.resolvedByName = resolved ? (entry.effect.personal?.authorName ?? null) : null;
    thread.pendingResolution = command.type === "comment.resolve" && entry.state !== "applied";
  }
  const activity = (thread: DiscussionThread) => thread.comments.at(-1)?.createdAt ?? "";
  const sorted = [...threads.values()].sort((a, b) => Number(!!a.resolvedAt) - Number(!!b.resolvedAt) || activity(b).localeCompare(activity(a)));
  return { threads: sorted, held };
}

/** An iPad with an older app is given signs that it doesn't have. */
export const isSign = (id: string): id is ReactionSign => Object.hasOwn(COMMENT_REACTIONS, id);
export const knownReactions = ({ reactions = [] }: Pick<Reply, "reactions">) => reactions.filter(({ sign }) => isSign(sign));

export const hasReacted = (comment: Pick<Reply, "reactions">, sign: ReactionSign, person: string) =>
  !!comment.reactions?.find((reaction) => reaction.sign === sign)?.people.some(({ id }) => id === person);

/** The signs in their fixed order, as the server sends them. One that nobody gives any more is gone. */
function withReaction(comment: Reply, sign: ReactionSign, person: { id: string; name: string }, given: boolean) {
  const reactions = REACTION_SIGNS.flatMap((item) => {
    const people = comment.reactions?.find((reaction) => reaction.sign === item)?.people ?? [];
    const now = item !== sign ? people : given ? [...people, person] : people.filter(({ id }) => id !== person.id);
    return now.length ? [{ sign: item, people: now }] : [];
  });
  // Those this app doesn't know stay with it.
  reactions.push(...(comment.reactions ?? []).filter((reaction) => !isSign(reaction.sign)));
  return reactions.length ? reactions : undefined;
}

/** Not one whose format this app doesn't know: it would be written back as something else. */
export const canChangeComment = (comment: Reply, authorId: string) =>
  comment.authorId === authorId && !!(comment.target?.fields.body || comment.source) && [undefined, "plain", "markdown"].includes(comment.format);
