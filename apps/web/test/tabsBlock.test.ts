import { describe, expect, it } from "vitest";
import { getSchema } from "@tiptap/core";
import StarterKit from "@tiptap/starter-kit";
import type { DOMOutputSpec, Node, TagParseRule } from "@tiptap/pm/model";
import { EditorState, NodeSelection, TextSelection } from "@tiptap/pm/state";
import { MAX_TAB_TITLE, t } from "@nibloft/shared";
import {
  TabsBlock,
  TabsPanel,
  addTab,
  backspaceInEmptyTab,
  blockDepth,
  deleteTab,
  ensureTabIds,
  followOpenTab,
  moveTab,
  newTabsBlock,
  panelPos,
  renameTab,
  tabKeys,
  tabLabel,
  tabsAround,
} from "../src/editor/tabsBlock";
import { findHash, findText } from "../src/editor/blockAttrs";

// The tabs block of the page editor (tabsBlock.ts), not the tabs of open pages (tabs.test.ts).

const schema = getSchema([StarterKit, TabsBlock, TabsPanel]);
const p = (text = "") => schema.node("paragraph", null, text ? [schema.text(text)] : []);
const tab = (title: string, ...blocks: Node[]) => schema.node("tabsPanel", { id: `id-${title}`, title }, blocks.length ? blocks : [p()]);
const tabs = (...panels: Node[]) => schema.node("tabsBlock", null, panels);
const doc = (...blocks: Node[]) => schema.node("doc", null, blocks);

/** A page with text, a tabs block (A, B, C, each holding one line) and text. The tabs block is at 8. */
const page = () => doc(p("before"), tabs(tab("A", p("aaa")), tab("B", p("bbb")), tab("C", p("ccc"))), p("after"));
const BLOCK = 8;
/** Where a text of the page starts. */
const textAt = (d: Node, text: string) => {
  let found = -1;
  d.descendants((n, pos) => {
    if (found < 0 && n.isText && n.text === text) found = pos;
  });
  return found;
};
const stateWith = (d: Node, pos?: number) => {
  const state = EditorState.create({ doc: d, schema });
  return pos === undefined ? state : state.apply(state.tr.setSelection(TextSelection.create(state.doc, pos)));
};
/** The tabs of the block at `blockPos`: "title:text of its content". */
const tabsOf = (d: Node, blockPos = BLOCK) => {
  const out: string[] = [];
  d.nodeAt(blockPos)!.forEach((panel) => out.push(`${panel.attrs.title}:${panel.textContent}`));
  return out;
};
/** The text of the block the cursor is in. */
const cursorText = (state: EditorState) => state.selection.$head.parent.textContent;

describe("tabs block schema", () => {
  it("holds tabs, each with blocks of its own", () => {
    expect(() => page().check()).not.toThrow();
    expect(() => schema.nodes.tabsBlock!.createChecked(null, [])).toThrow();
    expect(() => schema.nodes.tabsPanel!.createChecked({ title: "A" }, [])).toThrow();
  });

  it("keeps a tab inside its tabs block", () => {
    expect(() => doc(tab("A")).check()).toThrow();
    expect(() => tabs(p("text")).check()).toThrow();
  });

  it("allows tabs inside a tab (so that tabs work in columns and columns in tabs)", () => {
    expect(() => doc(tabs(tab("Outer", tabs(tab("Inner", p("deep")))))).check()).not.toThrow();
  });

  it("gives a new block two empty tabs, with ids of their own", () => {
    const block = newTabsBlock(schema);
    expect(block.childCount).toBe(2);
    const keys = tabKeys(block);
    expect(new Set(keys).size).toBe(2);
    block.forEach((panel) => expect(panel.attrs.title).toBe(""));
    expect(newTabsBlock(schema, 4).childCount).toBe(4);
    expect(newTabsBlock(schema, 0).childCount).toBe(1);
  });

  it("shows “Tab 2” for a tab without a title", () => {
    const block = newTabsBlock(schema);
    expect(tabLabel(block.child(1), 1)).toBe(t("tabsBlock.untitled", { number: 2 }));
    expect(tabLabel(tab("  Notes  "), 0)).toBe("Notes");
  });
});

