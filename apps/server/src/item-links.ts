import { documentPageReferenceIds, LINK_LOOKUP_MAX, safeHref, type LinkedPages, type PageTitleLookup, type ProseMirrorNode } from "@nibloft/shared";
import { itemMarkOf, type ItemMarks } from "@nibloft/shared/link-kinds";
import { sql } from "drizzle-orm";
import { z } from "zod";
import { addKeys } from "./item-keys.js";
import { canReadAs, listProperties, listRowPages, toRow } from "./databases.js";
import type { DbLike } from "./db/index.js";
import { pages } from "./db/schema.js";
import { limitedColumns, narrowedToRow } from "./narrowing.js";
import { pageMeta, summaryFor } from "./pages.js";
import { pageReader, pageRolesForReaders, readablePageTitles } from "./permissions.js";

/**
 * What a link in a text shows of an item: its key and status beside its title, for whoever reads. The text stores the
 * item's id alone (docs/TRACKER_CONTRACTS.md, "Links stored in texts"), so every answer that shows links asks here.
 */

/**
 * The key and the status of those of these pages that are items with a key, for a reader. Nothing for any other id: an
 * item without a key, one this person can't read, and one that is gone are all absent alike.
 */
export function itemMarks(db: DbLike, userId: string, ids: Iterable<string>): ItemMarks {
  const marks: ItemMarks = {};
  const rows = db.all<{ id: string; databaseId: string }>(sql`
    SELECT p.id, p.parent_id AS databaseId FROM json_each(${JSON.stringify([...new Set(ids)])}) AS wanted CROSS JOIN pages p ON p.id = wanted.value
     WHERE p.kind = 'row' AND p.template = 0 AND p.deleted_at IS NULL AND p.parent_id IS NOT NULL
       AND EXISTS (SELECT 1 FROM database_properties c WHERE c.database_id = p.parent_id AND c.type = 'unique_id')`);
  if (!rows.length) return marks;
  const roleOn = pageRolesForReaders(
    db,
    [userId],
    rows.map(({ id }) => id),
  );
  const byDatabase = new Map<string, string[]>();
  for (const { id, databaseId } of rows) {
    if (roleOn(userId, id)) byDatabase.set(databaseId, [...(byDatabase.get(databaseId) ?? []), id]);
  }
  const canRead = canReadAs(db, userId);
  for (const [databaseId, wanted] of byDatabase) {
    const all = listProperties(db, databaseId);
    const items = listRowPages(db, databaseId, { ids: wanted }).map((row) => toRow(row, all));
    addKeys(db, all, items, canRead);
    // Only an ID column can be kept from somebody who has a part of the database: any other column with a value is sent.
    const limited =
      canRead.grants(databaseId) === true
        ? new Set<string>()
        : limitedColumns(
            db,
            databaseId,
            all.filter(({ type }) => type === "unique_id"),
          );
    for (const item of items) {
      let columns = all;
      if (limited.size) {
        const part = narrowedToRow(db, userId, databaseId, item.id, roleOn(userId, item.id)!, { canRead, properties: all });
        const sent = new Set(part.properties.map(({ id }) => id));
        columns = all.filter(({ id }) => !limited.has(id) || sent.has(id));
      }
      const mark = itemMarkOf(columns, item);
      if (mark) marks[item.id] = mark;
    }
  }
  return marks;
}

/** Of what is linked to, only these: links written since the others were read. */
export const linksQuery = z.object({
  ids: z
    .string()
    .transform((ids) => [...new Set(ids.split(",").filter(Boolean))])
    .pipe(z.array(z.string().max(64)).max(LINK_LOOKUP_MAX))
    .optional(),
});

/** The pages of these that a reader may read, as links show them. Of the others there is only the id that the text has, too. */
export function linkedPages(db: DbLike, userId: string, linked: Iterable<string>): LinkedPages {
  const ids = [...new Set(linked)];
  const canRead = pageReader(db, userId, ids);
  const readable = JSON.stringify(ids.filter(canRead));
  const found = db
    .select(pageMeta)
    .from(pages)
    .where(sql`${pages.id} IN (SELECT value FROM json_each(${readable}))`)
    .all();
  return {
    pages: found.map(summaryFor(db, userId)),
    unavailable: ids.filter((id) => !canRead(id)),
    items: itemMarks(
      db,
      userId,
      found.map(({ id }) => id),
    ),
  };
}

