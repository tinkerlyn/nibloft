import { canDiscardInk, inkReviewPermission, visibleInk } from "../../policy/pending";
import { isStorageLimit, storedStorageLimitKey } from "../../policy/storage-limit";
import type { ReadTransaction, Replica, Task } from "../../storage";
import type { MessageKey } from "../../reuse/i18n";
import { applyMergePatch, type MergePatch, type SurfaceMutation } from "../../reuse/surface";
import type { Translate } from "../../sidebar/model";
import { activeSurfaceInk } from "../sync/cache";
import { discardedInk, groupRefusedInk, type RefusedInk, type SetAsideInk } from "../sync/refused";
import { seenObject } from "./seen";

/**
 * Gestures on texts, sticky notes and shapes of Notebook and Whiteboard pages that the server refused, or that were set
 * aside with their page's ink, for Changes not sent (../marks/failures.ts does the same for a File page's text marks).
 * A refusal fails the operation and every queued operation that relied on it (../sync/surface.ts `fail`); nothing is
 * retried. Each item is listed once, naming its kind, with what was asked, where, its words shortened, and why. The
 * person's own work is kept: Discard drops only this iPad's refused operations of that item, and Add as a copy puts
 * what they typed or made back beside the current one under a fresh ID (docs/SURFACE_SYNC.md "Conflicts"): an item
 * they made, or the words they typed. A refused move, resize or restyle of a note or shape has nothing of theirs to
 * keep apart from the item someone else changed first, so it has Discard only.
 */

export type TextRefusal = {
  pageId: string;
  /** The item the refused operations target. */
  itemId: string;
  /**
   * Its kind: a text (when absent), a note or a shape; `unknown` for a change of an item gone here whose fields fit
   * more than one kind and that this process never saw (after a relaunch): listed as an item.
   */
  type?: "text" | "sticky" | "shape" | "unknown";
  /** The sheet or board it is on, when known. */
  scopeId?: string;
  /** What the first refused operation asked. */
  action: "create" | "edit" | "move" | "style" | "delete";
  /** The person's words: what they typed, or the words of what they moved, restyled or deleted (none for a shape). */
  text: string;
  /** The complete payload to put back as a copy: the item the person made, or the item with the words they typed. */
  payload?: Record<string, unknown>;
  reason: string;
  sequences: number[];
  /** Set aside with its whole page (a restore, the trash, a lost share) rather than refused on its own. */
  detached: boolean;
};

type Row = { sequence: number; page_id: string; mutations: string; error: string | null; detached: number };
type ItemRow = { id: string; scope_id: string; type: string; payload: string };

const TEXT_FIELDS = new Set(["x", "y", "text", "size", "color", "width", "align"]);
const STICKY_FIELDS = new Set(["rect", "text", "size", "color"]);
const SHAPE_FIELDS = new Set(["rect", "from", "to", "stroke", "fill", "heads", "shape"]);
const OBJECT_TYPES = new Set(["text", "sticky", "shape"]);
const SET_ASIDE = "set_aside";

/**
 * The kind a patch of an item no longer stored here belongs to, from the fields only one kind has; `unknown` where
 * they fit more than one (`{ text }` is a text's or a note's, `{ rect }` a note's or a shape's); none for a stroke's.
 */
function kindOfPatch(keys: readonly string[]): NonNullable<TextRefusal["type"]> | undefined {
  if (!keys.length) return undefined;
  const fits = (fields: ReadonlySet<string>) => keys.every((key) => fields.has(key));
  const kinds = [fits(TEXT_FIELDS) && "text", fits(STICKY_FIELDS) && "sticky", fits(SHAPE_FIELDS) && "shape"].filter(Boolean) as ("text" | "sticky" | "shape")[];
  return kinds.length === 1 ? kinds[0] : kinds.length ? "unknown" : undefined;
}

/**
 * The targets of one operation that are listed by item: creates of texts, notes and shapes, and changes or deletions
 * of items this iPad knows as one (or, gone here, whose patch only sets such an item's fields).
 */
