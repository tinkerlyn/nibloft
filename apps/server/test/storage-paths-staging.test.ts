import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import path from "node:path";
import { mobileAssetFinalizeResponse, mobileAssetStageResponse, type MobileAssetStageInput } from "@nibloft/shared";
import { eq, sql } from "drizzle-orm";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, expect, it, vi } from "vitest";
import { removeTestTempDir } from "../../../scripts/test-temp.mjs";
import { timeOrderedId } from "../src/audit.js";
import { attachments, teams, workspaceOwnership } from "../src/db/schema.js";
import { storageReservations } from "../src/db/storage-schema.js";
import { fileStore } from "../src/files.js";
import { mobileGeneration } from "../src/mobile/commands/generation.js";
import { patchPolicy, type PolicyScope } from "../src/policy.js";
import { storageUsage } from "../src/storage-quota.js";
import { catalogSpace, ok } from "./fixtures/mobile-catalog.js";
import { Client, makeApp, setupAdmin } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

// Longer limits: this file is known to stop at the usual ones when several test suites run on the machine at once.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const uploads = "/api/mobile/v1/assets/uploads";
const bytes = Buffer.from("staged attachment");
const instance = { kind: "instance" } satisfies PolicyScope;
const empty = { usedBytes: 0, reservedBytes: 0 };
const held = { ...empty, reservedBytes: bytes.length };
const committed = { ...empty, usedBytes: bytes.length };
let app: FastifyInstance | undefined;

afterEach(async () => {
  vi.restoreAllMocks();
  if (!app) return;
  await app.close();
  app.db.$client.close();
  await removeTestTempDir(app.config.dataDir);
  app = undefined;
});

function storageLimit(response: LightMyRequestResponse) {
  expect(response.statusCode, response.body).toBe(413);
  expect(response.json()).toMatchObject({ error: "storage_limit" });
}

async function setup() {
  const server = (app = await makeApp());
  const { db } = server;
  const browser = await setupAdmin(server);
  const account = { kind: "account", id: await browser.id() } satisfies PolicyScope;
  const source = await browser.personalWorkspace();
  const pageId = await browser.createPage(source, "Page with a pending upload");
  const device = new Client(server);
  const headers = bearer((await signInDevice(device, browser)).access_token);
  const incarnation = mobileGeneration(db);
  const store = fileStore(server.config.dataDir);
  const usage = (scope: PolicyScope) => storageUsage(db, scope);
  const query = (stageId: string) => new URLSearchParams({ incarnation, stageId });
  const spools = () => fs.readdir(path.join(server.config.dataDir, ".mobile-stages"));

  async function teamSpace(name: string) {
    const workspaceId = await catalogSpace(browser, name);
    const team = { kind: "team", id: randomUUID() } satisfies PolicyScope;
    db.insert(teams).values({ id: team.id, name }).run();
    db.insert(workspaceOwnership).values({ workspaceId, teamId: team.id }).run();
    return { workspaceId, team };
  }

  function move(workspaceId: string) {
    return browser.post(`/api/pages/${pageId}/move`, { parentId: null, workspaceId });
  }

  async function stage(legacy = false) {
    const input: MobileAssetStageInput = {
      incarnation,
      requestId: timeOrderedId(),
      target: { kind: "attachment", pageId },
      filename: "pending.txt",
      mediaType: "text/plain",
      size: bytes.length,
      sha256: createHash("sha256").update(bytes).digest("hex"),
    };
    const start = () => device.post(uploads, input, headers);
    const response = await start();
    expect(response.statusCode, response.body).toBe(201);
    const { stageId } = mobileAssetStageResponse.parse(response.json());
    if (legacy) {
      // Migration 0071 created the reservation table without backfilling existing stage rows.
      db.delete(storageReservations).where(eq(storageReservations.id, stageId)).run();
    }
    const chunk = (offset: number, part: Buffer) => {
      const params = query(stageId);
      params.set("offset", String(offset));
      return device.request("PATCH", `${uploads}?${params}`, part, { ...headers, "content-type": "application/octet-stream" });
    };
    const status = () => device.request("GET", `${uploads}?${query(stageId)}`, undefined, headers);
    const requestId = timeOrderedId();
    const finalize = () => device.post(`${uploads}/finalize`, { incarnation, stageId, requestId }, headers);
    return { start, status, chunk, finalize };
  }

  async function expectSettled(fileIds: string[]) {
    expect(db.get(sql`SELECT 1 FROM mobile_asset_stages`)).toBeUndefined();
    expect(db.select().from(storageReservations).all()).toEqual([]);
    expect(await spools()).toEqual([]);
    expect(
      db
        .select({ id: attachments.id })
        .from(attachments)
        .all()
        .map(({ id }) => id),
    ).toEqual(fileIds);
    const stored: string[] = [];
    for await (const { id } of store.list()) stored.push(id);
    expect(stored).toEqual(fileIds);
  }

  return { db, browser, account, pageId, store, teamSpace, move, usage, stage, expectSettled };
}

