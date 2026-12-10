import * as Y from "yjs";
import type { Block, DocumentProjection, ProjectionChanges } from "../src/index";
import type { Entry, Inspection, Segment } from "../src/projection";

const ids = new WeakMap<object, number>();
let nextId = 1;
export const yid = (value: unknown) => {
  if (value && typeof value === "object") {
    let id = ids.get(value);
    if (!id) ids.set(value, (id = nextId++));
    return `Y#${id}`;
  }
  return JSON.stringify(value) ?? "undefined";
};

function segmentC(s: Segment) {
  return s.kind === "text"
    ? {
        kind: s.kind,
        y: yid(s.y),
        start: s.start,
        end: s.end,
        reason: s.reason ?? null,
        pieces: s.pieces.map((p) => ({ size: p.size, marks: p.marks.map((m) => m.toJSON()), view: p.view })),
      }
    : { kind: s.kind, y: yid(s.y), node: s.node?.toJSON() ?? null, start: s.start, end: s.end, reason: s.reason ?? null };
}

function entryC(e: Entry): unknown {
  return {
    view: e.view,
    y: yid(e.y),
    parent: yid(e.parent),
    index: e.index,
    allowed: e.allowed,
    clean: e.clean ? e.clean.toJSON() : null,
    children: e.children.map(entryC),
    segments: e.segments.map(segmentC),
  };
}

export function canonInspection(ins: Inspection) {
  return JSON.stringify({
    projection: ins.projection,
    roots: ins.roots.map(entryC),
    entries: [...ins.entries].map(([k, e]) => [k, yid(e.y), e.index]),
    ordered: ins.ordered.map((e) => e.view.ref),
    parents: [...ins.parents].map(([k, e]) => [yid(k), e.view.ref]),
    texts: [...ins.texts].map(([k, v]) => [yid(k), v.entry.view.ref, v.segment.start, v.segment.end]),
  });
}

/** Internal identity consistency the edit planner relies on. */
export function identityProblems(ins: Inspection): string[] {
  const problems: string[] = [];
  const walk = (e: Entry) => {
    if (ins.entries.get(e.view.ref) !== e) problems.push(`entries map does not hold tree entry ${e.view.ref}`);
    if (e.y instanceof Y.XmlElement && ins.parents.get(e.y) !== e) problems.push(`parents map does not hold ${e.view.ref}`);
    e.children.forEach((c, i) => {
      if (c.index !== i) problems.push(`child index ${c.index} != ${i}`);
      if (c.parent !== e.y) problems.push(`child parent mismatch`);
      if (e.view.kind === "block" && e.view.children[i] !== c.view) problems.push(`view child identity ${c.view.ref}`);
    });
    for (const s of e.segments) if (s.kind === "text" && ins.texts.get(s.y)?.entry !== e) problems.push(`texts map stale entry for ${e.view.ref}`);
    e.children.forEach(walk);
  };
  ins.roots.forEach((r, i) => {
    if (r.index !== i) problems.push(`root index ${r.index} != ${i}`);
    if (ins.projection.blocks[i] !== r.view) problems.push(`root view identity ${i}`);
    walk(r);
  });
  return problems;
}

export function frozenProblems(blocks: readonly Block[]): string[] {
  const problems: string[] = [];
  const f = (o: object, what: string) => {
    if (!Object.isFrozen(o)) problems.push(`not frozen: ${what}`);
  };
  f(blocks, "blocks");
  for (const b of blocks) {
    f(b, b.ref);
    if (b.kind !== "opaque-block") f(b.attrs, `${b.ref}.attrs`);
    if (b.kind === "block") problems.push(...frozenProblems(b.children));
    if (b.kind === "text-block") {
      f(b.inline, `${b.ref}.inline`);
      for (const p of b.inline) {
        f(p, `${b.ref}.inline[]`);
        if (p.kind === "text") for (const m of p.marks) (f(m, "mark"), f(m.attrs, "mark.attrs"));
      }
    }
  }
  return problems;
}

const shallow = (b: Block) => {
  const { ...rest } = b as Record<string, unknown>;
  delete rest.children;
  return JSON.stringify(rest);
};

interface Flat {
  children: Map<string | null, string[]>;
  content: Map<string, string>;
  objects: Map<string, Block>;
  location: Map<string, { parent: string | null; index: number }>;
}
export function flat(projection: DocumentProjection): Flat {
  const out: Flat = { children: new Map([[null, []]]), content: new Map(), objects: new Map(), location: new Map() };
  const walk = (blocks: readonly Block[], parent: string | null) => {
    out.children.set(
      parent,
      blocks.map((b) => b.ref),
    );
    blocks.forEach((b, index) => {
      if (out.content.has(b.ref)) throw new Error(`duplicate ref ${b.ref}`);
      out.content.set(b.ref, shallow(b));
      out.objects.set(b.ref, b);
      out.location.set(b.ref, { parent, index });
      if (b.kind === "block") walk(b.children, b.ref);
    });
  };
  walk(projection.blocks, null);
  return out;
}

