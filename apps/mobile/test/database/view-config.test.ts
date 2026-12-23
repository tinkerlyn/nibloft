import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { ConnectionError } from "../../src/connection/errors";
import { DatabaseModel, type DatabaseSelection } from "../../src/database/model";
import { viewField, type ViewCommand } from "../../src/database/view-config/command";
import { describeViewFailure } from "../../src/database/view-config/notSent";
import { ReplicaManager } from "../../src/storage/manager";
import { SyncEngine, type SyncTransport } from "../../src/sync";
import { markReset, replaceCatalog } from "../../src/sync/catalog";
import { acknowledge, planBatch, readOutbox } from "../../src/sync/outbox";
import { tIn, type DatabaseViewInfo, type MobileDatabaseFrame } from "../../src/reuse/database";
import type { MobileCatalogEntry, MobileCommandTarget } from "../../src/reuse/contracts";
import { nodeFiles, nodeSql } from "../storage/node-driver";
import { testIdentity } from "../storage/storage.corpus";
import { at, dataset, fakeProjection, follow, generation, selection, session } from "./fixture";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

const clock = { now: () => at, randomBytes };
const original = dataset(3, 5);
const base = original.find((frame) => frame.type === "view")!.view;
const second = { ...base, id: "another", name: "Another", position: 1 };
const source: Extract<MobileCatalogEntry, { type: "page" }> = {
  type: "page",
  id: selection.databaseId,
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
const host = { ...source, id: "linked-host", kind: "page" as const };
const revision = (field: string, version = 1) => `${version}.2.${createHash("sha256").update(field).digest("hex")}.${"c".repeat(64)}`;
const fields = (view: DatabaseViewInfo, version = 1) =>
  Object.fromEntries(
    ["view", "name", "type", "position", "config:filters", "config:sorts", "config:columns", "config:groupBy"].map((field) => [
      field,
      { revision: revision(field, version), value: viewField(view, field) },
    ]),
  );

const target = (view: DatabaseViewInfo, version = 1): MobileCommandTarget => ({
  id: view.id,
  revision: revision("view", version),
  fields: fields(view, version),
});
const withView = (view: DatabaseViewInfo, frames = original): MobileDatabaseFrame[] =>
  frames.map((frame) => (frame.type === "view" && frame.view.id === view.id ? { type: "view", view } : frame));

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const fn of cleanup.splice(0).reverse()) await fn();
});

async function setup(frames: MobileDatabaseFrame[] = original, selected: DatabaseSelection = selection, capture = true) {
  const projection = fakeProjection(frames);
  let advertised = true;
  let liveSession = session;
  let revisionFrames = frames;
  let revisionReads = 0;
  let unrelatedSettlement: string | undefined;
  const transport = {
    ...projection.transport,
    session: async () => liveSession,
    supportsViews: () => advertised,
    async page(...input: Parameters<typeof projection.transport.page>) {
      const page = await projection.transport.page(...input);
      return unrelatedSettlement && !page.more ? { ...page, settledCommands: [unrelatedSettlement] } : page;
    },
    viewRevisions: !capture
      ? undefined
      : async ({ id }: { id: string }) => {
          revisionReads++;
          const frame = revisionFrames.find((item): item is Extract<MobileDatabaseFrame, { type: "view" }> => item.type === "view" && item.view.id === id);
          if (!frame) throw new Error("Missing live view");
          return { ...target(frame.view), incarnation: generation };
        },
  };
  const root = makeTestTempDir("nibloft-view-config-");
  cleanup.push(() => removeTestTempDir(root));
  const commandTransport = {
    supportsViewCommands: () => advertised,
  } as SyncTransport;
  const services = { ...clock, transport: commandTransport, digest: async (value: string) => createHash("sha256").update(value).digest() };
  const open = async () => {
    const replica = await new ReplicaManager(nodeSql, nodeFiles(root)).open(testIdentity);
    cleanup.push(() => replica.close());
    const sync = SyncEngine.open(replica, services);
    const model = new DatabaseModel(replica, { accountId: testIdentity.accountId, sync, transport, now: clock.now });
    return { replica, sync, model };
  };
  const instance = await open();
  const catalog = async (pages = [source, host], id = liveSession) => {
    const catalogFrames: MobileCatalogEntry[] = [{ type: "sidebar", hidden: [], homePageId: null, inboxPageId: null, captureTargetPageId: null }, ...pages];
    await replaceCatalog(
      instance.replica,
      id,
      { incarnation: generation, seq: "0", proof: "0".repeat(43), frameCount: catalogFrames.length },
      catalogFrames,
      at,
    );
  };
  await catalog();
  expect(await follow(instance.model, selected)).toBe("current");
  const read = async (model = instance.model, scope = selected) => {
    const view = model.openView(scope);
    try {
      return (await view.read())!.info;
    } finally {
      view.close();
    }
  };
  return {
    ...instance,
    read,
    open,
    services,
    projection,
    catalog,
    advertise: (supported: boolean) => {
      advertised = supported;
    },
    signIn: async (next: string) => {
      liveSession = next;
      await catalog();
    },
    outbox: () => instance.replica.readSnapshot((tx) => readOutbox(tx)),
    setRevisionSource: (next: MobileDatabaseFrame[]) => {
      revisionFrames = next;
    },
    revisionReads: () => revisionReads,
    injectSettlement: (id: string) => {
      unrelatedSettlement = id;
    },
    plan: (currentSession = liveSession, observe: () => Promise<MobileCommandTarget | undefined> = async () => target(base)) =>
      planBatch(instance.replica, { session: currentSession, generation }, async () => true, new Set(), services, observe),
  };
}

