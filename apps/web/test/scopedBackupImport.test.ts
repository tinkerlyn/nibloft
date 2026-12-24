import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import type { DatabaseData, DatabaseProperty, FileBody, PageSummary, ProseMirrorNode } from "@nibloft/shared";
import { bytesToBase64, encodeStroke, type SurfaceManifest, type SurfaceMutation } from "@nibloft/surface";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { removeTestTempDir } from "../../../scripts/test-temp.mjs";
import { teamMembers, teams } from "../../server/src/db/schema";
import { fileStore } from "../../server/src/files";
import { surfaceIncarnation } from "../../server/src/surface-store";
import { ADMIN, Client, inviteUser, makeApp } from "../../server/test/helpers";
import { api } from "../src/lib/api";
import { pollImportFiles, uploadImportFiles } from "../src/lib/file-import";
import { parkPageEdit } from "../src/lib/offline";
import { readJournal } from "../src/lib/offline-journal";
import { SyncedSurfaceStore } from "../src/surface/sync/engine";
import { memoryStorage } from "../src/surface/sync/storage";
import { httpSurfaceTransport } from "../src/surface/sync/transport";
import { captureFiles, checked, connectBrowser, importTo, legacySplitFiles, send } from "./scopedBackupHarness";

type App = Awaited<ReturnType<typeof makeApp>>;
const apps: App[] = [];
const ink = bytesToBase64(encodeStroke({ ink: "pen", width: 3, color: "default", blend: "normal", t0: 0, points: [{ x: 2, y: 1, w: 3, dt: 0 }] }));
const original = new Uint8Array([0, 9, 255, 67, 13, 10, 0]);

beforeEach(() => {
  const values = new Map<string, string>();
  vi.stubGlobal("window", new EventTarget());
  vi.stubGlobal("navigator", { onLine: true });
  vi.stubGlobal("localStorage", {
    getItem: (key: string) => values.get(key) ?? null,
    setItem: (key: string, value: string) => values.set(key, value),
    removeItem: (key: string) => values.delete(key),
  });
  vi.stubGlobal("fetch", () => {
    throw new Error("Unexpected network request");
  });
});

afterEach(async () => {
  vi.unstubAllGlobals();
  for (const app of apps.splice(0)) {
    try {
      await app.close();
    } finally {
      app.db.$client.close();
      await removeTestTempDir(app.config.dataDir);
    }
  }
});

async function setup(name: string) {
  const app = await makeApp();
  apps.push(app);
  // Match server startup, which checks and initializes the destination file store.
  await fileStore(app.config.dataDir).check();
  const admin = new Client(app);
  const credentials = { email: `${name.toLowerCase()}@example.test`, password: ADMIN.password };
  checked(await admin.post("/api/setup", { ...credentials, name, locale: "en" }));
  checked(await admin.put("/api/admin/settings", { pageTypes: { notebook: true, whiteboard: true, file: true } }));
  const ownerId = await admin.id();
  const teamId = randomUUID();
  app.db
    .insert(teams)
    .values({ id: teamId, name: `${name} team` })
    .run();
  app.db.insert(teamMembers).values({ teamId, userId: ownerId, role: "owner" }).run();
  const { workspace } = checked<{ workspace: { id: string } }>(await admin.post(`/api/teams/${teamId}/workspaces`, { name: `${name} workspace` }));
  const { id: accountSpace } = checked<{ id: string }>(await admin.get("/api/account-space"));
  return { app, admin, credentials, ownerId, teamId, teamSpace: workspace.id, accountSpace };
}

const paragraph = (text: string): ProseMirrorNode => ({ type: "paragraph", content: [{ type: "text", text }] });
const pageLink = (pageId: string): ProseMirrorNode => ({ type: "pageLink", attrs: { pageId } });

async function writeDocument(client: Client, id: string, ...content: ProseMirrorNode[]) {
  checked(await client.put(`/api/pages/${id}/content`, { content: { type: "doc", content } }));
}

async function makeSurface(client: Client, workspaceId: string, parentId: string, title: string, pageType: "notebook" | "whiteboard") {
  const { page } = checked<{ page: PageSummary }>(await client.post("/api/pages", { workspaceId, parentId, pageType, title, linkInParent: false }));
  const manifest = checked<SurfaceManifest>(await client.get(`/api/pages/${page.id}/surface`));
  const scopeId = manifest.scopes[0]!.id;
  const itemId = randomUUID();
  const item: SurfaceMutation = { op: "create", item: { id: itemId, scopeId, type: "stroke", order: "a0", payload: { data: ink } } };
  const mutation = checked(
    await client.post(`/api/pages/${page.id}/surface/ops`, {
      operations: [{ ...manifest.epoch, opId: randomUUID(), baseSeq: manifest.seq, mutations: [item] }],
    }),
  );
  expect(mutation).toMatchObject({ results: [{ outcome: "applied" }] });
  return { pageId: page.id, scopeId, itemId };
}

