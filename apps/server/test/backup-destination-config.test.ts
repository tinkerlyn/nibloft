import { spawn, type ChildProcess } from "node:child_process";
import { randomUUID } from "node:crypto";
import { once } from "node:events";
import fs from "node:fs/promises";
import https from "node:https";
import type { AddressInfo } from "node:net";
import os from "node:os";
import path from "node:path";
import { buffer } from "node:stream/consumers";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import yauzl from "yauzl";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { openDb, type Db } from "../src/db/index.js";
import { pages, teams, users, workspaceMembers, workspaceOwnership, workspaces } from "../src/db/schema.js";
import { s3BackupDestinationStore } from "../src/machine/backup-destination-s3.js";
import type { BackupScope } from "../src/machine/backup-destinations.js";
import { configuredBackupDestinations } from "../src/machine/configured-backup-destinations.js";
import { issueMachineKey } from "../src/machine/keys.js";
import { accountSpace, createStarterSpace } from "../src/own-space.js";
import { initJsonBody } from "../src/page-types.js";
import { fakeBackupDestinationS3 } from "./backup-destination-double.js";
import { fakeBackupDestinationWebDav } from "./backup-destination-webdav-double.js";
import { selfSignedLocalhost } from "./self-signed.js";

const generation = randomUUID();
const owner = "fixture-account";
const colleague = "fixture-colleague";
const team = "fixture-team";
let root: string;
let dataDir: string;
let scratchDir: string;
let cleanups: (() => unknown)[];

beforeEach(async () => {
  cleanups = [];
  root = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), "nibloft-destination-config-")));
  dataDir = path.join(root, "data");
  scratchDir = path.join(root, "scratch");
  await fs.mkdir(dataDir);
});

afterEach(async () => {
  for (const cleanup of cleanups.reverse()) await cleanup();
  await fs.rm(root, { recursive: true, force: true });
});

async function configure(contents: unknown) {
  const file = path.join(root, "destinations.json");
  await fs.writeFile(file, typeof contents === "string" ? contents : JSON.stringify(contents), { mode: 0o600 });
  return { APP_URL: "http://localhost:3000", APP_SECRET: "destination-config-fixture", DATA_DIR: dataDir, DEMO_PAGE: "false", BACKUP_DESTINATIONS_FILE: file };
}

const accountTarget = (s3: object, name = "personal", id = owner) => ({ name, generation, scope: { kind: "account", id }, s3 });
const teamTarget = (webdav: object, name = "team") => ({ name, generation, scope: { kind: "team", id: team }, webdav });

/** An account with Home, its starter space and a space of its own written in by a colleague; and a team with a space. */
function seed(db: Db) {
  for (const id of [owner, colleague])
    db.insert(users)
      .values({ id, email: `${id}@example.test`, name: id, passwordHash: "credential sentinel", role: id === owner ? "admin" : "member" })
      .run();
  db.insert(teams).values({ id: team, name: "Fixture team" }).run();
  const space = (id: string, ownership?: { teamId: string }) => {
    db.insert(workspaces).values({ id, name: id, kind: "shared", createdBy: owner }).run();
    db.insert(workspaceMembers).values({ workspaceId: id, userId: owner, role: "owner" }).run();
    if (ownership)
      db.insert(workspaceOwnership)
        .values({ workspaceId: id, ...ownership })
        .run();
    return id;
  };
  const write = (workspaceId: string, words: string, createdBy = owner) => {
    const contentJson = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: words }] }] };
    initJsonBody(db, db.insert(pages).values({ id: randomUUID(), title: words, workspaceId, createdBy, contentJson }).returning().get());
  };
  write(accountSpace(db, owner), "Home words");
  write(createStarterSpace(db, owner, "en"), "Starter words");
  const shared = space("fixture-shared");
  db.insert(workspaceMembers).values({ workspaceId: shared, userId: colleague, role: "editor" }).run();
  write(shared, "Colleague words", colleague);
  write(space("fixture-team-space", { teamId: team }), "Team words");
  const key = (scope: BackupScope) => issueMachineKey(db, owner, { name: "Fixture key", scope, actions: ["backup:run", "backup:read"] }).secret;
  return { account: key({ kind: "account", id: owner }), team: key({ kind: "team", id: team }) };
}

