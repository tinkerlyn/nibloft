import { randomUUID } from "node:crypto";
import dns from "node:dns";
import fs from "node:fs/promises";
import http from "node:http";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { Writable } from "node:stream";
import { buffer } from "node:stream/consumers";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { openDb, type Db } from "../src/db/index.js";
import { machineAudit, machineBackupJobs, pages, teams, users, workspaceMembers, workspaceOwnership, workspaces } from "../src/db/schema.js";
import { ACTIONS_BY_SCOPE, MADE_KEY_ACTIONS, type MachineAction } from "../src/machine/actions.js";
import { publicFetch } from "../src/machine/backup-destination-public-fetch.js";
import { s3BackupDestinationStore } from "../src/machine/backup-destination-s3.js";
import type { BackupScope } from "../src/machine/backup-destinations.js";
import { configuredBackupDestinations } from "../src/machine/configured-backup-destinations.js";
import { issueMachineKey, issueMachineKeyInput, revokeMachineKey, rotateMachineKey } from "../src/machine/keys.js";
import { PrivateAddressError } from "../src/net.js";
import { accountSpace } from "../src/own-space.js";
import { initJsonBody } from "../src/page-types.js";
import { patchPolicy } from "../src/policy.js";
import { fakeBackupDestinationS3 } from "./backup-destination-double.js";
import { fakeBackupDestinationWebDav } from "./backup-destination-webdav-double.js";

const M = "/api/machine/v1";
const [first, second, team] = ["first-account", "second-account", "fixture-team"];
const accountOf = (id: string): BackupScope => ({ kind: "account", id });
const ofTeam: BackupScope = { kind: "team", id: team };
let root: string;
let folder: string;
let file: string;
let dataDir: string;
let scratchDir: string;
let app: FastifyInstance;
let db: Db;
let logs: string;
let s3: ReturnType<typeof fakeBackupDestinationS3>;
let cleanups: (() => unknown)[];

beforeEach(async () => {
  cleanups = [];
  logs = "";
  s3 = fakeBackupDestinationS3();
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "nibloft-live-destinations-")));
  [folder, dataDir, scratchDir] = ["config", "data", "scratch"].map((name) => path.join(root, name)) as [string, string, string];
  file = path.join(folder, "destinations.json");
  await fs.mkdir(folder);
  await fs.mkdir(dataDir);
});

afterEach(async () => {
  vi.restoreAllMocks();
  for (const cleanup of cleanups.reverse()) await cleanup();
  await fs.rm(root, { recursive: true, force: true });
});

type Target = { name: string; generation: string; scope: BackupScope; s3?: object; webdav?: object };
const target = (scope: BackupScope, name: string, generation: string = randomUUID()) => ({
  name,
  generation,
  scope,
  s3: s3.target(name, generation).settings,
});
const list = (...destinations: Target[]) => ({ scratchDir, destinations });

/** As an integration should: a new file, renamed over the old one. */
async function replace(contents: unknown) {
  const next = path.join(folder, `next-${randomUUID()}`);
  await fs.writeFile(next, typeof contents === "string" ? contents : JSON.stringify(contents), { mode: 0o600 });
  await fs.rename(next, file);
}

async function start(contents: unknown) {
  await replace(contents);
  const config = loadConfig({
    APP_URL: "http://localhost:3000",
    APP_SECRET: "live-destinations-fixture",
    DATA_DIR: dataDir,
    DEMO_PAGE: "false",
    UPDATE_CHECK: "false",
    BACKUP_DESTINATIONS_FILE: file,
  });
  db = openDb(path.join(dataDir, "nibloft.db"));
  cleanups.push(() => db.$client.close());
  app = await buildApp({
    db,
    config,
    machineBackups: configuredBackupDestinations(config.backupDestinations, { transport: s3.transport }),
    logger: { stream: new Writable({ write: (chunk, _encoding, done) => ((logs += String(chunk)), done()) }) },
  });
  cleanups.push(() => app.close());
  for (const id of [first, second])
    db.insert(users)
      .values({ id, email: `${id}@example.test`, name: id, passwordHash: "x", role: id === first ? "admin" : "member" })
      .run();
  db.insert(teams).values({ id: team, name: "Fixture team" }).run();
  db.insert(workspaces).values({ id: "team-space", name: "Team space", kind: "shared", createdBy: first }).run();
  db.insert(workspaceMembers).values({ workspaceId: "team-space", userId: first, role: "owner" }).run();
  db.insert(workspaceOwnership).values({ workspaceId: "team-space", teamId: team }).run();
  for (const [workspaceId, createdBy] of [
    [accountSpace(db, first), first],
    [accountSpace(db, second), second],
    ["team-space", first],
  ] as const) {
    const contentJson = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: `Words of ${workspaceId}` }] }] };
    initJsonBody(db, db.insert(pages).values({ id: randomUUID(), title: "Page", workspaceId, createdBy, contentJson }).returning().get());
  }
}

