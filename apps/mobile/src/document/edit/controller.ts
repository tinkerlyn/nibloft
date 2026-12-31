import {
  COPY_ALLOWANCE,
  COPY_LIMIT,
  copyWeight,
  readFragment,
  readHtml,
  type Block as ModelBlock,
  type CleanFragment,
  type CopyRules,
  type DocumentProjection,
  type EditIntent,
  type EditResult,
  type RefusalReason,
  type RelativeSelection,
  type TextRange,
} from "../../reuse/document";
import { displayHref } from "../../reuse/content";
import {
  atom,
  characters,
  blockText,
  hardBreak,
  isAtom,
  scalarBoundary,
  textEditBlock,
  validText,
  blockName,
  type Acknowledgment,
  type BatchMember,
  type BlockFormat,
  type Delivery,
  type Edit,
  type EditBatch,
  type InputEvent,
  type Mark,
  type Patch,
  type Point,
  type Refusal,
  type Refused,
  type Selection,
  type Snapshot,
  type TextBlockType,
} from "../input/protocol";
import { DisplayAdapter, PLACEHOLDER_REF, type CardScope, type Describe, type Entry } from "./adapter";
import { UPDATE_LIMIT, type EditingContext, type UndoHistory } from "./context";
import { copyRules, typedAddress } from "./copying";
import { documentDescriber } from "./describe";
import type { InlineNode } from "./mentions";
import { uncheckDay } from "./repeating";

/** The most UTF-16 units one edit may insert, and the most lines one paste may hold. */
export const INSERT_LIMIT = 24_000;
export const PASTE_LINE_LIMIT = 200;
/**
 * What a paste costs the model in Hermes, in milliseconds, as measured on the simulator (see the README's "Paste"). Every
 * line and every hard break is two model intents, and each intent costs about `piece`, plus `perBlock` for each block
 * of the Document, which the model and the display walk once, plus `perRootBlock` for each block in the root block the
 * paste lands in, which the model reads again: blocks of the model, containers such as lists and list items included.
 * A new line in a top-level block adds a top-level block, and the model reads the list of them again: `perTopLevelBlock`
 * for each. A hard break also makes its text block be read again, whose inline parts grow by two with every break:
 * `perPart` for each part the block holds.
 */
export const PASTE_COST = { piece: 1, perBlock: 0.0035, perRootBlock: 0.0025, perTopLevelBlock: 0.001, perPart: 0.044 } as const;
/** The estimated model time one paste may take, in milliseconds. */
export const PASTE_TIME_LIMIT = 500;

/** The size of a Document as the paste budget counts it, in blocks of the model, containers included. */
export interface PasteSize {
  readonly blocks: number;
  /** The blocks of the root block the paste lands in, itself included. */
  readonly rootBlocks: number;
  /** The Document's top-level blocks when the paste lands in one of them; 0 otherwise. */
  readonly topLevel: number;
}

/**
 * The estimated model time, in milliseconds, of pasting lines holding `breaks[i]` hard breaks each into a text block
 * of `parts` inline parts. Every new line adds up to two blocks to the Document and its root block, which the intents
 * after it walk too.
 */
export function pasteEstimate({ blocks, rootBlocks, topLevel }: PasteSize, breaks: readonly number[], parts: number) {
  const lines = breaks.length;
  const pieces = breaks.reduce((total, count) => total + count, lines);
  const { piece, perBlock, perRootBlock, perTopLevelBlock, perPart } = PASTE_COST;
  let estimate = pieces * (piece + perBlock * blocks + perRootBlock * rootBlocks) + (lines - 1) * perTopLevelBlock * topLevel;
  estimate += (perBlock + perRootBlock) * lines * lines;
  for (const count of breaks) estimate += perPart * count * (parts + count);
  return estimate;
}

/**
 * Whether lines holding `breaks[i]` hard breaks each fit the paste budget (see `pasteEstimate`). Two pieces, two lines
 * or one line with one hard break, always fit, as Enter or Shift-Return with text after it would.
 */
export function pasteFits(size: PasteSize, breaks: readonly number[], parts: number) {
  return breaks.reduce((total, count) => total + count, breaks.length) <= 2 || pasteEstimate(size, breaks, parts) <= PASTE_TIME_LIMIT;
}

/** What a structural edit may copy, as the model weighs it. */
export { COPY_ALLOWANCE, COPY_LIMIT };
/** The most bytes one edit's updates may add up to: a paste stops and is refused past it, as an undo step is. */
export { UPDATE_LIMIT };
/** Card previews follow remote changes at most this often, and a contents card the headings this pane edits. */
export const CARD_REFRESH_MS = 1_000;

const refusals: Record<RefusalReason, Refusal> = {
  "protected-content": "protected",
  "hidden-content": "closed",
  "missing-block": "invalid-range",
  "invalid-range": "invalid-range",
  "invalid-text": "invalid-text",
  "invalid-attribute": "unsupported",
  "invalid-mark": "unsupported",
  "unsupported-structure": "unsupported",
  "stale-projection": "stale",
  "active-transaction": "stale",
};

export interface ControllerOptions {
  /** The input view's ordered channel: acknowledgments, remote patches, snapshots and undo state. */
  send(delivery: Delivery): void;
  describe?: Describe;
  /** The account's rules for what is copied and pasted with its structure. */
  copying?: CopyRules;
  readOnly?: boolean;
  /** The refs of the open toggles, which the controller keeps up to date; none at first. */
  openToggles?: Set<string>;
  /** Runs a callback later; returns a cancel function. Defaults to `setTimeout`. */
  schedule?(run: () => void, ms: number): () => void;
  /**
   * Called after each attempt of a batch, a member or a coalesced run of members, with their sequences, and whether the
   * model accepted it: false for a refusal, also one that left a change behind (acknowledged `applied`, diverged).
   * Every update the editing context released since the previous call belongs to this attempt. `typed`: the text the
   * edit put in, for one that does not say it itself (`Outcome`).
   */
  attempted?(sequences: readonly number[], accepted: boolean, typed?: string): void;
}

/**
 * `place`: where the edit left the caret, in the model: the toggles around it open. `landing`: the same on display.
 * `typed`: what a mention, a date or a link chip put in the text, U+FFFC for the item itself, what went into code, and what
 * a paste with its structure put in.
 */
type Outcome = { ok: true; place?: () => TextRange | null; landing?: () => Selection | undefined; typed?: string } | ({ ok: false } & Refused);

const refused = (reason: Refusal, name?: string): Outcome & { ok: false } => ({ ok: false, reason, ...(name && { name }) });
const done: Outcome = { ok: true };

/** Applies model intents to the editing document, and resolves and makes selections as they return them. */
interface Runner {
  apply(intent: EditIntent): EditResult;
  select(range: TextRange): RelativeSelection | null;
  resolve(selection: RelativeSelection | null): TextRange | null;
}

const point = (block: string, offset: number) => ({ block, offset });
const caretAt = (block: string, offset: number): TextRange => ({ from: point(block, offset), to: point(block, offset) });

/**
 * One controller per input view. It owns the view's display and turns the view's edits into model intents, replying
 * with acknowledgments; every other change to the Document goes to the view as a remote patch on the same channel.
 */
export class DocumentController {
  private readonly adapter: DisplayAdapter;
  private readonly history: UndoHistory;
  private readonly copying: CopyRules;
  private readonly cleanup: (() => void)[] = [];
  private local = 0;
  private expected: number | undefined;
  private diverged = false;
  private destroyed = false;
  private published = { canUndo: false, canRedo: false };
  private cardTimer: (() => void) | undefined;
  /** The toggles that Find opened to look in them, while it is open. */
  private searched: string[] = [];
  /** What the refresh the timer stands for describes again. */
  private cardScope: CardScope = "contents";
  /** While a batch runs: remote patches that must follow its acknowledgments (see `applyBatch`). */
  private deferred: Delivery[] | undefined;
  /**
   * The key that has just become a link, while Backspace gives it back as text (`unlinkKey`): the undo step that made it one,
   * its paragraph as it was then, and the caret after it. Any other edit ends it, as does moving the caret away.
   */
  private keyLink: { step: unknown; text: string; caret: Point; arrived: boolean } | undefined;
  private readonly counts = new WeakMap<ModelBlock, number>();
  private readonly trees = new WeakMap<DocumentProjection, Map<string, { block: ModelBlock; parent: ModelBlock | null; index: number }>>();
  readOnly: boolean;

  constructor(
    private readonly context: EditingContext,
    private readonly options: ControllerOptions,
  ) {
    this.readOnly = options.readOnly ?? false;
    const describe = options.describe ?? documentDescriber(() => context.doc);
    this.copying = options.copying ?? copyRules(describe);
    this.adapter = new DisplayAdapter(context.binding.project(), { describe, open: options.openToggles });
    this.history = context.history;
    this.cleanup.push(
      context.subscribe((projection, changes) => {
        // Every change set, including those of this controller's own edits: the next patch places text with them.
        this.adapter.record(changes.text);
        this.changed(projection);
      }),
      context.onStack(() => {
        if (!this.local) this.publishState();
      }),
      // An undo step another pane made was released: the projections held back while it ran can show.
      context.onSettled(() => this.changed(context.binding.project())),
      // The editing document was rebuilt as it was before a refused step or attempt; the display never showed it.
      // Rebinding can still change the display (a card described again): inside a batch, that patch builds on the
      // patches of the members before, and so follows their acknowledgments.
      context.onReplace(() => {
        const patch = this.adapter.rebind(context.binding.project());
        if (!patch || this.destroyed) return;
        if (this.deferred) this.deferred.push({ type: "remote", patch });
        else this.options.send({ type: "remote", patch });
      }),
    );
  }

  /** Text blocks whose change came without splices, patched as a whole: none in a sound run. */
  get unplacedTextChanges() {
    return this.adapter.unplacedTextChanges;
  }

