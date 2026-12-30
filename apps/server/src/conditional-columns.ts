import { isDeepStrictEqual } from "node:util";
import { filterText, namedRows, optionsInCategories, type DatabaseProperty, type ViewColumn, type ViewConfig, type ViewFilter } from "@nibloft/shared";
import type { ConditionEffect, PresentationDocument, ShowWhen } from "@nibloft/shared/presentation";
import { canControl, conditionOf } from "@nibloft/shared/show-when";
import { eq } from "drizzle-orm";
import { listProperties, liveRowOf } from "./databases.js";
import type { DbLike } from "./db/index.js";
import { databaseViews, pages } from "./db/schema.js";
import { pageReader } from "./permissions.js";
import { storedPresentation } from "./stored-presentation.js";

/**
 * The columns of a database that have a condition ("show when Project is Web"), in its views. When a column gets its
 * condition, every view hides it, except one that shows just the rows it is meant for (`shownFor`). The mark `auto` says that
 * the server decides about the column in that view. It ends when somebody shows, hides or resizes the column there
 * (`columnsByHand`), and with the condition. Without the mark a column is as people left it, and no later save changes it.
 */

/**
 * Whether every row that a view can show meets the condition: its filters let through only rows with one of the condition's
 * values. That is so if one filter that all rows pass (with "or" between the advanced ones: each of them) allows
 * nothing else. In doubt it is not.
 */
export function shownFor(
  config: Pick<ViewConfig, "filters" | "filterMode" | "simpleFilters">,
  when: ShowWhen,
  controlling: (Pick<DatabaseProperty, "id" | "type"> & Partial<Pick<DatabaseProperty, "config">>) | undefined,
  /** The page the view lies on, for "this page". */
  page: string | null,
  /** The rows whose title contains a text, for filters from before a row could be named. */
  titled: (text: string) => readonly string[],
): boolean {
  // The page shows the property on every row then.
  if (!controlling || !canControl(controlling.type)) return true;
  const values = new Set(when.isAnyOf);
  const only = (ids: readonly string[] | null) => !!ids?.length && ids.every((id) => values.has(id));
  const limits = (f: ViewFilter): boolean => {
    if (f.propertyId !== controlling.id) return false;
    const value = typeof f.value === "string" && f.value ? [f.value] : null;
    switch (controlling.type) {
      case "select":
      case "status":
        if (f.categories && controlling.type !== "status") return false;
        return f.operator === "is" && only(f.categories ? optionsInCategories({ config: {}, ...controlling }, f.categories).map(({ id }) => id) : value);
      case "multi_select":
      case "person":
        return f.operator === "contains" && only(value);
      case "checkbox":
        return (f.operator === "checked" && only(["true"])) || (f.operator === "unchecked" && only(["false"]));
      default:
        return f.operator === "contains" && only(f.rowIds ? namedRows(f, page) : value && titled(value[0]!));
    }
  };
  const advanced = config.filters ?? [];
  return !!config.simpleFilters?.some(limits) || (config.filterMode === "or" ? advanced.length > 0 && advanced.every(limits) : advanced.some(limits));
}

interface Limited {
  id: string;
  /** It gets its condition now, and had none. */
  fresh: boolean;
  /** The view has only rows that meet it. */
  shown: boolean;
}

/** The columns of a view, brought to the conditions there are. */
export function settledColumns(columns: readonly ViewColumn[], limited: readonly Limited[]): ViewColumn[] {
  const rules = new Map(limited.map((rule) => [rule.id, rule]));
  const listed = new Set(columns.map((column) => column.propertyId));
  const settled = columns.flatMap((column): ViewColumn[] => {
    const rule = rules.get(column.propertyId);
    const { hidden, auto, placed, ...own } = column;
    if (!rule) return !auto ? [column] : placed ? [own] : [];
    // A person's: what they hid stays hidden, and what they show after the condition was there stays shown.
    if (!auto && (hidden || !rule.fresh)) return [column];
    const place = !auto || placed ? { placed: true } : null;
    if (rule.shown) return place ? [{ ...own, auto: true, ...place }] : [];
    return [{ ...own, hidden: true, auto: true, ...place }];
  });
  const missing = limited.filter(({ id, shown }) => !shown && !listed.has(id));
  return [...settled, ...missing.map(({ id }) => ({ propertyId: id, hidden: true, auto: true }))];
}

/** Of a new view, which has no filters yet. */
export const startingColumns = (document: PresentationDocument | null) =>
  settledColumns(
    [],
    Object.keys(document?.properties ?? {}).map((id) => ({ id, fresh: true, shown: false })),
  );

/**
 * The columns that a client writes into a view, whichever client it is. A column with a condition stays the server's only while
 * the client shows it as it was: one that somebody showed, hid or resized is theirs. Clients need not know of the mark, and can't
 * set it. `auto: false` says that an entry is somebody's choice though it looks the same.
 */
