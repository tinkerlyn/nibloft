import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { Writable } from "node:stream";
import { buffer } from "node:stream/consumers";
import Database from "better-sqlite3";
import { eq } from "drizzle-orm";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import yauzl from "yauzl";
import type { Db } from "../src/db/index.js";
import { attachments, machineAudit, machineBackupJobs, pages, teams, users, workspaceMembers, workspaceOwnership, workspaces } from "../src/db/schema.js";
import { backupDestinationBindings, type BackupDestinationBinding, type ScopedBackupDrillInput } from "../src/machine/backup-destination-binding.js";
import { s3BackupDestinationStore, type BackupDestinationS3Settings } from "../src/machine/backup-destination-s3.js";
import type { BackupDestinationWebDavTransport } from "../src/machine/backup-destination-webdav-transport.js";
import { webDavBackupDestinationStore, type BackupDestinationWebDavSettings } from "../src/machine/backup-destination-webdav.js";
import type { BackupOperation, BackupScope } from "../src/machine/backup-destinations.js";
import { issueMachineKey, revokeMachineKey, rotateMachineKey } from "../src/machine/keys.js";
import { accountSpace } from "../src/own-space.js";
import { initJsonBody } from "../src/page-types.js";
import { fakeBackupDestinationS3 } from "./backup-destination-double.js";
import { fakeBackupDestinationWebDav } from "./backup-destination-webdav-double.js";
import { DiskInstance } from "./disk-instance.js";

const owner = "fixture-account";
const team = "fixture-team";
const generation = randomUUID();
const targetName = "private-target-name";
const fixtureBody = "Fixture portable body";
const fixtureAsset = "Fixture portable attachment";
const foreignBody = "SENTINEL excluded content";
const privateUser = "SENTINEL account credential";
const ATTEMPT = { destination: targetName, generation, operation: "capture" };
let server: DiskInstance;
let root: string;
let dataDir: string;
let scratchRoot: string;
let db: Db;
let logs: string;
/** The jobs of the running server, each with a promise kept once the runner has written its final state. */
let jobs: Map<string, { finished: Promise<void>; finish: () => void }>;

beforeEach(async () => {
  logs = "";
  server = await DiskInstance.prepare("nibloft-destination-test-");
  ({ root, dataDir } = server);
  scratchRoot = path.join(root, "scratch");
  await fs.mkdir(scratchRoot, { mode: 0o700 });
  await fs.mkdir(path.join(dataDir, "uploads"), { recursive: true });
});

afterEach(() => server?.dispose());

const digest = (text: string) => createHash("sha256").update(text).digest("hex");

async function start(targets: BackupDestinationBinding[], transport?: typeof fetch, seed = true, webDavTransport?: BackupDestinationWebDavTransport) {
  const app = await server.start({
    machineBackups: backupDestinationBindings(targets, { transport, webDavTransport }),
    logger: {
      stream: new Writable({
        write(chunk, _encoding, done) {
          logs += String(chunk);
          done();
        },
      }),
    },
  });
  db = app.db;
  // The runner starts with the app's first request, so no job can finish before this.
  watchJobs();
  if (seed) {
    db.insert(users).values({ id: owner, email: "fixture@example.test", name: "Fixture", passwordHash: privateUser, role: "admin" }).run();
    db.insert(teams).values({ id: team, name: "Fixture team" }).run();
  }
  return app;
}

function job(id: string) {
  let entry = jobs.get(id);
  if (!entry) {
    let finish!: () => void;
    const finished = new Promise<void>((resolve) => {
      finish = resolve;
    });
    jobs.set(id, (entry = { finished, finish }));
  }
  return entry;
}

/** The database itself says when a job is over. A temporary trigger belongs to this connection: it is never in the file or a backup. */
function watchJobs() {
  jobs = new Map();
  db.$client.function("fixture_job_finished", (id) => {
    job(String(id)).finish();
    return null;
  });
  db.$client.exec(`
    CREATE TEMP TRIGGER fixture_job_finished AFTER UPDATE OF state ON main.machine_backup_jobs
    WHEN NEW.state NOT IN ('queued', 'running') BEGIN SELECT fixture_job_finished(NEW.id); END
  `);
}