  /** The display to mount the view with. Undo availability starts unknown to the view: publish it after mounting. */
  snapshot(): Snapshot {
    this.published = { canUndo: false, canRedo: false };
    return this.adapter.snapshot();
  }

  get revision() {
    return this.adapter.revision;
  }

  /** The model revision the display shows. */
  get modelRevision() {
    return this.adapter.modelRevision;
  }

  /** The display block for a ref, with its place in the model. */
  entry(ref: string): Entry | undefined {
    return this.adapter.entry(ref);
  }

  /** The display blocks, in order. */
  blocks() {
    return this.adapter.blocks();
  }

  /** The display block before (-1) or after (1) a ref. */
  neighbor(ref: string, direction: 1 | -1): Entry | undefined {
    return this.adapter.neighbor(ref, direction);
  }

  state() {
    return { canUndo: this.history.canUndo(), canRedo: this.history.canRedo() };
  }

  /** Sends `state` when undo or redo availability changed since the view last heard. */
  publishState() {
    if (this.destroyed) return;
    const state = this.state();
    if (state.canUndo === this.published.canUndo && state.canRedo === this.published.canRedo) return;
    this.published = state;
    this.options.send({ type: "state", ...state });
  }

  receive(event: InputEvent) {
    if (this.destroyed) return;
    if (event.type === "edits") this.applyBatch(event);
    else if (event.type === "resync") this.options.send({ type: "snapshot", snapshot: this.adapter.snapshot() });
    else if (event.type === "copy") this.copy(event);
    else if (event.type === "disclose") this.disclose(event.block, event.open);
    else if (event.type === "find") this.find(event.active, event.block);
    else if (event.type === "selection") this.selected(event.selectionIntent.selection);
  }

  /** The view tells of a caret on its way to the place after a new link, too: only once it was there can it leave. */
  private selected({ from, to }: Selection) {
    if (!this.keyLink) return;
    const { caret } = this.keyLink;
    if ([from, to].every(({ block, offset }) => block === caret.block && offset === caret.offset)) this.keyLink.arrived = true;
    else if (this.keyLink.arrived) this.keyLink = undefined;
  }

  // Toggles: which are open is this view's own, and no part of the Document. The view hears of it as of a remote change.

  /** Opens or closes the toggle whose title `block` is. */
  private disclose(block: string, open: boolean) {
    const entry = this.adapter.entry(block);
    if (!isTitle(entry?.model) || entry!.parent === null) return;
    this.searched = this.searched.filter((ref) => ref !== entry!.parent);
    this.send(this.adapter.disclose(this.context.binding.project(), [entry!.parent], open));
  }

  /** Opens the toggles around the first of these blocks that the page holds, so that the view can show it. */
  reveal(refs: readonly string[]) {
    const projection = this.context.binding.project();
    for (const ref of refs) {
      const around = this.adapter.around(projection, ref);
      if (!around) continue;
      // What a person was led to stays open when Find ends.
      this.searched = this.searched.filter((toggle) => !around.includes(toggle));
      this.send(this.adapter.disclose(projection, around, true));
      return;
    }
  }

  /** Find searches the text the view holds: closed toggles are open while it is. The one with the selection stays so. */
  private find(active: boolean, block?: string) {
    const projection = this.context.binding.project();
    const refs = active ? this.adapter.closedToggles : this.searched;
    this.searched = active ? [...this.searched, ...refs] : [];
    const kept = active || block === undefined ? [] : (this.adapter.around(projection, block) ?? []);
    this.send(
      this.adapter.disclose(
        projection,
        refs.filter((ref) => !kept.includes(ref)),
        active,
      ),
    );
  }

  private send(patch: Patch | null) {
    if (patch) this.options.send({ type: "remote", patch });
  }

  /** What the person copied, with its structure: the same of the page as the text that is on the pasteboard already. */
  private copy({ id, revision, range }: Extract<InputEvent, { type: "copy" }>) {
    const { binding } = this.context;
    if (revision !== this.adapter.revision || binding.project().revision !== this.adapter.modelRevision) {
      return this.options.send({ type: "copied", id, stale: true });
    }
    this.options.send({ type: "copied", id, ...binding.copy(range, this.copying) });
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.cardTimer?.();
    for (const release of this.cleanup.splice(0)) release();
  }

  /** A projection published outside this controller's own edits: a remote change or another pane's edit. */
  private changed(projection: DocumentProjection) {
    if (this.local || this.destroyed || this.context.stepping) return;
    const patch = this.adapter.update(projection);
    if (patch) this.options.send({ type: "remote", patch });
    this.scheduleCards("all");
    this.publishState();
  }

  /**
   * Shows atom labels again if what they depend on changed while nothing else did: the day (relative dates) or the
   * describer's `version` (page titles, plugin names). Any other change to the display checks this too; the session
   * calls this when the day turns or the catalog changes.
   */
  refreshLabels() {
    if (this.local || this.destroyed || this.context.stepping) return;
    const patch = this.adapter.update(this.context.binding.project());
    if (patch) this.options.send({ type: "remote", patch });
    this.scheduleCards("all");
  }

  private scheduleCards(scope: CardScope) {
    if (!this.adapter.hasCards(scope)) return;
    if (scope === "all") this.cardScope = scope;
    if (this.cardTimer) return;
    const schedule =
      this.options.schedule ??
      ((run: () => void, ms: number) => {
        const timer = setTimeout(run, ms);
        return () => clearTimeout(timer);
      });
    this.cardTimer = schedule(() => {
      this.cardTimer = undefined;
      if (this.destroyed) return;
      const scope = this.cardScope;
      if (this.local || this.context.doc._transaction) return this.scheduleCards(scope);
      this.cardScope = "contents";
      const patch = this.adapter.refreshCards(this.context.binding.project(), scope);
      if (patch) this.options.send({ type: "remote", patch });
    }, CARD_REFRESH_MS);
  }

  /**
   * Applies a batch in one turn and replies with one acknowledgment per member. Deliveries leave in the order of the
   * display revisions they build on: the acknowledgments carry the patches of the members, and a patch that a rebuild
   * of the editing document makes during the batch (always its last member, the one refused) follows them.
   */
  applyBatch(batch: EditBatch): Acknowledgment[] {
    const deferred: Delivery[] = [];
    this.deferred = deferred;
    let acks: Acknowledgment[];
    try {
      acks = this.acknowledge(batch);
    } finally {
      this.deferred = undefined;
    }
    this.options.send({ type: "acks", acks });
    for (const delivery of deferred) if (!this.destroyed) this.options.send(delivery);
    // The person's own edits leave every card as it is but the contents, which list the headings they may have changed.
    if (!this.destroyed) this.scheduleCards("contents");
    this.publishState();
    return acks;
  }

  private acknowledge({ revision, edits }: EditBatch): Acknowledgment[] {
    const acks: Acknowledgment[] = [];
    const refuseRest = (from: number) => {
      for (const { sequence } of edits.slice(from)) acks.push({ sequence, status: "refused", reason: "stale" });
    };
    const { doc, binding } = this.context;
    if (this.destroyed || doc._transaction || doc._transactionCleanups.length) {
      refuseRest(0);
      return acks;
    }
    // The display must show the model's latest revision before an edit can target it.
    if (binding.project().revision !== this.adapter.modelRevision) this.changed(binding.project());
    if (revision !== this.adapter.revision) {
      refuseRest(0);
      return acks;
    }
    this.diverged = false;
    const block = edits[0] && textEditBlock(edits[0].edit);
    for (let index = 0; index < edits.length;) {
      const member = edits[index];
      const textual = textEditBlock(member.edit);
      if ((index < edits.length - 1 && textual === undefined) || (textual !== undefined && textual !== block)) {
        acks.push({ sequence: member.sequence, status: "refused", reason: "unsupported" });
        refuseRest(index + 1);
        return acks;
      }
      const group = coalescedGroup(edits, index);
      if (group.length > 1) {
        const combined = coalesce(group);
        const ack = this.execute(
          combined,
          group.at(-1)!.sequence,
          group.map(({ sequence }) => sequence),
        );
        if (ack.status === "applied") {
          for (const { sequence } of group.slice(0, -1)) acks.push({ sequence, status: "applied" });
          acks.push(ack);
          index += group.length;
          if (this.diverged) {
            refuseRest(index);
            return acks;
          }
          continue;
        }
        // A refused group is applied member by member, so the refusal names the member that caused it.
      }
      for (const item of group) {
        const ack = this.execute(item.edit, item.sequence, [item.sequence]);
        acks.push(ack);
        index++;
        if (ack.status === "refused" || this.diverged) {
          refuseRest(index);
          return acks;
        }
      }
    }
    return acks;
  }

