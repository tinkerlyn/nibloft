import { bindNewInk, type InkAdmission, type InkTarget } from "../../teams/recovery/journal";
import { visibleInk } from "../../policy/pending";
import type { InkReadGuard } from "../../downloads/queue";
import type { Replica, Task, WriteTransaction } from "../../storage";
import { guardCommit } from "../../storage/transaction";
import { canDisplayPdf, fileCheckpoint, fileRead, forgetPdf, pdfCanvases } from "./fileCheckpoint";
import { ANNOTATION_COLORS, TEXT_ANNOTATION_KINDS, anchorFirstPage, annotationIdSchema, textAnchorSchema, type AnnotationColor, type InkAnchor, type TextAnchor } from "../../reuse/content";
import { MOBILE_ANNOTATION_BATCH_MAX, MOBILE_ANNOTATION_BODY_LIMIT } from "../../reuse/contracts";
import type { FileInkItem, InkEdit } from "../store";
import { InkAccess, localPdf } from "./access";
import { activeFileInk, failedKey } from "./cache";
import { storedValue, type StoredAnnotation } from "./stored";
import { InkRefresh } from "./refresh";
import { canonicalJson, nextRequest } from "./requests";
import { SurfaceUnavailable } from "./surface";
import { newUuid } from "./uuid";

/**
 * File (PDF) ink and text marks for one page through the mobile annotation API (apps/server/src/mobile/annotations).
 * Each gesture, and each highlight made, recoloured or deleted, becomes one or more commands written to
 * `file_ink_commands` in one transaction before any network use. Ink annotations are shown and edited as drawings
 * (`view`), highlights, underlines and strike-throughs as text marks (`marks`); the reader's other kinds (notes,
 * regions) are kept as they are.
 *
 * A command records the revision of its annotation that the gesture saw (`baseRev`), or the queued command it follows
 * (`after`): the previous queued command for the same annotation, or the queued delete that a create restoring the
 * annotation undoes. A following command is sent only once that command is acknowledged, against the revision the
 * acknowledgement names, and fails with it. What is sent is a function of the stored row alone, so a command whose
 * reply was lost is sent again byte for byte and the server answers it from its receipt.
 */

export type { StoredAnnotation } from "./stored";
export type FileIdentity = { id: string; sha256: string };
type Command = {
  sequence: number;
  id: string;
  annotationId: string;
  type: "create" | "change" | "delete";
  /** What a create or change sends; a delete of a text mark keeps the mark it deleted, to describe a refusal (never sent). */
  value: AnnotationValue | null;
  /** The annotation's revision this change or delete was made against; null for a create and while `after` is set. */
  baseRev: number | null;
  /** The sequence of the queued command this one waits for, or null once it may be sent. */
  after: number | null;
};
type InkValue = { kind: "ink"; color: AnnotationColor; anchor: InkAnchor };
export type TextKind = (typeof TEXT_ANNOTATION_KINDS)[number];
type TextValue = { kind: TextKind; color: AnnotationColor; anchor: TextAnchor };
type AnnotationValue = InkValue | TextValue;

export const isTextKind = (kind: unknown): kind is TextKind => (TEXT_ANNOTATION_KINDS as readonly unknown[]).includes(kind);

/** A highlight, underline or strike-through as shown: confirmed, with this iPad's queued commands applied (`pending`). */
export type FileTextMark = { id: string; kind: TextKind; color: AnnotationColor; anchor: TextAnchor; comment: string | null; pending: boolean };

/** A text mark made, recoloured or deleted on this iPad. */
export type TextEdit =
  | { type: "create"; id: string; kind: TextKind; color: AnnotationColor; anchor: TextAnchor }
  | { type: "recolor"; id: string; color: AnnotationColor }
  | { type: "delete"; id: string };

/** Whether a confirmed text mark's anchor is one this build can draw, checked once per annotation as read. */
const readable = new WeakMap<StoredAnnotation, boolean>();
function readableAnchor(annotation: StoredAnnotation) {
  let known = readable.get(annotation);
  if (known === undefined) readable.set(annotation, (known = textAnchorSchema.safeParse(annotation.anchor).success));
  return known;
}

/** Whether a text mark was stored by a build before text marks, without its note. */
const notesMissing = (confirmed: Map<string, StoredAnnotation>) => [...confirmed.values()].some((annotation) => isTextKind(annotation.kind) && !("comment" in annotation));

export type AnnotationReadPage =
  | {
      status: "page";
      incarnation: string;
      file: FileIdentity;
      mode: "full" | "delta";
      annotations: StoredAnnotation[];
      deleted: { id: string; revision: number }[];
      cursor: string | null;
      next: string | null;
    }
  | { status: "reset"; incarnation: string; reason: string }
  /** The targeted read of one annotation (`annotationId`): null when it is missing or deleted. */
  | { status: "annotation"; incarnation: string; file: FileIdentity; annotation: StoredAnnotation | null };

export type AnnotationOutcome =
  | { id: string; outcome: "applied"; annotationId: string; revision: number; deleted: boolean }
  | { id: string; outcome: "stale_base"; annotationId: string; rev: number; current?: StoredAnnotation; reRead?: true }
  | { id: string; outcome: "refused"; reason: string; current?: { id: string; rev: number; deletedAt: string } };

export interface AnnotationTransport {
  incarnation(): Promise<string | undefined>;
  read(
    pageId: string,
    incarnation: string,
    query: { since?: string; next?: string; annotationId?: string },
    beforeSend?: InkReadGuard["beforeSend"],
  ): Promise<AnnotationReadPage>;
  write(
    pageId: string,
    incarnation: string,
    file: FileIdentity,
    commands: { id: string; annotationId: string; type: Command["type"]; baseRev?: number; value?: AnnotationValue | { color: AnnotationColor } }[],
    beforeSend: ReturnType<InkAccess["beforeSend"]>,
  ): Promise<AnnotationOutcome[]>;
}

export type FileInkSnapshot = {
  file: FileIdentity | null;
  items: readonly FileInkItem[];
  pending: number;
  failed: number;
};

type AnnotationRow = { id: string; revision: number; value: string };
type CommandRow = {
  sequence: number;
  id: string;
  annotation_id: string;
  type: Command["type"];
  value: string | null;
  base_rev: number | null;
  after: number | null;
};
/** What a refusal or a read says about the annotation now: its live value, or that it is deleted. */
type Live = StoredAnnotation | { id: string; rev: number; deleted: true };

/** What the confirmed copy `known` takes from `live`: only something newer. A deletion is newer than anything shown. */
function newer(known: StoredAnnotation | undefined, live: Live | undefined) {
  if (!live) return undefined;
  if ("deleted" in live) return known ? live : undefined;
  return known && known.rev >= live.rev ? undefined : live;
}

/**
 * Refusals after which the server will not say what became of the command (its README: read current state before
 * deciding). It holds a receipt for another payload (`id_reused`: a row an older build sent against another base), or
 * for another session (`session_mismatch`: signed in again after a lost reply), or the command is past its 30 days
 * (`expired`). The command may well have been applied.
 */
const UNANSWERED = new Set(["id_reused", "session_mismatch", "expired"]);

/** Whether the server's annotation holds the drawing `command` sends. */
function sameDrawing(command: Command, current: StoredAnnotation) {
  const value = command.value!;
  // A recolour of a text mark sends only the colour (`wire`): the colour is all it can have made.
  if (command.type === "change" && value.kind !== "ink") return current.color === value.color;
  return canonicalJson({ color: current.color, anchor: current.anchor }) === canonicalJson({ color: value.color, anchor: value.anchor });
}

/** Whether the annotation as the server holds it now is what `command` would have made it. */
function applied(command: Command, current: StoredAnnotation | null) {
  if (command.type === "create") return current !== null;
  if (command.type === "delete") return current === null;
  return current !== null && sameDrawing(command, current);
}

/** The request form of a queued command: a function of its stored row only, so a re-sent command is identical. */
function wire({ id, annotationId, type, value, baseRev }: Command) {
  if (type === "create") return { id, annotationId, type, value: value! };
  // A recolour of a text mark changes only its colour on the server: no anchor, so its quote, page, file and note stay.
  if (type === "change") return { id, annotationId, type, baseRev: baseRev!, value: value!.kind === "ink" ? value! : { color: value!.color } };
  return { id, annotationId, type, baseRev: baseRev! };
}

