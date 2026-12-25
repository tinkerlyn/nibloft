import { Mark, Slice, Fragment, type Node as ProseMirrorNode, type NodeType } from "@tiptap/pm/model";
import { contentFor } from "./code";
import { documentSchema as schema, validAttribute, type Attribute } from "./schema";
import { COPY_ALLOWANCE, COPY_LIMIT } from "./weight";

/**
 * Copied content on its way to a pasteboard and back. Any app can write to a pasteboard, so nothing on it is trusted: a
 * fragment is read into the model's own schema here, and only what came out of that (`CleanFragment`) can be inserted.
 * The README, "Copied content", says what is kept, what becomes text and what makes the whole of it unreadable.
 */

export const FRAGMENT_VERSION = 1;
/** The deepest nesting of blocks that is read: 32 lists inside each other. */
export const FRAGMENT_DEPTH = 64;
/** The most that is copied with its structure, weighed like `COPY_LIMIT`: more than one paste takes here, for the web. */
export const COPIED_LIMIT = 8 * COPY_LIMIT;

/** What the package leaves to the app that uses it: the rules an address, a repeat and a page pass when they are typed. */
export interface FragmentRules {
  /** The address as it may be stored, or null for one that a typed link could not have. */
  address(href: string): string | null;
  /** A to-do's repeat rule as it may be stored, or null. */
  repeat(rule: string): string | null;
  /** The page of this server that an address leads to, or null for any other address. */
  page(href: string): string | null;
}

/** Content in the model's schema, with how many of the blocks at its start and end are cut open, as ProseMirror has it. */
export class CleanFragment {
  /** @internal */
  constructor(readonly slice: Slice) {}

  /** Text of one line and nothing else: all that the title of a toggle takes without its toggle being cut in two. */
  get isLineOfText(): boolean {
    let [lines, others] = [0, 0];
    this.slice.content.descendants((node) => {
      if (node.isTextblock) lines++;
      else if (node.isLeaf && !node.isText) others++;
    });
    return lines < 2 && !others;
  }
}

/** Not a fragment of this version, or one over a limit. Only thrown to `readFragment`. */
class Unreadable extends Error {}

type Raw = Record<string, unknown>;
/** A node that was read, and how many blocks are cut open at its start and end, itself included. */
interface Part {
  readonly node: ProseMirrorNode;
  readonly left: number;
  readonly right: number;
}

/** Who and what an attribute names, and when: never copied, as on the web. The server acts on a mention's `id`. */
const IDENTITY: ReadonlySet<string> = new Set([
  "blockId",
  "editedBy",
  "editedByName",
  "editedAt",
  "id",
  "by",
  "reminder",
  "remindAt",
  "remindUser",
  "repeatAt",
]);
const ID = /^[\w-]{1,100}$/;
const DATE = /^(\d{4})-(\d{2})-(\d{2})(?:T(?:[01]\d|2[0-3]):[0-5]\d)?$/;
/** Whether a date is of a day the calendar has. */
function isDate(value: string): boolean {
  const [year, month, day] = (DATE.exec(value) ?? []).slice(1).map(Number);
  const date = new Date(Date.UTC(year, month - 1, day));
  return date.getUTCMonth() === month - 1 && date.getUTCDate() === day;
}
const NUMBERING: ReadonlySet<unknown> = new Set(["1", "a", "A", "i", "I"]);
/** The longest emoji of a callout, name of a language and icon that is no address, in UTF-16 units. */
const SYMBOL = 64;

const isRecord = (value: unknown): value is Raw => typeof value === "object" && value !== null && !Array.isArray(value);
const own = (value: Raw, key: string): unknown => (Object.hasOwn(value, key) ? value[key] : undefined);
const isDepth = (value: unknown): value is number => Number.isSafeInteger(value) && (value as number) >= 0;
const isItem = (type: NodeType) => type === schema.nodes.listItem || type === schema.nodes.taskItem;
const isList = (type: NodeType) => type.isInGroup("list");
const { details, detailsSummary, detailsContent, paragraph } = schema.nodes;
const closed = (node: ProseMirrorNode): Part => ({ node, left: 0, right: 0 });
/** What stands in a node, cut open at its ends as the node is. */
const partsIn = ({ node: { content, childCount }, left, right }: Part): Part[] =>
  content.content.map((node, index) => ({ node, left: index ? 0 : Math.max(0, left - 1), right: index < childCount - 1 ? 0 : Math.max(0, right - 1) }));
