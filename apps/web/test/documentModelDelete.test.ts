import { CommandManager, commands, getExtensionField, resolveExtensions, type Editor } from "@tiptap/core";
import { TextSelection } from "@tiptap/pm/state";
import { type Node as PMNode } from "@tiptap/pm/model";
import * as Y from "yjs";
import { expect, test, vi } from "vitest";
import { baseExtensions } from "../src/editor/extensions";
import {
  apply,
  bindDocument,
  blocksInOrder,
  clone,
  normalizedWire,
  schema,
  serialized,
  subtreeBytes,
  webDoc,
  webPeer,
  type FakeView,
} from "./documentModelHarness";
import type { Block } from "../../../packages/document-model/src/index";

vi.hoisted(() => vi.stubGlobal("document", { querySelector: () => null, documentElement: { style: {} } }));

const p = (t = "") => schema.node("paragraph", null, t ? schema.text(t) : undefined);
const h = (t: string) => schema.node("heading", { level: 2 }, schema.text(t));
const doc = (...b: PMNode[]) => schema.node("doc", null, b);
const li = (...b: PMNode[]) => schema.node("listItem", null, b);
const ti = (...b: PMNode[]) => schema.node("taskItem", null, b);
const ul = (...b: PMNode[]) => schema.node("bulletList", null, b);
const ol = (...b: PMNode[]) => schema.node("orderedList", null, b);
const tl = (...b: PMNode[]) => schema.node("taskList", null, b);
const bq = (...b: PMNode[]) => schema.node("blockquote", null, b);
const hr = () => schema.node("horizontalRule");
const frag = (d: Y.Doc) => d.getXmlFragment("default");

const scenarios: Record<string, PMNode> = {
  flat: doc(p("alpha"), p("beta"), h("head"), ul(li(p("one")), li(p("two")), li(p("three"))), p("omega")),
  nested: doc(ul(li(p("one"), ul(li(p("n1")), li(p("n2")))), li(p("two"), p("twob")), li(p()), li(p("four")))),
  tasks: doc(tl(ti(p("t1")), ti(p("t2"), tl(ti(p("t2a")), ti(p()))), ti(p()))),
  empties: doc(ol(li(p("o1")), li(p()), li(p("o3"), ol(li(p("x1")), li(p())))), p(), ul(li(p())), p("tail")),
  quote: doc(bq(p("q1"), ul(li(p("qi")))), hr(), p("end"), ol(li(p("only")))),
  single: doc(p("solo")),
  singleList: doc(ul(li(p("solo")))),
};

const texts = (d: Y.Doc) => {
  const out: string[] = [];
  webDoc(d).descendants((n) => {
    if (n.isTextblock) out.push(n.textContent);
  });
  return out;
};
const ytext = (d: Y.Doc, target: string) => {
  let found: Y.XmlText | undefined;
  const walk = (x: Y.XmlFragment | Y.XmlElement) =>
    x.toArray().forEach((c) => {
      if (c instanceof Y.XmlText && c.toString().replace(/<[^>]+>/g, "") === target) found ??= c;
      else if (c instanceof Y.XmlElement) walk(c);
    });
  walk(frag(d));
  return found;
};
const descendants = (b: Block): Block[] => (b.kind === "block" ? [b, ...b.children.flatMap(descendants)] : [b]);
const textOf = (block: Block) => (block.kind === "text-block" ? block.inline.map((inline) => (inline.kind === "text" ? inline.text : "")).join("") : "");

// These four typing losses are verified against the actual ListKeymap below.
const webParity = [
  { fixture: "nested", index: 2, at: "one", typing: "n2" },
  { fixture: "nested", index: 9, at: "two", typing: "one" },
  { fixture: "nested", index: 9, at: "two", typing: "n1" },
  { fixture: "empties", index: 4, at: "", typing: "x1" },
] as const;

