import fs from "node:fs";
import path from "node:path";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import type { LightMyRequestResponse } from "fastify";
import { expect, it } from "vitest";
import { makeTestTempDir, removeTestTempDir } from "../../../scripts/test-temp.mjs";
import { buildApp } from "../src/app.js";
import { createSession, SESSION_COOKIE } from "../src/auth/sessions.js";
import { loadConfig } from "../src/config.js";
import { openDb, schema, type Db } from "../src/db/index.js";
import { migrateMobile } from "../src/db/mobile-migrations.js";
import { FolderStore, uploadsDir } from "../src/files.js";
import { Client } from "./helpers.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

const workspaceId = "legacy-space";
const page = "/api/pages/legacy-page";
const attachmentId = "12f9a3ea-d44e-4be4-a6dc-6391b28eac2b";
const attachment = `/api/attachments/${attachmentId}`;
const publicPage = "/api/public/legacy-link";
const legacyBytes = Buffer.from("File saved before policy existed.");
const newBytes = Buffer.from("File saved after the upgrade.");
const paragraph = (text: string) => ({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] });
const oldContent = paragraph("An old version of the page.");
const currentContent = paragraph("The saved page before the upgrade.");

function ok(response: LightMyRequestResponse) {
  expect(response.statusCode, response.body).toBe(200);
  return response.json();
}

async function seedBeforePolicy(root: string, databaseFile: string, dataDir: string) {
  const migrations = path.join(import.meta.dirname, "../migrations");
  const previous = path.join(root, "pre-policy");
  const journal = JSON.parse(fs.readFileSync(path.join(migrations, "meta/_journal.json"), "utf8")) as { entries: { tag: string }[] };
  const firstPolicy = journal.entries.findIndex(({ tag }) => tag === "0070_phase_one_policy");
  expect(firstPolicy).toBeGreaterThan(0);
  const entries = journal.entries.slice(0, firstPolicy);
  fs.mkdirSync(path.join(previous, "meta"), { recursive: true });
  fs.writeFileSync(path.join(previous, "meta/_journal.json"), JSON.stringify({ ...journal, entries }));
  for (const { tag } of entries) fs.symlinkSync(path.join(migrations, `${tag}.sql`), path.join(previous, `${tag}.sql`));
  fs.mkdirSync(dataDir);

  const sqlite = new Database(databaseFile);
  try {
    sqlite.pragma("foreign_keys = ON");
    const db = drizzle(sqlite, { schema }) as Db;
    migrate(db, { migrationsFolder: previous });
    // At the pre-policy baseline the mobile journal ended at migration 0035.
    const mobile = path.join(migrations, "mobile");
    const previousMobile = path.join(previous, "mobile");
    const mobileJournal = JSON.parse(fs.readFileSync(path.join(mobile, "journal.json"), "utf8")) as string[];
    const lastMobile = mobileJournal.indexOf("0035_s05b_catalog_reader_positions");
    expect(lastMobile).toBeGreaterThanOrEqual(0);
    const mobileEntries = mobileJournal.slice(0, lastMobile + 1);
    fs.mkdirSync(previousMobile);
    fs.writeFileSync(path.join(previousMobile, "journal.json"), JSON.stringify(mobileEntries));
    const lastSlot = mobileEntries.at(-1)!.slice(0, 4);
    for (const name of fs.readdirSync(mobile)) {
      if (/^\d{4}.*\.(sql|json)$/.test(name) && name.slice(0, 4) <= lastSlot) fs.symlinkSync(path.join(mobile, name), path.join(previousMobile, name));
    }
    migrateMobile(sqlite, previousMobile);

    db.transaction((tx) => {
      // These inserts use only columns and grants available before policy ownership was introduced.
      sqlite.exec(`INSERT INTO users (id, name, email, password_hash, role) VALUES
        ('owner', 'Owner', 'owner@example.test', 'unused', 'admin'),
        ('guest', 'Guest', 'guest@example.test', 'unused', 'guest')`);
      tx.insert(schema.workspaces).values({ id: workspaceId, name: "Legacy workspace", kind: "shared", createdBy: "owner" }).run();
      tx.insert(schema.workspaceMembers).values({ workspaceId, userId: "owner", role: "owner" }).run();
      tx.insert(schema.pages).values({ id: "legacy-page", workspaceId, title: "Legacy page", contentJson: currentContent }).run();
      tx.insert(schema.pagePermissions).values({ pageId: "legacy-page", userId: "guest", role: "viewer", grantedBy: "owner" }).run();
      tx.insert(schema.publicLinks).values({ pageId: "legacy-page", token: "legacy-link", createdBy: "owner" }).run();
      tx.insert(schema.attachments)
        .values({ id: attachmentId, pageId: "legacy-page", filename: "legacy.txt", mimeType: "text/plain", size: legacyBytes.length, textStatus: "done" })
        .run();
      tx.insert(schema.pageSnapshots)
        .values({ id: "old-version", pageId: "legacy-page", title: "Old version", content: oldContent, createdAt: new Date("2023-01-01T00:00:00Z") })
        .run();
      tx.insert(schema.plugins).values({ id: "embed", enabled: false }).run();
    });
    await new FolderStore(uploadsDir(dataDir)).putBuffer(attachmentId, legacyBytes);
    const cookie = (id: string) => `${SESSION_COOKIE}=${createSession(db, id).token}`;
    return { owner: cookie("owner"), guest: cookie("guest") };
  } finally {
    sqlite.close();
  }
}

