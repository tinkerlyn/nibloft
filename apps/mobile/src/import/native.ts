import { randomUUID } from "expo-crypto";
import { connectionKeychain } from "../../modules/connection-keychain";
import { ConnectionError } from "../connection/errors";
import { connection, partitionId } from "../connection/runtime";
import { accountKey, type AccountIdentity } from "../connection/types";
import { storageChanged } from "../policy/member-storage";
import { expoReplicaFiles } from "../storage/expo";
import { child } from "../storage/layout";
import type { SyncEngine } from "../sync";
import type { KeyImportPreview } from "../reuse/rowKeys";
import { checkKeys, importApi } from "./api";
import { maxCsvBytes, readCsv } from "./csv";
import { ImportJournal } from "./journal";
import { ImportJobs, maxUploadBytes, maxUploadFiles, uuid7, type Source } from "./jobs";
import { fileExtensions, fileSelectionError } from "./sources";

export type PickError =
  | "emptyCsv"
  | "csvTooLarge"
  | "tooManyRows"
  | "tooManyFiles"
  | "uploadTooLarge"
  | "unsupportedFile"
  | "pickFailed"
  | NonNullable<ReturnType<typeof fileSelectionError>>;
export type Picked = { id: string; files: Source[]; rows?: string[][] };
const csvExtensions = ["csv", "txt"];

async function directory(identity: AccountIdentity) {
  const [partition, root] = await Promise.all([partitionId(identity), expoReplicaFiles.root()]);
  return child(child(child(root, "accounts"), partition), "imports");
}

const active = new Map<string, Promise<ImportRuntime>>();
type ImportRuntime = {
  jobs: ImportJobs;
  pick(csv: boolean): Promise<Picked | { error: PickError; name?: string } | null>;
  checkKeys(databaseId: string, picked: Picked, signal: AbortSignal): Promise<KeyImportPreview>;
  discard(id: string): Promise<void>;
  countUnfinished(): Promise<number>;
};

/** Loads the rows of a database again, for the tables that show it. */
type RefreshDatabase = (databaseId: string) => Promise<unknown>;

async function open(identity: AccountIdentity, engine: SyncEngine, refreshDatabase?: RefreshDatabase): Promise<ImportRuntime> {
  const journal = new ImportJournal(expoReplicaFiles, await directory(identity), accountKey(identity));
  const read = async (id: string, file: Source) => {
    const result = await connectionKeychain.readImportCsv(journal.directory(id), maxCsvBytes, file.size, file.hash ?? "");
    if ("error" in result) throw new ConnectionError("storage", { delivery: "unsent", serverCode: result.error });
    return result.csv;
  };
  const api = importApi(connection, identity, { directory: (id) => journal.directory(id), readCsv: read });
  const jobs = new ImportJobs(accountKey(identity), journal, {
    ...api,
    // An upload that ended, however it ended, may hold storage or have given it back.
    submit: (...upload) => api.submit(...upload).finally(() => storageChanged(identity)),
    context: engine.onlineWriteContext,
    // Also called once a job or its undo has finished.
    refresh: async (databaseId) => {
      storageChanged(identity);
      const { phase } = await engine.sync();
      if (databaseId && phase === "idle") await refreshDatabase?.(databaseId);
    },
    now: Date.now,
    key: (time) => uuid7(randomUUID(), time),
    id: randomUUID,
  });
  return {
    jobs,
    async pick(csv) {
      await jobs.load();
      const id = randomUUID();
      const target = await journal.prepare(id);
      if (!csv) storageChanged(identity);
      let keep = false;
      try {
        const picked = await connectionKeychain.pickImportFiles(
          target,
          csv ? csvExtensions : fileExtensions,
          csv ? 1 : maxUploadFiles,
          csv ? maxCsvBytes : maxUploadBytes,
        );
        if (!picked) return null;
        if ("error" in picked) return { ...picked, error: csv && picked.error === "uploadTooLarge" ? "csvTooLarge" : picked.error };
        const { files } = picked;
        const selectionError = !csv && fileSelectionError(files);
        if (selectionError) return { error: selectionError };
        let rows: string[][] | undefined;
        if (csv) {
          const result = readCsv(await read(id, files[0]!));
          if ("error" in result) return result;
          rows = result.rows;
        }
        // iOS providers write into the protected stage while their security scope is open.
        // Persist its directory entries before this selection can become a job.
        await expoReplicaFiles.sync(target);
        keep = true;
        return { id, files, rows };
      } finally {
        if (!keep) await journal.removeFiles(id);
      }
    },
    checkKeys: async (databaseId, { id, files }, signal) => checkKeys(connection.forAccount(identity), databaseId, await read(id, files[0]!), signal),
    discard: (id) => journal.removeFiles(id),
    countUnfinished: () => journal.countUnfinished(),
  };
}

export function openImports(identity: AccountIdentity, engine: SyncEngine, refreshDatabase?: RefreshDatabase) {
  const key = accountKey(identity);
  const state = engine.getSnapshot();
  if (state.phase === "paused" && state.reason === "account_recovery") return Promise.reject(new Error("The import account has ended."));
  let runtime = active.get(key);
  if (!runtime) {
    runtime = open(identity, engine, refreshDatabase).catch((error: unknown) => {
      active.delete(key);
      throw error;
    });
    active.set(key, runtime);
  }
  return runtime;
}

export async function countUnfinishedImports(identity: AccountIdentity) {
  const account = accountKey(identity);
  const runtime = await active.get(account);
  return runtime ? runtime.countUnfinished() : new ImportJournal(expoReplicaFiles, await directory(identity), account).countUnfinished();
}

export async function endImports(identity: AccountIdentity, preserve = false) {
  const key = accountKey(identity);
  const runtime = await active.get(key);
  if (runtime) {
    await runtime.jobs.end(preserve);
    active.delete(key);
  } else if (!preserve) {
    await expoReplicaFiles.remove(await directory(identity));
  }
}
