import { createHash, randomUUID } from "node:crypto";
import fs from "node:fs/promises";
import os from "node:os";
import path from "node:path";
import { buffer } from "node:stream/consumers";
import { bytesToBase64, encodeStroke } from "@nibloft/surface";
import Database from "better-sqlite3";
import { and, eq } from "drizzle-orm";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { afterAll, afterEach, beforeEach, expect, it, vi } from "vitest";
import yauzl from "yauzl";
import { newOperation } from "../src/change-context.js";
import { openDb } from "../src/db/index.js";
import {
  attachments,
  databaseProperties,
  itemKeys,
  filePageBodies,
  pages,
  teamMembers,
  teams,
  users,
  workspaceMembers,
  workspaceOwnership,
  workspaces,
} from "../src/db/schema.js";
import { configureFileStore, isFileBusy, S3Store } from "../src/files.js";
import { runFileImport } from "../src/import-files.js";
import { accountSpace, createStarterSpace } from "../src/own-space.js";
import { initJsonBody } from "../src/page-types.js";
import { patchPolicy, workspaceScope } from "../src/policy.js";
import { scopedBackupManifestSchema } from "../src/scoped-backup-format.js";
import { captureScopedBackup, scopedBackupDataPlane, verifyScopedBackup, type ScopedBackupSource, type ScopedBackupWork } from "../src/scoped-backup.js";
import { getInstanceSettings, saveInstanceSettings } from "../src/settings.js";
import { importSingleSurface, parseSurfaceArchive, readSurfaceArchive } from "../src/surface-import.js";
import type { ProseMirrorNode } from "../src/collab.js";

const FIXTURE_PREFIX = "nibloft-test-scoped-";
type FixtureDb = ReturnType<typeof openDb>;
type Fixture = Awaited<ReturnType<typeof prepareFixture>>;
const prepared: Fixture[] = [];
const used: Fixture[] = [];
async function discard(fixtures: Fixture[]) {
  const discarded = fixtures.splice(0);
  for (const { db } of discarded) db.$client.close();
  await Promise.all(discarded.map(({ root }) => fs.rm(root, { force: true, recursive: true })));
}
// Migrating a database on disk can take seconds, so it happens outside the tests' own time limit, one per hook. A test
// uses at most two, and an unused one is kept for the next test. Each is migrated from scratch: a copied file would
// repeat its instance ID.
for (const count of [1, 2])
  beforeEach(async () => {
    if (prepared.length < count) prepared.push(await prepareFixture());
  });
afterEach(async () => {
  vi.restoreAllMocks();
  await discard(used);
});
afterAll(() => discard(prepared));
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
const text = (value: string): ProseMirrorNode => ({ type: "paragraph", content: [{ type: "text", text: value }] });
const node = (type: string, attrs: Record<string, unknown>): ProseMirrorNode => ({ type, attrs });
const document = (...content: ProseMirrorNode[]) => ({ type: "doc", content });

async function fixture() {
  const next = prepared.shift() ?? (await prepareFixture());
  used.push(next);
  return next;
}

async function prepareFixture(open: (file: string) => FixtureDb = openDb) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), FIXTURE_PREFIX));
  let db: FixtureDb | undefined;
  try {
    const dataDir = path.join(root, "data");
    const scratch = path.join(root, "scratch");
    await fs.mkdir(path.join(dataDir, "uploads"), { recursive: true });
    await fs.mkdir(scratch, { mode: 0o700 });
    db = open(path.join(dataDir, "fixture.sqlite"));
    return fillFixture(db, root, dataDir, scratch);
  } catch (error) {
    // No hook knows about a fixture that was never finished.
    db?.$client.close();
    await fs.rm(root, { force: true, recursive: true });
    throw error;
  }
}

