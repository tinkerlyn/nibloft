import { randomBytes } from "node:crypto";
import { cp, rm } from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import { pendingDocumentEdits } from "../../../src/document/edit/access";
import { readShownDocument } from "../../../src/document/edit/shown";
import { ReplicaManager } from "../../../src/storage/manager";
import { purgeConfirmedPermanentDelete, withCatalogRead } from "../../../src/sync/catalog";
import { pendingSyncWork } from "../../../src/sync/outbox";
import { selection } from "../../database/fixture";
import { identity, page } from "../../downloads/fixtures";
import type { PageFrame } from "../../../src/sync/types";
import { nodeFiles, nodeSql } from "../../storage/node-driver";
import { cleanup } from "./access-fixture";
import { scanReplica } from "./replica-scan";
import { database, DB, SERVER } from "./row-fixture";
import { expectAccessLocked, expectEnded, expectHeld, expectHeldAfterWebDelete, expectSentAfterRestore, publishOn, TYPED, unsentRow } from "./row-hold-fixture";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

vi.mock("expo-crypto", () => ({
  getRandomValues: (bytes: Uint8Array) => {
    bytes.set(randomBytes(bytes.length));
    return bytes;
  },
}));

it.each(["draft", "editor"] as const)("keeps a team row's %s update locked until an exact resource check", async (kind) => {
  const d = await unsentRow(kind, true);
  await d.remove("r1");
  expect(await d.replica.read("SELECT page_id, database_id FROM document_edit_holds")).toEqual([{ page_id: "r1", database_id: DB }]);
  expect(await d.drafts.read("r1")).toBeUndefined();
  expect((await d.unsent()).map(({ operation_id }) => operation_id)).toEqual(d.before);
  expect(await d.readable("r2")).toBe(true);
  await d.upsert("r1");
  await d.flush();
  expect(d.sent()).toEqual([]);
  expect((await d.unsent()).map(({ operation_id }) => operation_id)).toEqual(d.before);
});

describe.each(["draft", "editor"] as const)("a team row with an unsent %s row that the catalog lists itself, as a favourite or one of the recents", (kind) => {
  const listed = { ...page("r1"), kind: "row", parentId: DB } as PageFrame;
  const holds = (d: Awaited<ReturnType<typeof unsentRow>>) => d.replica.read("SELECT page_id, workspace_id, database_id FROM document_edit_holds");

  it("follows its database once it is dropped from them: not locked, still readable, sent once", async () => {
    const d = await unsentRow(kind, true);
    await d.publish([database(), listed]);
    await d.publish([database()]);
    expect(await holds(d)).toEqual([]);
    expect(await d.held()).toBe(false);
    expect(await d.readable("r1")).toBe(true);
    expect((await d.unsent()).map(({ operation_id }) => operation_id)).toEqual(d.before);
    for (let i = 0; i < 2; i++) await d.flush();
    expect(d.accepted()).toEqual([{ id: d.before[0], update: d.beforeBytes }]);
    expect(await d.recovered("r1")).toBeUndefined();
  });

  it("is locked when its database goes with it, and stays so until the server proves the grant", async () => {
    const d = await unsentRow(kind, true);
    await d.publish([database(), listed]);
    await d.publish([]);
    expect(await holds(d)).toEqual([{ page_id: "r1", workspace_id: "w", database_id: DB }]);
    await expectAccessLocked(d);
    await expectSentAfterRestore(d);
  });

  it("is locked when its database stays with no right to edit it", async () => {
    const d = await unsentRow(kind, true);
    await d.publish([database(), listed]);
    await d.publish([{ ...database(), role: "viewer" } as PageFrame]);
    await expectAccessLocked(d);
  });

  it("shows the row's own text without the locked typing when its database can still be read, until that ends too", async () => {
    const d = await unsentRow(kind, true);
    await d.publish([{ ...database(), role: "viewer" } as PageFrame]);
    expect(await d.locked()).toBe(true);
    const shown = () => d.replica.readSnapshot((tx) => readShownDocument(tx, "r1"));
    const body = Buffer.from((await shown())!.body);
    expect(body.includes(SERVER + "r1")).toBe(true);
    expect(body.includes(TYPED)).toBe(false);
    await d.flush();
    expect(d.sent()).toEqual([]);
    await d.publish([]);
    expect(await shown()).toBeUndefined();
    await expectAccessLocked(d);
    await expectSentAfterRestore(d);
  });

  it("is locked when its database no longer lists it, whatever the trash shows", async () => {
    for (const trash of [[], ["r1"]]) {
      const d = await unsentRow(kind, true);
      await d.publish([database(), listed]);
      await d.remove("r1");
      expect(await holds(d)).toEqual([]);
      await d.publish([database()], { trash });
      await expectAccessLocked(d);
      await expectSentAfterRestore(d);
    }
  });

  it("is locked under the database the catalog showed it in, not one this iPad recorded before it moved", async () => {
    const d = await unsentRow(kind, true);
    await d.publish([database(), listed]);
    await d.replica.write(function* (tx) {
      yield* tx.run({ table: "document_row_sources", key: "r1" }, "INSERT OR REPLACE INTO document_row_sources(page_id, database_id) VALUES ('r1', 'earlier')");
      yield* tx.run({ table: "document_drafts", key: "r1" }, "UPDATE document_drafts SET database_id = 'earlier' WHERE page_id = 'r1'");
    });
    await d.publish([]);
    expect(await holds(d)).toEqual([{ page_id: "r1", workspace_id: "w", database_id: DB }]);
  });
});

