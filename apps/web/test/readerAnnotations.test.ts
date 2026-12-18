import { beforeEach, describe, expect, it, vi } from "vitest";
import { QueryClient } from "@tanstack/react-query";
import { t, type AnnotationAnchor, type FileAnnotation } from "@nibloft/shared";
import { annotationStore, unsavedOf, type AnnotationSet } from "../src/reader/annotations";
import { readerKeys } from "../src/lib/reader";

const toasts: string[] = [];
vi.mock("../src/components/Toasts", () => ({ toast: (input: { text: string }) => void toasts.push(input.text) }));

interface Call {
  method: string;
  id: string;
  body: Record<string, unknown> | null;
  baseRev: number | null;
}
type Refusal = Response | "network" | null;

/** A small server: keeps annotations like the real one (revs, tombstones), and refuses what the test says. */
class FakeServer {
  rows = new Map<string, FileAnnotation>();
  calls: Call[] = [];
  /** Asked before each request: an answer to give instead, or null to serve it. */
  refuse: (call: Call) => Refusal = () => null;

  constructor(private attachmentId: string) {}

  json(body: unknown, status = 200) {
    return Response.json(body, { status });
  }
  error(status: number, error: string, message: string) {
    return this.json({ error, message }, status);
  }

  handle = async (input: string, init: RequestInit = {}): Promise<Response> => {
    const url = new URL(input, "http://x");
    const id = url.pathname.split("/").pop()!;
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
    if (refused) return refused;
    const row = this.rows.get(id);
    if (method === "GET") return row ? this.json({ annotation: row }) : this.error(404, "not_found", "Not found");
    if (method === "PUT") {
      if (row && baseRev !== null && baseRev !== row.rev) return this.json({ error: "annotation_conflict", message: "Changed", annotation: row }, 409);
      const next = { ...(row ?? this.make(id)), ...(body as object), id, rev: (row?.rev ?? 0) + 1, deletedAt: null } as FileAnnotation;
      this.rows.set(id, next);
      return this.json({ annotation: next });
    }
    if (!row) return this.error(404, "not_found", "Not found");
    if (baseRev !== null && baseRev !== row.rev) return this.json({ error: "annotation_conflict", message: "Changed", annotation: row }, 409);
    const next = { ...row, ...(method === "PATCH" ? (body as object) : { deletedAt: new Date().toISOString() }), rev: row.rev + 1 } as FileAnnotation;
    this.rows.set(id, next);
    return this.json({ annotation: next });
  };

  make(id: string): FileAnnotation {
    return { id, attachmentId: this.attachmentId, createdBy: "ann", createdByName: "Ann", rev: 0, deletedAt: null } as unknown as FileAnnotation;
  }
}

const highlight: AnnotationAnchor = { v: 1, pages: [{ page: 0, rects: [[0.1, 0.1, 0.4, 0.02]] }], text: { quote: "hello" } } as AnnotationAnchor;
const ink: AnnotationAnchor = {
  v: 1,
  pages: [{ page: 0 }],
  strokes: [{ tool: "pen", color: "yellow", width: 2, points: [0.1, 0.1, 0.2, 0.2] }],
} as unknown as AnnotationAnchor;

let n = 0;
let qc: QueryClient;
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
  const unsaved = () => unsavedOf(attachmentId);
  /** Lets the requests and their follow-ups finish. */
  const settled = () => new Promise((r) => setTimeout(r, 20));
  return { store, shown, unsaved, settled };
}

beforeEach(() => {
  toasts.length = 0;
});

const refuseCreates =
  (status: number, error = "annotation_conflict") =>
  (c: Call) => {
    if (c.method === "PUT") return server.error(status, error, "The server said no.");
    return null;
  };