  /** One display edit: its model intents, then the patch that shows their result. `members`: the batch members it is. */
  private execute(edit: Edit, sequence: number, members: readonly number[]): Acknowledgment {
    if (this.readOnly) return { sequence, status: "refused", reason: "read-only" };
    const target = textEditBlock(edit) ?? undefined;
    const before = target !== undefined ? this.adapter.entry(target) : undefined;
    const predicted = before && !isAtom(before.block) && target !== PLACEHOLDER_REF ? predictText(characters(before.block.runs), edit) : undefined;
    this.expected = this.adapter.modelRevision;
    let outcome: Outcome;
    const { keyLink } = this;
    this.local++;
    try {
      const range = stepRange(edit);
      this.history.before = range ? this.context.binding.createSelection(range) : null;
      outcome = this.perform(edit);
    } catch {
      outcome = refused("unsupported");
    } finally {
      this.local--;
      this.expected = undefined;
      this.history.before = null;
    }
    if (outcome.ok && this.keyLink === keyLink) this.keyLink = undefined;
    this.options.attempted?.(members, outcome.ok, outcome.ok ? outcome.typed : undefined);
    const place = outcome.ok ? outcome.place?.() : undefined;
    const shows = place ? [place.from.block, place.to.block] : [];
    let patch = this.adapter.update(this.context.binding.project(), { own: edit.type === "toggleDetails" ? "new" : "edit", shows }) ?? undefined;
    // After a rebuild during this member, the rebind patch waits for the batch's acknowledgments: anything shown since
    // goes after it. The rebuilt document holds what the display showed before the member, so this is no change of its.
    if (patch && this.deferred?.length) {
      this.deferred.push({ type: "remote", patch });
      patch = undefined;
    }
    if (!outcome.ok) {
      // A refusal never leaves a change behind; if one did, the view must see it, and the rest of the batch waits.
      if (patch) {
        this.diverged = true;
        return { sequence, status: "applied", patch };
      }
      const { reason, name } = outcome;
      return { sequence, status: "refused", reason, ...(name && { name }) };
    }
    if (predicted !== undefined && target !== undefined) {
      const after = this.adapter.entry(target);
      // Later members were computed against the text Swift predicted; if the model's differs, they wait.
      if (!after || characters(after.block.runs) !== predicted) this.diverged = true;
    }
    const selection = outcome.landing?.();
    // Where a redo of this edit puts the caret: a caret also where the edit left a range selected (a mark, a move), as the
    // next key would replace a range. An edit that says nothing of the selection left the caret where it was.
    this.history.landed([selection, editRange(edit)].flatMap((place) => (place ? [place.to, place.from] : [])));
    return { sequence, status: "applied", ...(patch ? { patch } : {}), ...(selection ? { selection } : {}) };
  }

  // Edits

  private perform(edit: Edit): Outcome {
    switch (edit.type) {
      case "undo":
      case "redo":
        return this.undo(edit.type);
      case "insert":
        return this.replace({ from: edit.at, to: edit.at }, edit.text);
      case "replace":
        return this.replace(edit.range, edit.text);
      case "delete":
        return this.unlinkKey(edit.range) ?? this.replace(edit.range, "");
      case "paste":
        return this.pasteCopied(edit) ?? this.paste(edit.range, edit.text);
      case "split":
        return this.split(edit.at);
      case "joinBackward":
        return this.joinBackward(edit.at);
      case "joinForward":
        return this.joinForward(edit.at);
      case "indent":
      case "outdent":
        return this.indent(edit.at, edit.type === "indent");
      case "indentCode":
      case "outdentCode":
        return this.indentCode(edit);
      case "exitCode":
        return this.outcome(this.runner().apply({ type: "exitCode", block: edit.at.block }));
      case "toggleTask":
        return this.toggleTask(edit.at);
      case "toggleCallout":
        return this.toggleCallout(edit.at);
      case "toggleDetails":
        return this.toggleDetails(edit.at);
      case "toggleMark":
        return this.toggleMark(edit.range, edit.mark);
      case "setLink":
        return this.setLink(edit.range, edit.href ?? null);
      case "setBlockType":
        return this.setBlockType(edit.at, edit.blockType);
      case "insertBlock":
        return this.insertBlock(edit.at, edit.blockType);
      case "formatBlocks":
        return this.formatBlocks(edit.range, edit.format);
      case "insertInline":
        return this.insertInline(edit);
      case "showLinkAs":
        return edit.style === "chip" ? this.linkToChip(edit.at) : this.chipToLink(edit.at);
      case "deleteBlock":
        return this.deleteBlock(edit.block);
      case "moveBlock":
        return this.moveBlock(edit);
    }
  }

  /** The editing document's runner: the first intent of an edit targets the revision the display shows. */
  private runner(): Runner {
    const { binding } = this.context;
    return {
      apply: (intent) => {
        const revision = this.expected ?? binding.project().revision;
        this.expected = undefined;
        // Enter in the title of an open toggle, and Backspace below one, differ from those of a closed one.
        const open = intent.type === "splitBlock" || intent.type === "backspaceAtBlockStart" ? { open: this.adapter.openToggles } : undefined;
        return binding.apply({ ...intent, ...open }, revision);
      },
      select: (range) => binding.createSelection(range),
      resolve: (selection) => (selection ? binding.resolveSelection(selection) : null),
    };
  }

  /** The outcome of a model result: its selection, resolved once the display shows the result. */
  private outcome(result: EditResult, adjust?: (range: TextRange) => Selection | undefined): Outcome {
    if (!result.ok) return this.refusal(result);
    const { selection, text } = result;
    const landing = this.landing(selection, adjust);
    // What a paste with its structure put in is told by the model: some of its text can be new, such as a title.
    return text === undefined ? landing : { ...landing, typed: text };
  }

  /** Where an edit or an undo step that was applied leaves the caret, resolved once the model and then the display show it. */
  private landing(selection: RelativeSelection | null, adjust?: (range: TextRange) => Selection | undefined): Outcome & { ok: true } {
    if (!selection) return { ok: true };
    const place = () => this.context.binding.resolveSelection(selection);
    return {
      ok: true,
      place,
      landing: () => {
        const range = place();
        if (!range || !this.adapter.entry(range.from.block) || !this.adapter.entry(range.to.block)) return undefined;
        return adjust?.(range) ?? range;
      },
    };
  }

  private refusal({ reason, block, tooLarge }: EditResult & { ok: false }): Outcome {
    const entry = block === undefined ? undefined : this.adapter.entry(block);
    return refused(tooLarge ? "range-too-large" : refusals[reason], entry && blockName(entry.block));
  }

  /** A text block of the display at a valid offset, or the refusal for it. */
  private locate(at: Point): { entry: Entry; text: string } | Refusal {
    const entry = this.adapter.entry(at.block);
    if (!entry) return "invalid-range";
    const text = isAtom(entry.block) ? "\uFFFC" : characters(entry.block.runs);
    if (!Number.isInteger(at.offset) || !scalarBoundary(text, at.offset)) return "invalid-range";
    return { entry, text };
  }

  /** Several model intents as one undo step; `open` lets the typing right after it join, as it joins other typing. */
  private program(run: (runner: Runner) => EditResult, open = false): EditResult {
    return this.history.group(() => run(this.runner()), open);
  }

  /**
   * A program run all or nothing: its updates are held until it ends, and released only if the model accepted every
   * intent, they add up to no more than `UPDATE_LIMIT` bytes and so do those of its undo; otherwise the editing document
   * is rebuilt as it was (see `EditingContext.attempt`). The run stops at the first intent past the limit. An `open` step
   * stays so only while its undo is far below the limit, so that the edits that join it cannot take it past that.
   */
  private tried(run: (runner: Runner) => EditResult, open = false): Outcome {
    const runner = this.runner();
    let size = { bytes: 0, undo: 0 };
    const { result, kept } = this.context.attempt(
      () =>
        this.program(
          () =>
            run({
              ...runner,
              apply: (intent) => (this.context.heldBytes > UPDATE_LIMIT ? { ok: false, reason: "unsupported-structure" } : runner.apply(intent)),
            }),
          open,
        ),
      (result, written) => {
        size = written;
        return result.ok && size.bytes <= UPDATE_LIMIT && size.undo <= UPDATE_LIMIT;
      },
    );
    if (kept) {
      if (open && size.undo > UPDATE_LIMIT / 2) this.history.closeStep();
      return this.outcome(result);
    }
    if (size.bytes > UPDATE_LIMIT) return refused("too-large");
    return result.ok ? refused("range-too-large") : this.refusal(result);
  }

  private replace(range: Selection, text: string): Outcome {
    if (!validText(text)) return refused("invalid-text");
    if (text.length > INSERT_LIMIT) return refused("too-large");
    const pieces = text.split(hardBreak);
    const breaks = pieces.length - 1;
    if (range.from.block === PLACEHOLDER_REF || range.to.block === PLACEHOLDER_REF) {
      return this.fits([breaks]) ? this.intoPlaceholder(range, [text]) : refused("too-large");
    }
    if (text === hardBreak && isTitle(this.adapter.entry(range.from.block)?.model)) return refused("unsupported");
    if (range.from.block !== range.to.block) return this.replaceAcross(range, [text], text !== "");
    if (!breaks) return this.outcome(this.runner().apply({ type: "replaceText", range, text }));
    const located = this.locate(range.from);
    if (typeof located === "string") return refused(located);
    if (isTitle(located.entry.model)) return this.intoTitle(range, text);
    if (isCode(located.entry.model)) return this.intoCode(range, [text]);
    // A hard break is an element the model inserts in a clean block only: refuse before the text goes in.
    if (located.entry.block.protected?.length) return refused("protected");
    // The last hard break copies the text after it in its run once (see `insertText`), as Enter copies its block.
    if (!this.fits([breaks], located.entry) || this.weight(located.entry.model) + text.length + breaks * COPY_ALLOWANCE.atom > COPY_LIMIT) {
      return refused("too-large");
    }
    return this.outcome(this.program((runner) => insertText(runner, range, text)));
  }

  /**
   * Content that a Nibloft editor copied, with its structure, as the web's editor pastes it. Undefined where there is none
   * to be read, and where the model cannot put it in, or fails to: its text is pasted then. In code only the text is, as
   * on the web.
   */
  private pasteCopied({ range, fragment, html }: Extract<Edit, { type: "paste" }>): Outcome | undefined {
    if (isCode(this.adapter.entry(range.from.block)?.model)) return undefined;
    const content = this.copied(fragment, html);
    if (!content) return undefined;
    // With more than a line of text in its title, the web cuts a toggle in two, and what it held goes on without a title.
    if (isTitle(this.adapter.entry(range.from.block)?.model) && !content.isLineOfText) return undefined;
    const insert = (runner: Runner, range: TextRange): EditResult => {
      try {
        return runner.apply({ type: "insertFragment", range, fragment: content });
      } catch {
        // `tried` takes back what was written, if anything was: the model plans the whole edit before it writes.
        return { ok: false, reason: "unsupported-structure" };
      }
    };
    let outcome: Outcome | undefined;
    if (range.from.block === PLACEHOLDER_REF) outcome = this.atPlaceholder(range, insert);
    else if (range.from.block === range.to.block) outcome = this.tried((runner) => insert(runner, range));
    else {
      const target = this.textRange(range);
      if ("ok" in target || !target.from || !target.to) return undefined;
      const { from, to, dividers } = target;
      outcome = this.tried((runner) => {
        const result = insert(runner, { from, to });
        const deleted = result.ok ? deleteBlocks(runner, dividers) : result;
        return deleted.ok ? result : deleted;
      });
    }
    return outcome.ok ? outcome : undefined;
  }

