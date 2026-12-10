import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { execFileSync } from "node:child_process";
import type { ServerResponse } from "node:http";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import { attachments, fileAnnotations } from "../src/db/schema.js";
import { purgeAnnotationTombstones } from "../src/annotations.js";
import { withDocumentTool } from "../src/document-tools.js";
import { fileStore } from "../src/files.js";
import { pdfPageCacheDir } from "../src/pdf.js";
import * as pdfTools from "../src/pdf.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { pauseAfter } from "./mobile-sharing-fixtures.js";

let app: FastifyInstance;
let boris: Client;
let alice: Client;
let eve: Client;
let space: string;
let page: string;
let file: string;

const fixture = (name: string) => fs.readFileSync(path.join(import.meta.dirname, "fixtures", name));
const hasTool = (cmd: string) => {
  try {
    execFileSync(cmd, ["-v"], { stdio: "ignore" });
    return true;
  } catch {
    return false;
  }
};
const hasPdfInfo = hasTool("pdfinfo");
const hasPdfRenderer = hasPdfInfo && hasTool("pdftoppm");

async function upload(c: Client, pageId: string, name: string, type: string, data: Buffer) {
  const boundary = "----nibloft";
  const body = Buffer.concat([
    Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: ${type}\r\n\r\n`),
    data,
    Buffer.from(`\r\n--${boundary}--\r\n`),
  ]);
  const res = await c.request("POST", `/api/pages/${pageId}/attachments`, body, { "content-type": `multipart/form-data; boundary=${boundary}` });
  expect(res.statusCode, res.body).toBe(200);
  return res.json().attachment.id as string;
}

const highlight = (over: Record<string, unknown> = {}) => ({
  kind: "highlight",
  color: "yellow",
  anchor: {
    v: 1,
    pages: [
      { page: 2, rects: [[0.1, 0.2, 0.5, 0.02]] },
      { page: 3, rects: [[0.1, 0.05, 0.3, 0.02]] },
    ],
    text: { quote: "la variance mesure la dispersion", prefix: "On rappelle que ", suffix: " autour de la moyenne" },
  },
  ...over,
});
const note = (over: Record<string, unknown> = {}) => ({
  kind: "note",
  color: "blue",
  anchor: { v: 1, pages: [{ page: 0, point: [0.9, 0.1] }], symbol: "question" },
  ...over,
});
const ink = (points: number[][], over: Record<string, unknown> = {}) => ({
  kind: "ink",
  color: "red",
  anchor: { v: 1, pages: [{ page: 1 }], strokes: [{ tool: "pen", color: "#ff0000", width: 0.004, points }] },
  ...over,
});

const url = (id = "") => `/api/attachments/${file}/annotations${id ? `/${id}` : ""}`;
const share = async (c: Client, role: string, pageId = page) =>
  expect((await boris.put(`/api/pages/${pageId}/shares`, { userId: await c.id(), role })).statusCode).toBe(200);

beforeEach(async () => {
  app = await makeApp();
  boris = await setupAdmin(app);
  alice = await inviteUser(app, boris, { name: "Alice", email: "alice@example.com", password: "alice-password" });
  eve = await inviteUser(app, boris, { name: "Eve", email: "eve@example.com", password: "eve-password" });
  space = (await boris.post("/api/workspaces", { name: "Cours" })).json().workspace.id;
  page = await boris.createPage(space, "Statistiques");
  file = await upload(boris, page, "cours.pdf", "application/pdf", fixture("rent.pdf"));
});
afterEach(() => {
  vi.restoreAllMocks();
  return app.close();
});

describe("annotations of a file", () => {
  it("uses the current attachment digest committed after legacy hashing", async () => {
    app.db.update(attachments).set({ sha256: null }).where(eq(attachments.id, file)).run();
    const hash = pdfTools.attachmentSha256;
    const wait = pauseAfter((args: Parameters<typeof hash>) => hash(...args));
    vi.spyOn(pdfTools, "attachmentSha256").mockImplementationOnce((...args) => wait.run(args));
    const pending = boris.put(url(randomUUID()), note());
    await wait.started;
    const liveSha = "a".repeat(64);
    try {
      expect(app.db.select({ sha256: attachments.sha256 }).from(attachments).where(eq(attachments.id, file)).get()?.sha256).toBe(
        createHash("sha256").update(fixture("rent.pdf")).digest("hex"),
      );
      app.db.update(attachments).set({ sha256: liveSha }).where(eq(attachments.id, file)).run();
    } finally {
      wait.resume();
    }
    const result = await pending;
    expect(result.statusCode, result.body).toBe(200);
    expect(result.json().annotation.fileSha).toBe(liveSha);
  });

  it("preserves historical digests and identical PUT replays for browser and API tokens", async () => {
    const olderSha = "1".repeat(64);
    const id = randomUUID();
    const oldAnchor = note({ fileSha: olderSha, baseRev: 0 });
    const first = await boris.put(url(id), oldAnchor);
    expect(first.statusCode, first.body).toBe(200);
    expect(first.json().annotation).toMatchObject({ fileSha: olderSha, rev: 1 });
    expect((await boris.put(url(id), oldAnchor)).json()).toEqual(first.json());
    const webBatch = await boris.post(url() + "/batch", { operations: [{ op: "put", id, body: oldAnchor }] });
    expect(webBatch.json().results).toMatchObject([{ status: 200, annotation: { fileSha: olderSha, rev: 1 } }]);

    const made = await boris.post("/api/tokens", { name: "Reader integration", workspaceIds: [space], readOnly: false, expiresInDays: null });
    expect(made.statusCode, made.body).toBe(200);
    const auth = { authorization: `Bearer ${made.json().token}` };
    const apiId = randomUUID();
    const apiFirst = await app.inject({ method: "PUT", url: url(apiId), payload: oldAnchor, headers: auth });
    expect(apiFirst.statusCode, apiFirst.body).toBe(200);
    expect(apiFirst.json().annotation).toMatchObject({ fileSha: olderSha, rev: 1 });
    const apiReplay = await app.inject({ method: "PUT", url: url(apiId), payload: oldAnchor, headers: auth });
    expect(apiReplay.statusCode, apiReplay.body).toBe(200);
    expect(apiReplay.json()).toEqual(apiFirst.json());
  });

  it("reports an unavailable original when a browser PUT claims its stored digest", async () => {
    const fileSha = createHash("sha256").update(fixture("rent.pdf")).digest("hex");
    await fileStore(app.config.dataDir).remove(file);
    const id = randomUUID();
    const upload = await boris.put(url(id), note({ fileSha }));
    expect(upload.statusCode, upload.body).toBe(409);
    expect(upload.json().error).toBe("file_unavailable");
    const result = await boris.post(url() + "/batch", { operations: [{ op: "put", id, body: note({ fileSha }) }] });
    expect(result.json().results).toMatchObject([{ id, status: 409, error: "file_unavailable" }]);
    expect((await boris.put(url(id), note())).statusCode).toBe(200);
  });

  it("creates with the client's id, replays without change, updates, patches and deletes with a tombstone", async () => {
    const id = randomUUID();
    const created = await boris.put(url(id), highlight({ comment: "À retenir" }));
    expect(created.statusCode, created.body).toBe(200);
    const sha = createHash("sha256").update(fixture("rent.pdf")).digest("hex");
    expect(created.json().annotation).toMatchObject({
      id,
      attachmentId: file,
      kind: "highlight",
      color: "yellow",
      page: 2,
      comment: "À retenir",
      fileSha: sha,
      rev: 1,
      createdByName: "Boris",
      deletedAt: null,
    });

    // The same request again (a replayed outbox): nothing changes.
    const again = await boris.put(url(id), highlight({ comment: "À retenir" }));
    expect(again.json().annotation.rev).toBe(1);
    expect(again.json().annotation.updatedAt).toBe(created.json().annotation.updatedAt);

    expect((await boris.put(url(id), highlight({ color: "green", comment: "À retenir" }))).json().annotation).toMatchObject({ color: "green", rev: 2 });
    const patched = await boris.patch(url(id), { comment: "Formule à connaître" });
    expect(patched.json().annotation).toMatchObject({ color: "green", comment: "Formule à connaître", rev: 3 });
    // A new anchor must fit the kind.
    expect((await boris.patch(url(id), { anchor: { v: 1, pages: [{ page: 0, point: [0.5, 0.5] }] } })).statusCode).toBe(400);
    const moved = await boris.patch(url(id), { anchor: { v: 1, pages: [{ page: 5, rects: [[0, 0, 1, 0.1]] }], text: { quote: "écart type" } } });
    expect(moved.json().annotation).toMatchObject({ page: 5, rev: 4 });

    expect((await boris.get(url(id))).json().annotation.comment).toBe("Formule à connaître");
    expect((await boris.get(url())).json().annotations).toHaveLength(1);

    const deleted = await boris.delete(url(id));
    expect(deleted.statusCode).toBe(200);
    expect(deleted.json().annotation).toMatchObject({ rev: 5, deletedAt: expect.any(String) });
    // Deleting again is no error, and changes nothing.
    expect((await boris.delete(url(id))).json().annotation.rev).toBe(5);
    expect((await boris.get(url())).json().annotations).toEqual([]);
    expect((await boris.get(url(id))).json().annotation.deletedAt).not.toBeNull();
    expect((await boris.delete(url(randomUUID()))).statusCode).toBe(404);

    // Written again, it comes back.
    expect((await boris.put(url(id), note())).json().annotation).toMatchObject({ kind: "note", rev: 6, deletedAt: null, page: 0 });
  });

  it("checks ids, kinds, colors, coordinates and sizes", async () => {
    const status = async (id: string, body: unknown) => (await boris.put(url(id), body)).statusCode;
    expect(await status("not-a-uuid", highlight())).toBe(400);
    expect(await status(randomUUID(), highlight({ kind: "circle" }))).toBe(400);
    expect(await status(randomUUID(), highlight({ color: "turquoise" }))).toBe(400);
    expect(await status(randomUUID(), highlight({ anchor: { v: 1, pages: [{ page: 0, rects: [[0.5, 0.5, 1.2, 0.1]] }], text: { quote: "x" } } }))).toBe(400);
    expect(await status(randomUUID(), highlight({ anchor: { v: 2, pages: [{ page: 0, rects: [[0, 0, 1, 1]] }], text: { quote: "x" } } }))).toBe(400);
    // A text mark needs its text.
    expect(await status(randomUUID(), highlight({ anchor: { v: 1, pages: [{ page: 0, rects: [[0, 0, 1, 1]] }] } }))).toBe(400);
    expect(await status(randomUUID(), highlight({ comment: "x".repeat(10_001) }))).toBe(400);
    expect(await status(randomUUID(), { kind: "region", color: "purple", anchor: { v: 1, pages: [{ page: 4, rects: [[0.2, 0.3, 0.4, 0.2]] }] } })).toBe(200);

    // Ink: points with pressure and time, a native drawing kept as it is.
    const drawing = ink(
      [
        [0.1, 0.1, 0.5, 0],
        [0.2, 0.15, 0.6, 16],
        [0.3, 0.2],
      ],
      { anchor: undefined },
    );
    const anchor = {
      v: 1,
      pages: [{ page: 1 }],
      strokes: [
        {
          tool: "pen",
          color: "#ff0000",
          width: 0.004,
          points: [
            [0.1, 0.1, 0.5, 0],
            [0.2, 0.15],
          ],
        },
      ],
      native: { format: "pencilkit", data: Buffer.from("drawing data").toString("base64") },
    };
    const id = randomUUID();
    const res = await boris.put(url(id), { ...drawing, anchor });
    expect(res.statusCode, res.body).toBe(200);
    expect(res.json().annotation.anchor.native).toEqual(anchor.native);
    expect(await status(randomUUID(), { ...drawing, anchor: { ...anchor, native: { format: "pencilkit", data: "not base64!" } } })).toBe(400);
    // Too many points in one stroke, or in all.
    const many = (n: number) => Array.from({ length: n }, (_, i) => [(i % 100) / 100, 0.5]);
    const tooLong = await boris.put(url(randomUUID()), ink(many(5001)));
    expect(tooLong.statusCode).toBe(400);
    expect(tooLong.json().message).toContain("anchor.strokes");
    const strokes = Array.from({ length: 21 }, () => ({ tool: "pen", color: "red", width: 0.004, points: many(5000) }));
    const tooMany = await boris.put(url(randomUUID()), { kind: "ink", color: "red", anchor: { v: 1, pages: [{ page: 0 }], strokes } });
    expect(tooMany.statusCode).toBe(400);
  });

  it("gives what changed since a cursor, deletions as ids, and the whole set to a cursor older than the tombstones", async () => {
    const first = (await boris.get(url())).json();
    expect(first).toEqual({ annotations: [], deleted: [], cursor: expect.any(String), full: true });
    const a = randomUUID();
    const b = randomUUID();
    await boris.put(url(a), highlight());
    await boris.put(url(b), note());
    const step1 = (await boris.get(`${url()}?since=${first.cursor}`)).json();
    expect(step1.full).toBe(false);
    expect(step1.annotations.map((x: { id: string }) => x.id)).toEqual([a, b]);
    expect(step1.deleted).toEqual([]);

    await boris.delete(url(a));
    await boris.patch(url(b), { color: "pink" });
    const step2 = (await boris.get(`${url()}?since=${step1.cursor}`)).json();
    expect(step2.annotations.map((x: { id: string; color: string }) => [x.id, x.color])).toEqual([[b, "pink"]]);
    expect(step2.deleted).toEqual([a]);
    expect(Number(step2.cursor)).toBeGreaterThan(Number(step1.cursor));
    expect((await boris.get(`${url()}?since=${step2.cursor}`)).json()).toMatchObject({ annotations: [], deleted: [], full: false });
    expect((await boris.get(`${url()}?since=abc`)).statusCode).toBe(400);

    // Changes on another file don't show here, but move the cursor on.
    const other = await upload(boris, page, "autre.pdf", "application/pdf", fixture("scan.pdf"));
    await boris.put(`/api/attachments/${other}/annotations/${randomUUID()}`, note());
    expect((await boris.get(`${url()}?since=${step2.cursor}`)).json().annotations).toEqual([]);

    // Tombstones go after 90 days: a device that last synced before then gets everything again.
    app.db
      .update(fileAnnotations)
      .set({ deletedAt: new Date(Date.now() - 91 * 86_400_000) })
      .where(eq(fileAnnotations.id, a))
      .run();
    expect(purgeAnnotationTombstones(app.db)).toBe(1);
    const late = (await boris.get(`${url()}?since=${first.cursor}`)).json();
    expect(late.full).toBe(true);
    expect(late.annotations.map((x: { id: string }) => x.id)).toEqual([b]);
    // A recent cursor still gets changes only.
    expect((await boris.get(`${url()}?since=${step2.cursor}`)).json().full).toBe(false);
  });

  it("answers 409 with the current version when baseRev is stale", async () => {
    const id = randomUUID();
    await boris.put(url(id), highlight({ baseRev: 0 }));
    await boris.patch(url(id), { color: "green" });
    const stale = await boris.put(url(id), highlight({ color: "pink", baseRev: 1 }));
    expect(stale.statusCode).toBe(409);
    expect(stale.json()).toMatchObject({ error: "annotation_conflict", annotation: { id, color: "green", rev: 2 } });
    expect((await boris.put(url(id), highlight({ color: "pink", baseRev: 2 }))).json().annotation.rev).toBe(3);
    // The same content again, even with an old baseRev: a replay, not a conflict.
    expect((await boris.put(url(id), highlight({ color: "pink", baseRev: 2 }))).statusCode).toBe(200);
    expect((await boris.patch(url(id), { comment: "x", baseRev: 1 })).statusCode).toBe(409);
    expect((await boris.delete(`${url(id)}?baseRev=1`)).statusCode).toBe(409);
    expect((await boris.delete(`${url(id)}?baseRev=3`)).statusCode).toBe(200);
    // Changing a deleted one: 409 with its tombstone.
    const gone = await boris.patch(url(id), { color: "blue" });
    expect(gone.statusCode).toBe(409);
    expect(gone.json().annotation.deletedAt).not.toBeNull();
    // Without baseRev, the last write wins.
    expect((await boris.put(url(id), highlight())).json().annotation).toMatchObject({ rev: 5, deletedAt: null });
    // An id taken on another file is refused.
    const other = await upload(boris, page, "autre.pdf", "application/pdf", fixture("scan.pdf"));
    expect((await boris.put(`/api/attachments/${other}/annotations/${id}`, highlight())).statusCode).toBe(409);
  });

  it("replays an outbox in one request, item by item", async () => {
    const a = randomUUID();
    const b = randomUUID();
    const res = await boris.post(`${url()}/batch`, {
      operations: [
        { op: "put", id: a, body: highlight() },
        { op: "put", id: b, body: note() },
        { op: "patch", id: a, body: { comment: "Vu en TD" } },
        { op: "delete", id: b },
        { op: "put", id: "oops", body: highlight() },
        { op: "put", id: randomUUID(), body: { kind: "highlight" } },
        { op: "patch", id: randomUUID(), body: { color: "red" } },
        { op: "delete", id: a, baseRev: 1 },
      ],
    });
    expect(res.statusCode, res.body).toBe(200);
    const { results, cursor } = res.json();
    expect(results.map((r: { status: number }) => r.status)).toEqual([200, 200, 200, 200, 400, 400, 404, 409]);
    expect(results[2].annotation).toMatchObject({ comment: "Vu en TD", rev: 2 });
    expect(results[7]).toMatchObject({ error: "annotation_conflict", annotation: { rev: 2 } });
    expect(cursor).toBe((await boris.get(url())).json().cursor);
    expect((await boris.get(url())).json().annotations.map((x: { id: string }) => x.id)).toEqual([a]);
    expect((await boris.post(`${url()}/batch`, { operations: Array.from({ length: 201 }, () => ({ op: "delete", id: a })) })).statusCode).toBe(400);
  });
});

describe("who may read and write annotations", () => {
  it("follows the role on the file's page", async () => {
    const mine = randomUUID();
    await boris.put(url(mine), highlight());
    // No access: as if the file didn't exist.
    for (const res of [await eve.get(url()), await eve.put(url(randomUUID()), note()), await eve.get(`/api/attachments/${file}/info`)])
      expect(res.statusCode).toBe(404);

    await share(alice, "viewer");
    expect((await alice.get(url())).json().annotations).toHaveLength(1);
    const refused = await alice.put(url(randomUUID()), note());
    expect(refused.statusCode).toBe(403);
    expect(refused.json().message).toBe("Vous ne pouvez pas annoter ce fichier.");
    expect((await alice.post(`${url()}/batch`, { operations: [{ op: "put", id: randomUUID(), body: note() }] })).statusCode).toBe(403);
    expect((await alice.get(`/api/attachments/${file}/info`)).json().permissions).toEqual({ role: "viewer", canAnnotate: false, canEditAll: false });

    await share(alice, "commenter");
    const hers = randomUUID();
    expect((await alice.put(url(hers), note())).statusCode).toBe(200);
    expect((await alice.patch(url(hers), { color: "green" })).statusCode).toBe(200);
    expect((await alice.patch(url(mine), { color: "green" })).statusCode).toBe(403);
    expect((await alice.put(url(mine), highlight({ color: "red" }))).statusCode).toBe(403);
    expect((await alice.delete(url(mine))).statusCode).toBe(403);
    expect((await alice.get(`/api/attachments/${file}/info`)).json().permissions).toEqual({ role: "commenter", canAnnotate: true, canEditAll: false });

    await share(alice, "editor");
    expect((await alice.patch(url(mine), { color: "green" })).json().annotation).toMatchObject({
      color: "green",
      createdBy: await boris.id(),
      updatedBy: await alice.id(),
    });
    expect((await alice.get(`/api/attachments/${file}/info`)).json().permissions).toMatchObject({ canAnnotate: true, canEditAll: true });
    expect((await boris.delete(url(hers))).statusCode).toBe(200);

    // A page in the trash hides its files' annotations.
    await boris.delete(`/api/pages/${page}`);
    for (const c of [boris, alice]) {
      expect((await c.get(url())).statusCode).toBe(404);
      expect((await c.put(url(randomUUID()), note())).statusCode).toBe(404);
    }
  });

  it("lets a guest annotate the files of the pages shared with them only", async () => {
    const res = await boris.post(`/api/pages/${page}/guests`, { email: "gina@dehors.fr", role: "commenter" });
    const token = res.json().url.split("/invite/")[1];
    const gina = new Client(app);
    await gina.post(`/api/invitations/${token}/accept`, { name: "Gina", email: "gina@dehors.fr", password: "gina-password", locale: "fr" });
    const id = randomUUID();
    expect((await gina.put(url(id), highlight())).statusCode).toBe(200);
    expect((await boris.get(url())).json().annotations[0].createdByName).toBe("Gina");
    expect((await gina.get("/api/me/reader-settings")).statusCode).toBe(200);
    const elsewhere = await boris.createPage(space, "Budget");
    const secret = await upload(boris, elsewhere, "budget.pdf", "application/pdf", fixture("rent.pdf"));
    expect((await gina.get(`/api/attachments/${secret}/annotations`)).statusCode).toBe(404);
  });

  it("opens to tokens: reading for read-only ones, writing for the others, logged as changes of the page", async () => {
    await boris.put(url(randomUUID()), note());
    const make = async (readOnly: boolean, workspaceIds = [space]) => {
      const res = await boris.post("/api/tokens", { name: "iPad", workspaceIds, readOnly, expiresInDays: null });
      const auth = { authorization: `Bearer ${res.json().token}` };
      return (method: string, path: string, body?: unknown) => app.inject({ method: method as "GET", url: path, payload: body as object, headers: auth });
    };
    const reader = await make(true);
    expect((await reader("GET", url())).statusCode).toBe(200);
    expect((await reader("GET", `/api/attachments/${file}/info`)).json().permissions.canAnnotate).toBe(false);
    expect((await reader("GET", "/api/me/reader-settings")).statusCode).toBe(200);
    expect((await reader("PUT", url(randomUUID()), note())).json().error).toBe("token_read_only");
    expect((await reader("POST", `${url()}/batch`, { operations: [] })).json().error).toBe("token_read_only");

    const writer = await make(false);
    const id = randomUUID();
    expect((await writer("PUT", url(id), highlight())).statusCode).toBe(200);
    expect((await writer("PATCH", url(id), { color: "blue" })).statusCode).toBe(200);
    expect((await writer("DELETE", url(id))).statusCode).toBe(200);
    expect((await writer("PUT", `/api/attachments/${file}/reading-state`, { page: 3, offset: 0.5 })).statusCode).toBe(200);
    const activity = (await boris.get("/api/tokens/activity")).json().activity as { action: string; pageId: string; pageTitle: string }[];
    expect(activity.map((a) => a.action).sort()).toEqual(["annotation.remove", "annotation.set", "annotation.set"]);
    expect(activity.every((a) => a.pageId === page && a.pageTitle === "Statistiques")).toBe(true);

    // A token for another space doesn't reach the file.
    const elsewhere = await make(false, [await boris.personalWorkspace()]);
    expect((await elsewhere("GET", url())).statusCode).toBe(404);
  });
});

describe("reading position and reader settings", () => {
  it("keeps where each user stopped, newest first", async () => {
    const state = `/api/attachments/${file}/reading-state`;
    expect((await boris.get(state)).json()).toEqual({ readingState: null });
    const saved = (await boris.put(state, { page: 12, offset: 0.4, zoom: "fit-width" })).json().readingState;
    expect(saved).toMatchObject({ page: 12, offset: 0.4, zoom: "fit-width" });
    // An older position, sent late by a device that was offline, doesn't win.
    const late = await boris.put(state, { page: 2, offset: 0, zoom: 1.5, at: new Date(Date.now() - 3_600_000).toISOString() });
    expect(late.json().readingState.page).toBe(12);
    expect((await boris.put(state, { page: 13, offset: 0.1, zoom: 1.5 })).json().readingState).toMatchObject({ page: 13, zoom: 1.5 });
    expect((await boris.put(state, { page: 1, offset: 2 })).statusCode).toBe(400);

    await share(alice, "viewer");
    expect((await alice.get(state)).json().readingState).toBeNull();
    expect((await alice.put(state, { page: 1, offset: 0 })).statusCode).toBe(200);
    expect((await boris.get(state)).json().readingState.page).toBe(13);
    expect((await eve.get(state)).statusCode).toBe(404);
  });

  it("gives defaults in the user's language, merges changes and keeps settings of newer clients", async () => {
    const { settings } = (await boris.get("/api/me/reader-settings")).json();
    expect(settings).toEqual({
      colorLabels: { yellow: "Terme clé", green: "Exemple", blue: "Définition", pink: "Probable à l'examen", purple: "", orange: "", red: "", gray: "" },
      defaultColor: "yellow",
      defaultZoom: "fit-width",
      dimPagesInDarkMode: true,
      showOthersAnnotations: true,
      quoteTarget: "side-pane",
    });
    const res = await boris.put("/api/me/reader-settings", { colorLabels: { purple: "Théorème", yellow: "" }, defaultZoom: 1.25, futureOption: { a: 1 } });
    expect(res.statusCode, res.body).toBe(200);
    const after = (await boris.get("/api/me/reader-settings")).json().settings;
    expect(after.colorLabels).toMatchObject({ purple: "Théorème", yellow: "", green: "Exemple" });
    expect(after).toMatchObject({ defaultZoom: 1.25, futureOption: { a: 1 }, dimPagesInDarkMode: true });
    expect((await boris.put("/api/me/reader-settings", { colorLabels: { brown: "x" } })).statusCode).toBe(400);
    expect((await boris.put("/api/me/reader-settings", { defaultColor: "black" })).statusCode).toBe(400);
    // Each user has their own.
    expect((await alice.get("/api/me/reader-settings")).json().settings.defaultZoom).toBe("fit-width");
  });
});

describe("what the reader knows about a file", () => {
  it("gives the file, its page, its hash and the caller's rights", async () => {
    const info = (await boris.get(`/api/attachments/${file}/info`)).json();
    expect(info).toMatchObject({
      file: { id: file, filename: "cours.pdf", mimeType: "application/pdf", sha256: createHash("sha256").update(fixture("rent.pdf")).digest("hex") },
      page: { id: page, title: "Statistiques", kind: "page" },
      workspace: { id: space, name: "Cours", kind: "shared" },
      permissions: { role: "full", canAnnotate: true, canEditAll: true },
    });
    expect(info.file.pageCount).toBe(hasPdfInfo ? 1 : null);
  });

  it("draws pages of PDFs when the server can, and says so when it can't", async () => {
    const thumb = `/api/attachments/${file}/thumbnail`;
    if (hasPdfRenderer) {
      // The range check runs even if no reader has asked for the file's metadata yet.
      expect((await boris.get(`${thumb}?page=1`)).statusCode).toBe(400);
      const res = await boris.get(`${thumb}?page=0&width=300`);
      expect(res.statusCode).toBe(200);
      expect(res.headers["content-type"]).toBe("image/png");
      expect(res.rawPayload.subarray(1, 4).toString()).toBe("PNG");
      expect(Math.max(res.rawPayload.readUInt32BE(16), res.rawPayload.readUInt32BE(20))).toBe(320);
      // Kept: the second time comes from the cache.
      expect((await boris.get(`${thumb}?page=0&width=320`)).rawPayload.equals(res.rawPayload)).toBe(true);
      expect(fs.readdirSync(pdfPageCacheDir(app.config.dataDir))).toHaveLength(1);
    } else {
      expect((await boris.get(`${thumb}?page=0`)).statusCode).toBe(501);
    }
    const text = await upload(boris, page, "notes.txt", "text/plain", Buffer.from("bonjour"));
    expect((await boris.get(`/api/attachments/${text}/thumbnail`)).statusCode).toBe(404);
    expect((await eve.get(`${thumb}?page=0`)).statusCode).toBe(404);
    expect((await boris.get(`${thumb}?page=-1`)).statusCode).toBe(400);
  });

  it("rejects invalid thumbnail parameters and pages outside a stored page count", async () => {
    const thumb = `/api/attachments/${file}/thumbnail`;
    app.db.update(attachments).set({ pageCount: 1 }).where(eq(attachments.id, file)).run();
    for (const query of ["page=1", "page=0.5", "page=0&page=0", "width=0", "width=3.5", "width=160&width=320"]) {
      expect((await boris.get(`${thumb}?${query}`)).statusCode, query).toBe(400);
    }
    expect(fs.existsSync(pdfPageCacheDir(app.config.dataDir))).toBe(false);
  });

  it("limits thumbnail requests per reader across files and HTTP methods", async () => {
    await share(alice, "viewer");
    const thumb = `/api/attachments/${file}/thumbnail?page=0.5`;
    const other = await upload(boris, page, "another.pdf", "application/pdf", fixture("rent.pdf"));
    for (let i = 0; i < 60; i++) {
      expect((await boris.request(i % 2 === 0 ? "GET" : "HEAD", thumb)).statusCode).toBe(400);
    }
    const next = await boris.get(`/api/attachments/${other}/thumbnail?page=0.5`);
    expect(next.statusCode).toBe(429);
    expect(next.headers["retry-after"]).toBeDefined();
    expect((await alice.get(thumb)).statusCode).toBe(400);
  });

  it.skipIf(!hasPdfRenderer)("reports when the shared document queue is full", async () => {
    await app.extractor.drain();
    let release!: () => void;
    const gate = new Promise<void>((resolve) => (release = resolve));
    const jobs = Array.from({ length: 10 }, () => withDocumentTool(() => gate));
    try {
      const busy = await boris.get(`/api/attachments/${file}/thumbnail`);
      expect(busy.statusCode).toBe(503);
      expect(busy.headers["retry-after"]).toBeDefined();
      expect(fs.existsSync(pdfPageCacheDir(app.config.dataDir))).toBe(false);
    } finally {
      release();
      await Promise.all(jobs);
    }
  });

  it("cleans cached thumbnails when an attachment's page is permanently deleted", async () => {
    const dir = pdfPageCacheDir(app.config.dataDir);
    fs.mkdirSync(dir, { recursive: true });
    app.db.update(attachments).set({ pageCount: 1 }).where(eq(attachments.id, file)).run();
    fs.writeFileSync(path.join(dir, `v2-${file}-0-320.png`), "");
    fs.writeFileSync(path.join(dir, `${file}-40-320.none`), "");
    expect((await boris.delete(`/api/pages/${page}`)).statusCode).toBe(200);
    expect(fs.readdirSync(dir)).toEqual([`v2-${file}-0-320.png`]);
    expect((await boris.delete(`/api/pages/${page}/permanent`)).statusCode).toBe(200);
    expect(fs.readdirSync(dir)).toEqual([]);
  });
});

describe("quotes of files in pages", () => {
  const quote = (annotationId: string | null, text = "la variance mesure la dispersion") => ({
    type: "fileQuote",
    attrs: { attachmentId: file, annotationId, page: 2, quote: text, color: "yellow" },
  });

  it("lists the pages quoting each annotation, among those the caller can read", async () => {
    const id = randomUUID();
    await boris.put(url(id), highlight());
    const notes = await boris.createPage(space, "Fiche de révision");
    const content = { type: "doc", content: [{ type: "paragraph", content: [{ type: "text", text: "Résumé" }] }, quote(id), quote(null, "autre passage")] };
    expect((await boris.put(`/api/pages/${notes}/content`, { content })).statusCode).toBe(200);
    const mine = await alice.createPage(await alice.personalWorkspace(), "Mes notes");
    // Alice can read the file once its page is shared with her; her own page quotes it too.
    await share(alice, "viewer");
    expect((await alice.put(`/api/pages/${mine}/content`, { content: { type: "doc", content: [quote(id)] } })).statusCode).toBe(200);

    const refs = (await boris.get(`/api/attachments/${file}/references`)).json().references;
    expect(refs).toEqual([
      { annotationId: id, pages: [{ id: notes, title: "Fiche de révision", icon: null, workspaceId: space }] },
      { annotationId: null, pages: [expect.objectContaining({ id: notes })] },
    ]);
    // Boris's page is not shared with her (only the file's page is), nor her personal page with him.
    const hers = (await alice.get(`/api/attachments/${file}/references`)).json().references;
    expect(hers).toEqual([{ annotationId: id, pages: [expect.objectContaining({ id: mine, title: "Mes notes" })] }]);

    // Removing the quote, or trashing the page, takes it off the list.
    await boris.put(`/api/pages/${notes}/content`, { content: { type: "doc", content: [quote(null)] } });
    expect((await boris.get(`/api/attachments/${file}/references`)).json().references.map((r: { annotationId: string | null }) => r.annotationId)).toEqual([
      null,
    ]);
    await boris.delete(`/api/pages/${notes}`);
    expect((await boris.get(`/api/attachments/${file}/references`)).json().references).toEqual([]);
    expect((await eve.get(`/api/attachments/${file}/references`)).statusCode).toBe(404);
  });

  it("writes a quote as a Markdown quote with its page, and finds its text", async () => {
    const notes = await boris.createPage(space, "Fiche");
    await boris.put(`/api/pages/${notes}/content`, { content: { type: "doc", content: [quote(null, "la variance\nmesure la dispersion")] } });
    const { markdown } = (await boris.get(`/api/pages/${notes}/content`)).json();
    expect(markdown).toBe(`> la variance\n> mesure la dispersion ([p. 3](http://localhost:3000/api/attachments/${file}))`);
    const results = (await boris.get("/api/search?q=dispersion")).json().results as { id: string; file?: unknown }[];
    expect(results.some((r) => r.id === notes && !r.file)).toBe(true);
    // A quote must name its file.
    const bad = await boris.put(`/api/pages/${notes}/content`, { content: { type: "doc", content: [{ type: "fileQuote", attrs: { quote: "x" } }] } });
    expect(bad.statusCode).toBe(400);
  });
});

describe("search and live updates", () => {
  it("finds annotations by their quote and comment, for those who can read the file", async () => {
    const id = randomUUID();
    await boris.put(url(id), highlight({ comment: "Revoir l'exemple du lancer de dé" }));
    const found = (await boris.get("/api/search?q=lancer")).json().results;
    expect(found).toEqual([
      expect.objectContaining({ id: page, file: { id: file, name: "cours.pdf" }, annotation: { id, page: 2, kind: "highlight", color: "yellow" } }),
    ]);
    expect(found[0].snippet).toContain("\u0001lancer\u0002");
    expect((await boris.get("/api/search?q=variance&kind=file")).json().results[0].annotation.id).toBe(id);
    expect((await eve.get("/api/search?q=lancer")).json().results).toEqual([]);
    await boris.delete(url(id));
    expect((await boris.get("/api/search?q=lancer")).json().results).toEqual([]);
  });

  it("tells the people who can read the file that its annotations changed", async () => {
    const got = new Map<string, unknown[]>();
    const tab = (userId: string) => {
      const events: unknown[] = [];
      got.set(userId, events);
      app.liveEvents.connect(userId, {
        write: (chunk: string) => void events.push(JSON.parse(chunk.replace(/^data: /, ""))),
        end() {},
      } as unknown as ServerResponse);
      return events;
    };
    await share(alice, "viewer");
    app.liveEvents.flush();
    const aliceTab = tab(await alice.id());
    const eveTab = tab(await eve.id());
    const id = randomUUID();
    await boris.put(url(id), highlight());
    await boris.patch(url(id), { color: "green" });
    app.liveEvents.flush();
    // One hint, or two when the delivery timer fires between the two requests on a slow machine.
    expect(aliceTab.length).toBeGreaterThan(0);
    expect(new Set(aliceTab.map((event) => JSON.stringify(event)))).toEqual(new Set([JSON.stringify({ type: "annotations", attachmentId: file })]));
    expect(eveTab).toEqual([]);
  });
});
