import { removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import { randomUUID } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import Database from "better-sqlite3";
import { mobileCatalogCheckpointUnavailableSchema } from "@nibloft/shared";
import { afterEach, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { openDb } from "../src/db/index.js";
import { advanceCatalogDigestWindow, baselineOf, pull, snapshot, changesPath, snapshotPath } from "./fixtures/mobile-changes.js";
import { Client, setupAdmin } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
});

const incarnationOf = (file: string) => {
  const db = openDb(file);
  try {
    return db.$client.prepare<[], string>("SELECT incarnation FROM sync_instance").pluck().get()!;
  } finally {
    db.$client.close();
  }
};

function copyDir(from: string, to: string) {
  fs.mkdirSync(to, { recursive: true });
  for (const name of fs.readdirSync(from)) {
    const src = path.join(from, name);
    if (fs.statSync(src).isFile()) fs.copyFileSync(src, path.join(to, name));
  }
}

it.each(["initialized copy", "copy from before the first checkpoint"])(
  "rotates after restoring a %s and rejects old device reads and S06 writes",
  async (kind) => {
    const root = fs.mkdtempSync(path.join(os.tmpdir(), "nibloft-review2-fsrollback-"));
    const dir = path.join(root, "data");
    const snap = path.join(root, "zfs-snapshot");
    fs.mkdirSync(dir);
    const file = path.join(dir, "nibloft.db");
    const config = loadConfig({
      APP_SECRET: "changes-test-secret-0123456789",
      APP_URL: "http://localhost:3000",
      DATA_DIR: dir,
      DEMO_PAGE: "false",
      UPDATE_CHECK: "false",
    });
    let running: FastifyInstance | undefined;
    const stop = async () => {
      await running!.close();
      running!.db.$client.close();
      running = undefined;
    };
    try {
      running = await buildApp({ db: openDb(file), config });
      const owner = await setupAdmin(running);
      let client = new Client(running);
      const auth = bearer((await signInDevice(client, owner)).access_token);
      const space = await owner.personalWorkspace();
      const before = await snapshot(client, auth);
      const generation = before.watermark.incarnation;
      await stop();
      // Plain restarts, with and without new work, never rotate.
      for (let i = 0; i < 3; i++) expect(incarnationOf(file)).toBe(generation);
      copyDir(dir, snap);
      if (kind === "copy from before the first checkpoint") {
        const earlier = new Database(path.join(snap, "nibloft.db"));
        earlier.prepare("UPDATE sync_instance SET mobile_checkpoint_seen = 0").run();
        earlier.close();
        fs.rmSync(path.join(snap, "nibloft.db.mobile-generation"));
      }
      running = await buildApp({ db: openDb(file), config });
      client = new Client(running);
      const ownerAgain = new Client(running);
      ownerAgain.cookie = owner.cookie;
      await ownerAgain.createPage(space, "Lost by rollback");
      const after = await pull(client, auth, before, () => 5);
      expect(after.watermark.incarnation).toBe(generation);
      await stop();
      expect(incarnationOf(file)).toBe(generation);

      // Start once with the rotation setting after restoring the full data folder.
      for (const name of fs.readdirSync(dir)) if (fs.statSync(path.join(dir, name)).isFile()) fs.rmSync(path.join(dir, name));
      copyDir(snap, dir);
      expect(fs.existsSync(`${file}.mobile-generation`)).toBe(kind === "initialized copy");
      vi.stubEnv("NIBLOFT_ROTATE_SYNC_INCARNATION", "1");
      running = await buildApp({ db: openDb(file), config });
      client = new Client(running);
      vi.unstubAllEnvs();
      const res = await client.post(changesPath, { cursor: after.cursor, fingerprintVersion: 1 }, auth);
      const watermarkResponse = await client.post(changesPath, { watermark: after.watermark, fingerprintVersion: 1 }, auth);
      expect(watermarkResponse.statusCode).toBe(409);
      expect(watermarkResponse.json().reason).toBe("generation_changed");
      expect(res.statusCode).toBe(409);
      expect(res.json().reason).toBe("generation_changed");
      const fresh = res.json().generation as string;
      expect(fresh).not.toBe(generation);
      const browser = new Client(running);
      browser.cookie = owner.cookie;
      expect((await browser.get("/api/capabilities")).json().surfaceSync.incarnation).toBe(fresh);
      const epoch = Date.now().toString(16).padStart(12, "0");
      const pageId = randomUUID();
      const command = {
        id: `${epoch.slice(0, 8)}-${epoch.slice(8)}-7000-8000-000000000001`,
        type: "page.create",
        payload: { id: pageId, workspaceId: space, parentId: null, title: "Queued before rollback", linkInParent: false },
        base: {},
        dependsOn: [],
      };
      const changesBefore = running.db.$client.prepare("SELECT seq FROM mobile_catalog_clock").pluck().get();
      const refused = await client.post("/api/mobile/v1/commands", { incarnation: generation, commands: [command] }, auth);
      expect(refused.json()).toMatchObject({ error: "commands_reset", reason: "incarnation_changed" });
      expect(refused.statusCode).toBe(409);
      expect(running.db.$client.prepare("SELECT 1 FROM pages WHERE id = ?").get(pageId)).toBeUndefined();
      expect(running.db.$client.prepare("SELECT count(*) FROM mobile_command_receipts").pluck().get()).toBe(0);
      expect(running.db.$client.prepare("SELECT seq FROM mobile_catalog_clock").pluck().get()).toBe(changesBefore);
      const accepted = await client.post("/api/mobile/v1/commands", { incarnation: fresh, commands: [command] }, auth);
      expect(accepted.statusCode, accepted.body).toBe(200);
      await stop();
      // Subsequent ordinary restarts keep the new generation.
      for (let i = 0; i < 3; i++) expect(incarnationOf(file)).toBe(fresh);
    } finally {
      if (running) await stop();
      removeTestTempDirSync(root);
    }
  },
  60_000,
);

