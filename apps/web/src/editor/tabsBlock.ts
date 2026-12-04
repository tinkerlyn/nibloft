import { Node, mergeAttributes, type NodeViewRenderer } from "@tiptap/core";
import type { Node as PMNode, ResolvedPos, Schema } from "@tiptap/pm/model";
import { NodeSelection, Plugin, PluginKey, Selection, TextSelection, type EditorState, type Transaction } from "@tiptap/pm/state";
import type { EditorView } from "@tiptap/pm/view";
import { ySyncPluginKey } from "@tiptap/y-tiptap";
import { MAX_TAB_TITLE, t } from "@nibloft/shared";
import { randomId } from "../lib/browser";

/*
 * The tabs block: a row of titled tabs inside a page, each holding blocks of its own (Notion's "/tabs"). Not to be
 * confused with the tabs of open pages at the top of the window (lib/tabs.ts, TabBar.tsx).
 *
 * In the page it is a `tabsBlock` holding one `tabsPanel` per tab. A tab keeps its `title` and an `id` that names it
 * while tabs move; its content is any blocks, another tabs block included. Which tab is open is kept by each reader
 * (TabsController), never in the page: switching tabs changes nothing for the others, as with toggles.
 */

declare module "@tiptap/core" {
  interface Commands<ReturnType> {
    tabsBlock: { insertTabsBlock: (count?: number) => ReturnType };
  }
}

export const TABS_BLOCK = "tabsBlock";
export const TABS_PANEL = "tabsPanel";
/** How many tabs a new block has. */
export const DEFAULT_TABS = 2;

/* ---------- Tabs as data ---------- */

/** A tab's title as written (empty when it has none). */
export function tabTitle(panel: PMNode): string {
  return typeof panel.attrs.title === "string" ? panel.attrs.title.trim() : "";
}

/** What a tab shows: its title, or "Tab 2" while it has none. */
export function tabLabel(panel: PMNode, index: number): string {
  return tabTitle(panel) || t("tabsBlock.untitled", { number: index + 1 });
}

/** What names a tab in its block while tabs are added, moved and deleted: its id, or its place for a tab without one. */
export function tabKey(panel: PMNode, index: number): string {
  return typeof panel.attrs.id === "string" && panel.attrs.id ? panel.attrs.id : `#${index}`;
}

export function tabKeys(block: PMNode): string[] {
  const keys: string[] = [];
  block.forEach((panel, _, i) => keys.push(tabKey(panel, i)));
  return keys;
}

/** The tab a reader has open: its key, and its place when it was last seen (for when it goes away). */
export interface OpenTab {
  key: string | null;
  index: number;
}

/**
 * The tab to show once the block has changed: the same one wherever it went, else the one that took its place (the
 * next one), else the last. Someone deleting the tab another reader has open leaves that reader on its neighbour.
 */
export function followOpenTab(keys: string[], open: OpenTab): { key: string; index: number } {
  if (!keys.length) return { key: "", index: 0 };
  const at = open.key === null ? -1 : keys.indexOf(open.key);
  if (at >= 0) return { key: keys[at]!, index: at };
  const index = Math.min(Math.max(0, open.index), keys.length - 1);
  return { key: keys[index]!, index };
}

/** Where the index-th tab of the block at `blockPos` starts. */
export function panelPos(block: PMNode, blockPos: number, index: number): number {
  let pos = blockPos + 1;
  for (let i = 0; i < index && i < block.childCount; i++) pos += block.child(i).nodeSize;
  return pos;
}

/** The tabs a position is in, the outermost first: the block's position and the tab's place in it. */
export function tabsAround($pos: ResolvedPos): { blockPos: number; index: number }[] {
  const out: { blockPos: number; index: number }[] = [];
  for (let d = 1; d <= $pos.depth; d++)
    if ($pos.node(d).type.name === TABS_PANEL && $pos.node(d - 1).type.name === TABS_BLOCK)
      out.push({ blockPos: $pos.before(d - 1), index: $pos.index(d - 1) });
  return out;
}

