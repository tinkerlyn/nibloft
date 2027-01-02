import { createHash } from "node:crypto";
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
  type DatabaseViewInfo,
  type EvaluationRow,
  type MobileDatabaseFrame,
  type PageRole,
  type ViewOwner,
} from "@nibloft/shared";
import { conditionsOf } from "@nibloft/shared/narrow-database";
import type { PresentationState, ShowWhen } from "@nibloft/shared/presentation";
import { sql } from "drizzle-orm";
import {
  canReadAs,
  type CanRead,
  collectPeople,
  enrichRows,
  keepReadableRelations,
  listProperties,
  listRowPages,
  listViews,
  liveRowOf,
  liveRowsNamed,
  namedInFilters,
  optionConditions,
  namesOf,
  personIdsIn,
  readableColumns,
  readableGroups,
  toRow,
  withoutFormula,
  type RecomputeDatabaseClock,
} from "../../databases.js";
import { mayEditViews } from "../../database-mutations.js";
import { openedDatabase, readPart, viewsOfPart, type ReadPart } from "../../database-part.js";
import { computedCells, stampOf } from "../../formula-turns.js";
import type { DbLike } from "../../db/index.js";
import { pages } from "../../db/schema.js";
import { notFound } from "../../http.js";
import { addKeys, formerKeys, onlyKeys } from "../../item-keys.js";
import { keysFor, knownTo, namedTargets, narrowedToRow, withoutFormulas } from "../../narrowing.js";
import { pageFileStamps } from "../../page-files.js";
import { requirePageRole, type PartAccess } from "../../permissions.js";
import { opensPart, presentationFor, readsWhole } from "../../presentations.js";
import { cellLimits, rowRightsOf, type RowRights } from "../../row-rights.js";
import { requireRow } from "../../row-creation.js";
import { clockProperties } from "./formula-clock.js";
import { MAX_BYTES, MAX_DATABASES, MAX_FORMER_PROJECTS, MAX_PROPERTIES, MAX_RELATION_VALUES, MAX_ROWS, MAX_VIEWS, tooLarge } from "./limits.js";

export interface DatabaseSelection {
  databaseId: string;
  rowId?: string;
  owner?: ViewOwner;
}

export interface SelectionAccess {
  role: PageRole;
  database?: { title: string; icon: string | null; locked: boolean };
  canEditViews?: boolean;
  /** Of somebody who has only some projects of the database: the copy is made from their rows. */
  part?: PartAccess;
  /** Of somebody who reads the whole database, or the one row of this copy, and is no editor of the database. */
  rights?: RowRights;
}

export function selectionAccess(db: DbLike, userId: string, selection: DatabaseSelection): SelectionAccess {
  const { databaseId, rowId, owner } = selection;
  if (rowId) {
    const { role } = requireRow(db, userId, databaseId, rowId, "viewer");
    return { role, rights: rowRightsOf(db, userId, databaseId, null, { role }) };
  }
  const opened = openedDatabase(db, userId, databaseId);
  const host = owner && requirePageRole(db, userId, owner.pageId, "viewer");
  const { title, icon, locked } = opened.page;
  const database = { title, icon, locked };
  if (opened.kind === "part") return { role: "viewer", database, canEditViews: owner && mayEditViews(db, userId, databaseId, owner), part: opened };
  const { role } = opened;
  return {
    role,
    database,
    canEditViews: host && (atLeast(role, "editor") || atLeast(host.role, "editor")) && !host.page.locked,
    rights: rowRightsOf(db, userId, databaseId, opened),
  };
}

/**
 * What a copy holds of the columns and the presentation document. A copy of one row may be that of somebody who can't read
 * the database, and gets the part of them that row needs.
 */
export function selectionLayout(
  db: DbLike,
  userId: string,
  { databaseId, rowId }: DatabaseSelection,
  role: PageRole,
  properties = listProperties(db, databaseId),
  canRead = canReadAs(db, userId),
): { part: boolean; properties: DatabaseProperty[]; presentation: PresentationState } {
  const opens = opensPart(db, userId);
  if (!rowId || readsWhole(db, userId, databaseId))
    return {
      part: false,
      properties: readableColumns(db, databaseId, properties, canRead),
      presentation: presentationFor(db, userId, databaseId, null, undefined, opens),
    };
  const narrowed = narrowedToRow(db, userId, databaseId, rowId, role, { properties, canRead, opens });
  // As in the copy of their part of the database.
  const columns = canRead.part(databaseId) ? withoutFormulas(narrowed.properties) : narrowed.properties;
  return { part: true, properties: columns, presentation: { version: null, document: narrowed.document } };
}

