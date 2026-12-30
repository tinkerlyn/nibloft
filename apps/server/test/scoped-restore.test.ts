import { createHash, randomUUID } from "node:crypto";
import { createWriteStream } from "node:fs";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { pipeline } from "node:stream/promises";
import { FILE_INTERCHANGE_MANIFEST } from "@nibloft/shared";
import { bytesToBase64, encodeStroke } from "@nibloft/surface";
import Database from "better-sqlite3";
import { and, eq } from "drizzle-orm";
import { afterEach, expect, it, vi } from "vitest";
import yauzl from "yauzl";
import yazl from "yazl";
import { openDb } from "../src/db/index.js";
import {
  attachments,
  databaseProperties,
  filePageBodies,
  instanceSettings,
  pages,
  teams,
  users,
  workspaceMembers,
  workspaceOwnership,
  workspaces,
} from "../src/db/schema.js";
import { storageReservations } from "../src/db/storage-schema.js";
import * as files from "../src/files.js";
import * as importer from "../src/import-files.js";
import { scopedRestoreDrill } from "../src/machine/scoped-restore.js";
import { newOperation } from "../src/change-context.js";
import { createDemo } from "../src/demo.js";
import { accountSpace, createStarterSpace } from "../src/own-space.js";
import { captureScopedBackup, verifyScopedBackup, type ScopedBackupScope } from "../src/scoped-backup.js";
import { scopedBackupManifestSchema, type ScopedBackupManifest } from "../src/scoped-backup-format.js";
import { getInstanceSettings } from "../src/settings.js";
import { importSingleSurface, parseSurfaceArchive } from "../src/surface-import.js";
import { SURFACE_ASSET_MANIFEST } from "../src/surface-workspace-assets.js";

// Each test runs whole servers for its capture and its drill, several of them for more than one.
vi.setConfig({ testTimeout: 30_000 });

const roots: string[] = [];
const dbs: ReturnType<typeof openDb>[] = [];
const digest = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const paragraph = (text: string) => ({ type: "paragraph", content: [{ type: "text", text }] });
afterEach(async () => {
  vi.useRealTimers();
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
  for (const db of dbs.splice(0)) db.$client.close();
  for (const root of roots.splice(0)) await fs.rm(root, { force: true, recursive: true });
});

async function fixture() {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), "nibloft-restore-test-"));
  roots.push(root);
  const dataDir = path.join(root, "data");
  const scratchRoot = path.join(root, "scratch");
  await fs.mkdir(path.join(dataDir, "uploads"), { recursive: true });
  await fs.mkdir(scratchRoot, { mode: 0o700 });
  await fs.writeFile(path.join(scratchRoot, "sibling-sentinel"), "preserve me");
  const db = openDb(":memory:");
  dbs.push(db);
  const owner = randomUUID();
  db.insert(users).values({ id: owner, email: "source@example.invalid", passwordHash: "source hash sentinel", name: "Fixture" }).run();
  db.insert(instanceSettings)
    .values({ id: "default", config: { ...getInstanceSettings(db), pageTypes: { file: true, whiteboard: true, notebook: true } } })
    .run();
  const teamId = randomUUID();
  db.insert(teams).values({ id: teamId, name: "Fixture team" }).run();
  const account = accountSpace(db, owner);
  const teamSpace = () => {
    const id = randomUUID();
    db.insert(workspaces).values({ id, name: "Fixture space", createdBy: owner, kind: "shared" }).run();
    db.insert(workspaceOwnership).values({ workspaceId: id, teamId }).run();
    return id;
  };
  const document = (workspaceId: string, title: string, values: Partial<typeof pages.$inferInsert> = {}) =>
    db
      .insert(pages)
      .values({ id: randomUUID(), workspaceId, createdBy: owner, title, ...values })
      .returning()
      .get().id;
  const file = async (pageId: string, filename: string, contents: string | Buffer, primary = false) => {
    const id = randomUUID();
    const bytes = Buffer.from(contents);
    await fs.writeFile(path.join(dataDir, "uploads", id), bytes);
    db.insert(attachments)
      .values({ id, pageId, filename, mimeType: primary ? "application/pdf" : "application/octet-stream", size: bytes.length, sha256: digest(bytes) })
      .run();
    if (primary) db.insert(filePageBodies).values({ attachmentId: id, pageId }).run();
    return id;
  };
  const capture = (scope: ScopedBackupScope) =>
    captureScopedBackup({ db, dataDir, flushPendingStores() {} }, scope, scratchRoot, { scope, assertAuthorized() {} });
  return { db, owner, account, teamId, teamSpace, document, file, capture, dataDir, scratchRoot };
}

async function manifestAt(directory: string) {
  return scopedBackupManifestSchema.parse(JSON.parse(await fs.readFile(path.join(directory, "manifest.json"), "utf8")));
}

async function writeManifest(directory: string, manifest: ScopedBackupManifest) {
  const bytes = Buffer.from(JSON.stringify(manifest));
  const archives = manifest.workspaces.flatMap(({ archives }) => archives);
  await fs.writeFile(path.join(directory, "manifest.json"), bytes);
  return {
    version: manifest.version,
    ...("scopeDefinition" in manifest && { scopeDefinition: manifest.scopeDefinition }),
    manifestBytes: bytes.length,
    manifestSha256: digest(bytes),
    archiveCount: archives.length,
    pageCount: archives.reduce((count, archive) => count + archive.pages, 0),
    attachmentCount: archives.reduce((count, archive) => count + archive.attachments, 0),
    limitations: manifest.limitations,
  };
}

