// Queued PDF ink and the revision each command was made against, against the real server in process. Every case is a
// sequence that must end with no confirmed edit lost, nothing duplicated, no silent overwrite of someone else's change,
// and a queue that drains or says why not. A refused command ends in recovery ("Some changes weren't kept"), is never
// applied on top of newer work, and is never reported as failed when the server applied it.
import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { createHash, randomBytes, randomUUID } from "node:crypto";
import { readFileSync } from "node:fs";
import { afterEach, expect, it as test, vi } from "vitest";
import { attachments, filePageBodies, pages } from "../../../server/src/db/schema.ts";
import { fileStore } from "../../../server/src/files.ts";
import { mobileGeneration } from "../../../server/src/mobile/commands/generation.ts";
import { Client } from "../../../server/test/helpers.ts";
import { documentDraftLifecycleMigration } from "../../src/document/migration";
import { ConnectionClient } from "../../src/connection/client";
import { ConnectionError } from "../../src/connection/errors";
import { FileInkSync } from "../../src/ink/sync/annotations";
import { pendingFileInk, pendingSurfaceInk } from "../../src/ink/sync/migration";
import { SurfaceUnavailable } from "../../src/ink/sync/surface";
import { inkTransports } from "../../src/ink/sync/transport";
import { newUuid } from "../../src/ink/sync/uuid";
import { ReplicaManager } from "../../src/storage/manager";
import { replicaMigrations } from "../../src/storage/migrations";
import { replaceCatalog } from "../../src/sync/catalog";
import { page } from "../downloads/fixtures";
import { nodeFiles, nodeSql } from "../storage/node-driver";

const it = (name, fn) => test(name, fn, 60_000);

vi.mock("expo-crypto", () => ({ getRandomValues: (bytes) => globalThis.crypto.getRandomValues(bytes) }));

const cleanup = [];
afterEach(async () => {
  vi.restoreAllMocks();
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

const samplePdf = readFileSync(new URL("../../modules/study-ink/ios/Resources/Sample.pdf", import.meta.url));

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
    clock: () => ({ elapsedMs: performance.now(), wallMs: Date.now(), bootId: "ink-file-base" }),
  });
  const profile = await client.connectServer(instance.issuer);
  const { handle, authorizeUrl } = await client.beginAuthorization(profile, { redirectUri: "https://nibloft.com/ipad/callback" });
  const identity = await client.completeAuthorization(handle, await instance.approve(authorizeUrl));
  const directory = () => {
    const dir = makeTestTempDir("nibloft-ink-file-base-");
    cleanup.push(() => removeTestTempDir(dir));
    return dir;
  };
  const replicaIdentity = { canonicalOrigin: identity.issuer, accountId: identity.userId, instanceId: identity.instanceId };
  const open = async (dir, migrations) => {
    const manager = new ReplicaManager(nodeSql, nodeFiles(dir), migrations);
    manager.registerUnsentWork(pendingSurfaceInk);
    manager.registerUnsentWork(pendingFileInk);
    const opened = await manager.open(replicaIdentity);
    cleanup.push(() => opened.close());
    return opened;
  };
  let root = directory();
  let replica = await open(root);
  const db = instance.app.db;
  const transports = inkTransports(client, identity, async () => mobileGeneration(db));
  const ok = (response, status = 200) => {
    expect(response.statusCode, response.body).toBe(status);
    return response.json();
  };
  const workspaceId = (await browser.get("/api/workspaces")).json().workspaces.find((w) => w.role === "owner").id;
  return {
    browser,
    db,
    instance,
    workspaceId,
    transports,
    ok,
    get replica() {
      return replica;
    },
    grant(target, id) {
      return replaceCatalog(
        target,
        "session",
        { incarnation: mobileGeneration(db), seq: "1", frameCount: 2, proof: "x".repeat(43) },
        [
          { type: "sidebar", hidden: [], homePageId: null, inboxPageId: null, captureTargetPageId: null },
          { ...page(id, workspaceId), pageType: "file" },
        ],
        Date.now(),
      );
    },
    setOffline(value) {
      offline = value;
    },
    /** The server's annotation receipts as if another session had sent them: this iPad signed in again since. */
    signedInAgain() {
      db.$client.prepare("UPDATE mobile_annotation_receipts SET session_id = 'an-earlier-session'").run();
    },
    /** Close and reopen the replica, as after a force quit. */
    async relaunch() {
      await replica.close();
      replica = await open(root);
      return replica;
    },
    /**
     * A replica in a new directory, opened with an older build's `migrations`. `update()` closes it and the current
     * replica, then opens it with today's migrations as the app's replica, as when the older build is updated.
     */
    async older(migrations) {
      const dir = directory();
      const old = await open(dir, migrations);
      return {
        old,
        async update() {
          await old.close();
          await replica.close();
          root = dir;
          replica = await open(root);
          return replica;
        },
      };
    },
  };
}

/**
 * The annotation transport with controls a test needs: `before` runs once just before the next write reaches the
 * server (a web change landing between the pull and the send), `lose` drops that many replies after the server
 * applied the request, and `onWrite(commands, n)` runs before write n and may return "throttle" (never sent, 429) or
 * "lose" (sent, reply lost). Every write is logged as [type, baseRev] per command with its outcome, for failure messages.
 */
function controlled(real) {
  const control = { log: [], before: null, lose: 0, onWrite: null, writes: 0 };
  const transport = {
    incarnation: () => real.incarnation(),
    read: (...args) => real.read(...args),
    async write(pageId, incarnation, file, commands, beforeSend) {
      const n = control.writes++;
      if (control.before) {
        const run = control.before;
        control.before = null;
        await run();
      }
      const act = control.onWrite ? await control.onWrite(commands, n) : undefined;
      const sent = commands.map(({ type, baseRev }) => [type, baseRev ?? null]);
      if (act === "throttle") {
        control.log.push({ sent, error: "throttled" });
        throw new SurfaceUnavailable("throttled");
      }
      let outcomes;
      try {
        outcomes = await real.write(pageId, incarnation, file, commands, beforeSend);
      } catch (error) {
        control.log.push({ sent, error: String(error?.reason ?? error?.message ?? error) });
        throw error;
      }
      control.log.push({ sent, outcomes: outcomes.map((row) => row.reason ?? row.outcome) });
      if (act === "lose" || control.lose > 0) {
        if (act !== "lose") control.lose--;
        throw new SurfaceUnavailable("offline");
      }
      return outcomes;
    },
  };
  return { transport, control };
}

const line = (x) => ({
  tool: "pen",
  color: "#2563eb",
  width: 0.004,
  points: [
    [x, 0.3, 0.5, 0],
    [x, 0.6, 0.6, 16],
  ],
});
const [A, B, C, D] = [line(0.1), line(0.2), line(0.3), line(0.4)];
const anchor = (strokes) => ({ v: 1, pages: [{ page: 1 }], strokes });
/** An iPad item as a pane would journal it. */
const item = (strokes, id = randomUUID(), color = "blue") => ({ id, color, anchor: anchor(strokes) });
/** The same annotation with other strokes: the result of an erase. */
const erased = (base, strokes) => ({ ...base, anchor: { ...base.anchor, strokes } });
/** Strokes by their x coordinate, which tells the fixtures apart. */
const xs = (strokes) => strokes.map((stroke) => stroke.points[0][0]);

/** A PDF File page on the server and in the iPad's catalog, opened online once by the engine. */
async function pdf(f) {
  const pageId = randomUUID();
  const fileId = randomUUID();
  const sha256 = createHash("sha256").update(samplePdf).digest("hex");
  await fileStore(f.instance.app.config.dataDir).putBuffer(fileId, samplePdf, "application/pdf");
  f.db.insert(pages).values({ id: pageId, workspaceId: f.workspaceId, parentId: null, pageType: "file", kind: "page", title: "Slides" }).run();
  f.db.insert(attachments).values({ id: fileId, sha256, pageId, filename: "Slides.pdf", mimeType: "application/pdf", size: samplePdf.length }).run();
  f.db.insert(filePageBodies).values({ pageId, attachmentId: fileId }).run();
  await f.grant(f.replica, pageId);
  const { transport, control } = controlled(f.transports.annotations);
  const path = (id) => `/api/attachments/${fileId}/annotations/${id}`;
  const p = {
    pageId,
    fileId,
    file: { id: fileId, sha256 },
    control,
    transport,
    engine: new FileInkSync(f.replica, pageId, transport),
    /** Live ink annotations as the web reads them, in creation order. */
    async web() {
      return f.ok(await f.browser.get(`/api/attachments/${fileId}/annotations`)).annotations.filter((a) => a.kind === "ink");
    },
    /** The web draws or replaces a whole annotation (PUT). */
    put: async (id, strokes, color = "blue") => f.ok(await f.browser.put(path(id), { kind: "ink", color, anchor: anchor(strokes) })),
    /** The web recolours an annotation (PATCH), keeping its strokes. */
    recolour: async (id, color) => f.ok(await f.browser.patch(path(id), { color })),
    remove: async (id) => f.ok(await f.browser.delete(path(id))),
    /** The annotation as the iPad's engine shows it now. */
    shown: (id) => p.engine.getSnapshot().items.find((entry) => entry.id === id),
    /** Reopen the engine on a relaunched replica, as after a force quit, or on `replica` when given. */
    async relaunch(replica) {
      p.engine = new FileInkSync(replica ?? (await f.relaunch()), pageId, transport);
      await p.engine.load();
      return p.engine;
    },
  };
  await p.engine.sync();
  return p;
}

/** What the web and the iPad show and what the iPad says, in one value so a failure prints all of it. */
async function outcome(p, settled) {
  const { pending, failed, items } = p.engine.getSnapshot();
  return {
    ...(settled && { sync: settled.status === "rejected" ? String(settled.reason?.reason ?? settled.reason?.message ?? settled.reason) : "ok" }),
    web: (await p.web()).map((a) => ({ id: a.id, color: a.color, strokes: xs(a.anchor.strokes) })),
    iPad: items.map((entry) => ({ id: entry.id, color: entry.color, strokes: xs(entry.anchor.strokes) })),
    pending,
    failed,
  };
}

