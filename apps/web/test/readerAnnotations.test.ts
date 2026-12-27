import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import {
  ANNOTATION_ID,
  anchorSchemaFor,
  annotationInput,
  annotationPatchInput,
  t,
  type AnnotationAnchor,
  type AnnotationKind,
  type FileAnnotation,
} from "@nibloft/shared";

let qc: QueryClient;
const toasts: string[] = [];
vi.mock("../src/components/Toasts", () => ({ toast: (input: { text: string }) => void toasts.push(input.text) }));

import { annotationStore, type AnnotationSet } from "../src/reader/annotations";
import { readerKeys } from "../src/lib/reader";
import { endPolicySession, refreshClientPolicy, startPolicySession } from "../src/lib/client-policy";
import { authorizationNetwork, checkAuthorization, resourceGeneration } from "../src/lib/offline-authorization";
import type { AnnotationDestination } from "../src/reader/annotation-journal";
import { askAboutPdfInk, listPdfInkDrafts, recoverPdfInk } from "../src/reader/annotation-recovery";
import { verifyAnnotationAccess } from "../src/reader/annotation-access";

interface Call {
  method: string;
  /** The annotation, or null for the list. */
  id: string | null;
  body: Record<string, unknown> | null;
  baseRev: number | null;
}
/** An answer to give instead; "network": not sent; "lost": done by the server, but the answer never comes back. */
type Refusal = Response | "network" | "lost" | null;
type Row = FileAnnotation & { seq: number };

/**
 * A small server that follows apps/server/src/annotations.ts: revs and a change counter, tombstones, identical writes
 * answered with the row as it is, `baseRev` checks, `?since=`, and the file's SHA stamped on what a PUT writes.
 */
class FakeServer {
  rows = new Map<string, Row>();
  seq = 0;
  calls: Call[] = [];
  /** The SHA of the file as it is now (a new version of the file changes it). */
  fileSha = "sha-1";
  /** Asked before each request: an answer to give instead, or null to serve it. */
  refuse: (call: Call) => Refusal = () => null;

  constructor(private attachmentId: string) {}

  json(body: unknown, status = 200) {
    return Response.json(body, { status });
  }
  error(status: number, error: string, message: string) {
    return this.json({ error, message }, status);
  }
  conflict(row: Row) {
    return this.json({ error: "annotation_conflict", message: t("error.annotationConflict"), annotation: row }, 409);
  }

  /** Writes a new state: the next rev and seq, made by `by`. */
  save(id: string, row: Row | undefined, fields: Partial<FileAnnotation>, by = "ann"): Row {
    const next = {
      ...(row ?? { id, attachmentId: this.attachmentId, createdBy: by, createdByName: by === "ann" ? "Ann" : "Bob", rev: 0, deletedAt: null }),
      ...fields,
      updatedBy: by,
      rev: (row?.rev ?? 0) + 1,
      seq: ++this.seq,
    } as Row;
    this.rows.set(id, next);
    return next;
  }
  /** Someone else (or the same person elsewhere) changes it. */
  theirs(id: string, fields: Partial<FileAnnotation>, by = "bob") {
    return this.save(id, this.rows.get(id), fields, by);
  }

  apply(call: Call, url: URL): Response {
    if (call.id === null) {
      const since = url.searchParams.get("since");
      const changed = [...this.rows.values()].filter((r) => since === null || r.seq > Number(since));
      return this.json({
        annotations: changed.filter((r) => !r.deletedAt),
        deleted: since === null ? [] : changed.filter((r) => r.deletedAt).map((r) => r.id),
        cursor: String(this.seq),
        full: since === null,
      });
    }
    const id = call.id;
    // Checked like the server: a UUID, and a body its schema takes (what is stored is what the schema gives back).
    if (!ANNOTATION_ID.test(id)) return this.error(400, "invalid_input", "id must be a UUID");
    const row = this.rows.get(id);
    let b = call.body ?? {};
    if (call.method === "PUT" || call.method === "PATCH") {
      const parsed = (call.method === "PUT" ? annotationInput : annotationPatchInput).safeParse(b);
      if (!parsed.success) return this.error(400, "invalid_input", parsed.error.message);
      b = parsed.data as Record<string, unknown>;
      if (call.method === "PATCH" && b.anchor !== undefined && row) {
        const anchor = anchorSchemaFor(row.kind as AnnotationKind).safeParse(b.anchor);
        if (!anchor.success) return this.error(400, "invalid_input", anchor.error.message);
        b = { ...b, anchor: anchor.data };
      }
    }
    if (call.method === "GET") return row ? this.json({ annotation: row }) : this.error(404, "not_found", "Not found");
    if (call.method === "PUT") {
      if (!row && b.baseRev) return this.error(409, "target_deleted", t("error.annotationConflict"));
      const f = { kind: b.kind, color: b.color, anchor: b.anchor, comment: (b.comment as string) || null, fileSha: this.fileSha } as Partial<FileAnnotation>;
      if (row && !row.deletedAt && sameFields(row, f)) return this.json({ annotation: row });
      if (row && b.baseRev !== undefined && b.baseRev !== row.rev) return this.conflict(row);
      return this.json({ annotation: this.save(id, row, { ...f, deletedAt: null }) });
    }
    if (call.method === "PATCH") {
      if (!row) return this.error(404, "not_found", "Not found");
      if (row.deletedAt) return this.conflict(row);
      const f = {
        kind: row.kind,
        color: b.color ?? row.color,
        anchor: b.anchor ?? row.anchor,
        comment: b.comment === undefined ? row.comment : (b.comment as string) || null,
        fileSha: b.anchor ? this.fileSha : row.fileSha,
      } as Partial<FileAnnotation>;
      if (sameFields(row, f)) return this.json({ annotation: row });
      if (b.baseRev !== undefined && b.baseRev !== row.rev) return this.conflict(row);
      return this.json({ annotation: this.save(id, row, f) });
    }
    // DELETE
    if (!row) return this.error(404, "not_found", "Not found");
    if (row.deletedAt) return this.json({ annotation: row });
    if (call.baseRev !== null && call.baseRev !== row.rev) return this.conflict(row);
    return this.json({ annotation: this.save(id, row, { deletedAt: new Date().toISOString() }) });
  }

  handle = async (input: string, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(input, "http://x");
    const last = url.pathname.split("/").pop()!;
    const id = last === "annotations" ? null : last;
    const method = init.method ?? "GET";
    const body = init.body ? (JSON.parse(String(init.body)) as Record<string, unknown>) : null;
    const baseRev =
      method === "DELETE"
        ? url.searchParams.has("baseRev")
          ? Number(url.searchParams.get("baseRev"))
          : null
        : ((body?.baseRev as number | undefined) ?? null);
    const call: Call = { method, id, body, baseRev };
    this.calls.push(call);
    const refused = this.refuse(call);
    if (refused === "network") throw new TypeError("Network unavailable");
    if (refused === "lost") {
      this.apply(call, url);
      throw new TypeError("Network unavailable");
    }
    if (refused) return refused;
    return this.apply(call, url);
  };

  make(id: string): FileAnnotation {
    return { id, attachmentId: this.attachmentId, createdBy: "ann", createdByName: "Ann", rev: 0, comment: null, deletedAt: null } as unknown as FileAnnotation;
  }
}

const sameFields = (row: FileAnnotation, f: Partial<FileAnnotation>) =>
  row.kind === f.kind &&
  row.color === f.color &&
  row.comment === f.comment &&
  row.fileSha === f.fileSha &&
  JSON.stringify(row.anchor) === JSON.stringify(f.anchor);

const highlight: AnnotationAnchor = { v: 1, pages: [{ page: 0, rects: [[0.1, 0.1, 0.4, 0.02]] }], text: { quote: "hello" } } as AnnotationAnchor;
const stroke = (x: number) => ({
  tool: "pen",
  color: "#111111",
  width: 0.003,
  points: [
    [x, x],
    [x + 0.1, x + 0.1],
  ],
});
const inkAnchor = (count: number) =>
  ({ v: 1, pages: [{ page: 0 }], strokes: Array.from({ length: count }, (_, i) => stroke(i / 10)) }) as unknown as AnnotationAnchor;
const ink = inkAnchor(1);
const strokes = (a?: FileAnnotation | null) => (a?.anchor as unknown as { strokes: unknown[] } | undefined)?.strokes.length;

let n = 0;
let server: FakeServer;
let attachmentId: string;
const me = { id: "ann", name: "Ann" };

function setup() {
  attachmentId = `att-${++n}`;
  qc = new QueryClient();
  server = new FakeServer(attachmentId);
  vi.stubGlobal(
    "fetch",
    vi.fn((input: string, init?: RequestInit) => server.handle(input, init)),
  );
  const store = annotationStore(qc, attachmentId, me);
  const shown = (id: string) => qc.getQueryData<AnnotationSet>(readerKeys.annotations(attachmentId))?.byId.get(id);
  const all = () => [...(qc.getQueryData<AnnotationSet>(readerKeys.annotations(attachmentId))?.byId.values() ?? [])];
  const unsaved = store.items;
  /** Lets the requests and their follow-ups finish. */
  const settled = () => new Promise((r) => setTimeout(r, 20));
  /** The list refetch a live event or the window coming back makes. */
  const refetch = async () => {
    qc.setQueryData(store.key, await store.fetchAnnotations());
  };
  // Ids are made unique, like the reader's: what the store remembers is by id.
  const inkId = crypto.randomUUID();
  const inkOf = (anchor: AnnotationAnchor, id: string = inkId) => ({ ...server.make(id), kind: "ink", color: "red", page: 0, anchor }) as FileAnnotation;
  return { store, shown, all, unsaved, settled, refetch, inkOf, inkId };
}

beforeEach(() => {
  toasts.length = 0;
});

const refuseCreates =
  (status: number, error = "annotation_conflict", message = "The server said no.") =>
  (c: Call) => {
    if (c.method === "PUT") return server.error(status, error, message);
    return null;
  };