/** How deep a node is cut open whose content these parts are. */
const around = (parts: readonly Part[], left: number, right: number) => ({
  left: left && 1 + (parts[0]?.left ?? 0),
  right: right && 1 + (parts.at(-1)?.right ?? 0),
});

class Reader {
  private weight = 0;

  constructor(
    private readonly rules: FragmentRules,
    private readonly limit: number,
  ) {}

  /** The parts that a holder's content is made of, ready to stand in it. `left`, `right`: how deep it is cut open. */
  children(value: unknown, holder: NodeType, marks: readonly Mark[], left: number, right: number, depth: number): Part[] {
    if (value !== undefined && !Array.isArray(value)) throw new Unreadable();
    if (depth > FRAGMENT_DEPTH) throw new Unreadable();
    const list: unknown[] = value ?? [];
    const parts = list.flatMap((child, index) => this.node(child, holder, marks, index === 0 ? left : 0, index === list.length - 1 ? right : 0, depth));
    return this.fit(parts, holder);
  }

  private node(value: unknown, holder: NodeType, marks: readonly Mark[], left: number, right: number, depth: number): Part[] {
    if (!isRecord(value)) throw new Unreadable();
    const name = own(value, "type");
    if (typeof name !== "string") throw new Unreadable();
    if (name === "text") return this.text(own(value, "text"), this.marks(own(value, "marks"), marks)).map(closed);
    const type = Object.hasOwn(schema.nodes, name) && name !== "doc" ? schema.nodes[name] : undefined;
    const attrs = this.attributes(name, type?.spec.attrs ?? {}, own(value, "attrs"));
    if (type?.isInline) {
      const node = type.isLeaf ? this.inline(type, attrs, own(value, "attrs")) : undefined;
      if (node instanceof Mark) return this.label(value, attrs, [...marks, node], depth);
      return node ? [closed(node)] : this.label(value, attrs, marks, depth);
    }
    if (type?.isLeaf) return this.weigh(COPY_ALLOWANCE.block, [closed(type.create(attrs))]);
    if (type?.spec.code) {
      const text = this.code(own(value, "content"), depth + 1);
      return this.weigh(COPY_ALLOWANCE.block, [
        { node: type.create(attrs, text ? schema.text(text) : null), left: Math.min(1, left), right: Math.min(1, right) },
      ]);
    }
    const [inner, end] = [Math.max(0, left - 1), Math.max(0, right - 1)];
    if (type === details) return this.toggle(own(value, "content"), attrs, marks, left, right, depth + 1);
    if (!type) {
      // A block this version does not know, a card or a table: the lines in it, each a paragraph.
      if (holder.inlineContent) return this.children(own(value, "content"), holder, marks, 0, 0, depth + 1);
      const parts = this.children(own(value, "content"), schema.topNodeType, marks, inner, end, depth + 1);
      const line = parts.length > 0 && parts.every(({ node }) => node.isInline);
      return line ? this.weigh(COPY_ALLOWANCE.block, [this.paragraph(parts, Math.min(1, left), Math.min(1, right))]) : parts;
    }
    const parts = this.children(own(value, "content"), type, marks, inner, end, depth + 1);
    if (type === detailsSummary) return this.weigh(COPY_ALLOWANCE.block, [title(parts, Math.min(1, left), Math.min(1, right))]);
    const content = parts.map(({ node }) => node);
    // Cut open at its start, a block can lack what its content begins with: the web joins the rest to what is there.
    const node = left && content.length ? type.create(attrs, content) : type.createAndFill(attrs, content);
    if (!node) throw new Unreadable();
    return this.weigh(COPY_ALLOWANCE.block, [{ node, ...around(parts, left, right) }]);
  }

  /**
   * A toggle is a title and a box with the blocks it holds, once each and in this order; cut open at its start or end it
   * can lack one of the two. The web deletes any other for everyone, so of those only the lines are taken.
   */
  private toggle(value: unknown, attrs: Record<string, Attribute>, marks: readonly Mark[], left: number, right: number, depth: number): Part[] {
    if (value !== undefined && !Array.isArray(value)) throw new Unreadable();
    if (depth > FRAGMENT_DEPTH) throw new Unreadable();
    const list: unknown[] = value ?? [];
    const [inner, end] = [Math.max(0, left - 1), Math.max(0, right - 1)];
    const parts = list.flatMap((child, index) => this.node(child, details, marks, index === 0 ? inner : 0, index === list.length - 1 ? end : 0, depth));
    const names = parts.map(({ node }) => node.type.name).join(" ");
    const whole = names === "detailsSummary detailsContent" || (left && names === "detailsContent") || (right && names === "detailsSummary");
    if (!whole) return linesOf(attrs, parts);
    const node = details.create(
      attrs,
      parts.map((part) => part.node),
    );
    return this.weigh(COPY_ALLOWANCE.block, [{ node, ...around(parts, left, right) }]);
  }

