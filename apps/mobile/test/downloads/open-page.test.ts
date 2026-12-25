import { expect, it, onTestFinished, vi } from "vitest";
import { makeTestTempDir, removeTestTempDir } from "../../../../scripts/test-temp.mjs";
import { refreshAfter } from "../../src/downloads/model";
import { acknowledgeDocumentUpdate, appendDocumentUpdate } from "../../src/storage";
import { catalog, fixture, page, space } from "./fixtures";

vi.setConfig({ testTimeout: 20_000 }); // These tests build replicas: a second or more each, and longer on a busy machine.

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

it("leaves an edited page's refresh to its editing session and refreshes it when the last hold ends", async () => {
  const root = makeTestTempDir("nibloft-editing-hold-");
  const f = await fixture(root);
  onTestFinished(async () => {
    await f.close();
    await removeTestTempDir(root);
  });
  const journal = (operationId: string) =>
    f.replica.write((tx) => appendDocumentUpdate(tx, { pageId: "note", operationId, origin: "local", bytes: Uint8Array.of(0, 0) }));
  await catalog(f.replica, [space(), page("note")]);
  const close = f.queue.viewPage("note");
  await f.queue.settled();
  expect(f.calls.bodies).toEqual(["note"]);
  // Without a hold, a journal write makes the open reader check its page again at once.
  await journal("before");
  await f.queue.settled();
  expect(f.calls.changes).toEqual(["note"]);

  // Two panes edit the page: the session's journal writes check nothing.
  const first = f.queue.holdForEditing("note");
  const second = f.queue.holdForEditing("note");
  f.setVersion("2");
  await journal("typed");
  await f.queue.settled();
  first();
  first();
  await f.queue.settled();
  expect(f.calls.changes).toEqual(["note"]);
  // The last pane closes: the body catches up with what the session merged, before the routine 5 minutes.
  second();
  await f.queue.settled();
  expect(f.calls.changes).toEqual(["note", "note"]);
  // Local rows without a journal row are no editor rows: the reader shows the body as it is.
  expect(await f.queue.readDocument("note")).toMatchObject({ version: "2", shown: "2" });

  // While a session holds the page, the routine refresh is the session's too.
  const third = f.queue.holdForEditing("note");
  f.setVersion("3");
  f.tick(refreshAfter + 1);
  await f.queue.settled();
  expect(f.calls.changes).toEqual(["note", "note"]);
  third();
  await f.queue.settled();
  expect(f.calls.changes).toEqual(["note", "note", "note"]);
  expect(await f.queue.readDocument("note")).toMatchObject({ version: "3", shown: "3" });
  close();
});

it("checks nothing for a page that was due when its hold began, or became due by a reconnect, until the hold ends", async () => {
  const root = makeTestTempDir("nibloft-editing-due-");
  const f = await fixture(root);
  onTestFinished(async () => {
    await f.close();
    await removeTestTempDir(root);
  });
  await catalog(f.replica, [space(), page("note")]);
  const close = f.queue.viewPage("note");
  await f.queue.settled();
  expect(f.calls.bodies).toEqual(["note"]);
  // Offline, a journal write makes the open page due; the hold begins; the reconnect makes it due again.
  f.network("offline");
  await f.replica.write((tx) => appendDocumentUpdate(tx, { pageId: "note", operationId: "before", origin: "local", bytes: Uint8Array.of(0, 0) }));
  await f.queue.settled();
  const release = f.queue.holdForEditing("note");
  f.setVersion("2");
  f.network("online");
  await f.queue.settled();
  expect(f.calls.changes).toEqual([]);
  release();
  await f.queue.settled();
  expect(f.calls.changes).toEqual(["note"]);
  expect((await f.queue.readDocument("note"))?.version).toBe("2");
  close();
});

it("refreshes a page when its last hold ends, though nothing else made it due", async () => {
  const root = makeTestTempDir("nibloft-editing-release-");
  const f = await fixture(root);
  onTestFinished(async () => {
    await f.close();
    await removeTestTempDir(root);
  });
  await catalog(f.replica, [space(), page("note")]);
  const close = f.queue.viewPage("note");
  await f.queue.settled();
  // The session pulled what the server holds into its rows; the body is older until the queue refreshes it.
  const release = f.queue.holdForEditing("note");
  f.setVersion("2");
  await f.queue.settled();
  expect(f.calls.changes).toEqual([]);
  release();
  await f.queue.settled();
  expect(f.calls.changes).toEqual(["note"]);
  expect((await f.queue.readDocument("note"))?.version).toBe("2");
  close();
});

