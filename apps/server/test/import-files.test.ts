import fs from "node:fs";
import path from "node:path";
import { createHash, randomUUID } from "node:crypto";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { FastifyInstance, LightMyRequestResponse } from "fastify";
import yauzl from "yauzl";
import yazl from "yazl";
import { and, eq, isNull } from "drizzle-orm";
import { FILE_INTERCHANGE_MANIFEST, tIn, type FileImportJob } from "@nibloft/shared";
import { timeOrderedId } from "../src/audit.js";
import { attachments, databaseProperties, pages, surfaceHeads } from "../src/db/schema.js";
import { LINK_DEFAULTS, type ProseMirrorNode } from "../src/collab.js";
import { fileStore, uploadsDir } from "../src/files.js";
import { buildTree, cleanName, safeEntryPath } from "../src/import-files.js";
import { parseHtml } from "../src/html-in.js";
import { parseMarkdown, splitFrontMatter, titleHeading } from "../src/markdown-in.js";
import { mobileGeneration } from "../src/mobile/commands/generation.js";
import { patchPolicy } from "../src/policy.js";
import { storageUsage } from "../src/storage-quota.js";
import { Client, inviteUser, makeApp, setupAdmin } from "./helpers.js";
import { nextImportCompletion } from "./mobile-content-admin-fixtures.js";
import { bearer, signInDevice } from "./mobile-session-helpers.js";

// Longer limits: this file is known to stop at the usual ones when several test suites run on the machine at once.
vi.setConfig({ testTimeout: 60_000, hookTimeout: 60_000 });

let app: FastifyInstance;
let boris: Client;
let ws = "";

beforeEach(async () => {
  app = await makeApp((dataDir) => expect(fs.readdirSync(dataDir)).toEqual([]));
  // Match server startup, which checks the configured store before accepting requests.
  await fileStore(app.config.dataDir).check();
  boris = await setupAdmin(app);
  ws = await boris.personalWorkspace();
});
afterEach(async () => {
  vi.restoreAllMocks();
  await app.close();
  app.db.$client.close();
});

// A 1×1 PNG.
const PNG = Buffer.from(
  "89504e470d0a1a0a0000000d49484452000000010000000108060000001f15c4890000000d49444154789c6360000002000154a24f5d0000000049454e44ae426082",
  "hex",
);

function zip(entries: Record<string, string | Buffer>): Promise<Buffer> {
  const z = new yazl.ZipFile();
  for (const [name, data] of Object.entries(entries)) z.addBuffer(Buffer.isBuffer(data) ? data : Buffer.from(data), name);
  z.end();
  return new Promise((resolve) => {
    const chunks: Buffer[] = [];
    z.outputStream.on("data", (c: Buffer) => chunks.push(c));
    z.outputStream.on("end", () => resolve(Buffer.concat(chunks)));
  });
}

function form(fields: Record<string, string>, files: { name: string; data: Buffer | string }[], later: Record<string, string> = {}) {
  const boundary = "----nibloft-import";
  const parts: Buffer[] = [];
  const appendFields = (fields: Record<string, string>) => {
    for (const [k, v] of Object.entries(fields)) parts.push(Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="${k}"\r\n\r\n${v}\r\n`));
  };
  appendFields(fields);
  for (const f of files) {
    parts.push(
      Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="files"; filename="${f.name}"\r\nContent-Type: application/octet-stream\r\n\r\n`),
    );
    parts.push(Buffer.isBuffer(f.data) ? f.data : Buffer.from(f.data));
    parts.push(Buffer.from("\r\n"));
  }
  appendFields(later);
  parts.push(Buffer.from(`--${boundary}--\r\n`));
  return { body: Buffer.concat(parts), headers: { "content-type": `multipart/form-data; boundary=${boundary}` } };
}

async function runImport(files: { name: string; data: Buffer | string }[], fields: Record<string, string> = {}, who = boris, expected = "done") {
  const { body, headers } = form({ workspaceId: ws, ...fields }, files);
  const res = await who.request("POST", "/api/import/files", body, headers);
  expect(res.statusCode, res.body).toBe(200);
  for (let i = 0; i < 300; i++) {
    const { job } = (await who.get(`/api/import/files?workspaceId=${ws}`)).json();
    if (job.status !== "running") {
      if (expected === "done") expect(job.error).toBeNull();
      expect(job.status).toBe(expected);
      return job;
    }
    await new Promise((r) => setTimeout(r, 20));
  }
  throw new Error("import never finished");
}

const live = () =>
  app.db
    .select()
    .from(pages)
    .where(and(eq(pages.workspaceId, ws), isNull(pages.deletedAt)))
    .all();
const byTitle = (title: string) => live().find((p) => p.title === title)!;
const contentOf = (id: string) => app.db.select({ json: pages.contentJson }).from(pages).where(eq(pages.id, id)).get()!.json as ProseMirrorNode;
const find = (n: ProseMirrorNode, type: string): ProseMirrorNode[] => [...(n.type === type ? [n] : []), ...(n.content ?? []).flatMap((c) => find(c, type))];

const importPath = "/api/import/files";
const secretText = "Unpublished import body";
const PDF = Buffer.from("%PDF-1.6\n%%EOF\n");

function typedArchive(kind: "File" | "mixed") {
  const files: Record<string, string | Buffer> = {
    [FILE_INTERCHANGE_MANIFEST]: JSON.stringify({
      version: 1,
      files: [
        {
          page: "PDF.md",
          path: "PDF.pdf",
          title: "Pending PDF",
          filename: "PDF.pdf",
          size: PDF.length,
          sha256: createHash("sha256").update(PDF).digest("hex"),
        },
      ],
    }),
    "PDF.md": "---\npageType: file\n---\n",
    "PDF.pdf": PDF,
  };
  if (kind === "mixed") {
    const pageId = randomUUID();
    files["Board.md"] = "---\npageType: whiteboard\n---\n";
    files["Board.nibloft-surface.json"] = JSON.stringify({
      format: "nibloft-surface",
      version: 1,
      pageId,
      pageType: "whiteboard",
      title: "Pending board",
      exportedAt: "2026-01-05T12:00:00.000Z",
      scopes: [{ id: pageId, kind: "board", order: "a0", height: null, paper: null }],
      items: [],
    });
  }
  return zip(files);
}

function response<T>(res: LightMyRequestResponse, status = 200) {
  expect(res.statusCode, res.body).toBe(status);
  return res.json<T>();
}

