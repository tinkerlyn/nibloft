import { COPIED_LIMIT, FRAGMENT_VERSION, readFragment, writeFragment, type FragmentRules } from "./fragment";
import { writeHtml, type HtmlLabels } from "./html";
import { endIsValid, type Block, type Entry, type Inline, type Inspection, type TextRange } from "./projection";

/** What a copy takes from the app beside the rules of `readFragment`. */
export interface CopyRules extends FragmentRules, HtmlLabels {
  /** What stands for an inline node this package does not know. */
  opaque(inline: Extract<Inline, { kind: "opaque-inline" }>, block: Extract<Block, { kind: "text-block" }>): string;
  /** What stands for a block this package does not know: copies hold its text, and never the block. */
  card(block: Extract<Block, { kind: "opaque-block" }>): string;
}

export interface Copied {
  /** For this package: the JSON that `readFragment` takes. */
  readonly fragment: string;
  /** For the web's editor and other apps: the HTML the web's editor puts on the clipboard. */
  readonly html: string;
}

type Raw = { type: string; attrs?: object; content?: Raw[]; text?: string; marks?: unknown };

/**
 * What a range covers, as the web copies it: the blocks from its first to its last one with all that is around them, cut
 * open where the range starts and ends. Undefined where nothing with a structure is, or more than `COPIED_LIMIT`.
 */
export function copyRange(inspection: Inspection, { from, to }: TextRange, rules: CopyRules): Copied | undefined {
  const { entries, ordered, parents, roots } = inspection;
  const [first, last] = [entries.get(from.block), entries.get(to.block)];
  if (!first || !last || !endIsValid(first, from.offset) || !endIsValid(last, to.offset)) return undefined;
  const order = new Map(ordered.map((entry, index) => [entry, index]));
  // A divider or card that the range only touches at its edge is not in it.
  const start = order.get(first)! + (first.view.kind !== "text-block" && from.offset ? 1 : 0);
  const end = order.get(last)! - (last.view.kind !== "text-block" && !to.offset ? 1 : 0);
  if (start > end || (first === last && from.offset >= to.offset)) return undefined;

  const read = (entry: Entry): Raw[] => {
    const { view } = entry;
    if (view.kind === "opaque-block") return inRange(entry) ? [{ type: "paragraph", content: [{ type: "text", text: rules.card(view) }] }] : [];
    const attrs = { ...view.attrs };
    if (view.kind === "text-block") {
      if (!inRange(entry)) return [];
      const [cut, until] = [entry === first ? from.offset : 0, entry === last ? to.offset : view.length];
      return [{ type: view.name, attrs, content: view.inline.flatMap((part) => inlineIn(part, view, cut, until, rules)) }];
    }
    if (!view.children.length) return inRange(entry) ? [{ type: view.name, attrs }] : [];
    const content = entry.children.flatMap(read);
    return content.length ? [{ type: view.name, attrs, content }] : [];
  };
  const inRange = (entry: Entry) => start <= order.get(entry)! && order.get(entry)! <= end;
  /** How deep the content is cut open at a block: all that is around it, and the line itself. */
  const open = (entry: Entry): number => {
    let depth = entry.view.kind === "text-block" ? 1 : 0;
    for (let holder = parents.get(entry.parent); holder; holder = parents.get(holder.parent)) depth++;
    return depth;
  };
  const ends = ordered.slice(start, end + 1).filter((entry) => !entry.children.length);
  if (!ends.length) return undefined;
  const raw = { version: FRAGMENT_VERSION, openStart: open(ends[0]!), openEnd: open(ends.at(-1)!), content: roots.flatMap(read) };
  return copyNodes(raw, rules);
}

/** Content that was cut out of another text than a Document, such as a comment, in the form `readFragment` takes. */
export function copyNodes(raw: unknown, rules: FragmentRules & HtmlLabels): Copied | undefined {
  // The same reading as of a pasted one leaves out what no copy carries.
  const clean = readFragment(raw, rules, COPIED_LIMIT);
  return clean && { fragment: JSON.stringify(writeFragment(clean, rules)), html: writeHtml(clean, rules) };
}

function inlineIn(part: Inline, block: Extract<Block, { kind: "text-block" }>, from: number, to: number, rules: CopyRules): Raw[] {
  if (part.to <= from || part.from >= to) return [];
  switch (part.kind) {
    case "text":
      return [{ type: "text", text: part.text.slice(Math.max(0, from - part.from), to - part.from), marks: part.marks }];
    case "hard-break":
      return [{ type: "hardBreak" }];
    case "opaque-inline":
      return [{ type: "text", text: rules.opaque(part, block) }];
    case "inline-atom": {
      const { pageId } = part.attrs;
      if (part.name !== "pageLink" || typeof pageId !== "string") return [{ type: part.name, attrs: part.attrs }];
      return [{ type: part.name, attrs: { pageId, href: rules.pageAddress(pageId) } }];
    }
  }
}
