import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { buffer } from "node:stream/consumers";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import { bytesToBase64, encodeStroke, type SurfaceManifest, type SurfaceItemsPage, type SurfaceMutation } from "@nibloft/surface";
import { afterEach, expect, it, vi } from "vitest";
import yauzl from "yauzl";
import yazl from "yazl";
import { removeTestTempDir } from "../../../scripts/test-temp.mjs";
import { attachments, pages } from "../src/db/schema.js";
import { createFilePage } from "../src/file-pages.js";
import { fileStore } from "../src/files.js";
import { patchPolicy } from "../src/policy.js";
import { storageUsage } from "../src/storage-quota.js";
import { mobileSurfaces, surfaceDevice } from "./fixtures/mobile-surfaces.js";
import { ADMIN, Client, inviteUser, makeApp } from "./helpers.js";
import { fakeS3Env, startFakeS3 } from "./s3-fake.js";

// Longer limits: this file is known to stop at the usual ones when several test suites run on the machine at once.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const pdf = Buffer.from("%PDF-1.4\n%%EOF\n");
const picture = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZEAAAAASUVORK5CYII=", "base64");
const sha256 = (bytes: Buffer) => createHash("sha256").update(bytes).digest("hex");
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
const apps: FastifyInstance[] = [];

afterEach(async () => {
  vi.restoreAllMocks();
  for (const app of apps.splice(0)) {
    await app.close();
    app.db.$client.close();
    await removeTestTempDir(app.config.dataDir);
  }
});

function json<T = any>(res: LightMyRequestResponse, status = 200): T {
  expect(res.statusCode, res.body).toBe(status);
  return res.json();
}

async function setup(name: string, env: Record<string, string> = {}) {
  const app = await makeApp(undefined, env);
  apps.push(app);
  const admin = new Client(app);
  json(await admin.post("/api/setup", { ...ADMIN, name, email: name.toLowerCase() + "@example.test" }));
  const workspaceId = await admin.personalWorkspace();
  json(await admin.put("/api/admin/settings", { pageTypes: { notebook: true, whiteboard: true, file: true } }));
  return { app, admin, workspaceId, userId: await admin.id() };
}

const surfacePath = (id: string) => `/api/pages/${id}/surface`;

async function mutate(client: Client, manifest: SurfaceManifest, mutations: SurfaceMutation[]) {
  const result = json(
    await client.post(surfacePath(manifest.pageId) + "/ops", { operations: [{ ...manifest.epoch, opId: randomUUID(), baseSeq: manifest.seq, mutations }] }),
  );
  expect(result.results).toMatchObject([{ outcome: "applied" }]);
}

function upload(client: Client, workspaceId: string, bytes: Buffer, name = "mixed.zip", parentId?: string) {
  const boundary = "nibloft-surface-interchange";
  const fields = { workspaceId, ...(parentId && { parentId }) };
  const form = Object.entries(fields)
    .map(([field, value]) => `--${boundary}\r\nContent-Disposition: form-data; name="${field}"\r\n\r\n${value}\r\n`)
    .join("");
  return client.post(
    "/api/import/files",
    Buffer.concat([
      Buffer.from(`${form}--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: application/octet-stream\r\n\r\n`),
      bytes,
      Buffer.from(`\r\n--${boundary}--\r\n`),
    ]),
    { "content-type": "multipart/form-data; boundary=" + boundary },
  );
}

async function finished(client: Client, workspaceId: string) {
  let job;
  await expect
    .poll(async () => {
      job = json(await client.get("/api/import/files?workspaceId=" + workspaceId)).job;
      return job.status;
    })
    .not.toBe("running");
  return job!;
}

function unzip(bytes: Buffer): Promise<Map<string, Buffer>> {
  return new Promise((resolve, reject) => {
    yauzl.fromBuffer(bytes, { lazyEntries: true }, (error, zip) => {
      if (error) return reject(error);
      const entries = new Map<string, Buffer>();
      zip.on("error", reject);
      zip.on("entry", (entry: yauzl.Entry) =>
        zip.openReadStream(entry, (err, stream) => {
          if (err) return reject(err);
          void buffer(stream).then((value) => {
            entries.set(entry.fileName, value);
            zip.readEntry();
          }, reject);
        }),
      );
      zip.on("end", () => resolve(entries));
      zip.readEntry();
    });
  });
}

