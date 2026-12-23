import { afterEach, expect, it, vi } from "vitest";
import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { fixture, generation } from "./fixtures";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

const roots: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const root of roots.splice(0)) await removeTestTempDir(root);
});

/** A running queue on a replica that holds downloaded pages. Waking the queue is observed, not carried out. */
async function device() {
  const root = makeTestTempDir("nibloft-cover-queue-");
  roots.push(root);
  const f = await fixture(root);
  f.network("offline");
  await f.queue.settled();
  const woken = vi.spyOn(f.queue, "wake").mockImplementation(() => {});
  const { write: realWrite, readSnapshot: realSnapshot } = f.replica;
  const real = { write: realWrite.bind(f.replica), readSnapshot: realSnapshot.bind(f.replica) };
  /** A downloaded page, with its manifest listed and not due, holding the attachments in `assets`. */
  const download = (id: string, assets: string[] = []) =>
    real.write(function* (tx) {
      yield* tx.run(
        { table: "download_pages", key: id },
        "INSERT INTO download_pages(page_id, kind, generation, version, body, bytes, manifest, manifest_due) VALUES (?, 'document', ?, '1', x'', 0, 1, 0)",
        [id, generation],
      );
      for (const asset of assets) {
        yield* tx.run({ table: "download_assets", key: id }, "INSERT INTO download_assets(page_id, asset_id, size, verified) VALUES (?, ?, 1, 1)", [id, asset]);
      }
    });
  /** One batch of sidebar revisions: each page's saved cover is the value given. */
  const covers = (revisions: Record<string, string>) =>
    real.write(function* (tx) {
      for (const [id, cover] of Object.entries(revisions)) {
        const observation = { session: "s", generation, target: { id, fields: { cover: { value: { cover: cover }, revision: "r" } } } };
        yield* tx.run({ table: "sidebar_revisions", key: id }, "INSERT INTO sidebar_revisions(page_id, session, generation, observation) VALUES (?, 's', ?, ?)", [
          id,
          generation,
          JSON.stringify(observation),
        ]);
      }
    });
  const due = async () =>
    (await f.replica.read<{ page_id: string }>("SELECT page_id FROM download_pages WHERE manifest_due = 1 ORDER BY page_id")).map(({ page_id }) => page_id);
  const quiet = () => new Promise((resolve) => setTimeout(resolve, 50));
  return { f, real, woken, download, covers, due, quiet };
}

it("takes no writer turn for a batch of cover changes when no page is due", async () => {
  const { f, woken, download, covers, due, quiet } = await device();
  await download("held", ["a1"]);
  await download("plain");
  const write = vi.spyOn(f.replica, "write");
  // One cover is already downloaded; the other saved cover is no attachment at all.
  const snapshot = vi.spyOn(f.replica, "readSnapshot");
  await covers({ held: "/api/attachments/a1", plain: "gradient:ocean" });
  await quiet();
  expect(snapshot).toHaveBeenCalled();
  expect(write.mock.calls.length).toBe(0);
  expect(woken).not.toHaveBeenCalled();
  expect(await due()).toEqual([]);
  await f.close();
});

it("takes one writer turn for a batch where a page is due, and marks only that page", async () => {
  const { f, woken, download, covers, due, quiet } = await device();
  await download("held", ["a1"]);
  await download("missing", ["a1"]);
  await download("unrelated");
  const write = vi.spyOn(f.replica, "write");
  await covers({ held: "/api/attachments/a1", missing: "/api/attachments/a2" });
  await vi.waitFor(() => expect(woken).toHaveBeenCalledTimes(1));
  await quiet();
  expect(write).toHaveBeenCalledTimes(1);
  expect(await due()).toEqual(["missing"]);
  await f.close();
});

it("marks nothing and does not wake the queue when the picture arrived between the read and the write", async () => {
  const { f, real, woken, download, covers, due, quiet } = await device();
  await download("late");
  const write = vi.spyOn(f.replica, "write");
  // The read says the page is due; the picture is downloaded before the writer turn starts.
  const snapshot = f.replica.readSnapshot.bind(f.replica);
  vi.spyOn(f.replica, "readSnapshot").mockImplementation(async (work, options) => {
    const hint = await snapshot(work, options);
    expect(hint).toEqual(["late"]);
    await real.write((tx) => tx.run({ table: "download_assets", key: "late" }, "INSERT INTO download_assets(page_id, asset_id, size, verified) VALUES ('late', 'a9', 1, 1)"));
    return hint;
  });
  write.mockClear();
  await covers({ late: "/api/attachments/a9" });
  await vi.waitFor(() => expect(write).toHaveBeenCalledTimes(1));
  await quiet();
  expect(await due()).toEqual([]);
  expect(woken).not.toHaveBeenCalled();
  await f.close();
});