function textTargets(mutations: readonly SurfaceMutation[], known: ReadonlyMap<string, ItemRow>, seen: (id: string) => { type: string } | undefined) {
  const out: { id: string; type: NonNullable<TextRefusal["type"]>; mutation: SurfaceMutation }[] = [];
  for (const mutation of mutations) {
    if (mutation.op === "create") {
      if (OBJECT_TYPES.has(mutation.item.type)) out.push({ id: mutation.item.id, type: mutation.item.type as NonNullable<TextRefusal["type"]>, mutation });
    } else if (mutation.op === "update" || mutation.op === "delete") {
      const item = known.get(mutation.id);
      if (item) {
        if (OBJECT_TYPES.has(item.type)) out.push({ id: mutation.id, type: item.type as NonNullable<TextRefusal["type"]>, mutation });
        continue;
      }
      // Gone here: the kind this process last saw it as, or what its fields tell.
      const last = seen(mutation.id);
      const type =
        mutation.op !== "update" || !mutation.payload
          ? undefined
          : last && OBJECT_TYPES.has(last.type)
            ? (last.type as NonNullable<TextRefusal["type"]>)
            : kindOfPatch(Object.keys(mutation.payload));
      if (type) out.push({ id: mutation.id, type, mutation });
    }
  }
  return out;
}

const actionOf = (mutation: SurfaceMutation): TextRefusal["action"] => {
  if (mutation.op === "create") return "create";
  if (mutation.op === "delete") return "delete";
  if (mutation.op !== "update") return "edit";
  const keys = Object.keys(mutation.payload ?? {});
  if (keys.includes("text")) return "edit";
  if (keys.some((key) => key === "x" || key === "y" || key === "width" || key === "rect" || key === "from" || key === "to")) return "move";
  return "style";
};

export function* readTextRefusals(tx: ReadTransaction): Task<TextRefusal[]> {
  const rows = yield* tx.all<Row>(
    `SELECT sequence, page_id, mutations, CASE WHEN ${activeSurfaceInk} THEN error ELSE coalesce(error, '${SET_ASIDE}') END AS error,
       NOT (${activeSurfaceInk}) AS detached
     FROM surface_ink_ops WHERE ${visibleInk("surface_ink_ops.page_id")} AND (state = 'failed' OR NOT (${activeSurfaceInk})) ORDER BY sequence`,
  );
  if (!rows.length) return [];
  const pages = [...new Set(rows.map((row) => row.page_id))];
  const items = yield* tx.all<ItemRow & { page_id: string }>(
    `SELECT page_id, id, scope_id, type, payload FROM surface_ink_items WHERE page_id IN (SELECT value FROM json_each(?))`,
    [JSON.stringify(pages)],
  );
  const known = new Map<string, Map<string, ItemRow>>();
  for (const item of items) {
    let page = known.get(item.page_id);
    if (!page) known.set(item.page_id, (page = new Map()));
    page.set(item.id, item);
  }
  const listed = new Map<string, TextRefusal>();
  for (const row of rows) {
    let mutations: SurfaceMutation[];
    try {
      mutations = JSON.parse(row.mutations) as SurfaceMutation[];
    } catch {
      continue;
    }
    const page = known.get(row.page_id) ?? new Map<string, ItemRow>();
    for (const { id, type, mutation } of textTargets(mutations, page, (itemId) => seenObject(row.page_id, itemId))) {
      const key = `${row.page_id}\n${id}\n${row.detached ? 1 : 0}`;
      const found = listed.get(key);
      const item = page.get(id);
      let current: Record<string, unknown> | undefined;
      try {
        current = item ? (JSON.parse(item.payload) as Record<string, unknown>) : undefined;
      } catch {
        current = undefined;
      }
      // What the person made: a create's payload (the item as their later changes left it), or the words they typed
      // into the item as it is here (gone here: as copy.ts finds it).
      const typed =
        mutation.op === "create"
          ? (mutation.item.payload as Record<string, unknown>)
          : mutation.op === "update" && found?.action === "create" && found.payload && mutation.payload
            ? (applyMergePatch(found.payload as never, mutation.payload as MergePatch) as Record<string, unknown>)
            : mutation.op === "update" && typeof mutation.payload?.text === "string" && current
              ? { ...current, text: mutation.payload.text }
              : undefined;
      if (found) {
        if (!found.sequences.includes(row.sequence)) found.sequences.push(row.sequence);
        // The latest text the person typed is the one to keep.
        if (typed) found.payload = typed;
        if (typed && typeof typed.text === "string") found.text = typed.text;
        else if (mutation.op === "update" && typeof mutation.payload?.text === "string") found.text = mutation.payload.text;
        if (found.reason === "dependency_failed" && row.error !== "dependency_failed") found.reason = row.error ?? "";
        continue;
      }
      // An edit of a text that is gone here too (deleted in the browser) keeps what was typed; where it stood is no
      // longer stored, so Add as a copy places it from what the engine still remembers (copy.ts).
      const patchText = mutation.op === "update" && typeof mutation.payload?.text === "string" ? mutation.payload.text : undefined;
      const text = typeof typed?.text === "string" ? typed.text : (patchText ?? (typeof current?.text === "string" ? current.text : ""));
      listed.set(key, {
        pageId: row.page_id,
        itemId: id,
        type,
        scopeId: mutation.op === "create" ? mutation.item.scopeId : item?.scope_id,
        action: actionOf(mutation),
        text,
        ...(typed ? { payload: typed } : {}),
        reason: row.error ?? "",
        sequences: [row.sequence],
        detached: !!row.detached,
      });
    }
  }
  return [...listed.values()];
}