function rezip(entries: Map<string, Buffer>) {
  const zip = new yazl.ZipFile();
  for (const [name, bytes] of entries) zip.addBuffer(bytes, name);
  zip.end();
  return buffer(zip.outputStream);
}

async function sourceWorkspace(env: Record<string, string> = {}) {
  const f = await setup("Source", env);
  const { app, admin, workspaceId, userId } = f;
  const root = await admin.createPage(workspaceId, "Course");
  const notebook = json(await admin.post("/api/pages", { workspaceId, parentId: root, pageType: "notebook", title: "Work #50%", linkInParent: false })).page
    .id as string;
  const original = json<SurfaceManifest>(await admin.get(surfacePath(notebook)));
  const sheet = randomUUID();
  const firstSheet = original.scopes[0]!.id;
  // Same order key, with the tie broken by item ID in the source.
  const textId = "00000000-0000-4000-8000-000000000001";
  const strokeId = "00000000-0000-4000-8000-000000000002";
  await mutate(admin, original, [
    { op: "addScope", scope: { id: sheet, kind: "sheet", order: "a1", height: 1414.25, paper: { kind: "grid", spacing: 20 } } },
    { op: "create", item: { id: strokeId, scopeId: firstSheet, type: "stroke", order: "a0", payload: { data: ink, transform: [1, 0, 0, 1, 12, 4] } } },
    {
      op: "create",
      item: { id: textId, scopeId: firstSheet, type: "text", order: "a0", payload: { x: 1, y: 2, text: "Lecture", size: 15, color: "default" } },
    },
    {
      op: "create",
      item: { id: randomUUID(), scopeId: sheet, type: "sticky", order: "a2", payload: { rect: [1, 2, 64, 64], text: "Second sheet", color: "yellow" } },
    },
  ]);
  const database = json(await admin.post("/api/databases", { workspaceId, parentId: root, title: "Lessons" })).database.id;
  const board = json(await admin.post(`/api/databases/${database}/rows`, { title: "Same title", pageType: "whiteboard" })).row.id;
  await mutate(admin, json(await admin.get(surfacePath(board))), [
    {
      op: "create",
      item: {
        id: randomUUID(),
        scopeId: board,
        order: "a1",
        type: "shape",
        payload: { shape: "rect", rect: [1, 2, 3, 4], stroke: { width: 2, color: "red" } },
      },
    },
  ]);
  const originalFile = { id: randomUUID(), filename: "Source.pdf", size: pdf.length, mimeType: "application/pdf" as const, sha256: sha256(pdf) };
  await fileStore(app.config.dataDir).putBuffer(originalFile.id, pdf, originalFile.mimeType);
  const file = await createFilePage(app.db, app.config.dataDir, {
    workspaceId,
    parentId: database,
    kind: "row",
    id: randomUUID(),
    title: "Same title",
    attachment: originalFile,
    userId,
  });
  const image = {
    id: randomUUID(),
    pageId: root,
    filename: "picture %.png",
    size: picture.length,
    mimeType: "image/png",
    sha256: sha256(picture),
    createdBy: userId,
  };
  await fileStore(app.config.dataDir).putBuffer(image.id, picture, image.mimeType);
  app.db.insert(attachments).values(image).run();
  json(
    await admin.put(`/api/pages/${root}/content`, {
      content: {
        type: "doc",
        content: [
          {
            type: "paragraph",
            content: [
              { type: "pageLink", attrs: { pageId: notebook, title: "Notebook" } },
              { type: "text", text: " and " },
              { type: "pageLink", attrs: { pageId: board, title: "Board" } },
              { type: "text", text: " and " },
              { type: "pageLink", attrs: { pageId: file.id, title: "File" } },
            ],
          },
          { type: "image", attrs: { src: `/api/attachments/${image.id}`, alt: "Illustration" } },
          { type: "fileQuote", attrs: { attachmentId: originalFile.id, page: 0, quote: "PDF excerpt" } },
        ],
      },
    }),
  );
  const viewer = await inviteUser(app, admin, { email: "source-viewer@example.test", name: "Viewer", password: "example-password" });
  json(await admin.put(`/api/pages/${notebook}/shares`, { userId: await viewer.id(), role: "viewer" }));
  const zip = await admin.get(`/api/workspaces/${workspaceId}/export`);
  expect(zip.statusCode).toBe(200);
  expect(zip.headers["nibloft-file-interchange"]).toBe("1");
  return { ...f, root, notebook, board, file: file.id, originalFile, image: image.id, firstSheet, strokeId, bytes: zip.rawPayload };
}