const settle = (promise) => Promise.allSettled([promise]).then(([result]) => result);
const log = (p) => JSON.stringify(p.control.log);

it("archive issue 385: a create whose reply was lost, then an offline erase and undo, leaves one annotation", async () => {
  const f = await fixture();
  const p = await pdf(f);
  const original = item([A, B]);
  await p.engine.commit([{ items: [original] }]);
  // The server applies the create; the reply is lost, so the create stays queued.
  p.control.lose = 1;
  await expect(p.engine.sync()).rejects.toBeInstanceOf(SurfaceUnavailable);
  f.setOffline(true);
  await p.engine.commit([{ replace: original.id, base: p.shown(original.id), items: [] }]);
  // Undo of the erase: the native history brings the annotation back under a new ID, only while the old one is absent.
  const restored = { ...original, id: randomUUID() };
  await p.engine.commit([{ items: [restored], restore: original.id }]);
  f.setOffline(false);
  const settled = await settle(p.engine.sync());
  expect(await outcome(p, settled), log(p)).toEqual({
    sync: "ok",
    web: [{ id: restored.id, color: "blue", strokes: [0.1, 0.2] }],
    iPad: [{ id: restored.id, color: "blue", strokes: [0.1, 0.2] }],
    pending: 0,
    failed: 0,
  });
});

// Archive issue 381. One eraser sweep across two annotations is one gesture with a command per annotation.
it("archive issue 381: an erase across two annotations never overwrites the web's change to one of them", async () => {
  const f = await fixture();
  const p = await pdf(f);
  const [first, second] = [randomUUID(), randomUUID()];
  await p.put(first, [A, B]);
  await p.put(second, [C, D]);
  await p.engine.sync();
  f.setOffline(true);
  const [a, b] = [p.shown(first), p.shown(second)];
  await p.engine.commit([
    { replace: first, base: a, items: [erased(a, [B])] },
    { replace: second, base: b, items: [erased(b, [D])] },
  ]);
  await p.recolour(first, "red");
  f.setOffline(false);
  const settled = await settle(p.engine.sync());
  const result = await outcome(p, settled);
  // The web's recolour of the first annotation stays, with every stroke; the iPad says its erase there was not kept.
  expect(
    { sync: result.sync, first: result.web.find(({ id }) => id === first), notKept: result.failed > 0, pending: result.pending },
    JSON.stringify(result) + log(p),
  ).toEqual({ sync: "ok", first: { id: first, color: "red", strokes: [0.1, 0.2] }, notKept: true, pending: 0 });
});

// The same sweep: what the person gets. A gesture across several annotations is not atomic (archive issue 381 stays
// without a server batch or compensation): the part on the annotation the web changed goes to recovery and the iPad
// says so, the part on the other annotation applies, and the web's change is kept.
it("archive issue 381: the refused part of a sweep goes to recovery and is reported, the other part applies", async () => {
  const f = await fixture();
  const p = await pdf(f);
  const [first, second] = [randomUUID(), randomUUID()];
  await p.put(first, [A, B]);
  await p.put(second, [C, D]);
  await p.engine.sync();
  f.setOffline(true);
  const [a, b] = [p.shown(first), p.shown(second)];
  await p.engine.commit([
    { replace: first, base: a, items: [erased(a, [B])] },
    { replace: second, base: b, items: [erased(b, [D])] },
  ]);
  await p.recolour(first, "red");
  f.setOffline(false);
  const settled = await settle(p.engine.sync());
  const shown = [
    { id: first, color: "red", strokes: [0.1, 0.2] },
    { id: second, color: "blue", strokes: [0.4] },
  ];
  expect(await outcome(p, settled), log(p)).toEqual({ sync: "ok", web: shown, iPad: shown, pending: 0, failed: 1 });
  // Kept on this iPad for recovery, with the server's reason.
  expect(await f.replica.read("SELECT annotation_id, type, state, error FROM file_ink_commands")).toEqual([
    { annotation_id: first, type: "change", state: "failed", error: "stale_base" },
  ]);
});

for (const relaunch of [false, true])
  it(
    "review P10: a queued erase refused because the web erased another stroke meanwhile" + (relaunch ? ", across a relaunch before sending" : ""),
    async () => {
      const f = await fixture();
      const p = await pdf(f);
      const id = randomUUID();
      await p.put(id, [A, B, C, D]);
      await p.engine.sync();
      f.setOffline(true);
      const base = p.shown(id);
      await p.engine.commit([{ replace: id, base, items: [erased(base, [B, C, D])] }]);
      if (relaunch) await p.relaunch();
      // The web erases D while the iPad is offline.
      await p.put(id, [A, B, C]);
      f.setOffline(false);
      const settled = await settle(p.engine.sync());
      expect(await outcome(p, settled), log(p)).toEqual({
        sync: "ok",
        web: [{ id, color: "blue", strokes: [0.1, 0.2, 0.3] }],
        iPad: [{ id, color: "blue", strokes: [0.1, 0.2, 0.3] }],
        pending: 0,
        failed: 1,
      });
    },
  );

it("review P12: when the first of two queued erases is refused, the second is not applied as if the first had been", async () => {
  const f = await fixture();
  const p = await pdf(f);
  const id = randomUUID();
  await p.put(id, [A, B, C, D]);
  await p.engine.sync();
  f.setOffline(true);
  const x0 = p.shown(id);
  const x1 = erased(x0, [B, C, D]);
  await p.engine.commit([{ replace: id, base: x0, items: [x1] }]);
  await p.engine.commit([{ replace: id, base: x1, items: [erased(x0, [C, D])] }]);
  f.setOffline(false);
  // The web erases D after the iPad's pull, just before its send.
  p.control.before = () => p.put(id, [A, B, C]);
  const settled = await settle(p.engine.sync());
  expect(await outcome(p, settled), log(p)).toEqual({
    sync: "ok",
    web: [{ id, color: "blue", strokes: [0.1, 0.2, 0.3] }],
    iPad: [{ id, color: "blue", strokes: [0.1, 0.2, 0.3] }],
    pending: 0,
    failed: 2,
  });
});

// The two-pane erase rebase of pull request 15 (`rebaseErase`), driven at the engine: the second pane still shows the
// drawing before the first pane's erase, so its erase is rebased onto the first one's queued result.
it("review P11: an erase rebased onto another pane's queued erase is not applied when that erase is refused", async () => {
  const f = await fixture();
  const p = await pdf(f);
  const id = randomUUID();
  await p.put(id, [A, B, C, D]);
  await p.engine.sync();
  f.setOffline(true);
  const x0 = p.shown(id);
  await p.engine.commit([{ replace: id, base: x0, items: [erased(x0, [B, C, D])] }]);
  await p.engine.commit([{ replace: id, base: x0, items: [erased(x0, [A, C, D])] }]);
  expect(xs(p.shown(id).anchor.strokes)).toEqual([0.3, 0.4]);
  f.setOffline(false);
  p.control.before = () => p.put(id, [A, B, C]);
  const settled = await settle(p.engine.sync());
  expect(await outcome(p, settled), log(p)).toEqual({
    sync: "ok",
    web: [{ id, color: "blue", strokes: [0.1, 0.2, 0.3] }],
    iPad: [{ id, color: "blue", strokes: [0.1, 0.2, 0.3] }],
    pending: 0,
    failed: 2,
  });
});

for (const type of ["change", "delete"])
  for (const relaunch of [false, true])
    it(`a ${type} whose reply was lost is answered as a replay${relaunch ? " after a relaunch" : ""}, not refused`, async () => {
      const f = await fixture();
      const p = await pdf(f);
      const id = randomUUID();
      await p.put(id, [A, B]);
      await p.engine.sync();
      f.setOffline(true);
      const base = p.shown(id);
      await p.engine.commit([{ replace: id, base, items: type === "change" ? [erased(base, [B])] : [] }]);
      f.setOffline(false);
      p.control.lose = 1;
      await expect(p.engine.sync()).rejects.toBeInstanceOf(SurfaceUnavailable);
      if (relaunch) await p.relaunch();
      const settled = await settle(p.engine.sync());
      const shown = type === "change" ? [{ id, color: "blue", strokes: [0.2] }] : [];
      expect(await outcome(p, settled), log(p)).toEqual({ sync: "ok", web: shown, iPad: shown, pending: 0, failed: 0 });
      // The resend is the same request, answered from the server's receipt.
      expect(p.control.log.map(({ sent, outcomes }) => [sent, outcomes])).toEqual([
        [[[type, 1]], ["applied"]],
        [[[type, 1]], ["applied"]],
      ]);
    });

for (const then of ["recolours", "deletes"])
  it(`a change whose reply was lost, then the web ${then} it, settles without showing the older value on the iPad`, async () => {
    const f = await fixture();
    const p = await pdf(f);
    const id = randomUUID();
    await p.put(id, [A, B]);
    await p.engine.sync();
    f.setOffline(true);
    const base = p.shown(id);
    await p.engine.commit([{ replace: id, base, items: [erased(base, [B])] }]);
    f.setOffline(false);
    p.control.lose = 1;
    await expect(p.engine.sync()).rejects.toBeInstanceOf(SurfaceUnavailable);
    // The web sees the iPad's erase and changes the annotation again before the iPad hears back.
    if (then === "recolours") await p.recolour(id, "green");
    else await p.remove(id);
    const settled = await settle(p.engine.sync());
    const shown = then === "recolours" ? [{ id, color: "green", strokes: [0.2] }] : [];
    expect(await outcome(p, settled), log(p)).toEqual({ sync: "ok", web: shown, iPad: shown, pending: 0, failed: 0 });
  });

it("a create whose reply was lost, then deleted on the web, does not come back on the iPad", async () => {
  const f = await fixture();
  const p = await pdf(f);
  const drawn = item([A, B]);
  await p.engine.commit([{ items: [drawn] }]);
  p.control.lose = 1;
  await expect(p.engine.sync()).rejects.toBeInstanceOf(SurfaceUnavailable);
  await p.remove(drawn.id);
  const settled = await settle(p.engine.sync());
  expect(await outcome(p, settled), log(p)).toEqual({ sync: "ok", web: [], iPad: [], pending: 0, failed: 0 });
});