describe("the open tab", () => {
  it("stays the same tab wherever it moves", () => {
    expect(followOpenTab(["b", "a", "c"], { key: "a", index: 0 })).toEqual({ key: "a", index: 1 });
  });

  it("goes to the tab that takes the place of a deleted one (the next one)", () => {
    expect(followOpenTab(["a", "c"], { key: "b", index: 1 })).toEqual({ key: "c", index: 1 });
  });

  it("goes to the new last tab when the last one is deleted", () => {
    expect(followOpenTab(["a", "b"], { key: "c", index: 2 })).toEqual({ key: "b", index: 1 });
  });

  it("starts on the first tab", () => {
    expect(followOpenTab(["a", "b"], { key: null, index: 0 })).toEqual({ key: "a", index: 0 });
  });

  it("names a tab without an id by its place", () => {
    const block = tabs(schema.node("tabsPanel", { id: null, title: "" }, [p()]), tab("B"));
    expect(tabKeys(block)).toEqual(["#0", "id-B"]);
  });
});

describe("changing tabs", () => {
  it("adds an empty tab at the end, or after a given one", () => {
    const state = stateWith(page());
    const end = addTab(state, BLOCK)!;
    expect(end.index).toBe(3);
    expect(tabsOf(end.tr.doc)).toEqual(["A:aaa", "B:bbb", "C:ccc", ":"]);
    const after = addTab(state, BLOCK, 0)!;
    expect(after.index).toBe(1);
    expect(tabsOf(after.tr.doc)).toEqual(["A:aaa", ":", "B:bbb", "C:ccc"]);
    expect(after.tr.doc.nodeAt(BLOCK)!.child(1).attrs.id).toBeTruthy();
    expect(addTab(state, 0)).toBeNull();
  });

  it("renames a tab, trimmed and cut at the longest title", () => {
    const state = stateWith(page());
    expect(tabsOf(renameTab(state, BLOCK, 1, "  Notes ")!.doc)).toEqual(["A:aaa", "Notes:bbb", "C:ccc"]);
    expect(renameTab(state, BLOCK, 1, "B")).toBeNull();
    expect(renameTab(state, BLOCK, 5, "X")).toBeNull();
    const long = renameTab(state, BLOCK, 0, "x".repeat(MAX_TAB_TITLE + 50))!;
    expect(long.doc.nodeAt(BLOCK)!.child(0).attrs.title).toHaveLength(MAX_TAB_TITLE);
  });

  it("moves a tab with its content, the cursor in it going along", () => {
    const d = page();
    const state = stateWith(d, textAt(d, "aaa") + 1);
    const tr = moveTab(state, BLOCK, 0, 2)!;
    expect(tabsOf(tr.doc)).toEqual(["B:bbb", "C:ccc", "A:aaa"]);
    const after = state.apply(tr);
    expect(cursorText(after)).toBe("aaa");
    expect(after.selection.head).toBe(textAt(after.doc, "aaa") + 1);
    expect(tabsOf(moveTab(state, BLOCK, 2, 0)!.doc)).toEqual(["C:ccc", "A:aaa", "B:bbb"]);
    expect(moveTab(state, BLOCK, 1, 1)).toBeNull();
    expect(moveTab(state, BLOCK, 0, 3)).toBeNull();
  });

  it("keeps a selected block of a moved tab selected", () => {
    const d = page();
    const state = EditorState.create({ doc: d, schema, selection: NodeSelection.create(d, textAt(d, "bbb") - 1) });
    const after = state.apply(moveTab(state, BLOCK, 1, 0)!);
    expect(after.selection).toBeInstanceOf(NodeSelection);
    expect((after.selection as NodeSelection).node.textContent).toBe("bbb");
  });

  it("deletes a tab and its content; the cursor goes to the tab then shown", () => {
    const d = page();
    let state = stateWith(d, textAt(d, "bbb"));
    let after = state.apply(deleteTab(state, BLOCK, 1)!);
    expect(tabsOf(after.doc)).toEqual(["A:aaa", "C:ccc"]);
    expect(cursorText(after)).toBe("ccc");
    // The last tab: the one before it.
    state = stateWith(d, textAt(d, "ccc"));
    after = state.apply(deleteTab(state, BLOCK, 2)!);
    expect(tabsOf(after.doc)).toEqual(["A:aaa", "B:bbb"]);
    expect(cursorText(after)).toBe("bbb");
    // A cursor elsewhere stays where it was.
    state = stateWith(d, textAt(d, "after"));
    after = state.apply(deleteTab(state, BLOCK, 0)!);
    expect(cursorText(after)).toBe("after");
  });

  it("leaves the content of the last tab in place of the tabs block, as with a last column", () => {
    const d = doc(p("before"), tabs(tab("Only", p("one"), p("two"))), p("after"));
    const state = stateWith(d, textAt(d, "two"));
    const after = state.apply(deleteTab(state, BLOCK, 0)!);
    const texts: string[] = [];
    after.doc.forEach((n) => texts.push(`${n.type.name}:${n.textContent}`));
    expect(texts).toEqual(["paragraph:before", "paragraph:one", "paragraph:two", "paragraph:after"]);
  });
});

