import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it as test, vi } from "vitest";
import { attachments, filePageBodies, pages } from "../../../server/src/db/schema.ts";
import { fileStore } from "../../../server/src/files.ts";
import { mobileGeneration } from "../../../server/src/mobile/commands/generation.ts";
import { insertUser } from "../../../server/src/users.ts";
import { createSession } from "../../../server/src/auth/sessions.ts";
import { Client } from "../../../server/test/helpers.ts";
import { textAnchorFromSelection, textAnchorSchema } from "../../src/reuse/content";
import { ConnectionClient } from "../../src/connection/client";
import { ConnectionError } from "../../src/connection/errors";
import { ReplicaManager } from "../../src/storage/manager";
import { FileInkSync } from "../../src/ink/sync/annotations";
import { pendingFileInk, pendingSurfaceInk } from "../../src/ink/sync/migration";
import { inkTransports } from "../../src/ink/sync/transport";
import { newUuid } from "../../src/ink/sync/uuid";
import { replaceCatalog } from "../../src/sync/catalog";
import { anchorFromSelection } from "../../src/ink/marks/anchor";
import { describeMarkRefusal, discardRefusedMark, readRefusedMarks } from "../../src/ink/marks/failures";
import { page } from "../downloads/fixtures";
import { nodeFiles, nodeSql } from "../storage/node-driver";

// Highlights, underlines and strike-throughs between the iPad's File ink engine and the browser, through the real
// server: its mobile annotation route for the iPad, and the browser's own annotation routes.
const it = (name, fn) => test(name, fn, 30_000);

vi.mock("expo-crypto", () => ({ getRandomValues: (bytes) => globalThis.crypto.getRandomValues(bytes) }));

const cleanup = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

const samplePdf = readFileSync(new URL("../../modules/study-ink/ios/Resources/Sample.pdf", import.meta.url));

/** The same connected iPad and browser as test/ink/sync.real-server.test.mjs. */
async function fixture() {
  const { startConnectionServers } = await import("../connection/real-server.mjs");
  const local = await startConnectionServers();
  cleanup.push(local.close);
  const instance = local.instances[0];
  const browser = new Client(instance.app);
  browser.cookie = instance.cookie;
  let offline = false;
  let catalog = { profiles: [], accounts: [] };
  const tokens = new Map();
  const client = new ConnectionClient({
    vault: {
      loadCatalog: async () => structuredClone(catalog),
      saveCatalog: async (value) => {
        catalog = structuredClone(value);
      },
      loadRevocations: async () => [],
      saveRevocations: async () => {},
      read: async (key) => structuredClone(tokens.get(key) ?? null),
      write: async (key, value) => {
        tokens.set(key, structuredClone(value));
      },
      remove: async (key) => {
        tokens.delete(key);
      },
    },
    transport: async (request) => {
      if (offline && request.url.includes("/api/mobile/v1/")) throw new ConnectionError("offline", { delivery: "unsent" });
      return local.transport(request);
    },
    crypto: {
      randomToken: () => randomBytes(32).toString("base64url"),
      pkceChallenge: async (value) => createHash("sha256").update(value).digest("base64url"),
    },
    clock: () => ({ elapsedMs: performance.now(), wallMs: Date.now(), bootId: "text-marks-integration" }),
  });
  const profile = await client.connectServer(instance.issuer);
  const { handle, authorizeUrl } = await client.beginAuthorization(profile, { redirectUri: "https://nibloft.com/ipad/callback" });
  const identity = await client.completeAuthorization(handle, await instance.approve(authorizeUrl));
  const root = await mkdtemp(join(tmpdir(), "nibloft-text-marks-"));
  cleanup.push(() => removeTestTempDir(root));
  const manager = new ReplicaManager(nodeSql, nodeFiles(root));
  manager.registerUnsentWork(pendingSurfaceInk);
  manager.registerUnsentWork(pendingFileInk);
  const replicaIdentity = { canonicalOrigin: identity.issuer, accountId: identity.userId, instanceId: identity.instanceId };
  let replica = await manager.open(replicaIdentity);
  cleanup.push(() => replica.close());
  const db = instance.app.db;
  const transports = inkTransports(client, identity, async () => mobileGeneration(db));
  const ok = (response, status = 200) => {
    expect(response.statusCode, response.body).toBe(status);
    return response.json();
  };
  const workspaceId = (await browser.get("/api/workspaces")).json().workspaces.find((w) => w.role === "owner").id;
  const f = {
    browser,
    identity,
    db,
    instance,
    workspaceId,
    transports,
    ok,
    get replica() {
      return replica;
    },
    /** The catalog this iPad has: these File pages, or none. */
    catalog(entries) {
      return replaceCatalog(
        replica,
        "session",
        { incarnation: mobileGeneration(db), seq: String(Date.now()), frameCount: entries.length + 1, proof: "x".repeat(43) },
        [{ type: "sidebar", hidden: [], homePageId: null, inboxPageId: null, captureTargetPageId: null }, ...entries.map(({ id, workspaceId }) => ({ ...page(id, workspaceId), pageType: "file" }))],
        Date.now(),
      );
    },
    setOffline(value) {
      offline = value;
    },
    /** Close and reopen the replica, as after a force quit. */
    async relaunch() {
      await replica.close();
      replica = await manager.open(replicaIdentity);
      cleanup.push(() => replica.close());
      return replica;
    },
  };
  return f;
}