  /** What the pasteboard holds of a copy, read by the account's rules: this app's own form first, then the web editor's HTML. */
  private copied(fragment?: string, html?: string): CleanFragment | undefined {
    const read = (form: () => unknown) => {
      try {
        return readFragment(form(), this.copying);
      } catch {
        // Not what this app writes there.
        return undefined;
      }
    };
    return (fragment ? read(() => JSON.parse(fragment)) : undefined) ?? (html ? read(() => readHtml(html)) : undefined);
  }

  private paste(range: Selection, text: string): Outcome {
    // First of all: beside a form that turned out to be none, the text can be much longer than text alone may be.
    if (text.length > INSERT_LIMIT) return refused("too-large");
    const lines = text.split(/\r\n|\r|\n/u);
    const code = isCode(this.adapter.entry(range.from.block)?.model);
    // Every line and hard break is two model intents: `fits` bounds the model's time, `tried` the update's size.
    if (!code && lines.length > PASTE_LINE_LIMIT) return refused("too-large");
    if (!lines.every(validText)) return refused("invalid-text");
    if (lines[0].includes(hardBreak) && isTitle(this.adapter.entry(range.from.block)?.model)) {
      lines[0] = titleText(lines[0]);
      const outcome = this.paste(range, lines.join("\n"));
      return outcome.ok ? { ...outcome, typed: lines.join("\n") } : outcome;
    }
    const breaks = lines.map((line) => line.split(hardBreak).length - 1);
    if (range.from.block === PLACEHOLDER_REF || range.to.block === PLACEHOLDER_REF) {
      return this.fits(breaks) ? this.intoPlaceholder(range, lines) : refused("too-large");
    }
    if (range.from.block !== range.to.block) return this.replaceAcross(range, lines);
    if (code) return this.intoCode(range, lines);
    if (lines.length === 1) return this.replace(range, lines[0]);
    const located = this.locate(range.from);
    if (typeof located === "string") return refused(located);
    if (located.entry.block.protected?.length || isAtom(located.entry.block)) return refused("protected");
    if (!this.fits(breaks, located.entry)) return refused("too-large");
    if (this.splitWeight(located.entry) + text.length + lines.length * COPY_ALLOWANCE.block > COPY_LIMIT) return refused("too-large");
    return this.tried((runner) => pasteLines(runner, range, lines));
  }

  /** Text into the title of a toggle, which has no line breaks: a space stands for each. */
  private intoTitle(range: Selection, text: string): Outcome {
    const line = titleText(text);
    const outcome = this.replace(range, line);
    return outcome.ok ? { ...outcome, typed: line } : outcome;
  }

  /** Lines into one code block: plain text that the model writes in one go, whose line breaks are characters of it. */
  private intoCode(range: Selection, lines: readonly string[]): Outcome {
    const text = codeText(lines);
    const outcome = this.outcome(this.runner().apply({ type: "replaceText", range, text }));
    return outcome.ok ? { ...outcome, typed: text } : outcome;
  }

  /**
   * Deletes a range that ends in a later block than it starts in and puts lines in its place, none for an empty one: all
   * or nothing, and one undo step, never joined with the typing before it. When the lines are `typed`, the keys after the
   * first join it, so that one undo takes back what a person typed over a selection.
   */
  private replaceAcross(range: Selection, lines: readonly string[], typed = false): Outcome {
    const target = this.textRange(range);
    if ("ok" in target) return target;
    const { from, to, dividers } = target;
    const empty = lines.length === 1 && !lines[0];
    if (!from || !to) return empty ? this.tried((runner) => deleteBlocks(runner, dividers)) : refused("unsupported");
    const [entry, last] = [this.adapter.entry(from.block)!, this.adapter.entry(to.block)!];
    const code = isCode(entry.model);
    const title = isTitle(entry.model);
    const put = code ? [codeText(lines)] : title ? [titleText(lines[0]), ...lines.slice(1)] : lines;
    // Before anything is written, as a program given up halfway costs the undo history: what is left of the last block
    // is copied into the first one, with the lines. `tried` holds the rest to its limits.
    const rest = last.model?.kind === "text-block" ? last.model.inline.filter((part) => part.to > to.offset) : [];
    const breaks = isCode(last.model) ? characters(last.block.runs).slice(to.offset).split(hardBreak).length - 1 : 0;
    const copied = rest.reduce((total, part) => total + part.to - Math.max(part.from, to.offset) + COPY_ALLOWANCE.atom, breaks * COPY_ALLOWANCE.atom);
    const text = put.reduce((total, line) => total + line.length + COPY_ALLOWANCE.block, 0);
    if (
      copied + text > COPY_LIMIT ||
      !this.fits(
        put.map((line) => line.split(hardBreak).length - 1),
        entry,
      )
    )
      return refused("too-large");
    // Enter at the start of a title makes no line above it.
    const whole = !code && !title && !from.offset && to.offset === blockText(last.block).length;
    const blank = whole ? Math.max(0, lines.findIndex(Boolean)) : 0;
    const outcome = this.tried((runner) => {
      const result = pasteLines(runner, { from, to }, put, blank);
      if (!result.ok || !dividers.length) return result;
      const deleted = deleteBlocks(runner, dividers);
      return deleted.ok ? result : deleted;
    }, typed);
    return outcome.ok && (code || title) ? { ...outcome, typed: put.join("\n") } : outcome;
  }

  /**
   * The part of a range over several blocks that starts and ends in text, and the dividers around that part, which go
   * with it. A card in the range refuses it; a card or a divider that the range only touches at its edge is not in it.
   */
  private textRange(range: Selection): { from?: Point; to?: Point; dividers: string[] } | (Outcome & { ok: false }) {
    for (const end of [range.from, range.to]) {
      const located = this.locate(end);
      if (typeof located === "string") return refused(located);
    }
    const blocks = this.adapter.blocks();
    const [start, end] = [range.from, range.to].map(({ block }) => blocks.findIndex(({ ref }) => ref === block));
    if (start >= end) return refused("invalid-range");
    const closed = this.closedWithin(range);
    if (closed) return closed;
    const covered = blocks.slice(range.from.offset && isAtom(blocks[start]) ? start + 1 : start, !range.to.offset && isAtom(blocks[end]) ? end : end + 1);
    const card = covered.find(({ kind }) => kind === "card");
    if (card) return refused("protected", blockName(card));
    const texts = covered.filter((block) => !isAtom(block));
    const [first, last] = [texts[0], texts.at(-1)];
    const dividers = covered.filter((block, index) => isAtom(block) && (!first || index < covered.indexOf(first) || index > covered.indexOf(last!)));
    return {
      ...(first &&
        last && {
          from: first.ref === range.from.block ? range.from : point(first.ref, 0),
          to: last.ref === range.to.block ? range.to : point(last.ref, characters(last.runs).length),
        }),
      dividers: dividers.map(({ ref }) => ref),
    };
  }

  /**
   * The refusal of a range that runs over a closed toggle: what that holds would change with the rest, and nobody saw it. A
   * range that ends in its title does not.
   */
  private closedWithin({ from, to }: Selection): (Outcome & { ok: false }) | undefined {
    const blocks = this.adapter.blocks();
    const [start, end] = [from, to].map(({ block }) => blocks.findIndex(({ ref }) => ref === block));
    const closed = blocks.slice(Math.max(0, start), Math.max(0, end)).find(({ toggle }) => toggle === "closed");
    return closed && refused("closed", blockName(closed));
  }

  /** Whether lines holding `breaks[i]` hard breaks each, pasted into `entry` (or the placeholder), fit the budget. */
  private fits(breaks: readonly number[], entry?: Entry) {
    const roots = this.context.binding.project().blocks;
    const root = entry && roots.find((block) => block.ref === entry.root);
    const size = {
      blocks: roots.reduce((total, block) => total + this.count(block), 0),
      rootBlocks: root ? this.count(root) : 0,
      topLevel: entry?.parent === null ? roots.length : 0,
    };
    return pasteFits(size, breaks, entry?.model?.kind === "text-block" ? entry.model.inline.length : 0);
  }

  /** How many model blocks `block` is, itself and every block inside it included. */
  private count(block: ModelBlock): number {
    let total = this.counts.get(block);
    if (total === undefined) {
      total = 1;
      if (block.kind === "block") for (const child of block.children) total += this.count(child);
      this.counts.set(block, total);
    }
    return total;
  }

  /** Text typed or pasted into an empty Document's placeholder: the first paragraph, then the text. */
  private intoPlaceholder(range: Selection, lines: readonly string[]): Outcome {
    const nothing = lines.length === 1 && !lines[0];
    return this.atPlaceholder(range, nothing ? undefined : (runner, landing) => pasteLines(runner, landing, lines));
  }

  /** Makes the first paragraph of an empty Document and puts something in it, if there is anything to put in. */
  private atPlaceholder(range: Selection, put?: (runner: Runner, landing: TextRange) => EditResult): Outcome {
    if (!this.adapter.entry(PLACEHOLDER_REF)) return refused("invalid-range");
    if (range.from.block !== range.to.block || range.from.offset !== 0 || range.to.offset !== 0) return refused("invalid-range");
    if (!put) return done;
    return this.tried((runner) => {
      const created = runner.apply({ type: "insertBlock", blockType: "paragraph" });
      if (!created.ok) return created;
      const landing = runner.resolve(created.selection);
      if (!landing) return { ok: false, reason: "unsupported-structure" };
      return put(runner, landing);
    });
  }

