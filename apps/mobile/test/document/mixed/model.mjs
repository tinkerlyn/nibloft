import * as Y from "yjs";

/**
 * Reading Yjs bodies for the assertions. `plainText` reads exactly as the page-side helper in `web.mjs` does, so a
 * token count means the same on the server, in the browser and on the iPad.
 */

/** Plain text of a Yjs XML tree: text inserts in order, a line break after each element that holds text. */
export function plainText(type) {
  let text = "";
  for (const child of type.toArray()) {
    if (child instanceof Y.XmlText) {
      for (const op of child.toDelta()) if (typeof op.insert === "string") text += op.insert;
    } else if (child instanceof Y.XmlElement) {
      const inner = plainText(child);
      text += inner;
      if (inner && !inner.endsWith("\n")) text += "\n";
    }
  }
  return text;
}

/** How many times `token` appears in `text`. Tokens are made so that none is part of another. */
export const count = (text, token) => text.split(token).length - 1;

/** Unique tokens for a run: letters only, so no input rule or autocorrection touches them. */
export function tokens(random, prefix) {
  const letters = "bcdfghjkmnpqrstvwxz";
  let n = 0;
  return () => {
    let value = prefix;
    for (let i = 0; i < 6; i++) value += letters[Math.floor(random() * letters.length)];
    return `${value}${letters[n++ % letters.length]}`;
  };
}

