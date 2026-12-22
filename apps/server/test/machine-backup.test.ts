import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import Database from "better-sqlite3";
import { eq } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { insertAttachment } from "../src/attachments.js";
import { loadConfig } from "../src/config.js";
import { openDb } from "../src/db/index.js";
import { machineAudit, machineBackupJobs, syncInstance, teamMembers, teams } from "../src/db/schema.js";
import { fileStore } from "../src/files.js";
import type { BackupScope, MachineBackupDataPlane } from "../src/machine/backup-destinations.js";
import { instanceBackupDataPlane, type InstanceBackupStore } from "../src/machine/instance-backup-adapter.js";
import { patchPolicy } from "../src/policy.js";
import { Client, setupAdmin } from "./helpers.js";

const M = "/api/machine/v1";
const KEYS = "/api/admin/machine-keys";
const instance = `${M}/instance/backups`;
const generation = "cbd42b5e-1d3c-47ac-9c31-a95c38003d52";
const destination = "private-fixture";
const capture = { destination, generation, operation: "capture" };
const fixtureText = "Sensitive fixture document contents";
const fixtureError = "private error /fixture/backup-file with credential and bucket metadata";
const hash = (value: string) => createHash("sha256").update(value).digest("hex");
const allActions = ["backup:run", "backup:read"];

let root: string;
let scratch: string;
let app: FastifyInstance | undefined;
let admin: Client;
let logs: string;
let unblock: (() => void) | undefined;

beforeEach(async () => {
  logs = "";
  root = await fs.mkdtemp(path.join(os.tmpdir(), "nibloft-machine-backup-test-"));
  scratch = path.join(root, "scratch");
  await fs.mkdir(scratch, { mode: 0o700 });
  scratch = await fs.realpath(scratch);
});

async function close() {
  unblock?.();
  unblock = undefined;
  if (!app) return;
  await app.close();
  app.db.$client.close();
  app = undefined;
}

afterEach(async () => {
  try {
    await close();
  } finally {
    await fs.rm(root, { force: true, recursive: true });
  }
});

async function start(machineBackups?: Parameters<typeof buildApp>[0]["machineBackups"], fresh = true) {
  const dataDir = path.join(root, "source");
  const config = loadConfig({
    APP_URL: "http://localhost:3000",
    APP_SECRET: "machine-backup-test-fixture",
    DATA_DIR: dataDir,
    DEMO_PAGE: "false",
    UPDATE_CHECK: "false",
  });
  const db = openDb(path.join(dataDir, "nibloft.db"));
  app = await buildApp({
    db,
    config,
    machineBackups,
    logger: {
      stream: new Writable({
        write(chunk, _encoding, done) {
          logs += String(chunk);
          done();
        },
      }),
    },
  });
  if (fresh) admin = await setupAdmin(app);
  return app;
}

async function issue(scope: BackupScope = { kind: "instance" }, actions = allActions) {
  const res = await admin.post(KEYS, { name: "Fixture operator", scope, actions });
  expect(res.statusCode, res.body).toBe(200);
  return res.json() as { secret: string; key: { id: string } };
}

function submit(secret: string, input: object = capture, reference: string | null = randomUUID(), url = instance) {
  return app!.inject({
    method: "POST",
    url,
    payload: input,
    headers: { authorization: `Bearer ${secret}`, ...(reference ? { "idempotency-key": reference } : {}) },
  });
}

function read(secret: string, id: string, url = instance) {
  return app!.inject({ method: "GET", url: `${url}/${id}`, headers: { authorization: `Bearer ${secret}` } });
}

function accepted(res: LightMyRequestResponse) {
  expect(res.statusCode, res.body).toBe(202);
  expect(res.headers["cache-control"]).toBe("no-store");
  expect(res.json()).toEqual({ id: expect.any(String) });
  expect(res.headers.location).toMatch(new RegExp(`/backups/${res.json().id}$`));
  return res.json().id as string;
}

