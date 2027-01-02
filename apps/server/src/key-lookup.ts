import { parseItemKey, rowKeyText } from "@nibloft/shared/row-keys";
import type { DatabaseProperty, DatabaseRow, PageRole } from "@nibloft/shared";
import { and, eq, sql, type SQL } from "drizzle-orm";
import { scopeAllows } from "./api-tokens.js";
import { canReadAs, type CanRead } from "./databases.js";
import type { DbLike } from "./db/index.js";
import { databaseProperties, itemKeys } from "./db/schema.js";
import { goesWithRow, mayKnowFormerKey } from "./item-keys.js";
import { limitedColumns, narrowedToRow } from "./narrowing.js";
import { getPageRole, memberWorkspaceIds, pageReader, pageRolesForReaders, pagesOutsideSpaces, sharedSpaces } from "./permissions.js";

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
  /** An old one that the column itself showed before it counted by project. */
  wasShown?: true;
}

/**
 * Of the items whose number only begins with the one typed, at most so many are looked at in the databases read as a whole.
 * Each of them is the reader's to see.
 */
const LONGER_LOOKED_AT = 60;

/**
 * Among the same longer keys, at most so many rows whose ID column the person isn't sent. Each costs a read of the row and
 * of the layout, and somebody with a part of a large database can have thousands. Only their own rows count, so this says
 * nothing about what others have; a key typed in full is found however many there are.
 */
const REFUSED_AT_MOST = 20;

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

type TypedKey = NonNullable<ReturnType<typeof parseItemKey>>;

interface Column {
  id: string;
  databaseId: string;
  config: DatabaseProperty["config"];
}

/**
 * The ID columns of the databases in the spaces somebody has anything in: those they are in, and those of the pages shared
 * with them (a page is in the space of its root). More than they may read: the roles decide.
 */
function idColumns(db: DbLike, userId: string, spaces: string[], databaseId: string | undefined): Column[] {
  const anything = JSON.stringify([...spaces, ...sharedSpaces(db, userId)]);
  return db
    .all<{ id: string; databaseId: string; config: string; workspaceId: string }>(
      sql`
      SELECT c.id, c.database_id AS databaseId, c.config, d.workspace_id AS workspaceId
        FROM pages d CROSS JOIN database_properties c ON c.database_id = d.id AND c.type = 'unique_id'
       WHERE d.kind IN ('page', 'database') AND d.kind = 'database' ${databaseId ? sql`AND d.id = ${databaseId}` : sql.empty()}
         AND d.workspace_id IN (SELECT value FROM json_each(${anything}))`,
    )
    .filter(({ workspaceId }) => scopeAllows(workspaceId))
    .map(({ id, databaseId, config }) => ({ id, databaseId, config: JSON.parse(config) as Column["config"] }));
}

export interface KeyLookup {
  /** At most so many items besides, whose key begins with what was typed (WEB-1 finds WEB-10), by number. */
  longer?: number;
  /** In this database only. */
  databaseId?: string;
  /** For a caller that has it already: `pagesOutsideSpaces` of the person's own spaces that the request may reach, as JSON. */
  outside?: string;
}

export function findByKey(db: DbLike, userId: string, text: string, where: KeyLookup = {}): FoundKey[] {
  return findByKeys(db, userId, [text], where)[0]!;
}