/** A seeded random stream (mulberry32). */
export function seeded(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/** The state vector of a document as a plain object, client ID to clock. */
export const stateVector = (doc) => Object.fromEntries([...Y.decodeStateVector(Y.encodeStateVector(doc))].map(([client, clock]) => [String(client), clock]));

/**
 * What a document has seen, as two sides compare it: its state vector and its deleted ranges (client ID to
 * `[clock, length]` pairs, merged). A deletion does not move a state vector, so the vector alone cannot tell whether a
 * side has seen it. `web.mjs` computes the same from the browser's document.
 */
export function seen(doc) {
  const deleted = {};
  for (const [client, structs] of doc.store.clients) {
    const ranges = [];
    for (const struct of structs) {
      if (!struct.deleted) continue;
      const last = ranges.at(-1);
      if (last && last[0] + last[1] === struct.id.clock) last[1] += struct.length;
      else ranges.push([struct.id.clock, struct.length]);
    }
    if (ranges.length) deleted[String(client)] = ranges;
  }
  return { vector: stateVector(doc), deleted };
}

/** Whether two `seen` results are the same, whatever the order of their clients. */
export const sameSeen = (a, b) => {
  const canonical = ({ vector, deleted }) => JSON.stringify([Object.entries(vector).sort(), Object.entries(deleted).sort()]);
  return canonical(a) === canonical(b);
};

const content = (item) => {
  const value = item.content;
  if (value instanceof Y.ContentString) return ["string", value.str];
  if (value instanceof Y.ContentType) return ["type", value.type.constructor.name, value.type instanceof Y.XmlElement ? value.type.nodeName : null];
  if (value instanceof Y.ContentFormat) return ["format", value.key, value.value];
  if (value instanceof Y.ContentAny) return ["any", value.arr];
  if (value instanceof Y.ContentEmbed) return ["embed", value.embed];
  if (value instanceof Y.ContentJSON) return ["json", value.arr];
  if (value instanceof Y.ContentDeleted) return ["deleted", value.len];
  if (value instanceof Y.ContentBinary) return ["binary", Buffer.from(value.content).toString("base64")];
  return ["other", value.constructor.name];
};

const id = (value) => (value ? `${value.client}:${value.clock}` : null);

/**
 * Every Yjs item of a block, its own and every item below it: children (deleted ones included), text, attributes and
 * their overwritten values, with each item's ID, origins, parent key, length, deletion and content. Two blocks with
 * the same fingerprint hold the same items with the same content: a block no one touched keeps its fingerprint,
 * whatever happened around it. It compares items, not encoded bytes: Yjs may encode the same items differently.
 */
export function fingerprint(type) {
  const items = [];
  const visit = (item) => {
    // One entry per unit, so that the same items read the same however Yjs split or merged them in this replica.
    if (item.content instanceof Y.ContentString && item.length > 1) {
      // A surrogate pair is two units of one character: index by UTF-16 unit, as Yjs counts.
      const str = item.content.str;
      for (let i = 0; i < item.length; i++) {
        const unitId = { client: item.id.client, clock: item.id.clock + i };
        const origin = i === 0 ? item.origin : { client: item.id.client, clock: item.id.clock + i - 1 };
        items.push([id(unitId), id(origin), id(item.rightOrigin), item.parentSub, 1, item.deleted, ["string", str[i]]]);
      }
      return;
    }
    items.push([id(item.id), id(item.origin), id(item.rightOrigin), item.parentSub, item.length, item.deleted, content(item)]);
    if (item.content instanceof Y.ContentType) walk(item.content.type);
  };
  const walk = (parent) => {
    for (let item = parent._start; item; item = item.right) visit(item);
    for (const key of [...parent._map.keys()].sort()) {
      for (let item = parent._map.get(key); item; item = item.left) visit(item);
    }
  };
  if (type._item) visit(type._item);
  else walk(type);
  return JSON.stringify(items);
}

/** The top-level block elements of a body whose node name is `name`, in order. */
export const blocksNamed = (doc, name) =>
  doc
    .getXmlFragment("default")
    .toArray()
    .filter((node) => node instanceof Y.XmlElement && node.nodeName === name);

/** Every element of the body, at any depth, whose node name is `name`. */
export function elementsNamed(doc, name) {
  const found = [];
  const walk = (parent) => {
    for (const child of parent.toArray()) {
      if (!(child instanceof Y.XmlElement)) continue;
      if (child.nodeName === name) found.push(child);
      walk(child);
    }
  };
  walk(doc.getXmlFragment("default"));
  return found;
}

/**
 * The text a comment anchor (two Yjs relative positions, base64, as the web stores them) covers in `doc`, or null when
 * it no longer resolves to a passage of one text node.
 */
export function anchoredText(doc, anchor) {
  const decode = (value) => Y.decodeRelativePosition(Buffer.from(value, "base64"));
  const start = Y.createAbsolutePositionFromRelativePosition(decode(anchor.start), doc);
  const end = Y.createAbsolutePositionFromRelativePosition(decode(anchor.end), doc);
  if (!start || !end || start.type !== end.type || !(start.type instanceof Y.XmlText)) return null;
  const text = start.type
    .toDelta()
    .map((op) => (typeof op.insert === "string" ? op.insert : ""))
    .join("");
  return end.index > start.index ? text.slice(start.index, end.index) : null;
}

/**
 * ProseMirror JSON for a Yjs body, read the way y-tiptap maps it: an element is a node with its attributes, a text
 * node's runs are text nodes whose formatting attributes are marks.
 */
export function toJson(fragment) {
  const marks = (attributes) =>
    Object.entries(attributes ?? {}).map(([name, attrs]) => {
      const type = name.replace(/--[A-Za-z0-9+/=]{8}$/, "");
      return attrs && typeof attrs === "object" && Object.keys(attrs).length ? { type, attrs } : { type };
    });
  const node = (type) => {
    if (type instanceof Y.XmlText)
      return type
        .toDelta()
        .map((op) => ({ type: "text", text: op.insert, ...(op.attributes && Object.keys(op.attributes).length && { marks: marks(op.attributes) }) }));
    const attrs = type.getAttributes();
    const content = type.toArray().flatMap((child) => (child instanceof Y.XmlText ? node(child) : [node(child)]));
    return { type: type.nodeName, ...(Object.keys(attrs).length && { attrs }), ...(content.length && { content }) };
  };
  return { type: "doc", content: fragment.toArray().flatMap((child) => (child instanceof Y.XmlText ? node(child) : [node(child)])) };
}

const markText = (mark) => (mark.type === "link" ? `link(${mark.href})` : mark.color ? `${mark.type}(${mark.color})` : mark.type);

/**
 * One line per display block, as the iPad shows it: kind, list depth (`@`), quote level (`>`), the callouts around it
 * from the outside in (`~`, the emoji, `/` and the background; `~~` when it starts right below the end of another), the
 * toggles it is held in (`^` for each; a title has `▸` for its own toggle while that is closed, `▾` while it is open),
 * marker, check, continuation (`+`), alignment (`|`), colour (`#`), card label, then the runs: marked text as
 * `[text]{marks}`, an atom as `<label>` (`<?label>` when opaque), protected spans as `!from-to`.
 */
export function shown(blocks) {
  return blocks.map((block, index) => {
    const callouts = (block.callouts ?? []).map(({ ref, emoji = "", background }, level) => {
      const above = blocks[index - 1]?.callouts?.[level];
      return `${above && above.ref !== ref ? "~~" : "~"}${emoji}${background ? `/${background}` : ""}`;
    });
    const head = [
      block.kind,
      block.depth !== undefined && `@${block.depth}`,
      block.quote && `>${block.quote}`,
      ...callouts,
      block.toggles && `${"^".repeat(block.toggles.length - (block.toggle ? 1 : 0))}${{ closed: "▸", open: "▾" }[block.toggle] ?? ""}`,
      block.marker && block.marker,
      block.checked !== undefined && (block.checked ? "[x]" : "[ ]"),
      block.continuation && "+",
      block.align && `|${block.align}`,
      block.color && `#${block.color}`,
      block.label && `(${block.label}${block.preview ? `: ${block.preview}` : ""})`,
      block.protected?.length && block.protected.map(({ from, to }) => `!${from}-${to}`).join(","),
    ]
      .filter(Boolean)
      .join(" ");
    const runs = block.runs
      .map((run) =>
        run.atom
          ? `<${run.atom.kind === "opaque" ? "?" : ""}${run.atom.label}>`
          : run.marks?.length
            ? `[${run.text}]{${run.marks.map(markText).join(",")}}`
            : run.text,
      )
      .join("");
    return runs ? `${head}: ${runs}` : head;
  });
}

/** The lines of `shown` with runs of equal marks side by side written as one: an edit can leave them apart. */
export const merged = (lines) =>
  lines.map((line) => line.replace(/\{([^}]*)\}\[(?=[^\]]*\]\{\1\})/g, "\u0000$1\u0000").replace(/\]\u0000[^\u0000]*\u0000/g, ""));