it.each(["local", "object storage"])("round-trips the four page types and reads their bodies from a fresh server using %s", async (backend) => {
  const bucket = backend === "object storage" ? await startFakeS3() : null;
  try {
    const source = await sourceWorkspace(bucket ? fakeS3Env(bucket, { FILES_S3_PREFIX: "source" }) : {});
    const { app, admin, workspaceId, userId } = await setup("Destination", bucket ? fakeS3Env(bucket, { FILES_S3_PREFIX: "destination" }) : {});
    const store = fileStore(app.config.dataDir);
    const put = store.putFile.bind(store);
    const write = vi.spyOn(store, "putFile").mockImplementationOnce(put).mockRejectedValueOnce(new Error("Fixture object write failed"));
    json(await upload(admin, workspaceId, source.bytes));
    expect(await finished(admin, workspaceId)).toMatchObject({ status: "failed", errorCode: "file_import_storage" });
    expect(app.db.select().from(attachments).all()).toEqual([]);
    expect(app.db.select().from(pages).all()).toEqual([]);
    expect(storageUsage(app.db, { kind: "instance" })).toEqual({ usedBytes: 0, reservedBytes: 0 });
    for await (const stored of store.list()) expect(stored).toBeUndefined();
    write.mockRestore();
    json(await upload(admin, workspaceId, source.bytes));
    expect(await finished(admin, workspaceId)).toMatchObject({ status: "done", report: { pages: 2, databases: 1, rows: 2, files: 2, links: 3 } });
    const copied = app.db.select().from(pages).all();
    const root = copied.find((row) => row.title === "Course")!;
    const notebook = copied.find((row) => row.pageType === "notebook")!;
    const board = copied.find((row) => row.pageType === "whiteboard")!;
    const file = copied.find((row) => row.pageType === "file")!;
    expect(notebook.parentId).toBe(root.id);
    expect(board).toMatchObject({ parentId: file.parentId, kind: "row", title: file.title });
    expect(copied.find(({ id }) => id === file.parentId)).toMatchObject({ kind: "database", parentId: root.id, title: "Lessons" });
    for (const id of [source.root, source.notebook, source.board, source.file]) expect(copied.some((row) => row.id === id)).toBe(false);
    expect(copied.every((row) => row.createdBy === userId)).toBe(true);
    expect(app.db.$client.prepare("SELECT count(*) FROM page_permissions").pluck().get()).toBe(0);
    const manifest = json<SurfaceManifest>(await admin.get(surfacePath(notebook.id)));
    expect(manifest.scopes).toMatchObject([
      { itemCount: 2, createdBy: userId },
      { order: "a1", paper: { kind: "grid", spacing: 20 }, height: 1414.25 },
    ]);
    expect(manifest.scopes[0]!.id).not.toBe(source.firstSheet);
    const manifestPath = `${surfacePath(notebook.id)}/scopes/${manifest.scopes[0]!.id}/items`;
    const items = json<SurfaceItemsPage>(await admin.get(manifestPath));
    expect(items.items).toMatchObject([
      { type: "text", payload: { text: "Lecture" } },
      { type: "stroke", payload: { data: ink, transform: [1, 0, 0, 1, 12, 4] } },
    ]);
    expect(items.items[1]!.id).not.toBe(source.strokeId);
    expect(json(await admin.get(surfacePath(board.id))).scopes).toMatchObject([{ id: board.id, itemCount: 1 }]);

    const stored = app.db.select().from(attachments).all();
    const image = stored.find((a) => a.pageId === root.id)!;
    const original = stored.find((a) => a.pageId === file.id)!;
    expect(image).toMatchObject({ filename: "picture %.png", mimeType: "image/png", sha256: sha256(picture), createdBy: userId });
    expect(image.id).not.toBe(source.image);
    expect(original.id).not.toBe(source.originalFile.id);
    const content = json(await admin.get(`/api/pages/${root.id}/content`));
    for (const id of [notebook.id, board.id, file.id, image.id, original.id]) expect(JSON.stringify(content.content)).toContain(id);
    expect((await admin.get(`/api/attachments/${image.id}`)).rawPayload).toEqual(picture);
    expect((await admin.get(`/api/attachments/${original.id}`)).rawPayload).toEqual(pdf);

    const mobile = await surfaceDevice(app, admin);
    const device = new Client(app);
    const read = (url: string) => device.request("GET", url, undefined, mobile);
    const nativeManifest = json(await read(`${mobileSurfaces}/${notebook.id}/manifest`));
    expect(nativeManifest).toMatchObject({ pageId: notebook.id, scopes: manifest.scopes });
    expect(json(await read(`${mobileSurfaces}/${notebook.id}/scopes/${manifest.scopes[0]!.id}/items`)).items).toEqual(items.items);
    const incarnation = manifest.epoch.incarnation;
    for (const [pageId, asset, data] of [
      [root.id, image, picture],
      [file.id, original, pdf],
    ] as const) {
      const response = json(await read(`/api/mobile/v1/assets/manifest?pageId=${pageId}&incarnation=${incarnation}`));
      const descriptor = response.pages[0].assets.find((value: { id: string }) => value.id === asset.id);
      expect(descriptor).toMatchObject({ id: asset.id, size: data.length });
      const downloaded = await read(descriptor.downloadUrl);
      expect(downloaded.statusCode).toBe(200);
      expect(downloaded.rawPayload).toEqual(data);
    }
  } finally {
    await bucket?.close();
  }
});