function backspace(view: FakeView, proseIndex: number) {
  let index = 0;
  let start = -1;
  view.state.doc.descendants((node, at) => {
    if (node.isTextblock && index++ === proseIndex) start = at + 1;
    return !node.isTextblock;
  });
  expect(start).toBeGreaterThan(0);
  view.dispatch(view.state.tr.setSelection(TextSelection.create(view.state.doc, start)));
  const editor = {
    view,
    schema,
    extensionManager: { commands },
    get state() {
      return view.state;
    },
    get commands() {
      return manager.commands;
    },
    chain: () => manager.createChain(),
  } as unknown as Editor;
  const manager = new CommandManager({ editor });
  const extension = resolveExtensions(baseExtensions({ collaborative: true, plugins: [] })).find(({ name }) => name === "listKeymap")!;
  const shortcuts = getExtensionField(extension, "addKeyboardShortcuts", { name: extension.name, options: extension.options, editor })!();
  expect(shortcuts.Backspace({ editor })).toBe(true);
}

const concurrentParity = webParity.flatMap((scenario) => [5, 4_000_000_000].map((clientId) => ({ ...scenario, clientId })));

test.each(concurrentParity)("$fixture Backspace at $index keeps web parity for typing in $typing by $clientId", ({ fixture, index, at, typing, clientId }) => {
  const base = serialized(scenarios[fixture], 10);
  const a = clone(base, 20);
  const b = clone(base, 20);
  const c = clone(base, clientId);
  const model = bindDocument(frag(a));
  const web = webPeer(b);
  const collaborator = webPeer(c);
  try {
    const blocks = blocksInOrder(model.project().blocks);
    const target = blocks[index];
    expect(target.kind).toBe("text-block");
    expect(textOf(target)).toBe(at);
    expect(apply(model, { type: "backspaceAtBlockStart", block: target.ref }).ok).toBe(true);
    backspace(web, blocks.slice(0, index).filter(({ kind }) => kind === "text-block").length);
    expect(webDoc(a).toJSON()).toEqual(web.state.doc.toJSON());
    expect(normalizedWire(frag(a))).toEqual(normalizedWire(frag(b)));

    let end = -1;
    collaborator.state.doc.descendants((node, pos) => {
      if (node.isTextblock && node.textContent === typing) end = pos + 1 + node.content.size;
      return !node.isTextblock;
    });
    expect(end).toBeGreaterThan(0);
    collaborator.dispatch(collaborator.state.tr.insertText("ZZ", end));
    expect(texts(c)).toContain(typing + "ZZ");

    const vector = Y.encodeStateVector(base);
    const concurrent = Y.encodeStateAsUpdate(c, vector);
    const merge = (edit: Uint8Array, reverse: boolean) => {
      const doc = clone(base, 42);
      for (const update of reverse ? [concurrent, edit] : [edit, concurrent]) Y.applyUpdate(doc, update);
      const pm = webDoc(doc);
      pm.check();
      const result = { update: Y.encodeStateAsUpdate(doc), wire: normalizedWire(frag(doc)), pm: pm.toJSON(), texts: texts(doc) };
      doc.destroy();
      return result;
    };
    const nativeDelta = Y.encodeStateAsUpdate(a, vector);
    const webDelta = Y.encodeStateAsUpdate(b, vector);
    const nativeMerged = merge(nativeDelta, false);
    const webMerged = merge(webDelta, false);
    expect(merge(nativeDelta, true)).toEqual(nativeMerged);
    expect(merge(webDelta, true)).toEqual(webMerged);
    expect(nativeMerged.pm).toEqual(webMerged.pm);
    expect(nativeMerged.wire).toEqual(webMerged.wire);
    expect(webMerged.texts).toContain(typing);
    expect(webMerged.texts).not.toContain(typing + "ZZ");
  } finally {
    model.destroy();
    web.destroy();
    collaborator.destroy();
    for (const doc of [base, a, b, c]) doc.destroy();
  }
});