/**
 * The depth of "the block" at a position for moving, duplicating or inserting below it: the top-level block, or the
 * block of a tab (a paragraph in a tab moves among the blocks of its tab, not the whole tabs block).
 */
export function blockDepth($pos: ResolvedPos): number {
  for (let d = $pos.depth; d > 1; d--) if ($pos.node(d - 1).type.name === TABS_PANEL) return d;
  return Math.min(1, $pos.depth);
}

function tabsBlockAt(doc: PMNode, blockPos: number): PMNode | null {
  const node = doc.nodeAt(blockPos);
  return node?.type.name === TABS_BLOCK ? node : null;
}

/** A new tab, empty, with an id of its own. */
export function newTab(schema: Schema, title = ""): PMNode {
  return schema.nodes[TABS_PANEL]!.create({ id: randomId(), title }, schema.nodes.paragraph!.create());
}

/** A new tabs block: `count` tabs without titles (they show "Tab 1", "Tab 2"…). */
export function newTabsBlock(schema: Schema, count = DEFAULT_TABS): PMNode {
  return schema.nodes[TABS_BLOCK]!.create(
    null,
    Array.from({ length: Math.max(1, count) }, () => newTab(schema)),
  );
}

/** Adds an empty tab after the `after`-th one (at the end without it). Gives the new tab's place. */
export function addTab(state: EditorState, blockPos: number, after?: number): { tr: Transaction; index: number } | null {
  const block = tabsBlockAt(state.doc, blockPos);
  if (!block) return null;
  const index = after === undefined ? block.childCount : Math.min(block.childCount, Math.max(0, after + 1));
  const tr = state.tr.insert(panelPos(block, blockPos, index), newTab(state.schema));
  return { tr, index };
}

/** Gives the index-th tab another title (trimmed, and cut at MAX_TAB_TITLE). Null when nothing changes. */
export function renameTab(state: EditorState, blockPos: number, index: number, title: string): Transaction | null {
  const block = tabsBlockAt(state.doc, blockPos);
  if (!block || index < 0 || index >= block.childCount) return null;
  const value = title.trim().slice(0, MAX_TAB_TITLE);
  if (tabTitle(block.child(index)) === value) return null;
  return state.tr.setNodeAttribute(panelPos(block, blockPos, index), "title", value);
}

/**
 * Moves the `from`-th tab so that it becomes the `to`-th, with its content. A selection inside it goes along with it,
 * so that the reader keeps writing in the tab they had open.
 */
export function moveTab(state: EditorState, blockPos: number, from: number, to: number): Transaction | null {
  const block = tabsBlockAt(state.doc, blockPos);
  if (!block || from === to || from < 0 || to < 0 || from >= block.childCount || to >= block.childCount) return null;
  const panel = block.child(from);
  const start = panelPos(block, blockPos, from);
  const sel = state.selection;
  const inside = sel.from > start && sel.to < start + panel.nodeSize;
  const tr = state.tr.delete(start, start + panel.nodeSize);
  const at = panelPos(tr.doc.nodeAt(blockPos)!, blockPos, to);
  tr.insert(at, panel);
  if (inside) {
    const shift = at - start;
    tr.setSelection(
      sel instanceof NodeSelection
        ? NodeSelection.create(tr.doc, sel.from + shift)
        : TextSelection.between(tr.doc.resolve(sel.anchor + shift), tr.doc.resolve(sel.head + shift)),
    );
  }
  return tr;
}

/**
 * Deletes the index-th tab with its content. A selection inside it goes to the tab that is then shown (the next one,
 * or the previous one for the last tab). The last tab left isn't deleted with its content: as with a last column,
 * its blocks take the place of the tabs block.
 */
