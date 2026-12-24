import type { Node as PMNode } from "@tiptap/pm/model";
import { writeFileSync } from "node:fs";
import { expect, test, vi } from "vitest";
import {
  apply,
  bindDocument,
  clone,
  deleteFromHandle,
  deleteKey,
  listBackspace,
  schema,
  serialized,
  trailingNodePlugins,
  webPeer,
  type FakeView,
} from "../documentModelHarness";
import type { EditIntent } from "../../../../packages/document-model/src/index";
import {
  canon,
  deletedItemClocks,
  flatText,
  frag,
  inline,
  insideSurrogate,
  nativeTextblocks,
  normalizedWire,
  originalNodes,
  peerEditAll,
  peerEditOne,
  removedNodes,
  rng,
  surviving,
  textblockStart,
  type R,
} from "./gen";
import { ambiguousDelete, removedIds, requestedIds, unexplained, type TextRequest } from "./ambiguousDelete";

vi.hoisted(() => {
  vi.stubGlobal("document", { querySelector: () => null, documentElement: { style: {} } });
  vi.stubGlobal("requestAnimationFrame", () => 0);
});

const SEEDS = Number(process.env.JSEEDS ?? 60);
const START = Number(process.env.JSTART ?? 1);
const OUT = process.env.OUT;
type Failure = { seed: number; op: string; shape: string; kind: string; detail: unknown };
/** A peer's mark that only the web keeps, on a character the request names (see ambiguousDelete.ts). */
type Known = { seed: number; op: string; order: string; edit: string };

function compare(
  failures: Failure[],
  meta: Omit<Failure, "kind" | "detail">,
  docNode: PMNode,
  touched: number[],
  native: (model: ReturnType<typeof bindDocument>) => EditIntent,
  web: (view: FakeView) => boolean,
  r: R,
  exactItems = false,
  trailingParagraph = false,
  request?: TextRequest,
  known: Known[] = [],
) {
  const base = serialized(docNode, 19);
  const original = originalNodes(base);
  const n = clone(base, 20);
  const w = clone(base, 21);
  const model = bindDocument(frag(n), undefined, { trailingParagraph });
  const view = webPeer(w, trailingParagraph ? trailingNodePlugins : []);
  const fail = (kind: string, detail: unknown) => failures.push({ ...meta, kind, detail });
  try {
    const result = apply(model, native(model));
    if (!result.ok) {
      fail("native-refused", result);
      return "refused";
    }
    if (!web(view)) {
      fail("web-declined", null);
      return "web-declined";
    }
    const nw = normalizedWire(frag(n));
    const ww = normalizedWire(frag(w));
    if (canon(nw) !== canon(ww)) fail("wire", { native: nw, web: ww });
    const rn = removedNodes(original, n);
    const rw = removedNodes(original, w);
    const nativeOnly = rn.filter((x) => !rw.includes(x));
    if (nativeOnly.length) fail("identity", { nativeOnly, nativeRemoved: rn, webRemoved: rw });
    if (exactItems) {
      const nativeClocks = deletedItemClocks(base, n);
      const webClocks = deletedItemClocks(base, w);
      if (canon(nativeClocks) !== canon(webClocks)) fail("deleted-items", { nativeClocks, webClocks });
    }
    // Without inline atoms the model deletes exactly the range the request names, whatever the web's text diff takes.
    if (request && !exactItems) {
      const named = requestedIds(base, request);
      const removed = removedIds(base, n);
      if (canon(named) !== canon(removed)) fail("range", { named, removed });
    }
    const ambiguous = request ? ambiguousDelete(base, n, w, request) : null;
    const variants: { markers: string[]; what: string; peer: ReturnType<typeof clone> }[] = [];
    {
      const peer = clone(base, 30);
      const markers = touched.flatMap((index) => peerEditAll(peer, index, r));
      variants.push({ markers, what: "all", peer });
    }
    for (let k = 0; k < 3; k++) {
      const peer = clone(base, 30);
      const e = peerEditOne(peer, r.pick(touched), r, k);
      if (e) variants.push({ markers: [e.marker], what: e.what, peer });
      else peer.destroy();
    }
    for (const v of variants) {
      const sn = surviving(base, n, v.peer, v.markers);
      const sw = surviving(base, w, v.peer, v.markers);
      for (const order of ["forward", "reverse"] as const) {
        const onlyWeb = sw[order].filter((m) => !sn[order].includes(m));
        const lost = unexplained(onlyWeb, ambiguous, v.peer);
        if (lost.length < onlyWeb.length) known.push({ seed: meta.seed, op: meta.op, order, edit: v.what });
        const extra = exactItems ? sn[order].filter((m) => !sw[order].includes(m)) : [];
        if (lost.length || extra.length) fail("concurrent", { order, edit: v.what, lost, extra, native: sn[order], web: sw[order] });
      }
      v.peer.destroy();
    }
    return "ok";
  } finally {
    model.destroy();
    view.destroy();
    for (const d of [base, n, w]) d.destroy();
  }
}

