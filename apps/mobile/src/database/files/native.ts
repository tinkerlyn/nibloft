import { randomUUID } from "expo-crypto";
import { AppState } from "react-native";
import { connectionKeychain } from "../../../modules/connection-keychain";
import { ConnectionError } from "../../connection/errors";
import { connection } from "../../connection/runtime";
import { accountKey, type AccountIdentity } from "../../connection/types";
import { uuid7 } from "../../import/jobs";
import { checkStorageRetry } from "../../policy/member-storage";
import { replicaStorage } from "../../storage/expo";
import { openAccountDatabaseModel, openAccountSync, wakeAccountSync } from "../../sync/native";
import { uploadTransport } from "./transport";
import { FileCellUploads, keptFileCeiling, type FileCellTarget, type PickedFile } from "./uploads";

export type PickSource = "files" | "photos";
export type PickResult = { kept: number } | { error: "too_large" | "disk_full" | "failed" } | null;
export type FileCellRuntime = {
  uploads: FileCellUploads;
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
  const uploads: FileCellUploads = new FileCellUploads(replica, {
    transport: uploadTransport(connection, identity),
    model,
    context: engine.onlineWriteContext,
    online: () => online(identity),
    available: () => engine.personalDataAvailable() && !replica.closeSignal.aborted,
    send: () => wakeAccountSync(identity),
    checkStorage: (workspaceId) => checkStorageRetry(connection, identity, workspaceId),
    requestId: () => uuid7(randomUUID(), Date.now()),
    schedule: (at) => {
      clearTimeout(timer);
      timer = setTimeout(() => void uploads.run(), Math.min(2_147_483_647, Math.max(1_000, at - Date.now())));
    },
  });
  // A finished sync means the account reached its server: send what is due.
  let previous = engine.getSnapshot().phase;
  const detach = engine.subscribeStatus(() => {
    const { phase } = engine.getSnapshot();
    if (phase === "idle" && previous !== "idle") void uploads.run();
    previous = phase;
  });
  replica.closeSignal.addEventListener(
    "abort",
    () => {
      clearTimeout(timer);
      detach();
      uploads.cancel();
      active.delete(accountKey(identity));
    },
    { once: true },
  );
  void uploads.run();

  return {
    uploads,
    run: () => void uploads.run(),
    async pick(source, target, maxFiles) {
      const count = Math.max(0, Math.min(10, maxFiles));
      if (!count) return null;
      const stages: { id: string; path: string }[] = [];
      try {
        for (let index = 0; index < count; index++) stages.push(await replica.createAuthoredFile());
        const picked = await connectionKeychain.pickAttachments(
          source,
          stages.map(({ path }) => path),
          keptFileCeiling,
        );
        if (!picked) return null;
        if ("error" in picked)
          return { error: picked.error === "request_too_large" ? "too_large" : picked.error === "attachment_disk_full" ? "disk_full" : "failed" };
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
