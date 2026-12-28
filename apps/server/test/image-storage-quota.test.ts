import fs from "node:fs";
import path from "node:path";
import { tIn } from "@nibloft/shared";
import { eq } from "drizzle-orm";
import type { FastifyInstance } from "fastify";
import { afterEach, expect, it, vi } from "vitest";
import { customIcons, users } from "../src/db/schema.js";
import { changeLocalImage, recountLocalImages } from "../src/image-storage.js";
import { patchPolicy, type PolicyScope } from "../src/policy.js";
import { getInstanceSettings, saveInstanceSettings } from "../src/settings.js";
import { beginStorageWrite, storageUsage } from "../src/storage-quota.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";

// Longer limits: this file is known to stop at the usual ones when several test suites run on the machine at once.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const png = Buffer.from("89504e470d0a1a0a0000000d49484452", "hex");
const large = Buffer.concat([png, Buffer.alloc(20)]);
const instance = { kind: "instance" } satisfies PolicyScope;
const account = (id: string) => ({ kind: "account", id }) as const;
const icons = "/api/icons";
const avatar = "/api/auth/me/avatar";
const logo = "/api/admin/branding/logo";
let app: FastifyInstance;

afterEach(async () => {
  vi.restoreAllMocks();
  await app.close();
  app.db.$client.close();
});

