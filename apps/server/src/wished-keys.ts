import { t, type CellValue, type DatabaseProperty } from "@nibloft/shared";
import { NEXT_NUMBER_MAX } from "@nibloft/shared/property-meanings";
import { keyProblemText, rowKeySchema, type RefusedKey, type WishedKeyProblem } from "@nibloft/shared/row-keys";
import { and, eq, isNull, placeholder, sql } from "drizzle-orm";
import type { DbLike } from "./db/index.js";
import { itemKeys } from "./db/schema.js";
import { HttpError } from "./http.js";
import { nextNumber, numberingOf, projectOf, projectPrefixes, raiseCounter, sameText } from "./item-keys.js";
import { databaseAccess } from "./permissions.js";

/**
 * Keys that new rows are to have (WEB-7), so that somebody who comes from another tracker keeps the old numbers. They are
 * reserved before any row of the request gets an ordinary number, and `settleKeys` then finds them as the keys of their
 * rows. A key that any row has or ever had is refused, whatever became of that row, and the refusal says nothing about it.
 */

interface Wish {
  key: string | number;
  /** The cells the row will have: its project gives the prefix. */
  values: Record<string, CellValue>;
}
interface Reserved {
  key: string;
  number: number;
  prefix: string;
  projectId: string | null;
}
type Answer = Reserved | { problem: WishedKeyProblem };

/** Only somebody with `full` on the whole database, whatever others may do in it. */
export function mayWishKeys(db: DbLike, userId: string, databaseId: string) {
  const access = databaseAccess(db, userId, databaseId);
  return access?.kind === "whole" && access.role === "full";
}

/** Call it before anything is looked up. */
export function requireKeyWishes(db: DbLike, userId: string, databaseId: string) {
  if (!mayWishKeys(db, userId, databaseId)) throw new HttpError(403, "keys_need_full", t("error.keysNeedFull"));
}

/** As the key would be written; the text itself when it isn't one. */
const written = (key: string | number) => String(key).trim().normalize("NFC").toUpperCase();

/** What each wish comes to, in its order. Changes nothing. */
function readWishes(db: DbLike, databaseId: string, { id, config }: DatabaseProperty, wishes: Wish[]): Answer[] {
  const { numberBy, prefix } = config;
  const numbering = numberBy && numberingOf(db, databaseId, numberBy);
  if (numbering?.paused) return wishes.map(() => ({ problem: "paused" }));
  const projects = wishes.map(({ values }) => (numbering ? projectOf(values, numbering) : null));
  const prefixes = numbering && projectPrefixes(db, id, numbering, projects);
  const seen = new Set<string>();
  const answers = wishes.map((wish, i): Answer => {
    const text = written(wish.key);
    const at = text.lastIndexOf("-");
    const number = Number(text.slice(at + 1));
    if (!/^[1-9]\d*$/.test(text.slice(at + 1)) || number > NEXT_NUMBER_MAX) return { problem: "format" };
    const named = at < 0 ? undefined : text.slice(0, at);
    let read: Reserved;
    if (numbering) {
      if (!rowKeySchema.safeParse(text).success) return { problem: "format" };
      const projectId = projects[i]!;
      if (named !== (projectId ? prefixes!.get(projectId) : numbering.prefix)) return { problem: "project" };
      read = { key: text, number, prefix: named!, projectId };
    } else {
      if (named !== undefined && named !== prefix?.normalize("NFC").toUpperCase()) return { problem: "format" };
      read = { key: String(number), number, prefix: "", projectId: null };
    }
    if (seen.has(read.key)) return { problem: "twice" };
    seen.add(read.key);
    return read;
  });
  // A row may have had the same text while the column counted the other way: it is then stored in the other form.
  const forms = ({ key, number }: Reserved) => [key, sameText(config, key, number) ?? key];
  const asked = answers.flatMap((answer) => ("key" in answer ? forms(answer) : []));
  const taken = new Set(
    db
      .select({ key: itemKeys.key })
      .from(itemKeys)
      .where(and(eq(itemKeys.propertyId, id), sql`${itemKeys.key} IN (SELECT value FROM json_each(${JSON.stringify(asked)}))`))
      .all()
      .map(({ key }) => key),
  );
  return answers.map((answer) => ("key" in answer && forms(answer).some((key) => taken.has(key)) ? { problem: "taken" } : answer));
}

/** The wishes that can't be met, with their place in the list. */
export function checkKeys(db: DbLike, databaseId: string, column: DatabaseProperty, wishes: Wish[]): (RefusedKey & { at: number })[] {
  return refused(column, wishes, readWishes(db, databaseId, column, wishes));
}

const refused = (column: DatabaseProperty, wishes: Wish[], answers: Answer[]) =>
  answers.flatMap((answer, at) =>
    "problem" in answer ? [{ at, key: written(wishes[at]!.key).slice(0, 100), problem: answer.problem, column: column.name }] : [],
  );

/**
 * Reserves the keys of rows that are about to be made, or none of them if one can't be had. Counters go on after the
 * highest: a key below the next number changes nothing else. Each row then takes its own with `claim`, as soon as it is
 * there and before anything numbers it. All in the transaction of the write: what is undone leaves nothing reserved.
 */
