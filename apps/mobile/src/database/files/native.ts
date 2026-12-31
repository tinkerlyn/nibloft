import { randomUUID } from "expo-crypto";
import { AppState } from "react-native";
import type { DroppedFile } from "../../../modules/connection-keychain";
import { connection } from "../../connection/runtime";
import { accountKey, type AccountIdentity } from "../../connection/types";
import { uuid7 } from "../../import/jobs";
import { checkStorageRetry } from "../../policy/member-storage";
import { replicaStorage } from "../../storage/expo";
import { openAccountDatabaseModel, openAccountSync, wakeAccountSync } from "../../sync/native";
import { PageFileChanges } from "./page/changes";
import { pageFilesWire } from "./page/wire";
import { uploadTransport } from "./transport";
import { stageFiles, type PickError, type PickSource } from "./staging";
import { FileCellUploads, type FileCellTarget } from "./uploads";

export type { PickSource } from "./staging";
export type PickResult = { kept: number } | { error: PickError } | null;
export type FileCellRuntime = {
  uploads: FileCellUploads;
  /** The files in the section "Files" of items. */
  page: PageFileChanges;
  /** Keeps files that were dropped on the app, as many as they are. */
  take(target: FileCellTarget, files: readonly DroppedFile[]): Promise<PickResult>;
  pick(source: PickSource, target: FileCellTarget, maxFiles: number): Promise<PickResult>;
  run(): void;
};

const active = new Map<string, Promise<FileCellRuntime>>();

function online(identity: AccountIdentity) {
  if (AppState.currentState !== "active") return false;
  const account = connection.getSnapshot().accounts.find((entry) => accountKey(entry.identity) === accountKey(identity));
  return account?.state === "online" && !account.recoveryPending && !account.deletionIntent;
}

async function open(identity: AccountIdentity): Promise<FileCellRuntime> {
  const engine = await openAccountSync(identity);
  const model = await openAccountDatabaseModel(identity);
  const replica = await replicaStorage.open({ canonicalOrigin: identity.issuer, instanceId: identity.instanceId, accountId: identity.userId });
  let timer: ReturnType<typeof setTimeout> | undefined;
  const shared = {
    context: engine.onlineWriteContext,
    online: () => online(identity),
    available: () => engine.personalDataAvailable() && !replica.closeSignal.aborted,
    requestId: () => uuid7(randomUUID(), Date.now()),
  };
  let pageTimer: ReturnType<typeof setTimeout> | undefined;
  const soon = (at: number) => Math.min(2_147_483_647, Math.max(1_000, at - Date.now()));
  const page = new PageFileChanges(replica, {
    ...shared,
    wire: pageFilesWire(connection, identity),
    schedule: (at) => {
      clearTimeout(pageTimer);
      pageTimer = setTimeout(() => void page.run(), soon(at));
    },
  });
  const uploads: FileCellUploads = new FileCellUploads(replica, {
    ...shared,
    transport: uploadTransport(connection, identity),
    model,
    me: () => {
      const name = connection.getSnapshot().accounts.find((entry) => accountKey(entry.identity) === accountKey(identity))?.displayName;
      return name ? { id: identity.userId, name, avatarUrl: null } : null;
    },
    added: (rowId) => {
      page.noteAdded(rowId);
      // What was asked of the file while it was on its way.
      void page.run();
    },
    send: () => wakeAccountSync(identity),
    checkStorage: (workspaceId) => checkStorageRetry(connection, identity, workspaceId),
    schedule: (at) => {
      clearTimeout(timer);
      timer = setTimeout(() => void uploads.run(), soon(at));
    },
  });
  const run = () => {
    void uploads.run();
    void page.run();
  };
  // A finished sync means the account reached its server: send what is due.
  let previous = engine.getSnapshot().phase;
  const detach = engine.subscribeStatus(() => {
    const { phase } = engine.getSnapshot();
    if (phase === "idle" && previous !== "idle") run();
    previous = phase;
  });
  replica.closeSignal.addEventListener(
    "abort",
    () => {
      clearTimeout(timer);
      clearTimeout(pageTimer);
      detach();
      uploads.cancel();
      page.cancel();
      active.delete(accountKey(identity));
    },
    { once: true },
  );
  run();

  const keep = async (target: FileCellTarget, from: PickSource | readonly DroppedFile[], most: number): Promise<PickResult> => {
    const result = await stageFiles(replica, from, most, async (files) => {
      const kept = await uploads.keep(target, files);
      void uploads.run();
      return kept;
    });
    return result && ("error" in result ? result : { kept: result.kept.length });
  };

  return {
    uploads,
    page,
    run,
    pick: (source, target, maxFiles) => keep(target, source, maxFiles),
    take: (target, files) => keep(target, files, files.length),
  };
}

/** One upload runtime per account, alive while its replica is open. */
export function openFileCellUploads(identity: AccountIdentity) {
  const key = accountKey(identity);
  let runtime = active.get(key);
  if (!runtime) {
    runtime = open(identity).catch((error: unknown) => {
      active.delete(key);
      throw error;
    });
    active.set(key, runtime);
  }
  return runtime;
}
