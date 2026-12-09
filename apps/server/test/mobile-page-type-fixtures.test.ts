import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { readFile, rm, writeFile } from "node:fs/promises";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import {
  annotationBatchInput,
  annotationIdSchema,
  annotationInput,
  annotationPatchInput,
  createPageInput,
  createRowInput,
  filePageInput,
  idempotencyKeySchema,
  PAGE_KINDS,
  PAGE_ROLES,
  pageTypeDeclarationSchema,
  PROPERTIES_VIEWS,
} from "@nibloft/shared";
import {
  base64ToBytes,
  bytesToBase64,
  decodeStroke,
  encodeStroke,
  isCanonicalId,
  isOrderKey,
  KNOWN_ITEM_TYPES,
  SURFACE_LIMITS,
  validateOperation,
  validatePaper,
  validatePayload,
  type SurfaceOperation,
} from "@nibloft/surface";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { z } from "zod";
import { purgeAnnotationTombstones, TOMBSTONE_DAYS } from "../src/annotations.js";
import { pages } from "../src/db/schema.js";
import { createFilePage } from "../src/file-pages.js";
import { fileStore } from "../src/files.js";
import { nextPosition } from "../src/pages.js";
import { purgeSurfaces } from "../src/surface-maintenance.js";
import { RETENTION_MS } from "../src/surface-store.js";
import { ADMIN, Client, inviteUser, makeApp } from "./helpers.js";

const fixtures = new URL("../../mobile/test/fixtures/page-types/", import.meta.url);
const pdf = await readFile(new URL("fixtures/rent.pdf", import.meta.url));
const mimeType = "application/pdf" as const;
const sha256 = createHash("sha256").update(pdf).digest("hex");
const incarnation = "1234567890abcdef".repeat(2);
const otherIncarnation = "0".repeat(32);
const fixedTime = "2026-01-02T03:04:05.000Z";
const id = (n: number) => "f0000000-0000-4000-8000-" + n.toString(16).padStart(12, "0");
const pagePath = (pageId: string) => "/api/pages/" + pageId;
const surfacePath = (pageId: string) => pagePath(pageId) + "/surface";
const randomId = /\b[\da-f]{8}-[\da-f]{4}-4[\da-f]{3}-[89ab][\da-f]{3}-[\da-f]{12}\b/g;
const timestampFields = new Set(["createdAt", "updatedAt", "deletedAt"]);
const utcTimestamp = z.iso.datetime();

// The packages export runtime validators for inputs, ink, and protocol values. Their response envelopes are TS
// interfaces, so these small runtime readers compose the shipped validators and check the response discriminators.
const uuid = z.string().refine(isCanonicalId);
const sequence = z.number().int().nonnegative();
const revision = sequence.positive();
const instanceId = z.string().regex(/^[0-9a-f]{32}$/);
const epochSchema = z.object({ incarnation: instanceId, generation: revision });
const path = z.string().startsWith("/api/");
const order = z.string().refine(isOrderKey);
const summary = z.object({
  id: uuid,
  workspaceId: uuid,
  parentId: uuid.nullable(),
  kind: z.enum(PAGE_KINDS),
  pageType: z.string().nullable(),
  title: z.string(),
  icon: z.string().nullable(),
  position: z.number(),
});
const frameSchema = z.object({
  page: summary.extend({
    role: z.enum(PAGE_ROLES),
    breadcrumb: z.array(summary.pick({ id: true, kind: true, title: true, icon: true })),
    propertiesView: z.enum(PROPERTIES_VIEWS),
    locked: z.boolean(),
    createdAt: z.iso.datetime(),
    updatedAt: z.iso.datetime(),
  }),
});
const rowSchema = z.object({
  row: summary.pick({ id: true, title: true, pageType: true }).extend({ values: z.record(z.string(), z.unknown()) }),
});
const singleRowSchema = rowSchema.extend({ role: z.enum(PAGE_ROLES), properties: z.array(z.object({ id: uuid, type: z.string() })) });
const actions = z.discriminatedUnion("edit", [
  z.object({ edit: z.literal(true) }),
  z.object({ edit: z.literal(false), reason: z.enum(["role", "locked", "read_only_token"]) }),
]);
const documentBody = z.object({ pageType: z.literal("document"), schemaVersion: z.literal(1), content: path });
const fileBody = z.object({
  pageType: z.literal("file"),
  schemaVersion: z.literal(1),
  revision: z.literal(1),
  attachmentId: uuid,
  filename: z.string(),
  mimeType: z.literal(mimeType),
  size: sequence,
  sha256: z.string().regex(/^[0-9a-f]{64}$/),
  pageCount: revision.optional(),
  actions: z.array(z.enum(["download", "annotate"])),
});
const surfaceBody = z.object({
  pageType: z.enum(["notebook", "whiteboard"]),
  schemaVersion: revision,
  epoch: epochSchema,
  seq: sequence,
  surface: z.object({ manifest: path, items: path, ops: path, scopeCount: sequence, itemCount: sequence, boardScopeId: uuid.nullable() }),
  actions: actions.and(z.object({ read: z.literal(true) })),
});
const fallbackBody = z.object({ pageType: z.string().nullable(), schemaVersion: z.literal(1), unsupported: z.literal(true) });
const bodySchema = z.union([documentBody, fileBody, surfaceBody, fallbackBody]);
const capabilitiesSchema = z.object({
  pageTypes: z.object({ supported: z.array(pageTypeDeclarationSchema), creatable: z.array(pageTypeDeclarationSchema) }),
  surfaceSync: z.object({ schemaVersion: z.literal(1), incarnation: instanceId }),
});
const manifestSchema = z.object({
  pageId: uuid,
  pageType: surfaceBody.shape.pageType,
  schemaVersion: z.literal(1),
  epoch: epochSchema,
  seq: sequence,
  lowWater: sequence,
  actions,
  itemTypes: z.array(z.enum(KNOWN_ITEM_TYPES)),
  limits: z.record(z.string(), revision),
  scopes: z.array(
    z.object({
      id: uuid,
      kind: z.string(),
      order,
      height: z.number().nullable(),
      paper: z.unknown().refine((paper) => paper === null || validatePaper(paper).ok),
      rev: revision,
      seq: sequence,
      itemSeq: sequence,
      itemCount: sequence,
    }),
  ),
});
const itemSchema = z
  .object({
    id: uuid,
    scopeId: uuid,
    type: z.enum(KNOWN_ITEM_TYPES),
    rev: revision,
    order,
    payload: z.unknown(),
    bounds: z.tuple([z.number(), z.number(), z.number(), z.number()]),
  })
  .superRefine(({ type, payload }, ctx) => {
    const validated = validatePayload(type, payload);
    if (!validated.ok) return ctx.addIssue({ code: "custom", message: validated.message });
    if (type === "stroke") {
      const bytes = base64ToBytes((validated.value as { data: string }).data);
      if (!bytes || !decodeStroke(bytes).ok) ctx.addIssue({ code: "custom", message: "Invalid packed ink" });
    }
  });
