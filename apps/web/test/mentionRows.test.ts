import { getExtensionField, getSchema, type Editor } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import { EditorState, type Plugin } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import { createSuggestionExtension } from "../src/editor/suggestion";
import { describe, expect, it, vi } from "vitest";
import type { PageSummary, SearchResult } from "@nibloft/shared";
import { mentionItems, mentionRowItems, type CommandContext } from "../src/editor/commands";
import { api } from "../src/lib/api";

vi.hoisted(() => vi.stubGlobal("document", { querySelector: () => null, documentElement: { style: {} } }));
const menu = vi.hoisted(() => vi.fn());
vi.mock("@tiptap/react", async (original) => ({
  ...(await original<typeof import("@tiptap/react")>()),
  ReactRenderer: class {
    updateProps = menu;
    destroy() {}
  },
}));
vi.mock("../src/lib/api", async (original) => ({ ...(await original<typeof import("../src/lib/api")>()), api: vi.fn() }));

const page: PageSummary = { id: "p", title: "Reunion page", kind: "page", pageType: null, icon: null, position: 0, parentId: null, workspaceId: "w" };
const ctx: CommandContext = {
  pageId: "current",
  workspaceId: "w",
  userId: "u",
  plugins: [],
  onPageCreated: () => {},
  linkablePages: () => [page, { ...page, id: "old", kind: "row", title: "Reunion cached row" }],
  people: () => [{ id: "u", name: "Reunion person", email: "r@example.org", avatarUrl: null }],
  groups: () => [{ id: "g", name: "Reunion group", memberCount: 2, description: "", mine: true, scim: false }],
};
const row = (id: string, title: string, extra: Partial<SearchResult> = {}): SearchResult => ({
  id,
  title,
  icon: null,
  pageType: null,
  kind: "row",
  path: ["Work", "Projects"],
  snippet: "",
  ...extra,
});