/** A File page with the sample PDF, in `workspaceId`, shown on the iPad, and its engine after a first sync. */
async function pdfPage(f, workspaceId = f.workspaceId) {
  const pageId = randomUUID();
  const fileId = randomUUID();
  const sha256 = createHash("sha256").update(samplePdf).digest("hex");
  await fileStore(f.instance.app.config.dataDir).putBuffer(fileId, samplePdf, "application/pdf");
  f.db.insert(pages).values({ id: pageId, workspaceId, parentId: null, pageType: "file", kind: "page", title: "Slides" }).run();
  f.db.insert(attachments).values({ id: fileId, sha256, pageId, filename: "Slides.pdf", mimeType: "application/pdf", size: samplePdf.length }).run();
  f.db.insert(filePageBodies).values({ pageId, attachmentId: fileId }).run();
  const p = {
    pageId,
    fileId,
    workspaceId,
    engine: null,
    open: () => (p.engine = new FileInkSync(f.replica, pageId, f.transports.annotations)),
    /** What the browser reads. */
    web: async () => f.ok(await f.browser.get(`/api/attachments/${fileId}/annotations`)).annotations,
  };
  return p;
}

async function shown(f, p) {
  await f.catalog([{ id: p.pageId, workspaceId: p.workspaceId }]);
  p.open();
  await p.engine.sync();
  return p;
}

/** Every write request the iPad sends: its commands as sent. */
function recordWrites(f) {
  const requests = [];
  const real = f.transports.annotations.write;
  vi.spyOn(f.transports.annotations, "write").mockImplementation(async (...args) => {
    requests.push(structuredClone(args[3]));
    return real(...args);
  });
  return requests;
}

// What PDFKit sends for "light into sugar. The leaf takes" on page 2, two lines (test/ink/text-selection.test.ts).
const selection = {
  pages: [{ page: 1, rotation: 0, rects: [[0.39744, 0.10255, 0.15515, 0.01768], [0.11765, 0.13285, 0.11572, 0.01768]] }],
  text: "light into sugar.\nThe leaf takes",
  before: "Plants turn ",
  after: " in carbon dioxide.\nPhotosynthesis happens in the chloroplast.",
};
const inkAnchor = { v: 1, pages: [{ page: 1 }], strokes: [{ tool: "pen", color: "#2563eb", width: 0.004, points: [[0.2, 0.3, 0.5, 0], [0.4, 0.35, 0.6, 16]] }] };
const ink = () => ({ id: randomUUID(), color: "blue", anchor: inkAnchor });