const continuation = z.string().regex(/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/);
const itemsSchema = z
  .object({
    scopeId: uuid,
    epoch: epochSchema,
    mode: z.enum(["full", "delta"]),
    items: z.array(itemSchema),
    deleted: z.array(z.object({ id: uuid, rev: revision })),
  })
  .and(z.union([z.object({ next: continuation, cursor: z.null() }), z.object({ next: z.null(), cursor: sequence })]));
const errorSchema = z.object({ error: z.string(), message: z.string() });
const resetSchema = errorSchema.extend({
  error: z.literal("resync_required"),
  reason: z.enum(["cursor_expired", "cursor_ahead", "epoch_changed", "continuation_expired"]),
  epoch: epochSchema,
  lowWater: sequence,
  seq: sequence,
});
const target = z.object({ id: uuid, rev: revision, deleted: z.literal(true).optional() });
const opsResponse = z.object({
  results: z.array(
    z.discriminatedUnion("outcome", [
      z.object({ outcome: z.literal("applied"), status: z.literal(200), opId: uuid, replayed: z.boolean(), items: z.array(target), scopes: z.array(target) }),
      errorSchema.extend({ outcome: z.literal("conflict"), status: z.literal(409), opId: uuid, conflicts: z.array(z.unknown()) }),
      errorSchema.extend({ outcome: z.literal("rejected"), status: z.union([z.literal(400), z.literal(404), z.literal(409), z.literal(413)]), opId: uuid }),
      z.object({ outcome: z.literal("skipped"), status: z.literal(424), opId: uuid }),
    ]),
  ),
});
const annotationSchema = z
  .object({
    id: annotationIdSchema,
    attachmentId: uuid,
    rev: revision,
    deletedAt: z.iso.datetime().nullable(),
  })
  .and(annotationInput);
const annotationGet = z.object({ annotations: z.array(annotationSchema), deleted: z.array(annotationIdSchema), cursor: z.string(), full: z.boolean() });
const annotationBatch = z.object({
  results: z.array(z.object({ id: annotationIdSchema, status: z.number().int(), annotation: annotationSchema.optional(), error: z.string().optional() })),
  cursor: z.string(),
});
const fileInfoSchema = z.object({
  file: z.object({ id: uuid, filename: z.string(), size: sequence, sha256: fileBody.shape.sha256.nullable(), pageCount: revision.nullable(), url: path }),
  page: summary.pick({ id: true, kind: true, title: true, icon: true, pageType: true }),
  permissions: z.object({ role: z.enum(PAGE_ROLES), canAnnotate: z.boolean(), canEditAll: z.boolean() }),
});