for (const [name, document] of Object.entries(scenarios)) {
  test(`deleteBlock and Backspace on "${name}"`, () => {
    const base = serialized(document, 10);
    const before = texts(base);
    const failures: string[] = [];
    const probe = bindDocument(frag(clone(base, 11)));
    const all = blocksInOrder(probe.project().blocks);
    all.forEach((target, idx) => {
      for (const intentType of ["deleteBlock", "backspaceAtBlockStart"] as const) {
        if (intentType === "backspaceAtBlockStart" && target.kind !== "text-block") continue;
        const a = clone(base, 20);
        const m = bindDocument(frag(a));
        const blocks = blocksInOrder(m.project().blocks);
        const mine = blocks[idx];
        const result = apply(m, { type: intentType, block: mine.ref });
        const label = `${name} ${intentType} ${mine.name}#${idx} "${textOf(mine)}"`;
        if (!result.ok) {
          expect(Y.encodeStateAsUpdate(a), label).toEqual(Y.encodeStateAsUpdate(base));
          continue;
        }
        try {
          webDoc(a).check();
        } catch (error) {
          failures.push(`${label}: invalid result ${String(error).slice(0, 100)}`);
          continue;
        }
        const after = texts(a);
        const afterRefs = new Set(blocksInOrder(m.project().blocks).map((b) => b.ref));
        const removedTexts = blocks.filter((b) => !afterRefs.has(b.ref) && b.kind === "text-block");
        if (intentType === "deleteBlock") {
          // exactly the target's text blocks are gone (a sole-child wrapper may go with it), nothing else
          const inside = new Set(descendants(mine).map((b) => b.ref));
          const stray = removedTexts.filter((b) => !inside.has(b.ref));
          if (stray.length) failures.push(`${label}: removed outside its subtree: ${stray.map(textOf)}`);
          const lost = new Set(result.removed);
          for (const b of removedTexts) if (!lost.has(b.ref)) failures.push(`${label}: removed ref not reported`);
          const keptExpected = blocks.filter((b) => b.kind === "text-block" && !inside.has(b.ref)).map(textOf);
          if (keptExpected.join("|") !== after.join("|") && !(name.startsWith("single") && after.join("") === "")) {
            failures.push(`${label}: texts after ${JSON.stringify(after)} expected ${JSON.stringify(keptExpected)}`);
          }
          // a concurrent web edit in any block outside the deleted subtree is kept
          for (const other of blocks.filter((b) => b.kind === "text-block" && !inside.has(b.ref) && textOf(b))) {
            for (const concurrentId of [5, 90]) {
              const d = clone(base, 20);
              const m2 = bindDocument(frag(d));
              apply(m2, { type: "deleteBlock", block: blocksInOrder(m2.project().blocks)[idx].ref });
              const c = clone(base, concurrentId);
              const t = ytext(c, textOf(other));
              if (!t) continue;
              t.insert(t.length, "ZZ");
              Y.applyUpdate(d, Y.encodeStateAsUpdate(c));
              if (!texts(d).includes(textOf(other) + "ZZ")) failures.push(`${label}: concurrent typing in "${textOf(other)}" lost`);
            }
          }
        } else {
          // no character is lost or duplicated by Backspace
          if (before.join("") !== after.join("")) failures.push(`${label}: characters changed ${JSON.stringify(before)} -> ${JSON.stringify(after)}`);
          // concurrent typing in blocks other than the edited one and its neighbours is kept
          const index = blocks.filter((b) => b.kind === "text-block").findIndex((b) => b.ref === mine.ref);
          const proseBlocks = blocks.filter((b) => b.kind === "text-block");
          for (const [k, other] of proseBlocks.entries()) {
            if (Math.abs(k - index) <= 1 || !textOf(other)) continue;
            const d = clone(base, 20);
            const m2 = bindDocument(frag(d));
            apply(m2, { type: intentType, block: blocksInOrder(m2.project().blocks)[idx].ref });
            const c = clone(base, 5);
            const t = ytext(c, textOf(other));
            if (!t) continue;
            t.insert(t.length, "ZZ");
            Y.applyUpdate(d, Y.encodeStateAsUpdate(c));
            const parity = webParity.some((entry) => entry.fixture === name && entry.index === idx && entry.typing === textOf(other));
            if (!parity && !texts(d).includes(textOf(other) + "ZZ")) failures.push(`${label}: concurrent typing in distant block "${textOf(other)}" lost`);
          }
        }
        // selection/refs sanity: returned refs exist
        for (const ref of [...result.inserted, ...result.changed]) {
          if (!afterRefs.has(ref)) failures.push(`${label}: reported ref ${ref} is not in the projection`);
        }
        if (result.selection) {
          const resolved = m.resolveSelection(result.selection);
          if (!resolved) failures.push(`${label}: returned selection does not resolve`);
        }
      }
    });
    expect(failures).toEqual([]);
  });
}

