import { randomUUID } from "node:crypto";
import { join } from "node:path";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import type { FastifyInstance } from "fastify";
import { afterEach, expect, it, vi } from "vitest";
import { makeTestTempDir, removeTestTempDir } from "../../../scripts/test-temp.mjs";
import { openDb, schema } from "../src/db/index.js";
import { attachments, pages, teams, users, workspaceOwnership, workspaces } from "../src/db/schema.js";
import { fileStore } from "../src/files.js";
import { patchPolicy, type PolicyScope } from "../src/policy.js";
import { moveSubtreeToSpace } from "../src/spaces-move.js";
import { beginStorageWrite, checkStorageTransfer, reconcileStorageReservations, storageUsage } from "../src/storage-quota.js";
import { makeApp, setupAdmin } from "./helpers.js";

const instance = { kind: "instance" } satisfies PolicyScope;
const limitError = expect.objectContaining({ code: "storage_limit", statusCode: 413 });
let app: FastifyInstance | undefined;

afterEach(async () => {
  vi.restoreAllMocks();
  if (!app) return;
  await app.close();
  app.db.$client.close();
  await removeTestTempDir(app.config.dataDir);
  app = undefined;
});

it("charges legacy attachments to their workspace owner and enforces independent instance and owner ceilings", () => {
  const db = openDb(":memory:");
  try {
    const account = { kind: "account", id: "alice" } satisfies PolicyScope;
    const team = { kind: "team", id: "studio" } satisfies PolicyScope;
    db.insert(users).values({ id: account.id, email: "alice@example.test", name: "Alice", passwordHash: "fixture" }).run();
    db.insert(teams).values({ id: team.id, name: "Studio" }).run();
    db.insert(workspaces)
      .values([
        { id: "a", name: "Personal", kind: "shared" },
        { id: "t", name: "Team", kind: "shared" },
      ])
      .run();
    db.insert(workspaceOwnership)
      .values([
        { workspaceId: "a", accountId: account.id },
        { workspaceId: "t", teamId: team.id },
      ])
      .run();
    for (const [workspaceId, size] of [
      ["a", 6],
      ["t", 4],
    ] as const) {
      db.insert(pages).values({ id: workspaceId, workspaceId, title: workspaceId }).run();
      db.insert(attachments).values({ id: workspaceId, filename: "old.txt", pageId: workspaceId, mimeType: "text/plain", size, createdBy: account.id }).run();
    }

    patchPolicy(db, instance, 0, { limits: { storageBytes: 15 } });
    patchPolicy(db, account, 0, { limits: { storageBytes: 9 } });
    patchPolicy(db, team, 0, { limits: { storageBytes: 20 } });
    const reserve = (workspaceId: string, bytes: number) => beginStorageWrite(db, { id: randomUUID(), workspaceId, accountId: null, bytes });
    expect(storageUsage(db, account)).toEqual({ usedBytes: 6, reservedBytes: 0 });
    expect(storageUsage(db, team)).toEqual({ usedBytes: 4, reservedBytes: 0 });

    const atOwnerLimit = reserve("a", 3);
    try {
      expect(() => reserve("a", 1)).toThrow(limitError);
      expect(storageUsage(db, instance)).toEqual({ usedBytes: 10, reservedBytes: 3 });
    } finally {
      atOwnerLimit.close();
    }
    const atInstanceLimit = reserve("t", 5);
    try {
      expect(() => reserve("a", 1)).toThrow(limitError);
      expect(storageUsage(db, team)).toEqual({ usedBytes: 4, reservedBytes: 5 });
      expect(storageUsage(db, account)).toEqual({ usedBytes: 6, reservedBytes: 0 });
    } finally {
      atInstanceLimit.close();
    }
    patchPolicy(db, team, 1, { limits: { storageBytes: 9 } });
    const move = () =>
      db.transaction(
        (tx) => {
          checkStorageTransfer(tx, ["a"], "t", account.id);
          moveSubtreeToSpace(tx, ["a"], "t");
        },
        { behavior: "immediate" },
      );
    expect(move).toThrow(limitError);
    patchPolicy(db, team, 2, { limits: { storageBytes: 10 } });
    patchPolicy(db, instance, 1, { limits: { storageBytes: 1 } });
    move();
    expect(storageUsage(db, team)).toEqual({ usedBytes: 10, reservedBytes: 0 });
    expect(storageUsage(db, account)).toEqual({ usedBytes: 0, reservedBytes: 0 });
  } finally {
    db.$client.close();
  }
});

