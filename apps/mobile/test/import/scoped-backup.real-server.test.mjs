import { randomUUID } from "node:crypto";
import { mkdir, readFile } from "node:fs/promises";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { teamMembers, teams, workspaceMembers, workspaceOwnership, workspaces } from "../../../server/src/db/schema.ts";
import { createFilePage } from "../../../server/src/file-pages.ts";
import { fileStore } from "../../../server/src/files.ts";
import { revokeTeamAccess } from "../../../server/src/machine/team-access.ts";
import { captureScopedBackup, verifyScopedBackup } from "../../../server/src/scoped-backup.ts";
import { Client, inviteUser } from "../../../server/test/helpers.ts";
import { loadDocument } from "../../src/document/read/load";
import { addRefusedTextAsCopy } from "../../src/ink/objects/copy";
import { canCopyRefusedText, readRefusedTexts } from "../../src/ink/objects/refusals";
import { SurfaceInkSync } from "../../src/ink/sync/surface";
import { inkTransports } from "../../src/ink/sync/transport";
import { startConnectionServers } from "../connection/real-server.mjs";
import { advanceCatalogWindow } from "../fixtures/catalog-clock.mjs";
import { ok } from "../sync/cell-edit-fixture.mjs";
import { connectDevice, digest } from "./scoped-backup-client.mjs";

vi.mock("expo-crypto", () => ({ getRandomValues: (bytes) => globalThis.crypto.getRandomValues(bytes) }));

const cleanup = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

const pdf = Buffer.from("%PDF-1.4\n% Scoped backup fixture\n%%EOF\n");
const picture = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZEAAAAASUVORK5CYII=", "base64");
const textPayload = (text) => ({ x: 8, y: 13, text, size: 24, color: "default" });
const createText = (source, text) => ({
  op: "create",
  item: { ...source.item, id: randomUUID(), order: "a1", payload: textPayload(text) },
});

async function fixture() {
  const local = await startConnectionServers();
  cleanup.push(local.close);
  const instance = local.instances[0];
  const { app, dataDir } = instance;
  const owner = new Client(app);
  owner.cookie = instance.cookie;
  const ownerId = await owner.id();
  ok(await owner.put("/api/admin/settings", { pageTypes: { notebook: true, whiteboard: true, file: true } }));
  const root = makeTestTempDir("scoped-");
  cleanup.push(() => removeTestTempDir(root));
  const scratch = join(root, "capture");
  await mkdir(scratch, { mode: 0o700 });

  function workspace(name, teamId) {
    const id = randomUUID();
    app.db.insert(workspaces).values({ id, name, kind: "shared", createdBy: ownerId }).run();
    app.db.insert(workspaceMembers).values({ workspaceId: id, userId: ownerId, role: "owner" }).run();
    app.db
      .insert(workspaceOwnership)
      .values(teamId ? { workspaceId: id, teamId } : { workspaceId: id, accountId: ownerId })
      .run();
    return id;
  }

  function team(name) {
    const id = randomUUID();
    app.db.insert(teams).values({ id, name }).run();
    app.db.insert(teamMembers).values({ teamId: id, userId: ownerId, role: "owner" }).run();
    return id;
  }

  return {
    app,
    dataDir,
    owner,
    ownerId,
    instance,
    workspace,
    team,
    recoveryInstance: local.instances[1],
    connect: (browser, target = instance) => connectDevice(local, target, browser.cookie, join(root, randomUUID()), cleanup),
    /** The ZIP of one space. `others` are the names of the further spaces in the backup, sorted. */
    async capture(scope, workspaceId, format = "surface", others = []) {
      const capture = await captureScopedBackup({ db: app.db, dataDir, flushPendingStores: () => app.collab.flushPendingStores() }, scope, scratch, {
        scope,
        assertAuthorized() {},
      });
      try {
        await verifyScopedBackup(capture.directory, scope, capture.verification);
        const manifest = JSON.parse(await readFile(join(capture.directory, "manifest.json"), "utf8"));
        const [space, ...rest] = manifest.workspaces;
        expect(manifest.scope).toEqual(scope);
        expect(space).toMatchObject({ id: workspaceId, archives: [{ format }] });
        expect(space.archives).toHaveLength(1);
        expect(rest.map(({ name }) => name).sort()).toEqual(others);
        const [{ name }] = space.archives;
        return { name, bytes: await readFile(join(capture.directory, name)) };
      } finally {
        await capture.dispose();
      }
    },
  };
}

