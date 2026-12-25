import type { Attributes, InlineAtomName } from "../../reuse/document";
import { currentDateOrder } from "../../reuse/i18n";
import { normalizeSearchText as fold } from "../../reuse/search";
import type { PageKind } from "../../reuse/sidebar";
import { formatMentionDate, parseNaturalDate, reminderTime, type DateOrder } from "../../reuse/tasks";

/**
 * What "@" offers in a Document and what each choice puts in the text: the web's list (`mentionItems` in
 * apps/web/src/editor/commands.tsx) with the web's attributes (`insertUserMention`, `insertDate`, `insertPageLink` in
 * nodes.ts), from what this iPad has. Database rows are left out: the web asks the server's search for them.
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
export const pageLink = (page: { id: string; title: string }): InlineNode => ({ name: "pageLink", attrs: { pageId: page.id, title: page.title } });

export type MentionChoice = {
  /** Stable while the list changes under a highlighted entry. */
  readonly key: string;
  readonly kind: "person" | "group" | "page" | "date";
  readonly title: string;
  /** Pages: which one, for its symbol. */
  readonly pageId?: string;
  /** A date that also reminds the person who chose it. */
  readonly reminds?: true;
  /** The node to insert, made when it is chosen: with a new `id`, and the reminder's moment as it is then. */
  node(newId: () => string): InlineNode;
};

/** The people and groups the server lets this account mention on a page. */
export type MentionDirectory = { readonly users: readonly { id: string; name: string }[]; readonly groups: readonly { id: string; name: string }[] };
export type MentionPages = ReadonlyMap<string, { readonly title: string; readonly kind?: PageKind; readonly pageType?: string | null }>;

export type MentionSources = {
  /** Undefined until it was read once. */
  directory?: MentionDirectory;
  pages?: MentionPages;
  /** The page being edited, which is not offered. */
  pageId: string;
  /** The person who writes. */
  userId: string;
  untitled: string;
  now: Date;
  locale?: Parameters<typeof formatMentionDate>[2];
  dateOrder?: DateOrder;
};

/** The web's numbers of people, groups and pages, with something typed after the "@" and without. */
const LIMITS = { typed: { people: 5, groups: 3 }, empty: { people: 3, groups: 2 }, pages: 12 };

/** What to offer for the text after "@", in the web's order: a date that was typed first, today's date last. */
export function mentionChoices(query: string, { directory, pages, pageId, userId, untitled, now, locale, dateOrder }: MentionSources): MentionChoice[] {
  const wanted = fold(query);
  const typed = !!query.trim();
  const limits = typed ? LIMITS.typed : LIMITS.empty;
  const matching = <T extends { name: string }>(entries: readonly T[] | undefined, limit: number) =>
    (entries ?? []).filter(({ name }) => fold(name).includes(wanted)).slice(0, limit);
  const people = matching(directory?.users, limits.people).map((person): MentionChoice => ({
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
  const found: MentionChoice[] = [];
  for (const [id, page] of pages ?? []) {
    if (found.length === LIMITS.pages) break;
    const title = page.title.trim() || untitled;
    if (id === pageId || page.kind === "row" || !fold(title).includes(wanted)) continue;
    found.push({ key: `page:${id}`, kind: "page", title, pageId: id, node: () => pageLink({ id, title: page.title }) });
  }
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
  return typed ? [...dates(query), ...people, ...groups, ...found] : [...people, ...groups, ...found, ...dates("today")];
}