async function rewriteZip(directory: string, name: string, replace: (name: string, contents: Buffer) => Buffer | undefined) {
  const disk = path.join(directory, name);
  const source = await yauzl.openPromise(disk, { lazyEntries: true });
  const target = new yazl.ZipFile();
  try {
    for await (const entry of source.eachEntry()) {
      const stream = await source.openReadStreamPromise(entry);
      const chunks = [];
      for await (const chunk of stream) chunks.push(chunk as Buffer);
      const contents = replace(entry.fileName, Buffer.concat(chunks));
      if (contents) target.addBuffer(contents, entry.fileName, { compress: entry.compressionMethod !== 0 });
    }
  } finally {
    source.close();
  }
  const finished = pipeline(target.outputStream, createWriteStream(disk));
  target.end();
  await finished;
  const bytes = await fs.readFile(disk);
  return { bytes: bytes.length, sha256: digest(bytes) };
}

it("runs account and multi-workspace team drills against actual surface, Markdown and File captures", async () => {
  const f = await fixture();
  const accountScope = { kind: "account", id: f.owner } as const;
  const teamScope = { kind: "team", id: f.teamId } as const;
  const privateDoc = f.document(f.account, "Account only", { contentJson: { type: "doc", content: [paragraph("Account recovery")] } });
  const legacy = f.teamSpace();
  const legacyRoot = f.document(legacy, "Legacy root");
  const legacyTable = f.document(legacy, "Legacy records", { parentId: legacyRoot, kind: "database" });
  f.db.insert(databaseProperties).values({ id: randomUUID(), databaseId: legacyTable, type: "title", name: "Name" }).run();
  f.document(legacy, "Legacy record", { parentId: legacyTable, kind: "row" });
  f.document(legacy, "Second root");
  const fileSpace = f.teamSpace();
  const separate = f.document(fileSpace, "Separate PDF", { pageType: "file" });
  await f.file(separate, "separate.pdf", "%PDF-1.6\nseparate\n%%EOF", true);
  const legacyAsset = await f.file(legacyRoot, "raw.md", "Payload with a misleading extension");
  const mixed = f.teamSpace();
  f.db.insert(workspaceMembers).values({ workspaceId: mixed, userId: f.owner, role: "owner" }).run();
  const parent = f.document(mixed, "Mixed parent");
  const table = f.document(mixed, "Records", { parentId: parent, kind: "database" });
  const count = randomUUID();
  f.db
    .insert(databaseProperties)
    .values([
      { id: randomUUID(), databaseId: table, type: "title", name: "Name", position: 0 },
      { id: count, databaseId: table, type: "number", name: "Count", position: 1 },
    ])
    .run();
  f.document(mixed, "Record", { kind: "row", parentId: table, props: { [count]: 42 } });
  const drawing = bytesToBase64(
    encodeStroke({
      ink: "pen",
      width: 3,
      color: "default",
      blend: "normal",
      t0: 0,
      points: [
        { x: 2, y: 1, w: 3, dt: 0 },
        { x: 7, y: 5, w: 2, dt: 15 },
      ],
    }),
  );
  const today = new Date().toISOString();
  for (const pageType of ["notebook", "whiteboard"] as const) {
    const pageId = randomUUID();
    const scopeId = pageType === "whiteboard" ? pageId : randomUUID();
    const sheet = pageType === "notebook";
    importSingleSurface(
      f.db,
      { userId: f.owner, workspaceId: mixed, parentId: parent },
      parseSurfaceArchive({
        format: "nibloft-surface",
        version: 1,
        pageId,
        pageType,
        title: pageType,
        exportedAt: today,
        scopes: [{ id: scopeId, kind: sheet ? "sheet" : "board", order: "a0", height: sheet ? 900 : null, paper: sheet ? { kind: "plain" } : null }],
        items: [{ id: randomUUID(), scopeId, type: "stroke", order: "a0", payload: { data: drawing }, createdAt: today }],
      }),
    );
  }
  const pdf = f.document(mixed, "Mixed PDF", { parentId: parent, pageType: "file" });
  await f.file(pdf, "original.pdf", "%PDF-1.4\nmixed\n%%EOF", true);
  const ordinary = await f.file(parent, "file.bin", "ordinary original bytes");
  f.db
    .update(pages)
    .set({
      contentJson: {
        type: "doc",
        content: [
          paragraph("Representative linked content"),
          { type: "pageLink", attrs: { pageId: table } },
          { type: "pageLink", attrs: { pageId: pdf } },
          { type: "pageLink", attrs: { pageId: privateDoc } },
          { type: "fileAttachment", attrs: { url: `/api/attachments/${ordinary}` } },
        ],
      },
    })
    .where(eq(pages.id, parent))
    .run();
  const sourceRows = f.db.select().from(pages).all();
  const sourceFiles = await fs.readdir(path.join(f.dataDir, "uploads"));
  const network = vi.spyOn(globalThis, "fetch").mockRejectedValue(new Error("Unexpected request"));
  for (const scope of [accountScope, teamScope]) {
    const copy = await f.capture(scope);
    const lookup = vi.spyOn(files, "fileStore");
    try {
      const authorize = vi.fn();
      const drill = scopedRestoreDrill({ scope, scratchRoot: f.scratchRoot });
      expect(copy.verification.archiveCount).toBe(scope.kind === "team" ? 3 : 1);
      await expect(drill({ scope, ...copy, assertAuthorized: authorize })).resolves.toBeUndefined();
      await expect(drill({ scope, ...copy, assertAuthorized: authorize })).resolves.toBeUndefined();
      expect(lookup).not.toHaveBeenCalled();
      expect(authorize.mock.calls.length).toBeGreaterThan(10);
      expect(await fs.readdir(copy.directory)).toContain("manifest.json");
    } finally {
      lookup.mockRestore();
      await copy.dispose();
    }
  }
  expect(network).not.toHaveBeenCalled();
  expect(f.db.select().from(pages).all()).toEqual(sourceRows);
  expect(await fs.readdir(path.join(f.dataDir, "uploads"))).toEqual(sourceFiles);
  expect(await fs.readFile(path.join(f.dataDir, "uploads", legacyAsset), "utf8")).toBe("Payload with a misleading extension");
  expect(await fs.readdir(f.scratchRoot)).toEqual(["sibling-sentinel"]);
});

