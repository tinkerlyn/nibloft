import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { join } from "node:path";
import { t, SURFACE_IMPORT_SUFFIX, type DatabaseData, type FileImportJob, type PageSummary, type ProseMirrorNode } from "@nibloft/shared";
import { bytesToBase64, encodeStroke, type SurfaceManifest, type SurfaceMutation } from "@nibloft/surface";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { removeTestTempDir } from "../../../scripts/test-temp.mjs";
import { attachments } from "../../server/src/db/schema";
import { createFilePage } from "../../server/src/file-pages";
import { fileStore } from "../../server/src/files";
import { patchPolicy } from "../../server/src/policy";
import { stageSurfaceArchive } from "../../server/src/surface-export";
import { ADMIN, Client, makeApp } from "../../server/test/helpers";
import { api } from "../src/lib/api";
import { pollImportFiles, uploadImportFiles } from "../src/lib/file-import";
import { beginAuthorization, endAuthorization, suspendAuthorization } from "../src/lib/offline-authorization";
import { SyncedSurfaceStore } from "../src/surface/sync/engine";
import { memoryStorage } from "../src/surface/sync/storage";
import { httpSurfaceTransport } from "../src/surface/sync/transport";

// Longer limits: this file is known to stop at the usual ones when several test suites run on the machine at once.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

const png = Buffer.from("iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+jRZEAAAAASUVORK5CYII=", "base64");
const pdf = Buffer.from("%PDF-1.4\n%%EOF\n");
const ink = bytesToBase64(encodeStroke({ ink: "pen", width: 3, color: "default", blend: "normal", t0: 0, points: [{ x: 2, y: 1, w: 3, dt: 0 }] }));
const apps: Awaited<ReturnType<typeof makeApp>>[] = [];
const readers: SyncedSurfaceStore[] = [];

beforeEach(() => {
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("navigator", { onLine: true });
});

afterEach(async () => {
  endAuthorization();
  readers.splice(0).forEach((reader) => reader.stop());
  vi.unstubAllGlobals();
  for (const app of apps.splice(0)) {
    await app.close();
    app.db.$client.close();
    await removeTestTempDir(app.config.dataDir);
  }
});

type ServerResponse = Awaited<ReturnType<Client["request"]>>;

function json(res: ServerResponse, status = 200) {
  expect(res.statusCode, res.body).toBe(status);
  return res.json();
}

async function setup(name: string, pageTypes = { notebook: true, whiteboard: true, file: true }) {
  const app = await makeApp();
  apps.push(app);
  const admin = new Client(app);
  json(await admin.post("/api/setup", { ...ADMIN, name, email: `${name.toLowerCase()}@example.test`, locale: "en" }));
  json(await admin.put("/api/admin/settings", { pageTypes }));
  return { app, admin, workspaceId: await admin.personalWorkspace() };
}

async function inject(client: Client, request: Request) {
  return client.request(
    request.method,
    new URL(request.url).pathname + new URL(request.url).search,
    request.body ? Buffer.from(await request.arrayBuffer()) : undefined,
    Object.fromEntries(request.headers),
  );
}

/** Supply browser networking with Fastify injection. FormData, the import client, API and Surface readers are real. */
function connect(client: Client) {
  const request = (url: string, init?: RequestInit) => new Request(new URL(url, "http://localhost:3000"), init);
  const send = vi.fn((url: string, init?: RequestInit) => inject(client, request(url, init)));
  class InjectedXHR {
    upload = {};
    status = 0;
    response: unknown;
    responseType = "";
    withCredentials = false;
    onload?: () => void;
    onloadend?: () => void;
    onerror?: () => void;
    private method = "";
    private path = "";
    private headers: ServerResponse["headers"] = {};

    open(method: string, path: string) {
      this.method = method;
      this.path = path;
    }
    getResponseHeader(name: string) {
      return (this.headers[name] as string | undefined) ?? null;
    }
    send(body: FormData) {
      void send(this.path, { method: this.method, body })
        .then((res) => {
          this.status = res.statusCode;
          this.headers = res.headers;
          this.response = res.json();
          this.onload?.();
        })
        .catch(() => this.onerror?.())
        .finally(() => this.onloadend?.());
    }
  }

  vi.stubGlobal("XMLHttpRequest", InjectedXHR);
  vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => {
    const res = await send(url, init);
    const headers = new Headers();
    for (const [name, value] of Object.entries(res.headers)) if (value !== undefined) headers.set(name, String(value));
    return new Response(res.statusCode === 304 ? null : new Uint8Array(res.rawPayload), { status: res.statusCode, headers });
  });
  return send;
}