export function readRefusedTexts(replica: Replica) {
  return replica.readSnapshot(function* (tx) {
    const visible = [];
    for (const entry of yield* readTextRefusals(tx)) {
      if ((yield* inkReviewPermission(tx, replica, entry.pageId))()) visible.push(entry);
    }
    return visible;
  });
}

/**
 * Drop a listed text's refused operations from this iPad; nothing is sent. The text as the server has it stays shown.
 * An operation that also carried other changes (strokes of the same gesture) goes with it: it was refused as a whole.
 */
export function discardRefusedText(replica: Replica, refusal: Pick<TextRefusal, "pageId" | "sequences">) {
  const { pageId, sequences } = refusal;
  return replica.write(function* (tx) {
    if (!(yield* canDiscardInk(tx, replica, pageId))) return;
    for (const sequence of sequences) {
      yield* tx.run(
        { table: "surface_ink_ops", key: discardedInk(pageId) },
        `DELETE FROM surface_ink_ops WHERE sequence = ? AND page_id = ? AND (state = 'failed' OR NOT (${activeSurfaceInk}))`,
        [sequence, pageId],
      );
      yield* tx.run({ table: "ink_recovery", key: pageId }, "DELETE FROM ink_recovery WHERE kind = 'surface' AND sequence = ?", [sequence]);
    }
  });
}

/** A refused change that carries text the person typed (a new text or note, or an edit of its words). */
const typedRefusal = (refusal: Pick<TextRefusal, "action" | "text">) => (refusal.action === "create" || refusal.action === "edit") && refusal.text.trim().length > 0;

/**
 * A refused change with something of the person's to keep: an item they made, or words they typed into a text or a
 * note. A move, resize, end drag or restyle of someone else's changed item has none (a copy would duplicate their
 * item); texts keep the rule they had before notes and shapes.
 */
const keptWork = (refusal: Pick<TextRefusal, "action" | "text" | "payload"> & { type?: NonNullable<TextRefusal["type"]> }) =>
  refusal.type === "shape" ? refusal.action === "create" && !!refusal.payload : typedRefusal(refusal);

/**
 * A refused change whose work can be added back as a new item: only where adding it can work (someone else changed
 * or deleted the item first, `COPY_REASONS`). Work kept before queueing because it is too long or invalid would hit
 * the same check again: it stays listed, selectable, with Discard.
 */
