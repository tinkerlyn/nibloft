import { afterEach, expect, it, vi } from "vitest";
import fixtures from "../../../../packages/mobile-push-contract/test/fixtures/messages.json";
import type { WireTransport } from "../../src/connection/http";
import type { DeliveredNotification } from "../../modules/notifications";
import type { AccountIdentity } from "../../src/connection/types";
import { alertId } from "../../src/notifications/delivery";
import {
  allowNotifications,
  bindingEpoch,
  bindSender,
  notificationBindings,
  reserveBinding,
  retireBinding,
  retryNotificationCleanup,
} from "../../src/notifications/cleanup";
import type { PushRequest } from "../../src/notifications/protocol";

const { messages, now } = fixtures;
const fake = vi.hoisted(() => {
  const vault = new Map<string, string>();
  const keys = new Map<string, string>();
  const pending = new Set<string>();
  const delivered = new Map<string, DeliveredNotification>();
  return {
    vault,
    keys,
    pending,
    delivered,
    wire: vi.fn<WireTransport>(),
    deleteKey: vi.fn(async (slot: string) => {
      keys.delete(slot);
    }),
    removeDelivered: vi.fn(async (ids: string[]) => {
      for (const id of ids) delivered.delete(id);
    }),
  };
});

vi.mock("../../modules/connection-keychain", () => ({
  connectionKeychain: {
    readCredential: async (key: string) => fake.vault.get(key) ?? null,
    writeCredential: async (key: string, value: string) => {
      fake.vault.set(key, value);
    },
    removeCredential: async (key: string) => {
      fake.vault.delete(key);
    },
  },
}));
vi.mock("../../modules/notifications", () => ({
  notifications: {
    readKey: async (slot: string) => fake.keys.get(slot) ?? null,
    sign: async () => "signed",
    deleteKey: fake.deleteKey,
    scheduled: async () => [...fake.pending],
    delivered: async () => [...fake.delivered.values()],
    removeScheduled: async (ids: string[]) => {
      for (const id of ids) fake.pending.delete(id);
    },
    removeDelivered: fake.removeDelivered,
  },
}));
vi.mock("../../src/connection/runtime", () => ({
  nativeWireTransport: fake.wire,
  partitionId: async ({ userId }: AccountIdentity) => userId,
}));
vi.mock("../../src/storage/expo", () => ({}));

afterEach(() => {
  fake.vault.clear();
  fake.keys.clear();
  fake.pending.clear();
  fake.delivered.clear();
  fake.wire.mockReset();
  fake.deleteKey.mockClear();
  fake.removeDelivered.mockClear();
  vi.restoreAllMocks();
});

const partition = "left";
const origin = "https://relay.example.test";
const request: PushRequest = async () => ({ status: 204, body: "", headers: {} });

async function binding() {
  allowNotifications(partition);
  await reserveBinding(partition, origin);
  await bindSender(partition, messages.intent.instanceHandle, messages.intent.installationId);
  fake.keys.set(partition, messages.intent.installationId);
  fake.keys.set("right", messages.intent.instanceHandle);
  fake.pending.add(alertId(partition, "reminder_due:left-reminder"));
  fake.delivered.set("remote", { id: "remote", installationId: messages.intent.installationId });
  fake.delivered.set("right", { id: "right", installationId: messages.intent.instanceHandle });
}

it("persists offline cleanup, removes account alerts and erases the key only after proven relay revocation", async () => {
  const clock = vi.spyOn(Date, "now").mockReturnValue(now * 1000);
  await binding();
  fake.wire.mockRejectedValueOnce(new Error("offline"));
  await retireBinding(partition);
  expect([...fake.pending]).toEqual([]);
  expect([...fake.delivered.keys()]).toEqual(["right"]);
  await retryNotificationCleanup(new Map());
  expect((await notificationBindings())[0]).toMatchObject({ partition, retiring: true });
  expect(fake.keys.has(partition)).toBe(true);
  await expect(reserveBinding(partition, origin)).rejects.toThrow();
  await retryNotificationCleanup(new Map());
  expect(fake.wire).toHaveBeenCalledTimes(1);
  const server = vi.fn(request);
  fake.wire
    .mockResolvedValueOnce({ status: 200, body: JSON.stringify(messages.nonceIssued), headers: {} })
    .mockResolvedValueOnce({ status: 200, body: JSON.stringify(messages.revoked), headers: {} });
  clock.mockReturnValue((now + 31) * 1000);
  await retryNotificationCleanup(new Map([[partition, server]]));
  expect(server).toHaveBeenCalledWith("DELETE", "/registration", JSON.stringify(messages.prepare));
  expect(fake.wire.mock.calls.at(-1)?.[0]).toMatchObject({ url: origin + "/v1/installation/revoke/app", body: JSON.stringify(messages.revoke) });
  expect([...fake.keys.keys()]).toEqual(["right"]);
  expect(fake.vault.size).toBe(0);
});

