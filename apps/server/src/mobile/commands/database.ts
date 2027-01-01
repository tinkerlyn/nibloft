import {
  hasConditions,
  hasOptions,
  buttonConfigSchema,
  GROUP_SETTINGS,
  mergeButtonForm,
  namedRowCount,
  preservingButtonUpdateInput,
  propertyConfigSchema,
  STATUS_GROUPS,
  subItemProps,
  t,
  VIEW_FILTER_MAX_ROWS,
  viewConfigSchema,
  type MobileDatabaseCommand,
  type MobileCommandTarget,
  type DatabaseProperty,
  type MobileDatabasePropertyRevisions,
  type SelectOption,
  type updatePropertyInput,
  type ViewOwner,
  type MobileCommandRevisionQuery,
  type MobileCommand,
} from "@nibloft/shared";
import { presentationInput } from "@nibloft/shared/presentation";
import { declaredTaskColumnIds } from "@nibloft/shared/task-columns";
import { isDeepStrictEqual } from "node:util";
import { and, eq, isNull, sql } from "drizzle-orm";
import type { z } from "zod";
import {
  createDatabaseProperty,
  createDatabaseView,
  deleteDatabaseProperty,
  deleteDatabaseView,
  updateDatabaseProperty,
  updateDatabaseView,
  viewEditor,
  writePropertyDefinition,
} from "../../database-mutations.js";
import { asSent, toldAmong, type ReadPart } from "../../database-part.js";
import { rowSnapshot } from "../../automations.js";
import {
  canReadAs,
  columnAsSent,
  getRowPage,
  listProperties,
  listViews,
  liveRowOf,
  narrowedGroups,
  readableColumns,
  readableGroups,
  toProperty,
  toViewInfo,
  viewScope,
} from "../../databases.js";
import type { DbLike } from "../../db/index.js";
import { databaseProperties, databaseViews, pages } from "../../db/schema.js";
import { HttpError, notFound } from "../../http.js";
import { cellEntries } from "../../link-writes.js";
import { assertUnlocked } from "../../locks.js";
import { savePresentation } from "../../presentations.js";
import { storedPresentation } from "../../stored-presentation.js";
import { setPropertyMeaning, setTaskColumns } from "../../property-meanings.js";
import { makesRowsInPart, requireRowMaker } from "../../row-rights.js";
import { getPageRole } from "../../permissions.js";
import { checkPlace, prepareRowEdit, requireDatabase, requireRow, writeRowEdit } from "../../row-creation.js";
import { placeRow } from "../../row-order.js";
import { MAX_PROPERTIES, MAX_ROWS, MAX_VIEWS } from "../database/limits.js";
import { readDatabaseCreate, recordDatabaseCreate, recordDatabaseReceipt, type CreateReceipt } from "./database-receipts.js";
import { enqueueRowEffect } from "./effects.js";
import type { CommandContext } from "./handlers.js";
import { CommandAlreadyCreated, CommandConflict, invalidCommand } from "./revisions.js";

type StateContext = Pick<CommandContext, "tx" | "actor" | "revisions">;
type DatabaseHandlers = {
  [K in MobileDatabaseCommand["type"]]: (ctx: CommandContext, command: Extract<MobileDatabaseCommand, { type: K }>) => MobileCommandTarget;
};
type Value = MobileCommandTarget["fields"][string]["value"];
type Scoped = { id: string; databaseId: string };
type ViewTarget = Scoped & { owner?: ViewOwner };

const asValue = (value: unknown) => value as Value;
const settings = Object.keys(viewConfigSchema.shape);

function dropsStoredKeys(stored: unknown, parsed: unknown): boolean {
  if (!stored || typeof stored !== "object") return false;
  if (!parsed || typeof parsed !== "object") return true;
  const kept = parsed as Record<string, unknown>;
  return Object.entries(stored).some(([key, value]) => !Object.hasOwn(kept, key) || dropsStoredKeys(value, kept[key]));
}

const propertyRow = (tx: DbLike, { id, databaseId }: Scoped) =>
  tx
    .select()
    .from(databaseProperties)
    .where(and(eq(databaseProperties.id, id), eq(databaseProperties.databaseId, databaseId)))
    .get();
const viewRow = (tx: DbLike, { id, databaseId, owner }: ViewTarget) =>
  tx
    .select()
    .from(databaseViews)
    .where(and(eq(databaseViews.id, id), viewScope(databaseId, owner)))
    .get();
const viewScopeKey = ({ databaseId, owner }: ViewTarget) => ["view", databaseId, owner?.pageId ?? null, owner?.blockId ?? null];