async function terminal(secret: string, id: string, state: string, url = instance) {
  return vi.waitFor(
    async () => {
      const result = await read(secret, id, url);
      expect(result.statusCode, result.body).toBe(200);
      expect(result.headers["cache-control"]).toBe("no-store");
      expect(result.json().state, result.body).toBe(state);
      return result.json();
    },
    { timeout: 5000, interval: 50 },
  );
}

function assertError(res: LightMyRequestResponse, status: number, code: string) {
  expect(res.statusCode, res.body).toBe(status);
  expect(res.json().error).toBe(code);
  expect(res.headers["cache-control"]).toBe("no-store");
}

function localStore() {
  const committed = new Map<string, string>();
  const faults = { afterPublish: false };
  const publish = vi.fn<InstanceBackupStore["publish"]>(async (id, directory) => {
    expect(committed.has(id)).toBe(false);
    const copy = await fs.mkdtemp(path.join(root, "destination-"));
    await fs.cp(directory, copy, { recursive: true });
    committed.set(id, copy);
    if (faults.afterPublish) throw new Error(fixtureError);
  });
  const open = vi.fn<InstanceBackupStore["open"]>(async (id) => {
    const source = committed.get(id);
    if (!source) throw new Error(fixtureError);
    const directory = await fs.mkdtemp(path.join(scratch, "download-"));
    await fs.cp(source, directory, { recursive: true });
    return { directory, dispose: async () => fs.rm(directory, { force: true, recursive: true }) };
  });
  return { publish, open, committed, faults };
}

it("admits only strict named requests and leaves machine backups off without operator configuration", async () => {
  const source = await start();
  const { secret } = await issue();
  assertError(await submit(secret), 503, "backup_unavailable");
  assertError(await submit(secret, capture, null), 428, "idempotency_key_required");
  assertError(await submit(secret, { ...capture, credential: fixtureError }), 400, "invalid_input");
  assertError(await submit(secret, { ...capture, destination: "https://private.example.test/path" }), 400, "invalid_input");
  assertError(await submit(secret, { ...capture, operation: "restore" }), 400, "invalid_input");
  assertError(await submit(secret, capture, randomUUID(), `${instance}?endpoint=private-query-marker`), 400, "invalid_input");
  const malformed = await source.inject({
    method: "POST",
    url: instance,
    payload: JSON.stringify(fixtureError).slice(0, -1),
    headers: { authorization: `Bearer ${secret}`, "content-type": "application/json" },
  });
  assertError(malformed, 400, "invalid_input");
  assertError(await admin.post(instance, capture), 401, "machine_key_invalid");
  expect(source.db.select().from(machineBackupJobs).all()).toEqual([]);
  expect([logs, malformed.body, JSON.stringify(source.db.select().from(machineAudit).all())].join()).not.toMatch(/private-query-marker|private error/);
});

