// split/join identity parity around inline atoms.
import { describe, expect, test, vi } from "vitest";
import { originalNodes, removedNodes } from "../../../mobile/test/runtime/documentStructureFixtures";
import { apply, bindDocument, clone, enter, normalizedWire, schema, serialized, webPeer } from "../documentModelHarness";

import { contexts, frag, para } from "./fixtures";

vi.hoisted(() => vi.stubGlobal("document", { querySelector: () => null, documentElement: { style: {} } }));

type Outcome = { wireEqual: boolean; nativeOnly: string[]; webOnly: string[] };
function run(blocks: string[], ctx: keyof typeof contexts, act: "split" | "join", offset = 0): Outcome {
  const [lead, tail] = contexts[ctx];
  const all = [...lead, ...blocks, ...tail].map(para);
  const base = serialized(schema.node("doc", null, all), 19);
  const original = originalNodes(base);
  const native = clone(base, 20);
  const web = clone(base, 21);
  const model = bindDocument(frag(native));
  const view = webPeer(web);
  try {
    const projected = model.project().blocks;
    const i = lead.length;
    let start = 0;
    for (let k = 0; k < i; k++) start += view.state.doc.child(k).nodeSize;
    if (act === "split") {
      expect(apply(model, { type: "splitBlock", block: projected[i].ref, offset })).toMatchObject({ ok: true });
      view.dispatch(enter(view.state, start + 1 + offset)!);
    } else {
      expect(apply(model, { type: "joinBlocks", block: projected[i].ref, next: projected[i + 1].ref })).toMatchObject({ ok: true });
      view.dispatch(view.state.tr.join(start + view.state.doc.child(i).nodeSize));
    }
    const n = removedNodes(original, native);
    const w = removedNodes(original, web);
    return {
      wireEqual: JSON.stringify(normalizedWire(frag(native))) === JSON.stringify(normalizedWire(frag(web))),
      nativeOnly: n.filter((p) => !w.includes(p)),
      webOnly: w.filter((p) => !n.includes(p)),
    };
  } finally {
    model.destroy();
    view.destroy();
    for (const d of [base, native, web]) d.destroy();
  }
}

const splits: [string, number][] = [
  ["abA", 2],
  ["Acd", 1],
  ["abAB", 2],
  ["abAB", 3],
  ["AB", 1],
  ["aAbBc", 1],
  ["aAbBc", 2],
  ["aAbcBd", 2],
  ["aAbBcAd", 2],
  ["abAcdBe", 3],
  ["aAbBc", 3],
  ["aAbBc", 4],
  ["abHcd", 2],
  ["abHcd", 3],
  ["abH", 2],
  ["Hcd", 1],
  ["abMcdA", 3],
  ["abMcdA", 5],
  ["abcA", 1],
  ["Aabc", 2],
  ["aHbHc", 1],
  ["aHbHc", 2],
  ["aHbHc", 3],
  ["aHbHc", 4],
  ["aHb", 2],
  ["Hab", 1],
  ["aHbAc", 2],
  ["aAbHc", 2],
];
const joins: [string, string][] = [
  ["ab", "A"],
  ["A", "cd"],
  ["abA", "cd"],
  ["ab", "Acd"],
  ["A", "B"],
  ["ab", "cdA"],
  ["abA", "Bcd"],
  ["Aab", "cd"],
  ["ab", "H"],
  ["H", "cd"],
  ["abH", "cd"],
  ["ab", "Hcd"],
  ["aHb", "cHd"],
  ["aH", "Hb"],
  ["H", "ab"],
  ["ab", "Hc"],
  ["aHb", "c"],
  ["a", "bHc"],
];

for (const ctx of Object.keys(contexts) as (keyof typeof contexts)[]) {
  for (const [spec, offset] of splits)
    test(`split ${spec}@${offset} ${ctx}`, () => {
      const r = run([spec], ctx, "split", offset);
      expect(r.nativeOnly, "native destroyed nodes the web keeps").toEqual([]);
      expect(r.wireEqual, "wire differs from web").toBe(true);
    });
  for (const [a, b] of joins)
    test(`join ${a}+${b} ${ctx}`, () => {
      const r = run([a, b], ctx, "join");
      expect(r.nativeOnly, "native destroyed nodes the web keeps").toEqual([]);
      expect(r.wireEqual, "wire differs from web").toBe(true);
    });
}

describe("generated multi-atom splits retain web-kept Yjs nodes", () => {
  let seed = 937;
  const pick = (limit: number) => {
    seed = (Math.imul(seed, 1664525) + 1013904223) >>> 0;
    return (seed >>> 8) % limit;
  };
  const surroundings = Object.keys(contexts) as (keyof typeof contexts)[];
  const casesByLength: { shape: string; offset: number; context: keyof typeof contexts }[][] = Array.from({ length: 10 }, () => []);
  for (let i = 0; i < 1600; i++) {
    const length = 2 + pick(casesByLength.length);
    const shape = Array.from({ length }, () => "abcABHM"[pick(7)]).join("");
    if (!/[ABHM]/.test(shape)) continue;
    const offset = 1 + pick(length - 1);
    const context = surroundings[pick(surroundings.length)];
    casesByLength[length - 2].push({ shape, offset, context });
  }
  for (const [index, cases] of casesByLength.entries()) {
    test(`block length ${index + 2}`, () => {
      const failed: string[] = [];
      for (const { shape, offset, context } of cases) {
        const result = run([shape], context, "split", offset);
        if (!result.wireEqual || result.nativeOnly.length) failed.push(JSON.stringify({ shape, offset, context, ...result }));
      }
      expect(failed.slice(0, 20), `${failed.length} generated mismatches`).toEqual([]);
    });
  }
});
