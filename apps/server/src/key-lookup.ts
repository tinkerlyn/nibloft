import { parseItemKey, rowKeyText } from "@nibloft/shared/row-keys";
import type { DatabaseProperty, DatabaseRow, PageRole } from "@nibloft/shared";
import { and, eq, sql } from "drizzle-orm";
import type { DbLike } from "./db/index.js";
import { databaseProperties, itemKeys, pages } from "./db/schema.js";
import { goesWithRow } from "./item-keys.js";
import { narrowedToRow } from "./narrowing.js";
import { databaseAccess, getPageRole, pageRolesForReaders } from "./permissions.js";

/**
 * Items by their keys (WEB-12, TASK-12): the one place that says what a key that somebody types finds, for that person.
 * `item_keys` is its index: current and old keys, written in the transaction of the change that gives them, so nothing is
 * built or kept up to date for it. A column that counts all its rows together has its numbers there ("12") and its prefix
 * in its settings.
 *
 * A key finds an item its reader may read, judged by the role on the item. A key left behind by a former project is for
 * people with a role on the whole database, and for those who may read that project. Anything else is not found, like a
 * key that never existed: nothing is said about it, in the answer or by work that is only done for keys that exist.
 */

export interface FoundKey {
  id: string;
  databaseId: string;
  /** The key that was found, as it is written. */
  key: string;
  /** What the item shows in that ID column today, as this person gets it. */
  shown: string;
  /** Whether the key found is the one the item has now. */
  current: boolean;
}

/** Of the items whose number only begins with the one typed, at most so many are looked at for each search. */
const LONGER_LOOKED_AT = 60;

interface Candidate {
  propertyId: string;
  key: string;
  number: number;
  projectId: string | null;
  pageId: string;
  current: number;
}

interface Column {
  id: string;
  databaseId: string;
  config: DatabaseProperty["config"];
}

const COLUMNS = sql.raw(
  "k.property_id AS propertyId, k.key, k.number, k.project_id AS projectId, k.page_id AS pageId, k.current",
);
const list = (values: string[]) => sql`json_each(${JSON.stringify(values)}) AS wanted`;

/**
 * `longer`: at most so many items besides, whose key begins with what was typed (WEB-1 finds WEB-10), by number.
 * `databaseId`: in this database only.
 */
export function findByKey(db: DbLike, userId: string, text: string, { longer = 0, databaseId }: { longer?: number; databaseId?: string } = {}): FoundKey[] {
  const typed = parseItemKey(text);
  if (!typed) return [];
  const columns = db
    .select({ id: databaseProperties.id, databaseId: databaseProperties.databaseId, config: databaseProperties.config })
    .from(databaseProperties)
    .where(and(eq(databaseProperties.type, "unique_id"), databaseId ? eq(databaseProperties.databaseId, databaseId) : undefined))
    .all() as Column[];
  const byId = new Map(columns.map((column) => [column.id, column]));
  const all = columns.map(({ id }) => id);
  /** The columns that show their numbers with the prefix typed. */
  const plain = columns.flatMap(({ id, config }) => (!config.numberBy && config.prefix?.toUpperCase() === typed.prefix ? [id] : []));

  const exactly = (ids: string[], key: string, currentOnly: boolean) =>
    db.all<Candidate>(sql`
      SELECT ${COLUMNS} FROM ${list(ids)} CROSS JOIN item_keys k ON k.property_id = wanted.value AND k.key = ${key}
      WHERE k.page_id IS NOT NULL ${currentOnly ? sql`AND k.current = 1` : sql.empty()}`);
  const exact = [...exactly(all, typed.key, false), ...exactly(plain, typed.number, true)].sort(
    (a, b) => b.current - a.current || a.propertyId.localeCompare(b.propertyId),
  );

  const reader = readerOfKeys(db, userId, byId);
  const found = new Map<string, FoundKey>();
  // The role of each on its own, and of a missing page where there is none: a key that exists and one that doesn't are
  // looked up with the same work.
  if (!exact.length) getPageRole(db, userId, "");
  for (const candidate of exact) {
    if (found.has(candidate.pageId)) continue;
    const role = getPageRole(db, userId, candidate.pageId);
    const match = role && reader(candidate, role);
    if (match) found.set(match.id, match);
  }

  if (longer > 0) {
    // ":" comes right after "9".
    const beginning = (ids: string[], key: string, currentOnly: boolean) =>
      db.all<Candidate>(sql`
        SELECT ${COLUMNS} FROM ${list(ids)} CROSS JOIN item_keys k ON k.property_id = wanted.value AND k.key > ${key} AND k.key < ${`${key}:`}
        WHERE k.page_id IS NOT NULL ${currentOnly ? sql`AND k.current = 1` : sql.empty()}
        ORDER BY length(k.key), k.key LIMIT ${LONGER_LOOKED_AT}`);
    const candidates = [...beginning(all, typed.key, false), ...beginning(plain, typed.number, true)]
      .sort((a, b) => a.number - b.number || b.current - a.current)
      .slice(0, LONGER_LOOKED_AT);
    const roleOn = pageRolesForReaders(
      db,
      [userId],
      candidates.map(({ pageId }) => pageId),
    );
    let added = 0;
    for (const candidate of candidates) {
      if (added >= longer) break;
      if (found.has(candidate.pageId)) continue;
      const role = roleOn(userId, candidate.pageId);
      const match = role && reader(candidate, role);
      if (match) {
        found.set(match.id, match);
        added++;
      }
    }
  }
  return [...found.values()];
}