it("captures a real SQLite instance and file, reads back the artifact and verifies an isolated restore", async () => {
  const store = localStore();
  const attachmentId = randomUUID();
  let restoreDir: string | undefined;
  const drill = vi.fn(async ({ dataDir }: { dataDir: string }) => {
    restoreDir = dataDir;
    expect(path.dirname(dataDir)).toBe(scratch);
    const restored = new Database(path.join(dataDir, "nibloft.db"), { readonly: true });
    try {
      expect(restored.prepare("SELECT filename FROM attachments WHERE id = ?").pluck().get(attachmentId)).toBe("sensitive-filename.txt");
      expect(restored.prepare("SELECT rotate_on_start FROM sync_instance").pluck().get()).toBe(1);
      expect(await fs.readFile(path.join(dataDir, "uploads", attachmentId), "utf8")).toBe(fixtureText);
    } finally {
      restored.close();
    }
  });
  const source = await start((running) => [
    {
      kind: "instance",
      name: destination,
      generation,
      canAccess: () => true,
      dataPlane: instanceBackupDataPlane(running, { store, scratchRoot: scratch, drill: { check: drill } }),
    },
  ]);
  const page = await admin.createPage(await admin.personalWorkspace(), fixtureText);
  await fileStore(source.config.dataDir).putBuffer(attachmentId, Buffer.from(fixtureText), "text/plain");
  insertAttachment(source.db, {
    id: attachmentId,
    pageId: page,
    filename: "sensitive-filename.txt",
    mimeType: "text/plain",
    size: Buffer.byteLength(fixtureText),
    sha256: hash(fixtureText),
  });
  const { secret } = await issue();
  const reference = "private-reference-marker";
  const captured = accepted(await submit(secret, capture, reference));
  const evidence = await terminal(secret, captured, "succeeded");
  expect(evidence).toEqual({
    id: captured,
    operation: "capture",
    state: "succeeded",
    reason: null,
    captureId: captured,
    requestedAt: expect.any(String),
    updatedAt: expect.any(String),
    evidence: { kind: "capture_verified", verifiedAt: expect.any(String) },
  });
  expect(store.publish).toHaveBeenCalledTimes(1);
  expect(store.open).toHaveBeenCalledTimes(1);

  const verified = accepted(await submit(secret, { ...capture, operation: "verify_restore", captureId: captured }));
  const proof = await terminal(secret, verified, "succeeded");
  expect(proof).toMatchObject({ captureId: captured, evidence: { kind: "isolated_restore_verified" } });
  expect(drill).toHaveBeenCalledTimes(1);
  expect(store.open).toHaveBeenCalledTimes(2);
  expect(restoreDir).toBeDefined();
  await expect(fs.stat(restoreDir!)).rejects.toHaveProperty("code", "ENOENT");
  expect(await fs.readdir(scratch)).toEqual([]);

  const audit = source.db.select().from(machineAudit).all();
  expect(audit.filter((line) => line.event === "backup.requested")).toHaveLength(2);
  expect(audit.every((line) => line.idempotencyKey === null && line.details === null)).toBe(true);
  const external = JSON.stringify([evidence, proof, audit, logs]);
  for (const privateValue of [
    fixtureText,
    "sensitive-filename.txt",
    destination,
    generation,
    reference,
    attachmentId,
    secret,
    root,
    "manifest",
    "sha256",
    "localFiles",
    "bucketManifest",
  ]) {
    expect(external).not.toContain(privateValue);
  }

  await fs.writeFile(path.join(store.committed.get(captured)!, "local", "uploads", attachmentId), "corrupted");
  const mismatched = accepted(await submit(secret, { ...capture, operation: "verify_restore", captureId: captured }));
  expect(await terminal(secret, mismatched, "failed")).toMatchObject({ reason: "execution_failed", evidence: null });
  expect(drill).toHaveBeenCalledTimes(1);
  expect(await fs.readdir(scratch)).toEqual([]);
}, 15_000);

