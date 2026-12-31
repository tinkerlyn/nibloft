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

export type EditDraft = {
  text: string;
  initialText: string;
  expectedBody: string;
  mentions: ReadonlyMap<string, string>;
};

const mentionToken = /<@[A-Za-z0-9-]{1,64}>/g;
const displayEnd = String.raw`(?![\p{L}\p{N}_])`;
const displayWord = /^[\p{L}\p{N}_]/u;
const escapePattern = (value: string) => value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");

/** Reopening an edited draft preserves the server text it was written against. */
export function seedEditDraft(previous: EditDraft | undefined, body: string, names: ReadonlyMap<string, string>): EditDraft {
  if (previous && previous.text !== previous.initialText) return previous;
  const candidates = new Map<string, string[]>();
  const prose = body.replace(mentionToken, " ");
  for (const id of commentMentions(body)) {
    const token = "<@" + id + ">";
    const display = commentPlainText(token, (id) => names.get(id));
    const matches = candidates.get(display) ?? [];
    matches.push(token);
    candidates.set(display, matches);
  }
  const displays = new Map<string, string>();
  for (const [display, tokens] of candidates) {
    // Unknown or ambiguous names keep their original, distinct tokens.
    if (display === "@?" || display === "@" || tokens.length !== 1) continue;
    if (new RegExp(escapePattern(display) + displayEnd, "u").test(prose)) continue;
    displays.set(tokens[0]!, display);
  }
  const mentions = new Map<string, string>();
  const text = body.replace(mentionToken, (token, offset: number) => {
    const display = displays.get(token);
    if (!display || displayWord.test(body.slice(offset + token.length))) return token;
    mentions.set(display, token);
    return display;
  });
  return { text, initialText: text, expectedBody: body, mentions };
}

export function editDraftBody({ text, mentions }: EditDraft) {
  if (!mentions.size) return text;
  // Match longer names first and skip raw tokens, which already carry their ID.
  const alternatives = [...mentions.keys()].sort((a, b) => b.length - a.length).map(escapePattern);
  const pattern = new RegExp(`${mentionToken.source}|(?:${alternatives.join("|")})${displayEnd}`, "gu");
  return text.replace(pattern, (match) => mentions.get(match) ?? match);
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