function fillFixture(db: FixtureDb, root: string, dataDir: string, scratch: string) {
  // Setup rows share one commit, as each commit waits for the disk.
  db.$client.exec("BEGIN");
  const owner = randomUUID();
  const other = randomUUID();
  for (const id of [owner, other])
    db.insert(users)
      .values({ id, name: "Fixture", email: `${id}@example.test`, passwordHash: "CREDENTIAL SENTINEL" })
      .run();
  const account = accountSpace(db, owner);
  const otherAccount = accountSpace(db, other);
  const team = randomUUID();
  const otherTeam = randomUUID();
  for (const id of [team, otherTeam]) {
    db.insert(teams).values({ id, name: "Fixture team" }).run();
    db.insert(teamMembers).values({ teamId: id, userId: owner, role: "admin" }).run();
  }
  const makeSpace = (name: string, teamId?: string) => {
    const id = randomUUID();
    db.insert(workspaces).values({ id, kind: "shared", createdBy: owner, name }).run();
    db.insert(workspaceMembers).values({ workspaceId: id, userId: owner, role: "owner" }).run();
    db.insert(workspaceOwnership)
      .values(teamId ? { workspaceId: id, teamId } : { workspaceId: id, accountId: owner })
      .run();
    return id;
  };
  const teamSpace = makeSpace("Focused team", team);
  const foreignSpace = makeSpace("Other team", otherTeam);
  const shared = makeSpace("Ordinary account-owned shared space");
  db.$client.exec("COMMIT");
  const addPage = (workspaceId: string, title: string, values: Partial<typeof pages.$inferInsert> = {}) => {
    const page = db
      .insert(pages)
      .values({ id: randomUUID(), workspaceId, title, createdBy: owner, ...values })
      .returning()
      .get();
    initJsonBody(db, page);
    return page.id;
  };
  const addFile = async (id: string, contents: string | Buffer, filename = "fixture.bin", mimeType = "application/octet-stream", legacy = false) => {
    const file = randomUUID();
    const bytes = typeof contents === "string" ? Buffer.from(contents) : contents;
    await fs.writeFile(path.join(dataDir, "uploads", file), bytes);
    db.insert(attachments)
      .values({ id: file, pageId: id, filename, mimeType, size: bytes.length, sha256: legacy ? null : sha256(bytes) })
      .run();
    return { file, bytes };
  };
  let authorized = true;
  const source: ScopedBackupSource = { db, dataDir, flushPendingStores() {} };
  const teamScope = { kind: "team", id: team } as const;
  const accountScope = { kind: "account", id: owner } as const;
  const work = (scope: ScopedBackupWork["scope"]) => ({
    scope,
    assertAuthorized() {
      if (!authorized) throw new Error("fixture grant revoked");
    },
  });
  return {
    root,
    db,
    dataDir,
    scratch,
    owner,
    other,
    team,
    otherTeam,
    account,
    otherAccount,
    teamSpace,
    foreignSpace,
    shared,
    addPage,
    addFile,
    source,
    teamScope,
    accountScope,
    work,
    revoke: () => {
      authorized = false;
    },
  };
}

async function zipMembers(file: string) {
  const zip = await yauzl.openPromise(file, { lazyEntries: true });
  const members = new Map<string, Buffer>();
  for await (const entry of zip.eachEntry()) members.set(entry.fileName, await buffer(await zip.openReadStreamPromise(entry)));
  return members;
}

async function archiveContents(directory: string) {
  const manifest = await fs.readFile(path.join(directory, "manifest.json"), "utf8");
  const archive = (await fs.readdir(directory)).filter((name) => name.endsWith(".zip"));
  const values = [manifest, ...archive];
  for (const name of archive) for (const [member, bytes] of await zipMembers(path.join(directory, name))) values.push(member, bytes.toString());
  return values.join("\n");
}

it("leaves no folder or open database behind when a fixture can't be prepared", async () => {
  const folders = async () => (await fs.readdir(os.tmpdir())).filter((name) => name.startsWith(FIXTURE_PREFIX)).sort();
  const before = await folders();
  // Without migrations there is no table to fill.
  const empty = drizzle(new Database(":memory:")) as unknown as FixtureDb;
  await expect(prepareFixture(() => empty)).rejects.toThrow();
  expect(empty.$client.open).toBe(false);
  vi.spyOn(fs, "mkdir").mockRejectedValueOnce(new Error("no folder"));
  await expect(prepareFixture()).rejects.toThrow("no folder");
  expect(await folders()).toEqual(before);
});

it("selects ownership independently of a team admin's visibility and constrains transclusions, files and linked databases", async () => {
  const f = await fixture();
  const personal = f.addPage(f.account, "PERSONAL OWNED", { contentJson: document(text("personal body")) });
  const personalSync = f.addPage(f.account, "", { kind: "block", parentId: personal, contentJson: document(text("FOREIGN BLOCK SENTINEL")) });
  f.addPage(f.otherAccount, "UNRELATED ACCOUNT");
  const other = f.addPage(f.foreignSpace, "FOREIGN TEAM");
  f.addPage(f.shared, "OWNED SHARED SENTINEL");
  const outsideDb = f.addPage(f.foreignSpace, "FOREIGN DATABASE", { kind: "database" });
  const outsideAsset = await f.addFile(other, "FOREIGN ASSET SENTINEL");
  const owned = f.addPage(f.teamSpace, "TEAM OWNED");
  const ownedSync = f.addPage(f.teamSpace, "", { kind: "block", parentId: owned, contentJson: document(text("same workspace block body")) });
  const ownAsset = await f.addFile(ownedSync, "owned asset contents");
  f.addPage(f.teamSpace, "TEAM TRASH", { deletedAt: new Date() });
  f.addPage(f.teamSpace, "TEAM TEMPLATE", { template: true });
  f.db
    .update(pages)
    .set({
      contentJson: document(
        text("team body"),
        node("syncedBlock", { sourceId: personalSync }),
        node("syncedBlock", { sourceId: ownedSync }),
        node("image", { src: `/api/attachments/${outsideAsset.file}`, alt: "FOREIGN ALT" }),
        node("fileAttachment", { url: `/api/attachments/${ownAsset.file}`, name: "CACHED MISLEADING NAME" }),
        node("pageMention", { pageId: other, title: "FOREIGN TITLE CACHE" }),
        node("databaseBlock", { pageId: outsideDb }),
        node("pageEmbed", { pageId: personal, title: "FOREIGN TRANSCLUSION" }),
        node("linkCards", { cards: [{ href: "https://example.test/private", title: "FOREIGN URL CACHE" }] }),
      ),
    })
    .where(eq(pages.id, owned))
    .run();
  const team = await captureScopedBackup(f.source, f.teamScope, f.scratch, f.work(f.teamScope));
  const personalCopy = await captureScopedBackup(f.source, f.accountScope, f.scratch, f.work(f.accountScope));
  try {
    const teamContents = await archiveContents(team.directory);
    expect(teamContents).toContain("team body");
    expect(teamContents).toContain("same workspace block body");
    expect(teamContents).toContain("owned asset contents");
    expect(teamContents).not.toMatch(/SENTINEL|FOREIGN|CACHED MISLEADING|PERSONAL OWNED|personal body|example.test|TEAM TRASH|TEAM TEMPLATE|UNRELATED ACCOUNT/);
    expect(team.verification.limitations).toEqual(
      expect.arrayContaining(["trash_and_templates", "out_of_archive_reference", "external_target", "unsupported_document_node"]),
    );
    expect(await archiveContents(personalCopy.directory)).toContain("personal body");
    expect(await archiveContents(personalCopy.directory)).toContain("OWNED SHARED");
    expect(await archiveContents(personalCopy.directory)).not.toMatch(/TEAM OWNED|FOREIGN TEAM|UNRELATED ACCOUNT|same workspace block body/);
    await expect(verifyScopedBackup(team.directory, f.accountScope, team.verification)).rejects.toMatchObject({ code: "integrity_failed" });
    await expect(verifyScopedBackup(team.directory, f.teamScope, team.verification)).resolves.toEqual(team.verification);
    await fs.writeFile(path.join(team.directory, "unexpected.sqlite"), "extra");
    await expect(verifyScopedBackup(team.directory, f.teamScope, team.verification)).rejects.toMatchObject({ code: "integrity_failed" });
  } finally {
    await personalCopy.dispose();
    await team.dispose();
  }
  expect(await fs.readdir(f.scratch)).toEqual([]);
});

