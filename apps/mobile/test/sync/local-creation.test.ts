import { randomBytes, randomUUID } from "node:crypto";
import { describe, expect, it, onTestFinished, vi } from "vitest";
import { applyUpdate, Doc, encodeStateAsUpdate, XmlElement, XmlText } from "yjs";
import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { DatabaseModel } from "../../src/database/model";
import { ConnectionError } from "../../src/connection/errors";
import { DocumentDrafts } from "../../src/document/drafts";
import { FileInkSync, type AnnotationTransport } from "../../src/ink/sync/annotations";
import { FilePageQueue } from "../../src/file/queue";
import { SurfaceInkSync, type SurfaceTransport } from "../../src/ink/sync/surface";
import { catalogNavigation } from "../../src/scenes/state";
import { follow as followTarget, makeWindow, shownEntry, updatePane } from "../../src/tabs/model";
import { SidebarEdits } from "../../src/sidebar/edits";
import { SyncEngine, type SyncTransport } from "../../src/sync";
import { uuid7 } from "../../src/sync/outbox";
import { dataset, device, fakeProjection, follow, selection } from "../database/fixture";
import { testIdentity } from "../storage/storage.corpus";
import { catalog, fixture, generation, hash, page, space } from "../downloads/fixtures";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

vi.mock("expo-crypto", () => ({ getRandomValues: (bytes: Uint8Array) => { bytes.set(randomBytes(bytes.length)); return bytes; } }));

const operation = () => uuid7(randomBytes(16), Date.now());
const personal = { ...space(), kind: "account" } as const;
const engineFor = (r: Parameters<typeof SyncEngine.open>[0]) => SyncEngine.open(r, {
  transport: { supportsSidebarCommands: () => true } as SyncTransport,
  digest: async () => new Uint8Array(32),
  randomBytes,
});

async function checkout(scope = space()) {
  const root = makeTestTempDir("nibloft-local-creation-");
  const f = await fixture(root);
  onTestFinished(async () => {
    await f.close();
    await removeTestTempDir(root);
  });
  await catalog(f.replica, [scope]);
  return { f, root };
}

