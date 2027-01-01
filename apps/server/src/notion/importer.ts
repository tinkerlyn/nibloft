import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { and, eq, sql } from "drizzle-orm";
import {
  atLeast,
  CUSTOM_ICON_PREFIX,
  DESCRIPTION_MAX,
  ICON_MAX_BYTES,
  NOTION_DETAILS_MAX,
  OPTION_COLORS,
  normalizeOptions,
  t,
  type StatusGroup,
  type NotionImportDetail,
  type NotionImportJob,
  type CalcFunction,
  type CellValue,
  type DatabaseProperty,
  type PropertyConfig,
  type PropertyType,
  type SelectOption,
  type StorageLimitReason,
} from "@nibloft/shared";
import { holdsOne, withStoredMeaning } from "@nibloft/shared/property-meanings";
import type { ChangeContext } from "@nibloft/shared/row-events";
import type { Db, DbLike } from "../db/index.js";
import { attachments, customIcons, databaseProperties, databaseViews, notionLinks, notionPropertyLinks, pages, users } from "../db/schema.js";
import { imageExtension } from "../images.js";
import { iconsDir, saveCustomIcon } from "../routes/icons.js";
import { fileStore } from "../files.js";
import { writeContent, type Collab, type ProseMirrorNode } from "../collab.js";
import { canReadAs, checkFormula, listProperties, syncTwin } from "../databases.js";
import { HttpError, notFound } from "../http.js";
import { rowKeyText } from "@nibloft/shared/row-keys";
import { fitLinks } from "../link-kinds.js";
import { keepUnseen } from "../link-writes.js";
import { dropTakenNumbers, dropUnfitKeys, reserveKeyNumbers, reserveNumbers, settleKeys } from "../item-keys.js";
import { mayWishKeys, takeKey } from "../wished-keys.js";
import { spaceMoveRefusal } from "../page-editing.js";
import { getPageMeta, nextPosition } from "../pages.js";
import { reservedPageId } from "../page-ids.js";
import { assertDocumentBody, assertMayHaveChildren } from "../page-types.js";
import { settleOwnedLists } from "../property-meanings.js";
import { finishRows, recordChanges, tidying } from "../row-changes.js";
import { CAN_CREATE_ROOT_PAGES, getPageRole, requirePageRole, requireWorkspaceRole } from "../permissions.js";
import { getInstanceSettings } from "../settings.js";
import { moveSubtreeToSpace } from "../spaces-move.js";
import { checkStorageTransfer, writeStoredAttachment } from "../storage-quota.js";
import {
  NotionClient,
  type NotionDatabase,
  type NotionIcon,
  type NotionPage,
  type NotionPropertySchema,
  type NotionPropertyValue,
  type Parent,
} from "./api.js";
import { blocksToDoc, fileName, plainText, type BlockTree } from "./blocks.js";
import { FormulaTranslationError, translateFormula } from "./formula.js";

export type ImportJob = NotionImportJob & { userId: string; errorCode?: "storage_limit"; errorReason?: StorageLimitReason };

export interface ImportOptions {
  db: Db;
  collab: Collab;
  client: NotionClient;
  dataDir: string;
  maxFileBytes: number;
  workspaceId: string;
  /** Where top-level Notion pages go: a page of the space, or its root. */
  parentId: string | null;
  /** Throws once the import may not go on: called at each write. */
  requireTarget: (tx: DbLike) => void;
  userId: string;
  /** For the change record: one operation, however many transactions. */
  change: ChangeContext;
  job: ImportJob;
  /** Pages imported before are imported again even when they didn't change in Notion. */
  refresh?: boolean;
  /** Progress lines for the server's log. */
  log?: (message: string, data?: Record<string, unknown>) => void;
}

/** Throws unless the user may import into the space and, when given, under that page of it. Checked at the start of an import and at each write. */
export function requireImportTarget(db: DbLike, userId: string, workspaceId: string, parentId: string | null) {
  if (db.select({ disabled: users.disabled }).from(users).where(eq(users.id, userId)).get()?.disabled !== false) throw notFound();
  requireWorkspaceRole(db, userId, workspaceId, CAN_CREATE_ROOT_PAGES);
  if (!parentId) return;
  const { page } = requirePageRole(db, userId, parentId, "editor");
  if (page.workspaceId !== workspaceId) throw notFound();
  assertMayHaveChildren(page);
  if (page.kind !== "page") throw notFound();
}

/** One imported page is gone, or closed to the person importing. The rest of the import goes on. */
class PageOutOfReach extends HttpError {
  constructor() {
    super(404, "not_found", t("error.notFound"));
  }
}

type Item = { kind: "page"; page: NotionPage } | { kind: "database"; database: NotionDatabase } | { kind: "row"; page: NotionPage; databaseId: string };

const NUMBER_FORMATS: Record<string, string> = {
  dollar: "USD",
  canadian_dollar: "CAD",
  euro: "EUR",
  pound: "GBP",
  yen: "JPY",
  ruble: "RUB",
  rupee: "INR",
  won: "KRW",
  yuan: "CNY",
  real: "BRL",
  lira: "TRY",
  rupiah: "IDR",
  franc: "CHF",
  hong_kong_dollar: "HKD",
  new_zealand_dollar: "NZD",
  krona: "SEK",
  norwegian_krone: "NOK",
  mexican_peso: "MXN",
  rand: "ZAR",
  new_taiwan_dollar: "TWD",
  danish_krone: "DKK",
  zloty: "PLN",
  baht: "THB",
  forint: "HUF",
  koruna: "CZK",
  shekel: "ILS",
  chilean_peso: "CLP",
  philippine_peso: "PHP",
  dirham: "AED",
  colombian_peso: "COP",
  riyal: "SAR",
  ringgit: "MYR",
  leu: "RON",
  argentine_peso: "ARS",
  uruguayan_peso: "UYU",
  singapore_dollar: "SGD",
};

const ROLLUP_FUNCTIONS: Record<string, CalcFunction | "show_original"> = {
  show_original: "show_original",
  count: "count_all",
  count_values: "count_values",
  unique: "count_unique",
  empty: "count_empty",
  not_empty: "count_not_empty",
  percent_empty: "percent_empty",
  percent_not_empty: "percent_not_empty",
  sum: "sum",
  average: "average",
  median: "median",
  min: "min",
  max: "max",
  range: "range",
  earliest_date: "earliest",
  latest_date: "latest",
  date_range: "date_range",
  checked: "checked",
  unchecked: "unchecked",
  percent_checked: "percent_checked",
  percent_unchecked: "percent_unchecked",
};

/** Notion's ids, with or without dashes, in one form. */
export const normId = (id: string) => id.replace(/-/g, "").toLowerCase();

const colorOf = (c: string): SelectOption["color"] => ((OPTION_COLORS as readonly string[]).includes(c) ? (c as SelectOption["color"]) : "gray");
const toOptions = (options: { id: string; name: string; color: string }[] = []): SelectOption[] =>
  options.filter((o) => o.name.trim()).map((o) => ({ id: (o.id || randomUUID()).slice(0, 64), name: o.name.trim().slice(0, 100), color: colorOf(o.color) }));

/** Notion's own three groups, in its order. Not `STATUS_GROUPS`, which has more: a group is told by its place. */
const NOTION_GROUPS = ["todo", "in_progress", "done"] as const satisfies readonly StatusGroup[];

/**
 * Category of each option of a Notion status column, by option id. Notion always has three groups,
 * in workflow order (To-do, In progress, Complete), whose names depend on the language. Which of the options of "Complete"
 * stand for something cancelled isn't said there, and not guessed here.
 */