it("journals an optimistic create, configuration, and delete with whole-view and per-setting receipt bases through reopening", async () => {
  const f = await setup();
  const id = randomUUID();
  await f.model.changeView(selection, { kind: "create", id, type: "list", name: "List" });
  await f.model.changeView(selection, {
    kind: "update",
    id,
    patch: { name: "New list", config: { filters: [], sorts: [{ propertyId: "amount", direction: "desc" }] } },
  });
  expect((await f.read()).views.at(-1)).toMatchObject({
    id,
    name: "New list",
    type: "list",
    config: { filters: [], sorts: [{ propertyId: "amount", direction: "desc" }] },
  });
  await f.model.changeView(selection, { kind: "delete", id });
  expect((await f.read()).views.map(({ id }) => id)).toEqual([base.id]);
  const [create, edit, remove] = await f.outbox();
  expect(edit!.command).toMatchObject({
    type: "view.update",
    base: { name: { commandId: create!.id }, "config:filters": { commandId: create!.id }, "config:sorts": { commandId: create!.id } },
    dependsOn: [create!.id],
  });
  expect(remove!.command).toMatchObject({ type: "view.delete", base: { view: { commandId: edit!.id } }, dependsOn: [edit!.id] });
  await f.replica.close();
  const restarted = await f.open();
  expect((await f.read(restarted.model)).views).toEqual([base]);
  expect(await restarted.replica.readSnapshot((tx) => readOutbox(tx))).toHaveLength(3);
});

it("retains a new gallery and its per-view card options in the offline journal", async () => {
  const f = await setup();
  const id = randomUUID();
  await f.model.changeView(selection, { kind: "create", id, type: "gallery", name: "Courses" });
  const config: DatabaseViewInfo["config"] = { showPreview: false, cardSize: "small", columns: [{ propertyId: "amount", hidden: true }] };
  await f.model.changeView(selection, { kind: "update", id, patch: { config } });
  await f.replica.close();
  const reopened = await f.open();
  const info = await f.read(reopened.model);
  expect(info.views).toEqual([base, expect.objectContaining({ id, type: "gallery", config })]);
});

it("persists only named settings and uses an exact revision for a saved null versus absent key", async () => {
  const f = await setup();
  await f.model.changeView(selection, { kind: "update", id: base.id, patch: { config: { groupBy: null }, unsetConfig: ["filters"] } });
  const [entry] = await f.outbox();
  expect(entry!.command.base).toEqual({ "config:filters": revision("config:filters"), "config:groupBy": revision("config:groupBy") });
  expect(entry!.base_values).toEqual({ "config:filters": { value: base.config.filters }, "config:groupBy": null });
  expect((await f.read()).view?.config).toEqual({ groupBy: null, sorts: base.config.sorts });
});

