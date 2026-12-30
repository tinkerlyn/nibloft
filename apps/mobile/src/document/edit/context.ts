import * as Y from "yjs";
import {
  bindDocument,
  DOCUMENT_EDIT_ORIGIN,
  DOCUMENT_METADATA_ORIGIN,
  DOCUMENT_REPAIR_ORIGIN,
  writtenBy,
  type Block as ModelBlock,
  type DocumentBinding,
  type DocumentEditTracking,
  type DocumentProjection,
  type ProjectionListener,
  type RelativeSelection,
  type TextPoint,
  type Written,
} from "../../reuse/document";
import { bytesToBase64 } from "../../reuse/surface";

/** The undo manager's capture window: edits closer together than this undo as one step. */
export const CAPTURE_WINDOW_MS = 500;
/**
 * The most bytes the updates of one undo or redo step, or of one attempt, may add up to before they are released. The
 * server refuses a decoded update over 128 KiB (the journal's `UPDATE_LIMIT`); this leaves a margin for the updates of
 * one step merged into one.
 */
export const UPDATE_LIMIT = 96 * 1024;

export interface ContextOptions {
  tracking?: DocumentEditTracking;
  /** True for a page body, false for a synced block's content. */
  trailingParagraph?: boolean;
}

/** What an undo or redo step did. Every outcome but `applied` leaves the Document as it was. */
export type StepResult =
  /** `selection`: after an undo the one from before the step's first edit, after a redo the caret its last one left. */
  | { readonly status: "applied"; readonly selection: RelativeSelection | null }
  /** Nothing to undo or redo. */
  | { readonly status: "unavailable" }
  /** The step would change content the model now protects; both stacks were cleared. */
  | { readonly status: "protected" }
  /**
   * The step's updates add up to more than `UPDATE_LIMIT` bytes, more than the server takes: they were withheld, the
   * editing document rebuilt as it was before the step, and both stacks cleared.
   */
  | { readonly status: "too-large" }
  /**
   * Yjs produced a result other replicas would decode differently or one that loses text, or failed: the step's update
   * was withheld, the editing document rebuilt as it was before the step, and both stacks cleared.
   */
  | { readonly status: "diverged" };

/** Undo for the controllers of one context: shared, so every pane undoes the same history. */
export interface UndoHistory {
  /** The selection before the edit being applied, stored on the step it starts: undoing the step brings it back. */
  before: RelativeSelection | null;
  /**
   * Where the edit just applied left the caret, best first. The first place that can be remembered is stored on the step it
   * is in, and redoing the step puts the caret there. One beside a card or a divider cannot.
   */
  landed(places: readonly TextPoint[]): void;
  canUndo(): boolean;
  canRedo(): boolean;
  /** The last step, to tell later whether it is still the last. */
  last(): unknown;
  step(direction: "undo" | "redo"): StepResult;
  group<T>(run: () => T, open?: boolean): T;
  closeStep(): void;
}

type StackItem = (typeof Y.UndoManager.prototype.undoStack)[number];
type UpdateListener = (update: Uint8Array, origin: unknown) => void;
type WrittenListener = (written: Written | undefined) => void;
type Type = Y.AbstractType<unknown>;

/** What a step of the history reaches. */
interface Reach {
  readonly insertions: unknown;
  readonly deletions: unknown;
  /** The blocks it inserted, deleted or changed, and every copy of one that an undo or redo wrote in its place. */
  readonly blocks: ReadonlySet<unknown>;
  /** It only wrote or deleted characters and their marks: undone, it takes away the person's own characters alone. */
  readonly typing: boolean;
}

/** The selection before a step's first edit, and the caret after its last one. */
const BEFORE = "nibloft:before";
const AFTER = "nibloft:after";
/** The attributes an editor stamps on a block someone typed in: who edited it last, and when. */
const STAMPS: ReadonlySet<string | null> = new Set(["editedBy", "editedByName", "editedAt"]);

/**
 * What the controllers of one page edit: a bound Document, its undo history and the stream of updates that may leave
 * this device. The session (or a test, or the prototype screen) creates it from an integrated fragment, shares it
 * between the panes showing the page and destroys it.
 *
 * ## Contract for the session
 *
 * Undo and redo run through Yjs's undo manager, which can produce an item other replicas integrate at a different
 * place than this one did (Yjs 13.6.33; upstream issue 864). The context therefore holds back every update an undo
 * or redo step makes, checks it against a mirror replica that has received exactly the updates already released, and
 * releases it only if both replicas agree and it fits in `UPDATE_LIMIT`. Otherwise, and for an attempt the controller
 * refuses, the editing document cannot be put back in place: the context builds a new Y.Doc holding what the editing
 * document held before (a new client ID, but the same item IDs and so the same refs), replaces the editing document
 * with it and discards the updates held back. Whatever wrote meanwhile, in any origin, is discarded with them. To keep
 * those updates off the journal and the network, the session must:
 *
 * - write to the journal and send to peers only the updates `onUpdate` delivers, never from `doc.on("update")`, and
 *   never encode the editing document's state itself (`encodeReleased` gives the released state);
 * - apply peers' updates to `context.doc` as read at that moment, outside Yjs transactions and their listeners, and
 *   after `onReplace` stop using the document it replaced (the context leaves it to the session to destroy);
 * - not read the editing document between an undo step and its result: the controller's `undo` and `redo` run the
 *   whole step synchronously, so nothing else runs in between.
 *
 * Nothing else changes for the session after `onReplace`. Peers' updates that the replaced document still held as
 * pending (waiting for an update they build on) are carried over into the new one, so the session goes on applying
 * updates as they come, re-requests nothing and sends nothing again: the released state is what it was. The carry-over
 * reads `store.pendingStructs` and `store.pendingDs`, which Yjs declares in its typings but does not document; the
 * pending tests in `test/document/edit/rebuild.test.ts` are what would catch a change, so a Yjs upgrade must run them.
 *
 * A released update can carry content deleted within the same step or attempt. Yjs collects nothing while updates are
 * held, so a transaction in an origin the undo manager does not track that inserts and deletes the same text releases
 * the deleted text in full, where Yjs would otherwise send a placeholder. No model path writes that way and replicas
 * decode the same document, but those bytes count toward `UPDATE_LIMIT` and the deleted text reaches the journal.
 */