  private split(at: Point): Outcome {
    if (at.block === PLACEHOLDER_REF) return this.intoPlaceholder({ from: at, to: at }, ["", ""]);
    const located = this.locate(at);
    if (typeof located === "string") return refused(located);
    const { entry } = located;
    if (isAtom(entry.block)) {
      // Enter on a root card or divider adds a paragraph after it.
      if (entry.parent !== null) return refused("unsupported");
      return this.outcome(this.runner().apply({ type: "insertBlock", blockType: "paragraph", before: this.nextRoot(entry.root) }));
    }
    // In code it is another line of the same block, or a new line below it, and in a title a new line: nothing is copied.
    if (!isCode(entry.model) && !isTitle(entry.model) && this.splitWeight(entry) > COPY_LIMIT) return refused("too-large");
    return this.outcome(this.runner().apply({ type: "splitBlock", block: at.block, offset: at.offset }));
  }

  private joinBackward(at: Point): Outcome {
    const located = this.locate(at);
    if (typeof located === "string") return refused(located);
    if (isAtom(located.entry.block)) return refused(located.entry.block.kind === "card" ? "protected" : "unsupported");
    if (at.offset !== 0) return refused("invalid-range");
    if (this.backspaceWeight(located.entry) > COPY_LIMIT) return refused("too-large");
    return this.outcome(this.runner().apply({ type: "backspaceAtBlockStart", block: at.block }));
  }

  private joinForward(at: Point): Outcome {
    const located = this.locate(at);
    if (typeof located === "string") return refused(located);
    if (isAtom(located.entry.block)) return refused(located.entry.block.kind === "card" ? "protected" : "unsupported");
    if (at.offset !== located.text.length) return refused("invalid-range");
    const next = this.adapter.neighbor(at.block, 1);
    if (!next) return done;
    if (isAtom(next.block)) return refused(next.block.kind === "card" ? "protected" : "unsupported");
    if (isTitle(next.model) && this.emptyAbove(located.entry, next)) {
      // As on the web, an empty line above a toggle goes, and the caret to the title.
      const result = this.runner().apply({ type: "deleteBlock", block: at.block });
      return this.outcome(result.ok ? { ...result, selection: this.context.binding.createSelection(caretAt(next.block.ref, 0)) } : result);
    }
    if (this.weight(located.entry.model) + this.convertedWeight(next.model) > COPY_LIMIT) return refused("too-large");
    return this.outcome(this.runner().apply({ type: "joinBlocks", block: at.block, next: next.block.ref }));
  }

  /** Whether a block is an empty line right above the toggle with this title, beside it. */
  private emptyAbove({ block, model }: Entry, title: Entry) {
    const tree = this.tree();
    const [line, toggle] = [tree.get(block.ref), title.parent === null ? undefined : tree.get(title.parent)];
    if (model?.kind !== "text-block" || model.length || block.protected?.length || isTitle(model)) return false;
    return !!line && line.parent?.ref === toggle?.parent?.ref && line.index + 1 === toggle?.index;
  }

  private indent(at: Point, indent: boolean): Outcome {
    const located = this.locate(at);
    if (typeof located === "string") return refused(located);
    const { entry } = located;
    if (!entry.item || isAtom(entry.block)) return refused("unsupported");
    const weight = indent ? this.weight(entry.item.model) : this.outdentWeight(entry.item.ref);
    if (weight > COPY_LIMIT) return refused("too-large");
    const keep = this.keepCaret(at, entry.item.ref);
    const intent: EditIntent = { type: indent ? "indentListItem" : "outdentListItem", block: entry.item.ref };
    return this.outcome(this.runner().apply(intent), keep);
  }

  private indentCode({ type, range }: Extract<Edit, { type: "indentCode" | "outdentCode" }>): Outcome {
    const length = () => {
      const block = this.tree().get(range.from.block)?.block;
      return block?.kind === "text-block" ? block.length : 0;
    };
    const before = length();
    const outcome = this.outcome(this.runner().apply({ type, range }));
    return outcome.ok ? { ...outcome, typed: " ".repeat(Math.max(0, length() - before)) } : outcome;
  }

  /** As on the web: a repeating to-do that is checked gets the day it unchecks by itself, and one that is unchecked loses it. */
  private toggleTask(at: Point): Outcome {
    const located = this.locate(at);
    if (typeof located === "string") return refused(located);
    const { item } = located.entry;
    if (item?.kind !== "task") return refused("unsupported");
    const checked = !item.checked;
    const day = uncheckDay(item.model);
    const also = day === undefined ? undefined : { repeatAt: checked ? day : null };
    return this.outcome(this.runner().apply({ type: "setBlockAttribute", block: item.ref, key: "checked", value: checked, also }));
  }

  /** The caret's line into a callout of its own, or out of the callout that holds it. */
  private toggleCallout(at: Point): Outcome {
    if (at.block === PLACEHOLDER_REF) {
      if (!this.adapter.entry(PLACEHOLDER_REF) || at.offset !== 0) return refused("invalid-range");
      return this.tried((runner) => {
        const created = runner.apply({ type: "insertBlock", blockType: "paragraph" });
        return created.ok ? runner.apply({ type: "wrapInCallout", block: created.inserted[0] }) : created;
      });
    }
    const located = this.locate(at);
    if (typeof located === "string") return refused(located);
    const { entry } = located;
    if (isAtom(entry.block)) return refused(entry.block.kind === "card" ? "protected" : "unsupported");
    const parent = entry.parent === null ? undefined : this.tree().get(entry.parent)?.block;
    const inside = parent?.kind === "block" && parent.name === "callout";
    if (this.weight(inside ? parent : entry.model) > COPY_LIMIT) return refused("too-large");
    return this.outcome(this.runner().apply({ type: inside ? "liftFromCallout" : "wrapInCallout", block: at.block }), this.keepCaret(at, at.block));
  }

  /**
   * The selected blocks or list items past the one beside them. The model writes one of the two sides anew, whose lines have
   * other refs then: the selection goes to the lines it was in, at the same offsets.
   */
  private moveBlock({ range, direction }: Extract<Edit, { type: "moveBlock" }>): Outcome {
    if (range.from.block === PLACEHOLDER_REF) return this.adapter.entry(PLACEHOLDER_REF) ? done : refused("invalid-range");
    for (const end of [range.from, range.to]) {
      const located = this.locate(end);
      if (typeof located === "string") return refused(located);
    }
    const refs = () => this.adapter.blocks().map(({ ref }) => ref);
    const before = refs();
    const order = before.indexOf(range.from.block) - before.indexOf(range.to.block) || range.from.offset - range.to.offset;
    if (order > 0) return refused("invalid-range");
    const { from, to } = this.covered(range);
    const result = this.runner().apply({ type: "moveBlock", block: from.block, to: to.block, direction });
    // Without a name: nothing says whether what is in the way is among the selected blocks or beside them.
    if (!result.ok) return refused(result.tooLarge ? "too-large" : refusals[result.reason]);
    return {
      ok: true,
      landing: () => {
        const after = refs();
        const [old, kept] = [new Set(before), new Set(after)];
        const shift = after.findIndex((ref) => !old.has(ref)) - before.findIndex((ref) => !kept.has(ref));
        const now = ({ block, offset }: Point) => point(kept.has(block) ? block : after[before.indexOf(block) + shift], offset);
        return { from: now(from), to: now(to) };
      },
    };
  }

  /** The selection without the lines it only touches at their edge: the end of the first, the start of the last. */
  private covered({ from, to }: Selection): Selection {
    if (from.block === to.block) return { from, to };
    const next = this.adapter.neighbor(from.block, 1)!.block.ref;
    const above = this.adapter.neighbor(to.block, -1)!.block;
    const end = to.offset === 0 ? point(above.ref, blockText(above).length) : to;
    const length = blockText(this.adapter.entry(from.block)!.block).length;
    return { from: end.block !== from.block && length > 0 && from.offset === length ? point(next, 0) : from, to: end };
  }

  /** The caret's line into a toggle, as its title, or the title of one back into a line with what the toggle held below it. */
  private toggleDetails(at: Point): Outcome {
    if (at.block === PLACEHOLDER_REF) {
      if (!this.adapter.entry(PLACEHOLDER_REF) || at.offset !== 0) return refused("invalid-range");
      return this.tried((runner) => {
        const created = runner.apply({ type: "insertBlock", blockType: "paragraph" });
        return created.ok ? runner.apply({ type: "wrapInToggle", block: created.inserted[0] }) : created;
      });
    }
    const located = this.locate(at);
    if (typeof located === "string") return refused(located);
    const { entry } = located;
    if (isAtom(entry.block)) return refused(entry.block.kind === "card" ? "protected" : "unsupported");
    const title = isTitle(entry.model);
    if (this.weight(title ? this.holder(entry) : entry.model) > COPY_LIMIT) return refused("too-large");
    if (title) return this.outcome(this.runner().apply({ type: "unwrapToggle", block: at.block }), this.keepCaret(at, at.block));
    return this.outcome(this.runner().apply({ type: "wrapInToggle", block: at.block }));
  }

  /** A mark on a range, or off it. Over several blocks it is an undo step of its own, within the limits of one update. */
  private toggleMark(range: Selection, mark: Mark): Outcome {
    if (mark.type === "link") return this.setLink(range, mark.href);
    if (isCaret(range)) return refused("unsupported");
    const name = mark.type === "color" ? "textColor" : mark.type;
    const closed = this.closedWithin(range);
    if (closed) return closed;
    const toggle = (runner: Runner) => runner.apply({ type: "toggleMark", range, mark: name, ...("color" in mark && { attrs: { color: mark.color } }) });
    return range.from.block === range.to.block ? this.outcome(toggle(this.runner())) : this.tried(toggle);
  }

