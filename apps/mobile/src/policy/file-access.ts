import { resetStream } from "../storage/base/cursors";
import { storageTransaction } from "../storage/transaction";
import type { ReadTransaction, Replica, Task, WriteTransaction } from "../storage";
import type { DevicePolicies } from "./device";

export const deadlineScopesTable = "replica_cursors";
export const workspacePolicyChange = "workspace_policy";
const stream = "file-offline-authorization";
const scopePrefix = stream + ":";
export const fileDeadlineSalvage = { table: deadlineScopesTable, columns: ["scope"], where: "stream = '" + stream + "'" };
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

export function* readFileDeadlineScopes(tx: ReadTransaction): Task<string[]> {
  const rows = yield* tx.all<{ scope: string }>("SELECT scope FROM replica_cursors WHERE stream = ?", [stream]);
  return rows.flatMap(({ scope }) => {
    const id = fileDeadlineScope(scope);
    return id === undefined ? [] : [id];
  });
}

export function* rememberFileDeadlineScopes(tx: WriteTransaction, scopes: readonly string[]): Task<void> {
  for (const scope of scopes) yield* resetStream(tx, { stream, scope: scopePrefix + scope });
}

/** Durable enrollment survives a process restart. Only the live process has a usable clock anchor. */
export function* fileDeadlineCheck(
  tx: ReadTransaction, replica: Replica, destination: { workspaceId: string; parentId?: string | null; databaseId?: string }, session: string, replay = false,
): Task<() => boolean> {
  const { workspaceId, parentId, databaseId } = destination;
  const member = (yield* tx.all("SELECT 1 FROM sync_frames WHERE key = ?", ["space:" + workspaceId])).length > 0;
  const scopes = member || !(parentId || databaseId) ? ["", workspaceId] : [""];
  const permitted = yield* devicePolicyCheck(tx, replica, session, replay);
  return () => permitted(scopes);
}

/** One replica belongs to one instance and account. A bound still needs its exact live device session. */
export function* devicePolicyCheck(tx: ReadTransaction, replica: Replica, session: string | undefined, replay: boolean) {
  const enrolled = new Set(yield* readFileDeadlineScopes(tx));
  const store = stores.get(replica);
  return (scopes: readonly string[]) => scopes.every((scope) =>
    !store?.refuses(scope) &&
    (!(enrolled.has(scope) || store?.hasDeadline(scope)) || (session !== undefined && store?.permits(session, scope, replay) === true)));
}

export function* confirmedDocumentPolicyCheck(tx: ReadTransaction, replica: Replica, session: string) {
  const permits = yield* devicePolicyCheck(tx, replica, session, true);
  const store = stores.get(replica);
  return (scopes: readonly string[]) => permits(scopes) && (!store || scopes.every((scope) => store.confirmsDocumentScope(session, scope)));
}