it.each([
  { name: "unconfigured quotas", legacy: false, limited: false },
  { name: "exact capacity", legacy: false, limited: true },
  { name: "exact capacity with a legacy stage", legacy: true, limited: true },
])("finalizes a moved attachment with $name and replays its receipts", async ({ legacy, limited }) => {
  const f = await setup();
  const { workspaceId, team } = await f.teamSpace("Destination");
  if (limited) {
    patchPolicy(f.db, instance, 0, { limits: { storageBytes: bytes.length } });
    patchPolicy(f.db, team, 0, { limits: { storageBytes: bytes.length } });
  }
  const stage = await f.stage(legacy);
  expect(ok(await stage.chunk(0, bytes)).offset).toBe(bytes.length);
  expect(f.usage(f.account)).toEqual(held);
  expect(ok(await f.move(workspaceId)).page.workspaceId).toBe(workspaceId);

  const result = mobileAssetFinalizeResponse.parse(ok(await stage.finalize()));
  expect(result).toMatchObject({ pageId: f.pageId, asset: { size: bytes.length, filename: "pending.txt" } });
  expect(ok(await stage.finalize())).toEqual(result);
  expect(ok(await stage.start())).toEqual({ status: "complete", result });
  expect((await f.browser.get(`/api/attachments/${result.asset.id}`)).rawPayload).toEqual(bytes);
  expect(f.usage(f.account)).toEqual(empty);
  expect(f.usage(team)).toEqual(committed);
  expect(f.usage(instance)).toEqual(committed);
  await f.expectSettled([result.asset.id]);
});

it.each([true, false])("refuses a moved stage at a zero-byte destination limit (legacy: %s)", async (legacy) => {
  const f = await setup();
  const { workspaceId, team } = await f.teamSpace("Full destination");
  patchPolicy(f.db, team, 0, { limits: { storageBytes: 0 } });
  const stage = await f.stage(legacy);
  ok(await stage.chunk(0, bytes));
  ok(await f.move(workspaceId));
  const put = vi.spyOn(f.store, "putFile");

  const response = await stage.finalize();
  storageLimit(response);
  expect((await stage.finalize()).json()).toEqual(response.json());
  expect(put).not.toHaveBeenCalled();
  expect(f.usage(f.account)).toEqual(empty);
  expect(f.usage(team)).toEqual(empty);
  expect(f.usage(instance)).toEqual(empty);
  await f.expectSettled([]);
});

it("resumes a moved stage, reserves once at its current destination, and rolls back if it moves again during storage", async () => {
  const f = await setup();
  const first = await f.teamSpace("First destination");
  const second = await f.teamSpace("Full destination");
  patchPolicy(f.db, first.team, 0, { limits: { storageBytes: bytes.length } });
  patchPolicy(f.db, second.team, 0, { limits: { storageBytes: 0 } });
  const stage = await f.stage();
  ok(await stage.chunk(0, bytes.subarray(0, 3)));
  ok(await f.move(first.workspaceId));
  expect(ok(await stage.status()).offset).toBe(3);
  expect(ok(await stage.chunk(3, bytes.subarray(3))).offset).toBe(bytes.length);

  const putFile = f.store.putFile.bind(f.store);
  const put = vi.spyOn(f.store, "putFile").mockImplementationOnce(async (...args) => {
    expect(f.usage(f.account)).toEqual(empty);
    expect(f.usage(first.team)).toEqual(held);
    expect(f.usage(instance)).toEqual(held);
    const size = await putFile(...args);
    expect(ok(await f.move(second.workspaceId)).page.workspaceId).toBe(second.workspaceId);
    return size;
  });
  const response = await stage.finalize();
  storageLimit(response);
  expect(put).toHaveBeenCalledOnce();
  expect((await stage.finalize()).json()).toEqual(response.json());
  expect(f.usage(f.account)).toEqual(empty);
  expect(f.usage(first.team)).toEqual(empty);
  expect(f.usage(second.team)).toEqual(empty);
  expect(f.usage(instance)).toEqual(empty);
  await f.expectSettled([]);
});

it("lets only one moved stage reserve the destination's remaining capacity while its object is being stored", async () => {
  const f = await setup();
  const { workspaceId, team } = await f.teamSpace("Destination");
  patchPolicy(f.db, team, 0, { limits: { storageBytes: bytes.length } });
  const first = await f.stage();
  const second = await f.stage();
  ok(await first.chunk(0, bytes));
  ok(await second.chunk(0, bytes));
  ok(await f.move(workspaceId));

  const putFile = f.store.putFile.bind(f.store);
  const put = vi.spyOn(f.store, "putFile").mockImplementationOnce(async (...args) => {
    const duplicate = await first.finalize();
    expect(duplicate.statusCode, duplicate.body).toBe(409);
    expect(duplicate.json()).toMatchObject({ error: "asset_upload_busy" });
    storageLimit(await second.finalize());
    expect(f.usage(f.account)).toEqual(empty);
    expect(f.usage(team)).toEqual(held);
    return putFile(...args);
  });
  const result = mobileAssetFinalizeResponse.parse(ok(await first.finalize()));
  expect(put).toHaveBeenCalledOnce();
  expect(ok(await first.finalize())).toEqual(result);
  expect(f.usage(team)).toEqual(committed);
  expect(f.usage(instance)).toEqual(committed);
  await f.expectSettled([result.asset.id]);
});
