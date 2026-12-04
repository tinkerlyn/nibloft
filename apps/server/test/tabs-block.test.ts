import { afterEach, beforeEach, describe, expect, it } from "vitest";
import type { FastifyInstance } from "fastify";
import { MAX_TAB_TITLE, t } from "@nibloft/shared";
import { prosemirrorToText, type ProseMirrorNode } from "../src/collab.js";
import { parseHtml } from "../src/html-in.js";
import { toMarkdown } from "../src/markdown.js";
import { checkContent, parseMarkdown } from "../src/markdown-in.js";
import { blocksToDoc } from "../src/notion/blocks.js";
import { Client, makeApp, setupAdmin } from "./helpers.js";

// The tabs block of the editor (apps/web/src/editor/tabsBlock.ts): a "tabsBlock" holding one "tabsPanel" per tab,
// each with its title and its blocks.

const text = (s: string): ProseMirrorNode => ({ type: "text", text: s });
const p = (s = ""): ProseMirrorNode => (s ? { type: "paragraph", content: [text(s)] } : { type: "paragraph" });
const doc = (...content: ProseMirrorNode[]): ProseMirrorNode => ({ type: "doc", content });
const tabs = (...panels: [string, ...ProseMirrorNode[]][]): ProseMirrorNode => ({
  type: "tabsBlock",
  content: panels.map(([title, ...content]) => ({ type: "tabsPanel", attrs: { id: `id-${title || "none"}`, title }, content })),
});
const links = { file: () => null, page: () => null };

/** The tabs of a document, without their ids: [title, the types (and texts) of their blocks]. */
function outline(node: ProseMirrorNode): unknown {
  if (node.type === "text") return node.text;
  if (node.type === "tabsPanel") return { tab: node.attrs?.title, content: (node.content ?? []).map(outline) };
  return { [node.type]: (node.content ?? []).map(outline) };
}

describe("tabs in Markdown", () => {
  const page = doc(
    p("Avant"),
    tabs(
      ["Aperçu", p("Premier")],
      ["", p("Second"), { type: "heading", attrs: { level: 2 }, content: [text("Titre")] }],
      ["*Notes*", tabs(["Dedans", p("Profond")])],
    ),
    p("Après"),
  );

  it("are written as titled sections, one tab after the other", () => {
    expect(toMarkdown(page, links)).toBe(
      [
        "Avant",
        "<!-- tabs -->",
        "<!-- tab -->\n#### Aperçu",
        "Premier",
        `<!-- tab -->\n#### ${t("tabsBlock.untitled", { number: 2 })}`,
        "Second",
        "## Titre",
        "<!-- tab -->\n#### \\*Notes\\*",
        "<!-- tabs -->",
        "<!-- tab -->\n#### Dedans",
        "Profond",
        "<!-- /tabs -->",
        "<!-- /tabs -->",
        "Après",
      ].join("\n\n"),
    );
  });

  it("are read back as tabs by the import from files, tabs inside tabs too", () => {
    const back = parseMarkdown(toMarkdown(page, links), {});
    expect(outline(back)).toEqual({
      doc: [
        { paragraph: ["Avant"] },
        {
          tabsBlock: [
            { tab: "Aperçu", content: [{ paragraph: ["Premier"] }] },
            // A tab without a title comes back with the title it was exported with.
            { tab: t("tabsBlock.untitled", { number: 2 }), content: [{ paragraph: ["Second"] }, { heading: ["Titre"] }] },
            { tab: "*Notes*", content: [{ tabsBlock: [{ tab: "Dedans", content: [{ paragraph: ["Profond"] }] }] }] },
          ],
        },
        { paragraph: ["Après"] },
      ],
    });
    const ids = JSON.stringify(back).match(/"id":"[^"]+"/g)!;
    expect(new Set(ids).size).toBe(4);
  });

  it("gives an empty tab an empty line, and text before the first tab a tab of its own", () => {
    const back = parseMarkdown("<!-- tabs -->\n\nLoose\n\n<!-- tab -->\n### Empty\n\n<!-- /tabs -->", {});
    expect(outline(back)).toEqual({
      doc: [
        {
          tabsBlock: [
            { tab: "", content: [{ paragraph: ["Loose"] }] },
            { tab: "Empty", content: [{ paragraph: [] }] },
          ],
        },
      ],
    });
  });

  it("stay as they are written in Markdown sent through the API, like toggles", () => {
    const back = parseMarkdown(toMarkdown(page, links));
    expect(JSON.stringify(back)).not.toContain("tabsBlock");
    expect(prosemirrorToText(back)).toContain("Profond");
  });
});

