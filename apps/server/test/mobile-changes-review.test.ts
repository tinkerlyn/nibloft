import { removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import { hash, randomBytes } from "node:crypto";
import fs from "node:fs";
import os from "node:os";
import path from "node:path";
import type { FastifyInstance } from "fastify";
import {
  MOBILE_CATALOG_FINGERPRINT_VERSION,
  mobileCatalogChangesSchema,
  mobileCatalogFingerprintErrorSchema,
  mobileCatalogFingerprintInput,
  mobileCatalogSnapshotOnlySchema,
  mobileCatalogSnapshotSchema,
} from "@nibloft/shared";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { openDb } from "../src/db/index.js";
import { assertMobileGeneration } from "../src/mobile/changes/index.js";
import { observeMobileWatermark } from "../src/mobile/changes/generation.js";
import { catalogFixture, catalogMember, ok } from "./fixtures/mobile-catalog.js";
import { advanceCatalogDigestWindow, baselineOf, changesPath, ordered, pull, snapshot, snapshotPath } from "./fixtures/mobile-changes.js";
import { Client, makeApp, setupAdmin } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

let app: FastifyInstance;
let admin: Client;
let anon: Client;

beforeEach(async () => {
  app = await makeApp();
  admin = await setupAdmin(app);
  anon = new Client(app);
});

afterEach(async () => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  await app.close();
  app.db.$client.close();
});

const device = async (browser = admin) => bearer((await signInDevice(anon, browser)).access_token);
const post = (body: object, headers: Record<string, string>) =>
  anon.post(changesPath, { fingerprintVersion: MOBILE_CATALOG_FINGERPRINT_VERSION, ...body }, headers);

it("forged fingerprints of an unreadable page are indistinguishable from random bytes", async () => {
  const f = await catalogFixture(app, admin);
  const auth = await device(f.guest);
  const base = await snapshot(anon, auth);
  const ownerBase = await snapshot(anon, await device());
  const hidden = ownerBase.entries.find((entry) => entry.type === "page" && entry.id === f.hidden)!;
  const forged = hash("sha256", mobileCatalogFingerprintInput(hidden), "buffer");
  await admin.createPage(f.outside, "New shared child", f.shared);
  const res = (first: Buffer) => {
    const rest = Buffer.from(baselineOf(base.entries), "base64url").subarray(32);
    return post({ watermark: base.watermark, baseline: Buffer.concat([first, rest]).toString("base64url") }, auth);
  };
  const a = mobileCatalogChangesSchema.parse(ok(await res(forged)));
  const b = mobileCatalogChangesSchema.parse(ok(await res(randomBytes(32))));
  expect(a).toEqual(b);
  expect(JSON.stringify(a)).not.toContain(f.hidden);
});

it("rejects another account's watermark and accepts the same account's watermark after a new session", async () => {
  const f = await catalogFixture(app, admin);
  const ownerBase = await snapshot(anon, await device());
  const guestAuth = await device(f.guest);
  const guestBase = await snapshot(anon, guestAuth);
  const guestCursor = mobileCatalogChangesSchema.parse(ok(await post({ watermark: guestBase.watermark }, guestAuth))).cursor;
  const guestAgain = await device(f.guest);
  await admin.createPage(f.outside, "Guest can read this", f.shared);
  expect((await post({ watermark: ownerBase.watermark, baseline: baselineOf(ownerBase.entries) }, guestAgain)).statusCode).toBe(400);
  expect((await post({ cursor: guestCursor }, guestAgain)).statusCode).toBe(400);
  expect((await post({ watermark: guestBase.watermark, baseline: baselineOf(guestBase.entries) }, guestAgain)).statusCode).toBe(200);
});

it("refuses duplicate fingerprints at the correct length and rejects invalid encoding and versions", async () => {
  const auth = await device();
  const base = await snapshot(anon, auth);
  await admin.createPage(await admin.personalWorkspace(), "Changed");
  const raw = Buffer.from(baselineOf(base.entries), "base64url");
  const duplicate = Buffer.from(raw);
  raw.copy(duplicate, 32, 0, 32);
  for (const baseline of [
    raw.subarray(0, raw.length - 1).toString("base64url"),
    duplicate.toString("base64url"),
    raw.toString("base64url").replace(/^./, "!"),
    raw.toString("base64url") + "=",
    "",
  ]) {
    expect((await post({ watermark: base.watermark, baseline }, auth)).statusCode).toBe(400);
  }
  const version = await post({ watermark: base.watermark, fingerprintVersion: 999 }, auth);
  expect(version.statusCode).toBe(409);
  expect(mobileCatalogFingerprintErrorSchema.parse(version.json()).fingerprintVersion).toBe(MOBILE_CATALOG_FINGERPRINT_VERSION);
});