it("duplicates a view from its optimistic draft and queues the copy after that draft", async () => {
  const f = await setup();
  const id = randomUUID();
  await f.model.changeView(selection, { kind: "update", id: base.id, patch: { config: { filters: [] } } });
  await f.model.changeView(selection, { kind: "create", id, name: "Copy", type: "table", duplicateOf: base.id });
  const [edit, copy] = await f.outbox();
  expect(copy!.command.dependsOn).toEqual([edit!.id]);
  expect((await f.read()).views.at(-1)).toMatchObject({ id, config: { filters: [] } });
});

it("reorders views and prevents deleting the last one in the same journal transaction", async () => {
  const f = await setup([...original, { type: "view", view: second }]);
  await f.model.changeView(selection, { kind: "move", id: second.id, direction: -1 });
  expect((await f.read()).views.map(({ id }) => id)).toEqual([second.id, base.id]);
  const results = await Promise.allSettled([
    f.model.changeView(selection, { kind: "delete", id: second.id }),
    f.model.changeView(selection, { kind: "delete", id: base.id }),
  ]);
  expect(results.map(({ status }) => status)).toEqual(["fulfilled", "rejected"]);
  expect((await f.read()).views).toHaveLength(1);
});

it("creates a scoped copy before editing an inherited view and keeps the source view intact", async () => {
  const owner = { pageId: host.id, blockId: "first" };
  const linked = { ...selection, owner };
  const linkedFrames: MobileDatabaseFrame[] = original.map((frame) =>
    frame.type === "schema" ? { ...frame, linked: { ...owner, canEditViews: true, inherited: true }, role: "viewer" } : frame,
  );
  const f = await setup(linkedFrames, linked);
  await expect(f.model.changeView(linked, { kind: "delete", id: base.id })).rejects.toThrow("at least one view");
  const id = randomUUID();
  await f.model.changeView(linked, { kind: "update", id: base.id, placementId: id, patch: { config: { filters: [] } } });
  const [create, edit] = await f.outbox();
  expect(create!.command).toMatchObject({ type: "view.create", payload: { id, owner, duplicateOf: base.id } });
  expect(edit!.command).toMatchObject({ type: "view.update", payload: { id, owner }, base: { "config:filters": { commandId: create!.id } } });
  expect((await f.read()).views).toEqual([{ ...base, id, config: { ...base.config, filters: [] } }]);
  f.projection.snapshot(selection.databaseId, original);
  expect(await follow(f.model)).toBe("current");
  expect((await f.read(f.model, selection)).views).toEqual([base]);
});

it.each(["viewer", "commenter", "source-locked", "host-locked", "row-only", "unsupported"] as const)(
  "hides the editor and gates queueing for %s",
  async (gate) => {
    const owner = gate === "host-locked" ? { pageId: host.id, blockId: "linked" } : undefined;
    const selected = gate === "row-only" ? { ...selection, rowId: "row-0" } : owner ? { ...selection, owner } : selection;
    const frames: MobileDatabaseFrame[] = original.flatMap((frame): MobileDatabaseFrame[] => {
      if (frame.type === "schema")
        return [
          {
            ...frame,
            role: gate === "viewer" || gate === "commenter" ? gate : frame.role,
            ...(owner && { linked: { ...owner, inherited: false, canEditViews: true } }),
            ...(gate === "source-locked" && { database: { locked: true, icon: null, title: "Source" } }),
          },
        ];
      if (gate === "row-only" && (frame.type === "view" || (frame.type === "row" && frame.row.id !== "row-0"))) return [];
      return [frame];
    });
    const f = await setup(frames, selected);
    if (gate === "host-locked") await f.catalog([source, { ...host, locked: true }]);
    if (gate === "unsupported") f.advertise(false);
    expect((await f.read()).canConfigureViews).toBeFalsy();
    await expect(f.model.changeView(selected, { kind: "create", id: randomUUID(), type: "table", name: "Blocked" })).rejects.toThrow();
    expect(await f.outbox()).toHaveLength(0);
  },
);

it("uses the journal session rule for never-sent creates and their dependent edits", async () => {
  const f = await setup();
  const id = randomUUID();
  await f.model.changeView(selection, { kind: "create", id, type: "table", name: "Offline" });
  await f.model.changeView(selection, { kind: "update", id, patch: { name: "Changed offline" } });
  await f.signIn("new-session");
  const batch = await f.plan();
  expect(batch.map(({ command }) => command.type)).toEqual(["view.create", "view.update"]);
  expect(batch[1]!.command.base).toEqual({ name: { commandId: batch[0]!.command.id } });
});

