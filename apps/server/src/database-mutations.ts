import { randomUUID } from "node:crypto";
import {
  atLeast,
  defaultPropertyConfig,
  hasOptions,
  isSingleOption,
  normalizeOptions,
  renameFormulaReference,
  STRUCTURAL_TYPES,
  t,
  type CellValue,
  type DatabaseProperty,
  type PropertyConfig,
  type PropertyType,
  needsPage,
  withoutPage,
  type ViewConfig,
  type ViewFilter,
  type ViewOwner,
  type createPropertyInput,
  type newViewInput,
  type updatePropertyInput,
  type updateViewInput,
} from "@nibloft/shared";
import type { OptionBefore } from "@nibloft/shared/narrow-database";
import { withStoredMeaning } from "@nibloft/shared/property-meanings";
import { and, eq, max, sql } from "drizzle-orm";
import type { z } from "zod";
import { columnsByHand, settleControlled, startingColumns } from "./conditional-columns.js";
import { asSent, readPart, settingsFromPart, toldAmong, viewOfPart, type ReadPart } from "./database-part.js";
import type { Db, DbLike } from "./db/index.js";
import { databaseProperties, databaseViews, pages } from "./db/schema.js";
import { canReadAs, checkFormula, columnAsSent, convertColumn, findView, keepUnreadGroups, listProperties, listRowPages, listViews, needsPageError, readableGroups, toRow, toViewInfo, viewScope, wholeOrNothing } from "./databases.js";
import { HttpError, notFound } from "./http.js";
import { addKeys, clearNumbers, settleKeys } from "./item-keys.js";
import { releaseKeyColumn } from "./numbering.js";
import { tidying } from "./row-changes.js";
import { assertUnlocked } from "./locks.js";
import { optionsToStore, releaseOldLimits, settleOptions } from "./option-conditions.js";
import { databaseAccess, requirePageRole } from "./permissions.js";
import { requirePluginRequestPage, requirePlugins } from "./plugin-policy.js";
import { workspaceScope } from "./policy.js";
import { publishesViewsOn } from "./public-views.js";
import { requireDatabase } from "./row-creation.js";
import { storedPresentation } from "./stored-presentation.js";
import { roleTwin } from "./subitems.js";
import { meaningsEnded } from "./tracker-endings.js";

/**
 * A change of a column can write every row of a large database. Its statement is compiled once for all of them: with the
 * triggers of `pages`, compiling takes several times as long as writing a row.
 */
const ROW = sql.placeholder("id");
const PROPS = sql<Record<string, unknown>>`${sql.param(sql.placeholder("props"), pages.props)}`;

type PluginTypeLookup = (pluginId: string, typeId: string) => unknown;

/** The linked view a view belongs to, if any. */
export const ownerOf = (v: { ownerPageId: string | null; ownerBlockId: string | null } | undefined): ViewOwner | null =>
  v?.ownerPageId && v.ownerBlockId ? { pageId: v.ownerPageId, blockId: v.ownerBlockId } : null;

/**
 * Who may change views, with all of the database: its editors; for a linked view, also the editors of the page showing it, as long as
 * they can read the database (filtering rows one can read changes nothing for others).
 */
function requireViewEditor(db: DbLike, userId: string, databaseId: string, owner: ViewOwner | null) {
  if (!owner) return requireDatabase(db, userId, databaseId, "editor", { structure: true });
  const access = requireDatabase(db, userId, databaseId, "viewer");
  // They belong to the page showing them: its lock counts, not the database's.
  const host = atLeast(access.role, "editor") ? requirePageRole(db, userId, owner.pageId, "viewer") : requirePageRole(db, userId, owner.pageId, "editor");
  assertUnlocked(host.page);
  return access;
}

/**
 * The same for the browser and the API, where somebody with only a part of the database (then returned) may change the views on
 * a page they edit. Not where visitors see them: a public link shows what its author may read, and each new condition would tell
 * its editor something of rows that are hidden from them.
 */
