import { mobileApiPrefix, type ConnectionClient } from "../connection/client";
import { ConnectionError, isUnreachable, record } from "../connection/errors";
import { accountKey, type AccountIdentity } from "../connection/types";
import type { MessageKey } from "../reuse/i18n";
import type { MemberStorage } from "../reuse/storage";

/** `checking` replaces figures that something may have changed, until the server answers again. */
export type MemberStorageView = MemberStorage | "checking";

type Reader = Pick<ConnectionClient, "getSnapshot" | "pinAccount">;
type Watched = {
  account: string;
  listeners: Set<() => void>;
  read(signal: AbortSignal): Promise<MemberStorage | undefined>;
  stop(): void;
  view?: MemberStorageView;
  request?: AbortController;
  changes: number;
};

/**
 * What the screens on display show, one entry per account and space, in memory only. The figures are advice: they
 * never decide a write, a retry or access, which `DevicePolicies` and the server do.
 */
const watched = new Map<string, Watched>();
/** When the server lets each account ask again after a 429. */
const waits = new Map<string, number>();

const isBytes = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const isLimit = (value: unknown): value is number | null => value === null || isBytes(value);

/** Absent and malformed figures are unknown, which differs from an allocation of 0 and from having none (`null`). */
export function ownStorage(value: unknown): MemberStorage | undefined {
  const { allocationBytes, usedBytes, reservedBytes, availableBytes } = record(value);
  if (isLimit(allocationBytes) && isBytes(usedBytes) && isBytes(reservedBytes) && isLimit(availableBytes)) {
    return { allocationBytes, usedBytes, reservedBytes, availableBytes };
  }
}

export function liveAccount(connection: Pick<Reader, "getSnapshot">, identity: AccountIdentity) {
  const key = accountKey(identity);
  const account = connection.getSnapshot().accounts.find((candidate) => accountKey(candidate.identity) === key);
  return account?.state === "online" && !account.recoveryPending && !account.deletionIntent;
}

/** One fresh read of a space's policy, or of the account's own without a space, with the authorization of this moment. */
async function readPolicy(connection: Reader, identity: AccountIdentity, workspaceId?: string, signal?: AbortSignal) {
  const account = accountKey(identity);
  if (!liveAccount(connection, identity)) throw new ConnectionError("offline", { delivery: "unsent" });
  const wait = (waits.get(account) ?? 0) - Date.now();
  if (wait > 0) throw new ConnectionError("throttled", { delivery: "unsent", retryAfterMs: wait });
  waits.delete(account);
  try {
    // The pin refuses a reply once the account's authorization has changed.
    const { request } = await connection.pinAccount(identity);
    if (signal?.aborted) throw new ConnectionError("cancelled", { delivery: "unsent" });
    const scope = workspaceId === undefined ? "account" : `workspaces/${encodeURIComponent(workspaceId)}`;
    const result = await request<unknown>(`${mobileApiPrefix}/${scope}/policy`, {
      signal,
      retryRead: false,
      timeoutMs: 3_000,
      maxResponseBytes: 16 * 1024,
    });
    if (signal?.aborted) throw new ConnectionError("cancelled");
    if (result.notModified) throw new ConnectionError("malformed");
    return record(result.data);
  } catch (error) {
    if (error instanceof ConnectionError && error.code === "throttled") waits.set(account, Date.now() + (error.details.retryAfterMs ?? 60_000));
    throw error;
  }
}

/**
 * One read of the caller's own figures. Undefined where they don't apply or can't be read: a space no team owns, a
 * page share, a guest, an older server, no connection. Nothing is retried here.
 */
export async function readMemberStorage(
  connection: Reader,
  identity: AccountIdentity,
  workspaceId: string,
  signal?: AbortSignal,
): Promise<MemberStorage | undefined> {
  try {
    return ownStorage((await readPolicy(connection, identity, workspaceId, signal)).memberStorage);
  } catch {
    return undefined;
  }
}

/**
 * Call once before the person's own Retry of work a storage limit refused, and send nothing if it throws: the server
 * can't be asked now, or the person has left the space. Otherwise Retry goes ahead even if the space still looks full,
 * because the figures are advice and the server checks each write. `workspaceId` is undefined for a page shared on its
 * own (`listedSpace`): this person can't read its space's policy, so their account's is read. Their right to edit the
 * page is checked when the work is sent.
 */
