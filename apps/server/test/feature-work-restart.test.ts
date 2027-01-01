/** What a feature for spaces does by itself, in a server as it runs everywhere, which is killed while it is at work. */
import { spawn } from "node:child_process";
import { once } from "node:events";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import { afterEach, expect, it, vi } from "vitest";
import { makeTestTempDir, removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import { setupAdmin } from "./helpers.js";
import { makeProbeApp, writeManifest } from "./space-feature-fixture.js";

const folders: string[] = [];
const folder = (name: string) => {
  const dir = makeTestTempDir(name);
  folders.push(dir);
  return dir;
};
afterEach(() => folders.splice(0).forEach((dir) => removeTestTempDirSync(dir)));

it("killed three times during the work: everything is done once, and only where the feature is on", { timeout: 180_000 }, async () => {
  const app = await makeProbeApp({ routes: [], rounds: [], delivered: [] });
  const boris = await setupAdmin(app);
  const ok = async (method: string, url: string, body?: object) => {
    const answer = await boris.request(method, url, body);
    expect(answer.statusCode, answer.body).toBe(200);
    return answer.json();
  };
  const fill = async (name: string) => {
    const { id } = (await ok("POST", "/api/workspaces", { name })).workspace;
    const database = (await ok("POST", "/api/databases", { workspaceId: id, title: "Items" })).database.id as string;
    const type = (
      await ok("POST", `/api/databases/${database}/properties`, { name: "Type", type: "select", config: { options: [{ id: "bug", name: "Bug" }] } })
    ).property.id;
    await ok("PUT", `/api/databases/${database}/properties/${type}/meaning`, { meaning: ["tracker.type"] });
    return { id: id as string, database };
  };
  await ok("PATCH", "/api/admin/plugins/probe", { enabled: true });
  const [on, off] = [await fill("On"), await fill("Off")];
  await ok("PATCH", `/api/workspaces/${on.id}/features/probe`, { enabled: true });
  app.db.$client.exec("DELETE FROM feature_timers; CREATE TABLE probe_done (kind TEXT, page TEXT)");
  const dataDir = folder("killed-feature-");
  fs.writeFileSync(path.join(dataDir, "nibloft.db"), app.db.$client.serialize());
  const { appSecret, appUrl } = app.config;
  await app.close();
  const plugins = folder("probe-plugins-");
  writeManifest(plugins);

  const onDisk = <T>(work: (db: Database.Database) => T) => {
    const db = new Database(path.join(dataDir, "nibloft.db"));
    try {
      return work(db);
    } finally {
      db.close();
    }
  };
  const count = (sql: string) => onDisk((db) => db.prepare(`SELECT count(*) FROM ${sql}`).pluck().get() as number);
  const rounds = () => count("probe_done WHERE kind = 'timer.probe-round'");
  const { PATH = "", HOME = "", TMPDIR = "" } = process.env;
  const run = async (work: (send: (method: string, url: string, body: object) => Promise<any>) => Promise<void>, end: NodeJS.Signals) => {
    const child = spawn(process.execPath, ["--import", "tsx", "--import", "./test/fixtures/probe-server.ts", "src/index.ts"], {
      cwd: fileURLToPath(new URL("..", import.meta.url)),
      env: {
        ...{ PATH, HOME, TMPDIR, HOST: "127.0.0.1", PORT: "0", DATA_DIR: dataDir, DEMO_PAGE: "false", UPDATE_CHECK: "false" },
        ...{ APP_SECRET: appSecret, APP_URL: appUrl, BUILTIN_PLUGINS_DIR: plugins },
      },
      stdio: ["ignore", "pipe", "pipe"],
    });
    const exited = once(child, "exit");
    let output = "";
    for (const stream of [child.stdout, child.stderr]) stream.on("data", (chunk) => (output += String(chunk)));
    try {
      const address = await vi.waitFor(
        () => {
          const found = /Server listening at (http:\/\/127\.0\.0\.1:\d+)/.exec(output)?.[1];
          if (!found) throw new Error(`Not listening yet: ${output}`);
          return found;
        },
        { timeout: 50_000, interval: 50 },
      );
      await work(async (method, url, body) => {
        const res = await fetch(address + url, { method, headers: { cookie: boris.cookie, "content-type": "application/json" }, body: JSON.stringify(body) });
        expect(res.status, output).toBe(200);
        return res.json();
      });
    } finally {
      child.kill(end);
      await exited;
    }
  };

  const made: string[] = [];
  let interrupted = 0;
  for (let n = 1; n <= 3; n++) {
    await run(async (send) => {
      // The timer came due while the server was off: one round at each start.
      await vi.waitFor(() => expect(rounds()).toBe(n), { timeout: 20_000, interval: 50 });
      for (let i = 0; i < 20; i++) made.push((await send("POST", `/api/databases/${on.database}/rows`, { title: `${n} ${i}` })).row.id);
      await send("POST", `/api/databases/${off.database}/rows`, { title: "Not here" });
    }, "SIGKILL");
    interrupted += count("event_deliveries WHERE state = 'waiting'");
    // Overdue many times over. And what was at work when it was killed is taken again once its minute is over: that minute is over.
    onDisk((db) => db.exec("UPDATE feature_timers SET next_at = 0; UPDATE event_deliveries SET next_at = 0 WHERE state = 'waiting'"));
  }
  expect(interrupted).toBeGreaterThan(0);
  await run(async () => {
    await vi.waitFor(() => expect([rounds(), count("event_deliveries WHERE state = 'waiting'")]).toEqual([4, 0]), { timeout: 30_000, interval: 100 });
  }, "SIGTERM");
  const pages = (kind: string) => onDisk((db) => db.prepare("SELECT page FROM probe_done WHERE kind = ? ORDER BY page").pluck().all(kind));
  // Each once, for those of the one space and for no others.
  for (const kind of ["row.created", "job.probe-job"]) expect(pages(kind), kind).toEqual([...made].sort());
  expect(count("event_deliveries WHERE state = 'given_up'")).toBe(0);
});