/** `written`: the settings that a command writes. `part`: of whoever reads only some rows, who is sent the view as `loadPart` has it. */
function viewState({ tx, actor, revisions }: StateContext, target: ViewTarget, part: ReadPart | null, written: readonly string[] = []) {
  const view = viewRow(tx, target);
  const versions = view
    ? new Map(
        tx
          .all<{ field: string; version: number }>(sql`SELECT field, version FROM mobile_database_view_fields WHERE view_id = ${target.id}`)
          .map(({ field, version }) => [field, version]),
      )
    : new Map<string, number>();
  const identity = versions.get("identity") ?? 0;
  if (part) return viewOfPartState({ tx, revisions }, target, part, identity);
  const stored = view && toViewInfo(view);
  const properties = stored ? listProperties(tx, target.databaseId) : [];
  const canRead = canReadAs(tx, actor.userId);
  // As the device's copy has it. The revisions are of that too: their hashes would let a guess at the rest be checked.
  const config = stored && readableGroups(tx, target.databaseId, properties, [stored], canRead)[0]!.config;
  // A device whose copy has the present value isn't sent it again when somebody changed it and changed it back: it can't
  // know of a new version, so its proof is of the value. Not where the write would take away what is kept from this person:
  // that may have changed, and they are asked. Hidden groups in an order, or folded, are put back (`keepUnreadGroups`),
  // unless the view is grouped anew.
  const kept = stored && config ? narrowedGroups(properties, stored.config, config, canRead) : new Set<string>();
  const lost = new Set(kept);
  for (const [axis, { order, collapsed, related }] of Object.entries(GROUP_SETTINGS)) {
    if (!written.includes(axis)) for (const list of [order, collapsed]) lost.delete(list);
    // A new grouping can come alone, from somebody who sees nothing in the settings that go with the old one.
    if ([order, collapsed, related].some((setting) => kept.has(setting))) lost.add(axis);
  }
  const field = (name: string, value: unknown) => ({
    value: asValue(value),
    version: versions.get(name),
    byValue: name === "view" ? !kept.size : !lost.has(name.slice("config:".length)),
  });
  const state = revisions.exact(target.id, viewScopeKey(target), identity, {
    view: field("view", view ? { name: view.name, type: view.type, position: view.position, config } : null),
    ...(config && {
      name: field("name", view.name),
      type: field("type", view.type),
      position: field("position", view.position),
      ...Object.fromEntries(
        settings.map((setting) => {
          const name = `config:${setting}`;
          // Presence is part of the revision even for settings that accept null.
          return [name, field(name, Object.hasOwn(config, setting) ? { value: config[setting as keyof typeof config] } : null)];
        }),
      ),
    }),
  });
  return { config: view?.config, identity, ...state };
}

/**
 * A view on a page, as somebody with a part of the database has it: one that names something hidden isn't there. The proofs are
 * of what they are sent alone, without the versions, which move with the rest; a change keeps the rest (`settingsFromPart`).
 */
function viewOfPartState({ tx, revisions }: Pick<StateContext, "tx" | "revisions">, target: ViewTarget, part: ReadPart, created: number) {
  const told = target.owner && toldAmong(part, listViews(tx, target.databaseId, target.owner)).find(({ id }) => id === target.id);
  const sent = told && asSent(part, told);
  const field = (value: unknown) => ({ value: asValue(value), byValue: true });
  const identity = sent ? created : 0;
  const state = revisions.exact(target.id, viewScopeKey(target), identity, {
    view: field(sent ? { name: sent.name, type: sent.type, position: sent.position, config: sent.config } : null),
    ...(sent && {
      name: field(sent.name),
      type: field(sent.type),
      position: field(sent.position),
      ...Object.fromEntries(
        settings.map((setting) => [
          `config:${setting}`,
          field(Object.hasOwn(sent.config, setting) ? { value: sent.config[setting as keyof typeof sent.config] } : null),
        ]),
      ),
    }),
  });
  return { config: sent?.config, identity, ...state };
}

/** Whether the cells of a column stand where a session saw them, or were since changed by its own commands alone. */
function ownCells(tx: DbLike, sessionId: string, propertyId: string, seen: number, now: number) {
  return (
    seen === now ||
    !!tx.get(sql`
      SELECT 1 FROM mobile_database_own_cells
      WHERE session_id = ${sessionId} AND property_id = ${propertyId} AND first <= ${seen} AND last = ${now}
    `)
  );
}

