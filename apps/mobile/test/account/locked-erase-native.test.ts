import { beforeEach, expect, it, vi } from "vitest";
import type { RecoveryIntent } from "../../src/account/recovery/flow";
import type { AccountIdentity } from "../../src/connection/types";
import { getRecoverySnapshot, recoveryAction, startAccountSync } from "../../src/sync/native";

const mock = vi.hoisted(() => ({
  intent: null as unknown,
  confirmed: vi.fn(async (_identity: unknown) => false),
  finishDeletion: vi.fn(async (_identity: unknown) => true),
  settleDeletion: vi.fn(async (_identity: unknown): Promise<number | undefined> => undefined),
  signOut: vi.fn(async (_identity: unknown) => true),
  deletionConfirmed: undefined as undefined | (() => Promise<boolean>),
  finishFromRecovery: undefined as undefined | (() => Promise<void>),
  finish: vi.fn(async () => true),
  exportable: vi.fn(async () => true),
  reconcile: vi.fn(async (): Promise<unknown> => null),
  credentialToRetire: vi.fn(async (_state: unknown) => false),
  accounts: [] as unknown[],
  listeners: new Set<() => void>(),
}));
vi.mock("expo-crypto", () => ({ randomUUID: () => "unused" }));
vi.mock("../../modules/nibloft-core", () => ({ nibloftCore: {} }));
vi.mock("react-native", () => ({ AppState: { currentState: "active", addEventListener: () => ({ remove() {} }) } }));
vi.mock("../../src/account/recovery/flow", () => ({
  AccountRecovery: class {
    constructor(_manager: unknown, _identity: unknown, _journal: unknown, deletionConfirmed: () => Promise<boolean>, finishDeletion: () => Promise<void>) {
      mock.deletionConfirmed = deletionConfirmed;
      mock.finishFromRecovery = finishDeletion;
    }
    getIntent = async () => mock.intent;
    credentialToRetire = mock.credentialToRetire;
    finish = mock.finish;
    hasExportableWork = mock.exportable;
    reconcile = mock.reconcile;
  },
}));
vi.mock("../../src/account/recovery/native", () => ({ fileJournal: () => ({}) }));
vi.mock("../../src/connection/runtime", () => ({
  connection: {
    configureAccountRecovery() {},
    confirmsAccountDeletion: mock.confirmed,
    finishAccountDeletion: mock.finishDeletion,
    settleAccountDeletion: mock.settleDeletion,
    signOut: mock.signOut,
    initialize: async () => {},
    getSnapshot: () => ({ accounts: mock.accounts, profiles: [] }),
    subscribe: (listener: () => void) => {
      mock.listeners.add(listener);
      return () => mock.listeners.delete(listener);
    },
    subscribeAuthorization: () => () => {},
    subscribeBearerRenewal: () => () => {},
  },
  onConnectionPathChanged: () => ({ remove() {} }),
  partitionId: async () => "account",
}));
vi.mock("../../src/storage/expo", () => ({
  expoReplicaFiles: { root: async () => "/", remove: async () => {} },
  replicaStorage: { registerUnsentWork() {}, initialize: async () => {} },
}));
vi.mock("../../src/import/native", () => ({ countUnfinishedImports: async () => 0, endImports: async () => {} }));
vi.mock("../../src/notifications/cleanup", () => ({ retireAccountNotifications: async () => {} }));

const identity: AccountIdentity = { issuer: "https://notes.example.test", instanceId: "1".repeat(32), userId: "deleted-account" };
const locked: RecoveryIntent = { reason: "account_deleted", phase: "choice", locked: true };
const finish = async () => {
  mock.intent = null;
};
const publish = (accounts: unknown[]) => {
  mock.accounts = accounts;
  for (const listener of mock.listeners) listener();
};

beforeEach(() => {
  mock.intent = locked;
  mock.confirmed.mockClear();
  mock.finishDeletion.mockReset().mockImplementation(async () => {
    publish([]);
    return true;
  });
  mock.confirmed.mockResolvedValue(false);
  mock.settleDeletion.mockReset().mockResolvedValue(undefined);
  mock.credentialToRetire.mockClear();
  mock.signOut.mockClear();
  mock.exportable.mockReset().mockResolvedValue(true);
  mock.reconcile.mockReset().mockImplementation(async () => mock.intent);
  mock.finish.mockReset();
  mock.accounts = [{ identity, state: "needs_sign_in", deletedElsewhere: true }];
});

