import fs from "node:fs";
import { Client as McpClient } from "@modelcontextprotocol/sdk/client/index.js";
import { StreamableHTTPClientTransport } from "@modelcontextprotocol/sdk/client/streamableHttp.js";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { eq } from "drizzle-orm";
import * as Y from "yjs";
import { LINK_DEFAULTS, setProsemirrorJSON, yDocToProsemirrorJSON, type ProseMirrorNode } from "../src/collab.js";
import { pages } from "../src/db/schema.js";
import { parseHtml } from "../src/html-in.js";
import { checkContent, parseMarkdown } from "../src/markdown-in.js";
import { toMarkdown } from "../src/markdown.js";
import { blocksToDoc } from "../src/notion/blocks.js";
import { type Client, makeApp, setupAdmin } from "./helpers.js";

const HREF = "https://example.org/a";
const full = (attrs: Record<string, unknown> = {}) => ({ ...LINK_DEFAULTS, href: HREF, ...attrs });
const line = (attrs: Record<string, unknown>): ProseMirrorNode => ({
  type: "doc",
  content: [
    {
      type: "paragraph",
      content: [
        { type: "text", text: "Read " },
        { type: "text", text: "here", marks: [{ type: "link", attrs }] },
      ],
    },
  ],
});

/** The links of a stored body as Yjs holds them, each once per piece of text. */
function storedLinks(doc: Y.Doc): unknown[] {
  const walk = (node: unknown): unknown[] =>
    node instanceof Y.XmlText
      ? (node.toDelta() as { attributes?: Record<string, unknown> }[]).flatMap((d) => (d.attributes?.link ? [d.attributes.link] : []))
      : node instanceof Y.XmlElement || node instanceof Y.XmlFragment
        ? node.toArray().flatMap(walk)
        : [];
  return walk(doc.getXmlFragment("default"));
}
function stored(json: ProseMirrorNode) {
  const doc = new Y.Doc();
  setProsemirrorJSON(doc, json);
  return doc;
}

const notion = (block: Record<string, unknown>) =>
  blocksToDoc([{ object: "block", id: "b1", has_children: false, ...block }] as never, { pageFor: () => null, saveFile: async () => null, note: () => {} });
const annotations = { bold: false, italic: false, strikethrough: false, underline: false, code: false, color: "default" };

describe("a link the server writes", () => {
  it("has what the editor writes with one: the list is the editor's own schema", () => {
    const schema = JSON.parse(fs.readFileSync(new URL("../../../packages/document-model/test/fixtures/web-schema.json", import.meta.url), "utf8"));
    const { href, ...rest } = schema.marks.link.attrs as Record<string, { default: unknown }>;
    expect(href).toBeDefined();
    expect(LINK_DEFAULTS).toEqual(Object.fromEntries(Object.entries(rest).map(([name, { default: value }]) => [name, value])));
  });

  const sources: [string, () => ProseMirrorNode | Promise<ProseMirrorNode>][] = [
    ["Markdown (API, MCP, capture)", () => parseMarkdown(`Read [here](${HREF}) now`)],
    ["a Markdown file", () => parseMarkdown(`Read [here](${HREF}) now`, { links: { page: () => null, file: () => null } })],
    [
      "a Markdown file with a link to another file of the import",
      () =>
        parseMarkdown("Read [here](a.pdf) now", {
          links: { page: () => null, file: () => ({ url: HREF, name: "a.pdf", size: 1, mimeType: "application/pdf" }) },
        }),
    ],
    ["an HTML page", () => parseHtml(`<p>Read <a href="${HREF}">here</a> now</p>`).doc],
    [
      "Notion's text",
      () =>
        notion({
          type: "paragraph",
          paragraph: { rich_text: [{ type: "text", text: { content: "here", link: { url: HREF } }, plain_text: "here", href: HREF, annotations }] },
        }),
    ],
    ["a Notion block shown as a link", () => notion({ type: "embed", embed: { url: HREF, caption: [] } })],
    ["the editor's JSON with an address alone", () => checkContent(line({ href: HREF }), "someone")],
  ];
  it.each(sources)("is complete from %s", async (_name, convert) => {
    const json = await convert();
    const doc = stored(json);
    expect(storedLinks(doc)).toEqual([full()]);
    // It reads the same.
    const links = { page: () => null, file: () => null };
    expect(toMarkdown(yDocToProsemirrorJSON(doc), links)).toBe(toMarkdown(json, links));
  });

  it("keeps everything it was given, also what the server doesn't know", () => {
    const given = { href: HREF, target: null, rel: "nofollow", class: "x", title: "A title", icon: "📘", "data-other": { a: 1 } };
    expect(storedLinks(stored(line(given)))).toEqual([given]);
    expect(storedLinks(stored(line({ href: HREF, title: "A title", "data-other": 1 })))).toEqual([full({ title: "A title", "data-other": 1 })]);
  });

  it("is the same text once it is stored: the history and a restore compare bodies as text", () => {
    const given = { href: HREF, target: "_blank", rel: "noopener noreferrer nofollow", class: null, title: null, icon: null };
    for (const attrs of [
      given,
      { icon: null, title: "A title", href: HREF, class: null, rel: "nofollow", target: null },
      { href: HREF },
      { href: HREF, title: "A title", "data-other": 1 },
      { href: "" },
    ]) {
      const once = yDocToProsemirrorJSON(stored(line(attrs)));
      expect(JSON.stringify(yDocToProsemirrorJSON(stored(once)))).toBe(JSON.stringify(once));
      // What was given comes first, in its order, and a link of the editor's is not changed at all.
      const [link] = once.content![0]!.content![1]!.marks!;
      expect(Object.entries(link!.attrs!).slice(0, Object.keys(attrs).length)).toEqual(Object.entries(attrs));
      if (Object.keys(attrs).length === 6) expect(JSON.stringify(once)).toBe(JSON.stringify(line(attrs)));
    }
  });

  it("leaves the other marks, link chips and link cards as they were given", () => {
    const marks = [{ type: "bold" }, { type: "textColor", attrs: { color: "red" } }];
    const json: ProseMirrorNode = {
      type: "doc",
      content: [
        {
          type: "paragraph",
          content: [
            { type: "text", text: "a", marks },
            { type: "linkChip", attrs: { href: HREF, title: "Chip" } },
          ],
        },
        { type: "linkCards", attrs: { cards: [{ href: HREF, title: "Card" }] } },
      ],
    };
    expect(yDocToProsemirrorJSON(stored(json))).toEqual(json);
  });
});

