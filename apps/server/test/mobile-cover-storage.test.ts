import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { setImmediate as scanTurn } from "node:timers/promises";
import Database from "better-sqlite3";
import { mobileCommandResultsSchema, type MobileDeviceCommand } from "@nibloft/shared";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { makeTestTempDir, removeTestTempDirSync } from "../../../scripts/test-temp.mjs";
import { timeOrderedId } from "../src/audit.js";
import { holdBackupFiles } from "../src/attachments.js";
import { buildApp } from "../src/app.js";
import { writeContent } from "../src/collab.js";
import { loadConfig } from "../src/config.js";
import { releaseCoverFile } from "../src/covers.js";
import { openDb } from "../src/db/index.js";
import { insertFilePageRecord } from "../src/file-pages.js";
import { fileStore } from "../src/files.js";
import { expireCoverDrafts, MAX_COVER_DRAFTS_PER_DEVICE } from "../src/mobile/assets/covers.js";
import { wakeCommandEffects } from "../src/mobile/commands/effects.js";
import { patchPolicy } from "../src/policy.js";
import { storageUsage } from "../src/storage-quota.js";
import { Client, setupAdmin } from "./helpers.js";
import { catalogSpace } from "./fixtures/mobile-catalog.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

vi.mock("node:timers/promises", async (importOriginal) => {
  const timers = await importOriginal<typeof import("node:timers/promises")>();
  return { ...timers, setImmediate: vi.fn(timers.setImmediate) };
});

const mobile = "/api/mobile/v1";
const webPage = (id: string) => "/api/pages/" + id;
type Auth = Record<string, string>;
type NewCommand = Extract<MobileDeviceCommand, { type: "page.setCover" }>;
const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+a15sAAAAASUVORK5CYII=", "base64");
const afterExpiry = () => Date.now() + 31 * 86_400_000;

let app: FastifyInstance;
let admin: Client;
let anon: Client;
let auth: Auth;
let space: string;
let generation: string;

function ok(response: LightMyRequestResponse, status = 200) {
  expect(response.statusCode, response.body).toBe(status);
  return response.json();
}
const value = <T>(query: string, ...args: string[]) =>
  app.db.$client
    .prepare<string[], T>(query)
    .pluck()
    .get(...args);
const exec = (query: string, ...args: unknown[]) => app.db.$client.prepare(query).run(...args);
const page = (title: string) => admin.createPage(space, title);
const proof = async (id: string) =>
  ok(await anon.request("GET", `${mobile}/commands/revisions?id=${id}&field=cover`, undefined, auth)).fields.cover.revision as string;
async function setCover(id: string, cover: string | null) {
  const commands: NewCommand[] = [{ id: timeOrderedId(), type: "page.setCover", payload: { id, cover }, base: { cover: await proof(id) }, dependsOn: [] }];
  const response = await anon.post(mobile + "/commands", { incarnation: generation, commands }, auth);
  expect(mobileCommandResultsSchema.parse(ok(response)).outcomes[0]).toMatchObject({ outcome: "applied" });
  await wakeCommandEffects(app.db);
}