it("retains a refusal, rolls back the optimistic view and lets the user discard the held change", async () => {
  const f = await setup();
  await f.model.changeView(selection, { kind: "update", id: base.id, patch: { name: "Proposed" } });
  const batch = await f.plan();
  const id = batch[0]!.command.id;
  await acknowledge(
    f.replica,
    batch,
    { generation, session },
    {
      incarnation: generation,
      outcomes: [{ id, outcome: "refused", reason: "locked", message: "Locked" }],
    },
    new Set(),
    at,
  );
  expect((await f.read()).view?.name).toBe(base.name);
  const [held] = await f.sync.readNotSent();
  expect(held).toMatchObject({ reason: "locked", values: { name: { intent: "Proposed", base: base.name } } });
  expect(describeViewFailure(held!, held!.command as ViewCommand, "Source", (key, args) => tIn("en", key, args)).message).toBe(tIn("en", "error.pageLocked"));
  expect(await f.sync.discardNotSent(id)).toBe(true);
  expect(await f.sync.readNotSent()).toEqual([]);
});

it("holds an update without a captured revision and leaves the authored intent for review", async () => {
  const f = await setup(original, selection, false);
  await f.model.changeView(selection, { kind: "update", id: base.id, patch: { name: "Needs review" } });
  expect((await f.read()).view?.name).toBe("Needs review");
  expect(await f.plan()).toEqual([]);
  expect(await f.sync.readNotSent()).toMatchObject([{ reason: "edit_base_requires_review", values: { name: { intent: "Needs review", base: base.name } } }]);
});

it("clears unshared view details on grant loss while retaining local intent", async () => {
  const f = await setup();
  const id = randomUUID();
  await f.model.changeView(selection, { kind: "create", id, type: "table", name: "My copy", duplicateOf: base.id });
  await f.catalog([host]);
  const [entry] = await f.replica.readSnapshot((tx) => readOutbox(tx, true, undefined, true));
  expect(entry!.effect.view?.created?.config).toEqual({});
  expect(await f.plan()).toEqual([]);
  expect(entry!.command).toMatchObject({ payload: { name: "My copy" } });
  expect(await f.sync.readNotSent()).toEqual([]);
  expect(await f.sync.discardNotSent(entry!.id)).toBe(false);
});

it("keeps the explicit refusal when discovery no longer advertises view commands", async () => {
  const f = await setup();
  await f.model.changeView(selection, { kind: "create", id: randomUUID(), type: "table", name: "Queued earlier" });
  f.advertise(false);
  expect(await f.plan()).toEqual([]);
  expect(await f.sync.readNotSent()).toMatchObject([{ reason: "view_commands_unavailable" }]);
});

it("recovers queued views after SIGKILL before the process closes its SQLite handles", async () => {
  const root = makeTestTempDir("nibloft-view-kill-");
  cleanup.push(() => removeTestTempDir(root));
  const runner = fileURLToPath(new URL("view-config-crash-runner.ts", import.meta.url));
  const tsx = fileURLToPath(new URL("../../../server/node_modules/tsx/dist/cli.mjs", import.meta.url));
  const id = randomUUID();
  const result = spawnSync(process.execPath, [tsx, runner, root, id], { timeout: 45_000, encoding: "utf8" });
  expect(result.signal === "SIGKILL" || result.status === 137, result.stderr).toBe(true);
  const replica = await new ReplicaManager(nodeSql, nodeFiles(root)).open(testIdentity);
  cleanup.push(() => replica.close());
  const entries = await replica.readSnapshot((tx) => readOutbox(tx));
  expect(entries.map(({ state }) => state)).toEqual(["queued", "queued"]);
  expect(entries[1]!.command.dependsOn).toEqual([entries[0]!.id]);
  const model = new DatabaseModel(replica, {
    accountId: testIdentity.accountId,
    sync: SyncEngine.open(replica, {
      ...clock,
      transport: {} as SyncTransport,
      digest: async (value) => createHash("sha256").update(value).digest(),
    }),
    transport: fakeProjection(original).transport,
  });
  const view = model.openView(selection, { viewId: id });
  try {
    expect((await view.read())?.info.view).toMatchObject({ name: "Recovered", type: "list" });
  } finally {
    view.close();
  }
}, 60_000);

