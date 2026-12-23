import { randomBytes } from "node:crypto";
import { describe, expect, it, vi } from "vitest";
import { apiError } from "../../../src/connection/errors";
import { finishSearchPurges } from "../../../src/search/indexing";
import { purgeBatchSize } from "../../../src/search/migration";
import { selection } from "../../database/fixture";
import { scanReplica } from "./replica-scan";
import { filesNow, rowsDevice, SERVER } from "./row-fixture";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

vi.mock("expo-crypto", () => ({
  getRandomValues: (bytes: Uint8Array) => {
    bytes.set(randomBytes(bytes.length));
    return bytes;
  },
}));

type Rows = Awaited<ReturnType<typeof rowsDevice>>;

/** The rows' bodies are indexed: their text is in the search entries, and in the files. */
async function expectIndexed(d: Rows, ids: readonly string[]) {
  for (const id of ids) {
    expect((await d.searchEntries(id)).map(({ source }) => source)).toContain("document");
    expect(await filesNow(d.root, SERVER + id)).not.toEqual([]);
  }
}

/**
 * After the removal worker, with no write or checkpoint in between: no table and no file holds the ended rows' text,
 * and the row that kept access still has its own. A row body has no search_pages row, so the FTS index never held its
 * words and no index rewrite (`optimize`) is owed for it: only the log scrub.
 */
async function expectGone(d: Rows, ended: readonly string[], kept: string) {
  await finishSearchPurges(d.replica);
  for (const id of ended) {
    expect(await filesNow(d.root, SERVER + id), id).toEqual([]);
    expect(await scanReplica(d.replica, [SERVER + id]), id).toEqual([]);
    expect(await d.searchEntries(id)).toEqual([]);
  }
  expect(await d.replica.read("SELECT 1 FROM replica_log_scrub")).toEqual([]);
  expect(await d.readable(kept)).toBe(true);
  expect(await filesNow(d.root, SERVER + kept)).toEqual(["replica.sqlite"]);
}

describe("a database row's indexed body, once its access ends", () => {
  it("one row removed by a batch: its entries are deleted in the batch's write, and the log is scrubbed", async () => {
    const d = await rowsDevice(["r1", "r2"], { search: true });
    await expectIndexed(d, ["r1", "r2"]);
    await d.remove("r1");
    expect(await d.searchEntries("r1")).toEqual([]);
    // The FTS index never held a row's words: nothing marked it for a rewrite.
    expect(await d.replica.read("SELECT 1 FROM search_scrub")).toEqual([]);
    await expectGone(d, ["r1"], "r2");
  });

  it("two rows removed by one batch: their retired entries' deletion owes the log scrub the worker pays", async () => {
    const d = await rowsDevice(["r1", "r2", "r3"], { search: true });
    await expectIndexed(d, ["r1", "r2", "r3"]);
    await d.remove("r1", "r2");
    // Retired, not deleted: their text stays in the entries until the worker deletes them.
    expect((await d.searchEntries("r1")).map(({ source }) => source)).toEqual(["retired"]);
    expect(await d.replica.read("SELECT 1 FROM search_scrub")).toEqual([]);
    await expectGone(d, ["r1", "r2"], "r3");
  });

  it("the database's projection refused with 403 and two indexed rows: the same", async () => {
    const d = await rowsDevice(["r1", "r2"], { search: true });
    await expectIndexed(d, ["r1", "r2"]);
    d.projection.fault(() => {
      throw apiError(403, { error: "forbidden" });
    });
    d.projection.next([]);
    expect(await d.model.refresh(selection)).toBe("unavailable");
    expect((await d.searchEntries("r1")).map(({ source }) => source)).toEqual(["retired"]);
    await finishSearchPurges(d.replica);
    for (const id of ["r1", "r2"]) {
      expect(await filesNow(d.root, SERVER + id), id).toEqual([]);
      expect(await scanReplica(d.replica, [SERVER + id]), id).toEqual([]);
    }
    expect(await d.replica.read("SELECT 1 FROM replica_log_scrub")).toEqual([]);
  });

  it("one row whose body has more entries than a purge batch: retired alone, then deleted and scrubbed", async () => {
    const d = await rowsDevice(["r1", "r2"], { search: true, long: ["r1"] });
    expect((await d.searchEntries("r1")).length).toBeGreaterThan(purgeBatchSize);
    await expectIndexed(d, ["r1", "r2"]);
    await d.remove("r1");
    expect(new Set((await d.searchEntries("r1")).map(({ source }) => source))).toEqual(new Set(["retired"]));
    await expectGone(d, ["r1"], "r2");
  });
});
