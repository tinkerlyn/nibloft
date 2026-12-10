import * as Y from "yjs";
import { createAnchor, encodeSelection, resolveAnchor, resolveSelection, type PassageAnchor, type RelativeSelection } from "./anchors";
import { noChange, planEdit, type EditIntent, type Placement, type RefusalReason } from "./edits";
import { inspect, type BlockRef, type Entry, type Inspection, type TextRange } from "./projection";
import { documentSchema, validUnicode } from "./schema";

export type { AnchoredPassage, PassageAnchor, RelativeSelection, ResolvedPassage } from "./anchors";
export type { EditIntent, RefusalReason } from "./edits";
export type { Block, BlockRef, DocumentProjection, Inline, ProjectedMark, Protection, TextPoint, TextRange } from "./projection";
export type { Attribute, Attributes, BlockName, InlineAtomName, MarkName } from "./schema";

export const DOCUMENT_FIELD = "default";
export const DOCUMENT_EDIT_ORIGIN = Symbol("Nibloft Document edit");
export const DOCUMENT_METADATA_ORIGIN = Symbol("Nibloft Document edit metadata");
const QUIET = 60_000;

export interface DocumentEditTracking {
  user: { id: string; name: string };
  now: () => number;
}

export type EditResult =
  | {
      ok: true;
      inserted: readonly BlockRef[];
      changed: readonly BlockRef[];
      removed: readonly BlockRef[];
      selection: RelativeSelection | null;
    }
  | { ok: false; reason: RefusalReason };

function* documentChanges(fragment: Y.XmlFragment, transaction: Y.Transaction) {
  for (const [type, keys] of transaction.changed) {
    for (let ancestor: typeof type | null = type; ancestor; ancestor = ancestor.parent) {
      if (ancestor === (fragment as unknown)) {
        yield { type, keys };
        break;
      }
    }
  }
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
      target = before.entries.get(intent.range.from.block);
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
    (entry) => entry.view.kind === "text-block" && (entry.view.attrs.editedBy !== id || now - (Number(entry.view.attrs.editedAt) || 0) >= QUIET),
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
  if (intent.type === "indentListItem" || intent.type === "outdentListItem") return false;
  if (intent.type === "setBlockAttribute") return !["blockId", "editedBy", "editedByName", "editedAt"].includes(intent.key);
  if (intent.type === "convertToList") return before.entries.get(intent.block)?.view.name === "heading";
  if (intent.type !== "splitBlock" && intent.type !== "backspaceAtBlockStart") return true;
  const entry = before.entries.get(intent.block);
  const holder = entry && before.parents.get(entry.parent);
  const inItem = holder?.view.name === "listItem" || holder?.view.name === "taskItem";
  if (!entry || !inItem) return true;
  if (intent.type === "backspaceAtBlockStart") return entry.index !== 0;
  // Empty item at the outer list boundary is lifted without changing the wrapped prose.
  const list = before.parents.get(holder.parent);
  const grandparent = list && before.parents.get(list.parent);
  const emptyLast = entry.view.kind === "text-block" && entry.view.length === 0 && entry.index === holder.children.length - 1;
  return !emptyLast || (!!list && grandparent?.view.name === holder.view.name && holder.index === list.children.length - 1);
}

/** One binding per open Y.Doc. The caller owns transport and the lifetime of the Y.Doc. */
export function bindDocument(fragment: Y.XmlFragment, tracking?: DocumentEditTracking) {
  const doc = fragment.doc;
  if (!doc) throw new TypeError("Bind an integrated Y.XmlFragment");
  let revision = 0;
  let destroyed = false;
  const observe = () => {
    revision++;
  };
  fragment.observeDeep(observe);
  const read = () => inspect(fragment, revision);
  return {
    project: () => read().projection,
    apply(intent: EditIntent, expectedRevision: number): EditResult {
      if (destroyed || expectedRevision !== revision) return { ok: false, reason: "stale-projection" };
      if (doc._transaction || doc._transactionCleanups.length) return { ok: false, reason: "active-transaction" };
      const before = read();
      const plan = planEdit(fragment, before, intent);
      if (typeof plan === "string") return { ok: false, reason: plan };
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
        const result = plan();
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
      const point = ({ y, offset }: Placement["anchor"]) => {
        const entry = after.parents.get(y);
        return entry ? { block: entry.view.ref, offset } : null;
      };
      const anchor = placement && point(placement.anchor);
      const head = placement && point(placement.head);
      return {
        ok: true,
        inserted: added.map((entry) => entry.view.ref),
        changed: changed.map((entry) => entry.view.ref),
        removed: before.ordered.filter((entry) => !after.entries.has(entry.view.ref)).map((entry) => entry.view.ref),
        selection: anchor && head ? encodeSelection(after, { from: anchor, to: head }) : null,
      };
    },
    createSelection: (range: TextRange) => encodeSelection(read(), range),
    resolveSelection: (selection: RelativeSelection) => resolveSelection(doc, read(), selection),
    createAnchor: (range: TextRange) => createAnchor(read(), range),
    resolveAnchor: (anchor: PassageAnchor, quote?: string) => resolveAnchor(doc, read(), anchor, quote),
    destroy() {
      if (!destroyed) fragment.unobserveDeep(observe);
      destroyed = true;
    },
  };
}

export type DocumentBinding = ReturnType<typeof bindDocument>;