export function viewEditor(db: DbLike, userId: string, databaseId: string, owner: ViewOwner | null): ReadPart | null {
  const access = owner && databaseAccess(db, userId, databaseId);
  if (!owner || access?.kind !== "part") return (requireViewEditor(db, userId, databaseId, owner), null);
  const host = access.opens && requirePageRole(db, userId, owner.pageId, "editor");
  if (!host) throw notFound();
  assertUnlocked(host.page);
  if (publishesViewsOn(db as Db, databaseId, owner.pageId)) throw notFound();
  return readPart(db, userId, access);
}

export function mayEditViews(db: DbLike, userId: string, databaseId: string, owner: ViewOwner | null): boolean {
  try {
    viewEditor(db, userId, databaseId, owner);
    return true;
  } catch (error) {
    if (error instanceof HttpError && error.statusCode < 500) return false;
    throw error;
  }
}

/** Checks the settings of a rollup against the columns of its database. `before`: what the rollup was until now. */
function checkRollupConfig(db: DbLike, userId: string, properties: DatabaseProperty[], config: PropertyConfig, before?: PropertyConfig) {
  if (!config.relationPropertyId) return;
  const relation = properties.find((p) => p.id === config.relationPropertyId);
  if (relation?.type !== "relation") throw new HttpError(400, "bad_rollup", t("error.rollupRelation"));
  if (config.targetPropertyId) {
    // Setting a rollup up over a database takes seeing it. Its name and function can change without.
    const same = config.relationPropertyId === before?.relationPropertyId && config.targetPropertyId === before?.targetPropertyId;
    if (!same) requireDatabase(db, userId, relation.config.databaseId!, "viewer");
    requirePluginRequestPage(db, relation.config.databaseId!);
    const target = listProperties(db, relation.config.databaseId!).find((p) => p.id === config.targetPropertyId);
    if (!target || target.type === "rollup" || target.type === "relation") {
      throw new HttpError(400, "bad_rollup", t("error.rollupProperty"));
    }
  }
}

export function createDatabaseProperty(
  db: DbLike,
  userId: string,
  databaseId: string,
  id: string,
  input: z.infer<typeof createPropertyInput>,
  pluginType: PluginTypeLookup,
  /** False: the caller says how an ID column counts, in the same transaction, before it gives out any number. */
  { number = true } = {},
) {
  const { page: database } = requireDatabase(db, userId, databaseId, "editor", { structure: true });
  const config = withStoredMeaning({ ...defaultPropertyConfig(input.type), ...input.config });
  delete config.twinPropertyId;
  // Kinds of links are switched on, and a column is made one, with PUT /:id/structure.
  delete config.role;
  delete config.shiftDependents;
  if (config.options) config.options = normalizeOptions(input.type, optionsToStore(db, userId, databaseId, listProperties(db, databaseId), { id }, config.options));
  let twin: { databaseId: string; id: string } | null = null;
  if (input.type === "relation") {
    if (!config.databaseId) throw new HttpError(400, "relation_target", t("error.relationTarget"));
    // Linking needs to see the other database; a two-way link also adds a column there.
    requireDatabase(db, userId, config.databaseId, input.twoWay ? "editor" : "viewer", { structure: input.twoWay });
    if (input.twoWay) twin = { databaseId: config.databaseId, id: randomUUID() };
  } else {
    delete config.databaseId;
  }
  if (input.type === "plugin") {
    if (!config.plugin || !pluginType(config.plugin.id, config.plugin.type)) throw new HttpError(400, "plugin_type", t("error.pluginType"));
    requirePlugins(db, workspaceScope(db, database.workspaceId), config.plugin.id);
  } else {
    delete config.plugin;
  }
  if (input.type === "rollup") checkRollupConfig(db, userId, listProperties(db, databaseId), config);
  if (input.type === "formula" && config.expression?.trim()) checkFormula(listProperties(db, databaseId), null, config.expression);
  const nextPos = (databaseId: string) =>
    (db
      .select({ max: max(databaseProperties.position) })
      .from(databaseProperties)
      .where(eq(databaseProperties.databaseId, databaseId))
      .get()?.max ?? -1) + 1;
  db.transaction((tx) => {
    releaseOldLimits(tx, databaseId, id);
    tx.insert(databaseProperties)
      .values({
        id,
        databaseId: databaseId,
        name: input.name,
        type: input.type,
        config: input.type === "relation" ? { ...config, twinPropertyId: twin?.id ?? null } : config,
        position: nextPos(databaseId),
      })
      .run();
    if (twin) {
      tx.insert(databaseProperties)
        .values({
          id: twin.id,
          databaseId: twin.databaseId,
          name: (database.title || t("common.untitled")).slice(0, 100),
          type: "relation",
          config: { databaseId: databaseId, twinPropertyId: id },
          position: nextPos(twin.databaseId),
        })
        .run();
    }
    if (input.type === "unique_id" && number) tidying("column", () => settleKeys(tx, databaseId));
  });
  return { property: columnAsSent(db, userId, databaseId, id) };
}