/** What a link to a page reads as in plain text: "WEB-12 Fix login" for an item with a key, else the title. */
export const linkLabel = (title: string, key: string | undefined) => (key ? `${key} ${title}`.trimEnd() : title);

/** `readablePageTitles` with the keys of items before their titles. */
export function readablePageLabels(db: DbLike, userId: string, ids: Iterable<string>): Map<string, string> {
  const titles = readablePageTitles(db, userId, ids);
  for (const [id, { key }] of Object.entries(itemMarks(db, userId, titles.keys()))) titles.set(id, linkLabel(titles.get(id)!, key));
  return titles;
}

/** What the links in a text show its reader. */
export interface ShownLinks {
  title: PageTitleLookup;
  /** The title, after the key of an item: for every text that isn't drawn as a link. */
  label: PageTitleLookup;
  items: ItemMarks;
}

/** The titles, keys and states of the pages these documents link to, for a reader: one lookup for all of them. */
export function documentLinks(db: DbLike, userId: string, documents: Iterable<ProseMirrorNode | null | undefined>): ShownLinks {
  const ids = new Set<string>();
  for (const document of documents) if (document) documentPageReferenceIds(document, ids);
  const titles = ids.size ? readablePageTitles(db, userId, ids) : new Map<string, string>();
  const items = titles.size ? itemMarks(db, userId, titles.keys()) : {};
  const title = (id: string) => titles.get(id);
  return {
    title,
    label: (id) => {
      const known = titles.get(id);
      return known === undefined ? undefined : linkLabel(known, items[id]?.key);
    },
    items,
  };
}

/** What the links in these documents read as for a reader, where they become plain text. */
export const documentPageLabels = (db: DbLike, userId: string, documents: Iterable<ProseMirrorNode | null | undefined>): PageTitleLookup =>
  documentLinks(db, userId, documents).label;

const PAGE_PATH = /^\/page\/([0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12})$/;

/**
 * Markdown knows no links to pages, only links with an address: `[WEB-12 Fix login](https://…/page/<id>)`. One to a page of
 * this server that is written as this person would read it (its key and title, its title or its key) is a link to the page
 * again. With any other words it stays a link in the text, as does one to a page they can't read or that isn't there.
 */
export function withPageLinks(db: DbLike, userId: string, appUrl: string, document: ProseMirrorNode): ProseMirrorNode {
  const target = (node: ProseMirrorNode): string | undefined => {
    const href = node.type === "text" ? safeHref(node.marks?.find(({ type }) => type === "link")?.attrs?.href) : undefined;
    if (!href) return undefined;
    return PAGE_PATH.exec(href.startsWith(`${appUrl}/`) ? href.slice(appUrl.length) : href)?.[1];
  };
  const ids = new Set<string>();
  const collect = (node: ProseMirrorNode) => {
    const id = target(node);
    if (id) ids.add(id);
    node.content?.forEach(collect);
  };
  collect(document);
  if (!ids.size) return document;
  const titles = readablePageTitles(db, userId, ids);
  const items = itemMarks(db, userId, titles.keys());
  const written = (text: string) => text.replace(/\s+/g, " ").trim();
  const restore = (node: ProseMirrorNode): ProseMirrorNode => {
    const id = target(node);
    const title = id && titles.get(id);
    if (id && title !== undefined) {
      const key = items[id]?.key;
      const text = written(node.text ?? "");
      const names = [title, key, linkLabel(title!, key)].flatMap((name) => (name ? [written(name)] : []));
      return names.includes(text) ? { type: "pageLink", attrs: { pageId: id } } : node;
    }
    return node.content ? { ...node, content: node.content.map(restore) } : node;
  };
  return restore(document);
}
