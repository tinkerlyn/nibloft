import * as Y from "yjs";
import { createAnchor, encodeSelection, resolveAnchor, resolveSelection, type PassageAnchor, type RelativeSelection } from "./anchors";
import { isCode, leavesCode } from "./code";
import { lastInListAbove, leavesQuote, noChange, planEdit, type EditIntent, type Placement, type RefusalReason } from "./edits";
import {
  entryIsCurrent,
  EVERYTHING,
  inspect,
  projectionChanges,
  transactionWindow,
  type BlockRef,
  type DocumentProjection,
  type Entry,
  type Inspection,
  type ProjectionChanges,
  type TextRange,
} from "./projection";
import { copyRange, type Copied, type CopyRules } from "./copy";
import { swapFor } from "./moveBlock";
import { documentSchema, validUnicode } from "./schema";
import { noteMeaning, type EditMeaning } from "./written";

export type { AnchoredPassage, PassageAnchor, RelativeSelection, ResolvedPassage } from "./anchors";
export type { Copied, CopyRules } from "./copy";
export type { EditIntent, RefusalReason } from "./edits";
export { FRAGMENT_DEPTH, readFragment, type CleanFragment, type FragmentRules } from "./fragment";
export { HTML_LIMIT, readHtml } from "./html";
export { UNDO_LIMIT } from "./ranges";
export { COPY_ALLOWANCE, COPY_LIMIT, copyWeight } from "./weight";
export type {
  Block,
  BlockLocation,
  BlockRef,
  DocumentProjection,
  Inline,
  ProjectedMark,
  MovedBlockRange,
  ProjectionChanges,
  Protection,
  TextBlockName,
  TextChange,
  TextPoint,
  TextRange,
  TextSplice,
} from "./projection";
export type { Attribute, Attributes, BlockName, InlineAtomName, MarkName } from "./schema";
export { DOCUMENT_REPAIR_ORIGIN, MoveTracker, type MoveTrackerOptions } from "./moves";
export { standsFor, writtenBy, type CopyRange, type TypedRange, type UnitRange, type Written } from "./written";

export const DOCUMENT_FIELD = "default";
export const DOCUMENT_EDIT_ORIGIN = Symbol("Nibloft Document edit");
export const DOCUMENT_METADATA_ORIGIN = Symbol("Nibloft Document edit metadata");
const QUIET = 60_000;

export interface DocumentEditTracking {
  user: { id: string; name: string };
  now: () => number;
}

export interface DocumentBindingOptions {
  /** Apply the web page's trailing paragraph rule to quote and callout commands. */
  trailingParagraph?: boolean;
  /** False for a caller that cannot show a toggle: one is then a block the model does not know, and no edit changes it. */
  toggles?: boolean;
}

export type ProjectionListener = (projection: DocumentProjection, changes: ProjectionChanges) => void;

export type EditResult =
  | {
      ok: true;
      inserted: readonly BlockRef[];
      changed: readonly BlockRef[];
      removed: readonly BlockRef[];
      selection: RelativeSelection | null;
      /** What `insertFragment` put in: a line for each block, U+2028 for a hard break, U+FFFC for any other inline node. */
      text?: string;
    }
  | {
      ok: false;
      reason: RefusalReason;
      /** The block in the way, for an edit across blocks or a move that was refused for one. */
      block?: BlockRef;
      /** The edit across blocks deletes more than one undo step can bring back (`UNDO_LIMIT`), or the move copies more than `COPY_LIMIT`. */
      tooLarge?: true;
    };

type YNode = Pick<Y.AbstractType<unknown>, "parent">;

function belongsTo(fragment: Y.XmlFragment, type: YNode) {
  for (let ancestor: YNode | null = type; ancestor; ancestor = ancestor.parent) {
    if (ancestor === (fragment as unknown)) return true;
  }
  return false;
}

function* documentChanges(fragment: Y.XmlFragment, transaction: Y.Transaction) {
  for (const [type, keys] of transaction.changed) {
    if (belongsTo(fragment, type)) yield { type, keys };
  }
}