export function statusGroups(status: NotionPropertySchema["status"]): Map<string, StatusGroup> {
  const out = new Map<string, StatusGroup>();
  const byName: Record<string, StatusGroup> = { "to-do": "todo", "to do": "todo", "in progress": "in_progress", complete: "done", done: "done" };
  (status?.groups ?? []).forEach((g, i) => {
    const group = byName[g.name.trim().toLowerCase()] ?? NOTION_GROUPS[Math.min(i, NOTION_GROUPS.length - 1)]!;
    for (const id of g.option_ids ?? []) out.set(id, group);
  });
  return out;
}

/** A Notion status column's options, with their categories. */
const toStatusOptions = (status: NotionPropertySchema["status"]): SelectOption[] => {
  const groups = statusGroups(status);
  return normalizeOptions(
    "status",
    toOptions(status?.options).map((o) => ({ ...o, group: groups.get(o.id) ?? "todo" })),
  );
};

const emojiOf = (icon: NotionIcon) => (icon?.type === "emoji" ? icon.emoji : null);

/**
 * Imports every page and database shared with a Notion integration into a space.
 * Run again, it updates what was imported before (pages changed in Notion get their new content) and adds the rest.
 */
export async function runNotionImport(o: ImportOptions): Promise<void> {
  try {
    await importPages(o);
  } finally {
    // An import that stops halfway leaves its rows as well.
    await finishRows(o.db, o.change);
  }
}