type Call = (method: "GET" | "POST", url: string, secret: string, payload?: object) => Promise<{ status: number; body: any }>;

async function run(call: Call, scope: string, secret: string, payload: object) {
  const url = `/api/machine/v1/${scope}/backups`;
  const queued = await call("POST", url, secret, payload);
  expect(queued.status, JSON.stringify(queued.body)).toBe(202);
  return vi.waitFor(
    async () => {
      const { body } = await call("GET", `${url}/${queued.body.id}`, secret);
      expect(["queued", "running"]).not.toContain(body.state);
      return body as { id: string; state: string; evidence: { kind: string } | null };
    },
    { timeout: 30_000, interval: 100 },
  );
}

async function captureAndDrill(call: Call, scope: string, secret: string, name: string) {
  const captured = await run(call, scope, secret, { operation: "capture", destination: name, generation });
  expect(captured).toMatchObject({ state: "succeeded", evidence: { kind: "capture_verified" } });
  const drilled = await run(call, scope, secret, { operation: "verify_restore", destination: name, generation, captureId: captured.id });
  expect(drilled).toMatchObject({ state: "succeeded", evidence: { kind: "isolated_restore_verified" } });
  return captured.id;
}

async function archiveText(directory: string) {
  const values = [await fs.readFile(path.join(directory, "manifest.json"), "utf8")];
  for (const name of (await fs.readdir(directory)).filter((file) => file.endsWith(".zip"))) {
    const zip = await yauzl.openPromise(path.join(directory, name), { lazyEntries: true });
    for await (const entry of zip.eachEntry()) values.push((await buffer(await zip.openReadStreamPromise(entry))).toString());
  }
  return values.join("\n");
}

it("has no backup destinations unless a file is named", () => {
  expect(loadConfig({}).backupDestinations).toBeUndefined();
  expect(loadConfig({ BACKUP_DESTINATIONS_FILE: " " }).backupDestinations).toBeUndefined();
  expect(configuredBackupDestinations(undefined)).toBeUndefined();
});

