import { randomBytes } from "node:crypto";
import { afterEach, expect, it, vi } from "vitest";
import { applyUpdate, Doc, encodeStateAsUpdate, encodeStateVector, XmlElement, XmlText } from "yjs";
import { makeTestTempDir, removeTestTempDir } from "../../../../../scripts/test-temp.mjs";
import { apiError, ConnectionError } from "../../../src/connection/errors";
import { DocumentDrafts } from "../../../src/document/drafts";
import { uuidTime, type SendContext } from "../../../src/document/edit/send";
import type { Replica } from "../../../src/storage";
import { ReplicaManager } from "../../../src/storage/manager";
import { uuid7 } from "../../../src/sync/outbox";
import { catalog, generation, identity, page, space } from "../../downloads/fixtures";
import { nodeFiles, nodeSql } from "../../storage/node-driver";

vi.mock("expo-crypto", () => ({
  getRandomValues: (bytes: Uint8Array) => {
    bytes.set(randomBytes(bytes.length));
    return bytes;
  },
}));

const DAY = 86_400_000;
const PAGES = ["alpha", "beta"];
const cleanup: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  for (const stop of cleanup.splice(0).reverse()) await stop();
});

function random(seed: number) {
  let state = seed >>> 0;
  const next = () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  return { next, below: (n: number) => Math.floor(next() * n), chance: (p: number) => next() < p };
}

const refuse = (status: number, error: string, retryAfterMs?: number) => apiError(status, { error }, retryAfterMs);

/** The Document update route's rules: receipts, expiry, reuse, clock skew, atomic batches, missing dependencies. */
class FakeServer {
  docs = new Map(PAGES.map((id) => [id, new Doc()]));
  receipts = new Map<string, string>();
  applied: { pageId: string; id: string; update: string }[] = [];
  constructor(private clock: () => number) {}

  handle(pageId: string, incarnation: string, updates: readonly { id: string; update: string }[]) {
    if (incarnation !== generation) throw refuse(409, "mobile_generation_changed");
    let total = 0;
    for (const { update } of updates) {
      if (update.length > Math.ceil((128 * 1024 * 4) / 3)) throw refuse(413, "payload_too_large");
      total += Buffer.from(update, "base64url").length;
      if (total > 256 * 1024) throw refuse(413, "payload_too_large");
    }
    const now = this.clock();
    const fresh: { id: string; update: string }[] = [];
    for (const row of updates) {
      const issued = uuidTime(row.id);
      if (issued <= now - 30 * DAY) throw refuse(409, "document_update_expired");
      const seen = this.receipts.get(pageId + ":" + row.id) ?? fresh.find(({ id }) => id === row.id)?.update;
      if (seen !== undefined && seen !== row.update) throw refuse(409, "document_update_id_reused");
      if (seen !== undefined) continue;
      if (issued > now + 5 * 60_000) throw refuse(409, "document_clock_skew");
      fresh.push(row);
    }
    if (!fresh.length) return;
    const doc = new Doc();
    try {
      applyUpdate(doc, encodeStateAsUpdate(this.docs.get(pageId)!));
      for (const { update } of fresh) applyUpdate(doc, Buffer.from(update, "base64url"));
      if (doc.store.pendingStructs || doc.store.pendingDs) throw refuse(409, "document_dependencies_missing");
      for (const row of fresh) {
        this.receipts.set(pageId + ":" + row.id, row.update);
        this.applied.push({ pageId, ...row });
      }
      this.docs.get(pageId)!.destroy();
      this.docs.set(pageId, doc);
    } catch (error) {
      doc.destroy();
      throw error;
    }
  }

  snapshot(pageId: string) {
    const doc = this.docs.get(pageId)!;
    return { update: encodeStateAsUpdate(doc), stateVector: encodeStateVector(doc) };
  }

  text(pageId: string) {
    return this.docs.get(pageId)!.getXmlFragment("default").toString();
  }
}

type Device = { replica: Replica; drafts: DocumentDrafts; alive: () => boolean; kill: () => void };