const para = (c: PMNode[]) => schema.node("paragraph", null, c);
const heading = (c: PMNode[]) => schema.node("heading", { level: 2 }, c);
const plain = (t: string) => para([schema.text(t)]);
const quote = (...nodes: PMNode[]) => schema.node("blockquote", { color: "red" }, nodes);

function quoteFuzzCases(a: PMNode, b: PMNode, context: number, extra: boolean) {
  const wrap = (nodes: PMNode[]) => {
    if (context === 0) return nodes;
    if (context === 1) return [plain("lead"), ...nodes, plain("tail")];
    if (context === 2) return [quote(...nodes)];
    return [schema.node("bulletList", null, schema.node("listItem", null, [plain("lead"), ...nodes]))];
  };
  const target = context === 1 || context === 3 ? 1 : 0;
  const quoted = extra ? quote(a, b) : quote(a);
  return [
    { op: "liftQuote", nodes: wrap([quoted]), touched: [target], target, key: "Backspace" },
    { op: "moveIntoQuote", nodes: wrap([quoted, b]), touched: [target, target + 1 + Number(extra)], target: target + 1 + Number(extra), key: "Backspace" },
    { op: "moveLastParagraphIntoQuoteOnPage", nodes: [quoted, b], touched: [0, 1 + Number(extra)], target: 1 + Number(extra), key: "Backspace" },
    { op: "deleteQuotedParagraph", nodes: wrap([quoted]), touched: [target], target, key: "handle" },
    ...(a.content.size ? [{ op: "deleteQuotedSelection", nodes: wrap([quoted]), touched: [target], target, key: "Delete" } as const] : []),
  ] as const;
}

test(`blockquote command fuzz (${SEEDS} seeds from ${START})`, () => {
  const failures: Failure[] = [];
  const stats: Record<string, number> = {};
  for (let seed = START; seed < START + SEEDS; seed++) {
    const r = rng(seed * 2654435761 + 149);
    const a = inline(r);
    const b = inline(r);
    const ctx = r.int(4);
    const extra = r.chance(0.5);
    for (const { op, nodes, touched, target, key } of quoteFuzzCases(para(a.nodes), para(b.nodes), ctx, extra)) {
      stats[op] = (stats[op] ?? 0) + 1;
      compare(
        failures,
        { seed, op, shape: `ctx${ctx} extra=${extra} ${a.label} / ${b.label}` },
        schema.node("doc", null, nodes),
        [...touched],
        (model) => {
          const block = nativeTextblocks(model.project().blocks)[target];
          if (key === "Backspace") return { type: "backspaceAtBlockStart", block: block.ref };
          if (key === "handle") return { type: "deleteBlock", block: block.ref };
          return {
            type: "replaceText",
            range: { from: { block: block.ref, offset: 0 }, to: { block: block.ref, offset: block.length } },
            text: "",
          };
        },
        (view) => {
          const start = textblockStart(view.state.doc, target);
          const node = view.state.doc.resolve(start).parent;
          if (key === "handle") {
            deleteFromHandle(view, node, start - 1);
            return true;
          }
          return deleteKey(view, key, start, key === "Delete" ? start + node.content.size : start);
        },
        r,
        true,
        op === "moveLastParagraphIntoQuoteOnPage",
      );
    }
  }
  process.stderr.write(`\nBLOCKQUOTE ${JSON.stringify({ ...stats, failures: failures.length })}\n`);
  expect(failures.slice(0, 5)).toEqual([]);
}, 3_600_000);