export function writePropertyDefinition(db: DbLike, id: string, changes: Partial<typeof databaseProperties.$inferInsert>) {
  db.update(databaseProperties).set(changes).where(eq(databaseProperties.id, id)).run();
}

/**
 * Filters name options by id. When the column's cells become the options' names, so do the values of its filters, in
 * every view: "is not Draft" would otherwise be true of the rows it leaves out. One with a condition that no row has stays an
 * id: no cell gets its name, and those who aren't sent the option would read it here.
 */
function nameFilteredOptions(db: DbLike, databaseId: string, prop: DatabaseProperty, used: ReadonlySet<unknown>) {
  const names = new Map(prop.config.options?.flatMap((o) => (!o.when || used.has(o.id) ? [[o.id, o.name] as const] : [])));
  const named = (f: ViewFilter): ViewFilter => ({ ...f, ...(f.propertyId === prop.id && { value: names.get(String(f.value)) ?? f.value }) });
  for (const { id, config } of db.select({ id: databaseViews.id, config: databaseViews.config }).from(databaseViews).where(eq(databaseViews.databaseId, databaseId)).all()) {
    const { filters, simpleFilters } = config as ViewConfig;
    if (![...(filters ?? []), ...(simpleFilters ?? [])].some((f) => f.propertyId === prop.id && names.has(String(f.value)))) continue;
    const next = { ...config, ...(filters && { filters: filters.map(named) }), ...(simpleFilters && { simpleFilters: simpleFilters.map(named) }) };
    db.update(databaseViews).set({ config: next }).where(eq(databaseViews.id, id)).run();
  }
}

