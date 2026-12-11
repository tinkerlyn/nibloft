import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { randomUUID } from "node:crypto";
import { mkdtemp, readdir, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { ImportJournal } from "../../src/import/journal";
import type { ImportRecord } from "../../src/import/jobs";
import { nodeFiles } from "../storage/node-driver";

const paths: string[] = [];
afterEach(async () => {
  await Promise.all(paths.splice(0).map((path) => removeTestTempDir(path)));
});

async function fixture() {
  const temp = await mkdtemp(join(tmpdir(), "nibloft-import-journal-"));
  paths.push(temp);
  const root = join(temp, "imports");
  const files = nodeFiles(temp);
  const account = "account";
  const now = Date.now();
  const journal = new ImportJournal(files, root, account, () => now);
  const row = (fields: Partial<ImportRecord> = {}): ImportRecord => ({
    account,
    id: randomUUID(),
    destination: { workspaceId: "space", parentId: null },
    startedAt: now,
    state: "done",
    files: [],
    ...fields,
  });
  return { root, files, now, account, journal, row };
}

it("quarantines unreadable and foreign records, removes their copies and continues reading", async () => {
  const { root, files, journal, row } = await fixture();
  const healthy = row();
  const torn = row();
  const foreign = row({ account: "other-account" });
  await journal.save(healthy);
  for (const bad of [torn, foreign]) {
    const stage = await journal.prepare(bad.id);
    await writeFile(join(stage, "0"), "data");
    await writeFile(join(root, bad.id + ".json"), bad === torn ? '{"id":' : JSON.stringify(foreign));
  }
  expect(await journal.read()).toEqual([healthy]);
  for (const bad of [torn, foreign]) {
    expect(await files.exists(join(root, bad.id + ".bad"))).toBe(true);
    expect(await files.exists(join(root, bad.id + ".json"))).toBe(false);
    expect(await files.exists(journal.directory(bad.id))).toBe(false);
  }
  const next = row();
  await journal.save(next);
  expect(await journal.read()).toEqual(expect.arrayContaining([healthy, next]));
});

it("refuses to write another account's record", async () => {
  const { root, files, journal, row } = await fixture();
  await expect(journal.save(row({ account: "other-account" }))).rejects.toThrow("Invalid import journal record.");
  expect(await files.exists(root)).toBe(false);
});

it("cleans up temporary receipts, orphan copies and spooled upload bodies, preserving the original in-progress copy", async () => {
  const { root, journal, row } = await fixture();
  const active = row({ state: "sending" });
  const dir = await journal.prepare(active.id);
  const orphan = await journal.prepare(randomUUID());
  await Promise.all([
    writeFile(join(dir, "upload-past-attempt"), "body"),
    writeFile(join(dir, "0"), "data"),
    writeFile(join(orphan, "0"), "orphan"),
    writeFile(join(root, randomUUID() + ".tmp"), "interrupted atomic write"),
  ]);
  await journal.save(active);
  expect(await journal.read()).toEqual([active]);
  expect((await readdir(root)).sort()).toEqual([active.id + ".files", active.id + ".json"]);
  await expect(readdir(dir)).resolves.toEqual(["0"]);
});

it("keeps all unfinished jobs and bounds finished history by age and count", async () => {
  const { root, now, journal, row } = await fixture();
  const unfinished = row({ state: "review", startedAt: now - 60 * 86400_000 });
  await journal.save(unfinished);
  const old = row({ startedAt: now - 31 * 86400_000 });
  await journal.save(old);
  expect(await journal.read()).toEqual([unfinished]);
  const recent = Array.from({ length: 60 }, (_, i) => row({ startedAt: now - i * 1_000 }));
  for (const item of recent) await journal.save(item);
  expect(await journal.read()).toEqual([...recent.slice(0, 50), unfinished]);
  expect((await readdir(root)).filter((name) => name.endsWith(".json"))).toHaveLength(51);
  expect(await journal.countUnfinished()).toBe(1);
});

it("ignores reads and removals after the journal is fenced for re-authentication", async () => {
  const { journal, row } = await fixture();
  const active = row({ state: "sending" });
  const dir = await journal.prepare(active.id);
  await writeFile(join(dir, "0"), "data");
  await journal.save(active);
  await journal.end(true);
  await journal.removeFiles(active.id);
  await expect(readdir(dir)).resolves.toEqual(["0"]);
  expect(await journal.read()).toEqual([]);
});

it("fences both a save racing account deletion and any later save", async () => {
  const { files, account, root, row } = await fixture();
  let arrived!: () => void;
  let letMkdirFinish!: () => void;
  const atMkdir = new Promise<void>((resolve) => {
    arrived = resolve;
  });
  const release = new Promise<void>((resolve) => {
    letMkdirFinish = resolve;
  });
  const discard = vi.fn(files.remove);
  const write = vi.fn(files.writeText);
  const journal = new ImportJournal(
    {
      ...files,
      remove: discard,
      writeText: write,
      async mkdir(path, protectedFile) {
        arrived();
        await release;
        await files.mkdir(path, protectedFile);
      },
    },
    root,
    account,
  );
  const saving = journal.save(row());
  const rejected = expect(saving).rejects.toThrow("The import account has ended.");
  await atMkdir;
  const deletion = journal.end();
  letMkdirFinish();
  await rejected;
  await deletion;
  expect(write).not.toHaveBeenCalled();
  await expect(journal.save(row())).rejects.toThrow("The import account has ended.");
  await journal.removeFiles(row().id);
  expect(discard).toHaveBeenCalledExactlyOnceWith(root);
  expect(await files.exists(root)).toBe(false);
});

it("refuses a staging directory for anything that is not an import ID", async () => {
  const { journal } = await fixture();
  const id = randomUUID();
  for (const bad of ["", "..", "../" + id.slice(3), id.toUpperCase(), id + "/x"]) expect(() => journal.directory(bad)).toThrow("Invalid import ID.");
  await expect(journal.prepare("../outside")).rejects.toThrow("Invalid import ID.");
  expect(journal.directory(id).endsWith(id + ".files")).toBe(true);
});

it("keeps the saved record when a later write of it is cut short", async () => {
  const { files, root, account, row } = await fixture();
  const saved = row({ state: "sending" });
  let cut = false;
  const journal = new ImportJournal(
    {
      ...files,
      async writeText(path, text, protectedFile) {
        await files.writeText(path, cut ? text.slice(0, 5) : text, protectedFile);
        if (cut) throw new Error("disk full");
      },
    },
    root,
    account,
  );
  await journal.save(saved);
  cut = true;
  await expect(journal.save({ ...saved, state: "done" })).rejects.toThrow("disk full");
  cut = false;
  expect(await journal.read()).toEqual([saved]);
  expect((await readdir(root)).filter((name) => !name.endsWith(".files"))).toEqual([saved.id + ".json"]);
});
