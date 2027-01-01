import { Extension, getChangedRanges, type Editor } from "@tiptap/core";
import type { Node as PMNode } from "@tiptap/pm/model";
import type { EditorState, Transaction } from "@tiptap/pm/state";
import { absolutePositionToRelativePosition, relativePositionToAbsolutePosition, ySyncPluginKey, yUndoPluginKey } from "@tiptap/y-tiptap";
import { createRelativePositionFromJSON, type RelativePosition, type UndoManager, type XmlFragment, type Doc } from "yjs";
import { LINK_LOOKUP_MAX, type KeyedItem } from "@nibloft/shared";
import { NOT_AN_EDIT } from "./blockAttrs";

/** A key of an item, written in a text. */
export interface WrittenKey {
  key: string;
  from: number;
  to: number;
}

// A key stands alone: "x/WEB-12", "WEB-12-b" and "@WEB-12" are something else. Quotes and brackets may be around it.
const WRITTEN = /(?<![^\s([{"'«„“‘‚‹¿¡—–])[A-Za-z][A-Za-z0-9]{0,9}-[1-9]\d{0,15}(?=$|[\s.,;:!?…)\]}"'»”“’›—–])/g;

/** The keys in a block of text, as far as they can be links. "covid-19" and the like, all in small letters, are words. */
export function keysIn(block: PMNode, start: number): WrittenKey[] {
  if (!block.isTextblock || block.type.spec.code || !block.type.schema.nodes.pageLink) return [];
  // One character for each position, so that places in the text are places in the document.
  const text = block.textBetween(0, block.content.size, undefined, "\ufffc");
  return [...text.matchAll(WRITTEN)]
    .filter(([key]) => /[A-Z]/.test(key))
    .map((m) => ({ key: m[0], from: start + m.index, to: start + m.index + m[0].length }))
    .filter(({ from, to }) => {
      let plain = true;
      block.nodesBetween(from - start, to - start, (node) => {
        if (!node.isText || node.marks.some(({ type }) => type.name === "link" || type.spec.code || type.name === "code")) plain = false;
      });
      return plain;
    });
}

/** The keys that a change has finished: the character typed after one, a new line after one, or all those pasted. */
export function finishedKeys(tr: Transaction): WrittenKey[] {
  if (!tr.docChanged || tr.getMeta(NOT_AN_EDIT) || tr.getMeta("uiEvent") === "drop") return [];
  const pasted = tr.getMeta("paste") || tr.getMeta("uiEvent") === "paste";
  const found = new Map<number, WrittenKey>();
  for (const { newRange } of getChangedRanges(tr)) {
    if (newRange.from === newRange.to) continue;
    const to = Math.min(newRange.to, tr.doc.content.size);
    tr.doc.nodesBetween(Math.max(0, newRange.from), to, (node, pos) => {
      if (!node.isTextblock) return !node.type.spec.unknown;
      const end = pos + 1 + node.content.size;
      for (const written of keysIn(node, pos + 1)) {
        const finished = pasted
          ? written.to > newRange.from && written.from < to
          : // A key at the end of its block is still being typed, unless a new block was begun after it.
            written.to === newRange.from && (written.to < end || to > end);
        if (finished) found.set(written.from, written);
      }
      return false;
    });
  }
  return [...found.values()];
}

const binding = (state: EditorState) => {
  const ys = ySyncPluginKey.getState(state) as { doc: Doc; type: XmlFragment; binding?: { mapping: Map<unknown, unknown> } } | undefined;
  return ys?.binding ? { doc: ys.doc, type: ys.type, mapping: ys.binding.mapping as any } : null;
};

/** A place that stays with its text while others write: that of the character after `pos`. */
function anchorAt(state: EditorState, pos: number): RelativePosition | null {
  const b = binding(state);
  return b && absolutePositionToRelativePosition(pos + 1, b.type, b.mapping);
}

function placeOf(state: EditorState, anchor: RelativePosition | null): number | null {
  const b = binding(state);
  const pos = b && anchor && relativePositionToAbsolutePosition(b.doc, b.type, anchor, b.mapping);
  return pos === null ? null : pos - 1;
}

/** Who else has the text open, as its connection tells: where their cursors are. */
export interface Awareness {
  getStates: () => Map<number, { cursor?: { anchor: unknown; head: unknown } | null }>;
  on: (event: "change", run: () => void) => void;
  off: (event: "change", run: () => void) => void;
}

/**
 * Whether somebody else's cursor is in this block of text, or what they selected reaches into it. One that can't be found
 * may be there.
 */
export function othersIn(state: EditorState, awareness: Awareness | null | undefined, start: number, end: number): boolean {
  const b = binding(state);
  if (!b || !awareness) return false;
  const place = (at: unknown) => relativePositionToAbsolutePosition(b.doc, b.type, createRelativePositionFromJSON(at), b.mapping);
  return [...awareness.getStates()].some(([client, { cursor }]) => {
    if (client === b.doc.clientID || !cursor) return false;
    const [anchor, head] = [place(cursor.anchor), place(cursor.head)];
    return anchor === null || head === null || (Math.min(anchor, head) <= end && Math.max(anchor, head) >= start);
  });
}

export interface KeyLinkOptions {
  /** The page of the text: an item isn't linked to itself. */
  pageId: string;
  /** The items that these keys name for this person. A key that names none is left out. */
  find: (keys: string[]) => Promise<KeyedItem[]>;
  /** Called before their links are put in. */
  onFound: (items: KeyedItem[]) => void;
  awareness?: Awareness | null;
}

interface Turned {
  /** Its step in the undo history. */
  step: unknown;
  keys: string[];
}

interface Place {
  key: string;
  anchor: RelativePosition | null;
  /** What the key names, once that is known. */
  item?: KeyedItem;
}

interface KeyLinkStorage {
  turned: Turned[];
  /** Asked for, with no answer yet; or to become a link when nobody else is in the paragraph any more. */
  waiting: Set<Place>;
  /** Turned back into text, and where. */
  kept: Place[];
  /** The text before the last change that came from Yjs: an undo, or somebody else's. */
  before: PMNode | null;
  release?: () => void;
  leave?: () => void;
}

/**
 * Keys written in a text (WEB-12) become links once they name an item that the writer can read. It is a step of its own in
 * the undo history: undo, or Backspace right after the link, gives the text back, which then stays text. All other keys stay
 * as they are, without a word on whether there is such an item.
 *
 * A link cuts the text of its paragraph in two, for which Yjs writes the second part anew: what somebody else is typing there
 * at that moment would be lost or end up elsewhere. So a key waits while another person's cursor is in its paragraph. What they
 * typed in a browser arrives before the word that their cursor has left.
 */
export const KeyLinks = Extension.create<KeyLinkOptions, KeyLinkStorage>({
  name: "keyLinks",
  // Before the Backspace of blocks and lists.
  priority: 1000,
  addOptions() {
    return { pageId: "", find: async () => [], onFound: () => {} };
  },
  addStorage() {
    return { turned: [], waiting: new Set(), kept: [], before: null };
  },
  onCreate() {
    const { editor, storage, options } = this;
    const { awareness } = options;
    if (!awareness) return;
    let soon: ReturnType<typeof setTimeout> | undefined;
    // Each move of a cursor comes here, one's own too, which may be in the middle of a change of the text.
    const moved = () => {
      if (!storage.waiting.size) return;
      soon ??= setTimeout(() =>
        whenComposed(editor, () => {
          soon = undefined;
          turn(editor, storage, awareness);
        }),
      );
    };
    awareness.on("change", moved);
    storage.leave = () => {
      clearTimeout(soon);
      awareness.off("change", moved);
    };
  },
  onTransaction({ editor, transaction: tr }) {
    if (tr.getMeta(ySyncPluginKey)?.isChangeOrigin) {
      if (tr.docChanged) this.storage.before = tr.before;
      return;
    }
    if (!editor.isEditable) return;
    const written = finishedKeys(tr).filter((key) => !isKept(editor.state, this.storage, key));
    if (!written.length) return;
    const { waiting } = this.storage;
    const places = written.map(({ key, from }): Place => ({ key, anchor: anchorAt(editor.state, from) }));
    for (const place of places) waiting.add(place);
    const keys = [...new Set(places.map(({ key }) => key))];
    for (let i = 0; i < keys.length; i += LINK_LOOKUP_MAX) {
      const asked = keys.slice(i, i + LINK_LOOKUP_MAX);
      const answered = (items: KeyedItem[]) => {
        const found = new Map(items.filter(({ page }) => page.id !== this.options.pageId).map((item) => [item.asked, item]));
        for (const place of places)
          if (asked.includes(place.key)) {
            place.item = found.get(place.key);
            if (!place.item) waiting.delete(place);
          }
        if (!found.size) return;
        this.options.onFound([...found.values()]);
        whenComposed(editor, () => turn(editor, this.storage, this.options.awareness));
      };
      // Offline, or refused: it stays text.
      this.options.find(asked).then(answered, () => answered([]));
    }
  },
  onDestroy() {
    this.storage.release?.();
    this.storage.leave?.();
  },
  addKeyboardShortcuts() {
    return {
      Backspace: ({ editor }) => {
        const undo = undoOf(editor);
        const last = this.storage.turned.at(-1);
        if (!undo || !last || undo.undoStack.at(-1) !== last.step || !afterLink(editor.state)) return false;
        undo.undo();
        return true;
      },
    };
  },
});

/** Turned back into text by its writer. */
const isKept = (state: EditorState, storage: KeyLinkStorage, { key, from }: WrittenKey) =>
  storage.kept.some((kept) => kept.key === key && placeOf(state, kept.anchor) === from);

export const undoOf = (editor: Editor): UndoManager | undefined => yUndoPluginKey.getState(editor.state)?.undoManager;

/** Changing the text while a word is being composed (accents, phone keyboards) would interrupt it. */
export function whenComposed(editor: Editor, run: () => void) {
  if (editor.isDestroyed) return;
  if (!editor.view.composing) return run();
  editor.view.dom.addEventListener("compositionend", () => setTimeout(() => whenComposed(editor, run), 50), { once: true });
}

/** Makes links of the keys that name an item, but for those in a paragraph where somebody else is. */
function turn(editor: Editor, storage: KeyLinkStorage, awareness: Awareness | null | undefined) {
  if (editor.isDestroyed || !editor.isEditable) return;
  const { state } = editor;
  const link = state.schema.nodes.pageLink!;
  const tr = state.tr;
  const keys: string[] = [];
  const spots = [...storage.waiting].flatMap((place) => (place.item ? [{ place, item: place.item, from: placeOf(state, place.anchor) ?? 0 }] : []));
  // The last first: those before it stay where they are.
  let last = Infinity;
  for (const { place, item, from } of spots.sort((a, b) => b.from - a.from)) {
    const $from = from > 0 && from < state.doc.content.size ? state.doc.resolve(from) : null;
    // Only what is still the same key: somebody may have gone on writing.
    const written = $from?.parent.isTextblock && keysIn($from.parent, $from.start()).find((k) => k.from === from && k.key === place.key);
    if ($from && written && othersIn(state, awareness, $from.start(), $from.end())) continue;
    storage.waiting.delete(place);
    // Waiting twice when the character after it was typed again.
    if (!$from || !written || from === last || isKept(state, storage, written) || !$from.parent.canReplaceWith($from.index(), $from.index(), link)) continue;
    tr.replaceWith(from, written.to, link.create({ pageId: item.page.id }, null, $from.marksAcross(state.doc.resolve(written.to)) ?? undefined));
    keys.push(place.key);
    last = from;
  }
  if (!keys.length) return;
  const undo = undoOf(editor);
  undo?.stopCapturing();
  // A link splits the text in Yjs: what comes after it is written anew, and the anchors there are lost.
  const others = [...storage.kept, ...storage.waiting].map((place) => ({ place, at: placeOf(state, place.anchor) }));
  editor.view.dispatch(tr.setMeta("preventAutolink", true).setMeta(NOT_AN_EDIT, true));
  for (const { place, at } of others) if (at !== null) place.anchor = anchorAt(editor.state, tr.mapping.map(at));
  undo?.stopCapturing();
  if (!undo) return;
  storage.turned = [...storage.turned.slice(-49), { step: undo.undoStack.at(-1), keys }];
  if (storage.release) return;
  const popped = ({ stackItem, type }: { stackItem: unknown; type: "undo" | "redo" }) => {
    const back = type === "undo" && storage.turned.find(({ step }) => step === stackItem);
    if (back && !editor.isDestroyed) keepAsText(editor.state, storage, back.keys);
  };
  undo.on("stack-item-popped", popped);
  storage.release = () => undo.off("stack-item-popped", popped);
}

/** What an undo gave back as text isn't offered again there. */
function keepAsText(state: EditorState, storage: KeyLinkStorage, keys: string[]) {
  const { doc } = state;
  const from = storage.before?.content.findDiffStart(doc.content);
  const end = storage.before?.content.findDiffEnd(doc.content);
  if (from === null || from === undefined || !end) return;
  doc.nodesBetween(from, Math.max(from, end.b), (node, pos) => {
    if (!node.isTextblock) return;
    for (const written of keysIn(node, pos + 1))
      if (keys.includes(written.key) && written.to >= from && written.from <= end.b)
        storage.kept.push({ key: written.key, anchor: anchorAt(state, written.from) });
    return false;
  });
}

/** Right after a link: at its end, after the one character that made it a link, or at the start of the block begun after it. */
export function afterLink({ selection, doc }: EditorState): boolean {
  if (!selection.empty) return false;
  const { $from } = selection;
  const isLink = (node: PMNode | null | undefined) => node?.type.name === "pageLink";
  if (isLink($from.nodeBefore)) return true;
  if ($from.parentOffset > 0) return isLink(doc.resolve($from.pos - 1).nodeBefore);
  let last: PMNode | null | undefined = $from.depth ? doc.resolve($from.before()).nodeBefore : null;
  if (!last && $from.depth > 1) last = doc.resolve($from.before(-1)).nodeBefore;
  while (last && !last.isTextblock) last = last.lastChild;
  return isLink(last?.lastChild);
}
