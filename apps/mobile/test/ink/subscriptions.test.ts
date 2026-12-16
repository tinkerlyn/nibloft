import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, it, vi } from "vitest";
import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { FileInkSync } from "../../src/ink/sync/annotations";
import { SurfaceInkSync } from "../../src/ink/sync/surface";
import { ReplicaManager } from "../../src/storage/manager";
import { catalog, identity, page, space } from "../downloads/fixtures";
import { nodeFiles, nodeSql } from "../storage/node-driver";

vi.mock("expo-crypto", () => ({ getRandomValues: vi.fn() }));

it.each([
  ["surface", "whiteboard"],
  ["file", "file"],
] as const)("subscribes to an empty %s like React does before the first pull", async (kind, pageType) => {
  const root = await mkdtemp(join(tmpdir(), "ink-store-"));
  const replica = await new ReplicaManager(nodeSql, nodeFiles(root)).open(identity);
  try {
    await catalog(replica, [space(), { ...page("new"), pageType }]);
    const engine =
      kind === "surface"
        ? new SurfaceInkSync(replica, "new", { manifest: vi.fn(), items: vi.fn(), ops: vi.fn() })
        : new FileInkSync(replica, "new", { incarnation: vi.fn(), read: vi.fn(), write: vi.fn() });
    // useSyncExternalStore invokes both callbacks without a receiver.
    const { subscribe, getSnapshot } = engine;
    const initial = getSnapshot();
    expect(getSnapshot()).toBe(initial);
    const changed = vi.fn();
    const removed = vi.fn();
    const unsubscribe = subscribe(changed);
    subscribe(removed)();
    vi.spyOn(replica, "readSnapshot").mockRejectedValueOnce(new Error("storage busy"));
    await expect(engine.load()).rejects.toThrow("storage busy");
    expect(getSnapshot()).toBe(initial);
    expect(changed).not.toHaveBeenCalled();
    await engine.load();
    expect(removed).not.toHaveBeenCalled();
    expect(changed).toHaveBeenCalledOnce();
    expect(getSnapshot()).not.toBe(initial);
    expect(getSnapshot().items).toEqual([]);
    expect(getSnapshot()).toBe(getSnapshot());
    unsubscribe();
  } finally {
    await replica.close();
    await removeTestTempDir(root);
  }
});
