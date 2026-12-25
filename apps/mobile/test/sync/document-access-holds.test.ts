import { createHash, randomBytes } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { AccountRecovery, type RecoveryIntent } from "../../src/account/recovery/flow";
import { ConnectionError } from "../../src/connection/errors";
import { DocumentDrafts } from "../../src/document/drafts";
import { recoveryUpdate } from "../../src/document/edit/access";
import type { MobileCatalogEntry } from "../../src/reuse/contracts";
import { appendDocumentUpdate, compactDocument } from "../../src/storage";
import { ReplicaManager } from "../../src/storage/manager";
import { replicaMigrations } from "../../src/storage/migrations";
import { documentEditHoldMigration } from "../../src/sync/migrations";
import { SyncEngine, type SyncTransport } from "../../src/sync";
import { applyChanges, base64url, replaceCatalog } from "../../src/sync/catalog";
import { nodeFiles, nodeSql } from "../storage/node-driver";
import { testIdentity } from "../storage/storage.corpus";

const generation = "a".repeat(32);
const session = "device-session";
const sidebar: MobileCatalogEntry = { type: "sidebar", hidden: [], homePageId: "personal-page", inboxPageId: null, captureTargetPageId: null };
const team = { type: "space", id: "team", name: "Team", kind: "shared", icon: null, role: "editor", order: 0 } as const;
const page = { type: "page", id: "team-page", workspaceId: team.id, kind: "page", pageType: "document",
  title: "Team document", role: "editor", position: 0, icon: null, parentId: null, tree: null } as const;
const ownPage = { ...page, id: "personal-page", workspaceId: "personal", role: "full" } as const;
const initial: MobileCatalogEntry[] = [page, ownPage, team, sidebar];
const retained: MobileCatalogEntry[] = [ownPage, sidebar];
const watermark = (frames: MobileCatalogEntry[], seq = "1") => ({ incarnation: generation, seq, frameCount: frames.length, proof: "a".repeat(43) });
const roots: string[] = [];
const stores: Awaited<ReturnType<ReplicaManager["open"]>>[] = [];
afterEach(async () => {
  for (const store of stores.splice(0)) await store.close();
  for (const root of roots.splice(0)) await removeTestTempDir(root);
});

async function fixture() {
  const root = await mkdtemp(join(tmpdir(), "nibloft-document-hold-"));
  roots.push(root);
  const manager = new ReplicaManager(nodeSql, nodeFiles(root));
  const open = async () => {
    const replica = await manager.open(testIdentity);
    stores.push(replica);
    return replica;
  };
  const replica = await open();
  await replaceCatalog(replica, session, watermark(initial), initial, 1_000);
  const teamBytes = recoveryUpdate("Team data and pending typing");
  await replica.write(function* (tx) {
    yield* appendDocumentUpdate(tx, { pageId: page.id, operationId: "remote", bytes: recoveryUpdate("Server copy"), origin: "remote" });
    yield* compactDocument(tx, page.id);
    yield* appendDocumentUpdate(tx, { pageId: page.id, operationId: "lost-receipt", bytes: teamBytes, origin: "local" });
    yield* tx.run({ table: "document_edits" },
      "INSERT INTO document_edits (page_id, operation_id, session, generation, dispatched, typed) VALUES (?, ?, ?, ?, 1, ?)",
      [page.id, "lost-receipt", session, generation, "Team typing"]);
    yield* appendDocumentUpdate(tx, { pageId: ownPage.id, operationId: "personal-update", bytes: recoveryUpdate("Personal typing"), origin: "local" });
  });
  return { manager, replica, open, teamBytes };
}