export function updateDatabaseProperty(db: DbLike, userId: string, databaseId: string, propertyId: string, input: z.infer<typeof updatePropertyInput>, optionsBefore?: readonly OptionBefore[]) {
  requireDatabase(db, userId, databaseId, "editor", { structure: true });
  const properties = listProperties(db, databaseId);
  const prop = properties.find((p) => p.id === propertyId);
  if (!prop) throw notFound();
  if (input.type && input.type !== prop.type && (prop.type === "title" || input.type === "title")) {
    throw new HttpError(400, "title_type", t("error.titleType"));
  }
  if (input.type && input.type !== prop.type && (STRUCTURAL_TYPES.includes(prop.type) || STRUCTURAL_TYPES.includes(input.type))) {
    throw new HttpError(400, "structural_type", t("error.structuralType"));
  }
  if (input.config && prop.type === "relation") {
    // The related database and the twin column are fixed once created.
    input.config = {
      ...input.config,
      databaseId: prop.config.databaseId,
      twinPropertyId: prop.config.twinPropertyId ?? null,
      role: prop.config.role,
      // Only the rows a row blocks can move with it.
      shiftDependents: prop.config.role === "blocks" ? input.config.shiftDependents : undefined,
    };
    if (!input.config.role) delete input.config.role;
    if (input.config.shiftDependents === undefined) delete input.config.shiftDependents;
  }
  // The column a rollup shows may be one they aren't told of: saved without it, it stays.
  const { relationPropertyId, targetPropertyId } = prop.config;
  if (input.config && prop.type === "rollup" && targetPropertyId && !input.config.targetPropertyId && input.config.relationPropertyId === relationPropertyId) {
    if (!columnAsSent(db, userId, databaseId, prop.id)?.config.targetPropertyId) input.config = { ...input.config, targetPropertyId };
  }
  // A plugin column's type stays what it is.
  if (input.config && prop.type === "plugin") input.config = { ...input.config, plugin: prop.config.plugin };
  const { options: saved, ...settings } = input.config ?? {};
  // Between columns with options, the options there are carry over with the type.
  const own = saved && !(input.type && input.type !== prop.type && hasOptions(prop.type));
  const options = own ? optionsToStore(db, userId, databaseId, properties, prop, saved, optionsBefore) : undefined;
  // What a column means has a way of its own (`setPropertyMeaning`), and ends with its type.
  const config: PropertyConfig | undefined =
    input.config && withStoredMeaning({ ...settings, ...(options && { options }) }, input.type && input.type !== prop.type ? undefined : prop.config);
  if (config && prop.type === "rollup") checkRollupConfig(db, userId, properties, config, prop.config);
  if (input.config?.expression?.trim() && prop.type === "formula" && input.config.expression !== prop.config.expression) {
    checkFormula(properties, prop.id, input.config.expression);
  }

  db.transaction((tx) => {
    const set: Partial<typeof databaseProperties.$inferInsert> = {};
    if (input.name && input.name !== prop.name) {
      set.name = input.name;
      // Formulas refer to columns by name: follow the rename.
      for (const f of properties) {
        if (f.type !== "formula" || !f.config.expression || f.id === prop.id) continue;
        const expression = renameFormulaReference(f.config.expression, prop.name, input.name);
        if (expression !== f.config.expression)
          tx.update(databaseProperties)
            .set({ config: { ...f.config, expression } })
            .where(eq(databaseProperties.id, f.id))
            .run();
      }
    }
    if (input.position !== undefined) set.position = input.position;

    if (input.type && input.type !== prop.type) {
      // Re-type every value, then store the new type and its (possibly generated) options.
      const rows = listRowPages(tx, databaseId);
      const former = rows.map((r) => toRow(r, properties));
      // Whoever changes columns sees every row: the texts are the keys, whichever project they come from.
      if (prop.config.numberBy) addKeys(tx, [prop], former, wholeOrNothing(() => true));
      const current = former.map(({ keys, values }) => keys?.[prop.id] ?? values[prop.id]!);
      const target = input.type as PropertyType;
      const { values, config: converted } = convertColumn(current, prop, target, {
        ...defaultPropertyConfig(target),
        ...(config ?? {}),
      });
      const setCells = tx.update(pages).set({ props: PROPS }).where(eq(pages.id, ROW)).prepare();
      rows.forEach((r, i) => {
        const props = { ...(r.props ?? {}) } as Record<string, CellValue>;
        if (values[i] === null || ["created_time", "last_edited_time", "created_by", "last_edited_by", "unique_id"].includes(target)) delete props[prop.id];
        else props[prop.id] = values[i];
        setCells.run({ id: r.id, props });
      });
      // Rows in the trash and row templates kept their cell: what it holds isn't a number this column gave.
      if (target === "unique_id") clearNumbers(tx, databaseId, prop.id);
      set.type = target;
      set.config = converted;
      if (hasOptions(prop.type) && !hasOptions(target)) nameFilteredOptions(tx, databaseId, prop, new Set(former.flatMap(({ values }) => values[prop.id] as string | string[] | null)));
    } else if (config) {
      set.config = options ? { ...config, options: normalizeOptions(prop.type, options) } : config;
      // Removing select options clears the cells that used them.
      if (hasOptions(prop.type) && options) {
        const kept = new Set(options.map((o) => o.id));
        const setCells = tx.update(pages).set({ props: PROPS }).where(eq(pages.id, ROW)).prepare();
        for (const r of listRowPages(tx, databaseId)) {
          const props = { ...(r.props ?? {}) } as Record<string, CellValue>;
          const v = props[prop.id];
          if (v == null) continue;
          const next = isSingleOption(prop.type) ? (kept.has(v as string) ? v : null) : (v as string[]).filter((x) => kept.has(x));
          if (JSON.stringify(next) === JSON.stringify(v)) continue;
          if (next === null || (Array.isArray(next) && next.length === 0)) delete props[prop.id];
          else props[prop.id] = next;
          setCells.run({ id: r.id, props });
        }
      }
    }
    if (Object.keys(set).length) writePropertyDefinition(tx, prop.id, set);
    if (set.type && prop.config.numberBy) releaseKeyColumn(tx, prop.config.numberBy);
    if (set.type) meaningsEnded(tx, databaseId, prop, "retyped");
    if (input.type === "unique_id") settleKeys(tx, databaseId);
    if (set.type || options) settleOptions(tx, databaseId, prop, listProperties(tx, databaseId).find((p) => p.id === prop.id)!);
    if (set.type) settleControlled(tx, userId, databaseId, [prop.id]);
  });
  return { property: columnAsSent(db, userId, databaseId, prop.id) };
}

