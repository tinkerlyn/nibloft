import { intlLocale, type Locale } from "../reuse/i18n";
import { commentMentions, commentPlainText, commentTextParts, type CommentInfo } from "../reuse/personal";
import type { SyncEngine } from "../sync/engine";
import type { DiscussionAction } from "../sync/personal/journal";

export {
  projectDiscussion,
  canChangeComment,
  hasReacted,
  isSign,
  knownReactions,
  type DiscussionThread,
  type HeldComment,
  type Reply,
} from "../sync/personal/projection";

export function queueDiscussion(
  engine: SyncEngine,
  pageId: string,
  threadId: string,
  authorName: string,
  action: DiscussionAction,
  authorId = "",
  authorAvatarUrl?: string | null,
) {
  return engine.queueDiscussion(pageId, threadId, { id: authorId, name: authorName, avatarUrl: authorAvatarUrl }, action);
}

/**
 * A comment as it is shown. One with formatting, which comes from the web, is its text without the signs, as in notices, and
 * `page` says what a page it links to is called. What is edited and sent stays the text as it is stored.
 */
export function shownParts(
  { body, format }: Pick<CommentInfo, "body"> & Partial<CommentInfo>,
  names: ReadonlyMap<string, string>,
  page: (id: string) => string,
) {
  return format === "markdown" ? commentTextParts(body, { person: (id) => names.get(id), page }) : commentParts(body, names);
}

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