it.each(["snapshot", "delta"] as const)("preserves the original dispatched operation before a %s purges the team page", async (mode) => {
  const { replica, open, teamBytes } = await fixture();
  if (mode === "snapshot") await replaceCatalog(replica, session, watermark(retained, "2"), retained, 2_000);
  else await applyChanges(replica, session, initial, {
    changes: [{ type: "remove", mask: base64url(Uint8Array.of(0b0000_0101)) }],
    cursor: { stream: "catalog", generation, position: "2" }, watermark: watermark(retained, "2"),
  }, 2_000);
  expect(await replica.read("SELECT page_id FROM document_snapshots")).toEqual([]);
  await replica.write((tx) => compactDocument(tx, page.id));
  expect(await replica.read("SELECT page_id FROM document_snapshots")).toEqual([]);
  expect(await replica.read("SELECT operation_id FROM sync_detached_updates")).toEqual([]);
  await replica.close();
  const reopened = await open();
  expect(await reopened.read("SELECT page_id, workspace_id FROM document_edit_holds")).toEqual([{ page_id: page.id, workspace_id: team.id }]);
  expect(await reopened.read("SELECT operation_id, bytes, acknowledged FROM document_updates WHERE page_id = ?", [page.id]))
    .toEqual([{ operation_id: "lost-receipt", bytes: teamBytes, acknowledged: 0 }]);
  expect(await reopened.read("SELECT operation_id, dispatched, typed FROM document_edits"))
    .toEqual([{ operation_id: "lost-receipt", dispatched: 1, typed: "Team typing" }]);
  expect(await reopened.read("SELECT operation_id FROM document_updates WHERE page_id = ?", [ownPage.id]))
    .toEqual([{ operation_id: "personal-update" }]);
});

it("exports unrelated personal work and retains the team edit through account recovery and discard", async () => {
  const { manager, replica, teamBytes } = await fixture();
  await replaceCatalog(replica, session, watermark(retained, "2"), retained, 2_000);
  let saved: RecoveryIntent | null = null;
  const recovery = new AccountRecovery(manager, testIdentity, {
    load: async () => saved, save: async (intent) => { saved = intent; }, remove: async () => { saved = null; },
  });
  const share = vi.fn(async (_value: string) => true);
  expect(await recovery.exportBeforeDeletion(share, String)).toBe(true);
  expect(share.mock.calls[0]?.[0]).toContain(ownPage.id);
  expect(share.mock.calls[0]?.[0]).not.toContain(page.id);
  await recovery.begin("sign_out", replica);
  expect(await recovery.finish()).toBe(false);
  expect(await recovery.export(share, String)).toBe(true);
  await recovery.confirmation(true);
  expect(await recovery.getIntent()).toMatchObject({ phase: "choice" });
  await expect(manager.delete(testIdentity, { discardUnsent: true })).rejects.toMatchObject({ code: "pending-work" });
  expect(await replica.read("SELECT operation_id, bytes FROM document_updates WHERE page_id = ?", [page.id]))
    .toEqual([{ operation_id: "lost-receipt", bytes: teamBytes }]);
});

it("locks everything unsent when the device session is revoked, also after a relaunch and without any limit of offline use", async () => {
  const { manager, replica, open } = await fixture();
  let saved: RecoveryIntent | null = null;
  const recovery = new AccountRecovery(manager, testIdentity, {
    load: async () => saved, save: async (intent) => { saved = intent; }, remove: async () => { saved = null; },
  });
  await recovery.begin("session_revoked", replica);
  expect(await recovery.finish()).toBe(false);
  await replica.close();
  const reopened = await open();
  const share = vi.fn(async (_value: string) => true);
  expect(await recovery.export(share, String)).toBe(false);
  expect(share).not.toHaveBeenCalled();
  expect(await recovery.getIntent()).toMatchObject({ phase: "choice", locked: true });
  expect(await reopened.read("SELECT page_id FROM document_edit_holds ORDER BY page_id")).toEqual([ownPage.id, page.id].sort().map((page_id) => ({ page_id })));
});

it("keeps a pending edit locked until an exact live editor proof confirms a surviving page share", async () => {
  const { replica } = await fixture();
  const independent: MobileCatalogEntry[] = [page, ...retained];
  await replaceCatalog(replica, session, watermark(independent, "2"), independent, 2_000);
  let allowed = false;
  const proof = vi.fn<SyncTransport["revisions"]>(async (id) => {
    if (!allowed) throw new ConnectionError("api_error", { status: 404 });
    return { id, incarnation: generation, revision: "r", fields: {
      location: { revision: "r", value: { parentId: null, workspaceId: team.id } },
      lifecycle: { revision: "r", value: null },
      pageType: { revision: "r", value: "document" },
    } };
  });
  const transport: SyncTransport = {
    session: async () => session,
    snapshot: async () => ({ entries: independent, watermark: watermark(independent, "2"), nextCursor: null }),
    changes: async () => ({ changes: [], watermark: watermark(independent, "2"),
      cursor: { stream: "catalog", generation, position: "2" }, more: false, fingerprintVersion: 1 }),
    revisions: proof,
    commands: async () => ({ incarnation: generation, outcomes: [] }),
  };
  const engine = SyncEngine.open(replica, { transport, randomBytes, now: () => 2_000, digest: async (value) => createHash("sha256").update(value).digest() });
  await engine.sync();
  expect(proof).toHaveBeenCalledWith(page.id, session);
  expect(await replica.read("SELECT page_id FROM document_edit_holds")).toEqual([{ page_id: page.id }]);
  allowed = true;
  await engine.sync();
  expect(await replica.read("SELECT page_id FROM document_edit_holds")).toEqual([]);
  expect(await replica.read("SELECT operation_id FROM document_edits")).toEqual([{ operation_id: "lost-receipt" }]);
});

