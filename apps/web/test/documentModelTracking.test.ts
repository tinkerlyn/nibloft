import { findParentNode, getExtensionField } from "@tiptap/core";
import { lift, wrapIn } from "@tiptap/pm/commands";
import { type Node as PMNode } from "@tiptap/pm/model";
import { liftListItem, sinkListItem, wrapInList } from "@tiptap/pm/schema-list";
import { EditorState, TextSelection, type Transaction } from "@tiptap/pm/state";
import { canJoin } from "@tiptap/pm/transform";
import * as Y from "yjs";
import { expect, test, vi } from "vitest";
import { EditTracking } from "../src/editor/blockAttrs";
import { apply, bindDocument, blocksInOrder, clone, enter, normalizedWire, schema, serialized, tiptapEditor, webDoc, webPeer } from "./documentModelHarness";
import type { EditIntent } from "../../../packages/document-model/src/index";

vi.hoisted(() => vi.stubGlobal("document", { querySelector: () => null, documentElement: { style: {} } }));

const NOW = 1_000_000;
type Stamp = "none" | "same-recent" | "other-recent" | "same-old";
const stampAttrs = (kind: Stamp) =>
  kind === "none"
    ? {}
    : kind === "same-recent"
      ? { editedBy: "staff", editedByName: "Staff", editedAt: NOW - 1000 }
      : kind === "other-recent"
        ? { editedBy: "other", editedByName: "Other", editedAt: NOW - 1000 }
        : { editedBy: "staff", editedByName: "Staff", editedAt: NOW - 120_000 };
const mk = (stamp: Stamp) => {
  const p = (t = "", extra: Record<string, unknown> = {}) => schema.node("paragraph", { ...stampAttrs(stamp), ...extra }, t ? schema.text(t) : undefined);
  const h = (t: string) => schema.node("heading", { level: 2, ...stampAttrs(stamp) }, schema.text(t));
  const doc = (...b: PMNode[]) => schema.node("doc", null, b);
  const li = (...b: PMNode[]) => schema.node("listItem", null, b);
  const ti = (...b: PMNode[]) => schema.node("taskItem", null, b);
  const ul = (...b: PMNode[]) => schema.node("bulletList", null, b);
  const tl = (...b: PMNode[]) => schema.node("taskList", null, b);
  return {
    flat: doc(p("alpha"), p("beta", { color: "red" }), h("head"), ul(li(p("one")), li(p("two")), li(p("three"))), p("omega")),
    nested: doc(ul(li(p("one"), ul(li(p("n1")), li(p("n2")))), li(p("two"), p("twob")), li(p()), li(p("four")))),
    tasks: doc(tl(ti(p("t1")), ti(p("t2"), tl(ti(p("t2a")), ti(p()))), ti(p()))),
    after: doc(ul(li(p("l1")), li(p("l2"))), p("after")),
    callout: doc(schema.node("callout", { emoji: "🧭", color: "blue-bg" }, [p("first"), h("second")]), p("under")),
  } as Record<string, PMNode>;
};
const frag = (d: Y.Doc) => d.getXmlFragment("default");