it("rechecks exact job authority, membership policies, and ambiguous ownership", async () => {
  const f = await fixture();
  await expect(captureScopedBackup(f.source, f.accountScope, f.scratch, f.work(f.teamScope))).rejects.toMatchObject({ code: "scope_not_allowed" });
  patchPolicy(f.db, { kind: "team", id: f.otherTeam }, 0, { features: { personalBackups: false } });
  await expect(captureScopedBackup(f.source, f.accountScope, f.scratch, f.work(f.accountScope))).rejects.toMatchObject({ code: "scope_not_allowed" });
  patchPolicy(f.db, { kind: "team", id: f.otherTeam }, 1, { features: { personalBackups: null } });
  const copy = await captureScopedBackup(f.source, f.accountScope, f.scratch, f.work(f.accountScope));
  patchPolicy(f.db, { kind: "instance" }, 0, { features: { personalBackups: false } });
  expect(() => copy.assertPublishable()).toThrow(expect.objectContaining({ code: "scope_not_allowed" }));
  await copy.dispose();
  patchPolicy(f.db, { kind: "instance" }, 1, { features: { personalBackups: null } });
  f.db.insert(workspaceMembers).values({ workspaceId: f.account, userId: f.other, role: "owner" }).run();
  await expect(captureScopedBackup(f.source, f.accountScope, f.scratch, f.work(f.accountScope))).rejects.toMatchObject({ code: "ownership_unverified" });
  f.addPage(f.teamSpace, "Broken hierarchy", { parentId: randomUUID() });
  await expect(captureScopedBackup(f.source, f.teamScope, f.scratch, f.work(f.teamScope))).rejects.toMatchObject({ code: "ownership_unverified" });
  f.revoke();
  await expect(captureScopedBackup(f.source, f.teamScope, f.scratch, f.work(f.teamScope))).rejects.toThrow("fixture grant revoked");
  expect(await fs.readdir(f.scratch)).toEqual([]);
});

/** A shared space with direct members (the first joined first) and no ownership record, as people make them. */
function peopleSpace(f: Fixture, name: string, createdBy: string, members: Record<string, "owner" | "editor" | "viewer">) {
  const id = randomUUID();
  f.db.insert(workspaces).values({ id, name, kind: "shared", createdBy }).run();
  Object.entries(members).forEach(([userId, role], index) =>
    f.db
      .insert(workspaceMembers)
      .values({ workspaceId: id, userId, role, createdAt: new Date(1_700_000_000_000 + index * 1000) })
      .run(),
  );
  return id;
}

async function capturedSpaces(f: Fixture, account: string) {
  const scope = { kind: "account", id: account } as const;
  const copy = await captureScopedBackup(f.source, scope, f.scratch, f.work(scope));
  try {
    const manifest = scopedBackupManifestSchema.parse(JSON.parse(await fs.readFile(path.join(copy.directory, "manifest.json"), "utf8")));
    return { manifest, verification: copy.verification, ids: manifest.workspaces.map(({ id }) => id), contents: await archiveContents(copy.directory) };
  } finally {
    await copy.dispose();
  }
}