async function sourceTree(f, workspaceId, title, type, parentId) {
  const { owner } = f;
  const document = await owner.createPage(workspaceId, title, parentId);
  const { page: surface } = ok(await owner.post("/api/pages", { workspaceId, parentId: document, title: "Drawing", pageType: type, linkInParent: false }));
  const path = "/api/pages/" + surface.id + "/surface";
  const {
    epoch,
    seq,
    scopes: [scope],
  } = ok(await owner.get(path));
  const item = { id: randomUUID(), scopeId: scope.id, type: "text", order: "a0", payload: textPayload(title + " committed drawing") };
  expect(
    ok(await owner.post(path + "/ops", { operations: [{ ...epoch, baseSeq: seq, opId: randomUUID(), mutations: [{ op: "create", item }] }] })).results,
  ).toMatchObject([{ outcome: "applied" }]);

  const attachment = { id: randomUUID(), filename: "Source.pdf", size: pdf.length, mimeType: "application/pdf", sha256: digest(pdf) };
  await fileStore(f.dataDir).putBuffer(attachment.id, pdf, attachment.mimeType);
  const file = await createFilePage(f.app.db, f.dataDir, {
    workspaceId,
    parentId: document,
    kind: "page",
    id: randomUUID(),
    title: "Reading",
    attachment,
    userId: f.ownerId,
  });
  const boundary = "scoped-fixture-image";
  const form = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="Illustration.png"\r\nContent-Type: image/png\r\n\r\n`),
    picture,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const { attachment: image } = ok(
    await owner.post(`/api/pages/${document}/attachments`, form, { "content-type": "multipart/form-data; boundary=" + boundary }),
  );
  const passage = title + " committed Document";
  ok(
    await owner.put(`/api/pages/${document}/content`, {
      content: {
        type: "doc",
        content: [
          { type: "paragraph", content: [{ type: "text", text: passage }] },
          { type: "image", attrs: { src: image.url, alt: "Illustration" } },
        ],
      },
    }),
  );
  return { document, title, passage, type, surface: surface.id, scope: scope.id, item, file: file.id, attachment: attachment.id, image: image.id };
}

async function restore(device, archive, workspaceId, parentId = null) {
  const generation = await device.generation();
  const result = await device.importZip(archive, { workspaceId, parentId });
  expect(result).toMatchObject({ state: "done", job: { status: "done", report: { files: 2 } } });
  await device.sync();
  expect(await device.generation()).toBe(generation);
}

function surfaceReader(device, id) {
  const { surfaces } = inkTransports(device.connection, device.identity, device.generation);
  return new SurfaceInkSync(device.replica, id, surfaces);
}

async function readRestored(device, workspaceId, source, expectedTitles) {
  const pages = (await device.pages()).filter((page) => page.workspaceId === workspaceId);
  expect(pages.map(({ title }) => title).sort()).toEqual([...expectedTitles].sort());
  const doc = pages.find(({ title }) => title === source.title);
  const drawing = pages.find(({ title }) => title === "Drawing");
  const file = pages.find(({ title }) => title === "Reading");
  expect(doc).toMatchObject({ pageType: "document" });
  expect(drawing).toMatchObject({ parentId: doc.id, pageType: source.type });
  expect(file).toMatchObject({ parentId: doc.id, pageType: "file" });
  for (const [page, old] of [
    [doc, source.document],
    [drawing, source.surface],
    [file, source.file],
  ]) {
    expect(page.id).not.toBe(old);
    await device.downloads.pin({ kind: "page", id: page.id }, true);
    await device.downloads.settled();
    expect(device.downloads.getSnapshot().pages.get(page.id)?.readiness, page.title).toEqual({ status: "ready" });
  }

  const body = await loadDocument(device.downloads, doc.id, device.identity.issuer);
  expect(body.blocks).toMatchObject([
    { kind: "paragraph", prose: { spans: [{ text: source.passage }] } },
    { kind: "image", alt: "Illustration", attachmentId: expect.any(String) },
  ]);
  const imageId = body.blocks[1].attachmentId;
  expect(imageId).not.toBe(source.image);
  expect(await readFile(await device.downloads.readAsset(doc.id, imageId))).toEqual(picture);

  const wire = await device.remote.request(`/api/mobile/v1/assets/manifest?pageId=${file.id}&incarnation=${await device.generation()}`);
  expect(wire.data.pages[0].assets).toHaveLength(1);
  const [asset] = wire.data.pages[0].assets;
  expect(asset).toMatchObject({ size: pdf.length, sha256: digest(pdf) });
  expect(asset.id).not.toBe(source.attachment);
  expect(await readFile(await device.downloads.readAsset(file.id, asset.id, digest(pdf)))).toEqual(pdf);

  const ink = surfaceReader(device, drawing.id);
  await ink.load();
  const { scopes, items, pending, failed } = ink.getSnapshot();
  expect(scopes).toMatchObject([{ kind: source.type === "notebook" ? "sheet" : "board" }]);
  expect(scopes[0].id).not.toBe(source.scope);
  expect(items).toMatchObject([{ scopeId: scopes[0].id, type: "text", payload: source.item.payload }]);
  expect(items[0].id).not.toBe(source.item.id);
  expect([pending, failed]).toEqual([0, 0]);
  return { doc, ink, drawing, file };
}

it("restores the private Home tree on its own from a backup that also has the spaces the account owns, but no team space", async () => {
  const f = await fixture();
  const { pageId: home } = ok(await f.owner.get("/api/home"));
  const { id: workspaceId } = ok(await f.owner.get("/api/account-space"));
  const homeTitle = ok(await f.owner.get("/api/pages/" + home)).page.title;
  const source = await sourceTree(f, workspaceId, "Private notebook", "notebook", home);
  await f.owner.createPage(f.workspace("Ordinary shared space"), "Shared sentinel");
  await f.owner.createPage(f.workspace("Team space", f.team("Team")), "Team sentinel");

  const recovery = f.workspace("Account recovery space");
  const device = await f.connect(f.owner);
  const old = surfaceReader(device, source.surface);
  await old.sync();
  const draft = createText(source, "Offline text on the original Notebook");
  f.instance.setOffline(true);
  await old.enqueue([draft]);
  expect(old.getSnapshot()).toMatchObject({ pending: 1 });
  const owned = ["Account recovery space", "Ordinary shared space", "Personal space"];
  const archive = await f.capture({ kind: "account", id: f.ownerId }, workspaceId, "surface", owned);
  f.instance.setOffline(false);
  await restore(device, archive, recovery);
  const { doc, ink } = await readRestored(device, recovery, source, [homeTitle, source.title, "Drawing", "Reading"]);
  expect(doc.parentId).toBe((await device.pages()).find((page) => page.workspaceId === recovery && page.title === homeTitle).id);
  expect(old.getSnapshot()).toMatchObject({ pending: 1 });
  await old.sync();
  expect(old.getSnapshot()).toMatchObject({ pending: 0 });
  const original = ok(await f.owner.get(`/api/pages/${source.surface}/surface/scopes/${source.scope}/items`));
  expect(original.items.map(({ id }) => id)).toEqual([source.item.id, draft.item.id]);
  await ink.sync();
  expect(ink.getSnapshot().items).toMatchObject([{ payload: source.item.payload }]);
});

it("imports a mixed backup without drawings and opens the Document, database row and PDF from the mobile replica", async () => {
  const f = await fixture();
  const { owner } = f;
  const teamId = f.team("Reading team");
  const workspaceId = f.workspace("Reading workspace", teamId);
  const document = await owner.createPage(workspaceId, "Study material");
  const { database } = ok(await owner.post("/api/databases", { workspaceId, parentId: document, title: "Lessons" }));
  const route = `/api/databases/${database.id}`;
  const { property: hours } = ok(await owner.post(route + "/properties", { name: "Hours", type: "number" }));
  const { row } = ok(await owner.post(route + "/rows", { title: "Lab", values: { [hours.id]: 42 } }));
  const passage = (text) => ({ type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text }] }] });
  ok(await owner.put(`/api/pages/${document}/content`, { content: passage("Study guide") }));
  ok(await owner.put(`/api/pages/${row.id}/content`, { content: passage("Lab instructions") }));

  const pdfBytes = await readFile(new URL("../../../server/test/fixtures/rent.pdf", import.meta.url));
  const attachment = { id: randomUUID(), filename: "Handout.pdf", size: pdfBytes.length, mimeType: "application/pdf", sha256: digest(pdfBytes) };
  await fileStore(f.dataDir).putBuffer(attachment.id, pdfBytes, attachment.mimeType);
  const pdfPage = await createFilePage(f.app.db, f.dataDir, {
    workspaceId,
    parentId: document,
    kind: "page",
    id: randomUUID(),
    title: "Handout",
    attachment,
    userId: f.ownerId,
  });

  const archive = await f.capture({ kind: "team", id: teamId }, workspaceId, "mixed");
  const recovery = f.recoveryInstance;
  const recoveryOwner = new Client(recovery.app);
  recoveryOwner.cookie = recovery.cookie;
  ok(await recoveryOwner.put("/api/admin/settings", { pageTypes: { file: true } }));
  const target = await recoveryOwner.personalWorkspace();
  const parent = await recoveryOwner.createPage(target, "Recovered course");
  const device = await f.connect(recoveryOwner, recovery);
  const generation = await device.generation();
  const result = await device.importZip(archive, { workspaceId: target, parentId: parent });
  expect(result).toMatchObject({ state: "done", job: { status: "done", report: { databases: 1, rows: 1, files: 1 } } });
  await device.sync();
  expect(await device.generation()).toBe(generation);

  const pages = (await device.pages()).filter((page) => page.workspaceId === target);
  expect(pages.map(({ title }) => title).sort()).toEqual(["Handout", "Lessons", "Recovered course", "Study material"]);
  const doc = pages.find(({ title }) => title === "Study material");
  const table = pages.find(({ title }) => title === "Lessons");
  const handout = pages.find(({ title }) => title === "Handout");
  expect(doc).toMatchObject({ parentId: parent, pageType: "document" });
  expect(table).toMatchObject({ parentId: doc.id, kind: "database" });
  expect(handout).toMatchObject({ parentId: doc.id, pageType: "file" });

  async function pin(page) {
    await device.downloads.pin({ kind: "page", id: page.id }, true);
    await device.downloads.settled();
    expect(device.downloads.getSnapshot().pages.get(page.id)?.readiness, page.title).toEqual({ status: "ready" });
  }
  for (const page of [doc, table, handout]) await pin(page);
  const view = device.database.openView({ databaseId: table.id });
  try {
    const snapshot = await view.read();
    const column = snapshot.info.schema.properties.find(({ name }) => name === "Hours");
    const [reopened] = snapshot.rows.map((item) => item.row);
    expect(column).toMatchObject({ type: "number" });
    expect(snapshot.rows).toHaveLength(1);
    expect(reopened).toMatchObject({ title: "Lab", pageType: "document", values: { [column.id]: 42 } });
    await pin(reopened);

    const manifest = await device.remote.request(`/api/mobile/v1/assets/manifest?pageId=${handout.id}&incarnation=${generation}`);
    const assets = manifest.data.pages[0].assets;
    expect(assets).toHaveLength(1);
    const [pdfAsset] = assets;
    expect(pdfAsset).toMatchObject({ size: pdfBytes.length, sha256: digest(pdfBytes) });
    const originals = [document, database.id, row.id, hours.id, pdfPage.id, attachment.id];
    expect([doc.id, table.id, handout.id, reopened.id, column.id, pdfAsset.id].filter((id) => originals.includes(id))).toEqual([]);

    recovery.setOffline(true);
    const requestCount = device.requests.length;
    expect(await view.readRow(reopened.id)).toMatchObject({ row: reopened });
    for (const [id, text] of [
      [doc.id, "Study guide"],
      [reopened.id, "Lab instructions"],
    ]) {
      expect(await loadDocument(device.downloads, id, device.identity.issuer)).toMatchObject({
        blocks: [{ kind: "paragraph", prose: { spans: [{ text }] } }],
      });
    }
    expect(await readFile(await device.downloads.readAsset(handout.id, pdfAsset.id, pdfAsset.sha256))).toEqual(pdfBytes);
    expect(device.requests).toHaveLength(requestCount);
  } finally {
    view.close();
  }
});

it("restores only the selected team's pages and leaves offline work inaccessible on the revoked original IDs", async () => {
  const f = await fixture();
  const memberEmail = "member@example.test";
  const member = await inviteUser(f.app, f.owner, { name: "Team member", email: memberEmail, password: "A fixture password" });
  const memberId = await member.id();
  const teamId = f.team("Source team");
  const workspaceId = f.workspace("Team source", teamId);
  f.app.db.insert(teamMembers).values({ teamId, userId: memberId, role: "member" }).run();
  f.app.db.insert(workspaceMembers).values({ workspaceId, userId: memberId, role: "editor" }).run();
  await f.owner.createPage(f.workspace("Foreign team", f.team("Other team")), "Other team sentinel");
  const { id: privateSpace } = ok(await f.owner.get("/api/account-space"));
  await f.owner.createPage(privateSpace, "Private sentinel");
  const source = await sourceTree(f, workspaceId, "Team board", "whiteboard");

  const recovery = f.workspace("Team recovery space");
  f.app.db.insert(workspaceMembers).values({ workspaceId: recovery, userId: memberId, role: "editor" }).run();
  const recoveryParent = await f.owner.createPage(recovery, "Recovered material");
  const device = await f.connect(member);
  expect((await device.pages()).some(({ id }) => id === recoveryParent)).toBe(true);
  const generation = await device.generation();
  const old = surfaceReader(device, source.surface);
  await old.sync();
  expect(old.getSnapshot().items).toMatchObject([{ id: source.item.id, payload: source.item.payload }]);

  f.instance.setOffline(true);
  const draft = createText(source, "Offline text on the original board");
  const queued = await old.enqueue([draft]);
  expect(old.getSnapshot()).toMatchObject({ pending: 1 });
  const sequence = await old.keepRefused([createText(source, "Previously refused text on the original board")], "rev_mismatch");
  const [refusal] = await readRefusedTexts(device.replica);
  expect(refusal).toMatchObject({ pageId: source.surface, sequences: [sequence] });
  expect(canCopyRefusedText(refusal)).toBe(true);
  const archive = await f.capture({ kind: "team", id: teamId }, workspaceId);

  f.app.db.transaction((tx) => {
    revokeTeamAccess(tx, teamId, memberId, memberEmail);
    f.app.db.$client.prepare("DELETE FROM team_members WHERE team_id=? AND user_id=?").run(teamId, memberId);
  });
  f.instance.setOffline(false);
  const requestStart = device.requests.length;
  await device.sync();
  const checkOldAccess = async () => {
    expect((await device.pages()).some((page) => page.workspaceId === workspaceId)).toBe(false);
    await expect(device.remote.request(`/api/mobile/v1/surfaces/${source.surface}/manifest`)).rejects.toMatchObject({ details: { status: 404 } });
    expect(await readRefusedTexts(device.replica)).toEqual([]);
    expect(await addRefusedTextAsCopy(device.replica, old, refusal)).toBe(false);
    expect(old.getSnapshot().items).toEqual([]);
  };
  await checkOldAccess();
  const journal = () => device.replica.read("SELECT sequence, page_id, op_id, mutations, state FROM surface_ink_ops ORDER BY sequence");
  const held = await journal();
  expect(held).toHaveLength(2);
  expect(held).toContainEqual(expect.objectContaining({ page_id: source.surface, op_id: queued, mutations: JSON.stringify([draft]) }));

  const recoveryOwner = await f.connect(f.owner);
  await restore(recoveryOwner, archive, recovery, recoveryParent);
  const recovered = (await recoveryOwner.pages()).find(({ workspaceId, title }) => workspaceId === recovery && title === source.title);
  expect(recovered).toBeDefined();
  expect((await member.get("/api/pages/" + recovered.id)).statusCode).toBe(200);
  // The importer can see its own writes immediately. The other account's delta uses the next catalog window.
  advanceCatalogWindow();
  await device.sync();
  expect(await device.generation()).toBe(generation);
  const restored = await readRestored(device, recovery, source, ["Recovered material", source.title, "Drawing", "Reading"]);
  expect(restored.doc.parentId).toBe(recoveryParent);
  await restored.ink.sync();
  await checkOldAccess();
  expect(await addRefusedTextAsCopy(device.replica, restored.ink, refusal)).toBe(false);
  const reopened = surfaceReader(device, source.surface);
  await reopened.sync();
  expect(reopened.getSnapshot()).toMatchObject({ items: [], pending: 0 });
  expect(await journal()).toEqual(held);
  expect(device.requests.slice(requestStart).filter(({ method, path }) => method === "POST" && path.endsWith("/ops"))).toEqual([]);

  const original = ok(await f.owner.get(`/api/pages/${source.surface}/surface/scopes/${source.scope}/items`));
  expect(original.items).toMatchObject([{ id: source.item.id, payload: source.item.payload }]);
});
