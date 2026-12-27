import { useEffect, useMemo, useRef, useState } from "react";
import type { Editor } from "@tiptap/core";
import type { ClientPluginInfo } from "@nibloft/shared";
import { TextSelection, type EditorState } from "@tiptap/pm/state";
import { absolutePositionToRelativePosition, relativePositionToAbsolutePosition, ySyncPluginKey, type SyncPluginOptions } from "@tiptap/y-tiptap";
import { useQueryClient } from "@tanstack/react-query";
import type { RelativePosition } from "yjs";

/**
 * What a collaborative editor takes from the list of plugins: their blocks, on or off. An editor can't change its blocks,
 * so it is made again (`version`) when they are not the same any more: a plugin was installed, removed or updated, not
 * just switched on or off.
 *
 * An editor deletes from the page the blocks it doesn't know. With a list kept from an earlier visit it must not
 * (`sync`): a plugin may have been installed since. It then leaves the page as it is and can't be typed in, until the
 * server's list is in (`confirmed`) and the editor is made from that.
 */
export function usePluginSchema(plugins: ClientPluginInfo[], confirmed: boolean) {
  const qc = useQueryClient();
  const [unknown, setUnknown] = useState(false);
  const blocks = useMemo(() => JSON.stringify(plugins.map(({ id, name, blocks }) => [id, name, blocks])), [plugins]);
  const sync = useMemo<SyncPluginOptions>(
    () =>
      confirmed
        ? {}
        : {
            onInvalidContent: () => {
              setUnknown(true);
              void qc.refetchQueries({ queryKey: ["plugins"] }, { cancelRefetch: false });
            },
          },
    [confirmed, qc],
  );
  return { version: `${confirmed && unknown}${blocks}`, sync };
}

/**
 * Ends the watch for unknown blocks in an editor that needs it no longer: it does with the page what every other editor
 * does. The watch pauses for anything that doesn't fit, also for a new page whose first words are undone.
 */
export function trustSchema(state: EditorState) {
  const binding = ySyncPluginKey.getState(state)?.binding;
  if (binding && !binding.invalidContentError) Object.assign(binding, { reportInvalidContent: undefined, deferTextMerge: undefined });
}

/** Once the server's list is in and changed nothing. Call it after `useEditor`, which makes the editor again if it did. */
export function useTrustedSchema(editor: Editor | null, confirmed: boolean) {
  useEffect(() => {
    if (confirmed && editor && !editor.isDestroyed) trustSchema(editor.state);
  }, [editor, confirmed]);
}

/** Puts the cursor back where it was when an editor is made again on the same document (`useEditor`'s own callbacks). */
export function useKeptCursor(current: { current: Editor | null }) {
  const cursor = useRef<{ doc: unknown; anchor: RelativePosition; head: RelativePosition; focused: boolean } | null>(null);
  return useMemo(
    () => ({
      onDestroy() {
        const editor = current.current;
        const sync = editor && !editor.isDestroyed ? ySyncPluginKey.getState(editor.state) : undefined;
        if (!editor || !sync) return;
        const { anchor, head } = editor.state.selection;
        const place = (at: number) => absolutePositionToRelativePosition(at, sync.type, sync.binding.mapping);
        cursor.current = { doc: sync.doc, anchor: place(anchor), head: place(head), focused: editor.isFocused };
      },
      onCreate({ editor }: { editor: Editor }) {
        const kept = cursor.current;
        cursor.current = null;
        const sync = ySyncPluginKey.getState(editor.state);
        if (!kept || !sync || kept.doc !== sync.doc) return;
        const place = (at: RelativePosition) => relativePositionToAbsolutePosition(sync.doc, sync.type, at, sync.binding.mapping);
        const [anchor, head] = [place(kept.anchor), place(kept.head)];
        if (anchor !== null && head !== null) {
          const { doc, tr } = editor.state;
          editor.view.dispatch(tr.setSelection(TextSelection.between(doc.resolve(anchor), doc.resolve(head))));
        }
        if (kept.focused && document.activeElement === document.body) editor.commands.focus(null, { scrollIntoView: false });
      },
    }),
    [current],
  );
}