it("backs up the Home space and every space the account owns, and none that belongs to a team or to someone else", async () => {
  const f = await fixture();
  const { owner, other } = f;
  const starter = createStarterSpace(f.db, owner, "en");
  const theirs = peopleSpace(f, "Theirs", other, { [other]: "owner", [owner]: "editor" });
  const started = peopleSpace(f, "Co-owned, started by the account", owner, { [other]: "owner", [owner]: "owner" });
  const joined = peopleSpace(f, "Co-owned, started by someone else", other, { [owner]: "owner", [other]: "owner" });
  const handedOver = peopleSpace(f, "Handed over", owner, { [other]: "owner", [owner]: "viewer" });
  const takenOver = peopleSpace(f, "Creator left, oldest owner", other, { [owner]: "owner" });
  const nobodys = peopleSpace(f, "Nobody's", owner, { [owner]: "editor" });
  f.db.insert(workspaceMembers).values({ workspaceId: f.shared, userId: other, role: "editor" }).run();

  f.addPage(f.account, "HOME PAGE");
  f.addPage(starter, "STARTER PAGE");
  const written = f.addPage(f.shared, "PAGE BY SOMEONE ELSE", { createdBy: other, contentJson: document(text("words by someone else")) });
  await f.addFile(written, "file by someone else");
  f.addPage(f.shared, "OWNED TRASH", { deletedAt: new Date() });
  for (const id of [theirs, joined, handedOver, nobodys, f.teamSpace, f.otherAccount]) f.addPage(id, "EXCLUDED PAGE");

  const mine = await capturedSpaces(f, owner);
  expect(mine.ids[0]).toBe(f.account);
  expect(mine.ids.slice(1)).toEqual([starter, f.shared, started, takenOver].sort());
  expect(mine.manifest).toMatchObject({ version: 2, scopeDefinition: "account_home_and_owned_spaces" });
  expect(mine.verification).toMatchObject({ version: 2, scopeDefinition: "account_home_and_owned_spaces", pageCount: 3, attachmentCount: 1 });
  for (const included of ["HOME PAGE", "STARTER PAGE", "PAGE BY SOMEONE ELSE", "words by someone else", "file by someone else"])
    expect(mine.contents).toContain(included);
  // Nothing says who wrote what, and nothing about another account is copied.
  for (const excluded of ["EXCLUDED PAGE", "OWNED TRASH", "CREDENTIAL SENTINEL", "example.test", other]) expect(mine.contents).not.toContain(excluded);

  const their = await capturedSpaces(f, other);
  expect(their.ids).toEqual([f.otherAccount, ...[theirs, joined, handedOver].sort()]);
  // The spaces copied are those whose storage and policies count for the account.
  for (const id of mine.ids) expect(workspaceScope(f.db, id)).toEqual({ kind: "account", id: owner });
});

it("follows ownership from one capture to the next and refuses to publish when it changed meanwhile", async () => {
  const f = await fixture();
  const space = peopleSpace(f, "Changing hands", f.owner, { [f.owner]: "owner", [f.other]: "owner" });
  const leave = () =>
    f.db
      .delete(workspaceMembers)
      .where(and(eq(workspaceMembers.workspaceId, space), eq(workspaceMembers.userId, f.owner)))
      .run();
  expect((await capturedSpaces(f, f.owner)).ids).toContain(space);
  for (const change of [
    leave,
    () => f.db.insert(workspaceMembers).values({ workspaceId: space, userId: f.owner, role: "owner" }).run(),
    () => f.db.insert(workspaceOwnership).values({ workspaceId: space, teamId: f.team }).run(),
  ]) {
    const copy = await captureScopedBackup(f.source, f.accountScope, f.scratch, f.work(f.accountScope));
    copy.assertPublishable();
    change();
    expect(() => copy.assertPublishable()).toThrow(expect.objectContaining({ code: "source_changed" }));
    await copy.dispose();
  }
  expect((await capturedSpaces(f, f.owner)).ids).not.toContain(space);
  expect((await capturedSpaces(f, f.other)).ids).not.toContain(space);

  // Recorded as the owner of a space they are no longer in.
  f.db.delete(workspaceMembers).where(eq(workspaceMembers.workspaceId, f.shared)).run();
  await expect(capturedSpaces(f, f.owner)).rejects.toMatchObject({ code: "ownership_unverified" });
  expect(await fs.readdir(f.scratch)).toEqual([]);
});