it("checks the authored setting before queueing a stale sheet's edits", async () => {
  const f = await setup();
  await f.model.changeView(selection, { kind: "update", id: base.id, patch: { name: "Earlier edit" } });
  await expect(
    f.model.changeView(selection, {
      kind: "update",
      id: base.id,
      patch: { name: "From old sheet" },
      expected: { name: base.name },
    }),
  ).rejects.toThrow("changed while editing");
  expect((await f.read()).view?.name).toBe("Earlier edit");
});

it("does not let a row-only selector use a followed database's editor grant", async () => {
  const f = await setup();
  await expect(f.model.changeView({ ...selection, rowId: "row-0" }, { kind: "create", id: randomUUID(), type: "table", name: "From row" })).rejects.toThrow();
  expect(await f.outbox()).toHaveLength(0);
});

it("enforces the 64-view placement limit before writing to the journal", async () => {
  const added: MobileDatabaseFrame[] = Array.from({ length: 63 }, (_, index) => ({
    type: "view",
    view: { ...base, id: "view-" + index, position: index + 1 },
  }));
  const f = await setup([...original, ...added]);
  await expect(f.model.changeView(selection, { kind: "create", id: randomUUID(), type: "table", name: "Extra view" })).rejects.toThrow("too many views");
  expect(await f.outbox()).toHaveLength(0);
});

it("rejects a 51st filter before projecting any part of the edit", async () => {
  const f = await setup();
  const filters = Array.from({ length: 51 }, () => ({ propertyId: "amount", operator: "eq" as const, value: 1 }));
  await expect(f.model.changeView(selection, { kind: "update", id: base.id, patch: { name: "Queued", config: { filters } } })).rejects.toThrow();
  expect(await f.outbox()).toHaveLength(0);
  expect((await f.read()).view?.name).toBe(base.name);
});

// Reviewer probe P13. The revision endpoint can observe newer data than the projection.
it("holds an edit when revision capture sees a newer browser value than the projection", async () => {
  const f = await setup();
  f.setRevisionSource(withView({ ...base, config: { ...base.config, sorts: [{ propertyId: "amount", direction: "asc" }] } }));
  expect(await f.model.refresh(selection, true)).toBe("current");
  await f.model.changeView(selection, { kind: "update", id: base.id, patch: { config: { sorts: [] } } });
  const [entry] = await f.outbox();
  expect(entry!.command.base).not.toHaveProperty("config:sorts");
  expect(await f.plan()).toEqual([]);
  expect((await f.sync.readNotSent())[0]).toMatchObject({ reason: "edit_base_requires_review" });
});

it("scrubs copied view settings on an account-wide grant reset even without a deleted page", async () => {
  const f = await setup();
  await f.model.changeView(selection, { kind: "create", id: randomUUID(), type: "table", name: "My copy", duplicateOf: base.id });
  expect((await f.outbox())[0]?.effect.view?.created?.config).toEqual(base.config);
  await f.replica.write((tx) => markReset(tx, "grants_changed"));
  const [entry] = await f.outbox();
  expect(entry).toMatchObject({ state: "queued", receipt: null, effect: { view: { created: { name: "My copy", config: {} } } } });
  expect(entry?.effect.view?.created?.config).toEqual({});
  expect(await f.replica.read("SELECT 1 FROM database_frames")).toHaveLength(0);
});

it("discards applied view overlays on an account-wide grant reset", async () => {
  const f = await setup();
  const renamed = { ...base, name: "Applied before grant reset" };
  await f.model.changeView(selection, { kind: "update", id: base.id, patch: { name: renamed.name } });
  const batch = await f.plan();
  await acknowledge(
    f.replica,
    batch,
    { generation, session },
    {
      incarnation: generation,
      outcomes: [{ id: batch[0]!.command.id, outcome: "applied", target: target(renamed, 2) }],
    },
    new Set(),
    at,
  );
  expect(await f.outbox()).toMatchObject([{ state: "applied" }]);
  await f.replica.write((tx) => markReset(tx, "grants_changed"));
  expect(await f.outbox()).toEqual([]);
});

it("refuses view writes before reconciling a restored backup", async () => {
  const f = await setup();
  const restored = vi.spyOn(f.replica, "restoredFromBackup", "get").mockReturnValue(true);
  try {
    await expect(f.model.changeView(selection, { kind: "update", id: base.id, patch: { name: "From restore" } })).rejects.toThrow("unavailable");
    expect(await f.outbox()).toHaveLength(0);
  } finally {
    restored.mockRestore();
  }
});

