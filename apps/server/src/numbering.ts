import { t, type DatabaseProperty } from "@nibloft/shared";
import { canHoldOne, UNFIT_KEYS_MAX, type NumberBy, type NumberingPreview, type SetPropertyMeaning, type UnfitKeys } from "@nibloft/shared/property-meanings";
import { and, eq, isNotNull, isNull, sql } from "drizzle-orm";
import { listProperties } from "./databases.js";
import type { DbLike } from "./db/index.js";
import { databaseProperties, itemKeys, pages } from "./db/schema.js";
import { HttpError, notFound } from "./http.js";
import { clearNumbers, nextNumber, numberedBy, numberedRow, numberingOf, prefixInUse, projectKey, raiseCounter, settleKeys } from "./item-keys.js";
import { requireDatabase } from "./row-creation.js";

/** "Number per project" of an ID column: switching it on and off, the numbers to go on with, and what it would give. The keys themselves: item-keys.ts. */

const path = (propertyId: string, rest = "") => `$."${propertyId}"${rest}`;
const isPlainKey = sql`${itemKeys.key} = CAST(${itemKeys.number} AS TEXT)`;
const unfit = (name: string) => new HttpError(400, "meaning_unfit", t("error.meaningUnfit", { name }));

/** The columns a setting names, after checking that they fit and that the person may use them. */
function numberingColumns(db: DbLike, userId: string, databaseId: string, prop: DatabaseProperty, numberBy: Omit<NumberBy, "prefix">, change: boolean) {
  if (prop.type !== "unique_id") throw unfit(prop.name);
  const relation = listProperties(db, databaseId).find((p) => p.id === numberBy.relationPropertyId);
  if (!relation) throw notFound();
  if (relation.type !== "relation" || !canHoldOne(relation) || !relation.config.databaseId || relation.config.databaseId === databaseId)
    throw unfit(relation.name);
  // The key column is marked, and its keys are written in capitals: a change of that database too.
  const { page: projects } = requireDatabase(db, userId, relation.config.databaseId, change ? "editor" : "viewer", { structure: change });
  if (projects.workspaceId !== requireDatabase(db, userId, databaseId, "viewer").page.workspaceId) throw unfit(relation.name);
  const keys = listProperties(db, projects.id).find((p) => p.id === numberBy.keyPropertyId);
  if (!keys) throw notFound();
  if (keys.type !== "text") throw unfit(keys.name);
  return { relation, projects, keys };
}

/** The keys of projects that can't be used, those in the trash included. One without a key is no problem: its rows get none until it has one. */
function unfitKeys(db: DbLike, projectsIn: string, prop: DatabaseProperty, { keyPropertyId, prefix }: NumberBy) {
  const rows = db
    .select({ id: pages.id, title: pages.title, deletedAt: pages.deletedAt, key: sql<unknown>`json_extract(${pages.props}, ${path(keyPropertyId)})` })
    .from(pages)
    .where(numberedRow(projectsIn))
    .orderBy(pages.createdAt, pages.position)
    .all();
  const seen = new Set(prefix && [prefix]);
  const found = new Map<string, UnfitKeys["rows"][number]>();
  for (const { id, title, deletedAt, key: written } of rows) {
    const key = projectKey(written);
    const text = typeof written === "string" ? written.trim() : "";
    const missing =
      !text && !!prefixInUse(db, id, [{ id: prop.id, databaseId: "", numberBy: prop.config.numberBy ?? { relationPropertyId: "", keyPropertyId } }]);
    const problem = key ? (seen.has(key) ? "taken" : undefined) : text ? "format" : missing ? "missing" : undefined;
    if (key) seen.add(key);
    if (problem) found.set(id, { id, title, key: text, problem, ...(deletedAt && { trashed: true as const }) });
  }
  return found;
}

/**
 * Another key column would give every row a new key: refused while rows have the keys of the one there is, until the keys of
 * projects can be changed (C1.5). Where the numbers are paused, a column has to be chosen again.
 */