it("lets nothing from other spaces into an owned one through relations, rollups, synced blocks, mentions, views or files", async () => {
  const f = await fixture();
  const theirs = peopleSpace(f, "Theirs", f.other, { [f.other]: "owner", [f.owner]: "editor" });
  const outside = f.addPage(theirs, "FOREIGN PAGE", { contentJson: document(text("FOREIGN BODY")) });
  const block = f.addPage(theirs, "", { kind: "block", parentId: outside, contentJson: document(text("FOREIGN BLOCK")) });
  const asset = await f.addFile(outside, "FOREIGN BYTES", "FOREIGN-name.bin");
  const table = f.addPage(theirs, "FOREIGN DATABASE", { kind: "database" });
  const secret = randomUUID();
  f.db
    .insert(databaseProperties)
    .values([
      { id: randomUUID(), databaseId: table, name: "Name", type: "title" },
      { id: secret, databaseId: table, name: "FOREIGN COLUMN", type: "text" },
    ])
    .run();
  const row = f.addPage(theirs, "FOREIGN ROW", { kind: "row", parentId: table, props: { [secret]: "FOREIGN VALUE" } });

  const root = f.addPage(f.shared, "Owned page", {
    contentJson: document(
      text("owned body"),
      { type: "columns", content: [{ type: "column", content: [text("owned text in a column"), node("syncedBlock", { sourceId: block })] }] },
      node("syncedBlock", { sourceId: block }),
      {
        type: "paragraph",
        content: [node("userMention", { userId: f.other, name: "FOREIGN PERSON" }), node("pageMention", { pageId: row, title: "FOREIGN TITLE" })],
      },
      node("pageLink", { pageId: outside, title: "FOREIGN LINK" }),
      node("databaseBlock", { pageId: table, title: "FOREIGN VIEW" }),
      node("calendarBlock", { sources: [{ databaseId: table, dateProperty: secret }] }),
      node("image", { src: `/api/attachments/${asset.file}`, alt: "FOREIGN ALT" }),
      node("fileQuote", { attachmentId: asset.file, pageId: outside, page: 1, text: "FOREIGN QUOTE", filename: "FOREIGN" }),
      { type: "paragraph", content: [{ type: "text", text: "owned link", marks: [{ type: "link", attrs: { href: `/api/attachments/${asset.file}` } }] }] },
    ),
  });
  const own = f.addPage(f.shared, "Owned database", { kind: "database", parentId: root });
  const ids = { note: randomUUID(), relation: randomUUID(), rollup: randomUUID(), person: randomUUID(), file: randomUUID(), formula: randomUUID() };
  f.db
    .insert(databaseProperties)
    .values([
      { id: randomUUID(), databaseId: own, name: "Name", type: "title" },
      { id: ids.note, databaseId: own, name: "Note", type: "text" },
      { id: ids.relation, databaseId: own, name: "Relation", type: "relation", config: { databaseId: table } },
      { id: ids.rollup, databaseId: own, name: "Rollup", type: "rollup", config: { relationId: ids.relation, targetId: secret, fn: "show" } },
      { id: ids.person, databaseId: own, name: "Person", type: "person" },
      { id: ids.file, databaseId: own, name: "Files", type: "files" },
      { id: ids.formula, databaseId: own, name: "Formula", type: "formula", config: { expression: 'prop("Rollup")' } },
    ])
    .run();
  f.addPage(f.shared, "Owned row", {
    kind: "row",
    parentId: own,
    props: { [ids.note]: "owned note", [ids.relation]: [row], [ids.person]: [f.other], [ids.file]: [{ id: asset.file, name: "FOREIGN FILE CELL" }] },
  });

  const { contents, verification } = await capturedSpaces(f, f.owner);
  for (const kept of ["owned body", "owned text in a column", "owned link", "Owned database", "owned note"]) expect(contents).toContain(kept);
  expect(contents).not.toContain("FOREIGN");
  for (const id of [outside, block, asset.file, table, secret, row, theirs, f.other]) expect(contents).not.toContain(id);
  expect(verification.attachmentCount).toBe(0);
  expect(verification.limitations).toEqual(expect.arrayContaining(["out_of_archive_reference", "database_projection"]));
});

it("keeps a team's refusal of personal backups for as long as the account is in that team", async () => {
  const f = await fixture();
  const blocked = () => expect(capturedSpaces(f, f.owner)).rejects.toMatchObject({ code: "scope_not_allowed" });
  await expect(capturedSpaces(f, f.owner)).resolves.toBeDefined();
  // In two teams, of which one refuses. Someone in neither is not concerned.
  patchPolicy(f.db, { kind: "team", id: f.team }, 0, { features: { personalBackups: true } });
  patchPolicy(f.db, { kind: "team", id: f.otherTeam }, 0, { features: { personalBackups: false } });
  await blocked();
  await expect(capturedSpaces(f, f.other)).resolves.toBeDefined();
  // The team's own backup is a separate matter.
  const teamCopy = await captureScopedBackup(f.source, f.teamScope, f.scratch, f.work(f.teamScope));
  await teamCopy.dispose();

  f.db
    .delete(teamMembers)
    .where(and(eq(teamMembers.teamId, f.otherTeam), eq(teamMembers.userId, f.owner)))
    .run();
  const copy = await captureScopedBackup(f.source, f.accountScope, f.scratch, f.work(f.accountScope));
  // The team they are still in switches it off before the copy is published.
  patchPolicy(f.db, { kind: "team", id: f.team }, 1, { features: { personalBackups: false } });
  expect(() => copy.assertPublishable()).toThrow(expect.objectContaining({ code: "scope_not_allowed" }));
  await copy.dispose();
  await blocked();
});

