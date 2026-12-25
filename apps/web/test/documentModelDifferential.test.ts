import { env } from "node:process";
import { joinForward } from "@tiptap/pm/commands";
import { type Mark, type Node as PMNode } from "@tiptap/pm/model";
import { liftListItem, sinkListItem } from "@tiptap/pm/schema-list";
import { EditorState, TextSelection, type Transaction } from "@tiptap/pm/state";
import * as Y from "yjs";
import { afterAll, expect, test, vi } from "vitest";
import {
  bindDocument,
  blocksInOrder,
  clone,
  deleteFromHandle,
  deleteKey,
  enter,
  normalizedWire,
  schema,
  serialized,
  wire,
  webDoc,
  webPeer,
  ySyncPluginKey,
  type FakeView,
} from "./documentModelHarness";
import { deletedItemClocks } from "./documentModelAtomParity/gen";
import type { EditIntent } from "../../../packages/document-model/src/index";

vi.hoisted(() => {
  vi.stubGlobal("document", { querySelector: () => null, documentElement: { style: {} } });
  vi.stubGlobal("requestAnimationFrame", () => 0);
});

const SEEDS = Number(env.DOCUMENT_MODEL_FUZZ_SEEDS ?? 64);
const STEPS = Number(env.DOCUMENT_MODEL_FUZZ_STEPS ?? 32);
const edgeSeeds = new Set([1, 97, 120, 124, 155]);
const covered = new Set<string>();
const quoteCounts = { handle: 0, Backspace: 0, Delete: 0 };

function rng(seed: number) {
  let s = seed >>> 0 || 1;
  return (n: number) => {
    s = (Math.imul(s, 1664525) + 1013904223) >>> 0;
    return (s >>> 8) % n;
  };
}

const markChoices = (r: (n: number) => number): Mark[] => {
  const all = [
    () => schema.mark("bold"),
    () => schema.mark("italic"),
    () => schema.mark("code"),
    () => schema.mark("link", { href: ["https://a", "https://b"][r(2)] }),
    () => schema.mark("textColor", { color: ["red", "blue"][r(2)] }),
    () => schema.mark("highlight", { color: ["green", "yellow"][r(2)] }),
  ];
  let set: readonly Mark[] = [];
  for (let i = r(3); i > 0; i--) set = all[r(all.length)]().addToSet(set);
  return [...set];
};

function inline(r: (n: number) => number): PMNode[] {
  const out: PMNode[] = [];
  for (let i = r(5); i > 0; i--) {
    if (r(5) === 0) out.push(schema.nodes.hardBreak.create());
    else out.push(schema.text(["ab", "c😀d", "éf", " gh"][r(4)], markChoices(r)));
  }
  return out;
}

function textBlock(r: (n: number) => number) {
  return r(4) === 0
    ? schema.nodes.heading.create({ level: 1 + r(3), textAlign: r(2) ? "center" : null }, inline(r))
    : schema.nodes.paragraph.create({ color: r(3) === 0 ? "red" : null, blockId: r(3) === 0 ? "id" + r(1000) : null }, inline(r));
}

/** What stands for a quote in a random document: the web's keys do the same at a callout's edges. */
type Holder = "blockquote" | "callout";
const isHolder = (name?: string) => name === "blockquote" || name === "callout";

function randomDoc(r: (n: number) => number, holder: Holder) {
  const blocks: PMNode[] = [];
  for (let i = 1 + r(4); i > 0; i--) {
    const family = r(5);
    if (family === 0) {
      const type = schema.nodes[["bulletList", "orderedList", "taskList"][r(3)]];
      const itemType = schema.nodes[type.name === "taskList" ? "taskItem" : "listItem"];
      const items = [];
      for (let j = 1 + r(4); j > 0; j--) {
        const paragraphs = [schema.nodes.paragraph.create(null, inline(r))];
        if (r(2) === 0) {
          const nested = ["Nested A", "Nested B"].map((text) => itemType.create(null, schema.nodes.paragraph.create(null, schema.text(text))));
          paragraphs.push(type.create(null, nested));
        }
        if (r(2)) paragraphs.push(schema.nodes.paragraph.create(null, schema.text("Trailing prose")));
        items.push(itemType.create(null, paragraphs));
      }
      blocks.push(type.create(null, items));
    } else if (family === 1) blocks.push(schema.nodes[holder].create(null, textBlock(r)));
    else blocks.push(textBlock(r));
  }
  return schema.node("doc", null, blocks);
}