export function columnsByHand(stored: readonly ViewColumn[], written: readonly ViewColumn[], document: PresentationDocument | null): ViewColumn[] {
  const before = new Map(stored.map((column) => [column.propertyId, column]));
  // Clients write the whole list, in the order they show: from then on each column has its place.
  const arranged = written.length !== stored.length || written.some(({ propertyId }, at) => propertyId !== stored[at]!.propertyId);
  return written.flatMap(({ auto, placed: _placed, ...column }): ViewColumn[] => {
    const was = before.get(column.propertyId);
    if (was) {
      const same = auto !== false && was.auto && !!was.hidden === !!column.hidden && was.width === column.width;
      return [same ? { ...column, auto: true, ...((was.placed || arranged) && { placed: true }) } : column];
    }
    if (!document || !conditionOf(document, column.propertyId)) {
      // The server's until its condition went, meanwhile.
      return auto ? [] : [column];
    }
    // Shown, not listed until now, and listed only because another column was changed. Or taken from another view.
    if (!column.hidden && column.width === undefined) return [{ ...column, auto: true, placed: true }];
    return [auto ? { ...column, auto } : column];
  });
}

/**
 * All views of the database, those on pages too, with the columns they get when its document changes from `before` to `after`.
 * Filters are looked at now and not when they change later: a view doesn't lose or get columns while somebody filters.
 */
function settlements(db: DbLike, userId: string, databaseId: string, before: PresentationDocument | null, after: PresentationDocument | null) {
  const views = db
    .select({ id: databaseViews.id, config: databaseViews.config, page: databaseViews.ownerPageId })
    .from(databaseViews)
    .where(eq(databaseViews.databaseId, databaseId))
    .all();
  const properties = new Map(listProperties(db, databaseId).map((property) => [property.id, property]));
  const conditions = Object.entries(after?.properties ?? {}).filter(([id]) => properties.has(id));

  const titles = new Map<string, { id: string; title: string }[]>();
  /** Only rows the person saving can read: what they see happen says nothing of others. */
  const rowsOf = (related: string) => {
    const known = titles.get(related);
    if (known) return known;
    const rows = db.select({ id: pages.id, title: pages.title }).from(pages).where(liveRowOf(related)).all();
    const reads = pageReader(
      db,
      userId,
      rows.map(({ id }) => id),
    );
    const readable = rows.filter(({ id }) => reads(id)).map(({ id, title }) => ({ id, title: filterText(title) }));
    titles.set(related, readable);
    return readable;
  };
  const titled = (property: DatabaseProperty | undefined) => (text: string) => {
    const related = property?.config.databaseId;
    const wanted = filterText(text);
    return related && wanted ? rowsOf(related).flatMap(({ id, title }) => (title.includes(wanted) ? [id] : [])) : [];
  };

  return views.map(({ id, config, page }) => {
    const limited = conditions.map(([property, when]) => {
      const controlling = properties.get(when.propertyId);
      return {
        id: property,
        fresh: !before || !conditionOf(before, property),
        shown: shownFor(config as ViewConfig, when, controlling, page, titled(controlling)),
      };
    });
    const columns = (config as ViewConfig).columns ?? [];
    return { id, config, page, limited, columns, settled: settledColumns(columns, limited) };
  });
}

/** Brings the views to the document: when one is saved, and when a column that conditions ask about is gone or gets another type. */
export function settleViews(db: DbLike, userId: string, databaseId: string, before: PresentationDocument | null, after: PresentationDocument | null): void {
  for (const { id, config, columns, settled } of settlements(db, userId, databaseId, before, after)) {
    if (isDeepStrictEqual(settled, columns)) continue;
    db.update(databaseViews)
      .set({ config: { ...config, columns: settled } })
      .where(eq(databaseViews.id, id))
      .run();
  }
}

/** A column that conditions ask about is gone or has another type: the pages show what depended on it, and the views follow. */
export function settleControlled(db: DbLike, userId: string, databaseId: string, ids: readonly (string | undefined)[]) {
  const { document } = storedPresentation(db, databaseId);
  if (document && Object.values(document.properties).some((when) => ids.includes(when.propertyId))) settleViews(db, userId, databaseId, document, document);
}

/** Before a document is saved: in how many views a column goes away, and in how many it stays because of their filters. */
export function conditionEffects(
  db: DbLike,
  userId: string,
  databaseId: string,
  before: PresentationDocument | null,
  after: PresentationDocument,
): ConditionEffect[] {
  const views = settlements(db, userId, databaseId, before, after);
  // Views on pages that the person can't read are settled too, and not counted: the number would tell that there are some.
  const reads = pageReader(
    db,
    userId,
    views.flatMap(({ page }) => page ?? []),
  );
  const counted = views.filter(({ page }) => !page || reads(page));
  const hides = (columns: readonly ViewColumn[], id: string) => columns.some((column) => column.propertyId === id && column.hidden);
  return Object.keys(after.properties).flatMap((propertyId) => {
    if (before && isDeepStrictEqual(conditionOf(before, propertyId), conditionOf(after, propertyId))) return [];
    const shown = counted.filter(({ settled }) => !hides(settled, propertyId));
    return [
      {
        propertyId,
        hidden: counted.filter(({ columns, settled }) => hides(settled, propertyId) && !hides(columns, propertyId)).length,
        kept: shown.filter(({ limited }) => limited.some((rule) => rule.id === propertyId && rule.shown)).length,
      },
    ];
  });
}