function read<S extends z.ZodType>(response: LightMyRequestResponse, schema: S, status = 200): z.infer<S> {
  expect(response.statusCode, response.body).toBe(status);
  const body: unknown = response.json();
  schema.parse(body);
  // Preserve the wire object, including extra keys.
  return body as z.infer<S>;
}

function problem(response: LightMyRequestResponse, status: number, error: string) {
  const body = read(response, errorSchema, status);
  expect(body.error).toBe(error);
  return { status, body };
}

function snapshotWriter() {
  const aliases = new Map<string, string>();
  return async (name: string, value: unknown) => {
    const captured =
      JSON.stringify(
        value,
        (key, field: unknown) => {
          if (key === "next" && typeof field === "string") return "fixture-continuation." + "a".repeat(43);
          // SQLite timestamp defaults use its own clock, independent of Vitest's fixed JS Date.
          if (timestampFields.has(key) && utcTimestamp.safeParse(field).success) return fixedTime;
          return field;
        },
        2,
      ).replace(randomId, (original) => {
        if (original.startsWith("f0000000-")) return original; // Fixed scenario IDs.
        if (!aliases.has(original)) aliases.set(original, "b0000000-0000-4000-8000-" + String(aliases.size + 1).padStart(12, "0"));
        return aliases.get(original)!;
      }) + "\n";
    const file = new URL(name + ".json", fixtures);
    if (process.env.NIBLOFT_UPDATE_MOBILE_FIXTURES === "1") await writeFile(file, captured);
    else expect(JSON.parse(await readFile(file, "utf8")), name + ".json (see fixture README to regenerate)").toEqual(JSON.parse(captured));
  };
}

let app: FastifyInstance;
let admin: Client;
let workspace: string;
let authorId: string;

beforeEach(async () => {
  vi.setSystemTime(new Date(fixedTime));
  app = await makeApp();
  app.db.$client.prepare("UPDATE sync_instance SET incarnation = ? WHERE id = 1").run(incarnation);
  admin = new Client(app);
  expect((await admin.post("/api/setup", { ...ADMIN, locale: "en" })).statusCode).toBe(200);
  workspace = await admin.personalWorkspace();
  authorId = await admin.id();
  expect((await admin.put("/api/admin/settings", { pageTypes: { file: true, notebook: true, whiteboard: true } })).statusCode).toBe(200);
});

afterEach(async () => {
  vi.useRealTimers();
  if (app) {
    await app.close();
    app.db.$client.close();
    await rm(app.config.dataDir, { recursive: true, force: true });
  }
});

async function createDatabase() {
  return read(await admin.post("/api/databases", { workspaceId: workspace, title: "Lessons" }), z.object({ database: z.object({ id: uuid }) })).database.id;
}

async function seedFile(kind: "page" | "row", parentId: string, n: number, props?: Record<string, string>) {
  const attachment = { id: id(n + 1), filename: "Lecture.pdf", mimeType, size: pdf.length, sha256, pageCount: 1 };
  await fileStore(app.config.dataDir).putBuffer(attachment.id, pdf, mimeType);
  const page = await createFilePage(app.db, app.config.dataDir, {
    id: id(n),
    workspaceId: workspace,
    kind,
    parentId,
    title: "File " + kind,
    userId: authorId,
    attachment,
    props,
  });
  return page.id;
}

function seedFrame(pageId: string, kind: "page" | "row", pageType: string, title: string, parentId: string | null, props?: Record<string, string>) {
  app.db
    .insert(pages)
    .values({
      id: pageId,
      workspaceId: workspace,
      parentId,
      kind,
      pageType,
      title,
      createdBy: authorId,
      props,
      position: nextPosition(app.db, workspace, parentId),
    })
    .run();
  return pageId;
}