it("validates the whole archive and refuses unsupported members or quota before publishing any page or object", async () => {
  const source = await sourceWorkspace();
  const { app, admin, workspaceId } = await setup("Destination");
  const entries = await unzip(source.bytes);
  const member = [...entries.keys()].find((name) => name.endsWith(".nibloft-surface.json"))!;
  const valid = entries.get(member)!;
  const archive = JSON.parse(valid.toString());
  const before = app.db.select().from(pages).all();
  for (const [body, code] of [
    [{ ...archive, version: 42 }, "unsupported_surface_version"],
    [{ ...archive, items: [{ ...archive.items[0], type: "asset" }] }, "unsupported_item_type"],
    [{ ...archive, items: [{ ...archive.items[0], scopeId: randomUUID() }] }, "invalid_input"],
    [{ ...archive, items: [...archive.items, ...archive.items] }, "invalid_input"],
  ] as const) {
    entries.set(member, Buffer.from(JSON.stringify(body)));
    json(await upload(admin, workspaceId, await rezip(entries)));
    expect(await finished(admin, workspaceId)).toMatchObject({ status: "failed", errorCode: code });
    expect(app.db.select().from(pages).all()).toEqual(before);
  }
  entries.set(member, valid);
  const test = { kind: "instance" } as const;
  patchPolicy(app.db, test, 0, { limits: { storageBytes: picture.length + pdf.length } });
  json(await upload(admin, workspaceId, await rezip(entries)));
  expect(await finished(admin, workspaceId)).toMatchObject({ status: "failed", errorCode: "storage_limit" });
  expect(app.db.select().from(pages).all()).toEqual(before);
  expect(app.db.select().from(attachments).all()).toEqual([]);
  expect(storageUsage(app.db, test)).toEqual({ usedBytes: 0, reservedBytes: 0 });
  for await (const file of fileStore(app.config.dataDir).list()) expect(file).toBeUndefined();
});

