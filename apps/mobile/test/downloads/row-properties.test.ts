import { afterEach, expect, it, vi } from "vitest";
import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { ConnectionError } from "../../src/connection/errors";
import { clearDatabaseProjections } from "../../src/database/model/purge";
import { DatabaseReplica } from "../../src/database/model/replica";
import { selectionKey } from "../../src/database/model/selection";
import type { RowFrame } from "../../src/database/model/types";
import { freeSpaceFloor, refreshAfter } from "../../src/downloads/model";
import { DownloadFenced } from "../../src/downloads/store";
import { amount, fakeProjection, property, row, selection } from "../database/fixture";
import { nodeSql } from "../storage/node-driver";
import { cacheCopy, catalog, fixture, generation, hash, now, page, space } from "./fixtures";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

const database = { ...page(selection.databaseId), kind: "database" as const };
const report = { ...page("report"), kind: "row" as const, parentId: database.id };
const scope = { ...selection, rowId: report.id };
const pin = { kind: "page", id: report.id } as const;
const schema = { type: "schema", databaseId: database.id, role: "full", properties: [amount] } as const;
const standard = { type: "presentation", databaseId: database.id, version: 0, document: null } as const;
const localRow = row(report.id, null, { amount: 4 });
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function setup({ hidden = false, pageType = null }: { hidden?: boolean; pageType?: typeof report.pageType } = {}) {
  const root = makeTestTempDir("nibloft-row-properties-");
  cleanup.push(() => removeTestTempDir(root));
  const f = await fixture(root);
  cleanup.push(f.close);
  const target = { ...report, pageType, parentId: hidden ? null : report.parentId };
  await catalog(f.replica, [space(), database, target, { ...report, id: "sibling" }, page("cached")]);
  const selected: RowFrame = { ...localRow, row: { ...localRow.row, pageType: pageType ?? "document" } };
  const entry = { ...schema, properties: [...schema.properties] };
  const projection = fakeProjection([entry, standard, selected]);
  projection.generation(generation);
  const transport = { session: vi.fn(async () => "session"), page: vi.fn(projection.transport.page) };
  const db = new DatabaseReplica(f.replica, transport);
  f.wire.bodies = new Map(f.wire.bodies).set("database", db.downloadAdapter());
  const pinAndWait = async () => {
    await f.queue.pin(pin, true);
    await f.queue.settled();
  };
  return {
    ...f,
    root,
    transport,
    projection,
    db,
    pinAndWait,
    entry,
    selected,
    status: () => f.queue.getSnapshot().pages.get(report.id)?.readiness,
    selections: () =>
      f.replica.read<{ key: string; bytes: number; download_owned: number }>(
        "SELECT key, bytes + coalesce(length(CAST(state AS BLOB)), 0) AS bytes, download_owned FROM database_selections",
      ),
  };
}

it("reuses readable parent coverage and makes no row or sibling request for an explicit row pin", async () => {
  const f = await setup();
  f.projection.snapshot(database.id, [f.entry, standard, f.selected, row("sibling", report.id, { amount: 10 })]);
  await f.db.follow(selection);
  expect(await f.db.refresh(selection)).toBe("current");
  f.transport.page.mockClear();
  await f.pinAndWait();
  expect(f.status()).toEqual({ status: "ready" });
  expect(f.transport.page).not.toHaveBeenCalled();
  expect(f.calls.bodies).toEqual([report.id]);
  expect(f.calls.manifests).toEqual([report.id]);
});