/** What each of these keys finds, in their order. What the person can reach is looked up once for all of them. */
function findByKeys(db: DbLike, userId: string, texts: string[], { longer = 0, databaseId, outside }: KeyLookup): FoundKey[][] {
  const all = texts.flatMap((text) => parseItemKey(text) ?? []);
  if (!all.length) return texts.map(() => []);
  const spaces = memberWorkspaceIds(db, userId).filter((id) => scopeAllows(id));
  const columns = idColumns(db, userId, spaces, databaseId);
  const byId = new Map(columns.map((column) => [column.id, column]));
  const readsDatabase = pageReader(
    db,
    userId,
    columns.map((column) => column.databaseId),
  );
  /** The columns of databases read as a whole, and the others. */
  const whole = new Set(columns.filter((column) => readsDatabase(column.databaseId)).map(({ id }) => id));
  const parts = columns.filter(({ id }) => !whole.has(id));
  const canRead = canReadAs(db, userId);

  /** The columns that show their numbers with one of these prefixes. */
  const showing = (prefixes: Set<string>) =>
    columns.flatMap(({ id, config }) => (!config.numberBy && prefixes.has(config.prefix?.toUpperCase() ?? "") ? [id] : []));
  // ":" comes right after "9".
  const matches = (key: string, begins: boolean) => (begins ? sql`k.key > ${key} AND k.key < ${`${key}:`}` : sql`k.key = ${key}`);
  const select = (from: SQL, where: SQL, limit: SQL = sql.empty()) =>
    db.all<Candidate>(sql`
      SELECT k.property_id AS propertyId, k.key, k.number, k.project_id AS projectId, k.page_id AS pageId, k.current,
             p.parent_id AS parentId, p.kind, p.props
        FROM ${from} CROSS JOIN pages p ON p.id = k.page_id
       WHERE ${where} AND p.deleted_at IS NULL AND p.template = 0
       ORDER BY length(k.key), k.key ${limit}`);
  const among = (ids: string[]) => sql`json_each(${JSON.stringify(ids)})`;

  // From the rows that are theirs, all of them, once for all the keys: the roles come after.
  const theirs = () => {
    if (!parts.length) return [];
    const any = (keys: string[]) => {
      const exact = sql`k.key IN (SELECT value FROM ${among(keys)})`;
      return longer > 0
        ? sql`(${exact} OR ${sql.join(
            keys.map((key) => matches(key, true)),
            sql` OR `,
          )})`
        : exact;
    };
    const numbered = showing(new Set(all.map(({ prefix }) => prefix))).filter((id) => !whole.has(id));
    const shared = outside ?? JSON.stringify(pagesOutsideSpaces(db, userId, spaces));
    return select(
      sql`json_each(${shared}) AS mine CROSS JOIN item_keys k INDEXED BY item_keys_page_idx
            ON k.page_id = mine.value AND k.property_id IN (SELECT value FROM ${among(parts.map(({ id }) => id))})`,
      sql`(${any(all.map(({ key }) => key))} OR (k.property_id IN (SELECT value FROM ${among(numbered)}) AND k.current = 1
            AND ${any(all.map(({ number }) => number))}))`,
    );
  };
  const mine = theirs();

  /** A key the row has now, of the project it is in. Any other is a former one to somebody. */
  const goes = (candidate: Candidate, key: Pick<Candidate, "key" | "number" | "projectId">) => {
    const { id, config } = byId.get(candidate.propertyId)!;
    const values = JSON.parse(candidate.props ?? "{}") as DatabaseRow["values"];
    return config.numberBy ? goesWithRow(config.numberBy, values, key) : key.key === String(key.number) && values[id] === key.number;
  };
  // A row that moved to another database leaves its keys here.
  const inPlace = ({ propertyId, parentId, kind }: Candidate) => kind === "row" && parentId === byId.get(propertyId)!.databaseId;
  const match = matcher(db, userId, byId, whole, canRead, goes);
  /**
   * What the column itself showed before it counted by project (TASK-12 for 12) was there for everybody who read the row, and names no
   * project: whoever may read the row still finds it by that.
   */
  const wasShown = ({ propertyId, pageId, key, number }: Candidate) => {
    const { numberBy, prefix } = byId.get(propertyId)!.config;
    if (!numberBy || !prefix || key !== `${prefix.toUpperCase()}-${number}`) return false;
    const plain = and(eq(itemKeys.propertyId, propertyId), eq(itemKeys.key, String(number)), eq(itemKeys.pageId, pageId));
    return !!db.select({ key: itemKeys.key }).from(itemKeys).where(plain).get();
  };

  const find = (typed: TypedKey): FoundKey[] => {
    /** The columns that show their numbers with the prefix typed. */
    const plain = new Set(showing(new Set([typed.prefix])));
    // A database read as a whole gives all its rows: no role decides among them, so the limit can come first.
    const inWhole = (begins: boolean) => {
      const look = (ids: string[], key: string, only: SQL) =>
        ids.length
          ? select(
              sql`${among(ids)} AS wanted CROSS JOIN item_keys k ON k.property_id = wanted.value`,
              sql`${matches(key, begins)} ${only}`,
              begins ? sql`LIMIT ${LONGER_LOOKED_AT}` : sql.empty(),
            )
          : [];
      return [
        ...look([...whole], typed.key, sql.empty()),
        ...look(
          [...plain].filter((id) => whole.has(id)),
          typed.number,
          sql`AND k.current = 1`,
        ),
      ];
    };
    const isExact = ({ propertyId, key, current }: Candidate) => key === typed.key || (!!current && plain.has(propertyId) && key === typed.number);

    const exact = [...inWhole(false), ...mine.filter(isExact)].filter(inPlace);
    const further = longer > 0 ? [...inWhole(true), ...mine.filter((candidate) => !isExact(candidate))].filter(inPlace) : [];
    // Former keys that aren't this person's to know go first, before anything else is looked up for them. At least one role
    // is asked for, whether there is one to judge or not; all are judged at once, so that it is asked once.
    const doubtful = new Set(
      [...exact, ...further].filter((candidate) => !whole.has(candidate.propertyId) && !(candidate.current && goes(candidate, candidate))),
    );
    for (const projectId of new Set(doubtful.size ? [...doubtful].map(({ projectId }) => projectId ?? "") : [""])) canRead.page(projectId);
    const known = (candidates: Candidate[]) =>
      candidates.filter((candidate) => !doubtful.has(candidate) || mayKnowFormerKey(canRead, false, candidate.projectId) || wasShown(candidate));

    const found = new Map<string, FoundKey>();
    for (const candidate of known(exact).sort((a, b) => b.current - a.current || a.propertyId.localeCompare(b.propertyId))) {
      if (found.has(candidate.pageId)) continue;
      const role = getPageRole(db, userId, candidate.pageId);
      const item = role && match(candidate, role);
      if (item) found.set(item.id, { ...item, ...(!candidate.current && wasShown(candidate) && { wasShown: true as const }) });
    }

    if (longer > 0) {
      const inOrder = known(further).sort((a, b) => a.number - b.number || b.current - a.current);
      let added = 0;
      let refused = 0;
      // Somebody with many rows of their own can have thousands of them here: roles are asked for a batch at a time.
      for (let from = 0; from < inOrder.length && added < longer && refused < REFUSED_AT_MOST; from += LONGER_LOOKED_AT) {
        const batch = inOrder.slice(from, from + LONGER_LOOKED_AT);
        const roleOn = pageRolesForReaders(
          db,
          [userId],
          batch.map(({ pageId }) => pageId),
        );
        for (const candidate of batch) {
          if (added >= longer || refused >= REFUSED_AT_MOST) break;
          if (found.has(candidate.pageId)) continue;
          const role = roleOn(userId, candidate.pageId);
          if (!role) continue;
          const item = match(candidate, role);
          if (item) {
            found.set(item.id, item);
            added++;
          } else refused++;
        }
      }
    }
    return [...found.values()];
  };
  return texts.map((text) => {
    const typed = parseItemKey(text);
    return typed ? find(typed) : [];
  });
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
    const all = whole.has(column.id);
    // A column that isn't sent to somebody with a part of the database says nothing to them.
    if (
      !all &&
      limitedColumns(db, column.databaseId, [{ id: column.id, type: "unique_id" }]).size &&
      !narrowedToRow(db, userId, column.databaseId, candidate.pageId, role, { canRead }).properties.some(({ id }) => id === column.id)
    )
      return null;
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
 * of one and the present key of another), the one that has it now; none when that doesn't settle it (`theOne`).
 */
