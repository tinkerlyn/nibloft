import { createHash, randomUUID } from "node:crypto";
import { mkdir, writeFile } from "node:fs/promises";
import type { FastifyInstance } from "fastify";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { LINK_DEFAULTS, writeContent, type ProseMirrorNode } from "../src/collab.js";
import { eq } from "drizzle-orm";
import { attachments, pages } from "../src/db/schema.js";
import { createFilePage } from "../src/file-pages.js";
import { fileStore, FolderStore, uploadsDir } from "../src/files.js";
import { Client, makeApp, setupAdmin } from "./helpers.js";

let app: FastifyInstance;
let admin: Client;
let space: string;
let userId: string;

beforeEach(async () => {
  app = await makeApp(undefined, { APP_URL: "https://notes.example.org" });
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

function imageFixture(pageId: string, filename: string, id: string = randomUUID()) {
  const bytes = Buffer.from(`GIF89a ${filename}`);
  return { bytes, row: { id, pageId, filename, mimeType: "image/gif", size: bytes.length, createdBy: userId } };
}

/** An image uploaded to an ordinary page. */
async function image(pageId: string, filename: string, id?: string) {
  const { bytes, row } = imageFixture(pageId, filename, id);
  await fileStore(app.config.dataDir).putBuffer(row.id, bytes, row.mimeType);
  app.db.insert(attachments).values(row).run();
  return row.id;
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
      [{ type: "text", text: "Download", marks: [{ type: "link", attrs: { ...LINK_DEFAULTS, href: served } }] }],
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

  /** A Document under "Published" (published with its subpages), a page outside it, a file in each. */
  async function scene() {
    const published = await admin.createPage(space, "Published");
    const unpublished = await admin.createPage(space, "Unpublished");
    const outside = await image(unpublished, "outside.gif");
    const inside = await image(published, "inside.gif");
    const pdf = await filePage(unpublished, "Outside.pdf");
    return { published, outside, inside, pdf: pdf.attachmentId };
  }
  async function publicPage(pageId: string, includeSubpages = true, root = pageId) {
    const { link } = (await admin.put(`/api/pages/${root}/public-link`, { includeSubpages })).json();
    const res = await new Client(app).get(`/api/public/${link.token}/pages/${pageId}`);
    expect(res.statusCode, res.body).toBe(200);
    const page = res.json().page;
    return { page, payload: JSON.stringify(page), served: (id: string) => `/api/public/${link.token}/attachments/${id}` };
  }
  const linked = (href: string): ProseMirrorNode => ({
    type: "paragraph",
    content: [{ type: "text", text: "Open", marks: [{ type: "link", attrs: { href } }] }],
  });
  const hrefs = (blocks: ProseMirrorNode[]) => blocks.flatMap((b) => b.content ?? []).map((n) => n.marks?.[0]?.attrs?.href ?? null);

  it("treats a file's full address on this server like its short one, as saved through the content route", async () => {
    const { published, outside, inside, pdf } = await scene();
    const full = (id: string) => `https://notes.example.org/api/attachments/${id}`;
    const forms = (id: string) => [
      full(id),
      `HTTPS://Notes.Example.ORG./api/attachments/${id}?download`,
      `https://notes.example.org/api/%61ttachments/${id}`,
      `https://notes.example.org/file/${id}`,
      // The address the request came by is this server too.
      `http://localhost/api/attachments/${id}`,
    ];
    const elsewhere = `https://elsewhere.example.com/api/attachments/${randomUUID()}`;
    const content = {
      type: "doc",
      content: [
        ...[outside, pdf, inside].flatMap((id) => forms(id).map(linked)),
        linked(elsewhere),
        ...[outside, pdf, inside].map((id) => ({ type: "image", attrs: { src: full(id) } })),
        ...[outside, inside].map((id) => ({ type: "fileAttachment", attrs: { url: full(id), name: `${id}.gif`, size: 10, mimeType: "image/gif" } })),
      ],
    };
    const saved = await admin.put(`/api/pages/${published}/content`, { content });
    expect(saved.statusCode, saved.body).toBe(200);
    const { page, payload, served } = await publicPage(published);
    for (const id of [outside, pdf]) expect(payload).not.toContain(id);
    expect(payload).not.toContain("notes.example.org");
    const blocks = page.content.content as ProseMirrorNode[];
    expect(hrefs(blocks.filter((b) => b.type === "paragraph"))).toEqual([
      ...Array(10).fill(null),
      served(inside),
      `${served(inside)}?download`,
      served(inside),
      served(inside),
      served(inside),
      elsewhere,
    ]);
    expect(blocks.filter((b) => b.type === "image").map((b) => b.attrs!.src)).toEqual([null, null, served(inside)]);
    expect(blocks.filter((b) => b.type === "fileAttachment").map((b) => b.attrs!.url)).toEqual([served(inside)]);
  });

  it("treats link chips and link cards the same way, with short or full addresses", async () => {
    const { published, outside, inside } = await scene();
    const chip = (href: string): ProseMirrorNode => ({ type: "paragraph", content: [{ type: "linkChip", attrs: { href, title: "The file", icon: null } }] });
    const card = (href: string, image: string) => ({ href, title: "The file", description: "", image, icon: null });
    const short = (id: string) => `/api/attachments/${id}`;
    const full = (id: string) => `https://notes.example.org/api/attachments/${id}`;
    await writeContent(app.collab, app.db, published, {
      type: "doc",
      content: [
        ...[short(outside), full(outside), `//notes.example.org/api/attachments/${outside}`, short(inside), full(inside)].map(chip),
        {
          type: "linkCards",
          attrs: {
            cards: [
              card(full(outside), "https://elsewhere.example.com/a.png"),
              card("https://elsewhere.example.com/", full(outside)),
              card(full(inside), `${full(inside)}?w=480`),
            ],
          },
        },
      ],
    });
    const { page, payload, served } = await publicPage(published);
    expect(payload).not.toContain(outside);
    const blocks = page.content.content as ProseMirrorNode[];
    expect(blocks.filter((b) => b.type === "paragraph").map((b) => b.content![0]!.attrs!.href)).toEqual(["", "", "", served(inside), served(inside)]);
    expect(blocks.find((b) => b.type === "linkCards")!.attrs!.cards).toEqual([
      card("https://elsewhere.example.com/", null as unknown as string),
      card(served(inside), `${served(inside)}?w=480`),
    ]);
  });

  it("finds files in columns, toggles, tables and callouts", async () => {
    const { published, outside, inside } = await scene();
    const images = [outside, inside].map((id) => ({ type: "image", attrs: { src: `/api/attachments/${id}` } }));
    const content = {
      type: "doc",
      content: [
        {
          type: "columns",
          content: [
            { type: "column", content: [images[0]] },
            { type: "column", content: [images[1]] },
          ],
        },
        {
          type: "details",
          content: [
            { type: "detailsSummary", content: [{ type: "text", text: "More" }] },
            { type: "detailsContent", content: [linked(`/api/attachments/${outside}`), linked(`/api/attachments/${inside}`)] },
          ],
        },
        {
          type: "table",
          content: [
            {
              type: "tableRow",
              content: [
                { type: "tableCell", content: [images[0]] },
                { type: "tableCell", content: [images[1]] },
              ],
            },
          ],
        },
        { type: "callout", attrs: { icon: "💡" }, content: images },
      ],
    };
    const saved = await admin.put(`/api/pages/${published}/content`, { content });
    expect(saved.statusCode, saved.body).toBe(200);
    const { payload, served } = await publicPage(published);
    expect(payload).not.toContain(outside);
    expect(payload.split(served(inside)).length - 1).toBe(4);
  });

  it("leaves out a subpage's files when the link doesn't publish subpages", async () => {
    const { published, inside } = await scene();
    const sub = await admin.createPage(space, "Subpage", published);
    const subImage = await image(sub, "sub.gif");
    await writeContent(app.collab, app.db, published, {
      type: "doc",
      content: [subImage, inside].map((id) => ({ type: "image", attrs: { src: `/api/attachments/${id}` } })),
    });
    const { page, payload, served } = await publicPage(published, false);
    expect(payload).not.toContain(subImage);
    expect((page.content.content as ProseMirrorNode[]).map((b) => b.attrs!.src)).toEqual([null, served(inside)]);
    // Published with its subpages, the subpage's file is served too.
    const withSubpages = await publicPage(published, true);
    expect((withSubpages.page.content.content as ProseMirrorNode[]).map((b) => b.attrs!.src)).toEqual([
      withSubpages.served(subImage),
      withSubpages.served(inside),
    ]);
  });

  /** The published page as a visitor gets it, sending `headers` (another Host, say). */
  async function visit(pageId: string, headers: Record<string, string> = {}) {
    const { link } = (await admin.put(`/api/pages/${pageId}/public-link`, { includeSubpages: true })).json();
    const res = await app.inject({ method: "GET", url: `/api/public/${link.token}/pages/${pageId}`, headers });
    expect(res.statusCode, res.body).toBe(200);
    return { content: res.json().page.content as ProseMirrorNode, served: (id: string) => `/api/public/${link.token}/attachments/${id}` };
  }

  it("goes by the file, not by the host its address names, nor the one the visitor uses", async () => {
    const { published, outside, inside } = await scene();
    // A server reached under other names: another domain, network addresses.
    const forms = (id: string) => [
      `https://files.example.net/api/attachments/${id}`,
      `http://192.0.2.10:3000/api/attachments/${id}`,
      `//198.51.100.7/file/${id}`,
      `/api/attachments/${id.toUpperCase()}`,
    ];
    const refs = (id: string): ProseMirrorNode[] =>
      forms(id).flatMap((address) => [
        linked(address),
        { type: "image", attrs: { src: address } },
        { type: "paragraph", content: [{ type: "linkChip", attrs: { href: address, title: "The file", icon: null } }] },
        { type: "linkCards", attrs: { cards: [{ href: address, title: "The file", description: "", image: address, icon: null }] } },
        { type: "fileAttachment", attrs: { url: address, name: "secret-name.gif", size: 4321, mimeType: "image/gif" } },
      ]);
    await writeContent(app.collab, app.db, published, { type: "doc", content: [...refs(outside), ...refs(inside)] });
    const visitors: Record<string, string>[] = [{}, { host: "192.0.2.10:3000" }, { host: "files.example.net" }, { "x-forwarded-host": "198.51.100.7" }];
    for (const headers of visitors) {
      const { content, served } = await visit(published, headers);
      const blocks = content.content!;
      const text = JSON.stringify(content);
      expect(text.toLowerCase()).not.toContain(outside.toLowerCase());
      const [out, kept] = [blocks.slice(0, 20), blocks.slice(20)];
      expect(out.map((b) => b.type)).toEqual(Array(4).fill(["paragraph", "image", "paragraph", "linkCards", "paragraph"]).flat());
      expect(JSON.stringify(out)).not.toContain("secret-name.gif");
      for (let i = 0; i < 4; i++) {
        const [link, img, chip, cards, fileBlock] = kept.slice(i * 5, i * 5 + 5);
        expect(link!.content![0]!.marks![0]!.attrs!.href).toBe(served(inside));
        expect(img!.attrs!.src).toBe(served(inside));
        expect(chip!.content![0]!.attrs!.href).toBe(served(inside));
        expect(cards!.attrs!.cards).toEqual([{ href: served(inside), title: "The file", description: "", image: served(inside), icon: null }]);
        expect(fileBlock!.attrs).toMatchObject({ url: served(inside), name: "secret-name.gif" });
      }
      expect((await new Client(app).get(served(inside))).statusCode).toBe(200);
    }
  });

  it("treats relative addresses that climb to the server's file routes, from the page they are shown on, like short ones", async () => {
    const { published, outside, inside } = await scene();
    // Opened from "/p/<token>/<page>" or "/page/<page>", these reach "/api/attachments/<id>" or "/file/<id>".
    const forms = (id: string) => [
      `../api/attachments/${id}`,
      `../../api/attachments/${id}`,
      `../../../../../api/attachments/${id}`,
      `./../../api/attachments/${id}`,
      `%2e%2e/%2e%2e/api/attachments/${id}`,
      `.%2E/%2e./api/attachments/${id}`,
      `../file/${id}`,
      `../../file/${id}`,
      `../../../../../file/${id}`,
      `%2E%2E/%2e%2e/file/${id}`,
    ];
    const refs = (id: string): ProseMirrorNode[] => forms(id).flatMap((address) => [linked(address), { type: "image", attrs: { src: address } }]);
    await writeContent(app.collab, app.db, published, { type: "doc", content: [...refs(outside), ...refs(inside)] });
    const { content, served } = await visit(published);
    expect(JSON.stringify(content).toLowerCase()).not.toContain(outside.toLowerCase());
    const blocks = content.content!;
    const n = forms("").length * 2;
    for (const [i, block] of blocks.entries()) {
      const address = block.type === "image" ? block.attrs!.src : (block.content![0]!.marks?.[0]?.attrs?.href ?? null);
      expect(address, JSON.stringify(block)).toBe(i < n ? null : served(inside));
    }
    expect(blocks).toHaveLength(2 * n);
  });

  it("leaves ordinary text that only looks like a file address exactly as it is", async () => {
    const { published } = await scene();
    const content: ProseMirrorNode = {
      type: "doc",
      content: [
        { type: "tabsBlock", content: [{ type: "tabsPanel", attrs: { id: "t1", title: "/file/notes" }, content: [{ type: "paragraph" }] }] },
        { type: "mathBlock", attrs: { latex: "/file/x" } },
        { type: "image", attrs: { src: "https://images.example.com/a.png", alt: "/api/attachments/readme", caption: "/api/attachments/readme" } },
        linked("https://example.com/file/readme"),
        { type: "paragraph", content: [{ type: "text", text: "no address", marks: [{ type: "link", attrs: { href: null } }] }] },
        { type: "linkChip", attrs: { href: null, title: "/file/notes", icon: null } },
        // Relative look-alikes, with no file's id.
        linked("api/attachments/readme"),
        linked("../notes"),
        { type: "image", attrs: { src: "file/x", alt: "../../file/notes", caption: "../../api/attachments/readme" } },
        { type: "paragraph", content: [{ type: "linkChip", attrs: { href: "../../file/notes", title: "Notes", icon: null } }] },
      ],
    };
    await writeContent(app.collab, app.db, published, content);
    const stored = app.db.select({ content: pages.contentJson }).from(pages).where(eq(pages.id, published)).get()!.content;
    expect(JSON.stringify((await visit(published)).content)).toBe(JSON.stringify(stored));
  });

  it('treats an address behind "http:" or "https:" as a browser reads it under either scheme', async () => {
    const { published, outside, inside } = await scene();
    // The server is configured under https, and may be reached under plain http too: there these are relative.
    const forms = (id: string) => [
      `http:/api/attachments/${id}`,
      `http:../../api/attachments/${id}`,
      `http:%zz/../../../api/attachments/${id}`,
      `http:[/../../../api/attachments/${id}`,
      `http:a b/../../../file/${id}`,
      `HTTPS:[/../../../api/attachments/${id}`,
    ];
    const refs = (id: string): ProseMirrorNode[] => forms(id).flatMap((address) => [linked(address), { type: "image", attrs: { src: address } }]);
    await writeContent(app.collab, app.db, published, { type: "doc", content: [...refs(outside), ...refs(inside)] });
    const { content, served } = await visit(published);
    expect(JSON.stringify(content).toLowerCase()).not.toContain(outside.toLowerCase());
    const n = forms("").length * 2;
    expect(content.content!.map((b) => (b.type === "image" ? b.attrs!.src : (b.content![0]!.marks?.[0]?.attrs?.href ?? null)))).toEqual([
      ...Array(n).fill(null),
      ...Array(n).fill(served(inside)),
    ]);
  });

  it("serves a file through the public route only under its exact id", async () => {
    const { published } = await scene();
    const unpublished = await admin.createPage(space, "Elsewhere");
    const inside = await image(published, "inside.gif");
    // Two files whose ids differ only in letter case (the app itself only makes lower-case ids): one served, one not.
    const twin = randomUUID();
    await image(published, "served-twin.gif", twin);
    await image(unpublished, "secret-twin.gif", twin.toUpperCase());
    const { link } = (await admin.put(`/api/pages/${published}/public-link`, { includeSubpages: true })).json();
    const visitor = new Client(app);
    const get = (id: string) => visitor.get(`/api/public/${link.token}/attachments/${id}`);
    expect((await get(inside)).statusCode).toBe(200);
    expect((await get(inside.toUpperCase())).statusCode).toBe(404);
    expect((await get(twin)).statusCode).toBe(200);
    const res = await get(twin.toUpperCase());
    expect(res.statusCode).toBe(404);
    expect(res.body).not.toContain("served-twin");
    // In the page, a name shared with a file the link doesn't serve is left out, in either spelling.
    await writeContent(app.collab, app.db, published, {
      type: "doc",
      content: [twin, twin.toUpperCase()].map((id) => ({ type: "image", attrs: { src: file(id) } })),
    });
    const { content } = await visit(published);
    expect(content.content!.map((b) => b.attrs!.src)).toEqual([null, null]);
  });

  it("looks up more files than fit in one query", async () => {
    const published = await admin.createPage(space, "Published");
    const unpublished = await admin.createPage(space, "Unpublished");
    const outside = await image(unpublished, "outside.gif");
    const fixtures = Array.from({ length: 1002 }, (_, i) => imageFixture(published, `${i}.gif`));
    const store = new FolderStore(uploadsDir(app.config.dataDir));
    await mkdir(store.dir, { recursive: true });
    // Seed committed files directly with bounded concurrency.
    const concurrency = 64;
    await Promise.all(
      Array.from({ length: concurrency }, async (_, start) => {
        for (let i = start; i < fixtures.length; i += concurrency) {
          const { bytes, row } = fixtures[i]!;
          await writeFile(store.path(row.id), bytes);
        }
      }),
    );
    // The synthetic GIFs have no searchable text, so keep them out of the OCR queue.
    const rows = fixtures.map(({ row }) => ({ ...row, textStatus: "unsupported" as const }));
    app.db.transaction((tx) => {
      const batchSize = 64;
      for (let i = 0; i < rows.length; i += batchSize) {
        tx.insert(attachments)
          .values(rows.slice(i, i + batchSize))
          .run();
      }
    });
    const inside = fixtures.map(({ row }) => row.id);
    const ids = [...inside.slice(0, 499), outside, ...inside.slice(499, 1000), outside.toUpperCase(), ...inside.slice(1000)];
    await writeContent(app.collab, app.db, published, { type: "doc", content: ids.map((id) => ({ type: "image", attrs: { src: file(id) } })) });
    const { content, served } = await visit(published);
    const expected = ids.map((id) => (id.toLowerCase() === outside ? null : served(id)));
    expect(content.content!.map((b) => b.attrs!.src)).toEqual(expected);
    const visitor = new Client(app);
    for (const id of [inside[0]!, inside[499]!, inside[500]!, inside[1001]!]) expect((await visitor.get(served(id))).statusCode).toBe(200);
  });

  it("changes nothing else in a page with every kind of block and mark", async () => {
    const { published, outside } = await scene();
    const sub = await admin.createPage(space, "Sub", published);
    const text = (t: string, marks?: ProseMirrorNode["marks"]): ProseMirrorNode => ({ type: "text", text: t, ...(marks && { marks }) });
    const href = (h: string) => [{ type: "link", attrs: { href: h, target: "_blank", rel: "noopener", class: null } }];
    const externals = [
      "https://example.com/",
      `https://example.com/api/attachments/${randomUUID()}`,
      "mailto:someone@example.com?subject=/api/attachments/x",
      "tel:+3612345678",
      "#heading-1",
      `/page/${sub}`,
      `https://notes.example.org/page/${sub}`,
      "data:image/gif;base64,R0lGODlhAQABAAAAACw=",
      "https://www.youtube.com/watch?v=dQw4w9WgXcQ&t=10s",
      "https://example.com/%E2%82%AC%2525/x?q=%25%32%35#frag%20x",
      "/%",
      "/%E0%A4%A",
      "\\frac{1}{2}",
      "/api/attachmentsX/x",
      "/api/attachments",
      "/files/x",
      `/api/public/tok/pages/${sub}/file`,
    ];
    // The only references that must change: a file of a page outside the link.
    const unserved = [`https://files.example.net/api/attachments/${outside}`, `/file/${outside}`];
    const content: ProseMirrorNode[] = [
      { type: "heading", attrs: { level: 1, id: "heading-1" }, content: [text("Heading")] },
      { type: "paragraph", content: [...externals, ...unserved].map((h, i) => text(`e${i}`, href(h))) },
      {
        type: "paragraph",
        content: [
          text("styled", [
            { type: "textColor", attrs: { color: "red" } },
            { type: "highlight", attrs: { color: "yellow" } },
            { type: "bold" },
            { type: "italic" },
            { type: "code" },
            { type: "strike" },
            { type: "underline" },
          ]),
        ],
      },
      { type: "codeBlock", attrs: { language: "http://example.com/x" }, content: [text("GET /file/x")] },
      { type: "paragraph", content: [{ type: "mathInline", attrs: { latex: "\\sqrt{x}/2" } }] },
      { type: "mathBlock", attrs: { latex: "/file/x" } },
      { type: "image", attrs: { src: "https://images.example.com/a.png", alt: "https://example.com/a.png", caption: "/api/attachments/readme", width: 50 } },
      { type: "image", attrs: { src: unserved[0], alt: "kept", caption: "kept" } },
      { type: "video", attrs: { src: "https://www.youtube.com/watch?v=dQw4w9WgXcQ" } },
      { type: "fileAttachment", attrs: { url: "https://example.com/report.pdf", name: "report.pdf", size: 1, mimeType: "application/pdf" } },
      {
        type: "paragraph",
        content: [{ type: "linkChip", attrs: { href: "https://example.com/x", title: "/file/notes", icon: "https://example.com/favicon.ico" } }],
      },
      {
        type: "linkCards",
        attrs: {
          cards: [{ href: "https://example.com", title: "/file/readme", description: "/api/attachments/x", image: "https://example.com/og.png", icon: null }],
        },
      },
      { type: "imageCarousel", attrs: { images: ["https://example.com/1.png", unserved[1], null], interval: 5, ratio: "16 / 9" } },
      { type: "pageLink", attrs: { pageId: sub, title: "Sub" } },
      { type: "callout", attrs: { icon: "💡", color: "blue" }, content: [{ type: "paragraph", content: [text("c")] }] },
      { type: "blockquote", content: [{ type: "paragraph", content: [text("q")] }] },
      { type: "bulletList", content: [{ type: "listItem", content: [{ type: "paragraph", content: [text("li")] }] }] },
      { type: "taskList", content: [{ type: "taskItem", attrs: { checked: false }, content: [{ type: "paragraph", content: [text("t")] }] }] },
      { type: "tabsBlock", content: [{ type: "tabsPanel", attrs: { id: "t1", title: "/file/notes" }, content: [{ type: "paragraph" }] }] },
      {
        type: "drawing",
        attrs: {
          strokes: [
            {
              color: "#000",
              width: 2,
              points: [
                [1, 2],
                [3, 4],
              ],
            },
          ],
          height: 300,
        },
      },
      { type: "clock", attrs: { timeZone: "America/Argentina/Buenos_Aires", label: "/file/clock", seconds: false } },
      { type: "habitTracker", attrs: { name: "Run", days: ["2026-12-01"], color: "green" } },
      { type: "tableOfContents" },
      { type: "horizontalRule" },
      {
        type: "table",
        content: [{ type: "tableRow", content: [{ type: "tableCell", attrs: { colspan: 1, rowspan: 1, colwidth: null }, content: [{ type: "paragraph" }] }] }],
      },
      { type: "columns", content: [{ type: "column", attrs: { width: 50 }, content: [{ type: "paragraph" }] }] },
      {
        type: "details",
        content: [
          { type: "detailsSummary", content: [text("s")] },
          { type: "detailsContent", content: [{ type: "paragraph" }] },
        ],
      },
    ];
    await writeContent(app.collab, app.db, published, { type: "doc", content });
    const stored = app.db.select({ content: pages.contentJson }).from(pages).where(eq(pages.id, published)).get()!.content as ProseMirrorNode;
    // What the page must look like: the same, with the references to that file gone.
    const expected = structuredClone(stored);
    const links = expected.content![1]!.content!;
    for (const node of links.slice(externals.length)) delete node.marks;
    expected.content!.find((b) => b.attrs?.alt === "kept")!.attrs!.src = null;
    expected.content!.find((b) => b.type === "imageCarousel")!.attrs!.images = ["https://example.com/1.png", null];
    // A link is stored with the id of its page: its title is looked up for the visitor.
    expected.content!.find((b) => b.type === "pageLink")!.attrs!.title = "Sub";
    expect((await visit(published)).content).toEqual(expected);
  });
});
