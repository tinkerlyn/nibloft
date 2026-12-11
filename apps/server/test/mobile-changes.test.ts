import { removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { mobileCatalogChangesResetSchema, mobileCatalogChangesRetrySchema, mobileCatalogChangesSchema } from "@nibloft/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import yauzl from "yauzl";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { openDb } from "../src/db/index.js";
import { assertMobileGeneration } from "../src/mobile/changes/index.js";
import { readerCatalogSecrets } from "../src/mobile/catalog/positions.js";
import { catalogWatermarks } from "../src/mobile/changes/watermark.js";
import { catalogFixture, catalogMember, ok } from "./fixtures/mobile-catalog.js";
import { advanceCatalogDigestWindow, applyChanges, baselineOf, changesPath, ordered, pull, snapshot, type Replica } from "./fixtures/mobile-changes.js";
import { Client, makeApp, setupAdmin } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

let app: FastifyInstance;
let admin: Client;
let anon: Client;

beforeEach(async () => {
  app = await makeApp();
  admin = await setupAdmin(app);
  anon = new Client(app);
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await app.close();
  app.db.$client.close();
});

const device = async (browser = admin) => bearer((await signInDevice(anon, browser)).access_token);
const parse = (result: LightMyRequestResponse) => mobileCatalogChangesSchema.parse(ok(result));
const post = (body: object, headers: Record<string, string>) => anon.post(changesPath, { fingerprintVersion: 1, ...body }, headers);

function reset(result: LightMyRequestResponse) {
  expect(result.statusCode, result.body).toBe(409);
  return mobileCatalogChangesResetSchema.parse(result.json());
}
function retry(result: LightMyRequestResponse) {
  expect(result.statusCode, result.body).toBe(409);
  return mobileCatalogChangesRetrySchema.parse(result.json());
}

it("retracts a moved subtree, a deleted group's scope and an unshared ancestor before upserts", async () => {
  const f = await catalogFixture(app, admin);
  const group = app.db.$client.prepare<[], string>("SELECT id FROM groups WHERE name = 'Readers'").pluck().get()!;
  const moved = await admin.createPage(f.outside, "Moving parent", f.shared);
  const descendant = await admin.createPage(f.outside, "Moving child", moved);
  const grandchild = await admin.createPage(f.outside, "Moving grandchild", descendant);
  const grouped = await device(f.grouped);
  const guest = await device(f.guest);
  const guestId = await f.guest.id();
  let groupBase = await snapshot(anon, grouped);
  let guestBase = await snapshot(anon, guest);
  const expectRetractions = async (base: Replica, auth: Record<string, string>, lost: string[]) => {
    advanceCatalogDigestWindow();
    const delta = await pull(anon, auth, base, () => 1);
    expect(delta.changes[0]?.type).toBe("remove");
    expect(delta.responses.join("")).not.toContain("Hidden ancestor");
    for (const id of lost) {
      expect(base.entries.some((entry) => entry.type === "page" && entry.id === id)).toBe(true);
      expect(delta.responses.join("")).not.toContain(JSON.stringify(id));
      expect(delta.entries.some((entry) => entry.type === "page" && entry.id === id)).toBe(false);
    }
    expect(ordered(delta.entries)).toEqual(ordered((await snapshot(anon, auth)).entries));
    return delta;
  };
  ok(await admin.post(`/api/pages/${moved}/move`, { parentId: f.hidden }));
  groupBase = await expectRetractions(groupBase, grouped, [moved, descendant, grandchild]);
  guestBase = await expectRetractions(guestBase, guest, [moved, descendant, grandchild]);

  ok(await admin.delete(`/api/admin/groups/${group}`));
  await expectRetractions(groupBase, grouped, [f.first, f.shared, f.child, f.childTwo]);
  ok(await admin.delete(`/api/pages/${f.shared}/shares/${guestId}`));
  await expectRetractions(guestBase, guest, [f.shared, f.child, f.childTwo]);
});

it("uses the terminal guest-session response when guest access is disabled", async () => {
  const f = await catalogFixture(app, admin);
  const auth = await device(f.guest);
  const base = await snapshot(anon, auth);
  ok(await admin.put("/api/admin/settings", { allowGuests: false }));
  const gone = await post({ watermark: base.watermark, baseline: baselineOf(base.entries) }, auth);
  expect(gone.statusCode).toBe(401);
  expect(gone.json().error).toBe("session_revoked");
  expect(gone.body).not.toContain(f.shared);
});

it("reports each reset reason, including a batch that exceeds its frame budget", async () => {
  const auth = await device();
  const base = await snapshot(anon, auth);
  const { watermark } = base;
  const sqlite = app.db.$client;
  const sign = catalogWatermarks(readerCatalogSecrets(app.config.appSecret)[0]!);
  const userId = await admin.id();
  expect(reset(await post({ watermark: sign.issue(userId, { ...watermark, incarnation: "e".repeat(32) }, watermark.frameCount) }, auth))).toMatchObject({
    reason: "generation_changed",
    generation: watermark.incarnation,
  });
  const future = { ...watermark, seq: "9999999999999999999" };
  expect(reset(await post({ watermark: sign.issue(userId, future, watermark.frameCount) }, auth)).reason).toBe("cursor_ahead");
  expect((await post({ watermark: future }, auth)).statusCode).toBe(400);

  const space = await admin.personalWorkspace();
  sqlite
    .prepare(
      `
    WITH RECURSIVE items(n) AS (SELECT 1 UNION ALL SELECT n + 1 FROM items WHERE n < 10001)
    INSERT INTO pages (id, workspace_id, title, position)
    SELECT 'oversize-' || n, ?, 'Private new page ' || n, n FROM items
  `,
    )
    .run(space);
  const large = await post({ watermark, baseline: baselineOf(base.entries), limit: 1 }, auth);
  expect(reset(large).reason).toBe("change_too_large");
  expect(large.body).not.toContain("Private new page");
  const altered = (BigInt(watermark.seq) + 1n).toString();
  expect((await post({ watermark: { ...watermark, seq: altered } }, auth)).statusCode).toBe(400);
  expect((await post({ watermark: { ...watermark, frameCount: watermark.frameCount + 1 } }, auth)).statusCode).toBe(400);
});

it("authenticates completed and pending cursors and treats their positions as opaque", async () => {
  const auth = await device();
  const secondDevice = await device();
  const otherAccount = await device(await catalogMember(app, admin, "Other"));
  const base = await snapshot(anon, auth);
  const unchanged = parse(await post({ watermark: base.watermark }, auth));
  expect(unchanged).toMatchObject({ more: false, changes: [], watermark: base.watermark });
  const space = await admin.personalWorkspace();
  await admin.createPage(space, "New A");
  await admin.createPage(space, "New B");
  const pending = parse(await post({ cursor: unchanged.cursor, baseline: baselineOf(base.entries), limit: 1 }, auth));
  expect(pending.more).toBe(true);
  for (const cursor of [unchanged.cursor, pending.cursor]) {
    const changed = { ...cursor, position: cursor.position.slice(0, -1) + (cursor.position.endsWith("A") ? "B" : "A") };
    for (const response of [await post({ cursor }, secondDevice), await post({ cursor }, otherAccount), await post({ cursor: changed }, auth)]) {
      expect(response.statusCode).toBe(400);
      expect(response.json().error).toBe("invalid_input");
    }
  }
  expect((await post({ cursor: unchanged.cursor, baseline: "A" }, auth)).statusCode).toBe(400);
  const one = parse(await post({ cursor: pending.cursor, limit: 1 }, auth));
  expect(parse(await post({ cursor: pending.cursor, limit: 1 }, auth))).toEqual(one);
  const late = vi.spyOn(Date, "now").mockReturnValue(Date.now() + 5 * 60_000 + 1);
  expect(retry(await post({ cursor: pending.cursor }, auth)).reason).toBe("batch_unavailable");
  late.mockRestore();
});

it("pages past another account's visit and restarts from the applied cursor after a revocation between pages", async () => {
  const f = await catalogFixture(app, admin);
  const auth = await device(f.guest);
  const base = await snapshot(anon, auth);
  const checkpoint = parse(await post({ watermark: base.watermark }, auth)).cursor;
  ok(await admin.patch(`/api/pages/${f.shared}`, { title: "Shared root renamed" }));
  ok(await admin.patch(`/api/pages/${f.child}`, { title: "Shared child renamed" }));
  expect(retry(await post({ cursor: checkpoint }, auth)).reason).toBe("baseline_required");
  const request = { cursor: checkpoint, baseline: baselineOf(base.entries), limit: 1 };
  const first = parse(await post(request, auth));
  expect(first).toMatchObject({ more: true, watermark: null, changes: [{ type: "remove" }] });
  ok(await admin.get(`/api/pages/${f.first}`));
  const second = parse(await post({ cursor: first.cursor, limit: 1 }, auth));
  expect(second).toMatchObject({ more: true, watermark: null, changes: [{ type: "upsert" }] });
  ok(await admin.delete(`/api/pages/${f.shared}/shares/${await f.guest.id()}`));
  const interrupted = await post({ cursor: second.cursor }, auth);
  expect(retry(interrupted).reason).toBe("batch_changed");
  expect(interrupted.body).not.toContain("Shared child renamed");
  advanceCatalogDigestWindow();
  const final = parse(await post({ ...request, limit: 500 }, auth));
  expect(final.more).toBe(false);
  expect(final.changes[0]?.type).toBe("remove");
  const fresh = await snapshot(anon, auth);
  expect(final.watermark).toEqual(fresh.watermark);
  expect(ordered(applyChanges(base.entries, final.changes))).toEqual(ordered(fresh.entries));
});

async function extractDatabase(zip: Buffer, destination: string) {
  return new Promise<void>((resolve, reject) => {
    yauzl.fromBuffer(zip, { lazyEntries: true }, (error, archive) => {
      if (error || !archive) return reject(error);
      archive.on("error", reject);
      let extracted = false;
      archive.on("end", () => (extracted ? resolve() : reject(new Error("Missing nibloft.db in backup"))));
      archive.on("entry", (entry: yauzl.Entry) => {
        if (entry.fileName.includes("mobile-generation")) return reject(new Error("Backup contains the live generation sidecar"));
        if (entry.fileName !== "nibloft.db") return archive.readEntry();
        archive.openReadStream(entry, (err, stream) => {
          if (err || !stream) return reject(err);
          void pipeline(stream, fs.createWriteStream(destination)).then(() => {
            extracted = true;
            archive.readEntry();
          }, reject);
        });
      });
      archive.readEntry();
    });
  });
}

it.each(["backup ZIP on a fresh machine", "raw database rollback"])(
  "rotates the generation after a pre-cursor %s",
  async (restore) => {
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nibloft-changes-restore-"));
    const raw = path.join(dir, "raw.db");
    const original = path.join(dir, "nibloft.db");
    const restored = restore === "raw database rollback" ? original : path.join(dir, "restored.db");
    const config = loadConfig({
      APP_SECRET: "changes-test-secret-0123456789",
      APP_URL: "http://localhost:3000",
      DATA_DIR: dir,
      DEMO_PAGE: "false",
      UPDATE_CHECK: "false",
    });
    await app.close();
    app.db.$client.close();
    let running: FastifyInstance | undefined;
    try {
      running = await buildApp({ db: openDb(original), config });
      const owner = await setupAdmin(running);
      const client = new Client(running);
      const auth = bearer((await signInDevice(client, owner)).access_token);
      const space = await owner.personalWorkspace();
      const before = await snapshot(client, auth);
      if (restore === "raw database rollback") {
        await running.db.$client.backup(raw);
      } else {
        const zip = await owner.get("/api/admin/backup");
        expect(zip.statusCode, zip.body.slice(0, 100)).toBe(200);
        await extractDatabase(zip.rawPayload, restored);
        expect(fs.existsSync(`${restored}.mobile-generation`)).toBe(false);
      }
      await owner.createPage(space, "Newer than the backup");
      const after = await pull(client, auth, before, () => 5);
      expect(after.watermark.incarnation).toBe(before.watermark.incarnation);
      expect(BigInt(after.watermark.seq)).toBeGreaterThan(BigInt(before.watermark.seq));
      await running.close();
      running.db.$client.close();
      running = undefined;
      if (restore === "raw database rollback") fs.copyFileSync(raw, restored);

      running = await buildApp({ db: openDb(restored), config });
      const reopened = new Client(running);
      const response = await reopened.post(changesPath, { cursor: after.cursor, fingerprintVersion: 1 }, auth);
      const generation = reset(response).generation;
      expect(reset(response).reason).toBe("generation_changed");
      expect(generation).not.toBe(after.watermark.incarnation);
      const restoredApp = running;
      expect(() =>
        restoredApp.db.transaction((tx) => {
          assertMobileGeneration(tx, after.watermark.incarnation);
          restoredApp.db.$client.prepare("INSERT INTO workspaces (id, name, kind) VALUES ('stale-write', 'Stale', 'shared')").run();
        }),
      ).toThrow(expect.objectContaining({ statusCode: 409, code: "mobile_generation_changed" }));
      expect(restoredApp.db.$client.prepare("SELECT id FROM workspaces WHERE id = 'stale-write'").get()).toBeUndefined();
      expect(() => restoredApp.db.transaction((tx) => assertMobileGeneration(tx, generation))).not.toThrow();
      const epoch = Date.now().toString(16).padStart(12, "0");
      const pageId = randomUUID();
      const command = {
        id: `${epoch.slice(0, 8)}-${epoch.slice(8)}-7000-8000-000000000001`,
        type: "page.create",
        payload: { id: pageId, workspaceId: space, parentId: null, title: "Queued before restore", linkInParent: false },
        base: {},
        dependsOn: [],
      };
      const send = (incarnation: string) => reopened.post("/api/mobile/v1/commands", { incarnation, commands: [command] }, auth);
      const refused = await send(after.watermark.incarnation);
      expect(refused.statusCode).toBe(409);
      expect(refused.json()).toMatchObject({ error: "commands_reset", reason: "incarnation_changed" });
      expect(restoredApp.db.$client.prepare("SELECT id FROM pages WHERE id = ?").get(pageId)).toBeUndefined();
      expect(restoredApp.db.$client.prepare("SELECT count(*) FROM mobile_command_receipts").pluck().get()).toBe(0);
      expect(ok(await send(generation)).outcomes[0]?.outcome).toBe("applied");
      expect((await snapshot(reopened, auth)).watermark.incarnation).toBe(generation);
      await running.close();
      running.db.$client.close();
      running = undefined;
      const db = openDb(restored);
      try {
        expect(() => assertMobileGeneration(db, generation)).not.toThrow();
      } finally {
        db.$client.close();
      }
    } finally {
      if (running) {
        await running.close();
        running.db.$client.close();
      }
      removeTestTempDirSync(dir);
      app = await makeApp();
    }
  },
  30_000,
);