describe("tabs sent through the API", () => {
  it("are known blocks, whose tabs always get an id and a title", () => {
    const checked = checkContent(
      doc({
        type: "tabsBlock",
        content: [
          { type: "tabsPanel", content: [p("a")] },
          { type: "tabsPanel", attrs: { id: "<script>", title: `  ${"x".repeat(MAX_TAB_TITLE + 20)} `, extra: 1 }, content: [p("b")] },
          { type: "tabsPanel", attrs: { id: "keep-me", title: 42 }, content: [p("c")] },
        ],
      }),
      "user",
    );
    const panels = checked.content![0]!.content!;
    expect(panels[0]!.attrs).toEqual({ id: expect.stringMatching(/^[\w-]+$/), title: "" });
    expect(panels[1]!.attrs!.id).not.toBe("<script>");
    expect(panels[1]!.attrs!.title).toHaveLength(MAX_TAB_TITLE);
    expect(panels[1]!.attrs).not.toHaveProperty("extra");
    expect(panels[2]!.attrs).toEqual({ id: "keep-me", title: "" });
  });
});

describe("tabs in imported HTML", () => {
  it("are read as the editor writes them (copied from a page)", () => {
    const html =
      '<div data-tabs-block="" class="tabs-block">' +
      '<div data-id="a" data-title="Plan" data-tabs-panel=""><div data-tabs-title="">Plan</div><div data-tabs-content=""><p>Un</p></div></div>' +
      '<div data-tabs-panel="" data-title=""><div data-tabs-title="">Tab</div><div data-tabs-content=""><ul><li>Deux</li></ul></div></div>' +
      "</div>";
    const { doc: parsed } = parseHtml(`<html><body><h1>Page</h1>${html}</body></html>`);
    expect(outline(parsed)).toEqual({
      doc: [
        {
          tabsBlock: [
            { tab: "Plan", content: [{ paragraph: ["Un"] }] },
            { tab: "", content: [{ bulletList: [{ listItem: [{ paragraph: ["Deux"] }] }] }] },
          ],
        },
      ],
    });
  });
});

describe("Notion tabs", () => {
  it("become a tabs block: each paragraph a tab, its text (and emoji) the title, its children the content", async () => {
    const block = (id: string, type: string, data: Record<string, unknown>, children?: unknown[]) =>
      ({ object: "block", id, type, has_children: !!children, [type]: data, ...(children ? { children } : {}) }) as never;
    const rich = (s: string) => ({ rich_text: [{ type: "text", plain_text: s, text: { content: s } }] });
    const notes: string[] = [];
    const converted = await blocksToDoc(
      [
        block("t", "tab", {}, [
          block("t1", "paragraph", { ...rich("Overview"), icon: { type: "emoji", emoji: "📋" } }, [block("c1", "paragraph", rich("First"))]),
          block("t2", "paragraph", rich("Details"), [block("c2", "to_do", { ...rich("Check"), checked: true })]),
          block("t3", "paragraph", rich("Empty")),
        ]),
      ],
      { pageFor: () => null, saveFile: async () => null, note: (what) => notes.push(what) },
    );
    expect(outline(converted)).toEqual({
      doc: [
        {
          tabsBlock: [
            { tab: "📋 Overview", content: [{ paragraph: ["First"] }] },
            { tab: "Details", content: [{ taskList: [{ taskItem: [{ paragraph: ["Check"] }] }] }] },
            { tab: "Empty", content: [{ paragraph: [] }] },
          ],
        },
      ],
    });
    expect(notes).toEqual([]);
  });
});

describe("tabs in a page", () => {
  let app: FastifyInstance;
  let boris: Client;
  beforeEach(async () => {
    app = await makeApp();
    boris = await setupAdmin(app);
  });
  afterEach(async () => {
    await app.close();
  });

  it("are found by search, in every tab and by their titles, and exported to Markdown", async () => {
    const ws = await boris.personalWorkspace();
    const id = await boris.createPage(ws, "Voyage");
    const put = await boris.put(`/api/pages/${id}/content`, {
      content: doc(tabs(["Itinéraire", p("Lisbonne puis Porto")], ["Budget", p("Hébergement compris")])),
    });
    expect(put.statusCode, put.body).toBe(200);

    const search = async (q: string) => (await boris.get(`/api/search?q=${encodeURIComponent(q)}`)).json().results as { id: string; snippet: string }[];
    // The text of a tab that isn't the first, and a tab's title.
    expect((await search("hebergement")).map((r) => r.id)).toEqual([id]);
    expect((await search("itineraire")).map((r) => r.id)).toEqual([id]);

    const { markdown, content } = (await boris.get(`/api/pages/${id}/content`)).json();
    expect(markdown).toContain("<!-- tab -->\n#### Budget\n\nHébergement compris");
    expect(content.content[0].content.map((panel: ProseMirrorNode) => panel.attrs?.title)).toEqual(["Itinéraire", "Budget"]);
  });
});
