import { CryptoDigestAlgorithm, digest } from "expo-crypto";
import { AppState } from "react-native";
import { connectionKeychain } from "../../modules/connection-keychain";
import { connection } from "../connection/runtime";
import { newUuid } from "../ink/sync/uuid";
import { accountKey, type AccountIdentity } from "../connection/types";
import { expoReplicaFiles, replicaStorage } from "../storage/expo";
import { getRecoverySnapshot, openAccountDatabaseModel, openDocumentDrafts, subscribeRecovery } from "../sync/native";
import { pdfDownloader, supportsPdf } from "./pdf";
import { DownloadQueue } from "./queue";
import { surfaceDownloaders } from "./surfaces";
import { downloadWire } from "./wire";

const running = new Map<string, { users: Set<(queue?: DownloadQueue) => void>; stop: () => void; queue?: DownloadQueue }>();

export function observeAccountDownloads(identity: AccountIdentity, update: (queue?: DownloadQueue) => void) {
  const key = accountKey(identity);
  let current = running.get(key);
  if (!current) {
    const users = new Set<(queue?: DownloadQueue) => void>();
    const account = () => connection.getSnapshot().accounts.find((entry) => accountKey(entry.identity) === key);
    let pathAvailable = connectionKeychain.downloadNetwork().available;
    const network = () => active && pathAvailable && account()?.state === "online" ? "online" : "offline";
    let lastNetwork: ReturnType<typeof network>;
    let active = AppState.currentState !== "background";
    let stopped = false;
    let opening = false;
    let updateBodies: (() => void) | undefined;
    let retry: ReturnType<typeof setTimeout> | undefined;
    const allowed = () => {
      const current = account();
      return (
        !!current &&
        !current.recoveryPending &&
        !["signed_out", "needs_sign_in", "server_identity_changed", "upgrade_required"].includes(current.state) &&
        !getRecoverySnapshot().some((entry) => accountKey(entry.identity) === key)
      );
    };
    const check = () => {
      if (stopped) return;
      if (!allowed()) {
        if (entry.queue) {
          updateBodies = undefined;
          entry.queue.stop();
          entry.queue = undefined;
          for (const user of users) user();
        }
        return;
      }
      if (entry.queue) {
        const next = network();
        if (next !== lastNetwork) {
          lastNetwork = next;
          entry.queue.environmentChanged();
        }
        return updateBodies?.();
      }
      if (opening) return;
      clearTimeout(retry);
      opening = true;
      void openAccountDatabaseModel(identity)
        .then(async (model) => {
          const replica = await replicaStorage.open({ canonicalOrigin: identity.issuer, instanceId: identity.instanceId, accountId: identity.userId });
          // The Document sender and the editing session share this record of the account's Document requests.
          const { requests } = await openDocumentDrafts(identity);
          if (stopped || !allowed()) return;
          const adapters = [model.downloadAdapter(), ...surfaceDownloaders(replica, connection, identity)];
          const pdf = pdfDownloader(replica, connection, identity);
          const fileBodies = () => (supportsPdf(connection, identity) ? [pdf] : []);
          const digestBytes = async (bytes: Uint8Array) =>
            Array.from(new Uint8Array(await digest(CryptoDigestAlgorithm.SHA256, new Uint8Array(bytes))), (byte) => byte.toString(16).padStart(2, "0")).join(
              "",
            );
          const wire = downloadWire(connection, identity, [...adapters, ...fileBodies()], undefined, digestBytes, requests);
          const queue = new DownloadQueue(replica, {
            wire,
            now: Date.now,
            freeBytes: async () => connectionKeychain.downloadFreeBytes(),
            randomId: expoReplicaFiles.randomId,
            newId: () => newUuid(),
            digest: expoReplicaFiles.digest,
            fingerprint: expoReplicaFiles.fingerprint,
            network,
            account: allowed,
          });
          updateBodies = () => {
            if (supportsPdf(connection, identity) === (wire.bodies.get("file") === pdf)) return;
            const file = downloadWire(connection, identity, fileBodies()).bodies.get("file")!;
            wire.bodies = new Map(wire.bodies).set("file", file);
            queue.wake();
          };
          lastNetwork = network();
          entry.queue = queue;
          for (const user of users) user(queue);
          queue.wake();
        })
        .catch(() => {
          if (!stopped && allowed()) retry = setTimeout(check, 3_000);
        })
        .finally(() => {
          opening = false;
        });
    };
    const unsubscribe = connection.subscribe(check);
    const recovery = subscribeRecovery(check);
    const path = connectionKeychain.addListener("connectionPathChanged", (state) => {
      pathAvailable = state.available;
      check();
      if (state.available) entry.queue?.wake();
    });
    const app = AppState.addEventListener("change", (state) => {
      active = state === "active";
      check();
    });
    const entry = {
      users,
      queue: undefined as DownloadQueue | undefined,
      stop: () => {
        stopped = true;
        clearTimeout(retry);
        entry.queue?.stop();
        unsubscribe();
        recovery();
        path.remove();
        app.remove();
      },
    };
    current = entry;
    running.set(key, entry);
    check();
  }
  current.users.add(update);
  update(current.queue);
  return () => {
    current.users.delete(update);
    if (!current.users.size) {
      current.stop();
      running.delete(key);
    }
  };
}