it("refuses a file with a mistake, naming the setting and none of the values", async () => {
  const s3 = fakeBackupDestinationS3().target("personal", generation).settings;
  const webdav = fakeBackupDestinationWebDav().target("team", generation).settings;
  const good = { scratchDir, destinations: [accountTarget(s3), teamTarget(webdav)] };
  expect(loadConfig(await configure(good)).backupDestinations?.config).toEqual(good);
  // None yet: the file is read again when it changes.
  expect(loadConfig(await configure({ ...good, destinations: [] })).backupDestinations?.config.destinations).toEqual([]);
  const { pathStyle: _pathStyle, ...withoutStyle } = s3;
  expect(loadConfig(await configure({ ...good, destinations: [accountTarget(withoutStyle)] })).backupDestinations?.config).toEqual({
    ...good,
    destinations: [accountTarget({ ...s3, pathStyle: true })],
  });

  const wrong: [unknown, string][] = [
    [JSON.stringify(good).replace(s3.secretAccessKey, `${s3.secretAccessKey}" oops`), "isn't valid JSON"],
    ["", "isn't valid JSON"],
    [[], "the file is missing or not valid"],
    [{ ...good, scratchDir: "relative/folder" }, "scratchDir is missing or not valid"],
    [{ ...good, destinations: undefined }, "destinations is missing or not valid"],
    [{ ...good, publicAddressesOnly: "yes" }, "publicAddressesOnly is missing or not valid"],
    [{ ...good, [s3.secretAccessKey]: 1 }, "the file has a setting that isn't known"],
    [{ ...good, destinations: [{ ...accountTarget(s3), name: "not a name" }] }, "destinations[0].name is missing or not valid"],
    [{ ...good, destinations: [{ ...accountTarget(s3), generation: "1" }] }, "destinations[0].generation is missing or not valid"],
    [{ ...good, destinations: [{ ...accountTarget(s3), scope: { kind: "instance" } }] }, "destinations[0].scope"],
    [{ ...good, destinations: [accountTarget(s3), { ...accountTarget(s3), s3: undefined }] }, "destinations[1].s3 is missing or not valid"],
    [{ ...good, destinations: [{ ...accountTarget(s3), webdav }] }, "destinations[0]"],
    // An account's backups don't go to WebDAV.
    [{ ...good, destinations: [{ ...teamTarget(webdav), scope: { kind: "account", id: owner } }] }, "destinations[0].scope.kind is missing or not valid"],
    [{ ...good, destinations: [accountTarget({ ...s3, secretAccessKey: undefined })] }, "destinations[0].s3.secretAccessKey is missing or not valid"],
    [{ ...good, destinations: [accountTarget({ ...s3, verifiedCreateOnly: false })] }, "destinations[0].s3.verifiedCreateOnly is missing or not valid"],
    [{ ...good, destinations: [accountTarget({ ...s3, secret: s3.secretAccessKey })] }, "destinations[0].s3 has a setting that isn't known"],
    // The rules of the destinations themselves.
    [
      { ...good, destinations: [accountTarget({ ...s3, endpoint: "http://private-destinations.example.test" })] },
      "destinations[0]: Invalid S3 backup destination configuration: endpoint",
    ],
    [{ ...good, destinations: [accountTarget({ ...s3, prefix: "no-slash" })] }, "Invalid S3 backup destination configuration: prefix"],
    [
      { ...good, destinations: [accountTarget(s3), teamTarget({ ...webdav, address: "203.0.113.1" })] },
      "destinations[1]: Invalid WebDAV backup destination configuration: address",
    ],
    [
      { ...good, destinations: [teamTarget({ ...webdav, certificateSha256: "unpinned" })] },
      "Invalid WebDAV backup destination configuration: certificateSha256",
    ],
  ];
  for (const [contents, expected] of wrong) {
    const env = await configure(contents);
    let message = "";
    try {
      loadConfig(env);
    } catch (error) {
      message = (error as Error).stack!;
    }
    expect(message).toContain("BACKUP_DESTINATIONS_FILE: ");
    expect(message).toContain(expected);
    for (const value of [s3.accessKeyId, s3.secretAccessKey, s3.endpoint, s3.bucket, webdav.username, webdav.password, webdav.endpoint, "203.0.113.1"])
      expect(message).not.toContain(value);
  }
  expect(() => loadConfig({ BACKUP_DESTINATIONS_FILE: path.join(root, "missing.json") })).toThrow("BACKUP_DESTINATIONS_FILE: the file can't be read (ENOENT)");
});

/** A server on these settings, in this process. */
async function start(contents: object, transports?: Parameters<typeof configuredBackupDestinations>[1]) {
  const config = loadConfig(await configure(contents));
  const db = openDb(path.join(dataDir, "nibloft.db"));
  cleanups.push(() => db.$client.close());
  const app = await buildApp({ db, config, machineBackups: configuredBackupDestinations(config.backupDestinations, transports) });
  cleanups.push(() => app.close());
  const call: Call = async (method, url, secret, payload) => {
    const headers = { authorization: `Bearer ${secret}`, ...(payload && { "idempotency-key": randomUUID() }) };
    const response = await app.inject({ method, url, payload, headers });
    return { status: response.statusCode, body: response.json() };
  };
  return { app, db, call };
}