it("resumes local key removal after the revocation receipt is durably recorded", async () => {
  await binding();
  await retireBinding(partition, true);
  fake.wire
    .mockResolvedValueOnce({ status: 200, body: JSON.stringify(messages.nonceIssued), headers: {} })
    .mockResolvedValueOnce({ status: 200, body: JSON.stringify(messages.revoked), headers: {} });
  fake.deleteKey.mockRejectedValueOnce(new Error("Keychain unavailable"));
  await expect(retryNotificationCleanup(new Map())).rejects.toThrow("Keychain unavailable");
  expect((await notificationBindings())[0]).toMatchObject({ relayDone: true, serverDone: true, alertsDone: true });
  expect(fake.keys.has(partition)).toBe(true);
  await retryNotificationCleanup(new Map());
  expect(fake.wire).toHaveBeenCalledTimes(2);
  expect(fake.keys.has(partition)).toBe(false);
  expect(await notificationBindings()).toEqual([]);
});

it("retries removal of delivered alerts before deleting the cleanup record", async () => {
  await binding();
  fake.removeDelivered.mockRejectedValueOnce(new Error("OS unavailable"));
  await retireBinding(partition, true);
  expect(fake.delivered.has("remote")).toBe(true);
  fake.wire
    .mockResolvedValueOnce({ status: 200, body: JSON.stringify(messages.nonceIssued), headers: {} })
    .mockResolvedValueOnce({ status: 200, body: JSON.stringify(messages.revoked), headers: {} });
  fake.removeDelivered.mockRejectedValueOnce(new Error("OS unavailable"));
  await retryNotificationCleanup(new Map());
  expect((await notificationBindings())[0]).toMatchObject({ keyDone: true, serverDone: true });
  expect(fake.delivered.has("remote")).toBe(true);
  await retryNotificationCleanup(new Map());
  expect([...fake.delivered.keys()]).toEqual(["right"]);
  expect(await notificationBindings()).toEqual([]);
});

it("refuses a sender without a reservation and pins the origin and both binding identifiers", async () => {
  allowNotifications(partition);
  const { installationId, instanceHandle: sender } = messages.intent;
  await expect(bindSender(partition, sender, installationId)).rejects.toThrow("Push binding unavailable");
  await reserveBinding(partition, origin);
  await expect(reserveBinding(partition, "https://different.example")).rejects.toThrow("Push binding unavailable");
  await bindSender(partition, sender, installationId);
  await expect(bindSender(partition, installationId, installationId)).rejects.toThrow("Push binding unavailable");
  await expect(bindSender(partition, sender, sender)).rejects.toThrow("Push binding unavailable");
  await retireBinding(partition);
  allowNotifications(partition);
  await expect(bindSender(partition, sender, installationId)).rejects.toThrow("Push binding unavailable");
});

it("invalidates old work immediately and refuses re-reservation even after the journal is erased", async () => {
  await binding();
  const epoch = bindingEpoch(partition);
  const vault = new Map(fake.vault);
  await retireBinding(partition);
  expect(bindingEpoch(partition)).toBe(epoch + 1);
  fake.vault.clear();
  await expect(reserveBinding(partition, origin)).rejects.toThrow("Push binding unavailable");
  for (const [slot, value] of vault) fake.vault.set(slot, value);
  await expect(bindSender(partition, messages.intent.instanceHandle, messages.intent.installationId)).rejects.toThrow("Push binding unavailable");
});

it("ignores an active journal entry and skips DELETE for a retiring reservation without an installation", async () => {
  const server = vi.fn(request);
  await binding();
  await retryNotificationCleanup(new Map([[partition, server]]));
  expect(server).not.toHaveBeenCalled();
  expect(fake.wire).not.toHaveBeenCalled();
  expect(fake.deleteKey).not.toHaveBeenCalled();
  fake.vault.clear();
  await reserveBinding(partition, origin);
  await retireBinding(partition);
  await retryNotificationCleanup(new Map([[partition, server]]));
  expect(server).not.toHaveBeenCalled();
  expect(await notificationBindings()).toEqual([]);
});

it.each([401, 404])("retains the journal until server DELETE confirms absence with %i", async (status) => {
  await binding();
  await retireBinding(partition);
  const server = vi.fn<PushRequest>().mockResolvedValueOnce({ status: 503, body: "", headers: {} }).mockResolvedValueOnce({ status, body: "", headers: {} });
  fake.wire
    .mockResolvedValueOnce({ status: 200, body: JSON.stringify(messages.nonceIssued), headers: {} })
    .mockResolvedValueOnce({ status: 200, body: JSON.stringify(messages.revoked), headers: {} });
  await retryNotificationCleanup(new Map([[partition, server]]));
  const records = await notificationBindings();
  expect(records).toMatchObject([{ partition, retiring: true, keyDone: true }]);
  expect(records[0]?.serverDone).toBeUndefined();
  await retryNotificationCleanup(new Map([[partition, server]]));
  expect(server).toHaveBeenCalledTimes(2);
  expect(await notificationBindings()).toEqual([]);
});
