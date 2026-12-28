import { removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import { randomUUID } from "node:crypto";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { mobileCommandBatchSchema } from "@nibloft/shared";
import type { FastifyInstance } from "fastify";
import { expect, it, vi } from "vitest";
import { buildApp } from "../src/app.js";
import { openDb } from "../src/db/index.js";
import { createCommandStore } from "../src/mobile/commands/store.js";
import { deviceCredential } from "../src/mobile/sessions/store.js";
import { Client, makeApp, setupAdmin } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

// Longer limits: this file is known to stop at the usual ones when several test suites run on the machine at once.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

async function queuedEffect() {
  const app = await makeApp();
  const client = await setupAdmin(app);
  const workspaceId = await client.personalWorkspace();
  const token = await signInDevice(new Client(app), client);
  const database = (await client.post("/api/databases", { workspaceId, title: "Effects" })).json().database.id;
  const automation = await client.post(`/api/databases/${database}/automations`, {
    trigger: { type: "row_added" },
    steps: [{ type: "webhook", url: "https://example.test/receipt" }],
  });
  expect(automation.statusCode).toBe(200);
  const generation = app.db.$client.prepare("SELECT incarnation FROM sync_instance").pluck().get();
  const row = randomUUID();
  const id = Date.now().toString(16).padStart(12, "0");
  const batch = mobileCommandBatchSchema.parse({
    incarnation: generation,
    commands: [
      {
        type: "row.create",
        id: `${id.slice(0, 8)}-${id.slice(8)}-7000-8000-012345678901`,
        dependsOn: [],
        base: {},
        payload: { id: row, databaseId: database, values: {} },
      },
    ],
  });
  const principal = deviceCredential(app.db, token.access_token).principal!;
  expect(
    createCommandStore(app.db, app.config.appSecret).execute(batch, () => ({
      userId: principal.user.id,
      sessionId: principal.sessionId,
    })).result.outcomes,
  ).toMatchObject([{ outcome: "applied" }]);
  return { app, token, batch, row, automationId: automation.json().automation.id };
}

const pending = (app: FastifyInstance) => app.db.$client.prepare("SELECT count(*) FROM mobile_command_effects").pluck().get();

it("claims delivery once across a second dispatch attempt and a restart during the claim", async () => {
  const { app, token, batch, row } = await queuedEffect();
  const dir = mkdtempSync(join(tmpdir(), "nibloft-claimed-effects-"));
  const file = join(dir, "effects.db");
  const instances: FastifyInstance[] = [];
  let release!: () => void;
  const interrupted = new Promise<void>((resolve) => {
    release = resolve;
  });
  try {
    expect(pending(app)).toBe(1);
    await app.db.$client.backup(file);
    const start = async () => {
      const instance = await buildApp({ db: openDb(file), config: { ...app.config, dataDir: dir } });
      instances.push(instance);
      return instance;
    };
    const first = await start();
    const delivery = vi.spyOn(first.automations, "runCommandEvent").mockImplementation(() => interrupted);
    const live = vi.spyOn(first.liveEvents, "rowCreated");
    await first.ready();
    await vi.waitFor(() => expect(delivery).toHaveBeenCalledTimes(1));
    expect(live).toHaveBeenCalledExactlyOnceWith(row);
    expect(pending(first)).toBe(0);

    const other = await start();
    const duplicate = vi.spyOn(other.automations, "runCommandEvent").mockResolvedValue();
    const duplicateLive = vi.spyOn(other.liveEvents, "rowCreated");
    await other.ready();
    const replay = await new Client(other).post("/api/mobile/v1/commands", batch, bearer(token.access_token));
    expect(replay.statusCode).toBe(200);
    expect(replay.json().outcomes).toMatchObject([{ outcome: "applied" }]);
    // The effect was claimed before the first process finished; the new process sees the durable claim.
    expect(pending(other)).toBe(0);
    expect(duplicate).not.toHaveBeenCalled();
    expect(duplicateLive).not.toHaveBeenCalled();
    expect(delivery).toHaveBeenCalledTimes(1);
  } finally {
    release();
    for (const instance of instances.reverse()) {
      await instance.close();
      instance.db.$client.close();
    }
    await app.close();
    app.db.$client.close();
    removeTestTempDirSync(dir);
  }
});

it.each(["restore", "edited automation"])("dispatch discards stale work after %s", async (change) => {
  const { app, row, automationId } = await queuedEffect();
  const dir = mkdtempSync(join(tmpdir(), "nibloft-stale-effects-"));
  let restarted: FastifyInstance | undefined;
  try {
    expect(pending(app)).toBe(1);
    if (change === "restore") {
      app.db.$client.prepare("UPDATE sync_instance SET rotate_on_start = 1").run();
    } else {
      app.db.$client.prepare("UPDATE automations SET name = 'Edited automation' WHERE id = ?").run(automationId);
    }
    const file = join(dir, "effects.db");
    await app.db.$client.backup(file);
    restarted = await buildApp({ db: openDb(file), config: { ...app.config, dataDir: dir } });
    const hint = vi.spyOn(restarted.liveEvents, "rowCreated");
    await restarted.ready();
    await vi.waitFor(() => expect(pending(restarted!)).toBe(0));
    await restarted.automations.idle();
    expect(restarted.db.$client.prepare("SELECT count(*) FROM automation_runs").pluck().get()).toBe(0);
    expect(restarted.db.$client.prepare("SELECT count(*) FROM pages WHERE id = ?").pluck().get(row)).toBe(1);
    if (change === "restore") expect(hint).not.toHaveBeenCalled();
    else expect(hint).toHaveBeenCalledExactlyOnceWith(row);
  } finally {
    await restarted?.close();
    restarted?.db.$client.close();
    await app.close();
    app.db.$client.close();
    removeTestTempDirSync(dir);
  }
});