// Exercise the delete and Backspace properties with opaque content at each supported depth.
function withOpaque(where: string) {
  const d = serialized(doc(p("head"), ul(li(p("one")), li(p("two"))), bq(p("q")), p("tail")), 10);
  const f = frag(d);
  const unknown = () => {
    const e = new Y.XmlElement("futureWidget");
    e.setAttribute("keep", "me");
    e.insert(0, [new Y.XmlText("inside")]);
    return e;
  };
  const place: Record<string, [Y.XmlFragment | Y.XmlElement, number]> = {
    root: [f, 1],
    list: [f.get(1) as Y.XmlElement, 1],
    item: [(f.get(1) as Y.XmlElement).get(0) as Y.XmlElement, 1],
    quote: [f.get(2) as Y.XmlElement, 1],
    paragraph: [f.get(0) as Y.XmlElement, 1],
  };
  const [parent, index] = place[where];
  const protectedNode = unknown();
  parent.insert(index, [protectedNode]);
  return { doc: d, protectedNode };
}

test.each(["root", "list", "item", "quote", "paragraph"])("protected content (%s): deleteBlock/backspace never remove or alter it", (where) => {
  const { doc: base, protectedNode } = withOpaque(where);
  const bytes = Y.encodeStateAsUpdate(base);
  const opaqueBytes = subtreeBytes(protectedNode);
  const position = Y.createRelativePositionFromTypeIndex(protectedNode, 0);
  const probe = bindDocument(frag(base));
  const all = blocksInOrder(probe.project().blocks);
  for (const target of all) {
    for (const type of ["deleteBlock", "backspaceAtBlockStart", "splitBlock"] as const) {
      if (type !== "deleteBlock" && target.kind !== "text-block") continue;
      const d = clone(base, 20);
      const model = bindDocument(frag(d));
      const original = Y.createAbsolutePositionFromRelativePosition(position, d)?.type;
      expect(original).toBeInstanceOf(Y.XmlElement);
      const result = apply(model, type === "splitBlock" ? { type, block: target.ref, offset: 0 } : { type, block: target.ref });
      const label = `${type} on ${target.name} (${where})`;
      const containsOpaque =
        target.kind === "opaque-block" || (target.kind === "text-block" && target.inline.some((inline) => inline.kind === "opaque-inline"));
      if (containsOpaque && type === "deleteBlock") expect(result, label).toEqual({ ok: false, reason: "protected-content" });
      if (!result.ok) expect(Y.encodeStateAsUpdate(d), label).toEqual(bytes);
      expect(Y.createAbsolutePositionFromRelativePosition(position, d)?.type, label).toBe(original);
      expect(subtreeBytes(original as Y.XmlElement), label).toEqual(opaqueBytes);
      model.destroy();
      d.destroy();
    }
  }
  probe.destroy();
  base.destroy();
});