it("shares durable reservations across database connections and reclaims abandoned leases", async () => {
  const dir = makeTestTempDir("storage-quota-");
  const file = join(dir, "quota.db");
  const db = openDb(file);
  const otherClient = new Database(file, { timeout: 5000 });
  const other = drizzle(otherClient, { schema });
  try {
    patchPolicy(db, instance, 0, { limits: { storageBytes: 8 } });
    const reservation = beginStorageWrite(db, { id: "first", workspaceId: null, accountId: null, bytes: 8 });
    try {
      expect(storageUsage(other, instance)).toEqual({ usedBytes: 0, reservedBytes: 8 });
      expect(() => beginStorageWrite(other, { id: "second", workspaceId: null, accountId: null, bytes: 1 })).toThrow(limitError);
      expect(reconcileStorageReservations(other, Date.now() + 2 * 60 * 60_000)).toBe(1);
      expect(storageUsage(db, instance)).toEqual({ usedBytes: 0, reservedBytes: 0 });
    } finally {
      reservation.close();
    }
  } finally {
    otherClient.close();
    db.$client.close();
    await removeTestTempDir(dir);
  }
});

const bytes = Buffer.from("12345678");
const boundary = "nibloft-quota-test";
const body = Buffer.concat([
  Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="quota.txt"\r\nContent-Type: text/plain\r\n\r\n`),
  bytes,
  Buffer.from(`\r\n--${boundary}--\r\n`),
]);

async function setup() {
  const server = (app = await makeApp());
  const browser = await setupAdmin(server);
  const workspaceId = await browser.personalWorkspace();
  const pageId = await browser.createPage(workspaceId, "Storage quota");
  const pagePath = `/api/pages/${pageId}`;
  const upload = () => browser.post(`${pagePath}/attachments`, body, { "content-type": `multipart/form-data; boundary=${boundary}` });
  const store = fileStore(server.config.dataDir);
  patchPolicy(server.db, instance, 0, { limits: { storageBytes: bytes.length } });
  return { server, browser, pagePath, upload, store };
}

it("admits only one of two overlapping uploads and keeps trashed files charged until permanent removal", async () => {
  const { server, browser, pagePath, upload, store } = await setup();
  const put = store.putFile.bind(store);
  let release!: () => void;
  const gate = new Promise<void>((resolve) => (release = resolve));
  let started!: () => void;
  const writing = new Promise<void>((resolve) => (started = resolve));
  const puts = vi.spyOn(store, "putFile").mockImplementationOnce(async (...args) => {
    started();
    await gate;
    return put(...args);
  });
  const first = upload();
  await Promise.race([
    writing,
    first.then((response) => {
      throw new Error(response.body);
    }),
  ]);
  try {
    expect(storageUsage(server.db, instance)).toEqual({ usedBytes: 0, reservedBytes: bytes.length });
    const denied = await upload();
    expect(denied.statusCode, denied.body).toBe(413);
    expect(denied.json().error).toBe("storage_limit");
    expect(puts).toHaveBeenCalledTimes(1);
  } finally {
    release();
  }
  const accepted = await first;
  expect(accepted.statusCode, accepted.body).toBe(200);
  const { url } = accepted.json().attachment;
  expect(storageUsage(server.db, instance)).toEqual({ usedBytes: bytes.length, reservedBytes: 0 });

  // Lowering a quota does not disable editing, reads, or deletion of existing content.
  patchPolicy(server.db, instance, 1, { limits: { storageBytes: 0 } });
  expect((await browser.get(url)).rawPayload).toEqual(bytes);
  expect((await browser.patch(pagePath, { title: "Quota reduced" })).statusCode).toBe(200);
  expect((await browser.delete(pagePath)).statusCode).toBe(200);
  expect(storageUsage(server.db, instance)).toEqual({ usedBytes: bytes.length, reservedBytes: 0 });
  expect((await browser.delete(`${pagePath}/permanent`)).statusCode).toBe(200);
  expect(storageUsage(server.db, instance)).toEqual({ usedBytes: 0, reservedBytes: 0 });
});

it("deletes a partially published object and releases its reservation on a failed upload", async () => {
  const { server, upload, store } = await setup();
  const put = store.putFile.bind(store);
  vi.spyOn(store, "putFile").mockImplementationOnce(async (...args) => {
    await put(...args);
    throw new Error("Injected store error after publishing the bytes");
  });
  expect((await upload()).statusCode).toBe(500);
  expect(storageUsage(server.db, instance)).toEqual({ usedBytes: 0, reservedBytes: 0 });
  const objects: string[] = [];
  for await (const { id } of store.list()) objects.push(id);
  expect(objects).toEqual([]);
  expect((await upload()).statusCode).toBe(200);
});