  /** Makes parts stand in a holder: items in lists, blocks around text, text alone in a line. */
  private fit(all: readonly Part[], holder: NodeType): Part[] {
    if (holder.inlineContent) return all.flatMap(({ node }) => (node.isInline ? [closed(node)] : inlineOf(node).map(closed)));
    const parts = linesOf({}, all);
    if (isList(holder)) {
      const item = holder.contentMatch.defaultType!;
      return parts.map((part) => {
        const { node } = part;
        if (node.type === item) return part;
        if (isItem(node.type)) return { ...part, node: item.create({ color: node.attrs.color }, node.content) };
        this.weigh(COPY_ALLOWANCE.block, []);
        return closed(item.createAndFill(null, node.isInline ? paragraph.create(null, node) : node)!);
      });
    }
    const top = holder === schema.topNodeType;
    // What was copied can be one mention: it goes into the line it is pasted in.
    if (top && parts.every(({ node }) => node.isInline)) return [...parts];
    const blocks: Part[] = [];
    let line: Part[] = [];
    const endLine = () => {
      if (line.length) blocks.push(...this.weigh(COPY_ALLOWANCE.block, [this.paragraph(line, 0, 0)]));
      line = [];
    };
    for (const part of parts) {
      if (part.node.isInline) {
        line.push(part);
        continue;
      }
      endLine();
      blocks.push(...(isItem(part.node.type) ? partsIn(part) : [part]));
    }
    endLine();
    return blocks;
  }

  private paragraph(parts: readonly Part[], left: number, right: number): Part {
    return {
      node: paragraph.create(
        null,
        parts.map(({ node }) => node),
      ),
      left,
      right,
    };
  }

  /** Text as a typed edit takes it: a line break in it is a hard break, and what no edit can write is left out. */
  private text(value: unknown, marks: readonly Mark[]): ProseMirrorNode[] {
    if (typeof value !== "string") throw new Unreadable();
    this.weigh(value.length, []);
    const lines = writable(value).split(LINE_END);
    return lines.flatMap((line, index) => [
      ...(index ? this.weigh(COPY_ALLOWANCE.atom, [schema.nodes.hardBreak.create()]) : []),
      ...(line ? this.weigh(COPY_ALLOWANCE.run, [schema.text(line, marks)]) : []),
    ]);
  }

  /** What a code block holds: text and nothing else, as the web removes a block of code that has a mark or a mention in it. */
  private code(value: unknown, depth: number): string {
    if (value !== undefined && !Array.isArray(value)) throw new Unreadable();
    if (depth > FRAGMENT_DEPTH) throw new Unreadable();
    const texts = ((value ?? []) as unknown[]).map((child) => {
      const name = isRecord(child) ? own(child, "type") : undefined;
      if (!isRecord(child) || typeof name !== "string") throw new Unreadable();
      if (name === "hardBreak") return "\n";
      const attrs = this.attributes(name, Object.hasOwn(schema.nodes, name) ? (schema.nodes[name].spec.attrs ?? {}) : {}, own(child, "attrs"));
      const text =
        name === "text" ? own(child, "text") : own(child, "content") === undefined ? (nameIn(attrs) ?? "") : this.code(own(child, "content"), depth + 1);
      if (typeof text !== "string") throw new Unreadable();
      return text;
    });
    const text = writable(texts.join("")).replace(LINE_END, "\n");
    return this.weigh(text.length, text);
  }

  private marks(value: unknown, around: readonly Mark[]): readonly Mark[] {
    if (value === undefined) return around;
    if (!Array.isArray(value)) throw new Unreadable();
    return value.reduce((set: readonly Mark[], raw: unknown) => {
      if (!isRecord(raw)) throw new Unreadable();
      const name = own(raw, "type");
      if (typeof name !== "string") throw new Unreadable();
      const type = Object.hasOwn(schema.marks, name) ? schema.marks[name] : undefined;
      if (!type) return set;
      const attrs = this.attributes(name, type.spec.attrs ?? {}, own(raw, "attrs"));
      if (name === "textColor" && !attrs.color) return set;
      const mark = name === "link" ? this.link(attrs) : type.create(attrs);
      return mark ? mark.addToSet(set) : set;
    }, around);
  }