function keepKeyColumn(db: DbLike, databaseId: string, prop: DatabaseProperty, by: NumberBy) {
  const former = prop.config.numberBy;
  if (!former || former.keyPropertyId === by.keyPropertyId || former.relationPropertyId !== by.relationPropertyId) return;
  if (numberingOf(db, databaseId, former).paused) return;
  const used = db
    .select({ key: itemKeys.key, number: itemKeys.number })
    .from(itemKeys)
    .where(and(eq(itemKeys.propertyId, prop.id), eq(itemKeys.current, true), isNotNull(itemKeys.projectId)))
    .limit(1)
    .get();
  if (used) throw new HttpError(409, "project_key_used", t("error.projectKeyUsed", { key: used.key.slice(0, -`-${used.number}`.length) }));
}

/** Changes how an ID column counts and gives its rows the keys that follow. Call it in the transaction of the change, for an editor of the database. */
export function setNumbering(
  tx: DbLike,
  userId: string,
  databaseId: string,
  prop: DatabaseProperty,
  { numberBy, next }: Pick<SetPropertyMeaning, "numberBy" | "next">,
  holdOne: (relation: DatabaseProperty) => void,
  /** Gives rows the keys they bring (`claimKeys`), once the column counts by project and before it gives out any. */
  claim?: () => void,
) {
  if (prop.type !== "unique_id") throw unfit(prop.name);
  const store = (id: string, config: DatabaseProperty["config"]) => tx.update(databaseProperties).set({ config }).where(eq(databaseProperties.id, id)).run();
  const former = prop.config.numberBy;
  if (numberBy === null) {
    if (next) throw unfit(prop.name);
    if (!former) return;
    const { numberBy: _numberBy, ...rest } = prop.config;
    store(prop.id, rest);
    releaseKeyColumn(tx, former);
    keepFallbackNumbers(tx, databaseId, prop);
    // The number of a row in its project isn't one of the column. Each row gets back the one it had before.
    clearNumbers(tx, databaseId, prop.id);
    settleKeys(tx, databaseId);
    return;
  }
  const by = numberBy ?? former;
  if (!by) throw unfit(prop.name);
  const { relation, projects, keys } = numberingColumns(tx, userId, databaseId, prop, by, !!numberBy);
  if (numberBy) {
    keepKeyColumn(tx, databaseId, prop, by);
    const other = listProperties(tx, projects.id).find((p) => p.id !== keys.id && p.config.meaning?.includes("number.key"));
    if (other && numberedBy(tx, other.id).some(({ id }) => id !== prop.id))
      throw new HttpError(409, "meaning_taken", t("error.meaningTaken", { name: other.name }));
    const problems = [...unfitKeys(tx, projects.id, prop, by).values()];
    if (problems.length) {
      const data: UnfitKeys = { total: problems.length, rows: problems.slice(0, UNFIT_KEYS_MAX) };
      throw new HttpError(409, "project_keys_unfit", t("error.projectKeysUnfit", { name: projects.title || t("common.untitled"), count: problems.length }), {
        ...data,
      });
    }
    if (!relation.config.single) holdOne(relation);
    if (!keys.config.meaning?.includes("number.key")) store(keys.id, { ...keys.config, meaning: [...(keys.config.meaning ?? []), "number.key"] });
    if (!former) keepFormerTexts(tx, projects.id, keys.id, prop);
    store(prop.id, { ...prop.config, numberBy: by });
    for (const old of new Set([former?.keyPropertyId, other?.id])) if (old && old !== keys.id) releaseKeyColumn(tx, { keyPropertyId: old });
  } else if (numberingOf(tx, databaseId, by).paused) throw unfit(prop.name);
  for (const [projectId, number] of Object.entries(next ?? {})) {
    const key = projectId ? liveProjectKey(tx, projects.id, keys.id, projectId) : by.prefix;
    if (!key) throw notFound();
    const counter = nextNumber(tx, databaseId, prop.id, key).next;
    if (number < counter) throw new HttpError(400, "next_number_low", t("error.nextNumberLow", { key, next: counter }));
    raiseCounter(tx, prop.id, number, key, projectId || null);
  }
  if (!numberBy) return;
  claim?.();
  settleKeys(tx, projects.id);
  settleKeys(tx, databaseId);
}

