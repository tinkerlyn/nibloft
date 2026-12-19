import type { InkReadGuard } from "../../downloads/queue";
import type { Replica } from "../../storage";
import { guardCommit } from "../../storage/transaction";
import { canDisplayPdf, fileCheckpoint, fileRead, forgetPdf, pdfCanvases } from "./fileCheckpoint";
import type { AnnotationColor, InkAnchor } from "../../reuse/content";
import { MOBILE_ANNOTATION_BATCH_MAX, MOBILE_ANNOTATION_BODY_LIMIT } from "../../reuse/contracts";
import type { FileInkItem, InkEdit } from "../store";
import { InkAccess, localPdf } from "./access";
import { activeFileInk } from "./cache";
import { InkRefresh } from "./refresh";
import { canonicalJson, nextRequest } from "./requests";
import { SurfaceUnavailable } from "./surface";
import { newUuid } from "./uuid";

/**
 * File (PDF) ink for one page through the mobile annotation API (apps/server/src/mobile/annotations). Each gesture
 * becomes one or more commands written to `file_ink_commands` in one transaction before any network use. Only ink
 * annotations are shown and edited here; the reader's other kinds are kept as they are.
 */

export type StoredAnnotation = { id: string; kind: string; color: AnnotationColor; anchor: unknown; rev: number; page: number };
export type FileIdentity = { id: string; sha256: string };
type Command = { sequence: number; id: string; annotationId: string; type: "create" | "change" | "delete"; value: InkValue | null };
type InkValue = { kind: "ink"; color: AnnotationColor; anchor: InkAnchor };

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
  | { status: "reset"; incarnation: string; reason: string };

export type AnnotationOutcome =
  | { id: string; outcome: "applied"; annotationId: string; revision: number; deleted: boolean }
  | { id: string; outcome: "stale_base"; annotationId: string; rev: number; current?: StoredAnnotation }
  | { id: string; outcome: "refused"; reason: string };

export interface AnnotationTransport {
  incarnation(): Promise<string | undefined>;
  read(pageId: string, incarnation: string, query: { since?: string; next?: string }, beforeSend?: InkReadGuard["beforeSend"]): Promise<AnnotationReadPage>;
  write(
    pageId: string,
    incarnation: string,
    file: FileIdentity,
    commands: { id: string; annotationId: string; type: Command["type"]; baseRev?: number; value?: InkValue }[],
    beforeSend: ReturnType<InkAccess["beforeSend"]>,
  ): Promise<AnnotationOutcome[]>;
}

export type FileInkSnapshot = { file: FileIdentity | null; items: readonly FileInkItem[]; pending: number; failed: number };

type AnnotationRow = { id: string; revision: number; value: string };
type CommandRow = { sequence: number; id: string; annotation_id: string; type: Command["type"]; value: string | null };

const INK_CHANGED = "Ink changed while erasing. Retry on the latest drawing.";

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

type Drawing = { color: unknown; anchor: unknown };

/** An annotation's colour and anchor, compared whatever order their keys are in. */
function drawing({ color, anchor }: Drawing) {
  return canonicalJson({ color, anchor });
}

function apply(drawings: Map<string, Drawing>, command: Command) {
  if (command.type === "delete") drawings.delete(command.annotationId);
  else drawings.set(command.annotationId, command.value!);
}

/** Whether `command` creates an annotation with a drawing in `removed`. */
function restores(command: Command, removed: ReadonlySet<string>) {
  return command.type === "create" && removed.size > 0 && removed.has(drawing(command.value!));
}