function markDirty(fragment: Y.XmlFragment, dirty: Set<unknown>, type: YNode) {
  for (let ancestor: YNode | null = type; ancestor; ancestor = ancestor.parent) {
    if (ancestor === (fragment as unknown) && ancestor !== type) break;
    dirty.add(ancestor);
  }
}

function markSubtreeDirty(entry: Entry, dirty: Set<unknown>) {
  dirty.add(entry.y);
  for (const child of entry.children) markSubtreeDirty(child, dirty);
}

function dirtyProjectionTypes(fragment: Y.XmlFragment, transactions: readonly Y.Transaction[], dirty: Set<unknown>) {
  for (const transaction of transactions) {
    for (const { type } of documentChanges(fragment, transaction)) {
      markDirty(fragment, dirty, type);
    }
    // Yjs queues string splits for merging even when a formatting operation
    // changes no marks. Splitting a surrogate pair can still change its text.
    for (const item of transaction._mergeStructs) {
      if (!(item instanceof Y.Item) || item.deleted || !(item.content instanceof Y.ContentString)) continue;
      const { parent } = item;
      if (parent instanceof Y.XmlText && !dirty.has(parent) && belongsTo(fragment, parent)) markDirty(fragment, dirty, parent);
    }
  }
  return dirty;
}

/**
 * The preflight plan stays valid if the journal shows unchanged items,
 * positions, and inputs. The sole exception is unknown attributes on strict
 * ancestors that an in-place plan neither reads nor writes.
 */
function validateTransactionStart(fragment: Y.XmlFragment, transaction: Y.Transaction, before: Inspection, intent: EditIntent) {
  let target: Entry | undefined;
  switch (intent.type) {
    case "replaceText":
    case "toggleMark":
    case "setMark":
    case "insertInline":
    case "indentCode":
    case "outdentCode":
      if (intent.range.from.block === intent.range.to.block) target = before.entries.get(intent.range.from.block);
      break;
    case "insertHardBreak":
    case "setBlockAttribute":
      target = before.entries.get(intent.block);
      break;
  }
  for (const { type, keys } of documentChanges(fragment, transaction)) {
    if (!(type instanceof Y.XmlElement) || !target) return false;
    const entry = before.parents.get(type);
    if (!entry || entry.view.kind === "opaque-block") return false;
    const specs = documentSchema.nodes[entry.view.name].spec.attrs ?? {};
    if ([...keys].some((key) => key === null || Object.hasOwn(specs, key))) return false;
    let ancestor: Y.XmlElement | Y.XmlFragment | null = target.parent;
    while (ancestor instanceof Y.XmlElement && ancestor !== type) {
      const parent: unknown = ancestor.parent;
      ancestor = parent instanceof Y.XmlFragment ? parent : null;
    }
    if (ancestor !== type) return false;
  }
  return true;
}

function stamp(fragment: Y.XmlFragment, doc: Y.Doc, entries: readonly Entry[], user: DocumentEditTracking["user"], now: number) {
  const { id, name } = user;
  if (!Number.isFinite(now) || !validUnicode(id) || !validUnicode(name)) return [];
  const targets = entries.filter(
    // The title of a toggle takes no note of who edited it: with one, a browser deletes the toggle.
    (entry) =>
      entry.view.kind === "text-block" &&
      Object.hasOwn(entry.view.attrs, "editedBy") &&
      (entry.view.attrs.editedBy !== id || now - (Number(entry.view.attrs.editedAt) || 0) >= QUIET),
  );
  if (!targets.length) return [];
  return doc.transact((transaction) => {
    if (!documentChanges(fragment, transaction).next().done) return [];
    for (const entry of targets) {
      const type = entry.y as Y.XmlElement<Record<string, string | number>>;
      for (const [key, value] of Object.entries({ editedBy: id, editedByName: name, editedAt: now })) {
        if (type.getAttribute(key) !== value) type.setAttribute(key, value);
      }
    }
    return targets;
  }, DOCUMENT_METADATA_ORIGIN);
}

