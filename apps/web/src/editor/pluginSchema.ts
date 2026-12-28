import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { useEditor, type UseEditorOptions } from "@tiptap/react";
import { Extension, extensions as builtIn, flattenExtensions, getSchema, type AnyExtension, type Editor } from "@tiptap/core";
import Collaboration from "@tiptap/extension-collaboration";
import { pluginNodeName, t, type ClientPluginInfo } from "@nibloft/shared";
import { AllSelection, NodeSelection, TextSelection } from "@tiptap/pm/state";
import { getRelativeSelection, relativePositionToAbsolutePosition, ySyncPluginKey, yUndoPluginKey, type RelativeSelection } from "@tiptap/y-tiptap";
import type { Doc, RelativePosition, UndoManager } from "yjs";
import { baseExtensions } from "./extensions";
import { toast } from "../components/Toasts";
import { cursorBeforePause, keepUnknown, lookThrough, useUnknownBlocks, type KeepUnknown, type UnknownBlock } from "./unknownBlocks";

/**
 * The stand-ins an editor is made with: `met`, less what the plugins have by now. None if they make no schema, which the
 * names are checked for: the page then stays as it is and takes no typing, rather than take the app down with it.
 */
export function standIns(met: readonly UnknownBlock[], plugins: ClientPluginInfo[]): { unknown: readonly UnknownBlock[]; failed: boolean } {
  const known = new Set(plugins.flatMap((p) => p.blocks.map((block) => pluginNodeName(p.id, block.id))));
  const unknown = met.filter(({ name }) => !known.has(name));
  if (!unknown.length) return { unknown, failed: false };
  try {
    getSchema(baseExtensions({ collaborative: true, plugins, unknown }));
    return { unknown, failed: false };
  } catch (error) {
    console.error("No editor with placeholders for", unknown, error);
    return { unknown: [], failed: true };
  }
}

/** Those that every editor has. */
const tiptaps = Object.values(builtIn).filter((item) => item instanceof Extension);

/** Whether an editor of a component shows a page it can't edit. Told by editor: one that goes must not take back what the next one says. */
function stuckEditors() {
  const stuck = new Set<object>();
  const listeners = new Set<() => void>();
  return {
    get: () => stuck.size > 0,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => void listeners.delete(listener);
    },
    tell(editor: object, isStuck: boolean) {
      if (isStuck) stuck.add(editor);
      else stuck.delete(editor);
      for (const listener of listeners) listener();
    },
  };
}

/** Whether somebody types inside this editor, but not in its own text: in a synced block, or in a field such as a table's cell. */
function typedInside(editor: Editor | null) {
  const own = editor && !editor.isDestroyed ? editor.view.dom : null;
  const typedIn = document.activeElement?.closest(".ProseMirror, input, textarea");
  return !!own && !!typedIn && typedIn !== own && own.contains(typedIn);
}

/**
 * `value`, but not while somebody types in a synced block or a table's cell of this editor: those would go with this one,
 * and the keys after that nowhere. This one takes no typing until then, and the page keeps what it holds (keepUnknown).
 */
function useOnceLeft<T extends object>(value: T, current: RefObject<Editor | null>): T {
  const [taken, take] = useState(value);
  const waits = taken !== value && typedInside(current.current);
  if (taken !== value && !waits) take(value);
  useEffect(() => {
    if (!waits) return;
    const look = () => {
      if (!typedInside(current.current)) take(value);
    };
    look();
    // Once the focus is where it goes. An element that is taken away while it has it doesn't tell: hence the pointer.
    const later = () => void setTimeout(look);
    const events = ["focusout", "pointerdown"] as const;
    for (const event of events) document.addEventListener(event, later, true);
    return () => {
      for (const event of events) document.removeEventListener(event, later, true);
    };
  }, [waits, value, current]);
  return taken;
}

/** What the editor on screen was made of. */
const madeOf = (editor: Editor) => (editor.storage as unknown as { sharedDocument?: { version: string } }).sharedDocument?.version;

/**
 * The editor of a shared document (a page, a synced block). Its blocks are those of the app, those of the plugins in the
 * list, on or off, and a stand-in for each other block that the page holds. An editor can't change its blocks, so it is
 * made again when they are not the same any more: a plugin was installed, removed or updated, not just switched on or off,
 * or the page turned out to hold a block without one. `stuck`: it holds something that can't have a stand-in, and takes
 * no typing.
 *
 * The editor is made while the component is drawn for the first time, and shows a page that is there already at once.
 * React doesn't count on anything being told that early, and useEditor compares nothing before its first effect. So the
 * page is looked through before, what the editor finds is kept outside of React's state, and what the editor on screen
 * was made of is compared once it is there.
 */
