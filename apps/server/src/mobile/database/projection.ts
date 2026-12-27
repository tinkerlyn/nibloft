import {
  atLeast,
  currentLocale,
  evaluateDatabaseRows,
  FormulaError,
  formulaReferences,
  mobileDatabaseInputs,
  PEOPLE_TYPES,
  parseFormula,
  type CellValue,
  type DatabaseProperty,
  type DatabaseRow,
  type EvaluationRow,
  type MobileDatabaseFrame,
  type ViewOwner,
} from "@nibloft/shared";
import { and, inArray, sql } from "drizzle-orm";
import type { AnySQLiteColumn } from "drizzle-orm/sqlite-core";
import {
  canReadAs,
  collectPeople,
  enrichRows,
  listProperties,
  listRowPages,
  listViews,
  liveRowOf,
  toRow,
  type RecomputeDatabaseClock,
} from "../../databases.js";
import { computedCells, stampOf } from "../../formula-turns.js";
import type { DbLike } from "../../db/index.js";
import { pages } from "../../db/schema.js";
import { notFound } from "../../http.js";
import { presentationFor, readsWhole } from "../../presentations.js";
import { requirePageRole } from "../../permissions.js";
import { requireDatabase, requireRow } from "../../row-creation.js";
import { clockProperties } from "./formula-clock.js";
import { MAX_BYTES, MAX_DATABASES, MAX_PROPERTIES, MAX_RELATION_VALUES, MAX_ROWS, MAX_VIEWS, tooLarge } from "./limits.js";

export interface DatabaseSelection {
  databaseId: string;
  rowId?: string;
  owner?: ViewOwner;
}

export function selectionAccess(db: DbLike, userId: string, selection: DatabaseSelection) {
  const { databaseId, rowId, owner } = selection;
  if (rowId) return { role: requireRow(db, userId, databaseId, rowId, "viewer").role };
  const { page, role } = requireDatabase(db, userId, databaseId, "viewer");
  const host = owner && requirePageRole(db, userId, owner.pageId, "viewer");
  return {
    role,
    database: { title: page.title, icon: page.icon, locked: page.locked },
    canEditViews: host && (atLeast(role, "editor") || atLeast(host.role, "editor")) && !host.page.locked,
  };
}

/** What a copy holds of the presentation document. A copy of one row may be that of somebody who can't read the database. */
export const selectionPresentation = (db: DbLike, userId: string, { databaseId, rowId }: DatabaseSelection) =>
  presentationFor(db, userId, databaseId, !rowId || readsWhole(db, userId, databaseId));

interface Target {
  properties: DatabaseProperty[];
  rows: Map<string, DatabaseRow>;
  required: Map<string, Set<string>>;
  schema: Set<string>;
}

function requireField(target: Target, rowId: string, propertyId: string) {
  let fields = target.required.get(rowId);
  if (!fields) target.required.set(rowId, (fields = new Set()));
  fields.add(propertyId);
}

function relatedInputs(target: Target, visible: (id: string, databaseId: string | undefined) => boolean) {
  const fields = new Map(target.properties.map((p) => [p.id, p]));
  const names = new Map(target.properties.map((p) => [p.name, p.id]));
  const formulaInputs = new Map<string, string[]>();

  function inputs(property: DatabaseProperty): string[] {
    const cached = formulaInputs.get(property.id);
    if (cached) return cached;
    let dependencies: string[] = [];
    if (property.config.expression?.trim()) {
      try {
        dependencies = formulaReferences(parseFormula(property.config.expression)).flatMap((name) => names.get(name) ?? []);
      } catch (error) {
        if (!(error instanceof FormulaError)) throw error;
      }
    }
    formulaInputs.set(property.id, dependencies);
    return dependencies;
  }

  return (row: DatabaseRow, needed: Set<string>): { raw: EvaluationRow; visited: Set<string> } => {
    const values: Record<string, CellValue> = {};
    const cellAccess: Record<string, "unavailable"> = {};
    const visited = new Set<string>();
    function visit(id: string) {
      if (visited.has(id)) return;
      visited.add(id);
      const property = fields.get(id);
      if (!property) return;
      target.schema.add(id);
      if (property.type === "formula") {
        for (const dependency of inputs(property)) visit(dependency);
        return;
      }
      const value = row.values[id] ?? null;
      if (property.type === "relation" && (value as string[] | null)?.some((id) => !visible(id, property.config.databaseId))) cellAccess[id] = "unavailable";
      else values[id] = value;
    }
    for (const id of needed) visit(id);
    return { raw: { id: row.id, title: row.title, values, cellAccess }, visited };
  };
}

