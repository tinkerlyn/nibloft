import { randomUUID } from "expo-crypto";
import { AppState } from "react-native";
import { connectionKeychain, type DroppedFile } from "../../../modules/connection-keychain";
import { ConnectionError } from "../../connection/errors";
import { connection } from "../../connection/runtime";
import { accountKey, type AccountIdentity } from "../../connection/types";
import { uuid7 } from "../../import/jobs";
import { checkStorageRetry } from "../../policy/member-storage";
import { replicaStorage } from "../../storage/expo";
import { openAccountDatabaseModel, openAccountSync, wakeAccountSync } from "../../sync/native";
import { PageFileChanges } from "./page/changes";
import { pageFilesWire } from "./page/wire";
import { uploadTransport } from "./transport";
import { FileCellUploads, filePickLimit, keptFileCeiling, type FileCellTarget, type PickedFile } from "./uploads";

export type PickSource = "files" | "photos" | "camera";
export type PickResult = { kept: number } | { error: "too_large" | "disk_full" | "camera" | "failed" } | null;
export type FileCellRuntime = {
  uploads: FileCellUploads;
  /** The files in the section "Files" of items. */
  page: PageFileChanges;
  /** Keeps files that were dropped on the app, as many as they are. */
  take(target: FileCellTarget, files: readonly DroppedFile[]): Promise<PickResult>;
  pick(source: PickSource, target: FileCellTarget, maxFiles: number): Promise<PickResult>;
  run(): void;
};

const refusals: Partial<Record<string, "too_large" | "disk_full" | "camera">> = {
  request_too_large: "too_large",
  attachment_disk_full: "disk_full",
  camera_unavailable: "camera",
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

  /** Keeps what `copy` puts into the replica's stages, or nothing. */
  async function keep(
    target: FileCellTarget,
    count: number,
    copy: (paths: string[]) => ReturnType<typeof connectionKeychain.pickAttachments>,
  ): Promise<PickResult> {
    const stages: { id: string; path: string }[] = [];
    try {
      for (let index = 0; index < count; index++) stages.push(await replica.createAuthoredFile());
      const picked = await copy(stages.map(({ path }) => path));
      if (!picked) return null;
      if ("error" in picked) return { error: refusals[picked.error] ?? "failed" };
      const files: PickedFile[] = picked.files.map((file, index) => ({ ...file, stageId: stages[index]!.id }));
      const kept = await uploads.keep(target, files);
      void uploads.run();
      return { kept: kept.length };
    } catch (error) {
      if (error instanceof ConnectionError && error.code === "cancelled") return null;
      throw error;
    } finally {
      // Stages that were not published (unused, cancelled or refused) are only picker copies.
      for (const { id } of stages) if (await replica.hasProvisionalStage(id).catch(() => false)) await replica.discardPickerStage(id).catch(() => undefined);
    }
  }

  return {
    uploads,
    page,
    run,
    async pick(source, target, maxFiles) {
      const count = Math.max(0, Math.min(source === "camera" ? 1 : filePickLimit, maxFiles));
      return count ? keep(target, count, (paths) => connectionKeychain.pickAttachments(source, paths, keptFileCeiling)) : null;
    },
    async take(target, files) {
      let kept = 0;
      for (let at = 0; at < files.length; at += filePickLimit) {
        const some = files.slice(at, at + filePickLimit);
        const result = await keep(target, some.length, (paths) => connectionKeychain.adoptDroppedFiles(some, paths, keptFileCeiling));
        if (!result || "error" in result) return result;
        kept += result.kept;
      }
      return { kept };
    },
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