  /** A link with an address that a typed one can have. How it opens and looks is not up to what is pasted. */
  private link({ href, title, icon }: Record<string, Attribute>): Mark | null {
    const address = typeof href === "string" ? this.rules.address(href) : null;
    return address === null ? null : schema.marks.link.create({ href: address, title, icon: this.icon(icon) });
  }

  /** An emoji or an uploaded icon by name; a picture's address passes the check of any other. */
  private icon(value: Attribute | undefined): string | null {
    if (typeof value !== "string" || !value) return null;
    if (value.startsWith("/") || value.includes("://")) return this.rules.address(value);
    return value.length <= SYMBOL ? value : null;
  }

  /** The attributes the schema has for a node or mark, with values it allows. All others are as if they were not there. */
  private attributes(owner: string, specs: object, value: unknown): Record<string, Attribute> {
    if (value !== undefined && value !== null && !isRecord(value)) throw new Unreadable();
    const attrs: Record<string, Attribute> = {};
    for (const key of Object.keys(specs)) {
      if (IDENTITY.has(key)) continue;
      const given = value ? own(value, key) : undefined;
      if (given === undefined || !validAttribute(key, given, owner)) continue;
      if (typeof given === "string") this.weigh(given.length, []);
      attrs[key] = given;
    }
    if (attrs.textAlign === "left") attrs.textAlign = null;
    if (owner === "orderedList" && !NUMBERING.has(attrs.type)) attrs.type = null;
    if (typeof attrs.repeat === "string") attrs.repeat = this.rules.repeat(attrs.repeat);
    for (const key of ["emoji", "language"]) if (typeof attrs[key] === "string" && attrs[key].length > SYMBOL) delete attrs[key];
    return attrs;
  }

  /** An inline node whose attributes say something here, the link that stands for it, or undefined: its text then. */
  private inline(type: NodeType, attrs: Record<string, Attribute>, raw: unknown): ProseMirrorNode | Mark | undefined {
    const make = (values: Record<string, Attribute>) => this.weigh(COPY_ALLOWANCE.atom, [type.create(values)])[0];
    const id = (value: Attribute | undefined) => (typeof value === "string" && ID.test(value) ? value : null);
    switch (type.name) {
      case "hardBreak":
        return make({});
      case "linkChip": {
        const link = this.link(attrs);
        return link ? make({ href: link.attrs.href, title: attrs.title ?? "", icon: link.attrs.icon }) : undefined;
      }
      case "pageLink": {
        // Its address says which server the page is on: the ID alone would name another page here, or none. One with
        // neither is of a page that whoever copied it could not see.
        const href = isRecord(raw) ? own(raw, "href") : undefined;
        if (typeof href !== "string" || !href) return attrs.pageId ? undefined : make({ pageId: null, title: attrs.title ?? "" });
        const page = id(this.rules.page(href));
        if (page && (!attrs.pageId || attrs.pageId === page)) return make({ pageId: page, title: attrs.title ?? "" });
        this.weigh(href.length, []);
        return this.link({ href }) ?? undefined;
      }
      case "userMention": {
        const [userId, groupId] = [id(attrs.userId), id(attrs.groupId)];
        return userId || groupId ? make({ userId, groupId, name: attrs.name ?? "" }) : undefined;
      }
      case "dateMention":
        return typeof attrs.date === "string" && isDate(attrs.date) ? make({ date: attrs.date }) : undefined;
      case "mathInline":
        return attrs.latex ? make({ latex: attrs.latex }) : undefined;
      default:
        return undefined;
    }
  }

  /** The text of an inline node that is not made: what it was shown as, or what its attributes call it. */
  private label(raw: Raw, attrs: Record<string, Attribute>, marks: readonly Mark[], depth: number): Part[] {
    const shown = own(raw, "content");
    if (shown !== undefined) return this.children(shown, paragraph, marks, 0, 0, depth + 1);
    const name = nameIn(attrs);
    return name ? this.text(name, marks).map(closed) : [];
  }

  private weigh<T>(weight: number, result: T): T {
    this.weight += weight;
    if (this.weight > this.limit) throw new Unreadable();
    return result;
  }
}

/** The title of a toggle: text with marks. A line with a mention or the like in it is none, and stays a line of text. */
function title(parts: readonly Part[], left: number, right: number): Part {
  const line = paragraph.create(
    null,
    parts.map(({ node }) => node),
  );
  const text = contentFor(detailsSummary, line);
  return { node: text ? detailsSummary.create(null, text) : line, left, right };
}

