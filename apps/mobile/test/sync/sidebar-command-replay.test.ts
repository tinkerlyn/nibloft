import { createHash, randomBytes, randomUUID } from "node:crypto";
import { PageActions } from "../../src/page-actions/edits";
import { SidebarEdits } from "../../src/sidebar/edits";
import { mkdtemp } from "node:fs/promises";
import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { MobileCatalogEntry, MobileCatalogWatermark, MobileCommandOutcome } from "../../src/reuse/contracts";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectionError } from "../../src/connection/errors";
import { ReplicaManager } from "../../src/storage/manager";
import { SyncEngine, type CommandDraft, type RevisionObservation, type SyncTransport } from "../../src/sync";
import { targetId } from "../../src/sync/outbox";
import type { PageFrame, JournalCommand } from "../../src/sync/types";
import { nodeFiles, nodeSql } from "../storage/node-driver";
import { testIdentity } from "../storage/storage.corpus";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

const generation = "a".repeat(32);
const workspaceId = "workspace";
const pageId = "page";
const revision = "0.0." + "a".repeat(64) + "." + "b".repeat(64);
const sidebar = { type: "sidebar", hidden: [], homePageId: null, inboxPageId: null, captureTargetPageId: null } as const;
const space = { type: "space", id: workspaceId, name: "Space", kind: "shared", icon: null, role: "owner", order: 0 } as const;
const page: PageFrame = {
  type: "page",
  id: pageId,
  workspaceId,
  parentId: null,
  title: "Original",
  icon: null,
  pageType: null,
  kind: "page",
  role: "full",
  position: 0,
  tree: { section: "space", parentId: null, createdAt: 0, spaceRow: null, sharedGrant: null },
};
const create = (id = randomUUID()): CommandDraft => ({
  type: "page.create",
  payload: { id, title: id, workspaceId, parentId: null, pageType: "document", linkInParent: false },
  base: {},
  dependsOn: [],
});
const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "nibloft-sync-"));
  const files = nodeFiles(root);
  const manager = new ReplicaManager(nodeSql, files);
  const { pendingSyncWork } = await import("../../src/sync/outbox");
  manager.registerUnsentWork(pendingSyncWork);
  cleanups.push(() => removeTestTempDir(root));
  let now = Date.now();
  let rev = generation;
  let session = "session-a";
  const frames: MobileCatalogEntry[] = [page, { ...sidebar, hidden: [] }, space];
  const submissions: string[] = [];
  const receipts = new Map<string, MobileCommandOutcome>();
  const writes = new Map<string, number>();
  let loseReply = false;
  let nextOutcome: ((command: JournalCommand) => MobileCommandOutcome | undefined) | undefined;

  const watermark = (): MobileCatalogWatermark => ({ incarnation: rev, seq: "0", frameCount: frames.length, proof: "a".repeat(43) });
  const reply = (changes: Awaited<ReturnType<SyncTransport["changes"]>>["changes"] = []) => ({
    cursor: { stream: "catalog" as const, generation: rev, position: "done" },
    more: false,
    watermark: watermark(),
    fingerprintVersion: 1 as const,
    changes,
  });
  const transport: SyncTransport = {
    supportsSidebarCommands: () => true,
    async session() {
      return session;
    },
    async snapshot() {
      return { entries: frames, watermark: watermark(), nextCursor: null };
    },
    async changes() {
      return reply();
    },
    async revisions(id) {
      return { incarnation: rev, id, revision, fields: { title: { revision, value: page.title } } };
    },
    async commands({ commands }) {
      submissions.push(JSON.stringify(commands));
      const outcomes = commands.map((command): MobileCommandOutcome => {
        const previous = receipts.get(command.id);
        if (previous) return previous;
        const outcome = nextOutcome?.(command) ?? { id: command.id, outcome: "applied", target: { id: targetId(command), fields: {}, revision } };
        if (outcome.outcome === "applied") writes.set(command.id, (writes.get(command.id) ?? 0) + 1);
        if (!(outcome.outcome === "refused" && outcome.reason === "clock_skew")) receipts.set(command.id, outcome);
        return outcome;
      });
      if (loseReply) {
        loseReply = false;
        throw new ConnectionError("timeout");
      }
      return { incarnation: rev, outcomes };
    },
  };
  async function open() {
    const replica = await manager.open(testIdentity);
    cleanups.push(() => replica.close());
    const engine = SyncEngine.open(replica, {
      transport,
      randomBytes,
      now: () => now,
      digest: async (value) => createHash("sha256").update(value).digest(),
      jitter: () => 0.5,
    });
    return { replica, engine };
  }

  return {
    open,
    submissions,
    writes,
    advance: (ms: number) => {
      now += ms;
    },
    setSession: (id: string) => {
      session = id;
    },
    restore: () => {
      rev = "b".repeat(32);
    },
    loseReply: () => {
      loseReply = true;
    },
    outcomes: (outcome?: typeof nextOutcome) => {
      nextOutcome = outcome;
    },
  };
}
const context = { generation, session: "session-a" };

