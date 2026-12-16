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
    list: async () => ["Replica-v1", "audit-export-old", "audit-export-older"],
    remove,
  },
}));

it("cleans up only legacy audit exports on upgrade and tries each even if one is locked", async () => {
  remove.mockRejectedValueOnce(new Error("locked"));
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    await import("../../index");
    await vi.waitFor(() => expect(warn).toHaveBeenCalledWith("Audit export cleanup deferred"));
    expect(remove.mock.calls).toEqual([["/Application Support/audit-export-old"], ["/Application Support/audit-export-older"]]);
  } finally {
    warn.mockRestore();
  }
});