it.each(["account", "team"] as const)("reopens a mixed %s capture with fresh hierarchy, row values, links and exact originals", async (kind) => {
  const f = await fixture();
  const scope = { kind, id: kind === "account" ? f.owner : f.teamId };
  const workspaceId = kind === "account" ? f.account : f.teamSpace();
  const excluded = f.document(kind === "account" ? f.teamSpace() : f.account, "Out of scope");
  const parent = f.document(workspaceId, "Project");
  const table = f.document(workspaceId, "Records", { kind: "database", parentId: parent });
  const count = randomUUID();
  f.db
    .insert(databaseProperties)
    .values([
      { id: randomUUID(), databaseId: table, name: "Name", type: "title", position: 0 },
      { id: count, databaseId: table, name: "Count", type: "number", position: 1 },
    ])
    .run();
  const title = "File row ".repeat(65).trim();
  const row = f.document(workspaceId, "Notes", { kind: "row", parentId: table, position: 0, props: { [count]: 42 } });
  const pdfRow = f.document(workspaceId, title, { kind: "row", parentId: table, position: 1, pageType: "file", props: { [count]: 7 } });
  const pdf = await fs.readFile(new URL("./fixtures/rent.pdf", import.meta.url));
  const ordinary = Buffer.from("ordinary original bytes");
  const pdfId = await f.file(pdfRow, "original.pdf", pdf, true);
  const ordinaryId = await f.file(parent, "original.bin", ordinary);
  f.db
    .update(pages)
    .set({
      contentJson: {
        type: "doc",
        content: [
          paragraph("Project body"),
          ...[table, row, pdfRow, excluded].map((pageId) => ({ type: "pageLink", attrs: { pageId } })),
          { type: "fileAttachment", attrs: { url: `/api/attachments/${ordinaryId}` } },
        ],
      },
    })
    .where(eq(pages.id, parent))
    .run();

  const copy = await f.capture(scope);
  const originalImport = importer.runFileImport;
  const inspect = vi.fn<(options: importer.FileImportOptions) => Promise<void>>(async ({ db, dataDir }) => {
    expect(db).not.toBe(f.db);
    expect(dataDir).not.toBe(f.dataDir);
    const restored = db.select().from(pages).all();
    expect(restored).toHaveLength(4);
    expect(restored.every(({ id }) => ![parent, table, row, pdfRow, excluded].includes(id))).toBe(true);
    const project = restored.find((page) => page.title === "Project")!;
    const records = restored.find((page) => page.kind === "database")!;
    const notes = restored.find((page) => page.title === "Notes")!;
    const copiedPdf = restored.find((page) => page.pageType === "file")!;
    const column = db.select().from(databaseProperties).where(eq(databaseProperties.name, "Count")).get()!;
    expect(project).toMatchObject({ parentId: null, contentText: expect.stringContaining("Project body") });
    expect(records.parentId).toBe(project.id);
    expect(column).toMatchObject({ databaseId: records.id, type: "number" });
    expect(notes).toMatchObject({ parentId: records.id, position: 0, props: { [column.id]: 42 } });
    expect(copiedPdf).toMatchObject({ kind: "row", parentId: records.id, title, position: 1, props: { [column.id]: 7 } });
    const body = JSON.stringify(project.contentJson);
    for (const id of [records.id, notes.id, copiedPdf.id]) expect(body).toContain(id);
    for (const id of [table, row, pdfRow, excluded, ordinaryId]) expect(body).not.toContain(id);
    const restoredFiles = db.select().from(attachments).all();
    expect(restoredFiles).toHaveLength(2);
    for (const [pageId, sourceId, sourceBytes] of [
      [project.id, ordinaryId, ordinary],
      [copiedPdf.id, pdfId, pdf],
    ] as const) {
      const attachment = restoredFiles.find((file) => file.pageId === pageId)!;
      expect(attachment).toMatchObject({ size: sourceBytes.length, sha256: digest(sourceBytes) });
      expect(attachment.id).not.toBe(sourceId);
      expect(digest(await fs.readFile(path.join(dataDir, "uploads", attachment.id)))).toBe(digest(sourceBytes));
      if (pageId === project.id) expect(body).toContain(`/api/attachments/${attachment.id}`);
      else expect(db.select().from(filePageBodies).get()).toMatchObject({ pageId, attachmentId: attachment.id });
    }
  });
  vi.spyOn(importer, "runFileImport").mockImplementation(async (options) => {
    await originalImport(options);
    await inspect(options);
  });
  try {
    expect(await fs.readdir(copy.directory)).toEqual(["manifest.json", "workspace-1-mixed.zip"]);
    expect(copy.verification).toMatchObject({ archiveCount: 1, pageCount: 4, attachmentCount: 2 });
    const drill = scopedRestoreDrill({ scope, scratchRoot: f.scratchRoot });
    await expect(drill({ scope, ...copy, assertAuthorized() {} })).resolves.toBeUndefined();
    expect(inspect).toHaveBeenCalledOnce();
    const [{ db, dataDir }] = inspect.mock.calls[0]!;
    expect(db.$client.open).toBe(false);
    await expect(fs.stat(dataDir)).rejects.toMatchObject({ code: "ENOENT" });
  } finally {
    await copy.dispose();
  }
  expect(await fs.readdir(f.scratchRoot)).toEqual(["sibling-sentinel"]);
});

