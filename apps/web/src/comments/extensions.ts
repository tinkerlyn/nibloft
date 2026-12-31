import { Extension, getChangedRanges, Mark, markInputRule, Node, type AnyExtension, type Editor } from "@tiptap/core";
import Link from "@tiptap/extension-link";
import { Placeholder } from "@tiptap/extensions";
import { closeHistory } from "@tiptap/pm/history";
import { Fragment, NodeRange, Slice, type Node as PMNode } from "@tiptap/pm/model";
import { Plugin, TextSelection, type EditorState, type Transaction } from "@tiptap/pm/state";
import StarterKit from "@tiptap/starter-kit";
import { LINK_LOOKUP_MAX, type KeyedItem } from "@nibloft/shared";
import { commentHref, commentPageId } from "@nibloft/shared/comment-format";
import { NOT_AN_EDIT } from "../editor/blockAttrs";
import { afterLink, finishedKeys, keysIn, whenComposed } from "../editor/keyLinks";
import { PageLink, UserMention } from "../editor/nodes";
import type { PageTitleLookup } from "../editor/pageLinks";
import { filesIn } from "./pastedFiles";

/**
 * The marks of a comment, apart from Tiptap's. What is typed becomes one where the text would be read as one: "2 * 3 * 4",
 * `__init__` and a pasted "*" stay as they are. And code goes with the others: it can be bold, or in a link.
 */
const mark = (name: string, tag: string, key: string, tags: string[], typed: RegExp) =>
  Mark.create({
    name,
    excludes: "",
    code: name === "code",
    exitable: name === "code",
    parseHTML: () => tags.map((tag) => ({ tag })),
    renderHTML: () => [tag, 0],
    addKeyboardShortcuts() {
      return { [`Mod-${key}`]: () => this.editor.commands.toggleMark(name) };
    },
    addInputRules() {
      return [markInputRule({ find: typed, type: this.type })];
    },
  });