describe("reader: annotations the server refuses", () => {
  it("locks a refused annotation and skips a queued write when the cookie session changes", async () => {
    let stamp = "old";
    vi.stubGlobal("localStorage", { getItem: (key: string) => (key === "nibloft-session-change" ? stamp : null) });
    try {
      const { store, unsaved, settled } = setup();
      server.refuse = refuseCreates(413);
      const rejected = store.create({ kind: "highlight", color: "yellow", anchor: highlight });
      await settled();
      expect(unsaved()).toMatchObject([{ id: rejected.id }]);
      const count = server.calls.length;
      store.create({ kind: "highlight", color: "yellow", anchor: highlight });
      stamp = "new";
      await settled();
      expect(unsaved()).toEqual([]);
      await store.retry(rejected.id);
      await store.discard(rejected.id);
      expect(server.calls).toHaveLength(count);
    } finally {
      vi.unstubAllGlobals();
    }
  });

  it("keeps a new highlight on screen, marked as not saved, when the server refuses its id", async () => {
    const { store, shown, unsaved, settled } = setup();
    server.refuse = refuseCreates(409, "id_in_use");
    const a = store.create({ kind: "highlight", color: "yellow", anchor: highlight });
    await settled();
    expect(shown(a.id)).toBeTruthy();
    expect(unsaved()).toMatchObject([{ id: a.id, existing: false, baseRev: 0, sameId: false, message: t("reader.refusedId") }]);
    expect(toasts.join("\n")).toContain(t("reader.refusedId"));
    expect(toasts).not.toContain(t("reader.changedMeanwhile"));
  });

  it("keeps a new ink annotation on screen, marked as not saved, and doesn't show the server's 'changed meanwhile' for an id it retired", async () => {
    const { store, shown, unsaved, settled, inkOf, inkId } = setup();
    server.refuse = refuseCreates(409, "target_deleted", t("error.annotationConflict"));
    store.stage(inkId, inkOf(ink));
    void store.flush(inkId, null);
    await settled();
    expect(shown(inkId)?.kind).toBe("ink");
    expect(unsaved()).toMatchObject([{ id: inkId, message: t("reader.refusedId") }]);
    expect(toasts.join("\n")).not.toContain(t("error.annotationConflict"));
    expect(toasts).not.toContain(t("reader.changedMeanwhile"));
  });

  it.each([
    [413, t("reader.refusedTooLarge")],
    [429, t("reader.refusedTooMany")],
    [500, "The server said no."],
    [403, "The server said no."],
  ])("keeps the work and says what happened for a %i", async (status, message) => {
    const { store, shown, unsaved, settled } = setup();
    server.refuse = refuseCreates(status, "refused");
    const a = store.create({ kind: "highlight", color: "yellow", anchor: highlight });
    await settled();
    expect(shown(a.id)).toBeTruthy();
    expect(unsaved()[0]?.message).toBe(message);
    expect(toasts.join("\n")).toContain(message);
  });

  it("keeps the work when the server doesn't answer, and says it may or may not have saved it", async () => {
    const { store, shown, unsaved, settled } = setup();
    server.refuse = () => "network";
    const a = store.create({ kind: "highlight", color: "yellow", anchor: highlight });
    await settled();
    expect(shown(a.id)).toBeTruthy();
    expect(unsaved()).toMatchObject([{ id: a.id, message: t("reader.notReached"), sameId: true }]);
    expect(toasts).not.toContain(t("reader.changedMeanwhile"));
  });

  it("keeps the work when the follow-up fetch can't be made either", async () => {
    const { store, shown, unsaved, settled } = setup();
    server.refuse = (c) => (c.method === "PUT" ? server.error(409, "annotation_conflict", "Changed") : "network");
    const a = store.create({ kind: "highlight", color: "yellow", anchor: highlight });
    await settled();
    expect(shown(a.id)).toBeTruthy();
    expect(unsaved()).toHaveLength(1);
  });

  it("saves it as a new annotation with a new id when the id was refused, and then it isn't marked", async () => {
    const { store, shown, unsaved, settled } = setup();
    server.refuse = refuseCreates(409, "id_in_use");
    const a = store.create({ kind: "highlight", color: "yellow", anchor: highlight, comment: "mine" });
    await settled();
    server.refuse = () => null;
    server.calls.length = 0;
    void store.retry(a.id);
    await settled();
    expect(server.calls).toHaveLength(1);
    const call = server.calls[0]!;
    expect(call).toMatchObject({ method: "PUT", baseRev: 0 });
    expect(call.id).not.toBe(a.id);
    expect(call.body).toMatchObject({ kind: "highlight", comment: "mine" });
    expect(unsaved()).toEqual([]);
    expect(shown(a.id)).toBeUndefined();
    expect(shown(call.id!)).toMatchObject({ rev: 1, comment: "mine" });
    expect([...server.rows.keys()]).toEqual([call.id]);
  });

  it("keeps the id when a new try may repeat one that arrived, so it isn't saved twice", async () => {
    const { store, shown, unsaved, settled } = setup();
    server.refuse = (c) => (c.method === "PUT" ? "lost" : null);
    const a = store.create({ kind: "highlight", color: "yellow", anchor: highlight });
    await settled();
    server.refuse = () => null;
    void store.retry(a.id);
    await settled();
    expect(unsaved()).toEqual([]);
    expect(shown(a.id)).toMatchObject({ rev: 1 });
    expect([...server.rows.keys()]).toEqual([a.id]);
    expect(toasts).not.toContain(t("reader.changedMeanwhile"));
  });

  it("leaves the work on screen, still marked, when the new try fails too", async () => {
    const { store, shown, unsaved, settled } = setup();
    server.refuse = refuseCreates(409, "id_in_use");
    const a = store.create({ kind: "highlight", color: "yellow", anchor: highlight });
    await settled();
    server.refuse = refuseCreates(413, "too_large");
    void store.retry(a.id);
    await settled();
    const [mark] = unsaved();
    expect(mark).toMatchObject({ existing: false, busy: false, message: t("reader.refusedTooLarge") });
    expect(shown(mark!.id)).toBeTruthy();
    expect(server.rows.size).toBe(0);
    // And again, now that the server takes it.
    server.refuse = () => null;
    void store.retry(mark!.id);
    await settled();
    expect(unsaved()).toEqual([]);
    expect(server.rows.size).toBe(1);
  });

  it("discards what wasn't saved", async () => {
    const { store, shown, unsaved, settled } = setup();
    server.refuse = refuseCreates(500, "internal");
    const a = store.create({ kind: "highlight", color: "yellow", anchor: highlight });
    await settled();
    server.refuse = () => null;
    store.discard(a.id);
    expect(shown(a.id)).toBeUndefined();
    await settled();
    expect(shown(a.id)).toBeUndefined();
    expect(unsaved()).toEqual([]);
    expect(server.rows.size).toBe(0);
  });
});

describe("reader: a new try after a request whose answer was lost", () => {
  it("keeps a comment written while a new highlight wasn't saved, when its first save did arrive", async () => {
    const { store, shown, unsaved, settled } = setup();
    server.refuse = (c) => (c.method === "PUT" ? "lost" : null);
    const a = store.create({ kind: "highlight", color: "yellow", anchor: highlight });
    await settled();
    void store.update(a.id, { comment: "my note" });
    await settled();
    server.refuse = () => null;
    server.calls.length = 0;
    void store.retry(a.id);
    await settled();
    expect(shown(a.id)).toMatchObject({ comment: "my note", rev: 2 });
    expect(server.rows.get(a.id)).toMatchObject({ comment: "my note", rev: 2 });
    expect(unsaved()).toEqual([]);
    expect(toasts.filter((x) => x === t("reader.changedMeanwhile") || x === t("reader.keptBeside"))).toEqual([]);
    expect(server.calls.map((c) => `${c.method} ${c.baseRev ?? ""}`.trim())).toEqual(["PUT 0", "GET", "PUT 1"]);
  });

  it("keeps the strokes drawn while a new ink annotation wasn't saved, when its first save did arrive", async () => {
    const { store, shown, unsaved, settled, inkOf, inkId } = setup();
    server.refuse = (c) => (c.method === "PUT" ? "lost" : null);
    store.stage(inkId, inkOf(inkAnchor(1)));
    void store.flush(inkId, null);
    await settled();
    store.stage(inkId, inkOf(inkAnchor(3)));
    void store.flush(inkId, inkOf(inkAnchor(1)));
    await settled();
    server.refuse = () => null;
    void store.retry(inkId);
    await settled();
    expect(strokes(shown(inkId))).toBe(3);
    expect(strokes(server.rows.get(inkId))).toBe(3);
    expect(server.rows.size).toBe(1);
    expect(unsaved()).toEqual([]);
    expect(toasts).not.toContain(t("reader.changedMeanwhile"));
  });

  it("keeps a later edit of a saved annotation when the change before it did arrive", async () => {
    const { store, shown, unsaved, settled } = setup();
    const a = store.create({ kind: "highlight", color: "yellow", anchor: highlight, comment: "first" });
    await settled();
    server.refuse = (c) => (c.method === "PATCH" ? "lost" : null);
    void store.update(a.id, { comment: "second" });
    await settled();
    void store.update(a.id, { comment: "third" });
    await settled();
    server.refuse = () => null;
    server.calls.length = 0;
    void store.retry(a.id);
    await settled();
    expect(shown(a.id)).toMatchObject({ comment: "third", rev: 3 });
    expect(server.rows.get(a.id)).toMatchObject({ comment: "third", rev: 3 });
    expect(unsaved()).toEqual([]);
    expect(toasts.filter((x) => x === t("reader.changedMeanwhile") || x === t("reader.keptBeside"))).toEqual([]);
    expect(server.calls.map((c) => `${c.method} ${c.baseRev ?? ""}`.trim())).toEqual(["PATCH 1", "GET", "PATCH 2"]);
  });

  it("shows someone else's change made after the first save arrived, and keeps the person's version beside it", async () => {
    const { store, shown, all, unsaved, settled } = setup();
    server.refuse = (c) => (c.method === "PUT" ? "lost" : null);
    const a = store.create({ kind: "highlight", color: "yellow", anchor: highlight });
    await settled();
    void store.update(a.id, { comment: "my note" });
    await settled();
    server.refuse = () => null;
    server.theirs(a.id, { comment: "theirs" });
    void store.retry(a.id);
    await settled();
    expect(shown(a.id)).toMatchObject({ comment: "theirs", rev: 2 });
    expect(server.rows.get(a.id)).toMatchObject({ comment: "theirs", rev: 2 });
    const copy = all().find((x) => x.id !== a.id);
    expect(copy).toMatchObject({ comment: "my note", kind: "highlight" });
    expect(unsaved()).toMatchObject([{ id: copy!.id, existing: false, message: t("reader.keptBeside") }]);
    expect(toasts).toContain(t("reader.keptBeside"));
    // Saved on its own.
    void store.retry(copy!.id);
    await settled();
    expect(unsaved()).toEqual([]);
    expect(server.rows.get(copy!.id)).toMatchObject({ comment: "my note", rev: 1 });
  });

  it("doesn't take a change made by the same person elsewhere for its own request: it is compared by content", async () => {
    const { store, shown, all, unsaved, settled } = setup();
    const a = store.create({ kind: "highlight", color: "yellow", anchor: highlight, comment: "first" });
    await settled();
    // The change never arrives; the same person changes the annotation in another tab.
    server.refuse = (c) => (c.method === "PATCH" ? "network" : null);
    void store.update(a.id, { comment: "second" });
    await settled();
    server.refuse = () => null;
    server.theirs(a.id, { comment: "other tab" }, "ann");
    void store.retry(a.id);
    await settled();
    expect(shown(a.id)).toMatchObject({ comment: "other tab", rev: 2 });
    expect(all().find((x) => x.id !== a.id)).toMatchObject({ comment: "second" });
    expect(unsaved()).toHaveLength(1);
    expect(server.rows.get(a.id)).toMatchObject({ comment: "other tab", rev: 2 });
  });

  it("stays unsaved, with nothing lost, when the server's copy can't be fetched", async () => {
    const { store, shown, unsaved, settled } = setup();
    server.refuse = (c) => (c.method === "PUT" ? "lost" : null);
    const a = store.create({ kind: "highlight", color: "yellow", anchor: highlight });
    await settled();
    void store.update(a.id, { comment: "my note" });
    await settled();
    server.refuse = (c) => (c.method === "GET" ? "network" : null);
    void store.retry(a.id);
    await settled();
    expect(shown(a.id)?.comment).toBe("my note");
    expect(unsaved()).toMatchObject([{ id: a.id }]);
    expect(toasts).not.toContain(t("reader.changedMeanwhile"));
    // Once it can, saved.
    server.refuse = () => null;
    void store.retry(a.id);
    await settled();
    expect(server.rows.get(a.id)).toMatchObject({ comment: "my note", rev: 2 });
    expect(unsaved()).toEqual([]);
  });

  it("doesn't bring back an annotation deleted while its first save was on its way, when that save's answer was lost", async () => {
    const { store, shown, unsaved, settled } = setup();
    server.refuse = (c) => (c.method === "PUT" ? "lost" : null);
    const a = store.create({ kind: "highlight", color: "yellow", anchor: highlight });
    void store.remove(a.id);
    await settled();
    expect(shown(a.id)).toBeUndefined();
    expect(server.rows.get(a.id)?.deletedAt).toBeTruthy();
    expect(unsaved()).toEqual([]);
    expect(toasts).not.toContain(t("reader.changedMeanwhile"));
  });
});