describe("sidebar command replay", () => {
  it("queued navigation commands survive a session change", async () => {
    const f = await fixture();
    const { engine } = await f.open();
    await engine.sync();
    await PageActions.for(engine).favorite(pageId, true);
    const copyId = randomUUID();
    await PageActions.for(engine).duplicate(pageId, copyId);
    const observed: RevisionObservation = { ...context, target: { id: pageId, fields: { lifecycle: { revision, value: null } } } };
    await engine.enqueue({ type: "page.trash", payload: { id: pageId }, base: { lifecycle: revision }, dependsOn: [] }, {}, observed);
    await engine.enqueue(create());
    f.setSession("session-b");
    await engine.sync();
    const sent = f.submissions.flatMap((body) => JSON.parse(body).map(({ type }: JournalCommand) => type));
    const notSent = (await engine.readNotSent()).map(({ command, reason }) => command.type + ":" + reason);
    expect(sent).toContain("favorite.add");
    expect(sent).toContain("page.duplicate");
    expect(notSent).toEqual(["page.trash:edit_base_requires_review"]);
  });

  it("holds an already-sent Favourite and Duplicate when the session changes", async () => {
    const f = await fixture();
    const { engine } = await f.open();
    await engine.sync();
    await PageActions.for(engine).favorite(pageId, true);
    await PageActions.for(engine).duplicate(pageId, randomUUID());
    f.loseReply();
    expect(await engine.sync()).toMatchObject({ phase: "retry", reason: "timeout" });
    f.setSession("session-b");
    f.advance(120_000);
    expect(await engine.sync()).toEqual({ phase: "idle" });
    expect(f.submissions).toHaveLength(1);
    expect(await engine.readNotSent()).toMatchObject([
      { command: { type: "favorite.add" }, reason: "delivery_unconfirmed_after_reset" },
      { command: { type: "page.duplicate" }, reason: "delivery_unconfirmed_after_reset" },
    ]);
  });

  it("holds unsent Favourite and Duplicate after a catalog generation change", async () => {
    const f = await fixture();
    const { engine } = await f.open();
    await engine.sync();
    await PageActions.for(engine).favorite(pageId, true);
    await PageActions.for(engine).duplicate(pageId, randomUUID());
    f.restore();
    f.advance(1_000);
    expect(await engine.sync()).toEqual({ phase: "idle" });
    expect(f.submissions).toHaveLength(0);
    expect(await engine.readNotSent()).toMatchObject([
      { command: { type: "favorite.add" }, reason: "edit_base_requires_review" },
      { command: { type: "page.duplicate" }, reason: "edit_base_requires_review" },
    ]);
  });

  it("holds a sidebar command carrying a field base when the session changes", async () => {
    const f = await fixture();
    const { engine } = await f.open();
    await engine.sync();
    const prerequisite = await engine.enqueue(create());
    await engine.enqueue({ type: "favorite.add", payload: { id: pageId }, base: { lifecycle: { commandId: prerequisite } }, dependsOn: [prerequisite] });
    f.setSession("session-b");
    expect(await engine.sync()).toEqual({ phase: "idle" });
    const sent = f.submissions.flatMap((body): JournalCommand[] => JSON.parse(body));
    expect(sent.map(({ type }) => type)).toEqual(["page.create"]);
    expect(await engine.readNotSent()).toMatchObject([{ command: { type: "favorite.add" }, reason: "edit_base_requires_review" }]);
  });

  it.each([
    { type: "favorites.reorder", payload: { pageIds: [pageId] } },
    { type: "spaces.reorder", payload: { workspaceIds: [workspaceId] } },
  ] satisfies Pick<CommandDraft, "type" | "payload">[])("holds $type when the session changes", async (command) => {
    const f = await fixture();
    const { engine } = await f.open();
    await engine.sync();
    const id = await engine.enqueue({ ...command, base: {}, dependsOn: [] });
    f.setSession("session-b");
    expect(await engine.sync()).toEqual({ phase: "idle" });
    expect(f.submissions).toEqual([]);
    expect(await engine.readNotSent()).toMatchObject([{ command: { ...command, id }, reason: "edit_base_requires_review" }]);
  });

  it("a lost reply re-sends identical trash bytes once", async () => {
    const f = await fixture();
    const { engine } = await f.open();
    await engine.sync();
    const observed: RevisionObservation = { ...context, target: { id: pageId, fields: { lifecycle: { revision, value: null } } } };
    const id = await engine.enqueue({ type: "page.trash", payload: { id: pageId }, base: { lifecycle: revision }, dependsOn: [] }, {}, observed);
    f.loseReply();
    await engine.sync();
    f.advance(120_000);
    await engine.sync();
    expect(f.submissions).toHaveLength(2);
    expect(f.submissions[0]).toBe(f.submissions[1]);
    expect(f.writes.get(id)).toBe(1);
    expect(await engine.readNotSent()).toEqual([]);
  });

  it("removes the optimistic Favourite when the server refuses it", async () => {
    const f = await fixture();
    const { engine, replica } = await f.open();
    await engine.sync();
    f.outcomes((command) => ({ id: command.id, outcome: "refused", reason: "no_permission", message: "Access changed" }));
    await PageActions.for(engine).favorite(pageId, true);
    await engine.sync();
    expect((await engine.readPageTree()).favorites).toEqual([]);
    expect(await engine.readNotSent()).toEqual([]);
    const [held] = await replica.read<{ id: string; reason: string }>("SELECT id, reason FROM sync_outbox");
    expect(held?.reason).toBe("no_permission");
    expect(await engine.discardNotSent(held!.id)).toBe(false);
  });
  it("favourite and duplicate of a page created offline are sent after its create", async () => {
    const f = await fixture();
    const { engine } = await f.open();
    await engine.sync();
    const id = randomUUID();
    const prerequisite = await new SidebarEdits(engine).create({ id, workspaceId, parentId: null, title: id, linkInParent: false });
    expect((await engine.readPageTree()).spaces[0]!.roots.some(({ page }) => page.id === id)).toBe(true);
    await PageActions.for(engine).favorite(id, true);
    await PageActions.for(engine).duplicate(id, randomUUID());
    await engine.sync();
    const sent = f.submissions.flatMap((body) => JSON.parse(body).map(({ type }: JournalCommand) => type));
    const notSent = (await engine.readNotSent()).map(({ command, reason }) => command.type + ":" + reason);
    expect(notSent).toEqual([]);
    expect(sent).toEqual(["page.create", "favorite.add", "page.duplicate"]);
    const commands = f.submissions.flatMap((body): JournalCommand[] => JSON.parse(body));
    expect(commands.slice(1).map(({ dependsOn }) => dependsOn)).toEqual([[prerequisite], [prerequisite]]);
  });
});