/** An account's Home, its starter space with the demo page, and a space it shares, written in by someone else. */
async function personalFixture() {
  const f = await fixture();
  const other = randomUUID();
  f.db.insert(users).values({ id: other, email: "colleague@example.invalid", passwordHash: "colleague hash sentinel", name: "Colleague sentinel" }).run();
  f.document(f.account, "Home note", { contentJson: { type: "doc", content: [paragraph("Home body")] } });
  const starter = createStarterSpace(f.db, f.owner, "en");
  await createDemo(f.db, f.dataDir, f.owner, newOperation("copy", f.owner));
  const shared = randomUUID();
  f.db.insert(workspaces).values({ id: shared, name: "Shared by the account", createdBy: f.owner, kind: "shared" }).run();
  f.db
    .insert(workspaceMembers)
    .values([
      { workspaceId: shared, userId: f.owner, role: "owner" },
      { workspaceId: shared, userId: other, role: "editor" },
    ])
    .run();
  const written = f.document(shared, "By the colleague", { createdBy: other, contentJson: { type: "doc", content: [paragraph("Colleague's words")] } });
  await f.file(written, "colleague.bin", "colleague's bytes");
  const pdf = f.document(shared, "Shared PDF", { pageType: "file", createdBy: other });
  await f.file(pdf, "shared.pdf", "%PDF-1.6\nshared\n%%EOF", true);
  const today = new Date().toISOString();
  for (const pageType of ["notebook", "whiteboard"] as const) {
    const pageId = randomUUID();
    const sheet = pageType === "notebook";
    const scopeId = sheet ? randomUUID() : pageId;
    importSingleSurface(
      f.db,
      { userId: other, workspaceId: shared, parentId: null },
      parseSurfaceArchive({
        format: "nibloft-surface",
        version: 1,
        pageId,
        pageType,
        title: `Shared ${pageType}`,
        exportedAt: today,
        scopes: [{ id: scopeId, kind: sheet ? "sheet" : "board", order: "a0", height: sheet ? 900 : null, paper: sheet ? { kind: "plain" } : null }],
        items: [],
      }),
    );
  }
  return { ...f, other, starter, shared, scope: { kind: "account", id: f.owner } as const };
}

it("reopens every space of a personal backup under one new owner, also after a space changed hands", async () => {
  const f = await personalFixture();
  const copy = await f.capture(f.scope);
  try {
    const manifest = await manifestAt(copy.directory);
    expect(manifest.workspaces.map(({ id }) => id)).toEqual([f.account, ...[f.starter, f.shared].sort()]);
    expect(manifest.workspaces.find(({ id }) => id === f.shared)!.archives).toMatchObject([{ format: "surface", pages: 4, attachments: 2 }]);

    // The shared space goes to the colleague, and the starter space to a team.
    f.db
      .update(workspaceMembers)
      .set({ role: "owner" })
      .where(and(eq(workspaceMembers.workspaceId, f.shared), eq(workspaceMembers.userId, f.other)))
      .run();
    f.db
      .delete(workspaceMembers)
      .where(and(eq(workspaceMembers.workspaceId, f.shared), eq(workspaceMembers.userId, f.owner)))
      .run();
    f.db.insert(workspaceOwnership).values({ workspaceId: f.starter, teamId: f.teamId }).run();
    const access = () => [f.db.select().from(workspaceMembers).all(), f.db.select().from(workspaceOwnership).all(), f.db.select().from(users).all()];
    const before = access();

    const original = importer.runFileImport;
    const titles: string[] = [];
    vi.spyOn(importer, "runFileImport").mockImplementation(async (options) => {
      await original(options);
      const people = options.db.select().from(users).all();
      expect(people).toMatchObject([{ email: "restore-drill@example.invalid", passwordHash: "!" }]);
      expect(
        options.db
          .select()
          .from(workspaceMembers)
          .all()
          .every(({ userId }) => userId === people[0]!.id),
      ).toBe(true);
      const restored = options.db.select().from(pages).where(eq(pages.workspaceId, options.workspaceId)).all();
      expect(restored.every(({ createdBy }) => createdBy === people[0]!.id)).toBe(true);
      expect(JSON.stringify(restored)).not.toMatch(/sentinel|colleague@/i);
      titles.push(...restored.map(({ title }) => title));
    });
    const drill = scopedRestoreDrill({ scope: f.scope, scratchRoot: f.scratchRoot });
    await expect(drill({ scope: f.scope, ...copy, assertAuthorized() {} })).resolves.toBeUndefined();
    expect(titles).toEqual(expect.arrayContaining(["Home note", "Discover Nibloft", "By the colleague", "Shared PDF", "Shared notebook", "Shared whiteboard"]));
    expect(access()).toEqual(before);
    const next = await f.capture(f.scope);
    expect((await manifestAt(next.directory)).workspaces.map(({ id }) => id)).toEqual([f.account]);
    await next.dispose();
  } finally {
    await copy.dispose();
  }
  expect(await fs.readdir(f.scratchRoot)).toEqual(["sibling-sentinel"]);
});

