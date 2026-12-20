import { randomBytes } from "node:crypto";
import { cp, rm } from "node:fs/promises";
import { describe, expect, it, vi } from "vitest";
import { pendingDocumentEdits } from "../../../src/document/edit/access";
import { ReplicaManager } from "../../../src/storage/manager";
import { withCatalogRead } from "../../../src/sync/catalog";
import { pendingSyncWork } from "../../../src/sync/outbox";
import { selection } from "../../database/fixture";
import { identity } from "../../downloads/fixtures";
import { nodeFiles, nodeSql } from "../../storage/node-driver";
import { cleanup } from "./access-fixture";
import { scanReplica } from "./replica-scan";
import { database, SERVER } from "./row-fixture";
import { expectEndedAfterDelete, expectHeld, expectSentAfterRestore, publishOn, TYPED, unsentRow } from "./row-hold-fixture";

vi.mock("expo-crypto", () => ({
  getRandomValues: (bytes: Uint8Array) => {
    bytes.set(randomBytes(bytes.length));
    return bytes;
  },
}));

describe.each(["draft", "editor"] as const)("a database row with an unsent %s row, trashed on the web", (kind) => {
  it("the batch first: held until the catalog shows the trash; restored, it sends its row", async () => {
    const d = await unsentRow(kind);
    await d.remove("r1");
    await expectHeld(d, "batch");
    expect(await d.readable("r2")).toBe(true);
    await d.publish([database()], { trash: ["r1"] });
    await expectHeld(d, null);
    expect(await d.replica.read("SELECT root FROM document_trash WHERE page_id = 'r1'")).toEqual([{ root: "r1" }]);
    await expectSentAfterRestore(d);
  });

  it("the batch first, then deleted for good from the trash: access ends, its typing recovered", async () => {
    const d = await unsentRow(kind);
    await d.remove("r1");
    await d.publish([database()], { trash: ["r1"] });
    await expectHeld(d, null);
    await expectEndedAfterDelete(d);
  });

  it("the catalog first: held in the trash; restored, it sends its row", async () => {
    const d = await unsentRow(kind);
    await d.publish([database()], { trash: ["r1"] });
    await d.remove("r1");
    await expectHeld(d, null);
    await expectSentAfterRestore(d);
  });

  it("the catalog first, then deleted for good from the trash: access ends, its typing recovered", async () => {
    const d = await unsentRow(kind);
    await d.publish([database()], { trash: ["r1"] });
    await d.remove("r1");
    await expectEndedAfterDelete(d);
  });

  it("restored before any catalog showed the trash: the next batch lists it and releases it", async () => {
    const d = await unsentRow(kind);
    await d.remove("r1");
    await expectHeld(d, "batch");
    await d.upsert("r1");
    expect(await d.pending()).toBeUndefined();
    await d.publish([database()]);
    await d.download(d.server.snapshot("r1").update, "r1");
    await d.flush();
    await d.flush();
    expect(d.sent()).toEqual(d.before);
  });

  it("deleted for good before any catalog: the batch holds it, the next catalog shows no trash, the next batch ends it", async () => {
    const d = await unsentRow(kind);
    await d.remove("r1");
    await expectHeld(d, "batch");
    // A batch that again does not list it changes nothing: only a catalog decides next.
    d.projection.next([]);
    expect(await d.model.refresh(selection)).toBe("current");
    await expectHeld(d, "batch");
    await expectEndedAfterDelete(d);
  });

  it("killed between the batch and the catalog: the hold is on disk, and the relaunch's catalog decides", async () => {
    const d = await unsentRow(kind);
    await d.remove("r1");
    await expectHeld(d, "batch");
    // The files as a kill leaves them.
    const image = d.root + "-killed";
    cleanup.push(() => rm(image, { recursive: true, force: true }));
    await cp(d.root, image, { recursive: true, filter: (source) => !source.endsWith("-shm") });
    const manager = new ReplicaManager(nodeSql, nodeFiles(image));
    manager.registerUnsentWork(pendingSyncWork);
    manager.registerUnsentWork(pendingDocumentEdits);
    const relaunched = await manager.open(identity);
    cleanup.push(() => relaunched.close().catch(() => undefined));
    expect(await relaunched.read("SELECT pending FROM document_trash WHERE page_id = 'r1'")).toEqual([{ pending: "batch" }]);
    expect(await scanReplica(relaunched, [SERVER + "r1"])).toEqual([]);
    // Every catalog fetched after the relaunch is newer than the batch: this one shows the trash.
    await withCatalogRead(relaunched, (read) => publishOn(relaunched, d.session(), ["r1"], read));
    expect(await relaunched.read("SELECT root, pending FROM document_trash WHERE page_id = 'r1'")).toEqual([{ root: "r1", pending: null }]);
    expect(await relaunched.read("SELECT count(*) AS n FROM document_updates WHERE page_id = 'r1' AND origin = 'local' AND acknowledged = 0")).toEqual([
      { n: 1 },
    ]);
  });

  it("a catalog fetched while the batch's write committed decides nothing negative: the next catalog does", async () => {
    const d = await unsentRow(kind);
    // The catalog's request is in flight while the batch that drops the row commits: it may predate the trash.
    await withCatalogRead(d.replica, async (read) => {
      await d.remove("r1");
      await publishOn(d.replica, d.session(), [], read);
    });
    await expectHeld(d, "batch");
    await d.publish([database()]);
    expect(await d.pending()).toBe("catalog");
    expect(await d.unsent()).toHaveLength(1);
  });

  it("a batch fetched while the catalog moved the hold on ends nothing: the next batch does", async () => {
    const d = await unsentRow(kind);
    await d.remove("r1");
    // The batch's request is in flight while the catalog that shows the row outside the trash commits.
    let once = true;
    d.projection.fault(async () => {
      if (!once) return;
      once = false;
      await d.publish([database()]);
    });
    d.projection.next([]);
    expect(await d.model.refresh(selection)).toBe("current");
    expect(await d.pending()).toBe("catalog");
    expect(await d.unsent()).toHaveLength(1);
    d.projection.fault();
    d.projection.next([]);
    expect(await d.model.refresh(selection)).toBe("current");
    expect(await d.pending()).toBeUndefined();
    expect(await d.recovered("r1")).toBe(TYPED);
  });

  it("with no catalog for days: the row stays held, unreadable, and its unsent work is kept", async () => {
    const d = await unsentRow(kind);
    await d.remove("r1");
    for (let day = 0; day < 3; day++) {
      d.projection.next([]);
      expect(await d.model.refresh(selection)).toBe("current");
      await d.flush(86_400_000);
    }
    await expectHeld(d, "batch");
  });
});