describe("Backspace in an empty tab", () => {
  const empty = () => doc(p("before"), tabs(tab("A", p("aaa")), tab("B"), tab("C", p("ccc"))), p("after"));
  const start = (d: Node, index: number) => panelPos(d.nodeAt(BLOCK)!, BLOCK, index) + 2;

  it("removes the tab, the cursor going to the end of the tab before", () => {
    const d = empty();
    const state = stateWith(d, start(d, 1));
    const after = state.apply(backspaceInEmptyTab(state)!);
    expect(tabsOf(after.doc)).toEqual(["A:aaa", "C:ccc"]);
    expect(cursorText(after)).toBe("aaa");
    expect(after.selection.head).toBe(textAt(after.doc, "aaa") + 3);
  });

  it("goes to the start of the next tab from an empty first tab", () => {
    const d = doc(p("before"), tabs(tab("A"), tab("B", p("bbb"))));
    const state = stateWith(d, start(d, 0));
    const after = state.apply(backspaceInEmptyTab(state)!);
    expect(tabsOf(after.doc)).toEqual(["B:bbb"]);
    expect(after.selection.head).toBe(textAt(after.doc, "bbb"));
  });

  it("turns a block with one empty tab back into an empty line", () => {
    const d = doc(p("before"), tabs(tab("A")), p("after"));
    const state = stateWith(d, start(d, 0));
    const after = state.apply(backspaceInEmptyTab(state)!);
    const types: string[] = [];
    after.doc.forEach((n) => types.push(`${n.type.name}:${n.textContent}`));
    expect(types).toEqual(["paragraph:before", "paragraph:", "paragraph:after"]);
    expect(after.selection.$head.parent.textContent).toBe("");
    expect(after.selection.$head.depth).toBe(1);
  });

  it("does nothing in a tab with text, or away from its start", () => {
    const d = empty();
    expect(backspaceInEmptyTab(stateWith(d, textAt(d, "aaa")))).toBeNull();
    expect(backspaceInEmptyTab(stateWith(d, textAt(d, "aaa") + 2))).toBeNull();
    expect(backspaceInEmptyTab(stateWith(d, textAt(d, "before")))).toBeNull();
  });
});

describe("tab ids", () => {
  it("gives tabs without an id, or with another tab's, one of their own", () => {
    const d = doc(tabs(schema.node("tabsPanel", { id: null, title: "" }, [p()]), tab("A"), tab("A")));
    const tr = ensureTabIds(stateWith(d))!;
    const keys = tabKeys(tr.doc.child(0));
    expect(keys[1]).toBe("id-A");
    expect(new Set(keys).size).toBe(3);
    expect(keys.every((k) => !k.startsWith("#"))).toBe(true);
  });

  it("changes nothing when every tab has its own", () => {
    expect(ensureTabIds(stateWith(page()))).toBeNull();
    // The same tab ids in two blocks (a block copied) are fine: tabs are named within their block.
    expect(ensureTabIds(stateWith(doc(page().child(1), page().child(1))))).toBeNull();
  });
});

describe("where a position is", () => {
  it("knows the tabs around it, the outermost first", () => {
    const d = doc(tabs(tab("A"), tab("B", tabs(tab("X"), tab("Y", p("deep"))))));
    const around = tabsAround(d.resolve(textAt(d, "deep")));
    expect(around.map((a) => a.index)).toEqual([1, 1]);
    expect(around[0]!.blockPos).toBe(0);
    expect(d.nodeAt(around[1]!.blockPos)!.type.name).toBe("tabsBlock");
    expect(tabsAround(page().resolve(2))).toEqual([]);
  });

  it("takes a tab's block, not the whole tabs block, as the block to move or insert below", () => {
    const d = page();
    const $in = d.resolve(textAt(d, "bbb"));
    expect($in.node(blockDepth($in)).textContent).toBe("bbb");
    expect(blockDepth($in)).toBe(3);
    expect(blockDepth(d.resolve(textAt(d, "after")))).toBe(1);
    expect(blockDepth(d.resolve(0))).toBe(0);
  });
});