async function captureRecords() {
  const anchor = await admin.createPage(workspace, "Notes");
  const database = await createDatabase();
  const property = read(
    await admin.post("/api/databases/" + database + "/properties", { name: "Subject", type: "text" }),
    z.object({ property: z.object({ id: uuid }) }),
  ).property.id;
  const rowsPath = "/api/databases/" + database + "/rows";
  const records = [];
  for (const kind of ["page", "row"] as const) {
    const parentId = kind === "page" ? anchor : database;
    const values = { [property]: "Physics" };
    for (const type of ["document", "file", "notebook", "whiteboard", "future-format", "future-version"] as const) {
      const title = type + " " + kind;
      let pageId: string;
      if (type === "file") {
        pageId = await seedFile(kind, parentId, kind === "page" ? 10 : 20, kind === "row" ? values : undefined);
      } else if (type === "future-format") {
        pageId = seedFrame(id(kind === "page" ? 30 : 31), kind, type, title, parentId, kind === "row" ? values : undefined);
      } else {
        const pageType = type === "future-version" ? "notebook" : type;
        if (kind === "page") {
          const body = { workspaceId: workspace, parentId, title, pageType, linkInParent: false };
          createPageInput.parse(body);
          pageId = read(await admin.post("/api/pages", body), z.object({ page: summary })).page.id;
        } else {
          const body = { title, pageType, values };
          createRowInput.parse(body);
          pageId = read(await admin.post(rowsPath, body), rowSchema).row.id;
        }
        // Only a newer peer could normally write these states. Keep the fixture on the real HTTP read path.
        if (type === "future-version") app.db.$client.prepare("UPDATE surface_heads SET schema_version = 2 WHERE page_id = ?").run(pageId);
      }
      records.push({ name: kind + "/" + type, kind, type: type === "future-version" ? "notebook" : type, version: type === "future-version" ? 2 : 1, pageId });
    }
  }
  const block = read(await admin.post(pagePath(anchor) + "/synced-blocks", { content: [{ type: "paragraph" }] }), z.object({ id: uuid })).id;
  records.push(
    { name: "structural/database", kind: "database", type: null, version: 1, pageId: database },
    { name: "structural/block", kind: "block", type: null, version: 1, pageId: block },
  );

  const roles: Record<string, Client> = { full: admin };
  for (const role of ["editor", "commenter", "viewer"] as const) {
    const member = await inviteUser(app, admin, { email: role + "@example.test", name: role, password: "member-password", locale: "en" });
    const userId = await member.id();
    for (const parent of [anchor, database, block]) expect((await admin.put(pagePath(parent) + "/shares", { userId, role })).statusCode).toBe(200);
    roles[role] = member;
  }

  const guest = new Client(app);
  const email = "guest@example.test";
  const guestRecords = records.filter(({ kind }) => kind === "page" || kind === "row");
  const { url } = read(await admin.post(pagePath(guestRecords[0].pageId) + "/guests", { email, role: "commenter" }), z.object({ url: z.string() }));
  expect(
    (await guest.post("/api/invitations/" + url.split("/invite/")[1] + "/accept", { name: "Guest", email, password: "guest-password", locale: "en" }))
      .statusCode,
  ).toBe(200);
  const guestId = await guest.id();
  for (const { pageId } of guestRecords.slice(1)) {
    expect((await admin.put(pagePath(pageId) + "/shares", { userId: guestId, role: "commenter" })).statusCode).toBe(200);
  }

  const frames: Record<string, Record<string, unknown>> = {};
  for (const record of records) {
    const { name, kind, type, version, pageId } = record;
    const route = pagePath(pageId);
    const views = kind === "page" || kind === "row" ? { ...roles, guest } : roles;
    const recordViews: Record<string, unknown> = {};
    for (const [role, client] of Object.entries(views)) {
      const frame = read(await client.get(route), frameSchema);
      const body = read(await client.get(route + "/body"), bodySchema);
      expect(frame.page).toMatchObject({ id: pageId, kind, pageType: type, role: role === "guest" ? "commenter" : role });
      expect(body).toMatchObject({ pageType: type, schemaVersion: version });
      if (role === "guest") expect(frame.page.breadcrumb).toEqual([]);
      const row = kind === "row" ? read(await client.get(rowsPath + "/" + pageId), singleRowSchema) : undefined;
      if (row) expect(row.row.values).toMatchObject({ [property]: "Physics" });
      recordViews[role] = { frame, body, ...(row && { row }) };
    }
    frames[name] = recordViews;
  }
  return {
    frames,
    anchor,
    database,
    rowsPath,
    guest,
    notebook: records.find(({ name }) => name === "page/notebook")!.pageId,
    board: records.find(({ name }) => name === "row/whiteboard")!.pageId,
    future: records.find(({ name }) => name === "page/future-version")!.pageId,
  };
}

