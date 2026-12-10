import * as Y from "yjs";
import { expect, test, vi } from "vitest";
import { fresh, paragraph, ref, remember, text, xml } from "../../../mobile/test/runtime/documentFixtures";
import { apply, bindDocument, clone, counting, schema, serialized } from "../documentModelHarness";
import { canon, frag, inline, insideSurrogate, nativeTextblocks, rng, type R } from "./gen";

vi.hoisted(() => vi.stubGlobal("document", { querySelector: () => null, documentElement: { style: {} } }));

const SEEDS = Number(process.env.PSEEDS ?? 30);

type Injection = { what: string; apply: (para: Y.XmlElement, r: R) => boolean };
const textChildren = (p: Y.XmlElement) =>
  p
    .toArray()
    .map((c, i) => [c, i] as const)
    .filter(([c]) => c instanceof Y.XmlText) as [Y.XmlText, number][];
const atomChildren = (p: Y.XmlElement) =>
  p
    .toArray()
    .map((c, i) => [c, i] as const)
    .filter(([c]) => c instanceof Y.XmlElement) as [Y.XmlElement, number][];
const formatSome = (attrs: Record<string, unknown>) => (p: Y.XmlElement, r: R) => {
  const texts = textChildren(p).filter(([t]) => t.length > 0);
  if (!texts.length) return false;
  const [t] = r.pick(texts);
  const from = r.int(t.length);
  const len = 1 + r.int(t.length - from);
  t.format(from, len, attrs);
  return true;
};
const injections: Injection[] = [
  { what: "unknown mark", apply: formatSome({ futureMark: {} }) },
  { what: "unknown mark with attrs", apply: formatSome({ futureMark: { a: "1" } }) },
  { what: "known mark with foreign attr", apply: formatSome({ bold: { extra: "1" } }) },
  {
    what: "link with foreign attr",
    apply: formatSome({ link: { href: "h", target: "_blank", rel: "noopener noreferrer nofollow", class: null, title: null, icon: null, extra: 1 } }),
  },
  {
    what: "unknown atom",
    apply: (p, r) => {
      p.insert(r.int(p.length + 1), [new Y.XmlElement("futureAtom")]);
      return true;
    },
  },
  {
    what: "foreign attr on known atom",
    apply: (p, r) => {
      const atoms = atomChildren(p).filter(([a]) => a.nodeName !== "hardBreak");
      if (!atoms.length) return false;
      r.pick(atoms)[0].setAttribute("extra", "x");
      return true;
    },
  },
  {
    what: "invalid attr value on known atom",
    apply: (p, r) => {
      const atoms = atomChildren(p).filter(([a]) => a.nodeName === "dateMention");
      if (!atoms.length) return false;
      r.pick(atoms)[0].setAttribute("reminder", "soon");
      return true;
    },
  },
  {
    what: "embed in text",
    apply: (p, r) => {
      const texts = textChildren(p);
      if (!texts.length) return false;
      const [t] = r.pick(texts);
      t.insertEmbed(r.int(t.length + 1), { image: "x" });
      return true;
    },
  },
  {
    what: "attribute on XmlText",
    apply: (p, r) => {
      const texts = textChildren(p);
      if (!texts.length) return false;
      r.pick(texts)[0].setAttribute("future", "1");
      return true;
    },
  },
  {
    what: "unknown paragraph attr",
    apply: (p) => {
      p.setAttribute("futureAttr", "1");
      return true;
    },
  },
  {
    what: "empty text with unknown mark",
    apply: (p, r) => {
      const t = new Y.XmlText();
      p.insert(r.int(p.length + 1), [t]);
      t.insert(0, "q", { futureMark: {} });
      t.delete(0, 1);
      return true;
    },
  },
];

/** A snapshot of every protected thing in the paragraph that must survive: deltas of protected texts, attrs of opaque atoms. */
function protectedState(p: Y.XmlElement) {
  return p
    .toArray()
    .map((c) => {
      if (c instanceof Y.XmlText) {
        const delta = c.toDelta() as { insert: unknown; attributes?: Record<string, unknown> }[];
        const known = new Set(Object.keys(schema.marks));
        const odd =
          Object.keys(c.getAttributes()).length > 0 ||
          delta.some((d) => typeof d.insert !== "string" || Object.entries(d.attributes ?? {}).some(([k, v]) => !known.has(k) || canon(v).includes("extra")));
        let hasUnknownFormat = false;
        for (let item = c._start; item; item = item.right)
          if (!item.deleted && item.content instanceof Y.ContentFormat && !known.has(item.content.key)) hasUnknownFormat = true;
        return odd || hasUnknownFormat ? { id: c._item!.id, delta: canon(delta), attrs: canon(c.getAttributes()) } : null;
      }
      if (c instanceof Y.XmlElement) {
        const attrs = c.getAttributes();
        const odd = !Object.hasOwn(schema.nodes, c.nodeName) || "extra" in attrs || ("reminder" in attrs && typeof attrs.reminder !== "number");
        return odd ? { id: c._item!.id, name: c.nodeName, attrs: canon(attrs) } : null;
      }
      return null;
    })
    .filter(Boolean);
}

