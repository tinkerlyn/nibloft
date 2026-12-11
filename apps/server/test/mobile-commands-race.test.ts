import { removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import { randomBytes, randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Worker } from "node:worker_threads";
import { mobileCommandBatchSchema } from "@nibloft/shared";
import { expect, it } from "vitest";
import { openDb } from "../src/db/index.js";
import { Client, makeApp, setupAdmin } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

function uuidAt(time: number) {
  const clock = time.toString(16).padStart(12, "0");
  const e = randomBytes(9).toString("hex");
  return `${clock.slice(0, 8)}-${clock.slice(8)}-7${e.slice(0, 3)}-8${e.slice(3, 6)}-${e.slice(6)}`;
}

const raceRuns = Number(process.env.NIBLOFT_COMMAND_RACE_RUNS ?? 3);
if (!Number.isSafeInteger(raceRuns) || raceRuns < 1) throw new Error("NIBLOFT_COMMAND_RACE_RUNS must be a positive integer.");

it.each(Array.from({ length: raceRuns }, (_, index) => index + 1))(
  "R%i: six connections, create + dependent edit, exactly one application",
  async () => {
    const app = await makeApp();
    const admin = await setupAdmin(app);
    const anon = new Client(app);
    const workspaceId = await admin.personalWorkspace();
    const token = await signInDevice(anon, admin);
    const incarnation = (await anon.request("GET", "/api/mobile/v1/catalog/snapshot", undefined, bearer(token.access_token))).json().watermark.incarnation;
    const db = (await admin.post("/api/databases", { workspaceId, title: "D" })).json().database;
    const prop = (await admin.post(`/api/databases/${db.id}/properties`, { name: "T", type: "text" })).json().property.id;
    const rowId = randomUUID();
    const c1 = { id: uuidAt(Date.now()), type: "row.create", payload: { id: rowId, databaseId: db.id, values: {} }, base: {}, dependsOn: [] };
    const c2 = {
      id: uuidAt(Date.now() + 1),
      type: "row.setCells",
      payload: { id: rowId, databaseId: db.id, values: { [prop]: "once" } },
      base: { [`p:${prop}`]: { commandId: c1.id } },
      dependsOn: [c1.id],
    };
    const batch = mobileCommandBatchSchema.parse({ incarnation, commands: [c2, c1] });
    const dir = mkdtempSync(join(tmpdir(), "nibloft-review-race-"));
    const file = join(dir, "race.db");
    await app.db.$client.backup(file);
    const gate = new SharedArrayBuffer(4);
    const workers: Worker[] = [];
    try {
      const ready: Promise<unknown>[] = [];
      const replies: Promise<{ applied: boolean; result: unknown }>[] = [];
      for (let i = 0; i < 6; i++) {
        const w = new Worker(new URL("./mobile-commands-worker.ts", import.meta.url), {
          execArgv: ["--import", "tsx"],
          workerData: { file, gate, batch, secret: app.config.appSecret, access: token.access_token },
        });
        workers.push(w);
        ready.push(
          new Promise((resolve, reject) => {
            w.once("message", resolve);
            w.once("error", reject);
          }),
        );
        replies.push(
          new Promise((resolve, reject) => {
            w.on("message", (message) => {
              if (message !== "ready") resolve(message);
            });
            w.once("error", reject);
          }),
        );
      }
      const result = Promise.all(replies);
      void result.catch(() => {});
      await Promise.all(ready);
      Atomics.store(new Int32Array(gate), 0, 1);
      Atomics.notify(new Int32Array(gate), 0);
      const results = await result;
      expect(results.filter((r) => r.applied)).toHaveLength(1);
      for (const r of results) expect(r.result).toEqual(results[0]!.result);
      const check = openDb(file);
      const one = (s: string, ...p: unknown[]) =>
        check.$client
          .prepare(s)
          .pluck()
          .get(...p);
      expect(one("SELECT count(*) FROM pages WHERE id = ?", rowId)).toBe(1);
      expect(one("SELECT count(*) FROM sync_changes WHERE entity_id = ?", rowId)).toBe(2);
      expect(one("SELECT count(*) FROM mobile_command_receipts")).toBe(2);
      expect(one("SELECT count(*) FROM mobile_command_effects")).toBe(1);
      check.$client.close();
    } finally {
      await Promise.all(workers.map((w) => w.terminate()));
      removeTestTempDirSync(dir);
      await app.close();
      app.db.$client.close();
    }
  },
  60_000,
);
