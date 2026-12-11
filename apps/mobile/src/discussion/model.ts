import { intlLocale, type Locale } from "../reuse/i18n";
import { commentBodyInput, commentMentions, commentPlainText, type CommentInfo } from "../reuse/personal";
import type { SyncEngine } from "../sync/engine";
import type { DiscussionCache } from "../sync/personal/discussion";
import { isDiscussionCommand, type DiscussionCommand } from "../sync/personal/commands";
import type { PersonalThread } from "../sync/personal/wire";

type DiscussionAction = { type: "comment.reply"; body: string } | { type: "comment.resolve"; resolved: boolean };

export type Reply = CommentInfo & { pending?: boolean };
export type DiscussionThread = Omit<PersonalThread, "comments"> & { comments: Reply[]; pendingResolution?: boolean };
export type HeldComment = { id: string; threadId: string; command: DiscussionCommand; reason: string | null };

const pending = (entry: DiscussionCache["entries"][number]) => entry.state === "queued" || (entry.state === "sent" && entry.reason !== "clock_skew");

export function projectDiscussion(cache: DiscussionCache, accountId: string) {
  const threads = new Map<string, DiscussionThread>(cache.threads.map((thread) => [thread.id, { ...thread, comments: [...thread.comments] }]));
  const held: HeldComment[] = [];
  for (const entry of cache.entries) {
    const { command, receipt } = entry;
    if (!isDiscussionCommand(command)) continue;
    if (entry.state === "not_sent" || entry.reason === "clock_skew") {
      held.push({ id: entry.id, threadId: command.payload.id, command, reason: entry.reason });
      continue;
    }
    const thread = threads.get(command.payload.id);
    if (!thread || (!pending(entry) && entry.state !== "applied")) continue;
    const createdAt = new Date(Number.parseInt(entry.id.slice(0, 8) + entry.id.slice(9, 13), 16)).toISOString();
    if (command.type === "comment.reply") {
      const confirmedId = receipt?.outcome === "applied" ? receipt.target.fields.commentId?.value : undefined;
      const id = typeof confirmedId === "string" ? confirmedId : entry.id;
      if (!thread.comments.some((comment) => comment.id === id)) {
        thread.comments.push({
          id,
          body: command.payload.body,
          authorId: accountId,
          authorName: entry.effect.personal?.authorName ?? "",
          authorAvatarUrl: null,
          createdAt,
          editedAt: null,
          pending: entry.state !== "applied",
        });
      }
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

export async function queueDiscussion(engine: SyncEngine, pageId: string, threadId: string, authorName: string, action: DiscussionAction) {
  const cache = await engine.readDiscussion(pageId);
  const target = cache.threads.find(({ id }) => id === threadId)?.target;
  if (!cache.canComment || !cache.context || !target) throw new Error("The discussion is unavailable for editing.");
  const effect = { personal: { pageId, authorName } };
  const observation = { ...cache.context, target };
  if (action.type === "comment.reply") {
    const { body } = commentBodyInput.parse({ body: action.body });
    return engine.enqueue({ type: action.type, payload: { id: threadId, body }, base: {}, dependsOn: [] }, effect, observation);
  }
  const prerequisite = cache.entries.findLast(
    (entry) => isDiscussionCommand(entry.command) && entry.command.payload.id === threadId && (pending(entry) || entry.state === "applied"),
  );
  const revision = target.fields.resolved?.revision;
  if (!revision) throw new Error("The thread has no resolution revision.");
  return engine.enqueue(
    {
      type: action.type,
      payload: { id: threadId, resolved: action.resolved },
      base: { resolved: prerequisite ? { commandId: prerequisite.id } : revision },
      dependsOn: prerequisite ? [prerequisite.id] : [],
    },
    { ...effect, fields: { resolved: action.resolved } },
    observation,
  );
}

// Drafts use the current text field verbatim. Existing structured mentions use
// the same token parser and fallback as browser comments.
export function commentParts(body: string, names: ReadonlyMap<string, string>) {
  const parts: { text: string; mention: boolean }[] = [];
  let start = 0;
  const tokens = new Set(commentMentions(body).map((id) => "<@" + id + ">"));
  for (const match of body.matchAll(/<@[A-Za-z0-9-]+>/g)) {
    if (!tokens.has(match[0])) continue;
    parts.push({ text: body.slice(start, match.index), mention: false });
    parts.push({ text: commentPlainText(match[0], (id) => names.get(id)), mention: true });
    start = match.index + match[0].length;
  }
  parts.push({ text: body.slice(start), mention: false });
  return parts;
}

export function commentTime(value: string, locale: Locale, now = Date.now()) {
  const date = new Date(value);
  const language = intlLocale(locale);
  return {
    display:
      date.toDateString() === new Date(now).toDateString()
        ? date.toLocaleTimeString(language, { hour: "2-digit", minute: "2-digit" })
        : date.toLocaleDateString(language, { month: "short", day: "numeric" }),
    accessibility: date.toLocaleString(language, { dateStyle: "long", timeStyle: "short" }),
  };
}