async function run(seed: number, steps: number) {
  const rng = random(seed);
  const root = makeTestTempDir("nibloft-journal-random-");
  cleanup.push(() => removeTestTempDir(root));
  let clock = 1_800_000_000_000;
  const newId = () => uuid7(randomBytes(16), clock);
  const server = new FakeServer(() => clock);
  const log: string[] = [];
  let faults = true;

  async function open(): Promise<Device> {
    const files = nodeFiles(root);
    const replica = await new ReplicaManager(nodeSql, files).open(identity);
    cleanup.push(() => replica.close().catch(() => undefined));
    let alive = true;
    return {
      replica,
      drafts: new DocumentDrafts(replica, () => alive, newId, () => true, () => clock),
      alive: () => alive,
      kill() {
        alive = false;
        files.invalidate();
      },
    };
  }

  // What every request carried under each ID, and the IDs refused in a way that allows a new ID.
  const carried = new Map<string, string>();
  const renumberable = new Set<string>();
  const inFlight = new Set<string>();
  function transport(device: Device, pageId: string, incarnation: string, updates: readonly { id: string; update: string }[]) {
    expect(inFlight.has(pageId), `two requests in flight for ${pageId}`).toBe(false);
    for (const { id, update } of updates) {
      expect(carried.get(id) ?? update, `ID ${id} was sent with other bytes`).toBe(update);
      carried.set(id, update);
    }
    const fault = faults ? rng.below(20) : -1;
    log.push(`send ${pageId} ${updates.length} fault ${fault}`);
    if (fault === 0) throw new ConnectionError("timeout", { delivery: "unknown" });
    if (fault === 1) {
      device.kill();
      throw new ConnectionError("timeout", { delivery: "unknown" });
    }
    if (fault === 2) throw refuse(502, "bad_gateway");
    if (fault === 3) throw refuse(429, "too_many_requests", 1_000 + rng.below(5_000));
    if (fault === 4 && updates.length > 1) throw refuse(413, "payload_too_large");
    inFlight.add(pageId);
    try {
      server.handle(pageId, incarnation, updates);
    } catch (error) {
      if (error instanceof ConnectionError && error.details.serverCode === "document_update_expired") {
        for (const { id } of updates) renumberable.add(id);
      }
      throw error;
    } finally {
      inFlight.delete(pageId);
    }
    if (fault === 5 || fault === 6) throw new ConnectionError("timeout", { delivery: "unknown" });
    if (fault === 7) {
      device.kill();
      throw new ConnectionError("timeout", { delivery: "unknown" });
    }
    if (fault === 8) {
      // The reply arrives, but the process dies before it acknowledges.
      device.kill();
      return;
    }
    if (fault === 9) throw refuse(503, "catalog_checkpoint_unavailable");
  }

  const context = (device: Device): SendContext => ({
    wire: {
      async send(pageId, incarnation, updates, beforeSend) {
        if (!device.alive()) throw new ConnectionError("cancelled");
        const guard = await beforeSend();
        const start = async () => transport(device, pageId, incarnation, updates);
        return guard ? guard(start) : start();
      },
      snapshot: async (pageId) => server.snapshot(pageId),
    },
    online: () => device.alive(),
  });

  // The editing documents. After a relaunch they are rebuilt from the server body and the journal, as the session does.
  const docs = new Map<string, Doc>();
  const updates = new Map<string, Uint8Array[]>();
  function track(pageId: string, doc: Doc) {
    docs.get(pageId)?.destroy();
    docs.set(pageId, doc);
    updates.set(pageId, []);
    doc.on("update", (update: Uint8Array, origin: unknown) => {
      if (origin !== "rebuild") updates.get(pageId)!.push(update);
    });
  }
  async function rebuild(device: Device) {
    for (const pageId of PAGES) {
      const doc = new Doc();
      applyUpdate(doc, server.snapshot(pageId).update, "rebuild");
      const rows = await device.replica.read<{ bytes: Uint8Array }>(
        "SELECT bytes FROM document_updates WHERE page_id = ? AND origin = 'local' AND acknowledged = 0 ORDER BY sequence",
        [pageId],
      );
      for (const { bytes } of rows) applyUpdate(doc, bytes, "rebuild");
      track(pageId, doc);
    }
  }

  const committed = new Set<string>();
  const lost = new Set<string>();
  let token = 0;
  function edit(pageId: string) {
    const blocks = docs.get(pageId)!.getXmlFragment("default");
    const name = `t${seed}-${token++}`;
    if (blocks.length && rng.chance(0.4)) {
      const paragraph = blocks.get(rng.below(blocks.length)) as XmlElement;
      const text = paragraph.get(0) as XmlText;
      // At either end, so that no token is split.
      text.insert(rng.chance(0.5) ? 0 : text.length, ` ${name} `);
    } else {
      const paragraph = new XmlElement("paragraph");
      paragraph.insert(0, [new XmlText(` ${name} `)]);
      blocks.insert(rng.below(blocks.length + 1), [paragraph]);
    }
    const pending = updates.get(pageId)!;
    expect(pending).toHaveLength(1);
    return { name, update: pending.pop()! };
  }

  // Every row seen dispatched keeps its ID and bytes until acknowledged, unless a refusal allowed a new ID.
  const dispatched = new Map<string, string>();
  async function check(device: Device) {
    const rows = await device.replica.read<{ id: string; bytes: Uint8Array; acknowledged: number; dispatched: number | null }>(
      `SELECT u.operation_id AS id, u.bytes, u.acknowledged, e.dispatched FROM document_updates u
       LEFT JOIN document_edits e USING (operation_id) WHERE u.origin = 'local'`,
    );
    const byId = new Map(rows.map((row) => [row.id, row]));
    for (const row of rows) {
      if (row.dispatched === 1 && !dispatched.has(row.id)) dispatched.set(row.id, Buffer.from(row.bytes).toString("base64url"));
    }
    for (const [id, bytes] of dispatched) {
      const row = byId.get(id);
      if (!row) {
        expect(renumberable.has(id), `dispatched row ${id} disappeared without a refusal`).toBe(true);
        continue;
      }
      expect(Buffer.from(row.bytes).toString("base64url"), `dispatched row ${id} changed its bytes`).toBe(bytes);
      expect(row.acknowledged === 1 || row.dispatched === 1, `dispatched row ${id} lost its dispatch mark`).toBe(true);
    }
    // Every journal row belongs to an unacknowledged local row.
    const orphans = await device.replica.read(
      `SELECT e.operation_id FROM document_edits e LEFT JOIN document_updates u ON u.operation_id = e.operation_id AND u.page_id = e.page_id
       WHERE u.acknowledged IS NOT 0`,
    );
    expect(orphans).toEqual([]);
  }

  let device = await open();
  await catalog(device.replica, [space(), ...PAGES.map((id) => page(id))]);
  await rebuild(device);
  for (let step = 0; step < steps; step++) {
    const action = rng.below(100);
    const pageId = PAGES[rng.below(PAGES.length)]!;
    if (!device.alive() || action < 6) {
      log.push(`step ${step}: relaunch`);
      if (device.alive()) device.kill();
      device = await open();
      await rebuild(device);
    } else if (action < 50) {
      const { name, update } = edit(pageId);
      const queued = device.drafts.journal.queue({ pageId, session: "session", generation, update, typed: name });
      if (rng.chance(0.05)) {
        // A kill while the row commits: either the row committed or the edit is lost.
        for (let tick = rng.below(6); tick > 0; tick--) await Promise.resolve();
        log.push(`step ${step}: edit ${name} with kill`);
        device.kill();
      } else log.push(`step ${step}: edit ${name}`);
      await queued.then(
        () => committed.add(name),
        () => lost.add(name),
      );
    } else if (action < 85) {
      log.push(`step ${step}: flush`);
      await device.drafts.sender.flush(context(device), rng.chance(0.3) ? "scheduled" : "now");
    } else if (action < 98) {
      clock += rng.below(30_000);
    } else {
      log.push(`step ${step}: a month passes`);
      clock += 31 * DAY;
    }
    await check(device);
  }

  // No more faults: everything committed reaches the server.
  faults = false;
  if (!device.alive()) {
    device = await open();
    await rebuild(device);
  }
  for (let round = 0; round < 40; round++) {
    clock += 61_000;
    await device.drafts.sender.flush(context(device));
    await check(device);
    const [{ n }] = await device.replica.read<{ n: number }>("SELECT count(*) AS n FROM document_updates WHERE origin = 'local' AND acknowledged = 0");
    if (!n) break;
  }
  return { server, device, docs, committed, lost, log };
}