/** Text-block refs in document order, and the PM position of each block's content start. */
function textBlocks(model: ReturnType<typeof bindDocument>, doc: PMNode) {
  const refs = blocksInOrder(model.project().blocks).filter((block) => block.kind === "text-block");
  const positions: number[] = [];
  doc.descendants((node, pos) => {
    if (node.isTextblock) positions.push(pos + 1);
    return !node.isTextblock;
  });
  return refs.map((r, i) => ({ ...r, start: positions[i] }));
}

function tiptapToggle(state: EditorState, from: number, to: number, mark: Mark): Transaction {
  // TipTap 3 isMarkActive + setMark/unsetMark for a text range.
  const type = mark.type;
  let selectionRange = 0;
  const ranges: { mark: Mark; from: number; to: number }[] = [];
  state.doc.nodesBetween(from, to, (node, pos) => {
    if (!node.isText && !node.marks.length) return;
    const f = Math.max(from, pos);
    const t = Math.min(to, pos + node.nodeSize);
    selectionRange += t - f;
    ranges.push(...node.marks.map((m) => ({ mark: m, from: f, to: t })));
  });
  const attrs = mark.attrs;
  const provided = Object.fromEntries(Object.entries(attrs).filter(([k, v]) => v !== type.spec.attrs?.[k]?.default));
  const matched = ranges
    .filter((m) => m.mark.type === type && Object.entries(provided).every(([k, v]) => m.mark.attrs[k] === v))
    .reduce((s, m) => s + m.to - m.from, 0);
  const excluded = ranges.filter((m) => m.mark.type !== type && m.mark.type.excludes(type)).reduce((s, m) => s + m.to - m.from, 0);
  const active = (matched > 0 ? matched + excluded : matched) >= selectionRange;
  const tr = state.tr;
  if (active) return tr.removeMark(from, to, type);
  state.doc.nodesBetween(from, to, (node, pos) => {
    const f = Math.max(pos, from);
    const t = Math.min(pos + node.nodeSize, to);
    const existing = node.marks.find((m) => m.type === type);
    if (existing) tr.addMark(f, t, type.create({ ...existing.attrs, ...provided }));
    else tr.addMark(f, t, type.create(provided));
  });
  return tr;
}

type Step = { intent: EditIntent; web: (state: EditorState) => Transaction | null; label: string };

function pickQuoteStep(r: (n: number) => number, blocks: ReturnType<typeof textBlocks>, doc: PMNode) {
  const targets = blocks.filter((block) => {
    if (block.name !== "paragraph") return false;
    const position = doc.resolve(block.start);
    if (position.depth >= 2 && isHolder(position.node(-1).type.name) && position.index(-1) === 0) return true;
    const previous = doc.resolve(block.start - 1).nodeBefore;
    return isHolder(previous?.type.name);
  });
  const target = targets[r(targets.length || 1)];
  if (!target) return null;
  const above = doc.resolve(target.start - 1).nodeBefore?.type.name;
  const key = isHolder(above) || !target.length ? "Backspace" : (["handle", "Backspace", "Delete"] as const)[r(3)];
  const edge = { block: target.ref, offset: 0 };
  const intent: EditIntent =
    key === "handle"
      ? { type: "deleteBlock", block: target.ref }
      : key === "Backspace"
        ? { type: "backspaceAtBlockStart", block: target.ref }
        : { type: "replaceText", range: { from: edge, to: { ...edge, offset: target.length } }, text: "" };
  return {
    key,
    intent,
    label: `quote ${key}`,
    run(view: FakeView) {
      if (key !== "handle") return deleteKey(view, key, target.start, target.start + (key === "Delete" ? target.length : 0));
      deleteFromHandle(view, view.state.doc.resolve(target.start).parent, target.start - 1);
      return true;
    },
  };
}