it("does not cover an applied view receipt with a catalog pull", async () => {
  const f = await setup();
  const renamed = { ...base, name: "Applied" };
  await f.model.changeView(selection, { kind: "update", id: base.id, patch: { name: renamed.name } });
  const batch = await f.plan();
  await acknowledge(
    f.replica,
    batch,
    { generation, session },
    {
      incarnation: generation,
      outcomes: [{ id: batch[0]!.command.id, outcome: "applied", target: target(renamed, 2) }],
    },
    new Set(),
    at,
  );
  await f.catalog();
  expect((await f.read()).view?.name).toBe(renamed.name);
  expect(await f.outbox()).toMatchObject([{ state: "applied" }]);
});

it("holds an older-session edit when revision observation says the view is locked", async () => {
  const f = await setup();
  await f.model.changeView(selection, { kind: "update", id: base.id, patch: { name: "Before sign-in" } });
  await f.signIn("another-session");
  const batch = await f.plan("another-session", async () => {
    throw new ConnectionError("locked", { status: 423 });
  });
  expect(batch).toEqual([]);
  expect(await f.sync.readNotSent()).toMatchObject([{ reason: "locked" }]);
});

it("rejects a database response claiming settlement of an unrequested command", async () => {
  const f = await setup();
  f.injectSettlement(randomUUID());
  await expect(f.model.refresh(selection)).rejects.toMatchObject({ code: "malformed" });
  expect((await f.read()).views).toEqual([base]);
});

it("keeps view writes out of the generic enqueue entry point", async () => {
  const f = await setup();
  await expect(
    f.sync.enqueue({
      type: "view.create",
      payload: { id: randomUUID(), name: "Generic", type: "table", databaseId: selection.databaseId },
      base: {},
      dependsOn: [],
    }),
  ).rejects.toThrow("database model");
  expect(await f.outbox()).toHaveLength(0);
});

it.each(["queued", "sent"] as const)("projects a %s edit across a new sign-in and chains the next edit on it", async (state) => {
  const f = await setup();
  await f.model.changeView(selection, { kind: "update", id: base.id, patch: { name: "Older" } });
  if (state === "sent") expect(await f.plan()).toHaveLength(1);
  await f.signIn("another-session");
  expect(await f.model.refresh(selection)).toBe("current");
  expect((await f.read()).view?.name).toBe("Older");
  await f.model.changeView(selection, { kind: "update", id: base.id, patch: { name: "Newer" } });
  const [older, newer] = await f.outbox();
  expect(newer!.command).toMatchObject({ base: { name: { commandId: older!.id } }, dependsOn: [older!.id] });
  const [first, second] = await f.plan();
  expect(second!.command).toMatchObject({ base: { name: { commandId: first!.command.id } }, dependsOn: [first!.command.id] });
  expect((await f.read()).view?.name).toBe("Newer");
});

it("holds a new-session edit when its older prerequisite needs review", async () => {
  const f = await setup();
  await f.model.changeView(selection, { kind: "update", id: base.id, patch: { name: "Older" } });
  await f.signIn("another-session");
  expect(await f.model.refresh(selection)).toBe("current");
  await f.model.changeView(selection, { kind: "update", id: base.id, patch: { name: "Newer" } });
  const browser = { ...base, name: "Browser edit" };
  expect(await f.plan("another-session", async () => target(browser, 2))).toEqual([]);
  expect(await f.sync.readNotSent()).toMatchObject([
    { reason: "edit_base_requires_review", command: { payload: { name: "Older" } } },
    { reason: "dependency_failed", command: { payload: { name: "Newer" } } },
  ]);
});

it("orders the two position changes of a swap and holds the second when the first is refused", async () => {
  const f = await setup([...original, { type: "view", view: second }]);
  await f.model.changeView(selection, { kind: "move", id: second.id, direction: -1 });
  const batch = await f.plan();
  const first = batch[0]!.command.id;
  const last = batch[1]!.command.id;
  expect(batch[1]!.command.dependsOn).toEqual([first]);
  await acknowledge(
    f.replica,
    batch,
    { generation, session },
    {
      incarnation: generation,
      outcomes: [
        { id: first, outcome: "conflicted", current: target(second, 2) },
        { id: last, outcome: "blocked", reason: "dependency_failed", dependencyId: first },
      ],
    },
    new Set(),
    at,
  );
  expect(await f.sync.readNotSent()).toMatchObject([{ reason: "conflicted" }, { reason: "dependency_failed" }]);
  expect((await f.read()).views.map(({ id }) => id)).toEqual([base.id, second.id]);
});