async function importPages(o: ImportOptions): Promise<void> {
  const { db, client, job } = o;
  const report = job.report;
  report.details ??= {};
  // What was imported differently: counted once per page, column, block or file, and listed for the report.
  const noted = new Set<string>();
  const note = (what: string, detail?: NotionImportDetail) => {
    if (detail) {
      const key = JSON.stringify([what, detail.where, detail.item ?? "", detail.info ?? "", detail.url ?? ""]);
      if (noted.has(key)) return;
      noted.add(key);
      const list = (report.details[what] ??= []);
      if (list.length < NOTION_DETAILS_MAX) list.push(detail);
    }
    report.notes[what] = (report.notes[what] ?? 0) + 1;
  };
  const log = o.log ?? (() => {});
  const step = (phase: string, total: number) => {
    log(`Notion import: ${phase}`, { total });
    Object.assign(job, { phase, done: 0, total });
  };

  // --- 1. What the integration can see ---------------------------------------------------------
  step("discover", 0);
  const found = (await client.search()).filter((x) => !x.archived && !x.in_trash);
  const items = new Map<string, Item>();
  for (const x of found) {
    if (x.object === "database") items.set(normId(x.id), { kind: "database", database: x });
    else if (x.parent.type !== "database_id") items.set(normId(x.id), { kind: "page", page: x });
  }
  log("Notion import: shared with the integration", { found: found.length, items: items.size });
  // Rows come from their database, in its order (search doesn't return rows of databases it can't see anyway).
  const rowsByDb = new Map<string, NotionPage[]>();
  const databases = [...items.values()].filter((i): i is Extract<Item, { kind: "database" }> => i.kind === "database");
  step("databases", databases.length);
  for (const { database } of databases) {
    // Wikis and nested databases can list databases among their entries: those come from the search.
    const rows = (await client.queryDatabase(database.id)).filter((r) => r.object === "page" && !r.archived && !r.in_trash);
    rowsByDb.set(normId(database.id), rows);
    for (const row of rows) items.set(normId(row.id), { kind: "row", page: row, databaseId: normId(database.id) });
    job.done++;
  }

  // Notion people, by id, for person columns: matched to Nibloft accounts by email.
  const emails = new Map<string, string>();
  try {
    for (const u of await client.users()) if (u.person?.email) emails.set(u.id, u.person.email.toLowerCase());
  } catch {
    // The integration may not be allowed to read users: emails in the values are used instead.
  }
  const accounts = new Map(
    db
      .select({ id: users.id, email: users.email })
      .from(users)
      .all()
      .map((u) => [u.email.toLowerCase(), u.id]),
  );
  const personId = (u: { id: string; person?: { email?: string } } | undefined) => {
    const email = u?.person?.email?.toLowerCase() ?? (u ? emails.get(u.id) : undefined);
    return email ? (accounts.get(email) ?? null) : null;
  };

  // Parent of each item among the imported ones. Pages inside a block (a column, a toggle) belong to that block's page.
  const blockParents = new Map<string, Parent>();
  const parentOf = async (parent: Parent): Promise<string | null> => {
    for (let p = parent, hops = 0; hops < 50; hops++) {
      if (p.type === "page_id") return items.has(normId(p.page_id)) ? normId(p.page_id) : null;
      if (p.type === "database_id") return items.has(normId(p.database_id)) ? normId(p.database_id) : null;
      if (p.type !== "block_id") return null;
      const id = normId(p.block_id);
      if (items.has(id)) return id;
      let next = blockParents.get(id);
      if (!next) {
        try {
          next = (await client.block(p.block_id)).parent;
        } catch {
          return null;
        }
        blockParents.set(id, next);
      }
      p = next;
    }
    return null;
  };
  // All of them before anything is read here: from there to the values of rows, nothing waits for Notion.
  const parents = new Map<string, string | null>();
  for (const [id, item] of items)
    parents.set(id, item.kind === "row" ? item.databaseId : await parentOf(item.kind === "database" ? item.database.parent : item.page.parent));

  // Access can change while an import runs: it is read again wherever something is written. Without the space, or the page
  // the import goes under, the import stops there. A page that is out of reach on its own is left as it is.
  const { requireTarget } = o;
  const requireEditable = (tx: DbLike, pageId: string) => {
    requireTarget(tx);
    const page = getPageMeta(tx, pageId);
    // What is in the trash can be restored: it is still updated.
    if (!page || !atLeast(getPageRole(tx, o.userId, pageId, { includeTrashed: true }), "editor")) throw new PageOutOfReach();
    return page;
  };
  const recorded = <T>(write: (tx: DbLike) => T): T => recordChanges(db, o.change, () => write(db), { immediate: true, unfinished: true });
  const writeTo = <T>(pageId: string, write: (tx: DbLike) => T): T =>
    recorded((tx) => {
      requireEditable(tx, pageId);
      return write(tx);
    });

  // --- 2. Pages, databases and rows: created, or found from a previous import ----------------
  requireTarget(db);
  const links = new Map(
    db
      .select({
        notionId: notionLinks.notionId,
        pageId: notionLinks.pageId,
        kind: pages.kind,
        pageType: pages.pageType,
        editedAt: notionLinks.notionEditedAt,
        deletedAt: pages.deletedAt,
        workspaceId: pages.workspaceId,
      })
      .from(notionLinks)
      .innerJoin(pages, eq(pages.id, notionLinks.pageId))
      .where(eq(notionLinks.workspaceId, o.workspaceId))
      .all()
      .filter((l) => !l.deletedAt)
      .map((l) => [l.notionId, l]),
  );
  const target = new Map<string, { id: string; title: string; isNew: boolean; changed: boolean; renames?: string }>();
  // Pages moved since to another space: imported again there, unless the person importing can't edit them any more
  // (someone's private space). Those are left as they are, still linked to; new Notion pages under them come at the
  // top of the import. Links to them carry their name in Notion: the one they have by now isn't this person's to see.
  const titleOf = (item: Item) => (item.kind === "database" ? plainText(item.database.title) : pageTitle(item.page));
  for (const [id, link] of links) {
    const item = items.get(id);
    if (link.workspaceId === o.workspaceId || !item || atLeast(getPageRole(db, o.userId, link.pageId), "editor")) continue;
    items.delete(id);
    links.delete(id);
    target.set(id, { id: link.pageId, title: titleOf(item).slice(0, 500), isNew: false, changed: false });
    report.unchanged++;
  }
  for (const [id, item] of items) if (item.kind === "row" && !items.has(item.databaseId)) items.delete(id);
  for (let i = databases.length - 1; i >= 0; i--) {
    if (items.has(normId(databases[i].database.id))) continue;
    rowsByDb.delete(normId(databases[i].database.id));
    databases.splice(i, 1);
  }
  // Who last edited a page in Notion, when they have an account here.
  const lastEditor = (item: Item) => (item.kind !== "database" && personId(item.page.last_edited_by)) || null;
  const editedAt = (item: Item) => (item.kind === "database" ? item.database.last_edited_time : item.page.last_edited_time);

  // Items whose page went out of reach meanwhile. Nothing more is written to them, and they aren't marked as finished, so
  // that a later import by someone who can edit them takes them up again.
  const skipped = new Set<string>();
  const unlessOutOfReach = async (id: string, work: () => unknown) => {
    if (skipped.has(id)) return;
    try {
      await work();
    } catch (e) {
      if (!(e instanceof PageOutOfReach)) throw e;
      skipped.add(id);
      const { isNew, changed } = target.get(id)!;
      if (isNew || !changed) return;
      report.updated--;
      report.unchanged++;
    }
  };

  // Only rows live inside a database: a page or database placed in one (a wiki) goes next to it.
  for (const [id, item] of items) {
    if (item.kind === "row") continue;
    let p = parents.get(id) ?? null;
    for (let hops = 0; p && items.get(p)?.kind === "database" && hops < 100; hops++) p = parents.get(p) ?? null;
    parents.set(id, p && items.has(p) ? p : null);
  }
  const depth = (id: string): number => {
    let d = 0;
    for (let p = parents.get(id); p && d < 100; p = parents.get(p)) d++;
    return d;
  };
  // Parents first, so children can be placed under them.
  const ordered = [...items.keys()].sort((a, b) => depth(a) - depth(b));
  for (const id of ordered) {
    const link = links.get(id);
    if (link) assertDocumentBody({ id: link.pageId, kind: link.kind, pageType: link.pageType });
  }
  step("pages", ordered.length);
  const rowIndex = new Map<string, number>();
  for (const rows of rowsByDb.values()) rows.forEach((r, i) => rowIndex.set(normId(r.id), i));

  for (const id of ordered) {
    const item = items.get(id)!;
    const title = titleOf(item).slice(0, 500);
    // Image icons are copied with the files, further down.
    const notionIcon = item.kind === "database" ? item.database.icon : item.page.icon;
    const icon = emojiOf(notionIcon);
    // A database's description, shown under its title (only databases have one).
    const description = item.kind === "database" ? plainText(item.database.description).slice(0, DESCRIPTION_MAX) : undefined;
    const link = links.get(id);
    if (link) {
      const changed = !!o.refresh || link.editedAt !== editedAt(item);
      // The title of a row is written with its cells, further down: one change. Unless somebody renames it until then.
      let renames: string | undefined;
      if (changed) {
        writeTo(link.pageId, (tx) => {
          if (item.kind === "row") renames = tx.select({ title: pages.title }).from(pages).where(eq(pages.id, link.pageId)).get()!.title;
          tx.update(pages)
            .set({
              title: item.kind === "row" ? undefined : title,
              icon: notionIcon && notionIcon.type !== "emoji" ? undefined : icon,
              description,
              updatedAt: new Date(),
              updatedBy: lastEditor(item),
            })
            .where(eq(pages.id, link.pageId))
            .run();
          // A failed manual refresh must also be picked up by the next ordinary import.
          tx.update(notionLinks)
            .set({ notionEditedAt: null })
            .where(and(eq(notionLinks.workspaceId, o.workspaceId), eq(notionLinks.notionId, id)))
            .run();
        });
      }
      target.set(id, { id: link.pageId, title, isNew: false, changed, renames });
      report[changed ? "updated" : "unchanged"]++;
    } else {
      const parentNotion = parents.get(id);
      const parentId = parentNotion ? target.get(parentNotion)!.id : o.parentId;
      const pageId = randomUUID();
      const created = item.kind === "database" ? item.database.created_time : item.page.created_time;
      recorded((tx) => {
        // Under a page moved to another space since the last import: in that space.
        const space = parentId ? requireEditable(tx, parentId).workspaceId : o.workspaceId;
        if (!parentId) requireTarget(tx);
        tx.insert(pages)
          .values({
            id: pageId,
            workspaceId: space,
            parentId,
            kind: item.kind,
            title,
            icon,
            description,
            position: item.kind === "row" ? rowIndex.get(id)! : nextPosition(tx, space, parentId),
            createdBy: (item.kind !== "database" && personId(item.page.created_by)) || o.userId,
            createdAt: new Date(created),
            updatedAt: new Date(editedAt(item)),
            updatedBy: lastEditor(item),
            props: item.kind === "row" ? {} : null,
          })
          .run();
        if (item.kind === "database") {
          tx.insert(databaseViews)
            .values({ id: randomUUID(), databaseId: pageId, name: t("view.defaultTable"), type: "table", position: 0 })
            .run();
        }
        // Linked at once, as not finished: an import that stops halfway picks these pages up again instead of duplicating them.
        tx.insert(notionLinks)
          .values({ workspaceId: o.workspaceId, notionId: id, pageId, notionEditedAt: null })
          .onConflictDoUpdate({ target: [notionLinks.workspaceId, notionLinks.notionId], set: { pageId, notionEditedAt: null } })
          .run();
      });
      target.set(id, { id: pageId, title, isNew: true, changed: true });
      report[item.kind === "database" ? "databases" : item.kind === "row" ? "rows" : "pages"]++;
    }
    job.done++;
  }
  const pageFor = (notionId: string) => {
    const x = target.get(normId(notionId));
    return x ? { id: x.id, title: x.title } : null;
  };
  // For the report: what a page is called ("Database › Row" for a row) and where it is in Notion.
  const nameFor = (id: string): string => {
    const item = items.get(id);
    const title = target.get(id)?.title || t("common.untitled");
    return item?.kind === "row" ? `${nameFor(item.databaseId)} › ${title}` : title;
  };
  const urlFor = (id: string): string => {
    const item = items.get(id);
    const url = item?.kind === "database" ? item.database.url : item?.page.url;
    return url || `https://www.notion.so/${id}`;
  };
  const at = (id: string, more: Omit<NotionImportDetail, "where" | "url"> = {}, blockId?: string): NotionImportDetail => ({
    where: nameFor(id),
    ...Object.fromEntries(Object.entries(more).filter(([, v]) => v)),
    url: blockId ? `${urlFor(id).split("#")[0]}#${normId(blockId)}` : urlFor(id),
  });

  // --- 3. Columns -----------------------------------------------------------------------------
  // Notion column id → Nibloft column, per database.
  const columns = new Map<string, Map<string, DatabaseProperty>>();
  // Formulas kept as values: Notion column id → type of the values.
  const snapshots = new Map<string, Map<string, PropertyType>>();
  const existingColumns = (tx: DbLike, dbId: string) =>
    new Map(
      tx
        .select({ notionId: notionPropertyLinks.notionPropertyId, propertyId: notionPropertyLinks.propertyId })
        .from(notionPropertyLinks)
        .where(eq(notionPropertyLinks.databaseId, dbId))
        .all()
        .map((l) => [l.notionId, l.propertyId]),
    );

  type Column = [notionPropId: string, name: string, type: PropertyType, config: PropertyConfig, position: number];
  const saveColumn = (dbId: string, ...column: Column) => writeTo(dbId, (tx) => writeColumn(tx, dbId, ...column));
  const writeColumn = (tx: DbLike, dbId: string, ...[notionPropId, name, type, config, position]: Column): DatabaseProperty => {
    const known = existingColumns(tx, dbId).get(notionPropId);
    const current = known ? listProperties(tx, dbId).find((p) => p.id === known) : undefined;
    if (current) {
      // Imported before: renamed, and new options added; the type stays the one chosen in Nibloft,
      // except for the types earlier versions didn't have: status (imported as selects), phone and ID (as texts).
      const upgrade = (type === "status" && current.type === "select") || ((type === "phone" || type === "unique_id") && current.type === "text");
      const nextType = upgrade ? type : current.type;
      const merged = withStoredMeaning({ ...current.config, ...(upgrade ? config : {}) }, upgrade ? undefined : current.config);
      if (config.options) {
        const incoming = new Map(config.options.map((x) => [x.id, x]));
        const kept = (current.config.options ?? []).map((x) => (upgrade ? { ...x, group: incoming.get(x.id)?.group } : x));
        const ids = new Set(kept.map((x) => x.id));
        merged.options = normalizeOptions(nextType, [...kept, ...config.options.filter((x) => !ids.has(x.id))]);
      }
      tx.update(databaseProperties).set({ name, type: nextType, config: merged }).where(eq(databaseProperties.id, current.id)).run();
      if (upgrade && nextType === "unique_id") {
        // Rows Notion doesn't send again keep their number: TASK-12, imported as a text, becomes 12.
        for (const r of tx.select({ id: pages.id, props: pages.props }).from(pages).where(eq(pages.parentId, dbId)).all()) {
          const v = r.props?.[current.id];
          if (v === undefined) continue;
          const props = { ...r.props };
          const n = typeof v === "string" ? /(?<!\d)\d+$/.exec(v)?.[0] : undefined;
          if (n) props[current.id] = Number(n);
          else delete props[current.id];
          tx.update(pages).set({ props }).where(eq(pages.id, r.id)).run();
        }
        settleKeys(tx, dbId, undefined, { keepOnly: true });
      }
      return { ...current, name, type: nextType, config: merged };
    }
    const id = randomUUID();
    tx.insert(databaseProperties).values({ id, databaseId: dbId, name, type, config, position }).run();
    tx.insert(notionPropertyLinks).values({ propertyId: id, databaseId: dbId, notionPropertyId: notionPropId }).onConflictDoNothing().run();
    return { id, name, type, config, position };
  };

  const schemaOf = (d: NotionDatabase) => Object.values(d.properties).sort((a, b) => Number(b.type === "title") - Number(a.type === "title"));
  const position = new Map<string, number>();
  const nextColumn = (dbId: string) => {
    const n = position.get(dbId) ?? listProperties(db, dbId).length;
    position.set(dbId, n + 1);
    return n;
  };

  // Plain columns first, then relations (they need the other databases), rollups (they need relations) and formulas.
  for (const { database } of databases) {
    const dbId = target.get(normId(database.id))!.id;
    const cols = new Map<string, DatabaseProperty>();
    columns.set(normId(database.id), cols);
    snapshots.set(normId(database.id), new Map());
    for (const p of schemaOf(database)) {
      const plain = plainColumn(p, (what, info) => note(what, at(normId(database.id), { item: p.name, info })));
      if (!plain) continue;
      cols.set(p.id, saveColumn(dbId, p.id, p.name.slice(0, 100), plain.type, plain.config, nextColumn(dbId)));
    }
  }
  for (const { database } of databases) {
    const dbId = target.get(normId(database.id))!.id;
    for (const p of schemaOf(database)) {
      if (p.type !== "relation" || !p.relation) continue;
      const other = target.get(normId(p.relation.database_id));
      if (!other || items.get(normId(p.relation.database_id))?.kind !== "database") {
        note("relationNotShared", at(normId(database.id), { item: p.name }));
        continue;
      }
      columns.get(normId(database.id))!.set(p.id, saveColumn(dbId, p.id, p.name.slice(0, 100), "relation", { databaseId: other.id }, nextColumn(dbId)));
    }
  }
  // Two-way relations: each side points to the other.
  for (const { database } of databases) {
    for (const p of schemaOf(database)) {
      const twin = p.relation?.dual_property?.synced_property_id;
      const mine = columns.get(normId(database.id))!.get(p.id);
      if (!twin || !mine) continue;
      const theirs = columns.get(normId(p.relation!.database_id))?.get(twin) ?? columns.get(normId(p.relation!.database_id))?.get(decodeURIComponent(twin));
      // One made a kind of link here has its other side: "Related" is one column, whatever Notion has, and the column that
      // was its other side is an ordinary one.
      if (!theirs || mine.config.role || theirs.config.role) continue;
      const config = { ...mine.config, twinPropertyId: theirs.id };
      writeTo(target.get(normId(database.id))!.id, (tx) => tx.update(databaseProperties).set({ config }).where(eq(databaseProperties.id, mine.id)).run());
      mine.config = config;
    }
  }
  const propsOf = (dbNotionId: string) => {
    const d = items.get(dbNotionId);
    return d?.kind === "database" ? Object.values(d.database.properties) : [];
  };
  // A column of the database, or for current.prop(…) a column of a database it is related to.
  const nameOf = (dbNotionId: string) => (notionPropId: string, related: boolean) => {
    const own = propsOf(dbNotionId);
    const sources = related ? [...own.flatMap((p) => (p.type === "relation" && p.relation ? [propsOf(normId(p.relation.database_id))] : [])), own] : [own];
    for (const props of sources) {
      const name = props.find((p) => p.id === notionPropId)?.name;
      if (name !== undefined) return name;
    }
    return undefined;
  };
  for (const { database } of databases) {
    const key = normId(database.id);
    const dbId = target.get(key)!.id;
    const cols = columns.get(key)!;
    for (const p of schemaOf(database)) {
      if (p.type === "rollup" && p.rollup) {
        const relation = cols.get(p.rollup.relation_property_id);
        const relSchema = Object.values(database.properties).find((x) => x.id === p.rollup!.relation_property_id);
        const targetCols = relSchema?.relation ? columns.get(normId(relSchema.relation.database_id)) : undefined;
        const targetProp = targetCols?.get(p.rollup.rollup_property_id);
        const fn = ROLLUP_FUNCTIONS[p.rollup.function];
        const source = `${p.rollup.relation_property_name} › ${p.rollup.rollup_property_name}`;
        if (!relation || !targetProp || targetProp.type === "rollup" || targetProp.type === "relation") {
          note("rollup", at(key, { item: p.name, info: source }));
          continue;
        }
        if (!fn) note("rollupFunction", at(key, { item: p.name, info: `${source} (${p.rollup.function})` }));
        cols.set(
          p.id,
          saveColumn(
            dbId,
            p.id,
            p.name.slice(0, 100),
            "rollup",
            { relationPropertyId: relation.id, targetPropertyId: targetProp.id, rollupFunction: fn ?? "show_original" },
            nextColumn(dbId),
          ),
        );
      }
    }
    // Formulas may use each other: added in rounds, each one once the columns it uses exist.
    let pending = schemaOf(database).filter((p) => p.type === "formula");
    const reasons = new Map<string, string>();
    for (let progress = true; pending.length && progress;) {
      progress = false;
      for (const p of [...pending]) {
        let expression: string;
        try {
          expression = translateFormula(p.formula?.expression ?? "", nameOf(key));
          checkFormula(listProperties(db, dbId), null, expression);
        } catch (e) {
          reasons.set(p.id, e instanceof Error ? e.message : String(e));
          // Nibloft has no equivalent: no point trying again.
          if (e instanceof FormulaTranslationError) {
            pending = pending.filter((x) => x !== p);
            snapshot(p);
          }
          continue;
        }
        cols.set(p.id, saveColumn(dbId, p.id, p.name.slice(0, 100), "formula", { expression }, nextColumn(dbId)));
        pending = pending.filter((x) => x !== p);
        progress = true;
      }
    }
    pending.forEach(snapshot);

    // Kept as values, typed after the first one.
    function snapshot(p: NotionPropertySchema) {
      const sample = rowsByDb
        .get(key)
        ?.map((r) => r.properties[p.name]?.formula)
        .find((f) => f && f[f.type] !== null && f[f.type] !== undefined);
      const type: PropertyType = sample?.type === "number" ? "number" : sample?.type === "boolean" ? "checkbox" : sample?.type === "date" ? "date" : "text";
      report.formulas.push({ database: nameFor(key), name: p.name, reason: reasons.get(p.id) ?? "", url: urlFor(key) });
      snapshots.get(key)!.set(p.id, type);
      cols.set(p.id, saveColumn(dbId, p.id, p.name.slice(0, 100), type, {}, nextColumn(dbId)));
    }
  }

  // --- 4. Row values -----------------------------------------------------------------------------
  const allRows = [...items.entries()].filter((e): e is [string, Extract<Item, { kind: "row" }>] => e[1].kind === "row");
  step("rows", allRows.length);
  // ID columns go on after the highest number Notion brings: no row is given one that another row still has to bring.
  for (const { database } of databases) {
    const key = normId(database.id);
    const dbId = target.get(key)!.id;
    for (const [notionPropId, prop] of columns.get(key)!) {
      if (prop.type !== "unique_id") continue;
      const name = Object.values(database.properties).find((p) => p.id === notionPropId)?.name;
      const highest = (rowsByDb.get(key) ?? []).reduce((most, row) => Math.max(most, (name && row.properties[name]?.unique_id?.number) || 0), 0);
      await unlessOutOfReach(key, () => writeTo(dbId, (tx) => reserveNumbers(tx, dbId, prop.id, highest)));
      const prefix = idPrefix(Object.values(database.properties).find((p) => p.id === notionPropId)?.unique_id?.prefix).toUpperCase();
      if (!prop.config.numberBy || !prefix || !mayWishKeys(db, o.userId, dbId)) continue;
      // Here each project counts for itself. Where one has the prefix of Notion's IDs as its key, its rows keep them.
      const brought = (rowsByDb.get(key) ?? []).flatMap((row) => {
        const number = name && row.properties[name]?.unique_id?.number;
        const page = target.get(normId(row.id));
        return number && page ? [{ id: page.id, number }] : [];
      });
      await unlessOutOfReach(key, () => writeTo(dbId, (tx) => reserveKeyNumbers(tx, dbId, prop.id, prefix, brought)));
    }
  }
  const linkColumns = (tx: DbLike, dbId: string) => listProperties(tx, dbId).filter((p) => p.type === "relation" && p.config.role);
  const cellsOf = (tx: DbLike, rowId: string) => ({ ...tx.select({ props: pages.props }).from(pages).where(eq(pages.id, rowId)).get()?.props }) as Record<string, CellValue>;
  // Links that a kind of link refuses, tried again once all rows are in: two rows may have changed places in Notion.
  const refusedLinks: { id: string; dbId: string; prop: DatabaseProperty; to: string }[] = [];
  for (const [id, item] of allRows) {
    const row = target.get(id)!;
    if (row.changed)
      await unlessOutOfReach(id, async () => {
        const d = items.get(item.databaseId) as Extract<Item, { kind: "database" }>;
        const cols = columns.get(item.databaseId)!;
        const values: Record<string, CellValue> = {};
        const keys: [prop: DatabaseProperty, key: string][] = [];
        for (const [name, value] of Object.entries(item.page.properties)) {
          const schema = d.database.properties[name];
          const prop = schema && cols.get(schema.id);
          if (!schema || !prop || prop.type === "title") continue;
          if (prop.type === "unique_id" && prop.config.numberBy && value.unique_id?.number)
            keys.push([prop, `${idPrefix(value.unique_id.prefix)}-${value.unique_id.number}`]);
          const v = await cellValue(schema, value, prop, {
            snapshot: snapshots.get(item.databaseId)!.get(schema.id),
            relationIds: async () =>
              value.has_more
                ? (await client.propertyItems(item.page.id, value.id)).flatMap((x) => (x.relation ? [x.relation.id] : []))
                : (value.relation ?? []).map((r) => r.id),
            rowFor: (notionId) => {
              const x = items.get(normId(notionId));
              return x?.kind === "row" ? target.get(normId(notionId))!.id : null;
            },
            personId,
            saveFile: (url, name) => saveFile(row.id, url, name),
            addOption: (o) => {
              const config = { ...prop.config, options: [...(prop.config.options ?? []), o] };
              writeTo(target.get(item.databaseId)!.id, (tx) => tx.update(databaseProperties).set({ config }).where(eq(databaseProperties.id, prop.id)).run());
              prop.config = config;
            },
            note: (what, info) => note(what, at(id, { item: name, info })),
          });
          if (Array.isArray(v) && v.length > 1 && holdsOne(prop)) {
            note("oneEntry", at(id, { item: name }));
            v.length = 1;
          }
          if (v !== null && v !== undefined && !(Array.isArray(v) && !v.length)) values[prop.id] = v;
        }
        const dbId = target.get(item.databaseId)!.id;
        const { taken, unfit } = writeTo(row.id, (tx) => {
          const kept = { ...values };
          const taken = dropTakenNumbers(tx, dbId, row.id, kept);
          // Kinds of links have two complete sides, and Notion may know only one of them, or none.
          const kinds = linkColumns(tx, dbId);
          const before = cellsOf(tx, row.id);
          const imported = new Set([...cols.values()].map((p) => p.id));
          for (const { id } of kinds) if (!imported.has(id) && before[id]) kept[id] = before[id];
          for (const { prop, target } of fitLinks(tx, dbId, row.id, kinds, before, kept)) refusedLinks.push({ id, dbId, prop, to: target });
          // Rows linked here that are in the trash stay linked: Notion can't know of them.
          const canRead = canReadAs(tx, o.userId);
          for (const prop of cols.values()) {
            if (prop.type !== "relation" || !before[prop.id]) continue;
            const cell = keepUnseen(tx, prop, before[prop.id], (kept[prop.id] as string[] | undefined) ?? [], canRead);
            if (cell.length) kept[prop.id] = cell;
          }
          const unfit = dropUnfitKeys(tx, dbId, row.id, kept);
          const title = row.renames === undefined ? undefined : sql`CASE ${pages.title} WHEN ${row.renames} THEN ${row.title} ELSE ${pages.title} END`;
          tx.update(pages).set({ title, props: kept }).where(eq(pages.id, row.id)).run();
          if (keys.length && mayWishKeys(tx, o.userId, dbId))
            for (const [prop, key] of keys) if (takeKey(tx, dbId, prop, row.id, kept, key) === "taken") taken.push(prop.id);
          for (const prop of kinds) {
            if (imported.has(prop.id)) syncTwin(tx, prop, row.id, (before[prop.id] as string[]) ?? [], (kept[prop.id] as string[]) ?? []);
          }
          settleKeys(tx, dbId, [row.id]);
          return { taken, unfit };
        });
        for (const propId of [...taken, ...unfit]) {
          const prop = [...cols.values()].find((p) => p.id === propId)!;
          note(taken.includes(propId) ? "numberTaken" : "projectKey", at(id, { item: prop.name, info: keys.find(([p]) => p.id === propId)?.[1] ?? rowKeyText(prop.config, values[propId]) }));
        }
      });
    job.done++;
  }
  for (const { id, dbId, prop, to } of refusedLinks)
    await unlessOutOfReach(id, () => {
      const rowId = target.get(id)!.id;
      const linked = writeTo(rowId, (tx) => {
        const before = cellsOf(tx, rowId);
        const had = (before[prop.id] as string[] | null | undefined) ?? [];
        if (had.includes(to)) return true;
        if (had.length && holdsOne(prop)) return false;
        const props = { ...before, [prop.id]: [...had, to] };
        if (fitLinks(tx, dbId, rowId, linkColumns(tx, dbId), before, props).length) return false;
        tx.update(pages).set({ props }).where(eq(pages.id, rowId)).run();
        syncTwin(tx, prop, rowId, had, props[prop.id] as string[]);
        return true;
      });
      if (!linked) note("linkRefused", at(id, { item: prop.name }));
    });
  // "One entry only": Notion sends both sides of a link, so a row can still be in the lists of others.
  // ID columns: rows left without a number (those of an import that stopped, or added here before the column) get the next ones.
  for (const { database } of databases) {
    const key = normId(database.id);
    const dbId = target.get(key)!.id;
    await unlessOutOfReach(key, () => writeTo(dbId, (tx) => (settleKeys(tx, dbId), tidying("other_side", () => settleOwnedLists(tx, dbId)))));
  }

  await finishRows(db, o.change);

  // --- 5. Page contents --------------------------------------------------------------------------
  const store = fileStore(o.dataDir);
  const hashOf = (data: Buffer) => createHash("sha256").update(data).digest("hex");
  async function saveFile(pageId: string, url: string, name: string) {
    const file = await client.download(url, o.maxFileBytes);
    if (!file) return null;
    const filename = name.replace(/[\\/\r\n]/g, "_").slice(0, 255) || "file";
    const size = file.data.length;
    const mimeType = file.type;
    const sha256 = hashOf(file.data);
    const result = (id: string) => ({ url: `/api/attachments/${id}`, name: filename, size, mimeType });
    requireEditable(db, pageId);
    // Notion file URLs are signed afresh. Match the bytes within the page so an interrupted job can reuse attachments.
    const candidates = db
      .select({ id: attachments.id, sha256: attachments.sha256 })
      .from(attachments)
      .where(and(eq(attachments.pageId, pageId), eq(attachments.filename, filename), eq(attachments.mimeType, mimeType), eq(attachments.size, size)))
      .orderBy(attachments.id)
      .all();
    for (const candidate of candidates) {
      const { id } = candidate;
      const matches = candidate.sha256 ? candidate.sha256 === sha256 && (await store.size(id)) === size : (await store.read(id))?.equals(file.data);
      if (!matches) continue;
      requireEditable(db, pageId);
      if (db.select({ id: attachments.id }).from(attachments).where(and(eq(attachments.id, id), eq(attachments.pageId, pageId))).get()) return result(id);
    }

    const page = requireEditable(db, pageId);
    const id = randomUUID();
    await writeStoredAttachment(
      db,
      store,
      { id, workspaceId: page.workspaceId, accountId: o.userId, bytes: size },
      () => store.putBuffer(id, file.data, mimeType),
      (tx) => {
        const page = requireEditable(tx, pageId);
        tx.insert(attachments).values({ id, pageId, filename, mimeType, size, sha256, createdBy: o.userId }).run();
        return { value: undefined, workspaceId: page.workspaceId };
      },
      (error) => log("Could not remove an unpublished Notion attachment", { id, error }),
    );
    report.files++;
    return result(id);
  }

  const loadBlocks = async (blockId: string): Promise<BlockTree[]> => {
    const blocks: BlockTree[] = await client.blockChildren(blockId);
    for (const b of blocks) {
      // Subpages and databases are imported on their own.
      if (b.has_children && b.type !== "child_page" && b.type !== "child_database") b.children = await loadBlocks(b.id);
    }
    return blocks;
  };

  // Image icons become icons of the server, shared by everyone, as if uploaded; the same image is stored once.
  const iconByHash = new Map<string, string>();
  for (const known of db.select().from(customIcons).all()) {
    try {
      iconByHash.set(hashOf(fs.readFileSync(path.join(iconsDir(o.dataDir), path.basename(known.file)))), known.id);
    } catch {
      // A missing file: that icon can't be reused.
    }
  }
  async function setImageIcon(icon: NotionIcon, page: { id: string; title: string }): Promise<boolean> {
    const raw =
      icon?.type === "file" ? icon.file?.url : icon?.type === "external" ? icon.external?.url : icon?.type === "custom_emoji" ? icon.custom_emoji?.url : null;
    if (!raw) return false;
    let url: URL;
    try {
      url = new URL(raw, "https://www.notion.so");
    } catch {
      return false;
    }
    const file = await client.download(url, ICON_MAX_BYTES);
    const ext = file && imageExtension(file.data);
    if (!file || !ext) return false;
    requireEditable(db, page.id);
    const hash = hashOf(file.data);
    const known = iconByHash.get(hash);
    const existing = known ? db.select({ file: customIcons.file }).from(customIcons).where(eq(customIcons.id, known)).get() : undefined;
    const id =
      known && existing && fs.existsSync(path.join(iconsDir(o.dataDir), path.basename(existing.file)))
        ? known
        : saveCustomIcon(
            db,
            o.dataDir,
            { name: page.title.slice(0, 100) || t("icon.custom"), createdBy: o.userId, ext, data: file.data },
            (error) => log("Could not remove an unpublished Notion icon", { error }),
          );
    iconByHash.set(hash, id);
    const saved = { icon: CUSTOM_ICON_PREFIX + id };
    writeTo(page.id, (tx) => tx.update(pages).set(saved).where(eq(pages.id, page.id)).run());
    return true;
  }

  // Notion-hosted covers are copied (their links expire); image links and Notion's own gallery stay links.
  for (const [id, item] of items) {
    const page = target.get(id)!;
    const cover = item.kind === "database" ? item.database.cover : item.page.cover;
    if (!page.changed) continue;
    await unlessOutOfReach(id, async () => {
      const notionIcon = item.kind === "database" ? item.database.icon : item.page.icon;
      if (notionIcon && notionIcon.type !== "emoji" && !(await setImageIcon(notionIcon, page))) {
        writeTo(page.id, (tx) => tx.update(pages).set({ icon: null }).where(eq(pages.id, page.id)).run());
        note("icon", at(id, { info: iconName(notionIcon) }));
      }
      let value: string | null = null;
      if (cover?.type === "file" && cover.file?.url) value = (await saveFile(page.id, cover.file.url, fileName(cover.file.url)))?.url ?? null;
      else if (cover?.type === "external" && cover.external?.url) {
        const url = cover.external.url.startsWith("/") ? `https://www.notion.so${cover.external.url}` : cover.external.url;
        value = /^https?:\/\/\S+$/.test(url) && url.length <= 2048 ? url : null;
      }
      if (cover && !value) note("cover", at(id, { info: fileName(cover.type === "file" ? (cover.file?.url ?? "") : (cover.external?.url ?? ""), "") }));
      writeTo(page.id, (tx) => tx.update(pages).set({ cover: value }).where(eq(pages.id, page.id)).run());
    });
  }

  // Synced blocks, by the Notion id of their original: the hidden page holding their content (synced-blocks.ts), kept
  // from one import to the next. A copy whose original isn't imported (in a page left out) becomes the original.
  type Synced = { id: string; made: boolean };
  const synced = new Map<string, Synced>();
  // Copies met before their original, by the id that stands for them in the converted content until it is written: whether
  // they show a synced block or ordinary content is only known at the end.
  const undecided = new Map<string, { key: string; entry: Synced; hostId: string; content: ProseMirrorNode[]; detail: NotionImportDetail }>();
  const undecidedAt = (node: ProseMirrorNode) => (node.type === "syncedBlock" ? undecided.get(node.attrs?.sourceId as string) : undefined);
  const isUndecided = (nodes: ProseMirrorNode[]): boolean => nodes.some((node) => undecidedAt(node) || isUndecided(node.content ?? []));
  const decided = (nodes: ProseMirrorNode[]): ProseMirrorNode[] =>
    nodes.flatMap((node) => {
      const copy = undecidedAt(node);
      if (!copy) return [node.content ? { ...node, content: decided(node.content) } : node];
      if (copy.entry.made && !reservedPageId(db, copy.entry.id)) return [{ ...node, attrs: { ...node.attrs, sourceId: copy.entry.id } }];
      note("syncedBlock", copy.detail);
      return copy.content.length ? decided(copy.content) : [{ type: "paragraph" }];
    });
  /**
   * Where a synced block goes, undefined when it can't. It can be in another space by now, or in the trash of one: whoever
   * imports takes it from there under the same conditions as a page they move themselves. Otherwise it stays as it is, and
   * what Notion says is kept as ordinary content.
   */
  const syncedPlace = (tx: DbLike, blockId: string, hostId: string) => {
    const has = (pageId: string, role: "editor" | "full") => atLeast(getPageRole(tx, o.userId, pageId, { includeTrashed: true }), role);
    const host = getPageMeta(tx, hostId);
    if (!host || reservedPageId(tx, blockId) || !has(hostId, "editor")) return;
    const block = getPageMeta(tx, blockId);
    if (block) {
      if (block.kind !== "block" || !has(blockId, block.parentId === hostId ? "editor" : "full")) return;
      if (block.workspaceId !== host.workspaceId && spaceMoveRefusal(tx, o.userId, block.workspaceId, host.workspaceId)) return;
    }
    return { host, block };
  };
  const placeSynced = async (key: string, entry: Synced, hostId: string, content: ProseMirrorNode[]) => {
    // Read in the transaction that writes: access and places can change while an import runs.
    const placed = db.transaction(
      (tx) => {
        requireTarget(tx);
        const place = syncedPlace(tx, entry.id, hostId);
        if (!place) return;
        const { host, block } = place;
        assertMayHaveChildren(host);
        if (!block) {
          tx.insert(pages).values({ id: entry.id, workspaceId: host.workspaceId, parentId: hostId, kind: "block", title: "", createdBy: o.userId }).run();
          return { moved: false };
        }
        // Files added to the block since come along.
        checkStorageTransfer(tx, [entry.id], host.workspaceId, o.userId);
        if (block.workspaceId !== host.workspaceId) moveSubtreeToSpace(tx, [entry.id], host.workspaceId);
        tx.update(pages).set({ parentId: hostId, deletedAt: null }).where(eq(pages.id, entry.id)).run();
        return { moved: block.parentId !== hostId || block.workspaceId !== host.workspaceId };
      },
      { behavior: "immediate" },
    );
    if (!placed) return false;
    // As for any page that moves: its open editors are checked again, for those who lost access with its former place.
    if (placed.moved) o.collab.closePages([entry.id]);
    try {
      await writeContent(o.collab, db, entry.id, { type: "doc", content: content.length ? content : [{ type: "paragraph" }] }, () => {
        requireEditable(db, entry.id);
      });
      writeTo(entry.id, (tx) =>
        tx
          .insert(notionLinks)
          .values({ workspaceId: o.workspaceId, notionId: key, pageId: entry.id, notionEditedAt: null })
          .onConflictDoUpdate({ target: [notionLinks.workspaceId, notionLinks.notionId], set: { pageId: entry.id } })
          .run(),
      );
    } catch (e) {
      // Deleted or closed to them since it was placed.
      if (e instanceof PageOutOfReach) return false;
      throw e;
    }
    return true;
  };
  const syncedFor = (notionPageId: string, hostId: string) => async (originalId: string, original: boolean, content: ProseMirrorNode[]) => {
    const key = `synced:${normId(originalId)}`;
    let entry = synced.get(key);
    if (!entry) synced.set(key, (entry = { id: links.get(key)?.pageId ?? randomUUID(), made: false }));
    const detail = at(notionPageId, {}, originalId);
    if (reservedPageId(db, entry.id)) {
      note("syncedBlock", detail);
      return null;
    }
    if (entry.made) return entry.id;
    if (!original || isUndecided(content)) {
      const id = randomUUID();
      undecided.set(id, { key, entry, hostId, content, detail });
      return id;
    }
    entry.made = await placeSynced(key, entry, hostId, content);
    if (entry.made) return entry.id;
    note("syncedBlock", detail);
    return null;
  };

  const withContent = [...items.entries()].filter(([id, item]) => item.kind !== "database" && target.get(id)!.changed);
  const { peertubeOrigins } = getInstanceSettings(db);
  step("content", withContent.length);
  const writePage = async (id: string, doc: ProseMirrorNode) => {
    const pageId = target.get(id)!.id;
    requireEditable(db, pageId);
    await writeContent(o.collab, db, pageId, { ...doc, content: decided(doc.content ?? []) }, () => void requireEditable(db, pageId));
  };
  // Pages with copies still undecided: written once their synced blocks are in place, never with a link to a missing one.
  const waiting: { id: string; doc: ProseMirrorNode }[] = [];
  for (const [id, item] of withContent) {
    const pageId = target.get(id)!.id;
    await unlessOutOfReach(id, async () => {
      const blocks = await loadBlocks((item as Exclude<Item, { kind: "database" }>).page.id);
      requireEditable(db, pageId);
      const doc = await blocksToDoc(blocks, {
        peertubeOrigins,
        pageFor: (notionId) => {
          const x = pageFor(notionId);
          // Full-page databases are linked; inline ones are shown in the page.
          const it = items.get(normId(notionId));
          return x && it ? { ...x, inline: it.kind === "database" && it.database.is_inline !== false } : x;
        },
        saveFile: (url, name) => saveFile(pageId, url, name),
        note: (what, detail) => note(what, at(id, { info: detail?.info }, detail?.blockId)),
        synced: syncedFor(id, pageId),
      });
      if (isUndecided([doc])) waiting.push({ id, doc });
      else await writePage(id, doc);
    });
    job.done++;
  }
  // In the order they were converted: a copy inside another one comes before it.
  for (const { key, entry, hostId, content } of undecided.values()) {
    if (!entry.made) entry.made = await placeSynced(key, entry, hostId, decided(content));
  }
  for (const { id, doc } of waiting) await unlessOutOfReach(id, () => writePage(id, doc));

  // --- 6. Remembered for the next import, as finished ----------------------------------------------
  db.transaction(
    (tx) => {
      requireTarget(tx);
      for (const [id, item] of items) {
        const pageId = target.get(id)!.id;
        if (skipped.has(id) || !getPageMeta(tx, pageId)) continue;
        tx.insert(notionLinks)
          .values({ workspaceId: o.workspaceId, notionId: id, pageId, notionEditedAt: editedAt(item) })
          .onConflictDoUpdate({ target: [notionLinks.workspaceId, notionLinks.notionId], set: { pageId, notionEditedAt: editedAt(item) } })
          .run();
      }
    },
    { behavior: "immediate" },
  );
}