it("asks the connection about exactly this account and shows the locked choice", async () => {
  expect(await recoveryAction(identity, async () => {})).toBeUndefined();
  expect(getRecoverySnapshot()).toEqual([{ identity, phase: "choice", unfinishedImports: undefined, locked: true }]);
  mock.confirmed.mockResolvedValue(true);
  expect(await mock.deletionConfirmed!()).toBe(true);
  expect(mock.confirmed.mock.calls).toEqual([[identity]]);
  expect(mock.finishDeletion).not.toHaveBeenCalled();
  await mock.finishFromRecovery!();
  expect(mock.finishDeletion.mock.calls).toEqual([[identity]]);
});

const unreadable = () => Promise.reject(new Error("Unreadable"));
it.each<[string, () => Promise<boolean>, true | undefined]>([
  ["says so when an export would have nothing in it", async () => false, true],
  ["offers the export while something can be exported", async () => true, undefined],
  ["does not claim that there is nothing to export when that can't be read", unreadable, undefined],
])("%s", async (_name, exportable, nothingToExport) => {
  mock.exportable.mockImplementation(exportable);
  await recoveryAction(identity, async () => {});
  expect(getRecoverySnapshot()[0]?.nothingToExport).toBe(nothingToExport);
});

it("offers nothing while the exportable work can't be read, and asks again", async () => {
  vi.useFakeTimers();
  try {
    mock.exportable.mockImplementationOnce(unreadable);
    await recoveryAction(identity, async () => {});
    expect(getRecoverySnapshot()).toEqual([{ identity, phase: "choice", unfinishedImports: undefined, locked: true, unchecked: true }]);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(getRecoverySnapshot()).toEqual([{ identity, phase: "choice", unfinishedImports: undefined, locked: true }]);
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mock.finish).toHaveBeenCalledTimes(1);
  } finally {
    vi.useRealTimers();
  }
});

it.each([
  ["marks a choice whose lock wasn't known", { reason: "sign_out", phase: "choice" }, locked, true],
  ["drops the mark of a choice that is unlocked", locked, { reason: "sign_out", phase: "choice" }, undefined],
  ["closes a discard confirmation whose work locked", { reason: "sign_out", phase: "confirm" }, locked, true],
] as const)("%s, as the person comes back to it", async (_name, stored, reconciled, mark) => {
  mock.intent = stored;
  mock.reconcile.mockResolvedValue(reconciled);
  await recoveryAction(identity, async () => {});
  expect(getRecoverySnapshot()).toHaveLength(1);
  expect(getRecoverySnapshot()[0]).toMatchObject({ phase: "choice" });
  expect(getRecoverySnapshot()[0]?.locked).toBe(mark);
  expect(getRecoverySnapshot()[0]?.unchecked).toBeUndefined();
});

it.each([
  ["locked", true],
  ["unlocked", undefined],
] as const)("keeps the last known answer, %s, and says it is unchecked when the locks can't be read", async (_name, mark) => {
  vi.useFakeTimers();
  try {
    mock.intent = { reason: "sign_out", phase: "choice", ...(mark && { locked: mark }) };
    mock.reconcile.mockImplementation(unreadable);
    await recoveryAction(identity, async () => {});
    expect(getRecoverySnapshot()[0]).toMatchObject({ phase: "choice", unchecked: true });
    expect(getRecoverySnapshot()[0]?.locked).toBe(mark);
    expect(mock.exportable).not.toHaveBeenCalled();
    // A failed retry is not the last one.
    mock.finish.mockRejectedValueOnce(new Error("Unreadable"));
    await vi.advanceTimersByTimeAsync(5_000);
    mock.reconcile.mockImplementation(async () => mock.intent);
    await vi.advanceTimersByTimeAsync(5_000);
    expect(getRecoverySnapshot()[0]?.unchecked).toBeUndefined();
  } finally {
    vi.useRealTimers();
  }
});

it("removes the notice when nothing was left to decide", async () => {
  await recoveryAction(identity, async () => {});
  expect(getRecoverySnapshot()).toHaveLength(1);
  mock.reconcile.mockImplementation(async () => (mock.intent = null));
  expect(await recoveryAction(identity, async () => {})).toBeUndefined();
  expect(getRecoverySnapshot()).toEqual([]);
});

