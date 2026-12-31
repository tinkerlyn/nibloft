import type { Attributes, InlineAtomName } from "../../reuse/document";
import { currentDateOrder } from "../../reuse/i18n";
import { spokenKey } from "../../reuse/database";
import { normalizeSearchText as fold } from "../../reuse/search";
import type { PageKind } from "../../reuse/sidebar";
import { formatMentionDate, parseNaturalDate, reminderTime, type DateOrder } from "../../reuse/tasks";

/**
 * What "@" offers in a Document and what each choice puts in the text: the web's list (`mentionItems` in
 * apps/web/src/editor/commands.tsx) with the web's attributes (`insertUserMention`, `insertDate`, `insertPageLink` in
 * nodes.ts), from what this iPad has.
 */

/** An inline node as the document model takes it (`insertInline`). */
export type InlineNode = { readonly name: InlineAtomName; readonly attrs: Attributes };

/** `id`: a new random one for each mention and date. The server tells a person, and sets a reminder, once per `id`. */
export const personMention = (id: string, person: { id: string; name: string }, by: string): InlineNode => ({
  name: "userMention",
  attrs: { id, userId: person.id, groupId: null, name: person.name, by },
});
export const groupMention = (id: string, group: { id: string; name: string }, by: string): InlineNode => ({
  name: "userMention",
  attrs: { id, userId: null, groupId: group.id, name: group.name, by },
});
/** A day ("2026-11-15") or a day and time ("2026-11-15T09:00"), with a reminder at that moment for `remindUser`. */
export const dateMention = (id: string, date: string, remindUser: string | null): InlineNode => ({
  name: "dateMention",
  attrs: { id, date, reminder: remindUser ? 0 : null, remindAt: remindUser ? reminderTime(date, 0).toISOString() : null, remindUser },
});
/** By its ID alone: whoever reads the page looks the title up. */
export const pageLink = (pageId: string): InlineNode => ({ name: "pageLink", attrs: { pageId } });

export type MentionChoice = {
  /** Stable while the list changes under a highlighted entry. */
  readonly key: string;
  readonly kind: "person" | "group" | "page" | "row" | "date";
  readonly title: string;
  /** Pages: which one, for its symbol. */
  readonly pageId?: string;
  /** Database rows: the type of page, for its symbol, and the key and the database, as they are read and as VoiceOver reads them. */
  readonly pageType?: string | null;
  readonly hint?: string;
  readonly spoken?: string;
  /** A date that also reminds the person who chose it. */
  readonly reminds?: true;
  /** The node to insert, made when it is chosen: with a new `id`, and the reminder's moment as it is then. */
  node(newId: () => string): InlineNode;
};

/** The people and groups the server lets this account mention on a page. */
export type MentionDirectory = { readonly users: readonly { id: string; name: string }[]; readonly groups: readonly { id: string; name: string }[] };
export type MentionPages = ReadonlyMap<string, { readonly title: string; readonly kind?: PageKind; readonly pageType?: string | null }>;

/** A row as `ItemSearch` finds it. Not imported from there: the web's tests use this file, and that leads to the whole app. */
export type MentionRow = {
  readonly id: string;
  readonly title: string;
  readonly database?: string;
  readonly pageType: string | null;
  readonly item?: { readonly key: string };
};

export type MentionSources = {
  /** Undefined until it was read once. */
  directory?: MentionDirectory;
  pages?: MentionPages;
  /** The database rows found for what was typed (`ItemSearch`). */
  rows?: readonly MentionRow[];
  /** The page being edited, which is not offered. */
  pageId: string;
  /** The person who writes. */
  userId: string;
  untitled: string;
  now: Date;
  locale?: Parameters<typeof formatMentionDate>[2];
  dateOrder?: DateOrder;
  /** For a comment: people but for the writer, pages and rows, as `commentMentionItems` on the web. "people": these alone. */
  comment?: CommentMentions;
};
export type CommentMentions = "all" | "people";

/** The web's numbers of people, groups and pages, with something typed after the "@" and without. */
const LIMITS = { typed: { people: 5, groups: 3 }, empty: { people: 3, groups: 2 }, pages: 12 };

/** The rows of databases that were found, but for the page itself: "WEB-12 · Work" says which one each is. */
export function rowChoices(rows: readonly MentionRow[] | undefined, pageId: string, untitled: string): MentionChoice[] {
  return (rows ?? []).flatMap(({ id, title, item, database, pageType }): MentionChoice[] => {
    if (id === pageId) return [];
    const where = database?.trim();
    const hint = [item?.key, where].filter(Boolean).join(" · ");
    const spoken = [item && spokenKey(item.key), where].filter(Boolean).join(", ");
    return [{ key: `row:${id}`, kind: "row", title: title.trim() || untitled, pageType, ...(hint && { hint, spoken }), node: () => pageLink(id) }];
  });
}

/** What to offer for the text after "@", in the web's order: a date that was typed first, today's date last. */
export function mentionChoices(query: string, { directory, pages, rows, pageId, userId, untitled, now, locale, dateOrder, comment }: MentionSources): MentionChoice[] {
  const wanted = fold(query);
  const typed = !!query.trim();
  const limits = typed ? LIMITS.typed : LIMITS.empty;
  const matching = <T extends { name: string }>(entries: readonly T[] | undefined, limit: number) =>
    (entries ?? []).filter(({ name }) => fold(name).includes(wanted)).slice(0, limit);
  const people = matching(comment ? directory?.users.filter(({ id }) => id !== userId) : directory?.users, limits.people).map((person): MentionChoice => ({
    key: `person:${person.id}`,
    kind: "person",
    title: person.name,
    node: (newId) => personMention(newId(), person, userId),
  }));
  const groups = matching(directory?.groups, limits.groups).map((group): MentionChoice => ({
    key: `group:${group.id}`,
    kind: "group",
    title: group.name,
    node: (newId) => groupMention(newId(), group, userId),
  }));
  if (comment === "people") return people;
  const found: MentionChoice[] = [];
  for (const [id, page] of pages ?? []) {
    if (found.length === LIMITS.pages) break;
    const title = page.title.trim() || untitled;
    if (id === pageId || page.kind === "row" || !fold(title).includes(wanted)) continue;
    found.push({ key: `page:${id}`, kind: "page", title, pageId: id, node: () => pageLink(id) });
  }
  if (comment) return [...people, ...found, ...(typed ? rowChoices(rows, pageId, untitled) : [])];
  const dates = (text: string): MentionChoice[] => {
    const date = parseNaturalDate(text, now, dateOrder ?? currentDateOrder());
    if (!date) return [];
    return [
      {
        key: "date",
        kind: "date",
        title: formatMentionDate(date.date, now, locale, dateOrder),
        ...(date.remind ? { reminds: true } : {}),
        node: (newId) => dateMention(newId(), date.date, date.remind ? userId : null),
      },
    ];
  };
  return typed ? [...dates(query), ...people, ...groups, ...found, ...rowChoices(rows, pageId, untitled)] : [...people, ...groups, ...found, ...dates("today")];
}
