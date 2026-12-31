import { chainCommands, createParagraphNear, exitCode, joinBackward, joinForward, liftEmptyBlock, newlineInCode, setBlockType, splitBlock, toggleMark, wrapIn } from "@tiptap/pm/commands";
import { closeHistory, history, redo, redoDepth, undo, undoDepth } from "@tiptap/pm/history";
import { Fragment, NodeRange, Schema, Slice, type Mark, type MarkSpec, type Node, type NodeSpec, type ResolvedPos } from "@tiptap/pm/model";
import { liftListItem, sinkListItem, splitListItem, wrapInList } from "@tiptap/pm/schema-list";
import { EditorState, Selection, TextSelection, type Command, type Transaction } from "@tiptap/pm/state";
import { canJoin, liftTarget } from "@tiptap/pm/transform";

/**
 * A comment while it is written, for a native client: the web's comment editor (apps/web/src/comments/extensions.ts) without
 * a browser. One person writes it, so it is no Yjs document. What it can hold is what the format of comments has and nothing
 * else, and keys do what they do on the web, whose commands are ProseMirror's as well.
 *
 * A client shows its lines (`lines`): each paragraph and each block of code, with what is around it. It names a place by a
 * line and an offset in UTF-16 units, where anything that is no text takes one. A line keeps its `ref` for as long as it is
 * the same line.
 */

const inlineAtom: NodeSpec = { group: "inline", inline: true, atom: true };
const nodes = {
  doc: { content: "block+" },
  paragraph: { content: "inline*", group: "block" },
  text: { group: "inline" },
  bulletList: { content: "listItem+", group: "block list" },
  orderedList: { content: "listItem+", group: "block list", attrs: { start: { default: 1 } } },
  listItem: { content: "paragraph block*", defining: true },
  blockquote: { content: "block+", group: "block", defining: true },
  codeBlock: { content: "text*", marks: "", group: "block", code: true, defining: true, attrs: { language: { default: null } } },
  hardBreak: { group: "inline", inline: true, selectable: false, linebreakReplacement: true },
  userMention: { ...inlineAtom, attrs: { userId: { default: null }, name: { default: "" } } },
  /** The ID alone: each reader's app looks the title up. */
  pageLink: { ...inlineAtom, attrs: { pageId: { default: null } } },
  commentFile: { ...inlineAtom, attrs: { key: { default: "" } }, marks: "" },
} satisfies Record<string, NodeSpec>;

// Unlike those of a page, they go together: code can be bold, or in a link.
const marks = {
  link: { inclusive: false, attrs: { href: {} } },
  bold: { excludes: "" },
  italic: { excludes: "" },
  code: { excludes: "", code: true },
} satisfies Record<string, MarkSpec>;

export const commentSchema = new Schema({ nodes, marks });
const n = commentSchema.nodes;
const m = commentSchema.marks;

/** What a range covers, cut open at its ends. */
export interface CopiedNodes {
  readonly content: CommentNode[];
  readonly openStart: number;
  readonly openEnd: number;
}

/** Nodes as JSON, as TipTap writes them. */
export interface CommentNode {
  type?: string;
  attrs?: Record<string, unknown>;
  content?: CommentNode[];
  marks?: { type: string; attrs?: Record<string, unknown> }[];
  text?: string;
}

export interface CommentPoint {
  readonly block: string;
  readonly offset: number;
}
export interface CommentRange {
  readonly from: CommentPoint;
  readonly to: CommentPoint;
}

export interface CommentLine {
  readonly ref: string;
  /** A paragraph or a block of code. */
  readonly node: Node;
  /** How many quotes are around it. */
  readonly quote: number;
  /** The entry of a list it is in, the innermost. `depth`: from 0. `first`: the line with the entry's sign. */
  readonly item?: { readonly list: "bullet" | "ordered"; readonly depth: number; readonly number: number; readonly first: boolean };
}

export type CommentMark = "bold" | "italic" | "code";
export type CommentFormatting = "bullet" | "ordered" | "quote" | "codeBlock";
export type CommentActive = Record<CommentMark | CommentFormatting | "link", boolean>;

export interface CommentEditingOptions {
  /** The web addresses in a text, which are links as they stand. */
  addresses?(text: string): readonly { from: number; to: number; href: string }[];
  /** The page of this server that an address leads to. */
  page?(address: string): string | null;
  /** The address of a page of this server. */
  pageAddress?(pageId: string): string;
  /** Lines of text and people named in them, and nothing else: for a server that knows no other comments. */
  readonly plain?: boolean;
}

