import { AppState } from "react-native";
import { connection } from "../../connection/runtime";
import { accountKey, type AccountIdentity } from "../../connection/types";
import { checkStorageRetry } from "../../policy/member-storage";
import { inkReviewPermission, listedSpace, visibleInk } from "../../policy/pending";
import { replicaStorage } from "../../storage/expo";
import type { Replica } from "../../storage";
import { openAccountSync } from "../../sync/native";
import { FileInkSync } from "./annotations";
import { activeFileInk, activeSurfaceInk } from "./cache";
import { SurfaceInkSync, SurfaceUnavailable } from "./surface";
import { inkTransports } from "./transport";

/** Foreground page refresh without server hints (SURFACE_SYNC.md "Change notification"). */
export const INK_POLL_MS = 5_000;

type Account = {
  replica: Replica;
  current: () => boolean;
  transports: ReturnType<typeof inkTransports>;
  surfaces: Map<string, SurfaceInkSync>;
  files: Map<string, FileInkSync>;
};

const accounts = new Map<string, Promise<Account>>();

function openAccount(identity: AccountIdentity): Promise<Account> {
  const key = accountKey(identity);
  let account = accounts.get(key);
  if (!account) {
    account = (async () => {
      const engine = await openAccountSync(identity);
      const replica = await replicaStorage.open({ canonicalOrigin: identity.issuer, instanceId: identity.instanceId, accountId: identity.userId });
      const transports = inkTransports(connection, identity, async () => (await engine.onlineWriteContext())?.generation);
      const surfaces = new Map<string, SurfaceInkSync>();
      const files = new Map<string, FileInkSync>();
      const current = () => {
        const entry = connection.getSnapshot().accounts.find(({ identity }) => accountKey(identity) === key);
        return (
          accounts.get(key) === account &&
          !replica.closeSignal.aborted &&
          engine.personalDataAvailable() &&
          !!entry &&
          !entry.recoveryPending &&
          entry.deletionIntent !== "confirmed" &&
          !["signed_out", "needs_sign_in", "server_identity_changed"].includes(entry.state)
        );
      };
      const check = () => {
        if (current()) return;
        if (accounts.get(key) === account) accounts.delete(key);
        disconnect();
        detach();
        replica.closeSignal.removeEventListener("abort", check);
        for (const sync of [...surfaces.values(), ...files.values()]) sync.access.retire();
      };
      const disconnect = connection.subscribe(check);
      const detach = engine.subscribe(check);
      replica.closeSignal.addEventListener("abort", check, { once: true });
      check();
      return { replica, transports, surfaces, files, current };
    })();
    account.catch(() => {
      if (accounts.get(key) === account) accounts.delete(key);
    });
    accounts.set(key, account);
  }
  return account;
}

export async function surfaceSync(identity: AccountIdentity, pageId: string): Promise<SurfaceInkSync> {
  const account = await openAccount(identity);
  let sync = account.surfaces.get(pageId);
  if (!account.current()) throw new Error("Ink is unavailable for this account.");
  if (!sync || sync.access.retired) {
    sync = new SurfaceInkSync(account.replica, pageId, account.transports.surfaces);
    account.surfaces.set(pageId, sync);
  }
  return sync;
}

export async function fileInkSync(identity: AccountIdentity, pageId: string): Promise<FileInkSync> {
  const account = await openAccount(identity);
  let sync = account.files.get(pageId);
  if (!account.current()) throw new Error("Ink is unavailable for this account.");
  if (!sync || sync.access.retired) {
    sync = new FileInkSync(account.replica, pageId, account.transports.annotations);
    account.files.set(pageId, sync);
  }
  return sync;
}

/** The person's Retry of the work on one page that its space had no storage for: one question to the server, then all of it. */
export async function retryInkStorage(identity: AccountIdentity, pageId: string): Promise<void> {
  const { replica } = await openAccount(identity);
  const workspaceId = await replica.readSnapshot(function* (tx) {
    const permitted = yield* inkReviewPermission(tx, replica, pageId);
    if (!permitted()) throw new SurfaceUnavailable("read_only");
    const [source] = yield* tx.all<{ database_id: string }>("SELECT database_id FROM ink_sources WHERE page_id = ?", [pageId]);
    return yield* listedSpace(tx, pageId, source?.database_id);
  });
  await checkStorageRetry(connection, identity, workspaceId);
  await (await surfaceSync(identity, pageId)).retryStorageRefusals();
}

/**
 * Send ink journalled on this iPad for pages that are not open, e.g. after a relaunch or reconnecting. Each page's
 * queue keeps its own order; one failing page does not hold back the others.
 */
export async function drainInk(identity: AccountIdentity): Promise<void> {
  if (AppState.currentState !== "active") return;
  const account = await openAccount(identity);
  const pages = await account.replica.readSnapshot(function* (tx) {
    const surfaces = yield* tx.all<{ page_id: string }>(`SELECT DISTINCT page_id FROM surface_ink_ops WHERE state = 'queued' AND ${activeSurfaceInk} AND ${visibleInk("surface_ink_ops.page_id")}`);
    const files = yield* tx.all<{ page_id: string }>(`SELECT DISTINCT page_id FROM file_ink_commands WHERE state = 'queued' AND ${activeFileInk} AND ${visibleInk("file_ink_commands.page_id")}`);
    return { surfaces: surfaces.map((row) => row.page_id), files: files.map((row) => row.page_id) };
  });
  await Promise.allSettled([
    ...pages.surfaces.map(async (pageId) => (await surfaceSync(identity, pageId)).sync()),
    ...pages.files.map(async (pageId) => (await fileInkSync(identity, pageId)).sync()),
  ]);
}