it("refreshes again for a view receipt applied during the first pull", async () => {
  const f = await setup();
  const id = randomUUID();
  await f.model.changeView(selection, { kind: "create", id, type: "table", name: "Created then deleted" });
  const batch = await f.plan();
  f.projection.fault(async () => {
    f.projection.fault(undefined);
    const created = { id, name: "Created then deleted", type: "table" as const, position: 1, config: {} };
    await acknowledge(
      f.replica,
      batch,
      { generation, session },
      {
        incarnation: generation,
        outcomes: [{ id: batch[0]!.command.id, outcome: "applied", target: target(created) }],
      },
      new Set(),
      at,
    );
  });
  expect(await f.model.refresh(selection)).toBe("current");
  expect((await f.read()).views.map(({ id }) => id)).toEqual([base.id]);
  expect(await f.outbox()).toEqual([]);
});

it("renames one of 30 views without re-evaluating 10,000 rows or refetching unchanged view revisions", async () => {
  const big = dataset(10_000, 8);
  const existing = big.find((frame) => frame.type === "view")!.view;
  const extra: MobileDatabaseFrame[] = Array.from({ length: 29 }, (_, index) => ({
    type: "view",
    view: { ...existing, id: "extra-" + index, name: "Extra " + index, position: index + 1 },
  }));
  const f = await setup([...big, ...extra]);
  const view = f.model.openView(selection);
  try {
    expect((await view.read(0, 10))?.info.views).toHaveLength(30);
    expect(view.lastWork.evaluatedRows).toBe(10_000);
    const renamed = { ...existing, name: "Renamed" };
    await f.model.changeView(selection, { kind: "update", id: existing.id, patch: { name: renamed.name } });
    expect((await view.read(0, 10))?.info.view?.name).toBe(renamed.name);
    expect(view.lastWork).toMatchObject({ evaluatedRows: 0, filterRows: 0 });
    const batch = await f.plan();
    await acknowledge(
      f.replica,
      batch,
      { generation, session },
      {
        incarnation: generation,
        outcomes: [{ id: batch[0]!.command.id, outcome: "applied", target: target(renamed, 2) }],
      },
      new Set(),
      at,
    );
    const next = [...withView(renamed, big), ...extra];
    f.setRevisionSource(next);
    f.projection.snapshot(selection.databaseId, next);
    const before = f.revisionReads();
    expect(await f.model.refresh(selection)).toBe("current");
    expect(f.revisionReads() - before).toBe(1);
    expect((await view.read(0, 10))?.info.view?.name).toBe(renamed.name);
    expect(view.lastWork).toMatchObject({ evaluatedRows: 0, filterRows: 0 });
  } finally {
    view.close();
  }
}, 600_000);

it("ignores pending view commands from a different generation", async () => {
  const f = await setup();
  await f.model.changeView(selection, { kind: "update", id: base.id, patch: { name: "Old generation" } });
  await f.replica.write(function* (tx) {
    yield* tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET generation = ?", ["b".repeat(32)]);
  });
  expect((await f.read()).view?.name).toBe(base.name);
});

it("limits cross-session view dependencies to the same placement", async () => {
  const f = await setup();
  await f.model.changeView(selection, { kind: "update", id: base.id, patch: { name: "Source edit" } });
  const [prior] = await f.outbox();
  const nextSession = "another-session";
  await f.signIn(nextSession);
  await expect(
    f.sync.enqueueViews(function* (_tx, queue) {
      return yield* queue(
        {
          type: "view.create",
          payload: {
            id: randomUUID(),
            databaseId: selection.databaseId,
            type: "table",
            name: "Linked view",
            owner: { pageId: host.id, blockId: "linked" },
          },
          base: {},
          dependsOn: [prior!.id],
        },
        {},
        { generation, session: nextSession },
      );
    }),
  ).rejects.toThrow("prerequisite");
  expect(await f.outbox()).toHaveLength(1);
});