async function uploadPdf(client: Client, workspaceId: string, parentId: string, title: string, file: File) {
  const body = new FormData();
  for (const [key, value] of Object.entries({ workspaceId, parentId, title, linkInParent: "false" })) body.append(key, value);
  body.append("file", file);
  return checked<{ page: PageSummary; body: FileBody }>(
    await send(client, "/api/file-pages", { method: "POST", headers: { "Idempotency-Key": randomUUID() }, body }),
    201,
  );
}

async function sourceCaptures(pdfBytes: Uint8Array<ArrayBuffer>) {
  const source = await setup("Source");
  const { admin, teamSpace, accountSpace, teamId, ownerId } = source;
  const personal = await admin.createPage(accountSpace, "Personal notes");
  const personalPdf = await uploadPdf(admin, accountSpace, personal, "Personal PDF", new File([pdfBytes], "personal.pdf", { type: "application/pdf" }));
  await writeDocument(admin, personal, paragraph("Read at home after recovery"), { type: "paragraph", content: [pageLink(personalPdf.page.id)] });
  const starterSpace = await admin.personalWorkspace();
  const outside = await admin.createPage(starterSpace, "Ordinary shared space sentinel");

  const root = await admin.createPage(teamSpace, "Team course");
  const notebook = await makeSurface(admin, teamSpace, root, "Team notes", "notebook");
  const whiteboard = await makeSurface(admin, teamSpace, root, "Team board", "whiteboard");
  const pdf = await uploadPdf(admin, teamSpace, root, "Team PDF", new File([pdfBytes], "team.pdf", { type: "application/pdf" }));
  const { database } = checked<{ database: DatabaseData }>(await admin.post("/api/databases", { workspaceId: teamSpace, parentId: root, title: "Lessons" }));
  checked(await admin.post(`/api/databases/${database.id}/properties`, { name: "Hours", type: "number" }));
  const { properties } = checked<{ properties: DatabaseProperty[] }>(await admin.get(`/api/databases/${database.id}/properties`));
  const hours = properties.find(({ name }) => name === "Hours")!;
  const { row } = checked<{ row: { id: string } }>(await admin.post(`/api/databases/${database.id}/rows`, { title: "Lab", values: { [hours.id]: 42 } }));
  const form = new FormData();
  form.append("file", new File([original], "course.bin", { type: "application/octet-stream" }));
  const { attachment } = checked<{ attachment: { id: string; url: string } }>(
    await send(admin, `/api/pages/${root}/attachments`, { method: "POST", body: form }),
  );
  await writeDocument(
    admin,
    root,
    paragraph("Team course body"),
    { type: "paragraph", content: [notebook.pageId, whiteboard.pageId, pdf.page.id, personal, outside].map(pageLink) },
    { type: "fileAttachment", attrs: { url: attachment.url, name: "course.bin" } },
  );
  const [team] = await captureFiles(source.app, { kind: "team", id: teamId }, [teamSpace]);
  const [account, starter] = await captureFiles(source.app, { kind: "account", id: ownerId }, [accountSpace, starterSpace]);
  return {
    ...source,
    team: team!,
    account: account!,
    starter: starter!,
    root,
    personal,
    ids: [
      root,
      personal,
      outside,
      database.id,
      row.id,
      hours.id,
      attachment.id,
      pdf.page.id,
      pdf.body.attachmentId,
      personalPdf.page.id,
      personalPdf.body.attachmentId,
      notebook.pageId,
      notebook.scopeId,
      notebook.itemId,
      whiteboard.pageId,
      whiteboard.itemId,
    ],
  };
}

async function readDrawing(accountId: string, page: PageSummary, type: "notebook" | "whiteboard") {
  const store = new SyncedSurfaceStore({ pageId: page.id, type, accountId, transport: httpSurfaceTransport(page.id), storage: memoryStorage() });
  try {
    await store.start();
    expect(store.isReady()).toBe(true);
    const scopes = store.getScopes();
    expect(scopes).toMatchObject([{ kind: type === "notebook" ? "sheet" : "board" }]);
    const scope = scopes[0]!;
    store.loadScope(scope.id);
    await expect.poll(() => store.isScopeLoaded(scope.id)).toBe(true);
    const items = store.getItems(scope.id);
    expect(items).toMatchObject([{ scopeId: scope.id, type: "stroke", payload: { data: ink } }]);
    return [scope.id, items[0]!.id];
  } finally {
    store.stop();
  }
}