function tracksProse(intent: EditIntent, before: ReturnType<typeof inspect>): boolean {
  if (["indentListItem", "outdentListItem", "wrapInQuote", "liftFromQuote", "wrapInCallout", "liftFromCallout"].includes(intent.type)) return false;
  if (intent.type === "setBlockAttribute") return !["blockId", "editedBy", "editedByName", "editedAt"].includes(intent.key);
  if (intent.type === "convertToList") {
    // The web writes the items of a list anew to make to-dos of them, or bullets or numbers of to-dos.
    const name = before.entries.get(intent.block)!.view.name;
    return ["heading", "codeBlock", "taskList"].includes(name) || (intent.listType === "taskList" && (name === "bulletList" || name === "orderedList"));
  }
  if (intent.type !== "splitBlock" && intent.type !== "backspaceAtBlockStart") return true;
  const entry = before.entries.get(intent.block);
  const holder = entry && before.parents.get(entry.parent);
  const inItem = holder?.view.name === "listItem" || holder?.view.name === "taskItem";
  if (!entry) return true;
  // Enter takes an empty line out of its quote as it is.
  if (intent.type === "splitBlock" && leavesQuote(before, entry, intent)) return false;
  if (!inItem || isCode(entry)) return true;
  if (intent.type === "backspaceAtBlockStart") return entry.index !== 0;
  // Empty item at the outer list boundary is lifted without changing the wrapped prose.
  const list = before.parents.get(holder.parent);
  const grandparent = list && before.parents.get(list.parent);
  const emptyLast = entry.view.kind === "text-block" && entry.view.length === 0 && entry.index === holder.children.length - 1;
  return !emptyLast || (!!list && grandparent?.view.name === holder.view.name && holder.index === list.children.length - 1);
}

/** What an edit types, replaces or removes. Every other one only moves content or formats it. */
function meaningOf(before: Inspection, intent: EditIntent): EditMeaning {
  const type = (ref: BlockRef) => before.entries.get(ref)!.y as Y.AbstractType<unknown>;
  switch (intent.type) {
    case "replaceText": {
      const { from, to } = intent.range;
      return { kind: "typed", block: type(from.block), offset: from.offset, length: to.offset - from.offset, text: intent.text };
    }
    case "replaceAcrossBlocks": {
      const { from, to, text } = intent;
      const shows = text.split("");
      return { kind: "across", from: { block: type(from.block), offset: from.offset }, to: { block: type(to.block), offset: to.offset }, shows };
    }
    case "insertInline": {
      const { from, to } = intent.range;
      const [length, text] = [to.offset - from.offset, intent.text ?? ""];
      return { kind: "inline", block: type(from.block), offset: from.offset, length, name: intent.name, text };
    }
    case "splitBlock": {
      const entry = before.entries.get(intent.block)!;
      if (!isCode(entry)) return { kind: "moved" };
      const drop = leavesCode(entry, intent) ? 2 : 0;
      return { kind: "typed", block: type(intent.block), offset: intent.offset - drop, length: drop, text: drop ? "" : "\n" };
    }
    case "indentCode":
    case "outdentCode":
      return { kind: "indented" };
    case "insertHardBreak":
      return { kind: "hardBreak", block: type(intent.block), offset: intent.offset };
    case "deleteBlock":
      return { kind: "removed", block: type(intent.block) };
    case "backspaceAtBlockStart": {
      const into = lastInListAbove(before, before.entries.get(intent.block)!);
      return { kind: "moved", joined: into && { block: type(intent.block), into: into.y as Y.AbstractType<unknown> } };
    }
    case "moveBlock": {
      const swap = swapFor(before, intent);
      const types = (side: readonly Entry[]) => side.map(({ y }) => y as Y.AbstractType<unknown>);
      return { kind: "moved", swapped: swap && "upper" in swap ? { upper: types(swap.upper), lower: types(swap.lower) } : undefined };
    }
    default:
      return { kind: "moved" };
  }
}