it("rejects originals with conflicting ownership or corrupt local contents", async () => {
  const f = await fixture();
  const owned = f.addPage(f.teamSpace, "Attachment owner");
  const foreign = f.addPage(f.foreignSpace, "Unrelated File", { pageType: "file" });
  const { file, bytes } = await f.addFile(owned, "%PDF-1.4\n%%EOF\n", "fixture.pdf", "application/pdf");
  // Simulate inconsistent data from before the File owner constraint on this disposable database.
  f.db.$client.exec("DROP TRIGGER file_page_bodies_insert");
  f.db.insert(filePageBodies).values({ pageId: foreign, attachmentId: file }).run();
  await expect(captureScopedBackup(f.source, f.teamScope, f.scratch, f.work(f.teamScope))).rejects.toMatchObject({ code: "ownership_unverified" });
  f.db.delete(filePageBodies).where(eq(filePageBodies.pageId, foreign)).run();
  await fs.writeFile(path.join(f.dataDir, "uploads", file), Buffer.alloc(bytes.length));
  await expect(captureScopedBackup(f.source, f.teamScope, f.scratch, f.work(f.teamScope))).rejects.toMatchObject({ code: "archive_unavailable" });
  expect(isFileBusy(file)).toBe(false);
  expect(await fs.readdir(f.scratch)).toEqual([]);
});

it("pins bucket reads, rejects interrupted transfers and rechecks data and authorization before publication", async () => {
  const f = await fixture();
  const page = f.addPage(f.teamSpace, "A document");
  const { file, bytes } = await f.addFile(page, "bucket payload", "legacy.bin", undefined, true);
  const store = configureFileStore(f.dataDir, {
    endpoint: "https://backup.test",
    bucket: "fixture",
    prefix: "scope/",
    region: "test",
    accessKeyId: "fixture",
    secretAccessKey: "fixture",
    pathStyle: true,
    redirect: false,
  });
  if (!(store instanceof S3Store)) throw new Error("Fixture requires a bucket store");
  const headers = { "content-length": String(bytes.length), "x-amz-version-id": "fixture-version", etag: '"fixture-etag"' };
  vi.spyOn(store.client, "headObject").mockResolvedValue(new Headers(headers));
  const get = vi.spyOn(store.client, "getObserved").mockImplementation(async () => new Response(new Uint8Array(bytes), { headers }));
  const beforePublish = vi.fn();
  const publish = vi.fn(async () => undefined);
  const dispose = vi.fn(async () => undefined);
  const copyToStage = async (directory: string, staged: string) => {
    await fs.cp(directory, staged, { recursive: true });
    return staged;
  };
  const transfer = vi.fn(copyToStage);
  const plane = scopedBackupDataPlane(f.source, f.teamScope, {
    scratchRoot: f.scratch,
    store: {
      async openStage() {
        const staged = await fs.mkdtemp(path.join(f.scratch, "readback-"));
        return {
          publish,
          transfer: (directory) => transfer(directory, staged),
          async dispose() {
            await fs.rm(staged, { force: true, recursive: true });
            await dispose();
          },
        };
      },
    },
  });
  const work = { ...f.work(f.teamScope), captureId: randomUUID(), beforePublish };
  get.mockImplementationOnce(
    async () =>
      new Response(
        new ReadableStream({
          start(controller) {
            controller.error(new Error("Interrupted fixture"));
          },
        }),
        { headers },
      ),
  );
  await expect(plane.capture(work)).rejects.toMatchObject({ code: "archive_unavailable" });
  expect(isFileBusy(file)).toBe(false);
  get.mockImplementationOnce(async () => {
    f.db
      .update(pages)
      .set({ contentJson: document(text("Changed during bucket read")) })
      .where(eq(pages.id, page))
      .run();
    return new Response(new Uint8Array(bytes), { headers });
  });
  await expect(plane.capture(work)).rejects.toMatchObject({ code: "source_changed" });
  expect(isFileBusy(file)).toBe(false);
  transfer.mockImplementationOnce(async (_directory, staged) => {
    await fs.writeFile(path.join(staged, "incomplete"), "partial");
    throw new Error("transfer interrupted");
  });
  await expect(plane.capture(work)).rejects.toThrow("transfer interrupted");
  expect(dispose).toHaveBeenCalledTimes(1);
  transfer.mockImplementationOnce(async (directory, staged) => {
    await copyToStage(directory, staged);
    f.db.update(pages).set({ title: "Changed while staging" }).where(eq(pages.id, page)).run();
    return staged;
  });
  await expect(plane.capture(work)).rejects.toMatchObject({ code: "source_changed" });
  transfer.mockImplementationOnce(async (directory, staged) => {
    await copyToStage(directory, staged);
    const zip = path.join(staged, "workspace-1-markdown.zip");
    const stored = await fs.readFile(zip);
    stored[0] = stored[0]! ^ 0xff;
    await fs.writeFile(zip, stored);
    return staged;
  });
  await expect(plane.capture(work)).rejects.toMatchObject({ code: "integrity_failed" });
  expect(beforePublish).not.toHaveBeenCalled();
  expect(publish).not.toHaveBeenCalled();
  await expect(plane.capture(work)).resolves.toMatchObject({ archiveCount: 1, attachmentCount: 1 });
  expect(publish).toHaveBeenCalledTimes(1);
  transfer.mockImplementationOnce(async (directory, staged) => {
    await copyToStage(directory, staged);
    f.revoke();
    return staged;
  });
  await expect(plane.capture(work)).rejects.toThrow("fixture grant revoked");
  expect(publish).toHaveBeenCalledTimes(1);
  expect(dispose).toHaveBeenCalledTimes(5);
  expect(get).toHaveBeenCalledWith(file, "fixture-version", '"fixture-etag"');
  expect(await fs.readdir(f.scratch)).toEqual([]);
});