describe("offline creation", () => {
  it("journals a child Document's text behind the offline parent across restart and lost receipt", async () => {
    const { f, root } = await checkout();
    const engine = engineFor(f.replica);
    const edits = new SidebarEdits(engine);
    const parent = randomUUID();
    const child = randomUUID();
    const command = await edits.create({ id: parent, workspaceId: "w", title: "Parent", parentId: null, linkInParent: false });
    await edits.create({ id: child, workspaceId: "w", title: "Child", parentId: parent, linkInParent: false });
    expect(await f.replica.read("SELECT command->'dependsOn' AS dependencies FROM sync_outbox WHERE command->>'$.payload.id' = ?", [child]))
      .toEqual([{ dependencies: JSON.stringify([command]) }]);
    const drafts = new DocumentDrafts(f.replica, () => true, operation);
    await drafts.save(child, "First line");
    await drafts.save(child, "First line\nSecond line");
    await f.close();

    const next = await fixture(root);
    onTestFinished(() => next.close());
    const reopened = new DocumentDrafts(next.replica, () => true, operation);
    expect(await reopened.read(child)).toMatchObject({ text: "First line\nSecond line" });
    const attempts: string[] = [];
    const remote = new Doc();
    const send = async (_id: string, _generation: string, updates: readonly { id: string; update: string }[]) => {
      attempts.push(JSON.stringify(updates));
      for (const { update } of updates) applyUpdate(remote, Buffer.from(update, "base64url"));
      if (attempts.length === 1) throw new Error("Lost response");
    };
    await reopened.flush(send, () => true);
    expect(attempts).toEqual([]);

    await catalog(next.replica, [space(), page(parent), { ...page(child), parentId: parent }], "2");
    await next.replica.write((tx) => tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET state = 'applied'"));
    await reopened.flush(send, () => true);
    await reopened.flush(send, () => true);
    expect(attempts).toHaveLength(2);
    expect(attempts[0]).toBe(attempts[1]);
    expect(remote.getXmlFragment("default").toString()).toBe("<paragraph>First line</paragraph><paragraph>Second line</paragraph>");
    expect(await next.replica.read("SELECT * FROM document_updates WHERE acknowledged = 0")).toEqual([]);
    remote.destroy();
  });

  it("keeps a page made offline editable with no body: typed, saved, killed, reopened, edited again, then sent once", async () => {
    const { f, root } = await checkout();
    const edits = new SidebarEdits(engineFor(f.replica));
    const id = randomUUID();
    await edits.create({ id, workspaceId: "w", title: "Offline", parentId: null, linkInParent: false });
    const drafts = new DocumentDrafts(f.replica, () => true, operation);
    drafts.retain(id);
    const first = await drafts.read(id);
    expect(first).toMatchObject({ text: "", base: expect.anything() });
    await drafts.save(id, "Typed offline", first!.base);
    expect(await drafts.read(id)).toMatchObject({ text: "Typed offline", issue: undefined, base: expect.anything() });
    await f.close();

    const next = await fixture(root);
    onTestFinished(() => next.close());
    const reopened = new DocumentDrafts(next.replica, () => true, operation);
    reopened.retain(id);
    const read = await reopened.read(id);
    expect(read).toMatchObject({ text: "Typed offline", issue: undefined, base: expect.anything() });
    expect(read?.awaitingBody).toBeUndefined();
    await reopened.save(id, "Typed offline\nEdited again", read!.base);
    expect(await reopened.read(id)).toMatchObject({ text: "Typed offline\nEdited again", issue: undefined, base: expect.anything() });

    const sent: string[] = [];
    const remote = new Doc();
    const send = async (_id: string, _generation: string, updates: readonly { id: string; update: string }[]) => {
      for (const { id: operationId, update } of updates) {
        sent.push(operationId);
        applyUpdate(remote, Buffer.from(update, "base64url"));
      }
    };
    await catalog(next.replica, [space(), page(id)], "2");
    await next.replica.write((tx) => tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET state = 'applied'"));
    await reopened.flush(send, () => true);
    await reopened.flush(send, () => true);
    expect(new Set(sent).size).toBe(sent.length);
    expect(remote.getXmlFragment("default").toString()).toBe("<paragraph>Typed offline</paragraph><paragraph>Edited again</paragraph>");
    expect(await next.replica.read("SELECT * FROM document_updates WHERE acknowledged = 0")).toEqual([]);
    // Sent, and still no body downloaded: no body was ever removed, so the draft stays editable on what it holds.
    expect(await reopened.read(id)).toMatchObject({ text: "Typed offline\nEdited again", issue: undefined, base: expect.anything() });
    remote.destroy();
  });

  it("retires an empty iPad draft on confirmation so it cannot hide later web edits", async () => {
    const { f } = await checkout();
    f.queue.stop();
    await f.queue.settled();
    const id = randomUUID();
    const drafts = new DocumentDrafts(f.replica, () => true, operation);
    await new SidebarEdits(engineFor(f.replica)).create({ id, workspaceId: "w", title: "Note", parentId: null, linkInParent: false });
    expect(await drafts.read(id)).toMatchObject({ text: "" });
    await catalog(f.replica, [space(), page(id)], "2");
    await f.replica.write((tx) => tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET state = 'applied'"));
    expect(await drafts.read(id)).toMatchObject({ text: "" });
    const web = new Doc();
    const paragraph = new XmlElement("paragraph");
    web.getXmlFragment("default").push([paragraph]);
    const text = new XmlText();
    paragraph.push([text]);
    text.insert(0, "Edited on web");
    await f.replica.write((tx) => tx.run({ table: "download_pages" },
      "INSERT INTO download_pages(page_id, generation, kind, body, version) VALUES (?, ?, 'document', ?, '2')", [id, generation, encodeStateAsUpdate(web)]));
    web.destroy();
    expect(await new DocumentDrafts(f.replica, () => true, operation).read(id)).toBeUndefined();
    expect(await f.replica.read("SELECT retired FROM document_drafts")).toEqual([{ retired: 1 }]);
    expect(await f.replica.read("SELECT version FROM download_pages WHERE page_id = ?", [id])).toEqual([{ version: "2" }]);
  });

  it("retries a locked draft after a newer writable catalog and preserves a missing draft until discard", async () => {
    const { f } = await checkout(personal);
    const id = randomUUID();
    const drafts = new DocumentDrafts(f.replica, () => true, operation);
    await new SidebarEdits(engineFor(f.replica)).create({ id, workspaceId: "w", title: "Note", parentId: null, linkInParent: false });
    await drafts.save(id, "Text from this iPad");
    await catalog(f.replica, [personal, page(id)], "2");
    await f.replica.write((tx) => tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET state = 'applied'"));
    const send = vi.fn().mockRejectedValueOnce(new ConnectionError("locked", { status: 423 })).mockResolvedValue(undefined);
    await drafts.flush(send, () => true);
    expect(await drafts.read(id)).toMatchObject({ text: "Text from this iPad", issue: "locked" });
    await catalog(f.replica, [personal, { ...page(id), locked: true }], "3");
    await drafts.flush(send, () => true);
    expect(send).toHaveBeenCalledTimes(1);
    await catalog(f.replica, [personal, page(id)], "4");
    await drafts.flush(send, () => true);
    expect(send).toHaveBeenCalledTimes(2);
    expect(send.mock.calls[0]?.[2]).toEqual(send.mock.calls[1]?.[2]);
    await drafts.save(id, "Text from this iPad with an unsent addition");
    send.mockRejectedValueOnce(new ConnectionError("api_error", { status: 404, serverCode: "not_found" }));
    await drafts.flush(send, () => true);
    expect(await drafts.read(id)).toMatchObject({ text: "Text from this iPad with an unsent addition", issue: "gone" });
    await catalog(f.replica, [personal], "5");
    expect(await drafts.read(id)).toMatchObject({ issue: "gone" });
    const target = { type: "page", id, databaseId: "removed-parent" } as const;
    const window = updatePane(makeWindow(), "main", (pane) => followTarget(pane, target));
    const { tree } = await engineFor(f.replica).readSidebarSnapshot();
    expect(tree.documentRecovery).toEqual([id]);
    expect(tree.unlisted?.some((entry) => entry.id === id)).toBeFalsy();
    const available = () => false;
    expect(shownEntry(catalogNavigation(window, true, available, new Set(tree.documentRecovery)).main).target).toEqual(target);
    await drafts.discard(id);
    expect(await drafts.read(id)).toBeUndefined();
    const after = await engineFor(f.replica).readSidebarSnapshot();
    expect(after.tree.documentRecovery).toBeUndefined();
    expect(shownEntry(catalogNavigation(window, true, available, new Set(after.tree.documentRecovery)).main).target.type).toBe("destination");
    expect(await drafts.authored(id)).toBe(true);
    expect(await f.replica.read("SELECT bytes FROM sync_detached_updates")).toEqual([]);
  });

  it("waits for Document update capability and clears a refusal on explicit Retry", async () => {
    const { f } = await checkout(personal);
    const id = randomUUID();
    let supported = false;
    const drafts = new DocumentDrafts(f.replica, () => true, operation, () => supported);
    await new SidebarEdits(engineFor(f.replica)).create({ id, workspaceId: "w", title: "Note", parentId: null, linkInParent: false });
    await drafts.save(id, "Text");
    await catalog(f.replica, [personal, page(id)], "2");
    await f.replica.write((tx) => tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET state = 'applied'"));
    const send = vi.fn().mockRejectedValueOnce(new ConnectionError("forbidden")).mockResolvedValue(undefined);
    await drafts.flush(send, () => true);
    expect(send).not.toHaveBeenCalled();
    expect(await drafts.read(id)).toMatchObject({ text: "Text", issue: "upgrade" });
    supported = true;
    await drafts.flush(send, () => true);
    expect(await drafts.read(id)).toMatchObject({ issue: "forbidden" });
    await drafts.retry(id);
    await drafts.flush(send, () => true);
    expect(send).toHaveBeenCalledTimes(2);
    expect(await drafts.read(id)).toMatchObject({ text: "Text", issue: undefined });
  });

  it("merges a newer verified snapshot into both a line deletion and subsequent queued keystrokes", async () => {
    const { f } = await checkout();
    f.queue.stop();
    await f.queue.settled();
    const id = randomUUID();
    const web = new Doc();
    onTestFinished(() => web.destroy());
    const drafts = new DocumentDrafts(f.replica, () => true, operation);
    await new SidebarEdits(engineFor(f.replica)).create({ id, workspaceId: "w", title: "Note", parentId: null, linkInParent: false });
    await drafts.save(id, "Device one\nDevice two\nDevice three");
    await catalog(f.replica, [space(), page(id)], "2");
    await f.replica.write((tx) => tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET state = 'applied'"));
    const release = drafts.retain(id);
    const send = async (_id: string, _generation: string, updates: readonly { update: string }[]) => {
      for (const { update } of updates) applyUpdate(web, Buffer.from(update, "base64url"));
    };
    await drafts.flush(send, () => true);
    const initial = await drafts.read(id);
    const blocks = web.getXmlFragment("default");
    ((blocks.get(1) as XmlElement).get(0) as XmlText).insert(0, "WEB ");
    ((blocks.get(2) as XmlElement).get(0) as XmlText).insert(0, "!!");
    const snapshot = () => f.replica.write((tx) => tx.run({ table: "download_pages" },
      "INSERT OR REPLACE INTO download_pages(page_id, generation, kind, body, version) VALUES (?, ?, 'document', ?, '3')",
      [id, generation, encodeStateAsUpdate(web)]));
    await snapshot();
    const base = await drafts.save(id, "Device two\nDevice three", initial?.base);
    await drafts.save(id, "Device two\nDevice three typed", base);
    expect(await drafts.read(id)).toMatchObject({ text: "WEB Device two\n!!Device three typed", issue: undefined });
    await drafts.flush(send, () => true);
    expect(blocks.toString()).toBe("<paragraph>WEB Device two</paragraph><paragraph>!!Device three typed</paragraph>");

    const typing = await drafts.read(id);
    blocks.insert(1, [new XmlElement("heading")]);
    await snapshot();
    await drafts.save(id, "WEB Device two continued\n!!Device three typed", typing?.base);
    expect(await drafts.read(id)).toMatchObject({ issue: "rich", text: "WEB Device two continued\n!!Device three typed" });
    await drafts.flush(send, () => true);
    expect(blocks.toString()).toBe("<paragraph>WEB Device two</paragraph><heading></heading><paragraph>!!Device three typed</paragraph>");
    await release();
    expect(await drafts.read(id)).toMatchObject({ issue: "rich" });
  });

  it.each(["notebook", "whiteboard"] as const)("reopens an offline %s with its first gesture and sends after creation", async (pageType) => {
    const { f, root } = await checkout();
    const id = randomUUID();
    const parentId = randomUUID();
    const editor = new SidebarEdits(engineFor(f.replica));
    await editor.create({ id: parentId, workspaceId: "w", title: "Parent", parentId: null, linkInParent: false });
    await editor.create({ id, workspaceId: "w", parentId, title: pageType, pageType, linkInParent: false,
      ...(pageType === "notebook" && { initialSheetId: id }),
    });
    let requests = 0;
    const transport: SurfaceTransport = {
      async manifest() { requests++; throw new Error("Server still offline"); },
      async items() { throw new Error("Unexpected item read"); },
      async ops() { throw new Error("Unexpected command"); },
    };
    const surface = new SurfaceInkSync(f.replica, id, transport);
    await surface.load();
    expect(surface.getSnapshot().editable).toBe(true);
    const stroke = randomUUID();
    await surface.commit(id, [{ items: [{ id: stroke, payload: { data: "TkkBQAABKAABAAAA" } }] }]);
    await surface.sync();
    expect(requests).toBe(0);
    await f.close();

    const next = await fixture(root);
    onTestFinished(() => next.close());
    const later = new SurfaceInkSync(next.replica, id, transport);
    await later.load();
    expect(later.getSnapshot().pending).toBe(1);
    expect(later.getSnapshot().items.map((item) => item.id)).toEqual([stroke]);
    await catalog(next.replica, [space(), page(parentId), { ...page(id), pageType, parentId }], "2");
    transport.manifest = async () => {
      const initial = later.getSnapshot().manifest!;
      return { notModified: false, manifest: { ...initial, seq: 1, scopes: initial.scopes.map((scope) => ({ ...scope, seq: 1 })) }, etag: null };
    };
    transport.items = async () => ({ scopeId: id, epoch: { incarnation: generation, generation: 1 }, mode: "full", items: [], deleted: [], cursor: 0, next: null });
    transport.ops = async (_id, operations) => operations.map(({ opId }) => ({
      opId, outcome: "applied", status: 200, replayed: false, items: [{ id: stroke, rev: 1 }], scopes: [],
    }));
    await later.sync();
    expect(later.getSnapshot().pending).toBe(0);
    expect(later.getSnapshot().items.map((item) => item.id)).toEqual([stroke]);
  });
  it("reopens a new row with its pending cells and Document body", async () => {
    const source = fakeProjection(dataset(1, 5));
    const d = await device(source.transport, undefined, { catalog: [{ ...page(selection.databaseId), kind: "database" }] });
    onTestFinished(() => d.close());
    await follow(d.model);
    const id = randomUUID();
    await d.model.createRow(selection, { id, title: "Offline row", values: { amount: 4 } });
    await d.model.setCells(selection, id, { amount: 7 });
    await new DocumentDrafts(d.replica, () => true, operation).save(id, "Row notes");
    await d.replica.close();

    const replica = await d.manager.open(testIdentity);
    try {
      const model = new DatabaseModel(replica, { accountId: testIdentity.accountId, transport: source.transport, sync: engineFor(replica) });
      const view = model.openView(selection);
      try {
        expect((await view.readRowWindow(id))?.rows[0]?.row).toMatchObject({ title: "Offline row", values: { amount: 7 } });
        expect(await new DocumentDrafts(replica, () => true, operation).read(id)).toMatchObject({ text: "Row notes" });
        const rows = await replica.read<{ id: string; type: string; dependencies: string }>(
          "SELECT id, command->>'type' AS type, command->'dependsOn' AS dependencies FROM sync_outbox ORDER BY sequence",
        );
        expect(rows.map(({ type }) => type)).toEqual(["row.create", "row.setCells"]);
        expect(JSON.parse(rows[1]!.dependencies)).toContain(rows[0]!.id);
      } finally {
        view.close();
      }
    } finally {
      await replica.close();
    }
  });

  it("keeps a refused Document creation in the existing unsent export journal", async () => {
    const { f } = await checkout();
    const id = randomUUID();
    const command = await new SidebarEdits(engineFor(f.replica)).create({ id, workspaceId: "w", parentId: null, title: "Notes", linkInParent: false });
    const drafts = new DocumentDrafts(f.replica, () => true, operation);
    await drafts.save(id, "Unsent notes");
    await f.replica.write((tx) => tx.run({ table: "sync_outbox" }, "UPDATE sync_outbox SET state = 'not_sent', reason = 'no_permission' WHERE id = ?", [command]));
    expect(await drafts.read(id)).toMatchObject({ text: "Unsent notes", issue: "forbidden" });
    const send = vi.fn();
    await drafts.flush(send, () => true);
    expect(send).not.toHaveBeenCalled();
    expect(await f.replica.read("SELECT page_id, acknowledged FROM document_updates")).toEqual([{ page_id: id, acknowledged: 0 }]);
  });

  it("retires the open local PDF reader when the File queue locks its workspace", async () => {
    const { f } = await checkout();
    const blob = Buffer.from("%PDF-1.7\nLocal");
    const sha256 = hash(blob);
    const queue = new FilePageQueue(f.replica, () => true, Date.now);
    const id = randomUUID();
    const stage = (await queue.pick({ workspaceId: "w", parentId: null }, async (path) => {
      await f.files.append(path, blob);
      return { filename: "Notes.pdf", hash: sha256, size: blob.length, contentType: "application/pdf" };
    }, id))!;
    const ink: AnnotationTransport = {
      incarnation: async () => generation,
      read: async () => { throw new Error("No server read for a local PDF"); },
      write: async () => { throw new Error("No server write for a local PDF"); },
    };
    const reader = new FileInkSync(f.replica, id, ink);
    await reader.load();
    expect(reader.getSnapshot().file).toEqual({ id, sha256 });

    await queue.lockAccess(["w"], "session");
    expect(reader.access.retired).toBe(true);
    expect(reader.getSnapshot().file).toBeNull();
    expect(await queue.visible(stage)).toBeUndefined();
    await queue.review(stage, "discard");
    expect(await f.replica.originalPath(sha256)).toBeTruthy();
  });

  it("keeps a picked PDF and pending annotation across restart and adopts its confirmed attachment", async () => {
    const { f, root } = await checkout();
    const parentId = randomUUID();
    await new SidebarEdits(engineFor(f.replica)).create({ id: parentId, workspaceId: "w", title: "Parent", parentId: null, linkInParent: false });
    const blob = Buffer.from("%PDF-1.7 local fixture");
    const sha256 = hash(blob);
    const queue = new FilePageQueue(f.replica, () => true, Date.now);
    const id = randomUUID();
    const stage = await queue.pick({ workspaceId: "w", parentId }, async (path) => {
      await f.files.append(path, blob);
      return { filename: "Notes.pdf", hash: sha256, size: blob.length, contentType: "application/pdf" };
    }, id);
    expect(stage).toMatch(/^[a-f0-9]{32}$/);
    expect(stage).not.toBe(id);
    const ink: AnnotationTransport = {
      incarnation: async () => generation,
      read: async () => { throw new Error("No server read for a local PDF"); },
      write: async () => { throw new Error("No server write for a local PDF"); },
    };
    const original = new FileInkSync(f.replica, id, ink);
    await original.load();
    expect(original.getSnapshot().file).toEqual({ id, sha256 });
    const annotationId = randomUUID();
    await original.commit([{ items: [{ id: annotationId, color: "red", anchor: { v: 1, pages: [{ page: 0 }], strokes: [] } }] }]);
    await original.sync();
    await f.close();

    const next = await fixture(root);
    onTestFinished(() => next.close());
    const reopened = new FileInkSync(next.replica, id, ink);
    await reopened.load();
    expect(reopened.getSnapshot().items.map((item) => item.id)).toEqual([annotationId]);
    const current = new FilePageQueue(next.replica, () => true, Date.now);
    const attachmentId = randomUUID();
    const send = vi.fn<Parameters<FilePageQueue["start"]>[1]>(async () => ({
      status: 201, notModified: false, data: { page: { id, pageType: "file" },
        body: { pageType: "file", attachmentId, sha256, size: blob.length, actions: ["download"] } },
    }));
    await current.start("session", send, undefined, async () => undefined);
    await current.drain();
    expect(send).not.toHaveBeenCalled();
    await catalog(next.replica, [space(), page(parentId)], "2");
    await current.start("session", send, undefined, async () => undefined);
    await current.drain();
    expect(send).toHaveBeenCalledTimes(1);
    expect(send.mock.calls[0]?.[2]).toMatchObject({ localPageId: id, parentId });
    await catalog(next.replica, [space(), page(parentId), { ...page(id), pageType: "file", parentId }], "3");
    const beforeBinding = vi.spyOn(ink, "write");
    await reopened.sync();
    expect(beforeBinding).not.toHaveBeenCalled();
    expect(reopened.getSnapshot().pending).toBe(1);
    beforeBinding.mockRestore();
    await current.reconcile(await current.confirmed(), "session");
    ink.read = async () => ({ status: "page", incarnation: generation, mode: "full", file: { id: attachmentId, sha256 },
      annotations: [], deleted: [], cursor: "1", next: null });
    ink.write = async (_id, _generation, file, commands) => {
      expect(file).toEqual({ id: attachmentId, sha256 });
      return commands.map(({ id, annotationId }) => ({ id, annotationId, outcome: "applied", revision: 1, deleted: false }));
    };
    const after = new FileInkSync(next.replica, id, ink);
    await after.sync();
    expect(after.getSnapshot().pending).toBe(0);
    expect(after.getSnapshot().items.map((item) => item.id)).toEqual([annotationId]);
  });

});
