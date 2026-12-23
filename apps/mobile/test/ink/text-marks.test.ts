import { randomUUID } from "node:crypto";
import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, expect, it, vi } from "vitest";
import { removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { describeMarkRefusal, discardRefusedMark, readRefusedMarks } from "../../src/ink/marks/failures";
import { markLabel, markPopover, nativeMarks } from "../../src/ink/marks/model";
import { FileInkSync, type AnnotationOutcome, type AnnotationReadPage, type StoredAnnotation } from "../../src/ink/sync/annotations";
import { pendingFileInk } from "../../src/ink/sync/migration";
import { readInkExport } from "../../src/ink/sync/recovery";
import type { TextAnchor } from "../../src/reuse/content";
import type { Replica } from "../../src/storage";
import { ReplicaManager } from "../../src/storage/manager";
import { catalog, generation, hash, identity, page } from "../downloads/fixtures";
import { nodeFiles, nodeSql } from "../storage/node-driver";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

vi.mock("expo-crypto", () => ({ getRandomValues: (bytes: Uint8Array<ArrayBuffer>) => globalThis.crypto.getRandomValues(bytes) }));

const roots: string[] = [];
const replicas: Replica[] = [];
afterEach(async () => {
  for (const replica of replicas.splice(0)) if (!replica.closeSignal.aborted) await replica.close();
  for (const root of roots.splice(0)) await removeTestTempDir(root);
});

const file = { id: "original", sha256: hash(Buffer.from("original pdf")) };
const anchor = (quote: string, page = 2): TextAnchor => ({ v: 1, pages: [{ page, rects: [[0.1, 0.2, 0.5, 0.02]] }], text: { quote, prefix: "before ", suffix: " after" } });
const stroke = { tool: "pen", color: "#2563eb", width: 0.004, points: [[0.1, 0.3, 0.5, 0], [0.1, 0.6, 0.6, 16]] };
const inkAnchor = { v: 1, pages: [{ page: 1 }], strokes: [stroke] };
const t = (key: string, values?: Record<string, unknown>) => (values ? `${key}${JSON.stringify(values)}` : key);

type Sent = { id: string; annotationId: string; type: string; baseRev?: number; value?: { kind?: string; color: string } };

/**
 * A server holding the page's annotations as the mobile write route does: a create starts at revision 1, a change or
 * delete must name the current revision, a deleted annotation answers `target_deleted`. `refuse` answers a command
 * with a refusal instead.
 */
function server(initial: StoredAnnotation[] = []) {
  const live = new Map(initial.map((a) => [a.id, { ...a }]));
  const requests: Sent[][] = [];
  const reads: { since?: string }[] = [];
  let cursor = 1;
  let online = true;
  const refuse = new Map<string, string>();
  // Applied, but answered as a command the server won't answer for (as after a lost reply from an older build).
  const unanswered = new Set<string>();
  const transport = {
    incarnation: async () => generation,
    read: vi.fn(async (_page: string, incarnation: string, query: { since?: string }): Promise<AnnotationReadPage> => {
      if (!online) throw new Error("offline");
      if ("annotationId" in query) {
        const found = live.get((query as { annotationId: string }).annotationId);
        return { status: "annotation", incarnation, file, annotation: found ? { ...found } : null };
      }
      reads.push(query);
      // Nothing changed since the checkpoint: an empty delta, as the real route answers.
      if (query.since === String(cursor)) return { status: "page", incarnation, file, mode: "delta", cursor: String(cursor), next: null, deleted: [], annotations: [] };
      return { status: "page", incarnation, file, mode: "full", cursor: String(cursor), next: null, deleted: [], annotations: [...live.values()].map((a) => ({ ...a })) };
    }),
    write: vi.fn(async (_page: string, _incarnation: string, _file: unknown, commands: Sent[]): Promise<AnnotationOutcome[]> => {
      if (!online) throw new Error("offline");
      requests.push(structuredClone(commands));
      cursor++;
      return commands.map((command): AnnotationOutcome => {
        const outcome = answer(command);
        return unanswered.delete(command.annotationId) && outcome.outcome === "applied" ? { id: command.id, outcome: "refused", reason: "id_reused" } : outcome;
      });
      function answer(command: Sent): AnnotationOutcome {
        const reason = refuse.get(command.annotationId);
        if (reason) return { id: command.id, outcome: "refused", reason };
        const current = live.get(command.annotationId);
        if (command.type === "create") {
          const value = command.value as unknown as StoredAnnotation;
          live.set(command.annotationId, { ...value, id: command.annotationId, rev: 1, page: 1, ...(value.kind === "ink" ? {} : { comment: null }) });
          return { id: command.id, outcome: "applied", annotationId: command.annotationId, revision: 1, deleted: false };
        }
        if (!current) return { id: command.id, outcome: "refused", reason: "target_deleted", current: { id: command.annotationId, rev: 9, deletedAt: "2026-12-20T00:00:00Z" } };
        if (command.baseRev !== current.rev) return { id: command.id, outcome: "stale_base", annotationId: command.annotationId, rev: current.rev, current };
        if (command.type === "delete") {
          live.delete(command.annotationId);
          return { id: command.id, outcome: "applied", annotationId: command.annotationId, revision: current.rev + 1, deleted: true };
        }
        // A change keeps what it does not send: the note stays (annotationPatchInput).
        live.set(command.annotationId, { ...current, ...(command.value as object), rev: current.rev + 1 });
        return { id: command.id, outcome: "applied", annotationId: command.annotationId, revision: current.rev + 1, deleted: false };
      }
    }),
  };
  return {
    transport,
    live,
    requests,
    reads,
    refuse,
    unanswered,
    setOnline: (value: boolean) => (online = value),
    /** The browser changes or deletes an annotation. */
    browser: {
      recolor(id: string, color: string) {
        const current = live.get(id)!;
        live.set(id, { ...current, color: color as StoredAnnotation["color"], rev: current.rev + 1 });
      },
      delete: (id: string) => live.delete(id),
    },
  };
}

async function setup(initial: StoredAnnotation[] = []) {
  const root = await mkdtemp(join(tmpdir(), "ink-text-marks-"));
  roots.push(root);
  const manager = new ReplicaManager(nodeSql, nodeFiles(root));
  manager.registerUnsentWork(pendingFileInk);
  const replica = await manager.open(identity);
  replicas.push(replica);
  await catalog(replica, [{ ...page("file"), pageType: "file" }]);
  const remote = server(initial);
  const open = () => new FileInkSync(replica, "file", remote.transport);
  return { replica, remote, engine: open(), open };
}

const highlight = (quote: string, extra: Partial<StoredAnnotation> = {}): StoredAnnotation => ({
  id: randomUUID(),
  kind: "highlight",
  color: "yellow",
  anchor: anchor(quote),
  rev: 1,
  page: 2,
  comment: null,
  ...extra,
});
const ink = (): StoredAnnotation => ({ id: randomUUID(), kind: "ink", color: "blue", anchor: inkAnchor, rev: 1, page: 1 });

const commands = (replica: Replica) =>
  replica.readSnapshot((tx) =>
    tx.all<{ sequence: number; annotation_id: string; type: string; base_rev: number | null; after: number | null; state: string; error: string | null }>(
      'SELECT sequence, annotation_id, type, base_rev, "after", state, error FROM file_ink_commands ORDER BY sequence',
    ),
  );

it("shows the browser's highlights, underlines and strike-throughs with their notes, apart from ink, which is unchanged", async () => {
  const drawn = ink();
  const marked = highlight("Plants turn light into sugar", { comment: "Remember this" });
  const under = highlight("carbon dioxide", { kind: "underline", color: "blue" });
  const { engine, replica } = await setup([drawn, marked, under]);
  await engine.sync();
  expect(engine.view()).toEqual([{ id: drawn.id, color: "blue", anchor: inkAnchor }]);
  // Ink is stored exactly as before text marks; a text mark with its note.
  const stored = await replica.readSnapshot((tx) => tx.all<{ id: string; value: string }>("SELECT id, value FROM file_ink_annotations"));
  expect(JSON.parse(stored.find(({ id }) => id === drawn.id)!.value)).toStrictEqual({ id: drawn.id, kind: "ink", color: "blue", anchor: inkAnchor, rev: 1, page: 1 });
  expect(JSON.parse(stored.find(({ id }) => id === marked.id)!.value)).toMatchObject({ comment: "Remember this" });
  expect(engine.getMarks()).toEqual([
    { id: marked.id, kind: "highlight", color: "yellow", anchor: marked.anchor, comment: "Remember this", pending: false },
    { id: under.id, kind: "underline", color: "blue", anchor: under.anchor, comment: null, pending: false },
  ]);
  // The native view draws them with the browser's colours, and VoiceOver reads kind, colour and quote.
  expect(JSON.parse(nativeMarks(engine.getMarks(), t))[0]).toEqual({
    id: marked.id,
    kind: "highlight",
    color: "#facc15",
    label: 'reader.markLabel{"kind":"reader.kind.highlight","color":"reader.color.yellow","quote":"Plants turn light into sugar"}',
    pages: (marked.anchor as TextAnchor).pages,
  });
});

it("makes, recolours and deletes a highlight offline, then sends each step once, one link of the chain per request", async () => {
  const { engine, remote, replica, open } = await setup();
  await engine.sync();
  remote.setOnline(false);
  const id = randomUUID();
  await engine.commitText({ type: "create", id, kind: "highlight", color: "green", anchor: anchor("light into sugar") });
  expect(engine.getMarks()).toMatchObject([{ id, color: "green", pending: true }]);
  expect(engine.view()).toEqual([]);
  await engine.commitText({ type: "recolor", id, color: "pink" });
  // The same colour again changes nothing.
  await engine.commitText({ type: "recolor", id, color: "pink" });
  const queued = await commands(replica);
  expect(queued.map(({ type, base_rev, after }) => [type, base_rev, after])).toEqual([
    ["create", null, null],
    ["change", null, queued[0]!.sequence],
  ]);
  await expect(engine.sync()).rejects.toThrow("offline");

  // The app is killed and opened again: the queue is on disk.
  const again = open();
  await again.load();
  expect(again.getMarks()).toMatchObject([{ id, color: "pink", pending: true }]);
  remote.setOnline(true);
  await again.sync();
  expect(remote.requests.map((request) => request.map(({ type, baseRev, value }) => [type, baseRev, value?.color]))).toEqual([
    [["create", undefined, "green"]],
    [["change", 1, "pink"]],
  ]);
  expect(remote.live.get(id)).toMatchObject({ kind: "highlight", color: "pink", rev: 2, anchor: anchor("light into sugar") });
  expect(again.getMarks()).toMatchObject([{ id, color: "pink", pending: false }]);

  remote.setOnline(false);
  await again.commitText({ type: "delete", id });
  expect(again.getMarks()).toEqual([]);
  remote.setOnline(true);
  await again.sync();
  expect(remote.requests.at(-1)).toEqual([{ id: expect.any(String), annotationId: id, type: "delete", baseRev: 2 }]);
  expect(remote.live.has(id)).toBe(false);
  expect(await commands(replica)).toEqual([]);
  // Nothing is sent twice.
  await again.sync();
  expect(remote.requests).toHaveLength(3);
});

it("journals only edits of the marks shown: a new ID, a known colour, a valid anchor", async () => {
  const marked = highlight("light");
  const drawn = ink();
  const { engine, replica } = await setup([marked, drawn]);
  await engine.sync();
  const changed = "This highlight changed meanwhile. Try again on the one shown now.";
  await expect(engine.commitText({ type: "create", id: marked.id, kind: "highlight", color: "yellow", anchor: anchor("x") })).rejects.toThrow(changed);
  await expect(engine.commitText({ type: "create", id: drawn.id, kind: "highlight", color: "yellow", anchor: anchor("x") })).rejects.toThrow(changed);
  await expect(engine.commitText({ type: "recolor", id: drawn.id, color: "red" })).rejects.toThrow(changed);
  await expect(engine.commitText({ type: "delete", id: randomUUID() })).rejects.toThrow(changed);
  await expect(engine.commitText({ type: "create", id: randomUUID(), kind: "highlight", color: "teal" as never, anchor: anchor("x") })).rejects.toThrow("Unknown highlight colour.");
  await expect(engine.commitText({ type: "create", id: randomUUID(), kind: "ink" as never, color: "red", anchor: anchor("x") })).rejects.toThrow("Unknown text mark.");
  await expect(engine.commitText({ type: "create", id: randomUUID(), kind: "highlight", color: "red", anchor: { ...anchor("x"), pages: [] } })).rejects.toThrow();
  await expect(engine.commitText({ type: "create", id: "not-a-uuid", kind: "highlight", color: "red", anchor: anchor("x") })).rejects.toThrow();
  await engine.commitText({ type: "recolor", id: marked.id, color: "yellow" });
  expect(await commands(replica)).toEqual([]);
});

it("keeps the note when a highlight is recoloured", async () => {
  const marked = highlight("light", { comment: "Note from the browser" });
  const { engine, remote } = await setup([marked]);
  await engine.sync();
  await engine.commitText({ type: "recolor", id: marked.id, color: "red" });
  expect(engine.getMarks()[0]).toMatchObject({ color: "red", comment: "Note from the browser", pending: true });
  await engine.sync();
  expect(remote.live.get(marked.id)).toMatchObject({ color: "red", comment: "Note from the browser", rev: 2 });
  expect(engine.getMarks()[0]).toMatchObject({ color: "red", comment: "Note from the browser", pending: false });
});

it("sends a highlight queued between two ink edits with them; ink never waits for it, nor fails with it", async () => {
  const { engine, remote, replica } = await setup();
  await engine.sync();
  remote.setOnline(false);
  const first = randomUUID();
  const second = randomUUID();
  const mark = randomUUID();
  await engine.commit([{ items: [{ id: first, color: "blue", anchor: inkAnchor as never }] }]);
  await engine.commitText({ type: "create", id: mark, kind: "highlight", color: "yellow", anchor: anchor("sugar") });
  await engine.commit([{ items: [{ id: second, color: "blue", anchor: inkAnchor as never }] }]);
  expect((await commands(replica)).map(({ after }) => after)).toEqual([null, null, null]);
  remote.setOnline(true);
  remote.refuse.set(mark, "validation");
  await engine.sync();
  // One request: no command of the three waits for another.
  expect(remote.requests.map((request) => request.map(({ annotationId }) => annotationId))).toEqual([[first, mark, second]]);
  expect(remote.live.has(first) && remote.live.has(second)).toBe(true);
  expect(engine.view().map(({ id }) => id)).toEqual([first, second]);
  expect(engine.getSnapshot().failed).toBe(1);
  const refused = await readRefusedMarks(replica);
  expect(refused).toEqual([{ pageId: "file", annotationId: mark, type: "create", kind: "highlight", color: "yellow", quote: "sugar", page: 3, reason: "validation" }]);
  expect(describeMarkRefusal(refused[0]!, "Biology", t)).toEqual({
    title: "reader.kind.highlight · reader.markMade",
    quote: "“sugar”",
    where: 'Biology · reader.pageN{"page":3}',
    message: "reader.markRefusedInvalid",
  });
});

it("ends in Changes not sent when the browser deleted the highlight first, and Discard clears it", async () => {
  const marked = highlight("light into sugar");
  const { engine, remote, replica } = await setup([marked]);
  await engine.sync();
  remote.setOnline(false);
  await engine.commitText({ type: "recolor", id: marked.id, color: "blue" });
  remote.browser.delete(marked.id);
  remote.setOnline(true);
  await engine.sync();
  expect(engine.getMarks()).toEqual([]);
  expect(engine.getSnapshot().failed).toBe(1);
  const [refusal] = await readRefusedMarks(replica);
  expect(refusal).toMatchObject({ annotationId: marked.id, type: "change", reason: "target_deleted", quote: "light into sugar", page: 3 });
  expect(describeMarkRefusal(refusal!, "Biology", t).message).toBe("reader.markRefusedDeleted");
  await discardRefusedMark(replica, refusal!);
  await vi.waitFor(() => expect(engine.getSnapshot().failed).toBe(0));
  expect(await readRefusedMarks(replica)).toEqual([]);
  // Retried never: the next sync sends nothing.
  await engine.sync();
  expect(remote.requests).toHaveLength(1);
});

it("refuses a recolour the browser overtook, shows the browser's colour, and fails what was queued after it", async () => {
  const marked = highlight("light");
  const { engine, remote, replica } = await setup([marked]);
  await engine.sync();
  remote.setOnline(false);
  await engine.commitText({ type: "recolor", id: marked.id, color: "blue" });
  await engine.commitText({ type: "delete", id: marked.id });
  remote.browser.recolor(marked.id, "purple");
  remote.setOnline(true);
  await engine.sync();
  expect(remote.requests).toHaveLength(1);
  expect(engine.getMarks()).toMatchObject([{ id: marked.id, color: "purple", pending: false }]);
  expect((await commands(replica)).map(({ state, error }) => [state, error])).toEqual([
    ["failed", "stale_base"],
    ["failed", "dependency_failed"],
  ]);
  // Listed once, with the first reason.
  expect(await readRefusedMarks(replica)).toMatchObject([{ annotationId: marked.id, type: "change", reason: "stale_base" }]);
  expect(engine.getSnapshot().failed).toBe(2);
});

it("leaves refused ink out of the marks' list: ink keeps its own notice", async () => {
  const { engine, remote, replica } = await setup();
  await engine.sync();
  const drawn = randomUUID();
  remote.refuse.set(drawn, "validation");
  await engine.commit([{ items: [{ id: drawn, color: "blue", anchor: inkAnchor as never }] }]);
  await engine.sync();
  expect(engine.getSnapshot().failed).toBe(1);
  expect(await readRefusedMarks(replica)).toEqual([]);
});

it("lists access that ended as a refusal of its own", async () => {
  const { engine, remote, replica } = await setup();
  await engine.sync();
  const id = randomUUID();
  remote.refuse.set(id, "no_permission");
  await engine.commitText({ type: "create", id, kind: "strike", color: "red", anchor: anchor("struck") });
  await engine.sync();
  const [refusal] = await readRefusedMarks(replica);
  expect(refusal).toMatchObject({ kind: "strike", reason: "no_permission" });
  expect(describeMarkRefusal(refusal!, undefined, t).message).toBe("reader.markRefusedAccess");
});

it("lists a mark queued on a page this iPad lost, never sends it, and Discard also takes it out of recovery", async () => {
  const { engine, remote, replica } = await setup();
  await engine.sync();
  remote.setOnline(false);
  const id = randomUUID();
  await engine.commitText({ type: "create", id, kind: "highlight", color: "orange", anchor: anchor("kept back") });
  // The share ends: the catalog drops the page, and its queue is set aside (../sync/cache.ts purgeInk).
  await catalog(replica, []);
  const [refusal] = await readRefusedMarks(replica);
  expect(refusal).toMatchObject({ annotationId: id, type: "create", reason: "set_aside", quote: "kept back" });
  expect(describeMarkRefusal(refusal!, undefined, t)).toMatchObject({ where: 'reader.pageN{"page":3}', message: "reader.markRefusedNotKept" });
  remote.setOnline(true);
  await engine.sync().catch(() => undefined);
  expect(remote.requests).toEqual([]);
  await discardRefusedMark(replica, refusal!);
  expect(await readRefusedMarks(replica)).toEqual([]);
  expect(await replica.readSnapshot((tx) => tx.all("SELECT * FROM ink_recovery"))).toEqual([]);
  expect(await commands(replica)).toEqual([]);
});

it("reads everything again once when text marks were stored without their note by an older build", async () => {
  const marked = highlight("light", { comment: "A note" });
  const { engine, remote, replica, open } = await setup([marked, ink()]);
  await engine.sync();
  expect(remote.reads).toEqual([{}]);
  // What builds before text marks stored: no note.
  await replica.write(function* (tx) {
    yield* tx.run({ table: "file_ink_annotations", key: marked.id }, "UPDATE file_ink_annotations SET value = json_remove(value, '$.comment') WHERE id = ?", [marked.id]);
  });
  const upgraded = open();
  await upgraded.load();
  expect(upgraded.getMarks()).toMatchObject([{ id: marked.id, comment: null }]);
  await upgraded.sync();
  expect(remote.reads).toEqual([{}, {}]);
  expect(upgraded.getMarks()).toMatchObject([{ id: marked.id, comment: "A note" }]);
  await upgraded.sync();
  expect(remote.reads.at(-1)).toEqual({ since: expect.any(String) });
});

it("waits with the notes re-read until nothing is queued: queued ink keeps its command ID, and the re-read happens once", async () => {
  const marked = highlight("light", { comment: "a note" });
  const { engine, remote, replica, open } = await setup([marked]);
  await engine.sync();
  // As the build before text marks stored the browser's highlight: no note.
  await replica.write(function* (tx) {
    yield* tx.run({ table: "file_ink_annotations", key: marked.id }, "UPDATE file_ink_annotations SET value = json_remove(value, '$.comment') WHERE id = ?", [marked.id]);
  });
  remote.setOnline(false);
  const drawn = randomUUID();
  const upgraded = open();
  await upgraded.load();
  await upgraded.commit([{ items: [{ id: drawn, color: "blue", anchor: inkAnchor as never }] }]);
  const [queued] = await commands(replica);
  const journalled = (await replica.readSnapshot((tx) => tx.all<{ id: string }>("SELECT id FROM file_ink_commands")))[0]!.id;
  expect(queued).toMatchObject({ annotation_id: drawn });
  remote.setOnline(true);
  remote.reads.length = 0;
  const relaunched = open();
  await relaunched.load();
  await relaunched.sync();
  expect(remote.requests.at(-1)!.map(({ id }) => id)).toEqual([journalled]);
  expect(remote.reads[0]).toEqual({ since: expect.any(String) });
  // The queue has drained: the next sync reads everything once for the note, then only what changed.
  await relaunched.sync();
  await relaunched.sync();
  expect(remote.reads.filter((query) => !("since" in query))).toHaveLength(1);
  expect(remote.reads.at(-1)).toEqual({ since: expect.any(String) });
  expect(relaunched.getMarks()).toMatchObject([{ id: marked.id, comment: "a note" }]);
});

it("sends only the colour for a recolour, so nothing else about the mark changes on the server", async () => {
  const marked = highlight("light", { comment: "kept" });
  const { engine, remote } = await setup([marked]);
  await engine.sync();
  await engine.commitText({ type: "recolor", id: marked.id, color: "blue" });
  await engine.sync();
  expect(remote.requests).toEqual([[{ id: expect.any(String), annotationId: marked.id, type: "change", baseRev: 1, value: { color: "blue" } }]]);
  expect(engine.getMarks()).toMatchObject([{ id: marked.id, color: "blue", anchor: marked.anchor, comment: "kept", pending: false }]);
});

it("settles a recolour applied with its reply lost by its colour alone, also when the server keeps the anchor in another form", async () => {
  const marked = highlight("light");
  const { engine, remote, replica } = await setup([marked]);
  await engine.sync();
  // The server holds the same mark with its boxes rounded differently, at the same revision.
  remote.live.set(marked.id, { ...remote.live.get(marked.id)!, anchor: { ...anchor("light"), pages: [{ page: 2, rects: [[0.1, 0.2, 0.50001, 0.02]] }] } });
  await engine.commitText({ type: "recolor", id: marked.id, color: "green" });
  remote.unanswered.add(marked.id);
  await engine.sync();
  expect(remote.requests).toHaveLength(1);
  expect(remote.live.get(marked.id)).toMatchObject({ color: "green", rev: 2 });
  expect(engine.getSnapshot()).toMatchObject({ pending: 0, failed: 0 });
  expect(await commands(replica)).toEqual([]);
});

it("leaves out a stored text mark it can't read, without failing the page or offering to change it", async () => {
  const broken = highlight("x", { anchor: { v: 1, pages: [{ page: 0, rects: [[0.1, 0.1, 0.2, 0.02]] }] } });
  const good = highlight("fine");
  const drawn = ink();
  const { engine } = await setup([broken, good, drawn]);
  await engine.sync();
  expect(engine.getMarks().map(({ id }) => id)).toEqual([good.id]);
  expect(engine.view().map(({ id }) => id)).toEqual([drawn.id]);
  expect(() => nativeMarks(engine.getMarks(), t)).not.toThrow();
  await expect(engine.commitText({ type: "recolor", id: broken.id, color: "red" })).rejects.toThrow("This highlight changed meanwhile");
  await expect(engine.commitText({ type: "delete", id: broken.id })).rejects.toThrow("This highlight changed meanwhile");
});

it("never reads everything again for a note the server doesn't send", async () => {
  const { comment: _, ...withoutNote } = highlight("light");
  const { engine, remote } = await setup([withoutNote as StoredAnnotation]);
  await engine.sync();
  await engine.sync();
  expect(remote.reads).toEqual([{}, { since: expect.any(String) }]);
  expect(engine.getMarks()).toMatchObject([{ comment: null }]);
});

it("never shows a queued text mark as ink, and never reads one as an older build's ink undo", async () => {
  const drawn = ink();
  const { engine, replica, open, remote } = await setup([drawn]);
  await engine.sync();
  remote.setOnline(false);
  const mark = randomUUID();
  await engine.commitText({ type: "create", id: mark, kind: "highlight", color: "yellow", anchor: anchor("sugar") });
  expect(engine.view()).toEqual([{ id: drawn.id, color: "blue", anchor: inkAnchor }]);
  // A change marked by replica migration 1401 (base 0) makes the next load resolve older builds' commands.
  await replica.write(function* (tx) {
    yield* tx.run(
      { table: "file_ink_commands", key: "legacy" },
      "INSERT INTO file_ink_commands(id, page_id, annotation_id, type, value, base_rev, created_at) VALUES ('legacy', 'file', ?, 'change', ?, 0, 1)",
      [drawn.id, JSON.stringify({ kind: "ink", color: "blue", anchor: { ...inkAnchor, strokes: [] } })],
    );
  });
  const again = open();
  await again.load();
  expect(again.getMarks()).toMatchObject([{ id: mark, pending: true }]);
  const rows = await commands(replica);
  expect(rows.find(({ annotation_id }) => annotation_id === mark)).toMatchObject({ state: "queued", base_rev: null, after: null });
});

it("exports queued and refused text marks for recovery like ink commands", async () => {
  const marked = highlight("light");
  const { engine, remote, replica } = await setup([marked]);
  await engine.sync();
  remote.setOnline(false);
  await engine.commitText({ type: "recolor", id: marked.id, color: "blue" });
  await engine.commitText({ type: "delete", id: marked.id });
  const exported = await replica.readSnapshot((tx) => readInkExport(tx));
  expect(exported.unreadable).toEqual([]);
  expect(exported.count).toBe(2);
});

it("offers the browser's eight colours, and underline and strike for a selection or delete for a mark, with its note", () => {
  const mark = { id: "m", kind: "highlight" as const, color: "green" as const, anchor: anchor("q"), comment: "See page 4", pending: true };
  const forMark = markPopover({ mark, quote: "q" }, "yellow", "dark", t);
  if (forMark.kind !== "list") throw new Error("list popover");
  expect(forMark.list.sections[0]!.items.map(({ id, fill, selected }) => [id, fill, selected])).toEqual([
    ["color:yellow", "#facc15", false],
    ["color:green", "#4ade80", true],
    ["color:blue", "#60a5fa", false],
    ["color:pink", "#f472b6", false],
    ["color:purple", "#c084fc", false],
    ["color:orange", "#fb923c", false],
    ["color:red", "#f87171", false],
    ["color:gray", "#a3a3a3", false],
  ]);
  expect(forMark.list.sections[1]!.items.map(({ id }) => id)).toEqual(["delete"]);
  expect(forMark.list.footer).toBe("reader.comment: See page 4\nreader.markPending");
  const forSelection = markPopover({ quote: "q" }, "blue", "light", t);
  if (forSelection.kind !== "list") throw new Error("list popover");
  expect(forSelection.list.sections[1]!.items.map(({ id, hint }) => [id, hint])).toEqual([
    ["underline", "reader.color.blue"],
    ["strike", "reader.color.blue"],
  ]);
  expect(markLabel(mark, t)).toBe('reader.markLabel{"kind":"reader.kind.highlight","color":"reader.color.green","quote":"q"}, reader.markPending');
});