it("a queued change of an annotation the web deleted goes to recovery, and the rest of the queue still drains", async () => {
  const f = await fixture();
  const p = await pdf(f);
  const id = randomUUID();
  await p.put(id, [A, B]);
  await p.engine.sync();
  f.setOffline(true);
  const base = p.shown(id);
  await p.engine.commit([{ replace: id, base, items: [erased(base, [B])] }]);
  const other = item([C]);
  await p.engine.commit([{ items: [other] }]);
  await p.remove(id);
  f.setOffline(false);
  const settled = await settle(p.engine.sync());
  const shown = [{ id: other.id, color: "blue", strokes: [0.3] }];
  expect(await outcome(p, settled), log(p)).toEqual({ sync: "ok", web: shown, iPad: shown, pending: 0, failed: 1 });
});

for (const relaunch of [false, true])
  it(`an undo that brings back an annotation whose erase was refused does not duplicate it or overwrite the web${relaunch ? ", with a relaunch between the pull and the send" : ""}`, async () => {
    const f = await fixture();
    const p = await pdf(f);
    const id = randomUUID();
    await p.put(id, [A, B]);
    await p.engine.sync();
    f.setOffline(true);
    const original = p.shown(id);
    await p.engine.commit([{ replace: id, base: original, items: [] }]);
    await p.engine.commit([{ items: [{ ...original, id: randomUUID() }], restore: id }]);
    // The web recolours the annotation the iPad erased offline.
    await p.recolour(id, "red");
    f.setOffline(false);
    if (relaunch) {
      // The pull picks up the recolour; the connection drops before the send, and the app is relaunched.
      p.control.before = () => f.setOffline(true);
      await expect(p.engine.sync()).rejects.toThrow();
      await p.relaunch();
      f.setOffline(false);
    }
    const settled = await settle(p.engine.sync());
    const result = await outcome(p, settled);
    const shown = [{ id, color: "red", strokes: [0.1, 0.2] }];
    expect(
      { sync: result.sync, web: result.web, iPad: result.iPad, notKept: result.failed > 0, pending: result.pending },
      JSON.stringify(result) + log(p),
    ).toEqual({ sync: "ok", web: shown, iPad: shown, notKept: true, pending: 0 });
  });

it("a create and a change queued together, whose reply was lost, both settle on the retry", async () => {
  const f = await fixture();
  const p = await pdf(f);
  f.setOffline(true);
  const drawn = item([A, B]);
  await p.engine.commit([{ items: [drawn] }]);
  await p.engine.commit([{ replace: drawn.id, base: p.shown(drawn.id), items: [erased(drawn, [B])] }]);
  f.setOffline(false);
  p.control.lose = 1;
  await expect(p.engine.sync()).rejects.toBeInstanceOf(SurfaceUnavailable);
  const settled = await settle(p.engine.sync());
  const shown = [{ id: drawn.id, color: "blue", strokes: [0.2] }];
  expect(await outcome(p, settled), log(p)).toEqual({ sync: "ok", web: shown, iPad: shown, pending: 0, failed: 0 });
});

// A sync keeps sending while commands are ready, and a chain cut by going offline resumes where it stopped.
it("a create and three erases queued offline all settle in one sync, one link of the chain per request", async () => {
  const f = await fixture();
  const p = await pdf(f);
  f.setOffline(true);
  const drawn = item([A, B, C, D]);
  await p.engine.commit([{ items: [drawn] }]);
  for (const left of [[B, C, D], [C, D], [D]]) await p.engine.commit([{ replace: drawn.id, base: p.shown(drawn.id), items: [erased(drawn, left)] }]);
  f.setOffline(false);
  const settled = await settle(p.engine.sync());
  const shown = [{ id: drawn.id, color: "blue", strokes: [0.4] }];
  expect(await outcome(p, settled), log(p)).toEqual({ sync: "ok", web: shown, iPad: shown, pending: 0, failed: 0 });
  expect(p.control.log.map(({ sent }) => sent)).toEqual([[["create", null]], [["change", 1]], [["change", 2]], [["change", 3]]]);
});

it("a chain cut by going offline after its first link resumes after a relaunch", async () => {
  const f = await fixture();
  const p = await pdf(f);
  f.setOffline(true);
  const drawn = item([A, B, C]);
  await p.engine.commit([{ items: [drawn] }]);
  for (const left of [[B, C], [C]]) await p.engine.commit([{ replace: drawn.id, base: p.shown(drawn.id), items: [erased(drawn, left)] }]);
  f.setOffline(false);
  // The create is acknowledged; the connection drops before the first erase goes out.
  p.control.before = () => {
    p.control.before = () => f.setOffline(true);
  };
  await expect(p.engine.sync()).rejects.toThrow();
  await p.relaunch();
  const journal = await f.replica.read("SELECT sequence, type, base_rev, after FROM file_ink_commands ORDER BY sequence");
  expect(journal.map(({ type, base_rev, after }) => [type, base_rev, after === null ? null : "first"])).toEqual([
    ["change", 1, null],
    ["change", null, "first"],
  ]);
  expect(journal[1].after).toBe(journal[0].sequence);
  f.setOffline(false);
  const settled = await settle(p.engine.sync());
  const shown = [{ id: drawn.id, color: "blue", strokes: [0.3] }];
  expect(await outcome(p, settled), log(p)).toEqual({ sync: "ok", web: shown, iPad: shown, pending: 0, failed: 0 });
});

// Pull request 15's rebased erase (two panes erasing different strokes of one drawing) in both of its forms.
it("an erase rebased onto another pane's queued erase waits for it, and both apply", async () => {
  const f = await fixture();
  const p = await pdf(f);
  const id = randomUUID();
  await p.put(id, [A, B, C, D]);
  await p.engine.sync();
  f.setOffline(true);
  const x0 = p.shown(id);
  await p.engine.commit([{ replace: id, base: x0, items: [erased(x0, [B, C, D])] }]);
  // The second pane still shows x0.
  await p.engine.commit([{ replace: id, base: x0, items: [erased(x0, [A, C, D])] }]);
  const journal = await f.replica.read("SELECT sequence, base_rev, after FROM file_ink_commands ORDER BY sequence");
  expect(journal).toEqual([
    { sequence: journal[0].sequence, base_rev: 1, after: null },
    { sequence: journal[1].sequence, base_rev: null, after: journal[0].sequence },
  ]);
  f.setOffline(false);
  const settled = await settle(p.engine.sync());
  const shown = [{ id, color: "blue", strokes: [0.3, 0.4] }];
  expect(await outcome(p, settled), log(p)).toEqual({ sync: "ok", web: shown, iPad: shown, pending: 0, failed: 0 });
  expect(p.control.log.map(({ sent }) => sent)).toEqual([[["change", 1]], [["change", 2]]]);
});

it("an erase rebased onto another pane's confirmed erase is sent against the confirmed revision", async () => {
  const f = await fixture();
  const p = await pdf(f);
  const id = randomUUID();
  await p.put(id, [A, B, C, D]);
  await p.engine.sync();
  const x0 = p.shown(id);
  await p.engine.commit([{ replace: id, base: x0, items: [erased(x0, [B, C, D])] }]);
  await p.engine.sync();
  f.setOffline(true);
  // The second pane still shows x0, from before the first pane's erase was confirmed.
  await p.engine.commit([{ replace: id, base: x0, items: [erased(x0, [A, C, D])] }]);
  expect(await f.replica.read("SELECT base_rev, after FROM file_ink_commands")).toEqual([{ base_rev: 2, after: null }]);
  f.setOffline(false);
  const settled = await settle(p.engine.sync());
  const shown = [{ id, color: "blue", strokes: [0.3, 0.4] }];
  expect(await outcome(p, settled), log(p)).toEqual({ sync: "ok", web: shown, iPad: shown, pending: 0, failed: 0 });
});

// A refusal says what the server holds now. When this iPad's confirmed copy is older (left by an older build, or by
// anything else that let it fall behind its read checkpoint), the refusal corrects it, so the iPad stops showing
// something the server no longer has. The divergence is made by editing the confirmed row by hand.
for (const server of ["recoloured", "deleted"])
  it(`a refusal corrects a confirmed copy older than the server's annotation (${server} on the web)`, async () => {
    const f = await fixture();
    const p = await pdf(f);
    const id = randomUUID();
    await p.put(id, [A, B]);
    await p.engine.sync();
    const [stale] = await f.replica.read("SELECT page_id, id, revision, value FROM file_ink_annotations");
    if (server === "recoloured") await p.recolour(id, "red");
    else await p.remove(id);
    await p.engine.sync();
    await f.replica.write(function* (tx) {
      yield* tx.run(
        { table: "file_ink_annotations", key: id },
        "INSERT OR REPLACE INTO file_ink_annotations(page_id, id, revision, value) VALUES (?, ?, ?, ?)",
        [stale.page_id, stale.id, stale.revision, stale.value],
      );
    });
    await p.relaunch();
    const base = p.shown(id);
    expect(base.color).toBe("blue");
    await p.engine.commit([{ replace: id, base, items: [erased(base, [B])] }]);
    const settled = await settle(p.engine.sync());
    const shown = server === "recoloured" ? [{ id, color: "red", strokes: [0.1, 0.2] }] : [];
    expect(await outcome(p, settled), log(p)).toEqual({ sync: "ok", web: shown, iPad: shown, pending: 0, failed: 1 });
  });