interface Target {
  properties: DatabaseProperty[];
  rows: Map<string, DatabaseRow>;
  required: Map<string, Set<string>>;
  schema: Set<string>;
}

function requireField({ required }: Pick<Target, "required">, rowId: string, propertyId: string) {
  let fields = required.get(rowId);
  if (!fields) required.set(rowId, (fields = new Set()));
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

  return (row: DatabaseRow, needed: Set<string>): { raw: EvaluationRow & { values: Record<string, CellValue> }; visited: Set<string> } => {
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
    // In the order of the columns, whichever row asked first.
    const ordered = Object.fromEntries(target.properties.flatMap(({ id }) => (Object.hasOwn(values, id) ? [[id, values[id]!]] : [])));
    return { raw: { id: row.id, title: row.title, values: ordered, ...(row.keys && { keys: row.keys }), cellAccess }, visited };
  };
}

/** The names of the people that conditions name, of those this person knows. */
function conditionPeople(db: DbLike, userId: string, properties: DatabaseProperty[], conditions: readonly ShowWhen[]): Record<string, string> {
  const columns = properties.filter((p) => p.type === "person");
  const ids = conditions.flatMap((when) => (columns.some((p) => p.id === when.propertyId) ? when.isAnyOf : []));
  if (!ids.length) return {};
  const known = knownTo(db, userId);
  return namesOf(db, known ? ids.filter((id) => known.has(id)) : ids);
}