it("still verifies and reopens captures from before the scope definition was recorded", async () => {
  const f = await personalFixture();
  const copy = await f.capture(f.scope);
  try {
    const current = await manifestAt(copy.directory);
    if (current.version !== 2) throw new Error("A new capture records its scope definition");
    const { scopeDefinition, ...common } = current;
    const spaces = current.workspaces.map(({ kind: _kind, ...workspace }) => workspace);
    const readable = async (manifest: object) => {
      const verification = await writeManifest(copy.directory, manifest as ScopedBackupManifest);
      return verifyScopedBackup(copy.directory, f.scope, verification).then((actual) => {
        expect(actual).toEqual(verification);
        return verification;
      });
    };
    const refused = { code: "integrity_failed" };
    // An account's capture held its Home only. Anything else is neither the old definition nor the new one.
    await expect(readable({ ...common, version: 1, workspaces: spaces })).rejects.toMatchObject(refused);
    await expect(readable({ ...common, version: 2 })).rejects.toMatchObject(refused);
    await expect(readable({ ...current, scopeDefinition: "team_owned_spaces" })).rejects.toMatchObject(refused);
    await expect(readable({ ...current, workspaces: [...current.workspaces].reverse() })).rejects.toMatchObject(refused);
    expect(scopeDefinition).toBe("account_home_and_owned_spaces");
    await readable(current);

    for (const { archives } of spaces.slice(1)) for (const { name } of archives) await fs.rm(path.join(copy.directory, name));
    const verification = await readable({ ...common, version: 1, workspaces: spaces.slice(0, 1) });
    expect(verification).not.toHaveProperty("scopeDefinition");
    const imports = vi.spyOn(importer, "runFileImport");
    const drill = scopedRestoreDrill({ scope: f.scope, scratchRoot: f.scratchRoot });
    await expect(drill({ scope: f.scope, directory: copy.directory, verification, assertAuthorized() {} })).resolves.toBeUndefined();
    expect(imports).toHaveBeenCalledOnce();
  } finally {
    await copy.dispose();
  }
});

it("reopens a legacy Markdown and File pair in the same workspace", async () => {
  const f = await fixture();
  const scope = { kind: "team", id: f.teamId } as const;
  const markdownSpace = f.teamSpace();
  const fileSpace = f.teamSpace();
  const root = f.document(markdownSpace, "Legacy parent");
  f.document(markdownSpace, "Legacy child", { parentId: root });
  const pdfPage = f.document(fileSpace, "Legacy File", { pageType: "file" });
  const pdf = await fs.readFile(new URL("./fixtures/rent.pdf", import.meta.url));
  await f.file(pdfPage, "original.pdf", pdf, true);
  const copy = await f.capture(scope);
  try {
    // Reassemble the historical manifest from the genuine standalone Markdown and File ZIPs.
    const manifest = await manifestAt(copy.directory);
    const markdown = manifest.workspaces.find(({ id }) => id === markdownSpace)!;
    const file = manifest.workspaces.find(({ id }) => id === fileSpace)!.archives[0]!;
    const correspondence = [
      [markdown.archives[0]!, "workspace-1-markdown.zip"],
      [file, "workspace-1-file.zip"],
    ] as const;
    for (const [archive, name] of correspondence) {
      await fs.rename(path.join(copy.directory, archive.name), path.join(copy.directory, name));
      archive.name = name;
    }
    const { capturedAt, limitations } = manifest;
    const verification = await writeManifest(copy.directory, {
      format: "nibloft-scoped-backup",
      version: 1,
      scope,
      capturedAt,
      limitations: [...limitations, "separate_file_import"],
      workspaces: [{ id: markdown.id, name: markdown.name, archives: [...markdown.archives, file] }],
    });
    await expect(verifyScopedBackup(copy.directory, scope, verification)).resolves.toEqual(verification);
    const imports = vi.spyOn(importer, "runFileImport");
    const drill = scopedRestoreDrill({ scope, scratchRoot: f.scratchRoot });
    await expect(drill({ scope, directory: copy.directory, verification, assertAuthorized() {} })).resolves.toBeUndefined();
    expect(imports.mock.calls.map(([options]) => options.uploads[0]!.name)).toEqual(["workspace-1-markdown.zip", "workspace-1-file.zip"]);
    expect(imports.mock.calls[0]![0].workspaceId).toBe(imports.mock.calls[1]![0].workspaceId);
  } finally {
    await copy.dispose();
  }
  expect(await fs.readdir(f.scratchRoot)).toEqual(["sibling-sentinel"]);
});