// A delete is done once the annotation is deleted, whoever deleted it. What undoes it is another matter: a restore of
// the drawing under a new ID would bring back what someone else deleted, so it goes to recovery and the iPad says so.
it("a delete of an annotation the web deleted first settles, and is not reported as not kept", async () => {
  const f = await fixture();
  const p = await pdf(f);
  const drawn = item([A, B]);
  await p.engine.commit([{ items: [drawn] }]);
  // The create is applied with its reply lost, the drawing is erased whole offline, and the web deletes it too.
  p.control.lose = 1;
  await expect(p.engine.sync()).rejects.toBeInstanceOf(SurfaceUnavailable);
  f.setOffline(true);
  await p.engine.commit([{ replace: drawn.id, base: p.shown(drawn.id), items: [] }]);
  await p.remove(drawn.id);
  f.setOffline(false);
  const settled = await settle(p.engine.sync());
  expect(await outcome(p, settled), log(p)).toEqual({ sync: "ok", web: [], iPad: [], pending: 0, failed: 0 });
});

it("an undo of an erase whose annotation the web deleted first goes to recovery instead of bringing the drawing back", async () => {
  const f = await fixture();
  const p = await pdf(f);
  const id = randomUUID();
  await p.put(id, [A, B]);
  await p.engine.sync();
  f.setOffline(true);
  const original = p.shown(id);
  await p.engine.commit([{ replace: id, base: original, items: [] }]);
  const restored = { ...original, id: randomUUID() };
  await p.engine.commit([{ items: [restored], restore: id }]);
  await p.remove(id);
  f.setOffline(false);
  const settled = await settle(p.engine.sync());
  expect(await outcome(p, settled), log(p)).toEqual({ sync: "ok", web: [], iPad: [], pending: 0, failed: 1 });
  expect(p.control.log).toEqual([{ sent: [["delete", 1]], outcomes: ["target_deleted"] }]);
});

// After signing in again, a resent delete is answered `session_mismatch`: the server no longer says how it went, and the
// annotation is gone either way. The undo waiting for it is sent, unless the server shows that someone else deleted the
// drawing: its deleted annotation's revision is not the one this delete would have left. A web delete made at the same
// revision leaves no such trace, and the undo brings the drawing back (a known limit).
for (const web of ["nothing", "deletes the drawing", "recolours and deletes the drawing"])
  it(`an undo of an erase whose delete reply was lost, then signing in again, when the web ${web}`, async () => {
    const f = await fixture();
    const p = await pdf(f);
    const id = randomUUID();
    await p.put(id, [A, B]);
    await p.engine.sync();
    f.setOffline(true);
    const original = p.shown(id);
    await p.engine.commit([{ replace: id, base: original, items: [] }]);
    const restored = { ...original, id: randomUUID() };
    await p.engine.commit([{ items: [restored], restore: id }]);
    if (web.startsWith("recolours")) await p.recolour(id, "red");
    if (web !== "nothing") await p.remove(id);
    f.setOffline(false);
    p.control.lose = 1;
    await expect(p.engine.sync()).rejects.toBeInstanceOf(SurfaceUnavailable);
    f.signedInAgain();
    const settled = await settle(p.engine.sync());
    const theirs = web.startsWith("recolours");
    const shown = theirs ? [] : [{ id: restored.id, color: "blue", strokes: [0.1, 0.2] }];
    expect(await outcome(p, settled), log(p)).toEqual({ sync: "ok", web: shown, iPad: shown, pending: 0, failed: theirs ? 1 : 0 });
    // The delete again, then the same delete under a new ID, which reports the deleted annotation's revision.
    expect(p.control.log.slice(1, 3)).toEqual([
      { sent: [["delete", 1]], outcomes: ["session_mismatch"] },
      { sent: [["delete", 1]], outcomes: ["target_deleted"] },
    ]);
  });

/** A drawing erased whole and undone offline; `web` runs; the delete is sent and its reply lost; signed in again. */
async function erasedAndUndone(f, p, web) {
  const id = randomUUID();
  await p.put(id, [A, B]);
  await p.engine.sync();
  f.setOffline(true);
  const original = p.shown(id);
  await p.engine.commit([{ replace: id, base: original, items: [] }]);
  const restored = { ...original, id: randomUUID() };
  await p.engine.commit([{ items: [restored], restore: id }]);
  await web(id);
  f.setOffline(false);
  p.control.lose = 1;
  await expect(p.engine.sync()).rejects.toBeInstanceOf(SurfaceUnavailable);
  f.signedInAgain();
  return { id, restored, first: p.control.writes };
}

/** Whether write `n` is the delete under a new ID sent after the read (the resent delete is write `first`). */
const isProbe = (commands, n, first) => n > first && commands.length === 1 && commands[0].type === "delete";

// Only `target_deleted` answers that delete. Any other answer ends the sync with the delete and its undo still queued,
// and the next sync reads the annotation again.
it("an undo of an erase whose delete reply was lost waits while the clock is ahead after signing in again, then goes to recovery when the web changed and deleted the drawing", async () => {
  const f = await fixture();
  const p = await pdf(f);
  let skew = 0;
  p.engine = new FileInkSync(f.replica, p.pageId, p.transport, () => Date.now() + skew);
  await p.engine.sync();
  const { restored } = await erasedAndUndone(f, p, async (id) => {
    await p.recolour(id, "red");
    await p.remove(id);
  });
  skew = 10 * 60_000;
  const ahead = await settle(p.engine.sync());
  expect({ ...(await outcome(p, ahead)), probe: p.control.log.at(-1) }, log(p)).toEqual({
    sync: "This iPad's clock is ahead. Set the date and time automatically to sync this ink.",
    web: [],
    iPad: [{ id: restored.id, color: "blue", strokes: [0.1, 0.2] }],
    pending: 2,
    failed: 0,
    probe: { sent: [["delete", 1]], outcomes: ["clock_skew"] },
  });
  skew = 0;
  const settled = await settle(p.engine.sync());
  expect(await outcome(p, settled), log(p)).toEqual({ sync: "ok", web: [], iPad: [], pending: 0, failed: 1 });
});

// The web brings the drawing back between the read and the delete under a new ID, which is then refused as made
// against an older revision. The next sync reads the drawing as it is now: the erase and its undo go to recovery, and
// the drawing is there once.
for (const deleted of ["the iPad", "the web"])
  it(`an undo of an erase whose delete reply was lost, after signing in again, when the web brings back the drawing ${deleted} deleted`, async () => {
    const f = await fixture();
    const p = await pdf(f);
    const { id, first } = await erasedAndUndone(f, p, async (id) => {
      if (deleted === "the web") await p.remove(id);
    });
    p.control.onWrite = async (commands, n) => {
      if (!isProbe(commands, n, first)) return;
      p.control.onWrite = null;
      await p.put(id, [A, B]);
    };
    const changed = await settle(p.engine.sync());
    expect({ sync: changed.reason?.message, pending: p.engine.getSnapshot().pending, probe: p.control.log.at(-1) }, log(p)).toEqual({
      sync: "This PDF's ink changed on the server while it was being sent. It is checked again on the next sync.",
      pending: 2,
      probe: { sent: [["delete", 1]], outcomes: ["stale_base"] },
    });
    const settled = await settle(p.engine.sync());
    const shown = [{ id, color: "blue", strokes: [0.1, 0.2] }];
    expect(await outcome(p, settled), log(p)).toEqual({ sync: "ok", web: shown, iPad: shown, pending: 0, failed: 2 });
  });

it("an undo of an erase whose delete reply was lost waits when that delete under a new ID is throttled, then goes to recovery when the web changed and deleted the drawing", async () => {
  const f = await fixture();
  const p = await pdf(f);
  const { first } = await erasedAndUndone(f, p, async (id) => {
    await p.recolour(id, "red");
    await p.remove(id);
  });
  p.control.onWrite = (commands, n) => (isProbe(commands, n, first) ? ((p.control.onWrite = null), "throttle") : undefined);
  const throttled = await settle(p.engine.sync());
  expect({ sync: throttled.reason?.reason, pending: p.engine.getSnapshot().pending }, log(p)).toEqual({ sync: "throttled", pending: 2 });
  const settled = await settle(p.engine.sync());
  expect(await outcome(p, settled), log(p)).toEqual({ sync: "ok", web: [], iPad: [], pending: 0, failed: 1 });
});

/** The server purged its deletion records up to its head, so any older checkpoint is answered `cursor_pruned`. */
const prune = (f, p) => f.db.$client.prepare("UPDATE mobile_annotation_heads SET floor = head WHERE attachment_id = ?").run(p.fileId);

// A read that starts over (the checkpoint pruned, or from an earlier sign-in) lists only live annotations, so it cannot
// say that an annotation created by a lost reply was deleted since. The create is sent again under a new ID, which the
// server answers `target_deleted` for an annotation it had.
for (const lost of [true, false])
  it(`a queued create missing from a read that starts over ${lost ? "is not brought back when the web deleted it after a lost reply" : "is kept when it was never sent"}`, async () => {
    const f = await fixture();
    const p = await pdf(f);
    const drawn = item([A, B]);
    if (lost) {
      await p.engine.commit([{ items: [drawn] }]);
      p.control.lose = 1;
      await expect(p.engine.sync()).rejects.toBeInstanceOf(SurfaceUnavailable);
      await p.remove(drawn.id);
    } else {
      f.setOffline(true);
      await p.engine.commit([{ items: [drawn] }]);
      f.setOffline(false);
    }
    // Another annotation moves the server's head past the checkpoint, then deletion records are purged.
    const other = randomUUID();
    await p.put(other, [C]);
    prune(f, p);
    const settled = await settle(p.engine.sync());
    const shown = [...(lost ? [] : [{ id: drawn.id, color: "blue", strokes: [0.1, 0.2] }]), { id: other, color: "blue", strokes: [0.3] }];
    const byId = (list) => [...list].sort((a, b) => a.id.localeCompare(b.id));
    const result = await outcome(p, settled);
    expect({ ...result, web: byId(result.web), iPad: byId(result.iPad) }, log(p)).toEqual({
      sync: "ok",
      web: byId(shown),
      iPad: byId(shown),
      pending: 0,
      failed: 0,
    });
    await p.engine.sync();
    expect(
      p.engine
        .getSnapshot()
        .items.map(({ id }) => id)
        .sort(),
    ).toEqual(shown.map(({ id }) => id).sort());
  });