async function finished(workspaceId: string, id: string) {
  let job: FileImportJob | undefined;
  await expect
    .poll(async () => {
      job = (await pollImportFiles(workspaceId)).job ?? undefined;
      return job?.id === id && job.status !== "running";
    })
    .toBe(true);
  return job!;
}

async function mutate(client: Client, manifest: SurfaceManifest, mutations: SurfaceMutation[]) {
  const result = json(
    await client.post(`/api/pages/${manifest.pageId}/surface/ops`, {
      operations: [{ ...manifest.epoch, opId: randomUUID(), baseSeq: manifest.seq, mutations }],
    }),
  );
  expect(result.results).toMatchObject([{ outcome: "applied" }]);
}

async function sourceExport() {
  const { app, admin, workspaceId } = await setup("Source");
  const document = await admin.createPage(workspaceId, "Course");
  const notebook = json(await admin.post("/api/pages", { workspaceId, parentId: document, pageType: "notebook", title: "Notes", linkInParent: false })).page
    .id as string;
  const manifest: SurfaceManifest = json(await admin.get(`/api/pages/${notebook}/surface`));
  const firstSheet = manifest.scopes[0]!.id;
  await mutate(admin, manifest, [
    { op: "addScope", scope: { id: randomUUID(), kind: "sheet", order: "a1", height: 1414.25, paper: { kind: "grid", spacing: 20 } } },
    { op: "create", item: { id: randomUUID(), scopeId: firstSheet, type: "stroke", order: "a0", payload: { data: ink, transform: [1, 0, 0, 1, 12, 4] } } },
  ]);
  const database = json(await admin.post("/api/databases", { workspaceId, parentId: document, title: "Lessons" })).database.id;
  const whiteboard = json(await admin.post(`/api/databases/${database}/rows`, { title: "Board", pageType: "whiteboard" })).row.id as string;
  await mutate(admin, json(await admin.get(`/api/pages/${whiteboard}/surface`)), [
    {
      op: "create",
      item: { id: randomUUID(), scopeId: whiteboard, type: "sticky", order: "a0", payload: { rect: [1, 2, 64, 64], text: "On the board", color: "yellow" } },
    },
  ]);

  const original = {
    id: randomUUID(),
    filename: "Original.pdf",
    mimeType: "application/pdf" as const,
    size: pdf.length,
    sha256: createHash("sha256").update(pdf).digest("hex"),
  };
  await fileStore(app.config.dataDir).putBuffer(original.id, pdf, original.mimeType);
  const filePage = await createFilePage(app.db, app.config.dataDir, {
    workspaceId,
    parentId: database,
    kind: "row",
    id: randomUUID(),
    title: "Handout",
    attachment: original,
    userId: await admin.id(),
  });
  const image = new FormData();
  image.append("file", new File([png], "Picture.png", { type: "image/png" }));
  const { attachment } = json(await inject(admin, new Request(`http://localhost:3000/api/pages/${document}/attachments`, { method: "POST", body: image })));
  json(
    await admin.put(`/api/pages/${document}/content`, {
      content: {
        type: "doc",
        content: [
          { type: "paragraph", content: [notebook, whiteboard, filePage.id].map((id) => ({ type: "pageLink", attrs: { pageId: id, title: "Source link" } })) },
          { type: "image", attrs: { src: attachment.url, alt: "Illustration" } },
        ],
      },
    }),
  );
  const archive = await admin.get(`/api/workspaces/${workspaceId}/export`);
  expect(archive.statusCode, archive.headers["content-type"]).toBe(200);
  const member = join(app.config.dataDir, `Notes${SURFACE_IMPORT_SUFFIX}`);
  stageSurfaceArchive(app.db, await admin.id(), notebook, member);
  return {
    ids: [document, notebook, whiteboard, filePage.id, firstSheet, attachment.id, original.id],
    zip: new File([new Uint8Array(archive.rawPayload)], "Workspace.zip", { type: "application/zip" }),
    surface: new File([new Uint8Array(await readFile(member))], `Notes${SURFACE_IMPORT_SUFFIX}`, { type: "application/json" }),
  };
}

