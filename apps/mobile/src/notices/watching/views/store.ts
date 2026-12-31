import type { WatchedView } from "../../../reuse/notices";
import type { Migration } from "../../../storage/migrations";
import type { ReadTransaction, Task, WriteTransaction } from "../../../storage/transaction";

/**
 * The views that this account watches, as the server last listed them, for the bell of a database and the account's settings
 * without a connection. `views` is null until there is a list. `answers`: what the server said since of changes made here, by
 * the id of the view. `changed` counts those answers and what was forgotten: a list asked for before is older than them.
 */
export const watchedViewsMigration: Migration = {
  owner: "Personal",
  id: 1202,
  statements: [
    "CREATE TABLE watched_views (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), views TEXT, answers TEXT NOT NULL DEFAULT '{}', changed INTEGER NOT NULL DEFAULT 0) STRICT",
    "INSERT INTO watched_views (singleton) VALUES (1)",
  ],
};

export const watchedViewsTable = "watched_views";
const table = { table: watchedViewsTable };

export type ViewAnswers = Record<string, { databaseId: string; watching: boolean }>;
export type KeptViews = { views?: WatchedView[]; answers: ViewAnswers; changed: number };

export function* readKeptViews(tx: ReadTransaction): Task<KeptViews> {
  const [row] = yield* tx.all<{ views: string | null; answers: string; changed: number }>("SELECT views, answers, changed FROM watched_views");
  return {
    views: row?.views ? (JSON.parse(row.views) as WatchedView[]) : undefined,
    answers: JSON.parse(row?.answers ?? "{}") as ViewAnswers,
    changed: row?.changed ?? 0,
  };
}

/** The titles of the pages among these that this account can open here: its catalog lists them, or a copy of a database has the item. */
export function* readableTitles(tx: ReadTransaction, ids: readonly string[]): Task<Map<string, string>> {
  const rows = yield* tx.all<{ id: string; title: string | null }>(
    `SELECT value AS id, coalesce(
         (SELECT frame ->> 'title' FROM sync_frames WHERE key = 'page:' || value),
         (SELECT coalesce(body ->> '$.row.title', '') FROM database_frames WHERE kind = 'row' AND subject = value LIMIT 1)) AS title
     FROM json_each(?)`,
    [JSON.stringify([...new Set(ids)])],
  );
  return new Map(rows.flatMap(({ id, title }) => (title === null ? [] : [[id, title]])));
}

/** Of a view of something that can't be opened here, only that it is watched is kept: no name. */
export function* keepViews(tx: WriteTransaction, views: readonly WatchedView[]): Task<void> {
  const titles = yield* readableTitles(
    tx,
    views.flatMap(({ database, page }) => [database.id, ...(page ? [page.id] : [])]),
  );
  const readable = ({ database, page }: WatchedView) => titles.has(database.id) && (!page || titles.has(page.id));
  const hidden = views.filter((view) => !readable(view));
  yield* tx.run(table, "UPDATE watched_views SET views = ?, answers = ?", [
    JSON.stringify(views.filter(readable)),
    JSON.stringify(Object.fromEntries(hidden.map(({ id, database }) => [id, { databaseId: database.id, watching: true }]))),
  ]);
}

/** The server has a change made here. Nothing is kept of a database that can't be opened here any more. */
export function* receiveViewWatching(tx: WriteTransaction, id: string, answer: ViewAnswers[string]): Task<void> {
  if (!(yield* readableTitles(tx, [answer.databaseId])).size) return;
  const { answers } = yield* readKeptViews(tx);
  yield* tx.run(table, "UPDATE watched_views SET answers = ?, changed = changed + 1", [JSON.stringify({ ...answers, [id]: answer })]);
}

/** Without `pageId` all of it, otherwise if it names this database or page. The list is asked for again. */
export function* forgetViews(tx: WriteTransaction, pageId?: string): Task<void> {
  // Migration tests write and purge replicas of before this table.
  if (!(yield* tx.all("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'watched_views'")).length) return;
  yield* tx.run(
    table,
    `UPDATE watched_views SET views = NULL, answers = '{}', changed = changed + 1 WHERE (views IS NOT NULL OR answers <> '{}') AND (?1 IS NULL
       OR EXISTS (SELECT 1 FROM json_each(views) WHERE ?1 IN (value ->> '$.database.id', value ->> '$.page.id'))
       OR EXISTS (SELECT 1 FROM json_each(answers) WHERE value ->> 'databaseId' = ?1))`,
    [pageId ?? null],
  );
}

/** After copies of databases have changed or gone: a list that names an item which none of them has any more. */
export function* forgetUnreadableViews(tx: WriteTransaction): Task<void> {
  if (!(yield* tx.all("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'watched_views'")).length) return;
  const pages = (yield* readKeptViews(tx)).views?.flatMap(({ page }) => (page ? [page.id] : [])) ?? [];
  if (!pages.length) return;
  const titles = yield* readableTitles(tx, pages);
  if (pages.some((id) => !titles.has(id))) yield* forgetViews(tx);
}
