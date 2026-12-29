import { createHash, randomBytes } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { ConnectionError } from "../../src/connection/errors";
import { DatabaseModel } from "../../src/database/model";
import { readDatabasePage } from "../../src/database/model/selection";
import { PresentationChanged } from "../../src/database/presentation/document";
import type { MobileCatalogEntry, MobileCommandTarget } from "../../src/reuse/contracts";
import { tIn, type MobileDatabaseFrame } from "../../src/reuse/database";
import type { PresentationDocument } from "../../src/reuse/presentation";
import { describeNotSent } from "../../src/sidebar/notSent";
import { ReplicaManager } from "../../src/storage/manager";
import { SyncEngine, type SyncTransport } from "../../src/sync";
import { replaceCatalog } from "../../src/sync/catalog";
import { acknowledge, planBatch, readOutbox } from "../../src/sync/outbox";
import { nodeFiles, nodeSql } from "../storage/node-driver";
import { testIdentity } from "../storage/storage.corpus";
import { Viewport } from "../../src/database/table/window";
import { at, dataset, device, fakeProjection, generation, selection, session } from "./fixture";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

const { databaseId } = selection;
const named = (name: string): PresentationDocument => ({
  format: 1,
  layouts: [{ id: "layout", name, tabs: [{ id: "tab", name: "", main: [], side: [] }] }],
  properties: {},
});
const frame = (version: number | null, document: PresentationDocument | null): MobileDatabaseFrame => ({ type: "presentation", databaseId, version, document });
const source: Extract<MobileCatalogEntry, { type: "page" }> = {
  type: "page",
  id: databaseId,
  workspaceId: "space",
  parentId: null,
  title: "Source",
  icon: null,
  pageType: null,
  kind: "database",
  role: "editor",
  position: 0,
  tree: null,
};
const revision = (version: number) => `${version}.0.${createHash("sha256").update("presentation").digest("hex")}.${"c".repeat(64)}`;
const target = (version: number): MobileCommandTarget & { incarnation: string } => ({
  id: databaseId,
  revision: revision(version),
  fields: { presentation: { revision: revision(version), value: version } },
  incarnation: generation,
});
const frames = (state: MobileDatabaseFrame, locked = false) =>
  dataset(2, 5)
    .map((entry) => (entry.type === "schema" && locked ? { ...entry, database: { locked, icon: null, title: "Source" } } : entry))
    .concat(state);

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function setup(initial: MobileDatabaseFrame[] = frames(frame(3, named("saved")))) {
  const projection = fakeProjection(initial);
  let live = 3;
  let liveSession = session;
  let reads = 0;
  const transport = {
    ...projection.transport,
    session: async () => liveSession,
    presentationRevision: async () => {
      reads++;
      return target(live);
    },
  };
  const root = makeTestTempDir("nibloft-presentation-");
  cleanup.push(() => removeTestTempDir(root));
  const services = { now: () => at, randomBytes, transport: {} as SyncTransport, digest: async (value: string) => createHash("sha256").update(value).digest() };
  const open = async () => {
    const replica = await new ReplicaManager(nodeSql, nodeFiles(root)).open(testIdentity);
    cleanup.push(() => replica.close());
    const sync = SyncEngine.open(replica, services);
    return { replica, sync, model: new DatabaseModel(replica, { accountId: testIdentity.accountId, sync, transport, now: () => at }) };
  };
  const f = await open();
  const catalog = async (pages = [source], id = liveSession) => {
    const entries: MobileCatalogEntry[] = [{ type: "sidebar", hidden: [], homePageId: null, inboxPageId: null, captureTargetPageId: null }, ...pages];
    await replaceCatalog(f.replica, id, { incarnation: generation, seq: "0", proof: "0".repeat(43), frameCount: entries.length }, entries, at);
  };
  await catalog();
  await f.model.follow(selection);
  expect(await f.model.refresh(selection)).toBe("current");
  return {
    ...f,
    open,
    projection,
    catalog,
    reads: () => reads,
    serve: (version: number) => {
      live = version;
    },
    signIn: async (next: string) => {
      liveSession = next;
      await catalog();
    },
    outbox: () => f.replica.readSnapshot((tx) => readOutbox(tx)),
    plan: (currentSession = liveSession, observe: () => Promise<MobileCommandTarget | undefined> = async () => target(live)) =>
      planBatch(f.replica, { session: currentSession, generation }, async () => true, new Set(), services, observe),
  };
}