async function seedContent(scope: "account" | "team", text: string, asset?: string, teamId = team) {
  const workspaceId = scope === "account" ? accountSpace(db, owner) : randomUUID();
  if (scope === "team") {
    db.insert(workspaces).values({ id: workspaceId, name: "Fixture team space", kind: "shared", createdBy: owner }).run();
    db.insert(workspaceMembers).values({ workspaceId, userId: owner, role: "owner" }).run();
    db.insert(workspaceOwnership).values({ workspaceId, teamId }).run();
  }
  const id = randomUUID();
  const file = randomUUID();
  const content = [{ type: "paragraph", content: [{ type: "text", text }] }];
  if (asset) {
    await fs.writeFile(path.join(dataDir, "uploads", file), asset);
    content.push({ type: "paragraph", content: [{ type: "text", text: "See file" }] });
  }
  const page = db
    .insert(pages)
    .values({
      id,
      title: text,
      workspaceId,
      createdBy: owner,
      contentJson: {
        type: "doc",
        content: [...content, ...(asset ? [{ type: "fileAttachment", attrs: { url: `/api/attachments/${file}`, name: "fixture.txt" } }] : [])],
      },
    })
    .returning()
    .get();
  initJsonBody(db, page);
  if (asset) {
    db.insert(attachments)
      .values({ id: file, pageId: id, filename: "fixture.txt", mimeType: "text/plain", size: Buffer.byteLength(asset), sha256: digest(asset) })
      .run();
  }
  return { id, file };
}

function issue(scope: BackupScope, actions: ("backup:run" | "backup:read")[] = ["backup:run", "backup:read"]) {
  return issueMachineKey(db, owner, { name: "Fixture key", scope, actions });
}

function collection(scope: BackupScope) {
  const resource = scope.kind === "instance" ? "instance" : `${scope.kind}s/${scope.id}`;
  return `/api/machine/v1/${resource}/backups`;
}

function submit(scope: BackupScope, secret: string, payload: object = ATTEMPT, reference: string = randomUUID()) {
  return server.app!.inject({ method: "POST", url: collection(scope), headers: { authorization: `Bearer ${secret}`, "idempotency-key": reference }, payload });
}

async function enqueue(scope: BackupScope, secret: string, payload?: object, reference?: string) {
  const response = await submit(scope, secret, payload, reference);
  expect(response.statusCode, response.body).toBe(202);
  return response.json().id as string;
}

/** Waits for the job to be over, however long the disk takes, then reads it as an operator does. */
async function terminal(scope: BackupScope, secret: string, id: string, state: string) {
  await job(id).finished;
  const response = await server.app!.inject({ method: "GET", url: `${collection(scope)}/${id}`, headers: { authorization: `Bearer ${secret}` } });
  expect(response.statusCode, response.body).toBe(200);
  expect(response.json().state, response.body).toBe(state);
  return response.json();
}

async function portableContents(directory: string) {
  const manifest = await fs.readFile(path.join(directory, "manifest.json"), "utf8");
  const values = [manifest];
  for (const name of (await fs.readdir(directory)).filter((file) => file.endsWith(".zip"))) {
    const zip = await yauzl.openPromise(path.join(directory, name), { lazyEntries: true });
    for await (const entry of zip.eachEntry()) {
      if (!entry.fileName.endsWith("/")) values.push((await buffer(await zip.openReadStreamPromise(entry))).toString());
    }
  }
  return values.join("\n");
}

