import { expect, it, vi } from "vitest";
import type { RecoveryIntent } from "../../src/account/recovery/flow";
import type { AccountRecoveryReason } from "../../src/connection/client";
import type { AccountIdentity } from "../../src/connection/types";
import type { DatabaseTransport } from "../../src/database/model";
import type { Replica } from "../../src/storage";
import { openAccountDatabaseModel } from "../../src/sync/native";
import { dataset, device, fakeProjection, follow, selection } from "../database/fixture";
import { testIdentity } from "../storage/storage.corpus";

const mocks = vi.hoisted(() => ({
  configure: vi.fn(),
  open: vi.fn<() => Promise<Replica>>(),
  transport: vi.fn<() => DatabaseTransport>(),
  save: vi.fn<(intent: RecoveryIntent) => Promise<void>>(),
}));

vi.mock("expo-crypto", () => ({ randomUUID: () => "unused" }));
vi.mock("react-native", () => ({ AppState: { currentState: "active" } }));
vi.mock("../../src/account/recovery/native", () => ({ fileJournal: () => ({ load: async () => null, save: mocks.save }) }));
vi.mock("../../src/connection/runtime", () => ({
  connection: { configureAccountRecovery: mocks.configure, getSnapshot: () => ({ accounts: [], profiles: [] }) },
  partitionId: async () => "account",
}));
vi.mock("../../src/database/model/wire", () => ({ databaseTransport: mocks.transport }));
vi.mock("../../src/storage/expo", () => ({ replicaStorage: { registerUnsentWork() {}, open: mocks.open } }));
vi.mock("../../src/import/native", () => ({ countUnfinishedImports: async () => 0, endImports: async () => {} }));
vi.mock("../../src/notifications/cleanup", () => ({ retireAccountNotifications: async () => {} }));

const beginRecovery = mocks.configure.mock.calls[0]?.[0] as (target: AccountIdentity, reason: AccountRecoveryReason) => Promise<void>;

it("hides the native database view as soon as its account session starts ending", async () => {
  const { canonicalOrigin, accountId, instanceId } = testIdentity;
  const identity: AccountIdentity = { issuer: canonicalOrigin, userId: accountId, instanceId };
  const server = fakeProjection(dataset(1, 5));
  const d = await device(server.transport);
  mocks.open.mockResolvedValue(d.replica);
  mocks.transport.mockReturnValue(server.transport);
  let atSave!: () => void;
  let resumeSave!: () => void;
  const saving = new Promise<void>((resolve) => {
    atSave = resolve;
  });
  const held = new Promise<void>((resolve) => {
    resumeSave = resolve;
  });
  mocks.save.mockImplementation(async () => {
    atSave();
    await held;
  });
  try {
    const model = await openAccountDatabaseModel(identity);
    await follow(model);
    const view = model.openView(selection);
    try {
      expect(await view.readRow("row-0")).toBeDefined();
      const ending = beginRecovery(identity, "session_expired");
      try {
        await Promise.race([saving, ending]);
        expect(await d.replica.read("SELECT reason FROM sync_recovery")).toEqual([]);
        expect(await view.readRow("row-0")).toBeUndefined();
      } finally {
        resumeSave();
        await ending;
      }
      expect(await d.replica.read("SELECT reason FROM sync_recovery")).toEqual([{ reason: "session_expired" }]);
    } finally {
      view.close();
    }
  } finally {
    await d.close();
  }
});