describe("reader: changes of annotations the server has", () => {
  async function saved() {
    const s = setup();
    await s.refetch();
    const a = s.store.create({ kind: "highlight", color: "yellow", anchor: highlight, comment: "first" });
    await s.settled();
    expect(server.rows.get(a.id)?.rev).toBe(1);
    return { ...s, a };
  }

  it("shows theirs, with the 'changed meanwhile' message, when someone else changed it", async () => {
    const { store, shown, unsaved, settled, a } = await saved();
    server.theirs(a.id, { comment: "theirs" });
    void store.update(a.id, { comment: "mine" });
    await settled();
    expect(shown(a.id)).toMatchObject({ comment: "theirs", rev: 2 });
    expect(unsaved()).toEqual([]);
    expect(toasts).toEqual([t("reader.changedMeanwhile")]);
  });

  it("removes it, with the same message, when someone else deleted it", async () => {
    const { store, shown, unsaved, settled, a } = await saved();
    server.theirs(a.id, { deletedAt: new Date().toISOString() });
    void store.update(a.id, { comment: "mine" });
    await settled();
    expect(shown(a.id)).toBeUndefined();
    expect(unsaved()).toEqual([]);
    expect(toasts).toEqual([t("reader.changedMeanwhile")]);
  });

  it("keeps the person's version as not saved when the server can't take the change, and goes back to the saved one on discard", async () => {
    const { store, shown, unsaved, settled, a } = await saved();
    server.refuse = (c) => (c.method === "PATCH" ? server.error(500, "internal", "Something broke.") : null);
    void store.update(a.id, { comment: "mine" });
    await settled();
    expect(shown(a.id)?.comment).toBe("mine");
    expect(unsaved()).toMatchObject([{ id: a.id, existing: true, baseRev: 1, message: "Something broke." }]);
    store.discard(a.id);
    expect(shown(a.id)?.comment).toBe("first");
    expect(unsaved()).toEqual([]);
  });

  it("sends a kept change again as it was sent (a PATCH stays a PATCH), on the rev it was made on", async () => {
    const { store, shown, unsaved, settled, a } = await saved();
    server.refuse = (c) => (c.method === "PATCH" ? "network" : null);
    void store.update(a.id, { comment: "mine" });
    await settled();
    // A new version of the file meanwhile: a PUT would be stamped with it, a PATCH of the comment isn't.
    server.fileSha = "sha-2";
    server.refuse = () => null;
    server.calls.length = 0;
    void store.retry(a.id);
    await settled();
    expect(server.calls).toMatchObject([{ method: "PATCH", id: a.id, baseRev: 1, body: { comment: "mine" } }]);
    expect(unsaved()).toEqual([]);
    expect(shown(a.id)).toMatchObject({ comment: "mine", rev: 2 });
    expect(server.rows.get(a.id)?.fileSha).toBe("sha-1");
  });

  it("sends the same PATCH again when its answer was lost, and the server answers it unchanged", async () => {
    const { store, shown, unsaved, settled, a } = await saved();
    server.refuse = (c) => (c.method === "PATCH" ? "lost" : null);
    void store.update(a.id, { comment: "mine" });
    await settled();
    server.fileSha = "sha-2";
    server.refuse = () => null;
    server.calls.length = 0;
    void store.retry(a.id);
    await settled();
    expect(server.calls.map((c) => c.method)).toEqual(["PATCH"]);
    expect(shown(a.id)).toMatchObject({ comment: "mine", rev: 2 });
    expect(unsaved()).toEqual([]);
    expect(toasts).not.toContain(t("reader.changedMeanwhile"));
  });

  it("shows theirs when someone else changed it while the kept change waited, and keeps the person's version beside it", async () => {
    const { store, shown, all, unsaved, settled, a } = await saved();
    server.refuse = (c) => (c.method === "PATCH" ? "network" : null);
    void store.update(a.id, { comment: "again" });
    await settled();
    server.refuse = () => null;
    server.theirs(a.id, { comment: "theirs" });
    void store.retry(a.id);
    await settled();
    expect(shown(a.id)).toMatchObject({ comment: "theirs", rev: 2 });
    expect(all().find((x) => x.id !== a.id)).toMatchObject({ comment: "again" });
    expect(unsaved()).toHaveLength(1);
    expect(unsaved()[0]!.id).not.toBe(a.id);
  });

  it("goes back to the server's current version on discard when someone else changed it meanwhile", async () => {
    const { store, shown, settled, refetch, a } = await saved();
    server.refuse = (c) => (c.method === "PATCH" ? server.error(500, "internal", "Broke") : null);
    void store.update(a.id, { comment: "mine" });
    await settled();
    server.refuse = () => null;
    server.theirs(a.id, { comment: "theirs" });
    await refetch();
    expect(shown(a.id)?.comment).toBe("mine");
    store.discard(a.id);
    expect(shown(a.id)?.comment).toBe("theirs");
    await settled();
    await refetch();
    expect(shown(a.id)?.comment).toBe("theirs");
  });

  it("asks for the server's version on discard, when no list brought it", async () => {
    const { store, shown, settled, a } = await saved();
    server.refuse = (c) => (c.method === "PATCH" ? server.error(500, "internal", "Broke") : null);
    void store.update(a.id, { comment: "mine" });
    await settled();
    server.refuse = () => null;
    server.theirs(a.id, { comment: "theirs" });
    store.discard(a.id);
    await settled();
    expect(shown(a.id)?.comment).toBe("theirs");
  });

  it("undoes a deletion the server can't take, and treats deleting what it never had as done", async () => {
    const { store, shown, settled, a } = await saved();
    server.refuse = (c) => (c.method === "DELETE" ? server.error(500, "internal", "Something broke.") : null);
    void store.remove(a.id);
    await settled();
    expect(shown(a.id)).toBeTruthy();
    expect(toasts.join("\n")).toContain("Something broke.");
    toasts.length = 0;
    server.refuse = (c) => (c.method === "DELETE" ? server.error(404, "not_found", "Not found") : null);
    void store.remove(a.id);
    await settled();
    expect(shown(a.id)).toBeUndefined();
    expect(toasts).toEqual([]);
  });

  it("puts an unsaved change back with its mark when deleting it fails too", async () => {
    const { store, shown, unsaved, settled, a } = await saved();
    server.refuse = () => "network";
    void store.update(a.id, { comment: "mine" });
    await settled();
    void store.remove(a.id);
    await settled();
    expect(shown(a.id)?.comment).toBe("mine");
    expect(unsaved()).toMatchObject([{ id: a.id, existing: true, baseRev: 1 }]);
    expect(server.rows.get(a.id)).toMatchObject({ comment: "first", deletedAt: null });
    // And it can still be saved.
    server.refuse = () => null;
    void store.retry(a.id);
    await settled();
    expect(server.rows.get(a.id)).toMatchObject({ comment: "mine", rev: 2 });
  });

  it("puts unsaved ink back with its mark when erasing all of it can't be sent", async () => {
    const { store, shown, unsaved, settled, inkOf, inkId } = setup();
    store.stage(inkId, inkOf(inkAnchor(1)));
    void store.flush(inkId, null);
    await settled();
    expect(server.rows.get(inkId)?.rev).toBe(1);
    server.refuse = () => "network";
    const saved1 = shown(inkId)!;
    store.stage(inkId, { ...saved1, anchor: inkAnchor(2) });
    void store.flush(inkId, saved1);
    await settled();
    expect(unsaved()).toHaveLength(1);
    const twoStrokes = shown(inkId)!;
    store.stage(inkId, null);
    void store.flush(inkId, twoStrokes);
    await settled();
    expect(strokes(shown(inkId))).toBe(2);
    expect(unsaved()).toMatchObject([{ id: inkId, existing: true }]);
  });
});

describe("reader: discarding a new annotation whose first save got no answer", () => {
  it("deletes it on the server too, so that it doesn't come back after a reload", async () => {
    const { store, shown, unsaved, settled } = setup();
    server.refuse = (c) => (c.method === "PUT" ? "lost" : null);
    const a = store.create({ kind: "highlight", color: "yellow", anchor: highlight });
    await settled();
    server.refuse = () => null;
    store.discard(a.id);
    await settled();
    expect(shown(a.id)).toBeUndefined();
    expect(unsaved()).toEqual([]);
    expect(server.rows.get(a.id)?.deletedAt).toBeTruthy();
    expect(toasts).not.toContain(t("reader.changedMeanwhile"));
  });

  it("keeps it, marked, and says so, when the server still can't be reached", async () => {
    const { store, shown, unsaved, settled } = setup();
    server.refuse = (c) => (c.method === "PUT" ? "lost" : "network");
    const a = store.create({ kind: "highlight", color: "yellow", anchor: highlight });
    await settled();
    server.refuse = () => "network";
    store.discard(a.id);
    await settled();
    expect(shown(a.id)).toBeTruthy();
    expect(unsaved()).toHaveLength(1);
    expect(unsaved()[0]!.message).toContain(t("reader.discardFailed"));
    // Discarded once the server answers.
    server.refuse = () => null;
    store.discard(a.id);
    await settled();
    expect(shown(a.id)).toBeUndefined();
    expect(server.rows.get(a.id)?.deletedAt).toBeTruthy();
  });
});

