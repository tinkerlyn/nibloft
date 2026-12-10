import { expect, test, vi } from "vitest";
import { apply, bindDocument, clone, schema, serialized, webPeer } from "../documentModelHarness";
import { canon, flatText, frag, inline, insideSurrogate, nativeTextblocks, normalizedWire, originalNodes, removedNodes, rng, textblockStart } from "./gen";
vi.hoisted(() => vi.stubGlobal("document", { querySelector: () => null, documentElement: { style: {} } }));
test("typing at every offset", () => {
  const failures: string[] = [];
  let typed = 0;
  for (let seed = 1; seed <= Number(process.env.TSEEDS ?? 45); seed++) {
    const r = rng(seed * 31337 + 5);
    const { nodes, label } = inline(r);
    const target = schema.node("paragraph", null, nodes);
    const docNode = schema.node("doc", null, [schema.node("paragraph", null, [schema.text("x")]), target]);
    const text = flatText(target);
    const base = serialized(docNode, 19);
    const original = originalNodes(base);
    for (let offset = 0; offset <= text.length; offset++) {
      if (insideSurrogate(text, offset)) continue;
      const n = clone(base, 20);
      const w = clone(base, 21);
      const model = bindDocument(frag(n));
      const view = webPeer(w);
      try {
        const ref = nativeTextblocks(model.project().blocks)[1].ref;
        const result = apply(model, { type: "replaceText", range: { from: { block: ref, offset }, to: { block: ref, offset } }, text: "Q" });
        typed++;
        if (!result.ok) {
          failures.push(`seed ${seed} ${label} @${offset}: refused ${JSON.stringify(result)}`);
          continue;
        }
        const start = textblockStart(view.state.doc, 1);
        view.dispatch(view.state.tr.insertText("Q", start + offset));
        if (canon(normalizedWire(frag(n))) !== canon(normalizedWire(frag(w)))) failures.push(`seed ${seed} ${label} @${offset}: wire differs`);
        const rn = removedNodes(original, n);
        const rw = removedNodes(original, w);
        if (rn.some((x) => !rw.includes(x))) failures.push(`seed ${seed} ${label} @${offset}: native removes ${rn} web ${rw}`);
      } finally {
        model.destroy();
        view.destroy();
        n.destroy();
        w.destroy();
      }
    }
    base.destroy();
  }
  process.stderr.write(`\nTYPING typed ${typed} failures ${failures.length}\n${failures.slice(0, 10).join("\n")}\n`);
  expect(failures.slice(0, 10)).toEqual([]);
}, 3_600_000);