export class EditingContext implements UndoHistory {
  readonly trailingParagraph: boolean;
  before: RelativeSelection | null = null;
  /** The step the edit being applied wrote to. */
  private written: StackItem | undefined;
  private readonly tracking?: DocumentEditTracking;
  private readonly field: string;
  private current!: { doc: Y.Doc; fragment: Y.XmlFragment; binding: DocumentBinding; manager: Y.UndoManager; release: () => void };
  /** Every update released so far, and nothing else: what other replicas have or will have. */
  private mirror: Y.Doc;
  private readonly updateListeners = new Set<UpdateListener>();
  private readonly writtenListeners = new Set<WrittenListener>();
  private readonly replaceListeners = new Set<(previous: Y.Doc) => void>();
  private readonly projectionListeners = new Set<ProjectionListener>();
  private readonly stackListeners = new Set<() => void>();
  private readonly settledListeners = new Set<() => void>();
  private held: { update: Uint8Array; origin: unknown }[] | undefined;
  private heldSize = 0;
  private stepTransactions: Y.Transaction[] = [];
  /** What each step reaches, until the next undo or redo writes copies. */
  private reaches = new WeakMap<StackItem, Reach>();
  /** The undo or redo step running now is typing alone. */
  private typing = false;
  private destroyed = false;

  constructor(fragment: Y.XmlFragment, { tracking, trailingParagraph = true }: ContextOptions = {}) {
    const doc = fragment.doc;
    if (!doc) throw new TypeError("Bind an integrated Y.XmlFragment");
    this.trailingParagraph = trailingParagraph;
    this.tracking = tracking;
    this.field = fieldOf(doc, fragment);
    this.mirror = new Y.Doc({ gc: doc.gc });
    Y.applyUpdate(this.mirror, Y.encodeStateAsUpdate(doc));
    this.attach(doc, fragment);
  }

  get doc() {
    return this.current.doc;
  }

  get fragment() {
    return this.current.fragment;
  }

  get binding() {
    return this.current.binding;
  }

  /** Tracks only `DOCUMENT_EDIT_ORIGIN`, with the 500 ms capture window. */
  get undoManager() {
    return this.current.manager;
  }

  get history(): UndoHistory {
    return this;
  }

  /** True while an undo or redo step or an attempt runs and is checked: projections published meanwhile may not show. */
  get stepping() {
    return this.held !== undefined;
  }

  /** Updates that may leave this device, local and remote alike, in order. Returns an unsubscribe function. */
  onUpdate(listener: UpdateListener) {
    this.updateListeners.add(listener);
    return () => void this.updateListeners.delete(listener);
  }

  /**
   * What this device's own transactions wrote (`writtenBy` of the document model), in order, each before the update it
   * made, if it made one; undefined for one the model cannot tell. Only of what is released: a step or an attempt that
   * is taken back wrote nothing. Returns an unsubscribe function.
   */
  onWritten(listener: WrittenListener) {
    this.writtenListeners.add(listener);
    return () => void this.writtenListeners.delete(listener);
  }

  /** The released state a replica with `stateVector` lacks: what syncing it may send. */
  encodeReleased(stateVector?: Uint8Array) {
    return Y.encodeStateAsUpdate(this.mirror, stateVector);
  }

  /** Called after the editing document was replaced; `context.doc` and `binding` are the new ones. */
  onReplace(listener: (previous: Y.Doc) => void) {
    this.replaceListeners.add(listener);
    return () => void this.replaceListeners.delete(listener);
  }

  /** The binding's published projections, across replacements of the editing document. */
  subscribe(listener: ProjectionListener) {
    this.projectionListeners.add(listener);
    return () => void this.projectionListeners.delete(listener);
  }

  /** Undo or redo availability may have changed. */
  onStack(listener: () => void) {
    this.stackListeners.add(listener);
    return () => void this.stackListeners.delete(listener);
  }

  /** An undo or redo step or an attempt was released: projections held back while it ran may show now. */
  onSettled(listener: () => void) {
    this.settledListeners.add(listener);
    return () => void this.settledListeners.delete(listener);
  }

  canUndo() {
    return this.current.manager.canUndo();
  }

  canRedo() {
    return this.current.manager.canRedo();
  }

  last(): unknown {
    return this.current.manager.undoStack.at(-1);
  }

  /** Undoes or redoes one step, guarded as the contract above describes. */
  step(direction: "undo" | "redo"): StepResult {
    const manager = this.current.manager;
    manager.stopCapturing();
    const stack = () => (direction === "undo" ? manager.undoStack : manager.redoStack);
    while (stack().length) {
      const top = stack().at(-1)!;
      if (!this.editable(top)) {
        manager.clear();
        return { status: "protected" };
      }
      const result = this.guarded(direction);
      // A step that changed nothing is dropped by Yjs; the next one is checked before it runs.
      if (result) return result;
    }
    return { status: "unavailable" };
  }