it.each([
  "missing asset manifest",
  "malformed asset manifest",
  "missing database JSON",
  "missing File manifest",
  "only File pages",
  "declared as surface",
  "paired with a File ZIP",
])("refuses a mixed archive with %s and matching trusted digests", async (change) => {
  const f = await fixture();
  const scope = { kind: "team", id: f.teamId } as const;
  const workspaceId = f.teamSpace();
  const parent = f.document(workspaceId, "Project");
  const table = f.document(workspaceId, "Records", { kind: "database", parentId: parent });
  f.db.insert(databaseProperties).values({ id: randomUUID(), databaseId: table, name: "Name", type: "title" }).run();
  const pdf = f.document(workspaceId, "File", { pageType: "file" });
  await f.file(pdf, "original.pdf", "%PDF-1.6\noriginal bytes\n%%EOF", true);
  const copy = await f.capture(scope);
  try {
    const manifest = await manifestAt(copy.directory);
    const archives = manifest.workspaces[0]!.archives;
    const archive = archives[0]!;
    if (change === "paired with a File ZIP") {
      const name = "workspace-1-file.zip";
      await fs.copyFile(path.join(copy.directory, archive.name), path.join(copy.directory, name));
      archives.push({ ...archive, name, format: "file" });
    } else if (change === "declared as surface") {
      const name = "workspace-1-surface.zip";
      await fs.rename(path.join(copy.directory, archive.name), path.join(copy.directory, name));
      Object.assign(archive, { name, format: "surface" });
    } else {
      const digest = await rewriteZip(copy.directory, archive.name, (name, contents) => {
        if (change === "missing asset manifest" && name === SURFACE_ASSET_MANIFEST) return;
        if (change === "malformed asset manifest" && name === SURFACE_ASSET_MANIFEST) return Buffer.from('{"version":2,"assets":[]}');
        if (change === "missing database JSON" && name === "Project/Records.json") return;
        if (change === "missing File manifest" && name === FILE_INTERCHANGE_MANIFEST) return;
        if (change === "only File pages" && (name === "Project.md" || name.startsWith("Project/"))) return;
        return contents;
      });
      Object.assign(archive, digest);
      if (change === "only File pages") archive.pages -= 2;
    }
    const verification = await writeManifest(copy.directory, manifest);
    if (change === "paired with a File ZIP") {
      await expect(verifyScopedBackup(copy.directory, scope, verification)).rejects.toMatchObject({ code: "integrity_failed" });
    } else {
      await expect(verifyScopedBackup(copy.directory, scope, verification)).resolves.toEqual(verification);
    }
    const imports = vi.spyOn(importer, "runFileImport");
    const drill = scopedRestoreDrill({ scope, scratchRoot: f.scratchRoot });
    await expect(drill({ scope, directory: copy.directory, verification, assertAuthorized() {} })).rejects.toMatchObject({ code: "archive_invalid" });
    expect(imports).not.toHaveBeenCalled();
    expect((await fs.readdir(copy.directory)).sort()).toEqual(["manifest.json", ...archives.map(({ name }) => name).sort()]);
  } finally {
    await copy.dispose();
  }
  expect(await fs.readdir(f.scratchRoot)).toEqual(["sibling-sentinel"]);
});

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((done) => {
    resolve = done;
  });
  return { promise, resolve };
}

function pausedWrite(db: ReturnType<typeof openDb>) {
  const entered = deferred<string>();
  const resume = deferred<void>();
  const reservation = () => db.select().from(storageReservations).get();
  return {
    db,
    reservation,
    resume: resume.resolve,
    async pause(id: string) {
      entered.resolve(id);
      await resume.promise;
    },
    writing(task: Promise<void>) {
      return Promise.race([
        entered.promise,
        task.then(() => {
          throw new Error("Import completed before writing a file");
        }),
      ]);
    },
  };
}