const user = { id: "staff", name: "Staff" };
const run = (command: (s: EditorState, d?: (tr: Transaction) => void) => boolean, state: EditorState, pos: number) => {
  let out: Transaction | null = null;
  command(EditorState.create({ doc: state.doc, selection: TextSelection.create(state.doc, pos) }), (tr) => {
    out = tr;
  });
  return out as Transaction | null;
};
/** TipTap's `toggleList` on a paragraph: wrap it, then join a list of the same kind right before and right after. */
const toggleList = (state: EditorState, pos: number) => {
  const tr = run(wrapInList(schema.nodes.bulletList), state, pos);
  if (!tr) return null;
  const list = () => findParentNode((node) => node.type === schema.nodes.bulletList)(tr.selection);
  const backward = list();
  if (backward) {
    const before = tr.doc.resolve(Math.max(0, backward.pos - 1)).before(backward.depth);
    if (before !== undefined && tr.doc.nodeAt(before)?.type === backward.node.type && canJoin(tr.doc, backward.pos)) tr.join(backward.pos);
  }
  const forward = list();
  if (forward) {
    const after = tr.doc.resolve(forward.start).after(forward.depth);
    if (after !== undefined && tr.doc.nodeAt(after)?.type === forward.node.type && canJoin(tr.doc, after)) tr.join(after);
  }
  return tr;
};
const blocksOf = (model: ReturnType<typeof bindDocument>, d: PMNode) => {
  const refs = blocksInOrder(model.project().blocks).filter((b) => b.kind === "text-block");
  const starts: number[] = [];
  d.descendants((n, pos) => {
    if (n.isTextblock) starts.push(pos + 1);
    return !n.isTextblock;
  });
  return refs.map((r, i) => ({ ref: r.ref, length: r.length, start: starts[i] }));
};

for (const stamp of ["none", "same-recent", "other-recent", "same-old"] as const) {
  test(`edit tracking parity, existing stamps: ${stamp}`, () => {
    const failures: string[] = [];
    let compared = 0;
    vi.useFakeTimers();
    vi.stubGlobal("window", { setTimeout, clearTimeout });
    vi.setSystemTime(NOW);
    try {
      const tracked = EditTracking.configure({ user });
      for (const [name, document] of Object.entries(mk(stamp))) {
        const base = serialized(document, 10);
        const pm = webDoc(base);
        const probe = bindDocument(frag(clone(base, 11)));
        const blocks = blocksOf(probe, pm);
        type Case = { label: string; intent: (m: ReturnType<typeof bindDocument>) => EditIntent | null; web: (s: EditorState) => Transaction | null };
        const cases: Case[] = [];
        blocks.forEach((b, i) => {
          const ref = (m: ReturnType<typeof bindDocument>) => blocksOf(m, pm)[i].ref;
          for (const offset of new Set([0, Math.floor(b.length / 2), b.length]))
            cases.push({
              label: `Enter "${name}"#${i}@${offset}`,
              intent: (m) => ({ type: "splitBlock", block: ref(m), offset }),
              web: (s) => enter(s, b.start + offset),
            });
          if (b.length >= 2)
            cases.push({
              label: `type "${name}"#${i}`,
              intent: (m) => ({ type: "replaceText", range: { from: { block: ref(m), offset: 1 }, to: { block: ref(m), offset: 1 } }, text: "X" }),
              web: (s) => s.tr.insertText("X", b.start + 1, b.start + 1),
            });
          if (b.length >= 2)
            cases.push({
              label: `bold "${name}"#${i}`,
              intent: (m) => ({ type: "toggleMark", range: { from: { block: ref(m), offset: 0 }, to: { block: ref(m), offset: 2 } }, mark: "bold" }),
              web: (s) => s.tr.addMark(b.start, b.start + 2, schema.mark("bold")),
            });
          cases.push({
            label: `list "${name}"#${i}`,
            intent: (m) => ({ type: "convertToList", block: ref(m), listType: "bulletList" }),
            web: (s) => toggleList(s, b.start),
          });
          cases.push({
            label: `callout around "${name}"#${i}`,
            intent: (m) => ({ type: "wrapInCallout", block: ref(m) }),
            web: (s) => run(wrapIn(schema.nodes.callout), s, b.start),
          });
          cases.push({
            label: `out of the callout "${name}"#${i}`,
            intent: (m) => ({ type: "liftFromCallout", block: ref(m) }),
            web: (s) => run(lift, s, b.start),
          });
        });
        const items = blocksInOrder(probe.project().blocks).filter((b) => b.kind === "block" && (b.name === "listItem" || b.name === "taskItem"));
        items.forEach((_, idx) => {
          for (const t of ["indentListItem", "outdentListItem"] as const)
            cases.push({
              label: `${t} "${name}"#${idx}`,
              intent: (m) => ({
                type: t,
                block: blocksInOrder(m.project().blocks).filter((b) => b.kind === "block" && (b.name === "listItem" || b.name === "taskItem"))[idx].ref,
              }),
              web: (s) => {
                let n = 0;
                let found = -1;
                let kind = "listItem";
                s.doc.descendants((node, pos) => {
                  if (node.type.name === "listItem" || node.type.name === "taskItem") {
                    if (n === idx) {
                      found = pos;
                      kind = node.type.name;
                    }
                    n++;
                  }
                });
                return found < 0 ? null : run(t === "indentListItem" ? sinkListItem(schema.nodes[kind]) : liftListItem(schema.nodes[kind]), s, found + 2);
              },
            });
        });
        for (const c of cases) {
          const a = clone(base, 20);
          const w = clone(base, 21);
          const model = bindDocument(frag(a), { user, now: Date.now });
          const intent = c.intent(model);
          if (!intent) continue;
          const result = apply(model, intent);
          if (!result.ok) continue;
          const plugins = getExtensionField(tracked, "addProseMirrorPlugins", { options: tracked.options })!();
          const view = webPeer(w, plugins);
          const tr = c.web(view.state);
          if (!tr) {
            view.destroy();
            continue;
          }
          view.dispatch(tr);
          vi.runOnlyPendingTimers();
          view.destroy();
          compared++;
          const nativeWire = JSON.stringify(normalizedWire(frag(a)));
          const webWire = JSON.stringify(normalizedWire(frag(w)));
          if (nativeWire !== webWire) {
            // find which block attributes differ
            const pick = (d: Y.Doc) => {
              const out: unknown[] = [];
              webDoc(d).descendants((n) => {
                if (n.isTextblock) out.push([n.textContent, n.attrs.editedBy, n.attrs.editedByName, n.attrs.editedAt]);
              });
              return JSON.stringify(out);
            };
            failures.push(`[${stamp}] ${c.label}\n   native ${pick(a)}\n   web    ${pick(w)}`);
          }
        }
      }
      expect(compared).toBe(157);
      expect(failures).toEqual([]);
    } finally {
      vi.useRealTimers();
      vi.stubGlobal("window", undefined);
    }
  });
}

