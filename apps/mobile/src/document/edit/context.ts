import * as Y from "yjs";
import {
  bindDocument,
  DOCUMENT_EDIT_ORIGIN,
  DOCUMENT_METADATA_ORIGIN,
  type DocumentBinding,
  type DocumentEditTracking,
  type RelativeSelection,
} from "../../reuse/document";

/** The undo manager's capture window: edits closer together than this undo as one step. */
export const CAPTURE_WINDOW_MS = 500;

/**
 * What a controller edits: a bound Document and its undo manager. The controller does not own it; the session (or a
 * test, or the prototype screen) creates it, shares it between the panes showing the page and destroys it.
 */
export interface EditingContext {
  readonly doc: Y.Doc;
  readonly fragment: Y.XmlFragment;
  readonly binding: DocumentBinding;
  /** Tracks only `DOCUMENT_EDIT_ORIGIN`, with the 500 ms capture window. */
  readonly undoManager: Y.UndoManager;
  /** Whether the binding applies the web page's trailing paragraph rule. */
  readonly trailingParagraph: boolean;
}

export interface ContextOptions {
  tracking?: DocumentEditTracking;
  /** True for a page body, false for a synced block's content. */
  trailingParagraph?: boolean;
}

/** Binds an integrated fragment for editing. Destroy the context before the Y.Doc. */
export function createEditingContext(fragment: Y.XmlFragment, { tracking, trailingParagraph = true }: ContextOptions = {}) {
  const doc = fragment.doc;
  if (!doc) throw new TypeError("Bind an integrated Y.XmlFragment");
  const binding = bindDocument(fragment, tracking, { trailingParagraph });
  const undoManager = new Y.UndoManager(fragment, { trackedOrigins: new Set<unknown>([DOCUMENT_EDIT_ORIGIN]), captureTimeout: CAPTURE_WINDOW_MS });
  const context: EditingContext = { doc, fragment, binding, undoManager, trailingParagraph };
  return {
    ...context,
    destroy() {
      histories.get(undoManager)?.dispose();
      undoManager.destroy();
      binding.destroy();
    },
  };
}

const SELECTION = "nibloft:selection";

type StackItem = (typeof Y.UndoManager.prototype.undoStack)[number];

/**
 * Undo bookkeeping shared by every controller of one context: the selection each step restores, and the rule that a
 * remote change touching a block an undo or redo step affected clears both stacks. Undoing a structural edit can delete
 * a Yjs element together with content a peer added inside it; until undo is guarded, the history goes instead.
 */
export class UndoHistory {
  /** The selection before the edit being applied, stored on the step it starts. */
  before: RelativeSelection | null = null;
  private readonly affected = new WeakMap<StackItem, { insertions: unknown; deletions: unknown; types: Set<unknown> }>();
  private users = 0;

  constructor(private readonly context: EditingContext) {
    context.undoManager.on("stack-item-added", this.added);
    context.undoManager.on("stack-item-popped", this.popped);
    context.doc.on("afterTransaction", this.observe);
  }

  attach() {
    this.users++;
    return () => {
      if (--this.users <= 0) this.dispose();
    };
  }

  dispose() {
    this.context.undoManager.off("stack-item-added", this.added);
    this.context.undoManager.off("stack-item-popped", this.popped);
    this.context.doc.off("afterTransaction", this.observe);
    if (histories.get(this.context.undoManager) === this) histories.delete(this.context.undoManager);
  }

  canUndo() {
    return this.context.undoManager.canUndo();
  }

  canRedo() {
    return this.context.undoManager.canRedo();
  }

  /** Undoes or redoes one step. Returns whether anything changed and the selection the step stored. */
  step(direction: "undo" | "redo"): { applied: boolean; selection: RelativeSelection | null } {
    const manager = this.context.undoManager;
    manager.stopCapturing();
    const item = direction === "undo" ? manager.undo() : manager.redo();
    manager.stopCapturing();
    return { applied: !!item, selection: (item?.meta.get(SELECTION) as RelativeSelection | undefined) ?? null };
  }