interface ProjectionSlice {
  after: ReadonlyMap<string, string | null>;
  relatedSchemas: Record<string, string[]>;
  /** The fields that the copy has of these related rows: other rows than those of the slice may have requested them. */
  published: (databaseId: string, ids: string[]) => ReadonlyMap<string, readonly string[]>;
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

/** What somebody may do in their part of a database, beside the role that each row has. */
function rightsInPart(db: DbLike, { userId, databaseId, scope, rows, access: { createIn, roleOf } }: ReadPart, properties: DatabaseProperty[]) {
  return {
    createIn: [...createIn],
    ...(createIn.size && scope && { accessPropertyId: scope }),
    ...(rows.some(({ id }) => atLeast(roleOf(id), "editor")) && cellLimits(db, userId, databaseId, properties)),
  };
}

/** The same of somebody who reads the whole database, or has one row of it. Nothing where they may write none of it. */
function rightsBeside(db: DbLike, userId: string, databaseId: string, { createIn, accessPropertyId, more }: RowRights, properties: DatabaseProperty[]) {
  const limits = !more || [...more.values()].some((role) => atLeast(role, "editor")) ? cellLimits(db, userId, databaseId, properties) : {};
  return createIn.length || limits.limits ? { rights: { createIn, ...(accessPropertyId && { accessPropertyId }), ...limits } } : {};
}

const shapeOf = (fields: Iterable<string>) => JSON.stringify([...fields].sort());

/** The length of what `needs` has for each link. */
export const NEEDS_LENGTH = 8;
const needsOf = (fields: Set<string> | undefined) =>
  fields ? createHash("sha256").update(shapeOf(fields)).digest("base64url").slice(0, NEEDS_LENGTH) : "-".repeat(NEEDS_LENGTH);

export interface FrameDetails {
  // For a related row, the full set of fields the source requested.
  shape?: string;
  // For a row whose formulas read fields of related ones: which, as a digest for each of `links`, in their order. While that
  // of a link is the same for the rows that change, so is what all rows together requested of the row it leads to. What
  // roll-ups request follows from the columns and the links alone, unless two relations lead to one database: then it is here too.
  needs?: string;
  // Only links already authorized and published by this selection.
  links?: string[];
  references?: number;
  // The people this frame names whose names the copy has, for the counts in `uses`.
  people?: string[];
  // All entries of its person cells, as the limit counts them.
  personRefs?: number;
  // For a person: how many frames name them, the conditions together as one. Without any, their name leaves the copy.
  uses?: number;
  after?: string | null;
}

export function projectDatabase(
  db: DbLike,
  userId: string,
  selection: DatabaseSelection,
  access: SelectionAccess,
  evaluatedAt: number,
  digestAt = evaluatedAt,
  slice?: ProjectionSlice,
) {
  const { databaseId, rowId, owner } = selection;
  const locale = currentLocale();
  const timeZone = new Intl.DateTimeFormat().resolvedOptions().timeZone;
  let inputBytes = 0;
  function readRows(id: string, limit: number, ids?: string[], includeTemplates = false) {
    const sampled = db
      .select({
        bytes:
          sql<number>`coalesce(length(CAST(${pages.props} AS BLOB)), 0) + length(CAST(${pages.title} AS BLOB)) + coalesce(length(CAST(${pages.cover} AS BLOB)), 0)`.as(
            "bytes",
          ),
      })
      .from(pages)
      .where(ids ? liveRowsNamed(id, ids, includeTemplates) : liveRowOf(id, includeTemplates))
      .limit(limit)
      .as("sampled");
    const { count, bytes } = db
      .select({ count: sql<number>`count(*)`, bytes: sql<number>`coalesce(sum(${sampled.bytes}), 0)` })
      .from(sampled)
      .get()!;
    inputBytes += bytes;
    // What is stored also names what somebody with a part isn't sent. For them, the limit counts what is sent (`store.ts`).
    if (count === limit || (!access.part && inputBytes > MAX_BYTES)) tooLarge();
    return listRowPages(db, id, { limit, ids, includeTemplates });
  }
  const reader = canReadAs(db, userId);
  const properties = listProperties(db, databaseId, access.part ? undefined : MAX_PROPERTIES + 1);
  if (!access.part && properties.length > MAX_PROPERTIES) tooLarge();
  const relations = properties.filter((p) => p.type === "relation" && p.config.databaseId);
  const dependencies = [...new Set(relations.map((p) => p.config.databaseId!))];
  if (!access.part && dependencies.length > MAX_DATABASES) tooLarge();

  const ids = slice ? [...slice.after.keys()] : access.part && [...access.part.rows.keys()];
  const records = ids?.length === 0 ? [] : readRows(databaseId, rowId ? 2 : MAX_ROWS + 1, rowId ? [rowId] : ids, !!rowId);
  const tiedOrder = records.some((row, i) => i > 0 && row.position === records[i - 1]!.position && +row.createdAt === +records[i - 1]!.createdAt);
  if (rowId && !records.length) throw notFound();
  const rows = records.map((r) => toRow(r, properties));
  const part = access.part && readPart(db, userId, access.part, reader, { columns: properties, rows, opens: opensPart(db, userId) });
  /** The limits count what is sent. */
  const counted = part?.properties ?? properties;
  const countedRelations = counted.filter((p) => p.type === "relation" && p.config.databaseId);
  // The former projects whose keys this copy gets because its reader may read them, and those that conditions of options name
  // whose column is gone. The store checks them again, so that a key goes when the project does; for more of them than it can
  // keep, nothing is sent.
  const projects = new Set<string>();
  const canRead: CanRead = Object.assign((id: string) => reader(id), {
    row: reader.row,
    grants: reader.grants,
    part: reader.part,
    knows: (column: Pick<DatabaseProperty, "type" | "config"> | null, id: string, home: string) =>
      !column && reader.page(id) ? canRead.page(id) : reader.knows(column, id, home),
    page(id: string) {
      if (projects.has(id)) return true;
      if (projects.size >= MAX_FORMER_PROJECTS || !reader.page(id)) return false;
      projects.add(id);
      return true;
    },
  });
  if (part) {
    if (counted.length > MAX_PROPERTIES || new Set(countedRelations.map((p) => p.config.databaseId)).size > MAX_DATABASES) tooLarge();
    // While the cells still name their project, as in the browser: an item shared alone has its key also where its reader can't
    // open that project.
    addKeys(db, properties, rows, canRead);
    keepReadableRelations(db, properties, rows, reader);
  }
  let relationValues = 0;
  let peopleRefs = 0;
  const personRefsOf = (properties: DatabaseProperty[]) => {
    const columns = properties.filter((p) => PEOPLE_TYPES.includes(p.type));
    return (row: DatabaseRow) => columns.reduce((count, p) => count + ((row.values[p.id] as string[] | null)?.length ?? 0), 0);
  };
  function peopleFor(properties: DatabaseProperty[], rows: DatabaseRow[], details: Map<string, FrameDetails>, counted = properties) {
    const refsOf = personRefsOf(counted);
    for (const row of rows) {
      const personRefs = refsOf(row);
      peopleRefs += personRefs;
      if (peopleRefs > MAX_RELATION_VALUES) tooLarge();
      if (personRefs) details.set(row.id, { ...details.get(row.id), personRefs });
    }
    return collectPeople(db, properties, rows);
  }
  const sourceDetails = new Map<string, FrameDetails>();
  const relatedDetails = new Map<string, FrameDetails>();
  /** Of a slice: the fields that its own rows request, where the copy has more. */
  const requested = new Map<string, string>();
  for (const row of rows) {
    const references = countedRelations.reduce((count, p) => count + ((row.values[p.id] as string[] | null)?.length ?? 0), 0);
    relationValues += references;
    if (relationValues > MAX_RELATION_VALUES) tooLarge();
    sourceDetails.set(row.id, references ? { references } : {});
  }

  const permissions = new Map(dependencies.map((id) => [id, canRead.grants(id)]));
  const names = new Map(Object.entries(peopleFor(properties, rows, sourceDetails, counted)));
  const targets = new Map<string, Target>();
  /** What the formulas of each row read of related ones, by the related row. */
  const needs = new Map<string, Target["required"]>();
  let recomputeClock: RecomputeDatabaseClock | undefined;
  let relatedCount = 0;
  let relatedOrderTied = false;
  let nestedRelation = false;
  let plugin = usesPlugin(properties);
  const relatedSchemas: Record<string, string[]> = Object.create(null);
  const result = enrichRows(
    db,
    properties,
    rows,
    // Related databases' relations are read too: recorded, so that a change of access to them is noticed.
    Object.assign(
      (id: string) => {
        if (!permissions.has(id)) permissions.set(id, canRead.grants(id));
        return canRead(id);
      },
      {
        row: canRead.row,
        grants: canRead.grants,
        part: canRead.part,
        page: canRead.page,
        knows: (column: Pick<DatabaseProperty, "type" | "config"> | null, id: string, home: string) => {
          const databaseId = column?.config.databaseId;
          if (databaseId && !permissions.has(databaseId)) permissions.set(databaseId, canRead.grants(databaseId));
          return canRead.knows(column, id, home);
        },
      },
    ),
    {
      now: () => evaluatedAt,
      keyed: !!part,
      relatedEvaluation: {
        load: (id, ids) => {
          // How many columns there are is told to who reads all of it. Of the others, only those are sent that are worked with.
          const whole = canRead.grants(id) === true;
          const properties = listProperties(db, id, whole ? MAX_PROPERTIES + 1 : undefined);
          if (whole && properties.length > MAX_PROPERTIES) tooLarge();
          const records = ids.length ? readRows(id, MAX_ROWS - relatedCount + 1, ids) : [];
          relatedCount += records.length;
          relatedOrderTied ||= records.some((row, i) => i > 0 && row.position === records[i - 1]!.position && +row.createdAt === +records[i - 1]!.createdAt);
          plugin ||= usesPlugin(properties);
          const rows = records.map((record) => toRow(record, properties));
          for (const [id, name] of Object.entries(peopleFor(properties, rows, relatedDetails))) names.set(id, name);
          targets.set(id, { properties, rows: new Map(rows.map((row) => [row.id, row])), required: new Map(), schema: new Set() });
          return { properties, rows };
        },
        personName: (id) => names.get(id) ?? "",
        readProperty: (id, rowId, p, from) => {
          requireField(targets.get(id)!, rowId, p.id);
          let required = needs.get(from);
          if (!required) needs.set(from, (required = new Map()));
          requireField({ required }, rowId, p.id);
        },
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
  // Computed with all columns, whatever is sent of them. A slice only sends rows and people: when anything else has changed, the whole copy is compared.
  const layout = part
    ? { part: true, properties: part.properties, presentation: { version: null, document: part.document } }
    : selectionLayout(db, userId, selection, access.role, properties, canRead);
  const published = layout.part ? namedTargets(properties, layout.properties, result.rollupTargets) : layout.properties;
  // Which options are sent depends on the cells of all rows then, and a slice has only some.
  let withheld = layout.properties !== properties;
  const sentColumns = new Set(published.map((p) => p.id));
  /** Of a related database: its columns as they are sent, by their ids. */
  const relatedColumns = (id: string) => new Map((result.relatedColumns ? result.relatedColumns(id) : targets.get(id)!.properties).map((p) => [p.id, p]));
  const relatedClocks = new Map([...targets].map(([id, target]) => [id, clockProperties(target.properties)]));
  const relatedClockNames = new Map<string, Set<string>>();
  const clockRollups = new Set<string>();
  for (const [id, target] of targets) {
    relatedClockNames.set(id, new Set(target.properties.filter((p) => relatedClocks.get(id)!.has(p.id)).map((p) => p.name)));
  }
  for (const [id, property] of Object.entries(result.rollupTargets)) {
    if (!property || !sentColumns.has(id)) continue;
    const rollup = properties.find((p) => p.id === id)!;
    const relation = relations.find((p) => p.id === rollup.config.relationPropertyId)!;
    const target = targets.get(relation.config.databaseId!)!;
    target.schema.add(property.id);
    if (!rollup.config.rollupFunction) continue;
    if (relatedClocks.get(relation.config.databaseId!)?.has(property.id)) clockRollups.add(id);
    // Two relations to one database can link a row to the same page: then the links alone don't tell which roll-ups read it.
    const shared = relations.some((p) => p !== relation && p.config.databaseId === relation.config.databaseId);
    for (const row of rows)
      for (const rowId of (row.values[relation.id] as string[] | null) ?? []) {
        requireField(target, rowId, property.id);
        if (!shared) continue;
        let required = needs.get(row.id);
        if (!required) needs.set(row.id, (required = new Map()));
        requireField({ required }, rowId, property.id);
      }
  }

  const collected: MobileDatabaseFrame[] = [];
  let views: DatabaseViewInfo[];
  let inherited = false;
  if (part) {
    const place = owner && { page: owner.pageId, views: listViews(db, databaseId, owner) };
    views = viewsOfPart(part, place, { people: collectPeople(db, published, rows, result.rollupTargets), related: result.related, rollupTargets: result.rollupTargets });
  } else {
    views = rowId ? [] : listViews(db, databaseId, owner, MAX_VIEWS + 1);
    inherited = !!owner && views.length === 0;
    if (inherited) views = listViews(db, databaseId, null, 1);
  }
  if (views.length > MAX_VIEWS) tooLarge();
  collected.push({
    type: "schema",
    databaseId,
    properties: published,
    role: access.role,
    ...(access.database ? { database: access.database } : {}),
    ...(owner ? { linked: { ...owner, canEditViews: !!access.canEditViews, inherited } } : {}),
    ...(part && { part: rightsInPart(db, part, published) }),
    ...(access.rights && rightsBeside(db, userId, databaseId, access.rights, published)),
  });
  for (const view of part ? views : readableGroups(db, databaseId, properties, views, canRead)) collected.push({ type: "view", view });
  collected.push({ type: "presentation", databaseId, ...layout.presentation });

  // For the names in the editors of the arrangement and of options, and beside options that a row isn't offered. One row's
  // page needs only the ids, and its copy doesn't hold the names.
  const conditions = rowId ? [] : [...conditionsOf(layout.presentation.document), ...optionConditions(published)];
  const inConditions = conditionPeople(db, userId, properties, conditions);
  const publishedPeople = new Map(Object.entries({ ...inConditions, ...collectPeople(db, published, rows, result.rollupTargets) }));
  const personDetails = new Map<string, FrameDetails & { uses: number }>(Object.keys(inConditions).map((id) => [id, { uses: 1 }]));
  // For a slice: a person whom no other frame names any more leaves the copy with the row that did.
  function countPeople(details: FrameDetails, ids: Iterable<string>) {
    const people = [...ids].filter((id) => publishedPeople.has(id)).sort();
    if (people.length) details.people = people;
    for (const id of people) {
      const found = personDetails.get(id);
      if (found) found.uses++;
      else personDetails.set(id, { uses: 1 });
    }
  }
  const peopleOf = personIdsIn(published, result.rollupTargets);
  for (const row of rows) countPeople(sourceDetails.get(row.id)!, peopleOf(row));
  for (const [id, target] of targets) {
    const rawRows: DatabaseRow[] = [];
    const columns = relatedColumns(id);
    withheld ||= target.properties.some((property) => columns.get(property.id) !== property);
    // The number of each row, whose key (SPR-12) finds it on the device too.
    const numbered = [...columns.values()].find((p) => p.type === "unique_id");
    if (numbered) for (const rowId of target.rows.keys()) requireField(target, rowId, numbered.id);
    const disposable = relatedInputs(target, (rowId, databaseId) => result.related[rowId]?.databaseId === databaseId && !!databaseId);
    const had = slice?.published(id, [...target.rows.keys()]);
    for (const [rowId, row] of target.rows) {
      const found = result.related[rowId];
      if (!found || found.databaseId !== id) continue;
      // `raw` has them.
      const { keys: _keys, ...label } = found;
      const required = target.required.get(rowId) ?? new Set();
      let { raw, visited } = disposable(row, required);
      const others = had?.get(rowId)?.filter((id) => !visited.has(id));
      if (others?.length) {
        requested.set(rowId, shapeOf(visited));
        ({ raw, visited } = disposable(row, new Set([...required, ...others])));
      }
      for (const id of visited) if (!columns.has(id)) delete raw.values[id];
      const keys = onlyKeys(raw.keys, (id) => columns.has(id));
      if (keys) raw.keys = keys;
      else delete raw.keys;
      relatedDetails.set(rowId, { ...relatedDetails.get(rowId), shape: shapeOf(visited) });
      collected.push({ type: "relatedRow", databaseId: id, label, raw });
      rawRows.push({ ...row, values: { ...raw.values } });
    }
    // A formula comes without its text from a database they have a part of, as in the browser.
    const inPartOf = canRead.part(id) !== null;
    const selected = [...columns.values()]
      .filter((p) => target.schema.has(p.id))
      .map((p) => (p.type === "relation" ? { ...p, config: {} } : inPartOf ? withoutFormula(p) : p));
    nestedRelation ||= selected.some((p) => p.type === "relation");
    if (rawRows.length || selected.length) relatedSchemas[id] = selected.map((p) => p.id);
    // Keep the entire previously published schema in the local evaluator. A
    // slice's readers can use only a subset of its columns.
    const fields = slice && Object.hasOwn(slice.relatedSchemas, id) ? new Set(slice.relatedSchemas[id]) : undefined;
    if (fields || rawRows.length || selected.length) {
      const schema = fields ? [...columns.values()].filter((p) => fields.has(p.id)) : selected;
      collected.push({ type: "relatedSchema", databaseId: id, properties: schema });
    }
    for (const [id, name] of Object.entries(collectPeople(db, selected, rawRows))) publishedPeople.set(id, name);
    const peopleOf = personIdsIn(selected);
    for (const row of rawRows) countPeople(relatedDetails.get(row.id)!, peopleOf(row));
  }
  // In one order, whichever of the frames name them: a slice has only some.
  for (const [id, name] of [...publishedPeople].sort(([a], [b]) => (a < b ? -1 : 1))) collected.push({ type: "person", id, name });
  function sendColumn(databaseId: string, column: DatabaseProperty) {
    const sent = (relatedSchemas[databaseId] ??= []);
    if (sent.includes(column.id)) return;
    sent.push(column.id);
    const schema = collected.find((frame) => frame.type === "relatedSchema" && frame.databaseId === databaseId);
    if (schema?.type === "relatedSchema") schema.properties = [...schema.properties, column];
    else collected.push({ type: "relatedSchema", databaseId, properties: [column] });
  }
  // The rows that filters and conditions name, and the page the views lie on if a relation can name it, for their titles. A slice doesn't send them: `projectDelta` leaves a change of one to the whole.
  if (!slice) {
    const numbers = new Map<string, { column: DatabaseProperty; number: CellValue }>();
    const keepNumber = (id: string, column: DatabaseProperty, number: CellValue) => numbers.set(id, { column, number });
    // Nobody is told by the name of a row that there is a column for it which they aren't sent.
    const naming = part ? published : properties;
    const byFilters = namedInFilters(db, naming, views, canRead, result.related, owner?.pageId, [], keepNumber);
    const named = Object.entries(byFilters);
    if (relatedCount + named.length > MAX_ROWS) tooLarge();
    // The conditions hold by the ids alone: where there is no room for the titles, the copy goes without them.
    const byConditions = Object.entries(namedInFilters(db, naming, [], canRead, { ...result.related, ...byFilters }, undefined, conditions, keepNumber));
    if (relatedCount + named.length + byConditions.length <= MAX_ROWS) named.push(...byConditions);
    for (const [id, { keys, ...label }] of named) {
      relatedDetails.set(id, { shape: "[]" });
      const numbered = numbers.get(id);
      if (numbered) sendColumn(label.databaseId!, numbered.column);
      collected.push({
        type: "relatedRow",
        databaseId: label.databaseId,
        label,
        raw: { id, title: label.title, values: numbered ? { [numbered.column.id]: numbered.number } : {}, ...(keys && { keys }), cellAccess: {} },
      });
    }
  }

  const derived = published.filter((p) => p.type === "formula" || p.type === "rollup");
  const clock = new Set([...clockProperties(properties, clockRollups, relatedClockNames)].filter((id) => sentColumns.has(id)));
  const anchored = clock.size ? recomputeClock?.(digestAt, clock, relatedClocks) : undefined;
  const digestValues = new Map<string, Extract<MobileDatabaseFrame, { type: "row" }>["computed"]>();
  // Without empty cells. Rows the reader can't read were taken out of the relations before (`enrichRows`), so one with
  // hidden links alone is left out like an empty one.
  const own = published.filter((p) => p.type !== "formula" && p.type !== "rollup");
  const rawRows = rows.map((row) => {
    const values: DatabaseRow["values"] = {};
    for (const { id } of own) {
      const value = row.values[id] ?? null;
      if (value !== null) values[id] = value;
    }
    const { keys: all, ...rest } = row;
    const keys = keysFor(published, all);
    const role = part ? part.access.roleOf(row.id) : access.rights?.more?.get(row.id);
    return { ...rest, values, ...(keys && { keys }), ...(role && role !== "viewer" && { role }) };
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
    stampOf([locale, timeZone, evaluatedAt, published, Object.entries(relatedSchemas), collected.filter((frame) => frame.type === "person" || frame.type === "relatedSchema")]);
  const { cells } = computedCells("device", databaseId, surroundings, (row) =>
    stampOf([row, relations.map((p) => ((row.values[p.id] as string[] | null) ?? []).map((id) => sent.get(id) ?? ""))]),
  );
  const local = evaluateDatabaseRows({
    ...inputs,
    cells,
    relatedCells: (id) => computedCells("device", `linked ${id}`, surroundings, stampOf).cells,
    databaseId,
    properties: published,
    rows: rawRows,
    now: () => evaluatedAt,
    locale,
    timeZone,
    functions: () => undefined,
  });
  const former = formerKeys(
    db,
    databaseId,
    published,
    rows.map(({ id }) => id),
    canRead,
  );
  const files = pageFileStamps(
    db,
    databaseId,
    rows.map(({ id }) => id),
  );
  for (const [order, row] of rawRows.entries()) {
    const cached = rows[order]!.values;
    const evaluated = local.rows.get(row.id);
    const computed: Extract<MobileDatabaseFrame, { type: "row" }>["computed"] = {};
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
      if (value !== null || clock.has(p.id) || partial)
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
    const read = details.links && needs.get(row.id);
    if (read) details.needs = details.links!.map((link) => needsOf(read.get((JSON.parse(link) as string[])[2]!))).join("");
    const old = former.get(row.id);
    const stamp = files.get(row.id);
    collected.push({ type: "row", after, row, computed, ...(old && { formerKeys: old }), ...(stamp && { files: stamp }) });
  }
  return {
    frames: collected,
    permissions,
    projects,
    locale,
    timeZone,
    evaluatedAt,
    digestValues,
    inputBytes,
    relationValues,
    personRefs: peopleRefs,
    personDetails,
    conditionPeople: Object.keys(inConditions).sort(),
    relatedSchemas,
    sourceDetails,
    relatedDetails,
    requested,
    tiedOrder,
    bounded: !withheld && !nestedRelation && !plugin && !clock.size && !relatedOrderTied,
  };
}