export async function checkStorageRetry(connection: Reader, identity: AccountIdentity, workspaceId: string | undefined): Promise<void> {
  const refusal = (error: unknown) => (error instanceof ConnectionError ? error.details : {});
  // Without a policy there is nothing to ask: a guest, or a server from before policies.
  const noPolicy = ({ status, serverCode }: ConnectionError["details"]) =>
    status === 403 && (serverCode === "guest_forbidden" || serverCode === "mobile_route_not_allowed");
  const missing = ({ status, serverCode }: ConnectionError["details"]) => status === 404 && serverCode === "not_found";
  try {
    await readPolicy(connection, identity, workspaceId);
  } catch (error) {
    if (noPolicy(refusal(error))) return;
    if (!missing(refusal(error))) throw error;
    // An older server answers the same for its missing route as a current one for a space the person can't open.
    if (workspaceId === undefined) return;
    await readPolicy(connection, identity).then(
      () => {
        throw new ConnectionError("forbidden", { delivery: "unsent", serverCode: "not_found" });
      },
      (account: unknown) => {
        if (!noPolicy(refusal(account)) && !missing(refusal(account))) throw account;
      },
    );
  }
}

/** Why the Retry sent nothing. */
export function storageRetryFailure(error: unknown): MessageKey {
  if (error instanceof ConnectionError && error.code === "forbidden") return "error.forbidden";
  return error instanceof ConnectionError && isUnreachable(error) ? "offline.unavailable" : "mobileSidebar.editFailed";
}

const watchKey = (identity: AccountIdentity, workspaceId: string) => JSON.stringify([accountKey(identity), workspaceId]);

function show(entry: Watched, view: MemberStorageView | undefined) {
  if (entry.view === view) return;
  entry.view = view;
  for (const listener of entry.listeners) listener();
}

async function refresh(entry: Watched) {
  if (entry.request || !entry.listeners.size) return;
  const controller = new AbortController();
  entry.request = controller;
  let changes: number;
  let storage: MemberStorage | undefined;
  do {
    changes = entry.changes;
    storage = await entry.read(controller.signal);
    if (controller.signal.aborted) return;
    // An answer from before the latest change may already be out of date.
  } while (changes !== entry.changes);
  entry.request = undefined;
  show(entry, storage);
}

function cancel(entry: Watched) {
  entry.request?.abort();
  entry.request = undefined;
}

/** Reads the figures at once and keeps them for as long as something shows them. */
export function watchMemberStorage(
  connection: Reader & Pick<ConnectionClient, "subscribeAuthorization">,
  identity: AccountIdentity,
  workspaceId: string,
  listener: () => void,
) {
  const key = watchKey(identity, workspaceId);
  let entry = watched.get(key);
  if (!entry) {
    const account = accountKey(identity);
    const created: Watched = {
      account,
      listeners: new Set(),
      changes: 0,
      read: (signal) => readMemberStorage(connection, identity, workspaceId, signal),
      stop: connection.subscribeAuthorization((changed) => {
        if (accountKey(changed) !== account) return;
        // Nothing read with the earlier authorization stays on screen, not even as "checking".
        cancel(created);
        show(created, undefined);
        void refresh(created);
      }),
    };
    entry = created;
    watched.set(key, entry);
  }
  const { listeners } = entry;
  const current = entry;
  listeners.add(listener);
  void refresh(current);
  return () => {
    listeners.delete(listener);
    if (listeners.size || watched.get(key) !== current) return;
    cancel(current);
    current.stop();
    watched.delete(key);
  };
}

export const memberStorage = (identity: AccountIdentity, workspaceId: string) => watched.get(watchKey(identity, workspaceId))?.view;

/**
 * Something this account did may have changed its storage: an upload or import, a refusal, a move or a permanent
 * deletion. The figures cover a whole team, so every space of the account on display is read again.
 */
export function storageChanged(identity: AccountIdentity) {
  if (!watched.size) return;
  const account = accountKey(identity);
  for (const entry of watched.values()) {
    if (entry.account !== account) continue;
    entry.changes++;
    if (entry.view) show(entry, "checking");
    void refresh(entry);
  }
}