const Bold = mark("bold", "strong", "b", ["strong", "b"], /(?<!\*)\*\*(?!\s)([^*]*[^*\s])\*\*$/);
const Italic = mark("italic", "em", "i", ["em", "i"], /(?<![*\w])\*(?!\s)([^*]*[^*\s])\*$/);
const Code = mark("code", "code", "e", ["code"], /(?<!`)`([^`]+)`$/);

/**
 * A picture or a file of the comment, known by its key in files.ts. From what is pasted, only one of the same comment is taken
 * (`mine`), moved within it: a picture of a web page would be loaded from there for everybody who reads the comment. Pasted
 * and dropped files come through `CommentPaste`.
 */
export const CommentFileNode = Node.create<{ mine: (key: string) => boolean }>({
  name: "commentFile",
  group: "inline",
  inline: true,
  atom: true,
  marks: "",
  addOptions: () => ({ mine: () => false }),
  addAttributes: () => ({ key: { default: "", rendered: false } }),
  parseHTML() {
    const key = (el: HTMLElement) => el.getAttribute("data-file-key") ?? "";
    return [{ tag: "span[data-file-key]", getAttrs: (el) => this.options.mine(key(el)) && { key: key(el) } }];
  },
  renderHTML: ({ node }) => ["span", { "data-file-key": node.attrs.key as string }],
});

/** The keys of the files in a text, each once. */
export function filesInDocument(doc: PMNode): string[] {
  const found = new Set<string>();
  doc.descendants((node) => void (node.type.name === "commentFile" && found.add(node.attrs.key as string)));
  return [...found];
}

/** Puts files where the caret is, or where they were dropped; behind the block of code if that is in one. */
export function insertCommentFiles(editor: Editor, fileKeys: string[], at?: number) {
  const { state, view } = editor;
  const { commentFile, paragraph } = state.schema.nodes;
  const tr = closeHistory(state.tr);
  if (at === undefined && !state.selection.$from.parent.type.spec.code) tr.deleteSelection();
  const place = tr.doc.resolve(at ?? tr.selection.to);
  const nodes = fileKeys.map((key) => commentFile!.create({ key }));
  let caret: number;
  if (place.parent.inlineContent && !place.parent.type.spec.code) {
    tr.insert(place.pos, nodes);
    caret = place.pos + nodes.length;
  } else {
    const after = place.depth ? place.after() : place.pos;
    tr.insert(after, paragraph!.create(null, nodes));
    caret = after + 1 + nodes.length;
  }
  view.dispatch(tr.setSelection(TextSelection.create(tr.doc, caret)).scrollIntoView());
  view.focus();
}

/** What a comment can hold: the blocks and marks of `@nibloft/shared/comment-format`, and nothing else. */
export const commentSchema = (
  options: { source?: string; titleFor?: PageTitleLookup; placeholder?: string; before?: string; file?: AnyExtension } = {},
): AnyExtension[] => [
  StarterKit.configure({
    heading: false,
    horizontalRule: false,
    strike: false,
    underline: false,
    dropcursor: false,
    gapcursor: false,
    bold: false,
    italic: false,
    code: false,
    link: false,
  }),
  Bold,
  Italic,
  Code,
  Link.configure({
    openOnClick: false,
    autolink: true,
    markdownLinks: true,
    defaultProtocol: "https",
    isAllowedUri: (href) => !!commentHref(href),
    // "main.rs" and "README.md" are names of files here, though they could be addresses.
    // One that was there before stays what it is, as a key does.
    shouldAutoLink: (address) => /^https?:\/\//i.test(address) && !options.before?.includes(address),
    HTMLAttributes: { rel: "noopener noreferrer nofollow", target: "_blank" },
  }),
  PageLink.configure({ source: options.source, titleFor: options.titleFor }),
  UserMention,
  options.file ?? CommentFileNode,
  Placeholder.configure({ placeholder: options.placeholder ?? "" }),
];

export interface CommentKeyOptions {
  onSubmit: () => void;
  onCancel: () => void;
}

/** A paragraph of the comment itself, not in a list or a quote. */
const inPlainLine = ({ selection: { $from } }: EditorState) => $from.depth === 1 && $from.parent.type.name === "paragraph";

/** Enter sends, as it always did; in a list, a quote and code it goes on there. Shift+Enter begins a new line, and Mod+Enter sends from anywhere. */
export const CommentKeys = Extension.create<CommentKeyOptions>({
  name: "commentKeys",
  priority: 1000,
  addOptions: () => ({ onSubmit: () => {}, onCancel: () => {} }),
  addKeyboardShortcuts() {
    const submit = () => {
      this.options.onSubmit();
      return true;
    };
    return {
      "Mod-Enter": submit,
      Enter: ({ editor: { state } }) => {
        // "```" and Enter begin a block of code.
        if (!inPlainLine(state) || (state.selection.empty && /^```[a-z]*$/.test(state.selection.$from.parent.textContent))) return false;
        return submit();
      },
      "Shift-Enter": ({ editor }) => (editor.isActive("codeBlock") ? editor.commands.newlineInCode() : editor.commands.splitBlock({ keepMarks: true })),
      "Mod-Alt-c": ({ editor }) => toggleCodeBlock(editor),
      Escape: () => {
        this.options.onCancel();
        return true;
      },
    };
  },
});

/** Makes the lines that are selected one block of code, or lines again of the block the caret is in. */
export function toggleCodeBlock(editor: Editor): boolean {
  const { state } = editor;
  const { $from, $to } = state.selection;
  const { codeBlock, paragraph } = state.schema.nodes;
  // Undone by itself, also right after what was pasted.
  const tr = closeHistory(state.tr).setMeta("preventAutolink", true);
  if ($from.parent.type === codeBlock) {
    const start = $from.before();
    const lines = $from.parent.textContent.split("\n").map((text) => paragraph!.create(null, text ? state.schema.text(text) : null));
    tr.replaceWith(start, $from.after(), lines);
    tr.setSelection(TextSelection.near(tr.doc.resolve(Math.min(start + 1, tr.doc.content.size))));
  } else {
    let range = $from.blockRange($to);
    while (range && !range.parent.canReplaceWith(range.startIndex, range.endIndex, codeBlock!))
      range = range.depth ? new NodeRange($from, $to, range.depth - 1) : null;
    if (!range) return false;
    // As it reads, but for a link to a page: its address, since its title isn't for everybody.
    const text = state.doc.textBetween(range.start, range.end, "\n", (leaf) =>
      leaf.type.name === "hardBreak"
        ? "\n"
        : leaf.type.name === "userMention"
          ? `@${leaf.attrs.name}`
          : leaf.attrs.pageId
            ? `${location.origin}/page/${leaf.attrs.pageId}`
            : (leaf.attrs.title ?? ""),
    );
    // Its files can't be in it, so they come after it.
    const files: PMNode[] = [];
    state.doc.nodesBetween(range.start, range.end, (node) => void (node.type.name === "commentFile" && files.push(node)));
    tr.replaceWith(range.start, range.end, [codeBlock!.create(null, text ? state.schema.text(text) : null), ...(files.length ? [paragraph!.create(null, files)] : [])]);
    tr.setSelection(TextSelection.create(tr.doc, range.start + 1 + text.length));
  }
  editor.view.dispatch(tr.scrollIntoView());
  editor.view.focus();
  return true;
}

/** Lines pasted a moment ago, which a click makes a block of code: an error message, most often. */
interface Pasted {
  from: number;
  to: number;
}

export interface CommentPasteOptions {
  onFiles: (files: File[], at?: number) => void;
}

export const CommentPaste = Extension.create<CommentPasteOptions, { lines: Pasted | null }>({
  name: "commentPaste",
  addOptions: () => ({ onFiles: () => {} }),
  addStorage: () => ({ lines: null }),
  onTransaction({ transaction: tr }) {
    if (tr.docChanged) this.storage.lines = pastedLines(tr);
  },
  addProseMirrorPlugins() {
    const { editor, options } = this;
    return [
      new Plugin({
        props: {
          handleDrop(view, event, _slice, moved) {
            const files = moved ? [] : filesIn(event.dataTransfer);
            if (!files.length) return false;
            options.onFiles(files, view.posAtCoords({ left: event.clientX, top: event.clientY })?.pos);
            return true;
          },
          // One paragraph for each line, the empty ones too, with the spaces before it.
          clipboardTextParser(text, _context, _plain, view) {
            const { schema } = view.state;
            const lines = text.replace(/\r\n?/g, "\n").replace(/\n$/, "").split("\n");
            return new Slice(Fragment.from(lines.map((line) => schema.nodes.paragraph!.create(null, line ? schema.text(line) : null))), 1, 1);
          },
          handlePaste(view, event) {
            const files = filesIn(event.clipboardData);
            if (files.length) {
              options.onFiles(files);
              return true;
            }
            const pageId = commentPageId(event.clipboardData?.getData("text/plain").trim() ?? "", location.origin);
            if (!pageId || !view.state.selection.empty || view.state.selection.$from.parent.type.spec.code) return false;
            return editor.commands.insertPageLink({ pageId });
          },
        },
      }),
    ];
  },
});

/** Null for one line, and for what went into code. */
function pastedLines(tr: Transaction): Pasted | null {
  if (!tr.getMeta("paste") && tr.getMeta("uiEvent") !== "paste") return null;
  const ranges = getChangedRanges(tr).map(({ newRange }) => newRange);
  const from = Math.min(...ranges.map((range) => range.from));
  const to = Math.min(Math.max(...ranges.map((range) => range.to)), tr.doc.content.size);
  let lines = 0;
  let code = false;
  tr.doc.nodesBetween(from, to, (node) => {
    if (node.isTextblock) lines++;
    if (node.type.spec.code) code = true;
  });
  return lines > 1 && !code ? { from, to } : null;
}

export function pastedToCode(editor: Editor): boolean {
  const { lines } = (editor.storage as unknown as { commentPaste: { lines: Pasted | null } }).commentPaste;
  if (!lines) return false;
  const { doc } = editor.state;
  editor.view.dispatch(editor.state.tr.setSelection(TextSelection.between(doc.resolve(lines.from), doc.resolve(lines.to))));
  return toggleCodeBlock(editor);
}

export interface CommentKeyLinkOptions {
  /** The page of the comment: it isn't linked to itself. */
  pageId: string;
  /** Text that was there before: a key in it stays as it is, as the comment did until now. */
  before: string;
  find: (keys: string[]) => Promise<KeyedItem[]>;
  onFound: (items: KeyedItem[]) => void;
}

interface CommentKeyLinkStorage {
  /** Keys that stay text: turned back by the writer, there from the start, or the name of nothing the writer can read. */
  kept: Set<string>;
  turned: Set<string>;
  /** The document as it was when a key last became a link: until it changes, Backspace gives the key back. */
  after: PMNode | null;
}

const keysInDocument = (doc: PMNode) => {
  const found: ReturnType<typeof keysIn> = [];
  doc.descendants((node, pos) => {
    if (node.isTextblock) found.push(...keysIn(node, pos + 1));
    return !node.isTextblock;
  });
  return found;
};

/**
 * Keys of items become links as in the text of a page (editor/keyLinks.ts), which does it for a text that several people
 * write at once. Here one person does: a key turned back into text stays text wherever it is in the comment.
 */
export const CommentKeyLinks = Extension.create<CommentKeyLinkOptions, CommentKeyLinkStorage>({
  name: "commentKeyLinks",
  priority: 1000,
  addOptions: () => ({ pageId: "", before: "", find: async () => [], onFound: () => {} }),
  addStorage: () => ({ kept: new Set(), turned: new Set(), after: null }),
  onCreate() {
    if (!this.options.before) return;
    for (const { key } of keysInDocument(this.editor.state.doc)) if (this.options.before.includes(key)) this.storage.kept.add(key);
  },
  onTransaction({ editor, transaction: tr }) {
    const { kept, turned } = this.storage;
    // An undo gave the key back.
    if (tr.getMeta("history$")) for (const { key } of keysInDocument(tr.doc)) if (turned.has(key)) kept.add(key);
    const written = finishedKeys(tr).map(({ key }) => key);
    void turnKeys(editor, this.options, this.storage, written);
  },
  addKeyboardShortcuts() {
    return {
      Backspace: ({ editor }) => editor.state.doc === this.storage.after && afterLink(editor.state) && editor.commands.undo(),
    };
  },
});

async function turnKeys(editor: Editor, options: CommentKeyLinkOptions, storage: CommentKeyLinkStorage, written: string[], sending = false) {
  const keys = [...new Set(written)].filter((key) => !storage.kept.has(key));
  for (let i = 0; i < keys.length; i += LINK_LOOKUP_MAX) {
    const asked = keys.slice(i, i + LINK_LOOKUP_MAX);
    // Offline, or refused: they stay text for now.
    const answer = await options.find(asked).catch(() => null);
    if (!answer) return;
    const found = new Map(answer.filter(({ page }) => page.id !== options.pageId).map((item) => [item.asked, item]));
    for (const key of asked) if (!found.has(key)) storage.kept.add(key);
    if (!found.size) continue;
    options.onFound([...found.values()]);
    whenComposed(editor, () => turn(editor, storage, found, sending));
  }
}

function turn(editor: Editor, storage: CommentKeyLinkStorage, found: Map<string, KeyedItem>, sending: boolean) {
  const { state } = editor;
  const link = state.schema.nodes.pageLink!;
  // A step of its own in the undo history.
  const tr = closeHistory(state.tr);
  const { from: caret, empty } = state.selection;
  for (const { key, from, to } of keysInDocument(state.doc).reverse()) {
    const item = found.get(key);
    // One with the caret at its end may still grow.
    if (!item || storage.kept.has(key) || (!sending && empty && caret === to)) continue;
    tr.replaceWith(from, to, link.create({ pageId: item.page.id }, null, state.doc.resolve(from).marksAcross(state.doc.resolve(to)) ?? undefined));
    storage.turned.add(key);
  }
  if (!tr.docChanged) return;
  editor.view.dispatch(tr.setMeta("preventAutolink", true).setMeta(NOT_AN_EDIT, true));
  editor.view.dispatch(closeHistory(editor.state.tr));
  storage.after = editor.state.doc;
}

/** A key at the very end becomes a link when the comment is sent. It doesn't wait long for that. */
export async function finishKeys(editor: Editor) {
  const extension = editor.extensionManager.extensions.find(({ name }) => name === "commentKeyLinks");
  if (!extension) return;
  const written = keysInDocument(editor.state.doc).map(({ key }) => key);
  const { commentKeyLinks: storage } = editor.storage as unknown as { commentKeyLinks: CommentKeyLinkStorage };
  await Promise.race([
    turnKeys(editor, extension.options as CommentKeyLinkOptions, storage, written, true),
    new Promise((resolve) => setTimeout(resolve, 3_000)),
  ]);
}
