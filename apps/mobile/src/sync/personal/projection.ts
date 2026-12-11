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
    if (command.type === "comment.edit" || command.type === "comment.delete") {
      if (command.type === "comment.delete") {
        thread.comments = thread.comments.filter(({ id }) => id !== command.payload.id);
        if (!thread.comments.length) threads.delete(threadId);
      } else {
        thread.comments = thread.comments.map((comment) =>
          comment.id === command.payload.id ? { ...comment, body: command.payload.body, editedAt: createdAt, pending: entry.state !== "applied" } : comment,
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

export const canChangeComment = (comment: Reply, authorId: string) => comment.authorId === authorId && !!(comment.target?.fields.body || comment.source);
