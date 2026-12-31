import type { Node as PMNode } from "@tiptap/pm/model";
import { Plugin, PluginKey } from "@tiptap/pm/state";
import { ySyncPluginKey, yUndoPluginKey, type ProsemirrorBinding } from "@tiptap/y-tiptap";
import * as Y from "yjs";

/**
 * Typing beside somebody who puts a link, a date, an equation or a new line into the same paragraph.
 *
 * Yjs can't split a text: the binding cuts the old one off where the link goes, and writes what follows it anew behind the
 * link. What somebody else had typed there meanwhile stayed in the old text, before the link, and so did their cursor.
 * Two things together keep it in place:
 * - whoever puts the link in never deletes a text that goes on after it (`keepText`);
 * - whoever was typing takes their own letters and their cursor along behind the link (`followText`). Nobody else does, so
 *   it happens once.
 */
export const besideTyping = () =>
  new Plugin({
    key: new PluginKey("besideTyping"),
    view: (view) => {
      const { doc, binding } = ySyncPluginKey.getState(view.state) as { doc: Y.Doc; binding: ProsemirrorBinding };
      const write = binding._prosemirrorChanged;
      binding._prosemirrorChanged = (now) =>
        doc.transact(() => {
          if (binding.invalidContentError === null) keepText(binding, now);
          write.call(binding, now);
        }, ySyncPluginKey);
      // Before the editor hears of the change: it then shows the text once, as it ends up.
      const follow = (change: Y.Transaction) => followText(change, binding, yUndoPluginKey.getState(view.state)?.undoManager);
      doc.on("beforeObserverCalls", follow);
      return {
        destroy: () => {
          doc.off("beforeObserverCalls", follow);
          binding._prosemirrorChanged = write;
        },
      };
    },
  });

/** The children of a node as Yjs has them: text that follows each other, whatever its marks, is one. */
function childrenOf(node: PMNode): (PMNode | PMNode[])[] {
  const children: (PMNode | PMNode[])[] = [];
  node.forEach((child) => {
    const last = children.at(-1);
    if (!child.isText) children.push(child);
    else if (Array.isArray(last)) last.push(child);
    else children.push([child]);
  });
  return children;
}

/** The letters of a text, one for each place in it. */
const lettersOf = (text: Y.XmlText) => (text.toDelta() as { insert: unknown }[]).map(({ insert }) => (typeof insert === "string" ? insert : "\ufffc")).join("");

/**
 * Puts what now stands before a text in front of it. The binding would delete the text there, and write it anew after the
 * link: what others are typing in it would be gone.
 */
function keepText({ type, mapping }: ProsemirrorBinding, doc: PMNode) {
  const same = (y: unknown, child: PMNode | PMNode[]) =>
    y instanceof Y.XmlText ? Array.isArray(child) && lettersOf(y) === child.map((n) => n.text).join("") : mapping.get(y as Y.XmlElement) === child;
  let parent: Y.XmlFragment = type;
  let node = doc;
  for (;;) {
    const ys = parent.toArray();
    const children = childrenOf(node);
    let left = 0;
    let right = 0;
    while (left < Math.min(ys.length, children.length) && same(ys[left], children[left]!)) left++;
    while (left + right < Math.min(ys.length, children.length) && same(ys[ys.length - 1 - right], children[children.length - 1 - right]!)) right++;
    const y = ys[left];
    const changed = children.slice(left, children.length - right);
    if (left + right >= ys.length) return;
    if (node.isTextblock) {
      const before = changed.findIndex((child) => Array.isArray(child));
      if (before < 1 || !(y instanceof Y.XmlText)) return;
      const put = changed.slice(0, before) as PMNode[];
      // Only what holds nothing itself, as all that is put in a line so far.
      if (put.some((child) => child.childCount)) return;
      const added = put.map((child) => {
        const element = new Y.XmlElement(child.type.name);
        for (const [name, value] of Object.entries(child.attrs)) if (value !== null) element.setAttribute(name, value);
        return element;
      });
      parent.insert(left, added);
      added.forEach((element, i) => mapping.set(element, put[i]!));
      return;
    }
    const [child] = changed;
    // One block changed: into it.
    if (left + right !== ys.length - 1 || changed.length !== 1 || !(y instanceof Y.XmlElement) || !child || Array.isArray(child)) return;
    if (y.nodeName !== child.type.name) return;
    parent = y;
    node = child;
  }
}

/**
 * Takes what was typed here in a text that somebody else has just cut off along to where the rest of that text went: behind
 * the link, or back to the text before it when they take the link back.
 */