const issue = (scope: BackupScope, actions: MachineAction[]) => issueMachineKey(db, first, { name: "Fixture key", scope, actions });
const integration = () => issue({ kind: "instance" }, ["scoped-backups:run"]);
const collection = (scope: BackupScope) => `${M}/${scope.kind === "instance" ? "instance" : `${scope.kind}s/${scope.id}`}/backups`;

const submit = (secret: string, to: Target, more: object = {}, reference: string = randomUUID(), scope = to.scope) =>
  app.inject({
    method: "POST",
    url: collection(scope),
    payload: { operation: "capture", destination: to.name, generation: to.generation, ...more },
    headers: { authorization: `Bearer ${secret}`, "idempotency-key": reference },
  });
const get = (secret: string, url: string) => app.inject({ url, headers: { authorization: `Bearer ${secret}` } });

async function refused(answer: ReturnType<typeof submit>, status: number, error: string) {
  const res = await answer;
  expect(res.statusCode, res.body).toBe(status);
  expect(res.json().error).toBe(error);
}

async function accepted(answer: ReturnType<typeof submit>) {
  const res = await answer;
  expect(res.statusCode, res.body).toBe(202);
  return res.json().id as string;
}

/** The job once it is over, from the database: who may read it is a question of its own. */
const over = (id: string) =>
  vi.waitFor(
    () => {
      const job = db.select().from(machineBackupJobs).where(eq(machineBackupJobs.id, id)).get()!;
      expect(["queued", "running"]).not.toContain(job.state);
      return { state: job.state, reason: job.reason };
    },
    { timeout: 30_000, interval: 50 },
  );

async function captureAndDrill(secret: string, to: Target) {
  const captureId = await accepted(submit(secret, to));
  expect(await over(captureId)).toEqual({ state: "succeeded", reason: null });
  const drill = await accepted(submit(secret, to, { operation: "verify_restore", captureId }));
  expect(await over(drill)).toEqual({ state: "succeeded", reason: null });
  return { captureId, drill };
}

/** Holds the next upload to storage, so that something can change while a job runs. */
function holdUpload() {
  let release!: () => void;
  let started!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  const uploading = new Promise<void>((resolve) => (started = resolve));
  s3.fault.at = async (method) => {
    if (method !== "PUT") return;
    s3.fault.at = undefined;
    started();
    await gate;
  };
  cleanups.push(() => release());
  return { uploading, release };
}

const mistakes = () => logs.split("\n").filter((line) => line.includes("the last good list stays in use"));

