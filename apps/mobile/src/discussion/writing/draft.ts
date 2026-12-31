import {
  addressesIn,
  CommentEditing,
  commentHref,
  commentOf,
  commentPageId,
  documentOf,
  isCommentPageId,
  type CommentActive,
  type CommentFormatting,
  type CommentMark,
  type CommentText,
} from "../../reuse/comments";
import { linkHref } from "../../reuse/content";
import { copyNodes, FRAGMENT_VERSION, type CopyRules } from "../../reuse/document";
import {
  characters,
  textEditBlock,
  type Acknowledgment,
  type Block,
  type Delivery,
  type Edit,
  type InputEvent,
  type Patch,
  type Refusal,
  type Selection,
  type Snapshot,
} from "../../document/input/protocol";
import { displayBlocks, displayOperations, type AtomLabel, type Splice } from "./display";
import { pastedNodes } from "./pasted";

/** What the comment being written needs of the account. */
export interface DraftOptions {
  readonly issuer: string;
  /** Whether the server takes comments with formatting. Without it new ones are lines of text and people named in them. */
  readonly formatting: boolean;
  readonly label: AtomLabel;
  readonly copying: CopyRules;
  /** The page a key (WEB-12) names, or null if it names none, or several. Undefined when nobody could say: asked again when it is sent. */
  pageOf?(key: string): Promise<string | null | undefined>;
}

/** The comment that is edited, or nothing for a new one. */
export interface DraftStart {
  readonly comment: CommentText;
  readonly names: ReadonlyMap<string, string>;
  /** Its files that have no place in its text: they come after it, so that they can be seen and taken out. */
  readonly files?: readonly string[];
}

/** What the bar and the Send button show. */
export interface DraftState {
  readonly empty: boolean;
  readonly active: CommentActive;
  /** Several lines were just pasted: they are offered to be code. */
  readonly pasted: boolean;
  readonly formatting: boolean;
  /** The pictures and files in the text. */
  readonly files: readonly string[];
  /** A file is being chosen or copied for it. Until it is there, the comment isn't sent: it would go without the file. */
  readonly adding: boolean;
  /** What could not be done, until it was seen. */
  readonly notice?: string;
}

/** The server's most of a comment's text, as it is stored. */
export const BODY_LIMIT = 10_000;
/** How long sending waits for the names of keys. */
const KEYS_WAIT = 3_000;

type Answer = { refused: Refusal } | { splice?: Splice };

/**
 * A comment while it is written. The text and its rules are `CommentEditing`'s; this shows them in the input view, which a
 * page's text has too, and does what the view asks for, in the order of the view's protocol. It outlives the view: a draft
 * is there again when its thread is chosen again.
 */
export class CommentDraft {
  private readonly editing: CommentEditing;
  private readonly before: string;
  private readonly forced: boolean;
  private revision = 0;
  private blocks: readonly Block[];
  private undoable = "";
  private send: ((delivery: Delivery) => void) | undefined;
  private readonly listeners = new Set<() => void>();
  private shown: DraftState;
  /** What each key was found to name. */
  private readonly found = new Map<string, string | null>();
  private readonly sought = new Map<string, Promise<void>>();
  private started: object;
  private readonly formatting: boolean;
  private adding = false;
  private notice?: string;

  constructor(
    private readonly options: DraftOptions,
    start?: DraftStart,
  ) {
    const { comment = { body: "", format: "plain" as const }, names, files = [] } = start ?? {};
    this.before = comment.body;
    // A server without this keeps the form a comment has.
    this.formatting = options.formatting || comment.format === "markdown";
    this.forced = !options.formatting && comment.format === "markdown";
    const origin = new URL(options.issuer).origin;
    const written = documentOf(comment, (id) => names?.get(id));
    const after = { type: "paragraph", content: files.map((key) => ({ type: "commentFile", attrs: { key } })) };
    this.editing = new CommentEditing(
      files.length ? { ...written, content: [...(written.content ?? []), after] } : written,
      {
        addresses: (text) => addressesIn(text).filter(({ href }) => !this.before.includes(href)),
        page: (address) => commentPageId(address, origin),
        pageAddress: options.copying.pageAddress,
        plain: !this.formatting,
      },
      this.before,
    );
    this.started = this.editing.version;
    this.blocks = this.display();
    this.shown = this.read();
  }