it("names an invalid directory sidecar and tolerates future fields and an older clock", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nibloft-sidecar-edge-"));
  const file = path.join(dir, "nibloft.db");
  const sidecar = `${file}.mobile-generation`;
  const incarnation = incarnationOf(file);
  const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    fs.writeFileSync(sidecar, JSON.stringify({ incarnation, seq: "0", documents: "1" }));
    const db = openDb(file);
    db.$client.prepare("INSERT INTO workspaces (id, name, kind) VALUES ('future', 'Future fields', 'shared')").run();
    db.$client.close();
    expect(incarnationOf(file)).toBe(incarnation);
    expect(JSON.parse(fs.readFileSync(sidecar, "utf8"))).toMatchObject({ incarnation, seq: "1", documents: "1" });
    expect(warn).not.toHaveBeenCalled();

    const read = fs.readFileSync;
    const unreadable = vi.spyOn(fs, "readFileSync").mockImplementation((p, ...args) => {
      if (p === sidecar) throw Object.assign(new Error("unreadable"), { code: "EACCES" });
      return (read as (...args: unknown[]) => ReturnType<typeof read>)(p, ...args);
    });
    expect(incarnationOf(file)).not.toBe(incarnation);
    unreadable.mockRestore();
    expect(warn.mock.calls.filter(([line]) => String(line).includes("sidecar is unreadable"))).toHaveLength(1);

    fs.rmSync(sidecar);
    fs.mkdirSync(sidecar);
    expect(() => openDb(file)).toThrow(`Mobile generation checkpoint path is a directory: ${sidecar}`);
  } finally {
    removeTestTempDirSync(dir);
  }
});

it("keeps returning a retryable 503 and preserves snapshot and delta state through eleven failed publications", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nibloft-sidecar-write-"));
  const file = path.join(dir, "nibloft.db");
  const sidecar = `${file}.mobile-generation`;
  const config = loadConfig({
    APP_SECRET: "changes-test-secret-0123456789",
    APP_URL: "http://localhost:3000",
    DATA_DIR: dir,
    DEMO_PAGE: "false",
    UPDATE_CHECK: "false",
  });
  const running = await buildApp({ db: openDb(file), config });
  try {
    const owner = await setupAdmin(running);
    const client = new Client(running);
    const auth = bearer((await signInDevice(client, owner)).access_token);
    const base = await snapshot(client, auth);
    const previous = fs.readFileSync(sidecar, "utf8");
    const count = running.db.$client.prepare("SELECT count(*) FROM temp.mobile_catalog_snapshots").pluck();
    const before = count.get();
    const space = await owner.personalWorkspace();
    await owner.createPage(space, "Advance the clock");
    await owner.createPage(space, "A second change for paging");
    const warn = vi.spyOn(console, "warn").mockImplementation(() => {});
    const realWrite = fs.writeFileSync;
    const fault = vi.spyOn(fs, "writeFileSync").mockImplementation((p, ...rest) => {
      if (String(p).includes(".mobile-generation.")) {
        realWrite(p, "partial checkpoint");
        throw Object.assign(new Error("ENOSPC: no space left on device"), { code: "ENOSPC" });
      }
      return (realWrite as (...a: unknown[]) => void)(p, ...rest);
    });
    const delta = (limit = 500) =>
      client.post(changesPath, { watermark: base.watermark, baseline: baselineOf(base.entries), fingerprintVersion: 1, limit }, auth);
    function expectUnavailable(result: Awaited<ReturnType<typeof delta>>) {
      expect(result.statusCode).toBe(503);
      expect(result.headers["retry-after"]).toBe("5");
      expect(mobileCatalogCheckpointUnavailableSchema.parse(result.json()).error).toBe("catalog_checkpoint_unavailable");
    }
    expectUnavailable(await client.request("GET", snapshotPath, undefined, auth));
    for (let i = 0; i < 11; i++) {
      advanceCatalogDigestWindow();
      expectUnavailable(await delta());
    }
    advanceCatalogDigestWindow();
    expectUnavailable(await delta(1));
    expect(count.get()).toBe(before);
    expect(fs.readFileSync(sidecar, "utf8")).toBe(previous);
    expect(fs.readdirSync(dir).filter((entry) => entry.endsWith(".part"))).toEqual([]);
    expect(warn.mock.calls.filter(([line]) => String(line).includes("ENOSPC"))).toHaveLength(1);
    fault.mockRestore();
    advanceCatalogDigestWindow();
    const recovered = await pull(client, auth, base, () => 1);
    expect(recovered.watermark.incarnation).toBe(base.watermark.incarnation);
    expect(recovered.changes).toHaveLength(2);
    expect(fs.readFileSync(sidecar, "utf8")).not.toBe(previous);
  } finally {
    vi.restoreAllMocks();
    await running.close();
    running.db.$client.close();
    removeTestTempDirSync(dir);
  }
});