it.each(["revocation", "write failure"])("releases only the drill's leases and storage after %s with concurrent imports", async (failure) => {
  const f = await fixture();
  const scope = { kind: "team", id: f.teamId } as const;
  const workspaceId = f.teamSpace();
  f.db.insert(workspaceMembers).values({ workspaceId, userId: f.owner, role: "owner" }).run();
  const contents = "%PDF-1.6\noriginal bytes\n%%EOF";
  const page = f.document(workspaceId, "Source PDF", { pageType: "file" });
  const sourceId = await f.file(page, "original.pdf", contents, true);
  const copy = await f.capture(scope);
  const scratchBefore = (await fs.readdir(f.scratchRoot)).sort();
  const liveStore = files.fileStore(f.dataDir);
  const liveWrite = pausedWrite(f.db);
  const drillWrites = new Map<string, ReturnType<typeof pausedWrite>>();
  const drillOptions = [deferred<importer.FileImportOptions>(), deferred<importer.FileImportOptions>()];
  const tasks: Promise<void>[] = [];
  const originalImport = importer.runFileImport;
  const putFile = files.FolderStore.prototype.putFile;
  const putLiveFile = liveStore.putFile;
  const denied = new Error("fixture authorization changed during attachment write");
  let authorized = true;
  let failingDir: string | undefined;
  vi.spyOn(importer, "runFileImport").mockImplementation((options) => {
    drillWrites.set(files.uploadsDir(options.dataDir), pausedWrite(options.db));
    drillOptions.shift()!.resolve(options);
    return originalImport(options);
  });
  vi.spyOn(files.FolderStore.prototype, "putFile").mockImplementation(async function (this: files.FolderStore, id, disk) {
    const size = await putFile.call(this, id, disk);
    await drillWrites.get(this.dir)!.pause(id);
    if (failure === "write failure" && this.dir === failingDir) throw new Error("fixture write failed");
    return size;
  });
  vi.spyOn(liveStore, "putFile").mockImplementation(async (id, disk, type) => {
    const size = await putLiveFile(id, disk, type);
    await liveWrite.pause(id);
    return size;
  });
  const lookup = vi.spyOn(files, "fileStore");
  const drill = scopedRestoreDrill({ scope, scratchRoot: f.scratchRoot });
  vi.useFakeTimers({ toFake: ["Date", "setInterval", "clearInterval"] });
  try {
    const workDir = await fs.mkdtemp(path.join(f.scratchRoot, "ordinary-import-"));
    const name = "workspace-1-file.zip";
    const disk = path.join(copy.directory, name);
    const startDrill = async (assertAuthorized: () => void) => {
      const options = drillOptions[0]!.promise;
      const task = drill({ scope, ...copy, assertAuthorized });
      tasks.push(task);
      const { dataDir } = await Promise.race([
        options,
        task.then(() => {
          throw new Error("Drill completed before importing a file");
        }),
      ]);
      const dir = files.uploadsDir(dataDir);
      const write = drillWrites.get(dir)!;
      return { dir, write, task, id: await write.writing(task) };
    };
    const rejected = await startDrill(() => {
      if (!authorized) throw denied;
    });
    const successful = await startDrill(() => {});
    failingDir = rejected.dir;
    const liveTask = originalImport({
      db: f.db,
      dataDir: f.dataDir,
      collab: undefined as never,
      workspaceId,
      parentId: null,
      userId: f.owner,
      change: newOperation("import", f.owner),
      limits: { maxFileBytes: 2 ** 20, maxTotalBytes: 2 ** 22, maxEntries: 100 },
      job: {
        id: randomUUID(),
        workspaceId,
        userId: f.owner,
        parentId: null,
        created: [],
        status: "running",
        phase: "read",
        done: 0,
        total: 1,
        report: { pages: 0, rows: 0, databases: 0, files: 0, links: 0, notes: {}, details: {} },
        error: null,
        startedAt: Date.now(),
        undone: false,
        sources: [name],
      },
      workDir,
      uploads: [{ disk, name, size: (await fs.stat(disk)).size }],
    });
    tasks.push(liveTask);
    const liveId = await liveWrite.writing(liveTask);
    const writes = [
      { id: rejected.id, write: rejected.write },
      { id: successful.id, write: successful.write },
      { id: liveId, write: liveWrite },
    ];
    const before = writes.map(({ write }) => write.reservation()!.expiresAt);
    expect(vi.getTimerCount()).toBe(3);
    vi.advanceTimersByTime(15 * 60_000);
    for (const [index, { id, write }] of writes.entries()) {
      expect(files.isFileBusy(id)).toBe(true);
      expect(write.reservation()).toMatchObject({ id, expiresAt: before[index]! + 15 * 60_000 });
    }

    authorized = failure !== "revocation";
    rejected.write.resume();
    if (failure === "revocation") await expect(rejected.task).rejects.toBe(denied);
    else await expect(rejected.task).rejects.toMatchObject({ code: "import_failed" });
    expect(rejected.write.db.$client.open).toBe(false);
    expect(files.isFileBusy(rejected.id)).toBe(false);
    await expect(fs.stat(rejected.dir)).rejects.toMatchObject({ code: "ENOENT" });
    expect(vi.getTimerCount()).toBe(2);
    expect(await fs.readFile(path.join(successful.dir, successful.id), "utf8")).toBe(contents);

    successful.write.resume();
    await expect(successful.task).resolves.toBeUndefined();
    expect(successful.write.db.$client.open).toBe(false);
    expect(files.isFileBusy(successful.id)).toBe(false);
    await expect(fs.stat(successful.dir)).rejects.toMatchObject({ code: "ENOENT" });
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(15 * 60_000);
    expect(liveWrite.reservation()).toMatchObject({ id: liveId, expiresAt: before[2]! + 30 * 60_000 });
    expect(files.isFileBusy(liveId)).toBe(true);
    expect(f.db.$client.open).toBe(true);
    expect(lookup.mock.calls).toEqual([[f.dataDir]]);
    expect(files.fileStore(f.dataDir)).toBe(liveStore);

    liveWrite.resume();
    await expect(liveTask).resolves.toBeUndefined();
    expect(liveWrite.reservation()).toBeUndefined();
    expect(files.isFileBusy(liveId)).toBe(false);
    expect(vi.getTimerCount()).toBe(0);
    expect(await liveStore.read(liveId)).toEqual(Buffer.from(contents));
    expect(await liveStore.read(sourceId)).toEqual(Buffer.from(contents));
    await fs.rm(workDir, { recursive: true });
    expect((await fs.readdir(f.scratchRoot)).sort()).toEqual(scratchBefore);
  } finally {
    liveWrite.resume();
    for (const write of drillWrites.values()) write.resume();
    await Promise.allSettled(tasks);
    await copy.dispose();
  }
});

it("closes its SQLite connection when migrations fail during drill initialization", async () => {
  const f = await fixture();
  const scope = { kind: "account", id: f.owner } as const;
  const copy = await f.capture(scope);
  const invalidMigrations = await fs.mkdtemp(path.join(f.scratchRoot, "invalid-migrations-"));
  await fs.mkdir(path.join(invalidMigrations, "mobile"));
  await fs.writeFile(path.join(invalidMigrations, "mobile", "journal.json"), "[]");
  vi.stubEnv("MIGRATIONS_DIR", invalidMigrations);
  const close = vi.spyOn(Database.prototype, "close");
  try {
    const drill = scopedRestoreDrill({ scope, scratchRoot: f.scratchRoot });
    await expect(drill({ scope, ...copy, assertAuthorized() {} })).rejects.toMatchObject({ code: "staging_failed" });
    expect(close).toHaveBeenCalledOnce();
    expect(close.mock.contexts[0]).toMatchObject({ open: false });
    expect(f.db.$client.open).toBe(true);
    expect(await fs.readdir(f.scratchRoot)).toHaveLength(3);
    expect(await fs.readdir(copy.directory)).toContain("manifest.json");
  } finally {
    await copy.dispose();
  }
});