function stillThere(doc: Y.Doc, before: ReturnType<typeof protectedState>) {
  const problems: string[] = [];
  for (const entry of before as { id: Y.ID; delta?: string; attrs: string; name?: string }[]) {
    const item = Y.getItem(doc.store, entry.id);
    if (item.deleted) {
      problems.push(`deleted ${entry.name ?? "text"} ${entry.delta ?? entry.attrs}`);
      continue;
    }
    const type = item.content instanceof Y.ContentType ? item.content.type : undefined;
    if (type instanceof Y.XmlText) {
      const delta = canon(type.toDelta());
      if (delta !== entry.delta) problems.push(`text changed ${entry.delta} -> ${delta}`);
    } else if (type instanceof Y.XmlElement) {
      if (canon(type.getAttributes()) !== entry.attrs) problems.push(`atom attrs changed ${entry.attrs} -> ${canon(type.getAttributes())}`);
    } else problems.push("protected shared type changed");
  }
  return problems;
}

const seedsPerCase = 10;
const seedRanges = Array.from({ length: Math.ceil(SEEDS / seedsPerCase) }, (_, index) => ({
  first: index * seedsPerCase + 1,
  last: Math.min((index + 1) * seedsPerCase, SEEDS),
}));
test.each(seedRanges)("split/join/backspace refuse and replaceText preserves protected items (seeds $first–$last)", ({ first, last }) => {
  const failures: string[] = [];
  const stats = { splitTried: 0, splitOk: 0, joinTried: 0, joinOk: 0, replaceTried: 0, replaceOk: 0, replaceRefused: 0 };
  for (let seed = first; seed <= last; seed++) {
    const r = rng(seed * 104729 + 7);
    const { nodes, label } = inline(r);
    const docNode = schema.node("doc", null, [
      schema.node("paragraph", null, [schema.text("pre"), schema.node("mathInline", { latex: "z" })]),
      schema.node("paragraph", null, nodes),
      schema.node("paragraph", null, [schema.node("pageLink", { pageId: "n", title: "N" }), schema.text("post")]),
    ]);
    const base = serialized(docNode, 19);
    const injected: string[] = [];
    base.transact(() => {
      const count = 1 + r.int(2);
      for (let k = 0; k < count; k++) {
        const inj = r.pick(injections);
        if (inj.apply(frag(base).get(1) as Y.XmlElement, r)) injected.push(inj.what);
      }
    });
    if (!injected.length) continue;
    const tag = `seed ${seed} ${label} + ${injected.join(", ")}`;
    const probe = clone(base, 50);
    const probeModel = bindDocument(frag(probe));
    const blocks = nativeTextblocks(probeModel.project().blocks);
    const view = probeModel.project().blocks[1];
    probeModel.destroy();
    probe.destroy();
    const length = view.kind === "text-block" ? view.length : 0;
    const flat = view.kind === "text-block" ? view.inline.map((x) => (x.kind === "text" ? x.text : x.from === x.to ? "" : "￼")).join("") : "";
    const before = protectedState(frag(base).get(1) as Y.XmlElement);

    const attempt = (label2: string, act: (model: ReturnType<typeof bindDocument>, refs: string[]) => ReturnType<typeof apply>, mustRefuse: boolean) => {
      const doc = clone(base, 20);
      const counts = counting(doc);
      const model = bindDocument(frag(doc));
      const refs = model.project().blocks.map((b) => b.ref);
      try {
        const result = act(model, refs);
        if (!result.ok) {
          if (counts.updates || counts.transactions) failures.push(`${tag}: ${label2} refused (${result.reason}) but wrote ${counts.updates} updates`);
          return "refused";
        }
        if (mustRefuse && before.length) failures.push(`${tag}: ${label2} accepted with protected ${canon(before)}`);
        const problems = stillThere(doc, before);
        if (problems.length) failures.push(`${tag}: ${label2}: ${problems.join("; ")}`);
        return "ok";
      } finally {
        model.destroy();
        doc.destroy();
      }
    };
    if (view.kind !== "text-block") {
      // An unknown paragraph attribute makes the block opaque; Enter/Backspace/typing must all refuse.
      for (const offset of [0, 1]) attempt(`split@${offset} on opaque`, (m, refs) => apply(m, { type: "splitBlock", block: refs[1], offset }), true);
      attempt("join prev", (m, refs) => apply(m, { type: "joinBlocks", block: refs[0], next: refs[1] }), true);
      attempt("join next", (m, refs) => apply(m, { type: "joinBlocks", block: refs[1], next: refs[2] }), true);
      continue;
    }
    for (let offset = 0; offset <= length; offset++) {
      if (insideSurrogate(flat, offset)) continue;
      stats.splitTried++;
      if (attempt(`split@${offset}`, (m, refs) => apply(m, { type: "splitBlock", block: refs[1], offset }), true) === "ok") stats.splitOk++;
    }
    for (const [name, act] of [
      ["join prev", (m: ReturnType<typeof bindDocument>, refs: string[]) => apply(m, { type: "joinBlocks", block: refs[0], next: refs[1] })],
      ["join next", (m: ReturnType<typeof bindDocument>, refs: string[]) => apply(m, { type: "joinBlocks", block: refs[1], next: refs[2] })],
      ["backspace", (m: ReturnType<typeof bindDocument>, refs: string[]) => apply(m, { type: "backspaceAtBlockStart", block: refs[1] })],
      ["backspace next", (m: ReturnType<typeof bindDocument>, refs: string[]) => apply(m, { type: "backspaceAtBlockStart", block: refs[2] })],
    ] as const) {
      stats.joinTried++;
      if (attempt(name, act, true) === "ok") stats.joinOk++;
    }
    for (let from = 0; from <= length; from++) {
      if (insideSurrogate(flat, from)) continue;
      for (let to = from; to <= Math.min(length, from + 3); to++) {
        if (insideSurrogate(flat, to)) continue;
        for (const text of from === to ? ["Q"] : ["", "Q"]) {
          stats.replaceTried++;
          const outcome = attempt(
            `replace [${from},${to}) with ${JSON.stringify(text)}`,
            (m, refs) => apply(m, { type: "replaceText", range: { from: { block: refs[1], offset: from }, to: { block: refs[1], offset: to } }, text }),
            false,
          );
          if (outcome === "ok") stats.replaceOk++;
          else stats.replaceRefused++;
        }
      }
    }
    void blocks;
  }
  process.stderr.write(`\nPROTECTION ${JSON.stringify(stats)} failures ${failures.length}\n${failures.slice(0, 30).join("\n")}\n`);
  expect(failures.slice(0, 10)).toEqual([]);
});