it("an iPad highlight reaches the browser with the anchor the browser makes, and a browser highlight with its note reaches the iPad", async () => {
  const f = await fixture();
  const p = await shown(f, await pdfPage(f));
  const id = randomUUID();
  const anchor = anchorFromSelection(selection);
  await p.engine.commitText({ type: "create", id, kind: "highlight", color: "green", anchor });
  await p.engine.sync();
  expect(p.engine.getSnapshot()).toMatchObject({ pending: 0, failed: 0 });

  const [web] = await p.web();
  expect(web).toMatchObject({ id, kind: "highlight", color: "green", page: 1, comment: null, createdBy: f.identity.userId });
  expect(textAnchorSchema.parse(web.anchor)).toEqual(web.anchor);
  // The anchor the browser itself makes from the same two lines as it shows them, the same text and context.
  expect(web.anchor).toEqual(textAnchorFromSelection({ pages: selection.pages, text: "light into sugar. The leaf takes", before: selection.before, after: selection.after }));
  expect(web.anchor.text).toMatchObject({ quote: "light into sugar. The leaf takes", prefix: "Plants turn " });
  expect(web.anchor.text.suffix).toMatch(/^ in carbon dioxide\. Photosynthesis/);

  // The browser underlines text on a page turned a quarter, with a note; the iPad shows it, note and all.
  const theirs = randomUUID();
  const turned = textAnchorFromSelection({ pages: [{ page: 2, rotation: 90, rects: [[0.8, 0.1, 0.02, 0.2]] }], text: "chloroplast", before: "in the ", after: "." });
  f.ok(await f.browser.put(`/api/attachments/${p.fileId}/annotations/${theirs}`, { kind: "underline", color: "purple", anchor: turned, comment: "Exam topic" }));
  await p.engine.sync();
  expect(p.engine.getMarks()).toEqual([
    { id, kind: "highlight", color: "green", anchor, comment: null, pending: false },
    { id: theirs, kind: "underline", color: "purple", anchor: turned, comment: "Exam topic", pending: false },
  ]);
  expect(p.engine.view()).toEqual([]);
});

it("a recolour from the iPad changes only the colour on the server: anchor, quote, page, file and note stay as they were", async () => {
  const f = await fixture();
  const p = await shown(f, await pdfPage(f));
  const id = randomUUID();
  f.ok(await f.browser.put(`/api/attachments/${p.fileId}/annotations/${id}`, { kind: "highlight", color: "yellow", anchor: anchorFromSelection(selection), comment: "Keep me" }));
  // As if made on an earlier version of the file, with the quote the browser stored then.
  const sqlite = f.db.$client;
  sqlite.prepare("UPDATE file_annotations SET file_sha = ?, quote = ? WHERE id = ?").run("e".repeat(64), "light into sugar (as first quoted)", id);
  const row = () => sqlite.prepare("SELECT anchor, quote, page, file_sha, comment, kind, color, rev FROM file_annotations WHERE id = ?").get(id);
  const before = row();
  await p.engine.sync();
  const requests = recordWrites(f);
  await p.engine.commitText({ type: "recolor", id, color: "purple" });
  await p.engine.sync();
  expect(requests.flat().map(({ type, value }) => [type, value])).toEqual([["change", { color: "purple" }]]);
  expect(before).toMatchObject({ file_sha: "e".repeat(64), comment: "Keep me", color: "yellow" });
  expect(row()).toEqual({ ...before, color: "purple", rev: before.rev + 1 });
});

it("makes, recolours and deletes a highlight offline, survives a relaunch, and each reaches the browser once", async () => {
  const f = await fixture();
  const p = await shown(f, await pdfPage(f));
  const id = randomUUID();
  f.setOffline(true);
  await p.engine.commitText({ type: "create", id, kind: "strike", color: "red", anchor: anchorFromSelection(selection) });
  await p.engine.commitText({ type: "recolor", id, color: "orange" });
  await expect(p.engine.sync()).rejects.toThrow();
  await f.relaunch();
  p.open();
  await p.engine.load();
  expect(p.engine.getSnapshot()).toMatchObject({ pending: 2 });
  expect(p.engine.getMarks()).toMatchObject([{ id, kind: "strike", color: "orange", pending: true }]);
  f.setOffline(false);
  const requests = recordWrites(f);
  await p.engine.sync();
  expect(requests.map((commands) => commands.map(({ type, baseRev }) => [type, baseRev ?? null]))).toEqual([[["create", null]], [["change", 1]]]);
  expect(await p.web()).toMatchObject([{ id, kind: "strike", color: "orange", rev: 2 }]);

  f.setOffline(true);
  await p.engine.commitText({ type: "delete", id });
  expect(p.engine.getMarks()).toEqual([]);
  f.setOffline(false);
  await p.engine.sync();
  expect(await p.web()).toEqual([]);
  expect(p.engine.getSnapshot()).toMatchObject({ pending: 0, failed: 0 });
  expect(p.engine.getMarks()).toEqual([]);
  await p.engine.sync();
  expect(requests).toHaveLength(3);
});