it("refuses scratch space others can read and storage that two destinations share", async () => {
  const s3 = fakeBackupDestinationS3();
  const first = s3.target("first", generation).settings;
  const second = s3.target("second", generation).settings;
  const config = { scratchDir, destinations: [accountTarget(first), accountTarget(second, "second", colleague)] };
  const { app } = await start(config);
  // Made when missing, for the server's user alone.
  expect((await fs.stat(scratchDir)).mode & 0o777).toBe(0o700);
  const bind = async (changes: object) => configuredBackupDestinations(loadConfig(await configure({ ...config, ...changes })).backupDestinations)!(app);
  await expect(bind({})).resolves.toBeDefined();

  await expect(bind({ scratchDir: path.join(dataDir, "scratch") })).rejects.toThrow("scratchDir must be outside the data folder");
  await fs.chmod(scratchDir, 0o755);
  await expect(bind({})).rejects.toThrow("closed to others (mode 700)");
  await fs.chmod(scratchDir, 0o700);
  for (const same of [{ prefix: first.prefix }, { secretAccessKey: first.secretAccessKey }, { accessKeyId: first.accessKeyId }])
    await expect(bind({ destinations: [accountTarget(first), accountTarget({ ...second, ...same }, "second", colleague)] })).rejects.toThrow(
      "separate storage namespaces and credentials: check destination 2",
    );
  await expect(bind({ destinations: [accountTarget(first), accountTarget(second)] })).rejects.toThrow("Duplicate machine backup destination");
  // The bucket of the attached files is not a place for their backup.
  app.config.files = { ...first, accessKeyId: "live", secretAccessKey: "live", prefix: "live/", redirect: false };
  await expect(bind({})).rejects.toThrow("check destination 1");
  app.config.files = null;
  expect(s3.events).toEqual([]);
}, 30_000);

it("captures to several configured destinations, each with its own credentials, and restores from each in isolation", async () => {
  const s3 = fakeBackupDestinationS3();
  const dav = fakeBackupDestinationWebDav();
  const [first, second] = [s3.target("first", generation), s3.target("second", generation)];
  const webdav = dav.target("team", generation);
  const { db, call } = await start(
    { scratchDir, destinations: [accountTarget(first.settings, "first"), accountTarget(second.settings, "second"), teamTarget(webdav.settings)] },
    { transport: s3.transport, webDavTransport: dav.transport },
  );
  const keys = seed(db);
  const people = () => [db.select().from(users).all(), db.select().from(workspaceMembers).all(), db.select().from(workspaces).all()];
  const before = people();
  const ids = [
    await captureAndDrill(call, `accounts/${owner}`, keys.account, "first"),
    await captureAndDrill(call, `accounts/${owner}`, keys.account, "second"),
    await captureAndDrill(call, `teams/${team}`, keys.team, "team"),
  ];
  expect([...s3.objects.keys()].sort()).toEqual([`${first.root}captures/${ids[0]}.zip`, `${second.root}captures/${ids[1]}.zip`]);
  expect([...dav.objects.keys()]).toEqual([`${webdav.root}captures/${ids[2]}.zip`]);
  // The key of one scope doesn't reach the destinations of another.
  expect((await call("POST", `/api/machine/v1/teams/${team}/backups`, keys.account, { operation: "capture", destination: "team", generation })).status).toBe(
    404,
  );
  expect(people()).toEqual(before);
  expect(await fs.readdir(scratchDir)).toEqual([]);
}, 60_000);

