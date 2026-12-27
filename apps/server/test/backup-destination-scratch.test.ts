import { randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { beforeEach, expect, it, vi } from "vitest";
import { s3BackupDestinationStore } from "../src/machine/backup-destination-s3.js";
import { disposeScratch, makeScratch } from "../src/machine/backup-destination-scratch.js";
import { webDavBackupDestinationStore } from "../src/machine/backup-destination-webdav.js";
import { fakeBackupDestinationS3 } from "./backup-destination-double.js";
import { fakeBackupDestinationWebDav } from "./backup-destination-webdav-double.js";

const refusal = "Backup destination scratch must be private and outside the live data directory";
let root: string;
let dataDir: string;
let scratch: string;
beforeEach(async () => {
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "nibloft-scratch-")));
  dataDir = path.join(root, "data");
  scratch = path.join(root, "scratch");
  for (const dir of [dataDir, scratch, path.join(dataDir, "inside"), path.join(root, "data-next")]) await fs.mkdir(dir, { mode: 0o700 });
  await fs.writeFile(path.join(root, "file"), "", { mode: 0o600 });
  await fs.symlink(path.join(dataDir, "inside"), path.join(root, "alias"), "dir");
  return () => fs.rm(root, { recursive: true, force: true });
});

const generation = randomUUID();
const s3 = fakeBackupDestinationS3();
const dav = fakeBackupDestinationWebDav();
const stores = {
  "nibloft-destination-": (scratchRoot: string) =>
    s3BackupDestinationStore({ settings: s3.target("scratch", generation).settings, generation, scratchRoot, dataDir, transport: s3.transport }),
  "nibloft-webdav-": (scratchRoot: string) =>
    webDavBackupDestinationStore({ settings: dav.target("scratch", generation).settings, generation, scratchRoot, dataDir, transport: dav.transport }),
};

it.each(Object.entries(stores))("%s: works in a private folder of its own, and refuses the live data", async (prefix, store) => {
  const lease = await store(scratch).openStage(randomUUID(), () => {});
  const [folder] = await fs.readdir(scratch);
  expect(folder).toMatch(new RegExp(`^${prefix}`));
  if (process.platform !== "win32") expect((await fs.stat(path.join(scratch, folder!))).mode & 0o777).toBe(0o700);
  await lease.dispose();
  expect(await fs.readdir(scratch)).toEqual([]);
  for (const call of ["openStage", "open"] as const) await expect(store(dataDir)[call](randomUUID(), () => {})).rejects.toThrow(refusal);
});

it("refuses the data folder and what is in it, links to it, files and missing folders", async () => {
  for (const name of ["data", "data/inside", "alias", "file", "missing"])
    await expect(makeScratch(path.join(root, name), dataDir, "x-"), name).rejects.toThrow(refusal);
  await expect(makeScratch(scratch, path.join(root, "missing"), "x-")).rejects.toThrow(refusal);
  expect(await fs.readdir(dataDir)).toEqual(["inside"]);
  // A folder beside it whose name starts alike is outside.
  await disposeScratch(await makeScratch(path.join(root, "data-next"), dataDir, "x-"));
});

it.skipIf(process.platform === "win32")("refuses a folder others can enter, or that belongs to someone else", async () => {
  for (const mode of [0o710, 0o701, 0o740, 0o704, 0o720, 0o702]) {
    await fs.chmod(scratch, mode);
    await expect(makeScratch(scratch, dataDir, "x-"), mode.toString(8)).rejects.toThrow(refusal);
  }
  await fs.chmod(scratch, 0o700);
  const someoneElse = vi.spyOn(process, "getuid").mockReturnValue(process.getuid!() + 1);
  try {
    await expect(makeScratch(scratch, dataDir, "x-")).rejects.toThrow(refusal);
  } finally {
    someoneElse.mockRestore();
  }
  expect(await fs.readdir(scratch)).toEqual([]);
});