test(`protected content before, inside, and after blockquotes (${SEEDS} seeds)`, () => {
  const failures: string[] = [];
  const stats = {
    before: { applied: 0, refused: 0 },
    inside: { applied: 0, refused: 0 },
    after: { applied: 0, refused: 0 },
    protectedItems: 0,
  };
  for (let seed = 1; seed <= SEEDS; seed++) {
    const r = rng(seed * 104729 + 149);
    for (const location of ["before", "inside", "after"] as const) {
      const base = fresh(19);
      try {
        const target = paragraph(`quote ${r.int(1000)}`);
        const payload = r.pick(["block", "attribute", "mark", "inline node"] as const);
        const protectedBlock = payload === "block" ? xml("futureBlock", paragraph(`payload ${seed}`)) : paragraph(`payload ${seed}`);
        const quote = location === "inside" ? xml("blockquote", target, protectedBlock) : xml("blockquote", target);
        const siblings = location === "before" ? [protectedBlock, quote] : location === "after" ? [quote, protectedBlock] : [quote];
        const container = r.pick(["root", "list item", "outer quote"] as const);
        const hasTail = r.chance(0.5);
        if (hasTail) siblings.push(paragraph("tail"));
        const blocks =
          container === "root"
            ? siblings
            : container === "list item"
              ? [xml("bulletList", xml("listItem", paragraph("head"), ...siblings))]
              : [xml("blockquote", ...siblings)];
        frag(base).insert(0, blocks);

        if (payload === "attribute") protectedBlock.setAttribute("futureAttribute", `wire ${seed}`);
        else if (payload === "inline node") protectedBlock.insert(r.int(protectedBlock.length + 1), [xml("futureInline")]);
        else if (payload === "mark") {
          const run = text(protectedBlock);
          const offset = r.int(run.length);
          run.format(offset, 1 + r.int(run.length - offset), { futureMark: { seed } });
        }
        const verify = remember(protectedBlock);
        for (const type of ["deleteBlock", "backspaceAtBlockStart"] as const) {
          const doc = clone(base, 20);
          const model = bindDocument(frag(doc));
          const context = `seed ${seed}, ${container}, ${payload} ${location}, ${type}, tail=${hasTail}`;
          try {
            const block = type === "deleteBlock" ? quote : location === "after" ? protectedBlock : target;
            const before = Y.encodeStateAsUpdate(doc);
            const counts = counting(doc);
            const result = apply(model, { type, block: ref(block) });
            const shouldApply = type === "deleteBlock" && location !== "inside";
            if (shouldApply) expect(result.ok, context).toBe(true);
            else {
              expect(result, context).toEqual({ ok: false, reason: "protected-content" });
              expect(counts, context).toEqual({ updates: 0, transactions: 0 });
              expect(Y.encodeStateAsUpdate(doc), context).toEqual(before);
            }
            stats[location][result.ok ? "applied" : "refused"]++;
            stats.protectedItems += verify(doc);
          } catch (error) {
            failures.push(`${context}: ${error}`);
          } finally {
            model.destroy();
            doc.destroy();
          }
        }
      } finally {
        base.destroy();
      }
    }
  }
  process.stderr.write(`\nBLOCKQUOTE PROTECTION ${JSON.stringify(stats)} failures ${failures.length}\n`);
  expect(failures.slice(0, 10)).toEqual([]);
}, 3_600_000);