/** The S3 double behind real HTTPS, on this computer only. */
async function localS3() {
  const double = fakeBackupDestinationS3();
  const tls = selfSignedLocalhost();
  const server = https.createServer(tls, (request, response) => {
    const signed = /SignedHeaders=([^,]+)/.exec(request.headers.authorization ?? "")?.[1]?.split(";") ?? [];
    const headers = Object.fromEntries([...signed, "authorization"].map((name) => [name, String(request.headers[name] ?? "")]));
    void buffer(request)
      .then((body) =>
        double.transport(`https://${request.headers.host}${request.url}`, {
          method: request.method,
          headers,
          redirect: "error",
          body: body.length ? new Uint8Array(body) : undefined,
        }),
      )
      .then(async (answer) => response.writeHead(answer.status, Object.fromEntries(answer.headers)).end(Buffer.from(await answer.arrayBuffer())))
      .catch((error: Error) => response.writeHead(500).end(error.message));
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  cleanups.push(() => new Promise((resolve) => (server.closeAllConnections(), server.close(resolve))));
  const ca = path.join(root, "ca.pem");
  await fs.writeFile(ca, tls.cert);
  return { double, ca, endpoint: `https://localhost:${(server.address() as AddressInfo).port}` };
}

/** The server as the Docker image runs it, from its environment alone. */
function launch(env: Record<string, string>) {
  const { PATH = "", HOME = "", TMPDIR = os.tmpdir() } = process.env;
  const child: ChildProcess = spawn(process.execPath, ["--import", "tsx", "src/index.ts"], {
    cwd: fileURLToPath(new URL("..", import.meta.url)),
    env: { PATH, HOME, TMPDIR, HOST: "127.0.0.1", PORT: "0", ...env },
    stdio: ["ignore", "pipe", "pipe"],
  });
  const exited = once(child, "exit");
  cleanups.push(async () => {
    if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM");
    await exited;
  });
  const output = { text: "" };
  for (const stream of [child.stdout!, child.stderr!]) stream.on("data", (chunk) => (output.text += String(chunk)));
  const listening = vi.waitFor(
    () => {
      if (child.exitCode !== null) return null;
      const address = /Server listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(output.text)?.[1];
      if (!address) throw new Error(`Not listening yet: ${output.text}`);
      return address;
    },
    { timeout: 60_000, interval: 100 },
  );
  return { output, listening, exited };
}

it("starts from its environment, captures a personal backup to a local S3 server and restores it in isolation", async () => {
  const { double, ca, endpoint } = await localS3();
  const target = double.target("personal", generation, "personal", endpoint);
  const env = await configure({ scratchDir, destinations: [accountTarget(target.settings)] });
  const db = openDb(path.join(dataDir, "nibloft.db"));
  const keys = seed(db);
  db.$client.close();
  const { output, listening } = launch({ ...env, NODE_EXTRA_CA_CERTS: ca });
  const address = await listening;
  expect(address, output.text).not.toBeNull();
  const call: Call = async (method, url, secret, payload) => {
    const headers = { authorization: `Bearer ${secret}`, ...(payload && { "idempotency-key": randomUUID(), "content-type": "application/json" }) };
    const response = await fetch(address + url, { method, headers, body: payload && JSON.stringify(payload) });
    return { status: response.status, body: await response.json() };
  };
  const id = await captureAndDrill(call, `accounts/${owner}`, keys.account, "personal");

  await fs.mkdir(path.join(root, "reader"), { mode: 0o700 });
  const copy = await s3BackupDestinationStore({
    settings: target.settings,
    generation,
    scratchRoot: path.join(root, "reader"),
    dataDir,
    transport: double.transport,
  }).open(id, () => {});
  try {
    const contents = await archiveText(copy.directory);
    for (const words of ["Home words", "Starter words", "Colleague words"]) expect(contents).toContain(words);
    for (const words of ["Team words", "credential sentinel", "example.test", colleague]) expect(contents).not.toContain(words);
  } finally {
    await copy.dispose();
  }
  expect(await fs.readdir(scratchDir)).toEqual([]);
  for (const value of [target.settings.secretAccessKey, target.settings.accessKeyId, endpoint, target.settings.bucket, keys.account])
    expect(output.text).not.toContain(value);
}, 120_000);

it("stops at startup on a mistake in the file, without printing what is in it", async () => {
  const { settings } = fakeBackupDestinationS3().target("personal", generation);
  const env = await configure({ scratchDir, destinations: [accountTarget({ ...settings, region: "not a region" })] });
  const { output, exited } = launch(env);
  expect((await exited)[0]).toBe(1);
  expect(output.text).toContain("BACKUP_DESTINATIONS_FILE: destinations[0]: Invalid S3 backup destination configuration: region");
  for (const value of Object.values(settings).filter((value) => typeof value === "string" && value !== settings.region))
    expect(output.text).not.toContain(value);
}, 60_000);
