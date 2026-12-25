import { resetStream } from "../storage/base/cursors";
import { storageTransaction } from "../storage/transaction";
import type { ReadTransaction, Replica, Task, WriteTransaction } from "../storage";
import { elapsedBetween, noOfflineUse, spendLimit, type OfflineLimit } from "./deadline";
import type { DevicePolicies } from "./device";

export const deadlineScopesTable = "replica_cursors";
export const workspacePolicyChange = "workspace_policy";
const stream = "file-offline-authorization";
const scopePrefix = stream + ":";
export const fileDeadlineSalvage = { table: deadlineScopesTable, columns: ["scope"], where: "stream = '" + stream + "' AND cursor IS NOT NULL" };
const stores = new WeakMap<Replica, DevicePolicies>();
const pluginStream = "workspace-plugin-denial";

export function attachFilePolicies(replica: Replica, policy: DevicePolicies) {
  stores.set(replica, policy);
}

export function confirmsPersonalWorkspace(replica: Replica, session: string, generation: string, id: string) {
  return stores.get(replica)?.confirmsWorkspaceOwnership(session, generation, id) === true;
}

export function confirmsPersonalAccount(replica: Replica, session: string, generation: string) {
  return stores.get(replica)?.confirmsAccount(session, generation) === true;
}

/** Whether the server has said how long these scopes may be used offline: for how long, or without a limit. */
export function offlineUseKnown(replica: Replica, scopes: readonly string[]) {
  return scopes.every((scope) => stores.get(replica)?.knowsLimit(scope) === true);
}

/** Remember a known denial across restart. A cached absence never grants workspace access. */
export function* rememberWorkspacePluginDenials(
  tx: WriteTransaction, policies: DevicePolicies, session: string, workspaceIds: readonly string[], plugin: string,
) {
  const denied = yield* readPluginDenials(tx, plugin);
  let changed = false;
  for (const id of workspaceIds) {
    const allowed = policies.workspacePluginDecision(session, id, plugin);
    const scope = plugin + ":" + id;
    if (allowed === false && !denied.has(id)) {
      yield* resetStream(tx, { stream: pluginStream, scope });
      changed = true;
    } else if (allowed === true && denied.has(id)) {
      yield* storageTransaction(tx).runInternal({ table: deadlineScopesTable, key: scope }, "DELETE FROM replica_cursors WHERE stream = ? AND scope = ?", [pluginStream, scope]);
      changed = true;
    }
  }
  return changed;
}

function* readPluginDenials(tx: ReadTransaction, plugin: string) {
  const prefix = plugin + ":";
  const rows = yield* tx.all<{ scope: string }>("SELECT scope FROM replica_cursors WHERE stream = ?", [pluginStream]);
  return new Set(rows.filter(({ scope }) => scope.startsWith(prefix)).map(({ scope }) => scope.slice(prefix.length)));
}

export function* workspacePluginCheck(tx: ReadTransaction, replica: Replica, session: string, plugin: string) {
  const denied = yield* readPluginDenials(tx, plugin);
  const store = stores.get(replica);
  return (id: string) => !denied.has(id) && (store?.permitsWorkspacePlugin(session, id, plugin) ?? true);
}

export function fileDeadlineScope(value: unknown) {
  if (typeof value === "string" && value.startsWith(scopePrefix)) return value.slice(scopePrefix.length);
}

/**
 * The stored limits of offline use, by scope. A row without a limit is an earlier build's note that a server had sent a
 * deadline, which didn't say whether the server wants a limit. It counts for nothing.
 */
export function* readOfflineLimits(tx: ReadTransaction): Task<Map<string, OfflineLimit>> {
  const rows = yield* tx.all<{ scope: string; cursor: string }>("SELECT scope, cursor FROM replica_cursors WHERE stream = ? AND cursor IS NOT NULL", [stream]);
  return new Map(rows.map(({ scope, cursor }) => [scope.slice(scopePrefix.length), JSON.parse(cursor) as OfflineLimit]));
}