describe("reader: annotations the server refuses", () => {
  it("keeps a new highlight on screen, marked as not saved, when the server answers 409 and has no such annotation", async () => {
    const { store, shown, unsaved, settled } = setup();
    server.refuse = refuseCreates(409, "id_in_use");
    const a = store.create({ kind: "highlight", color: "yellow", anchor: highlight });
    await settled();
    expect(shown(a.id)).toBeTruthy();
    expect(unsaved()).toMatchObject([{ id: a.id, existing: false, baseRev: 0, message: "The server said no." }]);
    expect(toasts.join("\n")).toContain("The server said no.");
    expect(toasts).not.toContain(t("reader.changedMeanwhile"));
  });

  it("keeps a new ink annotation on screen, marked as not saved, when the server answers 409 and has no such annotation", async () => {
    const { store, shown, unsaved, settled } = setup();
    server.refuse = refuseCreates(409, "target_deleted");
    store.stage("ink-1", { ...server.make("ink-1"), kind: "ink", color: "red", page: 0, anchor: ink } as FileAnnotation);
    void store.flush("ink-1", null);
    await settled();
    expect(shown("ink-1")?.kind).toBe("ink");
    expect(unsaved().map((u) => u.id)).toEqual(["ink-1"]);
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

  it("keeps the work when the server can't be reached", async () => {
    const { store, shown, unsaved, settled } = setup();
    server.refuse = () => "network";
    const a = store.create({ kind: "highlight", color: "yellow", anchor: highlight });
    await settled();
    expect(shown(a.id)).toBeTruthy();
    expect(unsaved()).toMatchObject([{ id: a.id, message: t("offline.unavailable"), sameId: true }]);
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
    expect(shown(call.id)).toMatchObject({ rev: 1, comment: "mine" });
    expect([...server.rows.keys()]).toEqual([call.id]);
  });

  it("keeps the id when a new try may repeat one that arrived, so it isn't saved twice", async () => {
    const { store, shown, unsaved, settled } = setup();
    server.refuse = () => "network";
    const a = store.create({ kind: "highlight", color: "yellow", anchor: highlight });
    await settled();
    server.refuse = () => null;
    void store.retry(a.id);
    await settled();
    expect(unsaved()).toEqual([]);
    expect(shown(a.id)).toMatchObject({ rev: 1 });
    expect([...server.rows.keys()]).toEqual([a.id]);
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
    store.discard(a.id);
    expect(shown(a.id)).toBeUndefined();
    expect(unsaved()).toEqual([]);
  });
});

describe("reader: changes of annotations the server has", () => {
  async function saved() {
    const s = setup();
    const a = s.store.create({ kind: "highlight", color: "yellow", anchor: highlight, comment: "first" });
    await s.settled();
    expect(server.rows.get(a.id)?.rev).toBe(1);
    return { ...s, a };
  }

  it("shows theirs, with the 'changed meanwhile' message, when someone else changed it", async () => {
    const { store, shown, unsaved, settled, a } = await saved();
    server.rows.set(a.id, { ...server.rows.get(a.id)!, comment: "theirs", rev: 2 });
    void store.update(a.id, { comment: "mine" });
    await settled();
    expect(shown(a.id)).toMatchObject({ comment: "theirs", rev: 2 });
    expect(unsaved()).toEqual([]);
    expect(toasts).toEqual([t("reader.changedMeanwhile")]);
  });

  it("removes it, with the same message, when someone else deleted it", async () => {
    const { store, shown, unsaved, settled, a } = await saved();
    server.rows.set(a.id, { ...server.rows.get(a.id)!, deletedAt: new Date().toISOString(), rev: 2 });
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

  it("sends the kept change again on the rev it was made on, so that someone else's change is noticed", async () => {
    const { store, shown, unsaved, settled, a } = await saved();
    server.refuse = (c) => (c.method === "PATCH" ? "network" : null);
    void store.update(a.id, { comment: "mine" });
    await settled();
    server.refuse = () => null;
    server.calls.length = 0;
    void store.retry(a.id);
    await settled();
    expect(server.calls).toMatchObject([{ method: "PUT", id: a.id, baseRev: 1 }]);
    expect(unsaved()).toEqual([]);
    expect(shown(a.id)).toMatchObject({ comment: "mine", rev: 2 });
    // Changed by someone else while it wasn't saved: theirs shows instead.
    server.refuse = (c) => (c.method === "PATCH" ? "network" : null);
    void store.update(a.id, { comment: "again" });
    await settled();
    server.refuse = () => null;
    server.rows.set(a.id, { ...server.rows.get(a.id)!, comment: "theirs", rev: 3 });
    void store.retry(a.id);
    await settled();
    expect(shown(a.id)).toMatchObject({ comment: "theirs", rev: 3 });
    expect(unsaved()).toEqual([]);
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

  it("sends nothing for a deleted unsaved annotation, and doesn't bring it back", async () => {
    const { store, shown, unsaved, settled } = setup();
    server.refuse = refuseCreates(500, "internal");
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
    const id = server.calls[0]!.id;
    void store.update(id, { comment: "after" });
    await settled();
    expect(server.calls[1]).toMatchObject({ method: "PATCH", id, baseRev: 1 });
    expect(shown(id)).toMatchObject({ comment: "after", rev: 2 });
    expect(unsaved()).toEqual([]);
  });

  it("keeps drawing on an unsaved ink annotation, and saves all of it with the next try", async () => {
    const { store, shown, unsaved, settled } = setup();
    server.refuse = refuseCreates(500, "internal");
    const first = { ...server.make("ink-2"), kind: "ink", color: "red", page: 0, anchor: ink } as FileAnnotation;
    store.stage("ink-2", first);
    void store.flush("ink-2", null);
    await settled();
    server.calls.length = 0;
    const more = {
      ...first,
      anchor: {
        ...ink,
        strokes: [...(ink as unknown as { strokes: unknown[] }).strokes, { tool: "pen", color: "red", width: 2, points: [0.3, 0.3, 0.4, 0.4] }],
      },
    } as FileAnnotation;
    store.stage("ink-2", more);
    void store.flush("ink-2", first);
    await settled();
    expect(server.calls).toEqual([]);
    expect(unsaved()).toHaveLength(1);
    server.refuse = () => null;
    void store.retry("ink-2");
    await settled();
    expect(server.calls).toMatchObject([{ method: "PUT", baseRev: 0 }]);
    expect((server.rows.get("ink-2")!.anchor as unknown as { strokes: unknown[] }).strokes).toHaveLength(2);
    expect(shown("ink-2")).toBeTruthy();
    expect(unsaved()).toEqual([]);
  });
});