/** `sent`: the columns as the device's copy has them, when they are known already. */
function propertyState({ tx, actor, revisions }: StateContext, target: Scoped, sent?: ReadonlyMap<string, DatabaseProperty>) {
  const row = sent ? undefined : propertyRow(tx, target);
  const stored = row && toProperty(row);
  // As the device's copy has it, for what it saw and what it takes away.
  const property = sent?.get(target.id) ?? (stored && hasConditions(stored) ? columnAsSent(tx, actor.userId, target.databaseId, target.id) : stored);
  const versions = (id: string) =>
    tx.get<{ identity: number; definition: number; cells: number; epoch: number }>(sql`
      SELECT identity, definition, cells, type_epoch AS epoch FROM mobile_database_property_versions WHERE property_id = ${id}
    `);
  const version = property && versions(property.id);
  const twin = property?.config.role ? property.config.twinPropertyId : undefined;
  const twinVersion = twin ? versions(twin) : undefined;
  const identity = version?.identity ?? 0;
  const definition = property && { id: property.id, name: property.name, type: property.type, config: property.config };
  const cellType =
    property &&
    revisions.exact(target.id, ["cellType", target.databaseId], identity, {
      cellType: { value: [version?.epoch ?? 0, version?.cells ?? 0] },
    });
  const counters: [number, number] = [version?.cells ?? 0, twinVersion?.cells ?? 0];
  const state = revisions.exact(target.id, ["property", target.databaseId], identity, {
    property: { value: definition ? asValue(definition) : null, version: version?.definition },
    ...(property && {
      cells: {
        value: counters,
        counters,
        ownSince: (proof) =>
          ownCells(tx, actor.sessionId, property.id, proof.counters[0], counters[0]) &&
          (!twin || ownCells(tx, actor.sessionId, twin, proof.counters[1], counters[1])),
      },
    }),
  });
  return { property, identity, cellType, ...state };
}

function orderState({ tx, actor, revisions }: StateContext, id: string) {
  const properties = listProperties(tx, id, MAX_PROPERTIES + 1);
  if (properties.length > MAX_PROPERTIES) throw invalidCommand("This database has too many properties for device reordering.");
  const version = tx.get<{ version: number }>(sql`SELECT version FROM mobile_database_property_order WHERE database_id = ${id}`)?.version;
  return {
    properties,
    ...revisions.exact(id, ["propertyOrder"], 0, {
      order: {
        value: properties.map((p) => p.id),
        version,
        ownSince: (proof) =>
          !!tx.get(sql`
            SELECT 1 FROM mobile_database_own_order
            WHERE session_id = ${actor.sessionId} AND database_id = ${id} AND first <= ${proof.version} AND last = ${version ?? 0}
          `),
      },
    }),
  };
}

// The device has the document from its copy, so the field only holds the version that its revision stands for.
function presentationState({ tx, revisions }: StateContext, id: string) {
  const { version } = storedPresentation(tx, id);
  return { version, ...revisions.exact(id, ["presentation"], 0, { presentation: { value: version, version } }) };
}

/**
 * The columns of the task list. It has no proof of the columns themselves: the device never said how it saw them, so a change of
 * one that came after it would overwrite what somebody else did to that column.
 */
function taskListState({ tx, revisions }: StateContext, id: string) {
  const properties = listProperties(tx, id);
  const declared = declaredTaskColumnIds({ properties });
  return { properties, declared, ...revisions.exact(id, ["taskColumns"], 0, { taskColumns: { value: declared } }) };
}

/** The proofs of a database's columns, their cells and their order, for a device that may change them. Nothing for others. */
export function propertyRevisions(ctx: StateContext, databaseId: string): MobileDatabasePropertyRevisions | undefined {
  try {
    requireStructure(ctx, databaseId);
  } catch (error) {
    if (error instanceof HttpError && error.statusCode < 500) return;
    throw error;
  }
  const properties = listProperties(ctx.tx, databaseId, MAX_PROPERTIES + 1);
  // Commands refuse a database with more columns than this too.
  if (properties.length > MAX_PROPERTIES) return;
  const sent = new Map(readableColumns(ctx.tx, databaseId, properties, canReadAs(ctx.tx, ctx.actor.userId)).map((property) => [property.id, property]));
  return {
    order: orderState(ctx, databaseId).snapshot().fields.order!.revision,
    properties: Object.fromEntries(
      properties.map(({ id }) => {
        const { fields } = propertyState(ctx, { id, databaseId }, sent).snapshot();
        return [id, { property: fields.property!.revision, cells: fields.cells!.revision }];
      }),
    ),
  };
}