const liveProjectKey = (db: DbLike, projectsIn: string, keyId: string, projectId: string) =>
  projectKey(
    db
      .select({ props: pages.props })
      .from(pages)
      .where(and(eq(pages.id, projectId), numberedRow(projectsIn), isNull(pages.deletedAt)))
      .get()?.props?.[keyId],
  );

/** A column stops holding keys once no ID column takes them from it. */
export function releaseKeyColumn(tx: DbLike, { keyPropertyId }: Pick<NumberBy, "keyPropertyId">) {
  const column = tx.select().from(databaseProperties).where(eq(databaseProperties.id, keyPropertyId)).get();
  if (!column || numberedBy(tx, keyPropertyId).length) return;
  const { meaning, ...rest } = column.config as DatabaseProperty["config"];
  const left = meaning?.filter((name) => name !== "number.key");
  tx.update(databaseProperties)
    .set({ config: { ...rest, ...(left?.length && { meaning: left }) } })
    .where(eq(databaseProperties.id, keyPropertyId))
    .run();
}
/** The prefix a column shows its numbers with (Task-12), as keys have it: in capitals. */
const prefixOf = ({ config }: DatabaseProperty) => config.prefix?.toUpperCase();

/** The project that has this prefix as its key. The texts a column showed before (TASK-12) then don't stay as former keys. */
const projectWithKey = (db: DbLike, projectsIn: string, keyId: string, prefix: string) =>
  db
    .select({ title: pages.title })
    .from(pages)
    .where(and(numberedRow(projectsIn), sql`upper(trim(json_extract(${pages.props}, ${path(keyId)}))) = ${prefix}`))
    .limit(1)
    .get();

/** `item_keys` has the numbers of a column that counts all its rows together, and not its prefix. */
function keepFormerTexts(tx: DbLike, projectsIn: string, keyId: string, prop: DatabaseProperty) {
  const prefix = prefixOf(prop);
  if (prefix && !projectWithKey(tx, projectsIn, keyId, prefix)) reserveFormerTexts(tx, prop);
}

/**
 * The texts that a column showed until now (TASK-12) go on finding their rows, and no other row gets one of them. `counting`: whether
 * those who count with that prefix go on after the highest. Where a project has it as its key, it has a counter of its own.
 */
export function reserveFormerTexts(tx: DbLike, prop: DatabaseProperty, counting = true) {
  const { id } = prop;
  const prefix = prefixOf(prop);
  if (!prefix) return;
  tx.run(sql`
    INSERT INTO item_keys (property_id, key, number, project_id, page_id, current)
    SELECT property_id, ${prefix} || '-' || number, number, NULL, page_id, 0 FROM item_keys WHERE property_id = ${id} AND key = CAST(number AS TEXT)
    ON CONFLICT DO NOTHING
  `);
  if (!counting) return;
  const { value } = tx
    .select({ value: sql<number | null>`max(${itemKeys.number})` })
    .from(itemKeys)
    .where(and(eq(itemKeys.propertyId, id), isPlainKey))
    .get()!;
  if (value) raiseCounter(tx, id, value + 1, prefix);
}

/**
 * The other way round, before the setting goes: rows without a project may have counted on with the prefix the column has
 * (TASK-5). They keep that text, and no other row gets it.
 */
function keepFallbackNumbers(tx: DbLike, databaseId: string, prop: DatabaseProperty) {
  const { id } = prop;
  const prefix = prefixOf(prop);
  if (!prefix) return;
  tx.run(sql`
    INSERT INTO item_keys (property_id, key, number, project_id, page_id, current)
    SELECT property_id, CAST(number AS TEXT), number, NULL, page_id, 0 FROM item_keys k
    WHERE property_id = ${id} AND current = 1 AND project_id IS NULL AND key = ${prefix} || '-' || number
      AND NOT EXISTS (SELECT 1 FROM item_keys plain WHERE plain.property_id = k.property_id AND plain.page_id = k.page_id AND plain.key = CAST(plain.number AS TEXT))
    ON CONFLICT DO NOTHING
  `);
  raiseCounter(tx, id, Math.max(nextNumber(tx, databaseId, id).next, nextNumber(tx, databaseId, id, prefix).next));
}