it("refreshes an individual pin after reusing an unpinned parent's properties", async () => {
  const f = await setup();
  f.projection.snapshot(database.id, [f.entry, standard, f.selected, row("sibling", report.id, { amount: 10 })]);
  await f.db.follow(selection);
  expect(await f.db.refresh(selection)).toBe("current");
  f.transport.page.mockClear();
  await f.pinAndWait();
  expect(f.transport.page).not.toHaveBeenCalled();
  f.projection.snapshot(database.id, [f.entry, standard, row(report.id, null, { amount: 42 })]);
  f.projection.next([], 2);
  f.network("offline");
  f.tick(refreshAfter);
  await f.queue.settled();
  f.session(false);
  f.network("online");
  await f.queue.settled();
  expect(f.transport.page).not.toHaveBeenCalled();
  f.session(true);
  await f.queue.settled();
  expect(f.transport.page.mock.calls.map(([target]) => target)).toEqual([scope]);
  expect(await f.replica.read(
    "SELECT body->>'$.row.values.amount' AS amount FROM database_frames WHERE selection = ? AND kind = 'row'",
    [selectionKey(scope)],
  )).toEqual([{ amount: 42 }]);
  expect(f.status()).toEqual({ status: "ready" });
  const scoped = (await f.selections()).find(({ key }) => key === selectionKey(scope));
  expect(f.queue.getSnapshot().pages.get(report.id)?.copy).toMatchObject({
    readiness: { status: "ready" },
    updatedAt: now + refreshAfter,
    used: scoped!.bytes + 2,
  });
  f.tick(refreshAfter);
  await f.queue.settled();
  expect(f.queue.getSnapshot().pages.get(report.id)?.copy.updatedAt).toBe(now + refreshAfter);
});

it("suspends a refused row original across a cold reopen without touching an independent original", async () => {
  const f = await setup();
  const bytes = Uint8Array.of(1, 2, 3);
  const original = (id: string) => ({ id, size: bytes.length, hash: hash(bytes), reason: null });
  f.wire.manifest = async ({ pageId }) => [original(pageId === report.id ? "embedded" : "unrelated")];
  f.wire.chunk = async () => ({ bytes, restart: false });
  const sibling = { ...selection, rowId: "sibling" };
  f.projection.snapshot(database.id, [f.entry, standard, row("sibling", null, { amount: 10 })]);
  await f.db.follow(sibling);
  expect(await f.db.refresh(sibling)).toBe("current");
  f.projection.snapshot(database.id, [f.entry, standard, f.selected]);
  await f.queue.pin({ kind: "page", id: "cached" }, true);
  await f.pinAndWait();
  expect(await f.queue.readAsset(report.id, "embedded")).toBeTruthy();
  expect(await f.queue.readAsset("cached", "unrelated")).toBeTruthy();
  f.transport.page.mockRejectedValueOnce(new ConnectionError("api_error", {
    status: 409, serverCode: "database_projection_reset", reason: "grants_changed",
  }));
  const stop = f.replica.subscribe(({ changes }) => {
    if (changes.some(({ table }) => table === "database_frames")) f.network("offline");
  });
  f.tick(refreshAfter);
  await f.queue.settled();
  stop();
  expect(await f.replica.read("SELECT DISTINCT selection FROM database_frames")).toEqual([{ selection: selectionKey(sibling) }]);
  const onDenial = await f.queue.readAsset(report.id, "embedded");
  expect(await f.queue.readAsset("cached", "unrelated")).toBeTruthy();
  f.queue.stop();
  await f.replica.close();
  const reopened = await fixture(f.root);
  cleanup.push(reopened.close);
  reopened.network("offline");
  await reopened.queue.settled();
  expect([onDenial, await reopened.queue.readAsset(report.id, "embedded")]).toEqual([null, null]);
  expect(await reopened.queue.readAsset("cached", "unrelated")).toBeTruthy();
});

it("fences an in-flight manifest at row grant reset and accepts a fresh manifest for a still-authorized original", async () => {
  const f = await setup();
  const bytes = Uint8Array.of(1, 2, 3);
  const original = { id: "embedded", size: bytes.length, hash: hash(bytes), reason: null };
  f.wire.manifest = async () => [original];
  const chunk = vi.fn(async () => ({ bytes, restart: false }));
  f.wire.chunk = chunk;
  await f.pinAndWait();
  const path = await f.queue.readAsset(report.id, original.id);
  expect(path).toBeTruthy();
  const read = f.transport.page.getMockImplementation()!;
  f.wire.manifest = vi.fn(async (): Promise<(typeof original)[]> => {
    throw new ConnectionError("offline");
  }).mockImplementationOnce(async () => {
    f.transport.page.mockRejectedValue(new ConnectionError("offline")).mockRejectedValueOnce(new ConnectionError("api_error", {
      status: 409, serverCode: "database_projection_reset", reason: "grants_changed",
    }));
    await expect(f.db.refresh(scope)).rejects.toMatchObject({ code: "offline" });
    return [original, { ...original, id: "late" }];
  });
  await f.replica.write((tx) =>
    tx.run({ table: "download_pages" }, "UPDATE download_pages SET manifest_due = 1 WHERE page_id = ?", [report.id]),
  );
  f.queue.wake();
  await f.queue.settled();
  expect(await f.replica.read("SELECT asset_id, grant_pending FROM download_assets")).toEqual([{ asset_id: original.id, grant_pending: 1 }]);
  expect(await f.queue.readAsset(report.id, original.id)).toBeNull();
  f.transport.page.mockImplementation(read);
  f.wire.manifest = async () => [original];
  f.tick(2001);
  await f.queue.settled();
  expect(await f.queue.readAsset(report.id, original.id)).toBe(path);
  expect(await f.queue.readAsset(report.id, "late")).toBeNull();
  expect(chunk).toHaveBeenCalledOnce();
});

