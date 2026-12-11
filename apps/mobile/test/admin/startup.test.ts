import { expect, it, vi } from "vitest";

const remove = vi.hoisted(() => vi.fn().mockResolvedValue(undefined));

vi.mock("../../src/runtime/install", () => ({}));
vi.mock("../../src/navigation/MobileApp", () => ({ MobileApp: vi.fn() }));
vi.mock("expo", () => ({ registerRootComponent: vi.fn() }));
vi.mock("react-native", () => ({ AppState: { addEventListener: vi.fn() } }));
vi.mock("../../src/storage/expo", () => ({
  replicaStorage: { initialize: async () => [] },
  expoReplicaFiles: {
    root: async () => "/Application Support/Replica-v1",
    list: async () => ["Replica-v1", "audit-export-from-killed-app"],
    remove,
  },
}));

it("sweeps audit exports from a killed app at startup", async () => {
  await import("../../index");
  await vi.waitFor(() => expect(remove).toHaveBeenCalledExactlyOnceWith("/Application Support/audit-export-from-killed-app"));
});