describe.each(["draft", "editor"] as const)("a database row with an unsent %s row, trashed on the web", (kind) => {
  it("the batch first: held, and still once the catalog shows the trash; restored, it sends its row", async () => {
    const d = await unsentRow(kind);
    await d.remove("r1");
    await expectHeld(d);
    expect(await d.readable("r2")).toBe(true);
    await d.publish([database()], { trash: ["r1"] });
    await expectHeld(d);
    await expectSentAfterRestore(d);
  });

  it("the catalog first: held once the batch leaves it out; restored, it sends its row", async () => {
    const d = await unsentRow(kind);
    await d.publish([database()], { trash: ["r1"] });
    await d.remove("r1");
    await expectHeld(d);
    await expectSentAfterRestore(d);
  });

  it("then deleted for good on the web: nothing tells, so it stays held, its typing offered", async () => {
    const d = await unsentRow(kind);
    await d.remove("r1");
    await d.publish([database()], { trash: ["r1"] });
    await expectHeldAfterWebDelete(d);
  });

  it("then deleted for good from this iPad: access ends, its typing recovered once", async () => {
    const d = await unsentRow(kind);
    await d.remove("r1");
    await d.publish([database()], { trash: ["r1"] });
    await d.replica.write((tx) => purgeConfirmedPermanentDelete(tx, "r1", Date.now()));
    await expectEnded(d);
    await d.publish([database()]);
    await expectEnded(d);
  });

  it("restored before any catalog showed the trash: the next batch lists it and releases it", async () => {
    const d = await unsentRow(kind);
    await d.remove("r1");
    await expectHeld(d);
    await d.upsert("r1");
    expect(await d.held()).toBe(false);
    await d.publish([database()]);
    await d.download(d.server.snapshot("r1").update, "r1");
    await d.flush();
    await d.flush();
    expect(d.sent()).toEqual(d.before);
  });

  it("killed between the batch and the catalog: the hold is on disk, and the relaunch's catalogs keep it", async () => {
    const d = await unsentRow(kind);
    await d.remove("r1");
    await expectHeld(d);
    // The files as a kill leaves them.
    const image = d.root + "-killed";
    cleanup.push(() => rm(image, { recursive: true, force: true }));
    await cp(d.root, image, { recursive: true, filter: (source) => !source.endsWith("-shm") });
    const manager = new ReplicaManager(nodeSql, nodeFiles(image));
    manager.registerUnsentWork(pendingSyncWork);
    manager.registerUnsentWork(pendingDocumentEdits);
    const relaunched = await manager.open(identity);
    cleanup.push(() => relaunched.close().catch(() => undefined));
    const holds = () => relaunched.read("SELECT root, database_id FROM document_trash WHERE page_id = 'r1'");
    expect(await holds()).toEqual([{ root: "r1", database_id: DB }]);
    expect(await scanReplica(relaunched, [SERVER + "r1"])).toEqual([]);
    for (const trash of [["r1"], []]) {
      await withCatalogRead(relaunched, (read) => publishOn(relaunched, d.session(), trash, read));
      expect(await holds()).toEqual([{ root: "r1", database_id: DB }]);
    }
    expect(await relaunched.read("SELECT count(*) AS n FROM document_updates WHERE page_id = 'r1' AND origin = 'local' AND acknowledged = 0")).toEqual([
      { n: 1 },
    ]);
  });

  it("whatever order catalogs and batches are fetched and written in, none ends it", async () => {
    const d = await unsentRow(kind);
    // The catalog's request is in flight while the batch that leaves the row out commits.
    await withCatalogRead(d.replica, async (read) => {
      await d.remove("r1");
      await publishOn(d.replica, d.session(), [], read);
    });
    await expectHeld(d);
    // The batch's request is in flight while a catalog that shows the row outside the trash commits.
    let once = true;
    d.projection.fault(async () => {
      if (!once) return;
      once = false;
      await d.publish([database()]);
    });
    d.projection.next([]);
    expect(await d.model.refresh(selection)).toBe("current");
    d.projection.fault();
    await expectHeld(d);
    d.projection.next([]);
    expect(await d.model.refresh(selection)).toBe("current");
    await d.publish([database()]);
    await expectHeld(d);
    await expectSentAfterRestore(d);
  });

  it("with no catalog for days: the row stays held, unreadable, and its unsent work is kept", async () => {
    const d = await unsentRow(kind);
    await d.remove("r1");
    for (let day = 0; day < 3; day++) {
      d.projection.next([]);
      expect(await d.model.refresh(selection)).toBe("current");
      await d.flush(86_400_000);
    }
    await expectHeld(d);
  });
});