  /** Whether something was written since the start. */
  get changed(): boolean {
    return this.editing.version !== this.started;
  }
  /** Another one after each change to what is written. */
  get version(): object {
    return this.editing.version;
  }
  /** What it was at `version` is the comment now. */
  startAt(version: object) {
    this.started = version;
  }

  get snapshot(): Snapshot {
    return { revision: this.revision, blocks: this.blocks };
  }

  get selection(): Selection {
    return this.editing.selection;
  }

  /** The view that shows it from now on. */
  attach(send: (delivery: Delivery) => void): () => void {
    this.send = send;
    this.undoable = "";
    this.tellUndo();
    return () => {
      if (this.send === send) this.send = undefined;
    };
  }

  readonly subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };
  readonly state = (): DraftState => this.shown;

  /** An event of the view, unless it is one for the list "@" opens or for the app. */
  receive(event: InputEvent) {
    switch (event.type) {
      case "edits":
        this.send?.({ type: "acks", acks: this.apply(event.revision, event.edits) });
        this.after();
        break;
      case "selection": {
        const { revision, selection } = event.selectionIntent;
        if (revision !== this.revision || !this.has(selection)) return;
        this.editing.select(selection);
        this.after();
        break;
      }
      case "copy": {
        if (event.revision !== this.revision || !this.has(event.range)) return this.send?.({ type: "copied", id: event.id, stale: true });
        const nodes = this.formatting ? this.editing.copy(event.range) : undefined;
        // A page goes with its address, by which another server knows it, and a file is one of this comment alone: its name.
        const raw = nodes && { version: FRAGMENT_VERSION, ...nodes, content: this.toCopy(nodes.content) };
        this.send?.({ type: "copied", id: event.id, ...(raw && copyNodes(raw, this.options.copying)) });
        break;
      }
      case "resync":
        this.send?.({ type: "snapshot", snapshot: this.snapshot });
        break;
    }
  }

  /** The titles of pages have changed, or the language. */
  relabel() {
    this.remote();
  }

  /** Pictures and files, where the caret is. */
  addFiles(keys: readonly string[]) {
    this.editing.insertFiles(keys);
    this.remote();
    this.after();
  }

  /** One at a time: whether nothing else is being added. It belongs to the draft, since its field may close in the meantime. */
  startAdding(): boolean {
    if (this.adding) return false;
    this.adding = true;
    this.after();
    return true;
  }

  endAdding() {
    this.adding = false;
    this.after();
  }

  /** Says something in its field, now or when that is open again. */
  tell(notice?: string) {
    this.notice = notice;
    this.after();
  }

  removeFile(key: string) {
    this.editing.removeFile(key);
    this.remote();
    this.after();
  }

  pastedToCode() {
    this.editing.pastedToCode();
    this.remote();
    this.after();
  }

  /** "```" and Return is a block of code and doesn't send. Whether it was. */
  fence(): boolean {
    const fenced = this.editing.fence();
    if (fenced) {
      this.remote();
      this.after();
    }
    return fenced;
  }

  /** What is stored, once the keys in it are links: that of an item this iPad does not know stays text, as on the web. */
  async finish(): Promise<CommentText> {
    const keys = this.editing.writtenKeys(true);
    if (keys.length) {
      for (const key of keys) if (!this.found.has(key)) this.sought.delete(key);
      let timer: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([Promise.all(keys.map((key) => this.seek(key))), new Promise((resolve) => (timer = setTimeout(resolve, KEYS_WAIT)))]);
      clearTimeout(timer);
      if (this.editing.linkKeys(this.found, true)) this.remote();
      this.after();
    }
    return commentOf(this.editing.toJSON(), (key) => key, this.forced);
  }

  // What the view asks for

  private apply(revision: number, edits: readonly { sequence: number; edit: Edit }[]): Acknowledgment[] {
    let stale = revision !== this.revision;
    return edits.map(({ sequence, edit }): Acknowledgment => {
      if (stale) return { sequence, status: "refused", reason: "stale" };
      const expected = this.expected(edit);
      const answer = this.edit(edit);
      if ("refused" in answer) {
        stale = true;
        return { sequence, status: "refused", reason: answer.refused };
      }
      const patch = this.step(answer.splice);
      // Something became formatting: the view placed the rest of its edits in the text without it.
      const block = expected && this.blocks.find(({ ref }) => ref === expected.block);
      if (expected && (!block || characters(block.runs) !== expected.text)) stale = true;
      return { sequence, status: "applied", ...(patch && { patch }), selection: this.editing.selection };
    });
  }

  /** What the view takes a line to be after an edit in it. */
  private expected(edit: Edit): { block: string; text: string } | undefined {
    const ref = textEditBlock(edit);
    const block = this.blocks.find((block) => block.ref === ref);
    if (!block) return undefined;
    const text = characters(block.runs);
    if (edit.type === "insert") return { block: block.ref, text: text.slice(0, edit.at.offset) + edit.text + text.slice(edit.at.offset) };
    if (edit.type !== "delete" && edit.type !== "replace") return undefined;
    return { block: block.ref, text: text.slice(0, edit.range.from.offset) + ("text" in edit ? edit.text : "") + text.slice(edit.range.to.offset) };
  }

  private edit(edit: Edit): Answer {
    const { editing } = this;
    const range: Selection | undefined = "range" in edit ? edit.range : "at" in edit ? { from: edit.at, to: edit.at } : undefined;
    if (range && !this.has(range)) return { refused: "invalid-range" };
    const typed = (range: Selection, text: string): Answer => {
      if (text.length > BODY_LIMIT) return { refused: "too-large" };
      if (text) editing.type(range, text);
      else editing.delete(range);
      const { from, to } = range;
      return from.block === to.block ? { splice: { block: from.block, range: { from: from.offset, to: to.offset }, text } } : {};
    };
    const refused = (reason: Refusal): Answer => ({ refused: reason });
    switch (edit.type) {
      case "insert":
        return typed({ from: edit.at, to: edit.at }, edit.text);
      case "delete":
        return typed(edit.range, "");
      case "replace":
        return typed(edit.range, edit.text);
      case "split":
        editing.enter(edit.at);
        return {};
      case "joinBackward":
      case "joinForward":
        editing[edit.type](edit.at);
        return {};
      case "indent":
      case "outdent":
        editing.indent({ from: edit.at, to: edit.at }, edit.type === "indent");
        return {};
      case "indentCode":
      case "outdentCode":
        editing.indent(edit.range, edit.type === "indentCode");
        return {};
      case "exitCode":
        editing.leaveCode(edit.at);
        return {};
      case "toggleMark": {
        const { type } = edit.mark;
        if (!this.formatting || (type !== "bold" && type !== "italic" && type !== "code")) return refused("unsupported");
        editing.mark(edit.range, type satisfies CommentMark);
        return {};
      }
      case "setLink": {
        if (!this.formatting) return refused("unsupported");
        const href = edit.href ? commentHref(linkHref(edit.href)) : null;
        if (edit.href && !href) return refused("invalid-text");
        editing.link(edit.range, href, edit.href?.trim());
        return {};
      }
      case "formatBlocks": {
        if (edit.format === "indent" || edit.format === "outdent") {
          editing.indent(edit.range, edit.format === "indent");
          return {};
        }
        const format = formats[edit.format];
        if (!this.formatting || !format) return refused("unsupported");
        editing.format(edit.range, format);
        return {};
      }
      case "paste": {
        const nodes = this.formatting && (edit.fragment || edit.html) ? pastedNodes(edit, this.options.issuer) : undefined;
        if (edit.text.length > BODY_LIMIT) return refused("too-large");
        if (!nodes || !editing.pasteNodes(edit.range, [...nodes.content], nodes.openStart, nodes.openEnd)) editing.paste(edit.range, edit.text);
        return {};
      }
      case "insertInline":
        return this.choose(edit.range, edit.expected, edit.inline);
      case "undo":
        return editing.undo() ? {} : refused("undo-unavailable");
      case "redo":
        return editing.redo() ? {} : refused("undo-unavailable");
      default:
        return refused("unsupported");
    }
  }

  /** What was chosen in the list of an "@", in place of the word it was chosen for. */
  private choose(range: Selection, expected: string, inline: string): Answer {
    const block = this.blocks.find(({ ref }) => ref === range.from.block)!;
    if (range.to.block !== block.ref || characters(block.runs).slice(range.from.offset, range.to.offset) !== expected) return { refused: "conflict" };
    if (block.kind === "codeBlock") return { refused: "unsupported" };
    const { name, attrs } = JSON.parse(inline) as { name: string; attrs: Record<string, unknown> };
    const spaced = /^\s/.test(characters(block.runs).slice(range.to.offset)) ? "" : " ";
    if (name === "userMention" && typeof attrs.userId === "string") this.editing.insert(range, name, { userId: attrs.userId, name: attrs.name }, spaced);
    else if (name === "pageLink" && this.formatting && isCommentPageId(String(attrs.pageId)))
      this.editing.insert(range, name, { pageId: attrs.pageId }, spaced);
    else return { refused: "unsupported" };
    return {};
  }

  // What the view shows

  private has({ from, to }: Selection): boolean {
    return this.editing.has(from) && this.editing.has(to);
  }

  private display(): Block[] {
    return displayBlocks(this.editing.lines, this.options.label);
  }

  /** The patch from what was shown to what is there now. */
  private step(splice?: Splice): Patch | undefined {
    const after = this.display();
    const operations = displayOperations(this.blocks, after, splice);
    if (!operations.length) return undefined;
    this.blocks = after;
    const base = this.revision++;
    return { base, revision: this.revision, operations };
  }

  /** Tells the view of a change it did not ask for. */
  private remote() {
    const patch = this.step();
    if (patch) this.send?.({ type: "remote", patch });
  }

  private after() {
    this.tellUndo();
    this.seekKeys();
    const next = this.read();
    if (JSON.stringify(next) === JSON.stringify(this.shown)) return;
    this.shown = next;
    for (const listener of this.listeners) listener();
  }

  private read(): DraftState {
    const { empty, active, pastedLines: pasted, files } = this.editing;
    return { empty, active, pasted, formatting: this.formatting, files, adding: this.adding, notice: this.notice };
  }

  private tellUndo() {
    const { canUndo, canRedo } = this.editing;
    const now = `${canUndo} ${canRedo}`;
    if (now === this.undoable) return;
    this.undoable = now;
    this.send?.({ type: "state", canUndo, canRedo });
  }

  private toCopy(nodes: readonly object[]): object[] {
    return nodes.map((node) => {
      const { type, attrs = {}, content, ...rest } = node as { type: string; attrs?: Record<string, unknown>; content?: object[] };
      if (type === "commentFile") return { type: "text", text: this.options.label(type, attrs).label };
      if (type === "pageLink") return { type, ...rest, attrs: { ...attrs, href: this.options.copying.pageAddress(String(attrs.pageId)) } };
      return { type, ...rest, attrs, ...(content && { content: this.toCopy(content) }) };
    });
  }

  // Keys of items

  private seekKeys() {
    const keys = this.editing.writtenKeys();
    for (const key of keys) {
      if (this.sought.has(key)) continue;
      void this.seek(key).then(() => this.linkFound());
    }
    if (keys.some((key) => this.found.has(key))) this.linkFound();
  }

  private linkFound() {
    if (!this.editing.linkKeys(this.found)) return;
    this.remote();
    this.after();
  }

  private seek(key: string): Promise<void> {
    let search = this.sought.get(key);
    if (!search) {
      search = (this.options.pageOf?.(key) ?? Promise.resolve(null)).then(
        (pageId) => void (pageId !== undefined && this.found.set(key, pageId && isCommentPageId(pageId) ? pageId : null)),
        () => undefined,
      );
      this.sought.set(key, search);
    }
    return search;
  }
}

const formats: Partial<Record<string, CommentFormatting>> = { bullet: "bullet", ordered: "ordered", quote: "quote", codeBlock: "codeBlock" };