async function teamImportFixture(device = false) {
  const member = await inviteUser(app, boris, { name: "Importer", email: "importer@example.test", password: "fixture-password" });
  const memberId = await member.id();
  const anon = new Client(app);
  const { secret } = response<{ secret: string }>(
    await boris.post("/api/admin/machine-keys", { name: "Import fixture", scope: { kind: "instance" }, actions: ["teams:write", "members:write"] }),
  );
  const machine = (method: string, route: string, body?: unknown) => anon.request(method, "/api/machine/v1" + route, body, bearer(secret));
  const { team } = response<{ team: { id: string } }>(await machine("POST", "/teams", { name: "Import team", ownerId: await boris.id() }), 201);
  const membership = `/teams/${team.id}/members/${memberId}`;
  const join = async () => response(await machine("PUT", membership, { role: "member" }), 201);
  await join();
  const space = async () =>
    response<{ workspace: { id: string } }>(await boris.post(`/api/teams/${team.id}/workspaces`, { name: "Import space" })).workspace.id;
  const workspaceId = await space();
  const access = device ? bearer((await signInDevice(anon, member)).access_token) : {};
  const actor = device ? anon : member;
  const start = (filename: string, data: string | Buffer, parentId?: string) => {
    const upload = form({ workspaceId, ...(parentId ? { parentId } : {}) }, [{ name: filename, data }]);
    return actor.post(importPath, upload.body, {
      ...upload.headers,
      ...access,
      ...(device ? { "idempotency-key": timeOrderedId(), "x-nibloft-generation": mobileGeneration(app.db) } : {}),
    });
  };
  const status = () => actor.request("GET", importPath + "?workspaceId=" + workspaceId, undefined, access);
  const poll = async () => response<{ job: FileImportJob }>(await status()).job;
  return {
    member,
    memberId,
    workspaceId,
    space,
    start,
    status,
    poll,
    join,
    grant: (role: "editor" | "viewer", id = workspaceId) => boris.put(`/api/workspaces/${id}/members`, { userId: memberId, role }),
    remove: async () => expect((await machine("DELETE", membership)).statusCode).toBe(204),
    usage: () => storageUsage(app.db, { kind: "team", id: team.id }),
  };
}

async function checkPausedImport(
  fixture: Awaited<ReturnType<typeof teamImportFixture>>,
  started: Promise<LightMyRequestResponse>,
  resume: () => void,
  change: () => Promise<void>,
  restoreReadAccess?: () => Promise<void>,
  /** Given when `change` waits for it too, and nothing in between can take its place. */
  ended?: Promise<void>,
) {
  try {
    expect(response<{ job: FileImportJob }>(await started).job.status).toBe("running");
    await change();
  } finally {
    const completion = ended ?? nextImportCompletion(app);
    resume();
    await completion;
  }
  await restoreReadAccess?.();
  expect(await fixture.poll()).toMatchObject({ status: "failed", errorCode: "not_found", report: { files: 0 } });
  expect(fixture.usage()).toEqual({ usedBytes: 0, reservedBytes: 0 });
  expect(app.db.select().from(attachments).all()).toEqual([]);
}

describe("import publication authorization", () => {
  it("stops a browser import before page creation when its team removes the editor, while personal work continues", async () => {
    const f = await teamImportFixture();
    response(await f.grant("editor"));
    const archive = await zip({ "Unpublished title.md": secretText });
    const open = yauzl.open;
    let resume!: () => void;
    const gate = new Promise<void>((resolve) => (resume = resolve));
    const opening = vi.spyOn(yauzl, "open").mockImplementation((...args) => {
      void gate.then(() => open(...args));
    });
    const personal = await f.member.personalWorkspace();
    await checkPausedImport(
      f,
      f.start("pending.zip", archive),
      resume,
      async () => {
        expect(opening).toHaveBeenCalledOnce();
        await f.remove();
        expect(response<{ error: string }>(await f.status(), 404).error).toBe("not_found");
        const upload = form({ workspaceId: personal }, [{ name: "Independent.txt", data: "Personal import body" }]);
        const personalCompletion = nextImportCompletion(app);
        response(await f.member.post(importPath, upload.body, upload.headers));
        await personalCompletion;
        expect(response<{ job: FileImportJob }>(await f.member.get(importPath + "?workspaceId=" + personal)).job.status).toBe("done");
      },
      async () => {
        expect(response<{ error: string }>(await f.status(), 404).error).toBe("not_found");
        await f.join();
        response(await f.grant("viewer"));
      },
    );
    expect(app.db.select().from(pages).where(eq(pages.workspaceId, f.workspaceId)).all()).toEqual([]);
    expect((await f.poll()).report.pages).toBe(0);
    expect((await f.start("pending.zip", archive)).statusCode).toBe(404);
  });

  it.each([
    { device: false, change: "downgrade the original page grant" },
    { device: true, change: "move the destination to a different workspace" },
    { device: true, change: "move the created page outside the destination" },
  ])("stops before publishing a document and its attachment if owners $change", async ({ device, change }) => {
    const f = await teamImportFixture(device);
    const parentId = await boris.createPage(f.workspaceId, "Destination");
    const share = (id: string, role: "viewer" | "editor") => boris.put(`/api/pages/${id}/shares`, { userId: f.memberId, role });
    response(await share(parentId, "editor"));
    const data = `<h1>Import shell</h1><p>${secretText}</p><p><img src="data:image/png;base64,${PNG.toString("base64")}"></p>`;
    const store = fileStore(app.config.dataDir);
    const put = store.putBuffer.bind(store);
    let resume!: () => void;
    const gate = new Promise<void>((resolve) => (resume = resolve));
    let stagedId: string | undefined;
    let staged!: () => void;
    const stored = new Promise<void>((resolve) => (staged = resolve));
    vi.spyOn(store, "putBuffer").mockImplementationOnce(async (...args) => {
      const size = await put(...args);
      stagedId = args[0];
      staged();
      await gate;
      return size;
    });
    let shellId = "";
    const ended = nextImportCompletion(app);
    await checkPausedImport(
      f,
      f.start("pending.html", data, parentId),
      resume,
      async () => {
        await Promise.race([stored, ended]);
        expect(stagedId ? "staged" : (await f.poll()).errorCode).toBe("staged");
        expect(f.usage()).toEqual({ usedBytes: 0, reservedBytes: PNG.length });
        expect((await boris.get(`/api/attachments/${stagedId}`)).statusCode).toBe(404);
        shellId = app.db.select().from(pages).where(eq(pages.parentId, parentId)).get()!.id;
        if (change === "downgrade the original page grant") {
          response(await share(shellId, "editor"));
          response(await share(parentId, "viewer"));
        } else if (change === "move the destination to a different workspace") {
          const other = await f.space();
          response(await f.grant("editor", other));
          response(await boris.post(`/api/pages/${parentId}/move`, { workspaceId: other, parentId: null }));
        } else {
          response(await f.grant("editor"));
          response(await boris.post(`/api/pages/${shellId}/move`, { parentId: null }));
        }
      },
      change === "move the destination to a different workspace"
        ? async () => {
            expect(response<{ error: string }>(await f.status(), 404).error).toBe("not_found");
            response(await boris.post(`/api/pages/${parentId}/move`, { workspaceId: f.workspaceId, parentId: null }));
          }
        : undefined,
      ended,
    );
    for (const reader of [boris, f.member]) {
      expect(response<{ markdown: string }>(await reader.get(`/api/pages/${shellId}/content`)).markdown).not.toContain(secretText);
    }
    expect((await boris.get(`/api/attachments/${stagedId}`)).statusCode).toBe(404);
    expect(await store.size(stagedId!)).toBeNull();
  });

  it.each(["File", "mixed"] as const)("rolls back a staged %s ZIP when the device user rejoins with viewer access", async (kind) => {
    const f = await teamImportFixture(true);
    response(await f.grant("editor"));
    response(await boris.put("/api/admin/settings", { pageTypes: { file: true, whiteboard: true } }));
    const archive = await typedArchive(kind);
    const store = fileStore(app.config.dataDir);
    const put = store.putFile.bind(store);
    let resume!: () => void;
    const gate = new Promise<void>((resolve) => (resume = resolve));
    let stagedId: string | undefined;
    let staged!: () => void;
    const stored = new Promise<void>((resolve) => (staged = resolve));
    vi.spyOn(store, "putFile").mockImplementationOnce(async (...args) => {
      const size = await put(...args);
      stagedId = args[0];
      staged();
      await gate;
      return size;
    });
    const ended = nextImportCompletion(app);
    const change = async () => {
      await Promise.race([stored, ended]);
      expect(stagedId ? "staged" : (await f.poll()).errorCode).toBe("staged");
      expect(f.usage()).toEqual({ usedBytes: 0, reservedBytes: PDF.length });
      await f.remove();
      await f.join();
      response(await f.grant("viewer"));
    };
    await checkPausedImport(f, f.start("pending.zip", archive), resume, change, undefined, ended);
    expect(app.db.select().from(pages).where(eq(pages.workspaceId, f.workspaceId)).all()).toEqual([]);
    expect(app.db.select().from(surfaceHeads).all()).toEqual([]);
    expect(await store.size(stagedId!)).toBeNull();
  });
});