/** What a key is to this person, once they have a role on its item: the match, or null when it isn't theirs to know. */
function readerOfKeys(db: DbLike, userId: string, columns: ReadonlyMap<string, Column>) {
  const whole = new Map<string, boolean>();
  const readsWhole = (databaseId: string) => {
    let answer = whole.get(databaseId);
    if (answer === undefined) whole.set(databaseId, (answer = databaseAccess(db, userId, databaseId)?.kind === "whole"));
    return answer;
  };
  const projects = new Map<string, boolean>();
  const readsProject = (projectId: string | null) => {
    if (!projectId) return false;
    let answer = projects.get(projectId);
    if (answer === undefined) projects.set(projectId, (answer = getPageRole(db, userId, projectId) !== null));
    return answer;
  };
  return (candidate: Candidate, role: PageRole): FoundKey | null => {
    const column = columns.get(candidate.propertyId)!;
    const item = db
      .select({ props: pages.props })
      .from(pages)
      .where(and(eq(pages.id, candidate.pageId), eq(pages.parentId, column.databaseId), eq(pages.kind, "row"), eq(pages.template, false)))
      .get();
    if (!item) return null;
    const values = (item.props ?? {}) as DatabaseRow["values"];
    const all = readsWhole(column.databaseId);
    // A column that isn't sent to somebody with a part of the database says nothing to them.
    if (!all && !narrowedToRow(db, userId, column.databaseId, candidate.pageId, role).properties.some(({ id }) => id === column.id)) return null;
    const { numberBy } = column.config;
    /** A key of a row's present project, or the number of a column that counts all its rows together. */
    const present = (key: Pick<Candidate, "key" | "number" | "projectId">) =>
      numberBy ? goesWithRow(numberBy, values, key) : key.key === String(key.number) && values[column.id] === key.number;
    // Anything but the key the row has now, of the project it is in, is an old one to somebody.
    if (!all && !(candidate.current && present(candidate)) && !readsProject(candidate.projectId)) return null;
    const now = db
      .select({ key: itemKeys.key, number: itemKeys.number, projectId: itemKeys.projectId })
      .from(itemKeys)
      .where(and(eq(itemKeys.pageId, candidate.pageId), eq(itemKeys.propertyId, column.id), eq(itemKeys.current, true)))
      .get();
    const shownKey = numberBy && now && now.key !== String(now.number) && (all || present(now) || readsProject(now.projectId)) ? now.key : undefined;
    const shown = rowKeyText(column.config, values[column.id], shownKey);
    return {
      id: candidate.pageId,
      databaseId: column.databaseId,
      key: candidate.key.includes("-") ? candidate.key : `${column.config.prefix!.toUpperCase()}-${candidate.key}`,
      shown,
      current: !!candidate.current,
    };
  };
}

/**
 * The item of a database that a key names, where a request takes a row. When it names several (two ID columns, an old key
 * of one and the present key of another), the one that has it now; none when that doesn't settle it.
 */
export function rowIdOfKey(db: DbLike, userId: string, databaseId: string, key: string): string | undefined {
  const found = findByKey(db, userId, key, { databaseId });
  const current = found.filter((match) => match.current);
  return found.length === 1 ? found[0]!.id : current.length === 1 ? current[0]!.id : undefined;
}