/** Parts of toggles as ordinary blocks: a title is a line of text with the toggle's colour, as after `unwrapToggle`. */
const linesOf = ({ color = null }: Record<string, Attribute>, parts: readonly Part[]): Part[] =>
  parts.flatMap((part) => {
    if (part.node.type === detailsSummary) return [{ ...part, node: paragraph.create({ color }, part.node.content) }];
    return part.node.type === detailsContent ? partsIn(part) : [part];
  });

/** Content for a page whose editor cannot show a toggle: of each one, the lines in it. */
export function withoutToggles({ content, openStart, openEnd }: Slice): Slice {
  const plain = (part: Part): Part[] => {
    const { node } = part;
    if (node.isInline || node.isTextblock || node.isLeaf) return [part];
    const parts = partsIn(part).flatMap(plain);
    if (node.type === details) return linesOf(node.attrs, parts);
    return [{ node: node.copy(Fragment.fromArray(parts.map((inner) => inner.node))), ...around(parts, part.left, part.right) }];
  };
  const parts = partsIn({ node: schema.topNodeType.create(null, content), left: openStart + 1, right: openEnd + 1 }).flatMap(plain);
  return new Slice(Fragment.fromArray(parts.map(({ node }) => node)), parts[0]?.left ?? 0, parts.at(-1)?.right ?? 0);
}

/** What the attributes of an inline node call it. */
const nameIn = (attrs: Record<string, Attribute>) => attrs.title ?? attrs.name ?? attrs.date ?? attrs.latex;
/** Text without what no edit can write: the stand-in of an inline node, and halves of a character. */
const writable = (text: string) => text.replace(/\uFFFC|[\uD800-\uDFFF]/gu, "");
const LINE_END = /\r\n|[\r\n\u2028\u2029]/gu;

/** What is in a node, as a line of text holds it. */
const inlineOf = (node: ProseMirrorNode): readonly ProseMirrorNode[] =>
  node.isInline ? [node] : node.isTextblock ? contentFor(paragraph, node)!.content : node.content.content.flatMap(inlineOf);

/** How many blocks are cut open at one end of content at most: down to its first or last line. */
function openable(content: Fragment, end: "firstChild" | "lastChild"): number {
  let depth = 0;
  for (let node = content[end]; node && !node.isLeaf; node = node[end]) depth++;
  return depth;
}

/**
 * Reads a fragment nobody vouches for: `{ version, openStart, openEnd, content }` with ProseMirror's JSON of the nodes.
 * Undefined for anything else, for one that weighs more than `limit` or nests deeper than `FRAGMENT_DEPTH`, and for one
 * that has nothing in it: it is all read, or none of it.
 */
export function readFragment(value: unknown, rules: FragmentRules, limit = COPY_LIMIT): CleanFragment | undefined {
  if (!isRecord(value) || own(value, "version") !== FRAGMENT_VERSION || !Array.isArray(own(value, "content"))) return undefined;
  const [openStart, openEnd] = [own(value, "openStart"), own(value, "openEnd")];
  if (!isDepth(openStart) || !isDepth(openEnd)) return undefined;
  try {
    const parts = new Reader(rules, limit).children(own(value, "content"), schema.topNodeType, [], openStart, openEnd, 0);
    const content = Fragment.fromArray(parts.map(({ node }) => node));
    if (!content.size) return undefined;
    const [left, right] = [parts[0]!.left, parts.at(-1)!.right];
    return new CleanFragment(new Slice(content, Math.min(left, openable(content, "firstChild")), Math.min(right, openable(content, "lastChild"))));
  } catch (error) {
    if (error instanceof Unreadable) return undefined;
    throw error;
  }
}

/** A fragment as `readFragment` takes it. `pageAddress`: a page of this server, so that another one takes it for what it is. */
export function writeFragment({ slice: { content, openStart, openEnd } }: CleanFragment, pageAddress: (pageId: string) => string): unknown {
  const json = (node: ProseMirrorNode): Raw => {
    const { pageId } = node.attrs;
    const attrs = typeof pageId === "string" ? { ...node.attrs, href: pageAddress(pageId) } : node.attrs;
    return { ...(node.toJSON() as Raw), ...(Object.keys(attrs).length && { attrs }), ...(node.content.size && { content: node.content.content.map(json) }) };
  };
  return { version: FRAGMENT_VERSION, openStart, openEnd, content: content.content.map(json) };
}