export const canCopyRefusedText = (refusal: Pick<TextRefusal, "action" | "text" | "reason"> & Partial<Pick<TextRefusal, "type" | "payload">>) =>
  keptWork(refusal) && Object.hasOwn(COPY_REASONS, refusal.reason);

/** Why, for a change whose text can be added back as a copy, where that is the way out. */
const COPY_REASONS: Record<string, MessageKey> = {
  rev_mismatch: "ink.textRefusedChangedCopy",
  item_exists: "ink.textRefusedChangedCopy",
  rebase_conflict: "ink.textRefusedChangedCopy",
  item_deleted: "ink.textRefusedDeletedCopy",
  not_found: "ink.textRefusedDeletedCopy",
  gone: "ink.textRefusedDeletedCopy",
};

const REASONS: Record<string, MessageKey> = {
  // Refused on this iPad before it was queued, and kept here because the editor could not take it back.
  too_long: "ink.textTooLong",
  gone: "ink.textRefusedDeleted",
  invalid: "ink.textRefusedInvalid",
  unknown_type: "ink.textRefusedInvalid",
  changed: "ink.textRefusedChanged",
  rev_mismatch: "ink.textRefusedChanged",
  item_deleted: "ink.textRefusedDeleted",
  item_exists: "ink.textRefusedChanged",
  scope_deleted: "ink.textRefusedSheet",
  scope_changed: "ink.textRefusedSheet",
  not_found: "ink.textRefusedDeleted",
  forbidden: "ink.textRefusedAccess",
  locked: "ink.textRefusedAccess",
  limit_exceeded: "ink.textRefusedLimit",
  too_large: "ink.textRefusedLimit",
  invalid_input: "ink.textRefusedInvalid",
  rejected: "ink.textRefusedInvalid",
  unsupported_item_type: "ink.textRefusedInvalid",
  rebase_conflict: "ink.textRefusedChanged",
  dependency_failed: "ink.textRefusedEarlier",
  [SET_ASIDE]: "reader.markRefusedNotKept",
};

/** The same reasons for a note or a shape, which say "this item". */
const OBJECT_COPY_REASONS: Record<string, MessageKey> = {
  rev_mismatch: "ink.objectRefusedChangedCopy",
  item_exists: "ink.objectRefusedChangedCopy",
  rebase_conflict: "ink.objectRefusedChangedCopy",
  item_deleted: "ink.objectRefusedDeletedCopy",
  not_found: "ink.objectRefusedDeletedCopy",
  gone: "ink.objectRefusedDeletedCopy",
};
const OBJECT_REASONS: Record<string, MessageKey> = {
  gone: "ink.objectRefusedDeleted",
  invalid: "ink.objectRefusedInvalid",
  unknown_type: "ink.objectRefusedInvalid",
  changed: "ink.objectRefusedChanged",
  rev_mismatch: "ink.objectRefusedChanged",
  item_deleted: "ink.objectRefusedDeleted",
  item_exists: "ink.objectRefusedChanged",
  not_found: "ink.objectRefusedDeleted",
  limit_exceeded: "ink.objectRefusedLimit",
  too_large: "ink.objectRefusedLimit",
  invalid_input: "ink.objectRefusedInvalid",
  rejected: "ink.objectRefusedInvalid",
  unsupported_item_type: "ink.objectRefusedInvalid",
  rebase_conflict: "ink.objectRefusedChanged",
  dependency_failed: "ink.objectRefusedEarlier",
};

/** What people call the kind of a listed item (a shape by its own kind; an item whose kind isn't known here). */
function kindTitle(refusal: Pick<TextRefusal, "payload"> & { type?: NonNullable<TextRefusal["type"]> }, t: Translate): string {
  if (refusal.type === "unknown") return t("ink.objectItem");
  if (refusal.type === "sticky") return t("whiteboard.sticky");
  if (refusal.type === "shape") {
    const shape = refusal.payload?.shape;
    return shape === "rect" || shape === "ellipse" || shape === "line" || shape === "arrow" ? t(`whiteboard.${shape}`) : t("whiteboard.shape");
  }
  return t("whiteboard.text");
}

