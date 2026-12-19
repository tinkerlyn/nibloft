import { spawn } from "node:child_process";
import { randomUUID } from "node:crypto";
import { createInterface } from "node:readline";
import { expect, vi } from "vitest";
import { deliverDetached, newInkChannel, registerInkChannel } from "../../src/ink/channel";
import { NativeFeed } from "../../src/ink/feed";
import type { FileInkItem, InkCommit, InkUpdate } from "../../src/ink/store";
import type { FileInkSync } from "../../src/ink/sync/annotations";
import { compileSwift } from "./swift";

/** What one Swift PDF pane (FilePane.swift) shows after an action. */
export type PaneReply = { items: FileInkItem[]; canUndo: boolean; canRedo: boolean; commits: InkCommit[]; errors: string[] };

/** Builds the Swift PDF pane driven by `filePane`. */
export function compileFilePane(dir: string) {
  return compileSwift(dir, "FilePane.swift", ["InkCodec.swift", "FileInkModel.swift", "InkModel.swift", "InkViewModel.swift"], {
    uikit: ["InkItems.swift"],
    stubs: ["PencilKitStubs.swift"],
  });
}

/**
 * One Swift PDF pane on the File journal, through the same two paths as useInkFeed: commits go straight to the journal,
 * but each pane can be behind on its incoming snapshots and acknowledgements until the test calls deliver().
 */
export async function filePane(binary: string, engine: FileInkSync, cleanup: (() => Promise<void>)[]) {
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
    return JSON.parse(line.value) as PaneReply;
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