describe("import from files", () => {
  it.each(["File", "mixed", "Markdown"] as const)("imports a %s ZIP as the first upload on a fresh instance", async (kind) => {
    response(await boris.put("/api/admin/settings", { pageTypes: { file: true, whiteboard: true } }));
    expect(fs.readdirSync(uploadsDir(app.config.dataDir))).toEqual([]);
    const markdown = kind === "Markdown";
    const archive = markdown ? await zip({ "Note.md": "# Note\n\n![Photo](photo.png)", "photo.png": PNG }) : await typedArchive(kind);
    const job = await runImport([{ name: "first.zip", data: archive }]);
    expect(job.report.files).toBe(1);
    const stored = app.db.select().from(attachments).all();
    expect(stored).toEqual([expect.objectContaining({ filename: markdown ? "photo.png" : "PDF.pdf" })]);
    const { id, pageId } = stored[0]!;
    if (markdown) expect(find(contentOf(pageId), "image")[0]?.attrs?.src).toBe(`/api/attachments/${id}`);
    else expect(live().find((page) => page.id === pageId)).toMatchObject({ pageType: "file", ...(kind === "File" && { parentId: null }) });
    if (kind === "mixed") expect(live().some(({ pageType }) => pageType === "whiteboard")).toBe(true);
    const original = await boris.get(`/api/attachments/${id}`);
    expect(original.statusCode).toBe(200);
    expect(original.rawPayload).toEqual(markdown ? PNG : PDF);
    expect(fs.readdirSync(uploadsDir(app.config.dataDir))).toEqual([id]);
  });

  it.each(["linked archive image", "unlinked archive image", "embedded HTML image"])("preserves existing bytes and retries a rejected %s", async (kind) => {
    const scope = { kind: "instance" } as const;
    const seeded = await zip({ "Previous.md": "# Previous\n\n![Photo](old.png)", "old.png": PNG });
    await runImport([{ name: "previous.zip", data: seeded }]);
    const original = app.db.select().from(attachments).get()!;
    const account = { kind: "account", id: await boris.id() } as const;
    patchPolicy(app.db, account, 0, { limits: { storageBytes: PNG.length } });
    const upload =
      kind === "embedded HTML image"
        ? { name: "Home.html", data: `<html><body><img src="data:image/png;base64,${PNG.toString("base64")}"></body></html>` }
        : {
            name: "vault.zip",
            data: await zip({
              "Vault/Home.md": kind === "linked archive image" ? "# Home\n\n![[photo.png]]" : "# Home\n\nAn unlinked photo",
              "Vault/photo.png": PNG,
            }),
          };
    const failed = await runImport([upload], {}, boris, "failed");
    expect(failed).toMatchObject({ errorCode: "storage_limit", error: tIn("fr", "policy.storageLimit"), report: { files: 0 } });
    expect(app.db.select().from(attachments).all()).toEqual([expect.objectContaining({ id: original.id })]);
    const store = fileStore(app.config.dataDir);
    const storedIds: string[] = [];
    for await (const { id } of store.list()) storedIds.push(id);
    expect(storedIds).toEqual([original.id]);
    expect(storageUsage(app.db, account)).toEqual({ usedBytes: PNG.length, reservedBytes: 0 });
    expect(storageUsage(app.db, scope)).toEqual({ usedBytes: PNG.length, reservedBytes: 0 });

    expect((await boris.post(`/api/import/files/${failed.id}/undo`)).statusCode).toBe(200);
    await runImport([{ name: "text.md", data: "# Text only\n\nThis still imports." }]);
    patchPolicy(app.db, account, 1, { limits: { storageBytes: PNG.length * 2 } });
    const retried = await runImport([upload]);
    expect(retried.report.files).toBe(1);
    for (const { id } of app.db.select().from(attachments).all()) expect(await store.read(id)).toEqual(PNG);
    expect(storageUsage(app.db, account)).toEqual({ usedBytes: PNG.length * 2, reservedBytes: 0 });
    expect(storageUsage(app.db, scope)).toEqual({ usedBytes: PNG.length * 2, reservedBytes: 0 });
  });

  it.each(["workspaceId", "parentId"])("rejects a %s field after a file without starting an import", async (field) => {
    const parent = await boris.createPage(ws, "Archives");
    const before = live();
    const { body, headers } = form({ workspaceId: ws, parentId: parent }, [{ name: "note.md", data: "# Note" }], {
      [field]: field === "workspaceId" ? ws : parent,
    });
    const res = await boris.request("POST", "/api/import/files", body, headers);
    expect(res.statusCode, res.body).toBe(400);
    expect(res.json().error).toBe("import_target_order");
    expect((await boris.get(`/api/import/files?workspaceId=${ws}`)).json().job).toBeNull();
    expect(live()).toEqual(before);
    expect(app.db.select().from(attachments).all()).toEqual([]);
    expect(fs.readdirSync(path.join(app.config.dataDir, "tmp"))).toEqual([]);
  });

  it("imports a folder of notes: subpages, wiki links, images and callouts", async () => {
    const vault = await zip({
      "Vault/Home.md":
        "---\ntags: [projet, perso]\n---\n# Home\n\nSee [[Plan]] and [[Plan|the plan]].\n\n![[photo.png]]\n\n> [!warning] Attention\n> Bientôt.\n\nUn ==surligné== et %%caché%% texte.",
      "Vault/Projects/Plan.md": "Back to [home](../Home.md).\n\n- [ ] faire\n- [x] fait",
      "Vault/Projects/Projects.md": "Note du dossier",
      "Vault/attachments/photo.png": PNG,
      "Vault/attachments/unused.pdf": "%PDF-1.4",
      "Vault/.obsidian/app.json": "{}",
    });
    const job = await runImport([{ name: "Vault.zip", data: vault }]);
    expect(job.report).toMatchObject({ pages: 5, files: 2 });

    const root = byTitle("Vault");
    const home = byTitle("Home");
    const projects = byTitle("Projects");
    const plan = byTitle("Plan");
    expect(root.parentId).toBeNull();
    expect(home.parentId).toBe(root.id);
    expect(plan.parentId).toBe(projects.id);
    // The settings folder of the notes app is left out.
    expect(live().some((p) => p.title === ".obsidian" || p.title === "app")).toBe(false);

    const doc = contentOf(home.id);
    // The first heading is the title; the tags come first.
    expect(doc.content![0]).toMatchObject({ type: "paragraph", content: [{ text: "#projet #perso" }] });
    expect(find(doc, "pageLink").map((n) => n.attrs!.pageId)).toEqual([plan.id, plan.id]);
    const image = find(doc, "image")[0]!;
    expect(image.attrs!.src).toMatch(/^\/api\/attachments\//);
    const file = app.db
      .select()
      .from(attachments)
      .where(eq(attachments.id, String(image.attrs!.src).split("/").pop()!))
      .get()!;
    expect(file).toMatchObject({ pageId: home.id, filename: "photo.png", mimeType: "image/png" });
    expect(find(doc, "callout")[0]).toMatchObject({ attrs: { emoji: "⚠️" } });
    // ==text== is a highlight (text colours), %%comments%% are dropped.
    const last = doc.content!.at(-1)!;
    expect(last.content!.map((n) => n.text).join("")).toBe("Un surligné et  texte.");
    expect(last.content!.find((n) => n.text === "surligné")!.marks).toEqual([{ type: "highlight", attrs: { color: "yellow" } }]);

    expect(find(contentOf(plan.id), "pageLink")[0]!.attrs!.pageId).toBe(home.id);
    expect(find(contentOf(plan.id), "taskItem").map((n) => n.attrs!.checked)).toEqual([false, true]);
    // The folder note is the folder's page.
    expect(JSON.stringify(contentOf(projects.id))).toContain("Note du dossier");
    // A file no page shows goes at the end of its folder's page.
    expect(find(contentOf(byTitle("attachments").id), "fileAttachment")[0]!.attrs!.name).toBe("unused.pdf");
  });

  it("keeps the # of names such as C#: in titles, and in links to those pages", async () => {
    const notes = await zip({
      "Notes/C#.md": "# C#\n\nSharp",
      "Notes/C.md": "# C\n\n## Pointers",
      "Notes/F.md": "---\ntitle: F#\n---\n[[C#]] [[C#Pointers]] [[C]] [a](C%23.md) [b](C#.md) [c](C.md#pointers)",
    });
    await runImport([{ name: "Notes.zip", data: notes }]);
    const sharp = byTitle("C#");
    const c = byTitle("C");
    expect(find(contentOf(sharp.id), "text").map((n) => n.text)).toEqual(["Sharp"]);
    expect(find(contentOf(byTitle("F#").id), "pageLink").map((n) => n.attrs!.pageId)).toEqual([sharp.id, c.id, c.id, sharp.id, sharp.id, c.id]);
  });

  const textIn = (n: ProseMirrorNode): string => (n.type === "hardBreak" ? "\n" : (n.text ?? (n.content ?? []).map(textIn).join("")));
  const depthIn = (n: ProseMirrorNode): number => 1 + Math.max(0, ...(n.content ?? []).map(depthIn));
  const blockTexts = (n: ProseMirrorNode): string[] =>
    n.type === "paragraph" || n.type === "codeBlock" || n.type === "heading" || n.type === "detailsSummary"
      ? [textIn(n)]
      : (n.content ?? []).flatMap(blockTexts);

  it("keeps the whole of a document nested deeper than a page goes, and everything after it", async () => {
    const levels = Array.from({ length: 30 }, (_, i) => i + 1);
    const list = levels.map((n) => `${"  ".repeat(n - 1)}- level ${n}`).join("\n");
    const toggles = `${levels.map((n) => `<details>\n<summary>level ${n}</summary>\n`).join("\n")}\ninside\n${"\n</details>\n".repeat(30)}`;
    const tabs = `${levels.map((n) => `<!-- tabs -->\n<!-- tab -->\n#### level ${n}\n`).join("\n")}\ninside\n${"\n<!-- /tabs -->\n".repeat(30)}`;
    const html = `${levels.map((n) => `<ul><li>level ${n}`).join("")}${"</li></ul>".repeat(30)}<h2>After</h2><p>the end</p>`;
    const after = "\n\n## After\n\n- [x] done\n\nthe end";
    const job = await runImport([
      { name: "list.md", data: list + after },
      { name: "toggles.md", data: toggles + after },
      { name: "tabs.md", data: tabs + after },
      { name: "page.html", data: html },
    ]);

    const outline = contentOf(byTitle("list").id);
    expect(outline.content!.map((n) => n.type)).toEqual(["bulletList", "heading", "taskList", "paragraph"]);
    expect(find(outline, "bulletList")).toHaveLength(24);
    // Past the deepest level, each item is a line with its marker, indented as it was.
    expect(blockTexts(outline)).toEqual([
      ...levels.slice(0, 24).map((n) => `level ${n}`),
      "- level 25",
      "  - level 26",
      "    - level 27",
      "      - level 28",
      "        - level 29",
      "          - level 30",
      "After",
      "done",
      "the end",
    ]);
    for (const name of ["toggles", "tabs", "page"]) {
      const doc = contentOf(byTitle(name).id);
      const said = [...JSON.stringify(doc).matchAll(/level (\d+)/g)].map((m) => Number(m[1]));
      expect(
        said.sort((a, b) => a - b),
        name,
      ).toEqual(levels);
      expect(depthIn(doc), name).toBeLessThanOrEqual(51);
      expect(blockTexts(doc).slice(name === "page" ? -2 : -3), name).toEqual(name === "page" ? ["After", "the end"] : ["After", "done", "the end"]);
    }
    // The report says where, and what became plain text.
    expect(job.report.details.truncated).toContainEqual({
      where: "list.md",
      item: "- level 25 - level 26 - level 27 - level 28 - level 29",
      info: "Texte brut",
    });
    expect(job.report.details.truncated.map((d: { where: string }) => d.where)).toEqual(["list.md", "toggles.md", "tabs.md", "page.html"]);
  });

  it("answers others between the files of an import", async () => {
    const notes = await zip(Object.fromEntries(Array.from({ length: 60 }, (_, i) => [`n${i}.md`, `note ${i}`])));
    const seen = new Set<number>();
    const importing = runImport([{ name: "Notes.zip", data: notes }]);
    let running = true;
    void importing.finally(() => (running = false));
    while (running) {
      await new Promise((resolve) => setImmediate(resolve));
      const { job } = (await boris.get(`/api/import/files?workspaceId=${ws}`)).json();
      if (job?.phase === "content" && job.status === "running") seen.add(job.done);
    }
    await importing;
    expect(seen.size).toBeGreaterThan(3);
  });

  it("keeps the text of tabs nested deeper than a page of HTML is read", () => {
    const levels = Array.from({ length: 100 }, (_, i) => `tab ${i} text`);
    const open = levels.map((text) => `<div data-tabs-block><div data-tabs-panel data-title="t"><div data-tabs-content>${text}`).join("");
    const text = textIn(parseHtml(open + "</div></div></div>".repeat(100)).doc);
    expect(levels.filter((level) => !text.includes(level))).toEqual([]);
  });

  it("keeps lists of other kinds, tables, quotes and pictures past the deepest level", () => {
    const nested = (inner: string) => `${"<ul><li>x".repeat(24)}${inner}${"</li></ul>".repeat(24)}`;
    const deep = (inner: string) => {
      const [list] = parseHtml(nested(inner)).doc.content!;
      let item = list!.content![0]!;
      while (item.content![1]?.type === "bulletList") item = item.content![1]!.content![0]!;
      return item.content!.slice(1);
    };
    const line = (text: string) => ({ type: "paragraph", content: [{ type: "text", text }] });
    expect(deep('<ol start="3"><li>a<ul><li>b</li></ul></li><li>c</li></ol>').map(textIn)).toEqual(["3. a", "  - b", "4. c"]);
    expect(deep('<ul><li><input type="checkbox" checked>a</li><li><input type="checkbox">b</li></ul>').map(textIn)).toEqual(["- [x] a", "- [ ] b"]);
    expect(deep("<table><tr><td>a</td><td>b</td></tr></table>")).toEqual([line("a"), line("b")]);
    expect(deep('<blockquote><p>a</p><img src="https://example.com/a.png"></blockquote>')).toEqual([
      line("a"),
      { type: "image", attrs: { src: "https://example.com/a.png", alt: null } },
    ]);
  });

  it("keeps what is past the size of a page as plain text, and a file too long to read as a file", async () => {
    const wide = `|${" a |".repeat(200)}\n|${" --- |".repeat(200)}\n${`|${" b |".repeat(200)}\n`.repeat(200)}`;
    const many = Array.from({ length: 60_000 }, (_, i) => `p${i}`).join("\n\n");
    const tooMany = Array.from({ length: 150_000 }, (_, i) => `p${i}`).join("\n\n");
    const job = await runImport([
      { name: "table.md", data: `before\n\n${wide}\n\n**after**` },
      { name: "many.txt", data: many },
      { name: "long.txt", data: `${"a line of text\n".repeat(400_000)}the end` },
      { name: "more.md", data: tooMany },
      { name: "tags.html", data: `<title>tags</title>${"<p>x</p>".repeat(200_000)}` },
    ]);
    const table = contentOf(byTitle("table").id);
    expect(table.content!.map((n) => n.type)).toEqual(["paragraph", "codeBlock", "paragraph"]);
    expect(textIn(table.content![1]!).match(/b/g)).toHaveLength(40_000);
    expect(table.content![2]!.content![0]!.marks).toEqual([{ type: "bold" }]);

    const paragraphs = contentOf(byTitle("many").id).content!;
    expect(paragraphs.length).toBeGreaterThan(49_000);
    expect(paragraphs.flatMap((n) => textIn(n).split("\n\n"))).toEqual(many.split("\n\n"));

    const attached = find(contentOf(byTitle("long").id), "fileAttachment");
    expect(attached.map((n) => n.attrs!.name)).toEqual(["long.txt"]);

    // More text past the size of a page than is quick to open: its beginning, and the file itself.
    const more = contentOf(byTitle("more").id).content!;
    expect(more.slice(-2).map((n) => [n.type, n.attrs!.name])).toEqual([
      ["codeBlock", undefined],
      ["fileAttachment", "more.md"],
    ]);
    const shown = more.slice(0, -1).flatMap((n) => textIn(n).split("\n\n"));
    expect(shown).toEqual(tooMany.split("\n\n").slice(0, shown.length));
    expect(textIn(more.at(-2)!).length).toBeGreaterThan(190_000);
    expect(textIn(more.at(-2)!).length).toBeLessThanOrEqual(200_000);
    const store = fileStore(app.config.dataDir);
    const kept = app.db
      .select()
      .from(attachments)
      .where(eq(attachments.pageId, byTitle("more").id))
      .get()!;
    expect(kept.size).toBe(tooMany.length);
    expect(await store.size(kept.id)).toBe(tooMany.length);
    // A file of very many tags is read up to a number of them, which bounds the memory it takes.
    expect(find(contentOf(byTitle("tags").id), "fileAttachment").map((n) => n.attrs!.name)).toEqual(["tags.html"]);
    expect(job.report.details.truncated.map((d: { where: string; info?: string }) => [d.where, d.info])).toEqual([
      ["table.md", "Texte brut"],
      ["many.txt", "Texte brut"],
      ["long.txt", "Texte brut"],
      ["long.txt", undefined],
      ["more.md", "Texte brut"],
      ["more.md", undefined],
      ["tags.html", "Texte brut"],
      ["tags.html", undefined],
    ]);
  });

  it("keeps what Markdown writes that a page has no place for", () => {
    const read = (text: string) => parseMarkdown(text, { links: { page: () => null, file: () => null } });
    // Cells past the last column, as an unescaped "|" makes.
    expect(find(read("| a | b |\n|---|---|\n| 1 | x|y | z |\n| 2 | 3 | |"), "tableCell").map(textIn)).toEqual(["1", "x | y | z", "2", "3"]);
    // An image or a link with no text.
    expect(textIn(read("see ![](missing.png) and ![](https://example.com/a.png)"))).toBe("see missing.png and https://example.com/a.png");
    const title = "t".repeat(300);
    expect(textIn(read(`<!-- tabs -->\n<!-- tab -->\n#### ${title}\n\nbody\n<!-- /tabs -->`))).toBe(`${title}body`);
    const latex = "x+".repeat(6000);
    expect(read(`$$\n${latex}\n$$\n\nafter`).content).toMatchObject([
      { type: "codeBlock", attrs: { language: "latex" }, content: [{ text: latex }] },
      { type: "paragraph" },
    ]);
  });

  it("turns a CSV beside a folder into a database whose rows get their pages", async () => {
    const id = "0123456789abcdef0123456789abcdef";
    const exp = await zip({
      [`Projets ${id}.md`]: `# Projets\n\n[Tâches](Projets%20${id}/T%C3%A2ches%20${id}.csv)`,
      [`Projets ${id}/Tâches ${id}.csv`]: "Nom,Statut,Points,Fait\nÉcrire,En cours,3,Oui\nRelire,À faire,5,Non\n",
      [`Projets ${id}/Tâches ${id}_all.csv`]: "Nom,Statut,Points,Fait\nÉcrire,En cours,3,Oui\nRelire,À faire,5,Non\nPublier,À faire,1,Non\n",
      [`Projets ${id}/Tâches ${id}/Écrire ${id.replace(/0/g, "1")}.md`]: "# Écrire\n\nStatut: En cours\n\nLe brouillon est prêt.",
    });
    const job = await runImport([{ name: "Export-123.zip", data: exp }]);
    expect(job.report).toMatchObject({ pages: 1, databases: 1, rows: 3 });
    const projets = byTitle("Projets");
    // The archive holds one page: no page named after the archive.
    expect(projets.parentId).toBeNull();
    const db = byTitle("Tâches");
    expect(db).toMatchObject({ kind: "database", parentId: projets.id });
    const columns = app.db.select().from(databaseProperties).where(eq(databaseProperties.databaseId, db.id)).all();
    expect(columns.map((c) => [c.name, c.type])).toEqual([
      ["Nom", "title"],
      ["Statut", "text"],
      ["Points", "number"],
      ["Fait", "checkbox"],
    ]);
    const rows = live().filter((p) => p.parentId === db.id);
    expect(rows.map((r) => r.title).sort()).toEqual(["Publier", "Relire", "Écrire"]);
    const write = rows.find((r) => r.title === "Écrire")!;
    expect(write.kind).toBe("row");
    expect(JSON.stringify(contentOf(write.id))).toContain("Le brouillon est prêt.");
    expect(find(contentOf(projets.id), "pageLink")[0]!.attrs!.pageId).toBe(db.id);
  });

  it("keeps every cell of a CSV: without a column name, under a name used twice, past the last column", async () => {
    const wide = 1200;
    const job = await runImport([
      { name: "odd.csv", data: `Name,Tag,,Tag,,Name\nada,x,1,y,,z,extra\nbob,,2,${"w".repeat(20_001)}\n${"t".repeat(600)},\n` },
      {
        name: "wide.csv",
        data: `Name,${Array.from({ length: wide }, (_, i) => `c${i}`).join(",")}\nada,${Array.from({ length: wide }, (_, i) => `v${i}`).join(",")}`,
      },
    ]);
    const table = (title: string) => {
      const id = byTitle(title).id;
      const columns = app.db.select().from(databaseProperties).where(eq(databaseProperties.databaseId, id)).orderBy(databaseProperties.position).all();
      const rows = live()
        .filter((p) => p.parentId === id)
        .sort((a, b) => a.position - b.position);
      return { columns: columns.map((c) => [c.name, c.type]), rows: rows.map((r) => [r.title, ...columns.slice(1).map((c) => r.props?.[c.id])]) };
    };
    const odd = table("odd");
    expect(odd.columns).toEqual([
      ["Name", "title"],
      ["Tag", "text"],
      ["#3", "number"],
      ["Tag (2)", "text"],
      ["Name (2)", "text"],
      ["#7", "text"],
    ]);
    expect(odd.rows.slice(0, 2)).toEqual([
      ["ada", "x", 1, "y", "z", "extra"],
      ["bob", undefined, 2, "w".repeat(20_000), undefined, undefined],
    ]);
    const many = table("wide");
    expect(many.columns).toHaveLength(1002);
    expect(many.columns.at(-1)).toEqual(["#1002…", "text"]);
    expect(String(many.rows[0]!.at(-1)).split("\n")).toEqual(Array.from({ length: 200 }, (_, i) => `c${1000 + i}: v${1000 + i}`));
    // Cells cut at the longest a column takes, and the columns put together, are named.
    expect(job.report.details.truncated).toEqual([
      { where: "odd.csv", item: "bob › Tag (2)" },
      { where: "odd.csv", item: `${"t".repeat(80)} › Name` },
      { where: "wide.csv", item: "#1002…", info: "Texte brut" },
    ]);
  });

  it("gives columns names of their own when they are alike past the longest name a column takes", async () => {
    const name = "c".repeat(150);
    await runImport([{ name: "alike.csv", data: `Name,${name},${name},${name}x\nada,1,2,3` }]);
    const id = byTitle("alike").id;
    const columns = app.db.select().from(databaseProperties).where(eq(databaseProperties.databaseId, id)).orderBy(databaseProperties.position).all();
    expect(columns.map((c) => c.name)).toEqual(["Name", "c".repeat(100), `${"c".repeat(90)} (2)`, `${"c".repeat(90)} (3)`]);
  });

  it("refuses a cell longer than its column takes in an import into a database, by its name", async () => {
    const database = (await boris.post("/api/databases", { workspaceId: ws, title: "Places" })).json().database.id;
    const send = (length: number) => boris.post(`/api/databases/${database}/import`, { csv: `Name,Note\nada,x\nbob,${"w".repeat(length)}` });
    const refused = await send(20_001);
    expect(refused.statusCode).toBe(400);
    expect(refused.json()).toMatchObject({ error: "cell_too_long", message: tIn("fr", "error.badContent", { reason: "bob › Note: 20001 > 20000" }) });
    expect(live().filter((p) => p.parentId === database)).toEqual([]);
    expect((await send(20_000)).json()).toMatchObject({ imported: 2 });
  });

  it("names the columns an import into a database leaves out: a name used twice, and no name", async () => {
    const database = (await boris.post("/api/databases", { workspaceId: ws, title: "Places" })).json().database.id;
    const send = async (csv: string, createColumns = true) => (await boris.post(`/api/databases/${database}/import`, { csv, createColumns })).json();
    const long = "c".repeat(150);
    expect(await send(`Name,Note,note,,${long},${long}\nada,first,second,third,fourth,fifth,sixth`)).toEqual({
      imported: 1,
      createdColumns: ["Note", "c".repeat(100)],
      ignoredColumns: ["note", "#4", long, "#7"],
    });
    expect(await send("Name,Note,Note,,Other\nbob,first,second,third,fourth", false)).toEqual({
      imported: 1,
      createdColumns: [],
      ignoredColumns: ["Note", "#4", "Other"],
    });
    const { properties, rows } = (await boris.get(`/api/databases/${database}`)).json().database;
    const note = properties.find((p: { name: string }) => p.name === "Note").id;
    expect(rows.map((row: { values: Record<string, unknown> }) => row.values[note])).toEqual(["first", "first"]);
  });

  it("imports HTML pages and loose Markdown files at the place chosen", async () => {
    const parent = await boris.createPage(ws, "Archives");
    const html = `<html><head><title>x</title></head><body><article><header><div class="page-header-icon"><span class="icon">🎯</span></div><h1 class="page-title">Objectifs</h1></header>
      <div class="page-body"><p>Du <strong>gras</strong> et <a href="https://example.com">un lien</a>.</p>
      <figure class="callout"><div><span class="icon">💡</span></div><div>Une idée</div></figure>
      <ul class="to-do-list"><li><div class="checkbox checkbox-on"></div> <span>Fait</span></li><li><div class="checkbox checkbox-off"></div> <span>À faire</span></li></ul>
      <pre><code class="language-js">const a = 1 &lt; 2;</code></pre><script>alert(1)</script>
      <p><a href="javascript:alert(1)">piège</a><img src="data:image/png;base64,${PNG.toString("base64")}"></p></div></article></body></html>`;
    const job = await runImport(
      [
        { name: "objectifs.html", data: html },
        { name: "note.md", data: "# Note\n\nVoir [objectifs](objectifs.html)." },
      ],
      { parentId: parent },
    );
    expect(job.report.pages).toBe(2);
    const page = byTitle("Objectifs");
    expect(page).toMatchObject({ parentId: parent, icon: "🎯" });
    const doc = contentOf(page.id);
    // A link has everything the editor writes with one.
    expect(find(doc, "text").find((n) => n.text === "un lien")!.marks).toEqual([{ type: "link", attrs: { ...LINK_DEFAULTS, href: "https://example.com" } }]);
    expect(find(doc, "callout")[0]).toMatchObject({ attrs: { emoji: "💡" } });
    expect(find(doc, "taskItem").map((n) => n.attrs!.checked)).toEqual([true, false]);
    expect(find(doc, "codeBlock")[0]).toMatchObject({ attrs: { language: "js" }, content: [{ text: "const a = 1 < 2;" }] });
    expect(JSON.stringify(doc)).not.toContain("alert");
    expect(String(find(doc, "image")[0]!.attrs!.src)).toMatch(/^\/api\/attachments\//);
    expect(find(contentOf(byTitle("Note").id), "pageLink")[0]!.attrs!.pageId).toBe(page.id);
  });

  it("imports a Word document with its headings, lists and images", async () => {
    const docx = await zip({
      "[Content_Types].xml":
        '<?xml version="1.0"?><Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types"><Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/><Default Extension="xml" ContentType="application/xml"/><Default Extension="png" ContentType="image/png"/><Override PartName="/word/document.xml" ContentType="application/vnd.openxmlformats-officedocument.wordprocessingml.document.main+xml"/></Types>',
      "_rels/.rels":
        '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="word/document.xml"/></Relationships>',
      "word/_rels/document.xml.rels":
        '<?xml version="1.0"?><Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships"><Relationship Id="rImg" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/image" Target="media/a.png"/><Relationship Id="rSt" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/></Relationships>',
      "word/styles.xml":
        '<?xml version="1.0"?><w:styles xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main"><w:style w:type="paragraph" w:styleId="Heading1"><w:name w:val="heading 1"/></w:style></w:styles>',
      "word/media/a.png": PNG,
      "word/document.xml": `<?xml version="1.0"?><w:document xmlns:w="http://schemas.openxmlformats.org/wordprocessingml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships" xmlns:wp="http://schemas.openxmlformats.org/drawingml/2006/wordprocessingDrawing" xmlns:a="http://schemas.openxmlformats.org/drawingml/2006/main" xmlns:pic="http://schemas.openxmlformats.org/drawingml/2006/picture"><w:body>
        <w:p><w:pPr><w:pStyle w:val="Heading1"/></w:pPr><w:r><w:t>Compte rendu</w:t></w:r></w:p>
        <w:p><w:r><w:t xml:space="preserve">Texte </w:t></w:r><w:r><w:rPr><w:b/></w:rPr><w:t>important</w:t></w:r></w:p>
        <w:p><w:r><w:drawing><wp:inline><wp:docPr id="1" name="a"/><a:graphic><a:graphicData uri="http://schemas.openxmlformats.org/drawingml/2006/picture"><pic:pic><pic:blipFill><a:blip r:embed="rImg"/></pic:blipFill></pic:pic></a:graphicData></a:graphic></wp:inline></w:drawing></w:r></w:p>
      </w:body></w:document>`,
    });
    await runImport([{ name: "Réunion.docx", data: docx }]);
    const page = byTitle("Réunion");
    const doc = contentOf(page.id);
    expect(find(doc, "heading")[0]).toMatchObject({ content: [{ text: "Compte rendu" }] });
    expect(find(doc, "paragraph")[0]!.content).toEqual([
      { type: "text", text: "Texte " },
      { type: "text", text: "important", marks: [{ type: "bold" }] },
    ]);
    expect(String(find(doc, "image")[0]!.attrs!.src)).toMatch(/^\/api\/attachments\//);
  });

  it.each([false, true])("rejects oversized Word entries before page creation (in ZIP: %s)", async (nested) => {
    // Lower the configured limit so a small, ordinary XML part can exercise preflight.
    app.config.maxUploadMb = 0.001;
    const docx = await zip({ "word/document.xml": `<document>${"Some text. ".repeat(120)}</document>` });
    const files = nested ? [{ name: "Folder.zip", data: await zip({ "Notes.docx": docx }) }] : [{ name: "Notes.docx", data: docx }];
    const before = live();
    const job = await runImport([{ name: "note.md", data: "# Note" }, ...files], {}, boris, "failed");
    expect(job.phase).toBe("read");
    expect(job.error).toContain("Notes.docx dépasse la taille maximale");
    expect(live()).toEqual(before);
    expect(app.db.select().from(attachments).all()).toEqual([]);
  });

  it("stops a ZIP when its expanded files reach the import limit", async () => {
    await app.close();
    app = await makeApp(undefined, { IMPORT_MAX_MB: "0.001" });
    boris = await setupAdmin(app);
    ws = await boris.personalWorkspace();
    const data = await zip({ "one.md": "First note. ".repeat(200), "two.md": "Second note. ".repeat(200) });
    const before = live();
    const job = await runImport([{ name: "Notes.zip", data }], {}, boris, "failed");
    expect(job.error).toContain("Une fois décompressés");
    expect(live()).toEqual(before);
  });

  it("leaves out paths going outside the archive, and undoes the import", async () => {
    await runImport([{ name: "a.md", data: "A" }]);
    // yazl refuses unsafe names: the entry is renamed in the archive's bytes (names aren't covered by checksums).
    const raw = await zip({ "x/ok.md": "ok", zzzzzzzzzzzzz: "non" });
    const z2 = Buffer.from(raw.toString("latin1").replaceAll("zzzzzzzzzzzzz", "../../evil.md"), "latin1");
    const job2 = await runImport([{ name: "lot2.zip", data: z2 }]);
    expect(job2.report.notes.unsafePath).toBe(1);
    expect(live().some((p) => p.title === "evil")).toBe(false);

    const before = live().length;
    const res = await boris.post(`/api/import/files/${job2.id}/undo`);
    expect(res.statusCode).toBe(200);
    expect(res.json().job.undone).toBe(true);
    expect(live().length).toBeLessThan(before);
    expect(live().some((p) => p.title === "x")).toBe(false);
    expect(live().some((p) => p.title === "a")).toBe(true);
  });

  it("is refused to people who can't add pages to the space", async () => {
    const shared = (await boris.post("/api/workspaces", { name: "Équipe" })).json().workspace.id;
    const lea = await inviteUser(app, boris, { name: "Léa", email: "lea@example.com", password: "motdepasse-lea" });
    const leaId = await lea.id();
    await boris.post(`/api/workspaces/${shared}/members`, { userId: leaId, role: "viewer" });
    const { body, headers } = form({ workspaceId: shared }, [{ name: "a.md", data: "x" }]);
    const res = await lea.request("POST", "/api/import/files", body, headers);
    expect(res.statusCode).toBe(404);
  });
});

describe("converters", () => {
  it("reads front matter", () => {
    expect(splitFrontMatter('---\ntitle: "Mon titre"\ntags:\n  - a\n  - b\nicon: 🎯\n---\ncorps').data).toEqual({
      title: "Mon titre",
      tags: ["a", "b"],
      icon: "🎯",
    });
    expect(splitFrontMatter("pas de front matter").body).toBe("pas de front matter");
  });

  it("closes a heading only with signs that follow a space, as CommonMark does", () => {
    const text = (line: string) =>
      parseMarkdown(line)
        .content![0]!.content?.map((n) => n.text)
        .join("");
    for (const [written, read] of [
      ["C#", "C#"],
      ["C #", "C"],
      ["C \\#", "C #"],
      ["C \\##", "C ##"],
      ["A# ##", "A#"],
      ["F# and C#", "F# and C#"],
      ["Title ##  ", "Title"],
    ] as const) {
      expect(titleHeading(`# ${written}`), written).toBe(read);
      for (const level of ["#", "##", "######"]) expect(text(`${level} ${written}`), written).toBe(read);
    }
    expect(titleHeading("# ##")).toBeNull();
    expect(splitFrontMatter("---\ntitle: C#\ntags: [F#]\n---\n").data).toEqual({ title: "C#", tags: ["F#"] });
    expect(cleanName("C#.md", true)).toBe("C#");
  });

  it("keeps Markdown sent through the API as before", () => {
    const doc = parseMarkdown("> [!note] x\n\n[[Page]] ==a==");
    expect(doc.content![0]!.type).toBe("blockquote");
    expect(JSON.stringify(doc)).toContain("[[Page]] ==a==");
  });

  it("reads Nibloft's own export back: callouts with an emoji, toggles, underline", () => {
    const doc = parseMarkdown("> 🔥 Chaud\n\n<details>\n<summary>Plus</summary>\n\nDedans\n\n</details>\n\n<u>souligné</u>", {});
    expect(doc.content![0]).toMatchObject({ type: "callout", attrs: { emoji: "🔥" } });
    expect(doc.content![1]).toMatchObject({ type: "details", content: [{ type: "detailsSummary", content: [{ text: "Plus" }] }, { type: "detailsContent" }] });
    expect(doc.content![2]!.content![0]).toEqual({ type: "text", text: "souligné", marks: [{ type: "underline" }] });
  });

  it("converts HTML tables, nested lists and columns", () => {
    const { doc } = parseHtml(
      '<table><tr><th>A</th><th>B</th></tr><tr><td>1</td></tr></table><ul><li>un<ul><li>deux</li></ul></li></ul><div class="column-list"><div class="column"><p>g</p></div><div class="column"><p>d</p></div></div>',
    );
    const [table, list, columns] = doc.content!;
    expect(table!.content!.map((r) => r.content!.length)).toEqual([2, 2]);
    expect(table!.content![0]!.content![0]!.type).toBe("tableHeader");
    expect(list!.content![0]!.content!.map((n) => n.type)).toEqual(["paragraph", "bulletList"]);
    expect(columns).toMatchObject({ type: "columns", content: [{ type: "column" }, { type: "column" }] });
  });

  it("keeps the text of tables in tables, and of what a table holds outside its cells", () => {
    const shape = (n: ProseMirrorNode): unknown =>
      n.type === "text" ? n.text : n.type === "paragraph" ? (n.content ?? []).map(shape).join("") : [n.type, ...(n.content ?? []).map(shape)];
    const read = (html: string) => parseHtml(html).doc.content!.map(shape);
    // The cells of the inner table are lines of the cell around it, each once.
    expect(read("<table><tr><td>a<table><tr><th>b</th><td>c<table><tr><td>d</td></tr></table></td></tr></table>e</td><td>f</td></tr></table>")).toEqual([
      ["table", ["tableRow", ["tableCell", "a", "b", "c", "d", "e"], ["tableCell", "f"]]],
    ]);
    expect(read("<table><caption>Title</caption><thead><tr><th>a</th></tr></thead><tbody><tr><td>b</td></tr></tbody></table>")).toEqual([
      "Title",
      ["table", ["tableRow", ["tableHeader", "a"]], ["tableRow", ["tableCell", "b"]]],
    ]);
    expect(read("<table><tr><div>a</div><td>b</td></tr></table><table><tbody><p>c</p></tbody></table>")).toEqual([
      ["table", ["tableRow", ["tableCell", "a"], ["tableCell", "b"]]],
      "c",
    ]);
    // One wide row among many short ones: every cell's text, and the report says so.
    const told: string[] = [];
    const { doc } = parseHtml(`<table><tr>${"<td>a</td>".repeat(1000)}</tr>${"<tr><td>b</td></tr>".repeat(1000)}</table><p>after</p>`, {
      simplified: (text) => told.push(text),
    });
    expect(doc.content!.map(shape)).toEqual([...Array(1000).fill("a"), ...Array(1000).fill("b"), "after"]);
    expect(told).toHaveLength(1);
  });

  it("keeps the pictures, lists and captions of an HTML page wherever they stand", () => {
    const text = (n: ProseMirrorNode): string => n.text ?? (n.content ?? []).map(text).join("");
    const shape = (n: ProseMirrorNode): unknown =>
      n.type === "paragraph" || n.type === "heading" ? text(n) : n.type === "image" ? `[${n.attrs!.alt ?? ""}]` : [n.type, ...(n.content ?? []).map(shape)];
    const read = (html: string) => parseHtml(html).doc.content!.map(shape);
    const img = (alt: string) => `<img src="https://example.com/a.png" alt="${alt}">`;
    // A list right inside a list, as older editors write them.
    expect(read("<ul><li>a</li><ul><li>b</li></ul><li>c</li></ul>")).toEqual([
      ["bulletList", ["listItem", "a", ["bulletList", ["listItem", "b"]]], ["listItem", "c"]],
    ]);
    expect(read("<ul>x<li>a</li></ul><ol><p>b</p></ol>")).toEqual(["x", ["bulletList", ["listItem", "a"]], "b"]);
    // Every image of a gallery; a caption around one image is its description.
    expect(read(`<figure><figure>${img("1")}</figure><figure>${img("2")}</figure><figcaption>both</figcaption></figure>`)).toEqual(["[1]", "[2]", "both"]);
    expect(read(`<figure><a href="https://example.com">${img("1")}</a><figcaption>one</figcaption></figure>`)).toEqual(["[one]"]);
    expect(read("<figure><pre>code</pre><figcaption>a listing</figcaption></figure>")).toEqual([["codeBlock", ["text"]], "a listing"]);
    expect(read(`<p>t</p><h1>title ${img("1")}</h1><table><tr><td>a${img("2")}</td></tr></table>`)).toEqual([
      "t",
      "title",
      "[1]",
      ["table", ["tableRow", ["tableCell", "a", "[2]"]]],
    ]);
    // A picture that isn't in the import.
    expect(read('<p>see <img src="gone.png" alt="the plan"> here</p>')).toEqual(["see the plan here"]);
  });

  it("names pages after their files and keeps paths inside the archive", () => {
    expect(cleanName("Ma page 0123456789abcdef0123456789abcdef.md", true)).toBe("Ma page");
    expect(safeEntryPath("a/../../b")).toBeNull();
    expect(safeEntryPath("C:/Windows/x")).toBeNull();
    expect(safeEntryPath("/etc/passwd")).toBeNull();
    expect(safeEntryPath("a/./b.md")).toBe("a/b.md");
    const tree = buildTree([
      { path: "P.md", size: 1, disk: "" },
      { path: "P/Q.md", size: 1, disk: "" },
      { path: "D.csv", size: 1, disk: "" },
      { path: "D.json", size: 1, disk: "" },
    ]);
    expect(tree.map((n) => [n.name, n.kind, n.children.length, n.assets.length])).toEqual([
      ["D", "database", 0, 0],
      ["P", "page", 1, 0],
    ]);
  });
});
