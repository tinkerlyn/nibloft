import { useMemo, useState } from "react";
import { Extension, getSchema, type AnyExtension, type Editor } from "@tiptap/core";
import Collaboration from "@tiptap/extension-collaboration";
import { pluginNodeName, type ClientPluginInfo } from "@nibloft/shared";
import { TextSelection } from "@tiptap/pm/state";
import { getRelativeSelection, relativePositionToAbsolutePosition, ySyncPluginKey, yUndoPluginKey } from "@tiptap/y-tiptap";
import type { Doc, RelativePosition, UndoManager } from "yjs";
import { baseExtensions } from "./extensions";
import { cursorBeforePause, keepUnknown, useUnknownBlocks, type UnknownBlock } from "./unknownBlocks";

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

/**
 * What a collaborative editor takes from the list of plugins: their blocks, on or off, and a stand-in (`unknown`) for each
 * block met in this document that neither they nor the app have. An editor can't change its blocks, so it is made again
 * (`version`) when these are not the same any more: a plugin was installed, removed or updated, not just switched on or
 * off, or the page turned out to hold a block without one. `stuck`: the page holds something that can't have a stand-in.
 */
export function usePluginSchema(plugins: ClientPluginInfo[], doc: Doc) {
  const met = useUnknownBlocks(doc);
  const [stuck, onStuck] = useState(false);
  const blocks = useMemo(() => JSON.stringify(plugins.map(({ id, name, blocks }) => [id, name, blocks])), [plugins]);
  const { unknown, failed } = useMemo(() => standIns(met, plugins), [met, plugins]);
  return { version: JSON.stringify(unknown) + blocks, unknown, stuck: stuck || failed, onStuck };
}

/**
 * The shared document in an editor: `Collaboration`, without its deletion of what the editor doesn't know, and with the
 * undo history of the editor before it on the same document (`kept`, from `useKeptEditing`).
 */
export function sharedDocument(document: Doc, onStuck: (stuck: boolean) => void, kept: KeptEditing): AnyExtension[] {
  return [
    Extension.create({
      name: "keepUnknown",
      priority: 1100,
      addProseMirrorPlugins() {
        return [keepUnknown({ onStuck, taken: new Set(this.editor.extensionManager.extensions.map(({ name }) => name)) })];
      },
    }),
    Collaboration.extend({
      addProseMirrorPlugins() {
        const undoManager = kept.undo?.doc === document ? kept.undo : null;
        this.options.yUndoOptions = { undoManager };
        return this.parent?.() ?? [];
      },
    }).configure({ document, ySyncOptions: { onInvalidContent: () => {} } }),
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
export function useKeptEditing(current: { current: Editor | null }) {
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
