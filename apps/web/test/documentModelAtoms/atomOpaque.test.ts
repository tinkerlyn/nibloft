// opaque inline atoms and unknown marks next to atoms must survive
// every intent at every offset; refusals must write no bytes.
import * as Y from "yjs";
import { expect, test } from "vitest";
import { remember } from "../../../mobile/test/runtime/documentFixtures";
import { bindDocument, type EditIntent } from "../../../../packages/document-model/src/index";

const frag = (doc: Y.Doc) => doc.getXmlFragment("default");
const textRun = (s: string, fmt?: [number, number, Record<string, unknown>]) => {
  const t = new Y.XmlText();
  t.insert(0, s);
  if (fmt) t.format(fmt[0], fmt[1], fmt[2]);
  return t;
};
const el = (name: string, attrs: Record<string, unknown> = {}, ...children: (Y.XmlElement | Y.XmlText)[]) => {
  const e = new Y.XmlElement(name);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v as string);
  if (children.length) e.insert(0, children);
  return e;
};
const page = (extra: Record<string, unknown> = {}) => el("pageLink", { pageId: "p", title: "T", ...extra });

type Build = () => { nodes: (Y.XmlElement | Y.XmlText)[]; protect: (Y.XmlElement | Y.XmlText)[] };
const shapes: Record<string, Build> = {
  unknownAtom: () => {
    const a = el("futureInline", { payload: "keep" });
    return { nodes: [textRun("ab"), a, textRun("cd")], protect: [a] };
  },
  foreignAttrAtom: () => {
    const a = page({ futureAttribute: "keep" });
    return { nodes: [textRun("ab"), a, textRun("cd")], protect: [a] };
  },
  invalidAttrAtom: () => {
    const a = el("pageLink", { pageId: "p" });
    a.setAttribute("title", 42 as never);
    return { nodes: [textRun("ab"), a, textRun("cd")], protect: [a] };
  },
  childAtom: () => {
    const a = page({});
    a.insert(0, [textRun("child")]);
    return { nodes: [textRun("ab"), a, textRun("cd")], protect: [a] };
  },
  marksAttrAtom: () => {
    const a = page({ marks: '[{"type":"bold"}]' });
    return { nodes: [textRun("ab"), a, textRun("cd")], protect: [a] };
  },
  opaqueAtStart: () => {
    const a = el("futureInline");
    return { nodes: [a, page(), textRun("cd")], protect: [a] };
  },
  opaqueAtEnd: () => {
    const a = el("futureInline");
    return { nodes: [textRun("ab"), page(), a], protect: [a] };
  },
  opaqueOnly: () => {
    const a = el("futureInline");
    return { nodes: [a], protect: [a] };
  },
  twoOpaque: () => {
    const a = el("futureInline");
    const b = page({ x: "1" });
    return { nodes: [a, b], protect: [a, b] };
  },
  wholeMarkBeforeAtom: () => {
    const m = textRun("mk", [0, 2, { futureMark: { v: 1 } }]);
    return { nodes: [m, page(), textRun("cd")], protect: [m] };
  },
  wholeMarkAfterAtom: () => {
    const m = textRun("mk", [0, 2, { futureMark: { v: 1 } }]);
    return { nodes: [textRun("ab"), page(), m], protect: [m] };
  },
  partialMarkBesideAtom: () => {
    const m = textRun("abcd", [1, 2, { futureMark: { v: 1 } }]);
    return { nodes: [m, page(), textRun("ef")], protect: [m] };
  },
  markBetweenAtoms: () => {
    const m = textRun("mk", [0, 2, { futureMark: { v: 1 } }]);
    return { nodes: [page(), m, page()], protect: [m] };
  },
};

function intents(block: string, next: string, prev: string, len: number): EditIntent[] {
  const out: EditIntent[] = [];
  const r = (from: number, to: number) => ({ from: { block, offset: from }, to: { block, offset: to } });
  for (let f = 0; f <= len; f++) {
    for (let t = f; t <= len; t++) {
      for (const text of ["", "!"]) if (f !== t || text) out.push({ type: "replaceText", range: r(f, t), text });
      if (f !== t) out.push({ type: "toggleMark", range: r(f, t), mark: "bold" });
    }
    out.push({ type: "splitBlock", block, offset: f });
    out.push({ type: "insertHardBreak", block, offset: f });
  }
  out.push(
    { type: "joinBlocks", block, next },
    { type: "joinBlocks", block: prev, next: block },
    { type: "backspaceAtBlockStart", block },
    { type: "backspaceAtBlockStart", block: next },
  );
  out.push(
    { type: "setBlockType", block, blockType: "heading", level: 2 },
    { type: "convertToList", block, listType: "bulletList" },
    { type: "wrapInQuote", block },
    { type: "liftFromQuote", block },
    { type: "deleteBlock", block },
  );
  out.push({ type: "setBlockAttribute", block, key: "textAlign", value: "center" });
  out.push({ type: "indentListItem", block }, { type: "outdentListItem", block });
  // Cross-block range starting in the previous block and ending inside this one.
  out.push({ type: "replaceText", range: { from: { block: prev, offset: 1 }, to: { block, offset: 1 } }, text: "" });
  return out;
}

for (const [name, build] of Object.entries(shapes)) {
  test(`${name}: protected inline content survives every intent, refusals write nothing`, () => {
    const probe = new Y.Doc();
    const { nodes } = build();
    probe.getXmlFragment("default").insert(0, [el("paragraph", {}, textRun("prev")), el("paragraph", {}, ...nodes), el("paragraph", {}, textRun("next"))]);
    const m0 = bindDocument(frag(probe));
    const [p0, b0, n0] = m0.project().blocks;
    const len = b0.kind === "text-block" ? b0.length : 0;
    const all = intents(b0.ref, n0.ref, p0.ref, len).map((i) => JSON.stringify(i));
    m0.destroy();
    probe.destroy();
    const refs = [p0.ref, b0.ref, n0.ref];
    const problems: string[] = [];
    for (const json of all) {
      const doc = new Y.Doc();
      doc.clientID = 5;
      const built = build();
      doc
        .getXmlFragment("default")
        .insert(0, [el("paragraph", {}, textRun("prev")), el("paragraph", {}, ...built.nodes), el("paragraph", {}, textRun("next"))]);
      const model = bindDocument(frag(doc));
      const blocks = model.project().blocks;
      // Re-map refs: same structure, different doc.
      const map = Object.fromEntries(refs.map((r, i) => [r, blocks[i].ref]));
      const intent = JSON.parse(json.replace(/"(block|next)":"([^"]+)"/g, (_, k, v) => `"${k}":"${map[v] ?? v}"`)) as EditIntent;
      const before = Y.encodeStateAsUpdate(doc);
      const protectedItems = built.protect.map(remember);
      let tx = 0;
      doc.on("afterTransaction", () => tx++);
      const r = model.apply(intent, model.project().revision);
      if (!r.ok) {
        if (tx || Buffer.compare(Buffer.from(before), Buffer.from(Y.encodeStateAsUpdate(doc))) !== 0) problems.push(`refusal wrote: ${json}`);
      }
      for (const verify of protectedItems) {
        try {
          verify(doc);
        } catch (error) {
          problems.push(`${json}: ${String(error)}`);
        }
      }
      model.destroy();
      doc.destroy();
    }
    expect(problems).toEqual([]);
  });
}