it.each([1, 2, 3, 4, 5, 6, 7, 8])("seed %i: every committed edit reaches the server once, in order, with stable IDs", async (seed) => {
  const { server, device, docs, committed, lost, log } = await run(seed, 220);
  const detail = log.slice(-30).join("\n");
  expect(await device.replica.read("SELECT operation_id FROM document_updates WHERE origin = 'local' AND acknowledged = 0"), detail).toEqual([]);
  expect(await device.replica.read("SELECT operation_id FROM document_edits"), detail).toEqual([]);
  for (const pageId of PAGES) {
    // The server holds exactly the editing document: every committed edit and none that was lost.
    expect(server.text(pageId), detail).toBe(docs.get(pageId)!.getXmlFragment("default").toString());
    // Each local row was applied exactly once, in the page's row order.
    const rows = await device.replica.read<{ id: string }>(
      "SELECT operation_id AS id FROM document_updates WHERE page_id = ? AND origin = 'local' ORDER BY sequence",
      [pageId],
    );
    const applied = server.applied.filter((row) => row.pageId === pageId).map(({ id }) => id);
    expect(applied, detail).toEqual(rows.map(({ id }) => id));
  }
  // No bytes reached the server under two IDs.
  const bytes = server.applied.map(({ update }) => update);
  expect(new Set(bytes).size, detail).toBe(bytes.length);
  const text = PAGES.map((id) => server.text(id)).join("");
  for (const name of committed) expect(text.split(` ${name} `).length - 1, `${name}\n${detail}`).toBe(1);
  for (const name of lost) expect(text.includes(` ${name} `), `${name}\n${detail}`).toBe(false);
  expect(committed.size).toBeGreaterThan(20);
}, 120_000);
