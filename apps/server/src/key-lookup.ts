import { parseItemKey, rowKeyText } from "@nibloft/shared/row-keys";
import type { DatabaseProperty, DatabaseRow, PageRole } from "@nibloft/shared";
import { and, eq, sql, type SQL } from "drizzle-orm";
import { scopeAllows } from "./api-tokens.js";
import { canReadAs, type CanRead } from "./databases.js";
import type { DbLike } from "./db/index.js";
import { itemKeys } from "./db/schema.js";
import { goesWithRow, mayKnowFormerKey } from "./item-keys.js";
import { narrowedToRow } from "./narrowing.js";
import { getPageRole, memberWorkspaceIds, pageReader, pageRolesForReaders, pagesOutsideSpaces } from "./permissions.js";

/**
 * Items by their keys (WEB-12, TASK-12): the one place that says what a key that somebody types finds, for that person.
 * `item_keys` is its index: current and old keys, written in the transaction of the change that gives them, so nothing is
 * built or kept up to date for it. A column that counts all its rows together has its numbers there ("12") and its prefix
 * in its settings.
 *
 * A key finds an item its reader may read, judged by the role on the item. A key left behind by a former project is for
 * some of them only (`mayKnowFormerKey`). Anything else is not found, like a key that never existed.
 *
 * Keys are looked for among what the reader can reach, never among all there are: in the columns of databases they read as
 * a whole, and else in the rows that are shared with them. So what others have neither takes a place under a limit, nor
 * costs work that would show in the time of an answer.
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

/**
 * Of the items whose number only begins with the one typed, at most so many are looked at in the databases read as a whole.
 * Each of them is the reader's to see.
 */
const LONGER_LOOKED_AT = 60;

interface Candidate {
  propertyId: string;
  key: string;
  number: number;
  projectId: string | null;
  pageId: string;
  current: number;
  /** Of the item. */
  parentId: string | null;
  kind: string;
  props: string | null;
}

interface Column {
  id: string;
  databaseId: string;
  config: DatabaseProperty["config"];
}

/**
 * The ID columns of the databases in the spaces somebody has anything in (a page is in the space of its root), and the
 * pages shared with them in other spaces than their own, rows of shared projects too. Both are more than they may read:
 * the roles decide.
 */
function reach(db: DbLike, userId: string, databaseId: string | undefined) {
  const spaces = memberWorkspaceIds(db, userId).filter((id) => scopeAllows(id));
  const outside = JSON.stringify(pagesOutsideSpaces(db, userId, spaces));
  const columns = db
    .all<{ id: string; databaseId: string; config: string; workspaceId: string }>(sql`
      SELECT c.id, c.database_id AS databaseId, c.config, d.workspace_id AS workspaceId
        FROM pages d CROSS JOIN database_properties c ON c.database_id = d.id AND c.type = 'unique_id'
       WHERE d.kind IN ('page', 'database') AND d.kind = 'database' ${databaseId ? sql`AND d.id = ${databaseId}` : sql.empty()}
         AND d.workspace_id IN (SELECT value FROM json_each(${JSON.stringify(spaces)})
                                UNION SELECT workspace_id FROM pages WHERE id IN (SELECT value FROM json_each(${outside})))`)
    .filter(({ workspaceId }) => scopeAllows(workspaceId))
    .map(({ id, databaseId, config }): Column => ({ id, databaseId, config: JSON.parse(config) as Column["config"] }));
  return { columns, outside };
}

/**
 * `longer`: at most so many items besides, whose key begins with what was typed (WEB-1 finds WEB-10), by number.
 * `databaseId`: in this database only.
 */
