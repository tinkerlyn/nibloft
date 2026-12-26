import fs from "node:fs";
import path from "node:path";
import http from "node:http";
import type { AddressInfo } from "node:net";
import { randomBytes } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tIn, type BackupSchedule } from "@nibloft/shared";
import type { FastifyInstance } from "fastify";
import { DiskInstance } from "./disk-instance.js";
import { type Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";

let app: FastifyInstance;
let boris: Client;

const schedule = (destination: unknown, extra: Record<string, unknown> = {}) =>
  boris.put("/api/admin/backups/schedule", { frequency: "daily", time: "03:00", timeZone: "Europe/Paris", destination, keep: 2, ...extra });

const basic = (credentials: string) => `Basic ${Buffer.from(credentials).toString("base64")}`;

/** A WebDAV folder in memory: MKCOL, PUT, PROPFIND (depth 1) and DELETE, behind one user and password. */
async function fakeDav(credentials = "boris:app-pass", full = false) {
  const files = new Map<string, Buffer>();
  /** The credentials of every request received, right or wrong. */
  const seen = new Set<string | undefined>();
  const server = http.createServer((req, res) => {
    seen.add(req.headers.authorization);
    if (req.headers.authorization !== basic(credentials)) return res.writeHead(401).end();
    const name = decodeURIComponent((req.url ?? "").replace(/^\/dav\/Nibloft\/?/, ""));
    // No room left: said without waiting for the end of the copy.
    if (full && req.method === "PUT") return void req.once("data", () => res.writeHead(507, { connection: "close" }).end());
    const chunks: Buffer[] = [];
    req.on("data", (c) => chunks.push(c));
    req.on("end", () => {
      if (req.method === "MKCOL") return res.writeHead(405).end();
      if (req.method === "PUT") return (files.set(name, Buffer.concat(chunks)), res.writeHead(201).end());
      if (req.method === "DELETE") return (files.delete(name), res.writeHead(204).end());
      if (req.method === "PROPFIND") {
        const hrefs = ["/dav/Nibloft/", ...[...files.keys(), "notes.txt"].map((n) => `/dav/Nibloft/${encodeURIComponent(n)}`)];
        return res
          .writeHead(207)
          .end(`<d:multistatus xmlns:d="DAV:">${hrefs.map((h) => `<d:response><d:href>${h}</d:href></d:response>`).join("")}</d:multistatus>`);
      }
      res.writeHead(400).end();
    });
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", r));
  return { url: `http://127.0.0.1:${(server.address() as AddressInfo).port}/dav/Nibloft`, files, seen, close: () => server.close() };
}

describe("automatic backup copies", () => {
  let server: DiskInstance;

  beforeEach(async () => {
    server = await DiskInstance.prepare("nibloft-backups-test-");
  });

  beforeEach(async () => {
    app = await server.start();
    boris = await setupAdmin(app);
  });

  afterEach(() => server?.dispose());

  const run = async () => (await boris.post("/api/admin/backups/run")).json().schedule;

  // Each backup copies the whole database, so each run has a hook of its own.
  describe("in a folder, after three days", () => {
    let dir: string;
    let due: Date;

    beforeEach(async () => {
      dir = path.join(server.root, "copies");
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, "other.txt"), "not ours");
      const res = await schedule({ type: "folder", path: dir });
      expect(res.statusCode).toBe(200);
      const s = res.json().schedule;
      expect(s).toMatchObject({ enabled: true, keep: 2, lastRunAt: null });
      due = new Date(s.nextRunAt);
      expect(due.toLocaleTimeString("en-GB", { timeZone: "Europe/Paris" })).toBe("03:00:00");

      await app.backups.tick(new Date(due.getTime() - 60_000));
      expect(fs.readdirSync(dir)).toEqual(["other.txt"]);
    });

    for (const day of [0, 1, 2]) beforeEach(() => app.backups.tick(new Date(due.getTime() + day * 86_400_000 + 60_000)));

    it("are made at the scheduled time, keeping the last ones", async () => {
      const after = (await boris.get("/api/admin/backups/schedule")).json().schedule;
      expect(after.lastError).toBeNull();
      expect(after.lastSize).toBeGreaterThan(100);
      const copies = fs.readdirSync(dir).filter((n) => n.endsWith(".zip"));
      expect(copies).toHaveLength(2);
      expect(copies[1]).toBe(after.lastName);
      expect(fs.existsSync(path.join(dir, "other.txt"))).toBe(true);
      expect(fs.readFileSync(path.join(dir, copies[0]!)).subarray(0, 2).toString()).toBe("PK");
    });
  });

  it("close the copy when WebDAV refuses it before its end", async () => {
    // Node 26 closes it by itself, earlier versions don't.
    const dav = await fakeDav(undefined, true);
    const opened = vi.spyOn(fs, "createReadStream");
    try {
      fs.mkdirSync(path.join(app.config.dataDir, "icons"), { recursive: true });
      fs.writeFileSync(path.join(app.config.dataDir, "icons", "large"), randomBytes(8 * 1024 * 1024));
      await schedule({ type: "webdav", url: dav.url, username: "boris", password: "app-pass" });
      expect((await run()).lastError).not.toBeNull();
      const copy = () =>
        opened.mock.calls.flatMap(([file], i) => (/nibloft-backup-.*\.part$/.test(String(file)) ? [opened.mock.results[i]!.value as fs.ReadStream] : []));
      expect(copy()).toHaveLength(1);
      await vi.waitFor(() => expect(copy()[0]!.closed).toBe(true));
    } finally {
      opened.mockRestore();
      dav.close();
    }
  });

  describe("sent to WebDAV", () => {
    let dav: Awaited<ReturnType<typeof fakeDav>>;
    let first: BackupSchedule;
    let afterFirst: Map<string, Buffer>;
    let kept: BackupSchedule;
    let refused: BackupSchedule;

    beforeEach(async () => {
      dav = await fakeDav();
      expect((await schedule({ type: "webdav", url: dav.url, username: "boris" })).statusCode).toBe(400);
      expect((await schedule({ type: "webdav", url: dav.url, username: "boris", password: "app-pass" })).statusCode).toBe(200);
      const got = (await boris.get("/api/admin/backups/schedule")).json().schedule;
      expect(got.destination).toEqual({ type: "webdav", url: dav.url, username: "boris", hasPassword: true });
      expect(JSON.stringify(got)).not.toContain("app-pass");

      // Old copies beyond "keep" go; other files stay.
      dav.files.set("nibloft-backup-2020-01-01-0300.zip", Buffer.from("old"));
      dav.files.set("nibloft-backup-2020-01-02-0300.zip", Buffer.from("old"));
    });

    beforeEach(async () => {
      first = await run();
      afterFirst = new Map(dav.files);
    });

    beforeEach(async () => {
      // Saving without the password keeps it.
      expect((await schedule({ type: "webdav", url: dav.url, username: "boris" }, { keep: 5 })).statusCode).toBe(200);
      kept = await run();
    });

    beforeEach(async () => {
      await schedule({ type: "webdav", url: dav.url, username: "boris", password: "wrong" });
      refused = await run();
    });

    afterEach(() => dav?.close());

    it("replace old ones, go on with the saved password, and say what went wrong with another", () => {
      expect(first.lastError).toBeNull();
      expect([...afterFirst.keys()].sort()).toEqual(["nibloft-backup-2020-01-02-0300.zip", first.lastName]);
      expect(afterFirst.get(first.lastName!)!.subarray(0, 2).toString()).toBe("PK");
      expect(kept.lastError).toBeNull();
      expect(refused.lastError).toMatch(/401/);
    });
  });

  it("goes on backing up to the old destination after a refused or failed save, and never sends its password to the new one", async () => {
    const [first, second] = [await fakeDav(), await fakeDav("boris:fresh")];
    const moved = { type: "webdav", url: second.url, username: "boris" };
    try {
      expect((await schedule({ ...moved, url: first.url, password: "app-pass" })).statusCode).toBe(200);
      expect((await schedule(moved)).statusCode).toBe(400);
      expect(await run()).toMatchObject({ lastError: null, destination: { url: first.url } });

      app.db.$client.exec("CREATE TRIGGER refuse_backups BEFORE UPDATE OF secret ON backup_schedules BEGIN SELECT RAISE(ABORT, 'synthetic failure'); END");
      expect((await schedule({ ...moved, password: "fresh" })).statusCode).toBe(500);
      expect(await run()).toMatchObject({ lastError: null, destination: { url: first.url } });
      expect([...first.seen]).toEqual([basic("boris:app-pass")]);
      expect(second.seen.size).toBe(0);

      app.db.$client.exec("DROP TRIGGER refuse_backups");
      expect((await schedule({ ...moved, password: "fresh" })).statusCode).toBe(200);
      const last = await run();
      expect(last).toMatchObject({ lastError: null, destination: { url: second.url } });
      expect([...second.files.keys()]).toEqual([last.lastName]);
      expect([...second.seen]).toEqual([basic("boris:fresh")]);
    } finally {
      first.close();
      second.close();
    }
    // Three full backups: slow on a busy computer.
  }, 30_000);
});

describe("the automatic backup settings", () => {
  beforeEach(async () => {
    app = await makeApp();
    boris = await setupAdmin(app);
  });

  const SAVED = { type: "webdav", url: "https://dav.example.test/remote.php/dav/files/boris/Nibloft", username: "boris" };
  const stored = () => app.db.$client.prepare("SELECT * FROM backup_schedules").get();
  const changes = () => app.db.$client.prepare("SELECT count(*) FROM audit_events WHERE action = 'settings.changed'").pluck().get();

  it.each([
    ["server", { url: SAVED.url.replace("dav.example.test", "other.example.test") }],
    ["port", { url: SAVED.url.replace("dav.example.test", "dav.example.test:8443") }],
    ["protocol", { url: SAVED.url.replace("https:", "http:") }],
    ["folder", { url: `${SAVED.url}/Other` }],
    ["letter case in the path", { url: SAVED.url.replace("Nibloft", "nibloft") }],
    ["query", { url: `${SAVED.url}?share=1` }],
    ["user", { username: "someone-else" }],
  ])("doesn't carry the saved WebDAV password over to another %s", async (_what, change) => {
    expect((await schedule({ ...SAVED, password: "app-pass" })).statusCode).toBe(200);
    const before = stored();
    const audited = changes();
    for (const destination of [
      { ...SAVED, ...change },
      { ...SAVED, ...change, password: "" },
    ]) {
      const refused = await schedule(destination, { frequency: "weekly", time: "05:00", keep: 9 });
      expect(refused.statusCode).toBe(400);
      expect(refused.json()).toMatchObject({ error: "password_required", message: tIn("fr", "backup.passwordAgain") });
      expect(stored()).toEqual(before);
    }
    expect(changes()).toBe(audited);
    const saved = (await schedule({ ...SAVED, ...change, password: "fresh" })).json().schedule;
    expect(saved.destination).toEqual({ ...SAVED, ...change, hasPassword: true });
    expect(stored()).not.toMatchObject({ secret: (before as { secret: string }).secret });
  });

  it("keeps the saved WebDAV password for the same folder and user, and none after a server folder", async () => {
    await schedule({ ...SAVED, password: "app-pass" });
    const { secret } = stored() as { secret: string };
    // Everything but the destination may change, and the address may be written another way.
    for (const url of [
      SAVED.url,
      ` ${SAVED.url} `,
      `${SAVED.url}/`,
      SAVED.url.replace("https://dav", "HTTPS://DAV"),
      SAVED.url.replace(".test", ".test:443"),
    ]) {
      const saved = await schedule({ ...SAVED, url, username: " boris " }, { enabled: false, frequency: "weekly", weekday: 3, time: "05:00", keep: 9 });
      expect(saved.json().schedule).toMatchObject({ enabled: false, keep: 9, destination: { url: url.trim(), username: "boris", hasPassword: true } });
      expect(stored()).toMatchObject({ secret });
    }
    expect((await schedule({ type: "folder", path: "/backups" })).statusCode).toBe(200);
    const folder = stored();
    expect(folder).toMatchObject({ secret: null });
    expect((await schedule(SAVED)).json()).toMatchObject({ error: "password_required", message: tIn("fr", "backup.passwordRequired") });
    expect(stored()).toEqual(folder);
  });

  it("is for administrators only", async () => {
    const alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "alice-password" });
    expect((await alice.get("/api/admin/backups/schedule")).statusCode).toBe(403);
    expect((await boris.get("/api/admin/backups/schedule")).json().schedule).toBeNull();
  });
});