/**
 * Independently replays a change set over the previous list, as a native list
 * would: drop removed refs, place inserted and moved refs at their new
 * locations, keep the rest where they were, and refresh content only for
 * inserted and changed refs.
 */
export function applyChanges(prev: Flat, next: Flat, changes: ProjectionChanges, prevProjection: DocumentProjection, nextProjection: DocumentProjection) {
  const problems: string[] = [];
  const over: string[] = [];
  if (changes.fromRevision !== prevProjection.revision) problems.push(`fromRevision ${changes.fromRevision} != ${prevProjection.revision}`);
  if (changes.toRevision !== nextProjection.revision) problems.push(`toRevision ${changes.toRevision} != ${nextProjection.revision}`);
  const dup = (list: readonly { ref: string }[], name: string) => {
    const seen = new Set<string>();
    for (const l of list) {
      if (seen.has(l.ref)) problems.push(`duplicate ${name} ${l.ref}`);
      seen.add(l.ref);
    }
  };
  dup(changes.inserted, "inserted");
  dup(changes.removed, "removed");
  dup(changes.changed, "changed");
  const location = new Map(prev.location);
  const content = new Map(prev.content);
  for (const r of changes.removed) {
    const at = prev.location.get(r.ref);
    if (!at) problems.push(`removed unknown ${r.ref}`);
    else if (at.parent !== r.parent || at.index !== r.index) problems.push(`removed location wrong ${r.ref}`);
    location.delete(r.ref);
    content.delete(r.ref);
  }
  const moved = new Set<string>();
  for (const { parent, fromIndex, count, delta } of changes.moved) {
    if (!Number.isInteger(count) || count < 1 || !delta) problems.push("invalid moved range");
    const siblings = prev.children.get(parent) ?? [];
    for (let index = fromIndex; index < fromIndex + count; index++) {
      const ref = siblings[index];
      if (!location.has(ref) || moved.has(ref)) problems.push(`invalid moved ref ${ref}`);
      moved.add(ref);
      location.set(ref, { parent, index: index + delta });
    }
  }
  for (const i of changes.inserted) {
    if (location.has(i.ref)) problems.push(`inserted already present ${i.ref}`);
    location.set(i.ref, { parent: i.parent, index: i.index });
    content.set(i.ref, next.content.get(i.ref) ?? "<missing>");
  }
  const changedRefs = new Set(changes.changed.map((c) => c.ref));
  for (const c of changes.changed) {
    if (!prev.location.has(c.ref)) problems.push(`changed ref was not in previous ${c.ref}`);
    const at = next.location.get(c.ref);
    if (!at || at.parent !== c.parent || at.index !== c.index) problems.push(`changed location wrong ${c.ref}`);
    content.set(c.ref, next.content.get(c.ref) ?? "<missing>");
    if (prev.content.get(c.ref) === next.content.get(c.ref)) over.push(c.ref);
  }
  // rebuild child lists
  const lists = new Map<string | null, (string | undefined)[]>();
  for (const [ref, at] of location) {
    const list = lists.get(at.parent) ?? [];
    if (list[at.index] !== undefined) problems.push(`two refs at ${at.parent}[${at.index}]`);
    list[at.index] = ref;
    lists.set(at.parent, list);
  }
  for (const [parent, list] of lists) {
    const expected = next.children.get(parent);
    if (!expected) {
      problems.push(`parent ${parent} not in new projection`);
      continue;
    }
    if (JSON.stringify(list) !== JSON.stringify(expected))
      problems.push(`children of ${parent}: replay ${JSON.stringify(list)} != ${JSON.stringify(expected)}`);
  }
  for (const [parent, expected] of next.children) {
    if (expected.length && !lists.has(parent)) problems.push(`missing children list for ${parent}`);
  }
  for (const [ref, value] of next.content) {
    if (content.get(ref) !== value) problems.push(`content of ${ref} differs after replay${changedRefs.has(ref) ? "" : " (not reported changed)"}`);
  }
  if (content.size !== next.content.size) problems.push(`content size ${content.size} != ${next.content.size}`);
  // identity: unchanged and not inserted => same object
  for (const [ref, obj] of next.objects) {
    if (!changedRefs.has(ref) && prev.objects.has(ref) && prev.objects.get(ref) !== obj) problems.push(`unreported ref ${ref} has a new object`);
    if (changedRefs.has(ref) && prev.objects.get(ref) === obj) problems.push(`changed ref ${ref} kept its object`);
  }
  return { problems, over };
}

export function random(seed: number) {
  let state = (seed * 2654435761) >>> 0 || 1;
  const next = () => {
    state ^= state << 13;
    state >>>= 0;
    state ^= state >>> 17;
    state ^= state << 5;
    state >>>= 0;
    return state;
  };
  const int = (n: number) => (n <= 0 ? 0 : next() % n);
  return {
    int,
    pick: <T>(items: readonly T[]): T => items[int(items.length)],
    chance: (p: number) => next() / 4294967296 < p,
  };
}
export type Rng = ReturnType<typeof random>;