it("tells the person that the account is gone when recovery had already removed it", async () => {
  expect(
    await recoveryAction(identity, async () => {
      mock.intent = null;
      mock.accounts = [];
    }),
  ).toBe("deleted");
});

it("claims only the removal here when a sign-in found the account again while it was removed", async () => {
  const entry = { identity, state: "signed_out", deletionIntent: "confirmed" };
  mock.accounts = [entry];
  expect(
    await recoveryAction(identity, async () => {
      mock.intent = null;
      publish([{ ...entry, deletionDisproved: true }]);
      publish([]);
    }),
  ).toBe("removed");
  expect(mock.listeners.size).toBe(0);
});

it("claims only the removal here when nothing says any more whether the account was deleted", async () => {
  mock.accounts = [];
  expect(await recoveryAction(identity, finish)).toBe("removed");
});

it("says nothing about a deletion when the account is signed in again as its removal ends", async () => {
  mock.accounts = [{ identity, state: "signed_out", deletionIntent: "confirmed" }];
  mock.finishDeletion.mockImplementationOnce(async () => {
    publish([]);
    publish([{ identity, state: "online" }]);
    return true;
  });
  expect(await recoveryAction(identity, finish)).toBeUndefined();
});

it("removes the entry of a deletion requested here once nothing is left, also when it no longer counts", async () => {
  mock.accounts = [{ identity, state: "signed_out", deletionIntent: "confirmed", deletionDisproved: true }];
  expect(await recoveryAction(identity, finish)).toBe("removed");
  expect(mock.finishDeletion.mock.calls).toEqual([[identity]]);
});

it("does not say that the account is gone when it signed in again before its recovery finished", async () => {
  mock.intent = { reason: "account_deleted_recovered", phase: "choice", locked: true };
  mock.accounts = [{ identity, state: "online" }];
  mock.finishDeletion.mockResolvedValueOnce(false);
  expect(await recoveryAction(identity, finish)).toBeUndefined();
  expect(getRecoverySnapshot()).toEqual([]);
});

it("settles an open question about the deletion again later, and leaves its credential alone", async () => {
  mock.accounts = [{ identity, state: "needs_sign_in", deletionUnsettled: true }];
  mock.intent = { reason: "session_revoked", phase: "purge" };
  mock.finish.mockResolvedValue(false);
  mock.settleDeletion.mockResolvedValueOnce(1);
  const stop = startAccountSync();
  try {
    await vi.waitFor(() => expect(mock.settleDeletion.mock.calls).toEqual([[identity], [identity]]), { timeout: 3_000 });
    await vi.waitFor(() => expect(mock.finish).toHaveBeenCalled());
    expect(mock.credentialToRetire.mock.calls).toEqual([["needs_sign_in"]]);
    expect(mock.signOut).not.toHaveBeenCalled();
  } finally {
    stop();
  }
});

it("removes the deleted account's entry once its locked work is erased", async () => {
  mock.confirmed.mockResolvedValue(true);
  expect(await recoveryAction(identity, finish)).toBe("deleted");
  expect(mock.finishDeletion.mock.calls).toEqual([[identity]]);
  expect(getRecoverySnapshot()).toEqual([]);
});

it.each(["sign_out", "session_revoked", "account_deleted"] as const)("keeps the account's entry after %s without a confirmed deletion", async (reason) => {
  mock.intent = { reason, phase: "choice" };
  expect(await recoveryAction(identity, finish)).toBeUndefined();
  expect(mock.finishDeletion).not.toHaveBeenCalled();
});

it.each([
  { name: "shows nothing more once a launch finishes an interrupted erase", phase: "erase", finished: true },
  { name: "shows the choice again when a launch puts the erase back to it", phase: "erase", finished: false },
  { name: "shows nothing more when a launch finishes any other removal", phase: "purge", finished: true },
] as const)("$name, and leaves the entry to recovery", async ({ phase, finished }) => {
  mock.intent = { reason: "session_revoked", phase, locked: true };
  mock.finish.mockImplementation(async () => {
    mock.intent = finished ? null : locked;
    return finished;
  });
  const stop = startAccountSync();
  try {
    await vi.waitFor(() => expect(mock.finish).toHaveBeenCalledTimes(1));
    await vi.waitFor(() => expect(getRecoverySnapshot()).toHaveLength(finished ? 0 : 1));
    await new Promise((resolve) => setTimeout(resolve, 0));
    expect(mock.finishDeletion).not.toHaveBeenCalled();
  } finally {
    stop();
  }
});