async function captureSurface(notebook: string, board: string) {
  const notebookPath = surfacePath(notebook);
  const manifest = read(await admin.get(notebookPath), manifestSchema);
  expect(manifest.limits).toEqual(SURFACE_LIMITS);
  const boardManifest = read(await admin.get(surfacePath(board)), manifestSchema);
  expect(boardManifest.scopes[0].id).toBe(board);
  const boardWrite: SurfaceOperation = {
    opId: id(110),
    ...boardManifest.epoch,
    baseSeq: boardManifest.seq,
    mutations: [
      {
        op: "create",
        item: {
          id: id(111),
          scopeId: board,
          order: "a0",
          type: "shape",
          payload: {
            shape: "arrow",
            from: [-100, -25],
            to: [150, 25],
            stroke: { color: "blue", width: 4 },
          },
        },
      },
      {
        op: "create",
        item: {
          id: id(112),
          scopeId: board,
          order: "a1",
          type: "text",
          payload: {
            x: -40,
            y: 30,
            text: "Lecture 4",
            size: 20,
            color: "default",
          },
        },
      },
      {
        op: "create",
        item: {
          id: id(113),
          scopeId: board,
          order: "a2",
          type: "sticky",
          payload: {
            rect: [40, 30, 200, 200],
            text: "Review",
            color: "yellow",
          },
        },
      },
    ],
  };
  expect(validateOperation(boardWrite).ok).toBe(true);
  const boardRequest = { operations: [boardWrite] };
  const boardAnswer = read(await admin.post(surfacePath(board) + "/ops", boardRequest), opsResponse);
  expect(boardAnswer.results[0].outcome).toBe("applied");
  const boardItems = read(await admin.get(surfacePath(board) + "/scopes/" + board + "/items"), itemsSchema);
  const scopeId = manifest.scopes[0].id;
  const itemsPath = notebookPath + "/scopes/" + scopeId + "/items";
  const epoch = manifest.epoch.incarnation + "." + manifest.epoch.generation;
  const opsPath = notebookPath + "/ops";
  const before = read(await admin.get(itemsPath), itemsSchema);

  const data = bytesToBase64(
    encodeStroke({
      ink: "pen",
      color: "default",
      blend: "normal",
      t0: 1767323045000,
      width: 3,
      points: [
        { x: 2, y: 1, w: 3, dt: 0 },
        { x: 7, y: 5, w: 2, dt: 15 },
      ],
    }),
  );
  function op(n: number, ...mutations: SurfaceOperation["mutations"]): SurfaceOperation {
    const operation = { opId: id(n), ...manifest.epoch, baseSeq: manifest.seq, mutations };
    expect(validateOperation(operation)).toMatchObject({ ok: true });
    return operation;
  }
  async function send(operations: SurfaceOperation[]) {
    const body = { operations };
    return { body, answer: read(await admin.post(opsPath, body), opsResponse) };
  }
  const create = op(
    100,
    {
      op: "create",
      item: { id: id(101), scopeId, type: "stroke", order: "a0", payload: { data } },
    },
    {
      op: "create",
      item: { id: id(102), scopeId, type: "stroke", order: "a1", payload: { data, transform: [1, 0, 0, 1, 20, 20] } },
    },
  );
  const first = await send([create]);
  expect(first.answer.results[0]).toMatchObject({ outcome: "applied", replayed: false });
  const partial = read(await admin.get(itemsPath + "?limit=1"), itemsSchema);
  expect(partial.next).toBeTruthy();
  const last = read(await admin.get(itemsPath + "?next=" + partial.next), itemsSchema);
  expect(last.cursor).toBe(manifest.seq + 2);
  const updated = await send([
    create,
    op(103, { op: "delete", id: id(101), baseRev: 1 }),
    op(104, { op: "update", id: id(101), baseRev: 1, order: "a2" }),
    op(105, { op: "update", id: id(102), baseRev: 1, order: "a2" }),
  ]);
  expect(updated.answer.results.map(({ outcome }) => outcome)).toEqual(["applied", "applied", "conflict", "skipped"]);
  expect(updated.answer.results[0]).toMatchObject({ replayed: true });
  const reused = await send([{ ...create, mutations: [create.mutations[0]] }]);
  expect(reused.answer.results[0]).toMatchObject({ error: "operation_id_reused" });
  const delta = read(await admin.get(itemsPath + "?since=" + before.cursor + "&epoch=" + epoch), itemsSchema);
  expect(delta.deleted).toEqual([{ id: id(101), rev: 2 }]);
  const after = read(await admin.get(notebookPath), manifestSchema);

  vi.setSystemTime(new Date(Date.now() + 16 * 60_000));
  const expiredContinuation = read(await admin.get(itemsPath + "?next=" + partial.next), resetSchema, 410);
  expect(expiredContinuation.reason).toBe("continuation_expired");
  vi.setSystemTime(new Date(fixedTime));
  purgeSurfaces(app.db, Date.now() + RETENTION_MS + 86_400_000);
  async function reset(since: number, epochParam: string, reason: string) {
    const query = "?since=" + since + "&epoch=" + epochParam;
    const body = read(await admin.get(itemsPath + query), resetSchema, 410);
    expect(body.reason).toBe(reason);
    return { query, status: 410, body };
  }
  return {
    routes: { notebook: notebookPath, items: itemsPath, ops: opsPath, board: surfacePath(board) },
    notebook: { manifest, initialItems: before, fullFirstPage: partial, fullLastPage: last, delta, changedManifest: after },
    board: { manifest: read(await admin.get(surfacePath(board)), manifestSchema), items: boardItems, write: { body: boardRequest, answer: boardAnswer } },
    operations: { first, mixedReplay: updated, operationIdReused: reused, afterReceiptPurge: await send([create]) },
    resets: {
      tooOld: await reset(before.cursor!, epoch, "cursor_expired"),
      tooNew: await reset(after.seq + 10, epoch, "cursor_ahead"),
      otherEpoch: await reset(after.seq, otherIncarnation + ".1", "epoch_changed"),
      expiredContinuation: { status: 410, body: expiredContinuation },
    },
  };
}