describe("the destinations file, while the server runs", () => {
  it("counts from the next request on: a destination that was added works, one that was removed or renewed is refused", async () => {
    await start(list());
    const { secret } = integration();
    const [personal, shared] = [target(accountOf(first), "personal"), target(ofTeam, "shared")];
    await refused(submit(secret, personal), 404, "not_found");

    await replace(list(personal));
    await captureAndDrill(secret, personal);
    await replace(list(personal, shared));
    const { captureId } = await captureAndDrill(secret, shared);

    const renewed = target(ofTeam, "shared");
    await replace(list(renewed));
    await refused(submit(secret, personal), 404, "not_found");
    await refused(submit(secret, shared), 409, "backup_destination_changed");
    // A copy made under the old generation isn't one of the new destination.
    await refused(submit(secret, renewed, { operation: "verify_restore", captureId }), 404, "not_found");
    await captureAndDrill(secret, renewed);
    expect(mistakes()).toEqual([]);
    expect(await fs.readdir(scratchDir)).toEqual([]);
  }, 90_000);

  it("ends queued work, and running work before it publishes", async () => {
    const [removed, renewed, kept] = [target(accountOf(first), "removed"), target(ofTeam, "renewed"), target(accountOf(second), "kept")];
    await start(list(removed, renewed, kept));
    const { secret } = integration();
    const { uploading, release } = holdUpload();
    const running = await accepted(submit(secret, removed));
    await uploading;
    const queued = [await accepted(submit(secret, removed)), await accepted(submit(secret, renewed))];
    const unaffected = await accepted(submit(secret, kept));
    await replace(list({ ...renewed, generation: randomUUID() }, kept));
    release();
    for (const id of [running, ...queued]) expect(await over(id)).toEqual({ state: "blocked", reason: "destination_changed" });
    expect(await over(unaffected)).toEqual({ state: "succeeded", reason: null });
    expect([...s3.objects.keys()]).toEqual([expect.stringContaining(`captures/${unaffected}.zip`)]);
  }, 60_000);

  it("keeps the last good list when it is broken, says so once and takes the repaired one", async () => {
    const personal = target(accountOf(first), "personal");
    const shared = target(ofTeam, "shared");
    await start(list(personal));
    const { secret } = integration();
    const good = JSON.stringify(list(personal, shared));
    const clash = { ...shared, s3: { ...shared.s3, secretAccessKey: personal.s3.secretAccessKey } };
    const broken: [contents: unknown, reason: string][] = [
      [good.slice(0, -40), "isn't valid JSON"],
      ["", "isn't valid JSON"],
      [{ ...list(shared), scratchDir: "relative" }, "scratchDir is missing or not valid"],
      [{ ...list(shared), scratchDir: path.join(dataDir, "scratch") }, "scratchDir must be outside the data folder"],
      [list(shared, { ...target(ofTeam, "other"), name: "shared" }), "Duplicate machine backup destination"],
      [list(personal, clash), "separate storage namespaces and credentials: check destination 2"],
      [list({ ...shared, s3: { ...shared.s3, endpoint: "http://private-destinations.example.test" } }), "destinations[0]: Invalid S3 backup destination"],
    ];
    for (const [contents, reason] of broken) {
      logs = "";
      await replace(contents);
      for (let use = 0; use < 3; use++) await refused(submit(secret, shared), 404, "not_found");
      expect(mistakes(), reason).toHaveLength(1);
      expect(mistakes()[0]).toContain(`BACKUP_DESTINATIONS_FILE: the last good list stays in use: `);
      expect(mistakes()[0]).toContain(reason);
      for (const value of [personal, shared].flatMap(({ s3 }) => [s3.endpoint, s3.bucket, s3.prefix, s3.accessKeyId, s3.secretAccessKey]))
        expect(logs).not.toContain(value);
      expect(logs).not.toContain(root);
    }
    logs = "";
    await fs.rm(file);
    await captureAndDrill(secret, personal);
    expect(mistakes()).toEqual([expect.stringContaining("the file can't be read (ENOENT)")]);

    await replace(good);
    await captureAndDrill(secret, shared);
    expect(mistakes()).toHaveLength(1);
  }, 90_000);

  it("is looked at without a request too, so that a mistake is soon in the log", async () => {
    vi.useFakeTimers({ toFake: ["setInterval", "clearInterval"] });
    cleanups.push(() => vi.useRealTimers());
    await start(list());
    await replace("{");
    vi.advanceTimersByTime(5_000);
    vi.advanceTimersByTime(5_000);
    expect(mistakes()).toHaveLength(1);
  }, 30_000);
});