interface ProjectionSlice {
  after: ReadonlyMap<string, string | null>;
  relatedSchemas: Record<string, string[]>;
}

function usesPlugin(properties: DatabaseProperty[]) {
  return properties.some(({ type, config }) => {
    if (type !== "formula" || !config.expression?.trim()) return false;
    let plugin = false;
    try {
      parseFormula(config.expression, (name) => {
        // The parser also consults the registry before handling prop() syntax.
        if (name.toLowerCase() !== "prop") plugin = true;
        return undefined;
      });
    } catch (error) {
      if (!(error instanceof FormulaError)) throw error;
    }
    return plugin;
  });
}

export interface FrameDetails {
  // For a related row, the full set of fields the source requested.
  shape?: string;
  // Only links already authorized and published by this selection.
  links?: string[];
  references?: number;
  after?: string | null;
}

export function projectDatabase(
  db: DbLike,
  userId: string,
  selection: DatabaseSelection,
  access: ReturnType<typeof selectionAccess>,
  evaluatedAt: number,
  digestAt = evaluatedAt,
  slice?: ProjectionSlice,
) {
  const { databaseId, rowId, owner } = selection;
  const locale = currentLocale();
  const timeZone = new Intl.DateTimeFormat().resolvedOptions().timeZone;
  let inputBytes = 0;
  function readRows(id: string, limit: number, ids?: string[], includeTemplates = false) {
    // IN can make SQLite scan an entire parent even for just a few IDs.
    // Drive the sparse read from the IDs so both queries seek by page ID.
    const seek = slice && ids && sql`(SELECT value AS chosen_id FROM json_each(${JSON.stringify(ids)})) CROSS JOIN ${pages}`;
    const where = and(liveRowOf(id, includeTemplates), seek ? sql`${pages.id} = chosen_id` : ids && inArray(pages.id, ids));
    const sampled = db
      .select({
        bytes:
          sql<number>`coalesce(length(CAST(${pages.props} AS BLOB)), 0) + length(CAST(${pages.title} AS BLOB)) + coalesce(length(CAST(${pages.cover} AS BLOB)), 0)`.as(
            "bytes",
          ),
      })
      .from(seek || pages)
      .where(where)
      .limit(limit)
      .as("sampled");
    const { count, bytes } = db
      .select({ count: sql<number>`count(*)`, bytes: sql<number>`coalesce(sum(${sampled.bytes}), 0)` })
      .from(sampled)
      .get()!;
    inputBytes += bytes;
    if (count === limit || inputBytes > MAX_BYTES) tooLarge();
    if (!seek) return listRowPages(db, id, { limit, ids, includeTemplates });
    const field = <Column extends AnySQLiteColumn>(column: Column) => sql`${column}`.mapWith(column);
    return db
      .select({
        id: field(pages.id),
        pageType: field(pages.pageType),
        title: field(pages.title),
        icon: field(pages.icon),
        props: field(pages.props),
        cover: field(pages.cover),
        coverPosition: field(pages.coverPosition),
        createdAt: field(pages.createdAt),
        updatedAt: field(pages.updatedAt),
        createdBy: field(pages.createdBy),
        updatedBy: field(pages.updatedBy),
        position: field(pages.position),
      })
      .from(seek)
      .where(where)
      .limit(limit)
      .all()
      .sort((a, b) => a.position - b.position || +a.createdAt - +b.createdAt);
  }
  const properties = listProperties(db, databaseId, MAX_PROPERTIES + 1);
  if (properties.length > MAX_PROPERTIES) tooLarge();
  const relations = properties.filter((p) => p.type === "relation" && p.config.databaseId);
  const dependencies = [...new Set(relations.map((p) => p.config.databaseId!))];
  if (dependencies.length > MAX_DATABASES) tooLarge();

  const ids = slice && [...slice.after.keys()];
  const records = ids?.length === 0 ? [] : readRows(databaseId, rowId ? 2 : MAX_ROWS + 1, rowId ? [rowId] : ids, !!rowId);
  const tiedOrder = records.some((row, i) => i > 0 && row.position === records[i - 1]!.position && +row.createdAt === +records[i - 1]!.createdAt);
  if (rowId && !records.length) throw notFound();
  const rows = records.map((r) => toRow(r, properties));
  let relationValues = 0;
  let peopleRefs = 0;
  function peopleFor(properties: DatabaseProperty[], rows: DatabaseRow[]) {
    for (const property of properties) {
      if (!PEOPLE_TYPES.includes(property.type)) continue;
      for (const row of rows) peopleRefs += (row.values[property.id] as string[] | null)?.length ?? 0;
      if (peopleRefs > MAX_RELATION_VALUES) tooLarge();
    }
    return collectPeople(db, properties, rows);
  }
  const sourceDetails = new Map<string, FrameDetails>();
  for (const row of rows) {
    const references = relations.reduce((count, p) => count + ((row.values[p.id] as string[] | null)?.length ?? 0), 0);
    relationValues += references;
    if (relationValues > MAX_RELATION_VALUES) tooLarge();
    sourceDetails.set(row.id, references ? { references } : {});
  }

  const canRead = canReadAs(db, userId);
  const permissions = new Map(dependencies.map((id) => [id, canRead(id)]));
  const names = new Map(Object.entries(peopleFor(properties, rows)));
  const targets = new Map<string, Target>();
  let recomputeClock: RecomputeDatabaseClock | undefined;
  let relatedCount = 0;
  let relatedOrderTied = false;
  let nestedRelation = false;
  let peopleProperties = properties.some((p) => PEOPLE_TYPES.includes(p.type));
  let plugin = usesPlugin(properties);
  const relatedDetails = new Map<string, FrameDetails>();
  const relatedSchemas: Record<string, string[]> = Object.create(null);
  const result = enrichRows(
    db,
    properties,
    rows,
    // Related databases' relations are read too: recorded, so that a change of access to them is noticed.
    (id) => {
      if (!permissions.has(id)) permissions.set(id, canRead(id));
      return permissions.get(id)!;
    },
    {
      now: () => evaluatedAt,
      relatedEvaluation: {
        load: (id, ids) => {
          const properties = listProperties(db, id, MAX_PROPERTIES + 1);
          if (properties.length > MAX_PROPERTIES) tooLarge();
          const records = ids.length ? readRows(id, MAX_ROWS - relatedCount + 1, ids) : [];
          relatedCount += records.length;
          relatedOrderTied ||= records.some((row, i) => i > 0 && row.position === records[i - 1]!.position && +row.createdAt === +records[i - 1]!.createdAt);
          peopleProperties ||= properties.some((p) => PEOPLE_TYPES.includes(p.type));
          plugin ||= usesPlugin(properties);
          const rows = records.map((record) => toRow(record, properties));
          for (const [id, name] of Object.entries(peopleFor(properties, rows))) names.set(id, name);
          targets.set(id, { properties, rows: new Map(rows.map((row) => [row.id, row])), required: new Map(), schema: new Set() });
          return { properties, rows };
        },
        personName: (id) => names.get(id) ?? "",
        readProperty: (id, rowId, p) => requireField(targets.get(id)!, rowId, p.id),
        ...(digestAt !== evaluatedAt
          ? {
              captureClock: (run: RecomputeDatabaseClock) => {
                recomputeClock = run;
              },
            }
          : {}),
      },
    },
  );
  const relatedClocks = new Map([...targets].map(([id, target]) => [id, clockProperties(target.properties)]));
  const relatedClockNames = new Map<string, Set<string>>();
  const clockRollups = new Set<string>();
  for (const [id, target] of targets) {
    relatedClockNames.set(id, new Set(target.properties.filter((p) => relatedClocks.get(id)!.has(p.id)).map((p) => p.name)));
  }
  for (const [id, property] of Object.entries(result.rollupTargets)) {
    if (!property) continue;
    const rollup = properties.find((p) => p.id === id)!;
    const relation = relations.find((p) => p.id === rollup.config.relationPropertyId)!;
    const target = targets.get(relation.config.databaseId!)!;
    target.schema.add(property.id);
    if (!rollup.config.rollupFunction) continue;
    if (relatedClocks.get(relation.config.databaseId!)?.has(property.id)) clockRollups.add(id);
    for (const row of rows) for (const rowId of (row.values[relation.id] as string[] | null) ?? []) requireField(target, rowId, property.id);
  }

  const collected: MobileDatabaseFrame[] = [];
  let views = rowId ? [] : listViews(db, databaseId, owner, MAX_VIEWS + 1);
  const inherited = !!owner && views.length === 0;
  if (inherited) views = listViews(db, databaseId, null, 1);
  if (views.length > MAX_VIEWS) tooLarge();
  collected.push({
    type: "schema",
    databaseId,
    properties,
    role: access.role,
    ...(access.database ? { database: access.database } : {}),
    ...(owner ? { linked: { ...owner, canEditViews: !!access.canEditViews, inherited } } : {}),
  });
  for (const view of views) collected.push({ type: "view", view });
  // A slice only sends rows: a change of the document has the whole copy compared.
  if (!slice) collected.push({ type: "presentation", databaseId, ...selectionPresentation(db, userId, selection) });

  const publishedPeople = new Map(Object.entries(collectPeople(db, properties, rows, result.rollupTargets)));
  for (const [id, target] of targets) {
    const rawRows: DatabaseRow[] = [];
    const disposable = relatedInputs(target, (rowId, databaseId) => result.related[rowId]?.databaseId === databaseId && !!databaseId);
    for (const [rowId, row] of target.rows) {
      const label = result.related[rowId];
      if (!label || label.databaseId !== id) continue;
      const { raw, visited } = disposable(row, target.required.get(rowId) ?? new Set());
      relatedDetails.set(rowId, { shape: JSON.stringify([...visited].sort()) });
      collected.push({ type: "relatedRow", databaseId: id, label, raw });
      rawRows.push({ ...row, values: { ...raw.values } });
    }
    const selected = target.properties.filter((p) => target.schema.has(p.id)).map((p) => (p.type === "relation" ? { ...p, config: {} } : p));
    nestedRelation ||= selected.some((p) => p.type === "relation");
    if (rawRows.length || selected.length) relatedSchemas[id] = selected.map((p) => p.id);
    // Keep the entire previously published schema in the local evaluator. A
    // slice's readers can use only a subset of its columns.
    const fields = slice && Object.hasOwn(slice.relatedSchemas, id) ? new Set(slice.relatedSchemas[id]) : undefined;
    if (fields || rawRows.length || selected.length) {
      const schema = fields ? target.properties.filter((p) => fields.has(p.id)) : selected;
      collected.push({ type: "relatedSchema", databaseId: id, properties: schema });
    }
    for (const [id, name] of Object.entries(collectPeople(db, selected, rawRows))) publishedPeople.set(id, name);
  }
  for (const [id, name] of publishedPeople) collected.push({ type: "person", id, name });

  const derived = properties.filter((p) => p.type === "formula" || p.type === "rollup");
  const clock = clockProperties(properties, clockRollups, relatedClockNames);
  const anchored = clock.size ? recomputeClock?.(digestAt, clock, relatedClocks) : undefined;
  const digestValues = new Map<string, Extract<MobileDatabaseFrame, { type: "row" }>["computed"]>();
  const rawRows = rows.map((row) => {
    const values = { ...row.values };
    for (const p of derived) delete values[p.id];
    return { ...row, values };
  });
  // As the device will compute them, from what is sent to it.
  const inputs = mobileDatabaseInputs(collected);
  const labels = new Map(collected.flatMap((frame) => (frame.type === "relatedRow" ? [[frame.raw.id, frame.label]] : [])));
  const sent = new Map(
    collected.flatMap((frame) => {
      if (frame.type !== "relatedRow") return [];
      const further = targets.get(frame.databaseId)!.properties.flatMap((p) => (p.type === "relation" ? ((frame.raw.values[p.id] as string[] | null) ?? []) : []));
      return [[frame.raw.id, stampOf([frame.label, frame.raw, further.map((id) => labels.get(id)?.title)])]];
    }),
  );
  const surroundings = () =>
    stampOf([locale, timeZone, evaluatedAt, properties, Object.entries(relatedSchemas), collected.filter((frame) => frame.type === "person" || frame.type === "relatedSchema")]);
  const { cells } = computedCells("device", databaseId, surroundings, (row) =>
    stampOf([row, relations.map((p) => ((row.values[p.id] as string[] | null) ?? []).map((id) => sent.get(id) ?? ""))]),
  );
  const local = evaluateDatabaseRows({
    ...inputs,
    cells,
    relatedCells: (id) => computedCells("device", `linked ${id}`, surroundings, stampOf).cells,
    databaseId,
    properties,
    rows: rawRows,
    now: () => evaluatedAt,
    locale,
    timeZone,
    functions: () => undefined,
  });
  for (const [order, row] of rawRows.entries()) {
    const cached = rows[order]!.values;
    const evaluated = local.rows.get(row.id);
    const computed: Extract<MobileDatabaseFrame, { type: "row" }>["computed"] = {};
    for (const p of properties) if (p.type === "relation") computed[p.id] = { value: cached[p.id] ?? null };
    for (const p of derived) {
      const value = cached[p.id] ?? null;
      const problem = evaluated?.incomplete?.[p.id]?.kind;
      const partial =
        problem === "unknown-function"
          ? "plugin-function"
          : problem === "unavailable"
            ? "unavailable"
            : JSON.stringify(value) !== JSON.stringify(evaluated?.values[p.id] ?? null)
              ? "different-result"
              : undefined;
      computed[p.id] = { value, ...(clock.has(p.id) ? { clock: true } : {}), ...(partial ? { partial } : {}) };
    }
    const normalized = anchored?.[order]?.values;
    if (normalized) {
      const values = { ...computed };
      for (const id of clock) values[id] = { ...computed[id]!, value: normalized[id] ?? null };
      digestValues.set(row.id, values);
    }
    const after = slice ? slice.after.get(row.id)! : (rawRows[order - 1]?.id ?? null);
    const details = sourceDetails.get(row.id)!;
    details.after = after;
    const links = new Set(
      relations.flatMap((p) => ((cached[p.id] as string[] | null) ?? []).map((id) => JSON.stringify(["relatedRow", p.config.databaseId, id]))),
    );
    if (links.size) details.links = [...links].sort();
    collected.push({ type: "row", after, row, computed });
  }
  return {
    frames: collected,
    permissions,
    locale,
    timeZone,
    evaluatedAt,
    digestValues,
    inputBytes,
    relationValues,
    relatedSchemas,
    sourceDetails,
    relatedDetails,
    tiedOrder,
    bounded: !peopleProperties && !nestedRelation && !plugin && !clock.size && !relatedOrderTied,
  };
}