async function captureOfflineCreate(rowsPath: string) {
  const notebook = { id: id(201), initialSheetId: id(202), workspaceId: workspace, pageType: "notebook", title: "Offline lecture", linkInParent: false };
  const pageHeaders = { "idempotency-key": id(203), "x-nibloft-sync-incarnation": incarnation };
  const row = { id: id(204), pageType: "whiteboard", title: "Offline sketch", values: {}, after: null };
  const rowHeaders = { ...pageHeaders, "idempotency-key": id(205) };
  const request = (url: string, headers: Record<string, string>, body: object) => ({ method: "POST", url, headers, body });
  createPageInput.parse(notebook);
  createRowInput.parse(row);
  const envelope = z.object({ page: summary });
  const page = read(await admin.post("/api/pages", notebook, pageHeaders), envelope);
  const pageReplay = read(await admin.post("/api/pages", notebook, pageHeaders), envelope);
  const board = read(await admin.post(rowsPath, row, rowHeaders), rowSchema);
  const rowReplay = read(await admin.post(rowsPath, row, rowHeaders), rowSchema);
  expect(pageReplay).toEqual(page);
  expect(rowReplay).toEqual(board);
  expect(page.page.id).toBe(notebook.id);
  expect(board.row.id).toBe(row.id);
  const notebookManifest = read(await admin.get(surfacePath(notebook.id)), manifestSchema);
  const boardManifest = read(await admin.get(surfacePath(row.id)), manifestSchema);
  expect(notebookManifest.scopes[0].id).toBe(notebook.initialSheetId);
  expect(boardManifest.scopes[0].id).toBe(row.id);
  return {
    page: { request: request("/api/pages", pageHeaders, notebook), status: 200, answer: page, replay: pageReplay, manifest: notebookManifest },
    row: { request: request(rowsPath, rowHeaders, row), status: 200, answer: board, replay: rowReplay, manifest: boardManifest },
    errors: {
      staleEpoch: problem(await admin.post("/api/pages", notebook, { ...pageHeaders, "x-nibloft-sync-incarnation": otherIncarnation }), 409, "stale_epoch"),
      changedIntent: problem(await admin.post("/api/pages", { ...notebook, title: "Changed after send" }, pageHeaders), 409, "idempotency_key_reused"),
      reservedId: problem(await admin.post("/api/pages", notebook, { ...pageHeaders, "idempotency-key": id(206) }), 409, "page_id_unavailable"),
    },
  };
}

async function captureAnnotations(guest: Client) {
  const attachmentPath = "/api/attachments/" + id(21);
  const annotationPath = attachmentPath + "/annotations";
  const info = read(await guest.get(attachmentPath + "/info"), fileInfoSchema);
  const original = await guest.get(attachmentPath);
  expect(original.statusCode).toBe(200);
  expect(original.headers["content-type"]).toBe(mimeType);
  expect(original.rawPayload).toEqual(pdf);
  const before = read(await guest.get(annotationPath), annotationGet);
  const ink = {
    kind: "ink",
    color: "blue",
    baseRev: 0,
    fileSha: sha256,
    anchor: {
      v: 1,
      pages: [{ page: 0 }],
      strokes: [
        {
          tool: "pen",
          color: "#1d4ed8",
          width: 0.004,
          points: [
            [0.1, 0.1, 0.5, 0],
            [0.12, 0.11, 0.6, 16],
          ],
        },
      ],
    },
  };
  const note = { kind: "note", color: "yellow", baseRev: 0, anchor: { v: 1, pages: [{ page: 0, point: [0.2, 0.3] }] } };
  const patch = { baseRev: 0, comment: "Conflict with revision 1" };
  annotationInput.parse(ink);
  annotationInput.parse(note);
  annotationPatchInput.parse(patch);
  const body = annotationBatchInput.parse({
    operations: [
      { op: "put", id: id(301), body: ink },
      { op: "put", id: id(302), body: note },
      { op: "patch", id: id(301), body: patch },
      { op: "delete", id: id(302), baseRev: 1 },
    ],
  });
  const answer = read(await guest.post(annotationPath + "/batch", body), annotationBatch);
  expect(answer.results.map(({ status }) => status)).toEqual([200, 200, 409, 200]);
  const delta = read(await guest.get(annotationPath + "?since=" + before.cursor), annotationGet);
  const full = read(await guest.get(annotationPath), annotationGet);
  expect(delta).toMatchObject({ full: false, deleted: [id(302)] });
  expect(full).toMatchObject({ full: true, deleted: [] });
  purgeAnnotationTombstones(app.db, Date.now() + (TOMBSTONE_DAYS + 1) * 86_400_000);
  const expiredCursor = read(await guest.get(annotationPath + "?since=" + before.cursor), annotationGet);
  expect(expiredCursor.full).toBe(true);
  // An old nonzero baseRev no longer fences PUT after the row's tombstone is gone.
  const stalePut = annotationInput.parse({ ...note, baseRev: 1 });
  const recreated = read(await guest.put(annotationPath + "/" + id(302), stalePut), z.object({ annotation: annotationSchema }));
  expect(recreated.annotation).toMatchObject({ id: id(302), rev: 1, deletedAt: null });
  return {
    attachmentPath,
    annotationPath,
    info,
    original: { status: 200, mimeType, base64: original.rawPayload.toString("base64") },
    before,
    batch: { body, answer },
    delta,
    full,
    expiredCursor,
    stalePutAfterPurge: { body: stalePut, answer: recreated },
  };
}

