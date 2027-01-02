import { ConnectionError } from "../../connection/errors";
import { readPageAccess } from "../../document/edit/pageAccess";
import type { WatchInfo } from "../../reuse/notices";
import type { ReadTransaction, Replica, Task, WriteTransaction } from "../../storage";
import { readCatalogState } from "../../sync/catalog";
import { enqueueIn, recoveryLocked } from "../../sync/outbox";
import type { CommandContext, SyncServices } from "../../sync/types";
import type { WatchCommand } from "../commands";
import { forgetWatching, keepWatching, readWatching } from "./store";

export type ShownWatching = {
  /** What the server last said, with the change made here. Undefined: this iPad hasn't heard of it yet. */
  info?: WatchInfo;
  /** Undefined: not known here either. */
  watching?: boolean;
  /** A change made here hasn't reached the server. */
  waiting: boolean;
  /** They may comment on it, so they can add others: an item of a database has a role of its own. */
  comments?: boolean;
};

const made = "json_extract(command, '$.type') = ? AND json_extract(command, '$.payload.id') = ?";

/** The last decision made here that the server doesn't have yet. */
export function* waitingChange(tx: ReadTransaction, type: WatchCommand["type"], id: string): Task<boolean | undefined> {
  const [row] = yield* tx.all<{ watching: number }>(
    `SELECT json_extract(command, '$.payload.watching') AS watching FROM sync_outbox WHERE ${made} AND state IN ('queued', 'sent') ORDER BY sequence DESC LIMIT 1`,
    [type, id],
  );
  return row && row.watching === 1;
}

/** Takes back the decisions that nobody has sent yet: another one follows. */
export function* dropUnsent(tx: WriteTransaction, type: WatchCommand["type"], id: string, except?: string): Task<void> {
  yield* tx.run({ table: "sync_outbox" }, `DELETE FROM sync_outbox WHERE ${made} AND id IS NOT ? AND (state = 'not_sent' OR (state = 'queued' AND wire_command IS NULL))`, [
    type,
    id,
    except ?? null,
  ]);
}

/** Undefined: the page can't be opened here any more. */
export function* readShownWatching(tx: ReadTransaction, pageId: string, me: { id: string; name?: string }): Task<ShownWatching | undefined> {
  if (yield* recoveryLocked(tx)) return;
  const kept = yield* readWatching(tx, pageId);
  if (!kept) return;
  const changed = yield* waitingChange(tx, "page.watch", pageId);
  const { info } = kept;
  const watching = changed ?? kept.watching;
  const role = (yield* readPageAccess(tx, pageId))?.role;
  const comments = role !== undefined && role !== "viewer";
  if (!info || watching === undefined) return { watching, waiting: changed !== undefined, comments };
  const others = info.people.filter(({ id }) => id !== me.id);
  const self = watching ? (info.people.find(({ id }) => id === me.id) ?? (me.name ? { id: me.id, name: me.name, avatarUrl: null } : undefined)) : undefined;
  const people = self ? [...others, self].sort((a, b) => a.name.localeCompare(b.name)) : others;
  return {
    info: { ...info, watching, people, reason: watching === kept.watching ? info.reason : "manual" },
    watching,
    waiting: changed !== undefined,
    comments,
  };
}

/** Watches a page, or stops. One nobody has sent yet is replaced, so only the last decision goes out, if it changes anything. */
export function* queueWatchingIn(
  tx: WriteTransaction,
  services: Pick<SyncServices, "randomBytes" | "now">,
  pageId: string,
  watching: boolean,
  supersedes?: string,
): Task<void> {
  const kept = yield* readWatching(tx, pageId);
  if (!kept) throw new ConnectionError("cancelled");
  yield* dropUnsent(tx, "page.watch", pageId, supersedes);
  const now = (yield* waitingChange(tx, "page.watch", pageId)) ?? kept.watching;
  if (now === watching && !supersedes) return;
  yield* enqueueIn(tx, services, { type: "page.watch", payload: { id: pageId, watching }, base: {}, dependsOn: [] }, {}, undefined, supersedes);
}

export type AskDeps<A extends unknown[], T> = { active: () => boolean; context: () => Promise<CommandContext | undefined>; ask: (...args: A) => Promise<T> };

/** Whether an answer may be kept: the page may have been taken away while the server was asked, or somebody else signed in. */
export function* stillAsked(tx: ReadTransaction, active: () => boolean, context: CommandContext): Task<boolean> {
  const catalog = yield* readCatalogState(tx);
  return active() && !(yield* recoveryLocked(tx)) && catalog?.session === context.session && catalog.watermark.incarnation === context.generation;
}

/** Asks the server who watches a page, or has it add somebody (which answers alike), and keeps the answer. */
export async function askWatching(replica: Replica, deps: AskDeps<[pageId: string], WatchInfo>, pageId: string, adding = false): Promise<void> {
  const context = await deps.context();
  const before = await replica.readSnapshot((tx) => readWatching(tx, pageId));
  if (!context || !before) return;
  let info: WatchInfo;
  try {
    info = await deps.ask(pageId);
  } catch (error) {
    // Not theirs to see, or nothing that can be watched: the answer is the same, and so is what stays here. Adding somebody
    // can be refused for other reasons.
    if (!adding && error instanceof ConnectionError && [400, 403, 404].includes(error.details.status ?? 0))
      await replica.write((tx) => forgetWatching(tx, pageId));
    throw error;
  }
  await replica.write(function* (tx) {
    if (!(yield* stillAsked(tx, deps.active, context))) return;
    const now = yield* readWatching(tx, pageId);
    // The answer to a change made here came first: this one may be from before it, and the bell asks again.
    if (now && now.changed === before.changed) yield* keepWatching(tx, pageId, info);
  });
}
