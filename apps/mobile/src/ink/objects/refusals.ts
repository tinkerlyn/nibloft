import type { ReadTransaction, Replica, Task } from "../../storage";
import type { MessageKey } from "../../reuse/i18n";
import type { SurfaceMutation } from "../../reuse/surface";
import type { Translate } from "../../sidebar/model";
import { activeSurfaceInk } from "../sync/cache";
import { discardedInk, groupRefusedInk, type RefusedInk, type SetAsideInk } from "../sync/refused";

/**
 * Text gestures of Notebook and Whiteboard pages that the server refused, or that were set aside with their page's
 * ink, for Changes not sent (../marks/failures.ts does the same for a File page's text marks). A refusal fails the
 * operation and every queued operation that relied on it (../sync/surface.ts `fail`); nothing is retried. Each text
 * is listed once, with what was asked, where, the text shortened, and why. The person's own text is kept: Discard drops
 * only this iPad's refused operations of that text, and Add as a copy puts the text back beside the current one under a
 * fresh ID (docs/SURFACE_SYNC.md "Conflicts": text changed on both sides).
 */

export type TextRefusal = {
  pageId: string;
  /** The text item the refused operations target. */
  itemId: string;
  /** The sheet or board it is on, when known. */
  scopeId?: string;
  /** What the first refused operation asked. */
  action: "create" | "edit" | "move" | "style" | "delete";
  /** The person's text: what they typed, or the text they moved, restyled or deleted. */
  text: string;
  /** The complete payload to put back as a copy, when the person typed or made it. */
  payload?: Record<string, unknown>;
  reason: string;
  sequences: number[];
  /** Set aside with its whole page (a restore, the trash, a lost share) rather than refused on its own. */
  detached: boolean;
};

type Row = { sequence: number; page_id: string; mutations: string; error: string | null; detached: number };
type ItemRow = { id: string; scope_id: string; type: string; payload: string };

const TEXT_FIELDS = new Set(["x", "y", "text", "size", "color", "width", "align"]);
const SET_ASIDE = "set_aside";

/** The text targets of one operation: creates of text, and changes or deletions of items this iPad knows as text. */
function textTargets(mutations: readonly SurfaceMutation[], known: ReadonlyMap<string, ItemRow>) {
  const out: { id: string; mutation: SurfaceMutation }[] = [];
  for (const mutation of mutations) {
    if (mutation.op === "create") {
      if (mutation.item.type === "text") out.push({ id: mutation.item.id, mutation });
    } else if (mutation.op === "update" || mutation.op === "delete") {
      const item = known.get(mutation.id);
      const patchKeys = mutation.op === "update" && mutation.payload ? Object.keys(mutation.payload) : [];
      const textPatch = patchKeys.length > 0 && patchKeys.every((key) => TEXT_FIELDS.has(key)) && !item;
      if (item?.type === "text" || textPatch) out.push({ id: mutation.id, mutation });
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
  if (keys.some((key) => key === "x" || key === "y" || key === "width")) return "move";
  return "style";
};

export function* readTextRefusals(tx: ReadTransaction): Task<TextRefusal[]> {
  const rows = yield* tx.all<Row>(
    `SELECT sequence, page_id, mutations, CASE WHEN ${activeSurfaceInk} THEN error ELSE coalesce(error, '${SET_ASIDE}') END AS error,
       NOT (${activeSurfaceInk}) AS detached
     FROM surface_ink_ops WHERE state = 'failed' OR NOT (${activeSurfaceInk}) ORDER BY sequence`,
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
    for (const { id, mutation } of textTargets(mutations, page)) {
      const key = `${row.page_id}\n${id}\n${row.detached ? 1 : 0}`;
      const found = listed.get(key);
      const item = page.get(id);
      let current: Record<string, unknown> | undefined;
      try {
        current = item ? (JSON.parse(item.payload) as Record<string, unknown>) : undefined;
      } catch {
        current = undefined;
      }
      const typed =
        mutation.op === "create"
          ? (mutation.item.payload as Record<string, unknown>)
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
  return replica.readSnapshot((tx) => readTextRefusals(tx));
}

/**
 * Drop a listed text's refused operations from this iPad; nothing is sent. The text as the server has it stays shown.
 * An operation that also carried other changes (strokes of the same gesture) goes with it: it was refused as a whole.
 */
export function discardRefusedText(replica: Replica, refusal: Pick<TextRefusal, "pageId" | "sequences">) {
  const { pageId, sequences } = refusal;
  return replica.write(function* (tx) {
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

/** A refused change that carries text the person typed (a new text or an edit). */
const typedRefusal = (refusal: Pick<TextRefusal, "action" | "text">) => (refusal.action === "create" || refusal.action === "edit") && refusal.text.trim().length > 0;

/**
 * A refused change whose typed text can be added back as a new text: only where adding it can work (someone else
 * changed or deleted the text first, `COPY_REASONS`). Text kept before queueing because it is too long or invalid would
 * hit the same check again: it stays listed, selectable, with Discard.
 */
export const canCopyRefusedText = (refusal: Pick<TextRefusal, "action" | "text" | "reason">) => typedRefusal(refusal) && Object.hasOwn(COPY_REASONS, refusal.reason);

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
  const quote = `“${shortText(refusal.text)}”`;
  return {
    title: `${t("whiteboard.text")} · ${t(ACTIONS[refusal.action])}`,
    quote,
    where: pageTitle ?? "",
    message: t((copy && COPY_REASONS[refusal.reason]) || (REASONS[refusal.reason] ?? "ink.textRefusedOther")),
    copy,
    discardTitle: t("ink.textDiscardTitle"),
    discardMessage: typedRefusal(refusal) ? t("ink.textDiscardTyped", { text: quote }) : t("ink.textDiscardChange"),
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