  /** Adds, replaces or removes a link, in an undo step of its own. */
  private setLink(range: Selection, href: string | null): Outcome {
    if (isCaret(range)) return refused("unsupported");
    const target = href == null ? null : typedAddress(href);
    if (href != null && !target) return refused("invalid-text");
    const closed = this.closedWithin(range);
    if (closed) return closed;
    const set = (runner: Runner) => runner.apply({ type: "setMark", range, mark: "link", attrs: target ? { href: target } : null });
    return range.from.block === range.to.block ? this.outcome(this.program(set)) : this.tried(set);
  }

  /**
   * What was chosen in the "@" list goes in place of the word it was chosen for, and a space after it, as on the web. When
   * other characters stand there by now, someone changed them meanwhile: nothing is replaced. An undo step of its own.
   */
  private insertInline({ range, expected, inline }: Extract<Edit, { type: "insertInline" }>): Outcome {
    const node = inlineNode(inline);
    if (!node) return refused("unsupported");
    const located = this.locate(range.from);
    if (typeof located === "string") return refused(located);
    if (range.to.block !== range.from.block || located.text.slice(range.from.offset, range.to.offset) !== expected) return refused("conflict");
    if (expected.startsWith("@")) return this.putInline(located.entry, range, node, " ");
    // Someone else made it a longer key or a word.
    if (/^[\p{L}\p{N}]/u.test(located.text.slice(range.to.offset))) return refused("conflict");
    const outcome = this.putInline(located.entry, range, node, "");
    if (!outcome.ok) return outcome;
    // The person goes on writing where they were: after the space or the comma that followed the key.
    const caret = point(range.from.block, range.from.offset + 1 + afterKey(located.text, range.to.offset));
    const text = located.text.slice(0, range.from.offset) + atom + located.text.slice(range.to.offset);
    this.keyLink = { step: this.history.last(), text, caret, arrived: false };
    return { ...outcome, landing: () => ({ from: caret, to: caret }) };
  }

  /**
   * Backspace right after a key has become a link, with the caret still where that left it and the paragraph unchanged,
   * gives the key back as text, as on the web. Undefined for any other deletion.
   */
  private unlinkKey({ from, to }: Selection): Outcome | undefined {
    const link = this.keyLink;
    if (!link || this.history.last() !== link.step) return;
    if (from.block !== to.block || to.block !== link.caret.block || to.offset !== link.caret.offset || from.offset !== to.offset - 1) return;
    const located = this.locate(from);
    if (typeof located === "string" || located.text !== link.text) return;
    const undone = this.undo("undo");
    if (!undone.ok) return;
    this.keyLink = undefined;
    return undone;
  }

  private putInline(entry: Entry, range: TextRange, node: InlineNode, text: string): Outcome {
    // With text on both sides of the range, the model writes what follows in its run again, as after a hard break.
    if (this.weight(entry.model) + COPY_ALLOWANCE.atom > COPY_LIMIT) return refused("too-large");
    const outcome = this.outcome(this.program((runner) => runner.apply({ type: "insertInline", range, ...node, text })));
    return outcome.ok ? { ...outcome, typed: atom + text } : outcome;
  }

  /**
   * The whole link at a point becomes a chip named after its text, as the web's "Chip" makes one: with a space after it to
   * go on writing, unless one follows.
   */
  private linkToChip(at: Point): Outcome {
    const located = this.locate(at);
    if (typeof located === "string") return refused(located);
    const { entry, text } = located;
    const link = entry.model?.kind === "text-block" ? linkAround(entry.model, at.offset) : undefined;
    if (!link) return refused("unsupported");
    const { from, to, attrs } = link;
    const node: InlineNode = { name: "linkChip", attrs: { href: attrs.href ?? "", title: text.slice(from, to).trim(), icon: attrs.icon ?? null } };
    const next = text[to] === hardBreak ? "" : (text[to] ?? "");
    return this.putInline(entry, { from: point(at.block, from), to: point(at.block, to) }, node, /^\s/.test(next) ? "" : " ");
  }

  /**
   * The chip at a point, or just before it, becomes a link with the chip's name as its text and no other formatting, as on
   * the web. The name can be someone else's words, so the text does not count as typed.
   */
  private chipToLink(at: Point): Outcome {
    const located = this.locate(at);
    if (typeof located === "string") return refused(located);
    const { entry } = located;
    const parts = entry.model?.kind === "text-block" ? entry.model.inline : [];
    const chipAt = (offset: number) => parts.find((part) => part.kind === "inline-atom" && part.name === "linkChip" && part.from === offset);
    const chip = chipAt(at.offset) ?? chipAt(at.offset - 1);
    if (chip?.kind !== "inline-atom") return refused("unsupported");
    const href = typeof chip.attrs.href === "string" ? chip.attrs.href : "";
    const text = (typeof chip.attrs.title === "string" && chip.attrs.title.trim()) || displayHref(href);
    if (!href || !text || !validText(text) || text.length > INSERT_LIMIT) return refused("unsupported");
    const block = at.block;
    const range = { from: point(block, chip.from), to: point(block, chip.from + text.length) };
    return this.tried((runner) => {
      const written = runner.apply({ type: "replaceText", range: { from: range.from, to: point(block, chip.to) }, text });
      if (!written.ok) return written;
      // The model gives new text the formatting around it.
      const model = this.tree().get(block)?.block;
      const marks =
        model?.kind === "text-block" ? model.inline.find((part) => part.kind === "text" && part.from <= chip.from && chip.from < part.to) : undefined;
      for (const mark of marks?.kind === "text" ? marks.marks : []) {
        const plain = runner.apply({ type: "toggleMark", range, mark: mark.type, attrs: mark.attrs });
        if (!plain.ok) return plain;
      }
      const linked = runner.apply({ type: "toggleMark", range, mark: "link", attrs: { href, icon: chip.attrs.icon ?? null } });
      return linked.ok ? { ...linked, selection: this.context.binding.createSelection({ from: range.to, to: range.to }) } : linked;
    });
  }

  private setBlockType(at: Point, blockType: TextBlockType): Outcome {
    const located = this.locate(at);
    if (typeof located === "string") return refused(located);
    const { entry } = located;
    if (isAtom(entry.block)) return refused(entry.block.kind === "card" ? "protected" : "unsupported");
    if (!entry.model) return refused("unsupported");
    // Text on a title takes the toggle away; no other type goes with one.
    if (isTitle(entry.model)) return blockType === "paragraph" ? this.toggleDetails(at) : refused("unsupported");
    const listType = blockType === "bullet" ? "bulletList" : blockType === "ordered" ? "orderedList" : blockType === "task" ? "taskList" : undefined;
    if (entry.item) {
      // A line of a quote inside the item starts a list there, below.
      if (listType && entry.parent === entry.item.ref) return blockType === entry.item.kind ? done : this.changeListKind(at, entry.item.list, listType);
      if (entry.first && blockType === "paragraph") {
        // Text on a top-level item lifts it out of its list; a nested item would only move to the outer list.
        if (entry.item.depth > 0) return refused("unsupported");
        if (this.outdentWeight(entry.item.ref) > COPY_LIMIT) return refused("too-large");
        return this.outcome(this.runner().apply({ type: "outdentListItem", block: entry.item.ref }), this.keepCaret(at, entry.item.ref));
      }
    }
    if (this.convertedWeight(entry.model) > COPY_LIMIT) return refused("too-large");
    const keep = this.keepCaret(at, at.block);
    if (listType) return this.outcome(this.runner().apply({ type: "convertToList", block: at.block, listType }), keep);
    const intent: EditIntent =
      blockType === "paragraph" || blockType === "codeBlock"
        ? { type: "setBlockType", block: at.block, blockType }
        : { type: "setBlockType", block: at.block, blockType: "heading", level: blockType === "heading1" ? 1 : blockType === "heading2" ? 2 : 3 };
    return this.outcome(this.runner().apply(intent), keep);
  }

  /** What `setBlockType` and the like do for one line, for the lines of several blocks: an undo step of its own. */
  private formatBlocks(range: Selection, format: BlockFormat | "codeBlock"): Outcome {
    if (format === "codeBlock") return refused("unsupported");
    const closed = this.adapter.closedToggles;
    const outcome = this.tried((runner) => runner.apply({ type: "formatBlocks", range, closed, ...modelFormat(format) }));
    // The page would not grow; the lines are too many for one edit.
    return !outcome.ok && outcome.reason === "too-large" ? refused("range-too-large") : outcome;
  }

  /** Makes the whole list the caret's item is in one of another kind, as the web's commands do. */
  private changeListKind(at: Point, ref: string, listType: "bulletList" | "orderedList" | "taskList"): Outcome {
    const list = this.tree().get(ref)?.block;
    if (list?.kind !== "block") return refused("unsupported");
    if (this.weight(list) > COPY_LIMIT) return refused("too-large");
    return this.outcome(this.runner().apply({ type: "convertToList", block: ref, listType }), this.keepCaret(at, list.children[0].ref));
  }