it("acquires an explicit pin after the inherited source grant is released", async () => {
  const f = await setup();
  f.projection.snapshot(database.id, [f.entry, standard, f.selected, row("sibling", report.id, {})]);
  await f.queue.pin({ kind: "space", id: "w" }, true);
  await f.queue.settled();
  expect(f.transport.page.mock.calls.every(([target]) => target.rowId === undefined)).toBe(true);
  await f.pinAndWait();
  await f.queue.pin({ kind: "space", id: "w" }, false);
  f.projection.snapshot(database.id, [f.entry, standard, f.selected]);
  f.transport.page.mockClear();
  await f.db.unfollow(selection);
  await f.queue.settled();
  expect(f.transport.page.mock.calls.map(([target]) => target)).toEqual([scope]);
  expect(f.status()).toEqual({ status: "ready" });
  expect(await f.selections()).toMatchObject([{ key: selectionKey(scope), download_owned: 1 }]);
  await f.queue.pin(pin, false);
  await f.queue.settled();
  expect(await f.selections()).toEqual([]);
  expect(f.queue.getSnapshot().account.used).toBe(0);
});

it.each(["budget", "free_space"] as const)("reserves row properties under %s pressure without discarding the body", async (reason) => {
  const f = await setup();
  if (reason === "budget") await f.queue.settings({ budget: 4 });
  else f.disk(freeSpaceFloor + 4);
  await f.pinAndWait();
  expect(await f.selections()).toEqual([]);
  expect(await f.queue.readDocument(report.id)).toBeTruthy();
  expect(f.status()).toEqual({ status: "incomplete", reason });
  if (reason === "budget") await f.queue.settings({ budget: f.queue.getSnapshot().pinnedBytes });
  else {
    f.disk(freeSpaceFloor + f.queue.getSnapshot().pinnedBytes);
    await f.queue.retry(report.id);
  }
  await f.queue.settled();
  const [stored] = await f.selections();
  expect(stored?.key).toBe(selectionKey(scope));
  expect(f.queue.getSnapshot().account.used).toBe(2 + stored!.bytes);
  expect(f.status()).toEqual({ status: "ready" });
  expect(f.calls.bodies).toEqual([report.id]);
});

it("can reclaim an evictable body to fit the selected row properties", async () => {
  const f = await setup();
  await f.pinAndWait();
  const [initial] = await f.selections();
  await f.queue.pin(pin, false);
  await f.queue.settled();
  await cacheCopy(f, "cached", now);
  expect(await f.queue.readDocument("cached")).toBeTruthy();
  await f.queue.settings({ budget: initial!.bytes + 2 });
  await f.pinAndWait();
  expect(await f.queue.readDocument("cached")).toBeNull();
  expect(f.status()).toEqual({ status: "ready" });
  expect(f.queue.getSnapshot().account.used).toBe(initial!.bytes + 2);
});

it("never guesses a hidden parent", async () => {
  const f = await setup({ hidden: true });
  await f.pinAndWait();
  expect(f.transport.session).not.toHaveBeenCalled();
  expect(await f.queue.readDocument(report.id)).toBeTruthy();
  expect(f.status()).toEqual({ status: "incomplete", reason: "dependency_unavailable" });
});