export function rowIdOfKey(db: DbLike, userId: string, databaseId: string, key: string): string | undefined {
  return theOne(findByKey(db, userId, key, { databaseId }));
}

/**
 * The one item each of these keys names for this person, in all they can read or in one database. A key of none or of several is
 * left out. For many keys ask this, not `rowIdOfKey` for each: what the person can reach is looked up once.
 */
export function itemsOfKeys(db: DbLike, userId: string, keys: string[], where: Pick<KeyLookup, "databaseId"> = {}): Map<string, string> {
  const found = findByKeys(db, userId, keys, where);
  return new Map(
    keys.flatMap((key, i) => {
      const id = theOne(found[i]!);
      return id ? [[key, id] as const] : [];
    }),
  );
}

/**
 * An item that is called so now comes before one that had the key in another project. It doesn't come before one whose own column
 * showed it: people wrote that down for either, and a tracker made of one of two databases with IDs alike settles nothing.
 */
function theOne(found: FoundKey[]): string | undefined {
  const current = found.filter((match) => match.current || match.wasShown);
  return found.length === 1 ? found[0]!.id : current.length === 1 ? current[0]!.id : undefined;
}

/** A row that one of these keys names, with the project that gave the key and the one that the row is in now. */
export interface RowOfKey {
  key: string;
  id: string;
  current: boolean;
  givenBy: string | null;
  projectId: string | null;
}

/**
 * The rows of a database that keys name, for what the server does by itself. **Nobody is asked about**: the caller judges whether the person it
 * acts for may do that with each of them, and tells nobody what was found. `projectColumn`: the relation with the project.
 */
export function rowsOfKeys(db: DbLike, databaseId: string, projectColumn: string, keys: string[]): RowOfKey[] {
  const all = keys.flatMap((text) => parseItemKey(text) ?? []);
  if (!all.length) return [];
  const columns = db
    .select({ id: databaseProperties.id, config: databaseProperties.config })
    .from(databaseProperties)
    .where(and(eq(databaseProperties.databaseId, databaseId), eq(databaseProperties.type, "unique_id")))
    .all();
  return columns.flatMap(({ id, config }) => {
    const { numberBy, prefix } = config as DatabaseProperty["config"];
    // A column that counts all its rows together has the number alone as their key, if it has it now.
    const numbers = numberBy ? [] : all.filter((typed) => typed.prefix === prefix?.toUpperCase());
    const among = (texts: string[]) => sql`(SELECT value FROM json_each(${JSON.stringify(texts)}))`;
    const found = db.all<{ key: string; id: string; current: number; givenBy: string | null; projectId: string | null }>(sql`
      SELECT k.key, k.page_id AS id, k.current, k.project_id AS givenBy, json_extract(p.props, ${`$."${projectColumn}"[0]`}) AS projectId
        FROM item_keys k CROSS JOIN pages p ON p.id = k.page_id
       WHERE k.property_id = ${id} AND p.kind = 'row' AND p.parent_id = ${databaseId} AND p.deleted_at IS NULL AND p.template = 0
         AND (k.key IN ${among(all.map(({ key }) => key))} OR (k.current = 1 AND k.key IN ${among(numbers.map(({ number }) => number))}))`);
    return found.map((row) => ({ ...row, current: !!row.current, key: row.key.includes("-") ? row.key : `${prefix!.toUpperCase()}-${row.key}` }));
  });
}