  /**
   * Runs several model edits as one undo step: the first opens a step, the rest join it whatever their timing. `open`:
   * edits within the capture window after them join it as well, as they join any other.
   */
  group<T>(run: () => T, open = false): T {
    const manager = this.current.manager;
    manager.stopCapturing();
    const timeout = manager.captureTimeout;
    let opened = false;
    const added = () => {
      if (!opened && manager.undoStack.length) {
        opened = true;
        manager.captureTimeout = Number.POSITIVE_INFINITY;
      }
    };
    manager.on("stack-item-added", added);
    try {
      return run();
    } finally {
      manager.off("stack-item-added", added);
      manager.captureTimeout = timeout;
      if (!open) manager.stopCapturing();
    }
  }

  landed(places: readonly TextPoint[]) {
    const step = this.written;
    this.written = undefined;
    if (!step) return;
    step.meta.delete(AFTER);
    for (const place of places) {
      const caret = this.binding.createSelection({ from: place, to: place });
      if (caret) return step.meta.set(AFTER, caret);
    }
  }

  /** The next edit starts an undo step of its own. */
  closeStep() {
    this.current.manager.stopCapturing();
  }

  destroy() {
    if (this.destroyed) return;
    this.destroyed = true;
    this.current.release();
    this.mirror.destroy();
    for (const set of [
      this.updateListeners,
      this.writtenListeners,
      this.replaceListeners,
      this.projectionListeners,
      this.stackListeners,
      this.settledListeners,
    ])
      set.clear();
  }

  // The editing document

  private attach(doc: Y.Doc, fragment: Y.XmlFragment) {
    const binding = bindDocument(fragment, this.tracking, { trailingParagraph: this.trailingParagraph });
    const manager = new Y.UndoManager(fragment, {
      trackedOrigins: new Set<unknown>([DOCUMENT_EDIT_ORIGIN]),
      captureTimeout: CAPTURE_WINDOW_MS,
      // The first characters of an empty paragraph come with the text that holds them. Undoing them leaves that text,
      // empty: someone else's characters may stand in it, or be on their way.
      deleteFilter: (item) => !(this.typing && item.content instanceof Y.ContentType && item.content.type instanceof Y.XmlText),
    });
    const onUpdate = (update: Uint8Array, origin: unknown) => {
      if (this.held) {
        this.held.push({ update, origin });
        this.heldSize += update.length;
      } else this.release(update, origin);
    };
    const onTransaction = (transaction: Y.Transaction) => {
      if (this.held) {
        // Told now, while the transaction lists what it deleted, and kept with it until it is released.
        if (transaction.local) writtenBy(fragment, transaction);
        this.stepTransactions.push(transaction);
      } else {
        this.wrote(transaction);
        this.observe(transaction);
      }
    };
    const stack = () => {
      for (const listener of [...this.stackListeners]) listener();
    };
    const added = ({ stackItem, origin }: { stackItem: StackItem; origin: unknown }) => {
      if (origin === DOCUMENT_EDIT_ORIGIN && this.before) stackItem.meta.set(BEFORE, this.before);
    };
    const wrote = ({ stackItem, origin }: { stackItem: StackItem; origin: unknown }) => {
      if (origin === DOCUMENT_EDIT_ORIGIN) this.written = stackItem;
    };
    // Undo moves a step to the redo stack as a new item: it keeps both places the step stored, and the other way round.
    const popped = ({ stackItem, type }: { stackItem: StackItem; type: "undo" | "redo" }) => {
      const counterpart = (type === "undo" ? manager.redoStack : manager.undoStack).at(-1);
      for (const key of [BEFORE, AFTER]) {
        const place = stackItem.meta.get(key);
        if (counterpart && place && !counterpart.meta.has(key)) counterpart.meta.set(key, place);
      }
    };
    doc.on("update", onUpdate);
    doc.on("afterTransaction", onTransaction);
    manager.on("stack-item-added", added);
    for (const event of ["stack-item-added", "stack-item-updated"] as const) manager.on(event, wrote);
    manager.on("stack-item-popped", popped);
    for (const event of ["stack-item-added", "stack-item-popped", "stack-cleared"] as const) manager.on(event, stack);
    const unsubscribe = binding.subscribe((projection, changes) => {
      for (const listener of [...this.projectionListeners]) listener(projection, changes);
    });
    this.current = {
      doc,
      fragment,
      binding,
      manager,
      release: () => {
        unsubscribe();
        doc.off("update", onUpdate);
        doc.off("afterTransaction", onTransaction);
        manager.destroy();
        binding.destroy();
      },
    };
  }

  private wrote(transaction: Y.Transaction) {
    if (!transaction.local) return;
    const written = writtenBy(this.current.fragment, transaction);
    for (const listener of [...this.writtenListeners]) listener(written);
  }

  private release(update: Uint8Array, origin: unknown) {
    Y.applyUpdate(this.mirror, update, origin);
    for (const listener of [...this.updateListeners]) listener(update, origin);
  }