// The same after signing in again, with what was queued after the create: the resend is not answered from the receipt,
// which belongs to the earlier session, and the read lists live annotations only. The create gets a new ID with that
// read and is settled by the server's `target_deleted`. An erase queued after it goes to recovery (the drawing it
// changed is deleted), an erase of the whole drawing settles, and its undo goes to recovery: it would bring back what
// the web deleted.
for (const queued of [[], ["an erase"], ["a whole erase", "its undo"]])
  it(`a create applied with its reply lost and deleted on the web, then a read that starts over after signing in again${queued.length ? `, with ${queued.join(" and ")} queued after it` : ""}`, async () => {
    const f = await fixture();
    const p = await pdf(f);
    const drawn = item([A, B]);
    await p.engine.commit([{ items: [drawn] }]);
    p.control.lose = 1;
    await expect(p.engine.sync()).rejects.toBeInstanceOf(SurfaceUnavailable);
    f.setOffline(true);
    const x0 = p.shown(drawn.id);
    if (queued[0] === "an erase") await p.engine.commit([{ replace: drawn.id, base: x0, items: [erased(x0, [A])] }]);
    if (queued[0] === "a whole erase") {
      await p.engine.commit([{ replace: drawn.id, base: x0, items: [] }]);
      await p.engine.commit([{ items: [{ ...x0, id: randomUUID() }], restore: drawn.id }]);
    }
    f.setOffline(false);
    await p.remove(drawn.id);
    const other = randomUUID();
    await p.put(other, [C]);
    prune(f, p);
    f.signedInAgain();
    const settled = await settle(p.engine.sync());
    const shown = [{ id: other, color: "blue", strokes: [0.3] }];
    expect(await outcome(p, settled), log(p)).toEqual({ sync: "ok", web: shown, iPad: shown, pending: 0, failed: queued.length ? 1 : 0 });
    expect(p.control.log[1], log(p)).toEqual({ sent: [["create", null]], outcomes: ["target_deleted"] });
  });

// A pull that settles a create (applied with its reply lost, deleted on the web since) while a download commit reloads
// the page's confirmed annotations: the create leaves the queue in memory too, instead of being sent again on every
// sync and refused as no longer queued.
it("a create settled by a pull while the page's annotations are reloaded does not hold the queue", async () => {
  const f = await fixture();
  const p = await pdf(f);
  const kept = item([A, B]);
  await p.engine.commit([{ items: [kept] }]);
  const id = randomUUID();
  await p.put(id, [C]);
  await p.engine.sync();
  const drawn = item([D]);
  await p.engine.commit([{ items: [drawn] }]);
  p.control.lose = 1;
  await expect(p.engine.sync()).rejects.toBeInstanceOf(SurfaceUnavailable);
  await p.remove(drawn.id);
  const read = p.transport.read;
  let once = true;
  p.transport.read = async (...args) => {
    const page = await read(...args);
    if (once && !args[2]?.annotationId) {
      once = false;
      p.engine.invalidate();
    }
    return page;
  };
  const first = await settle(p.engine.sync());
  const second = await settle(p.engine.sync());
  const byId = (list) => [...list].sort((a, b) => a.id.localeCompare(b.id));
  const shown = byId([
    { id: kept.id, color: "blue", strokes: [0.1, 0.2] },
    { id, color: "blue", strokes: [0.3] },
  ]);
  const result = await outcome(p, second);
  expect({ first: first.status, ...result, web: byId(result.web), iPad: byId(result.iPad) }, log(p)).toEqual({
    first: "fulfilled",
    sync: "ok",
    web: shown,
    iPad: shown,
    pending: 0,
    failed: 0,
  });
});

// The server refuses a command ID minted more than five minutes ahead of its clock (`clock_skew`) and keeps no receipt.
// The command was not applied, so it is sent again under an ID minted now; a clock still ahead keeps it queued.
it("ink journalled while the iPad's clock ran ahead is kept queued until the clock is right, then sent", async () => {
  const f = await fixture();
  const p = await pdf(f);
  let skew = 10 * 60_000;
  p.engine = new FileInkSync(f.replica, p.pageId, p.transport, () => Date.now() + skew);
  await p.engine.sync();
  const drawn = item([A, B]);
  await p.engine.commit([{ items: [drawn] }]);
  const ahead = await settle(p.engine.sync());
  expect({ sync: ahead.reason?.message, ...(await outcome(p)) }, log(p)).toEqual({
    sync: "This iPad's clock is ahead. Set the date and time automatically to sync this ink.",
    web: [],
    iPad: [{ id: drawn.id, color: "blue", strokes: [0.1, 0.2] }],
    pending: 1,
    failed: 0,
  });
  skew = 0;
  const settled = await settle(p.engine.sync());
  const shown = [{ id: drawn.id, color: "blue", strokes: [0.1, 0.2] }];
  expect(await outcome(p, settled), log(p)).toEqual({ sync: "ok", web: shown, iPad: shown, pending: 0, failed: 0 });
  // Sent twice while the clock was ahead, then once more under the ID minted then, before one minted now applies.
  expect(p.control.log.map(({ outcomes }) => outcomes)).toEqual([["clock_skew"], ["clock_skew"], ["clock_skew"], ["applied"]]);
});

it("ink journalled while the iPad's clock ran ahead is sent in the first sync after the clock is set right", async () => {
  const f = await fixture();
  const p = await pdf(f);
  let skew = 10 * 60_000;
  p.engine = new FileInkSync(f.replica, p.pageId, p.transport, () => Date.now() + skew);
  await p.engine.sync();
  const drawn = item([A, B]);
  await p.engine.commit([{ items: [drawn] }]);
  skew = 0;
  const settled = await settle(p.engine.sync());
  const shown = [{ id: drawn.id, color: "blue", strokes: [0.1, 0.2] }];
  expect(await outcome(p, settled), log(p)).toEqual({ sync: "ok", web: shown, iPad: shown, pending: 0, failed: 0 });
  expect(p.control.log.map(({ outcomes }) => outcomes)).toEqual([["clock_skew"], ["applied"]]);
});

// Each link of a chain journalled while the clock ran ahead meets the server once with its old ID: the first sync after
// the clock is set right sends every link again under a new one, and none of them is reported as the clock being ahead.
it("a chain journalled while the iPad's clock ran ahead drains in the first sync after the clock is set right", async () => {
  const f = await fixture();
  const p = await pdf(f);
  let skew = 10 * 60_000;
  p.engine = new FileInkSync(f.replica, p.pageId, p.transport, () => Date.now() + skew);
  await p.engine.sync();
  const id = randomUUID();
  await p.put(id, [A, B, C, D]);
  await p.engine.sync();
  f.setOffline(true);
  const x0 = p.shown(id);
  for (const rest of [[B, C, D], [C, D], [D]]) await p.engine.commit([{ replace: id, base: p.shown(id), items: [erased(x0, rest)] }]);
  f.setOffline(false);
  skew = 0;
  const settled = await settle(p.engine.sync());
  const shown = [{ id, color: "blue", strokes: [0.4] }];
  expect(await outcome(p, settled), log(p)).toEqual({ sync: "ok", web: shown, iPad: shown, pending: 0, failed: 0 });
  expect(p.control.log.map(({ outcomes }) => outcomes)).toEqual([["clock_skew"], ["applied"], ["clock_skew"], ["applied"], ["clock_skew"], ["applied"]]);
});

// The server keeps receipts for 30 days and answers an older command ID `expired`, without saying whether it was
// applied. Read, an annotation the server does not have (for a create) or still at the command's base was not changed
// by it: the command is sent again under a new ID.
it("ink first sent more than 30 days after it was journalled is sent again under a new ID", async () => {
  const f = await fixture();
  const p = await pdf(f);
  let age = 31 * 24 * 60 * 60_000;
  p.engine = new FileInkSync(f.replica, p.pageId, p.transport, () => Date.now() - age);
  await p.engine.sync();
  f.setOffline(true);
  const drawn = item([A, B]);
  await p.engine.commit([{ items: [drawn] }]);
  await p.engine.commit([{ replace: drawn.id, base: p.shown(drawn.id), items: [erased(p.shown(drawn.id), [A])] }]);
  f.setOffline(false);
  age = 0;
  const settled = await settle(p.engine.sync());
  const shown = [{ id: drawn.id, color: "blue", strokes: [0.1] }];
  expect(await outcome(p, settled), log(p)).toEqual({ sync: "ok", web: shown, iPad: shown, pending: 0, failed: 0 });
  expect(p.control.log.map(({ outcomes }) => outcomes)).toEqual([["expired"], ["applied"], ["expired"], ["applied"]]);
});

// One link of a chain per request: a long chain meets the server's limit of 60 writes a minute per session. The pass
// ends as waiting (throttled, not an error), with nothing failed and the rest queued for the next sync.
it("a chain longer than the write limit stops as throttled with nothing failed, and the server holds its applied part", async () => {
  const f = await fixture();
  const p = await pdf(f);
  const strokes = Array.from({ length: 72 }, (_, i) => line(0.005 + i * 0.013));
  const id = randomUUID();
  await p.put(id, strokes);
  await p.engine.sync();
  f.setOffline(true);
  const x0 = p.shown(id);
  for (let n = 1; n <= 70; n++) await p.engine.commit([{ replace: id, base: p.shown(id), items: [erased(x0, strokes.slice(n))] }]);
  f.setOffline(false);
  const settled = await settle(p.engine.sync());
  const applied = p.control.log.filter(({ outcomes }) => outcomes?.[0] === "applied").length;
  const { pending, failed, items } = p.engine.getSnapshot();
  expect({
    reason: settled.reason?.reason,
    applied,
    pending,
    failed,
    web: xs((await p.web())[0].anchor.strokes),
    iPad: xs(items[0].anchor.strokes),
  }).toEqual({
    reason: "throttled",
    applied: 60,
    pending: 10,
    failed: 0,
    web: xs(strokes.slice(60)),
    iPad: xs(strokes.slice(70)),
  });
});

// Archive issue 382's update path. TestFlight builds up to 11 journalled `file_ink_commands` without any base. Each case
// builds the replica such a build leaves: its migrations, its read checkpoint and confirmed rows, and its queued rows
// with its columns only. The update runs replica migration 1401, which gives those rows a base and a chain.
const build11 = replicaMigrations.slice(0, replicaMigrations.indexOf(documentDraftLifecycleMigration) + 1);