it("shows a database that is open while it is downloaded for the first time, with the arrangement of its row pages", async () => {
  const projection = fakeProjection(frames(frame(3, named("saved"))));
  const { model, close } = await device(projection.transport);
  cleanup.push(close);
  const release = await model.retainForViewing(selection);
  const viewport = new Viewport(model.openView(selection));
  cleanup.push(async () => viewport.close());
  await viewport.settled();
  expect(viewport.getSnapshot().info).toBeUndefined();
  expect(await model.refreshForViewing(selection)).toBe("current");
  await viewport.settled();
  expect(viewport.getSnapshot().info?.count).toBe(2);
  release();
});

it("keeps the document of a database for reading without a connection, through a restart", async () => {
  const f = await setup();
  expect(await f.model.readPresentation(selection)).toEqual({ version: 3, document: named("saved"), pending: false });
  await f.replica.close();
  const again = await f.open();
  expect(await again.model.readPresentation(selection)).toEqual({ version: 3, document: named("saved"), pending: false });
  expect(await again.model.readPresentation({ databaseId: "not here" })).toBeUndefined();
});

it("reads the revision a change is based on once for each version", async () => {
  const f = await setup();
  expect(f.reads()).toBe(1);
  expect(await f.model.refresh(selection)).toBe("current");
  f.projection.snapshot(databaseId, frames(frame(3, named("saved"))));
  expect(f.reads()).toBe(1);
});

it("chains changes made without a connection, and shows the last one at once", async () => {
  const f = await setup();
  const first = await f.model.changePresentation(databaseId, named("saved"), named("first"));
  expect(await f.model.readPresentation(selection)).toEqual({ version: 3, document: named("first"), pending: true });
  expect(await f.model.readPresentation({ databaseId, rowId: "row-0" })).toMatchObject({ document: named("first"), pending: true });
  await f.replica.close();

  const again = await f.open();
  const second = await again.model.changePresentation(databaseId, named("first"), null);
  expect(await again.model.readPresentation(selection)).toEqual({ version: 3, document: null, pending: true });
  const entries = await again.replica.readSnapshot((tx) => readOutbox(tx));
  expect(entries.map(({ command }) => command)).toEqual([
    { id: first, type: "presentation.update", payload: { databaseId, document: named("first") }, base: { presentation: revision(3) }, dependsOn: [] },
    { id: second, type: "presentation.update", payload: { databaseId, document: null }, base: { presentation: { commandId: first } }, dependsOn: [first] },
  ]);
  expect(entries[0]!.base_values).toEqual({ presentation: 3 });
});

it("queues nothing when nothing changed, and refuses to overwrite what the editor hasn't seen", async () => {
  const f = await setup();
  expect(await f.model.changePresentation(databaseId, named("saved"), named("saved"))).toBeUndefined();
  await expect(f.model.changePresentation(databaseId, named("older"), named("mine"))).rejects.toThrow(PresentationChanged);
  await f.model.changePresentation(databaseId, named("saved"), named("first"));
  await expect(f.model.changePresentation(databaseId, named("saved"), named("mine"))).rejects.toThrow(PresentationChanged);
  expect(await f.outbox()).toHaveLength(1);
  await expect(f.model.changePresentation(databaseId, named("first"), { ...named("bad"), extra: 1 } as PresentationDocument)).rejects.toThrow();
  expect(await f.outbox()).toHaveLength(1);
});

it("queues no document that the server would refuse as malformed", async () => {
  const f = await setup();
  const wrong = { ...named("wrong"), extra: 1 };
  await expect(f.model.changePresentation(databaseId, named("saved"), wrong)).rejects.toThrow();
  expect(await f.outbox()).toEqual([]);
});