/** What is typed becomes a mark where the text would be read as one: "2 * 3 * 4", `__init__` and a pasted "*" stay. */
export const TYPED_MARKS: Readonly<Record<CommentMark, RegExp>> = {
  bold: /(?<!\*)\*\*(?!\s)([^*]*[^*\s])\*\*$/,
  italic: /(?<![*\w])\*(?!\s)([^*]*[^*\s])\*$/,
  code: /(?<!`)`([^`]+)`$/,
};
const TYPED_LIST = /^\s*(?:[-+*]|(\d{1,6})\.)\s$/;
const TYPED_QUOTE = /^\s*>\s$/;
const TYPED_CODE = /^```([A-Za-z0-9][A-Za-z0-9+#._-]{0,29})?\s$/;
/** "```" and Enter begin a block of code. */
const FENCE = /^```([A-Za-z0-9][A-Za-z0-9+#._-]{0,29})?$/;

/** A key stands alone, as in keyLinks.ts of the web: "x/WEB-12", "WEB-12-b" and "@WEB-12" are something else. */
const WRITTEN_KEY = /(?<![^\s([{"'«„“‘‚‹¿¡—–])[A-Za-z][A-Za-z0-9]{0,9}-[1-9]\d{0,15}(?=$|[\s.,;:!?…)\]}"'»”“’›—–])/g;

const LEAF = "\ufffc";
const LINE = /[\u2028\u2029]|\r\n?|\n/;

const isList = (node: Node) => node.type === n.bulletList || node.type === n.orderedList;
const listType = (format: "bullet" | "ordered") => (format === "bullet" ? n.bulletList : n.orderedList);
const textOf = (line: Node) => line.textBetween(0, line.content.size, undefined, LEAF);

export class CommentEditing {
  private state: EditorState;
  private refs: { ref: string; at: number }[] = [];
  private made = 0;
  private shown: { doc: Node; lines: readonly CommentLine[] } | undefined;
  /** The document right after something made formatting or a link of what was typed: until it changes, Backspace takes that back. */
  private turned: Node | undefined;
  /** Several lines that were pasted, until the next change: they may be code. */
  private pasted: { doc: Node; from: number; to: number } | undefined;
  /** Keys that became links, and those that stay text: turned back, there from the start, or the name of nothing. */
  private readonly linked = new Set<string>();
  private readonly kept = new Set<string>();

  /** `before`: the text of the comment that is edited. The keys and addresses in it stay what they are. */
  constructor(
    doc: CommentNode,
    private readonly options: CommentEditingOptions = {},
    before = "",
  ) {
    const node = commentSchema.nodeFromJSON(doc);
    node.check();
    this.state = EditorState.create({ doc: node, plugins: [history()] });
    this.state = this.state.apply(this.state.tr.setSelection(TextSelection.atEnd(node)));
    this.follow();
    for (const { key } of this.keys()) if (before.includes(key)) this.kept.add(key);
  }

  toJSON(): CommentNode {
    return this.state.doc.toJSON() as CommentNode;
  }

  /** Whether nothing is in it: no text, not even a space, and no item. */
  get empty(): boolean {
    let empty = true;
    this.state.doc.descendants((node) => {
      if (node.isLeaf && node.type !== n.hardBreak) empty = false;
      return empty;
    });
    return empty;
  }

  /** The content itself: another one after each change to it, and after none else. */
  get version(): object {
    return this.state.doc;
  }

  get lines(): readonly CommentLine[] {
    const { doc } = this.state;
    if (this.shown?.doc === doc) return this.shown.lines;
    const lines: CommentLine[] = [];
    const visit = (parent: Node, quote: number, item?: CommentLine["item"]) =>
      parent.forEach((node, _offset, index) => {
        if (node.isTextblock) {
          lines.push({ ref: this.refs[lines.length]!.ref, node, quote, ...(item && { item: { ...item, first: item.first && index === 0 } }) });
        } else if (isList(node)) {
          node.forEach((entry, _at, position) =>
            visit(entry, quote, {
              list: node.type === n.bulletList ? "bullet" : "ordered",
              depth: (item?.depth ?? -1) + 1,
              number: Number(node.attrs.start ?? 1) + position,
              first: true,
            }),
          );
        } else visit(node, quote + 1, item && { ...item, first: false });
      });
    visit(doc, 0);
    this.shown = { doc, lines };
    return lines;
  }

  get selection(): CommentRange {
    const { $from, $to } = this.state.selection;
    return { from: this.pointAt($from), to: this.pointAt($to) };
  }

  get canUndo() {
    return undoDepth(this.state) > 0;
  }
  get canRedo() {
    return redoDepth(this.state) > 0;
  }

  /** What the text at the selection is, and what is typed there will be. */
  get active(): CommentActive {
    const { selection, storedMarks, doc } = this.state;
    const { $from, empty, from, to } = selection;
    const has = (name: keyof typeof marks) => {
      if (empty) return !!m[name].isInSet(name === "link" ? $from.marksAcross($from) ?? $from.marks() : (storedMarks ?? $from.marks())) || (name === "link" && !!this.linkAt($from));
      let [some, all] = [false, true];
      doc.nodesBetween(from, to, (node, _pos, parent) => {
        if (!node.isInline || !parent?.type.allowsMarkType(m[name]) || node.type === n.commentFile) return;
        some = true;
        if (!m[name].isInSet(node.marks)) all = false;
      });
      return some && all;
    };
    // The innermost first.
    const around = Array.from({ length: $from.depth }, (_, index) => $from.node($from.depth - index));
    const list = around.find(isList)?.type;
    return {
      bold: has("bold"),
      italic: has("italic"),
      code: has("code"),
      link: has("link"),
      bullet: list === n.bulletList,
      ordered: list === n.orderedList,
      quote: around.some(({ type }) => type === n.blockquote),
      codeBlock: $from.parent.type === n.codeBlock,
    };
  }

  /** Whether a place exists. */
  has({ block, offset }: CommentPoint): boolean {
    const line = this.lines.find(({ ref }) => ref === block);
    return !!line && Number.isInteger(offset) && offset >= 0 && offset <= line.node.content.size;
  }

  /** The person moved the caret or selected something. What was turned on for the next letters ends with it. */
  select(range: CommentRange) {
    const selection = this.selectionOf(range);
    if (!selection.eq(this.state.selection)) this.dispatch(this.state.tr.setSelection(selection));
  }

  // Typing

  /** Text in place of a range. U+2028 begins a new line, as Shift-Return does, and so does a newline character. */
  type(range: CommentRange, text: string) {
    this.select(range);
    text.split(LINE).forEach((piece, index) => {
      if (index) this.newline();
      if (!piece && (index || this.state.selection.empty)) return;
      const tr = this.state.tr;
      this.dispatch(piece ? tr.insertText(piece) : tr.deleteSelection());
      this.turnTyped();
    });
  }

  delete(range: CommentRange) {
    this.select(range);
    const { selection } = this.state;
    // Right after a sign became formatting or a key a link, Backspace gives back what was typed.
    if (this.turned === this.state.doc && selection.to - selection.from === 1) return void this.undo();
    if (!selection.empty) this.dispatch(this.state.tr.deleteSelection());
  }

  /** Shift-Return: a new line, in a list one of the same entry. */
  newline() {
    this.run((state, dispatch) => (state.selection.$from.parent.type.spec.code ? newlineInCode(state, dispatch) : keepingMarks(splitBlock)(state, dispatch)));
  }

  /** Return where it does not send the comment: another entry, another line of a quote or of code, and out of it on an empty one. */
  enter(at: CommentPoint) {
    this.select({ from: at, to: at });
    const { $from } = this.state.selection;
    if ($from.parent.type.spec.code) {
      const last = $from.parentOffset === $from.parent.content.size && $from.parent.textContent.endsWith("\n\n");
      if (!last) return void this.run(newlineInCode);
      this.dispatch(this.state.tr.delete($from.pos - 2, $from.pos));
      return void this.run(exitCode);
    }
    if (this.fence()) return;
    this.run(keepingMarks(chainCommands(splitListItem(n.listItem), createParagraphNear, liftEmptyBlock, splitBlock)));
  }

  /** "```" on a line of its own, and Return: a block of code. Whether there was one. */
  fence(): boolean {
    if (this.options.plain) return false;
    const { $from, empty } = this.state.selection;
    const [sign, language] = FENCE.exec(empty && $from.parentOffset === $from.parent.content.size ? textOf($from.parent) : "") ?? [];
    if (sign === undefined) return false;
    return this.replacingSign($from, sign.length, setBlockType(n.codeBlock, { language: language ?? null }));
  }

  /** Backspace at the start of a line. */
  joinBackward(at: CommentPoint) {
    this.select({ from: at, to: at });
    if (this.turned === this.state.doc) return void this.undo();
    const { $from } = this.state.selection;
    if ($from.parent.type.spec.code && (!$from.parent.content.size || $from.pos === 1)) return void this.run(setBlockType(n.paragraph));
    if ($from.depth > 1 && $from.node(-1).type === n.listItem && $from.index(-1) === 0) return void this.run(liftListItem(n.listItem));
    this.run(joinBackward);
  }

  /** Forward delete at the end of a line. */
  joinForward(at: CommentPoint) {
    this.select({ from: at, to: at });
    this.run(joinForward);
  }

  /** Tab and Shift-Tab: the depth of an entry, or two spaces at the start of each line of code. */
  indent(range: CommentRange, more: boolean) {
    this.select(range);
    const { $from, $to } = this.state.selection;
    if (!$from.parent.type.spec.code) return void this.run(more ? sinkListItem(n.listItem) : liftListItem(n.listItem));
    if ($from.parent !== $to.parent) return;
    if (more && $from.pos === $to.pos) return void this.dispatch(this.state.tr.insertText("  "));
    const start = $from.start();
    const text = $from.parent.textContent;
    const tr = this.state.tr;
    for (let at = text.slice(0, $from.parentOffset).lastIndexOf("\n") + 1; ; at = text.indexOf("\n", at) + 1) {
      const place = tr.mapping.map(start + at);
      if (more) tr.insertText("  ", place);
      else tr.delete(place, place + /^ {0,2}/.exec(text.slice(at))![0].length);
      const next = text.indexOf("\n", at);
      if (next < 0 || next >= $to.parentOffset) break;
    }
    if (tr.docChanged) this.dispatch(tr);
  }

  /** Below a block of code. */
  leaveCode(at: CommentPoint) {
    this.select({ from: at, to: at });
    this.run(exitCode);
  }

  // Formatting

  /** On a selection, or for what is typed next. */
  mark(range: CommentRange, mark: CommentMark) {
    if (this.options.plain) return;
    this.select(range);
    this.run(toggleMark(m[mark], null, { removeWhenPresent: false }));
  }

  /**
   * The selection as a link, or none any more (null). Without a selection the link the caret is in gets the address, or
   * `words` are put in as one.
   */
  link(range: CommentRange, href: string | null, words = href ?? "") {
    if (this.options.plain) return;
    this.select(range);
    const { selection } = this.state;
    const tr = closeHistory(this.state.tr);
    const { from, to } = selection.empty ? (this.linkAt(selection.$from) ?? selection) : selection;
    if (from !== to) {
      tr.removeMark(from, to, m.link);
      if (href) tr.addMark(from, to, m.link.create({ href }));
    } else if (href && words && !selection.$from.parent.type.spec.code) {
      const link = m.link.create({ href });
      tr.replaceSelectionWith(commentSchema.text(words, link.addToSet(selection.$from.marks())), false);
    }
    if (tr.docChanged) this.dispatch(tr);
  }

  /** A list, a quote or a block of code made of the lines that are selected, or taken away from them. */
  format(range: CommentRange, format: CommentFormatting) {
    if (this.options.plain) return;
    this.select(range);
    this.dispatch(closeHistory(this.state.tr));
    if (format === "codeBlock") return this.toggleCode();
    if (format === "quote") {
      const { $from, $to } = this.state.selection;
      const inside = $from.blockRange($to, ({ type }) => type === n.blockquote);
      if (!inside) return void this.run(wrapIn(n.blockquote));
      const target = liftTarget(inside);
      if (target !== null) this.dispatch(this.state.tr.lift(inside, target));
      return;
    }
    this.toggleList(listType(format));
  }

  private toggleList(type: typeof n.bulletList) {
    const { $from, $to } = this.state.selection;
    const range = $from.blockRange($to);
    if (!range) return;
    let depth = range.depth;
    while (depth > 0 && !isList(range.$from.node(depth))) depth--;
    if (depth && range.depth - depth <= 1) {
      const list = range.$from.node(depth);
      if (list.type === type) return void this.run(liftListItem(n.listItem));
      const at = range.$from.before(depth);
      return this.dispatch(joinLists(this.state.tr.setNodeMarkup(at, type), at));
    }
    // Code is no line of a list.
    if (!wrapInList(type)(this.state)) this.run(setBlockType(n.paragraph));
    this.run((state, dispatch) =>
      wrapInList(type)(state, dispatch && ((tr) => dispatch(joinLists(tr, tr.selection.$from.before(outerList(tr.selection.$from) || 1))))),
    );
  }

  private toggleCode() {
    const { state } = this;
    const { $from, $to } = state.selection;
    const tr = state.tr;
    if ($from.parent.type === n.codeBlock) {
      const start = $from.before();
      tr.replaceWith(start, $from.after(), linesOf($from.parent.textContent));
      tr.setSelection(TextSelection.near(tr.doc.resolve(Math.min(start + 1, tr.doc.content.size))));
      return this.dispatch(tr);
    }
    let range = $from.blockRange($to);
    while (range && !range.parent.canReplaceWith(range.startIndex, range.endIndex, n.codeBlock))
      range = range.depth ? new NodeRange($from, $to, range.depth - 1) : null;
    if (!range) return;
    // As it reads, but for a link to a page: its address, since its title isn't for everybody.
    const text = state.doc.textBetween(range.start, range.end, "\n", ({ type, attrs }) =>
      type === n.hardBreak ? "\n" : type === n.userMention ? `@${attrs.name}` : type === n.pageLink ? (this.options.pageAddress?.(attrs.pageId) ?? "") : "",
    );
    // Its files can't be in it, so they come after it.
    const files: Node[] = [];
    state.doc.nodesBetween(range.start, range.end, (node) => void (node.type === n.commentFile && files.push(node)));
    tr.replaceWith(range.start, range.end, [n.codeBlock.create(null, text ? commentSchema.text(text) : null), ...(files.length ? [n.paragraph.create(null, files)] : [])]);
    this.dispatch(tr.setSelection(TextSelection.create(tr.doc, range.start + 1 + text.length)));
  }

  // What is put in

  /** Text that was pasted or dropped: a line for each of its lines, with the spaces before it. */
  paste(range: CommentRange, text: string) {
    this.select(range);
    const { selection } = this.state;
    const value = text.replace(/\r\n?|[\u2028\u2029]/g, "\n");
    if (selection.$from.parent.type.spec.code) return void (value && this.dispatch(this.state.tr.insertText(value)));
    const address = value.trim();
    const pageId = this.options.page?.(address);
    if (pageId && selection.empty && !this.options.plain) return this.insert(range, "pageLink", { pageId });
    const [found] = (!this.options.plain && this.options.addresses?.(address)) || [];
    // An address over words: those become the link.
    if (found && found.from === 0 && found.to === address.length && !selection.empty) return this.link(range, found.href);
    const lines = value.replace(/\n$/, "").split("\n");
    const marks = selection.$from.marks();
    this.replace(new Slice(Fragment.from(lines.map((line) => n.paragraph.create(null, this.withLinks(line, marks)))), 1, 1));
  }

  /** Text whose addresses are links. */
  private withLinks(text: string, marks: readonly Mark[]): Node[] {
    if (this.options.plain) return text ? [commentSchema.text(text, marks)] : [];
    const parts: Node[] = [];
    let at = 0;
    const put = (to: number, marks: readonly Mark[]) => {
      if (at < to) parts.push(commentSchema.text(text.slice(at, to), marks));
      at = to;
    };
    for (const { from, to, href } of this.options.addresses?.(text) ?? []) {
      put(from, marks);
      put(to, m.link.create({ href }).addToSet(marks));
    }
    put(text.length, marks);
    return parts;
  }

  /** Content with its structure, cut open at its ends. Whether it could be put in. */
  pasteNodes(range: CommentRange, content: CommentNode[], openStart: number, openEnd: number): boolean {
    this.select(range);
    if (this.state.selection.$from.parent.type.spec.code || this.options.plain) return false;
    try {
      const fragment = Fragment.fromJSON(commentSchema, content);
      fragment.forEach((node) => node.check());
      const deepest = Slice.maxOpen(fragment, false);
      this.replace(new Slice(fragment, Math.min(openStart, deepest.openStart), Math.min(openEnd, deepest.openEnd)));
      return true;
    } catch {
      return false;
    }
  }

  private replace(slice: Slice) {
    const { from } = this.state.selection;
    this.dispatch(closeHistory(this.state.tr).replaceSelection(slice));
    const { doc, selection } = this.state;
    let [lines, code] = [0, false];
    doc.nodesBetween(from, selection.to, (node) => {
      if (node.isTextblock) lines++;
      if (node.type.spec.code) code = true;
    });
    if (lines > 1 && !code) this.pasted = { doc, from, to: selection.to };
  }

  /** Whether several lines were just pasted, which `pastedToCode` makes a block of code. */
  get pastedLines(): boolean {
    return this.pasted?.doc === this.state.doc && !this.options.plain;
  }

  pastedToCode() {
    if (!this.pasted || !this.pastedLines) return;
    const { doc, from, to } = this.pasted;
    this.dispatch(this.state.tr.setSelection(TextSelection.between(doc.resolve(from), doc.resolve(to))));
    this.dispatch(closeHistory(this.state.tr));
    this.toggleCode();
  }

  copy({ from, to }: CommentRange): CopiedNodes | undefined {
    const { content, openStart, openEnd } = this.state.doc.slice(this.at(from), this.at(to));
    return content.size ? { content: content.toJSON() as CommentNode[], openStart, openEnd } : undefined;
  }

  /** Somebody or a page, with `after` behind it. */
  insert(range: CommentRange, name: "userMention" | "pageLink", attrs: Record<string, unknown>, after = "") {
    this.select(range);
    const { selection } = this.state;
    if (selection.$from.parent.type.spec.code) return;
    const marks = (selection.empty ? selection.$from.marks() : (selection.$from.marksAcross(selection.$to) ?? [])).filter(({ type }) => type !== m.link);
    const tr = closeHistory(this.state.tr).replaceSelectionWith(n[name].create(attrs, null, marks), false);
    if (after) tr.insertText(after);
    this.dispatch(tr);
  }

  /** Puts files where the caret is; behind the block of code if that is in one. */
  insertFiles(keys: readonly string[]) {
    const { $from } = this.state.selection;
    const tr = closeHistory(this.state.tr);
    if (!$from.parent.type.spec.code) tr.deleteSelection();
    const place = tr.selection.$to;
    const nodes = keys.map((key) => n.commentFile.create({ key }));
    if (place.parent.type.spec.code) {
      tr.insert(place.after(), n.paragraph.create(null, nodes));
      this.dispatch(tr.setSelection(TextSelection.create(tr.doc, place.after() + 1 + nodes.length)));
    } else {
      tr.insert(place.pos, nodes);
      this.dispatch(tr.setSelection(TextSelection.create(tr.doc, place.pos + nodes.length)));
    }
  }

  /** The files in the text, each once. */
  get files(): string[] {
    const found = new Set<string>();
    this.state.doc.descendants((node) => void (node.type === n.commentFile && found.add(String(node.attrs.key))));
    return [...found];
  }

  removeFile(key: string) {
    const tr = closeHistory(this.state.tr);
    this.state.doc.descendants((node, pos) => void (node.type === n.commentFile && node.attrs.key === key && tr.delete(tr.mapping.map(pos), tr.mapping.map(pos + 1))));
    if (tr.docChanged) this.dispatch(tr);
  }

  // Undo

  undo(): boolean {
    const done = this.run(undo);
    // An undo gave the key back: it stays text wherever it is.
    if (done) for (const { key } of this.keys()) if (this.linked.has(key)) this.kept.add(key);
    return done;
  }
  redo = (): boolean => this.run(redo);

  // Keys of items

  /**
   * The keys (WEB-12) that may become links. One with the caret right behind it may still grow; `sending`: nothing more
   * comes.
   */
  writtenKeys(sending = false): string[] {
    if (this.options.plain) return [];
    const { from, empty } = this.state.selection;
    return [...new Set(this.keys().flatMap(({ key, to }) => (this.kept.has(key) || (!sending && empty && from === to) ? [] : [key])))];
  }

  /** Links in place of keys, in a step of their own: `pageOf` says which page one names, or null for one that names nothing here. */
  linkKeys(pageOf: ReadonlyMap<string, string | null>, sending = false): boolean {
    const { from: caret, empty } = this.state.selection;
    const tr = closeHistory(this.state.tr);
    for (const { key, from, to } of this.keys().reverse()) {
      const pageId = pageOf.get(key);
      if (pageId === null) this.kept.add(key);
      if (!pageId || this.kept.has(key) || (!sending && empty && caret === to)) continue;
      const around = tr.doc.resolve(from).marksAcross(tr.doc.resolve(to)) ?? undefined;
      tr.replaceWith(from, to, n.pageLink.create({ pageId }, null, around));
      this.linked.add(key);
    }
    if (!tr.docChanged) return false;
    this.dispatch(tr);
    this.dispatch(closeHistory(this.state.tr));
    this.turned = this.state.doc;
    return true;
  }

  private keys() {
    const found: { key: string; from: number; to: number }[] = [];
    this.state.doc.descendants((node, pos) => {
      if (!node.isTextblock) return true;
      if (node.type.spec.code) return false;
      for (const { 0: key, index } of textOf(node).matchAll(WRITTEN_KEY)) {
        // "covid-19" and the like, all in small letters, are words. In code and in a link a key stays what it is.
        let plain = /[A-Z]/.test(key);
        node.nodesBetween(index, index + key.length, (part) => {
          if (!part.isText || part.marks.some(({ type }) => type === m.link || type === m.code)) plain = false;
        });
        if (plain) found.push({ key, from: pos + 1 + index, to: pos + 1 + index + key.length });
      }
      return false;
    });
    return found;
  }

  // What was typed

  /** Formatting written as signs, right after its last character: "**bold** ", "- ", "> ", "```", and an address before a space. */
  private turnTyped() {
    const { $from, empty } = this.state.selection;
    const { parent } = $from;
    if (!empty || parent.type.spec.code || this.options.plain) return;
    const before = parent.textBetween(0, $from.parentOffset, undefined, LEAF);
    if (parent.type === n.paragraph) {
      const list = TYPED_LIST.exec(before);
      const plainLine = $from.depth < 2 || $from.node(-1).type !== n.listItem || $from.index(-1) > 0;
      if (list && plainLine) {
        const start = list[1] === undefined ? undefined : Number(list[1]);
        return void this.turnSign($from, before.length, (state, dispatch) =>
          wrapInList(start === undefined ? n.bulletList : n.orderedList, start === undefined ? null : { start })(
            state,
            dispatch && ((tr) => dispatch(joinLists(tr, tr.selection.$from.before(outerList(tr.selection.$from) || 1), start))),
          ),
        );
      }
      if (TYPED_QUOTE.test(before)) return void this.turnSign($from, before.length, wrapIn(n.blockquote));
      const code = TYPED_CODE.exec(before);
      if (code) return void this.turnSign($from, before.length, setBlockType(n.codeBlock, { language: code[1] ?? null }));
    }
    for (const mark of ["bold", "italic", "code"] as const) {
      const [sign, words] = TYPED_MARKS[mark].exec(before) ?? [];
      if (!sign || !words) continue;
      const [from, to] = [$from.pos - sign.length, $from.pos];
      const width = (sign.length - words.length) / 2;
      // Signs inside code are text.
      if (this.state.doc.rangeHasMark(from, to, m.code)) return;
      const tr = closeHistory(this.state.tr);
      tr.delete(to - width, to).delete(from, from + width);
      tr.addMark(from, from + words.length, m[mark].create()).removeStoredMark(m[mark]);
      return this.turn(tr);
    }
    if (/\s$/.test(before)) {
      const tr = closeHistory(this.state.tr);
      const word = /\S+\s$/.exec(before);
      if (word) this.linkAddresses(tr, $from.pos - word[0].length, $from.pos);
      if (tr.docChanged) this.dispatch(tr);
    }
  }

  private turn(tr: Transaction) {
    this.dispatch(tr);
    this.dispatch(closeHistory(this.state.tr));
    this.turned = this.state.doc;
  }

  private turnSign(at: ResolvedPos, length: number, command: Command) {
    if (!this.replacingSign(at, length, command)) return;
    this.dispatch(closeHistory(this.state.tr));
    this.turned = this.state.doc;
  }

  /** Takes a sign off the start of a line and does something with the line, in one step. */
  private replacingSign(at: ResolvedPos, length: number, command: Command): boolean {
    const tr = closeHistory(this.state.tr).delete(at.start(), at.start() + length);
    const done = command(this.state.apply(tr), (made) => {
      for (const step of made.steps) tr.step(step);
      tr.setSelection(Selection.fromJSON(tr.doc, made.selection.toJSON()));
    });
    if (done) this.dispatch(tr);
    return done;
  }

  /** Makes links of the addresses between two places that are no links yet. */
  private linkAddresses(tr: Transaction, from: number, to: number) {
    tr.doc.nodesBetween(from, Math.min(to, tr.doc.content.size), (node, pos, parent) => {
      if (!node.isText || parent?.type.spec.code || node.marks.some(({ type }) => type === m.link || type === m.code)) return;
      for (const { from: start, to: end, href } of this.options.addresses?.(node.text!) ?? [])
        if (pos + start >= from && pos + end <= to) tr.addMark(pos + start, pos + end, m.link.create({ href }));
    });
  }

  // Places

  private linkAt($at: ResolvedPos): { from: number; to: number } | undefined {
    const { parent, parentOffset } = $at;
    const near = [parent.childAfter(parentOffset), parent.childBefore(parentOffset)].find(({ node }) => node && m.link.isInSet(node.marks));
    if (!near?.node) return undefined;
    const link = m.link.isInSet(near.node.marks)!;
    const same = (index: number) => index >= 0 && index < parent.childCount && link.isInSet(parent.child(index).marks);
    let [first, last] = [near.index, near.index];
    while (same(first - 1)) first--;
    while (same(last + 1)) last++;
    let from = $at.start();
    for (let index = 0; index < first; index++) from += parent.child(index).nodeSize;
    let to = from;
    for (let index = first; index <= last; index++) to += parent.child(index).nodeSize;
    return { from, to };
  }

  /** The address of the link at the selection. */
  get address(): string | undefined {
    const { $from, from, to } = this.state.selection;
    const link = from === to ? this.linkAt($from) : { from, to };
    let href: string | undefined;
    if (link) this.state.doc.nodesBetween(link.from, link.to, (node) => void (href ??= m.link.isInSet(node.marks)?.attrs.href as string | undefined));
    return href;
  }

  private selectionOf({ from, to }: CommentRange): Selection {
    return TextSelection.between(this.state.doc.resolve(this.at(from)), this.state.doc.resolve(this.at(to)));
  }

  private at({ block, offset }: CommentPoint): number {
    const line = this.refs.find(({ ref }) => ref === block);
    if (!line) throw new RangeError("No such line");
    return line.at + offset;
  }

  private pointAt($at: ResolvedPos): CommentPoint {
    const start = $at.parent.isTextblock ? $at.start() : TextSelection.near($at).$from.start();
    return { block: this.refs.find(({ at }) => at === start)!.ref, offset: $at.parent.isTextblock ? $at.parentOffset : 0 };
  }

  private run(command: Command): boolean {
    return command(this.state, (tr) => this.dispatch(tr));
  }

  private dispatch(tr: Transaction) {
    const { doc } = this.state;
    this.state = this.state.apply(tr);
    if (this.state.doc !== doc) this.follow(tr);
  }

  /** The line each line of the document was before: the one whose start is still the start of one. */
  private follow(tr?: Transaction) {
    const before = new Map<number, string>();
    if (tr) {
      for (const { ref, at } of this.refs) {
        const { pos, deletedAcross } = tr.mapping.mapResult(at, -1);
        if (!deletedAcross && !before.has(pos)) before.set(pos, ref);
      }
    }
    this.refs = [];
    this.state.doc.descendants((node, pos) => {
      if (!node.isTextblock) return true;
      this.refs.push({ at: pos + 1, ref: before.get(pos + 1) ?? `line-${++this.made}` });
      return false;
    });
  }
}

/** What is typed after it goes on in bold, if it was in bold. */
const keepingMarks =
  (command: Command): Command =>
  (state, dispatch) =>
    command(
      state,
      dispatch &&
        ((tr) => {
          const { $from, $to } = state.selection;
          const marks: readonly Mark[] | null = state.storedMarks ?? ($to.parentOffset ? $from.marks() : null);
          if (marks) tr.ensureMarks(marks.filter(({ type }) => type !== m.link));
          dispatch(tr);
        }),
    );

/** The depth of the innermost list around a place. */
function outerList($at: ResolvedPos): number {
  let depth = $at.depth;
  while (depth > 0 && !isList($at.node(depth))) depth--;
  return depth;
}

/** The list at a place with the one right before and the one right after it, if they are of its kind and go on in its numbers. */
function joinLists(tr: Transaction, at: number, start?: number): Transaction {
  const list = tr.doc.nodeAt(at);
  if (!list || !isList(list)) return tr;
  const [previous, end] = [tr.doc.resolve(at).nodeBefore, at + list.nodeSize];
  const next = tr.doc.resolve(end).nodeAfter;
  if (next?.type === list.type && canJoin(tr.doc, end)) tr.join(end);
  const follows = start === undefined || (previous && Number(previous.attrs.start) + previous.childCount === start);
  if (previous?.type === list.type && follows && canJoin(tr.doc, at)) tr.join(at);
  return tr;
}

const linesOf = (text: string) => text.split("\n").map((line) => n.paragraph.create(null, line ? commentSchema.text(line) : null));