/**
 * A build 11 replica holding this iPad's read checkpoint and confirmed annotations as they are now, and `commands`
 * (`{annotationId, type, value}`, the command `id` if already sent, and `state` and `error` if refused) journalled in that
 * order with build 11's columns.
 * `update()` updates it to today's build.
 */
async function build11Replica(f, p, commands) {
  const { old, update } = await f.older(build11);
  await f.grant(old, p.pageId);
  const columns = {
    file_ink_reads: ["page_id", "incarnation", "cursor", "file_id", "file_sha256"],
    file_ink_annotations: ["page_id", "id", "revision", "value"],
  };
  for (const [table, names] of Object.entries(columns)) {
    const data = await f.replica.read(`SELECT ${names.join(", ")} FROM ${table}`);
    await old.write(function* (tx) {
      for (const row of data)
        yield* tx.run(
          { table },
          `INSERT INTO ${table}(${names.join(", ")}) VALUES (${names.map(() => "?").join(", ")})`,
          names.map((name) => row[name]),
        );
    });
  }
  const now = Date.now();
  const rows = commands.map((command, index) => ({ id: newUuid(now + index), ...command }));
  await old.write(function* (tx) {
    for (const row of rows)
      yield* tx.run(
        { table: "file_ink_commands", key: row.id },
        "INSERT INTO file_ink_commands(id, page_id, annotation_id, type, value, state, error, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)",
        [row.id, p.pageId, row.annotationId, row.type, row.value ? JSON.stringify(row.value) : null, row.state ?? "queued", row.error ?? null, now],
      );
  });
  return { rows, update };
}

const ink = (strokes, color = "blue") => ({ kind: "ink", color, anchor: anchor(strokes) });

for (const queued of [["change"], ["create", "change"]])
  it(`commands queued by build 11 (${queued.join(", ")}), applied with the reply lost, settle after the update`, async () => {
    const f = await fixture();
    const p = await pdf(f);
    const id = randomUUID();
    if (queued[0] === "change") {
      await p.put(id, [A, B]);
      await p.engine.sync();
    }
    const values = { create: ink([A, B]), change: ink([B]) };
    const { rows, update } = await build11Replica(
      f,
      p,
      queued.map((type) => ({ annotationId: id, type, value: values[type] })),
    );
    // What the old build sent: a change against its confirmed revision 1, or against revision 1 of the create sent
    // before it in the same request.
    const incarnation = await f.transports.annotations.incarnation();
    const sent = rows.map(({ id: command, type, value }) =>
      type === "create" ? { id: command, annotationId: id, type, value } : { id: command, annotationId: id, type, baseRev: 1, value },
    );
    const applied = await f.transports.annotations.write(p.pageId, incarnation, p.file, sent);
    expect(applied.map((row) => row.outcome)).toEqual(queued.map(() => "applied"));
    // The update, then the first sync of the new build.
    await p.relaunch(await update());
    const settled = await settle(p.engine.sync());
    const shown = [{ id, color: "blue", strokes: [0.2] }];
    expect(await outcome(p, settled), log(p)).toEqual({ sync: "ok", web: shown, iPad: shown, pending: 0, failed: 0 });
    // Sent as the old build sent them, so each is answered from the server's receipt.
    expect(p.control.log.map(({ outcomes }) => outcomes)).toEqual(queued.map(() => ["applied"]));
  });

it("a build 11 queue never sent (a create, its erases, and a delete) drains in order after the update", async () => {
  const f = await fixture();
  const p = await pdf(f);
  const confirmed = randomUUID();
  await p.put(confirmed, [D]);
  await p.engine.sync();
  const drawn = randomUUID();
  const { update } = await build11Replica(f, p, [
    { annotationId: drawn, type: "create", value: ink([A, B, C]) },
    { annotationId: drawn, type: "change", value: ink([B, C]) },
    { annotationId: confirmed, type: "delete", value: null },
    { annotationId: drawn, type: "change", value: ink([C]) },
  ]);
  await p.relaunch(await update());
  const settled = await settle(p.engine.sync());
  const shown = [{ id: drawn, color: "blue", strokes: [0.3] }];
  expect(await outcome(p, settled), log(p)).toEqual({ sync: "ok", web: shown, iPad: shown, pending: 0, failed: 0 });
  expect(p.control.log.map(({ sent }) => sent)).toEqual([
    [
      ["create", null],
      ["delete", 1],
    ],
    [["change", 1]],
    [["change", 2]],
  ]);
});

// The two cases of a build 11 erase queued at revision 1 while the web recoloured the annotation to revision 2. When
// the old build never pulled revision 2, the update bases the erase on revision 1: it is refused and goes to recovery,
// and the web's colour stays. When the old build did pull revision 2 while the erase stayed queued, nothing on the
// replica says the erase was made at revision 1: it is based on revision 2 and applies over the recolour, as those
// builds sent it. That window of archive issue 382 is left as it is.
for (const pulled of [false, true])
  it(`a build 11 erase queued before a web recolour, ${pulled ? "with" : "without"} that recolour pulled before the update`, async () => {
    const f = await fixture();
    const p = await pdf(f);
    const id = randomUUID();
    await p.put(id, [A, B]);
    await p.engine.sync();
    if (pulled) {
      await p.recolour(id, "red");
      await p.engine.sync();
    }
    const { update } = await build11Replica(f, p, [{ annotationId: id, type: "change", value: ink([B]) }]);
    if (!pulled) await p.recolour(id, "red");
    await p.relaunch(await update());
    const settled = await settle(p.engine.sync());
    const shown = pulled ? [{ id, color: "blue", strokes: [0.2] }] : [{ id, color: "red", strokes: [0.1, 0.2] }];
    expect(await outcome(p, settled), log(p)).toEqual({ sync: "ok", web: shown, iPad: shown, pending: 0, failed: pulled ? 0 : 1 });
    expect(p.control.log[0].sent).toEqual([["change", pulled ? 2 : 1]]);
  });

// The window's other case: build 11 sent the erase and the server applied it, the reply was lost, and the old build's
// next sync pulled revision 2 (its own erase) and went offline before sending it again. The update bases the erase on
// revision 2, so it is not the payload the server holds a receipt for (`id_reused`). The iPad reads the annotation:
// it holds the erase, so the erase is settled and not reported as not kept.
it("a build 11 erase applied with the reply lost, then its own revision pulled before the update, settles", async () => {
  const f = await fixture();
  const p = await pdf(f);
  const id = randomUUID();
  await p.put(id, [A, B]);
  await p.engine.sync();
  const command = newUuid(Date.now());
  const incarnation = await f.transports.annotations.incarnation();
  const sent = await f.transports.annotations.write(p.pageId, incarnation, p.file, [
    { id: command, annotationId: id, type: "change", baseRev: 1, value: ink([B]) },
  ]);
  expect(sent.map((row) => row.outcome)).toEqual(["applied"]);
  await p.engine.sync();
  const { update } = await build11Replica(f, p, [{ id: command, annotationId: id, type: "change", value: ink([B]) }]);
  await p.relaunch(await update());
  const settled = await settle(p.engine.sync());
  const shown = [{ id, color: "blue", strokes: [0.2] }];
  expect(await outcome(p, settled), log(p)).toEqual({ sync: "ok", web: shown, iPad: shown, pending: 0, failed: 0 });
  expect(p.control.log).toEqual([{ sent: [["change", 2]], outcomes: ["id_reused"] }]);
});

// Signing in again after a lost reply: the server keeps the outcome for the session that sent the command, so the
// resend is `session_mismatch`. The iPad reads the annotation to find out what became of the command, and what waits
// for it is sent or goes to recovery on that evidence.
for (const first of ["applied", "refused"])
  it(`an erase resent from a new session after its reply was lost (${first} the first time) settles from a read, with the erase after it`, async () => {
    const f = await fixture();
    const p = await pdf(f);
    const id = randomUUID();
    await p.put(id, [A, B, C]);
    await p.engine.sync();
    f.setOffline(true);
    const x0 = p.shown(id);
    await p.engine.commit([{ replace: id, base: x0, items: [erased(x0, [B, C])] }]);
    await p.engine.commit([{ replace: id, base: p.shown(id), items: [erased(x0, [C])] }]);
    f.setOffline(false);
    // Refused the first time: the web recoloured the drawing just before the erase arrived.
    if (first === "refused") p.control.before = () => p.recolour(id, "red");
    p.control.lose = 1;
    await expect(p.engine.sync()).rejects.toBeInstanceOf(SurfaceUnavailable);
    f.signedInAgain();
    const settled = await settle(p.engine.sync());
    const shown = first === "applied" ? [{ id, color: "blue", strokes: [0.3] }] : [{ id, color: "red", strokes: [0.1, 0.2, 0.3] }];
    expect(await outcome(p, settled), log(p)).toEqual({ sync: "ok", web: shown, iPad: shown, pending: 0, failed: first === "applied" ? 0 : 2 });
    expect(p.control.log.slice(1)).toEqual(
      first === "applied"
        ? [
            { sent: [["change", 1]], outcomes: ["session_mismatch"] },
            { sent: [["change", 2]], outcomes: ["applied"] },
          ]
        : [{ sent: [["change", 1]], outcomes: ["session_mismatch"] }],
    );
  });