const INK_CHANGED = "Ink changed while erasing. Retry on the latest drawing.";
const CLOCK_AHEAD = "This iPad's clock is ahead. Set the date and time automatically to sync this ink.";
const INK_RECHECK = "This PDF's ink changed on the server while it was being sent. It is checked again on the next sync.";
const MARK_CHANGED = "This highlight changed meanwhile. Try again on the one shown now.";

type FileStroke = InkAnchor["strokes"][number];

function sameStroke(stroke: FileStroke, other: FileStroke) {
  return (
    stroke.tool === other.tool &&
    stroke.color === other.color &&
    stroke.width === other.width &&
    stroke.points.length === other.points.length &&
    stroke.points.every((point, i) => {
      const sample = other.points[i]!;
      return point.length === sample.length && point.every((value, j) => value === sample[j]);
    })
  );
}

/** Same annotation, colour, format and page: everything but the strokes. */
function samePlace(item: FileInkItem, other: FileInkItem) {
  const a = item.anchor;
  const b = other.anchor;
  return (
    item.id === other.id &&
    item.color === other.color &&
    a.v === b.v &&
    a.pages.length === b.pages.length &&
    a.pages.every(({ page }, i) => page === b.pages[i]!.page)
  );
}

// Swift can encode object keys in any order. Compare the portable drawing in order, including repeated
// strokes and every sample channel. The optional native projection cache is never part of a base.
function matchesBase(item: FileInkItem, base: FileInkItem) {
  const a = item.anchor.strokes;
  const b = base.anchor.strokes;
  return samePlace(item, base) && a.length === b.length && a.every((stroke, index) => sameStroke(stroke, b[index]!));
}

/**
 * Which of the `base` strokes `strokes` still has, when `strokes` is `base` with whole strokes erased and nothing else
 * changed (no stroke cut, moved or added). Undefined otherwise.
 */
function keptStrokes(base: readonly FileStroke[], strokes: readonly FileStroke[]) {
  const kept = base.map(() => false);
  let next = 0;
  for (let i = 0; i < base.length && next < strokes.length; i++)
    if (sameStroke(base[i]!, strokes[next]!)) {
      kept[i] = true;
      next++;
    }
  return next === strokes.length ? kept : undefined;
}

/** A stroke as a key: its tool, colour, width and every sample. */
const strokeKey = ({ tool, color, width, points }: FileStroke) => JSON.stringify([tool, color, width, points]);

/** A stored or journalled drawing, for comparing drawings only. */
const drawing = ({ color, anchor }: { color: AnnotationColor; anchor: unknown }): FileInkItem => ({ id: "", color, anchor: anchor as InkAnchor });

/** Whether `value` is the drawing `base` with whole strokes erased and nothing else changed (colour and page kept). */
function erases(base: { color: AnnotationColor; anchor: unknown }, value: { color: AnnotationColor; anchor: unknown }) {
  const original = drawing(base);
  const result = drawing(value);
  return (
    samePlace(result, original) &&
    result.anchor.strokes.length < original.anchor.strokes.length &&
    keptStrokes(original.anchor.strokes, result.anchor.strokes) !== undefined
  );
}

/**
 * Whether both sides erased some, but not all, of a group of identical strokes: then whether they erased the same one
 * or two different ones cannot be told. When only one side erased from a group, the result is the same either way.
 */
function erasedTwins(base: readonly FileStroke[], mine: readonly boolean[], theirs: readonly boolean[]) {
  const groups = new Map<string, number[]>();
  for (const [i, { tool, color, width, points }] of base.entries()) {
    const key = JSON.stringify([tool, color, width, points]);
    groups.set(key, [...(groups.get(key) ?? []), i]);
  }
  const partly = (kept: readonly boolean[], group: number[]) => group.some((i) => !kept[i]) && group.some((i) => kept[i]);
  return [...groups.values()].some((group) => group.length > 1 && partly(mine, group) && partly(theirs, group));
}

/**
 * A File erase made on an annotation that changed since the pane saw it (`edit.base`), applied to the annotation as it
 * is now. Two panes showing one PDF page each erase different whole strokes of the annotation they show: both erases
 * hold, and when they leave no stroke the annotation is deleted. Undefined when the two changes cannot both be kept:
 * anything other than erasing whole strokes on either side, a different colour or page, or a stroke both sides erased.
 * The gesture is then refused as before.
 *
 * Erasing no stroke twice keeps undo safe. Each side erased at least one stroke the other kept, so the result has fewer
 * strokes than this pane left and than the other side left. A pane undoes or redoes a step only while the annotation is
 * exactly as that step left it (InkHistory in the native module), so neither pane can take back its erase and restore
 * a stroke the other one erased: both undos are dropped.
 */
function rebaseErase(edit: InkEdit, current: FileInkItem): InkEdit | undefined {
  const { replace, base } = edit;
  if (replace === undefined || !base || edit.restore !== undefined || edit.items.length > 1) return undefined;
  const result = edit.items[0];
  if (result && (!("anchor" in result) || !samePlace(result, base))) return undefined;
  if (!samePlace(current, base)) return undefined;
  const mine = keptStrokes(base.anchor.strokes, result?.anchor.strokes ?? []);
  const theirs = keptStrokes(base.anchor.strokes, current.anchor.strokes);
  if (!mine || !theirs || erasedTwins(base.anchor.strokes, mine, theirs)) return undefined;
  if (base.anchor.strokes.some((_, i) => !mine[i] && !theirs[i])) return undefined;
  const strokes = base.anchor.strokes.filter((_, i) => mine[i] && theirs[i]);
  if (strokes.length === current.anchor.strokes.length) return undefined;
  if (!strokes.length) return { replace, base: current, items: [] };
  // The pane's PencilKit projection cache describes its own strokes; leave it out, as an erase does.
  const anchor: InkAnchor = { v: current.anchor.v, pages: current.anchor.pages, strokes };
  return { replace, base: current, items: [{ id: replace, color: current.color, anchor }] };
}

/**
 * The journal rows of `command`, applied at `revision`: it leaves the journal, and the commands waiting for it may be
 * sent, a change or delete of the same annotation against that revision.
 */
function* settleRows(tx: WriteTransaction, pageId: string, command: Command, revision: number): Task<void> {
  yield* tx.run({ table: "file_ink_commands", key: command.id }, "DELETE FROM file_ink_commands WHERE id = ?", [command.id]);
  yield* tx.run(
    { table: "file_ink_commands", key: pageId },
    `UPDATE file_ink_commands SET "after" = NULL, base_rev = CASE WHEN type <> 'create' AND annotation_id = ? THEN ? ELSE base_rev END
     WHERE page_id = ? AND "after" = ?`,
    [command.annotationId, revision, pageId, command.sequence],
  );
}