const quoteEdits = {
  "Enter on an empty quoted line": {
    documents: { only: [""], last: ["one", ""], middle: ["one", "", "two"], first: ["", "two"] },
    chosen: "",
    holder: "blockquote",
    intent: (block: string): EditIntent => ({ type: "splitBlock", block, offset: 0 }),
    web: enter,
  },
  "Enter on an empty line of a callout": {
    documents: { only: [""], last: ["one", ""], middle: ["one", "", "two"], first: ["", "two"] },
    chosen: "",
    holder: "callout",
    intent: (block: string): EditIntent => ({ type: "splitBlock", block, offset: 0 }),
    web: enter,
  },
  "an empty line made a quote": {
    documents: { only: [""], between: ["one", "", "two"] },
    chosen: "",
    holder: null,
    intent: (block: string): EditIntent => ({ type: "wrapInQuote", block }),
    web: (state: EditorState, pos: number) => run(wrapIn(schema.nodes.blockquote), state, pos),
  },
  "a line with text made a quote": {
    documents: { only: ["chosen line"], between: ["one", "chosen line", "two"] },
    chosen: "chosen line",
    holder: null,
    intent: (block: string): EditIntent => ({ type: "wrapInQuote", block }),
    web: (state: EditorState, pos: number) => run(wrapIn(schema.nodes.blockquote), state, pos),
  },
  "a line taken out of its quote": {
    documents: { only: ["chosen line"], last: ["one", "chosen line"], middle: ["one", "chosen line", "two"], first: ["chosen line", "two"] },
    chosen: "chosen line",
    holder: "blockquote",
    intent: (block: string): EditIntent => ({ type: "liftFromQuote", block }),
    web: (state: EditorState, pos: number) => run(lift, state, pos),
  },
};