function positionState({ tx, actor, revisions }: StateContext, { id, databaseId }: Scoped) {
  const row = tx
    .select({ position: pages.position, props: pages.props, createdAt: pages.createdAt })
    .from(pages)
    .where(and(eq(pages.id, id), liveRowOf(databaseId)))
    .get();
  const sub = subItemProps(listProperties(tx, databaseId, MAX_PROPERTIES + 1));
  const links = sub && row?.props?.[sub.parent.id];
  const shown = sub && links ? cellEntries(tx, sub.parent, links, canReadAs(tx, actor.userId)).shown : [];
  // The place of a row is for who has a role on the database. Others have the parent that they are sent.
  const placed = !!getPageRole(tx, actor.userId, databaseId);
  const version = placed ? tx.get<{ version: number }>(sql`SELECT version FROM mobile_database_row_order_fields WHERE row_id = ${id}`)?.version : undefined;
  const parent = row ? { parentId: Array.isArray(links) ? (links[0] ?? null) : null, parentPropertyId: sub?.parent.id ?? null } : null;
  return {
    sub,
    ...revisions.exact(id, ["rowPosition", databaseId], row?.createdAt.getTime() ?? 0, {
      // A parent in the trash isn't on the device.
      position: {
        value: row ? { position: placed ? row.position : 0, ...parent, parentId: shown[0] ?? null } : null,
        basis: placed ? parent : parent && { ...parent, parentId: shown[0] ?? null },
        version,
      },
    }),
  };
}

function requireStructure({ tx, actor }: StateContext, databaseId: string) {
  return requireDatabase(tx, actor.userId, databaseId, "editor", { structure: true });
}

function requireMove({ tx, actor }: StateContext, { databaseId, id }: Scoped) {
  requireRowMaker(tx, actor.userId, databaseId);
  const { page } = requireRow(tx, actor.userId, databaseId, id, "editor");
  if (page.template) throw invalidCommand("A template has no manual row position.");
  return page;
}

type RevisionQuery = Extract<MobileCommandRevisionQuery, { kind: string }>;
export function databaseCommandRevision(ctx: StateContext, query: RevisionQuery) {
  if (query.kind === "view") {
    const owner = query.pageId && query.blockId ? { pageId: query.pageId, blockId: query.blockId } : undefined;
    const part = viewEditor(ctx.tx, ctx.actor.userId, query.databaseId, owner ?? null);
    const state = viewState(ctx, { ...query, owner }, part);
    if (!state.config) throw notFound();
    return state.snapshot();
  }
  if (query.kind === "rowPosition") {
    requireMove(ctx, query);
    return positionState(ctx, query).snapshot();
  }
  if (query.kind === "property") {
    requireStructure(ctx, query.databaseId);
    const state = propertyState(ctx, query);
    if (!state.property) throw notFound();
    return state.snapshot();
  }
  requireStructure(ctx, query.id);
  return (query.kind === "presentation" ? presentationState : orderState)(ctx, query.id).snapshot();
}

function currentCreation(ctx: StateContext, saved: CreateReceipt) {
  const { databaseId, targetId: id } = saved;
  const owner = saved.pageId && saved.blockId ? { pageId: saved.pageId, blockId: saved.blockId } : undefined;
  if (saved.kind === "view") {
    const part = viewEditor(ctx.tx, ctx.actor.userId, databaseId, owner ?? null);
    const state = viewState(ctx, { id, databaseId, owner }, part);
    if (state.config && state.identity === saved.identity) return state.snapshot();
  } else {
    requireStructure(ctx, databaseId);
    const state = propertyState(ctx, { id, databaseId });
    if (state.property && state.identity === saved.identity) {
      const current = state.snapshot();
      return Object.hasOwn(JSON.parse(saved.revisions), "order")
        ? { ...current, fields: { ...current.fields, ...orderState(ctx, databaseId).snapshot().fields } }
        : current;
    }
  }
  throw new HttpError(404, "target_deleted", "The created database item no longer exists.");
}

export function recoverDatabaseCreate(ctx: StateContext, commandId: string, hash: string) {
  const saved = readDatabaseCreate(ctx.tx, ctx.actor, commandId);
  if (!saved) return;
  if (saved.payloadHash !== hash) throw new HttpError(409, "id_reused", "This command ID was already used.");
  throw new CommandAlreadyCreated(currentCreation(ctx, saved), "You already created this database item.");
}