describe("finding words of a page", () => {
  it("finds them in any tab, without case or accents, and in tab titles", () => {
    const d = doc(p("intro"), tabs(tab("Résumé", p("first")), tab("Plan", p("Le Café du coin"))));
    expect(d.nodeAt(findText(d, "cafe")!)!.textContent).toBe("Le Café du coin");
    expect(d.nodeAt(findText(d, "resume")!)!.type.name).toBe("tabsPanel");
    expect(findText(d, "nowhere")).toBeNull();
    expect(findText(d, "  ")).toBeNull();
  });

  it("links a search result found in a page's content to the first word found", () => {
    expect(findHash({ match: "content", snippet: "… le \u0001Café\u0002 du \u0001coin\u0002" })).toBe("#find=Caf%C3%A9");
    expect(findHash({ match: "title", snippet: "\u0001Plan\u0002" })).toBe("");
    expect(findHash({ match: "content", snippet: "\u0001report\u0002", file: { id: "f", name: "report.pdf" } })).toBe("");
    expect(findHash({ match: "content", snippet: "no mark" })).toBe("");
  });
});

/** HTML of a node as its renderHTML writes it (enough of ProseMirror's DOMSerializer for these nodes). */
function html(spec: DOMOutputSpec, hole = "…"): string {
  if (typeof spec === "string") return spec;
  if (!Array.isArray(spec)) throw new Error("not a spec");
  const [tag, ...rest] = spec as [string, ...unknown[]];
  let attrs = "";
  if (rest[0] && typeof rest[0] === "object" && !Array.isArray(rest[0])) {
    attrs = Object.entries(rest.shift() as Record<string, string>)
      .map(([k, v]) => ` ${k}="${v}"`)
      .join("");
  }
  const inner = rest.map((c) => (c === 0 ? hole : html(c as DOMOutputSpec, hole))).join("");
  return `<${tag}${attrs}>${inner}</${tag}>`;
}

describe("tabs in HTML (copy and paste)", () => {
  it("writes each tab's title in an attribute and above its content", () => {
    const block = page().child(1);
    expect(html(schema.nodes.tabsBlock!.spec.toDOM!(block))).toBe('<div data-tabs-block="" class="tabs-block">…</div>');
    const panel = block.child(1);
    expect(html(schema.nodes.tabsPanel!.spec.toDOM!(panel))).toBe(
      '<div data-id="id-B" data-title="B" data-tabs-panel="" class="tabs-panel"><div data-tabs-title="" class="tabs-panel-title">B</div><div data-tabs-content="">…</div></div>',
    );
    // A tab without a title is still named on paper, in an e-mail…
    const untitled = schema.node("tabsPanel", { id: "x", title: "" }, [p()]);
    expect(html(schema.nodes.tabsPanel!.spec.toDOM!(untitled))).toContain(`>${t("tabsBlock.tab")}</div>`);
  });

  it("reads the title back from its attribute and the content from its own element", () => {
    const rule = schema.nodes.tabsPanel!.spec.parseDOM![0] as TagParseRule;
    expect(rule.tag).toBe("div[data-tabs-panel]");
    const content = { id: "content" };
    const el = {
      querySelector: (sel: string) => (sel === ":scope > [data-tabs-content]" ? content : null),
      getAttribute: (name: string) => ({ "data-id": "abc", "data-title": "Notes" })[name] ?? null,
    } as unknown as HTMLElement;
    expect((rule.contentElement as (node: HTMLElement) => unknown)(el)).toBe(content);
    const attrs = schema.nodes.tabsPanel!.spec.attrs!;
    expect(attrs.title).toBeDefined();
    // The attributes' own parsing (TipTap's addAttributes), as the editor runs it on paste.
    const parsed = TabsPanel.config.addAttributes!.call({
      name: "tabsPanel",
      options: {},
      storage: {},
      parent: undefined,
      editor: undefined,
    } as never) as Record<string, { parseHTML: (el: HTMLElement) => unknown }>;
    expect(parsed.id!.parseHTML(el)).toBe("abc");
    expect(parsed.title!.parseHTML(el)).toBe("Notes");
    expect(schema.nodes.tabsBlock!.spec.parseDOM![0]).toMatchObject({ tag: "div[data-tabs-block]" });
  });
});