  /**
   * A divider after the root block holding the caret, or in the place of an empty line; a page body never ends with it.
   * The caret goes on below it: at the start of the text block after it, or in an empty paragraph made there. For a
   * quote, see `toggleQuote`; beside a card or a divider, and in an empty Document, it is a new one.
   */
  private insertBlock(at: Point, blockType: "divider" | "quote"): Outcome {
    let before: string | undefined;
    let emptyLine = false;
    if (at.block !== PLACEHOLDER_REF) {
      const located = this.locate(at);
      if (typeof located === "string") return refused(located);
      const { entry } = located;
      if (blockType === "quote" && !isAtom(entry.block)) return this.toggleQuote(at, entry);
      before = this.nextRoot(entry.root);
      // One that holds something this version does not know, which shows as nothing, stays.
      emptyLine =
        entry.parent === null && entry.model?.kind === "text-block" && entry.model.length === 0 && !entry.block.protected?.length && !isCode(entry.model);
    }
    if (blockType === "divider") {
      const below = before === undefined ? undefined : this.tree().get(before)?.block;
      return this.tried((runner) => {
        const divider = runner.apply({ type: "insertBlock", blockType: "horizontalRule", before });
        if (!divider.ok) return divider;
        const line = below?.kind === "text-block" ? undefined : runner.apply({ type: "insertBlock", blockType: "paragraph", before });
        if (line && !line.ok) return line;
        const selection = line ? line.selection : this.context.binding.createSelection(caretAt(below!.ref, 0));
        const result = emptyLine ? runner.apply({ type: "deleteBlock", block: at.block }) : divider;
        return result.ok ? { ...result, selection } : result;
      });
    }
    return this.outcome(this.quoted({ type: "insertBlock", blockType: "blockquote", before }, before === undefined));
  }

  /** Puts the caret's line in a quote of its own, or takes it out of the quote it is in, as the web's command does. */
  private toggleQuote(at: Point, entry: Entry): Outcome {
    const tree = this.tree();
    const leaf = tree.get(at.block);
    let quote = leaf?.parent;
    while (quote && quote.name !== "blockquote") quote = tree.get(quote.ref)?.parent;
    // Taking out the last line leaves the others where they are; any other line can move the rest of its quote.
    const last = quote && leaf?.parent === quote && quote.kind === "block" && leaf.index === quote.children.length - 1;
    if (this.weight(quote && !last ? quote : entry.model) > COPY_LIMIT) return refused("too-large");
    const keep = this.keepCaret(at, at.block);
    if (quote) return this.outcome(this.runner().apply({ type: "liftFromQuote", block: at.block }), keep);
    return this.outcome(this.quoted({ type: "wrapInQuote", block: at.block }, this.nextRoot(entry.root) === undefined), keep);
  }

  /** Runs an intent that makes a quote, and leaves a paragraph after one that ends the page body. */
  private quoted(intent: EditIntent, last: boolean): EditResult {
    let made: EditResult | undefined;
    const result = this.program((runner) => {
      made = runner.apply(intent);
      if (!made.ok || !last || !this.context.trailingParagraph) return made;
      return runner.apply({ type: "insertBlock", blockType: "paragraph" });
    });
    return result.ok && made ? made : result;
  }

  private deleteBlock(ref: string): Outcome {
    const entry = this.adapter.entry(ref);
    if (!entry) return refused("invalid-range");
    if (entry.block.kind === "card") return refused("protected");
    if (entry.block.kind !== "divider") return refused("unsupported");
    const parent = entry.parent === null ? undefined : this.tree().get(entry.parent)?.block;
    if (isQuote(parent) && this.weight(parent) > COPY_LIMIT) return refused("too-large");
    return this.outcome(this.runner().apply({ type: "deleteBlock", block: ref }));
  }

  private undo(direction: "undo" | "redo"): Outcome {
    const { doc } = this.context;
    if (doc._transaction || doc._transactionCleanups.length) return refused("stale");
    const result = this.history.step(direction);
    if (result.status === "protected") return refused("protected");
    if (result.status === "too-large") return refused("too-large");
    if (result.status !== "applied") return refused("undo-unavailable");
    return this.landing(result.selection);
  }

  // Places

  private nextRoot(root: string): string | undefined {
    const roots = this.context.binding.project().blocks;
    const index = roots.findIndex((block) => block.ref === root);
    return index < 0 ? undefined : roots[index + 1]?.ref;
  }

  private tree() {
    const projection = this.context.binding.project();
    let tree = this.trees.get(projection);
    if (tree) return tree;
    tree = new Map();
    const visit = (blocks: readonly ModelBlock[], parent: ModelBlock | null) =>
      blocks.forEach((block, index) => {
        tree!.set(block.ref, { block, parent, index });
        if (block.kind === "block") visit(block.children, block);
      });
    visit(projection.blocks, null);
    this.trees.set(projection, tree);
    return tree;
  }

  /**
   * Retyping and moving recreate a block, and the model puts the caret at the start of the new one. Keep it where the
   * person had it: the same offset in the block holding the same text at the same position inside the moved unit.
   */
  private keepCaret(at: Point, unit: string): (range: TextRange) => Selection | undefined {
    const entries = this.adapter.blocks();
    const leaf = entries.findIndex((block) => block.ref === at.block);
    const first = entries.findIndex((block) => block.ref === unit || this.adapter.entry(block.ref)?.item?.ref === unit);
    const steps = leaf >= 0 && first >= 0 && first <= leaf ? leaf - first : 0;
    const text = leaf >= 0 ? characters(entries[leaf].runs) : undefined;
    return (range) => {
      if (range.from.block !== range.to.block || range.from.offset !== range.to.offset || range.from.offset !== 0 || text === undefined) return undefined;
      const blocks = this.adapter.blocks();
      const start = blocks.findIndex((block) => block.ref === range.from.block);
      const target = blocks[start + steps];
      if (start < 0 || !target || isAtom(target) || characters(target.runs) !== text) return undefined;
      return { from: point(target.ref, at.offset), to: point(target.ref, at.offset) };
    };
  }

  /** The projected block that holds a display block. */
  private holder({ parent }: Entry): ModelBlock | undefined {
    return parent === null ? undefined : this.tree().get(parent)?.block;
  }

  // What structural edits copy

  /** Text plus allowances for a projected block and everything inside it. Protected content is never copied. */
  private weight(block: ModelBlock | undefined): number {
    return block ? copyWeight(block) : 0;
  }

  /** The same where code can become a line of text: each of its line breaks is written as an element then. */
  private convertedWeight(block: ModelBlock | undefined): number {
    if (block?.kind !== "text-block" || !isCode(block)) return this.weight(block);
    const breaks = block.inline.reduce((total, part) => total + (part.kind === "text" ? part.text.split("\n").length - 1 : 0), 0);
    return this.weight(block) + breaks * COPY_ALLOWANCE.atom;
  }

  private sum(blocks: readonly ModelBlock[]) {
    return blocks.reduce((total, block) => total + this.weight(block), 0);
  }

  /** What lifting an item out of its list recreates, as the model's outdent chooses it. */
  private outdentWeight(itemRef: string): number {
    const tree = this.tree();
    const item = tree.get(itemRef);
    const list = item?.parent && tree.get(item.parent.ref);
    if (!item || !list || list.block.kind !== "block") return this.weight(item?.block);
    const siblings = list.block.children;
    const following = siblings.slice(item.index + 1);
    const holder = list.parent;
    if (holder?.kind === "block" && (holder.name === "listItem" || holder.name === "taskItem")) {
      return this.weight(item.block) + this.sum(following) + this.sum(holder.children.slice(list.index + 1));
    }
    if (item.index === 0) return this.weight(item.block);
    const outer = holder?.kind === "block" ? holder.children : this.context.binding.project().blocks;
    const shiftedAnchors = outer.length >= 3 && list.index + 1 < outer.length;
    const copied = following.length > item.index && !shiftedAnchors ? siblings.slice(0, item.index) : following;
    return this.weight(item.block) + this.sum(copied);
  }

  /**
   * What Enter copies: the block, or in a list item the item, and the rest of the list when it lifts an empty item. On
   * an empty line of a quote or callout with others after it, the rest of it.
   */
  private splitWeight(entry: Entry): number {
    const tree = this.tree();
    const leaf = tree.get(entry.block.ref);
    const holder = leaf?.parent;
    if (leaf && holder?.kind === "block" && isQuote(holder) && entry.model?.kind === "text-block" && entry.model.length === 0) {
      return this.weight(leaf.index < holder.children.length - 1 ? holder : entry.model);
    }
    if (!leaf || holder?.kind !== "block" || (holder.name !== "listItem" && holder.name !== "taskItem")) return this.weight(entry.model);
    const empty = entry.model?.kind === "text-block" && entry.model.length === 0 && leaf.index === holder.children.length - 1;
    if (!empty) return this.weight(holder);
    const item = tree.get(holder.ref);
    const list = item?.parent;
    if (!item || list?.kind !== "block") return this.weight(holder);
    const outer = tree.get(list.ref)?.parent;
    if (outer?.kind === "block" && outer.name === holder.name && item.index === list.children.length - 1) return this.outdentWeight(holder.ref);
    return COPY_ALLOWANCE.block + (item.index > 0 || leaf.index > 0 ? this.sum(list.children.slice(item.index + 1)) : 0);
  }

  /**
   * What Backspace at the start of a block copies: a lifted item, the enclosing quote or callout, or the two joined blocks;
   * at the start of a title the toggle.
   * Empty code becomes a line outside everything that holds it, which copies what follows it there.
   */
  private backspaceWeight(entry: Entry): number {
    const tree = this.tree();
    const leaf = tree.get(entry.block.ref);
    const parent = leaf?.parent;
    if (parent && isCode(entry.model) && !characters(entry.block.runs)) return this.weight(tree.get(entry.root)?.block);
    if (isTitle(entry.model)) return this.weight(this.holder(entry));
    let total = this.convertedWeight(entry.model);
    if (parent?.kind === "block" && (parent.name === "listItem" || parent.name === "taskItem") && leaf!.index === 0) total += this.outdentWeight(parent.ref);
    if (isQuote(parent)) total += this.weight(parent);
    const previous = this.adapter.neighbor(entry.block.ref, -1);
    return total + this.weight(previous?.model);
  }
}