it("runs real exact-scope captures through buildApp and supplies trusted private readback to a scoped drill", async () => {
  const s3 = fakeBackupDestinationS3();
  const accountTarget = s3.target("fixture-personal", generation);
  const teamTarget = s3.target("fixture-team", generation);
  const accountScope = { kind: "account", id: owner } as const;
  const teamScope = { kind: "team", id: team } as const;
  const grants = new Map<string, BackupOperation[]>();
  let accountDirectory: string | undefined;
  const accountDrill = vi.fn(async ({ scope, directory, verification, assertAuthorized }: ScopedBackupDrillInput) => {
    assertAuthorized();
    expect(scope).toEqual(accountScope);
    expect(verification.archiveCount).toBeGreaterThan(0);
    const contents = await portableContents(directory);
    expect(contents).toContain(fixtureBody);
    expect(contents).toContain(fixtureAsset);
    expect(contents).not.toContain(foreignBody);
    expect(contents).not.toContain(privateUser);
    accountDirectory = directory;
  });
  await start(
    [
      {
        ...accountScope,
        name: targetName,
        generation,
        scratchRoot,
        s3: accountTarget.settings,
        canAccess: (_db, access) => grants.get(access.keyId)?.includes(access.operation) === true,
        drill: accountDrill,
      },
      {
        ...teamScope,
        name: targetName,
        generation,
        scratchRoot,
        s3: teamTarget.settings,
        canAccess: (_db, access) => grants.get(access.keyId)?.includes(access.operation) === true,
      },
    ],
    s3.transport,
  );
  await seedContent("account", fixtureBody, fixtureAsset);
  await seedContent("team", foreignBody);
  const account = issue(accountScope);
  const teamKey = issue(teamScope);
  expect((await submit(accountScope, account.secret)).statusCode).toBe(403);
  expect((await submit(teamScope, account.secret)).statusCode).toBe(404);
  expect(s3.events).toEqual([]);
  grants.set(account.row.id, ["capture"]);
  grants.set(teamKey.row.id, ["capture", "verify_restore"]);
  const [accountId, teamId] = await Promise.all([enqueue(accountScope, account.secret), enqueue(teamScope, teamKey.secret)]);
  const accountStatus = await terminal(accountScope, account.secret, accountId, "succeeded");
  const teamStatus = await terminal(teamScope, teamKey.secret, teamId, "succeeded");
  expect([...s3.objects.keys()].sort()).toEqual([accountTarget.root + `captures/${accountId}.zip`, teamTarget.root + `captures/${teamId}.zip`].sort());

  const teamCopy = await s3BackupDestinationStore({ settings: teamTarget.settings, generation, scratchRoot, dataDir, transport: s3.transport }).open(
    teamId,
    () => {},
  );
  try {
    const contents = await portableContents(teamCopy.directory);
    expect(contents).toContain(foreignBody);
    expect(contents).not.toContain(fixtureBody);
    expect(contents).not.toContain(fixtureAsset);
  } finally {
    await teamCopy.dispose();
  }

  const accountRestore = { ...ATTEMPT, operation: "verify_restore", captureId: accountId };
  expect((await submit(accountScope, account.secret, accountRestore)).statusCode).toBe(403);
  grants.set(account.row.id, ["capture", "verify_restore"]);
  expect((await submit(accountScope, account.secret, { ...accountRestore, captureId: teamId })).statusCode).toBe(404);
  expect((await submit(teamScope, teamKey.secret, { ...accountRestore, captureId: teamId })).statusCode).toBe(503);
  const drillId = await enqueue(accountScope, account.secret, accountRestore);
  const drillStatus = await terminal(accountScope, account.secret, drillId, "succeeded");
  expect(drillStatus.evidence.kind).toBe("isolated_restore_verified");
  expect(accountDrill).toHaveBeenCalledTimes(1);
  await expect(fs.stat(accountDirectory!)).rejects.toHaveProperty("code", "ENOENT");

  const verification = db.select().from(machineBackupJobs).where(eq(machineBackupJobs.id, accountId)).get()!.verification;
  expect(verification).toMatchObject({ manifestSha256: expect.stringMatching(/^[0-9a-f]{64}$/) });
  const external = JSON.stringify([accountStatus, teamStatus, drillStatus, db.select().from(machineAudit).all(), logs]);
  for (const privateValue of [
    fixtureBody,
    fixtureAsset,
    foreignBody,
    privateUser,
    account.secret,
    accountTarget.settings.endpoint,
    accountTarget.settings.accessKeyId,
    accountTarget.settings.secretAccessKey,
    targetName,
    generation,
    scratchRoot,
    "manifestSha256",
  ]) {
    expect(external).not.toContain(privateValue);
  }
  expect(await fs.readdir(scratchRoot)).toEqual([]);
}, 15_000);

describe("a captured instance and file", () => {
  const scope = { kind: "instance" } as const;
  let s3: ReturnType<typeof fakeBackupDestinationS3>;
  let target: ReturnType<typeof s3.target>;
  let fixture: Awaited<ReturnType<typeof seedContent>>;
  let secret: string;
  let id: string;
  let restored: string | undefined;

  beforeEach(async () => {
    s3 = fakeBackupDestinationS3();
    target = s3.target("fixture-instance", generation);
    restored = undefined;
    await start(
      [
        {
          ...scope,
          name: targetName,
          generation,
          scratchRoot,
          s3: target.settings,
          canAccess: () => true,
          drill: {
            async check({ dataDir, files }) {
              restored = dataDir;
              expect(dataDir).not.toBe(server.dataDir);
              expect(files).toBeNull();
              const snapshot = new Database(path.join(dataDir, "nibloft.db"), { readonly: true, fileMustExist: true });
              try {
                expect(snapshot.prepare("SELECT title FROM pages WHERE id = ?").pluck().get(fixture.id)).toBe(fixtureBody);
                expect(await fs.readFile(path.join(dataDir, "uploads", fixture.file), "utf8")).toBe(fixtureAsset);
              } finally {
                snapshot.close();
              }
            },
          },
        },
      ],
      s3.transport,
    );
    fixture = await seedContent("account", fixtureBody, fixtureAsset);
    ({ secret } = issue(scope));
  });

  beforeEach(async () => {
    id = await enqueue(scope, secret);
    await job(id).finished;
  });

  it("verifies and reopens an instance copy using the existing disposable restore helper", async () => {
    await terminal(scope, secret, id, "succeeded");
    const verify = { ...ATTEMPT, operation: "verify_restore", captureId: id };
    const drillId = await enqueue(scope, secret, verify);
    await terminal(scope, secret, drillId, "succeeded");
    await expect(fs.stat(restored!)).rejects.toHaveProperty("code", "ENOENT");
    const key = target.root + `captures/${id}.zip`;
    expect(s3.events.filter((event) => event.method === "GET" && event.key === `captures/${id}.zip`)).toHaveLength(2);
    s3.objects.set(key, Buffer.from("Tampered fixture"));
    await terminal(scope, secret, await enqueue(scope, secret, verify), "failed");
    expect(s3.objects.get(key)?.toString()).toBe("Tampered fixture");
    expect(await fs.readdir(scratchRoot)).toEqual([]);
  }, 15_000);
});

