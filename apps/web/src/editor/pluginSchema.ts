import { useEffect, useMemo, useRef, useState, useSyncExternalStore, type RefObject } from "react";
import { useEditor, type UseEditorOptions } from "@tiptap/react";
import { Extension, flattenExtensions, getSchema, type AnyExtension, type Editor } from "@tiptap/core";
import Collaboration from "@tiptap/extension-collaboration";
import { pluginNodeName, t, type ClientPluginInfo } from "@nibloft/shared";
import { TextSelection } from "@tiptap/pm/state";
import { getRelativeSelection, relativePositionToAbsolutePosition, ySyncPluginKey, yUndoPluginKey } from "@tiptap/y-tiptap";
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
    // With the shared document's own: a name counts as taken whichever extension has it.
    const extensions = latest.current([], sharedDocument({ page, doc, version: "", kept: { undo: null, cursor: null }, tell: () => {} }));
    lookThrough(page, doc, { schema: getSchema(extensions), taken: new Set(flattenExtensions(extensions).map(({ name }) => name)) });
  }, [page, doc, blocks]);
  const met = useUnknownBlocks(page);
  const { unknown, failed } = useMemo(() => standIns(met, plugins), [met, plugins]);
  const [stuckHere] = useState(stuckEditors);
  const stuck = useSyncExternalStore(stuckHere.subscribe, stuckHere.get);
  const [again, makeAgain] = useState(0);
  const version = `${again} ${JSON.stringify(unknown)} ${blocks}`;
  const { kept, callbacks } = useKeptEditing(current);
  const extensions = useMemo(
    () => make(unknown, sharedDocument({ page, doc, version, kept, tell: stuckHere.tell })),
    [make, unknown, page, doc, version, kept, stuckHere],
  );
  const editor = useEditor({ ...options, ...callbacks, extensions }, [doc, version, ...deps]);
  current.current = editor;
  useEffect(() => {
    if (editor && !editor.isDestroyed && madeOf(editor) !== version) makeAgain((times) => times + 1);
  }, [editor, version]);
  return { editor, stuck: stuck || failed };
}

/**
 * The shared document in an editor: `Collaboration`, without its deletion of what the editor doesn't know, and with the
 * undo history of the editor before it on the same document (`kept`, from `useKeptEditing`).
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
      addStorage: () => ({ version }),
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

interface KeptEditing {
  undo: UndoManager | null;
  cursor: { doc: unknown; anchor: RelativePosition; head: RelativePosition; focused: boolean } | null;
}

/**
 * What goes on when an editor is made again on the same document: the cursor is put back where it was, by `callbacks` for
 * `useEditor`, and changes made before can still be undone.
 */
function useKeptEditing(current: { current: Editor | null }) {
  const [kept] = useState<KeptEditing>(() => ({ undo: null, cursor: null }));
  const callbacks = useMemo(
    () => ({
      onDestroy() {
        const editor = current.current;
        const sync = editor && !editor.isDestroyed ? ySyncPluginKey.getState(editor.state) : undefined;
        if (!editor || !sync) return;
        kept.undo = yUndoPluginKey.getState(editor.state)?.undoManager ?? null;
        // Made again twice at once (a placeholder, then the plugin): the cursor from before both is still to be put back.
        if (kept.cursor?.doc === sync.doc) return;
        const { anchor, head, focused } = cursorBeforePause(sync.binding) ?? { ...getRelativeSelection(sync.binding, editor.state), focused: editor.isFocused };
        kept.cursor = { doc: sync.doc, anchor, head, focused };
      },
      onCreate({ editor }: { editor: Editor }) {
        const { cursor } = kept;
        kept.cursor = null;
        const sync = ySyncPluginKey.getState(editor.state);
        if (!cursor || !sync || cursor.doc !== sync.doc) return;
        const place = (at: RelativePosition) => relativePositionToAbsolutePosition(sync.doc, sync.type, at, sync.binding.mapping);
        const [anchor, head] = [place(cursor.anchor), place(cursor.head)];
        if (anchor !== null && head !== null) {
          const { doc, tr } = editor.state;
          editor.view.dispatch(tr.setSelection(TextSelection.between(doc.resolve(anchor), doc.resolve(head))));
        }
        if (cursor.focused && document.activeElement === document.body) editor.commands.focus(null, { scrollIntoView: false });
      },
    }),
    [current, kept],
  );
  return { kept, callbacks };
}
