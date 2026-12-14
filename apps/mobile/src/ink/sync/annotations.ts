import type { Replica } from "../../storage";
import type { AnnotationColor, InkAnchor } from "../../reuse/content";
import type { FileInkItem, InkEdit } from "../store";
import { canWriteInk } from "./surface";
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
  read(pageId: string, incarnation: string, query: { since?: string; next?: string }): Promise<AnnotationReadPage>;
  write(
    pageId: string,
    incarnation: string,
    file: FileIdentity,
    commands: { id: string; annotationId: string; type: Command["type"]; baseRev?: number; value?: InkValue }[],
  ): Promise<AnnotationOutcome[]>;
}

export type FileInkSnapshot = { file: FileIdentity | null; items: readonly FileInkItem[]; pending: number; failed: number };

type AnnotationRow = { id: string; revision: number; value: string };
type CommandRow = { sequence: number; id: string; annotation_id: string; type: Command["type"]; value: string | null };

export class FileInkSync {
  private confirmed = new Map<string, StoredAnnotation>();
  private commands: Command[] = [];
  private failed = 0;
  private file: FileIdentity | null = null;
  private cursor: string | null = null;
  private readIncarnation: string | null = null;
  private listeners = new Set<() => void>();
  private snapshot: FileInkSnapshot = { file: null, items: [], pending: 0, failed: 0 };
  private loading?: Promise<void>;
  private running?: Promise<void>;
  private again = false;
  /** Gestures are journalled one at a time, each against the view that includes the previous one. */
  private commits: Promise<unknown> = Promise.resolve();

  constructor(
    private readonly replica: Replica,
    readonly pageId: string,
    private readonly transport: AnnotationTransport,
    private readonly now: () => number = Date.now,
  ) {}

  subscribe = (listener: () => void) => {
    this.listeners.add(listener);
    return () => void this.listeners.delete(listener);
  };

  getSnapshot = () => this.snapshot;

  load() {
    this.loading ??= this.readLocal().catch((error: unknown) => {
      this.loading = undefined;
      throw error;
    });
    return this.loading;
  }

  private async readLocal() {
    const pageId = this.pageId;
    const state = await this.replica.readSnapshot(function* (tx) {
      const annotations = yield* tx.all<AnnotationRow>("SELECT id, revision, value FROM file_ink_annotations WHERE page_id = ?", [pageId]);
      const [read] = yield* tx.all<{ incarnation: string; cursor: string | null; file_id: string; file_sha256: string }>(
        "SELECT incarnation, cursor, file_id, file_sha256 FROM file_ink_reads WHERE page_id = ?",
        [pageId],
      );
      const commands = yield* tx.all<CommandRow>(
        "SELECT sequence, id, annotation_id, type, value FROM file_ink_commands WHERE page_id = ? AND state = 'queued' ORDER BY sequence",
        [pageId],
      );
      const [failed] = yield* tx.all<{ n: number }>("SELECT count(*) AS n FROM file_ink_commands WHERE page_id = ? AND state = 'failed'", [pageId]);
      return { annotations, read, commands, failed: failed?.n ?? 0 };
    });
    this.confirmed = new Map(state.annotations.map((row) => [row.id, { ...(JSON.parse(row.value) as StoredAnnotation), rev: row.revision }]));
    if (state.read) {
      this.file = { id: state.read.file_id, sha256: state.read.file_sha256 };
      this.cursor = state.read.cursor;
      this.readIncarnation = state.read.incarnation;
    }
    this.commands = state.commands.map((row) => ({
      sequence: row.sequence,
      id: row.id,
      annotationId: row.annotation_id,
      type: row.type,
      value: row.value ? (JSON.parse(row.value) as InkValue) : null,
    }));
    this.failed = state.failed;
    this.publish();
  }

  /** Ink annotations with queued commands applied, in creation order. */
  view(): FileInkItem[] {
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
    this.snapshot = { file: this.file, items: this.view(), pending: this.commands.length, failed: this.failed };
    for (const listener of this.listeners) listener();
  }

  /** Journal one native gesture. Resolves once its commands are durable on this iPad. */
  commit(edits: readonly InkEdit[]): Promise<void> {
    const next = this.commits.then(() => this.journal(edits));
    this.commits = next.catch(() => undefined);
    return next;
  }