it("keeps typed properties while a missing notebook body adapter prevents readiness", async () => {
  const f = await setup({ pageType: "notebook" });
  await f.pinAndWait();
  expect(await f.selections()).toMatchObject([{ key: selectionKey(scope), download_owned: 1 }]);
  expect(f.calls.bodies).toEqual([]);
  expect(f.status()).toEqual({ status: "incomplete", reason: "body_unavailable" });
});

it("keeps a Files cell incomplete when the authorized manifest omits its object", async () => {
  const f = await setup();
  f.entry.properties.push(property("file", "file"));
  f.projection.snapshot(database.id, [f.entry, standard, row(report.id, null, { amount: 4, file: [{ id: "outside", name: "Outside.txt" }] })]);
  await f.pinAndWait();
  expect(f.calls.chunks).toEqual([]);
  expect(f.calls.manifests.every((id) => id === report.id)).toBe(true);
  expect(await f.queue.readAsset(report.id, "outside")).toBeNull();
  expect(f.status()).toEqual({ status: "incomplete", reason: "dependency_unavailable" });
});

it.each(["unpin", "retry", "delete"] as const)("fences a paged continuation and response after %s", async (action) => {
  const f = await setup();
  f.projection.pageLength(1);
  let fenced = false;
  f.transport.page.mockImplementationOnce(async (...args) => {
    const result = await f.projection.transport.page(...args);
    if (action === "unpin") await f.queue.pin(pin, false);
    else if (action === "retry") await f.queue.retry(report.id);
    else await catalog(f.replica, [space(), database], "2");
    try {
      await args[6]?.();
    } catch (error) {
      fenced = error instanceof DownloadFenced;
    }
    return result;
  });
  await f.pinAndWait();
  expect(fenced).toBe(true);
  if (action === "retry") {
    expect(f.transport.page.mock.calls.map(([target, , , cursor]) => [target, !!cursor])).toEqual([
      [scope, false],
      [scope, false],
      [scope, true],
      [scope, true],
    ]);
    expect(f.status()).toEqual({ status: "ready" });
  } else {
    expect(f.transport.page).toHaveBeenCalledOnce();
    expect((await f.selections()).every(({ bytes }) => bytes === 0)).toBe(true);
  }
});

it("rolls back a row stage when unpin waits behind the native commit", async () => {
  const opened = vi.spyOn(nodeSql, "open");
  const f = await setup();
  const writer = await opened.mock.results[0]!.value;
  const commit = writer.commitGuarded;
  let removal: Promise<void> | undefined;
  vi.spyOn(writer, "commitGuarded").mockImplementation(async (check) => {
    if (!removal && f.replica.isCommitting(new Set(["database_frames"]))) removal = f.queue.pin(pin, false);
    await commit(check);
  });
  await f.pinAndWait();
  expect(removal).toBeDefined();
  await removal;
  expect(await f.selections()).toEqual([]);
  expect(await f.replica.read("SELECT key FROM database_frames")).toEqual([]);
  expect(f.queue.getSnapshot().account.used).toBe(0);
});

it("keeps a newer foreground result when the background response arrives late", async () => {
  const f = await setup();
  f.transport.page.mockImplementationOnce(async (...args) => {
    const staged = await f.projection.transport.page(...args);
    f.projection.snapshot(database.id, [f.entry, standard, row(report.id, null, { amount: 99 })]);
    f.projection.next([], 2);
    await f.db.followForViewing(scope);
    expect(await f.db.refresh(scope)).toBe("current");
    return staged;
  });
  await f.pinAndWait();
  expect(f.status()).toEqual({ status: "ready" });
  expect(await f.replica.read("SELECT body->>'$.row.values.amount' AS amount FROM database_frames WHERE kind = 'row'")).toEqual([{ amount: 99 }]);
  await f.queue.pin(pin, false);
  await f.queue.settled();
  expect(await f.selections()).toMatchObject([{ key: selectionKey(scope), download_owned: 0 }]);
});

