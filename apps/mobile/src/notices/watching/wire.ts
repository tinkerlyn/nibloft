import type { ConnectionClient, RequestOptions } from "../../connection/client";
import { ConnectionError } from "../../connection/errors";
import type { AccountIdentity } from "../../connection/types";
import { addableWatchersSchema, watchedViewsSchema, watchInfoSchema, type AddableWatcher, type WatchedView, type WatchInfo } from "../../reuse/notices";

type Connection = Pick<ConnectionClient, "pinAccount">;
type Checks<T> = { safeParse(value: unknown): { success: true; data: T } | { success: false } };

async function ask<T>(connection: Connection, identity: AccountIdentity, path: string, checks: Checks<T>, options: RequestOptions = {}): Promise<T> {
  const answer = await (await connection.pinAccount(identity)).request(path, { maxResponseBytes: 1024 * 1024, ...options });
  const parsed = checks.safeParse(answer.notModified ? undefined : answer.data);
  if (!parsed.success) throw new ConnectionError("malformed", { status: answer.status });
  return parsed.data;
}
const watch = (pageId: string) => `/api/pages/${encodeURIComponent(pageId)}/watch`;

// The browser's own routes for watching, which the server admits devices to.

/** Who watches a page. */
export const watchersOnServer = (connection: Connection, identity: AccountIdentity, pageId: string): Promise<WatchInfo> =>
  ask(connection, identity, watch(pageId), watchInfoSchema);

/** Whom this person can add to them now. */
export const addableOnServer = async (connection: Connection, identity: AccountIdentity, pageId: string, signal?: AbortSignal): Promise<AddableWatcher[]> =>
  (await ask(connection, identity, watch(pageId) + "/people", addableWatchersSchema, { signal })).people;

/** Adds somebody, who is told once. The same again, after a lost answer, changes nothing. */
export const addOnServer = (connection: Connection, identity: AccountIdentity, pageId: string, userId: string): Promise<WatchInfo> =>
  ask(connection, identity, watch(pageId) + "/people", watchInfoSchema, { method: "POST", body: { userIds: [userId] } });

export const watchedViewsOnServer = async (connection: Connection, identity: AccountIdentity): Promise<WatchedView[]> =>
  (await ask(connection, identity, "/api/account/watched-views", watchedViewsSchema)).views;
