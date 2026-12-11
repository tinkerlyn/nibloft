import { connectionKeychain } from "../../modules/connection-keychain";
import { notifications } from "../../modules/notifications";
import { nativeWireTransport, partitionId } from "../connection/runtime";
import type { AccountIdentity } from "../connection/types";
import { Queue } from "../storage/transaction";
import { expoReplicaFiles, replicaStorage } from "../storage/expo";
import { accountLayout, child } from "../storage/layout";
import { removeAccountAlerts } from "./delivery";
import { registration, type PushRequest } from "./protocol";
import { relayTransport } from "./relay";
import { revokeAtRelay } from "./revoke";
import { clearPushTables } from "./store";

type Binding = {
  partition: string;
  installationId?: string;
  sender?: string;
  relayOrigin: string;
  retiring?: true;
  serverDone?: true;
  relayDone?: true;
  keyDone?: true;
  alertsDone?: true;
  retryAt?: number;
};

const key = "notification-bindings-v1";
const queue = new Queue();
const blocked = new Set<string>();
const epochs = new Map<string, number>();
const nowSeconds = () => Math.floor(Date.now() / 1000);

async function load(): Promise<Binding[]> {
  const data = await connectionKeychain.readCredential(key);
  return data ? (JSON.parse(data) as Binding[]) : [];
}

async function save(bindings: Binding[]) {
  if (bindings.length) await connectionKeychain.writeCredential(key, JSON.stringify(bindings));
  else await connectionKeychain.removeCredential(key);
}

async function update(partition: string, work: (binding?: Binding) => Binding | undefined) {
  return queue.add(async () => {
    const bindings = await load();
    const previous = bindings.find((item) => item.partition === partition);
    const next = work(previous);
    if (next !== previous) await save([...bindings.filter((item) => item !== previous), ...(next ? [next] : [])]);
    return next;
  });
}

export const bindingEpoch = (partition: string) => epochs.get(partition) ?? 0;
export const bindingBlocked = (partition: string) => blocked.has(partition);
export function allowNotifications(partition: string) {
  blocked.delete(partition);
}

export function notificationBindings() {
  return queue.add(load);
}

export async function reserveBinding(partition: string, origin: string) {
  await update(partition, (item) => {
    if (blocked.has(partition) || item?.retiring || (item && item.relayOrigin !== origin)) throw new Error("Push binding unavailable");
    return item ?? { partition, relayOrigin: origin };
  });
}

export async function bindSender(partition: string, sender: string, installationId: string) {
  await update(partition, (item) => {
    if (
      blocked.has(partition) ||
      !item ||
      item.retiring ||
      (item.sender && item.sender !== sender) ||
      (item.installationId && item.installationId !== installationId)
    )
      throw new Error("Push binding unavailable");
    return { ...item, sender, installationId };
  });
}

export async function retireBinding(partition: string, ended = false) {
  if (!blocked.has(partition)) {
    blocked.add(partition);
    epochs.set(partition, bindingEpoch(partition) + 1);
  }
  const item = await update(partition, (item) => ({
    ...(item ?? { partition, relayOrigin: "" }),
    retiring: true,
    ...(ended && { serverDone: true }),
  }));
  if (notifications) {
    await removeAccountAlerts(notifications, partition, item?.installationId)
      .then(() => update(partition, (current) => current && { ...current, alertsDone: true }))
      .catch(() => undefined);
  }
}

/** Runs before account recovery can remove the replica. Remote work is drained independently. */
export async function retireAccountNotifications(account: AccountIdentity) {
  const partition = await partitionId(account);
  await retireBinding(partition, true);
  const identity = { canonicalOrigin: account.issuer, instanceId: account.instanceId, accountId: account.userId };
  if (!(await expoReplicaFiles.exists(accountLayout(child(child(await expoReplicaFiles.root(), "accounts"), partition)).directory))) return;
  await clearPushTables(await replicaStorage.open(identity));
}

let cleanup: Promise<void> | undefined;
export function retryNotificationCleanup(servers: ReadonlyMap<string, PushRequest>) {
  cleanup ??= drain(servers).finally(() => {
    cleanup = undefined;
  });
  return cleanup;
}

async function drain(servers: ReadonlyMap<string, PushRequest>) {
  if (!notifications) return;
  const native = notifications;
  for (const item of await notificationBindings()) {
    if (!item.retiring) continue;
    const { partition, sender, installationId } = item;
    if (!item.alertsDone) {
      await removeAccountAlerts(native, partition, installationId)
        .then(() => update(partition, (current) => current && { ...current, alertsDone: true }))
        .catch(() => undefined);
    }
    const server = servers.get(partition);
    if (!item.serverDone && server && installationId) {
      const response = await server("DELETE", registration, JSON.stringify({ installationId })).catch(() => undefined);
      if (response && [204, 401, 404].includes(response.status)) await update(partition, (current) => current && { ...current, serverDone: true });
    }
    const now = nowSeconds();
    if (!item.relayDone && (!item.retryAt || item.retryAt <= now)) {
      let revoked = !sender || !installationId;
      let delay = 30;
      if (sender && installationId) {
        const result = await revokeAtRelay(
          relayTransport(item.relayOrigin, nativeWireTransport),
          { sender, installationId },
          {
            read: () => native.readKey(partition),
            sign: (bytes) => native.sign(partition, bytes),
          },
        ).catch(() => undefined);
        if (result) {
          revoked = result.revoked;
          delay = result.retrySeconds;
        }
      }
      if (revoked) {
        await update(partition, (current) => current && { ...current, relayDone: true });
      } else {
        await update(partition, (current) => current && { ...current, retryAt: now + delay });
      }
    }
    const latest = await update(partition, (current) => current);
    if (latest?.relayDone && !latest.keyDone) {
      await native.deleteKey(partition);
      await update(partition, (current) => current && { ...current, keyDone: true });
    }
    await update(partition, (current) => (current?.keyDone && current.alertsDone && (current.serverDone || !installationId) ? undefined : current));
  }
}