/** One binding per open Y.Doc. The caller owns transport and the lifetime of the Y.Doc. */
export function bindDocument(
  fragment: Y.XmlFragment,
  tracking?: DocumentEditTracking,
  { trailingParagraph = false, toggles = true }: DocumentBindingOptions = {},
) {
  const doc = fragment.doc;
  if (!doc) throw new TypeError("Bind an integrated Y.XmlFragment");
  const knows = toggles ? EVERYTHING : { toggles };
  let revision = 0;
  let current = inspect(fragment, revision, undefined, knows);
  let destroyed = false;
  const observed = new WeakSet<Y.Transaction>();
  const listeners = new Set<ProjectionListener>();
  const invalidated = new Set<unknown>();
  let notifying = false;
  let subscriberError: { error: unknown } | undefined;
  // Transactions whose writes a published revision already shows, so that text splices count each write once.
  const covered = new WeakSet<Y.Transaction>();
  const pending = () => doc._transactionCleanups.filter((transaction) => !observed.has(transaction));
  const pendingDirty = () => dirtyProjectionTypes(fragment, pending(), new Set(invalidated));
  const publish = (dirty: ReadonlySet<unknown>, transactions: readonly Y.Transaction[]) => {
    invalidated.clear();
    if (!dirty.size) return;
    const previous = current;
    const snapshot = inspect(fragment, ++revision, { previous, dirty }, knows);
    current = snapshot;
    const fresh = transactions.filter((transaction) => !covered.has(transaction));
    for (const transaction of transactions) covered.add(transaction);
    if (listeners.size) {
      const changes = projectionChanges(previous, snapshot, transactionWindow(fresh));
      notifying = true;
      try {
        for (const listener of [...listeners]) {
          try {
            listener(snapshot.projection, changes);
          } catch (error) {
            subscriberError ??= { error };
          }
        }
      } finally {
        notifying = false;
      }
    }
  };
  const observe = (transaction: Y.Transaction) => {
    if (destroyed) return;
    // Earlier observers can queue writes during cleanup. All those writes
    // are already live, including ones whose events have yet to run.
    const transactions = pending();
    const dirty = dirtyProjectionTypes(fragment, transactions, new Set(invalidated));
    observed.add(transaction);
    publish(dirty, transactions);
  };
  const finish = (_doc: Y.Doc, transactions: Y.Transaction[]) => {
    // A throwing afterTransaction listener can prevent this binding's
    // observer from running. Recover any missed writes before returning.
    if (destroyed) doc.off("afterAllTransactions", finish);
    else {
      const missed = transactions.filter((transaction) => !observed.has(transaction));
      // Yjs may have collected what these deleted: text splices can miss, and the display then replaces the block.
      if (missed.length) publish(dirtyProjectionTypes(fragment, missed, new Set(invalidated)), missed);
    }
    // Let Yjs finish its observers (including UndoManager) before throwing.
    const error = subscriberError;
    subscriberError = undefined;
    if (error) throw error.error;
  };
  // Yjs continues to afterTransaction even if a type observer throws.
  doc.on("afterTransaction", observe);
  doc.on("afterAllTransactions", finish);
  const read = () => {
    if (destroyed) return inspect(fragment, revision, undefined, knows);
    if (!doc._transactionCleanups.length) return current;
    // An earlier observer can read after a write but before the binding
    // sees it. Project the live transaction without publishing its revision.
    const dirty = pendingDirty();
    return dirty.size ? inspect(fragment, revision, { previous: current, dirty }, knows) : current;
  };
  return {
    project: () => read().projection,
    subscribe(listener: ProjectionListener) {
      if (!destroyed) listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    apply(intent: EditIntent, expectedRevision: number): EditResult {
      if (destroyed || expectedRevision !== revision) return { ok: false, reason: "stale-projection" };
      if (notifying || doc._transaction || doc._transactionCleanups.length) return { ok: false, reason: "active-transaction" };
      const before = read();
      const inputs = new Map<Entry, "attributes" | "subtree">();
      const plan = planEdit(
        fragment,
        before,
        intent,
        (entry, scope = "subtree") => {
          if (scope === "subtree" || !inputs.has(entry)) inputs.set(entry, scope);
        },
        trailingParagraph,
        toggles,
      );
      if (typeof plan === "string") return { ok: false, reason: plan };
      if (typeof plan === "object") return { ok: false, ...plan };
      if (plan === noChange)
        return {
          ok: true,
          inserted: [],
          changed: [],
          removed: [],
          selection: "range" in intent ? encodeSelection(before, intent.range) : null,
        };
      const timestamp = tracking && tracksProse(intent, before) ? tracking.now() : undefined;
      if (destroyed || expectedRevision !== revision) return { ok: false, reason: "stale-projection" };
      const touched = new Set<unknown>();
      const placement = doc.transact((transaction) => {
        if (destroyed) return "stale-projection" as const;
        if (!validateTransactionStart(fragment, transaction, before, intent)) return "stale-projection" as const;
        // The journal checks positions and identities. Validate the plan's
        // content as well, since Yjs can split strings outside that journal.
        for (const [entry, scope] of inputs) {
          if (entryIsCurrent(entry, scope, knows) || !(entry.y instanceof Y.XmlElement)) continue;
          markDirty(fragment, invalidated, entry.y);
          if (scope === "subtree") markSubtreeDirty(entry, invalidated);
        }
        if (invalidated.size) return "stale-projection" as const;
        noteMeaning(transaction, meaningOf(before, intent));
        const result = plan();
        if (result?.meaning) noteMeaning(transaction, result.meaning);
        for (const type of transaction.changed.keys()) {
          for (let ancestor: typeof type | null = type; ancestor; ancestor = ancestor.parent) {
            touched.add(ancestor);
          }
        }
        return result;
      }, DOCUMENT_EDIT_ORIGIN);
      if (typeof placement === "string") return { ok: false, reason: placement };
      const after = read();
      const added = after.ordered.filter((entry) => !before.entries.has(entry.view.ref));
      if (tracking && timestamp !== undefined) {
        // A structural split may copy surrounding content. ProseMirror only
        // tracks the two prose blocks on either side of the split.
        const edited = placement?.editedBlocks && new Set<unknown>(placement.editedBlocks);
        const tracked = after.ordered.filter((entry) => (edited ? edited.has(entry.y) : !before.entries.has(entry.view.ref) || touched.has(entry.y)));
        for (const entry of stamp(fragment, doc, tracked, tracking.user, timestamp)) touched.add(entry.y);
      }
      const changed = after.ordered.filter((entry) => touched.has(entry.y) && before.entries.has(entry.view.ref));
      const point = (cursor: Placement["anchor"]) => {
        const entry = cursor && after.parents.get(cursor.y);
        return entry ? { block: entry.view.ref, offset: cursor.offset } : null;
      };
      const anchor = placement && point(placement.anchor);
      const head = placement && point(placement.head);
      return {
        ok: true,
        inserted: added.map((entry) => entry.view.ref),
        changed: changed.map((entry) => entry.view.ref),
        removed: before.ordered.filter((entry) => !after.entries.has(entry.view.ref)).map((entry) => entry.view.ref),
        selection: anchor && head ? encodeSelection(after, { from: anchor, to: head }) : null,
        ...(placement?.text !== undefined && { text: placement.text }),
      };
    },
    /** What a range covers, for a pasteboard. Changes nothing. */
    copy: (range: TextRange, rules: CopyRules): Copied | undefined => copyRange(read(), range, rules),
    createSelection: (range: TextRange) => encodeSelection(read(), range),
    resolveSelection: (selection: RelativeSelection) => resolveSelection(doc, read(), selection),
    createAnchor: (range: TextRange) => createAnchor(read(), range),
    resolveAnchor: (anchor: PassageAnchor, quote?: string) => resolveAnchor(doc, read(), anchor, quote),
    destroy() {
      if (!destroyed) {
        doc.off("afterTransaction", observe);
        if (!notifying && !subscriberError) doc.off("afterAllTransactions", finish);
      }
      listeners.clear();
      destroyed = true;
    },
  };
}

export type DocumentBinding = ReturnType<typeof bindDocument>;