it("rechecks revocation and rotates grants, credentials and generations without inheriting queued authority or old copies", async () => {
  const s3 = fakeBackupDestinationS3();
  const target = s3.target("fixture-old", generation);
  const scope = { kind: "account", id: owner } as const;
  const ids = new Set<string>();
  const binding: BackupDestinationBinding = {
    ...scope,
    name: targetName,
    generation,
    scratchRoot,
    s3: target.settings,
    canAccess: (_db, access) => ids.has(access.keyId),
    async drill() {},
  };
  await start([binding], s3.transport);
  await seedContent("account", fixtureBody);
  const already = issue(scope);
  const revoked = issue(scope);
  const reader = issue(scope, ["backup:read"]);
  ids.add(already.row.id).add(revoked.row.id);
  const prior = await enqueue(scope, already.secret);
  await terminal(scope, reader.secret, prior, "succeeded");
  s3.fault.at = async (method, key) => {
    if (method === "GET" && key.startsWith("staging/")) revokeMachineKey(db, revoked.row.id, owner);
  };
  const blocked = await enqueue(scope, revoked.secret);
  expect(await terminal(scope, reader.secret, blocked, "blocked")).toMatchObject({ reason: "authority_changed" });
  expect(s3.objects.has(target.root + `captures/${blocked}.zip`)).toBe(false);
  s3.fault.at = undefined;
  const rotated = rotateMachineKey(db, owner, already.row.id, { overlapMinutes: 0 })!;
  expect((await submit(scope, rotated.secret)).statusCode).toBe(403);
  ids.add(rotated.row.id);

  await server.stop();
  const next = randomUUID();
  const replacement = s3.target("fixture-old", next, "fixture-rotated");
  await start([{ ...binding, generation: next, s3: replacement.settings }], s3.transport, false);
  expect((await submit(scope, rotated.secret)).statusCode).toBe(409);
  expect((await submit(scope, rotated.secret, { ...ATTEMPT, generation: next, operation: "verify_restore", captureId: prior })).statusCode).toBe(404);
  const newCapture = await enqueue(scope, rotated.secret, { ...ATTEMPT, generation: next });
  await terminal(scope, reader.secret, newCapture, "succeeded");
  expect([...s3.objects.keys()].sort()).toEqual([target.root + `captures/${prior}.zip`, replacement.root + `captures/${newCapture}.zip`].sort());
  expect(await fs.readdir(scratchRoot)).toEqual([]);
}, 15_000);

it("fails before publication on staged failures and holds final failures without retries or deletions", async () => {
  const s3 = fakeBackupDestinationS3();
  const target = s3.target("fixture-faults", generation);
  const scope = { kind: "account", id: owner } as const;
  await start([{ ...scope, name: targetName, generation, scratchRoot, s3: target.settings, canAccess: () => true }], s3.transport);
  await seedContent("account", fixtureBody);
  const { secret } = issue(scope);
  for (const fault of ["no_checksum", "redirect", "lost", "corrupt"] as const) {
    s3.fault.at = async (method, key) => {
      if (key.startsWith("staging/") && method === (fault === "corrupt" ? "GET" : "PUT")) return fault;
    };
    const id = await enqueue(scope, secret);
    expect(await terminal(scope, secret, id, "failed")).toMatchObject({ reason: "execution_failed" });
    expect(s3.objects.size).toBe(0);
    expect(s3.events.some((event) => event.key === `captures/${id}.zip`)).toBe(false);
    expect(await fs.readdir(scratchRoot)).toEqual([]);
  }

  for (const fault of ["lost", "corrupt"] as const) {
    s3.fault.at = async (method, key) => {
      if (key.startsWith("captures/") && method === (fault === "corrupt" ? "GET" : "PUT")) return fault;
    };
    const reference = randomUUID();
    const id = await enqueue(scope, secret, ATTEMPT, reference);
    expect(await terminal(scope, secret, id, "held")).toMatchObject({ captureId: null, reason: "outcome_unknown", evidence: null });
    expect(await enqueue(scope, secret, ATTEMPT, reference)).toBe(id);
    expect(s3.objects.has(target.root + `captures/${id}.zip`)).toBe(true);
    expect(s3.events.filter((event) => event.method === "PUT" && event.key === `captures/${id}.zip`)).toHaveLength(1);
    expect(await fs.readdir(scratchRoot)).toEqual([]);
  }
  expect(logs).not.toContain("private transport detail");
}, 15_000);

