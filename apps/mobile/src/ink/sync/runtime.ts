import { AppState } from "react-native";
import { connection } from "../../connection/runtime";
import { accountKey, type AccountIdentity } from "../../connection/types";
import { replicaStorage } from "../../storage/expo";
import type { Replica } from "../../storage";
import { openAccountSync } from "../../sync/native";
import { FileInkSync } from "./annotations";
import { pendingFileInk, pendingSurfaceInk } from "./migration";
import { SurfaceInkSync, SurfaceUnavailable } from "./surface";
import { inkTransports } from "./transport";

replicaStorage.registerUnsentWork(pendingSurfaceInk);
replicaStorage.registerUnsentWork(pendingFileInk);

/** Foreground page refresh without server hints (SURFACE_SYNC.md "Change notification"). */
export const INK_POLL_MS = 5_000;

type Account = {
  replica: Replica;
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
      return { replica, transports, surfaces: new Map(), files: new Map() };
    })();
    account.catch(() => accounts.delete(key));
    accounts.set(key, account);
  }
  return account;
}

export async function surfaceSync(identity: AccountIdentity, pageId: string): Promise<SurfaceInkSync> {
  const account = await openAccount(identity);
  let sync = account.surfaces.get(pageId);
  if (!sync) {
    sync = new SurfaceInkSync(account.replica, pageId, account.transports.surfaces);
    account.surfaces.set(pageId, sync);
  }
  return sync;
}

export async function fileInkSync(identity: AccountIdentity, pageId: string): Promise<FileInkSync> {
  const account = await openAccount(identity);
  let sync = account.files.get(pageId);
  if (!sync) {
    sync = new FileInkSync(account.replica, pageId, account.transports.annotations);
    account.files.set(pageId, sync);
  }
  return sync;
}

/** True when a failure only means "try again later": offline, throttled or a server hiccup. */
export function isTransient(error: unknown) {
  return error instanceof SurfaceUnavailable && (error.reason === "offline" || error.reason === "throttled");
}

/**
 * Send ink journalled on this iPad for pages that are not open, e.g. after a relaunch or reconnecting. Each page's
 * queue keeps its own order; one failing page does not hold back the others.
 */
export async function drainInk(identity: AccountIdentity): Promise<void> {
  if (AppState.currentState !== "active") return;
  const account = await openAccount(identity);
  const pages = await account.replica.readSnapshot(function* (tx) {
    const surfaces = yield* tx.all<{ page_id: string }>("SELECT DISTINCT page_id FROM surface_ink_ops WHERE state = 'queued'");
    const files = yield* tx.all<{ page_id: string }>("SELECT DISTINCT page_id FROM file_ink_commands WHERE state = 'queued'");
    return { surfaces: surfaces.map((row) => row.page_id), files: files.map((row) => row.page_id) };
  });
  await Promise.allSettled([
    ...pages.surfaces.map(async (pageId) => (await surfaceSync(identity, pageId)).sync()),
    ...pages.files.map(async (pageId) => (await fileInkSync(identity, pageId)).sync()),
  ]);
}
