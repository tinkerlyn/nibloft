import { beforeEach, expect, it, vi } from "vitest";
import type { AccountRecoveryReason } from "../../src/connection/client";
import type { AccountIdentity } from "../../src/connection/types";
import { accountKey } from "../../src/connection/types";
import { finishDeletedAccount } from "../../src/sync/native";

const mock = vi.hoisted(() => ({
  configure: vi.fn(),
  begin: vi.fn(async () => {}),
  finish: vi.fn(async () => true),
  endImports: vi.fn(async () => {}),
  count: vi.fn(async () => 2),
  retire: vi.fn(async () => {}),
  dismissDatabaseFile: vi.fn(async () => {}),
  replica: {},
  accounts: [] as unknown[],
}));

vi.mock("expo-crypto", () => ({ randomUUID: () => "unused" }));
vi.mock("../../modules/nibloft-core", () => ({ nibloftCore: { dismissDatabaseFile: mock.dismissDatabaseFile } }));
vi.mock("react-native", () => ({ AppState: { currentState: "active" } }));
vi.mock("../../src/account/recovery/flow", () => ({
  AccountRecovery: class {
    begin = mock.begin;
    finish = mock.finish;
    async getIntent() {
      return null;
    }
  },
}));
vi.mock("../../src/account/recovery/native", () => ({ fileJournal: () => ({}) }));
vi.mock("../../src/connection/runtime", () => ({
  connection: {
    configureAccountRecovery: mock.configure,
    configureAccountDeletion: vi.fn(),
    getSnapshot: () => ({ accounts: mock.accounts, profiles: [] }),
  },
  partitionId: async () => "account",
}));
vi.mock("../../src/storage/expo", () => ({
  expoReplicaFiles: {},
  replicaStorage: { registerUnsentWork() {}, open: async () => mock.replica },
}));
vi.mock("../../src/import/native", () => ({ countUnfinishedImports: mock.count, endImports: mock.endImports }));
vi.mock("../../src/notifications/cleanup", () => ({ retireAccountNotifications: mock.retire }));

const identity: AccountIdentity = { issuer: "https://nibloft.test", instanceId: "a".repeat(32), userId: "account" };
const beginRecovery = mock.configure.mock.calls[0]?.[0] as (target: AccountIdentity, reason: AccountRecoveryReason) => Promise<void>;
beforeEach(() => {
  mock.begin.mockClear();
  mock.finish.mockClear();
  mock.endImports.mockClear();
  mock.retire.mockClear();
  mock.dismissDatabaseFile.mockClear();
  mock.accounts = [{ identity, state: "signed_out", deletionIntent: "confirmed" }];
});

it.each(["session_expired", "needs_sign_in", "sign_out"] as const)("counts unfinished imports and stops the runtime on %s", async (reason) => {
  const preserve = reason !== "sign_out";
  await beginRecovery(identity, reason);
  expect(mock.dismissDatabaseFile).toHaveBeenCalledExactlyOnceWith(accountKey(identity));
  expect(mock.dismissDatabaseFile.mock.invocationCallOrder[0]).toBeLessThan(mock.begin.mock.invocationCallOrder[0]!);
  if (preserve) expect(mock.begin).toHaveBeenCalledExactlyOnceWith(reason, mock.replica, 2);
  // A sign-out is journaled before the steps that can fail, then again with the unfinished imports.
  else expect(mock.begin.mock.calls).toEqual([[reason], [reason, undefined, 2]]);
  expect(mock.endImports).toHaveBeenCalledExactlyOnceWith(identity, preserve);
  expect(mock.retire).toHaveBeenCalledExactlyOnceWith(identity);
});

it("fences imports before purging a deleted account", async () => {
  let entered!: () => void;
  let finishFence!: () => void;
  const atFence = new Promise<void>((resolve) => {
    entered = resolve;
  });
  const held = new Promise<void>((resolve) => {
    finishFence = resolve;
  });
  mock.endImports.mockImplementationOnce(async () => {
    entered();
    await held;
  });
  const deletion = finishDeletedAccount(identity, "account_deleted");
  await Promise.race([atFence, deletion]);
  expect(mock.begin).toHaveBeenCalledExactlyOnceWith("account_deleted", undefined, 2);
  expect(mock.endImports).toHaveBeenCalledExactlyOnceWith(identity);
  expect(mock.finish).not.toHaveBeenCalled();
  finishFence();
  await expect(deletion).resolves.toBe(true);
  expect(mock.finish).toHaveBeenCalledTimes(1);
});

const active = { identity, state: "online" };
it("leaves the work of an account that signed in again before the purge", async () => {
  mock.accounts = [active];
  await expect(finishDeletedAccount(identity, "account_deleted")).resolves.toBe(false);
  mock.accounts = [{ identity, state: "signed_out", deletionIntent: "confirmed" }];
  const deletion = finishDeletedAccount(identity, "account_deleted");
  mock.accounts = [active];
  await expect(deletion).resolves.toBe(false);
  for (const step of [mock.begin, mock.endImports, mock.finish]) expect(step).not.toHaveBeenCalled();
});