describe("reader: changes queued behind one that wasn't saved", () => {
  it("keeps a later edit on screen, doesn't send it with a stale base, and sends it with the next try", async () => {
    const { store, shown, unsaved, settled } = setup();
    server.refuse = refuseCreates(500, "internal");
    const a = store.create({ kind: "highlight", color: "yellow", anchor: highlight });
    await settled();
    server.calls.length = 0;
    void store.update(a.id, { comment: "edited", color: "green" });
    await settled();
    expect(server.calls).toEqual([]);
    expect(shown(a.id)).toMatchObject({ comment: "edited", color: "green" });
    expect(unsaved()).toHaveLength(1);
    server.refuse = () => null;
    void store.retry(a.id);
    await settled();
    expect(server.calls).toMatchObject([{ method: "PUT", baseRev: 0, body: { comment: "edited", color: "green" } }]);
    expect(server.rows.get(a.id)).toMatchObject({ comment: "edited", color: "green", rev: 1 });
  });

  it("sends nothing for a deleted unsaved annotation the server refused, and doesn't bring it back", async () => {
    const { store, shown, unsaved, settled } = setup();
    server.refuse = refuseCreates(403, "forbidden");
    const a = store.create({ kind: "highlight", color: "yellow", anchor: highlight });
    await settled();
    server.calls.length = 0;
    void store.remove(a.id);
    await settled();
    expect(server.calls).toEqual([]);
    expect(shown(a.id)).toBeUndefined();
    expect(unsaved()).toEqual([]);
  });

  it("doesn't bring back an annotation deleted while its first save was still on its way", async () => {
    const { store, shown, unsaved, settled } = setup();
    server.refuse = (c) => (c.method === "PUT" ? server.error(500, "internal", "Something broke.") : null);
    const a = store.create({ kind: "highlight", color: "yellow", anchor: highlight });
    void store.remove(a.id);
    await settled();
    expect(shown(a.id)).toBeUndefined();
    expect(unsaved()).toEqual([]);
    expect(server.rows.size).toBe(0);
  });

  it("sends a change on the right rev once a new try has saved it", async () => {
    const { store, shown, unsaved, settled } = setup();
    server.refuse = refuseCreates(409, "id_in_use");
    const a = store.create({ kind: "highlight", color: "yellow", anchor: highlight });
    await settled();
    server.refuse = () => null;
    server.calls.length = 0;
    void store.retry(a.id);
    await settled();
    const id = server.calls[0]!.id!;
    void store.update(id, { comment: "after" });
    await settled();
    expect(server.calls[1]).toMatchObject({ method: "PATCH", id, baseRev: 1 });
    expect(shown(id)).toMatchObject({ comment: "after", rev: 2 });
    expect(unsaved()).toEqual([]);
  });

  it("keeps drawing on an unsaved ink annotation, and saves all of it with the next try", async () => {
    const { store, shown, unsaved, settled, inkOf, inkId } = setup();
    server.refuse = refuseCreates(500, "internal");
    const first = inkOf(ink);
    store.stage(inkId, first);
    void store.flush(inkId, null);
    await settled();
    server.calls.length = 0;
    const more = { ...first, anchor: inkAnchor(2) } as FileAnnotation;
    store.stage(inkId, more);
    void store.flush(inkId, first);
    await settled();
    expect(server.calls).toEqual([]);
    expect(unsaved()).toHaveLength(1);
    server.refuse = () => null;
    void store.retry(inkId);
    await settled();
    expect(server.calls).toMatchObject([{ method: "PUT", baseRev: 0 }]);
    expect(strokes(server.rows.get(inkId))).toBe(2);
    expect(shown(inkId)).toBeTruthy();
    expect(unsaved()).toEqual([]);
  });
});

describe("reader: writes for something not saved are based on what this screen had confirmed", () => {
  /** A new highlight whose first save arrived without an answer, then changed by someone else; the list brings that. */
  async function changedByThemAfterLostSave() {
    const s = setup();
    await s.refetch();
    server.refuse = (c) => (c.method === "PUT" ? "lost" : null);
    const a = s.store.create({ kind: "highlight", color: "yellow", anchor: highlight });
    await s.settled();
    server.refuse = () => null;
    server.theirs(a.id, { comment: "Bob's" });
    await s.refetch();
    expect(s.unsaved()).toHaveLength(1);
    expect(s.shown(a.id)?.comment).toBeNull();
    server.calls.length = 0;
    return { ...s, a };
  }

  it("Discard doesn't delete someone else's change the list brought meanwhile: it is refused and theirs shows", async () => {
    const { store, shown, unsaved, settled, a } = await changedByThemAfterLostSave();
    store.discard(a.id);
    await settled();
    expect(server.calls[0]).toMatchObject({ method: "DELETE", baseRev: 0 });
    expect(server.rows.get(a.id)).toMatchObject({ comment: "Bob's", deletedAt: null });
    expect(shown(a.id)?.comment).toBe("Bob's");
    expect(unsaved()).toEqual([]);
    expect(toasts).toContain(t("reader.changedMeanwhile"));
  });

  it("deleting it doesn't delete someone else's change the list brought meanwhile either", async () => {
    const { store, shown, settled, a } = await changedByThemAfterLostSave();
    void store.remove(a.id);
    await settled();
    expect(server.calls[0]).toMatchObject({ method: "DELETE", baseRev: 0 });
    expect(server.rows.get(a.id)).toMatchObject({ comment: "Bob's", deletedAt: null });
    expect(shown(a.id)?.comment).toBe("Bob's");
    expect(toasts).toContain(t("reader.changedMeanwhile"));
  });

  it("erasing all of a new drawing doesn't delete someone else's change the list brought meanwhile", async () => {
    const { store, shown, settled, refetch, inkOf, inkId } = setup();
    await refetch();
    server.refuse = (c) => (c.method === "PUT" ? "lost" : null);
    store.stage(inkId, inkOf(inkAnchor(1)));
    void store.flush(inkId, null);
    await settled();
    server.refuse = () => null;
    server.theirs(inkId, { anchor: inkAnchor(2), comment: "Bob's" });
    await refetch();
    const mine = shown(inkId)!;
    expect(strokes(mine)).toBe(1);
    store.stage(inkId, null);
    void store.flush(inkId, mine);
    await settled();
    expect(server.rows.get(inkId)).toMatchObject({ comment: "Bob's", deletedAt: null });
    expect(strokes(shown(inkId))).toBe(2);
    expect(toasts).toContain(t("reader.changedMeanwhile"));
  });

  it("still deletes it when the list brought only this person's own save that got no answer", async () => {
    const { store, shown, unsaved, settled, refetch } = setup();
    await refetch();
    server.refuse = (c) => (c.method === "PUT" ? "lost" : null);
    const a = store.create({ kind: "highlight", color: "yellow", anchor: highlight });
    await settled();
    server.refuse = () => null;
    await refetch();
    store.discard(a.id);
    await settled();
    expect(server.rows.get(a.id)?.deletedAt).toBeTruthy();
    expect(shown(a.id)).toBeUndefined();
    expect(unsaved()).toEqual([]);
    expect(toasts).not.toContain(t("reader.changedMeanwhile"));
  });

  it("after Discard of a change shows someone else's version, the next edit is made on that version", async () => {
    const { store, shown, settled, refetch } = setup();
    await refetch();
    const a = store.create({ kind: "highlight", color: "yellow", anchor: highlight, comment: "first" });
    await settled();
    server.refuse = (c) => (c.method === "PATCH" ? "network" : null);
    void store.update(a.id, { comment: "mine" });
    await settled();
    server.refuse = () => null;
    server.theirs(a.id, { comment: "theirs" });
    await refetch();
    // The server's copy can't be fetched on discard: the version the list brought shows.
    server.refuse = (c) => (c.method === "GET" && c.id !== null ? "network" : null);
    store.discard(a.id);
    await settled();
    expect(shown(a.id)?.comment).toBe("theirs");
    server.refuse = () => null;
    server.calls.length = 0;
    void store.update(a.id, { color: "green" });
    await settled();
    expect(server.calls).toMatchObject([{ method: "PATCH", baseRev: 2 }]);
    expect(server.rows.get(a.id)).toMatchObject({ comment: "theirs", color: "green", rev: 3 });
    expect(toasts).not.toContain(t("reader.changedMeanwhile"));
  });
});