function followText(change: Y.Transaction, binding: ProsemirrorBinding, undo?: Y.UndoManager) {
  if (change.local) return;
  const { doc } = binding;
  const isNew = ({ id }: Y.Item) => id.clock >= (change.beforeState.get(id.client) ?? 0);
  const goes = (item: Y.Item) => item.deleted && Y.isDeleted(change.deleteSet, item.id);
  const texts = [...change.changed.keys()].flatMap((type) => (type instanceof Y.XmlText ? [type] : type instanceof Y.XmlElement ? textsIn(type, goes) : []));
  for (const text of texts) {
    if (!text._item || isNew(text._item)) continue;
    // With the link, its text went as well: nothing typed in it had reached the other person.
    const gone = text._item.deleted;
    const behind = gone ? null : textBehind(text._item, change, isNew);
    const next = behind ?? textBefore(text._item, change);
    if (!next) continue;

    // The old text from the cut on, or all of it when the link is taken back: what was cut off, and what the other person
    // hadn't seen yet. Of the latter, the letters of third people count for nothing: their own browser takes them along.
    const tail: { item: Y.Item; cut: boolean; mine: boolean; marks: Record<string, unknown> }[] = [];
    let marks: Record<string, unknown> = {};
    // How many letters had been erased there: the other person may still have had them.
    let erased = 0;
    let erasedHere = false;
    for (let item = text._start; item; item = item.right) {
      if (isNew(item)) continue;
      const mine = item.id.client === doc.clientID && (gone || !item.deleted);
      const cut = goes(item) && !mine;
      if (item.deleted && !goes(item)) {
        if (tail.length) erased += item.length;
        if (tail.length && item.id.client === doc.clientID) erasedHere = true;
      } else if (item.content instanceof Y.ContentFormat) {
        const { key, value } = item.content as { key: string; value: unknown };
        marks = { ...marks, [key]: value };
      } else if (item.content instanceof Y.ContentString && (cut || !behind || tail.length)) tail.push({ item, cut, mine, marks });
    }
    const str = ({ item }: { item: Y.Item }) => (item.content as Y.ContentString).str;
    const was = tail.map((part) => (part.cut ? str(part) : "")).join("");
    const now = lettersOf(next);
    // The new text is the end of what was cut off, after a space perhaps ("@" writes one behind its link), and with the
    // letters that had been erased meanwhile, which go again. `reach`: how many letters from its end are certain.
    let reach = 0;
    while (reach < Math.min(was.length, now.length) && was.at(-1 - reach) === now.at(-1 - reach)) reach++;
    const [wasHead, nowHead] = [was.slice(0, was.length - reach), now.slice(0, now.length - reach)];
    let back = 0;
    for (const typed of nowHead.startsWith(" ") ? [0, 1] : [0]) {
      const most = Math.min(erased, nowHead.length - typed - 1);
      const more = Array.from({ length: Math.max(0, most + 1) }, (_, n) => n).find((n) => wasHead.endsWith(nowHead.slice(typed, nowHead.length - n)));
      if (more === undefined) continue;
      back = more;
      reach = now.length - typed - more;
      break;
    }
    // Something else, that only came along with a change here.
    if (!reach) continue;
    // Deleted, or joined to the text before it with what was typed here: only if that has all the rest, and that alone.
    if (gone && (reach < was.length || (tail[0]!.mine && str(tail[0]!)[0] === now.at(-1 - reach)))) continue;

    const cursor = binding.beforeTransactionSelection;
    const ends = cursor?.type === "text" ? (["anchor", "head"] as const) : [];
    /** From the end of the new text: the cursor's ends. */
    const places: Partial<Record<"anchor" | "head", number>> = {};
    const moved: { item: Y.Item; at: number; marks: Record<string, unknown> }[] = [];
    const length = now.length - back;
    // The letters after the one looked at: of those cut off, and with those that move.
    let [after, all] = [0, 0];
    for (const { item, cut, mine, marks } of tail.reverse()) {
      const counts = cut || mine;
      if (after > reach) break;
      for (const which of ends) {
        const id = cursor![which]?.item;
        if (!id || id.client !== item.id.client || id.clock < item.id.clock || id.clock >= item.id.clock + item.length) continue;
        const right = counts ? item.id.clock + item.length - 1 - id.clock : 0;
        if (after + (cut ? right : 0) <= reach) places[which] = all + right;
      }
      if (mine) moved.push({ item, at: length - after, marks });
      if (cut) after += item.length;
      if (counts) all += item.length;
    }
    // Whoever only reads writes nothing.
    const writes = moved.length > 0 || (back > 0 && erasedHere);
    if (writes) {
      // A part of the step in the undo history that the letters were typed in.
      if (undo?.undoStack.length) undo.lastChange = Date.now();
      doc.transact((own) => {
        next.delete(nowHead.length - back, back);
        // From the last one: those before it stay where they are.
        for (const { item, at, marks } of moved) {
          next.insert(at, (item.content as Y.ContentString).str, marks);
          if (!gone) item.delete(own);
        }
      }, ySyncPluginKey);
    }
    for (const which of ends) {
      const place = places[which];
      if (place === undefined) continue;
      // Letters that were erased are still there until whoever erased them takes them out again.
      const extra = !writes && place > now.length - nowHead.length ? back : 0;
      cursor![which] = Y.createRelativePositionFromTypeIndex(next, next.length - place - extra, -1);
    }
  }
}

/** The texts of a block that go. */
function textsIn(block: Y.XmlElement, goes: (item: Y.Item) => boolean) {
  const texts: Y.XmlText[] = [];
  for (let item = block._start; item; item = item.right) {
    const { type } = item.content as Partial<Y.ContentType>;
    if (type instanceof Y.XmlText && goes(item)) texts.push(type);
  }
  return texts;
}

/** The text behind what was just put in after this one, which is new, or was there when the link is made again (redo). */
function textBehind(text: Y.Item, { changed }: Y.Transaction, isNew: (item: Y.Item) => boolean): Y.XmlText | null {
  for (let item = text.next; item; item = item.next) {
    const { type } = item.content as Partial<Y.ContentType>;
    if (type instanceof Y.XmlText) return item !== text.next && (isNew(item) || changed.has(type as never)) ? type : null;
    if (!isNew(item)) return null;
  }
  return null;
}

/** The text right before this one, with nothing between them any more, if it changed as well. */
function textBefore(text: Y.Item, { changed }: Y.Transaction): Y.XmlText | null {
  const { type } = (text.prev?.content ?? {}) as Partial<Y.ContentType>;
  return type instanceof Y.XmlText && changed.has(type as never) ? type : null;
}