it("isolates concurrent stage leases, rejects collisions and refuses unsafe archive and scratch paths", async () => {
  const s3 = fakeBackupDestinationS3();
  const target = s3.target("fixture-concurrent", generation);
  const opts = { settings: target.settings, generation, scratchRoot, dataDir, transport: s3.transport };
  const store = s3BackupDestinationStore(opts);
  const first = path.join(scratchRoot, "first");
  const second = path.join(scratchRoot, "second");
  await fs.mkdir(first, { mode: 0o700 });
  await fs.mkdir(second, { mode: 0o700 });
  await fs.writeFile(path.join(first, "safe.file"), "first");
  await fs.writeFile(path.join(second, "safe.file"), "second");
  const id = randomUUID();
  const key = target.root + `captures/${id}.zip`;
  const allow = () => {};
  const leases = await Promise.all([store.openStage(id, allow), store.openStage(id, allow)]);
  try {
    const [stageOne, stageTwo] = await Promise.all([leases[0].transfer(first), leases[1].transfer(second)]);
    expect(await fs.readFile(path.join(stageOne, "safe.file"), "utf8")).toBe("first");
    expect(await fs.readFile(path.join(stageTwo, "safe.file"), "utf8")).toBe("second");
    const results = await Promise.allSettled(leases.map((lease) => lease.publish()));
    expect(results.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"]);
    const stages = s3.events.filter(({ key, method }) => key.startsWith("staging/") && method === "PUT").map(({ key }) => key);
    expect(new Set(stages).size).toBe(2);
  } finally {
    await Promise.all(leases.map((lease) => lease.dispose()));
  }
  expect([...s3.objects.keys()]).toEqual([key]);
  const published = s3.objects.get(key)!;

  const badZip = Buffer.from(published);
  const name = Buffer.from("safe.file");
  for (let offset = badZip.indexOf(name); offset >= 0; offset = badZip.indexOf(name, offset + name.length)) badZip.write("../escape", offset);
  s3.objects.set(key, badZip);
  await expect(store.open(id, allow)).rejects.toThrow("Backup destination storage operation failed");
  await expect(fs.stat(path.join(root, "escape"))).rejects.toHaveProperty("code", "ENOENT");

  let occupied = "";
  s3.fault.at = async (method, key) => {
    if (method === "PUT" && key.startsWith("staging/")) {
      occupied = target.root + key;
      s3.objects.set(occupied, Buffer.from("another staging owner"));
    }
  };
  const collision = await store.openStage(randomUUID(), allow);
  try {
    await expect(collision.transfer(first)).rejects.toThrow("Backup destination storage operation failed");
  } finally {
    await collision.dispose();
    s3.fault.at = undefined;
  }
  expect(s3.objects.get(occupied)?.toString()).toBe("another staging owner");

  await expect(store.open("../captures", allow)).rejects.toThrow("Backup destination storage operation failed");
  const world = path.join(root, "world");
  await fs.mkdir(world, { mode: 0o755 });
  if (process.platform !== "win32") await fs.chmod(world, 0o755);
  const alias = path.join(root, "alias");
  await fs.symlink(dataDir, alias, "dir");
  for (const dir of [alias, ...(process.platform !== "win32" ? [world] : [])]) {
    const invalid = s3BackupDestinationStore({ ...opts, scratchRoot: dir });
    await expect(invalid.openStage(randomUUID(), allow)).rejects.toThrow("scratch must be private");
  }
  expect(() => s3BackupDestinationStore({ ...opts, settings: { ...target.settings, prefix: "private/../escape/" } })).toThrow("Invalid S3");
  expect(() => s3BackupDestinationStore({ ...opts, settings: { ...target.settings, endpoint: "https://private.example.test/other" } })).toThrow("Invalid S3");
  const limited = s3BackupDestinationStore({ ...opts, settings: { ...target.settings, maxArtifactBytes: 10 } });
  const shortLease = await limited.openStage(randomUUID(), allow);
  try {
    const before = s3.events.length;
    await expect(shortLease.transfer(first)).rejects.toThrow("Backup destination storage operation failed");
    expect(s3.events).toHaveLength(before);
  } finally {
    await shortLease.dispose();
  }
  expect((await fs.readdir(scratchRoot)).sort()).toEqual(["first", "second"]);
});

it("refuses overlapping namespaces, shared credentials and the live attachment bucket at configuration time", async () => {
  const s3 = fakeBackupDestinationS3();
  const base = { name: targetName, generation, scratchRoot, canAccess: () => true };
  const first = s3.target("fixture-first", generation).settings;
  const second = s3.target("fixture-second", generation).settings;
  const running = await start([], s3.transport);
  const pair = (settings: BackupDestinationS3Settings) =>
    backupDestinationBindings(
      [
        { ...base, kind: "instance", s3: first },
        { ...base, kind: "account", id: owner, s3: settings },
      ],
      { transport: s3.transport },
    )(running);
  expect(() => pair({ ...second, prefix: first.prefix + "nested/" })).toThrow("separate storage namespaces and credentials");
  expect(() => pair({ ...second, secretAccessKey: first.secretAccessKey })).toThrow("separate storage namespaces and credentials");
  const original = running.config.files;
  try {
    running.config.files = { ...first, prefix: "live/", redirect: false };
    expect(() => pair(second)).toThrow("separate storage namespaces and credentials");
  } finally {
    running.config.files = original;
  }
  expect(s3.events).toEqual([]);
});

it("captures only the authorized WebDAV team's real pages and originals, and reopens trusted evidence for an isolated drill", async () => {
  const dav = fakeBackupDestinationWebDav();
  const target = dav.target("team-copy", generation);
  const other = dav.target("other-team-copy", generation);
  const teamScope = { kind: "team", id: team } as const;
  const otherScope = { kind: "team", id: "fixture-other-team" } as const;
  const accountScope = { kind: "account", id: owner } as const;
  const grants = new Set<string>();
  const canAccess = (_db: unknown, access: { keyId: string }) => grants.has(access.keyId);
  let directory: string | undefined;
  const drill = vi.fn(async (input: ScopedBackupDrillInput) => {
    input.assertAuthorized();
    expect(input.scope).toEqual(teamScope);
    const contents = await portableContents(input.directory);
    expect(contents).toContain(fixtureBody);
    expect(contents).toContain(fixtureAsset);
    expect(contents).not.toContain(foreignBody);
    expect(contents).not.toContain("Excluded account workspace");
    expect(contents).not.toContain(privateUser);
    directory = input.directory;
  });
  const base = { name: targetName, generation, scratchRoot, canAccess };
  await start(
    [
      { ...base, ...teamScope, webdav: target.settings, drill },
      { ...base, ...otherScope, webdav: other.settings },
    ],
    undefined,
    true,
    dav.transport,
  );
  db.insert(teams).values({ id: otherScope.id, name: "Other fixture team" }).run();
  await seedContent("team", fixtureBody, fixtureAsset);
  await seedContent("team", foreignBody, undefined, otherScope.id);
  await seedContent("account", "Excluded account workspace");
  const member = issue(teamScope);
  const otherKey = issue(otherScope);
  const personal = issue(accountScope);
  const instance = issue({ kind: "instance" });
  expect((await submit(teamScope, member.secret)).statusCode).toBe(403);
  expect((await submit(teamScope, otherKey.secret)).statusCode).toBe(404);
  expect((await submit(accountScope, personal.secret)).statusCode).toBe(404);
  expect((await submit({ kind: "instance" }, instance.secret)).statusCode).toBe(404);
  expect(dav.events).toEqual([]);
  grants.add(member.row.id).add(otherKey.row.id);
  expect((await submit(teamScope, member.secret, { ...ATTEMPT, endpoint: "https://foreign.example.test" })).statusCode).toBe(400);

  const [id, otherId] = await Promise.all([enqueue(teamScope, member.secret), enqueue(otherScope, otherKey.secret)]);
  const captured = await terminal(teamScope, member.secret, id, "succeeded");
  await terminal(otherScope, otherKey.secret, otherId, "succeeded");
  const object = target.root + `captures/${id}.zip`;
  expect([...dav.objects.keys()].sort()).toEqual([object, other.root + `captures/${otherId}.zip`].sort());
  const verify = { ...ATTEMPT, operation: "verify_restore", captureId: id };
  expect((await submit(teamScope, member.secret, { ...verify, captureId: otherId })).statusCode).toBe(404);
  const drilled = await terminal(teamScope, member.secret, await enqueue(teamScope, member.secret, verify), "succeeded");
  expect(drilled.evidence.kind).toBe("isolated_restore_verified");
  expect(drill).toHaveBeenCalledTimes(1);
  await expect(fs.stat(directory!)).rejects.toHaveProperty("code", "ENOENT");

  // Change a member without making the outer ZIP unreadable. The trusted job evidence must reject it.
  const tampered = Buffer.from(dav.objects.get(object)!);
  const marker = Buffer.from("nibloft-scoped-backup");
  const offset = tampered.indexOf(marker);
  expect(offset).toBeGreaterThan(0);
  tampered[offset] ^= 1;
  dav.objects.set(object, tampered);
  await terminal(teamScope, member.secret, await enqueue(teamScope, member.secret, verify), "failed");
  expect(drill).toHaveBeenCalledTimes(1);
  expect(dav.objects.get(object)).toBe(tampered);
  expect(await fs.readdir(scratchRoot)).toEqual([]);
  const publicOutput = JSON.stringify([captured, drilled, db.select().from(machineAudit).all(), logs]);
  for (const value of [
    target.settings.endpoint,
    target.settings.address,
    target.settings.certificateSha256,
    target.settings.username,
    target.settings.password,
    Buffer.from(`${target.settings.username}:${target.settings.password}`).toString("base64"),
    fixtureBody,
    fixtureAsset,
    targetName,
    generation,
    scratchRoot,
    "manifestSha256",
  ]) {
    expect(publicOutput).not.toContain(value);
  }
}, 20_000);

it("fails closed on WebDAV staging faults and holds uncertain publication without deleting or retrying it", async () => {
  const dav = fakeBackupDestinationWebDav();
  const target = dav.target("faults", generation);
  const scope = { kind: "team", id: team } as const;
  await start([{ ...scope, name: targetName, generation, scratchRoot, webdav: target.settings, canAccess: () => true }], undefined, true, dav.transport);
  await seedContent("team", fixtureBody);
  const { secret } = issue(scope);
  const stagingFaults = [
    ["PUT", "no_etag", true],
    ["PUT", "weak_etag", true],
    ["PUT", "wrong_location", true],
    ["PUT", "multistatus", true],
    ["PUT", "lost", true],
    ["PUT", "redirect", false],
    ["PUT", "denied", false],
    ["GET", "denied", false],
    ["GET", "corrupt", false],
    ["GET", "truncated", false],
    ["GET", "cancelled", false],
    ["GET", "wrong_etag", false],
  ] as const;
  for (const [at, fault, abandoned] of stagingFaults) {
    dav.fault.at = (method, key) => {
      if (key.startsWith("staging/") && method === at) return fault;
    };
    const id = await enqueue(scope, secret);
    expect(await terminal(scope, secret, id, "failed")).toMatchObject({ reason: "execution_failed" });
    expect(dav.events.some((event) => event.key === `captures/${id}.zip`)).toBe(false);
    expect([...dav.objects.keys()].some((key) => key.startsWith(`${target.root}staging/${id}-`))).toBe(abandoned);
    if (abandoned) expect(dav.events.some(({ method, key }) => method === "DELETE" && key.startsWith(`staging/${id}-`))).toBe(false);
    expect(await fs.readdir(scratchRoot)).toEqual([]);
  }

  for (const [at, fault, created] of [
    ["PUT", "lost", true],
    ["PUT", "no_etag", true],
    ["PUT", "denied", false],
    ["GET", "corrupt", true],
  ] as const) {
    dav.fault.at = (method, key) => {
      if (key.startsWith("captures/") && method === at) return fault;
    };
    const reference = randomUUID();
    const id = await enqueue(scope, secret, ATTEMPT, reference);
    expect(await terminal(scope, secret, id, "held")).toMatchObject({ captureId: null, reason: "outcome_unknown", evidence: null });
    expect(await enqueue(scope, secret, ATTEMPT, reference)).toBe(id);
    expect(dav.objects.has(target.root + `captures/${id}.zip`)).toBe(created);
    expect(dav.events.filter((event) => event.method === "PUT" && event.key === `captures/${id}.zip`)).toHaveLength(1);
    expect(await fs.readdir(scratchRoot)).toEqual([]);
  }
  expect(logs).not.toContain("private fixture response details");
  expect(logs).not.toContain("private fixture request cancelled");
  expect(logs).not.toContain("private-redirect");
}, 20_000);

it("blocks WebDAV capture and drill on authorization changes and prevents further destination effects", async () => {
  const dav = fakeBackupDestinationWebDav();
  const target = dav.target("revocation", generation);
  const scope = { kind: "team", id: team } as const;
  const grants = new Set<string>();
  const drill = vi.fn(async () => {});
  await start(
    [
      {
        ...scope,
        name: targetName,
        generation,
        scratchRoot,
        webdav: target.settings,
        drill,
        canAccess: (_db, access) => grants.has(access.keyId),
      },
    ],
    undefined,
    true,
    dav.transport,
  );
  await seedContent("team", fixtureBody);
  const captureKey = issue(scope);
  const revokedKey = issue(scope);
  const restoreKey = issue(scope);
  const reader = issue(scope, ["backup:read"]);
  grants.add(captureKey.row.id).add(revokedKey.row.id).add(restoreKey.row.id);
  const id = await enqueue(scope, captureKey.secret);
  await terminal(scope, reader.secret, id, "succeeded");
  dav.fault.at = (method, key) => {
    if (method === "GET" && key.startsWith("staging/")) revokeMachineKey(db, revokedKey.row.id, owner);
  };
  const blockedId = await enqueue(scope, revokedKey.secret);
  expect(await terminal(scope, reader.secret, blockedId, "blocked")).toMatchObject({ reason: "authority_changed" });
  expect(dav.events.some((event) => event.key === `captures/${blockedId}.zip`)).toBe(false);
  dav.fault.at = (method, key) => {
    if (method === "GET" && key.startsWith("captures/")) grants.delete(restoreKey.row.id);
  };
  const drillId = await enqueue(scope, restoreKey.secret, { ...ATTEMPT, operation: "verify_restore", captureId: id });
  expect(await terminal(scope, reader.secret, drillId, "blocked")).toMatchObject({ reason: "authority_changed" });
  expect(drill).not.toHaveBeenCalled();
  expect([...dav.objects.keys()]).toEqual([target.root + `captures/${id}.zip`]);
  expect(await fs.readdir(scratchRoot)).toEqual([]);
}, 15_000);

it("keeps parallel WebDAV leases private and conditionally deletes only its acknowledged temporary stage", async () => {
  const dav = fakeBackupDestinationWebDav();
  const target = dav.target("parallel", generation);
  const store = webDavBackupDestinationStore({ generation, scratchRoot, dataDir, settings: target.settings, transport: dav.transport });
  const one = path.join(scratchRoot, "one");
  const two = path.join(scratchRoot, "two");
  await Promise.all([fs.mkdir(one), fs.mkdir(two)]);
  await Promise.all([fs.writeFile(path.join(one, "entry"), "One archive"), fs.writeFile(path.join(two, "entry"), "Two archives")]);
  const id = randomUUID();
  const allow = () => {};
  const leases = await Promise.all([store.openStage(id, allow), store.openStage(id, allow)]);
  let winner: number;
  try {
    const [stageOne, stageTwo] = await Promise.all([leases[0].transfer(one), leases[1].transfer(two)]);
    expect(await fs.readFile(path.join(stageOne, "entry"), "utf8")).toBe("One archive");
    expect(await fs.readFile(path.join(stageTwo, "entry"), "utf8")).toBe("Two archives");
    const results = await Promise.allSettled(leases.map((lease) => lease.publish()));
    expect(results.map(({ status }) => status).sort()).toEqual(["fulfilled", "rejected"]);
    winner = results.findIndex(({ status }) => status === "fulfilled");
    const staging = dav.events.filter(({ method, key }) => method === "PUT" && key.startsWith("staging/"));
    expect(new Set(staging.map(({ key }) => key)).size).toBe(2);
  } finally {
    await Promise.all(leases.map((lease) => lease.dispose()));
  }
  const copy = await store.open(id, allow);
  try {
    expect(await fs.readFile(path.join(copy.directory, "entry"), "utf8")).toBe(["One archive", "Two archives"][winner]);
  } finally {
    await copy.dispose();
  }

  let replaced = "";
  const lease = await store.openStage(randomUUID(), allow);
  try {
    await lease.transfer(one);
    dav.fault.at = (method, key) => {
      if (method === "DELETE") {
        replaced = target.root + key;
        dav.objects.set(replaced, Buffer.from("Replaced stage"));
      }
    };
  } finally {
    await lease.dispose();
  }
  expect(dav.objects.get(replaced)?.toString()).toBe("Replaced stage");
  expect(await fs.readdir(scratchRoot)).toEqual(["one", "two"]);
});

it("rejects WebDAV config without verified private HTTPS, scope, credentials and isolated collections", async () => {
  const dav = fakeBackupDestinationWebDav();
  const target = dav.target("configuration", generation);
  const base = { kind: "team", id: team, name: targetName, generation, scratchRoot, canAccess: () => true, webdav: target.settings } as const;
  const running = await start([]);
  const bind = (...bindings: BackupDestinationBinding[]) => backupDestinationBindings(bindings, { webDavTransport: dav.transport })(running);
  for (const invalid of [
    { verifiedProvider: false },
    { address: "203.0.113.1" },
    { address: "127.0.0.1" },
    { certificateSha256: "unpinned" },
    { endpoint: "http://backup-dav.example.test/collection/" },
    { endpoint: "https://user:password@backup-dav.example.test/collection/" },
    { endpoint: "https://backup-dav.example.test/collection/%2e%2e/alternate/" },
    { endpoint: "https://backup-dav.example.test/collection/?query" },
    { endpoint: "https://backup-dav.example.test/" },
    { username: "user:unexpected" },
    { username: "user\n" },
    { password: "" },
    { maxArtifactBytes: 0 },
  ]) {
    expect(() => bind({ ...base, webdav: { ...base.webdav, ...invalid } as BackupDestinationWebDavSettings })).toThrow("Invalid WebDAV");
  }
  for (const kind of ["instance", "account"] as const) {
    expect(() => bind({ ...base, kind } as unknown as BackupDestinationBinding)).toThrow("Invalid WebDAV backup destination scope");
  }
  const other = { ...base, name: "other", webdav: dav.target("second", generation).settings };
  expect(() => bind(base, other)).not.toThrow();
  expect(() => bind(base, { ...other, webdav: { ...other.webdav, username: base.webdav.username } })).toThrow("separate storage namespaces and credentials");
  expect(() => bind(base, { ...other, webdav: { ...other.webdav, endpoint: "https://alias.example.test/Configuration/nested/" } })).toThrow(
    "separate storage namespaces and credentials",
  );
  running.config.files = {
    ...fakeBackupDestinationS3().target("live", generation).settings,
    endpoint: "https://backup-dav.example.test",
    redirect: false,
  };
  expect(() => bind(base)).toThrow("separate storage namespaces and credentials");
  expect(dav.events).toEqual([]);
});