describe("@ suggestions", () => {
  it("keeps local people, groups and pages in order without using cached rows or fetching an unfiltered list", async () => {
    expect(mentionItems(ctx)({ query: "reun" }).map((item) => item.title)).toEqual(["Reunion person", "Reunion group", "Reunion page"]);
    const rows = mentionRowItems(ctx);
    for (const query of ["", "  ", "---", "🎉", "x".repeat(201)]) expect(await rows({ query, signal: new AbortController().signal })).toEqual([]);
    expect(await rows({ query: "reun", signal: AbortSignal.abort() })).toEqual([]);
    expect(api).not.toHaveBeenCalled();
  });

  it("shows local matches immediately, cancels stale requests, and appends only the latest rows", async () => {
    vi.useFakeTimers();
    const popup = { style: {}, appendChild: vi.fn(), remove: vi.fn() };
    vi.stubGlobal("document", { createElement: () => popup, body: { appendChild: vi.fn() } });
    const schema = getSchema([StarterKit]);
    const view = { dom: { querySelector: () => ({ getBoundingClientRect: () => null }) } } as unknown as EditorView;
    const editor = {
      view,
      isEditable: true,
      get state() {
        return view.state;
      },
    } as Editor;
    const extension = createSuggestionExtension("pageMentions", "@", mentionItems(ctx), "empty", mentionRowItems(ctx));
    const [plugin]: Plugin[] = getExtensionField(extension, "addProseMirrorPlugins", { editor })();
    view.state = EditorState.create({ schema, plugins: [plugin] });
    const popupView = plugin.spec.view!(view);
    function type(text: string) {
      const prev = view.state;
      view.state = prev.apply(prev.tr.insertText(text));
      popupView.update!(view, prev);
    }
    const titles = () => menu.mock.lastCall![0].items.map((item: { title: string }) => item.title);
    let resolveStale!: (data: { results: SearchResult[] }) => void;
    const stale = new Promise<{ results: SearchResult[] }>((resolve) => {
      resolveStale = resolve;
    });
    vi.mocked(api)
      .mockClear()
      .mockReturnValueOnce(stale)
      .mockResolvedValueOnce({ results: [row("new", "Reunion Alpha")] })
      .mockRejectedValueOnce(new Error("offline"));
    try {
      type("@r");
      type("e");
      expect(titles()).toEqual(["Reunion person", "Reunion group", "Reunion page"]);
      expect(api).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(150);
      expect(api).toHaveBeenCalledTimes(1);
      const oldSignal = vi.mocked(api).mock.calls[0][1]?.signal;
      type("u");
      expect(oldSignal?.aborted).toBe(true);
      await vi.advanceTimersByTimeAsync(150);
      resolveStale({ results: [row("old", "Removed")] });
      await vi.advanceTimersByTimeAsync(1);
      expect(titles()).toEqual(["Reunion person", "Reunion group", "Reunion page", "Reunion Alpha"]);
      type("n");
      await vi.advanceTimersByTimeAsync(150);
      expect(titles()).toEqual(["Reunion person", "Reunion group", "Reunion page"]);
    } finally {
      popupView.destroy?.();
      vi.useRealTimers();
    }
  });

  it("promotes exact titles below the six-row cutoff, preserving order within each group", async () => {
    const partials = Array.from({ length: 7 }, (_, i) => row(String(i), "Task " + (10 + i)));
    vi.mocked(api).mockResolvedValueOnce({
      results: [...partials, row("exact", "Task 1"), row("other", "Tásk 1"), row("current", "Task 1")],
    });
    const items = await mentionRowItems(ctx)({ query: " tASK 1 ", signal: new AbortController().signal });
    expect(items.map((item) => item.title)).toEqual(["Task 1", "Tásk 1", "Task 10", "Task 11", "Task 12", "Task 13"]);
  });

  it("keeps a row found by its key, whatever its title says, first and with the key", async () => {
    vi.mocked(api).mockResolvedValueOnce({ results: [row("keyed", "Fix the header", { key: "WEB-12" }), row("words", "About web-12")] });
    const items = await mentionRowItems(ctx)({ query: "web-12", signal: new AbortController().signal });
    expect(items.map((item) => [item.title, item.hint])).toEqual([
      ["Fix the header", "WEB-12 · Projects"],
      ["About web-12", "Projects"],
    ]);
  });

  it("preserves server ranking, labels rows by database, and inserts the selected id", async () => {
    vi.mocked(api).mockResolvedValueOnce({
      results: [
        row("current", "Reunion Alpha"),
        row("body", "Notes", { snippet: "Reunion Alpha" }),
        row("file", "Reunion Alpha", { file: { id: "f", name: "x" } }),
        row("p", "Reunion Alpha", { kind: "page" }),
        row("best", "Réunion-Alpha"),
        row("best", "Réunion-Alpha"),
        row("other", "Réunion-Alpha", { path: ["Other"] }),
        ...Array.from({ length: 10 }, (_, i) => row(String(i), "ALP reunion " + i)),
      ],
    });
    const signal = new AbortController().signal;
    const items = await mentionRowItems(ctx)({ query: " reun al ", signal });
    expect(api).toHaveBeenCalledWith("/search?kind=row&rowTitles=1&limit=20&q=reun%20al", { signal });
    expect(items.map((item) => item.title)).toEqual(["Réunion-Alpha", "Réunion-Alpha", "ALP reunion 0", "ALP reunion 1", "ALP reunion 2", "ALP reunion 3"]);
    expect(items.slice(0, 2).map((item) => item.hint)).toEqual(["Projects", "Other"]);
    const chain = { focus: vi.fn().mockReturnThis(), deleteRange: vi.fn().mockReturnThis(), insertPageLink: vi.fn().mockReturnThis(), run: vi.fn() };
    const range = { from: 4, to: 12 };
    items[1].runIn({ chain: () => chain } as unknown as Editor, range);
    expect(chain.deleteRange).toHaveBeenCalledWith(range);
    expect(chain.insertPageLink).toHaveBeenCalledWith({ pageId: "other" });
  });
});