export function deleteDatabaseProperty(db: DbLike, userId: string, databaseId: string, propertyId: string) {
  requireDatabase(db, userId, databaseId, "editor", { structure: true });
  const properties = listProperties(db, databaseId);
  const prop = properties.find((p) => p.id === propertyId);
  if (!prop) throw notFound();
  if (prop.type === "title") throw new HttpError(400, "title_delete", t("error.titleDelete"));
  // The columns of a kind of link go together: deleting one turns the kind off.
  const pair = roleTwin(properties, prop);
  db.transaction((tx) => {
    const setCells = tx.update(pages).set({ props: PROPS }).where(eq(pages.id, ROW)).prepare();
    for (const r of listRowPages(tx, databaseId)) {
      if (!r.props || !(prop.id in r.props || (pair && pair.id in r.props))) continue;
      const { [prop.id]: _removed, ...rest } = r.props;
      if (pair) delete rest[pair.id];
      setCells.run({ id: r.id, props: rest });
    }
    tx.delete(databaseProperties).where(eq(databaseProperties.id, prop.id)).run();
    if (prop.config.numberBy) releaseKeyColumn(tx, prop.config.numberBy);
    meaningsEnded(tx, databaseId, prop, "deleted");
    if (pair) tx.delete(databaseProperties).where(eq(databaseProperties.id, pair.id)).run();
    // The other side of a two-way relation stays, as a one-way relation.
    else if (prop.type === "relation" && prop.config.twinPropertyId) {
      const twin = tx.select().from(databaseProperties).where(eq(databaseProperties.id, prop.config.twinPropertyId)).get();
      if (twin) {
        requirePluginRequestPage(tx, twin.databaseId);
        tx.update(databaseProperties)
          .set({ config: { ...twin.config, twinPropertyId: null } })
          .where(eq(databaseProperties.id, twin.id))
          .run();
      }
    }
    settleOptions(tx, databaseId, prop, null);
    settleControlled(tx, userId, databaseId, [prop.id, pair?.id]);
  });
  return { ok: true };
}

/** Every client's changes to a view come through here: which columns are a person's from now on is decided once. */
function withColumnsByHand(db: DbLike, databaseId: string, stored: ViewConfig, written: ViewConfig): ViewConfig {
  if (!written.columns?.length) return written;
  return { ...written, columns: columnsByHand(stored.columns ?? [], written.columns, storedPresentation(db, databaseId).document) };
}