  private async journal(edits: readonly InkEdit[]) {
    await this.load();
    const known = new Set(this.view().map((item) => item.id));
    const next: Omit<Command, "sequence">[] = [];
    for (const edit of edits) {
      const items = edit.items.filter((item): item is FileInkItem => "anchor" in item);
      if (edit.replace !== undefined && !known.has(edit.replace)) throw new Error("Ink changed while erasing. Retry on the latest drawing.");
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
    const sequences = await this.replica.write(function* (tx) {
      if (!(yield* canWriteInk(tx))) throw new Error("This account is locked. Sign in again to keep drawing.");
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
    this.commands.push(...next.map((command, index) => ({ ...command, sequence: sequences[index]! })));
    this.publish();
  }

  sync(): Promise<void> {
    if (this.running) {
      this.again = true;
      return this.running;
    }
    this.running = (async () => {
      try {
        do {
          this.again = false;
          await this.load();
          await this.pull();
          await this.send();
        } while (this.again);
      } finally {
        this.running = undefined;
      }
    })();
    return this.running;
  }

  async pull(): Promise<void> {
    const incarnation = await this.transport.incarnation();
    if (!incarnation) return;
    let since = this.readIncarnation === incarnation ? (this.cursor ?? undefined) : undefined;
    for (let attempt = 0; attempt < 2; attempt++) {
      const pages: Extract<AnnotationReadPage, { status: "page" }>[] = [];
      let page = await this.transport.read(this.pageId, incarnation, since ? { since } : {});
      let reset = false;
      while (page.status === "page") {
        pages.push(page);
        if (!page.next) break;
        page = await this.transport.read(this.pageId, incarnation, { next: page.next });
      }
      if (page.status === "reset") reset = true;
      if (reset) {
        if (since === undefined) return;
        since = undefined;
        continue;
      }
      await this.applyRead(incarnation, pages);
      return;
    }
  }

  private async applyRead(incarnation: string, pages: Extract<AnnotationReadPage, { status: "page" }>[]) {
    const last = pages.at(-1);
    if (!last) return;
    const full = pages[0]!.mode === "full";
    const next = full ? new Map<string, StoredAnnotation>() : new Map(this.confirmed);
    for (const page of pages) {
      for (const annotation of page.annotations) next.set(annotation.id, annotation);
      for (const gone of page.deleted) next.delete(gone.id);
    }
    const pageId = this.pageId;
    const previous = this.confirmed;
    const file = last.file;
    await this.replica.write(function* (tx) {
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
    });
    this.confirmed = next;
    this.cursor = last.cursor;
    this.readIncarnation = incarnation;
    this.file = file;
    this.publish();
  }

  private baseRev(annotationId: string, before: readonly Command[]) {
    let rev = this.confirmed.get(annotationId)?.rev ?? 0;
    for (const command of before) if (command.annotationId === annotationId) rev += 1;
    return rev;
  }

  private async send() {
    const incarnation = await this.transport.incarnation();
    for (let pass = 0; pass < 24 && this.commands.length && this.file && incarnation; pass++) {
      const batch = this.commands.slice(0, 16);
      const wire = batch.map((command, index) => {
        const baseRev = this.baseRev(command.annotationId, batch.slice(0, index));
        if (command.type === "create") return { id: command.id, annotationId: command.annotationId, type: command.type, value: command.value! };
        if (command.type === "change") return { id: command.id, annotationId: command.annotationId, type: command.type, baseRev, value: command.value! };
        return { id: command.id, annotationId: command.annotationId, type: command.type, baseRev };
      });
      const outcomes = await this.transport.write(this.pageId, incarnation, this.file, wire);
      let stale = false;
      for (const command of batch) {
        const outcome = outcomes.find((entry) => entry.id === command.id);
        if (!outcome) continue;
        if (outcome.outcome === "applied") await this.acknowledge(command, outcome.revision, outcome.deleted);
        else {
          await this.fail(command, outcome.outcome === "refused" ? outcome.reason : "stale_base");
          stale = true;
        }
      }
      if (stale) await this.pull();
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
    await this.replica.write(function* (tx) {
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
    });
    if (annotation) this.confirmed.set(annotation.id, annotation);
    else this.confirmed.delete(command.annotationId);
    this.commands = this.commands.filter((entry) => entry !== command);
    this.publish();
  }

  private async fail(command: Command, reason: string) {
    await this.replica.write(function* (tx) {
      yield* tx.run({ table: "file_ink_commands", key: command.id }, "UPDATE file_ink_commands SET state = 'failed', error = ? WHERE id = ?", [
        reason,
        command.id,
      ]);
    });
    this.commands = this.commands.filter((entry) => entry !== command);
    this.failed += 1;
    this.publish();
  }
}