function fuzzJoinReplace(start: number, seeds: number) {
  const failures: Failure[] = [];
  const known: Known[] = [];
  const stats = { joins: 0, backspaces: 0, listBackspaces: 0, replaces: 0, refused: 0 };
  for (let seed = start; seed < start + seeds; seed++) {
    const r = rng(seed * 2654435761 + 99);
    const a = inline(r);
    const b = inline(r);
    const typeA = r.chance(0.2) ? heading : para;
    const typeB = r.chance(0.2) ? heading : para;
    const ctx = r.int(6);
    const wrap = (x: PMNode, y: PMNode): { blocks: PMNode[]; first: number } =>
      ctx === 0
        ? { blocks: [x, y], first: 0 }
        : ctx === 1
          ? { blocks: [plain("lead"), x, y], first: 1 }
          : ctx === 2
            ? { blocks: [x, y, plain("tail")], first: 0 }
            : ctx === 3
              ? { blocks: [plain("lead"), x, y, plain("tail")], first: 1 }
              : ctx === 4
                ? { blocks: [schema.node("blockquote", null, [x, y])], first: 0 }
                : { blocks: [schema.node("blockquote", null, [plain("q"), x, y, plain("r")])], first: 1 };
    const { blocks, first } = wrap(typeA(a.nodes), typeB(b.nodes));
    const docNode = schema.node("doc", null, blocks);
    const shape = `${typeA === heading ? "H" : "P"}(${a.label}) + ${typeB === heading ? "H" : "P"}(${b.label}) ctx${ctx}`;
    const joinWeb = (view: FakeView) => {
      const pos = textblockStart(view.state.doc, first + 1) - 1;
      view.dispatch(view.state.tr.join(pos));
      return true;
    };
    stats.joins++;
    compare(
      failures,
      { seed, op: "joinBlocks", shape },
      docNode,
      [first, first + 1],
      (m) => {
        const t = nativeTextblocks(m.project().blocks);
        return { type: "joinBlocks", block: t[first].ref, next: t[first + 1].ref };
      },
      joinWeb,
      r,
    );
    stats.backspaces++;
    compare(
      failures,
      { seed, op: "backspaceAtBlockStart", shape },
      docNode,
      [first, first + 1],
      (m) => ({ type: "backspaceAtBlockStart", block: nativeTextblocks(m.project().blocks)[first + 1].ref }),
      joinWeb,
      r,
    );
    // Backspace from a paragraph into a list whose last item ends with A.
    if (typeB === para && seed % 3 === 0) {
      stats.listBackspaces++;
      const listDoc = schema.node("doc", null, [
        schema.node("bulletList", null, [schema.node("listItem", null, [para(a.nodes)])]),
        para(b.nodes),
        plain("after"),
      ]);
      compare(
        failures,
        { seed, op: "backspaceIntoList", shape },
        listDoc,
        [0, 1],
        (m) => ({ type: "backspaceAtBlockStart", block: nativeTextblocks(m.project().blocks)[1].ref }),
        (view) => !!listBackspace(view, textblockStart(view.state.doc, 1)),
        r,
      );
    }
    // replaceText inside A, with ranges that start or end at atom boundaries.
    const target = typeA(a.nodes);
    const text = flatText(target);
    const boundaries = new Set<number>([0, text.length]);
    let hasAtom = false;
    let at = 0;
    target.forEach((child) => {
      if (!child.isText) {
        hasAtom = true;
        boundaries.add(at);
        boundaries.add(at + 1);
      }
      at += child.isText ? child.text!.length : 1;
    });
    const points = [...boundaries].filter((x) => !insideSurrogate(text, x));
    for (let k = 0; k < 4; k++) {
      let from = r.chance(0.7) ? r.pick(points) : r.int(text.length + 1);
      let to = r.chance(0.5) ? from : r.chance(0.7) ? r.pick(points) : r.int(text.length + 1);
      if (to < from) [from, to] = [to, from];
      if (insideSurrogate(text, from) || insideSurrogate(text, to)) continue;
      const insert = r.pick(from === to ? ["Q", "QR", "\u{1F60A}"] : ["", "Q", "QR"]);
      stats.replaces++;
      const outcome = compare(
        failures,
        { seed, op: `replaceText [${from},${to}) ${JSON.stringify(insert)}`, shape },
        docNode,
        [first],
        (m) => {
          const ref = nativeTextblocks(m.project().blocks)[first].ref;
          return { type: "replaceText", range: { from: { block: ref, offset: from }, to: { block: ref, offset: to } }, text: insert };
        },
        (view) => {
          const start = textblockStart(view.state.doc, first);
          view.dispatch(insert ? view.state.tr.insertText(insert, start + from, start + to) : view.state.tr.delete(start + from, start + to));
          return true;
        },
        r,
        hasAtom && from < to,
        false,
        { block: first, from, to, text: insert },
        known,
      );
      if (outcome === "refused") stats.refused++;
    }
  }
  return { failures, known, stats };
}