it("imports a workspace with Documents, database rows and PDFs together without a drawing", async () => {
  const source = await setup("Source");
  const root = await source.admin.createPage(source.workspaceId, "Course #50%");
  const database = json(await source.admin.post("/api/databases", { workspaceId: source.workspaceId, parentId: root, title: "Lessons" })).database.id;
  const count = json(await source.admin.post(`/api/databases/${database}/properties`, { name: "Count", type: "number" })).property.id;
  const doc = json(await source.admin.post(`/api/databases/${database}/rows`, { title: "Lesson", values: { [count]: 42 } })).row.id;
  json(await source.admin.put(`/api/pages/${doc}/content`, { markdown: "Notes in the Document row" }));
  async function addPdf(parentId: string, kind: "page" | "row", data: Buffer) {
    const attachment = { id: randomUUID(), filename: "Lecture %.pdf", size: data.length, mimeType: "application/pdf" as const, sha256: sha256(data) };
    await fileStore(source.app.config.dataDir).putBuffer(attachment.id, data, attachment.mimeType);
    const page = await createFilePage(source.app.db, source.app.config.dataDir, {
      workspaceId: source.workspaceId,
      parentId,
      kind,
      id: randomUUID(),
      title: kind === "row" ? "Lesson" : "Reading #1",
      attachment,
      userId: source.userId,
      ...(kind === "row" && { props: { [count]: 7 } }),
    });
    return page.id;
  }
  const pdfPageBytes = await readFile(new URL("./fixtures/rent.pdf", import.meta.url));
  const pdfRowBytes = await readFile(new URL("./fixtures/scan.pdf", import.meta.url));
  const file = await addPdf(root, "page", pdfPageBytes);
  const pdfRow = await addPdf(database, "row", pdfRowBytes);
  const exportZip = () => source.admin.get(`/api/workspaces/${source.workspaceId}/export`);
  const withoutAssets = await exportZip();
  expect(withoutAssets.statusCode).toBe(200);

  const privateBytes = Buffer.from("Unlinked source attachment");
  const assetInputs = [
    { pageId: root, filename: "picture %.png", mimeType: "image/png", bytes: picture },
    { pageId: doc, filename: "unlinked.md", mimeType: "text/plain", bytes: privateBytes },
  ];
  const originals = [];
  for (const { bytes, ...info } of assetInputs) {
    const asset = { ...info, id: randomUUID(), size: bytes.length, sha256: sha256(bytes), createdBy: source.userId };
    await fileStore(source.app.config.dataDir).putBuffer(asset.id, bytes, asset.mimeType);
    source.app.db.insert(attachments).values(asset).run();
    originals.push(asset);
  }
  json(
    await source.admin.put(`/api/pages/${root}/content`, {
      content: {
        type: "doc",
        content: [
          { type: "paragraph", content: [{ type: "text", text: "Course overview" }] },
          ...[database, doc, file, pdfRow].map((pageId) => ({ type: "pageLink", attrs: { pageId, title: "Link" } })),
          { type: "image", attrs: { src: `/api/attachments/${originals[0]!.id}`, alt: "Illustration" } },
        ],
      },
    }),
  );
  const exported = await exportZip();
  expect(exported.statusCode).toBe(200);
  expect(exported.headers["nibloft-file-interchange"]).toBe("1");
  const { app, admin, workspaceId } = await setup("Destination");
  const rows = () => app.db.select().from(pages).all();

  const members = await unzip(exported.rawPayload);
  expect([...members.keys()].filter((name) => name.endsWith(".nibloft-surface.json"))).toEqual([]);
  const archive = JSON.parse(members.get("nibloft-assets.json")!.toString());
  const unlinked = archive.assets.find(({ filename }: { filename: string }) => filename === "unlinked.md");
  members.set(unlinked.path, Buffer.alloc(privateBytes.length));
  json(await upload(admin, workspaceId, await rezip(members)));
  expect(await finished(admin, workspaceId)).toMatchObject({ status: "failed", errorCode: "invalid_file_manifest" });
  const withMissingRow = await unzip(withoutAssets.rawPayload);
  const rowStub = [...withMissingRow].find(([, bytes]) => bytes.toString().includes(`nibloft_id: "${doc}"`))![0];
  withMissingRow.delete(rowStub);
  json(await upload(admin, workspaceId, await rezip(withMissingRow)));
  expect(await finished(admin, workspaceId)).toMatchObject({ status: "failed", errorCode: "unsupported_surface_layout" });
  const instance = { kind: "instance" } as const;
  patchPolicy(app.db, instance, 0, { limits: { storageBytes: picture.length + pdfPageBytes.length + pdfRowBytes.length } });
  json(await upload(admin, workspaceId, exported.rawPayload));
  expect(await finished(admin, workspaceId)).toMatchObject({ status: "failed", errorCode: "storage_limit" });
  expect(rows()).toEqual([]);
  expect(app.db.select().from(attachments).all()).toEqual([]);
  expect(storageUsage(app.db, instance)).toEqual({ usedBytes: 0, reservedBytes: 0 });
  for await (const stored of fileStore(app.config.dataDir).list()) expect(stored).toBeUndefined();

  patchPolicy(app.db, instance, 1, { limits: { storageBytes: null } });
  json(await upload(admin, workspaceId, exported.rawPayload));
  expect(await finished(admin, workspaceId)).toMatchObject({ status: "done", report: { pages: 2, databases: 1, rows: 2, files: 4, links: 4 } });
  const copied = rows();
  const overview = copied.find(({ title }) => title === "Course #50%")!;
  const lessons = copied.find(({ kind }) => kind === "database")!;
  const reading = copied.find(({ title }) => title === "Reading #1")!;
  const note = copied.find(({ kind, pageType }) => kind === "row" && pageType === null)!;
  const scan = copied.find(({ kind, pageType }) => kind === "row" && pageType === "file")!;
  expect(copied).toHaveLength(5);
  expect(overview).toMatchObject({ parentId: null, pageType: null, contentText: expect.stringContaining("Course overview") });
  expect(lessons).toMatchObject({ parentId: overview.id, title: "Lessons" });
  expect(reading).toMatchObject({ parentId: overview.id, pageType: "file" });
  expect(note).toMatchObject({ parentId: lessons.id, title: "Lesson", contentText: "Notes in the Document row" });
  expect(scan).toMatchObject({ parentId: lessons.id, title: "Lesson" });
  const props = json(await admin.get(`/api/databases/${lessons.id}/properties`)).properties;
  const countProperty = props.find(({ name }: { name: string }) => name === "Count");
  expect(countProperty.type).toBe("number");
  expect(note.props).toMatchObject({ [countProperty.id]: 42 });
  expect(scan.props).toMatchObject({ [countProperty.id]: 7 });
  const stored = app.db.select().from(attachments).all();
  const content = JSON.stringify(json(await admin.get(`/api/pages/${overview.id}/content`)).content);
  for (const id of [lessons.id, reading.id, note.id, scan.id]) expect(content).toContain(id);
  const rowContent = JSON.stringify(json(await admin.get(`/api/pages/${note.id}/content`)).content);
  for (const id of [root, database, doc, file, pdfRow]) expect(copied.map((page) => page.id)).not.toContain(id);
  for (const [pageId, filename, mimeType, bytes] of [
    [overview.id, "picture %.png", "image/png", picture],
    [note.id, "unlinked.md", "text/plain", privateBytes],
    [reading.id, "Lecture %.pdf", "application/pdf", pdfPageBytes],
    [scan.id, "Lecture %.pdf", "application/pdf", pdfRowBytes],
  ] as const) {
    const asset = stored.find((row) => row.pageId === pageId)!;
    expect(asset).toMatchObject({ filename, mimeType, size: bytes.length, sha256: sha256(bytes) });
    expect((await admin.get(`/api/attachments/${asset.id}`)).rawPayload).toEqual(bytes);
    if (mimeType === "application/pdf") expect(json(await admin.get(`/api/pages/${pageId}/body`))).toMatchObject({ attachmentId: asset.id });
    if (mimeType === "image/png") expect(content).toContain(`/api/attachments/${asset.id}`);
    if (filename === "unlinked.md") expect(rowContent).not.toContain(asset.id);
  }

  const marker = await unzip(withoutAssets.rawPayload);
  expect(JSON.parse(marker.get("nibloft-assets.json")!.toString())).toEqual({ version: 1, assets: [] });
  json(await upload(admin, workspaceId, withoutAssets.rawPayload, "workspace.zip", lessons.id));
  expect(await finished(admin, workspaceId)).toMatchObject({ status: "failed", errorCode: "unsupported_surface_layout" });
  expect(rows()).toHaveLength(5);

  const editor = await inviteUser(app, admin, { email: "archive-editor@example.test", name: "Archive editor", password: "example-password" });
  const userId = await editor.id();
  const share = (role: "editor" | "viewer") => admin.put(`/api/pages/${overview.id}/shares`, { userId, role });
  json(await share("editor"));
  const store = fileStore(app.config.dataDir);
  const putFile = store.putFile.bind(store);
  const readStored = async () => {
    const ids = [];
    for await (const { id } of store.list()) ids.push(id);
    return ids.sort();
  };
  const storedBefore = await readStored();
  const write = vi.spyOn(store, "putFile").mockImplementationOnce(async (...args) => {
    const size = await putFile(...args);
    json(await share("viewer"));
    return size;
  });
  json(await upload(editor, workspaceId, withoutAssets.rawPayload, "workspace.zip", overview.id));
  expect(await finished(editor, workspaceId)).toMatchObject({ status: "failed", errorCode: "not_found" });
  expect(write).toHaveBeenCalled();
  write.mockRestore();
  expect(rows()).toHaveLength(5);
  expect(app.db.select().from(attachments).all()).toHaveLength(4);
  expect(await readStored()).toEqual(storedBefore);
  expect(storageUsage(app.db, instance)).toMatchObject({ reservedBytes: 0 });

  json(await upload(admin, workspaceId, withoutAssets.rawPayload, "workspace.zip", overview.id));
  expect(await finished(admin, workspaceId)).toMatchObject({ status: "done", report: { pages: 2, databases: 1, rows: 2, files: 2 } });
  expect(rows().find(({ id, parentId }) => id !== overview.id && parentId === overview.id && !copied.some((page) => page.id === id))).toMatchObject({
    title: overview.title,
  });
});