describe("reader: a request that got no answer is forgotten once this screen shows the server's version", () => {
  async function saved() {
    const s = setup();
    await s.refetch();
    const a = s.store.create({ kind: "highlight", color: "yellow", anchor: highlight, comment: "first" });
    await s.settled();
    expect(server.rows.get(a.id)?.rev).toBe(1);
    return { ...s, a };
  }
  type Ctx = Awaited<ReturnType<typeof saved>>;
  /** A change of the saved highlight (rev 1) that gets no answer: "lost" arrives, "network" doesn't. */
  async function unanswered({ store, settled, a }: Ctx, how: "lost" | "network") {
    server.refuse = (c) => (c.method === "PATCH" ? how : null);
    void store.update(a.id, { color: "red" });
    await settled();
    server.refuse = () => null;
  }
  const offline = (c: Call) => (c.id === null ? null : "network");

  // Each brings the screen to a version past rev 1, the one the request was made on.
  const events: [string, (ctx: Ctx) => Promise<void>][] = [
    [
      "a new try's answer",
      async (ctx) => {
        await unanswered(ctx, "lost");
        void ctx.store.retry(ctx.a.id);
        await ctx.settled();
      },
    ],
    [
      "a refusal showing the request arrived (the change is sent again on its rev)",
      async (ctx) => {
        await unanswered(ctx, "lost");
        void ctx.store.update(ctx.a.id, { comment: "while unsaved" });
        void ctx.store.retry(ctx.a.id);
        await ctx.settled();
      },
    ],
    [
      "a refusal showing someone else's change (the person's version is kept beside)",
      async (ctx) => {
        await unanswered(ctx, "network");
        server.theirs(ctx.a.id, { comment: "Bob's" });
        void ctx.store.retry(ctx.a.id);
        await ctx.settled();
      },
    ],
    [
      "the version Discard asks for",
      async (ctx) => {
        await unanswered(ctx, "network");
        server.theirs(ctx.a.id, { comment: "Bob's" });
        ctx.store.discard(ctx.a.id);
        await ctx.settled();
      },
    ],
    [
      "Discard, going back to a version the list brought (not the one the request was made on)",
      async (ctx) => {
        await unanswered(ctx, "network");
        server.theirs(ctx.a.id, { comment: "Bob's" });
        await ctx.refetch();
        server.refuse = offline;
        ctx.store.discard(ctx.a.id);
        await ctx.settled();
        server.refuse = () => null;
      },
    ],
    [
      "the list (or a live event, which reads it), after a Discard made offline",
      async (ctx) => {
        server.refuse = offline;
        void ctx.store.update(ctx.a.id, { color: "red" });
        await ctx.settled();
        ctx.store.discard(ctx.a.id);
        await ctx.settled();
        server.refuse = () => null;
        server.theirs(ctx.a.id, { comment: "Bob's" });
        await ctx.refetch();
      },
    ],
    [
      "the list, after a change and a deletion that both got no answer",
      async (ctx) => {
        server.refuse = offline;
        void ctx.store.update(ctx.a.id, { color: "red" });
        void ctx.store.remove(ctx.a.id);
        await ctx.settled();
        server.refuse = () => null;
        server.theirs(ctx.a.id, { comment: "Bob's" });
        await ctx.refetch();
      },
    ],
  ];

  it.each(events)("the next change is made on what shows after %s", async (_, event) => {
    const ctx = await saved();
    await event(ctx);
    const { store, shown, unsaved, settled, a } = ctx;
    expect(unsaved().filter((u) => u.id === a.id)).toEqual([]);
    const rev = shown(a.id)!.rev;
    expect(rev).toBeGreaterThan(1);
    toasts.length = 0;
    server.calls.length = 0;
    void store.update(a.id, { color: "green" });
    await settled();
    expect(server.calls[0]).toMatchObject({ method: "PATCH", baseRev: rev });
    expect(server.rows.get(a.id)).toMatchObject({ color: "green", rev: rev + 1 });
    expect(toasts).toEqual([]);
  });

  it("a deletion after the list brought someone else's version deletes the version that shows", async () => {
    const ctx = await saved();
    const { store, settled, a } = ctx;
    const [, discardedOfflineThenListed] = events.find(([name]) => name.includes("after a Discard made offline"))!;
    await discardedOfflineThenListed(ctx);
    expect(ctx.shown(a.id)).toMatchObject({ comment: "Bob's", rev: 2 });
    server.calls.length = 0;
    void store.remove(a.id);
    await settled();
    expect(server.calls[0]).toMatchObject({ method: "DELETE", baseRev: 2 });
    expect(server.rows.get(a.id)?.deletedAt).toBeTruthy();
  });

  it("is kept on Discard back to the rev it was made on, so that if it arrived the next change isn't refused as after someone else's", async () => {
    const ctx = await saved();
    const { store, shown, settled, a } = ctx;
    await unanswered(ctx, "lost");
    server.refuse = offline;
    store.discard(a.id);
    await settled();
    server.refuse = () => null;
    expect(shown(a.id)).toMatchObject({ color: "yellow", rev: 1 });
    toasts.length = 0;
    server.calls.length = 0;
    void store.update(a.id, { comment: "later" });
    await settled();
    expect(server.calls.filter((c) => c.method === "PATCH").map((c) => c.baseRev)).toEqual([1, 2]);
    expect(server.rows.get(a.id)).toMatchObject({ color: "red", comment: "later", rev: 3 });
    expect(toasts).toEqual([]);
  });
});

describe("reader: what a new try says when someone else got there first", () => {
  it("says the original was deleted, and keeps the person's version alone, when someone else deleted it", async () => {
    const { store, shown, all, unsaved, settled } = setup();
    const a = store.create({ kind: "highlight", color: "yellow", anchor: highlight, comment: "first" });
    await settled();
    server.refuse = (c) => (c.method === "PATCH" ? server.error(403, "forbidden", "No") : null);
    void store.update(a.id, { comment: "mine" });
    await settled();
    server.refuse = () => null;
    server.theirs(a.id, { deletedAt: new Date().toISOString() });
    void store.retry(a.id);
    await settled();
    expect(shown(a.id)).toBeUndefined();
    const kept = all();
    expect(kept).toHaveLength(1);
    expect(kept[0]).toMatchObject({ comment: "mine" });
    expect(unsaved()).toMatchObject([{ id: kept[0]!.id, message: t("reader.keptDeleted") }]);
    expect(toasts).toContain(t("reader.keptDeleted"));
    expect(toasts).not.toContain(t("reader.keptBeside"));
    expect(toasts).not.toContain(t("reader.changedMeanwhile"));
  });

  it("says theirs is shown, and keeps the person's version beside it, when someone else changed it", async () => {
    const { store, all, unsaved, settled } = setup();
    const a = store.create({ kind: "highlight", color: "yellow", anchor: highlight, comment: "first" });
    await settled();
    server.refuse = (c) => (c.method === "PATCH" ? server.error(403, "forbidden", "No") : null);
    void store.update(a.id, { comment: "mine" });
    await settled();
    server.refuse = () => null;
    server.theirs(a.id, { comment: "theirs" });
    void store.retry(a.id);
    await settled();
    expect(
      all()
        .map((x) => x.comment)
        .sort(),
    ).toEqual(["mine", "theirs"]);
    expect(unsaved()).toMatchObject([{ message: t("reader.keptBeside") }]);
    expect(toasts).toContain(t("reader.keptBeside"));
    expect(toasts).not.toContain(t("reader.keptDeleted"));
  });

  it("names no one: the other change may be this same person's, in another tab or on another device", async () => {
    const { store, all, unsaved, settled } = setup();
    const a = store.create({ kind: "highlight", color: "yellow", anchor: highlight, comment: "first" });
    await settled();
    server.refuse = (c) => (c.method === "PATCH" ? server.error(500, "internal", "Oops") : null);
    void store.update(a.id, { comment: "tab 1" });
    await settled();
    server.refuse = () => null;
    server.theirs(a.id, { comment: "tab 2" }, "ann");
    void store.retry(a.id);
    await settled();
    expect(
      all()
        .map((x) => x.comment)
        .sort(),
    ).toEqual(["tab 1", "tab 2"]);
    expect(unsaved()).toMatchObject([{ message: t("reader.keptBeside") }]);
    expect(t("reader.keptBeside")).toBe(
      "This annotation was changed somewhere else while yours wasn't saved. The changed version is shown; yours is kept beside it, not saved.",
    );
    expect(t("reader.keptDeleted")).toBe("This annotation was deleted somewhere else while yours wasn't saved. Yours is kept, not saved.");
  });

  it("puts a change queued during that try into the kept copy, not onto theirs", async () => {
    const { store, shown, all, unsaved, settled, inkOf, inkId } = setup();
    server.refuse = (c) => (c.method === "PUT" ? "lost" : null);
    store.stage(inkId, inkOf(inkAnchor(1)));
    void store.flush(inkId, null);
    await settled();
    server.refuse = () => null;
    server.theirs(inkId, { anchor: inkAnchor(2), comment: "Bob's" });
    // Save again, and another stroke drawn and sent while it is on its way.
    store.stage(inkId, inkOf(inkAnchor(3)));
    void store.retry(inkId);
    store.stage(inkId, inkOf(inkAnchor(4)));
    void store.flush(inkId, inkOf(inkAnchor(3)));
    await settled();
    expect(server.rows.get(inkId)).toMatchObject({ comment: "Bob's", rev: 2 });
    expect(strokes(server.rows.get(inkId))).toBe(2);
    expect(strokes(shown(inkId))).toBe(2);
    const copies = all().filter((x) => x.id !== inkId);
    expect(copies.map((x) => strokes(x))).toEqual([4]);
    expect(unsaved()).toMatchObject([{ id: copies[0]!.id, message: t("reader.keptBeside") }]);
    expect(server.calls.filter((c) => c.method === "PUT").map((c) => c.baseRev)).toEqual([0, 0]);
  });
});