it("rejects a 60,000-fingerprint baseline for a small catalog before base64 decoding", async () => {
  const auth = await device();
  const base = await snapshot(anon, auth);
  const baseline = randomBytes(32 * 60_000).toString("base64url");
  await admin.createPage(await admin.personalWorkspace(), "Changed");
  const from = vi.spyOn(Buffer, "from");
  expect((await post({ watermark: base.watermark, baseline }, auth)).statusCode).toBe(400);
  expect(from.mock.calls.some(([value]) => value === baseline)).toBe(false);
  from.mockRestore();
});

it("charges only actual comparisons to the account budget", async () => {
  const a = await device();
  const b = await device();
  let replica = await snapshot(anon, a);
  const page = await admin.createPage(await admin.personalWorkspace(), "First");
  for (let i = 0; i < 10; i++) {
    ok(await admin.patch(`/api/pages/${page}`, { title: `Change ${i}` }));
    advanceCatalogDigestWindow();
    replica = await pull(anon, i % 2 ? a : b, replica, () => 500);
  }
  for (let i = 0; i < 12; i++)
    expect((await post({ watermark: replica.watermark, baseline: baselineOf(replica.entries) }, i % 2 ? a : b)).statusCode).toBe(200);
  ok(await admin.patch(`/api/pages/${page}`, { title: "Budget spent" }));
  advanceCatalogDigestWindow();
  const limited = await post({ watermark: replica.watermark, baseline: baselineOf(replica.entries) }, b);
  expect(limited.statusCode).toBe(429);
  expect(Number(limited.headers["retry-after"])).toBeGreaterThan(0);
});

it("private page, sibling and space events produce identical probes and leave the comparison budget available", async () => {
  const f = await catalogFixture(app, admin);
  const auth = await device(f.guest);
  const replica = await snapshot(anon, auth);
  const probe = await post({ watermark: replica.watermark }, auth);
  const sqlite = app.db.$client;
  for (let i = 0; i < 12; i++) {
    const id = await admin.createPage(f.outside, `Private child ${i}`, f.hidden);
    ok(await admin.patch(`/api/pages/${f.hidden}`, { title: `Private ancestor ${i}` }));
    sqlite.prepare("UPDATE pages SET position = ? WHERE id = ?").run(i + 100, id);
    ok(await admin.patch(`/api/workspaces/${f.outside}`, { name: `Private space ${i}` }));
    const current = await post({ watermark: replica.watermark }, auth);
    expect(current.statusCode).toBe(200);
    expect(current.body).toBe(probe.body);
    expect((await post({ watermark: replica.watermark, baseline: baselineOf(replica.entries) }, auth)).body).toBe(probe.body);
  }
  ok(await admin.patch(`/api/pages/${f.shared}`, { title: "Now visible" }));
  expect((await pull(anon, auth, replica, () => 500)).changes.some((change) => change.type === "upsert")).toBe(true);
});

it("syncs a small catalog in a space with more than 250,000 ordinary database rows", async () => {
  const auth = await device();
  const space = await admin.personalWorkspace();
  const { database } = ok(await admin.post("/api/databases", { workspaceId: space, title: "Big table" }));
  const sqlite = app.db.$client;
  sqlite
    .prepare(
      `
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 250001)
    INSERT INTO pages (id, workspace_id, parent_id, kind, title, position)
    SELECT 'many-row-' || i, ?, ?, 'row', '', i FROM n
  `,
    )
    .run(space, database.id);
  const replica = await snapshot(anon, auth);
  await admin.createPage(space, "Relevant leaf");
  const delta = await pull(anon, auth, replica, () => 500);
  expect(delta.changes).toHaveLength(1);
  expect(ordered(delta.entries)).toEqual(ordered((await snapshot(anon, auth)).entries));
}, 120_000);