// A create resent from a new session after its reply was lost is read: the annotation is there, so the create was
// applied. What was queued after it is sent against the revision read while the drawing is the one created, also when
// changed and changed back since; otherwise against revision 1, so the server refuses it instead of applying it over
// the web's change.
for (const web of ["recolours it and back", "recolours it"])
  it(`a create applied with its reply lost, then the web ${web}, then signing in again: the erase queued after it ${web === "recolours it" ? "goes to recovery" : "applies"}`, async () => {
    const f = await fixture();
    const p = await pdf(f);
    const drawn = item([A, B]);
    await p.engine.commit([{ items: [drawn] }]);
    p.control.lose = 1;
    await expect(p.engine.sync()).rejects.toBeInstanceOf(SurfaceUnavailable);
    f.setOffline(true);
    const x0 = p.shown(drawn.id);
    await p.engine.commit([{ replace: drawn.id, base: x0, items: [erased(x0, [A])] }]);
    f.setOffline(false);
    await p.recolour(drawn.id, "red");
    if (web === "recolours it and back") await p.recolour(drawn.id, "blue");
    f.signedInAgain();
    const settled = await settle(p.engine.sync());
    const changed = web === "recolours it";
    const shown = changed ? [{ id: drawn.id, color: "red", strokes: [0.1, 0.2] }] : [{ id: drawn.id, color: "blue", strokes: [0.1] }];
    expect(await outcome(p, settled), log(p)).toEqual({ sync: "ok", web: shown, iPad: shown, pending: 0, failed: changed ? 1 : 0 });
    expect(p.control.log.slice(1), log(p)).toEqual([
      { sent: [["create", null]], outcomes: ["session_mismatch"] },
      { sent: [["change", changed ? 1 : 3]], outcomes: [changed ? "stale_base" : "applied"] },
    ]);
  });

// Pull request 19's review: a base the server would refuse as invalid fails the whole request with 400. Such a row (not
// one this build writes) is failed here, and the rest of the queue is sent without it.
// 0 is also the mark replica migration 1401 leaves on a change after a refused edit; with no refused edit, it is no mark.
for (const stored of [0, -1])
  it(`a queued change whose stored base is not a positive revision (${stored}) goes to recovery unsent, and the queue drains`, async () => {
    const f = await fixture();
    const p = await pdf(f);
    const id = randomUUID();
    await p.put(id, [A, B]);
    await p.engine.sync();
    f.setOffline(true);
    const base = p.shown(id);
    await p.engine.commit([{ replace: id, base, items: [erased(base, [B])] }]);
    const other = item([C]);
    await p.engine.commit([{ items: [other] }]);
    await f.replica.write(function* (tx) {
      yield* tx.run({ table: "file_ink_commands" }, "UPDATE file_ink_commands SET base_rev = ? WHERE type = 'change'", [stored]);
    });
    await p.relaunch();
    f.setOffline(false);
    const settled = await settle(p.engine.sync());
    const shown = [
      { id, color: "blue", strokes: [0.1, 0.2] },
      { id: other.id, color: "blue", strokes: [0.3] },
    ];
    expect(await outcome(p, settled), log(p)).toEqual({ sync: "ok", web: shown, iPad: shown, pending: 0, failed: 1 });
    expect(p.control.log.map(({ sent }) => sent)).toEqual([[["create", null]]]);
  });

/** `value` with the keys of every object in reverse order, as Swift may encode it. */
const reordered = (value) =>
  Array.isArray(value)
    ? value.map(reordered)
    : value && typeof value === "object"
      ? Object.fromEntries(
          Object.entries(value)
            .reverse()
            .map(([k, v]) => [k, reordered(v)]),
        )
      : value;

// Build 11 journalled the undo of an erase as a plain create of the erased drawing under a new ID. The update links it
// to the erase it undoes once, on the engine's first load, so it is not sent when the erase is refused, now or before.
for (const interrupted of [false, true])
  it(`a build 11 erase and its undo, refused for a web recolour, leave the web's annotation and no duplicate${interrupted ? ", with the app killed before the first load" : ""}`, async () => {
    const f = await fixture();
    const p = await pdf(f);
    const id = randomUUID();
    await p.put(id, [A, B]);
    await p.engine.sync();
    const restoredId = randomUUID();
    // The undo as the iPad encoded it: keys in another order, and its own drawing data, which the web's copy lacks.
    const undo = ink([A, B]);
    undo.anchor.native = { format: "pencilkit", data: "AAAA" };
    const { update } = await build11Replica(f, p, [
      { annotationId: id, type: "delete", value: null },
      { annotationId: restoredId, type: "create", value: reordered(undo) },
    ]);
    await p.recolour(id, "red");
    let replica = await update();
    if (interrupted) replica = await f.relaunch();
    const journal = () => replica.read('SELECT type, base_rev AS baseRev, "after" FROM file_ink_commands ORDER BY sequence');
    expect(await journal()).toEqual([
      { type: "delete", baseRev: 1, after: null },
      { type: "create", baseRev: 0, after: null },
    ]);
    await p.relaunch(replica);
    const [{ sequence }] = await replica.read("SELECT sequence FROM file_ink_commands WHERE type = 'delete'");
    const linked = [
      { type: "delete", baseRev: 1, after: null },
      { type: "create", baseRev: null, after: sequence },
    ];
    expect(await journal()).toEqual(linked);
    // Once: a later load leaves it as it is.
    await p.relaunch((replica = await f.relaunch()));
    expect(await journal()).toEqual(linked);
    const settled = await settle(p.engine.sync());
    const shown = [{ id, color: "red", strokes: [0.1, 0.2] }];
    expect(await outcome(p, settled), log(p)).toEqual({ sync: "ok", web: shown, iPad: shown, pending: 0, failed: 2 });
  });

it("a build 11 erase and its undo, both accepted, restore the drawing under the new ID", async () => {
  const f = await fixture();
  const p = await pdf(f);
  const id = randomUUID();
  await p.put(id, [A, B]);
  await p.engine.sync();
  const restoredId = randomUUID();
  const { update } = await build11Replica(f, p, [
    { annotationId: id, type: "delete", value: null },
    { annotationId: restoredId, type: "create", value: reordered(ink([A, B])) },
  ]);
  await p.relaunch(await update());
  const settled = await settle(p.engine.sync());
  const shown = [{ id: restoredId, color: "blue", strokes: [0.1, 0.2] }];
  expect(await outcome(p, settled), log(p)).toEqual({ sync: "ok", web: shown, iPad: shown, pending: 0, failed: 0 });
  expect(p.control.log.map(({ sent }) => sent)).toEqual([[["delete", 1]], [["create", null]]]);
});

// Build 11 sent the delete, the server applied it, the reply was lost, and the next sync pulled the deletion before
// the send got through. The update drops the delete: the annotation is deleted, whoever deleted it.
it("a build 11 delete applied with the reply lost, then its deletion pulled, is not reported as not kept", async () => {
  const f = await fixture();
  const p = await pdf(f);
  const id = randomUUID();
  await p.put(id, [A, B]);
  await p.engine.sync();
  const command = newUuid(Date.now());
  const incarnation = await f.transports.annotations.incarnation();
  const sent = await f.transports.annotations.write(p.pageId, incarnation, p.file, [{ id: command, annotationId: id, type: "delete", baseRev: 1 }]);
  expect(sent.map((row) => row.outcome)).toEqual(["applied"]);
  await p.engine.sync();
  const { update } = await build11Replica(f, p, [{ id: command, annotationId: id, type: "delete", value: null }]);
  await p.relaunch(await update());
  const settled = await settle(p.engine.sync());
  expect(await outcome(p, settled), log(p)).toEqual({ sync: "ok", web: [], iPad: [], pending: 0, failed: 0 });
  expect(p.control.log).toEqual([]);
});

// Build 11 sent two erases of one annotation in one request, the server applied both and the reply was lost; its next
// sync pulled its own result. The update bases the first on that revision (`id_reused`); the read shows the second
// erase's result, so both are settled.
it("two build 11 erases applied with the reply lost, then their result pulled, are not reported as not kept", async () => {
  const f = await fixture();
  const p = await pdf(f);
  const id = randomUUID();
  await p.put(id, [A, B, C]);
  await p.engine.sync();
  const now = Date.now();
  const [first, second] = [newUuid(now), newUuid(now + 1)];
  const incarnation = await f.transports.annotations.incarnation();
  const sent = await f.transports.annotations.write(p.pageId, incarnation, p.file, [
    { id: first, annotationId: id, type: "change", baseRev: 1, value: ink([B, C]) },
    { id: second, annotationId: id, type: "change", baseRev: 2, value: ink([C]) },
  ]);
  expect(sent.map((row) => row.outcome)).toEqual(["applied", "applied"]);
  await p.engine.sync();
  const { update } = await build11Replica(f, p, [
    { id: first, annotationId: id, type: "change", value: ink([B, C]) },
    { id: second, annotationId: id, type: "change", value: ink([C]) },
  ]);
  await p.relaunch(await update());
  const settled = await settle(p.engine.sync());
  const shown = [{ id, color: "blue", strokes: [0.3] }];
  expect(await outcome(p, settled), log(p)).toEqual({ sync: "ok", web: shown, iPad: shown, pending: 0, failed: 0 });
  expect(p.control.log).toEqual([{ sent: [["change", 3]], outcomes: ["id_reused"] }]);
});

// Build 11 did not fail the later commands of an annotation with a refused one. Its server refused the first of two
// queued erases (the web had recoloured the drawing) and it pulled the recolour; the second erase, made on top of the
// first, was never sent. The update moves that erase to recovery instead of applying it over the recolour.
it("a build 11 erase made on top of a refused one goes to recovery instead of applying over the web's change", async () => {
  const f = await fixture();
  const p = await pdf(f);
  const id = randomUUID();
  await p.put(id, [A, B, C]);
  await p.engine.sync();
  await p.recolour(id, "red");
  await p.engine.sync();
  const { update } = await build11Replica(f, p, [
    { annotationId: id, type: "change", value: ink([B, C]), state: "failed", error: "stale_base" },
    { annotationId: id, type: "change", value: ink([C]) },
  ]);
  await p.relaunch(await update());
  const settled = await settle(p.engine.sync());
  const shown = [{ id, color: "red", strokes: [0.1, 0.2, 0.3] }];
  expect(await outcome(p, settled), log(p)).toEqual({ sync: "ok", web: shown, iPad: shown, pending: 0, failed: 2 });
  expect(p.control.log).toEqual([]);
});