describe("an instance key with scoped-backups:run", () => {
  it("backs up any account and team that has a destination, and reads those jobs", async () => {
    const targets = [target(accountOf(first), "one"), target(accountOf(second), "two"), target(ofTeam, "three")];
    await start(list(...targets));
    const { secret, row } = integration();
    expect((await get(secret, `${M}/instance`)).json().key.actions).toEqual(["scoped-backups:run"]);
    const older = issue(
      { kind: "instance" },
      ACTIONS_BY_SCOPE.instance.filter((action) => action !== "scoped-backups:run"),
    );
    for (const to of targets) {
      const { captureId, drill } = await captureAndDrill(secret, to);
      for (const id of [captureId, drill]) {
        const status = await get(secret, `${collection(to.scope)}/${id}`);
        expect(status.json()).toMatchObject({ id, state: "succeeded", captureId });
        for (const value of [to.name, to.generation, to.s3.endpoint, to.s3.accessKeyId]) expect(status.body).not.toContain(value);
      }
      const url = `${collection(to.scope)}/${captureId}`;
      // As before: a key of the exact scope with backup:read. Never another instance key.
      expect((await get(issue(to.scope, ["backup:read"]).secret, url)).statusCode).toBe(200);
      await refused(get(issue(to.scope, ["backup:run"]).secret, url), 403, "machine_action_not_allowed");
      await refused(get(older.secret, url), 404, "not_found");
      await refused(submit(older.secret, to), 404, "not_found");
      for (const other of targets.filter((o) => o !== to)) await refused(get(secret, `${collection(other.scope)}/${captureId}`), 404, "not_found");
    }
    const lines = db.select().from(machineAudit).where(eq(machineAudit.keyId, row.id)).all();
    expect(lines.filter((line) => line.event === "backup.requested").map((line) => [line.action, line.scopeKind, line.scopeId])).toEqual(
      targets.flatMap(({ scope }) => Array(2).fill(["scoped-backups:run", scope.kind, scope.kind === "instance" ? null : scope.id])),
    );
  }, 90_000);

  it("can do nothing else", async () => {
    await start(list(target(accountOf(first), "one")));
    const { secret } = integration();
    const instance = { name: "one", generation: randomUUID(), scope: { kind: "instance" } } as const;
    await refused(submit(secret, instance), 403, "machine_action_not_allowed");
    await refused(get(secret, `${collection(instance.scope)}/${randomUUID()}`), 403, "machine_action_not_allowed");
    await refused(submit(secret, target(accountOf("nobody"), "one")), 404, "not_found");
    await refused(submit(secret, target({ kind: "team", id: "nobody" }, "one")), 404, "not_found");
    for (const url of [
      "/accounts",
      `/accounts/${first}`,
      ...["/instance", `/accounts/${first}`, `/teams/${team}`].flatMap((base) => ["policy", "usage", "audit"].map((name) => `${base}/${name}`)),
      `/teams/${team}/members`,
    ])
      await refused(get(secret, M + url), 403, "machine_action_not_allowed");
    expect((await get(secret, `${M}/teams/${team}/keys`)).statusCode).toBeGreaterThanOrEqual(403);

    // Only asked for by name: other scopes can't hold it, keys can't hand it out, and a rotation keeps what was there.
    for (const scope of [accountOf(first), ofTeam])
      expect(issueMachineKeyInput.safeParse({ name: "x", scope, actions: ["scoped-backups:run"] }).success).toBe(false);
    expect(issueMachineKeyInput.safeParse({ name: "x", scope: { kind: "instance" }, actions: ["scoped-backups:run"] }).success).toBe(true);
    expect(MADE_KEY_ACTIONS).not.toContain("scoped-backups:run");
    const old = issue({ kind: "instance" }, ["backup:run", "backup:read"]);
    expect(rotateMachineKey(db, first, old.row.id, { overlapMinutes: 0 })!.row.actions).toEqual(["backup:run", "backup:read"]);
  }, 30_000);

  it("obeys the policy, the state of the account and the life of the key, when asked and when the job runs", async () => {
    const [one, two, shared] = [target(accountOf(first), "one"), target(accountOf(second), "two"), target(ofTeam, "shared")];
    await start(list(one, two, shared));
    const { secret, row } = integration();
    patchPolicy(db, { kind: "account", id: second }, 0, { features: { personalBackups: false } });
    await refused(submit(secret, two), 403, "backup_not_allowed");
    patchPolicy(db, { kind: "account", id: second }, 1, { features: { personalBackups: true } });

    // The same reference is the same job, whichever key asks, and never another request.
    const reference = randomUUID();
    const id = await accepted(submit(secret, two, {}, reference));
    const replay = await submit(secret, two, {}, reference);
    expect([replay.json().id, replay.headers["idempotent-replayed"]]).toEqual([id, "true"]);
    await refused(submit(secret, two, { generation: randomUUID() }, reference), 422, "idempotency_key_reused");
    expect(await over(id)).toMatchObject({ state: "succeeded" });

    const { uploading, release } = holdUpload();
    const ahead = await accepted(submit(secret, one));
    await uploading;
    const policy = await accepted(submit(secret, two));
    const team = await accepted(submit(secret, shared));
    patchPolicy(db, { kind: "instance" }, 0, { features: { personalBackups: false } });
    db.delete(workspaceOwnership).run();
    db.delete(teams).run();
    release();
    expect(await over(ahead)).toEqual({ state: "blocked", reason: "authority_changed" });
    expect(await over(policy)).toEqual({ state: "blocked", reason: "authority_changed" });
    expect(await over(team)).toEqual({ state: "blocked", reason: "authority_changed" });
    patchPolicy(db, { kind: "instance" }, 1, { features: { personalBackups: true } });

    // A disabled account is out of reach, as with a key of its own.
    db.update(users).set({ disabled: true }).where(eq(users.id, second)).run();
    await refused(submit(secret, two), 404, "not_found");
    db.update(users).set({ disabled: false }).where(eq(users.id, second)).run();

    const next = holdUpload();
    const last = await accepted(submit(secret, one));
    await next.uploading;
    const waiting = await accepted(submit(secret, two));
    revokeMachineKey(db, row.id, first);
    next.release();
    for (const job of [last, waiting]) expect(await over(job)).toEqual({ state: "blocked", reason: "authority_changed" });
    await refused(submit(secret, two), 401, "machine_key_invalid");
  }, 90_000);
});