it("preserves a worker authorization failure during import and cleans up its own staging", async () => {
  const f = await fixture();
  const scope = { kind: "account", id: f.owner } as const;
  f.document(f.account, "Account page", { contentJson: { type: "doc", content: [paragraph("Restore test")] } });
  const copy = await f.capture(scope);
  const original = importer.runFileImport;
  const denied = new Error("fixture authorization changed");
  let authorized = true;
  const importCall = vi.spyOn(importer, "runFileImport").mockImplementation(async (options) => {
    authorized = false;
    return original(options);
  });
  try {
    const drill = scopedRestoreDrill({ scope, scratchRoot: f.scratchRoot });
    await expect(
      drill({
        scope,
        ...copy,
        assertAuthorized() {
          if (!authorized) throw denied;
        },
      }),
    ).rejects.toBe(denied);
    expect(importCall).toHaveBeenCalledOnce();
    expect((await fs.readdir(f.scratchRoot)).filter((name) => name.startsWith("nibloft-scoped-restore-"))).toEqual([]);
    expect(await fs.readdir(copy.directory)).toContain("manifest.json");
  } finally {
    await copy.dispose();
  }
});

it("refuses wrong scope, unsupported archive layout, and corrupt content without leaking or deleting readback data", async () => {
  const f = await fixture();
  const scope = { kind: "account", id: f.owner } as const;
  const other = { kind: "team", id: f.teamId } as const;
  f.document(f.account, "Account page", { contentJson: { type: "doc", content: [paragraph("Content sentinel")] } });
  const copy = await f.capture(scope);
  const drill = scopedRestoreDrill({ scope, scratchRoot: f.scratchRoot });
  const assertAuthorized = vi.fn();
  const manifestFile = path.join(copy.directory, "manifest.json");
  const manifestBytes = await fs.readFile(manifestFile);
  try {
    await expect(drill({ scope: other, ...copy, assertAuthorized })).rejects.toMatchObject({ code: "scope_not_allowed" });
    await expect(scopedRestoreDrill({ scope: other, scratchRoot: f.scratchRoot })({ scope: other, ...copy, assertAuthorized })).rejects.toMatchObject({
      code: "archive_invalid",
    });
    const manifest = JSON.parse(manifestBytes.toString("utf8"));
    manifest.workspaces[0].archives[0].format = "surface";
    const unsupported = Buffer.from(JSON.stringify(manifest));
    await fs.writeFile(manifestFile, unsupported);
    await expect(drill({ scope, ...copy, assertAuthorized })).rejects.toMatchObject({ code: "archive_invalid" });
    await expect(
      drill({
        scope,
        ...copy,
        assertAuthorized,
        verification: {
          ...copy.verification,
          manifestBytes: unsupported.length,
          manifestSha256: digest(unsupported),
        },
      }),
    ).rejects.toMatchObject({ code: "archive_invalid" });
    await fs.writeFile(manifestFile, manifestBytes);
    const original = importer.runFileImport;
    vi.spyOn(importer, "runFileImport").mockImplementation(async (options) => {
      await original(options);
      options.db
        .update(pages)
        .set({ contentJson: { type: "doc", content: [paragraph("Corrupted output")] } })
        .run();
    });
    await expect(drill({ scope, ...copy, assertAuthorized })).rejects.toThrow(/^Scoped restore: content_mismatch$/);
    expect(await fs.readFile(manifestFile)).toEqual(manifestBytes);
    expect((await fs.readdir(f.scratchRoot)).filter((name) => name.startsWith("nibloft-scoped-restore-"))).toEqual([]);
  } finally {
    await copy.dispose();
  }
  expect(await fs.readdir(f.scratchRoot)).toEqual(["sibling-sentinel"]);
});

it("detects a same-size corruption of restored file bytes and leaves the source original intact", async () => {
  const f = await fixture();
  const scope = { kind: "account", id: f.owner } as const;
  const page = f.document(f.account, "Attachment owner");
  const file = await f.file(page, "original.bin", "untouched original");
  const copy = await f.capture(scope);
  const original = importer.runFileImport;
  vi.spyOn(importer, "runFileImport").mockImplementation(async (options) => {
    await original(options);
    expect(options.dataDir).not.toBe(f.dataDir);
    expect(options.db).not.toBe(f.db);
    expect(options.db.select().from(users).all()).toMatchObject([{ email: "restore-drill@example.invalid", passwordHash: "!" }]);
    const restored = options.db.select().from(attachments).all();
    expect(restored).toHaveLength(1);
    expect(restored[0]!.id).not.toBe(file);
    await fs.writeFile(path.join(options.dataDir, "uploads", restored[0]!.id), Buffer.alloc(restored[0]!.size));
  });
  try {
    const drill = scopedRestoreDrill({ scope, scratchRoot: f.scratchRoot });
    await expect(drill({ scope, ...copy, assertAuthorized() {} })).rejects.toMatchObject({ code: "content_mismatch" });
    expect(await fs.readFile(path.join(f.dataDir, "uploads", file), "utf8")).toBe("untouched original");
  } finally {
    await copy.dispose();
  }
  expect(await fs.readdir(f.scratchRoot)).toEqual(["sibling-sentinel"]);
});