/** Name of an image icon, for the report: its file's name, or the custom emoji's. */
function iconName(icon: NotionIcon): string {
  if (icon?.type === "custom_emoji") return icon.custom_emoji?.name || fileName(icon.custom_emoji?.url ?? "", "");
  const url = icon?.type === "file" ? icon.file?.url : icon?.type === "external" ? icon.external?.url : "";
  // Notion's own icons have relative addresses.
  return url ? fileName(url.startsWith("/") ? `https://www.notion.so${url}` : url, "") : "";
}

/** Title of a Notion page: its title property. */
export function pageTitle(page: NotionPage): string {
  const title = Object.values(page.properties ?? {}).find((p) => p.type === "title");
  return plainText(title?.title);
}

/** The prefix of Notion's IDs as Nibloft takes it: letters, digits and _. */
const idPrefix = (prefix?: string | null) => (prefix ?? "").replace(/[^\p{L}\p{N}_]/gu, "").slice(0, 20);

/** Column types that need nothing else than their own settings. */
function plainColumn(p: NotionPropertySchema, note: (what: string, info?: string) => void): { type: PropertyType; config: PropertyConfig } | null {
  switch (p.type) {
    case "title":
      return { type: "title", config: {} };
    case "rich_text":
      return { type: "text", config: {} };
    case "phone_number":
      return { type: "phone", config: {} };
    case "unique_id": {
      const prefix = idPrefix(p.unique_id?.prefix);
      return { type: "unique_id", config: prefix ? { prefix } : {} };
    }
    case "number": {
      const format = p.number?.format ?? "number";
      if (format === "percent") return { type: "percent", config: { decimals: 0 } };
      if (NUMBER_FORMATS[format]) return { type: "currency", config: { currency: NUMBER_FORMATS[format], decimals: 2 } };
      return { type: "number", config: {} };
    }
    case "select":
      return { type: "select", config: { options: toOptions(p.select?.options) } };
    case "status":
      return { type: "status", config: { options: toStatusOptions(p.status) } };
    case "multi_select":
      return { type: "multi_select", config: { options: toOptions(p.multi_select?.options) } };
    case "date":
      return { type: "date", config: {} };
    case "checkbox":
      return { type: "checkbox", config: {} };
    case "url":
      return { type: "url", config: {} };
    case "email":
      return { type: "email", config: {} };
    case "people":
      return { type: "person", config: {} };
    case "files":
      return { type: "file", config: {} };
    case "created_time":
      return { type: "created_time", config: {} };
    case "last_edited_time":
      return { type: "last_edited_time", config: {} };
    case "created_by":
      return { type: "created_by", config: {} };
    case "last_edited_by":
      return { type: "last_edited_by", config: {} };
    case "relation":
    case "rollup":
    case "formula":
      return null;
    default:
      note("propertyType", p.type);
      return null;
  }
}

