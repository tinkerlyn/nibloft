import * as Y from "yjs";
import type { Rng } from "./incremental-shared";

const words = ["a", "bc", "def", "🖋", "é", " ", "xyz", "Hello", ""];
export function run(r: Rng, text?: string) {
  const t = new Y.XmlText();
  const value = text ?? (r.pick(words) + r.pick(words) || "q");
  t.insert(0, value);
  if (r.chance(0.15)) t.format(0, Math.max(1, value.length >> 1), r.pick(markSets()));
  if (r.chance(0.03)) t.setAttribute("futureTextAttr", "keep");
  return t;
}
function markSets(): Record<string, unknown>[] {
  return [
    { bold: true },
    { italic: true },
    { futureMark: { v: 1 } },
    { link: { href: "https://x", target: "_blank", rel: "noopener noreferrer nofollow", class: null, title: null, icon: null } },
    { textColor: { color: "red" } },
    { highlight: { color: "yellow" } },
    { code: true },
  ];
}
export function el(name: string, children: (Y.XmlElement | Y.XmlText)[] = [], attrs: Record<string, unknown> = {}) {
  const e = new Y.XmlElement(name);
  for (const [k, v] of Object.entries(attrs)) e.setAttribute(k, v as string);
  if (children.length) e.insert(0, children);
  return e;
}
function atom(r: Rng) {
  return r.pick([
    () => el("mathInline", [], { latex: "x^2" }),
    () => el("hardBreak"),
    () => el("futureInline", [], { payload: "keep" }),
    () => el("pageLink", [], { pageId: "p1", title: "Page" }),
    () => el("linkChip", [], { href: "https://y", title: "t" }),
    () => el("mathInline", [], { latex: "y", futureAtomAttr: 1 }),
  ])();
}
export function paragraph(r: Rng, name = "paragraph") {
  const children: (Y.XmlElement | Y.XmlText)[] = [];
  const n = r.int(4);
  for (let i = 0; i < n; i++) children.push(r.chance(0.75) ? run(r) : atom(r));
  const attrs: Record<string, unknown> = {};
  if (name === "heading") attrs.level = r.pick([1, 2, 3]);
  if (r.chance(0.1)) attrs.color = "blue";
  if (r.chance(0.05)) attrs.futureAttribute = "keep";
  return el(name, children, attrs);
}
function item(r: Rng, depth: number, name = "listItem") {
  const children: Y.XmlElement[] = [paragraph(r)];
  if (depth > 0 && r.chance(0.4)) children.push(block(r, depth - 1, true));
  if (r.chance(0.1)) children.push(paragraph(r));
  const attrs: Record<string, unknown> = name === "taskItem" ? { checked: r.chance(0.5) } : {};
  if (r.chance(0.04)) attrs.futureAttribute = 1;
  return el(name, children, attrs);
}
/** Mostly what the web writes; now and then with a mark or a node in it, which keeps the whole block a card. */
function code(r: Rng) {
  const lines = Array.from({ length: r.int(4) }, () => r.pick(words)).join("\n") + r.pick(["", "\n", "\n\n"]);
  const children: (Y.XmlElement | Y.XmlText)[] = lines || r.chance(0.5) ? [new Y.XmlText(lines)] : [];
  if (r.chance(0.1)) children.push(r.chance(0.5) ? run(r) : atom(r));
  return el("codeBlock", children, { wrap: r.chance(0.5), ...(r.chance(0.5) ? { language: "ts" } : {}), ...(r.chance(0.04) ? { futureAttribute: 1 } : {}) });
}
/** Mostly what the web writes; now and then with a break in its title or without its box, which keeps the whole toggle a card. */
function toggle(r: Rng, depth: number) {
  const title = el("detailsSummary", r.chance(0.8) ? [run(r), ...(r.chance(0.08) ? [atom(r)] : [])] : []);
  const held = Array.from({ length: 1 + r.int(2) }, () => (depth > 0 ? block(r, depth - 1) : paragraph(r)));
  return el("details", r.chance(0.95) ? [title, el("detailsContent", held)] : [title], r.chance(0.3) ? { level: r.pick([1, 2, 3]) } : {});
}
export function block(r: Rng, depth: number, listy = false): Y.XmlElement {
  const kind = r.int(listy ? 4 : 15);
  switch (kind) {
    case 0:
    case 1: {
      const name = r.pick(["bulletList", "orderedList", "taskList"]);
      const n = 1 + r.int(3);
      const items = Array.from({ length: n }, () => item(r, depth, name === "taskList" ? "taskItem" : "listItem"));
      return el(name, items, name === "orderedList" && r.chance(0.3) ? { start: 3 } : {});
    }
    case 2:
      return el(
        r.pick(["blockquote", "callout"]),
        Array.from({ length: 1 + r.int(2) }, () => (depth > 0 ? block(r, depth - 1) : paragraph(r))),
      );
    case 3:
      return el("futureBlock", [depth > 0 ? block(r, depth - 1) : paragraph(r)], { payload: "x" });
    case 4:
      return paragraph(r, "heading");
    case 5:
      return r.chance(0.5) ? el("horizontalRule") : code(r);
    case 6:
      return r.chance(0.5) ? item(r, depth) : el("paragraph", [el("paragraph", [run(r)])]); // invalid placements
    case 14:
      return toggle(r, depth);
    default:
      return paragraph(r);
  }
}