const ACTIONS: Record<TextRefusal["action"], MessageKey> = {
  create: "ink.textMade",
  edit: "ink.textEdited",
  move: "ink.textMoved",
  style: "ink.textRestyled",
  delete: "ink.textDeleted",
};

/** A text shortened for one line of a list. */
export function shortText(text: string, length = 80) {
  const clean = text.replace(/\s+/g, " ").trim();
  return clean.length > length ? `${clean.slice(0, length - 1).trimEnd()}…` : clean;
}

/**
 * The lines Changes not sent shows for a refused text: what, where, the text shortened, why, and what Discard's
 * confirmation says is removed from this iPad. Plain strings, so the entry can move into another list as it is.
 */
export function describeTextRefusal(refusal: TextRefusal, pageTitle: string | undefined, t: Translate) {
  const copy = canCopyRefusedText(refusal);
  const quote = refusal.text ? `“${shortText(refusal.text)}”` : "";
  const text = (refusal.type ?? "text") === "text";
  const copyReason = (text ? COPY_REASONS : OBJECT_COPY_REASONS)[refusal.reason];
  const reason = isStorageLimit(refusal.reason)
    ? storedStorageLimitKey(refusal.reason)
    : (!text && OBJECT_REASONS[refusal.reason]) || REASONS[refusal.reason];
  const action = refusal.action === "style" && !text ? "ink.objectRestyled" : ACTIONS[refusal.action];
  return {
    title: `${kindTitle(refusal, t)} · ${t(action)}`,
    quote,
    where: pageTitle ?? "",
    message: t((copy && copyReason) || (reason ?? "ink.textRefusedOther")),
    copy,
    discardTitle: t("ink.textDiscardTitle"),
    discardMessage: typedRefusal(refusal) ? t("ink.textDiscardTyped", { text: quote }) : t(text ? "ink.textDiscardChange" : "ink.objectDiscardChange"),
  };
}

/** Work of a page set aside as a whole, with the texts in it quoted so they can be read before Discard. */
export type SetAsideEntry = SetAsideInk & { texts: string[] };
/** One text and every refused operation of it, its follow-ups (`dependency_failed`) included. */
export type TextEntry = TextRefusal & { kind: "text" };
export type InkEntry = RefusedInk | SetAsideEntry | TextEntry;

/**
 * The one list Changes not sent shows for Notebooks and Whiteboards: each refused text once (the operations it claims
 * are not listed again), every other refused operation on its own, and one entry per page set aside as a whole, in
 * the order of each entry's first operation.
 */
export function mergeRefusedInk(entries: readonly RefusedInk[], texts: readonly TextRefusal[]): InkEntry[] {
  const own = texts.filter((text) => !text.detached);
  const claimed = new Set(own.flatMap((text) => text.sequences));
  const first = new Map<InkEntry, number>();
  const out: InkEntry[] = [];
  const grouped = groupRefusedInk(entries.filter((entry) => entry.detached || !claimed.has(entry.sequence)));
  for (const entry of grouped) {
    if ("sequence" in entry) {
      out.push(entry);
      first.set(entry, entry.sequence);
      continue;
    }
    const group: SetAsideEntry = {
      ...entry,
      texts: texts.filter((text) => text.detached && text.pageId === entry.pageId && text.text.trim()).map((text) => text.text),
    };
    out.push(group);
    first.set(group, Math.min(...entries.filter((item) => item.detached && item.pageId === entry.pageId).map((item) => item.sequence)));
  }
  for (const text of own) {
    const entry: TextEntry = { ...text, kind: "text" };
    out.push(entry);
    first.set(entry, Math.min(...text.sequences));
  }
  return out.sort((a, b) => first.get(a)! - first.get(b)!);
}