/** What a setting would give, or with none what the one of the column gives now. For somebody who sees both databases as a whole. */
export function previewNumbering(db: DbLike, userId: string, databaseId: string, propertyId: string, asked?: NumberBy): NumberingPreview {
  requireDatabase(db, userId, databaseId, "editor");
  const prop = listProperties(db, databaseId).find((p) => p.id === propertyId);
  if (!prop) throw notFound();
  const by = asked ?? prop.config.numberBy;
  if (!by) throw unfit(prop.name);
  const { paused } = asked ? {} : numberingOf(db, databaseId, by);
  if (paused) return { paused, several: 0, total: 0, projects: [], without: { items: 0, given: 0 } };
  const { relation, projects, keys } = numberingColumns(db, userId, databaseId, prop, by, false);
  keepKeyColumn(db, databaseId, prop, by);
  const problems = unfitKeys(db, projects.id, prop, by);
  const shown = prop.config.numberBy ? undefined : prefixOf(prop);
  const replacing = shown && projectWithKey(db, projects.id, keys.id, shown);
  const cell = sql.raw(`'${path(relation.id).replaceAll("'", "''")}'`);
  const rows = db.all<{ projectId: string | null; items: number; given: number; several: number }>(sql`
    SELECT project.id AS projectId, count(*) AS items, total(json_array_length(item.props, ${cell}) > 1) AS several,
      total(CASE WHEN project.id IS NULL
        THEN NOT EXISTS (SELECT 1 FROM item_keys k WHERE k.page_id = item.id AND k.property_id = ${prop.id}
          AND ((k.current = 1 AND k.key <> CAST(k.number AS TEXT)) OR (k.project_id IS NULL AND k.key = ${by.prefix ?? ""} || '-' || k.number)))
        ELSE NOT EXISTS (SELECT 1 FROM item_keys k WHERE k.page_id = item.id AND k.property_id = ${prop.id} AND k.project_id = project.id
          AND k.key = upper(trim(json_extract(project.props, ${path(keys.id)}))) || '-' || k.number) END) AS given
    FROM pages item LEFT JOIN pages project ON project.id = json_extract(item.props, ${path(relation.id, "[0]")}) AND project.parent_id = ${projects.id}
    WHERE item.parent_id = ${databaseId} AND item.kind = 'row' AND item.template = 0 AND item.deleted_at IS NULL
    GROUP BY project.id
  `);
  const counted = new Map(rows.map((row) => [row.projectId, row]));
  const all = db
    .select({ id: pages.id, title: pages.title, key: sql<unknown>`json_extract(${pages.props}, ${path(keys.id)})` })
    .from(pages)
    .where(and(numberedRow(projects.id), isNull(pages.deletedAt)))
    .orderBy(pages.position)
    .all()
    .map(({ id, title, key: written }) => {
      const key = projectKey(written);
      const problem = problems.get(id)?.problem;
      const { items = 0, given = 0 } = counted.get(id) ?? {};
      const fits = key && !problem;
      return {
        id,
        title,
        key: key ?? (typeof written === "string" ? written.trim() : ""),
        items,
        given: fits ? given : 0,
        ...(fits && { next: nextNumber(db, databaseId, prop.id, key).next }),
        ...(problem && { problem }),
      };
    });
  // What needs a look comes first, then the projects with the most rows.
  all.sort((a, b) => Number(!!b.problem) - Number(!!a.problem) || b.items - a.items);
  const { items = 0, given = 0 } = counted.get(null) ?? {};
  const without: NumberingPreview["without"] = { items, given: by.prefix ? given : 0 };
  if (by.prefix) {
    without.next = nextNumber(db, databaseId, prop.id, by.prefix).next;
    if (shown === by.prefix && !replacing) {
      // Its rows without a project keep the text they have.
      without.next = Math.max(without.next, nextNumber(db, databaseId, prop.id).next);
      without.given = 0;
    }
  }
  return {
    several: rows.reduce((sum, row) => sum + row.several, 0),
    total: all.length,
    projects: all.slice(0, UNFIT_KEYS_MAX),
    without,
    ...(replacing && { replacing: replacing.title }),
    ...([...problems.values()].some((row) => row.trashed) && { trashed: [...problems.values()].filter((row) => row.trashed).slice(0, UNFIT_KEYS_MAX) }),
  };
}