it("downloads a missing body for an editing session held without a reader", async () => {
  const root = makeTestTempDir("nibloft-editing-download-");
  const f = await fixture(root);
  onTestFinished(async () => {
    await f.close();
    await removeTestTempDir(root);
  });
  await catalog(f.replica, [space(), page("note")]);
  const release = f.queue.holdForEditing("note");
  await f.queue.settled();
  expect(f.calls.bodies).toEqual(["note"]);
  expect((await f.queue.readDocument("note"))?.version).toBe("1");
  release();
  await f.queue.settled();
  expect(f.queue.getSnapshot().pages.get("note")?.cached).toBe(true);
});

it("downloads again, for a reader still open on it, the body of a page restored after the catalog's purge removed it; offline, once connected", async () => {
  // A draft whose rows build on that body waits for it (`awaitingBody` in document/drafts.ts): the reader that shows
  // it loading is what asks for the body, with nothing for the person to do.
  const root = makeTestTempDir("nibloft-restored-page-");
  const f = await fixture(root);
  onTestFinished(async () => {
    await f.close();
    await removeTestTempDir(root);
  });
  await catalog(f.replica, [space(), page("note")]);
  const close = f.queue.viewPage("note");
  await f.queue.settled();
  expect(f.calls.bodies).toEqual(["note"]);
  await catalog(f.replica, [space()], "2");
  await f.queue.settled();
  expect(await f.queue.readDocument("note")).toBeNull();
  f.network("offline");
  await catalog(f.replica, [space(), page("note")], "3");
  await f.queue.settled();
  expect(f.queue.getSnapshot().pages.get("note")?.readiness).toEqual({ status: "queued", paused: "offline" });
  f.network("online");
  await f.queue.settled();
  expect(f.calls.bodies).toEqual(["note", "note"]);
  expect(await f.queue.readDocument("note")).toBeTruthy();
  close();
});

it("checks an open page as typing starts and once the server has all of it, and not for each keystroke", async () => {
  const root = makeTestTempDir("nibloft-typed-page-");
  const f = await fixture(root);
  onTestFinished(async () => {
    await f.close();
    await removeTestTempDir(root);
  });
  await catalog(f.replica, [space(), page("note")]);
  const close = f.queue.viewPage("note");
  await f.queue.settled();
  const type = async (operationId: string) => {
    await f.replica.write((tx) => appendDocumentUpdate(tx, { pageId: "note", operationId, origin: "local", bytes: Uint8Array.of(0, 0) }));
    await f.queue.settled();
  };
  const sent = async (...ids: string[]) => {
    for (const id of ids) await f.replica.write((tx) => acknowledgeDocumentUpdate(tx, "note", id));
    await f.queue.settled();
  };
  for (let key = 0; key < 40; key++) {
    await type(`key-${key}`);
    f.tick(200);
  }
  expect(f.calls.changes).toEqual(["note"]);

  // Part of it is sent: the body would still lack the rest.
  await sent(...Array.from({ length: 16 }, (_, key) => `key-${key}`));
  expect(f.calls.changes).toEqual(["note"]);
  // The server has it all, 8 seconds after the first check: the next one is due 2 seconds later, and reads the new body.
  f.setVersion("2");
  await sent(...Array.from({ length: 24 }, (_, key) => `key-${key + 16}`));
  expect(f.calls.changes).toEqual(["note"]);
  f.tick(2_000);
  f.queue.wake();
  await f.queue.settled();
  expect(f.calls.changes).toEqual(["note", "note"]);
  expect((await f.queue.readDocument("note"))?.version).toBe("2");

  // Someone who pauses after every word has every word acknowledged: still one check in 10 seconds at most.
  for (let word = 0; word < 10; word++) {
    await type(`word-${word}`);
    f.tick(1_000);
    await sent(`word-${word}`);
    f.tick(2_000);
  }
  expect(f.calls.changes.length).toBeLessThanOrEqual(2 + 3);
  expect(f.calls.changes.length).toBeGreaterThan(2);
  close();
});