it.each(["viewer", "locked", "partial", "no copy"] as const)("takes no change from somebody who can't make one: %s", async (gate) => {
  const f = await setup(gate === "locked" ? frames(frame(3, named("saved")), true) : gate === "partial" ? frames(frame(null, named("saved"))) : undefined);
  if (gate === "viewer") await f.catalog([{ ...source, role: "viewer" }]);
  const id = gate === "no copy" ? "elsewhere" : databaseId;
  await expect(f.model.changePresentation(id, named("saved"), named("mine"))).rejects.toThrow();
  expect(await f.outbox()).toHaveLength(0);
});

it("keeps a change that somebody else overtook in Not sent, with the reason, until it is discarded", async () => {
  const f = await setup();
  await f.model.changePresentation(databaseId, named("saved"), named("mine"));
  const batch = await f.plan();
  const { id } = batch[0]!.command;
  await acknowledge(
    f.replica,
    batch,
    { generation, session },
    { incarnation: generation, outcomes: [{ id, outcome: "conflicted", current: { id: databaseId, revision: revision(4), fields: target(4).fields } }] },
    new Set(),
    at,
  );
  expect(await f.model.readPresentation(selection)).toMatchObject({ document: named("saved"), pending: false });
  const [held] = await f.sync.readNotSent();
  expect(held).toMatchObject({ reason: "conflicted", command: { payload: { document: named("mine") } } });
  const shown = describeNotSent(held!, { pages: new Map([[source.id, source]]) } as unknown as Parameters<typeof describeNotSent>[1], (key, args) =>
    tIn("en", key, args),
  );
  expect(shown).toMatchObject({ title: "Source", message: tIn("en", "mobileArrange.conflict"), canRetry: false });
  expect(await f.sync.discardNotSent(id)).toBe(true);
  expect(await f.sync.readNotSent()).toEqual([]);
});

it("sends a chain after signing in again when the document is still the one it was based on, else keeps it", async () => {
  for (const changed of [false, true]) {
    const f = await setup();
    const first = await f.model.changePresentation(databaseId, named("saved"), named("first"));
    await f.model.changePresentation(databaseId, named("first"), named("second"));
    await f.signIn("new-session");
    if (changed) f.serve(4);
    const batch = await f.plan();
    if (changed) {
      expect(batch).toEqual([]);
      // The second has everything of the first: it stands for both, with the reason of the first, and they go together.
      const [held, ...others] = await f.sync.readNotSent();
      expect(held).toMatchObject({ reason: "edit_base_requires_review", command: { payload: { document: named("second") } } });
      expect([others, await f.sync.readNotSentCount(), await f.outbox()]).toMatchObject([[], 1, { length: 2 }]);
      expect(await f.sync.discardNotSent(held!.command.id)).toBe(true);
      expect(await f.outbox()).toEqual([]);
    } else {
      expect(batch.map(({ command }) => command.base)).toEqual([{ presentation: revision(3) }, { presentation: { commandId: batch[0]!.command.id } }]);
      expect(batch[0]!.entry.id).toBe(first);
    }
  }
});

it("forgets the document with the access to the database, and keeps the change that waits out of sight", async () => {
  const f = await setup();
  await f.model.changePresentation(databaseId, named("saved"), named("mine"));
  await f.catalog([]);
  expect(await f.model.readPresentation(selection)).toBeUndefined();
  expect(await f.replica.read("SELECT 1 FROM database_frames WHERE kind = 'presentation'")).toEqual([]);
  expect(await f.plan()).toEqual([]);
  expect(await f.sync.readNotSent()).toEqual([]);
});

it("refuses a frame that isn't one", () => {
  const page = (value: unknown) => ({
    watermark: { incarnation: generation, seq: "1" },
    cursor: { stream: "database", generation, position: `p.${"a".repeat(22)}.1.${"b".repeat(43)}` },
    evaluatorRevision: 1,
    evaluatedAt: at,
    timeZone: "UTC",
    locale: "en",
    more: false,
    staleDependencies: [],
    changes: [{ op: "upsert", key: "presentation", frame: value }],
  });
  for (const good of [frame(0, null), frame(null, named("part"))]) expect(readDatabasePage(page(good)).changes).toHaveLength(1);
  for (const bad of [{ version: -1 }, { version: "1" }, { document: undefined }, { document: [] }, { databaseId: 1 }]) {
    expect(() => readDatabasePage(page({ ...frame(1, null), ...bad }))).toThrow(ConnectionError);
  }
});