export function walk(container: Y.XmlFragment | Y.XmlElement) {
  const elements: Y.XmlElement[] = [];
  const texts: Y.XmlText[] = [];
  const containers: (Y.XmlFragment | Y.XmlElement)[] = [container];
  const visit = (c: Y.XmlFragment | Y.XmlElement) => {
    for (const child of c.toArray()) {
      if (child instanceof Y.XmlElement) {
        elements.push(child);
        containers.push(child);
        visit(child);
      } else if (child instanceof Y.XmlText) texts.push(child);
    }
  };
  visit(container);
  return { elements, texts, containers };
}

export type OpName =
  | "textInsert"
  | "textDelete"
  | "format"
  | "elemAttr"
  | "textAttr"
  | "insertBlocks"
  | "deleteRange"
  | "move"
  | "editThenDeleteAncestor"
  | "replaceAll"
  | "insertAtom"
  | "deleteOnly"
  | "manyBlocks"
  | "bareTextChild";

export function randomOp(r: Rng, fragment: Y.XmlFragment, forced?: OpName): OpName {
  const { elements, texts, containers } = walk(fragment);
  const op: OpName =
    forced ??
    r.pick<OpName>([
      "textInsert",
      "textInsert",
      "textInsert",
      "textDelete",
      "format",
      "format",
      "elemAttr",
      "elemAttr",
      "textAttr",
      "insertBlocks",
      "insertBlocks",
      "deleteRange",
      "move",
      "editThenDeleteAncestor",
      "insertAtom",
      "deleteOnly",
      "manyBlocks",
      "bareTextChild",
      ...(r.chance(0.1) ? (["replaceAll"] as const) : []),
    ]);
  const fallback = () => {
    fragment.insert(r.int(fragment.length + 1), [block(r, 2)]);
  };
  switch (op) {
    case "textInsert": {
      if (!texts.length) return (fallback(), op);
      const t = r.pick(texts);
      const attrs = r.chance(0.3) ? r.pick(markSets()) : undefined;
      t.insert(r.int(t.length + 1), r.pick(words) || "z", attrs);
      return op;
    }
    case "textDelete": {
      const t = texts.filter((x) => x.length);
      if (!t.length) return (fallback(), op);
      const x = r.pick(t);
      const at = r.int(x.length);
      x.delete(at, 1 + r.int(x.length - at));
      return op;
    }
    case "format": {
      const t = texts.filter((x) => x.length);
      if (!t.length) return (fallback(), op);
      const x = r.pick(t);
      const at = r.int(x.length);
      const len = 1 + r.int(x.length - at);
      const set = r.pick(markSets());
      const remove = r.chance(0.35);
      x.format(at, len, remove ? Object.fromEntries(Object.keys(set).map((k) => [k, null])) : set);
      return op;
    }
    case "elemAttr": {
      if (!elements.length) return (fallback(), op);
      const e = r.pick(elements);
      const key = r.pick(["color", "blockId", "textAlign", "level", "futureAttribute", "checked", "start", "latex", "payload", "title"]);
      if (r.chance(0.3)) e.removeAttribute(key);
      else e.setAttribute(key, r.pick<unknown>(["red", 2, true, "x", null, 1, { nested: 1 }]) as string);
      return op;
    }
    case "textAttr": {
      if (!texts.length) return (fallback(), op);
      const t = r.pick(texts);
      if (r.chance(0.5)) t.setAttribute("futureTextAttr", "v");
      else t.removeAttribute("futureTextAttr");
      return op;
    }
    case "insertBlocks": {
      const c = r.pick(containers);
      const n = 1 + r.int(3);
      const insertText = c !== fragment && r.chance(0.3);
      c.insert(
        r.int(c.length + 1),
        Array.from({ length: n }, () => (insertText ? (r.chance(0.5) ? run(r) : atom(r)) : block(r, r.int(4)))),
      );
      return op;
    }
    case "deleteRange":
    case "deleteOnly": {
      const c = containers.filter((x) => x.length);
      if (!c.length) return (fallback(), op);
      const x = r.pick(c);
      const at = r.int(x.length);
      x.delete(at, 1 + r.int(Math.min(3, x.length - at)));
      return op;
    }
    case "move": {
      if (!elements.length) return (fallback(), op);
      const e = r.pick(elements);
      const parent = e.parent as Y.XmlElement | Y.XmlFragment;
      const clone = e.clone();
      const index = parent.toArray().indexOf(e);
      parent.delete(index, 1);
      const targets = walk(fragment).containers;
      const target = r.pick(targets);
      target.insert(r.int(target.length + 1), [clone]);
      return op;
    }
    case "editThenDeleteAncestor": {
      const deep = texts.filter((t) => t.parent && (t.parent as Y.AbstractType<unknown>).parent instanceof Y.XmlElement);
      if (!deep.length) return (fallback(), op);
      const t = r.pick(deep);
      t.insert(0, "Z");
      t.format(0, 1, { bold: true });
      (t.parent as Y.XmlElement).setAttribute("color", "green");
      const ancestors: Y.XmlElement[] = [];
      for (let a = t.parent; a instanceof Y.XmlElement; a = a.parent as Y.XmlElement) ancestors.push(a);
      const victim = r.pick(ancestors.slice(1).length ? ancestors.slice(1) : ancestors);
      const parent = victim.parent as Y.XmlElement | Y.XmlFragment;
      parent.delete(parent.toArray().indexOf(victim), 1);
      return op;
    }
    case "replaceAll": {
      fragment.delete(0, fragment.length);
      if (r.chance(0.8))
        fragment.insert(
          0,
          Array.from({ length: 1 + r.int(5) }, () => block(r, 2)),
        );
      return op;
    }
    case "insertAtom": {
      const paras = elements.filter((e) => e.nodeName === "paragraph" || e.nodeName === "heading");
      if (!paras.length) return (fallback(), op);
      const p = r.pick(paras);
      p.insert(r.int(p.length + 1), [atom(r)]);
      return op;
    }
    case "manyBlocks": {
      for (const t of texts) if (r.chance(0.5)) t.insert(0, "m");
      for (const e of elements) if (r.chance(0.2)) e.setAttribute("color", r.pick(["red", "blue"]));
      return op;
    }
    case "bareTextChild": {
      const c = r.pick(containers);
      c.insert(r.int(c.length + 1), [run(r)]);
      return op;
    }
  }
}

export function randomDocument(r: Rng, fragment: Y.XmlFragment, size = 6) {
  fragment.insert(
    0,
    Array.from({ length: size }, () => block(r, 3)),
  );
}