it("locks only the expired workspace while the account deadline is live, and hides its cached body without removing it", async () => {
  const { replica, open } = await fixture();
  await replica.write((tx) => tx.run({ table: "document_drafts", key: page.id },
    "INSERT INTO document_drafts (page_id, create_id, session, generation) VALUES (?, 'existing-draft', ?, ?)",
    [page.id, session, generation]));
  let elapsedMs = 0;
  const transport: SyncTransport = {
    session: async () => session,
    snapshot: async () => ({ entries: initial, watermark: watermark(initial), nextCursor: null }),
    changes: async () => ({ changes: [], watermark: watermark(initial),
      cursor: { stream: "catalog", generation, position: "1" }, more: false, fingerprintVersion: 1 }),
    revisions: async (id) => ({ id, incarnation: generation, revision: "r", fields: {} }),
    commands: async () => ({ incarnation: generation, outcomes: [] }),
    clientPolicy: async (_session, workspace, _signal, observe) => {
      observe?.({ mode: "enabled", serverTime: "1000", authorizedUntil: workspace === team.id ? "2000" : "10000" });
      return { revision: 1, instanceRevision: 1, limits: {}, features: {}, storage: null };
    },
    policyClock: () => ({ bootId: "test-boot", elapsedMs, wallMs: 1_000 + elapsedMs }),
  };
  const engine = SyncEngine.open(replica, {
    transport, randomBytes, now: () => 1_000 + elapsedMs, digest: async (value) => createHash("sha256").update(value).digest(),
  });
  expect(await engine.sync()).toMatchObject({ phase: "idle" });
  expect(await replica.read("SELECT page_id FROM document_edit_holds")).toEqual([]);
  expect(await replica.read("SELECT page_id FROM document_snapshots")).toEqual([{ page_id: page.id }]);
  const drafts = new DocumentDrafts(replica, () => true, () => "unused");
  expect(await drafts.read(page.id)).toBeDefined();
  elapsedMs = 1_000;
  await expect(drafts.save(page.id, "Should remain locked")).rejects.toMatchObject({ code: "forbidden" });
  await expect(drafts.discard(page.id)).rejects.toMatchObject({ code: "forbidden" });
  await engine.checkPolicyDeadlines();
  expect(await replica.read("SELECT page_id FROM document_edit_holds")).toEqual([{ page_id: page.id }]);
  expect(await drafts.read(page.id)).toBeUndefined();
  expect(await replica.read("SELECT page_id FROM document_snapshots")).toEqual([{ page_id: page.id }]);
  await replica.close();
  expect(await (await open()).read("SELECT page_id FROM document_edit_holds")).toEqual([{ page_id: page.id }]);
});

/** The migrations of a replica from before edits were locked. */
const beforeHolds = replicaMigrations.slice(0, replicaMigrations.indexOf(documentEditHoldMigration));