describe.each([
  ["that names the account an answer is for", true],
  ["that doesn't", false],
])("reader: durable annotation drafts, with a server %s", (_server, names) => {
  const cleanups: (() => void)[] = [];

  afterEach(() => {
    cleanups
      .splice(0)
      .reverse()
      .forEach((cleanup) => cleanup());
    endPolicySession();
    vi.useRealTimers();
    vi.unstubAllGlobals();
  });

  async function durableFixture(recovery = false) {
    const { settled, inkOf, inkId } = setup();
    const destination = {
      attachmentId, workspaceId: "team-workspace", pageId: "file-page", sha: recovery ? "b".repeat(64) : "pdf-one", filePage: recovery,
    };
    const storage = new Map<string, string>([["nibloft-session-change", "initial-cookie"]]);
    let name = "ann";
    let instance = "a".repeat(32);
    let status = 200;
    let workspaceStatus = 200;
    let canAnnotate = true;
    let canEditAll = true;
    let storageFull = false;
    let deadline: number | undefined;
    let target: AnnotationDestination = destination;
    let route: ((url: URL, init?: RequestInit) => Promise<Response | undefined>) | undefined;

    const eventTarget = new EventTarget();
    const doc = Object.assign(new EventTarget(), { visibilityState: "visible" });
    vi.stubGlobal("window", eventTarget);
    vi.stubGlobal("document", doc);
    vi.stubGlobal("location", new URL("https://nibloft.test"));
    vi.stubGlobal("localStorage", {
      get length() {
        return storage.size;
      },
      key: (i: number) => [...storage.keys()][i] ?? null,
      getItem: (key: string) => storage.get(key) ?? null,
      setItem: (key: string, value: string) => {
        if (storageFull && key.startsWith("nibloft-annotation-drafts:")) throw new DOMException("Full", "QuotaExceededError");
        storage.set(key, value);
      },
      removeItem: (key: string) => storage.delete(key),
    });
    const locks = new Map<string, Promise<unknown>>();
    const heldLocks = new Set<string>();
    const network = {
      onLine: true,
      locks: {
        request: (key: string, options: { signal?: AbortSignal; ifAvailable?: boolean }, enter: (lock: object | null) => Promise<unknown>) => {
          if (options.ifAvailable && heldLocks.has(key)) return enter(null);
          const previous = locks.get(key);
          const next = Promise.resolve(previous)
            .catch(() => undefined)
            .then(async () => {
              options.signal?.throwIfAborted();
              heldLocks.add(key);
              try {
                return await enter({ name: key });
              } finally {
                heldLocks.delete(key);
              }
            });
          locks.set(key, next);
          return next;
        },
      },
    };
    vi.stubGlobal("navigator", network);

    const policy = { revision: 1, instanceRevision: 1, storage: null, features: {}, limits: {} };
    vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
      const url = new URL(input, "https://nibloft.test");
      const custom = await route?.(url, init);
      if (custom) return custom;
      if (url.pathname === "/api/auth/me") return Response.json({ user: { id: name } });
      if (url.pathname === "/api/mobile/discovery") return Response.json({ instanceId: instance });
      if (url.pathname.endsWith("/body")) return Response.json({ pageType: "file", attachmentId: target.attachmentId }, { status });
      if (url.pathname.endsWith("/policy")) {
        if (url.pathname.includes("workspaces") && workspaceStatus !== 200) return Response.json({}, { status: workspaceStatus });
        const headers: Record<string, string> =
          deadline === undefined
            ? { "nibloft-offline-authorization": "disabled" }
            : { "nibloft-offline-authorization": "enabled", "nibloft-server-time": "1000", "nibloft-offline-authorized-until": String(deadline) };
        if (names) headers["nibloft-account"] = name;
        return Response.json(policy, { headers });
      }
      if (url.pathname.endsWith("/info")) {
        return Response.json(
          {
            file: { id: target.attachmentId, sha256: target.sha, mimeType: "application/pdf" },
            page: { id: target.pageId, pageType: target.filePage ? "file" : null },
            workspace: { id: target.workspaceId },
            permissions: { canAnnotate, canEditAll },
          },
          { status, headers: names ? { "nibloft-account": name } : undefined },
        );
      }
      return server.handle(input, init);
    });

    async function signIn(account: string, stamp: string) {
      endPolicySession();
      name = account;
      storage.set("nibloft-session-change", stamp);
      startPolicySession(account, false);
      await refreshClientPolicy();
    }

    async function open(
      who = name,
      scope: AnnotationDestination = destination,
    ): Promise<{ store: ReturnType<typeof annotationStore>; list: () => Promise<void> }> {
      // The reader starts again when its file or its page was lost.
      const access = () => resourceGeneration(`attachment:${scope.attachmentId}`, scope.pageId);
      const generation = access();
      const cache = new QueryClient();
      const store = annotationStore(cache, scope.attachmentId, { id: who, name: who }, scope);
      cleanups.push(store.dispose);
      await store.connect();
      if (generation !== access()) {
        store.dispose();
        return open(who, scope);
      }
      return {
        store,
        async list() {
          cache.setQueryData(store.key, await store.fetchAnnotations());
        },
      };
    }

    await signIn(name, "initial-cookie");
    return {
      open,
      signIn,
      settled,
      inkOf,
      inkId,
      destination,
      doc,
      network,
      storage,
      persisted: () =>
        [...storage].filter(([key]) => key.startsWith("nibloft-annotation-drafts:") && !key.endsWith(":binding")).map(([, value]) => JSON.parse(value)),
      setAccess: (code: number, write = true, editAll = true) => {
        status = code;
        canAnnotate = write;
        canEditAll = editAll;
      },
      setWorkspaceStatus: (value: number) => {
        workspaceStatus = value;
      },
      setTarget: (value: AnnotationDestination) => {
        target = value;
      },
      setInstance: (value: string) => {
        instance = value;
      },
      setDeadline: (value: number) => {
        deadline = value;
      },
      setStorageFull: (value: boolean) => {
        storageFull = value;
      },
      intercept: (value: typeof route) => {
        route = value;
      },
    };
  }

  async function pdfRecoveryFixture(scopeStatus = 200) {
    const f = await durableFixture(true);
    const protocol: { path: string; body: Record<string, unknown> }[] = [];
    const scope = {
      instanceId: "a".repeat(32),
      workspaceId: f.destination.workspaceId,
      teamId: "synthetic-team",
      scopeId: "ca0a0719-0514-42a4-83d2-c036a0945d20",
    };
    const reply = (data: object, status = 200) => Response.json(data, { status, headers: { "cache-control": "private, no-store" } });
    const mode = {
      scope: () => Promise.resolve(reply(scope, scopeStatus)),
      check: () => Promise.resolve(reply({ state: "pending" })),
    };
    f.intercept(async (url, init) => {
      if (url.pathname === "/api/auth/me") {
        return reply({ user: { id: me.id, role: "member" } });
      }
      if (!url.pathname.startsWith("/api/auth/draft-recovery/")) return;
      const path = url.pathname.split("/").at(-1)!;
      protocol.push({ path, body: JSON.parse(String(init?.body)) });
      if (path === "scope") return mode.scope();
      if (path === "request") return reply({ requestId: "f132b190-b1e2-48c7-8fd1-9af0c1a14a52" }, 201);
      if (path === "check") return mode.check();
      throw new Error("Unexpected route");
    });
    const ready = (store: ReturnType<typeof annotationStore>, id: string) =>
      vi.waitFor(() => {
        const token = store.beginPdfInk(id);
        if (!token) throw new Error("Waiting for a live PDF recovery scope");
        return token;
      }, { timeout: 500, interval: 5 });
    const freshStroke = (id: string, anchor = ink) => ({
      ...f.inkOf(anchor, id),
      updatedBy: me.id,
      fileSha: null,
      createdAt: "2026-01-02T03:04:05.000Z",
      updatedAt: "2026-01-02T03:04:05.000Z",
    });
    async function draw(store: ReturnType<typeof annotationStore>, id = f.inkId) {
      const permit = await ready(store, id);
      const a = freshStroke(id);
      store.checkpointInk(a);
      expect(listPdfInkDrafts(me.id)).toEqual([]);
      expect(store.stage(id, a, null, id, permit)).toBe(true);
      await vi.waitFor(() => expect(listPdfInkDrafts(me.id)).toHaveLength(1));
      const [binding] = listPdfInkDrafts(me.id);
      return binding!;
    }
    return { ...f, protocol, scope, reply, mode, ready, freshStroke, draw };
  }

  it("recovers only an approved new PDF stroke from the real journal after a refused write and revocation", async () => {
    const f = await pdfRecoveryFixture();
    const { store } = await f.open();
    const binding = await f.draw(store);
    server.refuse = refuseCreates(413);
    await store.flush(f.inkId, null);
    expect(store.items()).toMatchObject([{ id: f.inkId }]);
    store.create({ kind: "highlight", color: "yellow", anchor: highlight, comment: "private team passage" });
    await f.settled();
    store.dispose();
    f.setAccess(403);
    const { store: parked } = await f.open();
    expect(parked.readable()).toBe(false);
    expect(parked.items()).toEqual([]);
    expect(listPdfInkDrafts("another-account")).toEqual([]);
    expect(listPdfInkDrafts(me.id)).toEqual([binding]);
    const original = f.persisted();
    const writes = [...server.calls];
    const signal = new AbortController().signal;
    const save = vi.fn();

    await expect(askAboutPdfInk(me.id, binding, signal, "request")).resolves.toBe("requested");
    await expect(askAboutPdfInk(me.id, binding, signal, "check")).resolves.toBe("pending");
    await expect(recoverPdfInk(me.id, binding, signal, save)).resolves.toBe("pending");
    f.mode.check = async () => f.reply({ state: "denied" });
    await expect(recoverPdfInk(me.id, binding, signal, save)).resolves.toBe("denied");
    expect(save).not.toHaveBeenCalled();
    f.mode.check = async () => f.reply({ state: "approved" });
    await expect(recoverPdfInk(me.id, binding, signal, save)).resolves.toBe("saved");
    expect(save).toHaveBeenCalledOnce();
    const [[svg]] = save.mock.calls as [[string]];
    expect(svg).toMatch(/^<svg xmlns="http:\/\/www.w3.org\/2000\/svg" viewBox="0 0 [\d.]+ [\d.]+"><path [^<>]+\/><\/svg>$/);
    for (const field of ["private team passage", "hello", me.id, f.destination.attachmentId, f.destination.pageId, f.inkId, "2026-01-02"]) {
      expect(svg).not.toContain(field);
    }
    expect(f.protocol[0]).toEqual({ path: "scope", body: { workspaceId: f.destination.workspaceId } });
    expect(f.protocol.slice(1).every(({ body }) => JSON.stringify(body) === JSON.stringify(binding))).toBe(true);
    expect(f.protocol.slice(-2).map(({ path }) => path)).toEqual(["check", "check"]);
    expect(f.persisted()).toEqual(original);
    expect(server.calls).toEqual(writes);
    expect(parked.get(f.inkId)).toBeNull();
  });

  it("keeps earlier work, interrupted strokes, grouped ink, and annotations with mixed fields out of recovery", async () => {
    const f = await pdfRecoveryFixture();
    let releaseScope!: (response: Response) => void;
    f.mode.scope = () => new Promise((resolve) => { releaseScope = resolve; });
    const { store } = await f.open();
    const earlier = f.freshStroke(f.inkId);
    expect(store.beginPdfInk(earlier.id)).toBeUndefined();
    store.checkpointInk(earlier);
    await vi.waitFor(() => expect(releaseScope).toBeTypeOf("function"));
    releaseScope(f.reply(f.scope));
    const freshId = crypto.randomUUID();
    const permit = await f.ready(store, freshId);
    expect(store.beginPdfInk(earlier.id)).toBeUndefined();
    store.stage(earlier.id, earlier, null, earlier.id);
    store.stage(freshId, { ...f.freshStroke(freshId), comment: "pasted or other text" }, null, freshId, permit);
    const interrupted = f.freshStroke(crypto.randomUUID());
    await f.ready(store, interrupted.id);
    store.checkpointInk(interrupted);
    store.stage(interrupted.id, interrupted, null, interrupted.id);
    const note = store.create({ kind: "note", color: "blue", anchor: { v: 1, pages: [{ page: 0, point: [0.2, 0.3] }] }, comment: "unverified note" });
    const newId = crypto.randomUUID();
    const newPermit = await f.ready(store, newId);
    store.stage(newId, f.freshStroke(newId, inkAnchor(2)), null, newId, newPermit);
    await f.settled();
    expect(listPdfInkDrafts(me.id)).toEqual([]);
    expect(f.persisted().flat().map(({ id, teamDraft }) => [id, teamDraft])).toEqual(
      [earlier.id, freshId, interrupted.id, newId].map((id) => [id, undefined]),
    );
    expect(store.get(note.id)?.comment).toBe("unverified note");
  });

  it("never carries an old approval to a mutated or acknowledged annotation", async () => {
    const f = await pdfRecoveryFixture();
    const { store } = await f.open();
    const binding = await f.draw(store);
    const another = crypto.randomUUID();
    const later = await f.ready(store, another);
    store.stage(f.inkId, f.freshStroke(f.inkId, inkAnchor(2)), null, another, later);
    expect(listPdfInkDrafts(me.id)).toEqual([]);
    expect(f.persisted().flat()).toMatchObject([{ id: f.inkId }]);
    f.mode.check = async () => f.reply({ state: "approved" });
    const save = vi.fn();
    await expect(recoverPdfInk(me.id, binding, new AbortController().signal, save)).rejects.toMatchObject({ status: 403 });
    expect(save).not.toHaveBeenCalled();

    const ownId = crypto.randomUUID();
    await f.draw(store, ownId);
    await store.flush(ownId, null);
    expect(listPdfInkDrafts(me.id)).toEqual([]);
    expect(store.get(ownId)?.rev).toBe(1);
  });

  it("keeps normal PDF journaling on an older server without the recovery endpoint", async () => {
    const f = await pdfRecoveryFixture(404);
    const { store } = await f.open();
    await vi.waitFor(() => expect(f.protocol).toHaveLength(1));
    await f.settled();
    expect(store.beginPdfInk(f.inkId)).toBeUndefined();
    const a = f.freshStroke(f.inkId);
    store.checkpointInk(a);
    store.stage(a.id, a, null, a.id);
    expect(f.persisted().flat()).toMatchObject([{ id: a.id, mine: a }]);
    expect(listPdfInkDrafts(me.id)).toEqual([]);
    store.dispose();
    const { store: reopened } = await f.open();
    expect(reopened.get(a.id)).toEqual(a);
  });

  it("binds a stroke drawn offline only when its live scope was ready before drawing", async () => {
    const f = await pdfRecoveryFixture();
    const { store } = await f.open();
    await f.ready(store, crypto.randomUUID());
    f.network.onLine = false;
    authorizationNetwork(false);
    window.dispatchEvent(new Event("offline"));
    const permit = store.beginPdfInk(f.inkId);
    expect(permit).toBeTypeOf("symbol");
    const a = f.freshStroke(f.inkId);
    store.checkpointInk(a);
    store.stage(a.id, a, null, a.id, permit);
    server.refuse = () => "network";
    await store.flush(a.id, null);
    await vi.waitFor(() => expect(listPdfInkDrafts(me.id)).toHaveLength(1));
    const [binding] = listPdfInkDrafts(me.id);
    store.dispose();
    const save = vi.fn();
    f.mode.check = async () => f.reply({ state: "approved" });
    const recover = () => recoverPdfInk(me.id, binding!, new AbortController().signal, save);
    await expect(recover()).rejects.toMatchObject({ status: 403 });
    expect(save).not.toHaveBeenCalled();
    f.network.onLine = true;
    authorizationNetwork(true);
    await expect(recover()).resolves.toBe("saved");
    expect(save).toHaveBeenCalledOnce();
  });

  it.each([
    "hidden tab", "offline transition", "account switch", "owner role loss", "older check route", "changed checkpoint",
    "changed PDF revision", "replacement attachment",
  ])(
    "keeps the original journal locked when approval is interrupted by %s",
    async (interruption) => {
      const f = await pdfRecoveryFixture();
      const { store } = await f.open();
      const binding = await f.draw(store);
      f.mode.check = async () => f.reply({ state: "approved" });
      const save = vi.fn();
      const recover = () => recoverPdfInk(me.id, binding, new AbortController().signal, save);
      // Even an approving response cannot read a journal still leased by a live editor.
      await expect(recover()).rejects.toMatchObject({ status: 403 });
      store.dispose();
      const [journalKey] = [...f.storage.keys()].filter((key) => key.startsWith("nibloft-annotation-drafts:") && !key.endsWith(":binding"));
      let checks = 0;
      f.mode.check = async () => {
        if (++checks === 2) {
          if (interruption === "hidden tab") {
            f.doc.visibilityState = "hidden";
            f.doc.dispatchEvent(new Event("visibilitychange"));
            f.doc.visibilityState = "visible";
          } else if (interruption === "offline transition") {
            window.dispatchEvent(new Event("offline"));
          } else if (interruption === "account switch") {
            f.storage.set("nibloft-session-change", "another-cookie");
          } else if (interruption === "owner role loss" || interruption === "older check route") {
            return f.reply({}, interruption === "owner role loss" ? 404 : 405);
          } else if (interruption === "changed checkpoint") {
            const entries = JSON.parse(f.storage.get(journalKey!)!);
            entries[0].mine.anchor.strokes[0] = stroke(0.7);
            f.storage.set(journalKey!, JSON.stringify(entries));
          } else if (interruption === "changed PDF revision" || interruption === "replacement attachment") {
            const replacement = {
              ...f.destination,
              ...(interruption === "changed PDF revision" ? { sha: "c".repeat(64) } : { attachmentId: "replacement-id" }),
            };
            f.setTarget(replacement);
            await verifyAnnotationAccess(me.id, replacement, new AbortController().signal);
            f.setTarget(f.destination);
            await verifyAnnotationAccess(me.id, f.destination, new AbortController().signal);
          }
        }
        return f.reply({ state: "approved" });
      };
      await expect(recover()).rejects.toBeInstanceOf(Error);
      expect(checks).toBe(2);
      expect(save).not.toHaveBeenCalled();
      expect(f.storage.has(journalKey!)).toBe(true);
      if (interruption === "changed PDF revision" || interruption === "replacement attachment") expect(listPdfInkDrafts(me.id)).toEqual([]);
    },
  );

  it("rejects a structurally eligible stroke changed under the same stored draft reference", async () => {
    const f = await pdfRecoveryFixture();
    const { store } = await f.open();
    const binding = await f.draw(store);
    store.dispose();
    const [journalKey] = [...f.storage.keys()].filter((key) => key.startsWith("nibloft-annotation-drafts:") && !key.endsWith(":binding"));
    const entries = JSON.parse(f.storage.get(journalKey!)!);
    entries[0].mine.anchor.strokes[0] = stroke(0.7);
    f.storage.set(journalKey!, JSON.stringify(entries));
    f.mode.check = async () => f.reply({ state: "approved" });
    const save = vi.fn();
    await expect(recoverPdfInk(me.id, binding, new AbortController().signal, save)).rejects.toMatchObject({ status: 403 });
    expect(save).not.toHaveBeenCalled();
  });

  it("checkpoints accepted ink and an unfinished comment before any write, and restores them on reopen", async () => {
    const f = await durableFixture();
    const { store } = await f.open();
    expect(store.editable()).toBe(true);
    const saved = store.create({ kind: "highlight", color: "yellow", anchor: highlight, comment: "original" });
    await f.settled();
    expect(f.persisted()).toEqual([]);
    const current = store.get(saved.id)!;
    store.stage(saved.id, { ...current, comment: "unfinished" }, { comment: "unfinished" });
    store.stage(f.inkId, f.inkOf(inkAnchor(2)));
    expect(server.calls).toHaveLength(1);
    expect(f.persisted()[0]).toMatchObject([
      { id: saved.id, baseRev: 1, patch: { comment: "unfinished" } },
      { id: f.inkId, baseRev: 0 },
    ]);
    store.dispose();

    const reopened = await f.open();
    await reopened.list();
    expect(reopened.store.get(saved.id)?.comment).toBe("unfinished");
    expect(strokes(reopened.store.get(f.inkId))).toBe(2);
    expect(reopened.store.items()).toHaveLength(2);
    expect(server.calls.filter((call) => call.method !== "GET")).toHaveLength(1);
    await reopened.store.retry(saved.id);
    expect(server.calls.at(-1)).toMatchObject({ method: "PATCH", baseRev: 1, body: { comment: "unfinished" } });
    await reopened.store.retry(f.inkId);
    expect(f.persisted()).toEqual([]);
  });

  it("remembers a lost in-flight request and rebases only when the server confirms its arrival", async () => {
    const f = await durableFixture();
    const { store } = await f.open();
    const a = store.create({ kind: "highlight", color: "yellow", anchor: highlight, comment: "first" });
    await f.settled();
    let release!: () => void;
    let arrived!: () => void;
    const committed = new Promise<void>((resolve) => {
      arrived = resolve;
    });
    const answer = new Promise<void>((resolve) => {
      release = resolve;
    });
    f.intercept(async (url, init) => {
      if (init?.method !== "PATCH") return;
      const response = await server.handle(url.href, init);
      arrived();
      await answer;
      return response;
    });
    const first = store.update(a.id, { color: "green" });
    await committed;
    void store.update(a.id, { comment: "latest" });
    expect(f.persisted()[0]).toMatchObject([{ baseRev: 1, unanswered: [{ color: "green" }], patch: { color: "green", comment: "latest" } }]);
    store.dispose();
    f.intercept(undefined);
    const reopened = await f.open();
    release();
    await first;
    expect(reopened.store.get(a.id)?.comment).toBe("latest");
    await reopened.store.retry(a.id);
    expect(server.calls.filter((call) => call.method === "PATCH").map((call) => call.baseRev)).toEqual([1, 1, 2]);
    expect(server.rows.get(a.id)).toMatchObject({ rev: 3, color: "green", comment: "latest" });
    expect(f.persisted()).toEqual([]);
  });

  it("retains a restored conflict beside the server copy without overwriting it", async () => {
    const f = await durableFixture();
    const { store } = await f.open();
    const a = store.create({ kind: "highlight", color: "yellow", anchor: highlight });
    await f.settled();
    server.refuse = (call) => (call.method === "PATCH" ? "network" : null);
    await store.update(a.id, { comment: "mine" });
    store.dispose();
    server.refuse = () => null;
    server.theirs(a.id, { comment: "theirs" });
    const reopened = await f.open();
    await reopened.list();
    expect(reopened.store.get(a.id)?.comment).toBe("mine");
    await reopened.store.retry(a.id);
    expect(reopened.store.get(a.id)?.comment).toBe("theirs");
    const [copy] = reopened.store.items();
    expect(copy?.id).not.toBe(a.id);
    expect(reopened.store.get(copy!.id)?.comment).toBe("mine");
    reopened.store.dispose();
    expect((await f.open()).store.get(copy!.id)?.comment).toBe("mine");
  });

  it("parks a refused delete and allows it to be retried on its original revision after access returns", async () => {
    const f = await durableFixture();
    const { store } = await f.open();
    const a = store.create({ kind: "highlight", color: "yellow", anchor: highlight });
    await f.settled();
    f.setAccess(404);
    server.refuse = (call) => (call.method === "DELETE" || call.method === "GET" ? server.error(404, "not_found", "Missing") : null);
    await store.remove(a.id);
    expect(store.get(a.id)).toBeNull();
    expect(store.items()).toEqual([]);
    const pending = f.persisted();
    expect(pending[0]).toMatchObject([{ id: a.id, mine: null, baseRev: 1 }]);
    await store.retry(a.id);
    await store.discard(a.id);
    expect(f.persisted()).toEqual(pending);
    store.dispose();

    const locked = await f.open();
    expect(locked.store.items()).toEqual([]);
    expect(locked.store.get(a.id)).toBeNull();
    locked.store.dispose();
    f.setAccess(200);
    server.refuse = () => null;
    const restored = await f.open();
    expect(restored.store.items()).toMatchObject([{ id: a.id, deleting: true, baseRev: 1 }]);
    await restored.list();
    expect(restored.store.get(a.id)).toBeNull();
    await restored.store.retry(a.id);
    expect(server.rows.get(a.id)?.deletedAt).toBeTruthy();
    expect(f.persisted()).toEqual([]);
  });

  it("restores the previous unsaved edit when discarding a retained deletion", async () => {
    const f = await durableFixture();
    const { store } = await f.open();
    const a = store.create({ kind: "highlight", color: "yellow", anchor: highlight, comment: "original" });
    await f.settled();
    server.refuse = (call) => (call.method === "PATCH" || call.method === "DELETE" ? "network" : null);
    await store.update(a.id, { comment: "mine" });
    await store.remove(a.id);
    store.dispose();
    server.refuse = () => null;
    const restored = await f.open();
    expect(restored.store.items()).toMatchObject([{ deleting: true }]);
    await restored.store.discard(a.id);
    expect(restored.store.get(a.id)?.comment).toBe("mine");
    expect(restored.store.items()).toMatchObject([{ baseRev: 1, deleting: false, patch: { comment: "mine" } }]);
    await restored.store.retry(a.id);
    expect(server.rows.get(a.id)).toMatchObject({ comment: "mine", deletedAt: null, rev: 2 });
  });

  it("does not restore mixed drafts with read-only or downgraded annotation rights", async () => {
    const f = await durableFixture();
    const { store, list } = await f.open();
    const foreign = crypto.randomUUID();
    server.theirs(foreign, { kind: "highlight", color: "yellow", anchor: highlight, comment: "original" });
    await list();
    server.refuse = (call) => (call.method === "PATCH" ? "network" : null);
    await store.update(foreign, { comment: "mixed draft" });
    store.dispose();
    f.setAccess(200, true, false);
    const downgraded = await f.open();
    await downgraded.list();
    expect(downgraded.store.items()).toEqual([]);
    expect(downgraded.store.get(foreign)?.comment).toBe("original");
    await downgraded.store.discard(foreign);
    expect(f.persisted()[0]).toMatchObject([{ id: foreign }]);
    downgraded.store.dispose();
    f.setAccess(200, false, false);
    expect((await f.open()).store.items()).toEqual([]);
  });

  it("requires the same instance, account, page, attachment and file revision after sign-out", async () => {
    const f = await durableFixture();
    const { store } = await f.open();
    store.stage(f.inkId, f.inkOf(ink));
    const pending = f.persisted();

    await f.signIn("other", "other-cookie");
    expect(store.get(f.inkId)).toBeNull();
    expect(store.items()).toEqual([]);
    await store.discard(f.inkId);
    store.dispose();
    const other = await f.open();
    expect(other.store.items()).toEqual([]);
    other.store.dispose();

    await f.signIn("ann", "new-cookie");
    f.setInstance("b".repeat(32));
    const otherInstance = await f.open();
    expect(otherInstance.store.items()).toEqual([]);
    otherInstance.store.dispose();
    f.setInstance("a".repeat(32));
    for (const scope of [
      { ...f.destination, pageId: "another-page" },
      { ...f.destination, sha: "new-pdf-bytes" },
      { ...f.destination, attachmentId: "another-file" },
      { ...f.destination, workspaceId: "another-workspace" },
    ]) {
      f.setTarget(scope);
      const different = await f.open("ann", scope);
      expect(different.store.items()).toEqual([]);
      different.store.dispose();
    }
    expect(f.persisted()).toEqual(pending);
    f.setTarget(f.destination);
    expect((await f.open()).store.get(f.inkId)).toMatchObject({ id: f.inkId });
  });

  it("locks on expiration, survives a restart and unlocks after fresh bounded authorization", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    const f = await durableFixture();
    f.setDeadline(1_100);
    await refreshClientPolicy();
    const { store } = await f.open();
    expect(store.editable()).toBe(true);
    store.stage(f.inkId, f.inkOf(ink));
    const records = f.persisted();
    vi.setSystemTime(Date.now() + 200);
    checkAuthorization();
    expect(store.get(f.inkId)).toBeNull();
    await store.retry(f.inkId);
    await store.discard(f.inkId);
    store.dispose();
    f.setDeadline(1_000);
    const expired = await f.open();
    expect(expired.store.items()).toEqual([]);
    expect(f.persisted()).toEqual(records);
    expired.store.dispose();
    f.setDeadline(61_000);
    await refreshClientPolicy();
    expect((await f.open()).store.get(f.inkId)).toMatchObject({ id: f.inkId });
  });

  it("keeps a pending edit in this tab when storage fills and warns before leaving", async () => {
    const f = await durableFixture();
    f.setStorageFull(true);
    const { store } = await f.open();
    store.stage(f.inkId, f.inkOf(ink));
    expect(f.persisted()).toEqual([]);
    expect(store.status().temporary).toBe(true);
    const leaving = new Event("beforeunload", { cancelable: true });
    expect(window.dispatchEvent(leaving)).toBe(false);
    store.dispose();
    f.setStorageFull(false);
    const reopened = await f.open();
    expect(reopened.store.get(f.inkId)).toMatchObject({ id: f.inkId });
    await reopened.store.retry(f.inkId);
    expect(reopened.store.status().temporary).toBe(false);
    expect(window.dispatchEvent(new Event("beforeunload", { cancelable: true }))).toBe(true);
  });

  it("keeps a pending draft private while another tab waits for the file journal", async () => {
    const f = await durableFixture();
    const { store } = await f.open();
    store.stage(f.inkId, f.inkOf(ink));
    const other = annotationStore(new QueryClient(), attachmentId, me, f.destination);
    cleanups.push(other.dispose);
    const waiting = other.connect();
    expect(other.get(f.inkId)).toBeNull();
    expect(other.editable()).toBe(false);
    expect(other.items()).toEqual([]);
    f.setAccess(403);
    store.dispose();
    await waiting;
    expect(other.get(f.inkId)).toBeNull();
    expect(other.items()).toEqual([]);
    expect(f.persisted()).toHaveLength(1);
  });

  it("journals an in-progress stroke without exposing a duplicate and replaces it on completion", async () => {
    const f = await durableFixture();
    const { store } = await f.open();
    const partialId = crypto.randomUUID();
    store.checkpointInk(f.inkOf(ink, partialId));
    expect(store.get(partialId)).toBeNull();
    expect(server.calls).toEqual([]);
    store.stage(f.inkId, f.inkOf(inkAnchor(2)), null, partialId);
    expect(f.persisted()[0]).toMatchObject([{ id: f.inkId }]);
    const cancelledId = crypto.randomUUID();
    store.checkpointInk(f.inkOf(ink, cancelledId));
    store.cancelInk(cancelledId);
    store.dispose();
    const reopened = await f.open();
    expect(reopened.store.get(partialId)).toBeNull();
    expect(reopened.store.get(cancelledId)).toBeNull();
    expect(strokes(reopened.store.get(f.inkId))).toBe(2);
  });

  it("allows new self-hosted edits on a previously verified file offline, then holds them until a live check", async () => {
    const f = await durableFixture();
    const initial = await f.open();
    initial.store.dispose();
    f.intercept(async () => {
      throw new TypeError("Network unavailable");
    });
    const offline = await f.open();
    expect(offline.store.editable()).toBe(true);
    offline.store.stage(f.inkId, f.inkOf(ink));
    offline.store.dispose();
    const held = await f.open();
    expect(held.store.status().heldOffline).toBe(true);
    expect(held.store.get(f.inkId)).toBeNull();
    expect(held.store.items()).toEqual([]);
    await held.store.retry(f.inkId);
    await held.store.discard(f.inkId);
    expect(f.persisted()).toHaveLength(1);
    expect(server.calls).toEqual([]);
    held.store.dispose();
    f.intercept(undefined);
    expect((await f.open()).store.get(f.inkId)).toMatchObject({ id: f.inkId });
  });

  it("uses a separate live file grant when workspace access is unavailable", async () => {
    const f = await durableFixture();
    f.setWorkspaceStatus(404);
    const { store } = await f.open();
    expect(store.editable()).toBe(true);
    store.stage(f.inkId, f.inkOf(ink));
    store.dispose();
    f.setAccess(404);
    const refused = await f.open();
    expect(refused.store.get(f.inkId)).toBeNull();
    refused.store.dispose();
    f.setAccess(200);
    const shared = await f.open();
    expect(shared.store.get(f.inkId)).toMatchObject({ id: f.inkId });
  });

  it("asks all its questions before a draft shows, together where the server says whose its answers are", async () => {
    const f = await durableFixture();
    const { store } = await f.open();
    store.stage(f.inkId, f.inkOf(ink));
    store.dispose();
    // What is asked at the same moment is answered at the same moment.
    const rounds: string[][] = [];
    let round: Promise<void> | undefined;
    f.intercept(async (url) => {
      round ??= new Promise((answer) => {
        rounds.push([]);
        setTimeout(() => ((round = undefined), answer()), 5);
      });
      rounds.at(-1)!.push(url.pathname);
      await round;
      return undefined;
    });
    const { store: reopened } = await f.open();
    // The last round is the recovery's, which starts once the draft shows.
    rounds.pop();
    const session = ["/api/auth/me"];
    const policies = ["/api/auth/me/policy", `/api/auth/workspaces/${f.destination.workspaceId}/policy`];
    const server = ["/api/mobile/discovery"];
    const file = [`/api/attachments/${f.destination.attachmentId}/info`];
    expect(rounds.map((paths) => paths.sort())).toEqual(
      names ? [[...file, ...session, ...policies, ...server], session] : [session, policies, server, file, session],
    );
    expect(reopened.get(f.inkId)).toMatchObject({ id: f.inkId });
  });

  it.each([
    ["the session is someone else's", "/api/auth/me", () => Response.json({ user: { id: "bob" } })],
    ["the session ended", "/api/auth/me", () => Response.json({}, { status: 401 })],
    ["the file is gone", "/info", () => Response.json({}, { status: 404 })],
    [
      "the file's answer is for someone else",
      "/info",
      (answer: Response) => new Response(answer.body, { headers: { ...Object.fromEntries(answer.headers), "nibloft-account": "bob" } }),
    ],
  ])("keeps a draft hidden when %s", async (_reason, path, refuse) => {
    const f = await durableFixture();
    const { store } = await f.open();
    store.stage(f.inkId, f.inkOf(ink));
    store.dispose();
    const { fetch } = globalThis;
    vi.stubGlobal("fetch", async (input: string, init?: RequestInit) => {
      const answer = await fetch(input, init);
      return new URL(input, "https://nibloft.test").pathname.endsWith(path) ? refuse(answer) : answer;
    });
    const store2 = annotationStore(new QueryClient(), f.destination.attachmentId, me, f.destination);
    const seen: unknown[] = [];
    store2.subscribe(() => seen.push(store2.get(f.inkId), ...store2.items()));
    await store2.connect();
    expect(store2.editable()).toBe(false);
    expect(store2.get(f.inkId)).toBeNull();
    expect(seen.filter(Boolean)).toEqual([]);
    expect(f.persisted()).toHaveLength(1);
    store2.dispose();
  });

  it("opens to read, with its drafts hidden, when a question can't be answered", async () => {
    const f = await durableFixture();
    const { store } = await f.open();
    store.stage(f.inkId, f.inkOf(ink));
    store.dispose();
    f.intercept(async (url) => (url.pathname === "/api/mobile/discovery" ? Response.json({ error: "broken" }, { status: 500 }) : undefined));
    const { store: reopened } = await f.open();
    expect(reopened.status()).toMatchObject({ waiting: false, temporary: true });
    expect(reopened.editable()).toBe(false);
    expect(reopened.get(f.inkId)).toBeNull();
  });
});