it("sends a highlight exactly once when the app is killed after the server applied it but before the reply", async () => {
  const f = await fixture();
  const p = await shown(f, await pdfPage(f));
  const id = randomUUID();
  await p.engine.commitText({ type: "create", id, kind: "highlight", color: "yellow", anchor: anchorFromSelection(selection) });
  await p.engine.commitText({ type: "recolor", id, color: "blue" });
  const real = f.transports.annotations.write;
  const delivered = [];
  vi.spyOn(f.transports.annotations, "write").mockImplementationOnce(async (...args) => {
    await real(...args);
    delivered.push(...structuredClone(args[3]));
    throw new Error("lost");
  });
  await expect(p.engine.sync()).rejects.toThrow("lost");
  vi.restoreAllMocks();
  expect(delivered.map(({ type }) => type)).toEqual(["create"]);

  await f.relaunch();
  p.open();
  const requests = recordWrites(f);
  await p.engine.sync();
  // The create goes again byte for byte and the server answers from its receipt; the recolour follows.
  expect(requests[0]).toEqual(delivered);
  expect(requests.flat().map(({ type }) => type)).toEqual(["create", "change"]);
  const web = await p.web();
  expect(web).toHaveLength(1);
  expect(web[0]).toMatchObject({ id, color: "blue", rev: 2 });
  expect(p.engine.getSnapshot()).toMatchObject({ pending: 0, failed: 0 });
});

it("a highlight queued between two ink edits of the same page goes in the same request, and ink is not held when it is refused", async () => {
  const f = await fixture();
  const p = await shown(f, await pdfPage(f));
  const mark = randomUUID();
  f.ok(await f.browser.put(`/api/attachments/${p.fileId}/annotations/${mark}`, { kind: "highlight", color: "yellow", anchor: anchorFromSelection(selection) }));
  await p.engine.sync();
  f.setOffline(true);
  const first = ink();
  const second = ink();
  await p.engine.commit([{ items: [first] }]);
  await p.engine.commitText({ type: "recolor", id: mark, color: "green" });
  await p.engine.commit([{ items: [second] }]);
  // The browser deletes the highlight meanwhile: the server refuses the recolour.
  f.ok(await f.browser.delete(`/api/attachments/${p.fileId}/annotations/${mark}`));
  f.setOffline(false);
  const requests = recordWrites(f);
  await p.engine.sync();
  expect(requests.map((commands) => commands.map(({ annotationId }) => annotationId))).toEqual([[first.id, mark, second.id]]);
  const web = await p.web();
  expect(web.map(({ id }) => id).sort()).toEqual([first.id, second.id].sort());
  expect(p.engine.view().map(({ id }) => id)).toEqual([first.id, second.id]);
  expect(p.engine.getSnapshot()).toMatchObject({ pending: 0, failed: 1 });
  expect(p.engine.getMarks()).toEqual([]);
  const [refusal] = await readRefusedMarks(f.replica);
  expect(refusal).toMatchObject({ annotationId: mark, type: "change", reason: "target_deleted", page: 2 });
  expect(describeMarkRefusal(refusal, "Slides", (key, values) => (values ? `${key}${JSON.stringify(values)}` : key))).toEqual({
    title: "reader.kind.highlight · reader.markRecolored",
    quote: "“light into sugar. The leaf takes”",
    where: 'Slides · reader.pageN{"page":2}',
    message: "reader.markRefusedDeleted",
  });
});