export function* storeOfflineLimits(tx: WriteTransaction, limits: ReadonlyMap<string, OfflineLimit | null>): Task<void> {
  const writer = storageTransaction(tx);
  for (const [scope, limit] of limits) {
    const change = { table: deadlineScopesTable, key: scopePrefix + scope };
    if (limit) {
      yield* writer.runInternal(change,
        "INSERT INTO replica_cursors(stream, scope, cursor, position) VALUES (?, ?, ?, 0) ON CONFLICT(stream, scope) DO UPDATE SET cursor = excluded.cursor, position = 0",
        [stream, scopePrefix + scope, JSON.stringify(limit)]);
    } else yield* writer.runInternal(change, "DELETE FROM replica_cursors WHERE stream = ? AND scope = ?", [stream, scopePrefix + scope]);
  }
}

const saveEvery = 60_000;

/** Whether the stored limit no longer says what `limit` does, or its clock reading is too old to judge a restart by. */
function outdated(stored: OfflineLimit | undefined, limit: OfflineLimit | null) {
  if (!stored || !limit) return !!stored !== !!limit;
  if (limit.remaining <= 0) return stored.remaining > 0;
  if (!stored.at || !limit.at) return true;
  return !((elapsedBetween(stored.at, limit.at) ?? Infinity) < saveEvery) || Math.abs(spendLimit(stored, limit.at).remaining - limit.remaining) >= 1_000;
}

/** Brings the live and the stored limits in line. The live ones win: they are the server's later answers. */
export function* reconcileOfflineLimits(tx: WriteTransaction, replica: Replica): Task<void> {
  const store = stores.get(replica);
  if (!store) return;
  yield* storageTransaction(tx).runInternal({ table: deadlineScopesTable, key: stream }, "DELETE FROM replica_cursors WHERE stream = ? AND cursor IS NULL", [stream]);
  const stored = yield* readOfflineLimits(tx);
  store.adopt(stored);
  yield* storeOfflineLimits(tx, new Map([...store.offlineLimits()].filter(([scope, limit]) => outdated(stored.get(scope), limit))));
}

/** The account's session has ended. Stored content and unsent work stay locked, also after a relaunch, until the server answers a new one. */
export function* refuseOfflineUse(tx: WriteTransaction, replica: Replica): Task<void> {
  stores.get(replica)?.refuse("");
  yield* storeOfflineLimits(tx, new Map([["", noOfflineUse]]));
}

export function* fileDeadlineCheck(
  tx: ReadTransaction, replica: Replica, destination: { workspaceId: string; parentId?: string | null; databaseId?: string }, session: string, replay = false,
): Task<() => boolean> {
  const { workspaceId, parentId, databaseId } = destination;
  const member = (yield* tx.all("SELECT 1 FROM sync_frames WHERE key = ?", ["space:" + workspaceId])).length > 0;
  const scopes = member || !(parentId || databaseId) ? ["", workspaceId] : [""];
  const permitted = yield* devicePolicyCheck(tx, replica, session, replay);
  return () => permitted(scopes);
}

/** One replica belongs to one instance and account, so its limits do too. */
export function* devicePolicyCheck(tx: ReadTransaction, replica: Replica, session: string | undefined, replay: boolean) {
  const stored = yield* readOfflineLimits(tx);
  const store = stores.get(replica);
  store?.adopt(stored);
  return (scopes: readonly string[]) => scopes.every((scope) => store ? store.permits(session, scope, replay) : !stored.has(scope));
}

export function* confirmedDocumentPolicyCheck(tx: ReadTransaction, replica: Replica, session: string) {
  const permits = yield* devicePolicyCheck(tx, replica, session, true);
  const store = stores.get(replica);
  return (scopes: readonly string[]) => permits(scopes) && (!store || scopes.every((scope) => store.confirmsDocumentScope(session, scope)));
}