export function recoverDatabaseDependency(ctx: StateContext, commandId: string) {
  const saved = readDatabaseCreate(ctx.tx, ctx.actor, commandId);
  if (!saved) return;
  let current: MobileCommandTarget;
  try {
    current = currentCreation(ctx, saved);
  } catch (error) {
    if (error instanceof HttpError && error.statusCode < 500) return;
    throw error;
  }
  const { databaseId, targetId } = saved;
  const owner = saved.pageId && saved.blockId ? { pageId: saved.pageId, blockId: saved.blockId } : undefined;
  const scope = saved.kind === "view" ? viewScopeKey({ databaseId, owner, id: targetId }) : ["property", databaseId];
  const fields = Object.fromEntries(
    Object.entries(JSON.parse(saved.revisions) as Record<string, string>).map(([field, body]) => [
      field,
      {
        value: current.fields[field]?.value ?? null,
        revision: ctx.revisions.boundRevision(field === "order" ? databaseId : targetId, field === "order" ? ["propertyOrder"] : scope, field, body),
      },
    ]),
  );
  return { ...current, fields };
}

export function retypedCellBases(ctx: CommandContext, command: Extract<MobileCommand, { type: "row.setCells" }>) {
  const { id, databaseId, values } = command.payload;
  const base = { ...command.base };
  for (const [field, reference] of Object.entries(base)) {
    if (typeof reference === "string" || !field.startsWith("p:")) continue;
    const propertyId = field.slice(2);
    const target = ctx.dependency(reference.commandId)?.target;
    if (target?.id !== propertyId || !target.fields.cellType || !Object.hasOwn(values, propertyId)) continue;
    const state = propertyState(ctx, { id: propertyId, databaseId }).cellType;
    if (!state) throw invalidCommand("The retyped property no longer exists.");
    try {
      state.compare({ cellType: target.fields.cellType.revision }, ["cellType"]);
    } catch (error) {
      if (error instanceof CommandConflict) throw new CommandConflict(ctx.revisions.snapshot(ctx.tx, id, [field]));
      throw error;
    }
    base[field] = ctx.revisions.snapshot(ctx.tx, id, [field]).fields[field]!.revision;
  }
  return ctx.revisions.bases({ ...command, base }, ctx.dependency);
}

function checkRowWork(tx: DbLike, databaseId: string, includeTrash = false) {
  const extra = tx
    .select({ id: pages.id })
    .from(pages)
    .where(and(eq(pages.parentId, databaseId), eq(pages.kind, "row"), eq(pages.template, false), includeTrash ? undefined : isNull(pages.deletedAt)))
    .offset(MAX_ROWS)
    .limit(1)
    .get();
  if (extra) throw invalidCommand(`This edit supports up to ${MAX_ROWS} rows on a device.`);
}

type SentConfig = NonNullable<Extract<MobileDatabaseCommand, { type: "property.update" }>["payload"]["config"]>;
type UpdatedConfig = NonNullable<z.infer<typeof updatePropertyInput>["config"]>;
/** Options sent without a name are ones the device may not see the name of: they keep the one they have. */
function withStoredNames({ options, ...config }: SentConfig, stored: SelectOption[] = []): UpdatedConfig {
  if (!options) return config;
  return {
    ...config,
    options: options.map((option) => {
      if ("name" in option) return option;
      const known = stored.find(({ id }) => id === option.id);
      if (!known) throw invalidCommand();
      const { when: _, ...kept } = known;
      return { ...kept, ...option };
    }),
  };
}

/** Whether an option was given a category that this server doesn't know. One that is stored with it keeps it. */
const namesUnknownGroup = ({ id, group }: Pick<SelectOption, "id" | "group">, stored: SelectOption[] = []) =>
  !!group && !STATUS_GROUPS.includes(group) && stored.find((option) => option.id === id)?.group !== group;

function assertFree(tx: DbLike, table: typeof databaseViews | typeof databaseProperties, id: string) {
  if (tx.select({ id: table.id }).from(table).where(eq(table.id, id)).get()) throw invalidCommand("This ID is already in use.");
}

function noBase(base: MobileDatabaseCommand["base"]) {
  if (Object.keys(base).length) throw invalidCommand("A creation has no base fields.");
}

function viewCapacity(tx: DbLike, databaseId: string, owner?: ViewOwner) {
  if (
    tx
      .select({ id: databaseViews.id })
      .from(databaseViews)
      .where(viewScope(databaseId, owner))
      .offset(MAX_VIEWS - 1)
      .limit(1)
      .get()
  ) {
    throw invalidCommand("This placement has too many views.");
  }
}

function propertyCapacity(tx: DbLike, databaseId: string, added = 1) {
  const extra = tx
    .select({ id: databaseProperties.id })
    .from(databaseProperties)
    .where(eq(databaseProperties.databaseId, databaseId))
    .offset(MAX_PROPERTIES - added)
    .limit(1)
    .get();
  if (extra) throw invalidCommand("This database has too many properties.");
}

