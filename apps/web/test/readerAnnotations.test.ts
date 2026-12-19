import { beforeEach, describe, expect, it, vi } from "vitest";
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
// The list query, run by hand: `useAnnotations` gives its options, the test runs its queryFn.
vi.mock("@tanstack/react-query", async (original) => ({
  ...(await original<typeof import("@tanstack/react-query")>()),
  useQuery: (options: unknown) => options,
  useQueryClient: () => qc,
}));
const toasts: string[] = [];
vi.mock("../src/components/Toasts", () => ({ toast: (input: { text: string }) => void toasts.push(input.text) }));

import { annotationStore, unsavedOf, useAnnotations, type AnnotationSet } from "../src/reader/annotations";
import { readerKeys } from "../src/lib/reader";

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
  const unsaved = () => unsavedOf(attachmentId);
  /** Lets the requests and their follow-ups finish. */
  const settled = () => new Promise((r) => setTimeout(r, 20));
  /** The list refetch a live event or the window coming back makes. */
  const refetch = async () => {
    const options = useAnnotations(attachmentId) as unknown as { queryFn: () => Promise<AnnotationSet> };
    qc.setQueryData(readerKeys.annotations(attachmentId), await options.queryFn());
  };
  // Ids are made unique, like the reader's: what the store remembers is by id.
  const inkId = crypto.randomUUID();
  const inkOf = (anchor: AnnotationAnchor, id = inkId) => ({ ...server.make(id), kind: "ink", color: "red", page: 0, anchor }) as FileAnnotation;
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
