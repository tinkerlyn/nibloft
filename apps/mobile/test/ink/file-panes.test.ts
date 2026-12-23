import { randomUUID } from "node:crypto";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import type { FileInkItem, InkAnchor } from "../../src/ink/store";
import { FileInkSync } from "../../src/ink/sync/annotations";
import { ReplicaManager } from "../../src/storage/manager";
import { catalog, generation, page } from "../downloads/fixtures";
import { nodeFiles, nodeSql } from "../storage/node-driver";
import { compileFilePane, filePane } from "./file-pane";
import { hasSwift } from "./swift";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

vi.mock("expo-crypto", () => ({ getRandomValues: (bytes: Uint8Array<ArrayBuffer>) => globalThis.crypto.getRandomValues(bytes) }));

const changed = "Ink changed while erasing. Retry on the latest drawing.";
const line = (x: number): InkAnchor["strokes"][number] => ({
  tool: "pen",
  color: "#2563eb",
  width: 0.004,
  points: [
    [x, 0.3, 0.5, 0],
    [x, 0.6, 0.6, 16],
  ],
});
const A = line(0.1),
  B = line(0.2),
  C = line(0.3),
  D = line(0.4);
const annotation = (...strokes: InkAnchor["strokes"]): FileInkItem => ({
  id: randomUUID(),
  color: "blue",
  anchor: { v: 1, pages: [{ page: 1 }], strokes },
});
const cleanup: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of cleanup.splice(0).reverse()) await close();
});

async function journal(items: FileInkItem[]) {
  const root = makeTestTempDir("ink-file-panes-");
  const open = () =>
    new ReplicaManager(nodeSql, nodeFiles(root)).open({
      canonicalOrigin: "https://nibloft.example.test",
      instanceId: "0123456789abcdef0123456789abcdef",
      accountId: "owner",
    });
  const offline = { incarnation: vi.fn(), read: vi.fn(), write: vi.fn() };
  let replica = await open();
  cleanup.push(async () => {
    await replica.close();
    await removeTestTempDir(root);
  });
  await catalog(replica, [{ ...page("page"), pageType: "file" }]);
  // Start with the queued rows an earlier app left on disk. They carry only the outgoing values.
  await replica.write(function* (tx) {
    yield* tx.run({ table: "file_ink_reads" }, "INSERT INTO file_ink_reads VALUES ('page', ?, NULL, 'pdf', ?)", [generation, "a".repeat(64)]);
    for (const { id, color, anchor } of items) {
      const command = randomUUID();
      yield* tx.run(
        { table: "file_ink_commands", key: command },
        "INSERT INTO file_ink_commands(id, page_id, annotation_id, type, value, created_at) VALUES (?, 'page', ?, 'create', ?, 1)",
        [command, id, JSON.stringify({ kind: "ink", color, anchor })],
      );
    }
  });
  const engine = new FileInkSync(replica, "page", offline);
  await engine.load();
  return {
    engine,
    async relaunch() {
      const before = engine.getSnapshot();
      await replica.close();
      replica = await open();
      const reopened = new FileInkSync(replica, "page", offline);
      await reopened.load();
      expect(reopened.getSnapshot()).toEqual(before);
      expect(engine.getSnapshot().items).toEqual([]);
      return reopened.getSnapshot().items;
    },
  };
}

it("checks the entire File gesture against queued ink before any writes, even after an upgrade from commands without bases", async () => {
  const x = annotation(A, B),
    y = annotation(A, B);
  const { engine, relaunch } = await journal([x, y]);
  const first = { ...x, anchor: { ...x.anchor, strokes: [B] } };
  const publish = vi.fn();
  engine.subscribe(publish);
  const keep = engine.commit([{ replace: x.id, items: [first], base: x }]);
  // A stale recolour of X cannot be kept with the queued erase: the whole gesture is refused, Y included.
  const stale = engine.commit([
    { replace: y.id, base: y, items: [] },
    { replace: x.id, base: x, items: [{ ...x, color: "red" }] },
  ]);
  await keep;
  await expect(stale).rejects.toThrow(changed);
  await expect(engine.commit([{ replace: x.id, items: [] }])).rejects.toThrow(changed);
  await expect(engine.commit([{ restore: x.id, items: [annotation(A, B)] }])).rejects.toThrow(changed);
  const timed = structuredClone(first);
  timed.anchor.strokes[0]!.points[1]![3] = 17;
  for (const base of [
    { ...first, color: "red" as const },
    { ...first, anchor: { ...first.anchor, pages: [{ page: 2 }] } },
    { ...first, anchor: { ...first.anchor, strokes: [{ ...B, width: 0.003 }] } },
    timed,
  ])
    await expect(engine.commit([{ replace: x.id, base, items: [] }])).rejects.toThrow(changed);
  expect(publish).toHaveBeenCalledOnce();
  expect(engine.getSnapshot()).toMatchObject({ pending: 3, failed: 0 });
  expect(await relaunch()).toEqual([first, y]);
});