export function updateDatabaseView(db: DbLike, userId: string, databaseId: string, viewId: string, input: z.infer<typeof updateViewInput>) {
  const view = db
    .select()
    .from(databaseViews)
    .where(and(eq(databaseViews.id, viewId), eq(databaseViews.databaseId, databaseId)))
    .get();
  const part = viewEditor(db, userId, databaseId, ownerOf(view));
  if (!view) throw notFound();
  if (part) viewOfPart(part, viewId);
  // Only on a page is there "this page".
  if (input.config && !view.ownerPageId && needsPage(input.config)) throw needsPageError();
  const saved = input.config && part ? settingsFromPart(part, input.config, toViewInfo(view)) : input.config;
  const config = saved && withColumnsByHand(db, databaseId, view.config as ViewConfig, saved);
  db.update(databaseViews)
    .set({
      ...(input.name ? { name: input.name } : {}),
      ...(input.type ? { type: input.type } : {}),
      ...(config ? { config: { ...(part ? config : keepUnreadGroups(db, databaseId, listProperties(db, databaseId), toViewInfo(view), config, canReadAs(db, userId))) } } : {}),
      ...(input.position !== undefined ? { position: input.position } : {}),
    })
    .where(eq(databaseViews.id, view.id))
    .run();
  return { ok: true };
}

export function createDatabaseView(db: DbLike, userId: string, databaseId: string, id: string, input: z.infer<typeof newViewInput>) {
  const owner = input.owner ?? null;
  const part = viewEditor(db, userId, databaseId, owner);
  const columns = startingColumns(storedPresentation(db, databaseId).document);
  let config: Record<string, unknown> = columns.length ? { columns } : {};
  if (input.config) {
    if (!owner && needsPage(input.config)) throw needsPageError();
    const given = part ? settingsFromPart(part, input.config) : input.config;
    config = { ...config, ...withColumnsByHand(db, databaseId, config as ViewConfig, given) };
    // Those with a condition that aren't listed stay as in any new view.
    const listed = new Set((config as ViewConfig).columns?.map(({ propertyId }) => propertyId));
    const others = columns.filter(({ propertyId }) => !listed.has(propertyId));
    if (others.length) config.columns = [...((config as ViewConfig).columns ?? []), ...others];
  }
  if (input.duplicateOf) {
    // Any view of the database: a linked view may start from one of the original's. Another linked view's only for
    // those who can read the page showing it.
    const source = part ? viewOfPart(part, input.duplicateOf) : findView(db, userId, databaseId, input.duplicateOf);
    if (!source) throw notFound();
    const { view, page } = source;
    config = (owner || !page ? view.config : withoutPage(view.config, page)) as Record<string, unknown>;
  }
  const last = db
    .select({ p: max(databaseViews.position) })
    .from(databaseViews)
    .where(viewScope(databaseId, owner))
    .get();
  const view = { id, databaseId: databaseId, name: input.name, type: input.type, config, position: (last?.p ?? -1) + 1 };
  db.insert(databaseViews)
    .values({ ...view, ownerPageId: owner?.pageId ?? null, ownerBlockId: owner?.blockId ?? null })
    .run();
  // For a section of the pages of a database's rows: kept once a layout that shows it is saved (`settleSectionViews`).
  if (owner && db.select({ kind: pages.kind }).from(pages).where(eq(pages.id, owner.pageId)).get()?.kind === "database")
    db.update(databaseViews).set({ orphanedAt: Date.now() }).where(eq(databaseViews.id, id)).run();
  const { databaseId: _databaseId, ...made } = view;
  // Its place is that among those they are told of.
  if (part) return { view: asSent(part, toldAmong(part, listViews(db, databaseId, owner)).find((told) => told.id === id) ?? made) };
  return { view: readableGroups(db, databaseId, listProperties(db, databaseId), [made], canReadAs(db, userId))[0]! };
}

export function deleteDatabaseView(db: DbLike, userId: string, databaseId: string, viewId: string) {
  const view = db
    .select()
    .from(databaseViews)
    .where(and(eq(databaseViews.id, viewId), eq(databaseViews.databaseId, databaseId)))
    .get();
  const owner = ownerOf(view);
  const part = viewEditor(db, userId, databaseId, owner);
  if (!view) throw notFound();
  if (part) viewOfPart(part, viewId);
  const views = part
    ? toldAmong(part, listViews(db, databaseId, owner))
    : db.select({ id: databaseViews.id }).from(databaseViews).where(viewScope(databaseId, owner)).limit(2).all();
  if (views.length === 1) throw new HttpError(400, "last_view", t("error.lastView"));
  db.delete(databaseViews).where(eq(databaseViews.id, viewId)).run();
  return { ok: true };
}