it("the browser deleting a highlight first ends the iPad's queued recolour in Changes not sent, and Discard clears it", async () => {
  const f = await fixture();
  const p = await shown(f, await pdfPage(f));
  const id = randomUUID();
  f.ok(await f.browser.put(`/api/attachments/${p.fileId}/annotations/${id}`, { kind: "highlight", color: "yellow", anchor: anchorFromSelection(selection) }));
  await p.engine.sync();
  f.setOffline(true);
  await p.engine.commitText({ type: "recolor", id, color: "pink" });
  f.ok(await f.browser.delete(`/api/attachments/${p.fileId}/annotations/${id}`));
  f.setOffline(false);
  await p.engine.sync();
  expect(p.engine.getSnapshot()).toMatchObject({ pending: 0, failed: 1 });
  expect(p.engine.getMarks()).toEqual([]);
  const [refusal] = await readRefusedMarks(f.replica);
  expect(refusal).toMatchObject({ annotationId: id, type: "change", reason: "target_deleted", quote: "light into sugar. The leaf takes", page: 2 });
  await discardRefusedMark(f.replica, refusal);
  await vi.waitFor(() => expect(p.engine.getSnapshot().failed).toBe(0));
  const requests = recordWrites(f);
  await p.engine.sync();
  expect(requests).toEqual([]);
  expect(await p.web()).toEqual([]);
});

it("access ending: refused when the iPad doesn't know yet, set aside once it does; both listed, neither sent again", async () => {
  const f = await fixture();
  const owner = f.db.transaction((tx) => insertUser(tx, { name: "Owner", email: "owner@example.test", role: "member", locale: "en", passwordHash: "disabled" }));
  const theirs = new Client(f.instance.app);
  theirs.cookie = "nibloft_session=" + createSession(f.db, owner.id).token;
  const workspace = await theirs.personalWorkspace();
  const a = await pdfPage(f, workspace);
  const b = await pdfPage(f, workspace);
  for (const { pageId } of [a, b]) f.ok(await theirs.put(`/api/pages/${pageId}/shares`, { userId: f.identity.userId, role: "editor" }));
  await f.catalog([a, b].map(({ pageId }) => ({ id: pageId, workspaceId: workspace })));
  for (const p of [a, b]) {
    p.open();
    await p.engine.sync();
  }

  // Page a: the owner makes this person a viewer while the highlight is queued; the server refuses it.
  f.setOffline(true);
  const refusedId = randomUUID();
  await a.engine.commitText({ type: "create", id: refusedId, kind: "highlight", color: "yellow", anchor: anchorFromSelection(selection) });
  // Page b: the share ends and the iPad's catalog learns it before the highlight is sent.
  const asideId = randomUUID();
  await b.engine.commitText({ type: "create", id: asideId, kind: "underline", color: "blue", anchor: anchorFromSelection(selection) });
  f.ok(await theirs.put(`/api/pages/${a.pageId}/shares`, { userId: f.identity.userId, role: "viewer" }));
  expect((await theirs.delete(`/api/pages/${b.pageId}/shares/${f.identity.userId}`)).statusCode).toBeLessThan(300);
  await f.catalog([{ id: a.pageId, workspaceId: workspace }]);
  f.setOffline(false);
  const requests = recordWrites(f);
  await a.engine.sync();
  await b.engine.sync().catch(() => undefined);
  expect(requests.flat().map(({ annotationId }) => annotationId)).toEqual([refusedId]);

  const refusals = await readRefusedMarks(f.replica);
  expect(refusals.map(({ annotationId, reason }) => [annotationId, reason]).sort()).toEqual(
    [
      [refusedId, "no_permission"],
      [asideId, "set_aside"],
    ].sort(),
  );
  for (const refusal of refusals) await discardRefusedMark(f.replica, refusal);
  expect(await readRefusedMarks(f.replica)).toEqual([]);
  await a.engine.sync();
  expect(requests).toHaveLength(1);
  expect(f.ok(await theirs.get(`/api/attachments/${a.fileId}/annotations`)).annotations).toEqual([]);
  expect(f.ok(await theirs.get(`/api/attachments/${b.fileId}/annotations`)).annotations).toEqual([]);
});