export function reserveKeys(tx: DbLike, databaseId: string, column: DatabaseProperty, wishes: Wish[]) {
  const answers = readWishes(tx, databaseId, column, wishes);
  const problems = refused(column, wishes, answers);
  const keys = problems.length ? [] : (answers as Reserved[]);
  if (keys.length) {
    // Refused by the table, should another row ever hold one.
    tx.run(sql`
      INSERT INTO item_keys (property_id, key, number, project_id, page_id, current)
      SELECT ${column.id}, value ->> 'key', value ->> 'number', value ->> 'projectId', NULL, 0 FROM json_each(${JSON.stringify(keys)})
    `);
    const highest = new Map<string, Reserved>();
    for (const key of keys) if (key.number > (highest.get(key.prefix)?.number ?? 0)) highest.set(key.prefix, key);
    for (const { prefix, number, projectId } of highest.values()) {
      const { next } = nextNumber(tx, databaseId, column.id, prefix);
      raiseCounter(tx, column.id, Math.max(next, number + 1), prefix, projectId);
    }
  }
  const give = tx
    .update(itemKeys)
    .set({ pageId: sql`${placeholder("pageId")}`, current: true })
    .where(and(eq(itemKeys.propertyId, column.id), eq(itemKeys.key, placeholder("key")), isNull(itemKeys.pageId)))
    .prepare();
  return { problems, claim: (at: number, pageId: string) => void give.run({ key: keys[at]!.key, pageId }) };
}

/** The refusal of a request: every key that can't be had, and nothing about the rows that have them. */
export function keysRefused(problems: RefusedKey[]): HttpError {
  const [first, ...more] = problems as [RefusedKey, ...RefusedKey[]];
  const reason = keyProblemText(first);
  const message =
    first.line === undefined ? reason : t(more.length ? "error.importKeys" : "error.importKey", { line: first.line, reason, count: more.length });
  return new HttpError(409, "keys_refused", message, { problems });
}

/** The wished keys of one new row, by column id or name. Its cells are written and nothing has numbered it yet. */
export function wishKeys(
  tx: DbLike,
  databaseId: string,
  properties: DatabaseProperty[],
  rowId: string,
  values: Record<string, CellValue>,
  keys: Record<string, string | number>,
) {
  const problems: RefusedKey[] = [];
  const claims: (() => void)[] = [];
  const columns = new Set<string>();
  for (const [name, key] of Object.entries(keys)) {
    const column = properties.find((p) => p.id === name) ?? properties.find((p) => p.name.toLowerCase() === name.toLowerCase());
    if (!column) throw new HttpError(400, "unknown_property", t("error.unknownColumnName", { name }));
    // Named twice, by its id and its name, is a wish for two keys.
    if (column.type !== "unique_id" || columns.has(column.id)) throw new HttpError(400, "not_an_id_column", t("error.notAnIdColumn", { name: column.name }));
    columns.add(column.id);
    const { problems: found, claim } = reserveKeys(tx, databaseId, column, [{ key, values }]);
    problems.push(...found.map(({ at: _at, ...problem }) => problem));
    claims.push(() => claim(0, rowId));
  }
  if (problems.length) throw keysRefused(problems);
  for (const claim of claims) claim();
}

/**
 * The key an import brings for a row (WEB-7), unless the row has one here. Returns why it couldn't be had: `settleKeys` then
 * gives the row an ordinary one. Its cells are written.
 */
export function takeKey(
  tx: DbLike,
  databaseId: string,
  column: DatabaseProperty,
  rowId: string,
  values: Record<string, CellValue>,
  key: string,
): WishedKeyProblem | undefined {
  const own = tx
    .select({ key: itemKeys.key })
    .from(itemKeys)
    .where(and(eq(itemKeys.pageId, rowId), eq(itemKeys.propertyId, column.id), eq(itemKeys.current, true)))
    .get();
  if (own) return undefined;
  const { problems, claim } = reserveKeys(tx, databaseId, column, [{ key, values }]);
  if (!problems.length) claim(0, rowId);
  return problems[0]?.problem;
}

/** The key that a row there is to have from now on, as a tracker is made of its database. */
export interface KeptKey {
  pageId: string;
  prefix: string;
  number: number;
  projectId: string;
  /** The row has another project, or none: it gets the key once it has this one. */
  waits?: true;
}
/** A key that a row had, or that people know it by. It goes on finding the row, and no other row gets it. */
export type FormerKey = Pick<KeptKey, "pageId" | "prefix" | "number">;

/**
 * Gives rows that are there the numbers they bring, in a column that counts by project. Its former key stays reserved for each. A key
 * that another row has or had isn't given: that row gets the next number from `settleKeys`, which comes right after, in the same
 * transaction. No number that is given out later is one of these, nor one of `former`, which the counters don't follow.
 */
export function claimKeys(tx: DbLike, propertyId: string, kept: readonly KeptKey[], former: readonly FormerKey[] = []) {
  const highest = new Map<string, KeptKey>();
  const own = (pageId: string) => and(eq(itemKeys.propertyId, propertyId), eq(itemKeys.pageId, pageId), eq(itemKeys.current, true));
  for (const one of kept) {
    const { pageId, prefix, number, projectId, waits } = one;
    const current = !waits;
    const key = `${prefix}-${number}`;
    const named = and(eq(itemKeys.propertyId, propertyId), eq(itemKeys.key, key));
    const holder = tx.select({ pageId: itemKeys.pageId }).from(itemKeys).where(named).get();
    if (holder && holder.pageId !== pageId) continue;
    if (current) tx.update(itemKeys).set({ current: false }).where(own(pageId)).run();
    if (holder) tx.update(itemKeys).set({ current, projectId }).where(named).run();
    else tx.insert(itemKeys).values({ propertyId, key, number, projectId, pageId, current }).run();
    if (number > (highest.get(prefix)?.number ?? 0)) highest.set(prefix, one);
  }
  for (const [prefix, { number, projectId }] of highest) raiseCounter(tx, propertyId, number + 1, prefix, projectId);
  for (const { pageId, prefix, number } of former)
    tx.insert(itemKeys)
      .values({ propertyId, key: `${prefix}-${number}`, number, projectId: null, pageId, current: false })
      .onConflictDoNothing()
      .run();
}
