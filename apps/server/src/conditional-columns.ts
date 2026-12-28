import { filterText, namedRows, type DatabaseProperty, type ViewColumn, type ViewConfig, type ViewFilter } from "@nibloft/shared";
import type { PresentationDocument, ShowWhen } from "@nibloft/shared/presentation";
import { canControl } from "@nibloft/shared/show-when";
import { eq } from "drizzle-orm";
import { listProperties, liveRowOf } from "./databases.js";
import type { DbLike } from "./db/index.js";
import { databaseViews, pages } from "./db/schema.js";
import { pageReader } from "./permissions.js";

/**
 * The columns of a database that have a condition ("show when Project is Web"), in its views. A column that a view doesn't
 * list is shown at its end; one that is meant for some rows only is put there as hidden instead, unless the view shows just
 * such rows (`shownFor`). It carries a mark, `auto`, and goes away with the condition. What a view lists already is a
 * person's choice, and stays.
 */

/**
 * Whether every row that a view can show meets the condition: its filters let through only rows with one of the condition's
 * values. That is so if one filter that all rows pass (with "or" between the advanced ones: each of them) allows
 * nothing else. In doubt it is not.
 */
export function shownFor(
  config: Pick<ViewConfig, "filters" | "filterMode" | "simpleFilters">,
  when: ShowWhen,
  controlling: Pick<DatabaseProperty, "id" | "type"> | undefined,
  /** The page the view lies on, for "this page". */
  page: string | null,
  /** The rows whose title contains a text, for filters from before a row could be named. */
  titled: (text: string) => readonly string[],
): boolean {
  if (!controlling || !canControl(controlling.type)) return false;
  const values = new Set(when.isAnyOf);
  const only = (ids: readonly string[] | null) => !!ids?.length && ids.every((id) => values.has(id));
  const limits = (f: ViewFilter): boolean => {
    if (f.propertyId !== controlling.id) return false;
    const value = typeof f.value === "string" && f.value ? [f.value] : null;
    switch (controlling.type) {
      case "select":
      case "status":
        return f.operator === "is" && only(value);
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

/** `limited`: the columns with a condition. `shows`: whether the view has only rows that meet it. */
export function settledColumns(columns: readonly ViewColumn[], limited: readonly string[], shows: (id: string) => boolean): ViewColumn[] {
  const hide = new Set(limited.filter((id) => !shows(id)));
  const kept = columns.filter((column) => !(column.auto && column.hidden) || hide.has(column.propertyId));
  const listed = new Set(kept.map((column) => column.propertyId));
  return [...kept, ...[...hide].filter((id) => !listed.has(id)).map((propertyId) => ({ propertyId, hidden: true, auto: true }))];
}

/** Of a new view, which has no filters yet. */
export const startingColumns = (document: PresentationDocument | null) => settledColumns([], Object.keys(document?.properties ?? {}), () => false);

/**
 * Brings all views of the database, those on pages too, to the conditions of the document that was just saved. Filters are
 * looked at now and not when they change later: a view doesn't lose or get columns while somebody filters.
 */
export function settleViews(db: DbLike, userId: string, databaseId: string, document: PresentationDocument | null): void {
  const views = db
    .select({ id: databaseViews.id, config: databaseViews.config, page: databaseViews.ownerPageId })
    .from(databaseViews)
    .where(eq(databaseViews.databaseId, databaseId))
    .all();
  const properties = new Map(listProperties(db, databaseId).map((property) => [property.id, property]));
  const conditions = Object.entries(document?.properties ?? {}).filter(([id]) => properties.has(id));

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

  for (const view of views) {
    const config = view.config as ViewConfig;
    const columns = config.columns ?? [];
    const shows = (id: string) => {
      const when = document!.properties[id]!;
      const controlling = properties.get(when.propertyId);
      return shownFor(config, when, controlling, view.page, titled(controlling));
    };
    const next = settledColumns(
      columns,
      conditions.map(([id]) => id),
      shows,
    );
    if (next.length === columns.length && next.every((column, i) => column === columns[i])) continue;
    db.update(databaseViews)
      .set({ config: { ...view.config, columns: next } })
      .where(eq(databaseViews.id, view.id))
      .run();
  }
}