async function readAttachment(id: string) {
  const response = await fetch(`/api/attachments/${id}`);
  expect(response.status).toBe(200);
  return new Uint8Array(await response.arrayBuffer());
}

async function readPdf(pageId: string, filename: string, bytes: Uint8Array<ArrayBuffer>) {
  const body = await api<FileBody>(`/pages/${pageId}/body`);
  expect(body).toMatchObject({ pageType: "file", filename, size: bytes.length, sha256: createHash("sha256").update(bytes).digest("hex") });
  expect(await readAttachment(body.attachmentId)).toEqual(bytes);
  return body.attachmentId;
}

async function listPages(workspaceId: string) {
  return (await api<{ pages: PageSummary[] }>(`/workspaces/${workspaceId}/pages`)).pages;
}

it("reopens team and personal scoped ZIPs through the web picker without mixing content, import jobs or offline edits", async () => {
  const pdf = new Uint8Array(await readFile(new URL("../../server/test/fixtures/rent.pdf", import.meta.url)));
  const source = await sourceCaptures(pdf);
  expect([...source.team.keys()]).toEqual(["surface"]);
  expect([...source.account.keys()]).toEqual(["mixed"]);
  const personalZip = source.account.get("mixed")!;

  parkPageEdit(source.ownerId, `/pages/${source.root}`, { title: "Unsynced team title" });
  parkPageEdit(source.ownerId, `/pages/${source.personal}`, { title: "Unsynced personal title" });
  const queued = structuredClone(readJournal(source.ownerId));
  expect(queued.changes).toHaveLength(2);

  const dest = await setup("Recovery");
  const { app, admin, ownerId, teamId, teamSpace, accountSpace } = dest;
  const incarnation = surfaceIncarnation(app.db);
  const starterSpace = await admin.personalWorkspace();
  connectBrowser(admin);
  const earlier = await importTo(starterSpace, new File(["An earlier import."], "Unrelated.txt"));
  const teamZip = source.team.get("surface")!;
  const teamJob = await importTo(teamSpace, teamZip);
  expect(teamJob.report).toMatchObject({ databases: 1, rows: 1, files: 2 });
  expect(await pollImportFiles(accountSpace)).toEqual({ job: null });

  await api("/auth/logout", { method: "POST" });
  await expect(pollImportFiles(teamSpace)).rejects.toMatchObject({ status: 401 });
  await expect(uploadImportFiles({ workspaceId: accountSpace }, [personalZip], () => {})).rejects.toMatchObject({ status: 401 });
  await api("/auth/login", { method: "POST", body: dest.credentials });
  expect(await pollImportFiles(teamSpace)).toEqual({ job: teamJob });
  expect(await pollImportFiles(accountSpace)).toEqual({ job: null });

  const personalJob = await importTo(accountSpace, personalZip);
  expect(personalJob.report).toMatchObject({ pages: 2, files: 1, links: 1 });
  expect(personalJob.id).not.toBe(teamJob.id);
  expect(await pollImportFiles(accountSpace)).toEqual({ job: personalJob });
  expect(await pollImportFiles(teamSpace)).toEqual({ job: teamJob });
  expect(await pollImportFiles(starterSpace)).toEqual({ job: earlier });
  // The account's other space has a ZIP of its own.
  expect((await listPages(accountSpace)).map(({ title }) => title)).not.toContain("Ordinary shared space sentinel");
  await importTo(starterSpace, [...source.starter.values()][0]!);
  expect((await listPages(starterSpace)).map(({ title }) => title)).toContain("Ordinary shared space sentinel");

  const teamPages = await listPages(teamSpace);
  expect(teamPages.map(({ title }) => title).sort()).toEqual(["Lessons", "Team PDF", "Team board", "Team course", "Team notes"]);
  const page = (title: string) => teamPages.find((item) => item.title === title)!;
  const root = page("Team course");
  const notebook = page("Team notes");
  const board = page("Team board");
  const handout = page("Team PDF");
  const table = page("Lessons");
  for (const child of [notebook, board, handout, table]) expect(child.parentId).toBe(root.id);

  const { database } = await api<{ database: DatabaseData }>(`/databases/${table.id}`);
  const hours = database.properties.find(({ name }) => name === "Hours")!;
  expect(hours.type).toBe("number");
  expect(database.rows).toMatchObject([{ title: "Lab", values: { [hours.id]: 42 } }]);
  const { content, markdown: teamText } = await api<{ content: ProseMirrorNode; markdown: string }>(`/pages/${root.id}/content`);
  expect(teamText).toContain("Team course body");
  const links = content.content?.flatMap((node) => node.content ?? []).filter(({ type }) => type === "pageLink");
  expect(links?.map(({ attrs }) => attrs?.pageId)).toEqual([notebook.id, board.id, handout.id]);
  const attachmentUrl = content.content?.find(({ type }) => type === "fileAttachment")?.attrs?.url as string | undefined;
  expect(attachmentUrl).toMatch(/^\/api\/attachments\//);
  const attachmentId = attachmentUrl!.split("/").at(-1)!;
  expect(await readAttachment(attachmentId)).toEqual(original);

  const accountPages = await listPages(accountSpace);
  const personal = accountPages.find(({ title }) => title === "Personal notes")!;
  const personalPdf = accountPages.find(({ title }) => title === "Personal PDF")!;
  expect(accountPages).toHaveLength(2);
  expect(personalPdf).toMatchObject({ pageType: "file", parentId: personal.id });
  const personalBody = await api<{ content: ProseMirrorNode; markdown: string }>(`/pages/${personal.id}/content`);
  expect(personalBody.markdown).toContain("Read at home after recovery");
  expect(personalBody.content.content?.flatMap((node) => node.content ?? []).filter(({ type }) => type === "pageLink")).toEqual([
    expect.objectContaining({ attrs: expect.objectContaining({ pageId: personalPdf.id }) }),
  ]);
  const personalAttachment = await readPdf(personalPdf.id, "personal.pdf", pdf);
  const reopenedIds = [
    ...teamPages.map(({ id }) => id),
    ...accountPages.map(({ id }) => id),
    database.rows[0]!.id,
    hours.id,
    attachmentId,
    await readPdf(handout.id, "team.pdf", pdf),
    personalAttachment,
    ...(await readDrawing(ownerId, notebook, "notebook")),
    ...(await readDrawing(ownerId, board, "whiteboard")),
  ];
  expect(reopenedIds.filter((id) => source.ids.includes(id))).toEqual([]);
  expect(surfaceIncarnation(app.db)).toBe(incarnation);
  expect(readJournal(source.ownerId)).toEqual(queued);
  expect(readJournal(ownerId).changes).toEqual([]);

  const viewer = await inviteUser(app, admin, { name: "Reader", email: "reader@example.test", password: ADMIN.password });
  const viewerId = await viewer.id();
  app.db.insert(teamMembers).values({ teamId, userId: viewerId, role: "member" }).run();
  checked(await admin.put(`/api/workspaces/${teamSpace}/members`, { userId: viewerId, role: "viewer" }));
  connectBrowser(viewer);
  expect(await api(`/pages/${root.id}/content`)).toMatchObject({ markdown: expect.stringContaining("Team course body") });
  expect(await pollImportFiles(teamSpace)).toEqual({ job: null });
  await expect(uploadImportFiles({ workspaceId: teamSpace }, [teamZip], () => {})).rejects.toMatchObject({ status: 404, code: "not_found" });
  await expect(uploadImportFiles({ workspaceId: accountSpace }, [personalZip], () => {})).rejects.toMatchObject({ status: 404 });
  expect(await pollImportFiles(teamSpace)).toEqual({ job: null });
  await expect(api(`/pages/${personal.id}/content`)).rejects.toMatchObject({ status: 404 });
  expect((await fetch(`/api/attachments/${personalAttachment}`)).status).toBe(404);
  connectBrowser(admin);
  expect(await listPages(teamSpace)).toEqual(teamPages);
  expect(await listPages(accountSpace)).toEqual(accountPages);
}, 20_000);

it("still imports the separate Markdown and File ZIPs from older scoped backups", async () => {
  const pdf = new Uint8Array(await readFile(new URL("../../server/test/fixtures/rent.pdf", import.meta.url)));
  const { admin, accountSpace } = await setup("Legacy");
  const { markdown, file } = await legacySplitFiles(pdf);
  connectBrowser(admin);

  const markdownJob = await importTo(accountSpace, markdown);
  const fileJob = await importTo(accountSpace, file);
  expect(fileJob.id).not.toBe(markdownJob.id);
  expect(await pollImportFiles(accountSpace)).toEqual({ job: fileJob });

  const pages = await listPages(accountSpace);
  expect(pages.map(({ title }) => title).sort()).toEqual(["Legacy PDF", "Legacy notes"]);
  const notes = pages.find(({ title }) => title === "Legacy notes")!;
  const reading = pages.find(({ title }) => title === "Legacy PDF")!;
  expect(await api(`/pages/${notes.id}/content`)).toMatchObject({ markdown: expect.stringContaining("Original legacy notes") });
  expect(reading).toMatchObject({ pageType: "file", parentId: null });
  await readPdf(reading.id, "legacy.pdf", pdf);
});