export class FileInkSync {
  private confirmed = new Map<string, StoredAnnotation>();
  private commands: Command[] = [];
  private failed = 0;
  private file: FileIdentity | null = null;
  private cursor: string | null = null;
  private readIncarnation: string | null = null;
  private listeners = new Set<() => void>();
  private snapshot: FileInkSnapshot = { file: null, items: [], pending: 0, failed: 0 };
  /** The text marks shown (`marks`), published with the snapshot but apart from it, which stays as ink had it. */
  private shown: readonly FileTextMark[] = [];
  /**
   * Builds before text marks stored them without their note. The next pull reads every annotation again, once, as after
   * a pruned checkpoint, so that notes show without waiting for each mark to change.
   */
  private notesMissing = false;
  private loading?: Promise<void>;
  private cacheRevision = 0;
  private loadedRevision = -1;
  private running?: Promise<void>;
  private readonly refreshing = new InkRefresh();
  private again = false;
  /** Gestures are journalled one at a time, each against the view that includes the previous one. */
  private commits: Promise<unknown> = Promise.resolve();
  /**
   * Journalling, acknowledgements, failures and pulls change the queue and the confirmed annotations one at a time,
   * each with its durable write and the matching change in memory. A gesture then names in `after` a command that is
   * still queued, and takes its base revision from the same state its drawing was checked against.
   */
  private ledger: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly replica: Replica,
    readonly pageId: string,
    private readonly transport: AnnotationTransport,
    private readonly now: () => number = Date.now,
  ) {
    this.access = new InkAccess(
      replica,
      pageId,
      "file",
      () => this.clear(),
      () => {
        // Retire outstanding path reads, including an old same-ID path.
        if (!this.file) return;
        this.file = { ...this.file };
        this.publish();
      },
    );
    // Replica notifications follow durable commits in writer order. Only
    // downloads publish/remove a checkpoint together with download metadata.
    // Our own foreground reads must never launch another refresh.
    const detach = replica.subscribe(({ changes }) => {
      // A refused text mark discarded from Changes not sent (../marks/failures.ts).
      if (changes.some(({ table, key }) => table === "file_ink_commands" && key === failedKey(pageId))) void this.recount().catch(() => undefined);
      if (!changes.some(({ table, key }) => table === "file_ink_reads" && (!key || key === pageId))) return;
      if (!changes.some(({ table }) => table === "download_pages" || table === "file_page_outbox")) return;
      if (changes.some(({ table, key }) => table === "file_page_outbox" && key === pageId)) forgetPdf(replica, pageId);
      this.invalidate();
    });
    this.detachCheckpoint = detach;
  }

  private readonly detachCheckpoint: () => void;

  readonly access: InkAccess;

  private clear() {
    this.detachCheckpoint();
    forgetPdf(this.replica, this.pageId);
    this.confirmed.clear();
    this.failed = 0;
    this.commands = [];
    this.file = null;
    this.cursor = null;
    this.readIncarnation = null;
    this.publish();
  }

  private invalidate() {
    this.cacheRevision++;
    if (this.listeners.size) void this.load().catch(() => undefined);
  }

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    // A pin can commit between the opening load and React subscribing.
    if (this.loadedRevision >= 0 && this.loadedRevision !== this.cacheRevision) void this.load().catch(() => undefined);
    return () => void this.listeners.delete(listener);
  };

  getSnapshot = () => this.snapshot;
  /** Highlights, underlines and strike-throughs as shown, with the same subscription as `getSnapshot`. */
  getMarks = () => this.shown;

  load(): Promise<void> {
    if (this.access.retired) return Promise.resolve();
    if (this.loadedRevision === this.cacheRevision) return Promise.resolve();
    this.loading ??= this.readLocal().finally(() => {
      this.loading = undefined;
    });
    return this.loading.then(() => {
      if (!this.access.retired && this.loadedRevision !== this.cacheRevision) return this.load();
    });
  }

  private async readLocal() {
    const pageId = this.pageId;
    const revision = this.cacheRevision;
    const initial = this.loadedRevision < 0;
    const state = await this.access.read(function* (tx) {
      const annotations = yield* tx.all<AnnotationRow>("SELECT id, revision, value FROM file_ink_annotations WHERE page_id = ?", [pageId]);
      const read = yield* fileRead(tx, pageId);
      // Only hydrate the journal once. A gesture or acknowledgement may be
      // settling while the new confirmed snapshot crosses the native bridge.
      if (!initial) return { annotations, read };
      const select = `SELECT sequence, id, annotation_id, type, value, base_rev, "after" FROM file_ink_commands WHERE page_id = ?`;
      const commands = yield* tx.all<CommandRow>(`${select} AND ${visibleInk("file_ink_commands.page_id")} AND state = 'queued' AND ${activeFileInk} ORDER BY sequence`, [pageId]);
      // Every command that failed before, kept for recovery or not, for the marks replica migration 1401 left (`resolveLegacy`).
      const refused = commands.some((row) => row.base_rev === 0) ? yield* tx.all<CommandRow>(`${select} AND state = 'failed' ORDER BY sequence`, [pageId]) : [];
      const [failed] = yield* tx.all<{ n: number }>(`SELECT count(*) AS n FROM file_ink_commands WHERE page_id = ? AND ${visibleInk("file_ink_commands.page_id")} AND (state = 'failed' OR NOT (${activeFileInk}))`, [pageId]);
      return { annotations, read, commands, refused, failed: failed?.n ?? 0 };
    });
    if (revision !== this.cacheRevision) return;
    if (!state) {
      if (this.file) this.access.retire();
      this.loadedRevision = revision;
      return;
    }
    this.access.check();
    const { read } = state;
    if (read ? read.incarnation !== this.access.generation : state.annotations.length || state.commands?.length) return this.access.replaced();
    if (read && !canDisplayPdf(this.replica, pageId, read.incarnation, read.file_id, read.file_sha256)) throw new Error("PDF identity changed");
    this.confirmed = new Map(state.annotations.map((row) => [row.id, { ...(JSON.parse(row.value) as StoredAnnotation), rev: row.revision }]));
    this.notesMissing = notesMissing(this.confirmed);
    this.file = read ? { id: read.file_id, sha256: read.file_sha256 } : null;
    this.cursor = read?.cursor ?? null;
    this.readIncarnation = read?.incarnation ?? null;
    if (state.commands) {
      const command = (row: CommandRow): Command => ({
        sequence: row.sequence,
        id: row.id,
        annotationId: row.annotation_id,
        type: row.type,
        value: row.value ? (JSON.parse(row.value) as AnnotationValue) : null,
        baseRev: row.base_rev,
        after: row.after,
      });
      const { queued, failed } = await this.resolveLegacy(state.commands.map(command), state.refused.map(command));
      if (revision !== this.cacheRevision) return;
      this.commands = queued;
      this.failed = state.failed + failed;
    }
    this.loadedRevision = revision;
    this.publish();
  }

  /**
   * Replica migration 1401 marks with `baseRev` 0 what builds up to 11 journalled that it cannot settle from the table
   * alone. The first load resolves the marks, before any pull can replace the confirmed drawings, and clears them in one
   * commit; a load cut short leaves them for the next one. Nothing marked is sent meanwhile.
   *
   * - A change queued after a refused edit of the same annotation is kept, against the confirmed revision, only when it
   *   is plainly an erase of the confirmed drawing (whole strokes removed, colour and page kept) and could not be the
   *   same kind of erase of a refused edit's drawing. Anything else goes to recovery with what follows it: kept on a
   *   wrong guess, it would apply over the change the edit was refused for. A refused edit whose drawing is the
   *   confirmed one leaves nothing to tell apart: those builds refused their own applied erase as `id_reused` once its
   *   result was pulled.
   * - Those builds journalled the undo of an erase as a plain create of the erased drawing under a new ID. A create is
   *   linked to the latest delete before it, queued or failed, of an annotation that had one of its strokes, as the iPad
   *   showed it then or as it is confirmed now. Strokes are compared sample for sample, so new handwriting never
   *   matches. The create is sent once that delete is, and fails with it; a delete that failed long ago is no reason to
   *   bring the drawing back either.
   */
  private async resolveLegacy(commands: Command[], refused: Command[]) {
    if (!commands.some((command) => command.baseRev === 0)) return { queued: commands, failed: 0 };
    const failed = new Set(refused.map(({ sequence }) => sequence));
    const earlier = new Map<string, Command[]>();
    for (const entry of refused) {
      const list = earlier.get(entry.annotationId);
      if (list) list.push(entry);
      else earlier.set(entry.annotationId, [entry]);
    }
    const kept = new Map<Command, number>();
    for (const command of commands) {
      if (command.type !== "change" || command.baseRev !== 0) continue;
      const confirmed = this.confirmed.get(command.annotationId);
      const before = (earlier.get(command.annotationId) ?? []).filter(({ sequence }) => sequence < command.sequence);
      // The migration marks a change only after a refused edit; a mark without one was not written by it.
      if (
        before.length &&
        confirmed?.kind === "ink" &&
        erases(confirmed, command.value!) &&
        !before.some(({ value }) => value && !matchesBase(drawing(value), drawing(confirmed)) && erases(value, command.value!))
      )
        kept.set(command, confirmed.rev);
      else failed.add(command.sequence);
    }
    const cascade = () => {
      for (const command of commands) if (command.after !== null && failed.has(command.after)) failed.add(command.sequence);
    };
    cascade();
    const strokes = (value: { anchor: unknown }) => (value.anchor as InkAnchor).strokes.map(strokeKey);
    const confirmed = new Map([...this.confirmed].filter(([, annotation]) => annotation.kind === "ink").map(([id, annotation]) => [id, strokes(annotation)]));
    const shown = new Map(confirmed);
    const deletedBy = new Map<string, number>();
    const marked = new Set(commands.filter((command) => command.type === "create" && command.baseRev === 0));
    const links = new Map<Command, number | null>();
    for (const row of [...commands, ...refused].sort((a, b) => a.sequence - b.sequence)) {
      if (row.type === "delete") {
        for (const key of [...(shown.get(row.annotationId) ?? []), ...(confirmed.get(row.annotationId) ?? [])]) deletedBy.set(key, row.sequence);
        shown.delete(row.annotationId);
        continue;
      }
      // Only ink has strokes to compare; a text mark is never one of these builds' undos.
      if (row.value?.kind !== "ink") continue;
      if (marked.has(row)) {
        const target = Math.max(-1, ...strokes(row.value!).map((key) => deletedBy.get(key) ?? -1));
        if (target >= 0 && failed.has(target)) failed.add(row.sequence);
        else {
          // Linked in memory too, so the cascade below fails it with a target that fails in this load.
          row.after = target >= 0 ? target : null;
          links.set(row, row.after);
        }
      }
      shown.set(row.annotationId, strokes(row.value!));
    }
    cascade();
    const dropped = commands.filter(({ sequence }) => failed.has(sequence));
    const access = this.access;
    await this.replica.write(function* (tx) {
      guardCommit(tx, () => {
        access.check();
      });
      for (const [command, rev] of kept)
        if (!failed.has(command.sequence))
          yield* tx.run(
            { table: "file_ink_commands", key: command.id },
            "UPDATE file_ink_commands SET base_rev = ? WHERE id = ? AND state = 'queued' AND base_rev = 0",
            [rev, command.id],
          );
      for (const [command, after] of links)
        if (!failed.has(command.sequence))
          yield* tx.run(
            { table: "file_ink_commands", key: command.id },
            `UPDATE file_ink_commands SET base_rev = NULL, "after" = ? WHERE id = ? AND state = 'queued' AND base_rev = 0`,
            [after, command.id],
          );
      for (const command of dropped)
        yield* tx.run(
          { table: "file_ink_commands", key: command.id },
          "UPDATE file_ink_commands SET state = 'failed', error = 'dependency_failed' WHERE id = ? AND state = 'queued'",
          [command.id],
        );
    });
    for (const [command, rev] of kept) command.baseRev = rev;
    for (const [command, after] of links) {
      command.baseRev = null;
      command.after = after;
    }
    return { queued: commands.filter(({ sequence }) => !failed.has(sequence)), failed: dropped.length };
  }

  // readAsset verifies download ownership. Bind its result to this exact
  // account and file hash as well, including when an attachment ID is reused.
  async localPath(file: FileIdentity, read: () => Promise<string | null>) {
    if (!this.access.available || file !== this.file) return null;
    const authored = await this.replica.readSnapshot((tx) => localPdf(tx, this.replica, this.pageId));
    const path = authored?.hash === file.sha256
      ? (await this.replica.authoredUploadSource(file.sha256))?.path ?? null
      : await read();
    if (!path || !this.access.available || file !== this.file) return null;
    const expected = await this.replica.originalPath(file.sha256);
    return this.access.available && this.file === file && path === expected ? path : null;
  }

  /** Ink annotations with queued commands applied, in creation order. */
  view(): FileInkItem[] {
    if (this.access.retired) return [];
    const items = new Map<string, FileInkItem>();
    for (const annotation of this.confirmed.values()) {
      if (annotation.kind === "ink") items.set(annotation.id, { id: annotation.id, color: annotation.color, anchor: annotation.anchor as InkAnchor });
    }
    for (const command of this.commands) {
      if (command.type === "delete") items.delete(command.annotationId);
      else if (command.value?.kind === "ink") items.set(command.annotationId, { id: command.annotationId, color: command.value.color, anchor: command.value.anchor });
    }
    return [...items.values()];
  }

  /** Highlights, underlines and strike-throughs with queued commands applied, in creation order. */
  marks(): FileTextMark[] {
    if (this.access.retired) return [];
    const marks = new Map<string, FileTextMark>();
    for (const annotation of this.confirmed.values()) {
      const { id, kind, color, comment } = annotation;
      // One this iPad can't read is left as it is, not shown: nothing is offered to change or delete it.
      if (isTextKind(kind) && readableAnchor(annotation)) marks.set(id, { id, kind, color, anchor: annotation.anchor as TextAnchor, comment: comment ?? null, pending: false });
    }
    for (const command of this.commands) {
      const { annotationId: id, value } = command;
      if (command.type === "delete") marks.delete(id);
      else if (value && value.kind !== "ink") marks.set(id, { id, kind: value.kind, color: value.color, anchor: value.anchor, comment: marks.get(id)?.comment ?? null, pending: true });
    }
    return [...marks.values()];
  }

  private publish() {
    this.snapshot = this.access.retired
      ? { file: null, items: [], pending: 0, failed: 0 }
      : { file: this.file, items: this.view(), pending: this.commands.length, failed: this.failed };
    this.shown = this.marks();
    for (const listener of this.listeners) listener();
  }

  // Retirement stops delivery first. The serial tail then covers every
  // accepted gesture, including writes still waiting to enter SQLite.
  retainCanvas = () => {
    const release = pdfCanvases(this.replica).retain(this.pageId);
    return () => this.commits.then(release);
  };

  /** Journal one native gesture. Resolves once its commands are durable on this iPad. */
  recoveryTarget(): InkTarget | undefined {
    if (this.file && this.readIncarnation) return { kind: "file", incarnation: this.readIncarnation, fileId: this.file.id, sha256: this.file.sha256 };
  }

  commit(edits: readonly InkEdit[], recovery?: InkAdmission): Promise<void> {
    const next = this.commits.then(() => this.journal(edits, recovery));
    this.commits = next.catch(() => undefined);
    return next;
  }

  /**
   * Journal a text mark made, recoloured or deleted on this iPad, in the same order as ink gestures. Resolves once its
   * command is durable on this iPad. It follows the latest queued command for the same mark, or names the revision
   * of the confirmed mark, exactly as an ink command does; it never waits for an ink command.
   */
  commitText(edit: TextEdit): Promise<void> {
    const next = this.commits.then(async () => {
      await this.load();
      await this.serial(() => this.journalText(edit));
    });
    this.commits = next.catch(() => undefined);
    return next;
  }

  private async journalText(edit: TextEdit) {
    this.access.check();
    if (!this.file || !this.readIncarnation) throw new Error("Open the file before editing.");
    annotationIdSchema.parse(edit.id);
    if (edit.type !== "delete" && !(ANNOTATION_COLORS as readonly string[]).includes(edit.color)) throw new Error("Unknown highlight colour.");
    const shown = this.shown.find((mark) => mark.id === edit.id);
    let type: Command["type"];
    let value: TextValue;
    if (edit.type === "create") {
      // A new ID: neither shown nor known to this iPad as any other annotation.
      if (shown || this.confirmed.has(edit.id) || this.commands.some(({ annotationId }) => annotationId === edit.id)) throw new Error(MARK_CHANGED);
      if (!isTextKind(edit.kind)) throw new Error("Unknown text mark.");
      type = "create";
      value = { kind: edit.kind, color: edit.color, anchor: textAnchorSchema.parse(edit.anchor) };
    } else {
      if (!shown) throw new Error(MARK_CHANGED);
      if (edit.type === "recolor" && edit.color === shown.color) return;
      type = edit.type === "recolor" ? "change" : "delete";
      value = { kind: shown.kind, color: edit.type === "recolor" ? edit.color : shown.color, anchor: shown.anchor };
    }
    // The latest queued command for this mark, or the confirmed revision: the same rule as ink commands.
    const follows = this.commands.findLast(({ annotationId }) => annotationId === edit.id);
    const baseRev = type === "create" || follows ? null : (this.confirmed.get(edit.id)?.rev ?? null);
    if (type !== "create" && !follows && baseRev === null) throw new Error(MARK_CHANGED);
    const id = newUuid(this.now());
    const pageId = this.pageId;
    const createdAt = this.now();
    const after = follows?.sequence ?? null;
    const [sequence] = await this.access.journal({ incarnation: this.readIncarnation, fileId: this.file.id, sha256: this.file.sha256 }, function* (tx) {
      const written = yield* tx.run(
        { table: "file_ink_commands", key: id },
        'INSERT INTO file_ink_commands(id, page_id, annotation_id, type, value, base_rev, "after", created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
        [id, pageId, edit.id, type, JSON.stringify(value), baseRev, after, createdAt],
      );
      return [Number(written.lastInsertRowId)];
    });
    if (this.access.retired) return;
    this.commands.push({ sequence: sequence!, id, annotationId: edit.id, type, value, baseRev, after });
    this.publish();
  }

  /** The number of refused commands, again: some were discarded from Changes not sent. */
  private recount() {
    return this.serial(async () => {
      const pageId = this.pageId;
      const counted = await this.access.read(function* (tx) {
        const [row] = yield* tx.all<{ n: number }>(`SELECT count(*) AS n FROM file_ink_commands WHERE page_id = ? AND ${visibleInk("file_ink_commands.page_id")} AND (state = 'failed' OR NOT (${activeFileInk}))`, [pageId]);
        return row?.n ?? 0;
      });
      if (counted === undefined || counted === null || counted === this.failed) return;
      this.failed = counted;
      this.publish();
    });
  }

  /** Run `work` after the queue changes before it, and before the ones after it (`ledger`). */
  private serial<T>(work: () => Promise<T>): Promise<T> {
    const next = this.ledger.then(work);
    this.ledger = next.catch(() => undefined);
    return next;
  }

  private async journal(gesture: readonly InkEdit[], recovery?: InkAdmission) {
    await this.load();
    await this.serial(() => this.journalNow(gesture, recovery));
  }

  private async journalNow(gesture: readonly InkEdit[], recovery?: InkAdmission) {
    let edits = gesture;
    this.access.check();
    if (!this.file || !this.readIncarnation) throw new Error("Open the file before editing.");
    // Check the whole gesture against the latest journal-visible drawing, including earlier queued edits
    // from either pane. An erase of whole strokes on an annotation whose other strokes were erased meanwhile is
    // applied to the latest drawing (`rebaseErase`), so both erases hold. Anything else stale is refused, even an
    // identical second erase, so only one pane can undo it.
    if (edits.some(({ replace, restore }) => replace !== undefined || restore !== undefined)) {
      const known = new Map(this.snapshot.items.map((item) => [item.id, item]));
      edits = edits.map((edit) => {
        const { replace, base, restore } = edit;
        if (restore !== undefined && known.has(restore)) throw new Error(INK_CHANGED);
        if (replace === undefined) return edit;
        const current = known.get(replace);
        if (current && base && matchesBase(current, base)) return edit;
        const rebased = current && rebaseErase(edit, current);
        if (!rebased) throw new Error(INK_CHANGED);
        return rebased;
      });
    }
    // What each command follows: the latest queued command for its annotation, from the journal (a sequence) or
    // earlier in this gesture (an index). The drawing the gesture saw is that command's result. Without one, it saw
    // the confirmed annotation, whose revision becomes the command's base.
    const latest = new Map<string, { sequence: number } | { index: number }>();
    for (const command of this.commands) latest.set(command.annotationId, { sequence: command.sequence });
    const next: (Omit<Command, "sequence" | "after"> & { follows?: { sequence: number } | { index: number } })[] = [];
    const add = (annotationId: string, type: Command["type"], value: InkValue | null, restore?: string) => {
      // A create restoring a deleted annotation under a new ID waits for the queued delete it undoes, if any.
      const follows = type === "create" ? (restore === undefined ? undefined : latest.get(restore)) : latest.get(annotationId);
      let baseRev: number | null = null;
      if (type !== "create" && !follows) {
        baseRev = this.confirmed.get(annotationId)?.rev ?? null;
        if (baseRev === null) throw new Error(INK_CHANGED);
      }
      latest.set(annotationId, { index: next.length });
      next.push({ id: newUuid(this.now()), annotationId, type, value, baseRev, follows });
    };
    for (const edit of edits) {
      const items = edit.items.filter((item): item is FileInkItem => "anchor" in item);
      const kept = edit.replace === undefined ? undefined : items.find((item) => item.id === edit.replace);
      if (edit.replace !== undefined && !kept) add(edit.replace, "delete", null);
      for (const item of items) {
        const value: InkValue = { kind: "ink", color: item.color, anchor: item.anchor };
        add(item.id, item.id === edit.replace ? "change" : "create", value, edit.restore);
      }
    }
    if (!next.length) return;
    const pageId = this.pageId;
    const createdAt = this.now();
    const target = recovery?.target;
    const [first] = next;
    const eligible = recovery?.pageId === pageId && target?.kind === "file" && target.incarnation === this.readIncarnation &&
      target.fileId === this.file.id && target.sha256 === this.file.sha256 && next.length === 1 && first?.type === "create" &&
      first.annotationId === recovery.itemId && first.value?.kind === "ink" && first.value.anchor.strokes.length === 1 &&
      first.baseRev === null && !first.follows && !this.confirmed.has(first.annotationId) &&
      !this.commands.some(({ annotationId }) => annotationId === first.annotationId);
    const { replica } = this;
    const sequences = await this.access.journal({ incarnation: this.readIncarnation, fileId: this.file.id, sha256: this.file.sha256 }, function* (tx) {
      const result: number[] = [];
      for (const command of next) {
        const { follows } = command;
        const after = !follows ? null : "sequence" in follows ? follows.sequence : result[follows.index]!;
        const written = yield* tx.run(
          { table: "file_ink_commands", key: command.id },
          'INSERT INTO file_ink_commands(id, page_id, annotation_id, type, value, base_rev, "after", created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
          [command.id, pageId, command.annotationId, command.type, command.value ? JSON.stringify(command.value) : null, command.baseRev, after, createdAt],
        );
        if (eligible && recovery) yield* bindNewInk(tx, replica, recovery, command.id);
        result.push(Number(written.lastInsertRowId));
      }
      return result;
    });
    if (this.access.retired) return;
    this.commands.push(
      ...next.map(({ follows, ...command }, index) => ({
        ...command,
        sequence: sequences[index]!,
        after: !follows ? null : "sequence" in follows ? follows.sequence : sequences[follows.index]!,
      })),
    );
    this.publish();
  }

  /** Mounted clean reads share one pass. They never schedule another pass or send edits. */
  refresh(guard: InkReadGuard): Promise<void> {
    if (this.running) return this.running;
    return this.refreshing.run(guard, () => this.pull(guard));
  }

  sync(): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      try {
        // A gesture may have been journalled during a clean read, even if its pane has since closed.
        if (this.refreshing.pending) await this.refreshing.pending.catch(() => undefined);
        do {
          this.again = false;
          await this.load();
          if (!this.access.available || !(await this.access.confirmed())) return;
          await this.pull();
          this.access.check();
          await this.send();
        } while (this.again && this.commands.length);
      } finally {
        this.running = undefined;
      }
    })();
    return this.running;
  }

  async pull(guard?: InkReadGuard): Promise<void> {
    await this.load();
    if (this.file?.id === this.pageId && (await this.replica.readSnapshot((tx) => localPdf(tx, this.replica, this.pageId)))) return;
    this.access.checkRequest();
    guard?.current();
    const incarnation = await this.transport.incarnation();
    if (!incarnation) return;
    this.access.check();
    if (incarnation !== this.access.generation) throw new Error("Ink generation changed.");
    // Freeze the exact base used to issue this GET, including across a reset.
    const base = { file: this.file, incarnation: this.readIncarnation, cursor: this.cursor, confirmed: new Map(this.confirmed), revision: this.loadedRevision };
    let since = base.incarnation === incarnation ? (base.cursor ?? undefined) : undefined;
    // Whether the checkpoint was refused (pruned, or from another session) and everything is read again.
    let reset = false;
    // Text marks stored without their note by an older build: read everything again, as after a pruned checkpoint. Only
    // with nothing queued for the page: a read that starts over gives queued creates new command IDs (`reissued` below),
    // which only a refused checkpoint may do, and this read can wait until the queue has drained.
    if (since !== undefined && this.notesMissing && !this.commands.length) {
      since = undefined;
      reset = true;
    }
    for (let attempt = 0; attempt < 2; attempt++) {
      const pages: Extract<AnnotationReadPage, { status: "page" }>[] = [];
      this.access.checkRequest();
      guard?.current();
      let page = await this.transport.read(this.pageId, incarnation, since ? { since } : {}, guard?.beforeSend);
      guard?.current();
      this.access.check();
      while (page.status === "page") {
        // Keep the original bound while a pane (including a detaching view) can still deliver edits.
        const original = base.file ?? pages[0]?.file;
        if (page.incarnation !== incarnation) throw new Error("Ink generation changed.");
        if (original && (original.id !== page.file.id || original.sha256 !== page.file.sha256)) return this.access.replaced();
        pages.push(page);
        if (!page.next) break;
        this.access.checkRequest();
        guard?.current();
        page = await this.transport.read(this.pageId, incarnation, { next: page.next }, guard?.beforeSend);
        guard?.current();
        this.access.check();
      }
      if (page.status === "annotation") throw new Error("Unexpected PDF annotation read.");
      if (page.status === "reset") {
        if (page.reason === "file_changed") return this.access.replaced();
        if (since === undefined) return;
        since = undefined;
        reset = true;
        continue;
      }
      guard?.current();
      await this.applyRead(incarnation, pages, base, reset, guard);
      return;
    }
  }

  private applyRead(
    incarnation: string,
    pages: Extract<AnnotationReadPage, { status: "page" }>[],
    base: { file: FileIdentity | null; incarnation: string | null; cursor: string | null; confirmed: Map<string, StoredAnnotation>; revision: number },
    reset: boolean,
    guard?: InkReadGuard,
  ) {
    return this.serial(() => this.applyReadNow(incarnation, pages, base, reset, guard));
  }

  private async applyReadNow(
    incarnation: string,
    pages: Extract<AnnotationReadPage, { status: "page" }>[],
    base: { file: FileIdentity | null; incarnation: string | null; cursor: string | null; confirmed: Map<string, StoredAnnotation>; revision: number },
    reset: boolean,
    guard?: InkReadGuard,
  ) {
    const last = pages.at(-1);
    if (!last) return;
    const full = pages[0]!.mode === "full";
    const previous = base.confirmed;
    const next = full ? new Map<string, StoredAnnotation>() : new Map(previous);
    for (const page of pages) {
      for (const annotation of page.annotations) next.set(annotation.id, annotation);
      for (const gone of page.deleted) next.delete(gone.id);
    }
    // A delta lists every annotation deleted since the checkpoint, also one created after it. One with a queued create
    // was created by this iPad: the create was applied (its reply was lost) and the annotation deleted since. Settle
    // the create now, in the same commit as the checkpoint that leaves that deletion behind, so its acknowledgement
    // cannot bring the annotation back later. What follows it is sent against revision 1 and refused as deleted.
    const deleted = new Set(full ? [] : pages.flatMap((page) => page.deleted.map(({ id }) => id)));
    const created = this.commands.filter((command) => command.type === "create" && deleted.has(command.annotationId));
    // A read that starts over in place of a delta lists live annotations only, so it cannot say whether a queued create
    // it does not list was applied with its reply lost and deleted since. Each gets a new command ID in the same commit,
    // so its next send is not answered from a receipt: the server creates an annotation it never had and answers
    // `target_deleted` for one it had, which settles the create without bringing the annotation back.
    const reissued = reset
      ? this.commands
          .filter((command) => command.type === "create" && !next.has(command.annotationId))
          .map((command) => [command, newUuid(this.now())] as const)
      : [];
    const pageId = this.pageId;
    const file = last.file;
    const replica = this.replica;
    const checkIdentity = (): undefined => {
      if (!canDisplayPdf(replica, pageId, incarnation, file.id, file.sha256)) throw new Error("PDF identity changed");
    };
    const applied = await this.access.write(function* (tx) {
      if (guard) yield* guard.commit(tx);
      checkIdentity();
      guardCommit(tx, checkIdentity);
      const { read, revisions } = yield* fileCheckpoint(tx, pageId);
      if (
        (read?.incarnation ?? null) !== base.incarnation ||
        read?.file_id !== base.file?.id ||
        read?.file_sha256 !== base.file?.sha256 ||
        (read?.cursor ?? null) !== base.cursor ||
        revisions.length !== previous.size ||
        revisions.some(({ id, revision }) => previous.get(id)?.rev !== revision)
      )
        return false;
      if (base.incarnation === incarnation) {
        for (const page of pages) {
          if (
            page.annotations.some(({ id, rev }) => rev < (previous.get(id)?.rev ?? 0)) ||
            page.deleted.some(({ id, revision }) => revision <= (previous.get(id)?.rev ?? 0))
          )
            throw new Error("PDF annotation revision regressed");
        }
      }
      if ((!read || read.incarnation !== incarnation) && (yield* tx.all(`SELECT 1 FROM file_ink_commands WHERE page_id = ? AND ${activeFileInk} LIMIT 1`, [pageId])).length)
        throw new Error("Missing original PDF identity");
      // Reusing an unchanged checkpoint keeps the verified PDF available
      // while mounted panes poll for annotation changes.
      if (
        !full &&
        read?.incarnation === incarnation &&
        read.cursor === last.cursor &&
        read.file_id === file.id &&
        read.file_sha256 === file.sha256 &&
        pages.every((page) => page.annotations.length === 0 && page.deleted.length === 0)
      )
        return true;
      if (full) yield* tx.run({ table: "file_ink_annotations", key: pageId }, "DELETE FROM file_ink_annotations WHERE page_id = ?", [pageId]);
      else
        for (const id of previous.keys())
          if (!next.has(id))
            yield* tx.run({ table: "file_ink_annotations", key: id }, "DELETE FROM file_ink_annotations WHERE page_id = ? AND id = ?", [pageId, id]);
      for (const annotation of next.values()) {
        if (!full && previous.get(annotation.id)?.rev === annotation.rev) continue;
        const { id, rev } = annotation;
        yield* tx.run(
          { table: "file_ink_annotations", key: id },
          "INSERT OR REPLACE INTO file_ink_annotations(page_id, id, revision, value) VALUES (?, ?, ?, ?)",
          [pageId, id, rev, JSON.stringify(storedValue(annotation))],
        );
      }
      yield* tx.run(
        { table: "file_ink_reads", key: pageId },
        "INSERT OR REPLACE INTO file_ink_reads(page_id, incarnation, cursor, file_id, file_sha256) VALUES (?, ?, ?, ?, ?)",
        [pageId, incarnation, last.cursor, file.id, file.sha256],
      );
      for (const command of created) yield* settleRows(tx, pageId, command, 1);
      for (const [command, id] of reissued)
        yield* tx.run({ table: "file_ink_commands", key: id }, "UPDATE file_ink_commands SET id = ? WHERE id = ? AND state = 'queued'", [id, command.id]);
      return true;
    });
    // The queue in memory follows the commit even when the confirmed annotations are read back below: a load reads
    // the queue only once, so a create left here would be sent again and refused as no longer queued on every sync.
    if (applied) {
      for (const command of created) this.settled(command, 1);
      for (const [command, id] of reissued) command.id = id;
    }
    if (!applied || base.revision !== this.cacheRevision) {
      // A bulk eviction may have invalidated this page during the request
      // even though its checkpoint still matched. Read back the committed winner.
      if (applied || base.revision === this.cacheRevision) this.cacheRevision++;
      await this.load();
      return;
    }
    this.confirmed = next;
    // A full read has every note the server keeps: never read everything again for a note it doesn't send.
    this.notesMissing = !full && notesMissing(this.confirmed);
    this.cursor = last.cursor;
    this.readIncarnation = incarnation;
    this.file ??= file;
    this.publish();
  }

  private async send() {
    this.access.checkRequest();
    const incarnation = await this.transport.incarnation();
    this.access.check();
    if (incarnation !== this.readIncarnation || incarnation !== this.access.generation) return;
    // Lowered when the server or a proxy in front of it refuses a request as a whole (400 or 413).
    let cap = MOBILE_ANNOTATION_BATCH_MAX;
    // Commands given a new ID in this pass (`remint`). One refused again as made in the future means the clock is still
    // ahead; one the server again will not answer for goes to recovery.
    const reminted = new Set<Command>();
    // A command waiting for another is sent in a later request, once that one is acknowledged, so keep going while
    // commands are ready. Every pass settles a command, lowers the cap or ends the sync.
    while (this.file && incarnation) {
      const file = this.file;
      // A command waits for one that is still queued: settling or failing a command updates its followers in the same
      // commit. Should that ever not hold, the waiting command goes to recovery instead of holding the queue.
      const queued = new Set(this.commands.map((command) => command.sequence));
      const orphan = this.commands.find((command) => command.after !== null && !queued.has(command.after));
      if (orphan) {
        await this.fail(orphan, "dependency_failed");
        continue;
      }
      const ready = this.commands.filter((command) => command.after === null);
      // Never sent against a recomputed base: a change or delete without one has nothing to be checked against, and one
      // the server refuses as invalid (not a positive integer) would fail the whole request.
      const unbased = ready.find((command) => command.type !== "create" && !(Number.isSafeInteger(command.baseRev) && command.baseRev! >= 1));
      if (unbased) {
        await this.fail(unbased, "no_base");
        continue;
      }
      if (!ready.length) return;
      // At most 16 commands and 4 MiB of JSON (the server's README); the server does not advertise these limits.
      const request = nextRequest(ready, { pageId: this.pageId, incarnation, file, commands: [] }, { entries: cap, bytes: MOBILE_ANNOTATION_BODY_LIMIT }, wire);
      if (request === "too_large") {
        await this.fail(ready[0]!, "too_large");
        continue;
      }
      const batch = ready.slice(0, request.length);
      this.access.checkRequest();
      let outcomes: AnnotationOutcome[];
      try {
        outcomes = await this.transport.write(this.pageId, incarnation, file, request, this.access.beforeSend(batch.map((command) => command.id), file));
      } catch (error) {
        await this.access.holdRefusedWrite(error);
        if (!(error instanceof SurfaceUnavailable && (error.reason === "too_large" || error.reason === "rejected" || error.reason === "proxy"))) throw error;
        // Refused as a whole, so nothing was applied. Split, to get under a lower limit or to find the command the
        // server refuses. Only the server's own refusal of a single command fails it; any other keeps the queue as
        // it is and ends this pass, shown as not synced and tried again on the next sync.
        if (batch.length > 1) cap = Math.floor(batch.length / 2);
        else if (error.reason === "proxy") throw error;
        else {
          await this.fail(batch[0]!, error.reason);
          cap = MOBILE_ANNOTATION_BATCH_MAX;
        }
        continue;
      }
      this.access.check();
      // The server runs every command of a batch, so record what it applied before failing what relies on a refusal.
      let settled = 0;
      const refused: [Command, string, Live | undefined][] = [];
      const unanswered: [Command, string][] = [];
      const reissue: Command[] = [];
      let ahead = false;
      for (const command of batch) {
        const outcome = outcomes.find((entry) => entry.id === command.id);
        if (!outcome) continue;
        settled++;
        if (outcome.outcome === "applied") await this.acknowledge(command, outcome.revision, outcome.deleted);
        else if (outcome.outcome === "stale_base") {
          // A create meets an annotation only when this iPad created it before under another ID (a reply delivered
          // after the create was given a new one): it is read, as for a command the server will not answer for.
          if (command.type === "create") unanswered.push([command, "stale_base"]);
          else refused.push([command, "stale_base", outcome.current]);
        } else if (outcome.reason === "no_permission") {
          await this.fail(command, outcome.reason);
          return;
        } else if (UNANSWERED.has(outcome.reason)) unanswered.push([command, outcome.reason]);
        else if (outcome.reason === "clock_skew") {
          // No receipt is stored for a command refused as made in the future, so it was not applied: it is sent again
          // under a new ID (the server's README), and what waits for it keeps waiting.
          if (reminted.has(command)) ahead = true;
          reissue.push(command);
        } else if (outcome.reason === "target_deleted" && command.type !== "change") {
          // The annotation was deleted before the command arrived. A create was applied before, its reply lost, and
          // the annotation deleted since. A delete did what the person asked; it was not the delete that removed the
          // annotation, so an undo restoring the drawing would bring back what someone else deleted.
          await this.settleDeleted(command, outcome.current?.rev ?? 1, command.type === "delete");
        } else {
          const gone = outcome.reason === "target_deleted" ? (outcome.current ?? { id: command.annotationId, rev: 0 }) : undefined;
          refused.push([command, outcome.reason, gone && { id: command.annotationId, rev: gone.rev, deleted: true }]);
        }
      }
      // Read the annotation for each command the server would not answer for. An older build may have sent it and the
      // edits of the same annotation queued after it, all applied with the reply lost. If the annotation is what the
      // last of those would have made it, they were applied (or the same edit was made otherwise): they are settled
      // and what waits for them is sent, against the revision read.
      for (const [command, reason] of unanswered) {
        if (!this.commands.includes(command)) continue;
        const current = await this.readOne(command.annotationId, incarnation, file);
        const live: Live = current ?? { id: command.annotationId, rev: 0, deleted: true };
        const chain = [command];
        for (let follower = this.follower(command); follower; follower = this.follower(follower)) chain.push(follower);
        let last = -1;
        chain.forEach((entry, index) => {
          if (applied(entry, current)) last = index;
        });
        if (last < 0) {
          // Not applied, and nothing changed since: a create of an annotation the server does not have (never created,
          // or created and deleted since), or an edit of an annotation still at its base. It is sent again under a new
          // ID, once per pass. Anything else goes to recovery with what waits for it, as for any refusal.
          const untouched = command.type === "create" ? !current : current?.rev === command.baseRev;
          if (untouched && !reminted.has(command)) reissue.push(command);
          else refused.push([command, reason, live]);
          continue;
        }
        // The revision each command left when applied in turn from the first one's base, or the server's revision once
        // the annotation is what the command made it (for a create, only while its drawing is unchanged).
        const base = command.type === "create" ? 0 : command.baseRev!;
        const revision = (entry: Command, index: number) =>
          current && (entry.type !== "create" || sameDrawing(entry, current)) ? current.rev : base + index + 1;
        const end = chain[last]!;
        const undone = end.type === "delete" && this.commands.some(({ after }) => after === end.sequence);
        for (const [index, entry] of chain.slice(0, undone ? last : last + 1).entries()) await this.acknowledge(entry, revision(entry, index), false, live);
        // A delete settled because the annotation is gone, with an undo waiting for it: the undo is sent, unless the
        // server shows that someone else deleted the annotation (`deletedElsewhere`).
        if (undone) await this.settleDeleted(end, base + last + 1, await this.deletedElsewhere(end, base + last, incarnation, file));
      }
      for (const [command, reason, live] of refused) if (this.commands.includes(command)) await this.fail(command, reason, live);
      for (const command of reissue) if (await this.remint(command)) reminted.add(command);
      if (!settled) throw new Error("The server answered none of the PDF ink commands sent.");
      if (refused.length) await this.pull();
      // A clock still ahead ends the sync with the commands queued, shown as not synced.
      if (ahead) throw new Error(CLOCK_AHEAD);
    }
  }

  /**
   * Whether someone else deleted `command`'s annotation, which a read found deleted, rather than this delete, sent
   * against `base`. The server keeps a deleted annotation's last revision for a while: a delete applied at `base` left
   * `base + 1`, so another revision means someone else deleted it. A delete under a new ID, refused as
   * `target_deleted`, reports that revision (it can delete nothing: the annotation is gone). With no revision kept there
   * is no evidence either way, and the person's own undo is not discarded.
   *
   * Only that answer decides. Any other ends the sync with the delete and its undo still queued, and the next sync
   * reads the annotation again: a clock that is ahead (`clock_skew`), the annotation there again (`stale_base`, or
   * applied should the read have been wrong), any other refusal, or no answer (throttled, offline, a refused request).
   */
  private async deletedElsewhere(command: Command, base: number, incarnation: string, file: FileIdentity) {
    const probe = { id: newUuid(this.now()), annotationId: command.annotationId, type: "delete" as const, baseRev: base };
    this.access.checkRequest();
    const [outcome] = await this.transport.write(this.pageId, incarnation, file, [probe], this.access.beforeSend([command.id], file));
    this.access.check();
    if (outcome?.outcome === "refused" && outcome.reason === "target_deleted") return outcome.current !== undefined && outcome.current.rev !== base + 1;
    throw new Error(outcome?.outcome === "refused" && outcome.reason === "clock_skew" ? CLOCK_AHEAD : INK_RECHECK);
  }

  /** The annotation as the server holds it now (targeted read), or null when it is missing or deleted. */
  private async readOne(annotationId: string, incarnation: string, file: FileIdentity) {
    this.access.checkRequest();
    const read = await this.transport.read(this.pageId, incarnation, { annotationId });
    this.access.check();
    if (read.status !== "annotation" || read.incarnation !== incarnation || read.file.id !== file.id || read.file.sha256 !== file.sha256)
      throw new Error("The PDF changed while its ink was being sent.");
    return read.annotation;
  }

  /** Give a queued command that was not applied a new ID minted now, so it is sent again as a new command. */
  private remint(command: Command) {
    return this.serial(async () => {
      if (!this.commands.includes(command)) return false;
      const id = newUuid(this.now());
      await this.access.write(
        function* (tx) {
          yield* tx.run({ table: "file_ink_commands", key: id }, "UPDATE file_ink_commands SET id = ? WHERE id = ?", [id, command.id]);
        },
        [command.id],
      );
      command.id = id;
      return true;
    });
  }

  /** The queued change or delete of the same annotation that waits for `command`. */
  private follower(command: Command) {
    return this.commands.find((entry) => entry.after === command.sequence && entry.annotationId === command.annotationId && entry.type !== "create");
  }

  /** `command` was applied at `revision`: it leaves the queue, and what waits for it may be sent. */
  private settled(command: Command, revision: number) {
    this.commands = this.commands.filter((entry) => entry !== command);
    for (const entry of this.commands) {
      if (entry.after !== command.sequence) continue;
      entry.after = null;
      if (entry.type !== "create" && entry.annotationId === command.annotationId) entry.baseRev = revision;
    }
  }

  /**
   * `command` was applied at `revision`, which what waits for it is sent against. The confirmed copy takes the
   * command's value at that revision, or `live` when the server's current annotation is known, whichever is newer.
   */
  private acknowledge(command: Command, revision: number, deleted: boolean, live?: Live) {
    return this.serial(() => this.acknowledgeNow(command, revision, deleted, live));
  }

  /**
   * `command` found its annotation deleted. A create was applied before and is settled with the annotation gone, and
   * what waits for it is sent against `rev`. A delete is done. When someone else deleted the annotation (`theirs`),
   * what waits for the delete (an undo restoring the drawing under a new ID) goes to recovery first, in the same step,
   * so no undo journalled in between is released either.
   */
  private settleDeleted(command: Command, rev: number, theirs: boolean) {
    return this.serial(async () => {
      if (theirs)
        for (const entry of this.commands.filter(({ after }) => after === command.sequence))
          if (this.commands.includes(entry)) await this.failNow(entry, "target_deleted");
      await this.acknowledgeNow(command, rev, true, { id: command.annotationId, rev, deleted: true });
    });
  }

  private async acknowledgeNow(command: Command, revision: number, deleted: boolean, live?: Live) {
    const pageId = this.pageId;
    // The confirmed annotation never moves backwards. A reply replayed from a receipt names the revision first
    // applied, and the pull before it may already hold a later edit or the deletion of the annotation.
    const known = this.confirmed.get(command.annotationId);
    let annotation: StoredAnnotation | null | undefined;
    if (live) {
      const learned = newer(known, live);
      annotation = !learned ? undefined : "deleted" in learned ? null : (storedValue(learned) as StoredAnnotation);
    } else if (known && known.rev >= revision) annotation = undefined;
    else if (deleted) annotation = known ? null : undefined;
    else if (!known && command.type !== "create") annotation = undefined;
    else {
      const value = command.value!;
      annotation =
        value.kind === "ink"
          ? { id: command.annotationId, kind: "ink", color: value.color, anchor: value.anchor, rev: revision, page: value.anchor.pages[0]!.page }
          : {
              id: command.annotationId,
              kind: value.kind,
              color: value.color,
              anchor: value.anchor,
              rev: revision,
              page: anchorFirstPage(value.anchor),
              // A change sends the colour and anchor only: the note stays as it was.
              comment: command.type === "create" ? null : (known?.comment ?? null),
            };
    }
    await this.access.write(
      function* (tx) {
        if (annotation)
          yield* tx.run(
            { table: "file_ink_annotations", key: annotation.id },
            "INSERT OR REPLACE INTO file_ink_annotations(page_id, id, revision, value) VALUES (?, ?, ?, ?)",
            [pageId, annotation.id, annotation.rev, JSON.stringify(annotation)],
          );
        else if (annotation === null)
          yield* tx.run({ table: "file_ink_annotations", key: command.annotationId }, "DELETE FROM file_ink_annotations WHERE page_id = ? AND id = ?", [
            pageId,
            command.annotationId,
          ]);
        yield* settleRows(tx, pageId, command, revision);
      },
      [command.id],
    );
    // Supersede any pending cache read that could predate this acknowledgement.
    if (this.loadedRevision !== this.cacheRevision) this.invalidate();
    if (annotation) this.confirmed.set(annotation.id, annotation);
    else if (annotation === null) this.confirmed.delete(command.annotationId);
    this.settled(command, revision);
    this.publish();
  }

  /**
   * Move `command` to recovery with every queued command that waits for it, directly or in turn: a later edit of the
   * same annotation was made on top of it, and a restore under a new ID undoes it. `live`, from the refusal, is the
   * annotation as it is now; the confirmed copy takes it if newer, since a pull from the checkpoint may not repeat it.
   */
  private fail(command: Command, reason: string, live?: Live) {
    return this.serial(() => this.failNow(command, reason, live));
  }

  private async failNow(command: Command, reason: string, live?: Live) {
    const failed = new Set([command.sequence]);
    const all = [command];
    for (const entry of this.commands)
      if (entry.after !== null && failed.has(entry.after)) {
        failed.add(entry.sequence);
        all.push(entry);
      }
    const learned = newer(live && this.confirmed.get(live.id), live);
    const pageId = this.pageId;
    const record = function* (tx: WriteTransaction) {
        for (const entry of all)
          yield* tx.run({ table: "file_ink_commands", key: entry.id }, "UPDATE file_ink_commands SET state = 'failed', error = ? WHERE id = ?", [
            entry === command ? reason : "dependency_failed",
            entry.id,
          ]);
        if (!learned) return;
        if ("deleted" in learned)
          yield* tx.run({ table: "file_ink_annotations", key: learned.id }, "DELETE FROM file_ink_annotations WHERE page_id = ? AND id = ?", [
            pageId,
            learned.id,
          ]);
        else
          yield* tx.run(
            { table: "file_ink_annotations", key: learned.id },
            "INSERT OR REPLACE INTO file_ink_annotations(page_id, id, revision, value) VALUES (?, ?, ?, ?)",
            [pageId, learned.id, learned.rev, JSON.stringify(storedValue(learned))],
          );
    };
    if (reason === "no_permission") {
      await this.access.hold(record);
      return;
    }
    await this.access.write(record, all.map(({ id }) => id));
    if (learned) {
      if (this.loadedRevision !== this.cacheRevision) this.invalidate();
      if ("deleted" in learned) this.confirmed.delete(learned.id);
      else this.confirmed.set(learned.id, learned);
    }
    this.commands = this.commands.filter((entry) => !failed.has(entry.sequence));
    this.failed += all.length;
    this.publish();
  }
}
