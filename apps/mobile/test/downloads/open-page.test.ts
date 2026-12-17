import { expect, it, onTestFinished } from "vitest";
import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { catalog, fixture, page, space } from "./fixtures";

it("loads an open page on reconnect, reuses it offline, and refreshes it without a pin", async () => {
  const root = makeTestTempDir("nibloft-open-page-");
  const f = await fixture(root);
  onTestFinished(async () => {
    await f.close();
    await removeTestTempDir(root);
  });
  await catalog(f.replica, [space(), page("note"), page("unopened")]);
  f.network("offline");
  const close = f.queue.viewPage("note");
  await f.queue.settled();
  expect(f.calls.bodies).toEqual([]);
  expect(f.queue.getSnapshot().pages.get("note")?.readiness).toEqual({ status: "queued", paused: "offline" });

  f.network("online");
  await f.queue.settled();
  expect(f.calls.bodies).toEqual(["note"]);
  expect((await f.queue.readDocument("note"))?.version).toBe("1");
  expect(f.queue.getSnapshot().pins).toEqual([]);

  f.network("offline");
  close();
  await f.queue.settled();
  const reopen = f.queue.viewPage("note");
  expect((await f.queue.readDocument("note"))?.version).toBe("1");
  f.setVersion("2");
  f.network("online");
  await f.queue.settled();
  expect((await f.queue.readDocument("note"))?.version).toBe("2");
  expect(f.calls.bodies).toEqual(["note", "note"]);
  reopen();
  await f.queue.settled();
  expect(f.queue.getSnapshot().pages.get("note")?.cached).toBe(true);
  expect(f.queue.getSnapshot().pins).toEqual([]);
});

it("cancels the closed reader without restarting another space's pinned transfer", async () => {
  const root = makeTestTempDir("nibloft-independent-transfer-");
  const f = await fixture(root);
  onTestFinished(async () => { await f.close(); await removeTestTempDir(root); });
  f.network("offline");
  await catalog(f.replica, [space(), space("other"), page("reader"), page("pinned", "other"), page("next")]);
  const original = f.wire.bodies.get("document")!;
  const pending = new Map<string, { signal: AbortSignal; release: () => void }>();
  const calls: string[] = [];
  const both = Promise.withResolvers<void>();
  f.wire.bodies = new Map([["document", {
    ...original,
    async fetch(input) {
      calls.push(input.pageId);
      if (input.pageId !== "next") {
        const held = Promise.withResolvers<void>();
        pending.set(input.pageId, { signal: input.signal, release: held.resolve });
        input.signal.addEventListener("abort", () => held.resolve(), { once: true });
        if (pending.size === 2) both.resolve();
        await held.promise;
      }
      return original.fetch(input);
    },
  }]]);
  await f.queue.pin({ kind: "space", id: "other" }, true);
  const close = f.queue.viewPage("reader");
  f.network("online");
  await both.promise;
  const next = f.queue.viewPage("next");
  close();
  expect(pending.get("reader")?.signal.aborted).toBe(true);
  expect(pending.get("pinned")?.signal.aborted).toBe(false);
  pending.get("pinned")!.release();
  await f.queue.settled();
  expect(calls.filter((id) => id === "pinned")).toHaveLength(1);
  expect(await f.queue.readDocument("pinned")).toBeTruthy();
  expect(await f.queue.readDocument("reader")).toBeNull();
  expect(await f.queue.readDocument("next")).toBeTruthy();
  next();
});