const isCode = (block: ModelBlock | undefined) => block?.kind === "text-block" && block.name === "codeBlock";
/** The title of a toggle: text with marks, and nothing else. */
const isTitle = (block: ModelBlock | undefined) => block?.kind === "text-block" && block.name === "detailsSummary";
const titleText = (line: string) => line.replaceAll(hardBreak, " ");
/** Lines as code holds them: one text with newline characters. */
const codeText = (lines: readonly string[]) => lines.join("\n").replaceAll(hardBreak, "\n");

/** A quote or a callout, which the model edits alike. */
const isQuote = (block: ModelBlock | null | undefined): block is ModelBlock =>
  block?.kind === "block" && (block.name === "blockquote" || block.name === "callout");

export function createDocumentController(context: EditingContext, options: ControllerOptions) {
  return new DocumentController(context, options);
}

// Model programs: several intents run against one binding, in order, stopping at the first refusal.

/**
 * Text with hard breaks: each U+2028 is a hard break element between the text before and after it.
 *
 * A hard break inside a run of text moves the rest of the run into a new text node, so breaks inserted from left to
 * right would copy the text after the caret once per break. The last break goes in first, copying it once; the others
 * and the pieces between them go in before that break, where nothing follows them in their run. The result is the one
 * the left-to-right order gives: text inserted after a break takes the break's (lack of) marks either way.
 */
function insertText(runner: Runner, range: TextRange, text: string): EditResult {
  const pieces = text.split(hardBreak);
  let result: EditResult = replaceRange(runner, range, pieces[0]);
  if (!result.ok || pieces.length === 1) return result;
  const end = textEnd(runner, range, pieces[0], result);
  if (!end) return { ok: false, reason: "unsupported-structure" };
  const { block } = end;
  let { offset } = end;
  const last = runner.apply({ type: "insertHardBreak", block, offset });
  if (!last.ok) return last;
  result = last;
  for (const piece of pieces.slice(1, -1)) {
    result = runner.apply({ type: "insertHardBreak", block, offset });
    if (!result.ok) return result;
    offset++;
    if (!piece) continue;
    result = runner.apply({ type: "replaceText", range: caretAt(block, offset), text: piece });
    if (!result.ok) return result;
    offset += piece.length;
  }
  const final = pieces.at(-1)!;
  // Without a last piece the caret stays after the last break: its relative position follows it.
  if (!final) return { ...result, selection: last.selection };
  return runner.apply({ type: "replaceText", range: caretAt(block, offset + 1), text: final });
}

/** One intent that replaces a range, in one block or over several, by text without hard breaks. */
function replaceRange(runner: Runner, range: TextRange, text: string): EditResult {
  if (range.from.block === range.to.block) return runner.apply({ type: "replaceText", range, text });
  return runner.apply({ type: "replaceAcrossBlocks", from: range.from, to: range.to, text });
}

/** Where text put in place of a range ends: over several blocks the model may leave it in another one than the first. */
function textEnd(runner: Runner, { from, to }: TextRange, text: string, result: EditResult & { ok: true }): Point | undefined {
  return from.block === to.block ? point(from.block, from.offset + text.length) : runner.resolve(result.selection)?.to;
}

/** Deletes dividers. */
function deleteBlocks(runner: Runner, blocks: readonly string[]): EditResult {
  let result: EditResult = { ok: true, inserted: [], changed: [], removed: [], selection: null };
  for (const block of blocks) if (!(result = runner.apply({ type: "deleteBlock", block })).ok) break;
  return result;
}

/**
 * Lines as if Enter were pressed between them: the first replaces the range, each further one starts a new block. A
 * blank line does not end the quote or callout it is pasted into.
 *
 * `blank`: how many blank lines come first where the range covers whole lines. The first line with text replaces the
 * range then, and Enter at its start makes the blank ones. Blank text in place of a whole list would take the list away,
 * and the lines after it would go into the block below.
 */
function pasteLines(runner: Runner, range: TextRange, lines: readonly string[], blank = 0): EditResult {
  const first = lines[blank];
  let result = insertText(runner, range, first);
  if (!result.ok || lines.length === 1) return result;
  const end = textEnd(runner, range, first, result);
  if (!end) return { ok: false, reason: "unsupported-structure" };
  let { block, offset: caret } = end;
  for (let made = 0; made < blank; made++) {
    result = runner.apply({ type: "splitBlock", block, offset: caret - first.length, stay: true });
    if (!result.ok) return result;
    const landing = runner.resolve(result.selection);
    if (!landing) return { ok: false, reason: "unsupported-structure" };
    block = landing.from.block;
    caret = landing.from.offset + first.length;
    result = { ...result, selection: runner.select(caretAt(block, caret)) };
  }
  for (const line of lines.slice(blank + 1)) {
    result = runner.apply({ type: "splitBlock", block, offset: caret, stay: true });
    if (!result.ok) return result;
    const landing = runner.resolve(result.selection);
    if (!landing) return { ok: false, reason: "unsupported-structure" };
    block = landing.from.block;
    caret = landing.from.offset;
    if (!line) continue;
    result = insertText(runner, caretAt(block, caret), line);
    if (!result.ok) return result;
    caret += line.length;
  }
  return result;
}

const isCaret = ({ from, to }: Selection) => from.block === to.block && from.offset === to.offset;

/** The link at an offset of a text block, or else the one that ends there: as far as text has the same link. */
function linkAround({ inline }: Extract<ModelBlock, { kind: "text-block" }>, offset: number) {
  const linkOf = (index: number) => {
    const part = inline[index];
    return part?.kind === "text" && !part.protected ? part.marks.find(({ type }) => type === "link") : undefined;
  };
  const here = inline.findIndex((part) => part.from <= offset && offset < part.to);
  const at = here >= 0 && linkOf(here) ? here : inline.findIndex((part) => part.to === offset);
  const link = linkOf(at);
  if (!link) return undefined;
  const same = (index: number) => {
    const other = linkOf(index);
    return !!other && JSON.stringify(other.attrs) === JSON.stringify(link.attrs);
  };
  let [first, last] = [at, at];
  while (same(first - 1)) first--;
  while (same(last + 1)) last++;
  return { from: inline[first].from, to: inline[last].to, attrs: link.attrs };
}

/** The node of an `insertInline` edit. The model checks its name and its attributes. */
function inlineNode(json: string): InlineNode | undefined {
  try {
    const { name, attrs } = JSON.parse(json) as InlineNode;
    return typeof name === "string" && attrs && typeof attrs === "object" ? { name, attrs } : undefined;
  } catch {
    return undefined;
  }
}

/** What the model calls a format. */
function modelFormat(format: BlockFormat) {
  switch (format) {
    case "heading1":
    case "heading2":
    case "heading3":
      return { format: "heading", level: format === "heading1" ? 1 : format === "heading2" ? 2 : 3 } as const;
    case "bullet":
      return { format: "bulletList" } as const;
    case "ordered":
      return { format: "orderedList" } as const;
    case "task":
      return { format: "taskList" } as const;
    case "quote":
      return { format: "blockquote" } as const;
    default:
      return { format };
  }
}

/** The range an edit starts from: the selection its undo step restores. */
function editRange(edit: Edit): TextRange | undefined {
  if ("range" in edit) return edit.range;
  if ("at" in edit) return { from: edit.at, to: edit.at };
}

/** The block text a text edit leaves, as Swift predicted it. */
function predictText(text: string, edit: Edit): string | undefined {
  if (edit.type === "insert") return text.slice(0, edit.at.offset) + edit.text + text.slice(edit.at.offset);
  if (edit.type === "replace" || edit.type === "delete") {
    const inserted = edit.type === "replace" ? edit.text : "";
    return text.slice(0, edit.range.from.offset) + inserted + text.slice(edit.range.to.offset);
  }
}

/** The selection an undone edit brings back. A key that became a link is no selection: the caret was after it. */
function stepRange(edit: Edit): TextRange | undefined {
  return edit.type === "insertInline" && !edit.expected.startsWith("@") ? { from: edit.range.to, to: edit.range.to } : editRange(edit);
}

/** 1 where a character that ends a key follows in the line. */
const afterKey = (text: string, offset: number) => (offset < text.length && text[offset] !== hardBreak ? 1 : 0);

function landing(edit: Edit) {
  return edit.type === "insert" ? { block: edit.at.block, offset: edit.at.offset + edit.text.length } : undefined;
}

/** The members from `start` that can be applied as one model edit: typing at the landing point, or backspaces. */
export function coalescedGroup(edits: readonly BatchMember[], start: number): BatchMember[] {
  const group = [edits[start]];
  const first = edits[start].edit;
  if (first.type !== "insert" && first.type !== "delete") return group;
  if (first.type === "insert" && first.text.includes(hardBreak)) return group;
  let length = first.type === "insert" ? first.text.length : 0;
  for (let index = start + 1; index < edits.length; index++) {
    const previous = edits[index - 1].edit;
    const next = edits[index].edit;
    const continues =
      next.type === "insert" && previous.type === "insert"
        ? next.at.block === previous.at.block && next.at.offset === landing(previous)!.offset && !next.text.includes(hardBreak)
        : next.type === "delete" && previous.type === "delete"
          ? next.range.to.block === previous.range.from.block && next.range.to.offset === previous.range.from.offset && textEditBlock(next) !== undefined
          : false;
    if (!continues || next.type !== first.type) break;
    if (next.type === "insert" && (length += next.text.length) > INSERT_LIMIT) break;
    group.push(edits[index]);
  }
  return group;
}

export function coalesce(group: readonly BatchMember[]): Edit {
  const first = group[0].edit;
  const last = group.at(-1)!.edit;
  if (first.type === "insert") return { type: "insert", at: first.at, text: group.map(({ edit }) => (edit.type === "insert" ? edit.text : "")).join("") };
  if (first.type !== "delete" || last.type !== "delete") throw new Error("Only insertions and deletions coalesce");
  return { type: "delete", range: { from: last.range.from, to: first.range.to } };
}