let binary: string;
const pane = (engine: FileInkSync) => filePane(binary, engine, cleanup);

describe.skipIf(!hasSwift())("two Swift PDF panes sharing one SQLite journal (#389)", () => {
  beforeAll(() => {
    const dir = makeTestTempDir("ink-file-swift-");
    afterAll(() => removeTestTempDir(dir));
    binary = compileFilePane(dir);
  }, 120_000);

  async function setup(...items: FileInkItem[]) {
    const { engine, relaunch } = await journal(items);
    const left = await pane(engine),
      right = await pane(engine);
    async function settle() {
      const views = await Promise.all([left.deliver(), right.deliver()]);
      for (const view of views) {
        expect(view.items).toEqual(engine.getSnapshot().items);
        expect(view.errors).toEqual([]);
      }
      return views;
    }
    return { left, right, settle, relaunch, engine };
  }

  it("journals both rapid undos through the detached channel when the page closes immediately", async () => {
    const { left, settle, relaunch } = await setup(annotation(A), annotation(B));
    await left.erase(0);
    await settle();
    await left.erase(0);
    await settle();
    await left.closeAfter("undo", "undo");
    expect((await relaunch()).map((item) => item.anchor.strokes)).toEqual([[B], [A]]);
  });

  it.each(["undo", "redo"])("keeps all three rapid %s requests in order before acknowledgement", async (action) => {
    const { left, settle, relaunch } = await setup(annotation(A), annotation(B), annotation(C));
    for (let i = 0; i < 3; i++) {
      await left.erase(0);
      await settle();
    }
    if (action === "redo") {
      for (let i = 0; i < 3; i++) {
        await left.run("undo");
        await settle();
      }
    }
    for (let i = 0; i < 3; i++) {
      const step = await left.run(action);
      expect(step.errors).toEqual([]);
      expect(step.commits).toHaveLength(1);
      expect(step.items.map((item) => item.anchor.strokes)).toEqual([[C], [B], [A]].slice(0, action === "undo" ? i + 1 : 2 - i));
    }
    await settle();
    expect((await relaunch()).map((item) => item.anchor.strokes)).toEqual(action === "undo" ? [[C], [B], [A]] : []);
  });

  it("follows a fresh restore ID through rapid undo and redo, including detached resends", async () => {
    const original = annotation(A, B);
    const { left, settle, relaunch } = await setup(original);
    await left.erase(0);
    await settle();
    await left.erase(0);
    await settle();
    const restored = (await left.run("undo")).items[0]!;
    expect(restored.id).not.toBe(original.id);
    expect((await left.run("undo")).items).toEqual([{ ...original, id: restored.id }]);
    await settle();
    await left.closeAfter("redo", "redo");
    expect(await relaunch()).toEqual([]);
  });

  it.each(["undo", "redo"])("keeps the original order of refused %s steps around an accepted step", async (action) => {
    const x = annotation(A, B, C),
      y = annotation(A, B, C),
      z = annotation(A, B, C);
    const { left, right, settle, relaunch } = await setup(x, y, z);
    for (const index of [0, 2, 4]) {
      await left.erase(index);
      await settle();
    }
    if (action === "redo") {
      for (let i = 0; i < 3; i++) await left.run("undo");
      await settle();
    }
    // The other pane changes X and Z. Only the middle request on Y can succeed.
    await right.erase(0, action === "undo" ? 4 : 6);
    for (const errors of [[changed], [], [changed]]) expect((await left.run(action)).errors).toEqual(errors);
    await settle();
    await right.run("undo");
    await settle();
    for (const target of action === "undo" ? [z, x] : [x, z]) {
      const retry = await left.run(action);
      expect(retry.errors).toEqual([]);
      expect(retry.commits[0]!.edits[0]!.replace).toBe(target.id);
    }
    await settle();
    for (const target of action === "undo" ? [x, z, y] : [z, x, y]) {
      const reverse = await left.run(action === "undo" ? "redo" : "undo");
      expect(reverse.commits[0]!.edits[0]!.replace).toBe(target.id);
    }
    await settle();
    expect((await relaunch()).map((item) => item.anchor.strokes)).toEqual(Array(3).fill(action === "undo" ? [B, C] : [A, B, C]));
  });

  it("refuses a second erase of the same stroke, leaving just the accepted undo and no duplicated A", async () => {
    const original = annotation(A, B);
    const { left, right, settle, relaunch } = await setup(original);
    expect((await left.erase(0)).errors).toEqual([]);
    expect((await right.erase(0)).errors).toEqual([changed]);
    const views = await settle();
    expect(views.map((view) => view.canUndo)).toEqual([true, false]);
    expect(views[1]!.items[0]!.anchor.strokes).toEqual([B]);
    expect((await left.run("undo")).items).toEqual([original]);
    await left.erase(1);
    // Right has received neither the undo nor the new erase.
    expect((await right.run("undo")).commits).toEqual([]);
    await settle();
    expect((await relaunch()).map((item) => item.anchor.strokes)).toEqual([[A]]);
  });

  it("keeps erases of different strokes from both panes, and an undo of either cannot bring the other's stroke back", async () => {
    const original = annotation(A, B, C);
    const { left, right, settle, relaunch, engine } = await setup(original);
    expect((await left.erase(0)).errors).toEqual([]);
    // Right still shows A: its erase of B is applied to the drawing without A.
    const mine = await right.erase(1);
    expect(mine.errors).toEqual([]);
    expect(mine.items.map((item) => item.anchor.strokes)).toEqual([[A, C]]);
    expect(engine.getSnapshot().items).toEqual([{ ...original, anchor: { ...original.anchor, strokes: [C] } }]);
    const views = await settle();
    expect(views.map((view) => view.items[0]!.anchor.strokes)).toEqual([[C], [C]]);
    // Each pane's undo would restore what that pane saw, including the stroke the other pane erased: it is dropped.
    for (const pane of [left, right]) {
      const undo = await pane.run("undo");
      expect(undo.commits).toEqual([]);
      expect(undo.errors).toEqual(["undoDropped"]);
    }
    expect((await settle()).map((view) => view.canUndo)).toEqual([false, false]);
    // Both panes erase the last stroke at once: it goes once, with the annotation.
    expect((await left.erase(0)).errors).toEqual([]);
    expect((await right.erase(0)).errors).toEqual([changed]);
    await settle();
    expect(await relaunch()).toEqual([]);
  });

  it("deletes the annotation when the two erases leave nothing, also when the update waits on a busy canvas", async () => {
    const x = annotation(A, B),
      y = annotation(A, B);
    const { left, right, settle, relaunch } = await setup(x, y);
    expect((await left.erase(0)).errors).toEqual([]);
    // The left erase arrives while the right canvas is busy. The right gesture erases B of both annotations.
    await right.run("touch");
    await right.deliver();
    expect((await right.erase(1, 3)).errors).toEqual([]);
    await right.run("cancel");
    const views = await settle();
    expect(views.map((view) => view.items)).toEqual([[{ ...y, anchor: { ...y.anchor, strokes: [A] } }], [{ ...y, anchor: { ...y.anchor, strokes: [A] } }]]);
    expect(await relaunch()).toEqual([{ ...y, anchor: { ...y.anchor, strokes: [A] } }]);
  });

  // After a merge neither pane may take its erase back: that would restore a stroke the other pane erased.
  async function undoDropped(...panes: Awaited<ReturnType<typeof pane>>[]) {
    for (const each of panes) {
      const undo = await each.run("undo");
      expect(undo.commits).toEqual([]);
      expect(undo.errors).toEqual(["undoDropped"]);
    }
  }

  // Right still shows A: erasing A and B, the whole annotation, or A together with Y's B repeats the left erase of A.
  it.each([[[0, 1]], [[0, 1, 2]], [[0, 4]]])(
    "refuses erase %j that also repeats a stroke the other pane erased, and its undo restores nothing",
    async (erase) => {
      const x = annotation(A, B, C),
        y = annotation(A, B);
      const { left, right, settle, relaunch } = await setup(x, y);
      expect((await left.erase(0)).errors).toEqual([]);
      expect((await right.erase(...erase)).errors).toEqual([changed]);
      const views = await settle();
      expect(views.map((view) => view.canUndo)).toEqual([true, false]);
      expect((await right.run("undo")).commits).toEqual([]);
      await settle();
      expect((await relaunch()).map((item) => item.anchor.strokes)).toEqual([
        [B, C],
        [A, B],
      ]);
    },
  );

  it("drops both undos after a merge that leaves nothing, and the annotation stays deleted", async () => {
    const { left, right, settle, relaunch } = await setup(annotation(A, B));
    await left.erase(0);
    expect((await right.erase(1)).errors).toEqual([]);
    await settle();
    await undoDropped(left, right);
    await settle();
    expect(await relaunch()).toEqual([]);
  });

  it("keeps three alternating stale erases and drops every undo of them", async () => {
    const { left, right, settle, relaunch } = await setup(annotation(A, B, C, D));
    await left.erase(0);
    // Right never saw the left erase, left never sees the right one: each erase is merged.
    expect((await right.erase(1)).errors).toEqual([]);
    const third = await left.erase(1);
    expect(third.errors).toEqual([]);
    expect(third.commits[0]!.edits[0]!.base?.anchor.strokes).toEqual([B, C, D]);
    const views = await settle();
    expect(views.map((view) => view.items[0]!.anchor.strokes)).toEqual([[D], [D]]);
    // Left has two erases to take back, right one: none of them restores anything.
    await undoDropped(left, right, left);
    expect((await settle()).map((view) => view.canUndo)).toEqual([false, false]);
    expect((await relaunch()).map((item) => item.anchor.strokes)).toEqual([[D]]);
  });

  it("merges a stale redo of an erase like an erase, then drops both undos", async () => {
    const { left, right, settle, relaunch } = await setup(annotation(A, B, C));
    await left.erase(0);
    await settle();
    await left.run("undo");
    await settle();
    // Right erases C. Left has not received it and redoes its erase of A.
    await right.erase(2);
    const redo = await left.run("redo");
    expect(redo.errors).toEqual([]);
    expect(redo.commits[0]!.kind).toBe("undo");
    const views = await settle();
    expect(views.map((view) => view.items[0]!.anchor.strokes)).toEqual([[B], [B]]);
    await undoDropped(left, right);
    await settle();
    expect((await relaunch()).map((item) => item.anchor.strokes)).toEqual([[B]]);
  });

  it("refuses a stale undo of an erase, which would restore strokes", async () => {
    const { left, right, settle, relaunch } = await setup(annotation(A, B, C));
    await left.erase(0);
    await settle();
    // Right erases C. Left has not received it and undoes its erase of A.
    await right.erase(1);
    expect((await left.run("undo")).errors).toEqual([changed]);
    await settle();
    expect((await relaunch()).map((item) => item.anchor.strokes)).toEqual([[B]]);
  });

  it("refuses erases of identical strokes when it cannot tell whether both panes erased the same one", async () => {
    // X has two identical strokes. Both panes erase one A: the same or the other one, which cannot be told.
    const x = annotation(A, A, B),
      y = annotation(A, A, B);
    const { left, right, settle, relaunch } = await setup(x, y);
    expect((await left.erase(0)).errors).toEqual([]);
    expect((await right.erase(1)).errors).toEqual([changed]);
    await settle();
    // Only one pane erases one of Y's identical strokes: the other pane's erase of B still holds.
    expect((await left.erase(2)).errors).toEqual([]);
    expect((await right.erase(4)).errors).toEqual([]);
    await settle();
    expect((await relaunch()).map((item) => item.anchor.strokes)).toEqual([[A, B], [A]]);
  });

  it("allows an explicit retry and undo after a cancelled touch, preserving the accepted pane's history", async () => {
    const { left, right, settle, relaunch } = await setup(annotation(A, B, C));
    await right.erase(0);
    expect((await left.erase(0)).errors).toEqual([changed]);
    await left.run("undo"); // waiting on the refused commit
    await left.run("touch");
    await left.deliver();
    expect((await left.run("cancel")).commits).toEqual([]);
    await settle();
    expect((await left.erase(0)).errors).toEqual([]);
    await settle();
    await left.run("undo");
    await settle();
    await right.run("undo");
    await settle();
    expect((await relaunch())[0]!.anchor.strokes).toEqual([A, B, C]);
  });

  it("lets a retry erase the last stroke and undo or redo that whole deletion", async () => {
    const { left, right, settle, relaunch } = await setup(annotation(A, B));
    await left.erase(0);
    expect((await right.erase(0)).errors).toEqual([changed]);
    await settle();
    expect((await right.erase(0)).items).toEqual([]);
    await settle();
    for (const action of ["undo", "redo", "undo"]) {
      const result = await right.run(action);
      expect(result.errors).toEqual([]);
      expect(result.items.map((item) => item.anchor.strokes)).toEqual(action === "undo" ? [[B]] : []);
      await settle();
    }
    expect((await relaunch()).map((item) => item.anchor.strokes)).toEqual([[B]]);
  });

  it("restores a whole annotation once when both panes delete it and each undoes once", async () => {
    const original = annotation(A, B);
    const { left, right, settle, relaunch } = await setup(original);
    await left.erase(0, 1);
    expect((await right.erase(0, 1)).errors).toEqual([changed]);
    await settle();
    const restored = await left.run("undo");
    expect(restored.commits[0]!.edits[0]!.restore).toBe(original.id);
    expect(restored.items[0]!.id).not.toBe(original.id);
    await right.run("undo");
    await settle();
    expect((await relaunch()).map((item) => item.anchor.strokes)).toEqual([[A, B]]);
  });

  it("refuses an entire stale undo, then retries it after the other pane undoes, including a fresh ID restore", async () => {
    const x = annotation(A, B, C),
      y = annotation(B, C);
    const { left, right, settle, relaunch, engine } = await setup(x, y);
    await left.erase(3);
    await settle();
    await left.erase(0, 3);
    await settle();
    await right.erase(1);
    expect((await left.run("undo")).errors).toEqual([changed]);
    // The next undo targets the speculative fresh Y. Its restore never reached SQLite.
    expect((await left.run("undo")).errors).toEqual([changed]);
    expect(engine.getSnapshot().items.map((i) => i.anchor.strokes)).toEqual([[B]]);
    expect((await settle())[0]!.canUndo).toBe(true);
    await right.run("undo");
    await settle();
    expect((await left.run("undo")).errors).toEqual([]);
    await settle();
    expect(engine.getSnapshot().items.map((i) => i.anchor.strokes)).toEqual([[A, B, C], [C]]);
    expect((await left.run("undo")).errors).toEqual([]);
    await settle();
    expect((await relaunch()).map((item) => item.anchor.strokes)).toEqual([
      [A, B, C],
      [B, C],
    ]);
  });

  it("restores a refused undo below a later independent edit and keeps both usable", async () => {
    const { left, right, settle, relaunch } = await setup(annotation(A, B, C), annotation(A, B));
    await left.erase(0);
    await settle();
    await right.erase(0);
    expect((await left.run("undo")).errors).toEqual([changed]);
    expect((await left.erase(3)).errors).toEqual([]);
    await settle();
    await right.run("undo");
    await settle();
    await left.run("undo");
    // A second undo before acknowledgement targets the restored step immediately.
    const done = await left.run("undo");
    expect(done.commits).toHaveLength(1);
    expect(done.errors).toEqual([]);
    await settle();
    expect((await relaunch()).map((i) => i.anchor.strokes)).toEqual([
      [A, B, C],
      [A, B],
    ]);
  });

  it("keeps redo through a refused redo and a refused edit, and resends the original base without native bytes", async () => {
    const x = annotation(A, B);
    x.anchor.native = { format: "pencilkit", data: "AAAA" };
    const { left, right, settle, relaunch } = await setup(x);
    const first = await left.erase(0);
    expect(first.commits[0]!.edits[0]!.base?.anchor.native).toBeUndefined();
    expect((await left.run("detach")).commits).toEqual(first.commits);
    await settle();
    await left.run("undo");
    await settle();
    await right.run("cut", [1]);
    expect((await left.run("redo")).errors).toEqual([changed]);
    expect((await left.erase(0)).errors).toEqual([changed]);
    const views = await settle();
    expect(views[0]!.canRedo).toBe(true);
    expect(views[0]!.items[0]!.anchor.strokes).toHaveLength(3);
    await right.run("undo");
    await settle();
    expect((await left.run("redo")).errors).toEqual([]);
    await settle();
    expect((await relaunch())[0]!.anchor.strokes).toEqual([B]);
  });

  it("keeps identical strokes and edits to distinct annotations while rejecting a stale pixel cut", async () => {
    const x = annotation(A, A, B),
      y = annotation(A, A, B);
    const { left, right, settle, relaunch, engine } = await setup(x, y);
    await left.erase(2);
    expect((await right.erase(5)).errors).toEqual([]);
    expect((await right.run("cut", [0])).errors).toEqual([changed]);
    await settle();
    await left.run("undo");
    await right.run("undo");
    await settle();
    expect(engine.getSnapshot().items).toEqual([x, y]);
    await left.run("redo");
    await right.run("redo");
    await settle();
    expect((await relaunch()).map((i) => [i.id, i.anchor.strokes])).toEqual([
      [x.id, [A, A]],
      [y.id, [A, A]],
    ]);
  });
});
