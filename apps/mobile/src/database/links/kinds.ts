import { holdsOne, spokenKey, type MessageKey } from "../../reuse/database";
import { LINK_ROLES, type LinkedRow, type LinkGroup, type LinkRole } from "../../reuse/links";
import { LinkRefused } from "../model/links";
import { failureKey } from "../refusals";
import type { ViewRow } from "../model/types";

type T = (key: MessageKey, values?: Record<string, string | number>) => string;

export const linkSymbols = {
  blockedBy: "nosign",
  blocks: "exclamationmark.octagon",
  duplicates: "doc.on.doc",
  duplicatedBy: "checkmark.rectangle.stack",
  related: "link",
  parent: "arrow.turn.left.up",
  children: "arrow.turn.down.right",
} satisfies Record<LinkRole, string>;

/** "WEB-12 Login page": an item as it is written, and as VoiceOver says it. */
export function itemName({ key, title }: { key?: string; title: string }, t: T): { text: string; spoken: string } {
  const name = title.trim() || t("common.untitled");
  return key ? { text: `${key} ${name}`, spoken: `${spokenKey(key)}, ${name}` } : { text: name, spoken: name };
}

/** What VoiceOver adds to the name of an item that waits for others. */
export const blockedNote = ({ blockers }: Pick<ViewRow, "blockers">, t: T): string | undefined => blockers && blockedText(blockers, t).spoken;

/** Why an edit of links wasn't taken here. */
export const refusalText = (error: unknown, t: T) => (error instanceof LinkRefused ? t(error.label, { name: error.column }) : t(failureKey(error)));

/** The name of a group in the section. */
export const groupName = (role: LinkRole, t: T) => t(role === "children" ? "subItems.title" : `links.${role}`);

/** Whether an item linked in this kind leaves the one it was linked with. */
export const movesOthers = ({ role, column }: Pick<LinkGroup, "role" | "column">) => !holdsOne(column) && LINK_ROLES[LINK_ROLES[role].twin].single;

/** What choosing another item does besides, where a kind takes one entry only. */
export function consequence(group: LinkGroup, t: T): string | undefined {
  const { role, column, rows } = group;
  if (holdsOne(column)) return rows[0] && t("links.replaces", { name: itemName(rows[0], t).text });
  return movesOthers(group) ? t(role === "children" ? "links.movesSubItem" : "links.movesDuplicate") : undefined;
}

/** "Blocked by WEB-3 Login page, WEB-4 …": why an item is marked, naming the first of what it waits for. */
export function blockedText({ count, named }: { count: number; named: readonly Pick<LinkedRow, "title" | "key">[] }, t: T): { text: string; spoken: string } {
  const names = named.map((row) => itemName(row, t));
  const more = count > named.length ? ["…"] : [];
  const [text, spoken] = (["text", "spoken"] as const).map((form) => t("dependencies.blocked", { names: [...names.map((name) => name[form]), ...more].join(", ") }));
  return { text: text!, spoken: spoken! };
}