it("keeps a pre-policy self-host workspace usable after upgrading with policy still unset", async () => {
  const root = makeTestTempDir("self-host-defaults-");
  const dataDir = path.join(root, "data");
  const databaseFile = path.join(dataDir, "fixture.sqlite");
  try {
    const cookies = await seedBeforePolicy(root, databaseFile, dataDir);
    const db = openDb(databaseFile);
    try {
      const config = loadConfig({ APP_SECRET: "self-host-fixture-only", DATA_DIR: dataDir, DEMO_PAGE: "false" });
      const app = await buildApp({ db, config });
      try {
        const owner = new Client(app);
        owner.cookie = cookies.owner;
        const guest = new Client(app);
        guest.cookie = cookies.guest;
        const anon = new Client(app);
        const workspacePolicy = `/api/auth/workspaces/${workspaceId}/policy`;
        const defaults = (usedBytes: number) => ({ revision: 0, instanceRevision: 0, limits: {}, features: {}, storage: { usedBytes, reservedBytes: 0 } });
        const account = await owner.get("/api/auth/me/policy");
        expect(ok(account)).toEqual(defaults(legacyBytes.length));
        expect(account.headers["nibloft-offline-authorization"]).toBe("disabled");
        expect(ok(await guest.get(`${page}/content`)).content).toEqual(currentContent);
        const guestFile = await guest.get(attachment);
        expect(guestFile.statusCode).toBe(200);
        expect(guestFile.rawPayload).toEqual(legacyBytes);
        expect((await anon.get(attachment)).statusCode).toBe(401);
        ok(await anon.get(publicPage));
        const publicFile = await anon.get(`${publicPage}/attachments/${attachmentId}`);
        expect(publicFile.statusCode).toBe(200);
        expect(publicFile.rawPayload).toEqual(legacyBytes);
        expect(publicFile.headers["cache-control"]).toBe("private, max-age=3600");

        const updatedContent = paragraph("A text edit after upgrading.");
        ok(await owner.put(`${page}/content`, { content: updatedContent }));
        expect(ok(await guest.get(`${page}/content`)).content).toEqual(updatedContent);
        expect(ok(await owner.get(`${page}/history/old-version`)).content).toEqual(oldContent);

        const boundary = "self-host-upload";
        const upload = Buffer.concat([
          Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="new.txt"\r\nContent-Type: text/plain\r\n\r\n`),
          newBytes,
          Buffer.from(`\r\n--${boundary}--\r\n`),
        ]);
        const stored = ok(await owner.post(`${page}/attachments`, upload, { "content-type": `multipart/form-data; boundary=${boundary}` })).attachment;
        const downloaded = await owner.get(stored.url);
        expect(downloaded.statusCode).toBe(200);
        expect(downloaded.rawPayload).toEqual(newBytes);
        const expectedPolicy = defaults(legacyBytes.length + newBytes.length);
        expect(ok(await owner.get(workspacePolicy))).toEqual(expectedPolicy);

        const device = bearer((await signInDevice(anon, owner)).access_token);
        const devicePolicy = ok(await anon.request("GET", `/api/mobile/v1/workspaces/${workspaceId}/policy`, undefined, device));
        // Only the device response confirms that the account owns this workspace directly.
        expect(devicePolicy).toEqual({ ...expectedPolicy, ownedByCurrentAccount: true });
        const { plugins } = ok(await owner.get("/api/plugins"));
        expect(plugins).toEqual(
          expect.arrayContaining([expect.objectContaining({ id: "embed", enabled: false }), expect.objectContaining({ id: "timer", enabled: true })]),
        );
        expect(ok(await owner.get("/api/plugins/timer/state"))).toHaveProperty("state");
      } finally {
        await app.close();
      }
    } finally {
      db.$client.close();
    }
  } finally {
    await removeTestTempDir(root);
  }
});