it("captures the mobile page-frame, File reader and surface sync contracts", async () => {
  const save = snapshotWriter();
  const { frames, anchor, database, rowsPath, guest, notebook, board, future } = await captureRecords();
  await save("records", frames);
  const enabled = read(await admin.get("/api/capabilities"), capabilitiesSchema);
  expect(enabled.pageTypes.creatable).toEqual(enabled.pageTypes.supported);
  await save("surfaces", await captureSurface(notebook, board));
  await save("offline-creates", await captureOfflineCreate(rowsPath));
  await save("file-annotations", await captureAnnotations(guest));

  const tokenAnswer = z.object({ token: z.string() });
  const { token } = read(await admin.post("/api/tokens", { name: "Reader", workspaceIds: [workspace], readOnly: true, expiresInDays: null }), tokenAnswer);
  const bearer = new Client(app);
  const headers = { authorization: "Bearer " + token };
  const readOnly = {
    frame: read(await bearer.request("GET", pagePath(notebook), undefined, headers), frameSchema),
    surface: read(await bearer.request("GET", pagePath(notebook) + "/body", undefined, headers), surfaceBody),
    file: read(await bearer.request("GET", pagePath(id(20)) + "/body", undefined, headers), fileBody),
    ops: problem(await bearer.post(surfacePath(notebook) + "/ops", { operations: [] }, headers), 403, "token_read_only"),
    sharing: problem(await bearer.request("GET", pagePath(notebook) + "/shares", undefined, headers), 403, "token_not_allowed"),
  };
  expect(readOnly.surface.actions).toEqual({ read: true, edit: false, reason: "read_only_token" });
  expect(readOnly.file.actions).toEqual(["download"]);

  const corruptFile = seedFrame(id(402), "page", "file", "Missing File mapping", null);
  const corruptNotebook = seedFrame(id(403), "page", "notebook", "Missing Notebook head", null);
  expect((await admin.patch(pagePath(notebook), { locked: true })).statusCode).toBe(200);
  expect((await admin.patch(pagePath(id(20)), { locked: true })).statusCode).toBe(200);
  const validOp = {
    opId: id(401),
    incarnation,
    generation: 1,
    baseSeq: 1,
    mutations: [{ op: "delete", id: id(101), baseRev: 1 }],
  };
  expect(validateOperation(validOp).ok).toBe(true);
  const locked = {
    surfaceBody: read(await admin.get(pagePath(notebook) + "/body"), surfaceBody),
    surfaceWrite: problem(await admin.post(surfacePath(notebook) + "/ops", { operations: [validOp] }), 423, "locked"),
    fileBody: read(await guest.get(pagePath(id(20)) + "/body"), fileBody),
    fileWrite: problem(await guest.post("/api/attachments/" + id(21) + "/annotations/batch", { operations: [{ op: "delete", id: id(301) }] }), 423, "locked"),
  };
  // The v1 manifest and item/ops routes do not gate on the version advertised by the descriptor.
  const futurePath = surfacePath(future);
  const futureManifest = read(await admin.get(futurePath), manifestSchema);
  const futureScope = futureManifest.scopes[0].id;
  const futureOp: SurfaceOperation = {
    opId: id(404),
    ...futureManifest.epoch,
    baseSeq: futureManifest.seq,
    mutations: [
      {
        op: "create",
        item: {
          id: id(405),
          scopeId: futureScope,
          order: "a0",
          type: "text",
          payload: { x: 10, y: 20, text: "v1 write to v2 head", size: 20, color: "default" },
        },
      },
    ],
  };
  expect(validateOperation(futureOp).ok).toBe(true);
  const higherVersion = {
    body: read(await admin.get(pagePath(future) + "/body"), surfaceBody),
    manifest: futureManifest,
    writes: read(await admin.post(futurePath + "/ops", { operations: [futureOp] }), opsResponse),
    items: read(await admin.get(futurePath + "/scopes/" + futureScope + "/items"), itemsSchema),
  };
  expect(higherVersion.body.schemaVersion).toBe(2);
  expect(higherVersion.writes.results[0].outcome).toBe("applied");

  expect((await admin.put("/api/admin/settings", { pageTypes: { file: false, notebook: false, whiteboard: false } })).statusCode).toBe(200);
  const disabled = read(await admin.get("/api/capabilities"), capabilitiesSchema);
  expect(disabled.pageTypes).toEqual({ supported: enabled.pageTypes.supported, creatable: ["document"] });
  await save("capabilities", { enabled, disabled });
  const sibling = read(await admin.post(rowsPath, { title: "Not shared" }), rowSchema).row.id;
  const errors = {
    unsupportedContent: problem(await admin.get(pagePath(id(10)) + "/content"), 409, "unsupported_page_type"),
    unsupportedSurface: problem(await admin.get(surfacePath(anchor)), 409, "unsupported_page_type"),
    disabledNotebook: problem(await admin.post("/api/pages", { workspaceId: workspace, pageType: "notebook" }), 409, "page_type_disabled"),
    disabledWhiteboardRow: problem(await admin.post(rowsPath, { pageType: "whiteboard" }), 409, "page_type_disabled"),
    typedLeaf: problem(await admin.post("/api/pages", { workspaceId: workspace, parentId: id(10), title: "Child" }), 409, "page_type_leaf"),
    immutableType: problem(await admin.patch(pagePath(id(10)), { pageType: "document" }), 409, "page_type_immutable"),
    missingFileMapping: problem(await admin.get(pagePath(corruptFile) + "/body"), 409, "file_body_unavailable"),
    missingSurfaceHead: problem(await admin.get(pagePath(corruptNotebook) + "/body"), 409, "surface_body_unavailable"),
    guestDatabaseDenied: problem(await guest.get("/api/databases/" + database), 404, "not_found"),
    guestParentDenied: problem(await guest.get(pagePath(anchor)), 404, "not_found"),
    guestSiblingRowDenied: problem(await guest.get(rowsPath + "/" + sibling), 404, "not_found"),
    unauthorized: problem(await new Client(app).get("/api/capabilities"), 401, "unauthorized"),
  };
  await save("admission", {
    readOnly,
    locked,
    higherVersion,
    errors,
    existingFileWithCreationDisabled: read(await admin.get(pagePath(id(10)) + "/body"), fileBody),
  });
}, 20_000);