const OUTLINE_ATTRS = [
  "emoji",
  "level",
  "language",
  "start",
  "type",
  "checked",
  "textAlign",
  "color",
  "backgroundColor",
  "title",
  "latex",
  "name",
  "date",
  "href",
  "futureData",
];

/**
 * ProseMirror JSON as indented lines: node type with the attributes that matter here, then its inline content, with
 * marks as `[text]{marks}` and inline atoms as `<type attrs>`. Default values (null, a left alignment) are left out.
 */
export function outline(doc) {
  const attrs = (node) => {
    const kept = Object.entries(node.attrs ?? {}).filter(
      ([key, value]) => OUTLINE_ATTRS.includes(key) && value !== null && value !== "" && !(key === "textAlign" && value === "left"),
    );
    return kept.length ? `{${kept.map(([key, value]) => `${key}=${typeof value === "string" ? value : JSON.stringify(value)}`).join(" ")}}` : "";
  };
  const mark = (m) => `${m.type}${attrs(m)}`;
  const inline = (node) => {
    if (node.type === "text") return node.marks?.length ? `[${node.text}]{${node.marks.map(mark).join(",")}}` : node.text;
    if (node.type === "hardBreak") return "\u2028";
    return `<${node.type}${attrs(node)}>`;
  };
  const lines = [];
  const walk = (node, depth) => {
    const content = node.content ?? [];
    const textual = content.length > 0 && content.every((child) => child.type === "text" || child.type === "hardBreak" || !child.content);
    const isBlockLeaf = !content.length || textual;
    if (isBlockLeaf && !["paragraph", "heading"].includes(node.type) && !content.length) {
      lines.push(`${"  ".repeat(depth)}${node.type}${attrs(node)}`);
      return;
    }
    if (textual || ["paragraph", "heading"].includes(node.type)) {
      const text = content.map(inline).join("");
      lines.push(`${"  ".repeat(depth)}${node.type}${attrs(node)}${text ? `: ${text}` : ""}`);
      return;
    }
    lines.push(`${"  ".repeat(depth)}${node.type}${attrs(node)}`);
    for (const child of content) walk(child, depth + 1);
  };
  for (const child of doc.content ?? []) walk(child, 0);
  return lines;
}