it("updates only the row scope and preserves the document and independently authorized data on refusal", async () => {
  const f = await setup();
  await f.pinAndWait();
  f.projection.nextFrames([row(report.id, null, { amount: 12 })]);
  f.tick(refreshAfter);
  await f.queue.settled();
  expect(f.transport.page.mock.calls.map(([target, mode]) => [target, mode])).toEqual([
    [scope, "projection"],
    [scope, "changes"],
  ]);
  expect(await f.replica.read("SELECT body->>'$.row.values.amount' AS amount FROM database_frames WHERE kind = 'row'")).toEqual([{ amount: 12 }]);
  await f.db.follow({ ...selection, rowId: "sibling" });
  f.transport.page.mockRejectedValueOnce(new ConnectionError("malformed", { status: 404 }));
  f.tick(refreshAfter);
  await f.queue.settled();
  expect(await f.selections()).toMatchObject([{ key: selectionKey(scope), bytes: 0 }, { key: selectionKey({ ...selection, rowId: "sibling" }) }]);
  expect(await f.queue.readDocument(report.id)).toBeTruthy();
  expect(f.status()).toEqual({ status: "incomplete", reason: "dependency_unavailable" });
});

it.each(["foreign row", "wrong schema", "wrong type", "missing presentation"] as const)("rejects a scoped response with a %s", async (failure) => {
  const f = await setup();
  const frames =
    failure === "foreign row"
      ? [f.entry, standard, f.selected, row("sibling", null, {})]
      : failure === "wrong schema"
        ? [{ ...f.entry, databaseId: "foreign" }, standard, f.selected]
        : failure === "missing presentation"
          ? [f.entry, f.selected]
          : [f.entry, standard, { ...f.selected, row: { ...f.selected.row, pageType: "notebook" as const } }];
  f.projection.snapshot(database.id, frames);
  await f.pinAndWait();
  expect(await f.selections()).toEqual([]);
  expect(await f.queue.readDocument(report.id)).toBeTruthy();
  expect(f.status()).toEqual({ status: "incomplete", reason: "integrity" });
});

it("rechecks the selected row manifest when a refreshed Files cell adds an attachment", async () => {
  const f = await setup();
  const bytes = Uint8Array.of(1, 2, 3);
  f.entry.properties.push(property("file", "file"));
  f.projection.snapshot(database.id, [f.entry, standard, f.selected]);
  let granted = false;
  f.wire.manifest = vi.fn(async () => (granted ? [{ id: "evidence", size: bytes.length, hash: hash(bytes), reason: null }] : []));
  f.wire.chunk = vi.fn(async () => ({ bytes, restart: false }));
  await f.pinAndWait();
  expect(f.status()).toEqual({ status: "ready" });
  expect(f.wire.manifest).toHaveBeenCalledOnce();
  granted = true;
  f.projection.nextFrames([row(report.id, null, { amount: 4, file: [{ id: "evidence", name: "Evidence.txt" }] })]);
  f.tick(refreshAfter);
  await f.queue.settled();
  expect(f.wire.manifest).toHaveBeenCalledTimes(2);
  expect(f.wire.chunk).toHaveBeenCalledOnce();
  expect(await f.queue.readAsset(report.id, "evidence")).not.toBeNull();
  expect(f.status()).toEqual({ status: "ready" });
});

it.each(["session", "generation"] as const)("keeps the body and rejects properties from another %s", async (boundary) => {
  const f = await setup();
  if (boundary === "session") f.transport.session.mockResolvedValue("different-session");
  else f.projection.generation("a".repeat(32));
  await f.pinAndWait();
  expect(await f.selections()).toEqual([]);
  expect(await f.queue.readDocument(report.id)).toBeTruthy();
  expect(f.status()?.status).toBe("incomplete");
});

it("fences an in-flight row without a registration when database grants are reset", async () => {
  const f = await setup();
  const other = { databaseId: "independent" };
  await f.db.follow(other);
  f.transport.page.mockImplementationOnce(async (...args) => {
    const staged = await f.projection.transport.page(...args);
    await f.replica.write(clearDatabaseProjections);
    f.transport.page.mockRejectedValueOnce(new ConnectionError("offline"));
    await expect(async () => args[6]?.()).rejects.toBeInstanceOf(DownloadFenced);
    return staged;
  });
  await f.pinAndWait();
  expect(f.transport.page).toHaveBeenCalledTimes(2);
  expect(await f.selections()).toMatchObject([{ key: selectionKey(other), bytes: 0 }]);
  expect(await f.queue.readDocument(report.id)).toBeTruthy();
});
