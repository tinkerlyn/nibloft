import { createHash } from "node:crypto";
import { expect, it, onTestFinished } from "vitest";
import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { outOfRoom } from "../../src/downloads/messages";
import { catalog, fixture, page, space } from "./fixtures";

/** An open item whose section "Files" holds more than the storage limit of this iPad allows. */

const size = 1024 * 1024;
const files = Array.from({ length: 8 }, (_, at) => {
  const bytes = Buffer.alloc(size, 65 + at);
  return { id: `f${at}`, bytes, hash: createHash("sha256").update(bytes).digest("hex") };
});

it("keeps the files that fit, says what is in the way of the others, and gets them after the limit was raised", async () => {
  const root = makeTestTempDir("nibloft-page-files-budget-");
  const wire = {
    async manifest() {
      return files.map(({ id, hash }) => ({ id, hash, size, reason: null }));
    },
    async chunk(_: unknown, asset: { id: string }, offset: number, length: number) {
      const { bytes } = files.find(({ id }) => id === asset.id)!;
      return { bytes: bytes.subarray(offset, offset + length), restart: false };
    },
  };
  const f = await fixture(root, { wire: wire as never });
  onTestFinished(async () => {
    await f.close();
    await removeTestTempDir(root);
  });
  const here = async () => (await Promise.all(files.map(({ id }) => f.queue.readAsset("item", id)))).filter(Boolean).length;
  const readiness = () => f.queue.getSnapshot().pages.get("item")!.readiness;
  await catalog(f.replica, [space(), page("item")]);
  await f.queue.settings({ budget: 4.5 * size });
  f.queue.viewPage("item");
  await f.queue.settled();
  expect(await here()).toBe(4);
  expect(outOfRoom(readiness())).toBe("mobileDownloads.budgetPaused");
  // Tapping one of the others and waiting changes nothing: only the limit does.
  await f.queue.recordOpen("item");
  f.tick(24 * 60 * 60_000);
  await f.queue.settled();
  expect(await here()).toBe(4);
  expect(outOfRoom(readiness())).toBe("mobileDownloads.budgetPaused");
  await f.queue.settings({ budget: 64 * size });
  await f.queue.settled();
  expect(await here()).toBe(8);
  expect(outOfRoom(readiness())).toBeUndefined();
}, 40_000);