describe("publicAddressesOnly", () => {
  /** The S3 double behind plain HTTP on this computer. */
  async function localServer(answer?: (request: http.IncomingMessage, response: http.ServerResponse) => boolean) {
    let connections = 0;
    const server = http.createServer((request, response) => {
      if (answer?.(request, response)) return;
      void buffer(request).then(async (body) => {
        const result = await s3.transport(`https://${request.headers.host}${request.url}`, {
          method: request.method,
          headers: Object.fromEntries(
            ["authorization", ...(/SignedHeaders=([^,]+)/.exec(String(request.headers.authorization))?.[1]?.split(";") ?? [])].map((name) => [
              name,
              String(request.headers[name]),
            ]),
          ),
          redirect: "error",
          body: body.length ? new Uint8Array(body) : undefined,
        });
        response.writeHead(result.status, Object.fromEntries(result.headers)).end(Buffer.from(await result.arrayBuffer()));
      });
    });
    server.on("connection", () => connections++);
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise((resolve) => (server.closeAllConnections(), server.close(resolve))));
    return { port: (server.address() as AddressInfo).port, connections: () => connections };
  }

  function names(answers: (call: number) => dns.LookupAddress[]) {
    let calls = 0;
    vi.spyOn(dns, "lookup").mockImplementation(((_name: string, _options: object, callback: (e: null, a: dns.LookupAddress[]) => void) =>
      callback(null, answers(calls++))) as never);
    return () => calls;
  }
  const at = (address: string) => ({ address, family: address.includes(":") ? 6 : 4 });

  it("refuses every address that isn't on the internet, given or found by name, without connecting", async () => {
    const { port, connections } = await localServer();
    const get = (host: string) => publicFetch()(`http://${host}:${port}/`, { method: "GET" });
    for (const host of ["127.0.0.1", "127.1", "2130706433", "10.0.0.1", "192.168.1.1", "169.254.169.254", "[::1]", "[fd00::1]", "[fe80::1]"])
      await expect(get(host), host).rejects.toBeInstanceOf(PrivateAddressError);
    for (const host of ["[::ffff:127.0.0.1]", "[::ffff:192.168.1.1]", "localhost"]) await expect(get(host), host).rejects.toBeInstanceOf(PrivateAddressError);
    for (const addresses of [["127.0.0.1"], ["10.0.0.1"], ["169.254.169.254"], ["::1"], ["fe80::1"], ["::ffff:127.0.0.1"], ["203.0.113.1", "127.0.0.1"]]) {
      names(() => addresses.map(at));
      await expect(get("storage.example.test"), addresses.join()).rejects.toBeInstanceOf(PrivateAddressError);
    }
    expect(connections()).toBe(0);
  });

  it("connects to the very address it checked, so a name that changes in between gains nothing", async () => {
    const { port, connections } = await localServer();
    // Public when looked up first, this computer from then on. (203.0.113.0/24 is for documentation: nobody answers.)
    const calls = names((call) => [at(call ? "127.0.0.1" : "203.0.113.1")]);
    const get = () => publicFetch()(`http://storage.example.test:${port}/`, { method: "GET", signal: AbortSignal.timeout(500) });
    await expect(get()).rejects.not.toBeInstanceOf(PrivateAddressError);
    expect(calls()).toBe(1);
    await expect(get()).rejects.toBeInstanceOf(PrivateAddressError);
    expect(connections()).toBe(0);
  });

  it("applies to the server's jobs: they fail without a connection, and without a word about the address", async () => {
    const { port, connections } = await localServer();
    const generation = randomUUID();
    const { settings } = s3.target("local", generation, "local", `https://localhost:${port}`);
    const local = { name: "local", generation, scope: accountOf(first), s3: settings };
    await start({ ...list(local), publicAddressesOnly: true });
    const { secret } = integration();
    const id = await accepted(submit(secret, local));
    expect(await over(id)).toEqual({ state: "failed", reason: "execution_failed" });
    expect(connections()).toBe(0);
    // Neither did it use the transport that this test gave, which would have worked.
    expect(s3.events).toEqual([]);
    expect(logs + (await get(secret, `${collection(local.scope)}/${id}`)).body).not.toMatch(/localhost:|local network|fixture-secret/);

    // Without the setting the same file goes through the ordinary transport again.
    const open = target(accountOf(first), "open");
    await replace({ ...list(open), publicAddressesOnly: false });
    await captureAndDrill(secret, open);
  }, 60_000);

  it("refuses a WebDAV destination, whose address is private", async () => {
    const generation = randomUUID();
    const webdav = { name: "nas", generation, scope: ofTeam, webdav: fakeBackupDestinationWebDav().target("nas", generation).settings };
    await expect(start({ ...list(webdav), publicAddressesOnly: true })).rejects.toThrow(
      "BACKUP_DESTINATIONS_FILE: destinations[0]: webdav has a private address, which publicAddressesOnly doesn't allow",
    );
    await expect(start(list(webdav))).resolves.toBeUndefined();
  }, 30_000);

  it("carries whole backups, and follows no redirection", async () => {
    let redirect = false;
    const elsewhere = await localServer();
    const { port } = await localServer((_request, response) => {
      if (redirect) response.writeHead(307, { location: `http://127.0.0.1:${elsewhere.port}/` }).end();
      return redirect;
    });
    const generation = randomUUID();
    const { settings, root: prefix } = s3.target("whole", generation, "whole", `https://127.0.0.1:${port}`);
    await fs.mkdir(scratchDir, { mode: 0o700 });
    const source = path.join(root, "source");
    await fs.mkdir(source);
    const contents = Buffer.alloc(3_000_000, "Backup contents. ");
    await fs.writeFile(path.join(source, "manifest.json"), contents);
    // Allowed to reach this computer, for this test only. The driver insists on HTTPS, which the local server doesn't speak.
    const transport: typeof fetch = (url, init) => publicFetch({ allowPrivate: true })(String(url).replace("https:", "http:"), init);
    const store = s3BackupDestinationStore({ settings, generation, scratchRoot: scratchDir, dataDir, transport });
    const id = randomUUID();
    const stage = await store.openStage(id, () => {});
    await stage.transfer(source);
    await stage.publish();
    await stage.dispose();
    expect([...s3.objects.keys()]).toEqual([`${prefix}captures/${id}.zip`]);
    const copy = await store.open(id, () => {});
    expect((await fs.readFile(path.join(copy.directory, "manifest.json"))).equals(contents)).toBe(true);
    await copy.dispose();

    redirect = true;
    await expect(store.open(id, () => {})).rejects.toThrow("Backup destination storage operation failed");
    expect(elsewhere.connections()).toBe(0);
  }, 30_000);
});