it.each(["surface", "mixed"] as const)("round-trips a scoped %s ZIP with verified original files", async (format) => {
  const f = await fixture();
  f.db.$client.exec("BEGIN");
  const root = f.addPage(f.teamSpace, "Transport root");
  saveInstanceSettings(f.db, { ...getInstanceSettings(f.db), pageTypes: { notebook: true, whiteboard: true, file: true } });
  const ink = bytesToBase64(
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
  function surface(pageType: "notebook" | "whiteboard", title: string) {
    const pageId = randomUUID();
    const scope =
      pageType === "notebook"
        ? { id: randomUUID(), kind: "sheet", order: "a0", height: 900, paper: { kind: "plain" } }
        : { id: pageId, kind: "board", order: "a0", height: null, paper: null };
    const archive = parseSurfaceArchive({
      format: "nibloft-surface",
      version: 1,
      pageId,
      pageType,
      title,
      exportedAt: new Date().toISOString(),
      scopes: [scope],
      items: [{ id: randomUUID(), scopeId: scope.id, type: "stroke", order: "a0", payload: { data: ink }, createdAt: new Date().toISOString() }],
    });
    return importSingleSurface(f.db, { userId: f.owner, workspaceId: f.teamSpace, parentId: root }, archive).id;
  }
  const drawings = format === "surface" ? [surface("notebook", "Notebook A"), surface("whiteboard", "Whiteboard A")] : [];
  const pdf = f.addPage(f.teamSpace, "PDF A", { parentId: root, pageType: "file" });
  const original = await f.addFile(pdf, await fs.readFile(new URL("./fixtures/rent.pdf", import.meta.url)), "original.pdf", "application/pdf");
  f.db.insert(filePageBodies).values({ pageId: pdf, attachmentId: original.file }).run();
  const ordinary = await f.addFile(root, "verified ordinary bytes", "note.bin");
  const unlinked = await f.addFile(root, "verified unlinked bytes", "unlinked.md", "text/plain", true);
  f.db
    .update(pages)
    .set({
      contentJson: document(
        text("A restored document"),
        ...[pdf, ...drawings].map((pageId) => node("pageLink", { pageId, title: "Cached title" })),
        node("fileAttachment", { url: `/api/attachments/${ordinary.file}` }),
      ),
    })
    .where(eq(pages.id, root))
    .run();
  const database = f.addPage(f.teamSpace, "Database A", { parentId: root, kind: "database" });
  f.db.insert(databaseProperties).values({ id: randomUUID(), databaseId: database, name: "Title", type: "title" }).run();
  const number = randomUUID();
  f.db.insert(databaseProperties).values({ id: number, databaseId: database, name: "Count", type: "number" }).run();
  // ID columns: one counts all rows together, one the rows of each project, whose keys stand beside the cells.
  const [task, ref, project] = [randomUUID(), randomUUID(), randomUUID()];
  f.db
    .insert(databaseProperties)
    .values([
      { id: task, databaseId: database, name: "Task", type: "unique_id", config: { prefix: "TASK" } },
      { id: ref, databaseId: database, name: "Ref", type: "unique_id", config: { numberBy: { relationPropertyId: project, keyPropertyId: randomUUID() } } },
      // Named like another column: left out, and the backup is made all the same.
      { id: randomUUID(), databaseId: database, name: "Count", type: "unique_id", config: {} },
    ])
    .run();
  const row = f.addPage(f.teamSpace, "A row", {
    parentId: database,
    kind: "row",
    props: { [number]: 42, [task]: 3, [ref]: 12 },
    contentJson: document(text("Row body")),
  });
  const fileRow = f.addPage(f.teamSpace, "A row", { parentId: database, kind: "row", pageType: "file", props: { [number]: 7, [task]: 4, [ref]: 3 } });
  f.db
    .insert(itemKeys)
    .values([
      { propertyId: ref, key: "WEB-12", number: 12, pageId: row },
      { propertyId: ref, key: "APP-3", number: 3, pageId: fileRow },
      { propertyId: ref, key: "APP-1", number: 1, pageId: row, current: false },
    ])
    .run();
  const rowOriginal = await f.addFile(fileRow, await fs.readFile(new URL("./fixtures/scan.pdf", import.meta.url)), "original.pdf", "application/pdf");
  f.db.insert(filePageBodies).values({ pageId: fileRow, attachmentId: rowOriginal.file }).run();
  f.db.$client.exec("COMMIT");
  const captured = await captureScopedBackup(f.source, f.teamScope, f.scratch, f.work(f.teamScope));
  try {
    expect(await verifyScopedBackup(captured.directory, f.teamScope, captured.verification)).toMatchObject({
      archiveCount: 1,
      pageCount: 5 + drawings.length,
      attachmentCount: 4,
    });
    expect(captured.verification.limitations).not.toContain("separate_file_import");
    const disk = path.join(captured.directory, `workspace-1-${format}.zip`);
    const members = await zipMembers(disk);
    const surfaceMembers = [...members].filter(([name]) => name.endsWith(".nibloft-surface.json"));
    expect(surfaceMembers.map(([, data]) => [readSurfaceArchive(data).pageType, readSurfaceArchive(data).itemCount])).toEqual(
      format === "surface"
        ? [
            ["notebook", 1],
            ["whiteboard", 1],
          ]
        : [],
    );
    const target = await fixture();
    const settings = getInstanceSettings(target.db);
    saveInstanceSettings(target.db, { ...settings, pageTypes: { notebook: true, whiteboard: true, file: true } });
    const workDir = await fs.mkdtemp(path.join(target.scratch, "scoped-import-"));
    const name = "scoped.zip";
    await runFileImport({
      db: target.db,
      dataDir: target.dataDir,
      uploads: [{ disk, name, size: (await fs.stat(disk)).size }],
      workDir,
      workspaceId: target.shared,
      parentId: null,
      userId: target.owner,
      change: newOperation("import", target.owner),
      // The mixed importer writes all Documents inside its publishing transaction, without a collaboration room.
      collab: undefined as never,
      limits: { maxFileBytes: 2 ** 20, maxTotalBytes: 2 ** 22, maxEntries: 100 },
      job: {
        id: randomUUID(),
        workspaceId: target.shared,
        userId: target.owner,
        parentId: null,
        created: [],
        status: "running",
        phase: "read",
        done: 0,
        total: 1,
        report: { pages: 0, rows: 0, databases: 0, files: 0, links: 0, notes: {}, details: {} },
        error: null,
        errorCode: null,
        startedAt: Date.now(),
        undone: false,
        sources: [name],
      },
    });
    const restored = target.db.select().from(pages).where(eq(pages.workspaceId, target.shared)).all();
    expect(restored).toHaveLength(5 + drawings.length);
    const copy = restored.find(({ title }) => title === "Transport root")!;
    const copiedDb = restored.find(({ kind }) => kind === "database")!;
    const copiedPdf = restored.find(({ title }) => title === "PDF A")!;
    const copiedRow = restored.find(({ kind, pageType }) => kind === "row" && pageType === null)!;
    const copiedFileRow = restored.find(({ kind, pageType }) => kind === "row" && pageType === "file")!;
    expect(restored.every(({ id }) => ![root, ...drawings, pdf, database, row, fileRow].includes(id))).toBe(true);
    expect(copy).toMatchObject({ parentId: null, contentText: expect.stringContaining("A restored document") });
    expect(copiedDb).toMatchObject({ parentId: copy.id, title: "Database A" });
    expect(copiedPdf).toMatchObject({ parentId: copy.id, pageType: "file" });
    expect(copiedRow).toMatchObject({ parentId: copiedDb.id, title: "A row", contentText: "Row body" });
    expect(copiedFileRow).toMatchObject({ parentId: copiedDb.id, title: "A row" });
    const count = target.db
      .select()
      .from(databaseProperties)
      .where(eq(databaseProperties.databaseId, copiedDb.id))
      .all()
      .find(({ name }) => name === "Count")!;
    expect(count.type).toBe("number");
    expect([copiedRow.props, copiedFileRow.props]).toMatchObject([{ [count.id]: 42 }, { [count.id]: 7 }]);
    // They come back as texts, which show what they showed.
    const columns = target.db.select().from(databaseProperties).where(eq(databaseProperties.databaseId, copiedDb.id)).all();
    expect(columns.map(({ name, type }) => `${name}: ${type}`).sort()).toEqual(["Count: number", "Ref: text", "Task: text", "Title: title"]);
    const shown = ({ props }: typeof copiedRow) => ["Task", "Ref"].map((name) => props![columns.find((column) => column.name === name)!.id]);
    expect([shown(copiedRow), shown(copiedFileRow)]).toEqual([
      ["TASK-3", "WEB-12"],
      ["TASK-4", "APP-3"],
    ]);
    const clonedDrawings = restored.filter(({ pageType }) => pageType === "notebook" || pageType === "whiteboard");
    expect(clonedDrawings.map(({ pageType }) => pageType)).toEqual(format === "surface" ? ["notebook", "whiteboard"] : []);
    const content = JSON.stringify(copy.contentJson);
    for (const id of [copiedPdf.id, ...clonedDrawings.map(({ id }) => id)]) expect(content).toContain(id);
    const stored = target.db.select().from(attachments).all();
    expect(stored).toHaveLength(4);
    for (const [source, pageId] of [
      [original, copiedPdf.id],
      [rowOriginal, copiedFileRow.id],
      [ordinary, copy.id],
      [unlinked, copy.id],
    ] as const) {
      const attachment = stored.find((asset) => asset.sha256 === sha256(source.bytes))!;
      expect(attachment).toMatchObject({ pageId, size: source.bytes.length });
      expect(attachment.id).not.toBe(source.file);
      expect(await fs.readFile(path.join(target.dataDir, "uploads", attachment.id))).toEqual(source.bytes);
      if (source === ordinary) expect(content).toContain(`/api/attachments/${attachment.id}`);
      if (source === unlinked) expect(content).not.toContain(attachment.id);
    }
  } finally {
    await captured.dispose();
  }
});