it("requires the exact typed scope, explicit actions, a live target grant and a configured scoped adapter", async () => {
  const backup = vi.fn<MachineBackupDataPlane<"team">["capture"]>(async ({ scope, beforePublish }) => {
    beforePublish();
    return scope;
  });
  let accountId = "";
  let teamGrant = false;
  const source = await start(
    () => [
      { kind: "team", id: "shared-id", name: destination, generation, canAccess: () => teamGrant, dataPlane: { capture: backup } },
      { kind: "account", id: "account-placeholder", name: destination, generation, canAccess: () => true },
    ],
    false,
  );
  admin = await setupAdmin(source);
  accountId = await admin.id();
  source.db
    .insert(teams)
    .values([
      { id: "shared-id", name: "Team" },
      { id: accountId, name: "Overlapping opaque ID" },
    ])
    .run();
  const teamUrl = `${M}/teams/shared-id/backups`;
  const team = await issue({ kind: "team", id: "shared-id" });
  const reader = await issue({ kind: "team", id: "shared-id" }, ["backup:read"]);
  const account = await issue({ kind: "account", id: accountId });
  const global = await issue();
  assertError(await submit(global.secret, capture, randomUUID(), teamUrl), 404, "not_found");
  assertError(await submit(team.secret, capture), 404, "not_found");
  assertError(await submit(account.secret, capture, randomUUID(), `${M}/teams/${accountId}/backups`), 404, "not_found");
  assertError(await submit(reader.secret, capture, randomUUID(), teamUrl), 403, "machine_action_not_allowed");
  assertError(await submit(team.secret, capture, randomUUID(), teamUrl), 403, "backup_not_allowed");
  assertError(await submit(team.secret, capture, randomUUID(), `${M}/teams/${accountId}/backups`), 404, "not_found");
  expect(backup).not.toHaveBeenCalled();

  teamGrant = true;
  const id = accepted(await submit(team.secret, capture, randomUUID(), teamUrl));
  expect(await terminal(reader.secret, id, "succeeded", teamUrl)).toMatchObject({ captureId: id });
  assertError(await read(global.secret, id, teamUrl), 404, "not_found");
  assertError(await submit(team.secret, { ...capture, operation: "verify_restore", captureId: id }, randomUUID(), teamUrl), 503, "backup_unavailable");
  assertError(await submit(team.secret, { ...capture, generation: randomUUID() }, randomUUID(), teamUrl), 409, "backup_destination_changed");
  expect(backup).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ scope: { kind: "team", id: "shared-id" } }));

  await close();
  await start(() => [{ kind: "account", id: accountId, name: destination, generation, canAccess: () => true }], false);
  assertError(await submit(account.secret, capture, randomUUID(), `${M}/accounts/${accountId}/backups`), 503, "backup_unavailable");
});

it("deduplicates concurrent and old submissions, preserves the receipt across rotation and holds uncertain publications", async () => {
  const store = localStore();
  store.faults.afterPublish = true;
  const source = await start((running) => [
    { kind: "instance", name: destination, generation, canAccess: () => true, dataPlane: instanceBackupDataPlane(running, { store, scratchRoot: scratch }) },
  ]);
  const { secret, key } = await issue();
  const reference = randomUUID();
  const requests = await Promise.all(
    Array.from({ length: 10 }, (_, n) => submit(secret, n % 2 ? capture : { operation: "capture", generation, destination }, reference)),
  );
  const ids = requests.map(accepted);
  expect(new Set(ids).size).toBe(1);
  expect(requests.filter((res) => res.headers["idempotent-replayed"] === "true")).toHaveLength(9);
  const [id] = ids as [string];
  const held = await terminal(secret, id, "held");
  expect(held).toMatchObject({ reason: "outcome_unknown", evidence: null, captureId: null });
  expect(store.committed.has(id)).toBe(true);
  expect(store.open).not.toHaveBeenCalled();
  expect(await fs.readdir(scratch)).toEqual([]);
  assertError(await submit(secret, { ...capture, generation: randomUUID() }, reference), 422, "idempotency_key_reused");
  source.db
    .update(machineBackupJobs)
    .set({ createdAt: new Date(0) })
    .where(eq(machineBackupJobs.id, id))
    .run();
  const rotated = (await admin.post(`${KEYS}/${key.id}/rotate`, { overlapMinutes: 0 })).json();
  assertError(await read(secret, id), 401, "machine_key_invalid");
  expect(accepted(await submit(rotated.secret, capture, reference))).toBe(id);
  expect(await terminal(rotated.secret, id, "held")).toMatchObject({ evidence: null });
  expect(store.publish).toHaveBeenCalledTimes(1);
  expect(logs).not.toContain(fixtureError);
});