interface CellContext {
  snapshot: PropertyType | undefined;
  relationIds: () => Promise<string[]>;
  rowFor: (notionId: string) => string | null;
  personId: (u: { id: string; person?: { email?: string } }) => string | null;
  saveFile: (url: string, name: string) => Promise<{ url: string; name: string } | null>;
  addOption: (o: SelectOption) => void;
  /** Notes what couldn't be imported as it was in this cell; info names the file, the people… */
  note: (what: string, info?: string) => void;
}

/** A Notion cell as a Nibloft value (null when empty or computed by Nibloft). */
async function cellValue(schema: NotionPropertySchema, v: NotionPropertyValue, prop: DatabaseProperty, c: CellContext): Promise<CellValue> {
  if (c.snapshot) {
    const f = v.formula;
    if (!f) return null;
    if (c.snapshot === "number") return typeof f.number === "number" ? f.number : null;
    if (c.snapshot === "checkbox") return f.boolean ?? null;
    if (c.snapshot === "date") return f.date ? { start: f.date.start, end: f.date.end } : null;
    return (f.string ?? (f.number ?? f.boolean ?? null) !== null) ? String(f.string ?? f.number ?? f.boolean) : null;
  }
  const option = (o: { id: string; name: string; color: string } | null | undefined) => {
    if (!o) return null;
    const known = prop.config.options?.find((x) => x.id === o.id || x.name === o.name.trim());
    if (known) return known.id;
    const [created] = toOptions([o]);
    if (!created) return null;
    c.addOption(created);
    return created.id;
  };
  switch (schema.type) {
    case "rich_text":
      return plainText(v.rich_text) || null;
    case "phone_number":
      return v.phone_number ?? null;
    case "unique_id":
      if (prop.type === "unique_id") return typeof v.unique_id?.number === "number" ? v.unique_id.number : null;
      return v.unique_id?.number === null || v.unique_id?.number === undefined
        ? null
        : `${v.unique_id.prefix ? `${v.unique_id.prefix}-` : ""}${v.unique_id.number}`;
    case "number":
      if (typeof v.number !== "number") return null;
      return prop.type === "percent" ? Math.round(v.number * 100 * 1e6) / 1e6 : v.number;
    case "select":
      return option(v.select);
    case "status":
      return option(v.status);
    case "multi_select":
      return (v.multi_select ?? []).map(option).filter((x): x is string => !!x);
    case "date":
      return v.date ? { start: v.date.start, end: v.date.end } : null;
    case "checkbox":
      return v.checkbox ?? null;
    case "url":
      return v.url ?? null;
    case "email":
      return v.email ?? null;
    case "people": {
      const people = v.people ?? [];
      const ids = people.map(c.personId).filter((x): x is string => !!x);
      const missing = people.filter((u) => !c.personId(u));
      if (missing.length) c.note("person", missing.map((u) => u.name || u.person?.email || u.id).join(", "));
      return ids;
    }
    case "files": {
      const out: { id: string; name: string }[] = [];
      for (const f of v.files ?? []) {
        const url = f.type === "file" ? f.file?.url : undefined;
        const saved = url ? await c.saveFile(url, f.name || fileName(url)) : null;
        if (saved) out.push({ id: saved.url.split("/").pop()!, name: saved.name });
        else c.note(f.type === "external" ? "externalFile" : "fileMissing", f.name || fileName(url ?? f.external?.url ?? "", ""));
      }
      return out;
    }
    case "relation": {
      const ids = await c.relationIds();
      const mapped = ids.map(c.rowFor).filter((x): x is string => !!x);
      if (mapped.length < ids.length) c.note("relationNotShared");
      return mapped;
    }
    default:
      return null;
  }
}