for (const [title, { documents, chosen, holder, intent, web: webEdit }] of Object.entries(quoteEdits)) {
  test.each(["none", "same-recent", "other-recent", "same-old"] as const)(`${title} writes the same edit stamps as the web, existing: %s`, (stamp) => {
    const line = (text = "") => schema.node("paragraph", stampAttrs(stamp), text ? schema.text(text) : undefined);
    vi.useFakeTimers();
    vi.stubGlobal("window", { setTimeout, clearTimeout });
    vi.setSystemTime(NOW);
    try {
      const tracked = EditTracking.configure({ user });
      for (const [name, texts] of Object.entries(documents)) {
        const lines = texts.map(line);
        const base = serialized(schema.node("doc", null, [line("before"), ...(holder ? [schema.node(holder, null, lines)] : lines), line("after")]), 10);
        const native = clone(base, 20);
        const web = clone(base, 21);
        const model = bindDocument(frag(native), { user, now: Date.now });
        const view = webPeer(web, getExtensionField(tracked, "addProseMirrorPlugins", { options: tracked.options })!());
        const { ref, start } = blocksOf(model, webDoc(base)).find((block) => block.length === chosen.length)!;
        expect(apply(model, intent(ref)).ok).toBe(true);
        view.dispatch(webEdit(view.state, start)!);
        vi.runOnlyPendingTimers();
        expect(normalizedWire(frag(native)), name).toEqual(normalizedWire(frag(web)));
        view.destroy();
        model.destroy();
        for (const doc of [base, native, web]) doc.destroy();
      }
    } finally {
      vi.useRealTimers();
      vi.stubGlobal("window", undefined);
    }
  });
}

test.each(["none", "same-recent", "other-recent", "same-old"] as const)(
  "a list made one of another kind writes the same edit stamps as the web, existing: %s",
  (stamp) => {
    const line = (text: string) => schema.node("paragraph", stampAttrs(stamp), schema.text(text));
    const kinds = { bulletList: "toggleBulletList", orderedList: "toggleOrderedList", taskList: "toggleTaskList" } as const;
    const list = (type: keyof typeof kinds, ...items: PMNode[][]) =>
      schema.node(
        type,
        null,
        items.map((content) => schema.node(type === "taskList" ? "taskItem" : "listItem", null, content)),
      );
    vi.useFakeTimers();
    vi.stubGlobal("window", { setTimeout, clearTimeout });
    vi.setSystemTime(NOW);
    try {
      const tracked = EditTracking.configure({ user });
      for (const from of Object.keys(kinds) as (keyof typeof kinds)[]) {
        for (const to of Object.keys(kinds) as (keyof typeof kinds)[]) {
          if (from === to) continue;
          for (const next of [[], [list(to, [line("next")])]]) {
            const base = serialized(
              schema.node("doc", null, [line("before"), list(from, [line("one"), list(from, [line("deep")])], [line("chosen line")]), ...next, line("after")]),
              10,
            );
            const native = clone(base, 20);
            const web = clone(base, 21);
            const model = bindDocument(frag(native), { user, now: Date.now });
            const view = webPeer(web, getExtensionField(tracked, "addProseMirrorPlugins", { options: tracked.options })!());
            const { start } = blocksOf(model, webDoc(base)).find((block) => block.length === "chosen line".length)!;
            expect(apply(model, { type: "convertToList", block: model.project().blocks[1].ref, listType: to }).ok).toBe(true);
            view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, start)));
            expect(tiptapEditor(view).commands[kinds[to]]()).toBe(true);
            vi.runOnlyPendingTimers();
            expect(normalizedWire(frag(native)), `${from} to ${to}, ${next.length} after it`).toEqual(normalizedWire(frag(web)));
            view.destroy();
            model.destroy();
            for (const doc of [base, native, web]) doc.destroy();
          }
        }
      }
    } finally {
      vi.useRealTimers();
      vi.stubGlobal("window", undefined);
    }
  },
);