test('seed 61250: deleting "cß" of "cßc😀c" while a peer links it takes the selected characters, the web\'s diff their neighbour', () => {
  const { failures, known } = fuzzJoinReplace(61250, 1);
  expect(failures).toEqual([]);
  const op = 'replaceText [0,2) ""';
  const edit = "link-format child 0 [0,2)";
  expect(known).toEqual([
    { seed: 61250, op, order: "forward", edit },
    { seed: 61250, op, order: "reverse", edit },
  ]);
});

// Recorded in packages/document-model/README.md as the second known difference, not fixed and not exempted: a sweep over
// either seed fails. If this test fails, the outcome changed: update the README with it.
test.each([
  { seed: 62094, op: 'replaceText [0,7) "Q"', edit: "link-format child 0 [1,6)" },
  { seed: 910442, op: 'replaceText [6,31) "QR"', edit: "link-format child 0 [29,30)" },
])("KNOWN: seed $seed: the text that replaces what a peer links joins the link on the web and not natively", ({ seed, op, edit }) => {
  const { failures, known } = fuzzJoinReplace(seed, 1);
  expect(known).toEqual([]);
  const outcome = failures.map(({ op, kind, detail }) => {
    const { order, edit, lost, extra, native, web } = detail as Record<"order" | "edit", string> & Record<"lost" | "extra" | "native" | "web", string[]>;
    return { op, kind, order, edit, lost: lost.length, extra: extra.length, native: native.length, web: web.length };
  });
  const difference = { op, kind: "concurrent", edit, lost: 1, extra: 0, native: 0, web: 1 };
  expect(outcome).toEqual([
    { ...difference, order: "forward" },
    { ...difference, order: "reverse" },
  ]);
});

test(`join / backspace / replaceText fuzz (${SEEDS} seeds from ${START})`, () => {
  const { failures, known, stats } = fuzzJoinReplace(START, SEEDS);
  const byKind: Record<string, number> = {};
  for (const f of failures) byKind[`${f.op.split(" ")[0]}:${f.kind}`] = (byKind[`${f.op.split(" ")[0]}:${f.kind}`] ?? 0) + 1;
  process.stderr.write(`\nJOINREPLACE ${JSON.stringify({ ...stats, known: known.length, failures: failures.length, byKind })}\n`);
  if (OUT) writeFileSync(OUT, JSON.stringify({ stats, known, failures }, null, 1));
  expect(failures.slice(0, 5)).toEqual([]);
}, 3_600_000);
