import { useCallback, useEffect, useState, useSyncExternalStore } from "react";
import { connection } from "../../connection/runtime";
import type { AccountIdentity } from "../../connection/types";
import { checkStorageRetry } from "../../policy/member-storage";
import { listedSpace } from "../../policy/pending";
import type { Replica } from "../../storage";
import { replicaStorage } from "../../storage/expo";
import { openFileCellUploads, type FileCellRuntime } from "./native";
import { addHeldFileAgain, discardHeldFile, readHeldFiles, type KeptFile } from "./uploads";

/** Adding files requires private preparation and publication through the Files cell command. */
export function useFileCellsSupported(identity: AccountIdentity | undefined) {
  const read = useCallback(
    () =>
      !!identity &&
      connection
        .getSnapshot()
        .profiles.some(
          ({ profile }) =>
            profile.issuer === identity.issuer && profile.instanceId === identity.instanceId && profile.descriptor.operations.assets?.fileCellUpload === true,
        ),
    [identity],
  );
  return useSyncExternalStore(connection.subscribe, read, read);
}

/** Opens the account's upload runtime, which also resumes kept files after a relaunch. */
export function useFileCellRuntime(identity: AccountIdentity | undefined, enabled = true) {
  const [runtime, setRuntime] = useState<FileCellRuntime>();
  useEffect(() => {
    setRuntime(undefined);
    if (!identity || !enabled) return;
    let current = true;
    void openFileCellUploads(identity).then(
      (opened) => {
        if (current) setRuntime(opened);
      },
      () => undefined,
    );
    return () => {
      current = false;
    };
  }, [identity, enabled]);
  return runtime;
}

function useKept(runtime: FileCellRuntime | undefined, read: (runtime: FileCellRuntime) => Promise<KeptFile[]>, key: string) {
  const [files, setFiles] = useState<KeptFile[]>([]);
  useEffect(() => {
    setFiles([]);
    if (!runtime) return;
    let current = true;
    let version = 0;
    const refresh = () => {
      const mine = ++version;
      void read(runtime).then(
        (next) => {
          if (current && mine === version) setFiles(next);
        },
        () => undefined,
      );
    };
    const detach = runtime.uploads.subscribe(refresh);
    refresh();
    return () => {
      current = false;
      detach();
    };
    // `read` is keyed by `key`.
  }, [runtime, key]);
  return files;
}

/** Files kept for one cell, with their upload state. */
export function useKeptFiles(runtime: FileCellRuntime | undefined, databaseId: string | undefined, rowId: string | undefined, propertyId: string) {
  return useKept(
    databaseId && rowId ? runtime : undefined,
    (opened) => opened.uploads.forCell(databaseId!, rowId!, propertyId),
    JSON.stringify([databaseId, rowId, propertyId]),
  );
}

/** Refused files for Changes not sent. */
export function useRefusedFiles(runtime: FileCellRuntime | undefined) {
  return useKept(runtime, (opened) => opened.uploads.refused(), "refused");
}

/**
 * Files whose cell edit the server refused, for Changes not sent with Add again and Discard. Read from the account's
 * replica, not the upload runtime, so it works before the runtime opens and on a server without resumable uploads.
 * `loaded` stays false until the first read, so the generic list can leave cell edits out until then. If the replica
 * cannot be opened or read, `loaded` turns true with `failed` set: other held edits stay listed, and the generic list
 * offers no Replace for a cell edit that writes files (`writesFileCell`).
 */
export function useHeldFileEdits(identity: AccountIdentity, runtime: FileCellRuntime | undefined) {
  const [state, setState] = useState<{ replica?: Replica; files: KeptFile[]; loaded: boolean; failed?: boolean }>({ files: [], loaded: false });
  useEffect(() => {
    setState({ files: [], loaded: false });
    let current = true;
    let detach: (() => void) | undefined;
    void replicaStorage.open({ canonicalOrigin: identity.issuer, instanceId: identity.instanceId, accountId: identity.userId }).then(
      (replica) => {
        if (!current) return;
        let version = 0;
        const refresh = () => {
          const mine = ++version;
          void readHeldFiles(replica).then(
            (files) => {
              if (current && mine === version) setState({ replica, files, loaded: true });
            },
            () => {
              if (current && mine === version) setState({ replica, files: [], loaded: true, failed: true });
            },
          );
        };
        detach = replica.subscribe(({ changes }) => {
          if (changes.some((change) => change.table === "database_file_uploads" || change.table === "sync_outbox")) refresh();
        });
        refresh();
      },
      () => {
        if (current) setState({ files: [], loaded: true, failed: true });
      },
    );
    return () => {
      current = false;
      detach?.();
    };
  }, [identity]);
  const { replica, files, loaded, failed = false } = state;
  return {
    files,
    loaded,
    failed,
    async addAgain(id: string) {
      if (!replica) return;
      const file = files.find((entry) => entry.id === id);
      if (file?.heldReason === "storage_limit") {
        await checkStorageRetry(connection, identity, await replica.readSnapshot((tx) => listedSpace(tx, file.databaseId)));
      }
      if (await addHeldFileAgain(replica, id)) runtime?.run();
    },
    async discard(id: string) {
      if (replica) await discardHeldFile(replica, id);
    },
  };
}
