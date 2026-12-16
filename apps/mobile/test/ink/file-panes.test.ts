import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { afterAll, afterEach, beforeAll, describe, expect, it, vi } from "vitest";
import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { deliverDetached, newInkChannel, registerInkChannel } from "../../src/ink/channel";
import { NativeFeed } from "../../src/ink/feed";
import type { FileInkItem, InkAnchor, InkCommit, InkUpdate } from "../../src/ink/store";
import { FileInkSync } from "../../src/ink/sync/annotations";
import { ReplicaManager } from "../../src/storage/manager";
import { catalog, generation, page } from "../downloads/fixtures";
import { nodeFiles, nodeSql } from "../storage/node-driver";
import { compileSwift, hasSwift } from "./swift";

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
  C = line(0.3);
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
  const stale = engine.commit([
    { replace: y.id, base: y, items: [] },
    { replace: x.id, base: x, items: [] },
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

type Reply = { items: FileInkItem[]; canUndo: boolean; canRedo: boolean; commits: InkCommit[]; errors: string[] };
let binary: string;

// The same two paths as useInkFeed: commits go straight to the journal, but each pane can be
// behind on its incoming snapshots/acknowledgements until the test calls deliver().
async function pane(engine: FileInkSync) {
  const child = spawn(binary, [], { stdio: ["pipe", "pipe", "inherit"] });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const closed = new Promise<void>((resolve) => child.once("close", () => resolve()));
  const feed = new NativeFeed(randomUUID, () => engine.getSnapshot().items);
  const inbox: InkUpdate[] = [];
  const refresh = () => {
    const update = feed.refresh();
    if (update) inbox.push(update);
  };
  refresh();
  const unsubscribe = engine.subscribe(refresh);
  cleanup.push(async () => {
    unsubscribe();
    child.stdin.end();
    await closed;
  });

  async function native(action: string, erase?: number[]) {
    child.stdin.write(JSON.stringify({ action, erase, updates: action === "deliver" ? inbox.splice(0) : [] }) + "\n");
    const line = await lines.next();
    if (line.done) throw new Error("Swift pane exited early");
    return JSON.parse(line.value) as Reply;
  }
  async function run(action: string, erase?: number[]) {
    const reply = await native(action, erase);
    if (action !== "detach")
      for (const commit of reply.commits) {
        feed.committed(commit);
        try {
          await engine.commit(commit.edits);
          inbox.push(feed.settle(commit.id, false));
        } catch (error) {
          reply.errors.push((error as Error).message);
          inbox.push(feed.settle(commit.id, true));
        }
      }
    return reply;
  }

  // React dropped the final view events. Only the module's resends reach the journal.
  async function closeAfter(...actions: string[]) {
    for (const action of actions) expect((await native(action)).errors).toEqual([]);
    const detached = await native("detach");
    const writes: Promise<void>[] = [];
    const channel = newInkChannel();
    vi.useFakeTimers({ toFake: ["setTimeout"] });
    try {
      const unmount = registerInkChannel(channel, (commit) => writes.push(engine.commit(commit.edits)));
      unmount();
      for (const commit of detached.commits) expect(deliverDetached(channel, JSON.stringify(commit))).toBe(true);
      vi.runAllTimers();
    } finally {
      vi.useRealTimers();
    }
    await Promise.all(writes);
  }
  const deliver = () => run("deliver");
  await deliver();
  return { run, deliver, closeAfter, erase: (...indices: number[]) => run("erase", indices) };
}

describe.skipIf(!hasSwift())("two Swift PDF panes sharing one SQLite journal (#389)", () => {
  beforeAll(() => {
    const dir = makeTestTempDir("ink-file-swift-");
    afterAll(() => removeTestTempDir(dir));
    binary = compileSwift(dir, "FilePane.swift", ["InkCodec.swift", "FileInkModel.swift", "InkModel.swift", "InkViewModel.swift"], {
      uikit: ["InkItems.swift"],
      stubs: ["PencilKitStubs.swift"],
    });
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

  it.each([0, 1])("refuses a second erase of stroke %i, leaving just the accepted undo and no duplicated A", async (index) => {
    const original = annotation(A, B);
    const { left, right, settle, relaunch } = await setup(original);
    expect((await left.erase(0)).errors).toEqual([]);
    expect((await right.erase(index)).errors).toEqual([changed]);
    const views = await settle();
    expect(views.map((view) => view.canUndo)).toEqual([true, false]);
    expect(views[1]!.items[0]!.anchor.strokes).toEqual([B]);
    expect((await left.run("undo")).items).toEqual([original]);
    if (index === 0) await left.erase(1);
    // Right has received neither the undo nor the new erase.
    expect((await right.run("undo")).commits).toEqual([]);
    await settle();
    expect((await relaunch()).map((item) => item.anchor.strokes)).toEqual([index === 0 ? [A] : [A, B]]);
  });

  it("allows an explicit retry and undo after a cancelled touch, preserving the accepted pane's history", async () => {
    const { left, right, settle, relaunch } = await setup(annotation(A, B, C));
    await right.erase(0);
    expect((await left.erase(1)).errors).toEqual([changed]);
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
    expect((await right.erase(1)).errors).toEqual([changed]);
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