describe("a page written through", () => {
  let app: FastifyInstance;
  let boris: Client;
  let space: string;
  beforeEach(async () => {
    app = await makeApp(undefined, { DEMO_PAGE: "true" });
    boris = await setupAdmin(app);
    space = await boris.personalWorkspace();
  });
  afterEach(() => app.close());

  const linksOf = (pageId: string) => {
    const doc = new Y.Doc();
    Y.applyUpdate(doc, new Uint8Array(app.db.select({ state: pages.contentState }).from(pages).where(eq(pages.id, pageId)).get()!.state!));
    return storedLinks(doc);
  };

  it("the content routes has complete links; adding to its end leaves the links it has as they were", async () => {
    const id = await boris.createPage(space, "Notes");
    expect((await boris.put(`/api/pages/${id}/content`, { content: line({ href: HREF }) })).statusCode).toBe(200);
    expect(linksOf(id)).toEqual([full()]);

    // A link stored before, with its address alone.
    const old = new Y.Doc();
    const paragraph = new Y.XmlElement("paragraph");
    old.getXmlFragment("default").insert(0, [paragraph]);
    paragraph.insert(0, [new Y.XmlText("here")]);
    (paragraph.get(0) as Y.XmlText).format(0, 4, { link: { href: HREF } });
    app.db
      .update(pages)
      .set({ contentState: Buffer.from(Y.encodeStateAsUpdate(old)) })
      .where(eq(pages.id, id))
      .run();
    expect((await boris.post(`/api/pages/${id}/content`, { markdown: `[there](${HREF})` })).statusCode).toBe(200);
    expect(linksOf(id)).toEqual([{ href: HREF }, full()]);
  });

  it.each<[string, () => Record<string, unknown>]>([
    ["Markdown", () => ({ markdown: `Read [here](${HREF}) and **[there](${HREF}/b "A title")**\n\n- [ ] [task](mailto:a@example.org)` })],
    ["HTML", () => ({ content: parseHtml(`<p>Read <a href="${HREF}">here</a> <a href="${HREF}"><b>there</b></a></p>`).doc })],
    ["the editor's JSON", () => ({ content: line({ href: HREF, title: "A title" }) })],
  ])("%s reads the same in a duplicate and in public, which have complete links too", async (_name, body) => {
    const id = (await boris.post("/api/pages", { workspaceId: space, parentId: null, title: "Notes", ...body() })).json().page.id as string;
    const copy = (await boris.post(`/api/pages/${id}/duplicate`)).json().page.id as string;
    const row = (pageId: string) => app.db.select({ json: pages.contentJson, text: pages.contentText }).from(pages).where(eq(pages.id, pageId)).get()!;
    expect(linksOf(id).length).toBeGreaterThan(0);
    for (const link of linksOf(id)) expect(Object.keys(link as object).sort()).toEqual(Object.keys(full()).sort());
    expect(linksOf(copy)).toEqual(linksOf(id));
    expect({ ...row(copy), json: JSON.stringify(row(copy).json) }).toEqual({ ...row(id), json: JSON.stringify(row(id).json) });
    const { token } = (await boris.put(`/api/pages/${id}/public-link`, { includeSubpages: false })).json().link;
    const shown = await boris.get(`/api/public/${token}/pages/${id}`);
    expect(shown.statusCode, shown.body).toBe(200);
    expect(shown.json().page.content).toEqual(row(id).json);
  });

  it("an AI agent (MCP) has complete links", async () => {
    const base = await app.listen({ port: 0, host: "127.0.0.1" });
    const { token } = (await boris.post("/api/tokens", { name: "Agent", workspaceIds: [space], readOnly: false, expiresInDays: null })).json();
    const agent = new McpClient({ name: "test", version: "1.0.0" });
    await agent.connect(new StreamableHTTPClientTransport(new URL(`${base}/mcp`), { requestInit: { headers: { authorization: `Bearer ${token}` } } }));
    const id = await boris.createPage(space, "Notes");
    const res = (await agent.callTool({ name: "append_to_page", arguments: { pageId: id, markdown: `Read [here](${HREF})` } })) as {
      isError?: boolean;
      content: unknown;
    };
    expect(res.isError ?? false, JSON.stringify(res.content)).toBe(false);
    expect(linksOf(id)).toEqual([full()]);
    await agent.close();
  });

  it("the demo has complete links", async () => {
    await boris.get("/api/home");
    const { pages: tree } = (await boris.get(`/api/workspaces/${space}/pages`)).json() as { pages: { id: string; parentId: string | null }[] };
    expect(linksOf(tree.find((p) => !p.parentId)!.id)).toEqual([{ ...LINK_DEFAULTS, href: "https://example.com" }]);
  });
});
