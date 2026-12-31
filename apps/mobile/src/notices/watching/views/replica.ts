import { ConnectionError } from "../../../connection/errors";
import type { WatchedView } from "../../../reuse/notices";
import type { ReadTransaction, Replica, Task, WriteTransaction } from "../../../storage";
import { enqueueIn, recoveryLocked } from "../../../sync/outbox";
import type { SyncServices } from "../../../sync/types";
import { dropUnsent, stillAsked, waitingChange, type AskDeps } from "../replica";
import { keepViews, readableTitles, readKeptViews, type KeptViews } from "./store";

export type ViewTarget = { id: string; databaseId: string };
/** `watching`: undefined where neither the server nor this iPad has said it yet. `waiting`: a change made here hasn't reached the server. */
export type ShownView = { watching?: boolean; waiting: boolean };
export type ShownViews = { views: WatchedView[]; known: boolean; waiting: boolean };

const watched = ({ views, answers }: KeptViews, id: string) => answers[id]?.watching ?? views?.some((view) => view.id === id);

/** Undefined: its database can't be opened here any more, or the view was made here and the server hasn't got it yet. */
export function* readShownView(tx: ReadTransaction, { id, databaseId }: ViewTarget): Task<ShownView | undefined> {
  if ((yield* recoveryLocked(tx)) || !(yield* readableTitles(tx, [databaseId])).size) return;
  const made = "json_extract(command, '$.type') = 'view.create' AND json_extract(command, '$.payload.id') = ? AND state <> 'applied'";
  if ((yield* tx.all(`SELECT 1 FROM sync_outbox WHERE ${made}`, [id])).length) return;
  const changed = yield* waitingChange(tx, "view.watch", id);
  return { watching: changed ?? watched(yield* readKeptViews(tx), id), waiting: changed !== undefined };
}

/** What a copy of the database here says of a view that the server hasn't listed yet. */
function* localView(tx: ReadTransaction, { id, databaseId }: ViewTarget, title: string): Task<WatchedView | undefined> {
  const [row] = yield* tx.all<{ name: string; type: WatchedView["type"] }>(
    "SELECT body ->> '$.view.name' AS name, body ->> '$.view.type' AS type FROM database_frames WHERE kind = 'view' AND subject = ? AND source = ? LIMIT 1",
    [id, databaseId],
  );
  return row && { id, ...row, database: { id: databaseId, title, icon: null }, page: null };
}

/** The views this account watches, by database and name, with the changes made here. Only those whose database and page can be opened here. */
export function* readShownViews(tx: ReadTransaction): Task<ShownViews> {
  if (yield* recoveryLocked(tx)) return { views: [], known: false, waiting: false };
  const kept = yield* readKeptViews(tx);
  const listed = new Map((kept.views ?? []).map((view) => [view.id, view]));
  const targets = new Map([...listed].map(([id, { database }]) => [id, database.id]));
  for (const [id, { databaseId }] of Object.entries(kept.answers)) targets.set(id, databaseId);
  const changes = yield* tx.all<{ id: string; databaseId: string }>(
    `SELECT json_extract(command, '$.payload.id') AS id, json_extract(command, '$.payload.databaseId') AS databaseId FROM sync_outbox
     WHERE json_extract(command, '$.type') = 'view.watch' AND state IN ('queued', 'sent')`,
  );
  for (const { id, databaseId } of changes) targets.set(id, databaseId);
  const titles = yield* readableTitles(tx, [...targets.values(), ...[...listed.values()].flatMap(({ page }) => (page ? [page.id] : []))]);
  const views: WatchedView[] = [];
  for (const [id, databaseId] of targets) {
    const title = titles.get(databaseId);
    if (title === undefined || !((yield* waitingChange(tx, "view.watch", id)) ?? watched(kept, id))) continue;
    const view = listed.get(id) ?? (yield* localView(tx, { id, databaseId }, title));
    if (view && (!view.page || titles.has(view.page.id))) views.push(view);
  }
  views.sort((a, b) => a.database.title.localeCompare(b.database.title) || a.name.localeCompare(b.name));
  return { views, known: kept.views !== undefined, waiting: changes.length > 0 };
}

/** Watches a view, or stops. As for a page, only the last decision goes out, if it changes anything. */
export function* queueViewWatchingIn(
  tx: WriteTransaction,
  services: Pick<SyncServices, "randomBytes" | "now">,
  { id, databaseId }: ViewTarget,
  watching: boolean,
  supersedes?: string,
): Task<void> {
  if (!(yield* readableTitles(tx, [databaseId])).size) throw new ConnectionError("cancelled");
  yield* dropUnsent(tx, "view.watch", id, supersedes);
  const now = (yield* waitingChange(tx, "view.watch", id)) ?? watched(yield* readKeptViews(tx), id);
  if (now === watching && !supersedes) return;
  yield* enqueueIn(tx, services, { type: "view.watch", payload: { id, databaseId, watching }, base: {}, dependsOn: [] }, {}, undefined, supersedes);
}

/** Asks the server which views this account watches, and keeps the answer. */
export async function askViews(replica: Replica, { active, context: current, ask }: AskDeps<[], WatchedView[]>): Promise<void> {
  const context = await current();
  if (!context) return;
  const before = await replica.readSnapshot(readKeptViews);
  const views = await ask();
  await replica.write(function* (tx) {
    // As for a page: the answer to a change made here, or a loss of access, may have come first. Whoever shows them asks again.
    if ((yield* stillAsked(tx, active, context)) && (yield* readKeptViews(tx)).changed === before.changed) yield* keepViews(tx, views);
  });
}