  /** One undo or redo with only the top stack item visible to Yjs; undefined if that item changed nothing. */
  private guarded(direction: "undo" | "redo"): StepResult | undefined {
    const manager = this.current.manager;
    const items = direction === "undo" ? manager.undoStack : manager.redoStack;
    const rest = items.splice(0, items.length - 1);
    const [step] = items;
    this.typing = !!this.reachOf(step)?.typing;
    // Yjs (13.6.33) looks up the copy of an item and deletes the whole of what it finds, also when the copy has merged
    // with the text restored after it, which may be someone else's: tell it where the step's own copies start and end.
    step.insertions = latest(this.current.doc.store, step.insertions);
    const { doc } = this.current;
    const run = this.holding(() => {
      doc.on("beforeTransaction", splitAtCopies);
      try {
        return direction === "undo" ? manager.undo() : manager.redo();
      } finally {
        doc.off("beforeTransaction", splitAtCopies);
        this.typing = false;
        this.reaches = new WeakMap();
        items.unshift(...rest);
        manager.stopCapturing();
      }
    });
    if (!run.failed && !run.value && !run.held.length) return undefined;
    // None of these steps reached the mirror: it still holds the state from before.
    if (run.failed || this.loses(step, run.transactions)) {
      this.restore("mirror");
      return { status: "diverged" };
    }
    if (run.bytes > UPDATE_LIMIT) {
      this.restore("mirror");
      return { status: "too-large" };
    }
    if (this.verify(run.held, run.transactions)) {
      this.releaseHeld(run.held, run.transactions, true);
      const place = run.value?.meta.get(direction === "undo" ? BEFORE : AFTER) as RelativeSelection | undefined;
      return { status: "applied", selection: place ?? null };
    }
    this.restore(run.transactions);
    return { status: "diverged" };
  }

  /**
   * Runs several model edits all or nothing. Their updates are held while `run` runs; if `keep` then accepts its result,
   * they are released, and otherwise the editing document is rebuilt as it was before (as for a diverged undo step,
   * under the same contract, with both stacks cleared) and nothing leaves this device. `heldBytes` tells `run` how
   * much it has written so far, so that it can stop early.
   */
  attempt<T>(run: () => T, keep: (result: T, size: AttemptSize) => boolean): { readonly result: T; readonly kept: boolean } {
    const attempt = this.holding(run);
    if (attempt.failed) {
      this.restore("mirror");
      throw attempt.error;
    }
    const result = attempt.value as T;
    if (!keep(result, { bytes: attempt.bytes, undo: restoredBytes(this.current.doc.store, attempt.transactions) })) {
      if (attempt.held.length) this.restore("mirror");
      return { result, kept: false };
    }
    this.releaseHeld(attempt.held, attempt.transactions);
    return { result, kept: true };
  }

  /** The bytes of the updates held back so far by the step or attempt running now. */
  get heldBytes() {
    return this.heldSize;
  }

  /**
   * Runs `run` with every update and transaction held back: nothing is released or observed meanwhile. Yjs collects
   * nothing deleted meanwhile either, whatever the origin, so that a document rebuilt from the one before the step
   * finds every item as it was (`releaseHeld` collects it once the updates are released).
   */
  private holding<T>(run: () => T) {
    this.held = [];
    this.heldSize = 0;
    this.stepTransactions = [];
    const { doc } = this.current;
    const gcFilter = doc.gcFilter;
    // Held updates are encoded with nothing collected: a transaction in an origin the undo manager does not track that
    // inserts and deletes the same text releases the deleted text in full (no model path does; see the contract).
    doc.gcFilter = () => false;
    let value: T | undefined;
    let failed = false;
    let error: unknown;
    try {
      value = run();
    } catch (caught) {
      // Yjs can throw in the middle of an undo step (upstream issue 858); whatever it wrote is withheld.
      failed = true;
      error = caught;
    } finally {
      doc.gcFilter = gcFilter;
    }
    const held = this.held;
    const transactions = this.stepTransactions;
    const bytes = this.heldSize;
    this.held = undefined;
    this.heldSize = 0;
    this.stepTransactions = [];
    return { value, failed, error, held, transactions, bytes };
  }

  /**
   * Releases held updates; `mirrored` when verifying a step already applied them to the mirror. Then Yjs collects what
   * the held transactions deleted, as it would have in their cleanup.
   */
  private releaseHeld(held: readonly { update: Uint8Array; origin: unknown }[], transactions: readonly Y.Transaction[], mirrored = false) {
    for (const transaction of transactions) this.wrote(transaction);
    for (const { update, origin } of held) {
      if (mirrored) for (const listener of [...this.updateListeners]) listener(update, origin);
      else this.release(update, origin);
    }
    const { doc } = this.current;
    if (doc.gc) for (const transaction of transactions) Y.tryGc(transaction.deleteSet, doc.store, doc.gcFilter);
    for (const listener of [...this.settledListeners]) listener();
  }

  /**
   * Whether a step took away what it had not written, or brought back less than it had deleted: text would be lost, and
   * maybe someone else's. The first cannot happen while `observe` drops the steps it should, nor the second while
   * `splitAtCopies` leaves Yjs nothing to split.
   */
  private loses(step: StackItem, transactions: readonly Y.Transaction[]): boolean {
    const { store } = this.current.doc;
    const taken = transactions.map(({ deleteSet }) => without(deleteSet, step.insertions));
    const missing = latest(store, without(step.deletions, step.insertions));
    let lost = false;
    for (const set of [...taken, missing]) {
      eachStruct(store, set, (struct) => {
        // An empty text goes with its block: the one that undoing its first characters left (`deleteFilter`).
        const text = struct.content instanceof Y.ContentType && struct.content.type instanceof Y.XmlText;
        lost ||= struct.deleted && struct.countable && struct.parentSub === null && !text;
      });
    }
    return lost;
  }