function pickStep(r: (n: number) => number, blocks: ReturnType<typeof textBlocks>, state: EditorState, model: ReturnType<typeof bindDocument>): Step | null {
  const b = blocks[r(blocks.length)];
  const a = r(b.length + 1);
  const z = a + r(b.length - a + 1);
  const at = (o: number) => b.start + o;
  const kind = r(12);
  if (kind === 7 || kind === 8) {
    const items = blocksInOrder(model.project().blocks).flatMap((block) => {
      if (block.kind !== "block" || !["listItem", "taskItem"].includes(block.name)) return [];
      const start = blocks.find((text) => text.ref === block.children[0]?.ref)?.start;
      if (start === undefined) return [];
      const resolved = state.doc.resolve(start);
      const idx = resolved.index(-2);
      return [{ block, start, middle: idx > 0 && idx < resolved.node(-2).childCount - 1 }];
    });
    const middle = kind === 8 && r(2) === 0;
    const pool = middle ? items.filter((item) => item.middle) : items;
    const target = pool[r(pool.length)];
    if (!target) return null;
    const { block: item, start: pos } = target;
    const cmd = kind === 7 ? sinkListItem : liftListItem;
    return {
      label: kind === 7 ? "indent item" : target.middle ? "outdent middle item" : "outdent item",
      intent: { type: kind === 7 ? "indentListItem" : "outdentListItem", block: item.ref },
      web: (s) => {
        const selected = EditorState.create({ doc: s.doc, selection: TextSelection.create(s.doc, pos) });
        let result: Transaction | null = null;
        cmd(schema.nodes[item.name])(selected, (tr) => {
          result = tr;
        });
        return result;
      },
    };
  }
  if (kind === 9) {
    const roots = model.project().blocks;
    const at = r(roots.length + 1);
    const before = roots[at]?.ref;
    const pos = at === roots.length ? state.doc.content.size : Array.from({ length: at }, (_, i) => state.doc.child(i).nodeSize).reduce((a, n) => a + n, 0);
    return {
      label: "insert divider",
      intent: { type: "insertBlock", blockType: "horizontalRule", before },
      web: (s) => s.tr.insert(pos, schema.nodes.horizontalRule.create()),
    };
  }
  if (kind <= 1) {
    const text = ["", "X", "😀", "yz"][r(4)];
    return {
      label: `replace ${a}-${z} "${text}"`,
      intent: { type: "replaceText", range: { from: { block: b.ref, offset: a }, to: { block: b.ref, offset: z } }, text },
      web: (s) => (text ? s.tr.insertText(text, at(a), at(z)) : a === z ? null : s.tr.delete(at(a), at(z))),
    };
  }
  if (kind === 2) {
    if (a === z) return null;
    const m = markChoices(r)[0] ?? schema.mark("bold");
    const attrs = Object.fromEntries(Object.entries(m.attrs).filter(([k, v]) => v !== m.type.spec.attrs?.[k]?.default));
    return {
      label: `toggle ${m.type.name}${JSON.stringify(attrs)} ${a}-${z}`,
      intent: { type: "toggleMark", range: { from: { block: b.ref, offset: a }, to: { block: b.ref, offset: z } }, mark: m.type.name as never, attrs },
      web: (s) => tiptapToggle(s, at(a), at(z), m),
    };
  }
  if (kind === 3)
    return {
      label: `hardBreak ${a}`,
      intent: { type: "insertHardBreak", block: b.ref, offset: a },
      web: (s) => s.tr.insert(at(a), schema.nodes.hardBreak.create()),
    };
  if (kind === 4 || kind === 10 || kind === 11) {
    const pool =
      kind === 11
        ? blocks.filter((block) => {
            const resolved = state.doc.resolve(block.start);
            return (
              resolved.depth >= 2 && ["listItem", "taskItem"].includes(resolved.node(-1).type.name) && resolved.index(-1) + 1 < resolved.node(-1).childCount
            );
          })
        : kind === 10
          ? blocks.filter((block) => block.length > 0)
          : [b];
    const target = pool[r(pool.length)];
    if (!target) return null;
    const offset = kind === 10 ? 0 : kind === 11 ? r(target.length + 1) : a;
    const parent = state.doc.resolve(target.start);
    const holder = parent.depth > 1 ? parent.node(-1).type.name : undefined;
    const place = kind === 10 ? `split ${target.name} at zero` : kind === 11 ? "split with trailing blocks" : `split ${offset}`;
    return {
      label: !target.length && isHolder(holder) ? `Enter on an empty line of a ${holder}` : place,
      intent: { type: "splitBlock", block: target.ref, offset },
      web: (s) => enter(s, target.start + offset),
    };
  }
  if (kind === 5) {
    const i = blocks.indexOf(b);
    const next = blocks[i + 1];
    if (!next) return null;
    return {
      label: `join`,
      intent: { type: "joinBlocks", block: b.ref, next: next.ref },
      web: (s) => {
        const pos = b.start + b.length + 1; // after b's closing token
        const $pos = s.doc.resolve(pos);
        if ($pos.nodeAfter?.isTextblock !== true || $pos.nodeBefore?.isTextblock !== true) return null;
        if (b.length === 0) {
          const selected = EditorState.create({ doc: s.doc, selection: TextSelection.create(s.doc, b.start) });
          let joined: Transaction | null = null;
          joinForward(selected, (tr) => {
            joined = tr;
          });
          return joined;
        }
        return s.tr.join(pos);
      },
    };
  }
  const target = b.name === "paragraph" ? "heading" : "paragraph";
  const level = 1 + r(3);
  return {
    label: `setBlockType ${target}`,
    intent: { type: "setBlockType", block: b.ref, blockType: target, ...(target === "heading" ? { level: level as 1 } : {}) },
    web: (s) => {
      const $pos = s.doc.resolve(b.start);
      const attrs = { ...$pos.parent.attrs, ...(target === "heading" ? { level } : {}) };
      return s.tr.setBlockType(b.start, b.start, schema.nodes[target], attrs);
    },
  };
}

