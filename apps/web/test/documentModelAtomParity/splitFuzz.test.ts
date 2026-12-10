import { writeFileSync } from "node:fs";
import { expect, test, vi } from "vitest";
import { apply, bindDocument, clone, enter, schema, serialized, webPeer } from "../documentModelHarness";
import {
  blockKinds,
  canon,
  contexts,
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
} from "./gen";

vi.hoisted(() => vi.stubGlobal("document", { querySelector: () => null, documentElement: { style: {} } }));

const SEEDS = Number(process.env.SEEDS ?? 40);
const START = Number(process.env.START ?? 20_000);
const OUT = process.env.OUT;

export type Failure = { seed: number; shape: string; block: string; context: string; offset: number; kind: string; detail: unknown };

export function runSplitCase(seed: number) {
  const r = rng(seed * 7919 + 13);
  const { nodes, label } = inline(r);
  let kind = r.pick(blockKinds);
  const context = r.pick(contexts);
  let target = kind.make(nodes);
  let docNode;
  try {
    docNode = schema.node("doc", null, context.build(target));
    docNode.check();
  } catch {
    kind = r.chance(0.5) ? blockKinds[0] : blockKinds[2];
    target = kind.make(nodes);
    docNode = schema.node("doc", null, context.build(target));
    docNode.check();
  }
  const text = flatText(target);
  const failures: Failure[] = [];
  let ran = 0;
  let refused = 0;
  for (let offset = 0; offset <= text.length; offset++) {
    if (insideSurrogate(text, offset)) continue;
    const base = serialized(docNode, 19);
    const original = originalNodes(base);
    const native = clone(base, 20);
    const web = clone(base, 21);
    const model = bindDocument(frag(native));
    const view = webPeer(web);
    const fail = (k: string, detail: unknown) => failures.push({ seed, shape: label, block: kind.name, context: context.name, offset, kind: k, detail });
    try {
      const tb = nativeTextblocks(model.project().blocks)[context.targetIndex];
      const result = apply(model, { type: "splitBlock", block: tb.ref, offset });
      const tr = enter(view.state, textblockStart(view.state.doc, context.targetIndex) + offset);
      if (!result.ok) {
        refused++;
        if (tr) fail("native-refused", result);
        continue;
      }
      if (!tr) {
        fail("web-declined", null);
        continue;
      }
      view.dispatch(tr);
      ran++;
      const nw = normalizedWire(frag(native));
      const ww = normalizedWire(frag(web));
      if (canon(nw) !== canon(ww)) fail("wire", { native: nw, web: ww });
      const n = removedNodes(original, native);
      const w = removedNodes(original, web);
      const nativeOnly = n.filter((x) => !w.includes(x));
      if (nativeOnly.length) fail("identity", { nativeOnly, nativeRemoved: n, webRemoved: w });
      // Concurrency: a batch of edits on every run/atom plus three single random edits.
      const variants: { markers: string[]; what: string; peer: ReturnType<typeof clone> }[] = [];
      {
        const peer = clone(base, 30);
        variants.push({ markers: peerEditAll(peer, context.targetIndex, r), what: "all", peer });
      }
      for (let k = 0; k < 3; k++) {
        const peer = clone(base, 30);
        const e = peerEditOne(peer, context.targetIndex, r, k);
        if (e) variants.push({ markers: [e.marker], what: e.what, peer });
        else peer.destroy();
      }
      for (const v of variants) {
        const sn = surviving(base, native, v.peer, v.markers);
        const sw = surviving(base, web, v.peer, v.markers);
        for (const order of ["forward", "reverse"] as const) {
          const lost = sw[order].filter((m) => !sn[order].includes(m));
          if (lost.length) fail("concurrent", { order, edit: v.what, lost, native: sn[order], web: sw[order] });
        }
        v.peer.destroy();
      }
    } finally {
      view.destroy();
      model.destroy();
      for (const d of [base, native, web]) d.destroy();
    }
  }
  return { failures, ran, refused };
}

test(`split fuzz seeds ${START}..${START + SEEDS - 1}`, () => {
  const failures: Failure[] = [];
  let ran = 0;
  let refused = 0;
  for (let seed = START; seed < START + SEEDS; seed++) {
    const out = runSplitCase(seed);
    failures.push(...out.failures);
    ran += out.ran;
    refused += out.refused;
  }
  const byKind: Record<string, number> = {};
  for (const f of failures) byKind[f.kind] = (byKind[f.kind] ?? 0) + 1;
  const summary = { seeds: SEEDS, start: START, splitsCompared: ran, nativeRefused: refused, failures: failures.length, byKind };
  console.log(JSON.stringify(summary));
  if (OUT) writeFileSync(OUT, JSON.stringify({ summary, failures }, null, 1));
  expect(failures.slice(0, 5)).toEqual([]);
}, 3_600_000);