function upload(client: Client, route: string, data = png) {
  const boundary = "nibloft-test-image";
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="image.png"\r\nContent-Type: image/png\r\n\r\n`),
    data,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return client.post(route, body, { "content-type": `multipart/form-data; boundary=${boundary}` });
}

function expectUsed(scope: PolicyScope, usedBytes: number) {
  expect(storageUsage(app.db, scope)).toEqual({ usedBytes, reservedBytes: 0 });
}

function expectDenied(response: Awaited<ReturnType<typeof upload>>) {
  expect(response.statusCode, response.body).toBe(413);
  expect(response.json()).toMatchObject({ error: "storage_limit", message: tIn("fr", "policy.storageLimit") });
}

it("charges icons and avatars to their uploader and the instance, and logos to the instance alone", async () => {
  app = await makeApp();
  const admin = await setupAdmin(app);
  const member = await inviteUser(app, admin, { name: "Member", email: "member@example.test", password: "fixture-password" });
  const owner = account(await member.id());
  const administrator = account(await admin.id());
  patchPolicy(app.db, owner, 0, { limits: { storageBytes: png.length } });
  patchPolicy(app.db, administrator, 0, { limits: { storageBytes: 0 } });
  patchPolicy(app.db, instance, 0, { limits: { storageBytes: png.length * 2 } });

  const icon = await upload(member, icons);
  expect(icon.statusCode, icon.body).toBe(200);
  expectDenied(await upload(member, icons));
  expectDenied(await upload(member, avatar));
  expectDenied(await upload(admin, logo, large));
  expect((await upload(admin, logo)).statusCode).toBe(200);
  expectUsed(owner, png.length);
  expectUsed(administrator, 0);
  expectUsed(instance, png.length * 2);

  expect((await admin.delete(`${icons}/${icon.json().icon.id}`)).statusCode).toBe(200);
  const reservation = beginStorageWrite(app.db, { id: "pending-attachment", workspaceId: null, accountId: null, bytes: png.length });
  try {
    expectDenied(await upload(member, avatar));
  } finally {
    reservation.close();
  }
  expect((await upload(member, avatar)).statusCode).toBe(200);
  expect((await member.request("DELETE", "/api/auth/me", { password: "fixture-password" })).statusCode).toBe(200);
  expectUsed(instance, png.length);
  expectUsed(owner, 0);
});

it("checks only net growth on replacement and permits equal-size writes, shrinking and removal over quota", async () => {
  app = await makeApp();
  const admin = await setupAdmin(app);
  const owner = account(await admin.id());
  expect((await upload(admin, avatar)).statusCode).toBe(200);
  expect((await upload(admin, logo)).statusCode).toBe(200);
  patchPolicy(app.db, owner, 0, { limits: { storageBytes: large.length } });
  patchPolicy(app.db, instance, 0, { limits: { storageBytes: large.length + png.length } });
  expect((await upload(admin, avatar, large)).statusCode).toBe(200);
  expectDenied(await upload(admin, logo, large));
  patchPolicy(app.db, instance, 1, { limits: { storageBytes: 0 } });
  patchPolicy(app.db, owner, 1, { limits: { storageBytes: 0 } });
  expectDenied(await upload(admin, avatar, Buffer.concat([large, Buffer.from([1])])));
  const replacements = await Promise.all([upload(admin, avatar, large), upload(admin, avatar, large)]);
  expect(replacements.map((r) => r.statusCode)).toEqual([200, 200]);
  expect((await upload(admin, avatar)).statusCode).toBe(200);
  expect((await upload(admin, logo)).statusCode).toBe(200);
  expect(fs.readdirSync(path.join(app.config.dataDir, "avatars"))).toHaveLength(1);
  expect(fs.readdirSync(path.join(app.config.dataDir, "branding"))).toHaveLength(1);
  expectUsed(owner, png.length);
  expectUsed(instance, png.length * 2);
  expect((await admin.delete(avatar)).statusCode).toBe(200);
  expect((await admin.delete(logo)).statusCode).toBe(200);
  expectUsed(instance, 0);
});

it("rolls back partial image writes and failed database publication, retaining the current file and quota", async () => {
  app = await makeApp();
  const admin = await setupAdmin(app);
  const firstAvatar = await upload(admin, avatar);
  const firstLogo = await upload(admin, logo);
  const avatarUrl = firstAvatar.json().user.avatarUrl;
  const logoUrl = firstLogo.json().branding.logoUrl;
  const original = fs.writeFileSync;
  vi.spyOn(fs, "writeFileSync").mockImplementationOnce((fd, data, options) => {
    original(fd, data, options);
    throw new Error("fixture write failure");
  });
  expect((await upload(admin, avatar, large)).statusCode).toBe(500);
  const sql = app.db.$client;
  sql.exec(`CREATE TRIGGER reject_test_logo BEFORE UPDATE OF logo_bytes ON instance_settings BEGIN SELECT RAISE(ABORT, 'fixture metadata failure'); END`);
  sql.exec(`CREATE TRIGGER reject_test_icon BEFORE INSERT ON custom_icons BEGIN SELECT RAISE(ABORT, 'fixture metadata failure'); END`);
  expect((await upload(admin, logo, large)).statusCode).toBe(500);
  expect((await admin.delete(logo)).statusCode).toBe(500);
  expect((await upload(admin, icons)).statusCode).toBe(500);
  expect((await admin.get(avatarUrl)).rawPayload).toEqual(png);
  expect((await admin.get(logoUrl)).rawPayload).toEqual(png);
  expect(fs.readdirSync(path.join(app.config.dataDir, "avatars"))).toHaveLength(1);
  expect(fs.readdirSync(path.join(app.config.dataDir, "branding"))).toHaveLength(1);
  expect(fs.readdirSync(path.join(app.config.dataDir, "icons"))).toHaveLength(0);
  expectUsed(instance, 2 * png.length);
  sql.exec("DROP TRIGGER reject_test_logo; DROP TRIGGER reject_test_icon");
  expect((await upload(admin, icons)).statusCode).toBe(200);
});

it("keeps an existing file if the new filename collides", async () => {
  app = await makeApp();
  const {
    db,
    config: { dataDir },
  } = app;
  const dir = path.join(dataDir, "icons");
  fs.mkdirSync(dir);
  fs.writeFileSync(path.join(dir, "existing.png"), png);
  const publish = vi.fn();
  const cleanup = vi.fn();
  expect(() => changeLocalImage(db, dataDir, "icons", { file: "existing.png", data: large, accountId: null }, () => ({ publish }), cleanup)).toThrow(
    expect.objectContaining({ code: "EEXIST" }),
  );
  expect(publish).not.toHaveBeenCalled();
  expect(cleanup).not.toHaveBeenCalled();
  expect(fs.readFileSync(path.join(dir, "existing.png"))).toEqual(png);
  expectUsed(instance, 0);
});

it("reconciles legacy references at startup, in multiple batches, and leaves unrelated files alone", async () => {
  app = await makeApp();
  const {
    db,
    config: { dataDir },
  } = app;
  db.insert(users).values({ id: "legacy", email: "legacy@example.test", name: "Legacy", avatar: "legacy.png", passwordHash: "fixture" }).run();
  db.insert(customIcons)
    .values([
      ...Array.from({ length: 128 }, (_, i) => ({ id: `missing-${i}`, name: "Missing", file: `missing-${i}.png` })),
      { id: "old-icon", name: "Old", file: "old-icon.png", createdBy: "legacy" },
      { id: "unknown-icon", name: "Unknown", file: "unknown.png" },
      { id: "unsafe", name: "Unsafe", file: "../unrelated.png" },
      { id: "symlink", name: "Symlink", file: "link.png" },
    ])
    .run();
  saveInstanceSettings(db, { ...getInstanceSettings(db), logo: "logo-1234.png" });
  for (const [dir, name] of [
    ["avatars", "legacy.png"],
    ["icons", "old-icon.png"],
    ["icons", "unknown.png"],
    ["branding", "logo-1234.png"],
    ["branding", "logo-5678.png"],
  ]) {
    fs.mkdirSync(path.join(dataDir, dir!), { recursive: true });
    fs.writeFileSync(path.join(dataDir, dir!, name!), png);
  }
  fs.writeFileSync(path.join(dataDir, "unrelated.png"), png);
  fs.symlinkSync(path.join(dataDir, "unrelated.png"), path.join(dataDir, "icons", "link.png"));
  await app.ready();
  expectUsed(account("legacy"), png.length * 2);
  expectUsed(instance, png.length * 4);
  expect(
    await recountLocalImages(db, dataDir, (error) => {
      throw error;
    }),
  ).toBe(0);

  fs.writeFileSync(path.join(dataDir, "icons", "old-icon.png"), large);
  const reportError = vi.fn();
  expect(await recountLocalImages(db, dataDir, reportError)).toBe(1);
  expect(reportError).not.toHaveBeenCalled();
  expectUsed(account("legacy"), png.length + large.length);
  db.delete(users).where(eq(users.id, "legacy")).run();
  expectUsed(account("legacy"), 0);
  expectUsed(instance, png.length * 2 + large.length);
  expect((await new Client(app).get("/api/icons/old-icon/image")).rawPayload).toEqual(large);
  expect(fs.readFileSync(path.join(dataDir, "branding", "logo-5678.png"))).toEqual(png);
  expect(fs.readFileSync(path.join(dataDir, "unrelated.png"))).toEqual(png);
});
