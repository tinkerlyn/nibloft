import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { expect, it } from "vitest";
import { indexEntries } from "../../src/search/indexing";
import { querySearch } from "../../src/search/query";
import type { PageFrame } from "../../src/sync/types";
import { catalog, fixture, generation, page } from "../downloads/fixtures";

const item = (id: string, workspace: string, at: string, options: Partial<PageFrame> = {}): PageFrame => ({
  ...page(id, workspace),
  title: "Quartz " + id,
  library: { createdAt: at, updatedAt: at, createdByName: "Identical display name", updatedByName: null },
  ...options,
});

it("applies saved-search filters inside the index, uses signed scope, and fails closed on unknown author IDs", async () => {
  const temp = makeTestTempDir("nibloft-library-search-filters-");
  const f = await fixture(temp);
  const recent = new Date(Date.now() - 3_600_000).toISOString();
  const old = "2001-01-02T00:00:00.000Z";
  const pages = [
    item("new", "one", recent),
    item("old", "one", old),
    item("other-space", "two", recent),
    item("db-one", "one", old, { kind: "database" }),
    item("db-two", "one", old, { kind: "database" }),
    item("row-one", "one", recent, { kind: "row", parentId: "db-one" }),
    item("row-two", "one", old, { kind: "row", parentId: "db-two" }),
  ];
  try {
    await catalog(f.replica, pages);
    await f.replica.write(function* (tx) {
      yield* tx.run(
        { table: "database_selections" },
        "INSERT INTO database_selections(key, database_id, session, generation, state) VALUES ('selection', 'db-one', 'session', ?, '{}')",
        [generation],
      );
      yield* tx.run(
        { table: "database_frames" },
        "INSERT INTO database_frames(selection, key, kind, subject, source, body, bytes) VALUES ('selection', 'row-one', 'row', 'row-one', 'db-one', ?, 1)",
        [JSON.stringify({ row: { createdBy: "real-author" } })],
      );
      yield* indexEntries(tx, { pageId: "new", kind: "annotation" }, [{ key: "note", text: "Quartz file only", locator: { file: "verified-file" } }]);
    });
    const results = async (filters: NonNullable<Parameters<typeof querySearch>[2]>["filters"], q = "Quartz") =>
      (await querySearch(f.replica, q, { filters })).hits.map(({ id }) => id);
    expect(await results({ workspaceId: "one", kind: "page" })).toEqual(["old", "new"]);
    expect(await results({ kind: "database" })).toEqual(["db-one", "db-two"]);
    expect(await results({ databaseId: "db-one", kind: "row" })).toEqual(["row-one"]);
    expect(await results({ authorId: "real-author" })).toEqual(["row-one"]);
    expect(await results({ authorId: "Identical display name" })).toEqual([]);
    expect(await results({ kind: "page", editedSince: "1d" })).toEqual(["new", "other-space"]);
    expect(await results({ kind: "page", workspaceId: "one", editedSince: "2001-01-01" }, "")).toEqual(["new", "old"]);
    // File names and file text are not on the device (named exception in src/search/README.md): a Files search with
    // words finds nothing, and the response says why.
    expect(await results({ kind: "file" }, "Quartz file")).toEqual([]);
    expect((await querySearch(f.replica, "Quartz file", { filters: { kind: "file" } })).filesNotOnDevice).toBe(true);
    expect((await querySearch(f.replica, "", { filters: { kind: "file" } })).filesNotOnDevice).toBe(true);
    expect((await querySearch(f.replica, "Quartz", { filters: { kind: "page" } })).filesNotOnDevice).toBeUndefined();
    expect(await results({ kind: "page" }, "Quartz file")).toEqual([]);
    await catalog(
      f.replica,
      pages.filter(({ id }) => id !== "row-one"),
      "2",
    );
    expect(await results({ databaseId: "db-one", kind: "row" })).toEqual([]);
  } finally {
    await f.close();
    await removeTestTempDir(temp);
  }
});