export function findByKey(db: DbLike, userId: string, text: string, { longer = 0, databaseId }: { longer?: number; databaseId?: string } = {}): FoundKey[] {
  const typed = parseItemKey(text);
  if (!typed) return [];
  const { columns, outside } = reach(db, userId, databaseId);
  const byId = new Map(columns.map((column) => [column.id, column]));
  const readsDatabase = pageReader(
    db,
    userId,
    columns.map((column) => column.databaseId),
  );
  /** The columns of databases read as a whole. */
  const whole = new Set(columns.filter((column) => readsDatabase(column.databaseId)).map(({ id }) => id));
  const canRead = canReadAs(db, userId);

  /** The keys of a text in the columns (`begins`: of the texts that begin with it), among what this person reaches. */
  const look = (wanted: Column[], key: string, { current = false, begins = false }) => {
    const match = begins ? sql`k.key > ${key} AND k.key < ${`${key}:`}` : sql`k.key = ${key}`; // ":" comes right after "9".
    const found = (from: SQL, limit: SQL) =>
      db.all<Candidate>(sql`
        SELECT k.property_id AS propertyId, k.key, k.number, k.project_id AS projectId, k.page_id AS pageId, k.current,
               p.parent_id AS parentId, p.kind, p.props
          FROM ${from} CROSS JOIN pages p ON p.id = k.page_id
         WHERE ${match} AND p.deleted_at IS NULL AND p.template = 0 ${current ? sql`AND k.current = 1` : sql.empty()}
         ORDER BY length(k.key), k.key ${limit}`);
    const ids = wanted.map(({ id }) => id);
    const inWhole = JSON.stringify(ids.filter((id) => whole.has(id)));
    const inPart = ids.filter((id) => !whole.has(id));
    return [
      // A database read as a whole gives all its rows: no role decides among them, so the limit can come first.
      ...(inPart.length < ids.length
        ? found(sql`json_each(${inWhole}) AS wanted CROSS JOIN item_keys k ON k.property_id = wanted.value`, begins ? sql`LIMIT ${LONGER_LOOKED_AT}` : sql.empty())
        : []),
      // Else from the rows that are theirs, all of them: the roles come after.
      ...(inPart.length
        ? found(
            sql`json_each(${outside}) AS mine CROSS JOIN item_keys k INDEXED BY item_keys_page_idx
                  ON k.page_id = mine.value AND k.property_id IN (SELECT value FROM json_each(${JSON.stringify(inPart)}))`,
            sql.empty(),
          )
        : []),
    ];
  };
  /** The columns that show their numbers with the prefix typed. */
  const plain = columns.filter(({ config }) => !config.numberBy && config.prefix?.toUpperCase() === typed.prefix);
  const candidates = (begins: boolean) => [...look(columns, typed.key, { begins }), ...look(plain, typed.number, { current: true, begins })];

  /** A key the row has now, of the project it is in. Any other is a former one to somebody. */
  const goes = (candidate: Candidate, key: Pick<Candidate, "key" | "number" | "projectId">) => {
    const { id, config } = byId.get(candidate.propertyId)!;
    const values = JSON.parse(candidate.props ?? "{}") as DatabaseRow["values"];
    return config.numberBy ? goesWithRow(config.numberBy, values, key) : key.key === String(key.number) && values[id] === key.number;
  };
  const exact = candidates(false);
  const further = longer > 0 ? candidates(true) : [];
  // Former keys that aren't this person's to know go first, before anything else is looked up for them. At least one role
  // is asked for, whether there is one to judge or not; all are judged at once, so that it is asked once.
  const doubtful = new Set(
    [...exact, ...further].filter((candidate) => !whole.has(candidate.propertyId) && !(candidate.current && goes(candidate, candidate))),
  );
  for (const projectId of new Set(doubtful.size ? [...doubtful].map(({ projectId }) => projectId ?? "") : [""])) canRead.page(projectId);
  const known = (all: Candidate[]) => all.filter((candidate) => !doubtful.has(candidate) || mayKnowFormerKey(canRead, false, candidate.projectId));

  const match = matcher(db, userId, byId, whole, canRead, goes);
  const found = new Map<string, FoundKey>();
  for (const candidate of known(exact).sort((a, b) => b.current - a.current || a.propertyId.localeCompare(b.propertyId))) {
    if (found.has(candidate.pageId)) continue;
    const role = getPageRole(db, userId, candidate.pageId);
    const item = role && match(candidate, role);
    if (item) found.set(item.id, item);
  }

  if (longer > 0) {
    const inOrder = known(further).sort((a, b) => a.number - b.number || b.current - a.current);
    const roleOn = pageRolesForReaders(
      db,
      [userId],
      inOrder.map(({ pageId }) => pageId),
    );
    let added = 0;
    for (const candidate of inOrder) {
      if (added >= longer) break;
      if (found.has(candidate.pageId)) continue;
      const role = roleOn(userId, candidate.pageId);
      const item = role && match(candidate, role);
      if (item) {
        found.set(item.id, item);
        added++;
      }
    }
  }
  return [...found.values()];
}

/** What a key is to this person, once they have a role on its item: the match, or null when its column isn't theirs. */
function matcher(
  db: DbLike,
  userId: string,
  columns: ReadonlyMap<string, Column>,
  whole: ReadonlySet<string>,
  canRead: CanRead,
  goes: (candidate: Candidate, key: Pick<Candidate, "key" | "number" | "projectId">) => boolean,
) {
  return (candidate: Candidate, role: PageRole): FoundKey | null => {
    const column = columns.get(candidate.propertyId)!;
    if (candidate.parentId !== column.databaseId || candidate.kind !== "row") return null;
    const all = whole.has(column.id);
    // A column that isn't sent to somebody with a part of the database says nothing to them.
    if (!all && !narrowedToRow(db, userId, column.databaseId, candidate.pageId, role).properties.some(({ id }) => id === column.id)) return null;
    const { numberBy } = column.config;
    const values = JSON.parse(candidate.props ?? "{}") as DatabaseRow["values"];
    const now = db
      .select({ key: itemKeys.key, number: itemKeys.number, projectId: itemKeys.projectId })
      .from(itemKeys)
      .where(and(eq(itemKeys.pageId, candidate.pageId), eq(itemKeys.propertyId, column.id), eq(itemKeys.current, true)))
      .get();
    const shownKey =
      numberBy && now && now.key !== String(now.number) && (goes(candidate, now) || mayKnowFormerKey(canRead, all, now.projectId)) ? now.key : undefined;
    return {
      id: candidate.pageId,
      databaseId: column.databaseId,
      key: candidate.key.includes("-") ? candidate.key : `${column.config.prefix!.toUpperCase()}-${candidate.key}`,
      shown: rowKeyText(column.config, values[column.id], shownKey),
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