const seeds = [...new Set([...Array.from({ length: SEEDS }, (_, i) => i + 1), ...edgeSeeds])];
test.each((["blockquote", "callout"] as const).flatMap((holder) => seeds.map((seed) => [seed, holder] as const)))(
  "differential parity with the y-tiptap web binding (seed %i, %s)",
  (seed, holder) => {
    const r = rng(seed * 7919);
    const quoteRng = rng(seed * 149);
    const base = serialized(randomDoc(r, holder), 1);
    const native = clone(base, 2);
    let web = clone(base, 3);
    const observer = clone(base, 4);
    const model = bindDocument(native.getXmlFragment("default"));
    let view = webPeer(web);
    const watcher = webPeer(observer);
    const log: string[] = [];
    for (let step = 0; step < (edgeSeeds.has(seed) ? 60 : STEPS); step++) {
      const blocks = textBlocks(model, view.state.doc);
      if (!blocks.length) break;
      const quote = step % 8 === 0 ? pickQuoteStep(quoteRng, blocks, view.state.doc) : null;
      const ordinary = quote ? null : pickStep(r, blocks, view.state, model);
      const pick = quote ?? ordinary;
      if (!pick) continue;
      const vector = Y.encodeStateVector(native);
      const before = quote && clone(native, 90);
      const result = model.apply(pick.intent, model.project().revision);
      log.push(pick.label);
      const listMove = pick.intent.type === "indentListItem" || pick.intent.type === "outdentListItem";
      if (quote && before) {
        try {
          expect(result.ok, log.join(", ")).toBe(true);
          expect(quote.run(view), log.join(", ")).toBe(true);
          const nativeItems = deletedItemClocks(before, native);
          const webItems = deletedItemClocks(before, web);
          if (nativeItems.length !== webItems.length || nativeItems.some((id, i) => id !== webItems[i])) {
            const documents = [before, native, web].map((actor) => wire(actor.getXmlFragment("default")));
            expect(nativeItems, JSON.stringify({ log, documents })).toEqual(webItems);
          }
          quoteCounts[quote.key]++;
        } finally {
          before.destroy();
        }
      }
      if (!result.ok) {
        if (listMove && ordinary) expect(ordinary.web(view.state), log.join(", ")).toBeNull();
        continue;
      }
      if (ordinary) {
        const tr = ordinary.web(view.state);
        if (listMove || ordinary.intent.type === "insertBlock") expect(tr, log.join(", ")).not.toBeNull();
        covered.add(ordinary.intent.type);
        covered.add(ordinary.label);
        if (tr) view.dispatch(tr);
      }
      const context = [`seed ${seed}, ${holder}`, ...log].join("\n");
      expect(webDoc(native).toJSON(), context).toEqual(webDoc(web).toJSON());
      expect(normalizedWire(native.getXmlFragment("default")), context).toEqual(normalizedWire(web.getXmlFragment("default")));
      let writes = 0;
      const onUpdate = (_u: Uint8Array, origin: unknown) => {
        if (origin === ySyncPluginKey) writes++;
      };
      observer.on("update", onUpdate);
      Y.applyUpdate(observer, Y.encodeStateAsUpdate(native, vector));
      observer.off("update", onUpdate);
      expect(writes, context).toBe(0);
      expect(watcher.state.doc.toJSON(), context).toEqual(webDoc(native).toJSON());
      expect(Y.encodeStateAsUpdate(observer)).toEqual(Y.encodeStateAsUpdate(native));
      view.destroy();
      web = clone(native, 100 + step);
      view = webPeer(web);
    }
    view.destroy();
    watcher.destroy();
    model.destroy();
    for (const doc of [base, native, web, observer]) doc.destroy();
  },
);

afterAll(() => {
  process.stderr.write(`\nDIFFERENTIAL QUOTE ${JSON.stringify(quoteCounts)}\n`);
  expect(Object.values(quoteCounts).every((count) => count > 0)).toBe(true);
  expect([...covered]).toEqual(
    expect.arrayContaining([
      "indentListItem",
      "outdent middle item",
      "insertBlock",
      "split paragraph at zero",
      "split heading at zero",
      "split with trailing blocks",
      "Enter on an empty line of a blockquote",
      "Enter on an empty line of a callout",
    ]),
  );
});
