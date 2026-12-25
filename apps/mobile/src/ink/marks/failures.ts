import { canDiscardInk, inkReviewPermission, visibleInk } from "../../policy/pending";
import type { ReadTransaction, Replica, Task } from "../../storage";
import type { MessageKey } from "../../reuse/i18n";
import { TEXT_ANNOTATION_KINDS, anchorFirstPage, type AnnotationColor, type TextAnchor } from "../../reuse/content";
import type { Translate } from "../../sidebar/model";
import { activeFileInk, failedKey } from "../sync/cache";
import type { TextKind } from "../sync/annotations";

const isTextKind = (kind: unknown): kind is TextKind => (TEXT_ANNOTATION_KINDS as readonly unknown[]).includes(kind);

/**
 * Highlights, underlines and strike-throughs made, recoloured or deleted on this iPad that the server refused, for
 * Changes not sent. A refusal fails the command and every queued command of the same mark after it
 * (../sync/annotations.ts `failNow`); ink commands never wait for a text mark, so none is held by one. Marks set
 * aside with their page's ink (`SET_ASIDE`) are listed too. Each mark is listed
 * once, with what was asked, where, and why, and can be discarded.
 */

export type MarkRefusal = {
  pageId: string;
  annotationId: string;
  /** What the first refused command asked: the later ones failed with it. */
  type: "create" | "change" | "delete";
  kind: TextKind;
  color: AnnotationColor;
  quote: string;
  /** From 1, as people count pages. */
  page: number;
  reason: string;
};

type Row = { page_id: string; annotation_id: string; type: MarkRefusal["type"]; value: string; error: string | null };

/**
 * Why a mark set aside with its page's ink is listed: the page left this iPad, its PDF was replaced, or the replica was
 * reset, restored or recovered (../sync/cache.ts `purgeInk`). The iPad doesn't record which.
 */
const SET_ASIDE = "set_aside";
const kinds = TEXT_ANNOTATION_KINDS.map((kind) => `'${kind}'`).join(", ");

export function* readMarkRefusals(tx: ReadTransaction, replica?: Replica): Task<MarkRefusal[]> {
  const rows = yield* tx.all<Row>(
    // Refused by the server, or set aside with the page's ink (`SET_ASIDE`): those are never sent, also if the page
    // comes back.
    `SELECT page_id, annotation_id, type, value, CASE WHEN ${activeFileInk} THEN error ELSE coalesce(error, '${SET_ASIDE}') END AS error
     FROM file_ink_commands
     WHERE ${visibleInk("file_ink_commands.page_id")} AND (state = 'failed' OR NOT (${activeFileInk})) AND value IS NOT NULL AND json_extract(value, '$.kind') IN (${kinds})
     ORDER BY sequence`,
  );
  const marks = new Map<string, MarkRefusal>();
  const permissions = new Map<string, () => boolean>();
  for (const row of rows) {
    if (replica && !permissions.has(row.page_id)) {
      permissions.set(row.page_id, yield* inkReviewPermission(tx, replica, row.page_id));
    }
    const key = `${row.page_id}\n${row.annotation_id}`;
    const known = marks.get(key);
    // The command refused for its own sake explains the mark; those after it failed with it.
    if (known && (row.error === "dependency_failed" || known.reason !== "dependency_failed")) continue;
    let value: { kind?: unknown; color?: AnnotationColor; anchor?: TextAnchor };
    try {
      value = JSON.parse(row.value) as typeof value;
    } catch {
      continue;
    }
    if (!isTextKind(value.kind) || !value.anchor?.pages?.length) continue;
    marks.set(key, {
      pageId: row.page_id,
      annotationId: row.annotation_id,
      type: row.type,
      kind: value.kind,
      color: value.color ?? "yellow",
      quote: value.anchor.text?.quote ?? "",
      page: anchorFirstPage(value.anchor) + 1,
      reason: row.error ?? "",
    });
  }
  return [...marks.values()].filter(({ pageId }) => permissions.get(pageId)?.() !== false);
}

export function readRefusedMarks(replica: Replica) {
  return replica.readSnapshot((tx) => readMarkRefusals(tx, replica));
}

/**
 * Drop a listed mark's commands from this iPad; nothing is sent to the server. A refused command was not applied (a
 * refusal is final), so the mark as the server has it stays shown. One set aside with its page is never sent either.
 * An open page counts its failures again.
 */
export function discardRefusedMark(replica: Replica, { pageId, annotationId }: Pick<MarkRefusal, "pageId" | "annotationId">) {
  const listed = `page_id = ? AND annotation_id = ? AND (state = 'failed' OR NOT (${activeFileInk})) AND value IS NOT NULL
    AND json_extract(value, '$.kind') IN (${kinds})`;
  return replica.write(function* (tx) {
    if (!(yield* canDiscardInk(tx, replica, pageId))) return;
    const rows = yield* tx.all<{ sequence: number }>(`SELECT sequence FROM file_ink_commands WHERE ${listed}`, [pageId, annotationId]);
    for (const { sequence } of rows) {
      yield* tx.run({ table: "file_ink_commands", key: failedKey(pageId) }, "DELETE FROM file_ink_commands WHERE sequence = ?", [sequence]);
      // A mark set aside with its page also leaves recovery: it was listed here, and discarded.
      yield* tx.run({ table: "ink_recovery", key: pageId }, "DELETE FROM ink_recovery WHERE kind = 'file' AND sequence = ?", [sequence]);
    }
  });
}

const REASONS: Record<string, MessageKey> = {
  stale_base: "reader.markRefusedChanged",
  target_deleted: "reader.markRefusedDeleted",
  no_permission: "reader.markRefusedAccess",
  locked: "reader.markRefusedAccess",
  target_trashed: "reader.markRefusedAccess",
  file_changed: "reader.markRefusedFile",
  file_unavailable: "reader.markRefusedFile",
  validation: "reader.markRefusedInvalid",
  too_large: "reader.markRefusedInvalid",
  rejected: "reader.markRefusedInvalid",
  no_base: "reader.markRefusedInvalid",
  dependency_failed: "reader.markRefusedEarlier",
  [SET_ASIDE]: "reader.markRefusedNotKept",
};

const ACTIONS = { create: "reader.markMade", change: "reader.markRecolored", delete: "reader.markDeleted" } as const;

/** A quote shortened for one line of a list. */
export function shortQuote(quote: string, length = 80) {
  const clean = quote.replace(/\s+/g, " ").trim();
  return clean.length > length ? `${clean.slice(0, length - 1).trimEnd()}…` : clean;
}

/** The lines Changes not sent shows for a refused mark: what, where, why. */
export function describeMarkRefusal(refusal: MarkRefusal, fileTitle: string | undefined, t: Translate) {
  const what = `${t(`reader.kind.${refusal.kind}` as MessageKey)} · ${t(ACTIONS[refusal.type])}`;
  const where = [fileTitle, t("reader.pageN", { page: refusal.page })].filter(Boolean).join(" · ");
  return {
    title: what,
    quote: `“${shortQuote(refusal.quote)}”`,
    where,
    message: t(REASONS[refusal.reason] ?? "reader.markRefusedOther"),
  };
}
