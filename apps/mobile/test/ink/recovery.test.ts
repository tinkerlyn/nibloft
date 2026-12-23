import { mkdtemp, readFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { AccountRecovery, type RecoveryIntent } from "../../src/account/recovery/flow";
import { pendingFileInk, pendingSurfaceInk } from "../../src/ink/sync/migration";
import type { Replica } from "../../src/storage";
import { ReplicaManager } from "../../src/storage/manager";
import { pendingSyncWork } from "../../src/sync/outbox";
import { nodeFiles, nodeSql } from "../storage/node-driver";
import { testIdentity } from "../storage/storage.corpus";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function fixture(initial: RecoveryIntent | null = null) {
  const root = await mkdtemp(join(tmpdir(), "nibloft-ink-recovery-"));
  cleanup.push(() => removeTestTempDir(root));
  const files = nodeFiles(root);
  const manager = new ReplicaManager(nodeSql, files);
  manager.registerUnsentWork(pendingSurfaceInk);
  manager.registerUnsentWork(pendingFileInk);
  manager.registerUnsentWork(pendingSyncWork);
  const open = async (identity = testIdentity) => {
    const replica = await manager.open(identity);
    cleanup.push(() => replica.close());
    return replica;
  };
  const replica = await open();
  const directory = replica.accountDirectory;
  const quarantine = directory.replace("/accounts/", "/quarantine/");
  const park = async () => {
    await replica.close();
    await files.move(directory, quarantine);
  };
  let saved = initial;
  const recovery = new AccountRecovery(manager, testIdentity, {
    load: async () => saved,
    save: async (intent) => {
      saved = intent;
    },
    remove: async () => {
      saved = null;
    },
  });
  return { manager, open, replica, directory, quarantine, park, files, recovery };
}

const mutations = '[ {"op":"delete","id":"stroke","baseRev":7} ]';
const frozen = '{ "incarnation":"generation-a", "generation":2, "baseSeq":15 }';
const value = '{"kind":"ink","color":"red","anchor":{"pages":[{"page":3,"points":[0.3000, 0.4]}]}}';

async function seed(replica: Replica) {
  await replica.write(function* (tx) {
    yield* tx.run(
      { table: "surface_ink_ops" },
      `INSERT INTO surface_ink_ops VALUES
      (21,'op-b','board',?,NULL,'queued',NULL,4),
      (7,'op-a','notebook',?,?,'failed','rev_mismatch',9)`,
      ['[{"op":"addScope","scope":{"id":"sheet"}}]', mutations, frozen],
    );
    yield* tx.run(
      { table: "file_ink_commands" },
      `INSERT INTO file_ink_commands(sequence, id, page_id, annotation_id, type, value, state, error, created_at) VALUES
      (32,'cmd-c','pdf','a','delete',NULL,'failed','stale_base',4),
      (9,'cmd-b','pdf','a','change',?,'queued',NULL,4),
      (7,'cmd-a','pdf','a','create',?,'queued',NULL,4)`,
      [value, value],
    );
    yield* tx.run({ table: "surface_ink_heads" }, "INSERT INTO surface_ink_heads VALUES ('board','private manifest','private etag')");
    yield* tx.run({ table: "surface_ink_items" }, "INSERT INTO surface_ink_items VALUES ('board','id','sheet','stroke','a',2,'private drawing')");
    yield* tx.run({ table: "surface_ink_cursors" }, "INSERT INTO surface_ink_cursors VALUES ('board','sheet',1,'private cursor',2)");
    yield* tx.run({ table: "file_ink_reads" }, "INSERT INTO file_ink_reads VALUES ('pdf','private server','private cursor','private file','private hash')");
    yield* tx.run({ table: "file_ink_annotations" }, "INSERT INTO file_ink_annotations VALUES ('pdf','a',3,'private text')");
  });
}

/** The journals with the columns the export keeps (the same list salvage reads from older replicas). */
async function journals(replica: Replica) {
  return {
    surfaceInkOps: await replica.read("SELECT * FROM surface_ink_ops ORDER BY sequence"),
    fileInkCommands: await replica.read(`SELECT ${pendingFileInk.salvage[0]!.columns.join(", ")} FROM file_ink_commands ORDER BY sequence`),
  };
}

it.each([false, true])("exports exact journal rows once, before deletion and at sign-out (quarantine=%s)", async (parked) => {
  const { replica, open, recovery, park, quarantine } = await fixture();
  await seed(replica);
  const original = await journals(replica);
  const other = await open({ ...testIdentity, accountId: "other" });
  await other.write(function* (tx) {
    yield* tx.run({ table: "surface_ink_ops" }, "INSERT INTO surface_ink_ops VALUES (7,'private account','board',?,NULL,'queued',NULL,4)", [mutations]);
  });
  expect(await recovery.deletionCounts()).toMatchObject({ queued: 3, notSent: 2, otherWork: true });
  if (parked) await park();
  const image = parked ? await readFile(join(quarantine, "replica.sqlite")) : undefined;
  const share = vi.fn(async (text: string) => {
    const [count, body] = text.split("\n\n");
    expect(count).toBe("5");
    expect(text).not.toContain("private");
    expect(JSON.parse(body!)).toEqual({ version: 1, commands: [], documentUpdates: [], ...original, ...(parked && { unreadable: [] }) });
    return true;
  });
  expect(await recovery.exportBeforeDeletion(share, String)).toBe(true);
  if (!parked) expect(await replica.read("SELECT * FROM surface_ink_items")).toHaveLength(1);
  await recovery.begin("session_revoked", parked ? undefined : replica);
  expect(await recovery.finish()).toBe(false);
  expect(await recovery.export(share, String)).toBe(true);
  expect(share).toHaveBeenCalledTimes(2);
  expect(await recovery.getIntent()).toMatchObject({ phase: "choice" });
  if (image) expect(image.equals(await readFile(join(quarantine, "replica.sqlite")))).toBe(true);
  else {
    for (const table of ["surface_ink_items", "surface_ink_heads", "surface_ink_cursors", "file_ink_annotations", "file_ink_reads"])
      expect(await replica.read("SELECT * FROM " + table)).toEqual([]);
    expect(await journals(replica)).toEqual(original);
  }
  await expect(recovery.discard()).rejects.toThrow("Confirm");
  await recovery.confirmation(true);
  expect(await recovery.discard()).toBe(true);
  expect((await journals(other)).surfaceInkOps).toHaveLength(1);
});

it.each(["surface_ink_ops", "file_ink_commands"])("guards even a single failed %s row in a closed replica", async (table) => {
  const { replica, manager, recovery, open } = await fixture();
  await seed(replica);
  await replica.write(function* (tx) {
    for (const name of ["surface_ink_ops", "file_ink_commands"])
      yield* tx.run({ table: name }, `DELETE FROM ${name} WHERE state = 'queued' OR ? <> ?`, [name, table]);
  });
  const original = await journals(replica);
  await replica.close();
  await expect(manager.delete(testIdentity)).rejects.toMatchObject({ code: "pending-work" });
  await recovery.begin("sign_out");
  expect(await recovery.finish()).toBe(false);
  expect(await recovery.export(async () => false, String)).toBe(false);
  await expect(
    recovery.export(async () => {
      throw new Error("Share failed");
    }, String),
  ).rejects.toThrow("Share failed");
  expect(await recovery.export(async () => true, String)).toBe(true);
  expect(await recovery.finish()).toBe(false);
  expect(await recovery.getIntent()).toMatchObject({ phase: "choice" });
  expect(await journals(await open())).toEqual(original);
});

it.each([false, true])("marks damaged rows as unreadable, shares large readable neighbors and retains the source (quarantine=%s)", async (parked) => {
  const { replica, recovery, park } = await fixture();
  const large = JSON.stringify([{ op: "create", item: { id: "s", type: "stroke", payload: { data: "x".repeat(1024 * 1024) } } }]);
  await replica.write(function* (tx) {
    yield* tx.run(
      { table: "surface_ink_ops" },
      `INSERT INTO surface_ink_ops VALUES
      (1,'bad','board','[broken',NULL,'failed','rejected',1), (2,'big','board',?,NULL,'failed','too_large',1)`,
      [large],
    );
    yield* tx.run(
      { table: "file_ink_commands" },
      `INSERT INTO file_ink_commands(sequence, id, page_id, annotation_id, type, value, state, error, created_at) VALUES
      (1,'bad','pdf','a','change','{"kind":"private"}','queued',NULL,2), (2,'good','pdf','b','delete',NULL,'queued',NULL,2)`,
    );
  });
  const original = await journals(replica);
  if (parked) await park();
  await recovery.begin("sign_out", parked ? undefined : replica);
  expect(await recovery.finish()).toBe(false);
  const share = vi.fn(async (text: string) => {
    const [count, body] = text.split("\n\n");
    expect(count).toBe("2");
    expect(text).not.toContain("private");
    expect(JSON.parse(body!)).toMatchObject({
      surfaceInkOps: [original.surfaceInkOps[1]],
      fileInkCommands: [original.fileInkCommands[1]],
      unreadable: ["surface_ink_ops", "file_ink_commands"],
    });
    return true;
  });
  expect(await recovery.export(share, String)).toBe(false);
  expect(share).toHaveBeenCalledOnce();
  expect(await recovery.getIntent()).toMatchObject({ phase: "choice" });
  if (!parked) expect(await journals(replica)).toEqual(original);
});

it("scrubs confirmed ink from an older deferred choice without changing authored work", async () => {
  const { replica, recovery } = await fixture({ reason: "sign_out", phase: "choice", scrubbed: true, personalScrubbed: true, deferred: true });
  await seed(replica);
  const original = await journals(replica);
  expect(await recovery.finish()).toBe(false);
  expect(await replica.read("SELECT * FROM surface_ink_items")).toEqual([]);
  expect(await replica.read("SELECT * FROM file_ink_annotations")).toEqual([]);
  expect(await recovery.getIntent()).toMatchObject({ deferred: true, inkScrubbed: true });
  expect(await journals(replica)).toEqual(original);
});

it("reports an incomplete quarantine scan even when every returned row is readable", async () => {
  const { replica, manager, recovery, park } = await fixture();
  await seed(replica);
  await park();
  const recovered = await manager.salvageQuarantined(testIdentity);
  const surface = recovered.featureWork.Surface!.surface_ink_ops!;
  surface.rows.pop();
  Object.assign(surface, { recovered: 1, exact: false, unreadable: 1 });
  vi.spyOn(manager, "salvageQuarantined").mockResolvedValue(recovered);
  const share = vi.fn(async (text: string) => {
    const [count, body] = text.split("\n\n");
    expect(count).toBe("4");
    expect(JSON.parse(body!)).toMatchObject({ surfaceInkOps: [{ sequence: 7 }], unreadable: ["surface_ink_ops"] });
    return true;
  });
  expect(await recovery.exportBeforeDeletion(share, String)).toBe(false);
  expect(share).toHaveBeenCalledOnce();
});

it("never purges a parked journal after sharing only a coexisting active replica", async () => {
  const { replica, manager, recovery, park, files, directory, open } = await fixture();
  await seed(replica);
  const original = await journals(replica);
  await park();
  await files.mkdir(directory, false);
  const active = await open();
  await recovery.begin("sign_out", active);
  expect(await recovery.finish()).toBe(false);
  const share = vi.fn(async (text: string) => {
    expect(JSON.parse(text.split("\n\n")[1]!)).toMatchObject({ unreadable: ["quarantine"] });
    return true;
  });
  expect(await recovery.export(share, String)).toBe(false);
  expect(share).toHaveBeenCalledOnce();
  expect(await recovery.getIntent()).toMatchObject({ phase: "choice" });
  await active.close();
  const recovered = await manager.salvageQuarantined(testIdentity);
  expect(recovered.featureWork.Surface?.surface_ink_ops?.rows).toEqual(original.surfaceInkOps);
  expect(recovered.featureWork.Annotations?.file_ink_commands?.rows).toEqual(original.fileInkCommands);
});

it("keeps the journals locked through expiry and honors the existing confirmed account deletion path", async () => {
  const { replica, recovery, files, directory } = await fixture();
  await seed(replica);
  const original = await journals(replica);
  await recovery.begin("session_expired", replica);
  expect(await recovery.finish()).toBe(false);
  const share = vi.fn(async () => true);
  expect(await recovery.export(share, String)).toBe(false);
  expect(share).not.toHaveBeenCalled();
  expect(await replica.read("SELECT * FROM file_ink_annotations")).toHaveLength(1);
  expect(await journals(replica)).toEqual(original);
  await recovery.begin("account_deleted");
  expect(await recovery.finish()).toBe(true);
  expect(await files.exists(directory)).toBe(false);
});
