// a concurrent peer edits every original text run and atom while
// the native model (or the web) splits or joins. Lists which peer edits survive the merge, in both orders.
import { expect, test, vi } from "vitest";
import { apply, bindDocument, clone, enter, schema, serialized, webPeer } from "../documentModelHarness";

import { contexts, frag, para, peerEdit, survivingMarkers } from "./fixtures";

vi.hoisted(() => vi.stubGlobal("document", { querySelector: () => null, documentElement: { style: {} } }));

function run(blocks: string[], ctx: keyof typeof contexts, act: "split" | "join", offset: number, actor: "native" | "web") {
  const [lead, tail] = contexts[ctx];
  const base = serialized(schema.node("doc", null, [...lead, ...blocks, ...tail].map(para)), 19);
  const editor = clone(base, 20);
  const peer = clone(base, 30);
  const markers = peerEdit(peer);
  const i = lead.length;
  if (actor === "native") {
    const model = bindDocument(frag(editor));
    const b = model.project().blocks;
    const r =
      act === "split"
        ? apply(model, { type: "splitBlock", block: b[i].ref, offset })
        : apply(model, { type: "joinBlocks", block: b[i].ref, next: b[i + 1].ref });
    expect(r).toMatchObject({ ok: true });
    model.destroy();
  } else {
    const view = webPeer(editor);
    let start = 0;
    for (let k = 0; k < i; k++) start += view.state.doc.child(k).nodeSize;
    if (act === "split") view.dispatch(enter(view.state, start + 1 + offset)!);
    else view.dispatch(view.state.tr.join(start + view.state.doc.child(i).nodeSize));
    view.destroy();
  }
  try {
    return { markers, kept: survivingMarkers(base, editor, peer, markers) };
  } finally {
    for (const doc of [base, editor, peer]) doc.destroy();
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
  ["aAbBc", 3],
  ["aAbBc", 4],
  ["abHcd", 2],
  ["abHcd", 3],
  ["abAcd", 2],
  ["abAcd", 3],
  ["abcA", 1],
  ["Aabc", 2],
  ["aAb", 2],
  ["aAb", 1],
  ["aHbHc", 1],
  ["aHbHc", 2],
  ["aHbHc", 3],
  ["aHbHc", 4],
  ["aHb", 2],
  ["abH", 2],
  ["Hab", 1],
  ["aHbAc", 2],
  ["aAbHc", 2],
  ["aAbcBd", 3],
  ["aAbcBd", 2],
  ["aAbBcAd", 2],
  ["aAbBcAd", 4],
  ["abAcdBe", 4],
  ["abAcdBe", 3],
  ["AbBc", 1],
  ["aAAbBc", 3],
  ["abcAdBe", 1],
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
  ["abH", "cd"],
  ["ab", "Hcd"],
  ["aHb", "cHd"],
  ["aAb", "cBd"],
  ["aA", "Bb"],
  ["aH", "Hb"],
  ["H", "ab"],
  ["ab", "Hc"],
  ["aHb", "c"],
  ["a", "bHc"],
];

for (const ctx of Object.keys(contexts) as (keyof typeof contexts)[]) {
  for (const [spec, offset] of splits)
    test(`concurrent split ${spec}@${offset} ${ctx}`, () => {
      const n = run([spec], ctx, "split", offset, "native");
      const w = run([spec], ctx, "split", offset, "web");
      expect(
        w.kept.filter((m) => !n.kept.includes(m)),
        `peer edits kept by web but lost by native; native kept ${n.kept}, web kept ${w.kept}, all ${n.markers}`,
      ).toEqual([]);
    });
  for (const [a, b] of joins)
    test(`concurrent join ${a}+${b} ${ctx}`, () => {
      const n = run([a, b], ctx, "join", 0, "native");
      const w = run([a, b], ctx, "join", 0, "web");
      expect(
        w.kept.filter((m) => !n.kept.includes(m)),
        `peer edits kept by web but lost by native; native kept ${n.kept}, web kept ${w.kept}, all ${n.markers}`,
      ).toEqual([]);
    });
}