it("rotates and rewrites malformed sidecars and warns once per repair", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nibloft-sidecar-malformed-"));
  const file = path.join(dir, "nibloft.db");
  const previous = openDb(file);
  let generation = previous.$client.prepare("SELECT incarnation FROM sync_instance").pluck().get();
  previous.$client.close();
  const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
  try {
    for (const content of ["", '{"incarnation":"ab']) {
      fs.writeFileSync(`${file}.mobile-generation`, content);
      const db = openDb(file);
      try {
        const current = db.$client.prepare("SELECT incarnation FROM sync_instance").pluck().get();
        expect(current).not.toBe(generation);
        const checkpoint = JSON.parse(fs.readFileSync(`${file}.mobile-generation`, "utf8"));
        expect(checkpoint.incarnation).toBe(current);
        generation = current;
      } finally {
        db.$client.close();
      }
    }
    expect(warnings.mock.calls.filter(([line]) => String(line).includes("sidecar is unreadable"))).toHaveLength(2);
  } finally {
    removeTestTempDirSync(dir);
  }
});

it("continues after directory sync is refused at startup and when publishing a watermark", () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nibloft-sidecar-sync-"));
  const warnings = vi.spyOn(console, "warn").mockImplementation(() => {});
  const sync = fs.fsyncSync;
  vi.spyOn(fs, "fsyncSync").mockImplementation((fd) => {
    if (fs.fstatSync(fd).isDirectory()) throw Object.assign(new Error("unsupported directory sync"), { code: "EINVAL" });
    sync(fd);
  });
  const db = openDb(path.join(dir, "nibloft.db"));
  try {
    const { incarnation } = db.$client.prepare<[], { incarnation: string }>("SELECT incarnation FROM sync_instance").get()!;
    db.$client.prepare("INSERT INTO workspaces (id, name, kind) VALUES ('new', 'New', 'shared')").run();
    const seq = db.$client.prepare<[], string>("SELECT seq FROM mobile_catalog_clock").pluck().get()!;
    observeMobileWatermark(db, { incarnation, seq });
    expect(warnings.mock.calls.filter(([line]) => String(line).includes("sidecar directory"))).toHaveLength(process.platform === "win32" ? 0 : 1);
    expect(JSON.parse(fs.readFileSync(path.join(dir, "nibloft.db.mobile-generation"), "utf8"))).toEqual({ incarnation, seq });
  } finally {
    db.$client.close();
    removeTestTempDirSync(dir);
  }
});

it("deleting the sidecar after restoring the database and sidecar together forces a new generation", async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), "nibloft-sidecar-full-rollback-"));
  const file = path.join(dir, "nibloft.db");
  const sidecar = `${file}.mobile-generation`;
  const db = openDb(file);
  let reopened: ReturnType<typeof openDb> | undefined;
  try {
    const old = db.$client.prepare<[], string>("SELECT incarnation FROM sync_instance").pluck().get()!;
    const checkpoint = fs.readFileSync(sidecar);
    const rollback = path.join(dir, "rollback.db");
    await db.$client.backup(rollback);
    db.$client.prepare("INSERT INTO workspaces (id, name, kind) VALUES ('new', 'New', 'shared')").run();
    observeMobileWatermark(db, { incarnation: old, seq: db.$client.prepare<[], string>("SELECT seq FROM mobile_catalog_clock").pluck().get()! });
    db.$client.close();
    fs.copyFileSync(rollback, file);
    fs.writeFileSync(sidecar, checkpoint);
    fs.rmSync(sidecar);
    reopened = openDb(file);
    expect(() => assertMobileGeneration(reopened!, old)).toThrow(expect.objectContaining({ code: "mobile_generation_changed" }));
    expect(fs.existsSync(sidecar)).toBe(true);
  } finally {
    if (db.$client.open) db.$client.close();
    reopened?.$client.close();
    removeTestTempDirSync(dir);
  }
});