it("fences an older replica's detached recovery bytes when their grant is absent at upgrade", async () => {
  const root = await mkdtemp(join(tmpdir(), "nibloft-legacy-document-hold-"));
  roots.push(root);
  const files = nodeFiles(root);
  const old = await new ReplicaManager(nodeSql, files, beforeHolds).open(testIdentity);
  stores.push(old);
  await replaceCatalog(old, session, watermark(retained), retained, 1_000);
  const bytes = recoveryUpdate("Previously detached text");
  await old.write((tx) => tx.run(
    { table: "sync_detached_updates" },
    "INSERT INTO sync_detached_updates(page_id, operation_id, bytes) VALUES (?, 'recovered-text', ?)",
    [page.id, bytes],
  ));
  await old.close();
  const manager = new ReplicaManager(nodeSql, files);
  const upgraded = await manager.open(testIdentity);
  stores.push(upgraded);
  expect(await upgraded.read("SELECT page_id, generation FROM document_edit_holds")).toEqual([{ page_id: page.id, generation: null }]);
  expect(await upgraded.read("SELECT bytes FROM sync_detached_updates")).toEqual([{ bytes }]);
  const flow = new AccountRecovery(manager, testIdentity, {
    load: async () => null, save: async () => undefined, remove: async () => undefined,
  });
  const share = vi.fn(async () => true);
  expect(await flow.exportBeforeDeletion(share, String)).toBe(false);
  expect(share).not.toHaveBeenCalled();
});

it("releases an older recovery scrub only when the original generation and a fresh exact grant agree", async () => {
  const root = await mkdtemp(join(tmpdir(), "nibloft-scrubbed-document-hold-"));
  roots.push(root);
  const files = nodeFiles(root);
  const old = await new ReplicaManager(nodeSql, files, beforeHolds).open(testIdentity);
  stores.push(old);
  const disputed = { ...page, id: "disputed-page" };
  const bytes = recoveryUpdate("Queued before the scrub");
  await old.write(function* (tx) {
    // At this point the earlier client's scrub has removed both catalog tables' contents.
    for (const id of [page.id, disputed.id]) {
      yield* appendDocumentUpdate(tx, { pageId: id, operationId: id, bytes, origin: "local" });
      yield* tx.run({ table: "document_edits" },
        "INSERT INTO document_edits (page_id, operation_id, session, generation) VALUES (?, ?, 'old-session', ?)",
        [id, id, generation]);
      yield* tx.run({ table: "document_drafts" },
        "INSERT INTO document_drafts (page_id, create_id, session, generation) VALUES (?, ?, 'old-session', ?)",
        [id, id, id === page.id ? generation : "b".repeat(32)]);
    }
    yield* tx.run({ table: "sync_recovery" }, "INSERT INTO sync_recovery VALUES (1, 'session_revoked', 'choice')");
  });
  await old.close();
  const replica = await new ReplicaManager(nodeSql, files).open(testIdentity);
  stores.push(replica);
  expect(await replica.read("SELECT page_id, generation FROM document_edit_holds ORDER BY page_id")).toEqual([
    { page_id: disputed.id, generation: null },
    { page_id: page.id, generation },
  ]);
  const frames = [...initial, disputed];
  const proof = vi.fn<SyncTransport["revisions"]>().mockRejectedValue(new ConnectionError("api_error", { status: 404 }));
  const transport: SyncTransport = {
    session: async () => session,
    snapshot: async () => ({ entries: frames, watermark: watermark(frames), nextCursor: null }),
    changes: async () => ({ changes: [], watermark: watermark(frames),
      cursor: { stream: "catalog", generation, position: "1" }, more: false, fingerprintVersion: 1 }),
    revisions: proof,
    commands: async () => ({ incarnation: generation, outcomes: [] }),
  };
  const engine = SyncEngine.open(replica, { transport, randomBytes, now: () => 2_000, digest: async (value) => createHash("sha256").update(value).digest() });
  expect(await engine.resumeExpiredSession("old-session")).toEqual({ phase: "idle" });
  expect(await replica.read("SELECT page_id FROM document_edit_holds ORDER BY page_id")).toEqual([{ page_id: disputed.id }, { page_id: page.id }]);
  proof.mockImplementation(async (id) => ({ id, incarnation: generation, revision: "r", fields: {
    location: { revision: "r", value: { parentId: null, workspaceId: team.id } },
    lifecycle: { revision: "r", value: null },
    pageType: { revision: "r", value: "document" },
  } }));
  expect(await engine.sync()).toEqual({ phase: "idle" });
  expect(proof.mock.calls).toEqual([[page.id, session], [page.id, session]]);
  expect(await replica.read("SELECT page_id FROM document_edit_holds")).toEqual([{ page_id: disputed.id }]);
  expect(await replica.read("SELECT bytes FROM document_updates ORDER BY page_id")).toEqual([{ bytes }, { bytes }]);
});