export class FileInkSync {
  private confirmed = new Map<string, StoredAnnotation>();
  /**
   * The version this iPad showed of an annotation a queued command changes or deletes, kept when a pull replaces it.
   * An undo made offline copies that version, so a refused erase can still be told from its undo (`dependents`).
   */
  private seen = new Map<string, StoredAnnotation>();
  private commands: Command[] = [];
  private failed = 0;
  private file: FileIdentity | null = null;
  private cursor: string | null = null;
  private readIncarnation: string | null = null;
  private listeners = new Set<() => void>();
  private snapshot: FileInkSnapshot = { file: null, items: [], pending: 0, failed: 0 };
  private loading?: Promise<void>;
  private cacheRevision = 0;
  private loadedRevision = -1;
  private running?: Promise<void>;
  private readonly refreshing = new InkRefresh();
  private again = false;
  /** Gestures are journalled one at a time, each against the view that includes the previous one. */
  private commits: Promise<unknown> = Promise.resolve();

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
      const commands = yield* tx.all<CommandRow>(
        `SELECT sequence, id, annotation_id, type, value FROM file_ink_commands WHERE page_id = ? AND state = 'queued' AND ${activeFileInk} ORDER BY sequence`,
        [pageId],
      );
      const [failed] = yield* tx.all<{ n: number }>(`SELECT count(*) AS n FROM file_ink_commands WHERE page_id = ? AND (state = 'failed' OR NOT (${activeFileInk}))`, [pageId]);
      return { annotations, read, commands, failed: failed?.n ?? 0 };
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
    this.file = read ? { id: read.file_id, sha256: read.file_sha256 } : null;
    this.cursor = read?.cursor ?? null;
    this.readIncarnation = read?.incarnation ?? null;
    if (state.commands) {
      this.commands = state.commands.map((row) => ({
        sequence: row.sequence,
        id: row.id,
        annotationId: row.annotation_id,
        type: row.type,
        value: row.value ? (JSON.parse(row.value) as InkValue) : null,
      }));
      this.failed = state.failed;
    }
    this.loadedRevision = revision;
    this.publish();
  }

  // readAsset verifies download ownership. Bind its result to this exact
  // account and file hash as well, including when an attachment ID is reused.
  async localPath(file: FileIdentity, read: () => Promise<string | null>) {
    if (!this.access.available || file !== this.file) return null;
    const authored = await this.replica.readSnapshot((tx) => localPdf(tx, this.pageId));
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
      else if (command.value) items.set(command.annotationId, { id: command.annotationId, color: command.value.color, anchor: command.value.anchor });
    }
    return [...items.values()];
  }

  private publish() {
    this.snapshot = this.access.retired
      ? { file: null, items: [], pending: 0, failed: 0 }
      : { file: this.file, items: this.view(), pending: this.commands.length, failed: this.failed };
    for (const listener of this.listeners) listener();
  }

  // Retirement stops delivery first. The serial tail then covers every
  // accepted gesture, including writes still waiting to enter SQLite.
  retainCanvas = () => {
    const release = pdfCanvases(this.replica).retain(this.pageId);
    return () => this.commits.then(release);
  };

  /** Journal one native gesture. Resolves once its commands are durable on this iPad. */
  commit(edits: readonly InkEdit[]): Promise<void> {
    const next = this.commits.then(() => this.journal(edits));
    this.commits = next.catch(() => undefined);
    return next;
  }

  private async journal(gesture: readonly InkEdit[]) {
    let edits = gesture;
    await this.load();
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
    const next: Omit<Command, "sequence">[] = [];
    for (const edit of edits) {
      const items = edit.items.filter((item): item is FileInkItem => "anchor" in item);
      const kept = edit.replace === undefined ? undefined : items.find((item) => item.id === edit.replace);
      if (edit.replace !== undefined && !kept) next.push({ id: newUuid(this.now()), annotationId: edit.replace, type: "delete", value: null });
      for (const item of items) {
        const value: InkValue = { kind: "ink", color: item.color, anchor: item.anchor };
        next.push({ id: newUuid(this.now()), annotationId: item.id, type: item.id === edit.replace ? "change" : "create", value });
      }
    }
    if (!next.length) return;
    const pageId = this.pageId;
    const createdAt = this.now();
    const sequences = await this.access.journal({ incarnation: this.readIncarnation, fileId: this.file.id, sha256: this.file.sha256 }, function* (tx) {
      const result: number[] = [];
      for (const command of next) {
        const written = yield* tx.run(
          { table: "file_ink_commands", key: command.id },
          "INSERT INTO file_ink_commands(id, page_id, annotation_id, type, value, created_at) VALUES (?, ?, ?, ?, ?, ?)",
          [command.id, pageId, command.annotationId, command.type, command.value ? JSON.stringify(command.value) : null, createdAt],
        );
        result.push(Number(written.lastInsertRowId));
      }
      return result;
    });
    if (this.access.retired) return;
    this.commands.push(...next.map((command, index) => ({ ...command, sequence: sequences[index]! })));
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
    if (this.file?.id === this.pageId && (await this.replica.readSnapshot((tx) => localPdf(tx, this.pageId)))) return;
    this.access.checkRequest();
    guard?.current();
    const incarnation = await this.transport.incarnation();
    if (!incarnation) return;
    this.access.check();
    if (incarnation !== this.access.generation) throw new Error("Ink generation changed.");
    // Freeze the exact base used to issue this GET, including across a reset.
    const base = { file: this.file, incarnation: this.readIncarnation, cursor: this.cursor, confirmed: new Map(this.confirmed), revision: this.loadedRevision };
    let since = base.incarnation === incarnation ? (base.cursor ?? undefined) : undefined;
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
      if (page.status === "reset") {
        if (page.reason === "file_changed") return this.access.replaced();
        if (since === undefined) return;
        since = undefined;
        continue;
      }
      guard?.current();
      await this.applyRead(incarnation, pages, base, guard);
      return;
    }
  }

  private async applyRead(
    incarnation: string,
    pages: Extract<AnnotationReadPage, { status: "page" }>[],
    base: { file: FileIdentity | null; incarnation: string | null; cursor: string | null; confirmed: Map<string, StoredAnnotation>; revision: number },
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
        const { id, kind, color, anchor, rev, page } = annotation;
        yield* tx.run(
          { table: "file_ink_annotations", key: id },
          "INSERT OR REPLACE INTO file_ink_annotations(page_id, id, revision, value) VALUES (?, ?, ?, ?)",
          [pageId, id, rev, JSON.stringify({ id, kind, color, anchor, rev, page })],
        );
      }
      yield* tx.run(
        { table: "file_ink_reads", key: pageId },
        "INSERT OR REPLACE INTO file_ink_reads(page_id, incarnation, cursor, file_id, file_sha256) VALUES (?, ?, ?, ?, ?)",
        [pageId, incarnation, last.cursor, file.id, file.sha256],
      );
      return true;
    });
    if (!applied || base.revision !== this.cacheRevision) {
      // A bulk eviction may have invalidated this page during the request
      // even though its checkpoint still matched. Read back the committed winner.
      if (applied || base.revision === this.cacheRevision) this.cacheRevision++;
      await this.load();
      return;
    }
    const targeted = new Set(this.commands.map((command) => command.annotationId));
    if (!targeted.size) this.seen.clear();
    for (const [id, shown] of this.confirmed)
      if (targeted.has(id) && next.get(id)?.rev !== shown.rev && !this.seen.has(id)) this.seen.set(id, shown);
    this.confirmed = next;
    this.cursor = last.cursor;
    this.readIncarnation = incarnation;
    this.file ??= file;
    this.publish();
  }

  private baseRev(annotationId: string, before: readonly Command[]) {
    let rev = this.confirmed.get(annotationId)?.rev ?? 0;
    for (const command of before) if (command.annotationId === annotationId) rev += 1;
    return rev;
  }

  private async send() {
    this.access.checkRequest();
    const incarnation = await this.transport.incarnation();
    this.access.check();
    if (incarnation !== this.readIncarnation || incarnation !== this.access.generation) return;
    // Lowered when the server or a proxy in front of it refuses a request as a whole (400 or 413).
    let cap = MOBILE_ANNOTATION_BATCH_MAX;
    for (let pass = 0; pass < 24 && this.commands.length && this.file && incarnation; pass++) {
      const file = this.file;
      const queue = this.commands.slice(0, this.untilUndo());
      // At most 16 commands and 4 MiB of JSON (the server's README); the server does not advertise these limits.
      const wire = nextRequest(queue, { pageId: this.pageId, incarnation, file, commands: [] }, { entries: cap, bytes: MOBILE_ANNOTATION_BODY_LIMIT }, (command, index) => {
        const baseRev = this.baseRev(command.annotationId, queue.slice(0, index));
        if (command.type === "create") return { id: command.id, annotationId: command.annotationId, type: command.type, value: command.value! };
        if (command.type === "change") return { id: command.id, annotationId: command.annotationId, type: command.type, baseRev, value: command.value! };
        return { id: command.id, annotationId: command.annotationId, type: command.type, baseRev };
      });
      if (wire === "too_large") {
        await this.fail(queue[0]!, "too_large");
        continue;
      }
      const batch = queue.slice(0, wire.length);
      this.access.checkRequest();
      let outcomes: AnnotationOutcome[];
      try {
        outcomes = await this.transport.write(this.pageId, incarnation, file, wire, this.access.beforeSend(batch.map((command) => command.id), file));
      } catch (error) {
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
      const refused: [Command, string][] = [];
      for (const command of batch) {
        const outcome = outcomes.find((entry) => entry.id === command.id);
        if (!outcome) continue;
        if (outcome.outcome === "applied") await this.acknowledge(command, outcome.revision, outcome.deleted);
        else refused.push([command, outcome.outcome === "refused" ? outcome.reason : "stale_base"]);
      }
      for (const [command, reason] of refused) if (this.commands.includes(command)) await this.fail(command, reason);
      if (refused.length) await this.pull();
    }
  }

  private async acknowledge(command: Command, revision: number, deleted: boolean) {
    const pageId = this.pageId;
    const annotation: StoredAnnotation | undefined =
      deleted || !command.value
        ? undefined
        : {
            id: command.annotationId,
            kind: "ink",
            color: command.value.color,
            anchor: command.value.anchor,
            rev: revision,
            page: command.value.anchor.pages[0]!.page,
          };
    await this.access.write(
      function* (tx) {
        if (annotation)
          yield* tx.run(
            { table: "file_ink_annotations", key: annotation.id },
            "INSERT OR REPLACE INTO file_ink_annotations(page_id, id, revision, value) VALUES (?, ?, ?, ?)",
            [pageId, annotation.id, revision, JSON.stringify(annotation)],
          );
        else
          yield* tx.run({ table: "file_ink_annotations", key: command.annotationId }, "DELETE FROM file_ink_annotations WHERE page_id = ? AND id = ?", [
            pageId,
            command.annotationId,
          ]);
        yield* tx.run({ table: "file_ink_commands", key: command.id }, "DELETE FROM file_ink_commands WHERE id = ?", [command.id]);
      },
      [command.id],
    );
    // Supersede any pending cache read that could predate this acknowledgement.
    if (this.loadedRevision !== this.cacheRevision) this.invalidate();
    if (annotation) this.confirmed.set(annotation.id, annotation);
    else this.confirmed.delete(command.annotationId);
    this.commands = this.commands.filter((entry) => entry !== command);
    this.publish();
  }

  /**
   * Move `command` to recovery, with the later queued commands that rely on it (`dependents`). Not after `id_reused`
   * or `session_mismatch`: the server holds a receipt under that command ID, so the command was most likely applied
   * (a reply was lost) and later edits built on it are sent as usual.
   */
  private async fail(command: Command, reason: string) {
    const dependents = reason === "id_reused" || reason === "session_mismatch" ? [] : this.dependents(command);
    const all = [command, ...dependents];
    await this.access.write(
      function* (tx) {
        for (const entry of all)
          yield* tx.run({ table: "file_ink_commands", key: entry.id }, "UPDATE file_ink_commands SET state = 'failed', error = ? WHERE id = ?", [
            entry === command ? reason : "dependency_failed",
            entry.id,
          ]);
      },
      all.map((entry) => entry.id),
    );
    const failed = new Set(all);
    this.commands = this.commands.filter((entry) => !failed.has(entry));
    this.failed += all.length;
    this.publish();
  }

  /**
   * Queued commands that only make sense after `failed`, which is not sent: any later command for the same annotation
   * (a change or delete of an annotation whose create failed would be refused with a base revision of 0, and a later
   * edit was made on top of the refused one), and a create that brings back the exact drawing a refused change or
   * delete removed (undoing an erase brings it back under a new ID), with what relies on those in turn.
   */
  private dependents(failed: Command): Command[] {
    const values = this.drawings();
    const annotations = new Set<string>();
    const removed = new Set<string>();
    const result: Command[] = [];
    for (const command of this.commands) {
      const dependent = command !== failed && (annotations.has(command.annotationId) || restores(command, removed));
      if (command !== failed && !dependent) {
        apply(values, command);
        continue;
      }
      if (dependent) result.push(command);
      annotations.add(command.annotationId);
      if (command.type === "create") continue;
      for (const before of [values.get(command.annotationId), this.seen.get(command.annotationId)]) if (before) removed.add(drawing(before));
    }
    return result;
  }

  /**
   * How many leading queued commands can share a request: up to a create that brings back the exact drawing an earlier
   * command of the request changes or deletes (an undo of an erase). The server runs every command of a batch, so the
   * undo would be applied even when the erase it takes back is refused, and the drawing would be there twice.
   */
  private untilUndo() {
    const values = this.drawings();
    const removed = new Set<string>();
    const commands = this.commands.slice(0, MOBILE_ANNOTATION_BATCH_MAX);
    for (const [index, command] of commands.entries()) {
      if (restores(command, removed)) return index;
      if (command.type !== "create")
        for (const before of [values.get(command.annotationId), this.seen.get(command.annotationId)]) if (before) removed.add(drawing(before));
      apply(values, command);
    }
    return commands.length;
  }

  /** Each confirmed annotation's drawing, for comparing with queued ones. */
  private drawings() {
    return new Map<string, Drawing>(this.confirmed);
  }
}
