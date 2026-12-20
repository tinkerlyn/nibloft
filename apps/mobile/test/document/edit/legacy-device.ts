import { randomBytes, randomUUID } from "node:crypto";
import { makeTestTempDir, removeTestTempDir } from "../../../../../scripts/test-temp.mjs";
import { DocumentDrafts } from "../../../src/document/drafts";
import { documentDraftLifecycleMigration } from "../../../src/document/migration";
import { pendingDocumentEdits, readRecoveredText } from "../../../src/document/edit/access";
import type { SendContext } from "../../../src/document/edit/send";
import { SidebarEdits } from "../../../src/sidebar/edits";
import type { Migration } from "../../../src/storage";
import { ReplicaManager } from "../../../src/storage/manager";
import { replicaMigrations } from "../../../src/storage/migrations";
import { SyncEngine, type SyncTransport } from "../../../src/sync";
import { replaceCatalog } from "../../../src/sync/catalog";
import { pendingSyncWork, uuid7 } from "../../../src/sync/outbox";
import type { PageFrame } from "../../../src/sync/types";
import { readSidebarSnapshot } from "../../../src/sync/view";
import { generation, identity, page, space } from "../../downloads/fixtures";
import { nodeFiles, nodeSql } from "../../storage/node-driver";
import { cleanup } from "./access-fixture";
import { FakeServer } from "./fake-server";

/** The migration list of v0.2.0 (TestFlight builds 10 and 11): it ends at 601. */
export const build11 = replicaMigrations.slice(0, replicaMigrations.indexOf(documentDraftLifecycleMigration) + 1);

type Catalog = Parameters<typeof replaceCatalog>[3];

/**
 * An iPad replica opened with an earlier build's migration list, as access-fixture's device, for upgrade tests: the
 * build's own code is not there, so a test plants what that build did (its purge at the end of access) and drives the
 * rest through this build's code on the older schema, which skips what needs the newer tables. `upgrade()` closes the
 * replica and opens it with every migration, as installing this build does.
 */
export async function legacyDevice(migrations: readonly Migration[] = build11) {
  const root = makeTestTempDir("nibloft-legacy-");
  cleanup.push(() => removeTestTempDir(root));
  let manager = new ReplicaManager(nodeSql, nodeFiles(root), migrations);
  manager.registerUnsentWork(pendingSyncWork);
  let replica = await manager.open(identity);
  let real = 1_800_000_000_000;
  let mono = 1_000;
  const newId = () => uuid7(randomBytes(16), real);
  const server = new FakeServer(() => real);
  cleanup.push(async () => server.destroy());
  let seq = 1;
  let session = "session";
  let catalogGeneration = generation;
  const publish = async (frames: PageFrame[], options: { session?: string; generation?: string; trash?: string[] } = {}) => {
    session = options.session ?? session;
    catalogGeneration = options.generation ?? catalogGeneration;
    const list = [
      {
        type: "sidebar",
        hidden: [],
        homePageId: null,
        inboxPageId: null,
        captureTargetPageId: null,
        trash: {
          pages: (options.trash ?? []).map((id) => ({ id, workspaceId: "w", pageType: null, title: id, icon: null, deletedAt: "2027-01-15T10:00:00.000Z" })),
          more: false,
        },
      },
      space(),
      ...frames,
    ] as Catalog;
    seq++;
    await replaceCatalog(replica, session, { incarnation: catalogGeneration, seq: String(seq), frameCount: list.length, proof: "x".repeat(43) }, list, real);
  };
  await publish([]);
  let drafts = new DocumentDrafts(
    replica,
    () => true,
    newId,
    () => true,
    () => real,
    () => mono,
  );
  const requests: { pageId: string; ids: string[]; updates: string[] }[] = [];
  const context: SendContext = {
    wire: {
      send: async (pageId, wireGeneration, updates, beforeSend) => {
        const guard = await beforeSend();
        const start = async () => {
          requests.push({ pageId, ids: updates.map(({ id }) => id), updates: updates.map(({ update }) => update) });
          server.handle(pageId, wireGeneration, updates);
        };
        await (guard ? guard(start) : start());
      },
      snapshot: async (pageId) => server.snapshot(pageId),
    },
    online: () => true,
    refresh: async () => {},
  };
  const d = {
    get replica() {
      return replica;
    },
    get drafts() {
      return drafts;
    },
    server,
    requests,
    newId,
    publish,
    generation: () => catalogGeneration,
    async createPage(text: string) {
      const edits = new SidebarEdits(
        SyncEngine.open(replica, { transport: { supportsSidebarCommands: () => true } as SyncTransport, digest: async () => new Uint8Array(32), randomBytes }),
      );
      const id = randomUUID();
      await edits.create({ id, workspaceId: "w", title: "Note", parentId: null, linkInParent: false });
      drafts.retain(id);
      await drafts.save(id, text);
      return id;
    },
    async flush(ms = 61_000) {
      real += ms;
      mono += ms;
      await drafts.journal.settled();
      await drafts.sender.flush(context);
    },
    async upgrade() {
      await replica.close();
      manager = new ReplicaManager(nodeSql, nodeFiles(root));
      manager.registerUnsentWork(pendingSyncWork);
      manager.registerUnsentWork(pendingDocumentEdits);
      replica = await manager.open(identity);
      cleanup.push(() => replica.close().catch(() => undefined));
      drafts = new DocumentDrafts(
        replica,
        () => true,
        newId,
        () => true,
        () => real,
        () => mono,
      );
    },
    recovered: (id: string) => replica.readSnapshot((tx) => readRecoveredText(tx, id)),
    sidebarRecovery: async () => (await readSidebarSnapshot(replica)).tree.documentRecovery ?? [],
    async download(id: string) {
      await replica.write((tx) =>
        tx.run(
          { table: "download_pages", key: id },
          `INSERT INTO download_pages(page_id, kind, generation, version, body) VALUES (?, 'document', ?, ?, ?)
           ON CONFLICT(page_id) DO UPDATE SET body = excluded.body, version = excluded.version`,
          [id, catalogGeneration, randomUUID(), server.snapshot(id).update],
        ),
      );
    },
    page,
  };
  cleanup.push(() => replica.close().catch(() => undefined));
  return d;
}