export function deleteTab(state: EditorState, blockPos: number, index: number): Transaction | null {
  const block = tabsBlockAt(state.doc, blockPos);
  if (!block || index < 0 || index >= block.childCount) return null;
  const panel = block.child(index);
  const from = panelPos(block, blockPos, index);
  const tr = state.tr;
  if (block.childCount === 1) {
    tr.replaceWith(blockPos, blockPos + block.nodeSize, panel.content);
    return tr.setSelection(Selection.near(tr.doc.resolve(blockPos + 1)));
  }
  const sel = state.selection;
  const inside = sel.from > from && sel.to < from + panel.nodeSize;
  tr.delete(from, from + panel.nodeSize);
  if (inside) {
    const last = index === block.childCount - 1;
    tr.setSelection(Selection.near(tr.doc.resolve(last ? from - 1 : from + 1), last ? -1 : 1));
  }
  return tr;
}

/**
 * Backspace at the start of an empty tab (nothing but an empty line), as in an empty column: the tab goes away and the
 * cursor goes to the end of the tab before it (or the start of the next one for the first tab). In the last tab left,
 * the empty line takes the place of the tabs block. Null when the cursor is anywhere else.
 */
export function backspaceInEmptyTab(state: EditorState): Transaction | null {
  const { $from, empty } = state.selection;
  if (!empty || $from.parentOffset !== 0 || $from.depth < 3) return null;
  const panel = $from.node(-1);
  if (panel.type.name !== TABS_PANEL || $from.index(-1) !== 0) return null;
  const line = panel.firstChild!;
  if (panel.childCount > 1 || line.type.name !== "paragraph" || line.content.size > 0) return null;
  const block = $from.node(-2);
  const blockPos = $from.before(-2);
  const index = $from.index(-2);
  const tr = state.tr;
  if (block.childCount === 1) {
    tr.replaceWith(blockPos, blockPos + block.nodeSize, line);
    return tr.setSelection(TextSelection.create(tr.doc, blockPos + 1));
  }
  const from = $from.before(-1);
  tr.delete(from, from + panel.nodeSize);
  return tr.setSelection(Selection.near(tr.doc.resolve(index > 0 ? from - 1 : from + 1), index > 0 ? -1 : 1));
}

/**
 * Tabs without an id (pasted from elsewhere, imported) or with the id of another tab of their block get one of their
 * own, so that a reader's open tab follows them when tabs move. Null when every tab has one.
 */
export function ensureTabIds(state: EditorState): Transaction | null {
  const tr = state.tr;
  state.doc.descendants((node, pos) => {
    if (node.type.name !== TABS_BLOCK) return !node.isTextblock;
    const seen = new Set<string>();
    node.forEach((panel, offset) => {
      const id = typeof panel.attrs.id === "string" ? panel.attrs.id : "";
      if (id && !seen.has(id)) seen.add(id);
      else tr.setNodeAttribute(pos + 1 + offset, "id", randomId());
    });
    return true;
  });
  // Not kept out of the undo history: y-prosemirror would then leave the whole paste out of it.
  return tr.docChanged ? tr : null;
}

/* ---------- The open tab, for each reader ---------- */

/** Editors whose cursor the row of tabs moved while they didn't have the focus (dispatchFromTabBar). */
const movedWhileBlurred = new WeakSet<EditorView>();

/**
 * Dispatches a change made from the row of tabs, which has the focus: a transaction, or a command run on the editor
 * (undo). The editor, not focused, doesn't redraw the browser's selection: it stays where the cursor was, maybe in a
 * tab now hidden. Until the editor redraws it, a little after getting the focus back, a click in the page would be
 * taken for one there (selectionSync.ts reads it after each click), so the tabs block's plugin has it redrawn at once.
 */
export function dispatchFromTabBar(view: EditorView, change: Transaction | (() => unknown)) {
  if (typeof change === "function") change();
  else view.dispatch(change);
  if (!view.isDestroyed && !view.hasFocus()) movedWhileBlurred.add(view);
}