export function useSharedEditor({
  page,
  doc,
  plugins,
  make,
  options,
  deps,
  current,
}: {
  page: string;
  doc: Doc;
  plugins: ClientPluginInfo[];
  /** All the extensions: with these stand-ins, and with the shared document. */
  make: (unknown: readonly UnknownBlock[], shared: AnyExtension[]) => AnyExtension[];
  options: Omit<UseEditorOptions, "extensions">;
  /** What else it is made again for. */
  deps: unknown[];
  current: RefObject<Editor | null>;
}) {
  const latest = useRef(make);
  latest.current = make;
  const blocks = useMemo(() => JSON.stringify(plugins.map(({ id, name, blocks }) => [id, name, blocks])), [plugins]);
  useMemo(() => {
    void blocks;
    // With the shared document's own, and Tiptap's: a name counts as taken whichever extension has it.
    const extensions = latest.current([], sharedDocument({ page, doc, version: "", kept: { undo: null, cursor: null }, tell: () => {} }));
    lookThrough(page, doc, { schema: getSchema(extensions), taken: new Set(flattenExtensions([...extensions, ...tiptaps]).map(({ name }) => name)) });
  }, [page, doc, blocks]);
  const met = useOnceLeft(useUnknownBlocks(page), current);
  const { unknown, failed } = useMemo(() => standIns(met, plugins), [met, plugins]);
  const [stuckHere] = useState(stuckEditors);
  const stuck = useSyncExternalStore(stuckHere.subscribe, stuckHere.get);
  const [again, makeAgain] = useState(0);
  const version = `${again} ${JSON.stringify(unknown)} ${blocks}`;
  const [kept] = useState<KeptEditing>(() => ({ undo: null, cursor: null }));
  const extensions = useMemo(
    () => make(unknown, sharedDocument({ page, doc, version, kept, tell: stuckHere.tell })),
    [make, unknown, page, doc, version, kept, stuckHere],
  );
  const editor = useEditor({ ...options, extensions }, [doc, version, ...deps]);
  current.current = editor;
  useEffect(() => {
    if (editor && !editor.isDestroyed && madeOf(editor) !== version) makeAgain((times) => times + 1);
  }, [editor, version]);
  return { editor, stuck: stuck || failed };
}

/**
 * The shared document in an editor: `Collaboration`, without its deletion of what the editor doesn't know, and with the
 * cursor and the undo history of the editor before it on the same document (`kept`).
 */
function sharedDocument({
  page,
  doc,
  version,
  kept,
  tell,
}: {
  page: string;
  doc: Doc;
  version: string;
  kept: KeptEditing;
  tell: (editor: object, stuck: boolean) => void;
}): AnyExtension[] {
  return [
    Extension.create({
      name: "sharedDocument",
      priority: 1100,
      addStorage: () => ({ version, shown: false }),
      onCreate() {
        // Of the editors made for one page, some never get on screen: React draws a component twice while developing.
        if (!this.editor.view.dom.isConnected) return;
        putBack(this.editor, kept);
        this.storage.shown = true;
      },
      onDestroy() {
        // One that wasn't there long enough to get the cursor leaves it for the next.
        if (this.storage.shown) keepEditing(this.editor, kept);
      },
      addProseMirrorPlugins() {
        const { editor } = this;
        const taken = new Set(editor.extensionManager.extensions.map(({ name }) => name));
        const keep: KeepUnknown = {
          page,
          taken,
          onStuck: (stuck) => tell(editor, stuck),
          onLost: () => void toast({ text: t("editor.blockNotPasted"), tone: "error" }),
        };
        return [keepUnknown(keep)];
      },
    }),
    Collaboration.extend({
      addProseMirrorPlugins() {
        const undoManager = kept.undo?.doc === doc ? kept.undo : null;
        this.options.yUndoOptions = { undoManager };
        return this.parent?.() ?? [];
      },
    }).configure({ document: doc, ySyncOptions: { onInvalidContent: () => {} } }),
  ];
}

/** What goes on when an editor is made again on the same document: the cursor, and what can be undone. */
interface KeptEditing {
  undo: UndoManager | null;
  cursor: (RelativeSelection & { doc: Doc; focused: boolean }) | null;
}

/** From the editor on screen, as it goes. */
function keepEditing({ state, view }: Editor, kept: KeptEditing) {
  const sync = ySyncPluginKey.getState(state);
  if (!sync) return;
  kept.undo = yUndoPluginKey.getState(state)?.undoManager ?? null;
  // The focus as the document has it, also while the window is behind another one.
  kept.cursor = { doc: sync.doc, ...(cursorBeforePause(sync.binding) ?? { ...getRelativeSelection(sync.binding, state), focused: view.hasFocus() }) };
}

/** To the next one, now on screen. */
function putBack({ state, view }: Editor, kept: KeptEditing) {
  const { cursor } = kept;
  kept.cursor = null;
  const sync = ySyncPluginKey.getState(state);
  if (!cursor || !sync || cursor.doc !== sync.doc) return;
  const place = (at: RelativePosition) => relativePositionToAbsolutePosition(sync.doc, sync.type, at, sync.binding.mapping);
  const [anchor, head] = [place(cursor.anchor), place(cursor.head)];
  if (anchor !== null && head !== null) {
    const { doc, tr } = state;
    const node = cursor.type === "node" && doc.nodeAt(anchor);
    view.dispatch(
      tr.setSelection(
        cursor.type === "all"
          ? new AllSelection(doc)
          : node && NodeSelection.isSelectable(node)
            ? NodeSelection.create(doc, anchor)
            : TextSelection.between(doc.resolve(anchor), doc.resolve(head)),
      ),
    );
  }
  // At once: the editor's own command waits for a frame. Not from where somebody went meanwhile.
  if (cursor.focused && document.activeElement === document.body) view.focus();
}
