import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { syncInstance } from "../src/db/schema.js";
import { DiskInstance } from "./disk-instance.js";

const PREFIX = "nibloft-disk-instance-test-";
const folders = async () => (await fs.readdir(os.tmpdir())).filter((name) => name.startsWith(PREFIX));

let instance: DiskInstance;

beforeEach(async () => {
  instance = await DiskInstance.prepare(PREFIX);
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await instance?.dispose();
  expect(await folders()).toEqual([]);
});

describe("two instances", () => {
  let other: DiskInstance;

  beforeEach(async () => {
    other = await DiskInstance.prepare(PREFIX);
  });

  afterEach(() => other?.dispose());

  it("have their own database files, with the server's own durability settings", async () => {
    const databases = [(await instance.start()).db, (await other.start()).db];
    expect(databases.map((db) => db.$client.name)).toEqual([instance.file, other.file]);
    for (const { $client } of databases) {
      expect($client.pragma("journal_mode", { simple: true })).toBe("wal");
      expect($client.pragma("synchronous", { simple: true })).toBe(2);
      expect($client.pragma("foreign_keys", { simple: true })).toBe(1);
    }
    const ids = databases.map((db) => db.select().from(syncInstance).get()!.incarnation);
    expect(ids[0]).toMatch(/^[a-f0-9]{32}$/);
    expect(ids[1]).not.toBe(ids[0]);
  });
});

it("closes an app that was still starting when its test ended, and refuses to start another", async () => {
  let disposed: Promise<void> | undefined;
  const app = await instance.start({
    machineBackups() {
      disposed = instance.dispose();
      return [];
    },
  });
  expect(disposed).toBeDefined();
  await disposed;
  expect(app.db.$client.open).toBe(false);
  expect(instance.app).toBeUndefined();
  await expect(instance.start()).rejects.toThrow("already disposed");
  await expect(fs.stat(instance.root)).rejects.toHaveProperty("code", "ENOENT");
});

it("leaves no folder behind when a database can't be prepared", async () => {
  const before = await folders();
  vi.spyOn(console, "warn").mockImplementation(() => {});
  vi.stubEnv("MIGRATIONS_DIR", path.join(instance.root, "missing"));
  await expect(DiskInstance.prepare(PREFIX)).rejects.toThrow("_journal.json");
  expect(await folders()).toEqual(before);
});
