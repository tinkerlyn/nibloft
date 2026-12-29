import { getExtensionField, getSchema, getText, getTextSerializersFromSchema, type Editor } from "@tiptap/core";
import { DOMParser, Slice } from "@tiptap/pm/model";
import { EditorState, type Plugin } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import StarterKit from "@tiptap/starter-kit";
import { describe, expect, it, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import { cachedPageTitle, keys } from "../src/lib/queries";
import { LinkChip, LinkPaste, NibloftLink } from "../src/editor/links";
import { PageLink, Video } from "../src/editor/nodes";

vi.hoisted(() => {
  vi.stubGlobal("document", { querySelector: () => null, documentElement: { style: {} } });
  vi.stubGlobal("location", new URL("https://notes.example/page/current"));
});

const schema = getSchema([StarterKit.configure({ link: false }), NibloftLink, LinkChip, PageLink, Video]);

// Supply the anchor and text nodes to ProseMirror's actual clipboard parser, including competing link rules.
function paste(attrs: Record<string, string>, text: string) {
  const anchor = {
    nodeType: 1,
    nodeName: "A",
    textContent: text,
    firstChild: { nodeType: 3, nodeName: "#text", nodeValue: text, nextSibling: null },
    nextSibling: null,
    dataset: { title: attrs["data-title"], icon: attrs["data-icon"] },
    getAttribute: (name: string) => attrs[name] ?? null,
    matches: (selector: string) => {
      const match = /^a(?:\.([\w-]+))?\[([\w-]+)\]$/.exec(selector);
      return !!match && (!match[1] || attrs.class?.split(" ").includes(match[1])) && match[2] in attrs;
    },
  };
  return DOMParser.fromSchema(schema).parseSlice({ firstChild: anchor } as unknown as HTMLElement);
}

function copy(pageId: string | null, title: string, source = schema) {
  const node = source.node("pageLink", { pageId, title });
  const [tag, attrs, ...inside] = node.type.spec.toDOM!(node) as [string, Record<string, string>, ...string[]];
  const text = inside.join("");
  expect(tag).toBe("a");
  return {
    attrs,
    text,
    slice: paste(attrs, text),
    plain: getText(source.node("paragraph", null, [node]), { textSerializers: getTextSerializersFromSchema(source) }),
  };
}

describe("page and database row mentions on the clipboard", () => {
  it.each(["📄 A & B", "", "🚀 Roadmap", "123"])("copies the exact title %j, and pastes the page alone, without a link mark", (title) => {
    const { attrs, slice, plain } = copy("row-1", title);
    expect(slice.content.firstChild?.toJSON()).toEqual({ type: "pageLink", attrs: { pageId: "row-1", title: null } });
    expect(attrs.href).toBe("https://notes.example/page/row-1");
    if (title) expect(plain).toBe(title);
  });

  it("reads legacy and public mentions, without the title they were shown with", () => {
    expect(paste({ "data-page-link": "abc", href: "/page/abc" }, "📄 Example").content.firstChild?.attrs).toEqual({ pageId: "abc", title: null });
    expect(paste({ class: "page-link", href: "/p/token/row_1?view=1" }, "🚀 Launch").content.firstChild?.attrs).toEqual({ pageId: "row_1", title: null });
    // A broken link keeps its words: there is no page to ask for a title.
    expect(paste({ "data-page-link": "" }, "📄 # Project").content.firstChild?.attrs).toEqual({ pageId: null, title: "# Project" });
    expect(copy(null, "Private").slice.content.firstChild?.attrs).toEqual({ pageId: null, title: "Private" });
  });

  it("copies a live rename and redacts failed lookups, including in plain text", async () => {
    const qc = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    const live = getSchema([StarterKit, PageLink.configure({ titleFor: (id) => cachedPageTitle(qc, id) })]);
    const queryKey = keys.page("row-1");
    qc.setQueryData(queryKey, { id: "row-1", title: "Renamed" });
    const renamed = copy("row-1", "Original", live);
    expect(renamed.plain).toBe("Renamed");
    expect(renamed.slice.content.firstChild?.attrs).toEqual({ pageId: "row-1", title: null });
    await expect(qc.fetchQuery({ queryKey, queryFn: () => Promise.reject(new Error("Denied")) })).rejects.toThrow("Denied");
    const denied = copy("row-1", "Original", live);
    expect(denied.attrs.href).toBeUndefined();
    expect(denied.slice.content.firstChild?.attrs.pageId).toBeNull();
    expect(JSON.stringify(denied)).not.toMatch(/Original|Renamed|row-1/);
    qc.clear();
  });

  it("puts the key of an item before its title, and shows its key and status to readers of a public page", () => {
    const qc = new QueryClient();
    qc.setQueryData([...keys.page("text"), "links"], new Map([["row-1", { id: "row-1", title: "Fix login", item: { key: "WEB-12" } }]]));
    expect(copy("row-1", "", getSchema([StarterKit, PageLink.configure({ titleFor: (id) => cachedPageTitle(qc, id) })])).plain).toBe("WEB-12 Fix login");
    qc.clear();
    const status = { id: "s", name: "In progress", color: "blue", group: "in_progress" } as const;
    const source = getSchema([StarterKit, PageLink.configure({ live: false, items: { "row-1": { key: "WEB-12", status } } })]);
    const shown = (pageId: string | null) => {
      const node = source.node("pageLink", { pageId, title: "Fix login" });
      return JSON.stringify((node.type.spec.toDOM!(node) as unknown as unknown[]).slice(2));
    };
    expect(shown("row-1")).toMatch(/"WEB-12".*"Fix login".*page-link-in_progress.*"In progress"/);
    // An older version, of a page whose text has the link today as well: the key once, in what is copied too.
    const older = getSchema([StarterKit, PageLink.configure({ titleFor: () => "WEB-12 Fix login", items: { "row-1": { key: "WEB-12", status } } })]);
    const node = older.node("pageLink", { pageId: "row-1", title: "Fix login" });
    expect(JSON.stringify(node.type.spec.toDOM!(node)).match(/WEB-12/g)).toHaveLength(1);
    expect(copy("row-1", "Fix login", older).plain).toBe("WEB-12 Fix login");
    expect(shown("row-2")).toBe('["📄 ","Fix login"]');
    expect(shown(null)).not.toContain("WEB-12");
  });

  function pasteHandlers() {
    vi.stubGlobal("window", { location });
    const state = EditorState.create({ schema });
    const dispatch = vi.fn();
    const view = { editable: true, state, dispatch, focus: vi.fn() } as unknown as EditorView;
    function handle(extension: typeof LinkPaste | typeof Video, text: string, slice: Slice) {
      const [plugin]: Plugin[] = getExtensionField(extension, "addProseMirrorPlugins", { editor: { schema } as Editor, type: schema.nodes.video })();
      const event = { clipboardData: { files: [], getData: () => text } } as unknown as ClipboardEvent;
      return plugin.props.handlePaste!.call(plugin, view, event, slice);
    }
    return { state, dispatch, handle };
  }

  it.each(["https://example.net/", "https://youtu.be/dQw4w9WgXcQ"])("keeps the original foreign link when the mention title is %s", (title) => {
    const foreign = getSchema([StarterKit, PageLink.configure({ hrefFor: (id) => `https://other.example/page/${id}` })]);
    const { plain, slice } = copy("abc", title, foreign);
    const { state, dispatch, handle } = pasteHandlers();
    const link = { type: "text", marks: [{ type: "link", attrs: { href: "https://other.example/page/abc" } }] };
    expect(plain).toBe(title);
    expect(slice.content.firstChild?.toJSON()).toMatchObject(link);
    // Both handlers must defer to ProseMirror's normal insertion into the empty paragraph.
    const handled = handle(LinkPaste, plain, slice) || handle(Video, plain, slice);
    const tr = handled ? dispatch.mock.calls[0][0] : state.tr.replaceSelection(slice);
    expect(tr.doc.firstChild.toJSON()).toMatchObject({ type: "paragraph", content: [link] });
    expect(dispatch).not.toHaveBeenCalled();
  });

  it("keeps URL-shaped mentions ahead of URL and video paste, leaving ordinary text and URLs alone", () => {
    const { handle, dispatch } = pasteHandlers();
    const url = "https://example.org/page/abc";
    const video = "https://youtu.be/dQw4w9WgXcQ";
    expect(handle(LinkPaste, url, copy("abc", url).slice)).toBe(false);
    expect(handle(Video, video, copy("abc", video).slice)).toBe(false);
    expect(handle(LinkPaste, "ordinary text", Slice.empty)).toBe(false);
    expect(dispatch).not.toHaveBeenCalled();
    expect(handle(LinkPaste, url, Slice.empty)).toBe(true);
    expect(dispatch.mock.calls[0][0].doc.firstChild.firstChild.marks[0].attrs.href).toBe(url);
    expect(handle(LinkPaste, video, Slice.empty)).toBe(false);
    expect(handle(Video, video, Slice.empty)).toBe(true);
    expect(dispatch.mock.calls[1][0].doc.firstChild.toJSON()).toMatchObject({ type: "video", attrs: { src: video } });
    // Some sources also supply an HTML anchor for the same bare address.
    expect(handle(LinkPaste, url, paste({ href: url }, url))).toBe(true);
    expect(handle(Video, video, paste({ href: video }, video))).toBe(true);
  });

  it("leaves ordinary links, other instances and mismatched or nested addresses to the link mark", () => {
    for (const href of ["https://other.example/page/abc", "https://other.example/p/token/abc", "/page/abc/history", "/page/different", "/other/page/abc"]) {
      const node = paste({ href, "data-page-link": "abc", class: "page-link" }, "Label").content.firstChild!;
      expect(node.text).toBe("Label");
      expect(node.marks[0]).toMatchObject({ type: { name: "link" }, attrs: { href } });
    }
    expect(paste({ href: "/page/abc" }, "Custom label").content.firstChild?.marks[0].type.name).toBe("link");
    expect(paste({ href: "/page/abc", "data-link-chip": "", "data-title": "Chip" }, "Chip").content.firstChild?.type.name).toBe("linkChip");
    expect(paste({ "data-page-link": "../admin" }, "Invalid").content.firstChild?.text).toBe("Invalid");
  });
});
