import { removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import { randomBytes } from "node:crypto";
import { mobileCommandResultsSchema, mobileCommandRevisionSchema, type MobileCommandTarget } from "@nibloft/shared";
import type { FastifyInstance } from "fastify";
import { expect, it, onTestFinished, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { loadConfig } from "../src/config.js";
import { openDb } from "../src/db/index.js";
import { Client, setupAdmin } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

// Longer limits: this file is known to stop at the usual ones when several test suites run on the machine at once.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const here = path.dirname(new URL(import.meta.url).pathname);
const migrations = path.join(here, "../migrations");

function uuidAt(time: number) {
  const clock = time.toString(16).padStart(12, "0");
  const e = randomBytes(9).toString("hex");
  return `${clock.slice(0, 8)}-${clock.slice(8)}-7${e.slice(0, 3)}-8${e.slice(3, 6)}-${e.slice(6)}`;
}

async function start(file: string, dataDir: string) {
  const config = loadConfig({
    APP_SECRET: "test-secret-0123456789",
    APP_URL: "http://localhost:3000",
    DATA_DIR: dataDir,
    DEMO_PAGE: "false",
    UPDATE_CHECK: "false",
  });
  return buildApp({ db: openDb(file), config });
}

it("upgrade: data created before 0028 works with the new commands afterwards, and a re-run is a no-op", async () => {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), "nibloft-database-command-upgrade-"));
  onTestFinished(() => removeTestTempDirSync(tmp));
  const old = path.join(tmp, "migrations");
  fs.cpSync(migrations, old, { recursive: true });
  for (const f of fs.readdirSync(path.join(old, "mobile"))) if (f.startsWith("0028")) fs.rmSync(path.join(old, "mobile", f));
  const journal = JSON.parse(fs.readFileSync(path.join(old, "mobile/journal.json"), "utf8")).filter((t: string) => !t.startsWith("0028"));
  fs.writeFileSync(path.join(old, "mobile/journal.json"), JSON.stringify(journal));
  const file = path.join(tmp, "data", "db.sqlite");
  const dataDir = path.join(tmp, "data");
  fs.mkdirSync(dataDir, { recursive: true });

  const previous = process.env.MIGRATIONS_DIR;
  let app: FastifyInstance;
  try {
    process.env.MIGRATIONS_DIR = old;
    app = await start(file, dataDir);
  } finally {
    if (previous === undefined) delete process.env.MIGRATIONS_DIR;
    else process.env.MIGRATIONS_DIR = previous;
  }
  expect(app.db.$client.prepare("SELECT count(*) FROM sqlite_master WHERE name = 'mobile_database_view_fields'").pluck().get()).toBe(0);
  let owner = await setupAdmin(app);
  const space = await owner.personalWorkspace();
  const db = (await owner.post("/api/databases", { workspaceId: space, title: "Old" })).json().database.id as string;
  const sel = (
    await owner.post(`/api/databases/${db}/properties`, {
      name: "S",
      type: "select",
      config: {
        options: [
          { id: "a", name: "A", color: "gray" },
          { id: "b", name: "B", color: "gray" },
        ],
      },
    })
  ).json().property.id as string;
  expect((await owner.post(`/api/databases/${db}/rows`, { title: "R1", values: { [sel]: "a" } })).statusCode).toBe(200);
  const r2 = (await owner.post(`/api/databases/${db}/rows`, { title: "R2", values: { [sel]: "b" } })).json().row.id as string;
  const viewId = (await owner.get(`/api/databases/${db}`)).json().database.views[0].id as string;
  const cookie = owner.cookie;
  await app.close();
  app.db.$client.close();

  app = await start(file, dataDir);
  try {
    expect(app.db.$client.prepare("SELECT count(*) FROM _nibloft_mobile_migrations WHERE tag LIKE '0028%'").pluck().get()).toBe(2);
    owner = new Client(app);
    owner.cookie = cookie;
    const anon = new Client(app);
    const headers = bearer((await signInDevice(anon, owner)).access_token);
    const incarnation = (await anon.request("GET", "/api/mobile/v1/catalog/snapshot", undefined, headers)).json().watermark.incarnation as string;
    const revise = async (id: string, q: Record<string, string>) => {
      const res = await anon.request("GET", `/api/mobile/v1/commands/revisions?${new URLSearchParams({ id, ...q })}`, undefined, headers);
      expect(res.statusCode, res.body).toBe(200);
      return mobileCommandRevisionSchema.parse(res.json());
    };
    const send = async (commands: unknown[]) => {
      const res = await anon.post("/api/mobile/v1/commands", { incarnation, commands }, headers);
      expect(res.statusCode, res.body).toBe(200);
      return mobileCommandResultsSchema.parse(res.json()).outcomes;
    };
    const b = (s: MobileCommandTarget, ...f: string[]) => Object.fromEntries(f.map((x) => [x, s.fields[x]!.revision]));
    const cmd = (type: string, payload: unknown, base = {}) => ({ id: uuidAt(Date.now()), type, payload, base, dependsOn: [] });

    // stale destructive base on a pre-existing column: a browser cell edit after capture must conflict
    const prop = await revise(sel, { kind: "property", databaseId: db });
    expect((await owner.patch(`/api/databases/${db}/rows/${r2}`, { values: { [sel]: "a" } })).statusCode).toBe(200);
    expect(
      (
        await send([
          cmd("property.update", { id: sel, databaseId: db, config: { options: [{ id: "a", name: "A", color: "gray" }] } }, b(prop, "property", "cells")),
        ])
      )[0],
    ).toMatchObject({ outcome: "conflicted" });
    const prop2 = await revise(sel, { kind: "property", databaseId: db });
    expect(
      (
        await send([
          cmd("property.update", { id: sel, databaseId: db, config: { options: [{ id: "a", name: "A", color: "gray" }] } }, b(prop2, "property", "cells")),
        ])
      )[0],
    ).toMatchObject({ outcome: "applied" });

    // pre-existing view: its changes are counted; a name that was changed back is as it was seen, another one conflicts
    const v = await revise(viewId, { kind: "view", databaseId: db });
    const name = (await owner.get(`/api/databases/${db}`)).json().database.views[0].name;
    expect((await owner.patch(`/api/databases/${db}/views/${viewId}`, { name: "Tmp" })).statusCode).toBe(200);
    expect((await owner.patch(`/api/databases/${db}/views/${viewId}`, { name })).statusCode).toBe(200);
    expect((await revise(viewId, { kind: "view", databaseId: db })).fields.name!.revision).not.toBe(v.fields.name!.revision);
    const rename = async (to: string) => (await send([cmd("view.update", { id: viewId, databaseId: db, name: to }, b(v, "name"))]))[0];
    expect(await rename("Device")).toMatchObject({ outcome: "applied" });
    expect(await rename("Late")).toMatchObject({ outcome: "conflicted", current: { fields: { name: { value: "Device" } } } });

    // pre-existing row and property order
    const pos = await revise(r2, { kind: "rowPosition", databaseId: db });
    expect((await send([cmd("row.move", { id: r2, databaseId: db, after: null }, b(pos, "position"))]))[0]).toMatchObject({ outcome: "applied" });
    const order = await revise(db, { kind: "propertyOrder" });
    const ids = (order.fields.order!.value as string[]).slice().reverse();
    expect((await send([cmd("properties.reorder", { id: db, propertyIds: ids }, b(order, "order"))]))[0]).toMatchObject({ outcome: "applied" });
  } finally {
    await app.close();
    app.db.$client.close();
  }
  // re-run the migrations on the upgraded file
  const again = openDb(file);
  expect(again.$client.prepare("SELECT count(*) FROM _nibloft_mobile_migrations WHERE tag LIKE '0028%'").pluck().get()).toBe(2);
  expect(again.$client.pragma("foreign_key_check")).toEqual([]);
  again.$client.close();
});