// Migration 1401 marks the first erase after a refused one for the engine's first load, which keeps it when it is
// plainly an erase of the drawing pulled since (whole strokes removed, colour and page kept) and could not be the same
// kind of erase of the refused one. What follows it waits for it.
it("a build 11 erase made after an older refusal, on the drawing pulled since, is sent with the erase after it", async () => {
  const f = await fixture();
  const p = await pdf(f);
  const id = randomUUID();
  await p.put(id, [A, B, C]);
  await p.engine.sync();
  // An erase of A was refused (the web recoloured the drawing) and the recolour pulled. Later the person, offline,
  // erases C, then B, from the red drawing they now see.
  await p.recolour(id, "red");
  await p.engine.sync();
  const { update } = await build11Replica(f, p, [
    { annotationId: id, type: "change", value: ink([B, C]), state: "failed", error: "stale_base" },
    { annotationId: id, type: "change", value: reordered(ink([A, B], "red")) },
    { annotationId: id, type: "change", value: ink([A], "red") },
  ]);
  await p.relaunch(await update());
  const settled = await settle(p.engine.sync());
  const shown = [{ id, color: "red", strokes: [0.1] }];
  expect(await outcome(p, settled), log(p)).toEqual({ sync: "ok", web: shown, iPad: shown, pending: 0, failed: 1 });
  expect(p.control.log.map(({ sent }) => sent)).toEqual([[["change", 2]], [["change", 3]]]);
});

// Those builds sent an erase again after its reply was lost, against the revision they had pulled since, and the server
// refused it as `id_reused`: the most common failed row. Its drawing is the confirmed one, so there is nothing to tell
// apart, and an erase made later on that drawing is kept.
it("a build 11 erase made after that build's id_reused refusal of its own applied erase is sent", async () => {
  const f = await fixture();
  const p = await pdf(f);
  const id = randomUUID();
  await p.put(id, [A, B, C]);
  await p.engine.sync();
  // Build 11 erases C; the server applies it and the reply is lost. It pulls the result and sends the erase again.
  const erase = newUuid(Date.now() - 5000);
  const incarnation = await f.transports.annotations.incarnation();
  const send = async (baseRev) =>
    (await f.transports.annotations.write(p.pageId, incarnation, p.file, [{ id: erase, annotationId: id, type: "change", baseRev, value: ink([A, B]) }])).map(
      (row) => row.reason ?? row.outcome,
    );
  expect(await send(1)).toEqual(["applied"]);
  await p.engine.sync();
  expect(await send(2)).toEqual(["id_reused"]);
  // Later, offline, the person erases B from the drawing they see.
  const { update } = await build11Replica(f, p, [
    { id: erase, annotationId: id, type: "change", value: ink([A, B]), state: "failed", error: "id_reused" },
    { annotationId: id, type: "change", value: ink([A]) },
  ]);
  await p.relaunch(await update());
  const settled = await settle(p.engine.sync());
  const shown = [{ id, color: "blue", strokes: [0.1] }];
  expect(await outcome(p, settled), log(p)).toEqual({ sync: "ok", web: shown, iPad: shown, pending: 0, failed: 1 });
  expect(p.control.log.map(({ sent }) => sent)).toEqual([[["change", 2]]]);
});

// A create linked to a delete that the same first load fails goes to recovery in that load, before anything is sent.
it("a build 11 erase, undo, redo and undo after an older refusal go to recovery on the first load, leaving one drawing", async () => {
  const f = await fixture();
  const p = await pdf(f);
  const id = randomUUID();
  await p.put(id, [A, B]);
  await p.engine.sync();
  await p.recolour(id, "red");
  await p.engine.sync();
  const [n1, n2] = [randomUUID(), randomUUID()];
  const { update } = await build11Replica(f, p, [
    { annotationId: id, type: "change", value: ink([B]), state: "failed", error: "stale_base" },
    { annotationId: id, type: "delete", value: null },
    { annotationId: n1, type: "create", value: reordered(ink([A, B], "red")) },
    { annotationId: n1, type: "delete", value: null },
    { annotationId: n2, type: "create", value: reordered(ink([A, B], "red")) },
  ]);
  f.setOffline(true);
  await p.relaunch(await update());
  const shown = [{ id, color: "red", strokes: [0.1, 0.2] }];
  const journal = await f.replica.read("SELECT annotation_id AS annotation, type, state, error FROM file_ink_commands ORDER BY sequence");
  expect({ journal, ...(await outcome(p)) }).toEqual({
    journal: [
      { annotation: id, type: "change", state: "failed", error: "stale_base" },
      { annotation: id, type: "delete", state: "failed", error: "dependency_failed" },
      { annotation: n1, type: "create", state: "failed", error: "dependency_failed" },
      { annotation: n1, type: "delete", state: "failed", error: "dependency_failed" },
      { annotation: n2, type: "create", state: "failed", error: "dependency_failed" },
    ],
    web: shown,
    iPad: shown,
    pending: 0,
    failed: 5,
  });
  f.setOffline(false);
  const settled = await settle(p.engine.sync());
  expect(await outcome(p, settled), log(p)).toEqual({ sync: "ok", web: shown, iPad: shown, pending: 0, failed: 5 });
  expect(p.control.log).toEqual([]);
});

// When in doubt, recovery: an erase that could also be one of the refused drawing, or a change that is no erase of the
// drawing pulled since, goes to recovery with what follows it, and so does a delete made after the refusal.
for (const [made, value] of [
  ["that fits both drawings", ink([A])],
  ["that is no erase (a recolour)", ink([A, B, C, D], "green")],
  ["that is a delete", null],
])
  it(`a build 11 edit after an older refusal goes to recovery with what follows it, for an edit ${made}`, async () => {
    const f = await fixture();
    const p = await pdf(f);
    const id = randomUUID();
    await p.put(id, [A, B, C]);
    await p.engine.sync();
    // An erase of C was refused (the web added D) and the web's drawing pulled.
    await p.put(id, [A, B, C, D]);
    await p.engine.sync();
    const { update } = await build11Replica(f, p, [
      { annotationId: id, type: "change", value: ink([A, B]), state: "failed", error: "stale_base" },
      value ? { annotationId: id, type: "change", value } : { annotationId: id, type: "delete", value: null },
      ...(value ? [{ annotationId: id, type: "delete", value: null }] : []),
    ]);
    await p.relaunch(await update());
    const settled = await settle(p.engine.sync());
    const shown = [{ id, color: "blue", strokes: [0.1, 0.2, 0.3, 0.4] }];
    expect(await outcome(p, settled), log(p)).toEqual({ sync: "ok", web: shown, iPad: shown, pending: 0, failed: value ? 3 : 2 });
    expect(p.control.log).toEqual([]);
  });

// An erase the migration or the old build failed, with its build 11 undo still queued: the undo is linked to the failed
// erase by the strokes they share and fails with it, instead of drawing a second copy next to the web's annotation.
for (const [refused, undone] of [
  ["failed by the migration", "the erase it was made on"],
  ["failed by the migration", "the drawing pulled since"],
  ["refused under build 11", "the drawing before the web's change"],
])
  it(`an erase ${refused}, and its build 11 undo restoring ${undone}, leave one drawing`, async () => {
    const f = await fixture();
    const p = await pdf(f);
    const id = randomUUID();
    await p.put(id, [A, B, C]);
    await p.engine.sync();
    await p.recolour(id, "red");
    await p.engine.sync();
    const n = randomUUID();
    const restored = undone === "the drawing pulled since" ? ink([A, B, C], "red") : undone === "the erase it was made on" ? ink([B, C]) : ink([A, B, C]);
    const migrated = refused === "failed by the migration";
    const { update } = await build11Replica(f, p, [
      ...(migrated ? [{ annotationId: id, type: "change", value: ink([B, C]), state: "failed", error: "stale_base" }] : []),
      // The person erases the whole drawing, then undoes that: build 11 journals the undo as a create of it.
      { annotationId: id, type: "delete", value: null, ...(!migrated && { state: "failed", error: "stale_base" }) },
      { annotationId: n, type: "create", value: reordered(restored) },
    ]);
    await p.relaunch(await update());
    const settled = await settle(p.engine.sync());
    const shown = [{ id, color: "red", strokes: [0.1, 0.2, 0.3] }];
    expect(await outcome(p, settled), log(p)).toEqual({ sync: "ok", web: shown, iPad: shown, pending: 0, failed: migrated ? 3 : 2 });
    expect(p.control.log).toEqual([]);
  });

// An undo follows what the first load decides for the erase it undoes: sent after it when that is kept, failed with it
// when that goes to recovery.
for (const decided of ["kept", "failed"])
  it(`a build 11 undo of a whole erase made after an older refusal, when the erase before it is ${decided}`, async () => {
    const f = await fixture();
    const p = await pdf(f);
    const id = randomUUID();
    const n = randomUUID();
    await p.put(id, [A, B, C]);
    await p.engine.sync();
    let commands;
    if (decided === "kept") {
      await p.recolour(id, "red");
      await p.engine.sync();
      commands = [
        { annotationId: id, type: "change", value: ink([B, C]), state: "failed", error: "stale_base" },
        { annotationId: id, type: "change", value: ink([A, B], "red") },
        { annotationId: id, type: "delete", value: null },
        { annotationId: n, type: "create", value: reordered(ink([A, B], "red")) },
      ];
    } else {
      await p.put(id, [A, B, C, D]);
      await p.engine.sync();
      commands = [
        { annotationId: id, type: "change", value: ink([A, B]), state: "failed", error: "stale_base" },
        { annotationId: id, type: "change", value: ink([A]) },
        { annotationId: id, type: "delete", value: null },
        { annotationId: n, type: "create", value: reordered(ink([A])) },
      ];
    }
    const { update } = await build11Replica(f, p, commands);
    await p.relaunch(await update());
    const settled = await settle(p.engine.sync());
    const shown = decided === "kept" ? [{ id: n, color: "red", strokes: [0.1, 0.2] }] : [{ id, color: "blue", strokes: [0.1, 0.2, 0.3, 0.4] }];
    expect(await outcome(p, settled), log(p)).toEqual({ sync: "ok", web: shown, iPad: shown, pending: 0, failed: decided === "kept" ? 1 : 4 });
  });