async function readSurface(client: Client, page: Pick<PageSummary, "id" | "pageType">) {
  const reader = new SyncedSurfaceStore({
    pageId: page.id,
    type: page.pageType === "whiteboard" ? "whiteboard" : "notebook",
    accountId: await client.id(),
    transport: httpSurfaceTransport(page.id),
    storage: memoryStorage(),
  });
  readers.push(reader);
  await reader.start();
  expect(reader.isReady()).toBe(true);
  const scopes = reader.getScopes();
  for (const scope of scopes) reader.loadScope(scope.id);
  await expect.poll(() => scopes.every((scope) => reader.isScopeLoaded(scope.id))).toBe(true);
  return reader;
}

it("imports an exported workspace ZIP into a fresh server through the web upload and reads both drawings", async () => {
  const source = await sourceExport();
  const { app, admin, workspaceId } = await setup("Destination");
  connect(admin);
  const { job } = await uploadImportFiles({ workspaceId }, [source.zip], () => {});
  expect(await finished(workspaceId, job.id)).toMatchObject({
    status: "done",
    report: { pages: 2, databases: 1, rows: 2, files: 2, links: 3 },
  });

  const { pages } = await api<{ pages: PageSummary[] }>(`/workspaces/${workspaceId}/pages`);
  const document = pages.find((page) => page.title === "Course")!;
  const notebook = pages.find((page) => page.pageType === "notebook")!;
  const database = pages.find((page) => page.kind === "database")!;
  const {
    database: { rows },
  } = await api<{ database: DatabaseData }>(`/databases/${database.id}`);
  const board = rows.find((row) => row.pageType === "whiteboard")!;
  const file = rows.find((row) => row.pageType === "file")!;
  expect(notebook.parentId).toBe(document.id);
  expect(database.parentId).toBe(document.id);
  expect([...pages, ...rows].every(({ id }) => !source.ids.includes(id))).toBe(true);

  const notes = await readSurface(admin, notebook);
  expect(notes.getScopes()).toMatchObject([{ itemCount: 1 }, { order: "a1", height: 1414.25, paper: { kind: "grid", spacing: 20 } }]);
  expect(source.ids).not.toContain(notes.getScopes()[0]!.id);
  expect(notes.getItems(notes.getScopes()[0]!.id)).toMatchObject([{ type: "stroke", payload: { data: ink, transform: [1, 0, 0, 1, 12, 4] } }]);
  const drawing = await readSurface(admin, board);
  expect(drawing.getScopes()).toMatchObject([{ id: board.id, kind: "board" }]);
  expect(drawing.getItems(board.id)).toMatchObject([{ type: "sticky", payload: { text: "On the board" } }]);

  const stored = app.db.select().from(attachments).all();
  const image = stored.find((item) => item.pageId === document.id)!;
  const original = stored.find((item) => item.pageId === file.id)!;
  const { content } = await api<{ content: ProseMirrorNode }>(`/pages/${document.id}/content`);
  const pageLinks = content.content?.flatMap((node) => node.content ?? []).filter((node) => node.type === "pageLink");
  expect(pageLinks?.map((node) => node.attrs?.pageId)).toEqual([notebook.id, board.id, file.id]);
  expect(content.content).toContainEqual(expect.objectContaining({ type: "image", attrs: expect.objectContaining({ src: `/api/attachments/${image.id}` }) }));
  expect(image.filename).toBe("Picture.png");
  expect(original.filename).toBe("Original.pdf");
  expect(Buffer.from(await (await fetch(`/api/attachments/${image.id}`)).arrayBuffer())).toEqual(png);
  expect(Buffer.from(await (await fetch(`/api/attachments/${original.id}`)).arrayBuffer())).toEqual(pdf);
});