it("imports a standalone version-1 body through both entry points and applies destination permissions", async () => {
  const source = await sourceWorkspace();
  const { app, admin, workspaceId } = await setup("Destination");
  const entries = await unzip(source.bytes);
  const [name, bytes] = [...entries].find(([name]) => name.endsWith("Work #50%.nibloft-surface.json"))!;
  const archive = JSON.parse(bytes.toString());
  const parentId = await admin.createPage(workspaceId, "Destination");
  const viewer = await inviteUser(app, admin, { email: "viewer@example.test", name: "Viewer", password: "example-password" });
  json(await admin.put(`/api/pages/${parentId}/shares`, { userId: await viewer.id(), role: "viewer" }));
  expect(json(await viewer.post("/api/import/surface", { workspaceId, parentId, archive }), 404).error).toBe("not_found");
  expect(json(await upload(viewer, workspaceId, bytes, name.split("/").at(-1), parentId), 404).error).toBe("not_found");

  const direct = json(await admin.post("/api/import/surface", { workspaceId, parentId, archive }), 201);
  expect(json(await admin.get(surfacePath(direct.pageId))).scopes).toHaveLength(2);
  json(await upload(admin, workspaceId, bytes, name.split("/").at(-1), parentId));
  expect(await finished(admin, workspaceId)).toMatchObject({ status: "done", report: { pages: 1 } });
  expect(
    app.db
      .select()
      .from(pages)
      .all()
      .filter((p) => p.parentId === parentId && p.pageType === "notebook"),
  ).toHaveLength(2);
  expect(json(await admin.post("/api/import/surface", { workspaceId, parentId: direct.pageId, archive }), 409).error).toBe("page_type_leaf");
  json(await admin.put("/api/admin/settings", { pageTypes: { notebook: false } }));
  expect(json(await admin.post("/api/import/surface", { workspaceId, parentId, archive }), 409).error).toBe("page_type_disabled");
});

it("imports an older mixed export with localized attachment paths and no ordinary asset manifest", async () => {
  const source = await sourceWorkspace();
  const { app, admin, workspaceId } = await setup("Destination");
  const entries = await unzip(source.bytes);
  const manifest = JSON.parse(entries.get("nibloft-assets.json")!.toString());
  entries.delete("nibloft-assets.json");
  const asset = manifest.assets[0];
  const oldPath = "fichiers/" + asset.path.split("/")[1];
  entries.set(oldPath, entries.get(asset.path)!);
  entries.delete(asset.path);
  const stub = entries.get("Course.md")!.toString().replaceAll("nibloft-assets/", "fichiers/").replaceAll("Work%20%2350%25.md", "<Work #50%.md>");
  entries.set("Course.md", Buffer.from(stub));
  json(await upload(admin, workspaceId, await rezip(entries)));
  expect(await finished(admin, workspaceId)).toMatchObject({ status: "done", report: { pages: 2, databases: 1, rows: 2, files: 2 } });
  const image = app.db
    .select()
    .from(attachments)
    .all()
    .find((row) => row.mimeType === "image/png")!;
  expect((await admin.get("/api/attachments/" + image.id)).rawPayload).toEqual(picture);
});