export const databaseHandlers: DatabaseHandlers = {
  "view.create": (ctx, { id, payload, base }) => {
    const { tx, actor } = ctx;
    const { databaseId, owner } = payload;
    const part = viewEditor(tx, actor.userId, databaseId, owner ?? null);
    noBase(base);
    assertFree(tx, databaseViews, payload.id);
    viewCapacity(tx, databaseId, owner);
    // createDatabaseView refuses a source view on a page the actor cannot read.
    createDatabaseView(tx, actor.userId, databaseId, payload.id, payload);
    recordDatabaseReceipt(ctx, id, databaseId, true, owner);
    const state = viewState(ctx, payload, part);
    const target = state.snapshot();
    recordDatabaseCreate(ctx, id, "view", databaseId, target, state.identity, owner);
    return target;
  },
  "view.update": (ctx, command) => {
    const { tx, actor, revisions, dependency } = ctx;
    const { id, databaseId, owner, name, type, position, config, unsetConfig } = command.payload;
    const part = viewEditor(tx, actor.userId, databaseId, owner ?? null);
    const unset = unsetConfig ?? [];
    const settings = [...Object.keys(config ?? {}), ...unset];
    const state = viewState(ctx, command.payload, part, settings);
    if (new Set(settings).size !== settings.length) throw invalidCommand("Each view setting can be changed once.");
    const fields = [
      ...Object.keys({ ...(name !== undefined && { name }), ...(type !== undefined && { type }), ...(position !== undefined && { position }) }),
      ...settings.map((setting) => `config:${setting}`),
    ];
    if (!fields.length) throw invalidCommand("Supply a view setting to edit.");
    state.compare(revisions.bases(command, dependency), fields);
    if (!state.config) throw notFound();
    const merged = settings.length ? { ...state.config, ...config } : undefined;
    for (const setting of unset) delete merged![setting];
    // The command holds only what was changed: together with what the view has, it can be too much.
    if (merged && namedRowCount(merged) > VIEW_FILTER_MAX_ROWS) throw invalidCommand(t("filter.viewRowsLimit", { max: VIEW_FILTER_MAX_ROWS }));
    updateDatabaseView(tx, actor.userId, databaseId, id, { name, type, position, config: merged });
    recordDatabaseReceipt(ctx, command.id, databaseId, true, owner);
    return viewState(ctx, command.payload, part).snapshot();
  },
  "view.delete": (ctx, command) => {
    const { tx, actor, revisions, dependency } = ctx;
    const { id, databaseId, owner } = command.payload;
    const part = viewEditor(tx, actor.userId, databaseId, owner ?? null);
    const state = viewState(ctx, command.payload, part);
    state.compare(revisions.bases(command, dependency), ["view"]);
    if (!state.config) throw notFound();
    deleteDatabaseView(tx, actor.userId, databaseId, id);
    recordDatabaseReceipt(ctx, command.id, databaseId, true, owner);
    return viewState(ctx, command.payload, part).snapshot();
  },
  "property.create": (ctx, command) => {
    const { tx, actor, revisions, dependency, request } = ctx;
    const { payload } = command;
    const { id, databaseId } = payload;
    requireStructure(ctx, databaseId);
    assertFree(tx, databaseProperties, id);
    const twin = payload.type === "relation" && payload.twoWay ? payload.config.databaseId : undefined;
    if (twin && twin !== databaseId) {
      requireStructure(ctx, twin);
      propertyCapacity(tx, twin);
    }
    propertyCapacity(tx, databaseId, twin === databaseId ? 2 : 1);
    const needsOrder = Object.keys(command.base).length > 0;
    if (needsOrder) orderState(ctx, databaseId).compare(revisions.bases(command, dependency, true), ["order"]);
    if (payload.type === "unique_id") checkRowWork(tx, databaseId, true);
    createDatabaseProperty(tx, actor.userId, databaseId, id, payload, (plugin, type) => request?.server.plugins.propertyType(plugin, type));
    recordDatabaseReceipt(ctx, command.id, databaseId, false);
    const state = propertyState(ctx, payload);
    const target = state.snapshot();
    if (needsOrder) Object.assign(target.fields, orderState(ctx, databaseId).snapshot().fields);
    recordDatabaseCreate(ctx, command.id, "property", databaseId, target, state.identity);
    return target;
  },
  "property.update": (ctx, command) => {
    const { tx, actor, revisions, dependency } = ctx;
    const { id, databaseId, name, type } = command.payload;
    requireStructure(ctx, databaseId);
    const state = propertyState(ctx, command.payload);
    const config = command.payload.config && withStoredNames(command.payload.config, state.property?.config.options);
    if (!name && !type && !config) throw invalidCommand("Supply a property setting to edit.");
    const base = revisions.bases(command, dependency);
    // Compare the definition first so a removed or retyped column returns a conflict
    // even if its current type would require a different set of bases.
    state.compare({ property: base.property! }, ["property"]);
    if (config?.options?.some((option) => namesUnknownGroup(option, state.property?.config.options))) throw invalidCommand();
    // Only what can empty or convert cells needs the cells the person saw: another type, or an option that is taken away.
    const kept = config?.options && new Set(config.options.map((option) => option.id));
    const removes = !!kept && !!state.property && hasOptions(state.property.type) && !!state.property.config.options?.some(({ id }) => !kept.has(id));
    const destructive = (!!type && type !== state.property?.type) || removes;
    state.compare(base, destructive ? ["property", "cells"] : ["property"]);
    if (destructive || kept || type === "unique_id") checkRowWork(tx, databaseId, type === "unique_id");
    if (config?.button) {
      const current = state.property;
      const parsed = buttonConfigSchema.parse(config.button);
      if (current?.type === "button" && (!type || type === "button") && isDeepStrictEqual(config, mergeButtonForm(current.config, parsed.form))) {
        // The signed base and the raw merge allow only existing opaque JSON
        // inside a form edit. Keep the original JSON values and key order.
        if (name && name !== current.name) updateDatabaseProperty(tx, actor.userId, databaseId, id, { name });
        writePropertyDefinition(tx, id, { config });
      } else {
        const known = propertyConfigSchema.safeParse(config);
        if (!known.success) throw invalidCommand(t("error.buttonSettingsInvalid"));
        const stored = current?.config;
        if (stored?.button) {
          const storedKnown = preservingButtonUpdateInput.shape.config.safeParse(stored);
          if (!storedKnown.success) throw invalidCommand(t("error.buttonSettingsInvalid"));
          if (dropsStoredKeys(stored, storedKnown.data)) throw invalidCommand(t("error.buttonSettingsNewer"));
        }
        updateDatabaseProperty(tx, actor.userId, databaseId, id, { name, type, config: known.data });
      }
    } else {
      // The base revision covers the options as they are sent: these are the ones the device had.
      updateDatabaseProperty(tx, actor.userId, databaseId, id, { name, type, config }, state.property?.config.options);
    }
    recordDatabaseReceipt(ctx, command.id, databaseId, false);
    const updated = propertyState(ctx, command.payload);
    const target = updated.snapshot();
    if (state.property?.type !== updated.property?.type) Object.assign(target.fields, updated.cellType?.snapshot().fields);
    return target;
  },
  "property.setMeaning": (ctx, command) => {
    const { tx, actor, revisions, dependency } = ctx;
    const { id, databaseId, ...change } = command.payload;
    requireStructure(ctx, databaseId);
    const state = propertyState(ctx, command.payload);
    // Cutting cells down to one entry needs the cells the person saw. Without it, rows with several refuse the command.
    state.compare(revisions.bases(command, dependency), change.keep ? ["property", "cells"] : ["property"]);
    if (!state.property) throw notFound();
    if (change.single || change.numberBy !== undefined) checkRowWork(tx, databaseId, true);
    setPropertyMeaning(tx, actor.userId, databaseId, id, change);
    recordDatabaseReceipt(ctx, command.id, databaseId, false);
    return propertyState(ctx, command.payload).snapshot();
  },
  "property.delete": (ctx, command) => {
    const { tx, actor, revisions, dependency } = ctx;
    const { id, databaseId } = command.payload;
    requireStructure(ctx, databaseId);
    const state = propertyState(ctx, command.payload);
    state.compare(revisions.bases(command, dependency), ["property", "cells"]);
    if (!state.property) throw notFound();
    checkRowWork(tx, databaseId);
    deleteDatabaseProperty(tx, actor.userId, databaseId, id);
    recordDatabaseReceipt(ctx, command.id, databaseId, false);
    return propertyState(ctx, command.payload).snapshot();
  },
  "properties.reorder": (ctx, command) => {
    const { tx, revisions, dependency } = ctx;
    const { id, propertyIds } = command.payload;
    requireStructure(ctx, id);
    const state = orderState(ctx, id);
    state.compare(revisions.bases(command, dependency, true), ["order"]);
    const positions = new Map(state.properties.map((p) => [p.id, p.position]));
    if (positions.size !== propertyIds.length || new Set(propertyIds).size !== positions.size || propertyIds.some((id) => !positions.has(id))) {
      throw invalidCommand("Supply every property in the database exactly once.");
    }
    // The browser saves each position via PATCH. Apply those same writes as one command.
    propertyIds.forEach((propertyId, position) => {
      if (positions.get(propertyId) !== position) writePropertyDefinition(tx, propertyId, { position });
    });
    recordDatabaseReceipt(ctx, command.id, id, false);
    return orderState(ctx, id).snapshot();
  },
  "properties.setTaskColumns": (ctx, command) => {
    const { tx, actor } = ctx;
    const { id, expected, ...columns } = command.payload;
    requireStructure(ctx, id);
    if (Object.keys(command.base).length) throw invalidCommand("The columns of a task list have no base fields.");
    const { properties, declared, snapshot } = taskListState(ctx, id);
    // Someone else chose other columns meanwhile. Where they chose these, there is nothing to ask.
    if (!isDeepStrictEqual(declared, expected) && !isDeepStrictEqual(declared, columns)) throw new CommandConflict(snapshot());
    const chosen = Object.values(columns).filter((column) => column !== null);
    if (chosen.some((column) => !properties.some((property) => property.id === column))) {
      throw new HttpError(404, "target_deleted", "A column of the task list no longer exists.");
    }
    setTaskColumns(tx, actor.userId, id, columns);
    recordDatabaseReceipt(ctx, command.id, id, false);
    return taskListState(ctx, id).snapshot();
  },
  "presentation.update": (ctx, command) => {
    const { tx, actor, revisions, dependency } = ctx;
    const { databaseId: id } = command.payload;
    requireStructure(ctx, id);
    const { success, data: document } = presentationInput.shape.document.safeParse(command.payload.document);
    if (!success) throw invalidCommand();
    const state = presentationState(ctx, id);
    state.compare(revisions.bases({ ...command, payload: { id } }, dependency), ["presentation"]);
    savePresentation(tx, actor.userId, id, { baseVersion: state.version, document });
    recordDatabaseReceipt(ctx, command.id, id, false);
    return presentationState(ctx, id).snapshot();
  },
  "row.move": (ctx, command) => {
    const { tx, actor, revisions, dependency } = ctx;
    const { id, databaseId, after, parentId } = command.payload;
    const row = requireMove(ctx, command.payload);
    if (after === undefined && parentId === undefined) throw invalidCommand("Supply a row order or parent.");
    const state = positionState(ctx, command.payload);
    const { anchor, ...sourceBase } = command.base;
    state.compare(revisions.bases({ ...command, base: sourceBase }, dependency), ["position"]);
    const inPart = makesRowsInPart(tx, actor.userId, databaseId);
    // Nobody with a part is told how many rows there are: as in the browser, which has no limit.
    if (!inPart) checkRowWork(tx, databaseId);
    if (parentId !== undefined) {
      if (!state.sub) throw invalidCommand("Enable sub-items before setting a parent.");
      assertUnlocked(row);
      if (parentId !== null) requireRow(tx, actor.userId, databaseId, parentId, "viewer");
      const edit = prepareRowEdit(tx, actor.userId, databaseId, id, { values: { [state.sub.parent.id]: parentId === null ? [] : [parentId] } }, true);
      const before = rowSnapshot(tx, databaseId, id);
      writeRowEdit(tx, actor.userId, databaseId, id, edit);
      const afterEdit = rowSnapshot(tx, databaseId, id);
      if (before && afterEdit) enqueueRowEffect(tx, actor, command.id, { databaseId, rowId: id, before, after: afterEdit });
    }
    if (typeof after === "string") {
      const anchorRow = getRowPage(tx, databaseId, after);
      if (anchorRow || anchor === undefined || inPart) requireRow(tx, actor.userId, databaseId, after, "viewer");
      const anchorBase = revisions.bases({ ...command, payload: { id: after }, base: anchor === undefined ? {} : { position: anchor } }, dependency);
      positionState(ctx, { id: after, databaseId }).compare(anchorBase, ["position"]);
    } else if (anchor !== undefined) throw invalidCommand("An anchor revision requires an anchor row.");
    const place = after === undefined || !inPart ? after !== undefined && { after } : checkPlace(tx, actor.userId, databaseId, id, { after });
    if (place) placeRow(tx, databaseId, id, place);
    recordDatabaseReceipt(ctx, command.id, databaseId, false);
    return positionState(ctx, command.payload).snapshot();
  },
};