  /** Runs several model edits as one undo step: the first opens a step, the rest join it whatever their timing. */
  group<T>(run: () => T): T {
    const manager = this.context.undoManager;
    manager.stopCapturing();
    const timeout = manager.captureTimeout;
    let opened = false;
    const open = () => {
      if (!opened && manager.undoStack.length) {
        opened = true;
        manager.captureTimeout = Number.POSITIVE_INFINITY;
      }
    };
    manager.on("stack-item-added", open);
    try {
      return run();
    } finally {
      manager.off("stack-item-added", open);
      manager.captureTimeout = timeout;
      manager.stopCapturing();
    }
  }

  private readonly added = ({ stackItem, origin }: { stackItem: StackItem; origin: unknown }) => {
    if (origin === DOCUMENT_EDIT_ORIGIN && this.before) stackItem.meta.set(SELECTION, this.before);
  };

  // Undo moves a step to the redo stack as a new item: it keeps the selection the step stored, and the other way round.
  private readonly popped = ({ stackItem, type }: { stackItem: StackItem; type: "undo" | "redo" }) => {
    const manager = this.context.undoManager;
    const counterpart = (type === "undo" ? manager.redoStack : manager.undoStack).at(-1);
    const selection = stackItem.meta.get(SELECTION);
    if (counterpart && selection && !counterpart.meta.has(SELECTION)) counterpart.meta.set(SELECTION, selection);
  };

  private readonly observe = (transaction: Y.Transaction) => {
    const { origin } = transaction;
    const manager = this.context.undoManager;
    if (origin === DOCUMENT_EDIT_ORIGIN || origin === DOCUMENT_METADATA_ORIGIN || origin === manager) return;
    if (!manager.canUndo() && !manager.canRedo()) return;
    const touched = new Set<unknown>();
    for (const type of transaction.changed.keys()) {
      const block = nearestElement(type);
      if (block && within(this.context.fragment, block)) touched.add(block);
    }
    // A deleted block counts as touched too: its parent is what the transaction lists as changed.
    Y.iterateDeletedStructs(transaction, transaction.deleteSet, (struct) => {
      if (struct instanceof Y.Item && struct.content instanceof Y.ContentType && struct.content.type instanceof Y.XmlElement) touched.add(struct.content.type);
    });
    if (!touched.size) return;
    for (const item of [...manager.undoStack, ...manager.redoStack]) {
      const types = this.typesOf(item);
      if (!types) return manager.clear();
      for (const block of touched) if (types.has(block)) return manager.clear();
    }
  };

  /** The elements a step inserted, deleted or changed the children of; undefined if they cannot be read. */
  private typesOf(item: StackItem): Set<unknown> | undefined {
    const cached = this.affected.get(item);
    if (cached && cached.insertions === item.insertions && cached.deletions === item.deletions) return cached.types;
    const types = new Set<unknown>();
    const store = this.context.doc.store;
    try {
      for (const set of [item.insertions, item.deletions]) {
        set.clients.forEach((ranges, client) => {
          const structs = store.clients.get(client);
          if (!structs) return;
          for (const { clock, len } of ranges) {
            for (let index = Y.findIndexSS(structs, clock); index < structs.length && structs[index].id.clock < clock + len; index++) {
              const struct = structs[index];
              if (!(struct instanceof Y.Item)) continue;
              const parent = nearestElement(struct.parent);
              if (parent) types.add(parent);
              if (struct.content instanceof Y.ContentType && struct.content.type instanceof Y.XmlElement) types.add(struct.content.type);
            }
          }
        });
      }
    } catch {
      return undefined;
    }
    this.affected.set(item, { insertions: item.insertions, deletions: item.deletions, types });
    return types;
  }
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

const histories = new WeakMap<Y.UndoManager, UndoHistory>();

/** The undo history of a context, shared by its controllers. */
export function undoHistory(context: EditingContext): UndoHistory {
  let history = histories.get(context.undoManager);
  if (!history) histories.set(context.undoManager, (history = new UndoHistory(context)));
  return history;
}