it("walks common private ancestors once when a thousand shares meet at the bottom of a private chain", async () => {
  const member = await catalogMember(app, admin, "Deep");
  const auth = await device(member);
  const sqlite = app.db.$client;
  const space = await admin.personalWorkspace();
  const memberId = await member.id();
  const base = await snapshot(anon, auth);
  sqlite.transaction(() => {
    const ins = sqlite.prepare("INSERT INTO pages (id, workspace_id, title, parent_id, position) VALUES (?, ?, ?, ?, 0)");
    let parent: string | null = null;
    for (let i = 0; i < 1000; i++) {
      ins.run(`deep-${i}`, space, `Deep ${i}`, parent);
      parent = `deep-${i}`;
    }
    const share = sqlite.prepare("INSERT INTO page_permissions (page_id, user_id, role) VALUES (?, ?, 'viewer')");
    for (let i = 0; i < 1001; i++) {
      ins.run(`leaf-${i}`, space, `Leaf ${i}`, parent);
      share.run(`leaf-${i}`, memberId);
    }
  })();
  const delta = await pull(anon, auth, base, () => 500);
  expect(ordered(delta.entries)).toEqual(ordered((await snapshot(anon, auth)).entries));
  expect(delta.changes.filter((change) => change.type === "upsert")).toHaveLength(1001);
  expect(delta.responses.join("")).not.toContain("deep-999");
}, 120_000);

it("tells a large account to use paced snapshots when its catalog exceeds 60,000 frames", async () => {
  const auth = await device();
  const base = await snapshot(anon, auth);
  const space = await admin.personalWorkspace();
  app.db.$client
    .prepare(
      `
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 60001)
    INSERT INTO pages (id, workspace_id, title, position) SELECT 'big-' || i, ?, 'Frame', i FROM n
  `,
    )
    .run(space);
  const expectSnapshotOnly = (response: Awaited<ReturnType<typeof post>>) => {
    expect(response.statusCode).toBe(409);
    expect(response.headers["retry-after"]).toBe("300");
    expect(mobileCatalogSnapshotOnlySchema.parse(response.json()).reason).toBe("catalog_too_large");
  };
  expectSnapshotOnly(await post({ watermark: base.watermark }, auth));
  const large = mobileCatalogSnapshotSchema.parse(ok(await anon.request("GET", snapshotPath, undefined, auth)));
  expect(large.watermark.frameCount).toBeGreaterThan(60_000);
  await admin.createPage(space, "After the snapshot");
  expectSnapshotOnly(await post({ watermark: large.watermark }, auth));
}, 120_000);

it("treats a group grant change and a sidebar change as relevant without a page edit", async () => {
  const f = await catalogFixture(app, admin);
  const auth = await device(f.grouped);
  const group = app.db.$client.prepare<[], string>("SELECT id FROM groups WHERE name = 'Readers'").pluck().get()!;
  const base = await snapshot(anon, auth);
  ok(await admin.delete(`/api/pages/${f.shared}/group-shares/${group}`));
  expect((await post({ watermark: base.watermark }, auth)).json().reason).toBe("baseline_required");
  const noGrant = await pull(anon, auth, base, () => 500);
  expect(noGrant.changes[0]?.type).toBe("remove");
  ok(await f.grouped.put("/api/auth/me/sidebar", { hidden: ["favorites"] }));
  advanceCatalogDigestWindow();
  expect((await post({ watermark: noGrant.watermark }, auth)).json().reason).toBe("baseline_required");
  const hidden = await pull(anon, auth, noGrant, () => 500);
  expect(hidden.entries.find((entry) => entry.type === "sidebar")).toMatchObject({ hidden: ["favorites"] });
});

it.each([1000, 10000])(
  "bounds leaf changes and adding a first child in a %s-page catalog",
  async (count) => {
    const auth = await device();
    const space = await admin.personalWorkspace();
    app.db.$client
      .prepare(
        `
    WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < ?)
    INSERT INTO pages (id, workspace_id, title, position) SELECT 'local-' || i, ?, 'Locally ordered', i FROM n
  `,
      )
      .run(count, space);
    let replica = await snapshot(anon, auth);
    await admin.createPage(space, "One added leaf");
    let delta = await pull(anon, auth, replica, () => 500);
    expect(delta.changes.map((change) => change.type)).toEqual(["upsert"]);
    replica = delta;
    await admin.createPage(space, "First child starts at rank zero", "local-1");
    advanceCatalogDigestWindow();
    delta = await pull(anon, auth, replica, () => 500);
    expect(delta.changes.map((change) => change.type)).toEqual(["upsert"]);
    replica = delta;
    ok(await admin.delete("/api/pages/local-2"));
    advanceCatalogDigestWindow();
    delta = await pull(anon, auth, replica, () => 500);
    expect(delta.changes.map((change) => change.type)).toEqual(["remove"]);
    expect(ordered(delta.entries)).toEqual(ordered((await snapshot(anon, auth)).entries));
  },
  120_000,
);