function multipart(bytes: Buffer) {
  const boundary = "nibloft-cover-test";
  const payload = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="cover.png"\r\nContent-Type: image/png\r\n\r\n`),
    bytes,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  return { payload, type: `multipart/form-data; boundary=${boundary}` };
}
const requestUpload = (id: string) => {
  const { payload, type } = multipart(png);
  return anon.request("POST", `${mobile}/covers/upload?pageId=${id}&incarnation=${generation}`, payload, { ...auth, "content-type": type });
};
const upload = async (id: string) => ok(await requestUpload(id)).cover as string;
const browserUpload = async (id: string) => {
  const { payload, type } = multipart(png);
  return ok(await admin.request("POST", webPage(id) + "/attachments", payload, { "content-type": type })).attachment as { id: string; url: string };
};
const size = (id: string) => fileStore(app.config.dataDir).size(id);
const served = async (url: string) => (await admin.get(url)).statusCode;
const imageDoc = (...urls: string[]) => ({ type: "doc", content: urls.map((src) => ({ type: "image", attrs: { src } })) });
const doc = (...urls: string[]) => JSON.stringify(imageDoc(...urls));
const fileId = (url: string) => url.split("/").at(-1)!;

it("rejects a cover draft above the storage ceiling without charging the failed image", async () => {
  const id = await page("Quota cover");
  const scope = { kind: "instance" } as const;
  patchPolicy(app.db, scope, 0, { limits: { storageBytes: png.length - 1 } });
  const denied = await requestUpload(id);
  expect(denied.statusCode, denied.body).toBe(413);
  expect(denied.json().error).toBe("storage_limit");
  expect(storageUsage(app.db, scope)).toEqual({ usedBytes: 0, reservedBytes: 0 });
});

async function deviceCoverThenReplace(id: string, before?: (url: string) => void) {
  const cover = await upload(id);
  await setCover(id, cover);
  before?.(cover);
  await setCover(id, null);
  return cover;
}

async function databaseRow() {
  const { database } = ok(await admin.post("/api/databases", { workspaceId: space, parentId: null, title: "Files" }));
  return ok(await admin.post(`/api/databases/${database.id}/rows`, { title: "Holder" })).row.id as string;
}

beforeEach(async () => {
  const dataDir = makeTestTempDir("nibloft-cover-storage-");
  const config = loadConfig({
    APP_SECRET: "test-secret-0123456789",
    APP_URL: "http://localhost:3000",
    DATA_DIR: dataDir,
    DEMO_PAGE: "false",
    UPDATE_CHECK: "false",
    MAX_UPLOAD_MB: "1",
  });
  app = await buildApp({ db: openDb(join(dataDir, "db.sqlite")), config });
  admin = await setupAdmin(app);
  anon = new Client(app);
  auth = bearer((await signInDevice(anon, admin)).access_token);
  space = await catalogSpace(admin, "Covers");
  generation = value<string>("SELECT incarnation FROM sync_instance")!;
});

afterEach(async () => {
  vi.restoreAllMocks();
  if (!app) return;
  await app.close();
  app.db.$client.close();
  removeTestTempDirSync(app.config.dataDir);
});

it("keeps a replaced cover referenced by a database file cell", async () => {
  const id = await page("Cover owner");
  const other = await databaseRow();
  const cover = await deviceCoverThenReplace(id, (url) => {
    exec("UPDATE pages SET props = ? WHERE id = ?", JSON.stringify({ files: [{ url, name: "c.png", size: png.length, mimeType: "image/png" }] }), other);
  });
  expect(await size(fileId(cover))).toBe(png.length);
  expect(await served(cover)).toBe(200);
});

it("keeps a replaced cover referenced by page history", async () => {
  const source = await page("Cover owner");
  const holder = await page("History holder");
  const cover = await deviceCoverThenReplace(source, (url) => {
    exec("INSERT INTO page_snapshots(id, page_id, title, content, authors, created_at) VALUES (?, ?, 'Holder', ?, '[]', 1)", randomUUID(), holder, doc(url));
  });
  expect(await size(fileId(cover))).toBe(png.length);
  expect(await served(cover)).toBe(200);
});

it("keeps the original cover when the page switched back before the release effect", async () => {
  const id = await page("Cover owner");
  const attachment = await browserUpload(id);
  ok(await admin.patch(webPage(id), { cover: attachment.url }));
  await releaseCoverFile(app.db, app.config.dataDir, id, attachment.url, null);
  expect(await size(attachment.id)).toBe(png.length);
  expect(await served(attachment.url)).toBe(200);
});

it("keeps a replaced cover currently used by another page", async () => {
  const source = await page("Cover owner");
  const holder = await page("Cover holder");
  const cover = await deviceCoverThenReplace(source, (url) => {
    // Older data can point the cover at another page's attachment.
    exec("UPDATE pages SET cover = ? WHERE id = ?", url, holder);
  });
  expect(await size(fileId(cover))).toBe(png.length);
  expect(await served(cover)).toBe(200);
});

it("keeps another page's attachment when a legacy cover pointing to it is removed", async () => {
  const owner = await page("Attachment owner");
  const holder = await page("Legacy cover");
  const attachment = await browserUpload(owner);
  exec("UPDATE pages SET cover = ? WHERE id = ?", attachment.url, holder);

  ok(await admin.patch(webPage(holder), { cover: null }));

  expect(await size(attachment.id)).toBe(png.length);
  expect(await served(attachment.url)).toBe(200);
});

it("keeps a File page's PDF body when it was also the cover", async () => {
  const id = randomUUID();
  const attachmentId = randomUUID();
  const pdf = await readFile(new URL("fixtures/rent.pdf", import.meta.url));
  await fileStore(app.config.dataDir).putBuffer(attachmentId, pdf, "application/pdf");
  insertFilePageRecord(app.db, {
    id,
    workspaceId: space,
    parentId: null,
    kind: "page",
    title: "File page",
    userId: await admin.id(),
    attachment: {
      id: attachmentId,
      filename: "rent.pdf",
      mimeType: "application/pdf",
      size: pdf.length,
      sha256: createHash("sha256").update(pdf).digest("hex"),
    },
  });
  const url = `/api/attachments/${attachmentId}`;
  exec("UPDATE pages SET cover = ? WHERE id = ?", url, id);

  ok(await admin.patch(webPage(id), { cover: null }));

  expect(await size(attachmentId)).toBe(pdf.length);
  expect(await served(url)).toBe(200);
});

it("keeps an expired draft referenced by a database file cell", async () => {
  const source = await page("Draft owner");
  const holder = await databaseRow();
  const cover = await upload(source);
  exec(
    "UPDATE pages SET props = ? WHERE id = ?",
    JSON.stringify({ files: [{ url: cover, name: "cover.png", size: png.length, mimeType: "image/png" }] }),
    holder,
  );
  await expireCoverDrafts(app, afterExpiry());

  expect(await size(fileId(cover))).toBe(png.length);
  expect(await served(cover)).toBe(200);
  expect(value("SELECT count(*) FROM mobile_cover_drafts")).toBe(0);
});

it("keeps an expired draft already used as a cover", async () => {
  const id = await page("Cover owner");
  const cover = await upload(id);
  const attachmentId = fileId(cover);
  const sessionId = value<string>("SELECT session_id FROM mobile_cover_drafts WHERE attachment_id = ?", attachmentId)!;
  await setCover(id, cover);
  // A cover written with a page INSERT can still have a draft record. The trigger handles UPDATE.
  app.db.$client.prepare("INSERT INTO mobile_cover_drafts(attachment_id, session_id, expires_at) VALUES (?, ?, ?)").run(attachmentId, sessionId, 1);

  await expireCoverDrafts(app, afterExpiry());

  expect(await size(attachmentId)).toBe(png.length);
  expect(await served(cover)).toBe(200);
  expect(value("SELECT count(*) FROM mobile_cover_drafts")).toBe(0);
});

it("retries expiry when another connection references a draft after the scan", async () => {
  const id = await page("Draft owner");
  const cover = await upload(id);
  const other = new Database(app.db.$client.name);
  const transaction = app.db.transaction.bind(app.db);
  const spy = vi.spyOn(app.db, "transaction").mockImplementationOnce((fn, config) => {
    other.prepare("UPDATE pages SET content_json = ? WHERE id = ?").run(doc(cover), id);
    return transaction(fn, config);
  });
  try {
    await expireCoverDrafts(app, afterExpiry());
    expect(spy).toHaveBeenCalledOnce();
    expect(value("SELECT count(*) FROM mobile_cover_drafts")).toBe(1);
    expect(await served(cover)).toBe(200);
  } finally {
    other.close();
    spy.mockRestore();
  }

  await expireCoverDrafts(app, afterExpiry());
  expect(value("SELECT count(*) FROM mobile_cover_drafts")).toBe(0);
  expect(await served(cover)).toBe(200);
});

it("retains a replaced cover's bytes until a folder backup releases its hold", async () => {
  const id = await page("Backup cover");
  const cover = await upload(id);
  const attachmentId = fileId(cover);
  await setCover(id, cover);
  const onError = vi.fn();
  const release = holdBackupFiles(app.db, app.config.dataDir, onError);
  try {
    await setCover(id, null);
    expect(await served(cover)).toBe(404);
    expect(await size(attachmentId)).toBe(png.length);
  } finally {
    release();
  }
  await expect.poll(() => size(attachmentId)).toBeNull();
  expect(onError).not.toHaveBeenCalled();
});

it("copies the current cover and body attachments but leaves unused drafts on the source", async () => {
  const source = await page("Has drafts");
  const cover = await upload(source);
  await setCover(source, cover);
  const bodyDraft = await upload(source);
  const unusedDraft = await upload(source);
  const body = await browserUpload(source);
  exec("UPDATE pages SET content_json = ? WHERE id = ?", doc(body.url, bodyDraft), source);

  const copy = ok(await admin.post(webPage(source) + "/duplicate", {})).page.id as string;
  const copiedCover = value<string>("SELECT cover FROM pages WHERE id = ?", copy)!;
  const copiedBody = value<string>("SELECT content_json FROM pages WHERE id = ?", copy)!;
  const copiedImages = Array.from(copiedBody.matchAll(/\/api\/attachments\/[0-9a-f-]{36}/g), ([url]) => url);
  expect(copiedCover).not.toBe(cover);
  expect(copiedImages).toHaveLength(2);
  expect(copiedImages).not.toContain(body.url);
  expect(copiedImages).not.toContain(bodyDraft);
  expect(value("SELECT count(*) FROM attachments WHERE page_id = ?", copy)).toBe(3);
  await expireCoverDrafts(app, afterExpiry());
  expect(await size(fileId(unusedDraft))).toBeNull();
  for (const url of [copiedCover, ...copiedImages]) expect(await served(url)).toBe(200);
});

/** Pause between reads once the real scanner has passed the row that the writer will edit. */
async function writeDuringScan(row: string, write: () => unknown, table: "pages" | "page_snapshots" = "pages") {
  const sqlite = app.db.$client;
  const rowid = sqlite.prepare<[string], bigint>(`SELECT rowid FROM ${table} WHERE id = ?`).safeIntegers().pluck().get(row);
  expect(rowid).toBeDefined();
  const prepare = sqlite.prepare.bind(sqlite);
  let markPaused!: () => void;
  const paused = new Promise<void>((resolve) => {
    markPaused = resolve;
  });
  let resume!: () => void;
  const wait = new Promise<void>((resolve) => {
    resume = resolve;
  });
  let seen = false;
  const spy = vi.spyOn(sqlite, "prepare").mockImplementation((query) => {
    const statement = prepare(query);
    if (query.startsWith("SELECT p.rowid,") && query.includes(`FROM main.${table} AS p`)) {
      const iterate = statement.iterate.bind(statement);
      vi.spyOn(statement, "iterate").mockImplementation(function* (...args) {
        try {
          for (const row of iterate(...args)) {
            if ((row as { rowid: bigint }).rowid === rowid) seen = true;
            yield row;
          }
        } finally {
          if (seen) {
            seen = false;
            vi.mocked(scanTurn).mockImplementationOnce(() => {
              markPaused();
              return wait;
            });
          }
        }
      });
    }
    return statement;
  });
  const pass = expireCoverDrafts(app, afterExpiry());
  try {
    await Promise.race([
      paused,
      pass.then(() => {
        throw new Error("Expiry finished before the target row was read");
      }),
    ]);
    expect(sqlite.inTransaction).toBe(false);
    await write();
  } finally {
    spy.mockRestore();
    resume();
    await pass;
  }
}

it.each([
  ["browser document PUT", async (id: string, url: string) => ok(await admin.put(`${webPage(id)}/content`, { content: imageDoc(url) }))],
  ["collaboration writeContent", (id: string, url: string) => writeContent(app.collab, app.db, id, imageDoc(url))],
  ["browser cover PATCH", async (id: string, url: string) => ok(await admin.patch(webPage(id), { cover: url }))],
  ["device page.setCover", setCover],
] as const)("keeps a reference written to a scanned page through %s", async (_name, writer) => {
  const id = await page("Draft owner");
  const cover = await upload(id);
  await writeDuringScan(id, () => writer(id, cover));
  expect(await served(cover)).toBe(200);
  expect(await size(fileId(cover))).toBe(png.length);
  expect(value("SELECT count(*) FROM mobile_cover_drafts")).toBe(0);
});

it("keeps a file cell patched after the row was scanned", async () => {
  const { database } = ok(await admin.post("/api/databases", { workspaceId: space, parentId: null, title: "Files" }));
  const properties = `/api/databases/${database.id}/properties`;
  const rows = `/api/databases/${database.id}/rows`;
  const property = ok(await admin.post(properties, { name: "File", type: "file", config: {} })).property;
  const row: string = ok(await admin.post(rows, { title: "Holder" })).row.id;
  const cover = await upload(row);
  await writeDuringScan(row, async () => ok(await admin.patch(`${rows}/${row}`, { values: { [property.id]: [{ id: fileId(cover), name: "cover.png" }] } })));
  expect(await served(cover)).toBe(200);
  expect(await size(fileId(cover))).toBe(png.length);
  expect(value("SELECT count(*) FROM mobile_cover_drafts")).toBe(0);
});

it("rechecks a late cover update even when the draft record is still pending", async () => {
  const id = await page("Draft owner");
  const cover = await upload(id);
  const attachmentId = fileId(cover);
  const sessionId = value<string>("SELECT session_id FROM mobile_cover_drafts WHERE attachment_id = ?", attachmentId)!;

  await writeDuringScan(id, () => {
    exec("UPDATE pages SET cover = ? WHERE id = ?", cover, id);
    // Keep the candidate pending so the late cover must be found in the changed row.
    exec("INSERT INTO mobile_cover_drafts(attachment_id, session_id, expires_at) VALUES (?, ?, 1)", attachmentId, sessionId);
  });

  expect(await served(cover)).toBe(200);
  expect(await size(attachmentId)).toBe(png.length);
  expect(value("SELECT count(*) FROM mobile_cover_drafts")).toBe(0);
});

it("keeps a reference written to an already scanned history version", async () => {
  const id = await page("Draft owner");
  const snapshot = randomUUID();
  exec("INSERT INTO page_snapshots(id, page_id, title, content, authors, created_at) VALUES (?, ?, 'History', ?, '[]', 1)", snapshot, id, doc());
  const cover = await upload(id);
  await writeDuringScan(snapshot, () => exec("UPDATE page_snapshots SET content = ? WHERE id = ?", doc(cover), snapshot), "page_snapshots");
  expect(await size(fileId(cover))).toBe(png.length);
  expect(value("SELECT count(*) FROM mobile_cover_drafts")).toBe(0);
});

function addFiller(count: number) {
  exec(
    `
    WITH RECURSIVE n(i) AS (VALUES(1) UNION ALL SELECT i+1 FROM n WHERE i < ?)
    INSERT INTO pages(id, workspace_id, title) SELECT hex(randomblob(16)), ?, 'Filler' FROM n;
  `,
    count,
    space,
  );
}

it.each(["move the reference", "move the rowid"] as const)("keeps a draft when a writer can %s behind the scan cursor", async (operation) => {
  const early = await page("Scanned early");
  const cover = await upload(early);
  addFiller(128);
  const late = await page("Scanned later");
  exec("UPDATE pages SET content_json = ? WHERE id = ?", doc(cover), late);

  await writeDuringScan(early, () =>
    app.db.$client.transaction(() => {
      if (operation === "move the reference") {
        exec("UPDATE pages SET content_json = ? WHERE id = ?", doc(cover), early);
        exec("UPDATE pages SET content_json = NULL WHERE id = ?", late);
      } else {
        exec("UPDATE pages SET _rowid_ = -1 WHERE id = ?", late);
      }
    })(),
  );

  expect(await size(fileId(cover))).toBe(png.length);
  expect(value("SELECT count(*) FROM mobile_cover_drafts")).toBe(0);
});

it("defers a second connection's write to an already scanned page", async () => {
  const id = await page("Draft owner");
  const cover = await upload(id);
  const other = new Database(app.db.$client.name);
  try {
    await writeDuringScan(id, () => other.prepare("UPDATE pages SET content_json = ? WHERE id = ?").run(doc(cover), id));
  } finally {
    other.close();
  }
  expect(await size(fileId(cover))).toBe(png.length);
  expect(value("SELECT count(*) FROM mobile_cover_drafts")).toBe(1);

  await expireCoverDrafts(app, afterExpiry());
  expect(await size(fileId(cover))).toBe(png.length);
  expect(value("SELECT count(*) FROM mobile_cover_drafts")).toBe(0);
});

it("reclaims an unreferenced draft after a mid-scan write rolls back", async () => {
  const id = await page("Draft owner");
  const cover = await upload(id);
  addFiller(80);

  await writeDuringScan(id, () => {
    const rolledBack = app.db.$client.transaction(() => {
      exec("UPDATE pages SET content_json = ? WHERE workspace_id = ?", doc(cover), space);
      throw new Error("roll back the edit");
    });
    expect(rolledBack).toThrow("roll back the edit");
  });

  expect(await size(fileId(cover))).toBeNull();
  expect(value("SELECT count(*) FROM mobile_cover_drafts")).toBe(0);
});

it("clears the device's expired draft limit under steady unrelated edits", async () => {
  const id = await page("Draft owner");
  const other = await page("Someone editing");
  addFiller(512);
  for (let index = 0; index < MAX_COVER_DRAFTS_PER_DEVICE; index++) await upload(id);
  expect(ok(await requestUpload(id), 429).error).toBe("cover_draft_limit");

  let done = false;
  let writes = 0;
  const pass = expireCoverDrafts(app, afterExpiry()).finally(() => {
    done = true;
  });
  const writer = (async () => {
    const update = app.db.$client.prepare("UPDATE OR ABORT pages SET cover = ? WHERE id = ?");
    while (!done) {
      await new Promise<void>((resolve) => setImmediate(resolve));
      if (!done) {
        update.run(`gradient:edit-${writes}`, other);
        writes++;
      }
    }
  })();
  await Promise.all([pass, writer]);

  expect(writes).toBeGreaterThan(4);
  expect(value("SELECT count(*) FROM mobile_cover_drafts")).toBe(0);
  expect(await upload(id)).toMatch(/^\/api\/attachments\//);
});

it("clears unreferenced drafts when a 600 KB page is edited during every pass", async () => {
  const id = await page("Draft owner");
  const edited = await page("Large document");

  for (let pass = 0; pass < 3; pass++) {
    const orphan = await upload(id);
    const referenced = await upload(id);
    const body = imageDoc(referenced);
    const content = {
      ...body,
      content: [{ type: "paragraph", content: [{ type: "text", text: `Edit ${pass} ${"0123456789".repeat(60_000)}` }] }, ...body.content],
    };
    await writeDuringScan(edited, () => exec("UPDATE pages SET content_json = ? WHERE id = ?", JSON.stringify(content), edited));
    expect(await size(fileId(orphan))).toBeNull();
    expect(await served(referenced)).toBe(200);
    expect(value("SELECT count(*) FROM mobile_cover_drafts")).toBe(0);
  }
});