it("rechecks the initiating key and account policy before effects and prevents queued work from inheriting another key", async () => {
  await start();
  const accountId = await admin.id();
  const accountUrl = `${M}/accounts/${accountId}/backups`;
  const account = await issue({ kind: "account", id: accountId });
  const origin = await issue();
  const reader = await issue({ kind: "instance" }, ["backup:read"]);
  const cookie = admin.cookie;
  await close();

  let signalStarted!: () => void;
  const started = new Promise<void>((resolve) => {
    signalStarted = resolve;
  });
  const gate = new Promise<void>((resolve) => {
    unblock = resolve;
  });
  const instanceCapture = vi.fn<MachineBackupDataPlane<"instance">["capture"]>(async ({ beforePublish }) => {
    signalStarted();
    await gate;
    beforePublish();
    return { fixture: true };
  });
  const accountCapture = vi.fn<MachineBackupDataPlane<"account">["capture"]>();
  const source = await start(
    () => [
      { kind: "instance", name: destination, generation, canAccess: () => true, dataPlane: { capture: instanceCapture } },
      { kind: "account", id: accountId, name: destination, generation, canAccess: () => true, dataPlane: { capture: accountCapture } },
    ],
    false,
  );
  admin = new Client(source);
  admin.cookie = cookie;
  const id = accepted(await submit(origin.secret));
  await started;
  const second = accepted(await submit(origin.secret));
  const personal = accepted(await submit(account.secret, capture, randomUUID(), accountUrl));
  source.db.insert(teams).values({ id: "policy-team", name: "Policy team" }).run();
  source.db.insert(teamMembers).values({ teamId: "policy-team", userId: accountId, role: "member" }).run();
  patchPolicy(source.db, { kind: "team", id: "policy-team" }, 0, { features: { personalBackups: false } });
  await admin.delete(`${KEYS}/${origin.key.id}`);
  unblock!();
  expect(await terminal(reader.secret, id, "blocked")).toMatchObject({ reason: "authority_changed" });
  expect(await terminal(reader.secret, second, "blocked")).toMatchObject({ reason: "authority_changed" });
  expect(await terminal(account.secret, personal, "blocked", accountUrl)).toMatchObject({ reason: "authority_changed" });
  expect(instanceCapture).toHaveBeenCalledTimes(1);
  assertError(await submit(account.secret, capture, randomUUID(), accountUrl), 403, "backup_not_allowed");
  expect(accountCapture).not.toHaveBeenCalled();
});

it("recovers durable jobs without rerunning interrupted work or redirecting a queued job to new configuration", async () => {
  const targetCapture = vi.fn<MachineBackupDataPlane<"instance">["capture"]>(async ({ beforePublish }) => {
    beforePublish();
    return { fixture: true };
  });
  const destinationConfig = { kind: "instance", name: destination, generation, canAccess: () => true, dataPlane: { capture: targetCapture } } as const;
  const source = await start(() => [destinationConfig]);
  const { secret } = await issue();
  const interrupted = accepted(await submit(secret));
  const changed = accepted(await submit(secret));
  const revokedSource = accepted(await submit(secret));
  await close();

  const data = openDb(path.join(source.config.dataDir, "nibloft.db"));
  try {
    data
      .update(machineBackupJobs)
      .set({ state: "running", leaseUntil: new Date(0), verification: null })
      .where(eq(machineBackupJobs.id, interrupted))
      .run();
    data.update(machineBackupJobs).set({ state: "queued", leaseUntil: null, verification: null }).where(eq(machineBackupJobs.id, changed)).run();
    data
      .update(machineBackupJobs)
      .set({ state: "queued", leaseUntil: null, incarnation: "previous-incarnation", verification: null })
      .where(eq(machineBackupJobs.id, revokedSource))
      .run();
    expect(data.select().from(syncInstance).get()?.incarnation).not.toBe("previous-incarnation");
  } finally {
    data.$client.close();
  }

  targetCapture.mockClear();
  const restarted = await start(() => [{ ...destinationConfig, generation: randomUUID() }], false);
  await restarted.ready();
  expect(await terminal(secret, interrupted, "held")).toMatchObject({ reason: "outcome_unknown" });
  expect(await terminal(secret, changed, "blocked")).toMatchObject({ reason: "destination_changed" });
  expect(await terminal(secret, revokedSource, "blocked")).toMatchObject({ reason: "source_changed" });
  expect(targetCapture).not.toHaveBeenCalled();
});