it("imports standalone surfaces and refuses unsupported formats, disabled types and storage limits without partial publication", async () => {
  const source = await sourceExport();
  const { app, admin, workspaceId } = await setup("Destination", { notebook: true, whiteboard: false, file: true });
  const requests = connect(admin);
  const dest = { workspaceId };
  await expect(uploadImportFiles(dest, [new File(["{}"], "team.json")], () => {})).rejects.toMatchObject({ message: t("fileImport.error.json") });
  expect(requests).not.toHaveBeenCalled();

  const archive = JSON.parse(await source.surface.text());
  const wrongVersion = new File([JSON.stringify({ ...archive, version: 99 })], source.surface.name);
  const wrongItem = new File([JSON.stringify({ ...archive, items: [{ ...archive.items[0], type: "asset" }] })], source.surface.name);
  const malformed = new File(["{"], source.surface.name);
  for (const [file, errorCode] of [
    [wrongVersion, "unsupported_surface_version"],
    [wrongItem, "unsupported_item_type"],
    [malformed, "invalid_input"],
    [source.zip, "page_type_disabled"],
  ] as const) {
    const { job } = await uploadImportFiles(dest, [file], () => {});
    expect(await finished(workspaceId, job.id)).toMatchObject({ status: "failed", errorCode, report: { pages: 0, rows: 0, files: 0 } });
  }
  json(await admin.put("/api/admin/settings", { pageTypes: { notebook: true, whiteboard: true, file: true } }));
  const scope = { kind: "instance" } as const;
  const limited = patchPolicy(app.db, scope, 0, { limits: { storageBytes: 1 } });
  const { job: full } = await uploadImportFiles(dest, [source.zip], () => {});
  expect(await finished(workspaceId, full.id)).toMatchObject({ status: "failed", errorCode: "storage_limit", report: { pages: 0, rows: 0, files: 0 } });
  expect(await api(`/workspaces/${workspaceId}/pages`)).toEqual({ pages: [] });
  expect(app.db.select().from(attachments).all()).toEqual([]);
  for await (const object of fileStore(app.config.dataDir).list()) expect(object).toBeUndefined();
  patchPolicy(app.db, scope, limited.revision, { limits: { storageBytes: null } });

  const parentId = await admin.createPage(workspaceId, "Target");
  const { job } = await uploadImportFiles({ workspaceId, parentId }, [source.surface], () => {});
  expect(await finished(workspaceId, job.id)).toMatchObject({ status: "done", report: { pages: 1 } });
  const { pages } = await api<{ pages: PageSummary[] }>(`/workspaces/${workspaceId}/pages`);
  const notebook = pages.find((page) => page.pageType === "notebook")!;
  expect(notebook.parentId).toBe(parentId);
  const notes = await readSurface(admin, notebook);
  expect(notes.getScopes()).toHaveLength(2);
  expect(notes.getItems(notes.getScopes()[0]!.id)).toMatchObject([{ payload: { data: ink } }]);
});

it("does not send selected files while account draft access is locked", async () => {
  const { admin, workspaceId } = await setup("Destination");
  const requests = connect(admin);
  beginAuthorization(await admin.id(), false, true);
  suspendAuthorization(true);
  const file = new File(["{}"], `Notes${SURFACE_IMPORT_SUFFIX}`);
  await expect(uploadImportFiles({ workspaceId }, [file], () => {})).rejects.toMatchObject({ code: "offline_access_locked" });
  expect(requests).not.toHaveBeenCalled();
});

it("reports a missing import route clearly", async () => {
  vi.stubGlobal("fetch", async () => Response.json({ error: "not_found", message: "Not found." }, { status: 404 }));
  await expect(pollImportFiles("space")).rejects.toMatchObject({ code: "import_unavailable", message: t("fileImport.error.unavailable") });
});
