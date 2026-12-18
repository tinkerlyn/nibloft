import { createHash, randomUUID } from "node:crypto";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { writeContent, type ProseMirrorNode } from "../src/collab.js";
import { attachments } from "../src/db/schema.js";
import { createFilePage } from "../src/file-pages.js";
import { fileStore } from "../src/files.js";
import { Client, makeApp, setupAdmin } from "./helpers.js";

let app: FastifyInstance;
let admin: Client;
let space: string;
let userId: string;

beforeEach(async () => {
  app = await makeApp();
  admin = await setupAdmin(app);
  space = await admin.personalWorkspace();
  userId = await admin.id();
  expect((await admin.put("/api/admin/settings", { pageTypes: { file: true } })).statusCode).toBe(200);
});

afterEach(async () => {
  await app.close();
});

/** A File page (its PDF stored) under `parentId`. */
async function filePage(parentId: string, filename: string) {
  const bytes = Buffer.from(`%PDF-1.4\n% ${filename}\n%%EOF\n`);
  const attachment = {
    id: randomUUID(),
    filename,
    mimeType: "application/pdf" as const,
    size: bytes.length,
    sha256: createHash("sha256").update(bytes).digest("hex"),
    pageCount: 1,
  };
  await fileStore(app.config.dataDir).putBuffer(attachment.id, bytes, attachment.mimeType);
  const page = await createFilePage(app.db, app.config.dataDir, {
    id: randomUUID(),
    workspaceId: space,
    parentId,
    kind: "page",
    title: filename,
    userId,
    attachment,
  });
  return { id: page.id, attachmentId: attachment.id };
}

/** An image uploaded to an ordinary page. */
async function image(pageId: string, filename: string) {
  const bytes = Buffer.from(`GIF89a ${filename}`);
  const id = randomUUID();
  await fileStore(app.config.dataDir).putBuffer(id, bytes, "image/gif");
  app.db.insert(attachments).values({ id, pageId, filename, mimeType: "image/gif", size: bytes.length, createdBy: userId }).run();
  return id;
}

const file = (id: string) => `/api/attachments/${id}`;

/** Every way a Document can point at a file, for one attachment. */
const references = (id: string, name: string): ProseMirrorNode[] => [
  { type: "image", attrs: { src: file(id) } },
  { type: "video", attrs: { src: file(id) } },
  { type: "fileAttachment", attrs: { url: file(id), name, size: 4321, mimeType: "application/pdf" } },
  { type: "imageCarousel", attrs: { images: [file(id), `${file(id)}?w=800`], interval: 5, ratio: "16 / 9" } },
  { type: "linkCards", attrs: { cards: [{ href: file(id), title: name, description: "", image: `${file(id)}?w=480`, icon: null }] } },
  { type: "fileQuote", attrs: { attachmentId: id, annotationId: randomUUID(), quote: `Quote from ${name}` } },
  { type: "paragraph", content: [{ type: "text", text: "Download", marks: [{ type: "link", attrs: { href: file(id) } }] }] },
];

describe("a public Document's references to files", () => {
  it("keeps no trace of files the link doesn't cover, and serves those it does", async () => {
    const published = await admin.createPage(space, "Published");
    const unpublished = await admin.createPage(space, "Unpublished");
    const outsideFile = await filePage(unpublished, "Outside.pdf");
    const insideFile = await filePage(published, "Inside.pdf");
    const outsideImage = await image(unpublished, "outside.gif");
    const insideImage = await image(published, "inside.gif");
    await writeContent(app.collab, app.db, published, {
      type: "doc",
      content: [
        ...references(outsideFile.attachmentId, "Outside.pdf"),
        ...references(insideFile.attachmentId, "Inside.pdf"),
        ...references(outsideImage, "outside.gif"),
        ...references(insideImage, "inside.gif"),
        { type: "pageLink", attrs: { pageId: outsideFile.id, title: "Outside.pdf" } },
        { type: "pageLink", attrs: { pageId: insideFile.id, title: "Inside.pdf" } },
      ],
    });
    const { link } = (await admin.put(`/api/pages/${published}/public-link`, { includeSubpages: true })).json();
    const visitor = new Client(app);
    const prefix = `/api/public/${link.token}`;
    const res = await visitor.get(`${prefix}/pages/${published}`);
    expect(res.statusCode, res.body).toBe(200);
    const { page } = res.json();
    const payload = JSON.stringify(page);
    const blocks = page.content.content as ProseMirrorNode[];
    const served = `${prefix}/attachments/${insideImage}`;
    // Files outside the link, and a File page's PDF (it has a route of its own): no id, address, name or size.
    for (const id of [outsideFile.attachmentId, outsideImage, insideFile.attachmentId]) expect(payload).not.toContain(id);
    for (const text of ["Outside.pdf", "outside.gif", "/api/attachments/"]) expect(payload).not.toContain(text);
    // What was written in the page remains: the link texts, without their links.
    expect(blocks.filter((b) => b.type === "paragraph" && b.content).map((b) => b.content)).toEqual([
      ...[1, 2, 3].map(() => [{ type: "text", text: "Download" }]),
      [{ type: "text", text: "Download", marks: [{ type: "link", attrs: { href: served } }] }],
    ]);

    // A file of a page the link publishes is served through it, in every kind of block.
    expect(blocks.filter((b) => b.type === "image" || b.type === "video").map((b) => b.attrs!.src)).toEqual([...Array(6).fill(null), served, served]);
    expect(blocks.find((b) => b.type === "fileAttachment")!.attrs).toEqual({ url: served, name: "inside.gif", size: 4321, mimeType: "application/pdf" });
    expect(blocks.filter((b) => b.type === "imageCarousel").map((b) => b.attrs!.images)).toEqual([[], [], [], [served, `${served}?w=800`]]);
    expect(blocks.filter((b) => b.type === "linkCards").flatMap((b) => b.attrs!.cards as { href: string; image: string }[])).toEqual([
      { href: served, title: "inside.gif", description: "", image: `${served}?w=480`, icon: null },
    ]);
    expect(blocks.find((b) => b.type === "fileQuote")!.attrs!.attachmentId).toBe(insideImage);
    expect((await visitor.get(served)).statusCode).toBe(200);
    // The File page inside the link is reached as a page, its PDF through its own route.
    expect(blocks.filter((b) => b.type === "pageLink").map((b) => b.attrs!.pageId)).toEqual([null, insideFile.id]);
    const inside = (await visitor.get(`${prefix}/pages/${insideFile.id}`)).json().page;
    expect(inside.body).toMatchObject({ pageType: "file", filename: "Inside.pdf", url: `${prefix}/pages/${insideFile.id}/file` });
    expect((await visitor.get(inside.body.url)).statusCode).toBe(200);
  });
});