function hasPdfInfo() {
  try {
    execFileSync("pdfinfo", ["-v"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
}

it.skipIf(!hasPdfInfo())("captures multipart File creation and its retry through Fastify", async () => {
  const database = await createDatabase();
  const boundary = "nibloft-mobile-fixture-boundary";
  const upload = (key: string, fields: Record<string, string>) => {
    filePageInput.parse(fields);
    idempotencyKeySchema.parse(key);
    const text = Object.entries(fields)
      .map(([field, value]) => `--${boundary}\r\nContent-Disposition: form-data; name="${field}"\r\n\r\n${value}\r\n`)
      .join("");
    const start = `--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="Lecture.pdf"\r\nContent-Type: application/pdf\r\n\r\n`;
    const headers = { "content-type": "multipart/form-data; boundary=" + boundary, "idempotency-key": key };
    const request = { method: "POST", url: "/api/file-pages", headers, fields, file: { filename: "Lecture.pdf", mimeType, base64: pdf.toString("base64") } };
    const send = () => admin.post(request.url, Buffer.concat([Buffer.from(text + start), pdf, Buffer.from("\r\n--" + boundary + "--\r\n")]), headers);
    return { request, send };
  };
  const response = frameSchema.extend({ body: fileBody });
  async function make(kind: "page" | "row", destination: Record<string, string>) {
    const { request, send } = upload("fixture-" + kind, { ...destination, title: "Course PDF" });
    const answer = read(await send(), response, 201);
    const replay = read(await send(), response);
    expect(replay).toEqual(answer);
    expect(answer.page.kind).toBe(kind);
    return { request, created: { status: 201, body: answer }, replay: { status: 200, body: replay } };
  }
  const page = await make("page", { workspaceId: workspace });
  const row = await make("row", { databaseId: database });
  const changed = problem(await upload("fixture-page", { workspaceId: workspace, title: "Different PDF title" }).send(), 409, "idempotency_key_reused");
  expect((await admin.put("/api/admin/settings", { pageTypes: { file: false } })).statusCode).toBe(200);
  const disabled = problem(await upload("new-key", { workspaceId: workspace }).send(), 409, "page_type_disabled");
  await snapshotWriter()("file-creates", { page, row, errors: { changed, disabled } });
});