/** Tabs blocks shown by each editor. */
const controllers = new WeakMap<EditorView, Set<TabsController>>();
let lastUid = 0;

/**
 * The open tab of one tabs block in one editor. It lives with the block's view (TabsBlockView), shows only the open
 * tab's content (the others get `hidden="until-found"`: the browser's find-in-page still finds their text and opens
 * them) and gives the tab bar, the panels and the tab bar's buttons their accessibility attributes.
 */
export class TabsController {
  private open: OpenTab = { key: null, index: 0 };
  private listeners = new Set<() => void>();
  /** Prefix of the ids linking the tab buttons to their panels. */
  readonly uid = `nt-tabs-${++lastUid}`;

  constructor(
    readonly view: EditorView,
    public getPos: () => number | undefined,
  ) {}

  attach() {
    let set = controllers.get(this.view);
    if (!set) controllers.set(this.view, (set = new Set()));
    set.add(this);
  }

  detach() {
    controllers.get(this.view)?.delete(this);
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  /** The open tab, the same object as long as it doesn't change (for useSyncExternalStore). */
  snapshot = () => this.open;

  tabId(index: number) {
    return `${this.uid}-tab-${index}`;
  }

  panelId(index: number) {
    return `${this.uid}-panel-${index}`;
  }

  /** The block as it is in the page now, and where. */
  block(): { node: PMNode; pos: number } | null {
    if (this.view.isDestroyed) return null;
    let pos: number | undefined;
    try {
      pos = this.getPos();
    } catch {
      return null;
    }
    if (typeof pos !== "number") return null;
    const node = tabsBlockAt(this.view.state.doc, pos);
    return node ? { node, pos } : null;
  }

  /** Follows the changes of the block (a tab added, moved or deleted by anyone) and shows only the open tab. */
  sync() {
    const b = this.block();
    if (!b) return;
    const next = followOpenTab(tabKeys(b.node), this.open);
    const changed = next.key !== this.open.key || next.index !== this.open.index;
    if (changed) this.open = next;
    b.node.forEach((panel, offset, i) => {
      const dom = this.view.nodeDOM(b.pos + 1 + offset);
      if (dom instanceof HTMLElement) this.decorate(dom, panel, i, i === next.index);
    });
    if (changed) this.emit();
  }

  private decorate(dom: HTMLElement, panel: PMNode, index: number, open: boolean) {
    const set = (name: string, value: string | null) => {
      if (value === null) dom.hasAttribute(name) && dom.removeAttribute(name);
      else if (dom.getAttribute(name) !== value) dom.setAttribute(name, value);
    };
    set("id", this.panelId(index));
    set("role", "tabpanel");
    set("aria-labelledby", this.tabId(index));
    // On paper every tab is printed, under its title (index.css).
    set("data-print-title", tabLabel(panel, index));
    set("hidden", open ? null : "until-found");
    dom.classList.toggle("is-open", open);
  }

  private emit() {
    for (const listener of this.listeners) listener();
  }

  /** Opens the index-th tab. False when it was already open. */
  show(index: number): boolean {
    const b = this.block();
    if (!b || index < 0 || index >= b.node.childCount) return false;
    const key = tabKey(b.node.child(index), index);
    if (this.open.key === key && this.open.index === index) return false;
    this.open = { key, index };
    this.sync();
    this.emit();
    return true;
  }

  /**
   * Puts the cursor at the start of the index-th tab when it was in another tab of this block, which is now hidden:
   * what is typed next must not go where nobody sees it. `always`: even when it was elsewhere in the page.
   */
  moveSelectionInto(index: number, always = false): boolean {
    const b = this.block();
    if (!b || !this.view.editable || index >= b.node.childCount) return false;
    const { state } = this.view;
    const start = panelPos(b.node, b.pos, index);
    const end = start + b.node.child(index).nodeSize;
    const { from, to } = state.selection;
    if (from > start && to < end) return false;
    if (!always && !(from > b.pos && to < b.pos + b.node.nodeSize)) return false;
    const sel = Selection.findFrom(state.doc.resolve(start + 1), 1);
    if (!sel || sel.from >= end) return false;
    dispatchFromTabBar(this.view, state.tr.setSelection(sel));
    return true;
  }
}

/** The view of the tabs block at `blockPos`, if it is drawn. */
function controllerAt(view: EditorView, blockPos: number): TabsController | null {
  for (const c of controllers.get(view) ?? []) if (c.block()?.pos === blockPos) return c;
  return null;
}

/** Shows the tabs of every tabs block of the editor as they now are. */
function syncAll(view: EditorView) {
  for (const c of controllers.get(view) ?? []) c.sync();
}

/**
 * Makes what is at `pos` visible before it is scrolled to: opens the tabs (and the toggles) it is in, from the
 * outermost one. Used by links to a block, the table of contents, comments, search results and find-in-page.
 * True when something had to be opened.
 */
export function revealPosition(view: EditorView, pos: number): boolean {
  if (view.isDestroyed) return false;
  const doc = view.state.doc;
  const $pos = doc.resolve(Math.max(0, Math.min(pos, doc.content.size)));
  let opened = false;
  for (let d = 1; d <= $pos.depth; d++) {
    const node = $pos.node(d);
    if (node.type.name === TABS_PANEL && $pos.node(d - 1).type.name === TABS_BLOCK) {
      opened = controllerAt(view, $pos.before(d - 1))?.show($pos.index(d - 1)) || opened;
    } else if (node.type.name === "details" && d < $pos.depth && $pos.node(d + 1).type.name === "detailsContent") {
      // Inside a closed toggle: its own button opens it (the toggle keeps whether it is open, for this reader).
      const dom = view.nodeDOM($pos.before(d));
      if (dom instanceof HTMLElement && !dom.classList.contains("is-open")) {
        dom.querySelector<HTMLButtonElement>(":scope > button")?.click();
        opened = true;
      }
    }
  }
  // A tab itself (its title matched a search).
  if (doc.nodeAt($pos.pos)?.type.name === TABS_PANEL && $pos.parent.type.name === TABS_BLOCK)
    opened = controllerAt(view, $pos.before())?.show($pos.index()) || opened;
  return opened;
}

/* ---------- The nodes ---------- */

const pluginKey = new PluginKey("tabsBlock");

/** The row of tabs. Its view (the tab bar) is given by the editor (TabsBlockView): without one, tabs show one under the other. */
export const TabsBlock = Node.create<{ nodeView: NodeViewRenderer | null }>({
  name: TABS_BLOCK,
  group: "block",
  content: `${TABS_PANEL}+`,
  // Backspace after the block selects it rather than pulling text into its last tab, as for columns.
  isolating: true,
  defining: true,
  addOptions() {
    return { nodeView: null };
  },
  parseHTML() {
    return [{ tag: "div[data-tabs-block]" }];
  },
  renderHTML({ HTMLAttributes }) {
    return ["div", mergeAttributes(HTMLAttributes, { "data-tabs-block": "", class: "tabs-block" }), 0];
  },
  addNodeView() {
    return this.options.nodeView;
  },
  addCommands() {
    return {
      insertTabsBlock:
        (count = DEFAULT_TABS) =>
        ({ chain, tr, state }) => {
          const at = tr.selection.from;
          return chain()
            .insertContent([newTabsBlock(state.schema, count).toJSON(), { type: "paragraph" }])
            .command(({ tr }) => {
              // The cursor goes into the first tab.
              let found: number | null = null;
              tr.doc.nodesBetween(Math.max(0, at - 2), Math.min(tr.doc.content.size, at + 2), (node, pos) => {
                if (found === null && node.type.name === TABS_BLOCK) found = pos;
              });
              if (found !== null) tr.setSelection(TextSelection.create(tr.doc, found + 3));
              return true;
            })
            .run();
        },
    };
  },
  addKeyboardShortcuts() {
    return {
      Backspace: ({ editor }) => {
        const tr = backspaceInEmptyTab(editor.state);
        if (!tr) return false;
        editor.view.dispatch(tr.scrollIntoView());
        return true;
      },
    };
  },
  addProseMirrorPlugins() {
    return [
      new Plugin({
        key: pluginKey,
        // Tabs pasted or written by this editor get their ids. Not for changes from others: they did it on their side.
        appendTransaction: (trs, _old, state) => (trs.some((tr) => tr.docChanged && !tr.getMeta(ySyncPluginKey)?.isChangeOrigin) ? ensureTabIds(state) : null),
        props: {
          handleDOMEvents: {
            // Back in the page after the row of tabs moved the cursor: the browser's selection goes where the cursor
            // is before anything reads it (focusing again redraws it).
            focus: (view) => {
              if (movedWhileBlurred.delete(view)) view.focus();
              return false;
            },
          },
        },
        view: () => ({
          update(view, prev) {
            syncAll(view);
            // The cursor moved into a hidden tab (undo, a search, a drop…): that tab opens. After this update, since
            // opening a toggle on the way dispatches.
            if (view.hasFocus() && !prev.selection.eq(view.state.selection))
              queueMicrotask(() => view.hasFocus() && revealPosition(view, view.state.selection.head));
          },
        }),
      }),
    ];
  },
});

/** A tab: its title, and its blocks. Hidden or shown by its block's view (TabsController). */
export const TabsPanel = Node.create({
  name: TABS_PANEL,
  content: "block+",
  // Backspace at the start of a tab doesn't join it with the tab before.
  isolating: true,
  defining: true,
  addAttributes() {
    return {
      id: {
        default: null,
        parseHTML: (el) => el.getAttribute("data-id") || null,
        renderHTML: (attrs) => (attrs.id ? { "data-id": String(attrs.id) } : {}),
      },
      title: {
        default: "",
        parseHTML: (el) => (el.getAttribute("data-title") ?? "").slice(0, MAX_TAB_TITLE),
        renderHTML: (attrs) => ({ "data-title": String(attrs.title ?? "") }),
      },
    };
  },
  parseHTML() {
    return [
      {
        tag: "div[data-tabs-panel]",
        contentElement: (el) => (el as HTMLElement).querySelector<HTMLElement>(":scope > [data-tabs-content]") ?? (el as HTMLElement),
      },
    ];
  },
  renderHTML({ node, HTMLAttributes }) {
    // The title is written above the content, for where the HTML is shown as it is (pasted in an e-mail…). Reading
    // it back takes the title from its attribute and the content from its own element.
    return [
      "div",
      mergeAttributes(HTMLAttributes, { "data-tabs-panel": "", class: "tabs-panel" }),
      ["div", { "data-tabs-title": "", class: "tabs-panel-title" }, tabTitle(node) || t("tabsBlock.tab")],
      ["div", { "data-tabs-content": "" }, 0],
    ];
  },
  addNodeView() {
    return ({ getPos, editor }) => {
      const dom = document.createElement("div");
      dom.className = "nt-tabs-panel";
      dom.setAttribute("data-tabs-panel", "");
      // Find-in-page found text in this hidden tab: the tab opens.
      dom.addEventListener("beforematch", () => {
        const pos = getPos();
        if (typeof pos === "number") revealPosition(editor.view, pos);
      });
      return {
        dom,
        contentDOM: dom,
        update: (next) => next.type.name === TABS_PANEL,
        // Shown, hidden and labelled by its block's view.
        ignoreMutation: (m) => m.type === "attributes" && m.target === dom,
      };
    };
  },
});