  /**
   * Applies the step's updates to the mirror and compares, for every type the step inserted into, the order of all its
   * items (deleted ones too, since later insertions refer to them), and for every attribute it set, the winning item.
   */
  private verify(held: readonly { update: Uint8Array }[], transactions: readonly Y.Transaction[]): boolean {
    const store = this.current.doc.store;
    const lists = new Set<Type>();
    const keys = new Map<Type, Set<string>>();
    try {
      for (const transaction of transactions) {
        transaction.afterState.forEach((end, client) => {
          const start = transaction.beforeState.get(client) ?? 0;
          const structs = store.clients.get(client);
          if (end <= start || !structs) return;
          for (let index = Y.findIndexSS(structs, start); index < structs.length && structs[index].id.clock < end; index++) {
            const struct = structs[index];
            if (!(struct instanceof Y.Item)) continue;
            const parent = struct.parent as Type;
            if (struct.parentSub === null) lists.add(parent);
            else {
              let set = keys.get(parent);
              if (!set) keys.set(parent, (set = new Set()));
              set.add(struct.parentSub);
            }
          }
        });
      }
      for (const { update } of held) Y.applyUpdate(this.mirror, update);
      for (const list of lists) {
        const other = counterpart(this.mirror, list);
        if (!other || !sameOrder(itemRuns(list), itemRuns(other))) return false;
      }
      for (const [type, names] of keys) {
        const other = counterpart(this.mirror, type);
        if (!other) return false;
        for (const name of names) if (idKey(type._map.get(name)?.id) !== idKey(other._map.get(name)?.id)) return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  /**
   * Replaces the editing document with a new one holding what it held before the step or attempt, and clears both
   * stacks with the undo manager. From `"mirror"`, the released state, when the held updates never reached the mirror.
   * From the step's transactions when verifying it applied them to the mirror: every struct of the editing document
   * below the state vector the step started from, deleted as it was then (nothing deleted during the step was collected,
   * see `holding`); the mirror is then rebuilt from the result. Either way, the peers' updates the editing document holds
   * as pending are carried over.
   */
  private restore(source: "mirror" | readonly Y.Transaction[]) {
    const previous = this.current.doc;
    const { gc } = previous;
    // A new client ID: Yjs takes items of its own ID arriving from elsewhere for a clash, and the withheld update used
    // clocks of the old one. Item IDs, and so refs, stay what they were.
    const fresh = new Y.Doc({ gc });
    // Create the typed fragment before loading, as the model requires.
    const fragment = fresh.getXmlFragment(this.field);
    if (source === "mirror" || !source.length) Y.applyUpdate(fresh, Y.encodeStateAsUpdate(this.mirror));
    else {
      const before = source[0].beforeState;
      const deletedNow = Y.createDeleteSetFromStructStore(previous.store);
      // Copies: merging sorts and joins the ranges of the sets it is given.
      const deletedByStep = Y.mergeDeleteSets(source.map((transaction) => copyDeleteSet(transaction.deleteSet)));
      const deletions = without(deletedNow, deletedByStep, before);
      // createDocFromSnapshot refuses a document that collects garbage, since collected content cannot come back; here
      // nothing the snapshot shows was collected.
      previous.gc = false;
      try {
        Y.createDocFromSnapshot(previous, Y.createSnapshot(deletions, before), fresh);
      } finally {
        previous.gc = gc;
      }
      this.mirror.destroy();
      this.mirror = new Y.Doc({ gc });
      Y.applyUpdate(this.mirror, Y.encodeStateAsUpdate(fresh));
    }
    // Only now: the mirror holds what was released, and these updates were not (Yjs releases them once they apply).
    // Yjs declares these two in its typings but does not document them: the pending tests in rebuild.test.ts catch a
    // change, so a Yjs upgrade must run them.
    const { pendingStructs, pendingDs } = previous.store;
    if (pendingStructs) Y.applyUpdateV2(fresh, pendingStructs.update);
    if (pendingDs) Y.applyUpdateV2(fresh, pendingDs);
    this.current.release();
    this.attach(fresh, fragment);
    for (const listener of [...this.replaceListeners]) listener(previous);
    for (const listener of [...this.stackListeners]) listener();
  }

  // Protected content

  /**
   * Whether a stack item changes only what the model currently lets this device edit: no opaque block or protected
   * text, and nothing inside one, on the way from each changed type to the root.
   */
  private editable(item: StackItem): boolean {
    const store = this.current.doc.store;
    const tree = projectionTree(this.current.binding.project());
    const lists = new Set<Type>();
    const attributes = new Set<Type>();
    const removed: Y.Item[] = [];
    try {
      eachStruct(store, item.insertions, (struct) => {
        let target = struct;
        while (target.redone) target = Y.getItem(store, target.redone) as Y.Item;
        if (target.deleted) return;
        if (target.parentSub !== null) attributes.add(target.parent as Type);
        else {
          lists.add(target.parent as Type);
          removed.push(target);
        }
      });
      eachStruct(store, item.deletions, (struct) => {
        if (!struct.deleted || Y.isDeleted(item.insertions, struct.id)) return;
        const parent = liveParent(store, struct);
        if (!parent) return;
        if (struct.parentSub !== null) attributes.add(parent);
        else lists.add(parent);
      });
    } catch {
      return false;
    }
    for (const type of [...lists, ...attributes]) if (!this.editableType(type, tree)) return false;
    for (const struct of removed) if (!this.removable(struct, tree)) return false;
    return true;
  }

  private editableType(type: Type, tree: ProjectionTree): boolean {
    if (type === (this.current.fragment as unknown)) return true;
    // The attributes of a mention, a link chip and the like, which a copy of one writes, are content of its text block.
    const inline = type instanceof Y.XmlText || (type instanceof Y.XmlElement && type.parent instanceof Y.XmlElement && !tree.has(refOf(type)));
    const element = type instanceof Y.XmlElement && !inline ? type : type.parent;
    if (!(element instanceof Y.XmlElement)) return false;
    const node = tree.get(refOf(element));
    if (!node) return false;
    for (let at: ProjectionNode | undefined = node; at; at = at.parent === null ? undefined : tree.get(at.parent)) {
      if (at.block.kind === "opaque-block") return false;
    }
    if (inline) {
      const span = childSpan(element, type);
      return !!span && node.block.kind === "text-block" && !touchesProtection(node.block, span.from, span.to);
    }
    return true;
  }

  /** Whether the step may delete this item: protected text, an opaque inline or a block holding one may not go. */
  private removable(struct: Y.Item, tree: ProjectionTree): boolean {
    const parent = struct.parent;
    if (parent instanceof Y.XmlText) return true; // its text type was checked as a whole
    if (parent instanceof Y.XmlElement) {
      const node = tree.get(refOf(parent));
      if (node?.block.kind === "text-block") {
        const span = childSpan(parent, struct.content instanceof Y.ContentType ? struct.content.type : undefined, struct);
        return !!span && !touchesProtection(node.block, span.from, span.to);
      }
    }
    if (!(struct.content instanceof Y.ContentType)) return true;
    const element = struct.content.type;
    if (!(element instanceof Y.XmlElement)) return false;
    const node = tree.get(refOf(element));
    return !!node && !holdsProtection(node.block);
  }

  // A remote change to what the history would undo

  /**
   * Drops the steps a change by someone else makes unsafe to undo or redo, each with the older ones, which can only run
   * after it. Undoing an Enter deletes the paragraph it made with whatever someone typed in it, so a step goes as soon
   * as a change touches a block it reached. A step that is typing alone stays while the change is typing too: Yjs knows
   * the person's characters by their IDs, wherever they stand by now, and takes away or brings back no others.
   */
  private observe(transaction: Y.Transaction) {
    const { origin } = transaction;
    const manager = this.current.manager;
    if (origin === DOCUMENT_EDIT_ORIGIN || origin === DOCUMENT_METADATA_ORIGIN || origin === manager) return;
    if (!manager.canUndo() && !manager.canRedo()) return;
    const { typedIn, changed } = this.touched(transaction);
    if (!typedIn.size && !changed.size) return;
    const unsafe = (item: StackItem) => {
      const reach = this.reachOf(item);
      if (!reach || meets(changed, reach.blocks)) return true;
      // Someone can have given the text a mark this device does not know, and nothing there may be edited then.
      return meets(typedIn, reach.blocks) && !(reach.typing && this.editable(item));
    };
    const dropped = [manager.undoStack, manager.redoStack].flatMap((stack) => stack.splice(0, stack.findLastIndex(unsafe) + 1));
    if (!dropped.length) return;
    // Yjs may collect what only the dropped steps would have brought back.
    const { store } = this.current.doc;
    for (const item of dropped) eachStruct(store, item.deletions, (struct) => keep(struct, false));
    for (const item of [...manager.undoStack, ...manager.redoStack]) eachStruct(store, item.deletions, (struct) => keep(struct, true));
    for (const listener of [...this.stackListeners]) listener();
  }

  /**
   * The blocks a transaction touched: `typedIn`, where only characters and their marks came or went (and the stamps an
   * editor puts on a block for that), and `changed`, where anything else did, or the block itself went.
   */
  private touched(transaction: Y.Transaction) {
    const typedIn = new Set<unknown>();
    const changed = new Set<unknown>();
    // A repair moves the person's own typing after text someone else moved.
    const repair = transaction.origin === DOCUMENT_REPAIR_ORIGIN;
    let structure = false;
    for (const [type, keys] of transaction.changed) {
      const text = type instanceof Y.XmlText;
      structure ||= !text && keys.has(null);
      const block = nearestElement(type);
      if (!block || !within(this.current.fragment, block)) continue;
      const typed = !repair && [...keys].every((key) => (text ? key === null : STAMPS.has(key)));
      (typed ? typedIn : changed).add(block);
    }
    Y.iterateDeletedStructs(transaction, transaction.deleteSet, (struct) => {
      if (!(struct instanceof Y.Item)) return;
      // A deleted block: its parent is what the transaction lists as changed.
      if (struct.content instanceof Y.ContentType && struct.content.type instanceof Y.XmlElement) changed.add(struct.content.type);
      // Characters that went while blocks came or went may stand in another one now, as after someone's Enter.
      else if (structure && struct.countable && struct.parent instanceof Y.XmlText) changed.add(nearestElement(struct.parent));
    });
    return { typedIn, changed };
  }

  /** What a step reaches; undefined if it cannot be read. */
  private reachOf(item: StackItem): Reach | undefined {
    const { insertions, deletions } = item;
    const cached = this.reaches.get(item);
    if (cached && cached.insertions === insertions && cached.deletions === deletions) return cached;
    const { store } = this.current.doc;
    const blocks = new Set<unknown>();
    // A block with the copies of it: undoing an Enter after a join was undone deletes the paragraph that came back.
    const reached = (element: Y.XmlElement) => {
      blocks.add(element);
      const copy = element._item?.redone && Y.getItem(store, element._item.redone);
      if (copy instanceof Y.Item && copy.content instanceof Y.ContentType && copy.content.type instanceof Y.XmlElement) reached(copy.content.type);
    };
    // The text that the first characters of an empty paragraph came with counts as theirs: undoing them leaves it.
    let typing = true;
    try {
      for (const set of [insertions, deletions]) {
        eachStruct(store, set, (struct) => {
          const type = struct.content instanceof Y.ContentType ? struct.content.type : undefined;
          const parent = nearestElement(struct.parent);
          if (parent) reached(parent);
          if (type instanceof Y.XmlElement) reached(type);
          typing &&= type ? type instanceof Y.XmlText && set === insertions : struct.parent instanceof Y.XmlText && struct.parentSub === null;
        });
      }
    } catch {
      return undefined;
    }
    const reach = { insertions, deletions, blocks, typing };
    this.reaches.set(item, reach);
    return reach;
  }
}

/** Binds an integrated fragment for editing. Destroy the context before the Y.Doc. */
export function createEditingContext(fragment: Y.XmlFragment, options: ContextOptions = {}) {
  return new EditingContext(fragment, options);
}

// Helpers

function fieldOf(doc: Y.Doc, fragment: Y.XmlFragment) {
  for (const [key, type] of doc.share) if (type === (fragment as unknown)) return key;
  throw new TypeError("Bind a root fragment of its Y.Doc");
}

type DeleteSet = StackItem["insertions"];

function copyDeleteSet(set: DeleteSet): DeleteSet {
  const copy = Y.createDeleteSet();
  set.clients.forEach((ranges, client) => copy.clients.set(client, ranges.map(({ clock, len }) => ({ clock, len })) as typeof ranges));
  return copy;
}

/** The bytes an attempt wrote, and at most how many the undo of it writes. */
export interface AttemptSize {
  readonly bytes: number;
  readonly undo: number;
}

/**
 * At most how many bytes an undo writes to bring back what these transactions deleted of the document before them. As the
 * model's `undoBytes`, which knows this before anything is written, for one deletion alone.
 */
function restoredBytes(store: Y.Doc["store"], transactions: readonly Y.Transaction[]): number {
  if (!transactions.length) return 0;
  const encoder = new Y.UpdateEncoderV1();
  const before = transactions[0].beforeState;
  const furthest = Y.createID(0xffffffff, 2 * Math.max(...[...store.clients.keys()].map((client) => Y.getState(store, client))));
  eachStruct(store, Y.mergeDeleteSets(transactions.map(({ deleteSet }) => copyDeleteSet(deleteSet))), (item) => {
    if (item.id.clock >= (before.get(item.id.client) ?? 0)) return;
    encoder.writeInfo(0);
    encoder.writeLeftID(furthest);
    encoder.writeRightID(furthest);
    if (item.parentSub !== null) encoder.writeString(item.parentSub);
    item.content.write(encoder, 0);
  });
  return encoder.toUint8Array().length;
}

function eachStruct(store: Y.Doc["store"], set: DeleteSet, visit: (struct: Y.Item) => void) {
  set.clients.forEach((ranges, client) => {
    const structs = store.clients.get(client);
    if (!structs) return;
    for (const { clock, len } of ranges) {
      for (let index = Y.findIndexSS(structs, clock); index < structs.length && structs[index].id.clock < clock + len; index++) {
        const struct = structs[index];
        if (struct instanceof Y.Item) visit(struct);
      }
    }
  });
}

/** The same items, or the last copy an undo or redo wrote of each: exactly their characters, however items merged since. */
function latest(store: Y.Doc["store"], set: DeleteSet): DeleteSet {
  const found = Y.createDeleteSet();
  type Ranges = NonNullable<ReturnType<typeof found.clients.get>>;
  const follow = (client: number, clock: number, end: number) => {
    const structs = store.clients.get(client);
    if (!structs) return;
    for (let index = Y.findIndexSS(structs, clock); index < structs.length && structs[index].id.clock < end; index++) {
      const struct = structs[index];
      const from = Math.max(clock, struct.id.clock);
      const to = Math.min(end, struct.id.clock + struct.length);
      if (struct instanceof Y.Item && struct.redone) {
        const { redone } = struct;
        follow(redone.client, redone.clock + from - struct.id.clock, redone.clock + to - struct.id.clock);
      } else {
        const ranges = found.clients.get(client) ?? ([] as Ranges);
        ranges.push({ clock: from, len: to - from } as Ranges[number]);
        found.clients.set(client, ranges);
      }
    }
  };
  set.clients.forEach((ranges, client) => {
    for (const { clock, len } of ranges) follow(client, clock, clock + len);
  });
  return Y.mergeDeleteSets([found]);
}

/**
 * Splits items and the copies that undo and redo wrote of them until each copy starts an item and is as long as its
 * original. Yjs (13.6.33) follows an item to its copy by the first character alone, and puts what it restores beside the
 * whole of what it finds there: once someone typed inside the copy, or it holds more than one item, that is another
 * place. And an item it splits while it restores the text around it loses its end. Runs at the start of the step's own
 * transaction, at whose end Yjs merges again the copies that still belong together.
 */
function splitAtCopies(transaction: Y.Transaction) {
  // An item split for its copy can be a copy itself: again, until nothing is split.
  for (let splits = -1; splits < transaction._mergeStructs.length; ) {
    splits = transaction._mergeStructs.length;
    const copied: Y.Item[] = [];
    transaction.doc.store.clients.forEach((structs) => {
      for (const struct of structs) if (struct instanceof Y.Item && struct.redone) copied.push(struct);
    });
    for (const { id, length, redone } of copied) {
      const copy = Y.getItemCleanStart(transaction, redone!);
      if (copy.length < length) Y.getItemCleanStart(transaction, Y.createID(id.client, id.clock + copy.length));
    }
  }
}

/** Sets whether Yjs keeps a deleted item, with what holds it, for an undo or redo to bring back. */
function keep(struct: Y.Item, kept: boolean) {
  for (let item: Y.Item | null = struct; item; item = (item.parent as Type)._item) item.keep = kept;
}

const meets = (a: ReadonlySet<unknown>, b: ReadonlySet<unknown>) => [...a].some((value) => b.has(value));

/** The live type a deleted item would be restored into: its parent, or the copy of it an earlier step restored. */
function liveParent(store: Y.Doc["store"], struct: Y.Item): Type | undefined {
  let parent = struct.parent as Type;
  while (parent._item?.deleted) {
    let item: Y.Item = parent._item;
    while (item.redone) item = Y.getItem(store, item.redone) as Y.Item;
    if (!item.deleted && item.content instanceof Y.ContentType) return item.content.type as Type;
    // The deleted parent is restored too, into its own parent.
    parent = parent._item.parent as Type;
  }
  return parent;
}

function counterpart(doc: Y.Doc, type: Type): Type | undefined {
  if (!type._item) {
    const key = Y.findRootTypeKey(type);
    return doc.share.get(key) as Type | undefined;
  }
  const item = Y.getItem(doc.store, type._item.id);
  return item instanceof Y.Item && item.content instanceof Y.ContentType ? (item.content.type as Type) : undefined;
}

/** A list's items as runs of IDs (client, clock, length), merged where they continue: independent of item splits. */
function itemRuns(type: Type): number[] {
  const runs: number[] = [];
  for (let item = type._start; item; item = item.right) {
    const last = runs.length - 3;
    if (last >= 0 && runs[last] === item.id.client && runs[last + 1] + runs[last + 2] === item.id.clock) runs[last + 2] += item.length;
    else runs.push(item.id.client, item.id.clock, item.length);
  }
  return runs;
}

const sameOrder = (a: readonly number[], b: readonly number[]) => a.length === b.length && a.every((value, index) => value === b[index]);
const idKey = (id: Y.ID | undefined) => (id ? `${id.client}:${id.clock}` : "");

/** What is in `set` and not in `remove`; with `limits`, only what is below each client's clock there. */
function without(set: DeleteSet, remove: DeleteSet, limits?: ReadonlyMap<number, number>): DeleteSet {
  const rest = Y.createDeleteSet();
  set.clients.forEach((ranges, client) => {
    const kept = subtractRanges(ranges, remove.clients.get(client) ?? [], limits ? (limits.get(client) ?? 0) : Number.POSITIVE_INFINITY);
    if (kept.length) rest.clients.set(client, kept as typeof ranges);
  });
  return rest;
}

/** Delete ranges below `limit`, less the ranges in `remove`. Both lists are sorted and do not overlap. */
function subtractRanges(ranges: readonly { clock: number; len: number }[], remove: readonly { clock: number; len: number }[], limit: number) {
  const result: { clock: number; len: number }[] = [];
  for (const range of ranges) {
    let start = range.clock;
    const end = Math.min(range.clock + range.len, limit);
    for (const cut of remove) {
      if (start >= end) break;
      const cutEnd = cut.clock + cut.len;
      if (cutEnd <= start || cut.clock >= end) continue;
      if (cut.clock > start) result.push({ clock: start, len: cut.clock - start });
      start = Math.max(start, cutEnd);
    }
    if (start < end) result.push({ clock: start, len: end - start });
  }
  return result;
}

/** A projected block's ref: the model's encoding of the element itself as a relative position. */
export function refOf(element: Y.XmlElement): string {
  return bytesToBase64(Y.encodeRelativePosition(Y.createRelativePositionFromTypeIndex(element, element.length)));
}

interface ProjectionNode {
  readonly block: ModelBlock;
  readonly parent: string | null;
}
type ProjectionTree = ReadonlyMap<string, ProjectionNode>;

const trees = new WeakMap<DocumentProjection, ProjectionTree>();

function projectionTree(projection: DocumentProjection): ProjectionTree {
  let tree = trees.get(projection);
  if (tree) return tree;
  const map = new Map<string, ProjectionNode>();
  const visit = (blocks: readonly ModelBlock[], parent: string | null) => {
    for (const block of blocks) {
      map.set(block.ref, { block, parent });
      if (block.kind === "block") visit(block.children, block.ref);
    }
  };
  visit(projection.blocks, null);
  trees.set(projection, (tree = map));
  return tree;
}

/** Where a child of a text block sits in it: text counts its UTF-16 units, every other child one. */
function childSpan(element: Y.XmlElement, type: unknown, item?: Y.Item): { from: number; to: number } | undefined {
  let offset = 0;
  for (let child = element._start; child; child = child.right) {
    if (child.deleted || !child.countable) continue;
    const value = child.content instanceof Y.ContentType ? child.content.type : undefined;
    const length = value instanceof Y.XmlText ? value.length : child.length;
    if (child === item || (value !== undefined && value === type)) return { from: offset, to: offset + length };
    offset += length;
  }
}

const guarded = (part: Extract<ModelBlock, { kind: "text-block" }>["inline"][number]) =>
  part.kind === "opaque-inline" || (part.kind === "text" && !!part.protected);

/** Whether protected text or an opaque inline overlaps [from, to), touches an empty span, or holds an empty one. */
function touchesProtection(block: Extract<ModelBlock, { kind: "text-block" }>, from: number, to: number) {
  return block.inline.some((part) => {
    if (!guarded(part)) return false;
    if (part.from === part.to) return from <= part.from && part.from <= to;
    if (from === to) return part.from < from && from < part.to;
    return part.from < to && from < part.to;
  });
}

function holdsProtection(block: ModelBlock): boolean {
  if (block.kind === "opaque-block") return true;
  if (block.kind === "text-block") return block.inline.some(guarded);
  return block.children.some(holdsProtection);
}

/** The element a change belongs to: itself, or the element holding a text type. The fragment is no block. */
function nearestElement(type: unknown): Y.XmlElement | undefined {
  if (type instanceof Y.XmlElement) return type;
  if (type instanceof Y.AbstractType) {
    const parent: unknown = type.parent;
    if (parent instanceof Y.XmlElement) return parent;
  }
}

function within(fragment: Y.XmlFragment, element: Y.XmlElement) {
  let ancestor: unknown = element;
  while (ancestor instanceof Y.AbstractType) {
    if (ancestor === fragment) return true;
    ancestor = ancestor.parent;
  }
  return false;
}