it("ink commands queued by the build before text marks still send, in order, with text marks queued after them", async () => {
  const f = await fixture();
  const p = await shown(f, await pdfPage(f));
  const drawn = ink();
  const [{ incarnation, fileId, sha256 }] = await f.replica.readSnapshot((tx) =>
    tx.all("SELECT incarnation, file_id AS fileId, file_sha256 AS sha256 FROM file_ink_reads WHERE page_id = ?", [p.pageId]),
  );
  expect(fileId).toBe(p.fileId);
  // The rows the build before text marks journals (src/ink/sync/annotations.ts on main): a create, then an erase
  // that waits for it.
  const value = (strokes) => JSON.stringify({ kind: "ink", color: "blue", anchor: { ...inkAnchor, strokes } });
  await f.replica.write(function* (tx) {
    const created = yield* tx.run(
      { table: "file_ink_commands", key: "older-1" },
      'INSERT INTO file_ink_commands(id, page_id, annotation_id, type, value, base_rev, "after", created_at) VALUES (?, ?, ?, ?, ?, NULL, NULL, ?)',
      [newUuid(), p.pageId, drawn.id, "create", value(inkAnchor.strokes), Date.now()],
    );
    yield* tx.run(
      { table: "file_ink_commands", key: "older-2" },
      'INSERT INTO file_ink_commands(id, page_id, annotation_id, type, value, base_rev, "after", created_at) VALUES (?, ?, ?, ?, ?, NULL, ?, ?)',
      [newUuid(), p.pageId, drawn.id, "change", value([{ ...inkAnchor.strokes[0], width: 0.006 }]), Number(created.lastInsertRowId), Date.now()],
    );
  });
  expect([incarnation, sha256].every(Boolean)).toBe(true);
  await f.relaunch();
  p.open();
  await p.engine.load();
  const mark = randomUUID();
  await p.engine.commitText({ type: "create", id: mark, kind: "highlight", color: "gray", anchor: anchorFromSelection(selection) });
  const requests = recordWrites(f);
  await p.engine.sync();
  expect(requests.map((commands) => commands.map(({ annotationId, type }) => [annotationId === drawn.id ? "ink" : "mark", type]))).toEqual([
    [
      ["ink", "create"],
      ["mark", "create"],
    ],
    [["ink", "change"]],
  ]);
  const web = await p.web();
  expect(web.find(({ id }) => id === drawn.id)).toMatchObject({ kind: "ink", rev: 2, anchor: { strokes: [{ width: 0.006 }] } });
  expect(web.find(({ id }) => id === mark)).toMatchObject({ kind: "highlight", color: "gray" });
  expect(p.engine.getSnapshot()).toMatchObject({ pending: 0, failed: 0 });
});

it("shows text marks the iPad already holds without downloading them again, and fetches their notes once", async () => {
  const f = await fixture();
  const p = await shown(f, await pdfPage(f));
  const id = randomUUID();
  f.ok(await f.browser.put(`/api/attachments/${p.fileId}/annotations/${id}`, { kind: "highlight", color: "blue", anchor: anchorFromSelection(selection), comment: "Why?" }));
  await p.engine.sync();
  // As the build before text marks stored the browser's highlight: no note.
  await f.replica.write(function* (tx) {
    yield* tx.run({ table: "file_ink_annotations", key: id }, "UPDATE file_ink_annotations SET value = json_remove(value, '$.comment') WHERE id = ?", [id]);
  });
  await f.relaunch();
  p.open();
  const reads = vi.spyOn(f.transports.annotations, "read");
  await p.engine.load();
  expect(p.engine.getMarks()).toMatchObject([{ id, color: "blue", comment: null }]);
  expect(reads).not.toHaveBeenCalled();
  await p.engine.sync();
  expect(p.engine.getMarks()).toMatchObject([{ id, comment: "Why?" }]);
  expect(reads.mock.calls.map(([, , query]) => query)).toEqual([{}]);
  await p.engine.sync();
  expect(reads.mock.calls.at(-1)[2]).toHaveProperty("since");
});
